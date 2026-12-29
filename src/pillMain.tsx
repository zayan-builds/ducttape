import { StrictMode, useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { FloatingPill, type PillController, type PillMode } from './components/FloatingPill';
import { playCue, preloadCues } from './lib/cues';
import {
  cancelNativeRecording,
  dispatchTranscriptToMain,
  getForegroundContext,
  nativePasteText,
  startNativeRecording,
  stopAndTranscribe,
  type PillPosition,
  type SnippetItem,
} from './lib/tauriBridge';
import './styles/app.css';

interface SyncedConfig {
  hotkey: string;
  lockEnabled: boolean;
  pillPos: PillPosition;
  microphone: string;
  microphoneOnly: boolean;
  muteMedia: boolean;
  cues: boolean;
  language: string;
  appStyles?: Record<string, string>;
  removeFillers: boolean;
  spokenCorrections: boolean;
  smartPunctuation: boolean;
  dictionary: string[];
  snippets: SnippetItem[];
}

const DEFAULT_CONFIG: SyncedConfig = {
  hotkey: 'Right Ctrl + Right Shift',
  lockEnabled: true,
  pillPos: 'bottom',
  microphone: 'Auto-detect',
  microphoneOnly: true,
  muteMedia: true,
  cues: true,
  language: 'Auto-detect',
  appStyles: { Mail: 'Formal', Chat: 'Natural', Notes: 'Natural', Code: 'Brief' },
  removeFillers: true,
  spokenCorrections: false,
  smartPunctuation: true,
  dictionary: [],
  snippets: [],
};

function loadConfig(): SyncedConfig {
  try {
    const raw = localStorage.getItem('ducttape:config');
    if (raw) return { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
  } catch {
    // ignore storage errors
  }
  return DEFAULT_CONFIG;
}

function PillOverlayWindow() {
  const pillRef = useRef<PillController>(null);
  const [cfg, setCfg] = useState<SyncedConfig>(loadConfig);
  const cfgRef = useRef<SyncedConfig>(cfg);
  cfgRef.current = cfg;

  const emitStatus = useCallback((mode: PillMode, text: string) => {
    if ('__TAURI_INTERNALS__' in window) {
      void import('@tauri-apps/api/event').then(({ emitTo }) =>
        emitTo('main', 'ducttape:pill_state', { mode, text }),
      );
    }
  }, []);

  const handleStateChange = useCallback(
    (mode: PillMode, statusText: string) => {
      emitStatus(mode, statusText);
    },
    [emitStatus],
  );

  const handleNativeStart = useCallback(() => {
    const c = cfgRef.current;
    if (c.cues) {
      playCue('start');
    }
    void startNativeRecording(c.microphone, c.microphoneOnly, c.muteMedia, c.cues).catch((err) => {
      const msg = String(err || '').toLowerCase();
      if (msg.includes('device') || msg.includes('mic')) {
        pillRef.current?.showMessage('No microphone');
      } else {
        pillRef.current?.showMessage('Audio error');
      }
    });
  }, []);

  const handleNativeCancel = useCallback(() => {
    void cancelNativeRecording();
  }, []);

  const handleNativeFinish = useCallback(() => {
    // Prefer latest persisted localStorage config when present (never overwrite live IPC state with defaults)
    let c = cfgRef.current;
    try {
      const raw = localStorage.getItem('ducttape:config');
      if (raw) c = { ...cfgRef.current, ...JSON.parse(raw) };
    } catch {
      // keep live cfgRef.current
    }
    void (async () => {
      try {
        // Capture foreground app context right as user finishes speaking (for tone classification)
        const startCtx = await getForegroundContext().catch(() => null);
        const category = startCtx?.category || 'Notes';
        const activeStyle = c.appStyles?.[category] || 'Natural';

        const result = await stopAndTranscribe({
          language: c.language,
          style: activeStyle,
          removeFillers: c.removeFillers,
          spokenCorrections: false,
          punctuation: c.smartPunctuation,
          dictionary: c.dictionary,
          snippets: c.snippets,
        });

        if (!result || result.empty || !result.text.trim()) {
          pillRef.current?.showMessage('Nothing heard');
          return;
        }

        // Re-check live focused element right before delivery in case user clicked into/out of a text box
        const endCtx = await getForegroundContext().catch(() => null);
        const ctx = endCtx || startCtx;
        const procLow = (ctx?.process_name || '').toLowerCase();
        const isSelfWindow = Boolean(ctx?.is_self_window) || procLow.includes('ducttape');
        const isEditable =
          ctx?.is_editable_target !== undefined
            ? Boolean(ctx.is_editable_target)
            : !ctx?.is_desktop_surface;

        if (!isEditable) {
          // No text box selected anywhere on Windows (or on Ducttape Stream/Style):
          // Morph smoothly into an interactive "Copy transcript" pill instead of vanishing!
          pillRef.current?.showCopyAction(result.text);
          if (c.cues) playCue('end');
        } else {
          if (!isSelfWindow) {
            await nativePasteText(result.text, true);
          }
          if (c.cues) playCue('end');
          pillRef.current?.closeNow();
        }

        // Always dispatch to main window via Rust emit_to("main", ...) for Stream log + direct in-app insertion
        await dispatchTranscriptToMain({
          raw: result.raw || result.text,
          text: result.text,
          app: category,
          processName: ctx?.process_name || '',
          isSelfWindow,
          isEditable,
          inAppTarget: ctx?.in_app_target ?? null,
          elapsedMs: result.elapsed_ms || 0,
        });
      } catch (err) {
        const msg = String(err || '');
        if (
          msg.toLowerCase().includes('download') ||
          msg.toLowerCase().includes('not found') ||
          msg.toLowerCase().includes('missing')
        ) {
          pillRef.current?.showMessage('Download model in Settings');
        } else {
          pillRef.current?.showMessage('Transcription failed');
        }
      }
    })();
  }, []);

  useEffect(() => {
    document.documentElement.classList.add('pill-window');
    preloadCues();

    const onStorage = (e: StorageEvent) => {
      if (e.key === 'ducttape:config') {
        setCfg(loadConfig());
      }
    };
    window.addEventListener('storage', onStorage);

    let unlistenLevel: (() => void) | undefined;
    let unlistenHotkey: (() => void) | undefined;
    let unlistenConfig: (() => void) | undefined;
    let unlistenPos: (() => void) | undefined;
    let cancelled = false;

    (async () => {
      if (!('__TAURI_INTERNALS__' in window)) return;
      const { listen } = await import('@tauri-apps/api/event');

      const l1 = await listen<number>('pill:level', (e) => {
        pillRef.current?.pushAudioLevel(e.payload);
      });
      if (cancelled) { l1(); return; }
      unlistenLevel = l1;

      const l2 = await listen<string>('ducttape:hotkey', (e) => {
        const ev = e.payload;
        if (ev === 'start' || ev === 'down') pillRef.current?.start();
        else if (ev === 'wait') pillRef.current?.enterWait();
        else if (ev === 'lock') pillRef.current?.enterLock();
        else if (ev === 'finish') pillRef.current?.finish();
        else if (ev === 'short_tap') pillRef.current?.shortTapCancel();
        else if (ev === 'up') pillRef.current?.release();
        else if (ev === 'cancel') pillRef.current?.cancel();
      });
      if (cancelled) { l2(); return; }
      unlistenHotkey = l2;

      const l3 = await listen<SyncedConfig>('ducttape:config', (e) => {
        if (e.payload) setCfg((prev) => ({ ...prev, ...e.payload }));
      });
      if (cancelled) { l3(); return; }
      unlistenConfig = l3;

      const l4 = await listen<PillPosition>('ducttape:pill_pos_changed', (e) => {
        if (e.payload) setCfg((prev) => ({ ...prev, pillPos: e.payload }));
      });
      if (cancelled) { l4(); return; }
      unlistenPos = l4;
    })();

    return () => {
      cancelled = true;
      window.removeEventListener('storage', onStorage);
      unlistenLevel?.();
      unlistenHotkey?.();
      unlistenConfig?.();
      unlistenPos?.();
    };
  }, []);

  return (
    <FloatingPill
      ref={pillRef}
      position={cfg.pillPos}
      hotkeyLabel={cfg.hotkey}
      lockEnabled={cfg.lockEnabled}
      inputCondition="speech"
      nativeAudio={true}
      onStateChange={handleStateChange}
      onNativeStart={handleNativeStart}
      onNativeCancel={handleNativeCancel}
      onNativeFinish={handleNativeFinish}
      onComplete={() => {}}
    />
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <PillOverlayWindow />
  </StrictMode>,
);
