use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SnippetParam {
    pub trigger: String,
    pub expansion: String,
}

struct WorkerProc {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
}

pub struct EngineBridge {
    proc: Mutex<Option<WorkerProc>>,
    engine_dir: PathBuf,
    loaded_flag: AtomicBool,
}

impl EngineBridge {
    pub fn new(engine_dir: PathBuf) -> Self {
        Self {
            proc: Mutex::new(None),
            engine_dir,
            loaded_flag: AtomicBool::new(false),
        }
    }

    pub fn is_loaded_fast(&self) -> bool {
        self.loaded_flag.load(Ordering::Relaxed)
    }

    fn spawn_worker(&self) -> Result<Child, String> {
        let worker_script = self.engine_dir.join("transcribe_worker.py");
        if !worker_script.exists() {
            return Err(format!(
                "Transcription engine script not found at {}",
                worker_script.display()
            ));
        }

        // 1. Prefer the engine's own .venv python directly (instant startup, no PATH dependency)
        #[cfg(target_os = "windows")]
        let venv_python = self.engine_dir.join(".venv").join("Scripts").join("python.exe");
        #[cfg(not(target_os = "windows"))]
        let venv_python = self.engine_dir.join(".venv").join("bin").join("python");

        let try_spawn = |program: &str, args: &[&str]| -> std::io::Result<Child> {
            let mut cmd = Command::new(program);
            cmd.args(args)
                .env("PYTHONUNBUFFERED", "1")
                .env("PYTHONIOENCODING", "utf-8")
                .env("HF_HUB_DISABLE_PROGRESS_BARS", "1")
                .env("HF_HUB_DISABLE_TELEMETRY", "1")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null());
            #[cfg(target_os = "windows")]
            cmd.creation_flags(CREATE_NO_WINDOW);
            cmd.spawn()
        };

        let script_str = worker_script.to_string_lossy().to_string();
        let dir_str = self.engine_dir.to_string_lossy().to_string();

        if venv_python.exists() {
            let py_str = venv_python.to_string_lossy().to_string();
            if let Ok(child) = try_spawn(&py_str, &["-u", &script_str]) {
                return Ok(child);
            }
        }

        if let Ok(child) = try_spawn("uv", &["run", "--project", &dir_str, "python", "-u", &script_str]) {
            return Ok(child);
        }

        try_spawn("python", &["-u", &script_str])
            .map_err(|e| format!("Could not start Python engine worker: {e}"))
    }

    fn ensure_started(&self) -> Result<(), String> {
        let mut guard = self.proc.lock().map_err(|e| e.to_string())?;
        if let Some(existing) = guard.as_mut() {
            if let Ok(None) = existing.child.try_wait() {
                return Ok(());
            }
            *guard = None;
        }

        let mut child = self.spawn_worker()?;
        let stdin = child.stdin.take().ok_or("Worker stdin unavailable")?;
        let stdout = BufReader::new(child.stdout.take().ok_or("Worker stdout unavailable")?);

        let mut proc = WorkerProc {
            child,
            stdin,
            stdout,
            next_id: 1,
        };

        // Read initial worker_ready handshake line (skip any stray non-JSON startup lines)
        let mut ready = false;
        for _ in 0..32 {
            let mut line = String::new();
            let n = proc
                .stdout
                .read_line(&mut line)
                .map_err(|e| format!("Worker handshake failed: {e}"))?;
            if n == 0 {
                break;
            }
            if let Ok(msg) = serde_json::from_str::<Value>(line.trim()) {
                if msg.get("event").and_then(|v| v.as_str()) == Some("worker_ready") {
                    ready = true;
                    break;
                }
            }
        }

        if !ready {
            let _ = proc.child.kill();
            return Err("Speech engine worker exited before becoming ready".to_string());
        }

        *guard = Some(proc);
        Ok(())
    }

    pub fn call(&self, app: Option<&AppHandle>, cmd: &str, mut params: Value) -> Result<Value, String> {
        self.ensure_started()?;
        let mut guard = self.proc.lock().map_err(|e| e.to_string())?;
        let proc = guard.as_mut().ok_or("Worker not running")?;

        let id = proc.next_id;
        proc.next_id += 1;

        if let Some(obj) = params.as_object_mut() {
            obj.insert("id".to_string(), json!(id));
            obj.insert("cmd".to_string(), json!(cmd));
        } else {
            params = json!({ "id": id, "cmd": cmd });
        }

        let req_str = serde_json::to_string(&params).map_err(|e| e.to_string())?;
        if let Err(e) = writeln!(proc.stdin, "{req_str}").and_then(|_| proc.stdin.flush()) {
            let _ = proc.child.kill();
            *guard = None;
            return Err(format!("Engine write failed: {e}"));
        }

        loop {
            let mut line = String::new();
            let n = match proc.stdout.read_line(&mut line) {
                Ok(n) => n,
                Err(e) => {
                    let _ = proc.child.kill();
                    *guard = None;
                    return Err(e.to_string());
                }
            };
            if n == 0 {
                let _ = proc.child.kill();
                *guard = None;
                return Err("Speech engine worker exited unexpectedly".to_string());
            }
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                // Ignore any non-JSON stdout noise instead of crashing the command
                continue;
            };

            if let Some(event_name) = msg.get("event").and_then(|v| v.as_str()) {
                if event_name == "download_progress" {
                    if let Some(handle) = app {
                        let _ = handle.emit("engine:download_progress", &msg);
                    }
                }
                continue;
            }

            if msg.get("id").and_then(|v| v.as_u64()) == Some(id) {
                if msg.get("ok").and_then(|v| v.as_bool()) == Some(true) {
                    let res = msg.get("result").cloned().unwrap_or(Value::Null);
                    if let Some(loaded) = res.get("loaded").and_then(|v| v.as_bool()) {
                        self.loaded_flag.store(loaded, Ordering::Relaxed);
                    }
                    return Ok(res);
                }
                let err = msg
                    .get("error")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Transcription error")
                    .to_string();
                return Err(err);
            }
        }
    }

    pub fn shutdown(&self) {
        self.loaded_flag.store(false, Ordering::Relaxed);
        if let Ok(mut guard) = self.proc.lock() {
            if let Some(mut proc) = guard.take() {
                let _ = writeln!(proc.stdin, "{{\"id\":0,\"cmd\":\"quit\"}}");
                let _ = proc.stdin.flush();
                let _ = proc.child.kill();
                let _ = proc.child.wait();
            }
        }
    }
}

impl Drop for EngineBridge {
    fn drop(&mut self) {
        self.shutdown();
    }
}
