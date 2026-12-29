export interface EngineStatus {
  model: string;
  repo: string;
  provider: string;
  gpu_acceleration?: boolean;
  model_dir: string;
  downloaded: boolean;
  loaded: boolean;
  size_mb: number;
}

export interface DownloadProgress {
  file: string;
  step: number;
  total: number;
  downloaded_mb: number;
  total_mb: number;
  percent: number;
  speed_mb_s: number;
}

export interface SnippetItem {
  id: string;
  trigger: string;
  expansion: string;
}

export interface TranscribeResult {
  empty?: boolean;
  raw: string;
  text: string;
  elapsed_ms?: number;
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

async function invokeTauri<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(cmd, args);
}

const FALLBACK_STATUS: EngineStatus = {
  model: 'Cohere Transcribe 2.0 Nano',
  repo: 'AugmentedHearing/cohere-transcribe-2.0-nano-onnx',
  provider: 'CPUExecutionProvider',
  model_dir: '%LOCALAPPDATA%\\ducttape\\models\\cohere-transcribe-2.0-nano-onnx',
  downloaded: false,
  loaded: false,
  size_mb: 0,
};

let browserSimulatedStatus: EngineStatus = { ...FALLBACK_STATUS };

export async function listMicrophones(): Promise<string[]> {
  if (isTauriRuntime()) {
    try {
      return await invokeTauri<string[]>('list_microphones');
    } catch {
      return ['Auto-detect'];
    }
  }
  return ['Auto-detect', 'Built-in microphone', 'Headset microphone', 'USB microphone'];
}

export async function getEngineStatus(): Promise<EngineStatus> {
  if (isTauriRuntime()) {
    try {
      return await invokeTauri<EngineStatus>('engine_status');
    } catch {
      return { ...FALLBACK_STATUS };
    }
  }
  return { ...browserSimulatedStatus };
}

export async function downloadEngineModel(): Promise<EngineStatus> {
  if (isTauriRuntime()) {
    return invokeTauri<EngineStatus>('engine_download');
  }
  await new Promise((r) => setTimeout(r, 900));
  browserSimulatedStatus = {
    ...browserSimulatedStatus,
    downloaded: true,
    loaded: true,
    size_mb: 689.5,
  };
  return { ...browserSimulatedStatus };
}

export async function loadEngineModel(): Promise<EngineStatus> {
  if (isTauriRuntime()) {
    return invokeTauri<EngineStatus>('engine_load');
  }
  await new Promise((r) => setTimeout(r, 350));
  browserSimulatedStatus = { ...browserSimulatedStatus, downloaded: true, loaded: true, size_mb: 689.5 };
  return { ...browserSimulatedStatus };
}

export async function deleteEngineModel(): Promise<EngineStatus> {
  if (isTauriRuntime()) {
    return invokeTauri<EngineStatus>('engine_delete');
  }
  await new Promise((r) => setTimeout(r, 200));
  browserSimulatedStatus = { ...browserSimulatedStatus, downloaded: false, loaded: false, size_mb: 0 };
  return { ...browserSimulatedStatus };
}

export async function setEngineGpuAcceleration(enabled: boolean): Promise<EngineStatus> {
  if (isTauriRuntime()) {
    return invokeTauri<EngineStatus>('engine_set_gpu', { enabled });
  }
  browserSimulatedStatus = {
    ...browserSimulatedStatus,
    provider: enabled ? 'DmlExecutionProvider' : 'CPUExecutionProvider',
  };
  return { ...browserSimulatedStatus };
}

export async function importModelFolder(): Promise<(EngineStatus & { cancelled?: boolean }) | null> {
  if (isTauriRuntime()) {
    return invokeTauri<EngineStatus & { cancelled?: boolean }>('import_model_folder');
  }
  return { ...browserSimulatedStatus, cancelled: true };
}

export interface LearnedCorrection {
  trigger: string;
  expansion: string;
}

export async function setLearnFromEdits(enabled: boolean): Promise<void> {
  if (isTauriRuntime()) {
    await invokeTauri('set_learn_from_edits', { enabled });
  }
}

export async function extractEditCorrections(
  original: string,
  current: string,
): Promise<LearnedCorrection[]> {
  if (isTauriRuntime()) {
    try {
      return await invokeTauri<LearnedCorrection[]>('extract_edit_corrections', {
        original,
        current,
      });
    } catch {
      return [];
    }
  }
  return [];
}

export async function startNativeRecording(
  device: string,
  microphoneOnly = true,
  muteMedia = false,
  cues = false,
): Promise<void> {
  if (isTauriRuntime()) {
    await invokeTauri('start_recording', { device, microphoneOnly, muteMedia, cues });
  }
}

export async function setLaunchAtLogin(enabled: boolean): Promise<void> {
  if (isTauriRuntime()) {
    await invokeTauri('set_launch_at_login', { enabled });
  }
}

export async function stopAndTranscribe(params: {
  language: string;
  style?: string;
  removeFillers: boolean;
  spokenCorrections: boolean;
  punctuation: boolean;
  dictionary: string[];
  snippets: SnippetItem[];
}): Promise<TranscribeResult | null> {
  if (!isTauriRuntime()) return null;
  return invokeTauri<TranscribeResult>('stop_recording_and_transcribe', {
    language: params.language,
    style: params.style ?? 'Natural',
    removeFillers: params.removeFillers,
    spokenCorrections: params.spokenCorrections,
    punctuation: params.punctuation,
    dictionary: params.dictionary,
    snippets: params.snippets.map((s) => ({ trigger: s.trigger, expansion: s.expansion })),
  });
}

export interface ForegroundContext {
  process_name: string;
  window_title: string;
  category: 'Mail' | 'Chat' | 'Notes' | 'Code';
  is_desktop_surface?: boolean;
  is_editable_target?: boolean;
  is_self_window?: boolean;
  in_app_target?: string | null;
  focused_control?: string;
}

export async function getForegroundContext(): Promise<ForegroundContext | null> {
  if (!isTauriRuntime()) return null;
  return invokeTauri<ForegroundContext>('get_foreground_context');
}

export async function setAppFocusTarget(target: string | null): Promise<void> {
  if (isTauriRuntime()) {
    await invokeTauri('set_app_focus_target', { target });
  }
}

export async function nativeCopyToClipboard(text: string): Promise<void> {
  if (isTauriRuntime()) {
    await invokeTauri('copy_to_clipboard', { text });
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // ignore in non-secure browser contexts
  }
}

export async function dispatchTranscriptToMain(payload: Record<string, unknown>): Promise<void> {
  if (isTauriRuntime()) {
    await invokeTauri('dispatch_transcript', { payload });
  }
}

export type PillPosition = 'bottom' | 'top' | 'left' | 'right';

export async function setHotkeyMode(hotkey: string, vk?: number, vk2?: number): Promise<void> {
  if (isTauriRuntime()) {
    await invokeTauri('set_hotkey_mode', { hotkey, vk: vk ?? null, vk2: vk2 ?? null });
  }
}

export async function setHotkeyLockEnabled(enabled: boolean): Promise<void> {
  if (isTauriRuntime()) {
    await invokeTauri('set_hotkey_lock_enabled', { enabled });
  }
}

export async function setHotkeyPaused(paused: boolean): Promise<void> {
  if (isTauriRuntime()) {
    await invokeTauri('set_hotkey_paused', { paused });
  }
}

export async function sendWebviewHotkeyEvent(ev: 'down' | 'up' | 'cancel'): Promise<void> {
  if (isTauriRuntime()) {
    await invokeTauri('webview_hotkey_event', { ev });
  }
}

export async function sendWebviewHotkeyKey(vk: number, isDown: boolean): Promise<void> {
  if (isTauriRuntime()) {
    await invokeTauri('webview_hotkey_key', { vk, isDown });
  }
}

export function mapKeyboardEventToHotkey(e: KeyboardEvent): { label: string; vk: number } | null {
  if (e.code === 'Escape') return null;

  const byCode: Record<string, { label: string; vk: number }> = {
    AltLeft: { label: 'Left Alt', vk: 0xa4 },
    AltRight: { label: 'Right Alt', vk: 0xa5 },
    ControlLeft: { label: 'Left Ctrl', vk: 0xa2 },
    ControlRight: { label: 'Right Ctrl', vk: 0xa3 },
    ShiftLeft: { label: 'Left Shift', vk: 0xa0 },
    ShiftRight: { label: 'Right Shift', vk: 0xa1 },
    CapsLock: { label: 'Caps Lock', vk: 0x14 },
    Backquote: { label: '`', vk: 0xc0 },
    Space: { label: 'Space', vk: 0x20 },
    Tab: { label: 'Tab', vk: 0x09 },
    Pause: { label: 'Pause', vk: 0x13 },
    ScrollLock: { label: 'Scroll Lock', vk: 0x91 },
    Insert: { label: 'Insert', vk: 0x2d },
    Home: { label: 'Home', vk: 0x24 },
    End: { label: 'End', vk: 0x23 },
    PageUp: { label: 'Page Up', vk: 0x21 },
    PageDown: { label: 'Page Down', vk: 0x22 },
  };
  if (byCode[e.code]) return byCode[e.code];

  const fnMatch = /^F(\d{1,2})$/.exec(e.code);
  if (fnMatch) {
    const n = Number(fnMatch[1]);
    if (n >= 1 && n <= 24) return { label: `F${n}`, vk: 0x6f + n };
  }

  if (e.code.startsWith('Key') && e.code.length === 4) {
    const ch = e.code[3];
    return { label: ch, vk: ch.charCodeAt(0) };
  }
  if (e.code.startsWith('Digit') && e.code.length === 6) {
    const ch = e.code[5];
    return { label: ch, vk: ch.charCodeAt(0) };
  }

  const kc = e.keyCode || 0;
  if (kc >= 8 && kc <= 254) {
    const clean = e.key.length === 1 ? e.key.toUpperCase() : e.key;
    return { label: clean, vk: kc };
  }
  return null;
}

export async function positionPillWindow(position: PillPosition): Promise<void> {
  if (isTauriRuntime()) {
    await invokeTauri('position_pill_window', { position });
  }
}

export async function snapPillToNearestEdge(screenX: number, screenY: number): Promise<PillPosition> {
  if (isTauriRuntime()) {
    return invokeTauri<PillPosition>('snap_pill_to_nearest_edge', { screenX, screenY });
  }
  return 'bottom';
}

export async function setPillInteractive(interactive: boolean): Promise<void> {
  if (isTauriRuntime()) {
    await invokeTauri('set_pill_interactive', { interactive });
  }
}

export async function cancelNativeRecording(): Promise<void> {
  if (isTauriRuntime()) {
    await invokeTauri('cancel_recording');
  }
}

export async function nativePasteText(text: string, restoreClipboard = true): Promise<void> {
  if (isTauriRuntime()) {
    await invokeTauri('paste_text', { text, restoreClipboard });
  }
}

export async function hideMainWindow(): Promise<void> {
  if (isTauriRuntime()) {
    await invokeTauri('hide_main_window');
  }
}
