import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { ArrowRight, Check, Download, FolderOpen, Mic, X } from 'kubai-icons-react/line';
import { VoiceStageWave } from './VoiceStageWave';
import {
  mapKeyboardEventToHotkey,
  setAppFocusTarget,
  setHotkeyPaused,
  type DownloadProgress,
  type EngineStatus,
} from '../lib/tauriBridge';
import type { AppSettings } from './SettingsModal';

interface WelcomeModalProps {
  open: boolean;
  onComplete: () => void;
  settings: AppSettings;
  onUpdate: <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => void;
  engine: EngineStatus;
  engineBusy: boolean;
  downloadProgress: DownloadProgress | null;
  engineError: string | null;
  onDownloadEngine: () => void;
  onImportEngine: () => void;
  livePillMode: string;
  liveLevelRef: MutableRefObject<number>;
  lastTranscript: { id: number; text: string } | null;
}

type TryPreset = 'mail' | 'note';

const TRY_PROMPTS: Record<TryPreset, { label: string; context: string; hint: string }> = {
  mail: {
    label: 'Email',
    context: 'Subject: Quick update on the release',
    hint: 'Try saying: "Hey, let us ship the Windows build on Friday morning."',
  },
  note: {
    label: 'Note',
    context: 'Daily note',
    hint: 'Try speaking naturally and watch punctuation, filler cleanup, and sentence casing happen live.',
  },
};

export function WelcomeModal({
  open,
  onComplete,
  settings,
  onUpdate,
  engine,
  engineBusy,
  downloadProgress,
  engineError,
  onDownloadEngine,
  onImportEngine,
  livePillMode,
  liveLevelRef,
  lastTranscript,
}: WelcomeModalProps) {
  const [step, setStep] = useState(0);
  const [recordingKey, setRecordingKey] = useState(false);
  const [capturedPreview, setCapturedPreview] = useState<string | null>(null);
  const [tryPreset, setTryPreset] = useState<TryPreset>('mail');
  const [tryTextByPreset, setTryTextByPreset] = useState<Record<TryPreset, string>>({
    mail: '',
    note: '',
  });
  const [tryDoneByPreset, setTryDoneByPreset] = useState<Record<TryPreset, boolean>>({
    mail: false,
    note: false,
  });
  const heldKeysRef = useRef<Array<{ label: string; vk: number }>>([]);
  const seenTranscriptIdRef = useRef<number | null>(null);
  const tryPresetRef = useRef<TryPreset>('mail');
  tryPresetRef.current = tryPreset;

  useEffect(() => {
    if (open) {
      setStep(0);
      setRecordingKey(false);
      setCapturedPreview(null);
      setTryPreset('mail');
      setTryTextByPreset({ mail: '', note: '' });
      setTryDoneByPreset({ mail: false, note: false });
      seenTranscriptIdRef.current = lastTranscript?.id ?? null;
    } else {
      setRecordingKey(false);
      setCapturedPreview(null);
    }
  }, [open]);

  // Let users dictate directly into step 3 ("Try it out") via the real native pipeline
  useEffect(() => {
    if (!open || step !== 3) return;
    void setAppFocusTarget('onboarding');
    return () => {
      void setAppFocusTarget(null);
    };
  }, [open, step]);

  useEffect(() => {
    if (!open || step !== 3 || !lastTranscript) return;
    if (seenTranscriptIdRef.current === lastTranscript.id) return;
    seenTranscriptIdRef.current = lastTranscript.id;
    const active = tryPresetRef.current;
    setTryTextByPreset((prev) => {
      const cur = prev[active];
      const sep = !cur || /\s$/.test(cur) ? '' : ' ';
      return { ...prev, [active]: `${cur}${sep}${lastTranscript.text}` };
    });
    setTryDoneByPreset((prev) => ({ ...prev, [active]: true }));
  }, [open, step, lastTranscript]);

  // Interactive 1-key or 2-key recorder inside step 1 ("Shortcut")
  useEffect(() => {
    if (!open) return;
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
        onUpdate('hotkey', `${cur[0].label} + ${cur[1].label}`);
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
  }, [open, recordingKey, onUpdate]);

  if (!open) return null;

  const isListening = livePillMode === 'listen' || livePillMode === 'lock' || livePillMode === 'wait';
  const isProcessing = livePillMode === 'proc';
  const preset = TRY_PROMPTS[tryPreset];
  const tryText = tryTextByPreset[tryPreset];
  const tryCompleted = tryDoneByPreset[tryPreset];
  const anyTryCompleted = tryDoneByPreset.mail || tryDoneByPreset.note;
  const shortParts = settings.hotkey.split('+').map((p) => p.trim());
  const lockHint =
    shortParts.length >= 2
      ? `Tap ${shortParts[1]} twice while holding ${shortParts[0]} to lock hands-free.`
      : `Double tap ${settings.hotkey} to lock hands-free.`;

  return (
    <div className="modal-scrim on welcome-scrim" role="dialog" aria-modal="true" aria-label="Welcome to Ducttape">
      <div className="welcome-card">
        <div className="welcome-top">
          <div className="welcome-dots" aria-label={`Step ${step + 1} of 4`}>
            {[0, 1, 2, 3].map((i) => (
              <span key={i} className={`w-dot${i === step ? ' active' : i < step ? ' done' : ''}`} />
            ))}
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="Skip welcome"
            onClick={onComplete}
          >
            <X size={15} strokeWidth={1.65} trigger="parent" />
          </button>
        </div>

        <div key={step} className="welcome-body">
          {step === 0 && (
            <div className="welcome-center">
              <div className="welcome-mark" aria-hidden="true">
                <svg viewBox="0 0 512 512" width="44" height="44" fill="none">
                  <defs>
                    <clipPath id="welcome-stem-clip">
                      <rect width="298" height="512" />
                    </clipPath>
                  </defs>
                  <g transform="translate(-3 0)" fill="currentColor">
                    <circle cx="246" cy="312" r="116" clipPath="url(#welcome-stem-clip)" />
                    <rect x="316" y="84" width="72" height="344" rx="36" />
                  </g>
                </svg>
              </div>
              <h2>Speak anywhere on Windows</h2>
              <p className="welcome-sub">
                Free, open, and 100% local on your computer. No accounts, no subscriptions, and no
                audio ever leaves your machine.
              </p>
              <div className="welcome-wave-quiet" aria-hidden="true">
                <VoiceStageWave mode={livePillMode} levelRef={liveLevelRef} compact />
              </div>
            </div>
          )}

          {step === 1 && (
            <div className="welcome-step">
              <h2>Choose your shortcut</h2>
              <p className="welcome-sub">
                Right-hand modifiers keep your left-hand shortcuts untouched across every app.
              </p>

              <div className="welcome-box">
                <div className="w-key-row">
                  <div className="w-key-meta">
                    <b>Hold to talk</b>
                    <span>Click to record 1 key or a 2-key combo</span>
                  </div>
                  <button
                    type="button"
                    className={`s-btn key-rec${recordingKey ? ' live' : ''}`}
                    onClick={() => setRecordingKey((prev) => !prev)}
                  >
                    {recordingKey ? capturedPreview || 'Press keys...' : settings.hotkey}
                  </button>
                </div>

                <div className="w-presets">
                  <button
                    type="button"
                    className={`w-preset${settings.hotkey === 'Right Ctrl + Right Shift' ? ' active' : ''}`}
                    onClick={() => {
                      onUpdate('hotkey', 'Right Ctrl + Right Shift');
                      onUpdate('hotkeyVk', 0xa3);
                      onUpdate('hotkeyVk2', 0xa1);
                    }}
                  >
                    Right Ctrl + Right Shift
                  </button>
                  <button
                    type="button"
                    className={`w-preset${settings.hotkey === 'Right Alt' ? ' active' : ''}`}
                    onClick={() => {
                      onUpdate('hotkey', 'Right Alt');
                      onUpdate('hotkeyVk', 0xa5);
                      onUpdate('hotkeyVk2', undefined);
                    }}
                  >
                    Right Alt
                  </button>
                </div>

                <div className="w-tip">{lockHint}</div>
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="welcome-step">
              <h2>Local speech model</h2>
              <p className="welcome-sub">
                Download {engine.model} once, or import an existing model folder from File Explorer.
              </p>

              <div className="welcome-box">
                <div className="w-model-row">
                  <div>
                    <div className="engine-title-row">
                      <b>{engine.model}</b>
                      {engine.downloaded && <span className="engine-ready">Installed</span>}
                    </div>
                    <span>
                      Local ONNX speech engine
                      {engine.size_mb > 0 ? `, ${engine.size_mb} MB on disk` : ''}
                    </span>
                  </div>
                  {!engine.downloaded ? (
                    <button
                      type="button"
                      className="s-btn solid"
                      disabled={engineBusy}
                      onClick={onDownloadEngine}
                    >
                      <Download size={13.5} strokeWidth={1.7} />
                      <span>
                        {engineBusy
                          ? downloadProgress
                            ? `${Math.round(downloadProgress.percent)}%`
                            : 'Starting...'
                          : 'Download'}
                      </span>
                    </button>
                  ) : (
                    <span className="w-installed-check">
                      <Check size={15} strokeWidth={2} />
                      Ready
                    </span>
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
                        {downloadProgress.downloaded_mb.toFixed(1)} / {downloadProgress.total_mb.toFixed(1)} MB
                        {downloadProgress.speed_mb_s > 0 ? ` (${downloadProgress.speed_mb_s.toFixed(1)} MB/s)` : ''}
                      </span>
                    </div>
                  </div>
                )}

                {engineError && <div className="dl-err">{engineError}</div>}

                <div className="w-import-row">
                  <span>Already have the ONNX files on disk?</span>
                  <button
                    type="button"
                    className="s-btn"
                    disabled={engineBusy}
                    onClick={onImportEngine}
                  >
                    <FolderOpen size={13.5} strokeWidth={1.65} />
                    <span>Import folder</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="welcome-step">
              <h2>Try it right here</h2>
              <p className="welcome-sub">
                Hold <kbd className="w-kbd">{settings.hotkey}</kbd>, say a sentence, and release.
              </p>

              <div className="w-try-tabs">
                <button
                  type="button"
                  className={`w-preset${tryPreset === 'mail' ? ' active' : ''}`}
                  onClick={() => setTryPreset('mail')}
                >
                  Email
                </button>
                <button
                  type="button"
                  className={`w-preset${tryPreset === 'note' ? ' active' : ''}`}
                  onClick={() => setTryPreset('note')}
                >
                  Note
                </button>
              </div>

              <div className={`w-try-card${isListening ? ' live' : ''}${tryCompleted ? ' done' : ''}`}>
                <div className="w-try-head">
                  <span>{preset.context}</span>
                  <span className="w-try-state">
                    {isListening ? (
                      <>
                        <Mic size={12.5} strokeWidth={1.8} /> Listening
                      </>
                    ) : isProcessing ? (
                      'Transcribing'
                    ) : tryCompleted ? (
                      <>
                        <Check size={12.5} strokeWidth={2} /> Landed
                      </>
                    ) : (
                      `Hold ${settings.hotkey}`
                    )}
                  </span>
                </div>
                <textarea
                  key={tryPreset}
                  className="w-try-input"
                  value={tryText}
                  onChange={(e) =>
                    setTryTextByPreset((prev) => ({ ...prev, [tryPreset]: e.target.value }))
                  }
                  placeholder={preset.hint}
                  rows={4}
                />
              </div>
            </div>
          )}
        </div>

        <div className="welcome-foot">
          <div>
            {step > 0 ? (
              <button type="button" className="s-btn" onClick={() => setStep((s) => Math.max(0, s - 1))}>
                Back
              </button>
            ) : (
              <button type="button" className="w-skip-link" onClick={onComplete}>
                Skip setup
              </button>
            )}
          </div>

          <div className="welcome-foot-right">
            {step < 3 ? (
              <button
                type="button"
                className="s-btn solid"
                onClick={() => setStep((s) => Math.min(3, s + 1))}
              >
                <span>{step === 0 ? 'Get started' : 'Continue'}</span>
                <ArrowRight size={13.5} strokeWidth={1.8} />
              </button>
            ) : (
              <button type="button" className="s-btn solid" onClick={onComplete}>
                <span>{anyTryCompleted ? 'Open Ducttape' : 'Finish'}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
