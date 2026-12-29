import { useEffect, useRef, useState } from 'react';
import { Cpu, Database, Mic, Sliders, X } from 'kubai-icons-react/line';
import { LiquidMorphButton } from './LiquidMorphButton';
import { Switch } from './Switch';
import { SpringMenu, type MenuOption } from './SpringMenu';
import { useSpringNavIndicator } from '../lib/useSpringIndicator';
import { playCue } from '../lib/cues';
import {
  cancelNativeRecording,
  isTauriRuntime,
  mapKeyboardEventToHotkey,
  setHotkeyPaused,
  startNativeRecording,
  type DownloadProgress,
  type EngineStatus,
  type PillPosition,
} from '../lib/tauriBridge';

export type SettingsTab = 'general' | 'audio' | 'engine' | 'data';
export type ThemeSetting = 'system' | 'light' | 'dark';

export interface AppSettings {
  theme: ThemeSetting;
  hotkey: string;
  hotkeyVk?: number;
  hotkeyVk2?: number;
  lockEnabled: boolean;
  pillPos: PillPosition;
  launchAtLogin: boolean;
  microphone: string;
  microphoneOnly: boolean;
  muteMedia: boolean;
  cues: boolean;
  languages: string[];
  saveHistory: boolean;
  removeFillers: boolean;
  spokenCorrections: boolean;
  smartPunctuation: boolean;
  gpuAcceleration: boolean;
  learnFromEdits: boolean;
}

interface SettingsModalProps {
  open: boolean;
  initialTab?: SettingsTab;
  onClose: () => void;
  settings: AppSettings;
  onUpdate: <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => void;
  microphones: string[];
  engine: EngineStatus;
  engineBusy: boolean;
  downloadProgress: DownloadProgress | null;
  engineError: string | null;
  onDownloadEngine: () => void;
  onImportEngine: () => void;
  onLoadEngine: () => void;
  onDeleteEngine: () => void;
  onDeleteAllHistory: () => void;
  onOpenWelcome: () => void;
}

const APPEARANCE_OPTIONS: MenuOption[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

const PILL_POS_OPTIONS: MenuOption[] = [
  { value: 'bottom', label: 'Bottom' },
  { value: 'top', label: 'Top' },
  { value: 'left', label: 'Left' },
  { value: 'right', label: 'Right' },
];

export const COHERE_LANGUAGE_OPTIONS: MenuOption[] = [
  { value: 'Auto-detect', label: 'Auto-detect', hint: 'All 14 languages' },
  { value: 'English', label: 'English', hint: 'en' },
  { value: 'Arabic', label: 'Arabic', hint: 'ar' },
  { value: 'German', label: 'German', hint: 'de' },
  { value: 'Greek', label: 'Greek', hint: 'el' },
  { value: 'Spanish', label: 'Spanish', hint: 'es' },
  { value: 'French', label: 'French', hint: 'fr' },
  { value: 'Italian', label: 'Italian', hint: 'it' },
  { value: 'Japanese', label: 'Japanese', hint: 'ja' },
  { value: 'Korean', label: 'Korean', hint: 'ko' },
  { value: 'Dutch', label: 'Dutch', hint: 'nl' },
  { value: 'Polish', label: 'Polish', hint: 'pl' },
  { value: 'Portuguese', label: 'Portuguese', hint: 'pt' },
  { value: 'Vietnamese', label: 'Vietnamese', hint: 'vi' },
  { value: 'Chinese', label: 'Chinese', hint: 'zh' },
];

export function SettingsModal({
  open,
  initialTab = 'general',
  onClose,
  settings,
  onUpdate,
  microphones,
  engine,
  engineBusy,
  downloadProgress,
  engineError,
  onDownloadEngine,
  onImportEngine,
  onLoadEngine,
  onDeleteEngine,
  onDeleteAllHistory,
  onOpenWelcome,
}: SettingsModalProps) {
  const [mounted, setMounted] = useState(open);
  const [visible, setVisible] = useState(false);
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [armedDelete, setArmedDelete] = useState(false);
  const [armedModelDelete, setArmedModelDelete] = useState(false);
  const [recordingKey, setRecordingKey] = useState(false);
  const [capturedPreview, setCapturedPreview] = useState<string | null>(null);
  const [testingMic, setTestingMic] = useState(false);
  const [meter, setMeter] = useState<number[]>(() => Array(11).fill(0.16));

  const heldKeysRef = useRef<Array<{ label: string; vk: number }>>([]);
  const armedTimerRef = useRef<number>(0);
  const armedModelTimerRef = useRef<number>(0);
  const closeTimerRef = useRef<number>(0);
  const { indicatorRef, registerItem } = useSpringNavIndicator(tab, mounted);

  useEffect(() => {
    if (open) {
      setTab(initialTab);
    }
  }, [open, initialTab]);

  useEffect(() => {
    clearTimeout(closeTimerRef.current);
    if (open) {
      setMounted(true);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => setVisible(true));
      });
    } else {
      setVisible(false);
      setArmedDelete(false);
      setArmedModelDelete(false);
      setRecordingKey(false);
      setCapturedPreview(null);
      setTestingMic(false);
      closeTimerRef.current = window.setTimeout(() => setMounted(false), 140);
    }
    return () => clearTimeout(closeTimerRef.current);
  }, [open]);

  // Interactive 1-Key OR 2-Key Combo Hotkey Recorder (pauses global Win32 hook so zero conflict/twitch)
  useEffect(() => {
    void setHotkeyPaused(recordingKey);
    if (!recordingKey) {
      heldKeysRef.current = [];
      setCapturedPreview(null);
      return;
    }

    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.code === 'Escape') {
        setRecordingKey(false);
        return;
      }
      if (e.repeat) return;
      const mapped = mapKeyboardEventToHotkey(e);
      if (!mapped) return;

      const cur = heldKeysRef.current;
      if (!cur.some((k) => k.vk === mapped.vk) && cur.length < 2) {
        cur.push(mapped);
      }
      if (cur.length === 1) {
        setCapturedPreview(`${cur[0].label} + ...`);
      } else if (cur.length >= 2) {
        // Preserve exact physical side (e.g. Right Ctrl + Right Shift) so Left Ctrl/Shift shortcuts stay untouched
        const comboLabel = `${cur[0].label} + ${cur[1].label}`;
        onUpdate('hotkey', comboLabel);
        onUpdate('hotkeyVk', cur[0].vk);
        onUpdate('hotkeyVk2', cur[1].vk);
        setRecordingKey(false);
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const cur = heldKeysRef.current;
      if (cur.length === 1) {
        onUpdate('hotkey', cur[0].label);
        onUpdate('hotkeyVk', cur[0].vk);
        onUpdate('hotkeyVk2', undefined);
        setRecordingKey(false);
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    return () => {
      void setHotkeyPaused(false);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
    };
  }, [recordingKey, onUpdate]);

  // Real live microphone level meter (cpal audio in Tauri)
  useEffect(() => {
    if (!testingMic) {
      setMeter(Array(11).fill(0.16));
      return;
    }

    if (isTauriRuntime()) {
      let unlisten: (() => void) | undefined;
      let cancelled = false;
      void startNativeRecording(settings.microphone).catch(() => {
        if (!cancelled) setTestingMic(false);
      });
      void (async () => {
        const { listen } = await import('@tauri-apps/api/event');
        const fn = await listen<number>('pill:level', (e) => {
          const rms = Math.max(0, Math.min(1, e.payload || 0));
          setMeter((prev) => [...prev.slice(1), Math.max(0.14, Math.min(1, 0.14 + rms * 0.92))]);
        });
        if (cancelled) {
          fn();
        } else {
          unlisten = fn;
        }
      })();
      return () => {
        cancelled = true;
        unlisten?.();
        void cancelNativeRecording();
      };
    }

    const id = window.setInterval(() => {
      setMeter((prev) => prev.map(() => 0.16 + Math.random() * 0.78));
    }, 85);
    return () => clearInterval(id);
  }, [testingMic, settings.microphone]);

  useEffect(() => {
    if (tab !== 'audio' && testingMic) setTestingMic(false);
  }, [tab, testingMic]);

  useEffect(() => {
    return () => {
      clearTimeout(armedTimerRef.current);
      clearTimeout(armedModelTimerRef.current);
    };
  }, []);

  if (!mounted) return null;

  const micOptions: MenuOption[] = microphones.map((m) => ({ value: m, label: m }));

  const handleDeleteClick = () => {
    if (!armedDelete) {
      setArmedDelete(true);
      clearTimeout(armedTimerRef.current);
      armedTimerRef.current = window.setTimeout(() => setArmedDelete(false), 3800);
      return;
    }
    clearTimeout(armedTimerRef.current);
    setArmedDelete(false);
    onDeleteAllHistory();
  };

  const handleModelDeleteClick = () => {
    if (!armedModelDelete) {
      setArmedModelDelete(true);
      clearTimeout(armedModelTimerRef.current);
      armedModelTimerRef.current = window.setTimeout(() => setArmedModelDelete(false), 3800);
      return;
    }
    clearTimeout(armedModelTimerRef.current);
    setArmedModelDelete(false);
    onDeleteEngine();
  };

  return (
    <div
      className={`modal-scrim${visible ? ' on' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal">
        <aside className="m-rail">
          <div>
            <div className="m-rail-head">Settings</div>
            <nav className="m-nav" aria-label="Settings sections">
              <div className="nav-spring-pill" ref={indicatorRef} aria-hidden="true" />
              <button
                ref={registerItem('general')}
                type="button"
                aria-selected={tab === 'general'}
                onClick={() => setTab('general')}
              >
                <Sliders size={15} strokeWidth={1.65} trigger="parent" />
                <span>General</span>
              </button>
              <button
                ref={registerItem('audio')}
                type="button"
                aria-selected={tab === 'audio'}
                onClick={() => setTab('audio')}
              >
                <Mic size={15} strokeWidth={1.65} trigger="parent" />
                <span>Audio</span>
              </button>
              <button
                ref={registerItem('engine')}
                type="button"
                aria-selected={tab === 'engine'}
                onClick={() => setTab('engine')}
              >
                <Cpu size={15} strokeWidth={1.65} trigger="parent" />
                <span>Engine</span>
              </button>
              <button
                ref={registerItem('data')}
                type="button"
                aria-selected={tab === 'data'}
                onClick={() => setTab('data')}
              >
                <Database size={15} strokeWidth={1.65} trigger="parent" />
                <span>Data</span>
              </button>
            </nav>
          </div>
          <div className="m-foot">Ducttape 0.1</div>
        </aside>

        <section className="m-main">
          <div className="m-head">
            <h3>{tab.charAt(0).toUpperCase() + tab.slice(1)}</h3>
            <button type="button" className="icon-btn" onClick={onClose} aria-label="Close settings">
              <X size={15} strokeWidth={1.7} trigger="parent" />
            </button>
          </div>

          <div key={tab} className="m-tab-stage">
            {tab === 'general' && (
              <div className="s-card">
                <div className="s-row">
                  <div>
                    <b>Hold to talk</b>
                    <span>
                      Click to set 1 key or a 2-key combo (e.g. Right Ctrl + Right Shift)
                    </span>
                  </div>
                  <button
                    type="button"
                    className={`s-btn key-rec${recordingKey ? ' live' : ''}`}
                    aria-label="Record hold to talk shortcut"
                    onClick={() => setRecordingKey((prev) => !prev)}
                  >
                    {recordingKey ? capturedPreview || 'Press keys...' : settings.hotkey}
                  </button>
                </div>
                <div className="s-row">
                  <div>
                    <b>Lock hands-free</b>
                    <span>Double tap {settings.hotkey} to keep recording without holding</span>
                  </div>
                  <Switch
                    checked={settings.lockEnabled}
                    onChange={(v) => onUpdate('lockEnabled', v)}
                    ariaLabel="Lock hands-free"
                  />
                </div>
                <div className="s-row">
                  <div>
                    <b>Appearance</b>
                    <span>Follows system or pins Light or Dark</span>
                  </div>
                  <SpringMenu
                    ariaLabel="Appearance"
                    options={APPEARANCE_OPTIONS}
                    value={settings.theme}
                    onChange={(v) => onUpdate('theme', v as ThemeSetting)}
                  />
                </div>
                <div className="s-row">
                  <div>
                    <b>Pill position</b>
                    <span>Floating waveform overlay anchor</span>
                  </div>
                  <SpringMenu
                    ariaLabel="Pill position"
                    options={PILL_POS_OPTIONS}
                    value={settings.pillPos}
                    onChange={(v) => onUpdate('pillPos', v as PillPosition)}
                  />
                </div>
                <div className="s-row">
                  <div>
                    <b>Launch at login</b>
                    <span>Starts quietly in the system tray</span>
                  </div>
                  <Switch
                    checked={settings.launchAtLogin}
                    onChange={(v) => onUpdate('launchAtLogin', v)}
                    ariaLabel="Launch at login"
                  />
                </div>
                <div className="s-row">
                  <div>
                    <b>Welcome guide</b>
                    <span>Replay shortcut setup and live dictation sandbox</span>
                  </div>
                  <button
                    type="button"
                    className="s-btn"
                    onClick={() => {
                      onClose();
                      onOpenWelcome();
                    }}
                  >
                    Open
                  </button>
                </div>
              </div>
            )}

            {tab === 'audio' && (
              <div className="s-card">
                <div className="s-row">
                  <div>
                    <b>Microphone</b>
                    <span>Whisper-sensitive gain boost enabled automatically</span>
                  </div>
                  <SpringMenu
                    ariaLabel="Microphone"
                    options={micOptions}
                    value={settings.microphone}
                    onChange={(v) => onUpdate('microphone', v)}
                  />
                </div>
                <div className="s-row">
                  <div>
                    <b>Input level</b>
                    <span>Speak softly to test live mic pickup</span>
                  </div>
                  <span className="meter-wrap">
                    <span className="meter" aria-hidden="true">
                      {meter.map((v, i) => (
                        <i key={i} style={{ transform: `scaleY(${v.toFixed(2)})` }} />
                      ))}
                    </span>
                    <LiquidMorphButton
                      active={testingMic}
                      ariaLabel="Test microphone"
                      className="s-btn lm-compact"
                      idleContent={<span>Test</span>}
                      activeContent={<span>Stop</span>}
                      onClick={() => setTestingMic((prev) => !prev)}
                    />
                  </span>
                </div>
                <div className="s-row">
                  <div>
                    <b>Dictate from microphone only</b>
                    <span>Turn off to also capture speaker audio (YouTube, calls, videos)</span>
                  </div>
                  <Switch
                    checked={settings.microphoneOnly}
                    onChange={(v) => onUpdate('microphoneOnly', v)}
                    ariaLabel="Dictate from microphone only"
                  />
                </div>
                <div className="s-row">
                  <div>
                    <b>Mute media while speaking</b>
                    <span>Pauses system audio while holding your shortcut (mic only)</span>
                  </div>
                  <Switch
                    checked={settings.muteMedia}
                    onChange={(v) => onUpdate('muteMedia', v)}
                    ariaLabel="Mute media while speaking"
                  />
                </div>
                <div className="s-row">
                  <div>
                    <b>Interaction cues</b>
                    <span>Subtle tactile sounds when dictation starts and finishes</span>
                  </div>
                  <Switch
                    checked={settings.cues}
                    onChange={(v) => {
                      onUpdate('cues', v);
                      if (v) playCue('start');
                    }}
                    ariaLabel="Interaction cues"
                  />
                </div>
              </div>
            )}

            {tab === 'engine' && (
              <div className="s-card">
                <div className="s-row s-row-col">
                  <div className="s-row-top">
                    <div>
                      <div className="engine-title-row">
                        <b>{engine.model}</b>
                        {engine.loaded && <span className="engine-ready">Ready</span>}
                      </div>
                      <span>
                        {engine.provider === 'CUDAExecutionProvider'
                          ? 'CUDA ONNX INT8'
                          : engine.provider === 'DmlExecutionProvider'
                            ? 'DirectML ONNX INT8'
                            : 'CPU ONNX INT8'}
                        {engine.size_mb > 0 ? `, ${engine.size_mb} MB on disk` : ''}
                      </span>
                    </div>
                    {!engine.downloaded ? (
                      <div className="engine-actions">
                        <button
                          type="button"
                          className="s-btn"
                          disabled={engineBusy}
                          onClick={onImportEngine}
                        >
                          Import
                        </button>
                        <button
                          type="button"
                          className="s-btn solid"
                          disabled={engineBusy}
                          onClick={onDownloadEngine}
                        >
                          {engineBusy
                            ? downloadProgress
                              ? `${Math.round(downloadProgress.percent)}%`
                              : 'Starting...'
                            : 'Download'}
                        </button>
                      </div>
                    ) : (
                      <div className="engine-actions">
                        {!engine.loaded && (
                          <button
                            type="button"
                            className="s-btn"
                            disabled={engineBusy}
                            onClick={onLoadEngine}
                          >
                            {engineBusy ? 'Loading...' : 'Load now'}
                          </button>
                        )}
                        <div className={`danger-dock compact${armedModelDelete ? ' armed' : ''}`}>
                          <button
                            type="button"
                            className="s-btn danger-cancel-smooth"
                            tabIndex={armedModelDelete ? 0 : -1}
                            aria-hidden={!armedModelDelete}
                            onClick={() => {
                              clearTimeout(armedModelTimerRef.current);
                              setArmedModelDelete(false);
                            }}
                          >
                            Cancel
                          </button>
                          <LiquidMorphButton
                            active={armedModelDelete}
                            ariaLabel={armedModelDelete ? 'Confirm remove model' : 'Remove downloaded model'}
                            className={`s-btn danger${armedModelDelete ? ' armed' : ''}`}
                            disabled={engineBusy}
                            idleContent={<span>Remove</span>}
                            activeContent={<span>Confirm</span>}
                            onClick={handleModelDeleteClick}
                          />
                        </div>
                      </div>
                    )}
                  </div>

                  {engineBusy && downloadProgress && (
                    <div className="dl-prog">
                      <div className="dl-bar">
                        <div
                          className="dl-fill"
                          style={{
                            transform: `scaleX(${Math.max(0.02, Math.min(1, downloadProgress.percent / 100))})`,
                          }}
                        />
                      </div>
                      <div className="dl-meta">
                        <span>{downloadProgress.file}</span>
                        <span>
                          {downloadProgress.downloaded_mb.toFixed(1)} /{' '}
                          {downloadProgress.total_mb.toFixed(1)} MB
                          {downloadProgress.speed_mb_s > 0
                            ? ` (${downloadProgress.speed_mb_s.toFixed(1)} MB/s)`
                            : ''}
                        </span>
                      </div>
                    </div>
                  )}

                  {engineError && <div className="dl-err">{engineError}</div>}
                </div>

                <div className="s-row">
                  <div>
                    <b>GPU acceleration</b>
                    <span>
                      {settings.gpuAcceleration &&
                      engine.loaded &&
                      engine.gpu_acceleration === true &&
                      engine.provider === 'CPUExecutionProvider'
                        ? 'No DirectML or CUDA runtime installed, running on CPU'
                        : 'Uses DirectML or CUDA when available, falls back to CPU'}
                    </span>
                  </div>
                  <Switch
                    checked={settings.gpuAcceleration}
                    onChange={(v) => onUpdate('gpuAcceleration', v)}
                    ariaLabel="GPU acceleration"
                  />
                </div>

                <div className="s-row">
                  <div>
                    <b>Languages</b>
                    <span>Pick one to pin, or several to auto-detect</span>
                  </div>
                  <SpringMenu
                    ariaLabel="Languages"
                    multiple={true}
                    columns={2}
                    exclusiveValue="Auto-detect"
                    options={COHERE_LANGUAGE_OPTIONS}
                    values={settings.languages}
                    onChangeValues={(vals) => onUpdate('languages', vals)}
                  />
                </div>
                <div className="s-row">
                  <div>
                    <b>Remove filler words</b>
                    <span>Strips um, uh, and hesitation fillers</span>
                  </div>
                  <Switch
                    checked={settings.removeFillers}
                    onChange={(v) => onUpdate('removeFillers', v)}
                    ariaLabel="Remove filler words"
                  />
                </div>
                <div className="s-row">
                  <div>
                    <b>Smart punctuation</b>
                    <span>Adds periods, commas, and capitalization</span>
                  </div>
                  <Switch
                    checked={settings.smartPunctuation}
                    onChange={(v) => onUpdate('smartPunctuation', v)}
                    ariaLabel="Smart punctuation"
                  />
                </div>
                <div className="s-row">
                  <div>
                    <b>Learn from edits</b>
                    <span>Silently saves corrections you make after dictating</span>
                  </div>
                  <Switch
                    checked={settings.learnFromEdits}
                    onChange={(v) => onUpdate('learnFromEdits', v)}
                    ariaLabel="Learn from edits"
                  />
                </div>
              </div>
            )}

            {tab === 'data' && (
              <>
                <div className="privacy-banner">
                  <b>Private by design</b>
                  <p>
                    Your data is stored on your computer, and your data is yours. Audio and
                    transcripts are processed locally on your device and never sent to any server.
                  </p>
                </div>

                <div className="s-card">
                  <div className="s-row">
                    <div>
                      <b>Keep dictation history</b>
                      <span>Saves transcripts locally in your Stream</span>
                    </div>
                    <Switch
                      checked={settings.saveHistory}
                      onChange={(v) => onUpdate('saveHistory', v)}
                      ariaLabel="Keep dictation history"
                    />
                  </div>
                  <div className="s-row s-row-fixed-action">
                    <div>
                      <b>Delete all history</b>
                      <span>Clears saved transcripts on this computer</span>
                    </div>
                    <div className={`danger-dock fixed-slot${armedDelete ? ' armed' : ''}`}>
                      <button
                        type="button"
                        className="s-btn danger-cancel-smooth"
                        tabIndex={armedDelete ? 0 : -1}
                        aria-hidden={!armedDelete}
                        onClick={() => {
                          clearTimeout(armedTimerRef.current);
                          setArmedDelete(false);
                        }}
                      >
                        Cancel
                      </button>
                      <LiquidMorphButton
                        active={armedDelete}
                        ariaLabel={armedDelete ? 'Confirm delete all history' : 'Delete all history'}
                        className={`s-btn danger${armedDelete ? ' armed' : ''}`}
                        idleContent={<span>Delete</span>}
                        activeContent={<span>Confirm</span>}
                        onClick={handleDeleteClick}
                      />
                    </div>
                  </div>
                </div>
              </>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
