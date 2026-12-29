mod audio;
mod context;
mod engine;
mod hotkey;
mod learner;
mod paste;
mod system_win;

use audio::AudioRecorder;
use context::ForegroundContext;
use engine::{EngineBridge, SnippetParam};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, WindowEvent,
};

struct AppState {
    recorder: Arc<AudioRecorder>,
    engine: Arc<EngineBridge>,
}

#[tauri::command]
fn list_microphones() -> Vec<String> {
    AudioRecorder::list_devices()
}

#[tauri::command]
async fn get_foreground_context(app: AppHandle) -> ForegroundContext {
    let main_focused = app
        .get_webview_window("main")
        .and_then(|w| w.is_focused().ok())
        .unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || context::get_foreground_context(main_focused))
        .await
        .unwrap_or_else(|_| context::get_foreground_context(main_focused))
}

#[tauri::command]
fn set_app_focus_target(target: Option<String>) {
    context::set_in_app_focus_target(target);
}

#[tauri::command]
async fn copy_to_clipboard(text: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || paste::copy_to_clipboard(&text))
        .await
        .map_err(|e| format!("Clipboard task failed: {e}"))?
}

#[tauri::command]
fn dispatch_transcript(app: AppHandle, payload: Value) {
    let _ = app.emit_to("main", "ducttape:transcript", payload);
}

/// Keeps the floating pill click-through during Listening/Processing so the user
/// can freely move around the desktop, switch windows, or take screenshots.
/// Set `interactive = true` only when Locked so Cancel/Finish buttons accept clicks.
#[tauri::command]
fn set_hotkey_mode(hotkey: String, vk: Option<u16>, vk2: Option<u16>) {
    hotkey::set_hotkey_mode(&hotkey, vk, vk2);
}

#[tauri::command]
fn set_hotkey_lock_enabled(enabled: bool) {
    hotkey::set_lock_enabled(enabled);
}

#[tauri::command]
fn set_hotkey_paused(paused: bool) {
    hotkey::set_hotkey_paused(paused);
}

#[tauri::command]
fn webview_hotkey_event(ev: String) {
    hotkey::notify_from_webview(&ev);
}

#[tauri::command]
fn webview_hotkey_key(vk: u16, is_down: bool) {
    hotkey::notify_from_webview_key(vk, is_down);
}

#[tauri::command]
fn set_learn_from_edits(enabled: bool) {
    learner::set_learn_enabled(enabled);
}

#[tauri::command]
fn extract_edit_corrections(original: String, current: String) -> Vec<learner::LearnedCorrection> {
    if !learner::is_learn_enabled() {
        return Vec::new();
    }
    learner::extract_corrections(&original, &current)
}

#[tauri::command]
fn position_pill_window(app: AppHandle, position: String) {
    place_pill_window(&app, &position);
}

#[tauri::command]
fn snap_pill_to_nearest_edge(app: AppHandle, screen_x: f64, screen_y: f64) -> String {
    let mut best = "bottom";
    if let Some(pill) = app.get_webview_window("pill") {
        if let Ok(Some(monitor)) = pill.primary_monitor() {
            let size = monitor.size();
            let pos = monitor.position();
            let scale = monitor.scale_factor();
            let lx = (screen_x - pos.x as f64) / scale;
            let ly = (screen_y - pos.y as f64) / scale;
            let mw = size.width as f64 / scale;
            let mh = size.height as f64 / scale;

            let d_left = lx.abs();
            let d_right = (mw - lx).abs();
            let d_top = ly.abs();
            let d_bottom = (mh - ly).abs();

            let mut min_d = d_bottom;
            best = "bottom";
            if d_top < min_d {
                min_d = d_top;
                best = "top";
            }
            if d_left < min_d {
                min_d = d_left;
                best = "left";
            }
            if d_right < min_d {
                best = "right";
            }
        }
    }
    place_pill_window(&app, best);
    let _ = app.emit("ducttape:pill_pos_changed", best);
    best.to_string()
}

static LAST_PILL_POS: std::sync::Mutex<String> = std::sync::Mutex::new(String::new());

fn place_pill_window(app: &AppHandle, position: &str) {
    if let Ok(mut last) = LAST_PILL_POS.lock() {
        if last.as_str() == position {
            return;
        }
        *last = position.to_string();
    }
    let Some(pill) = app.get_webview_window("pill") else {
        return;
    };
    if let Ok(Some(monitor)) = pill.primary_monitor() {
        let size = monitor.size();
        let pos = monitor.position();
        let scale = monitor.scale_factor();

        let (logical_w, logical_h) = match position {
            "left" | "right" => (296.0, 176.0),
            _ => (360.0, 92.0),
        };
        let pill_w = (logical_w * scale) as u32;
        let pill_h = (logical_h * scale) as u32;
        let _ = pill.set_size(PhysicalSize::new(pill_w, pill_h));

        let (x, y) = match position {
            "top" => (
                pos.x + (size.width as i32 - pill_w as i32) / 2,
                pos.y + (8.0 * scale) as i32,
            ),
            "left" => (
                pos.x + (10.0 * scale) as i32,
                pos.y + (size.height as i32 - pill_h as i32) / 2,
            ),
            "right" => (
                pos.x + size.width as i32 - pill_w as i32 - (10.0 * scale) as i32,
                pos.y + (size.height as i32 - pill_h as i32) / 2,
            ),
            _ => (
                pos.x + (size.width as i32 - pill_w as i32) / 2,
                pos.y + size.height as i32 - pill_h as i32 - (36.0 * scale) as i32,
            ),
        };
        let _ = pill.set_position(PhysicalPosition::new(x, y));
    }
}

#[tauri::command]
fn set_pill_interactive(app: AppHandle, interactive: bool) -> Result<(), String> {
    if let Some(pill) = app.get_webview_window("pill") {
        pill.set_ignore_cursor_events(!interactive)
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn set_launch_at_login(enabled: bool) -> Result<(), String> {
    system_win::set_launch_at_login(enabled)
}

static MUTE_GEN: AtomicU64 = AtomicU64::new(0);
static MUTE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[tauri::command]
fn start_recording(
    app: AppHandle,
    state: State<'_, AppState>,
    device: Option<String>,
    microphone_only: Option<bool>,
    mute_media: Option<bool>,
    cues: Option<bool>,
) -> Result<(), String> {
    let mic_only = microphone_only.unwrap_or(true);
    let gen = MUTE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let should_mute = mute_media.unwrap_or(false) && mic_only;
    let res = state.recorder.start(app, device, mic_only);
    if res.is_err() {
        let _guard = MUTE_LOCK.lock();
        MUTE_GEN.fetch_add(1, Ordering::SeqCst);
        system_win::set_media_muted(false);
        return res;
    }
    // Mute media only when dictating from microphone alone (never mute speaker audio we're transcribing).
    // When interaction cues are enabled, wait 155ms so start.wav finishes cleanly before muting the endpoint.
    if should_mute {
        if cues.unwrap_or(false) {
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(155));
                let _guard = MUTE_LOCK.lock();
                if MUTE_GEN.load(Ordering::SeqCst) == gen {
                    system_win::set_media_muted(true);
                }
            });
        } else {
            let _guard = MUTE_LOCK.lock();
            if MUTE_GEN.load(Ordering::SeqCst) == gen {
                system_win::set_media_muted(true);
            }
        }
    }
    res
}

/// Runs transcription on a dedicated background thread so the UI and desktop
/// remain completely non-blocking while Cohere Transcribe 2.0 Nano decodes on CPU.
#[tauri::command]
async fn stop_recording_and_transcribe(
    app: AppHandle,
    state: State<'_, AppState>,
    language: String,
    style: Option<String>,
    remove_fillers: bool,
    spoken_corrections: bool,
    punctuation: bool,
    dictionary: Vec<String>,
    snippets: Vec<SnippetParam>,
) -> Result<Value, String> {
    let recorder = state.recorder.clone();
    let engine = state.engine.clone();

    tauri::async_runtime::spawn_blocking(move || {
        {
            let _guard = MUTE_LOCK.lock();
            MUTE_GEN.fetch_add(1, Ordering::SeqCst);
            system_win::set_media_muted(false);
        }
        let wav = recorder.stop_to_wav()?;
        match wav {
            None => Ok(json!({ "empty": true, "raw": "", "text": "" })),
            Some(path) => engine.call(
                Some(&app),
                "transcribe",
                json!({
                    "wav_path": path.to_string_lossy(),
                    "language": language,
                    "style": style.unwrap_or_else(|| "Natural".to_string()),
                    "remove_fillers": remove_fillers,
                    "spoken_corrections": spoken_corrections,
                    "punctuation": punctuation,
                    "dictionary": dictionary,
                    "snippets": snippets,
                }),
            ),
        }
    })
    .await
    .map_err(|e| format!("Background transcription task failed: {e}"))?
}

#[tauri::command]
fn cancel_recording(state: State<'_, AppState>) {
    {
        let _guard = MUTE_LOCK.lock();
        MUTE_GEN.fetch_add(1, Ordering::SeqCst);
        system_win::set_media_muted(false);
    }
    state.recorder.cancel();
}

#[tauri::command]
async fn paste_text(app: AppHandle, text: String, restore_clipboard: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (final_text, fg_hwnd) = paste::atomic_paste_tracked(&text, restore_clipboard)?;
        learner::start_watch(app, fg_hwnd, final_text);
        Ok(())
    })
    .await
    .map_err(|e| format!("Paste task failed: {e}"))?
}

#[tauri::command]
async fn engine_status(app: AppHandle, state: State<'_, AppState>) -> Result<Value, String> {
    let reg = read_active_registry_backend();

    // For custom backends in engine/model_registry.json, always query the Python backend directly
    // so custom models report their own exact status immediately.
    if reg.id != "cohere-nano-onnx" || state.engine.is_loaded_fast() {
        let engine = state.engine.clone();
        if let Ok(Ok(val)) =
            tauri::async_runtime::spawn_blocking(move || engine.call(Some(&app), "status", json!({})))
                .await
        {
            return Ok(val);
        }
    }

    // Instant <1ms pure-Rust disk check so UI never flashes "Download model"
    let (downloaded, size_mb, model_dir) = fast_model_disk_status();
    Ok(json!({
        "model": reg.display_name,
        "repo": reg.repo,
        "provider": "CPUExecutionProvider",
        "model_dir": model_dir,
        "downloaded": downloaded,
        "loaded": state.engine.is_loaded_fast(),
        "size_mb": size_mb,
    }))
}

#[tauri::command]
async fn engine_download(app: AppHandle, state: State<'_, AppState>) -> Result<Value, String> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || engine.call(Some(&app), "download", json!({})))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn engine_load(app: AppHandle, state: State<'_, AppState>) -> Result<Value, String> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || engine.call(Some(&app), "load", json!({})))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn engine_delete(app: AppHandle, state: State<'_, AppState>) -> Result<Value, String> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || engine.call(Some(&app), "delete", json!({})))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn engine_set_gpu(
    app: AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<Value, String> {
    let engine = state.engine.clone();
    let app_clone = app.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        engine.call(Some(&app_clone), "set_gpu", json!({ "enabled": enabled }))
    })
    .await
    .map_err(|e| e.to_string())??;
    let _ = app.emit("engine:ready", res.clone());
    Ok(res)
}

#[cfg(target_os = "windows")]
fn pick_folder_native() -> Option<PathBuf> {
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Shell::{FileOpenDialog, IFileOpenDialog, FOS_FORCEFILESYSTEM, FOS_PICKFOLDERS, SIGDN_FILESYSPATH};

    unsafe {
        let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let should_uninit = hr.is_ok();
        let chosen = (|| -> Option<PathBuf> {
            let dialog: IFileOpenDialog =
                CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER).ok()?;
            let mut opts = dialog.GetOptions().ok()?;
            opts |= FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM;
            dialog.SetOptions(opts).ok()?;
            let _ = dialog.SetTitle(windows::core::w!("Select Cohere Transcribe 2.0 Nano model folder"));
            if dialog.Show(None).is_err() {
                return None;
            }
            let item = dialog.GetResult().ok()?;
            let pwstr = item.GetDisplayName(SIGDN_FILESYSPATH).ok()?;
            let path = pwstr.to_string().ok().map(PathBuf::from);
            CoTaskMemFree(Some(pwstr.0 as *const _));
            path
        })();
        if should_uninit {
            CoUninitialize();
        }
        chosen
    }
}

#[cfg(not(target_os = "windows"))]
fn pick_folder_native() -> Option<PathBuf> {
    None
}

#[tauri::command]
async fn import_model_folder(app: AppHandle, state: State<'_, AppState>) -> Result<Value, String> {
    let reg = read_active_registry_backend();
    let picked = tauri::async_runtime::spawn_blocking(pick_folder_native)
        .await
        .map_err(|e| format!("Folder dialog error: {e}"))?;

    let Some(src_dir) = picked else {
        return Ok(json!({ "cancelled": true }));
    };

    let mut missing = Vec::new();
    for f in &reg.required_files {
        if !src_dir.join(f).is_file() {
            missing.push(f.as_str());
        }
    }
    if !missing.is_empty() {
        return Err(format!(
            "Folder is missing required model files: {}",
            missing.join(", ")
        ));
    }

    let base = std::env::var_os("LOCALAPPDATA")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .ok_or_else(|| "Could not resolve local app data directory".to_string())?;
    let dest_dir = base
        .join("ducttape")
        .join("models")
        .join(&reg.model_dir_name);

    let dest_clone = dest_dir.clone();
    let required = reg.required_files.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        std::fs::create_dir_all(&dest_clone).map_err(|e| e.to_string())?;
        for f in &required {
            let src = src_dir.join(f);
            let dst = dest_clone.join(f);
            if src != dst {
                std::fs::copy(&src, &dst)
                    .map_err(|e| format!("Could not copy {f}: {e}"))?;
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())??;

    let engine = state.engine.clone();
    let app_clone = app.clone();
    let status = tauri::async_runtime::spawn_blocking(move || {
        engine.call(Some(&app_clone), "load", json!({}))
    })
    .await
    .map_err(|e| e.to_string())??;

    let _ = app.emit("engine:ready", status.clone());
    Ok(status)
}

#[tauri::command]
fn show_main_window(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.set_focus();
    }
}

#[tauri::command]
fn hide_main_window(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
    }
}

fn resolve_engine_dir() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors() {
            let candidate = ancestor.join("engine");
            if candidate.join("transcribe_worker.py").exists() {
                return candidate;
            }
        }
    }
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let direct = cwd.join("engine");
    if direct.exists() {
        return direct;
    }
    let parent = cwd.join("..").join("engine");
    if parent.exists() {
        return parent;
    }
    direct
}

#[derive(Clone)]
struct RegistryBackend {
    id: String,
    display_name: String,
    repo: String,
    model_dir_name: String,
    required_files: Vec<String>,
}

fn read_active_registry_backend() -> RegistryBackend {
    let default_files = vec![
        "preprocessor.onnx".to_string(),
        "encoder.int8.onnx".to_string(),
        "decoder.int8.onnx".to_string(),
        "vocab.txt".to_string(),
    ];
    let fallback = RegistryBackend {
        id: "cohere-nano-onnx".to_string(),
        display_name: "Cohere Transcribe 2.0 Nano".to_string(),
        repo: "AugmentedHearing/cohere-transcribe-2.0-nano-onnx".to_string(),
        model_dir_name: "cohere-transcribe-2.0-nano-onnx".to_string(),
        required_files: default_files.clone(),
    };

    let reg_path = resolve_engine_dir().join("model_registry.json");
    let Ok(raw) = std::fs::read_to_string(reg_path) else {
        return fallback;
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return fallback;
    };
    let active_id = parsed
        .get("active_backend")
        .and_then(|v| v.as_str())
        .unwrap_or(&fallback.id)
        .to_string();
    let entry = parsed.get("backends").and_then(|b| b.get(&active_id));
    let display_name = entry
        .and_then(|e| e.get("display_name"))
        .and_then(|v| v.as_str())
        .unwrap_or(&fallback.display_name)
        .to_string();
    let repo = entry
        .and_then(|e| e.get("repo"))
        .and_then(|v| v.as_str())
        .unwrap_or(&fallback.repo)
        .to_string();
    let model_dir_name = entry
        .and_then(|e| e.get("model_dir_name"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.contains("..") && !s.contains('/') && !s.contains('\\') && !s.is_empty())
        .unwrap_or(&active_id)
        .to_string();
    let required_files = entry
        .and_then(|e| e.get("required_files"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.as_str())
                .filter(|s| !s.contains("..") && !s.contains('/') && !s.contains('\\') && !s.is_empty())
                .map(|s| s.to_string())
                .collect::<Vec<_>>()
        })
        .filter(|v| !v.is_empty())
        .unwrap_or(default_files);

    RegistryBackend {
        id: active_id,
        display_name,
        repo,
        model_dir_name,
        required_files,
    }
}

fn fast_model_disk_status() -> (bool, f64, String) {
    let reg = read_active_registry_backend();
    let base = std::env::var_os("LOCALAPPDATA")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from);
    let Some(dir) = base else {
        return (false, 0.0, String::new());
    };
    let model_dir = dir
        .join("ducttape")
        .join("models")
        .join(&reg.model_dir_name);
    let mut all_present = !reg.required_files.is_empty();
    let mut total_bytes: u64 = 0;
    for f in &reg.required_files {
        let p = model_dir.join(f);
        match std::fs::metadata(&p) {
            Ok(m) if m.is_file() && m.len() > 0 => total_bytes += m.len(),
            _ => all_present = false,
        }
    }
    let size_mb = ((total_bytes as f64 / (1024.0 * 1024.0)) * 10.0).round() / 10.0;
    (all_present, size_mb, model_dir.to_string_lossy().to_string())
}

fn model_already_downloaded() -> bool {
    fast_model_disk_status().0
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app_state = AppState {
        recorder: Arc::new(AudioRecorder::new()),
        engine: Arc::new(EngineBridge::new(resolve_engine_dir())),
    };

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(app_state)
        .setup(|app| {
            // Start passive OS-wide hold-to-talk hotkey listener (never blocks desktop movement)
            hotkey::start_global_hotkey_listener(app.handle().clone());

            // Position and show transparent click-through pill overlay (never steals focus, even on Lock clicks)
            place_pill_window(app.handle(), "bottom");
            if let Some(pill) = app.get_webview_window("pill") {
                #[cfg(target_os = "windows")]
                if let Ok(hwnd) = pill.hwnd() {
                    use windows_sys::Win32::UI::WindowsAndMessaging::{
                        GetWindowLongPtrW, SetWindowLongPtrW, GWL_EXSTYLE, WS_EX_NOACTIVATE,
                    };
                    unsafe {
                        let ex = GetWindowLongPtrW(hwnd.0 as _, GWL_EXSTYLE);
                        SetWindowLongPtrW(
                            hwnd.0 as _,
                            GWL_EXSTYLE,
                            ex | (WS_EX_NOACTIVATE as isize),
                        );
                    }
                }
                let _ = pill.set_ignore_cursor_events(true);
                let _ = pill.show();
            }

            // Explicitly apply default window icon to main HWND so Windows taskbar & titlebar always show Stem
            if let (Some(win), Some(icon)) = (
                app.get_webview_window("main"),
                app.default_window_icon().cloned(),
            ) {
                let _ = win.set_icon(icon);
            }

            // Starts 100% quietly in tray with zero window flash when model is already installed.
            // If launched with --show or before first model install, show main window cleanly.
            let force_show = std::env::args().any(|a| a == "--show");
            if force_show || !model_already_downloaded() {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.show();
                    let _ = win.unminimize();
                    let _ = win.set_focus();
                }
            }

            // Auto-load Cohere Transcribe 2.0 Nano silently on CPU when already downloaded
            // so the very first dictation is instant with zero manual setup.
            if model_already_downloaded() {
                let bg_app = app.handle().clone();
                let bg_engine = app.state::<AppState>().engine.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    if let Ok(status) = bg_engine.call(Some(&bg_app), "load", json!({})) {
                        let _ = bg_app.emit("engine:ready", status);
                    }
                });
            }

            let open_item = MenuItem::with_id(app, "open", "Open Ducttape", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::new()
                .tooltip("Ducttape")
                .menu(&menu)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        if let Some(win) = tray.app_handle().get_webview_window("main") {
                            if win.is_visible().unwrap_or(false) {
                                let _ = win.hide();
                            } else {
                                let _ = win.show();
                                let _ = win.set_focus();
                            }
                        }
                    }
                })
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                    "quit" => {
                        app.state::<AppState>().engine.shutdown();
                        app.exit(0);
                    }
                    _ => {}
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            let _ = tray_builder.build(app)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the main window minimizes cleanly to the tray;
            // when main gains focus, ensure the floating pill stays cleanly topmost on the main UI thread.
            if window.label() == "main" {
                match event {
                    WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                    WindowEvent::Focused(true) => {
                        if let Some(pill) = window.app_handle().get_webview_window("pill") {
                            let _ = pill.set_always_on_top(true);
                        }
                    }
                    _ => {}
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            list_microphones,
            get_foreground_context,
            set_app_focus_target,
            copy_to_clipboard,
            dispatch_transcript,
            set_hotkey_mode,
            set_hotkey_lock_enabled,
            set_hotkey_paused,
            webview_hotkey_event,
            webview_hotkey_key,
            set_learn_from_edits,
            extract_edit_corrections,
            import_model_folder,
            set_launch_at_login,
            position_pill_window,
            snap_pill_to_nearest_edge,
            set_pill_interactive,
            start_recording,
            stop_recording_and_transcribe,
            cancel_recording,
            paste_text,
            engine_status,
            engine_download,
            engine_load,
            engine_delete,
            engine_set_gpu,
            show_main_window,
            hide_main_window,
        ])
        .run(tauri::generate_context!())
        .expect("error running Ducttape");
}
