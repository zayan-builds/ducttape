import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, forwardRef } from 'react';
import {
  BAR_CENTER,
  BAR_COUNT,
  BAR_ENVELOPE,
  stepCriticallyDamped,
  type SpringState,
} from '../lib/spring';
import { nativeCopyToClipboard, setPillInteractive, type PillPosition } from '../lib/tauriBridge';

export type PillMode = 'hidden' | 'listen' | 'wait' | 'lock' | 'proc' | 'msg';
export type InputCondition = 'speech' | 'silence' | 'nomic' | 'nofield';

export interface PillController {
  start: () => void;
  release: () => void;
  cancel: () => void;
  finish: () => void;
  enterWait: () => void;
  enterLock: () => void;
  shortTapCancel: () => void;
  closeNow: () => void;
  showMessage: (text: string) => void;
  showCopyAction: (text: string) => void;
  triggerLock: () => void;
  triggerProcDemo: () => void;
  triggerSilenceDemo: () => void;
  triggerNoMicDemo: () => void;
  triggerNoFieldDemo: () => void;
  triggerShortDemo: () => void;
  pushAudioLevel: (rms: number) => void;
  getMode: () => PillMode;
}

interface FloatingPillProps {
  position: PillPosition;
  hotkeyLabel: string;
  lockEnabled: boolean;
  inputCondition: InputCondition;
  nativeAudio?: boolean;
  onStateChange?: (mode: PillMode, statusText: string) => void;
  onNativeStart?: () => void;
  onNativeCancel?: () => void;
  onNativeFinish?: () => void;
  onComplete: (mode: InputCondition) => void;
}

const W_LISTEN = 74;
const W_LOCK = 113;
const W_PROC = 90;

function measureMessageWidth(text: string, extraPad = 28): number {
  const probe = document.createElement('span');
  probe.style.cssText =
    'position:fixed;visibility:hidden;font-family:"Valley Sans",system-ui,sans-serif;font-weight:500;font-size:12px;letter-spacing:-0.01em;white-space:nowrap;';
  probe.textContent = text;
  document.body.appendChild(probe);
  const w = Math.ceil(probe.getBoundingClientRect().width) + extraPad;
  probe.remove();
  return Math.max(88, w);
}

/**
 * Ducttape 28px obsidian micro-pill.
 * - Frame-0 open (zero entrance grow-in)
 * - Snappy 65ms Raycast-grade vanish (zero droop, zero fold)
 * - Analytical critically damped width spring (omega = 26/s)
 * - 11 Gaussian GPU scaleY micro-bars, zero flex reflow jitter
 * - Superellipse(1.4) continuous curvature edges
 * - Strict zero-collision tip invariant
 */
export const FloatingPill = forwardRef<PillController, FloatingPillProps>(function FloatingPill(
  {
    position,
    hotkeyLabel,
    lockEnabled,
    inputCondition,
    nativeAudio = false,
    onStateChange,
    onNativeStart,
    onNativeCancel,
    onNativeFinish,
    onComplete,
  },
  ref,
) {
  const pillRef = useRef<HTMLDivElement>(null);
  const pmRef = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const barRefs = useRef<Array<HTMLElement | null>>([]);

  const modeRef = useRef<PillMode>('hidden');
  const posRef = useRef<PillPosition>(position);
  const condRef = useRef<InputCondition>(inputCondition);
  const lockRef = useRef<boolean>(lockEnabled);
  const hotRef = useRef<string>(hotkeyLabel);
  const onStateRef = useRef(onStateChange);
  const onCompleteRef = useRef(onComplete);
  const onNativeStartRef = useRef(onNativeStart);
  const onNativeCancelRef = useRef(onNativeCancel);
  const onNativeFinishRef = useRef(onNativeFinish);
  const nativeAudioRef = useRef(nativeAudio);

  const [hoverTip, setHoverTip] = useState<'cancel' | 'bars' | 'finish' | null>(null);
  const [copyPayload, setCopyPayload] = useState<string | null>(null);
  const [copiedFlash, setCopiedFlash] = useState(false);
  const copyHoverRef = useRef(false);

  posRef.current = position;
  condRef.current = inputCondition;
  lockRef.current = lockEnabled;
  hotRef.current = hotkeyLabel;
  onStateRef.current = onStateChange;
  onCompleteRef.current = onComplete;
  onNativeStartRef.current = onNativeStart;
  onNativeCancelRef.current = onNativeCancel;
  onNativeFinishRef.current = onNativeFinish;
  nativeAudioRef.current = nativeAudio;

  const isVertical = position === 'left' || position === 'right';

  const widthSpring = useRef<SpringState>({ value: W_LISTEN, velocity: 0 });
  const widthTarget = useRef<number>(W_LISTEN);
  const barSprings = useRef<SpringState[]>(
    Array.from({ length: BAR_COUNT }, () => ({ value: 3, velocity: 0 })),
  );

  const histRef = useRef<number[]>([0, 0, 0, 0, 0, 0]);
  const externalLevelRef = useRef<number | null>(null);
  const rafRef = useRef<number>(0);
  const prevFrameRef = useRef<number>(0);
  const modeAtRef = useRef<number>(0);
  const downAtRef = useRef<number>(0);
  const lastSampleRef = useRef<number>(0);
  const lastVoiceRef = useRef<number>(0);
  const heardRef = useRef<boolean>(false);

  const timers = useRef({
    tip: 0,
    wait: 0,
    msg: 0,
    close: 0,
    proc: 0,
    demo: 0,
  });

  const clearTimers = () => {
    const t = timers.current;
    clearTimeout(t.tip);
    clearTimeout(t.wait);
    clearTimeout(t.msg);
    clearTimeout(t.close);
    clearTimeout(t.proc);
    clearTimeout(t.demo);
  };

  const hideTip = () => {
    clearTimeout(timers.current.tip);
    tipRef.current?.classList.remove('on');
  };

  const showTip = (text: string) => {
    if (modeRef.current !== 'hidden') return;
    const el = tipRef.current;
    if (!el) return;
    el.textContent = text;
    el.classList.add('on');
    clearTimeout(timers.current.tip);
    timers.current.tip = window.setTimeout(() => el.classList.remove('on'), 1600);
  };

  const applyPillLength = (len: number) => {
    const el = pillRef.current;
    if (!el) return;
    const vert = posRef.current === 'left' || posRef.current === 'right';
    if (vert && modeRef.current !== 'msg') {
      el.style.width = '28px';
      el.style.height = `${len.toFixed(2)}px`;
    } else {
      el.style.height = '28px';
      el.style.width = `${len.toFixed(2)}px`;
    }
  };

  const setWidth = (w: number, instant = false) => {
    widthTarget.current = w;
    if (instant) {
      widthSpring.current = { value: w, velocity: 0 };
      applyPillLength(w);
    }
  };

  const openInstant = () => {
    clearTimeout(timers.current.close);
    hideTip();
    const el = pillRef.current;
    if (!el) return;
    el.classList.remove('closing');
    el.classList.add('on');
  };

  const closeSnappy = (afterClose?: () => void) => {
    clearTimeout(timers.current.wait);
    clearTimeout(timers.current.msg);
    clearTimeout(timers.current.proc);
    clearTimeout(timers.current.demo);
    modeRef.current = 'hidden';
    setHoverTip(null);
    setCopyPayload(null);
    setCopiedFlash(false);
    copyHoverRef.current = false;
    void setPillInteractive(false);
    onStateRef.current?.('hidden', 'Ready');

    const el = pillRef.current;
    if (!el) return;
    el.classList.remove('lk', 'pr', 'copyable');
    el.classList.add('closing');

    clearTimeout(timers.current.close);
    timers.current.close = window.setTimeout(() => {
      el.classList.remove('on', 'closing', 'ms', 'copyable');
      afterClose?.();
    }, 68);
  };

  const stepPhysics = (now: number, dt: number) => {
    const pillEl = pillRef.current;
    if (!pillEl) return;

    const wDone = stepCriticallyDamped(widthSpring.current, widthTarget.current, 26, dt);
    applyPillLength(widthSpring.current.value);

    const vert = posRef.current === 'left' || posRef.current === 'right';
    const m = modeRef.current;
    const active = m === 'listen' || m === 'wait' || m === 'lock';
    const quiet = active && now - lastVoiceRef.current > 1150;

    for (let i = 0; i < BAR_COUNT; i++) {
      let target = 2.8;
      if (active) {
        if (quiet) {
          target = (3.2 + Math.sin(now / 430 + i * 0.5) * 1.15) * (0.65 + 0.35 * BAR_ENVELOPE[i]);
        } else {
          const dist = Math.abs(i - BAR_CENTER);
          const waveRipple = 0.88 + 0.12 * Math.sin(now / 140 + i * 0.9);
          target = 3.2 + histRef.current[dist] * 14.5 * BAR_ENVELOPE[i] * waveRipple;
        }
      } else if (m === 'proc') {
        target = 3.6 + 8.6 * BAR_ENVELOPE[i];
      }

      const b = barSprings.current[i];
      const omega = target > b.value ? 26 : 16;
      stepCriticallyDamped(b, target, omega, dt);
      const clamped = Math.max(2.6, Math.min(16, b.value));
      const node = barRefs.current[i];
      if (node) {
        node.style.transform = vert
          ? `scaleX(${(clamped / 16).toFixed(3)})`
          : `scaleY(${(clamped / 16).toFixed(3)})`;
      }
    }

    return wDone;
  };

  const ensureLoop = () => {
    if (rafRef.current) return;
    prevFrameRef.current = performance.now();
    const tick = (now: number) => {
      rafRef.current = 0;
      const dt = Math.min(0.032, Math.max(0.004, (now - prevFrameRef.current) / 1000));
      prevFrameRef.current = now;

      const m = modeRef.current;
      const active = m === 'listen' || m === 'wait' || m === 'lock';
      if (active && now - lastSampleRef.current > 30) {
        lastSampleRef.current = now;
        let v = 0;
        if (externalLevelRef.current !== null) {
          v = externalLevelRef.current;
          externalLevelRef.current = null;
        } else if (nativeAudioRef.current) {
          v = histRef.current[0] * 0.72;
        } else if (condRef.current === 'speech' || condRef.current === 'nofield') {
          const s = (now - downAtRef.current) / 1000;
          const talk = s < 1.1 || Math.sin(s * 2.1) > -0.25 ? 1 : 0.08;
          v =
            Math.min(1, Math.max(0, (Math.sin(s * 10.5) * 0.42 + 0.62) * (0.5 + 0.5 * Math.random()))) *
            talk;
        } else {
          v = 0.02 * Math.random();
        }
        if (v > 0.08) {
          heardRef.current = true;
          lastVoiceRef.current = now;
        }
        histRef.current.unshift(v);
        histRef.current.length = 6;
      }

      if (m === 'lock' && !heardRef.current && now - modeAtRef.current > 8000) {
        if (nativeAudioRef.current) {
          onNativeCancelRef.current?.();
        }
        showMsg('Nothing heard');
        return;
      }

      const wDone = stepPhysics(now, dt);
      if (modeRef.current !== 'hidden' && !(modeRef.current === 'msg' && wDone)) {
        rafRef.current = requestAnimationFrame(tick);
      }
    };
    rafRef.current = requestAnimationFrame(tick);
  };

  const enterMode = (m: PillMode) => {
    modeRef.current = m;
    modeAtRef.current = performance.now();
    void setPillInteractive(m === 'lock');
    const el = pillRef.current;
    if (el) {
      el.classList.remove('ms', 'copyable');
      el.classList.toggle('lk', m === 'lock');
      el.classList.toggle('pr', m === 'proc');
    }

    if (m === 'listen' || m === 'wait') {
      setWidth(W_LISTEN);
      onStateRef.current?.(m, 'Listening');
    } else if (m === 'lock') {
      setWidth(W_LOCK);
      onStateRef.current?.(m, 'Locked');
    } else if (m === 'proc') {
      setWidth(W_PROC);
      onStateRef.current?.(m, 'Processing');
    }
    ensureLoop();
  };

  const showMsg = (text: string) => {
    clearTimeout(timers.current.wait);
    clearTimeout(timers.current.msg);
    clearTimeout(timers.current.proc);
    clearTimeout(timers.current.demo);
    hideTip();

    const wasHidden = modeRef.current === 'hidden';
    modeRef.current = 'msg';
    modeAtRef.current = performance.now();
    setCopyPayload(null);
    setCopiedFlash(text === 'Copied');
    void setPillInteractive(false);

    const el = pillRef.current;
    if (el) {
      el.classList.remove('lk', 'pr', 'copyable');
      el.classList.add('ms');
    }
    if (pmRef.current) pmRef.current.textContent = text;
    const w = measureMessageWidth(text, text === 'Copied' ? 42 : 28);
    setWidth(w, wasHidden);
    openInstant();
    onStateRef.current?.('msg', text);
    ensureLoop();

    timers.current.msg = window.setTimeout(() => {
      if (modeRef.current === 'msg') closeSnappy();
    }, 1250);
  };

  const scheduleCopyAutoClose = (ms: number) => {
    clearTimeout(timers.current.msg);
    timers.current.msg = window.setTimeout(() => {
      if (modeRef.current === 'msg' && !copyHoverRef.current) {
        closeSnappy();
      }
    }, ms);
  };

  const showCopyAction = (text: string) => {
    clearTimeout(timers.current.wait);
    clearTimeout(timers.current.msg);
    clearTimeout(timers.current.proc);
    clearTimeout(timers.current.demo);
    hideTip();

    const wasHidden = modeRef.current === 'hidden';
    const vert = posRef.current === 'left' || posRef.current === 'right';
    modeRef.current = 'msg';
    modeAtRef.current = performance.now();
    setCopiedFlash(false);
    setCopyPayload(text);
    void setPillInteractive(true);

    const el = pillRef.current;
    if (el) {
      el.classList.remove('lk', 'pr', 'closing');
      el.classList.add('ms', 'copyable');
    }
    const label = 'Copy transcript';
    if (pmRef.current) pmRef.current.textContent = label;
    const w = measureMessageWidth(label, 46);
    // Start smoothly near target width when transitioning out of a vertical edge pill
    if (vert && !wasHidden) {
      widthSpring.current = { value: Math.max(96, widthSpring.current.value), velocity: 0 };
    }
    setWidth(w, wasHidden);
    openInstant();
    onStateRef.current?.('msg', label);
    ensureLoop();

    scheduleCopyAutoClose(6500);
  };

  const finish = () => {
    if (nativeAudioRef.current) {
      enterMode('proc');
      onNativeFinishRef.current?.();
      return;
    }
    if (!heardRef.current) {
      showMsg('Nothing heard');
      return;
    }
    enterMode('proc');
    clearTimeout(timers.current.proc);
    timers.current.proc = window.setTimeout(() => {
      if (modeRef.current !== 'proc') return;
      const cond = condRef.current;
      onCompleteRef.current(cond);
      if (cond === 'nofield') {
        showMsg('Copied to clipboard');
      } else {
        closeSnappy();
      }
    }, 560);
  };

  const start = () => {
    clearTimeout(timers.current.wait);
    clearTimeout(timers.current.demo);
    hideTip();

    if (modeRef.current === 'lock') {
      // Guard against fast double-tap overshoot (e.g. Ctrl+Shift + rapid double-tap Shift)
      // so a quick extra tap right after entering Lock never immediately aborts or twitches.
      if (performance.now() - modeAtRef.current < 380) return;
      finish();
      return;
    }
    if (modeRef.current === 'wait' && lockRef.current) {
      enterMode('lock');
      return;
    }
    if (modeRef.current !== 'hidden' && modeRef.current !== 'msg') return;

    const wasHidden = modeRef.current === 'hidden';
    clearTimeout(timers.current.msg);
    clearTimeout(timers.current.close);
    setCopyPayload(null);
    setCopiedFlash(false);
    copyHoverRef.current = false;
    pillRef.current?.classList.remove('ms', 'lk', 'pr', 'closing', 'copyable');

    if (condRef.current === 'nomic') {
      showMsg('No microphone');
      return;
    }

    heardRef.current = false;
    const now = performance.now();
    downAtRef.current = now;
    lastVoiceRef.current = now;
    lastSampleRef.current = 0;

    const seed = nativeAudioRef.current ? 0.08 : condRef.current === 'silence' ? 0.02 : 0.44;
    histRef.current = [seed, seed * 0.72, seed * 0.42, 0.12, 0, 0];
    barSprings.current.forEach((b, i) => {
      b.value = 3 + seed * 8 * BAR_ENVELOPE[i];
      b.velocity = 0;
    });

    setWidth(W_LISTEN, wasHidden);
    enterMode('listen');
    openInstant();
    stepPhysics(now, 0.016);
    if (nativeAudioRef.current) {
      onNativeStartRef.current?.();
    }
  };

  const release = () => {
    if (modeRef.current !== 'listen') return;
    if (performance.now() - downAtRef.current < 380) {
      if (lockRef.current) {
        enterMode('wait');
        timers.current.wait = window.setTimeout(() => {
          if (nativeAudioRef.current) {
            onNativeCancelRef.current?.();
          }
          closeSnappy(() => showTip(`Hold ${hotRef.current} to speak`));
        }, 440);
      } else {
        if (nativeAudioRef.current) {
          onNativeCancelRef.current?.();
        }
        closeSnappy(() => showTip(`Hold ${hotRef.current} to speak`));
      }
      return;
    }
    if (!nativeAudioRef.current && !heardRef.current) {
      showMsg('Nothing heard');
      return;
    }
    finish();
  };

  const cancel = () => {
    clearTimeout(timers.current.demo);
    if (nativeAudioRef.current && modeRef.current !== 'hidden') {
      onNativeCancelRef.current?.();
    }
    if (modeRef.current !== 'hidden') closeSnappy();
  };

  const enterWait = () => {
    clearTimeout(timers.current.wait);
    if (modeRef.current === 'listen') {
      enterMode('wait');
    }
  };

  const enterLock = () => {
    clearTimeout(timers.current.wait);
    clearTimeout(timers.current.demo);
    clearTimeout(timers.current.msg);
    clearTimeout(timers.current.close);
    hideTip();
    if (modeRef.current === 'hidden' || modeRef.current === 'msg') {
      const wasHidden = modeRef.current === 'hidden';
      setCopyPayload(null);
      setCopiedFlash(false);
      copyHoverRef.current = false;
      pillRef.current?.classList.remove('ms', 'pr', 'closing', 'copyable');
      heardRef.current = false;
      const now = performance.now();
      downAtRef.current = now;
      lastVoiceRef.current = now;
      setWidth(W_LISTEN, wasHidden);
      openInstant();
      enterMode('lock');
      if (nativeAudioRef.current) {
        onNativeStartRef.current?.();
      }
      return;
    }
    if (modeRef.current === 'listen' || modeRef.current === 'wait') {
      enterMode('lock');
    }
  };

  const shortTapCancel = () => {
    clearTimeout(timers.current.wait);
    clearTimeout(timers.current.demo);
    // NEVER discard real spoken audio or interrupt an already-locked session!
    if (modeRef.current === 'lock' || modeRef.current === 'proc' || modeRef.current === 'hidden') {
      return;
    }
    if (heardRef.current) {
      finish();
      return;
    }
    if (nativeAudioRef.current) {
      onNativeCancelRef.current?.();
    }
    closeSnappy(() => showTip(`Hold ${hotRef.current} to speak`));
  };

  useImperativeHandle(ref, () => ({
    start,
    release,
    cancel,
    finish,
    enterWait,
    enterLock,
    shortTapCancel,
    closeNow: () => closeSnappy(),
    showMessage: (text: string) => showMsg(text),
    showCopyAction: (text: string) => showCopyAction(text),
    getMode: () => modeRef.current,
    pushAudioLevel: (rms: number) => {
      externalLevelRef.current = Math.max(externalLevelRef.current ?? 0, rms);
    },
    triggerLock: () => {
      clearTimers();
      hideTip();
      const wasHidden = modeRef.current === 'hidden';
      pillRef.current?.classList.remove('ms', 'pr', 'closing');
      const now = performance.now();
      downAtRef.current = now;
      lastVoiceRef.current = now;
      heardRef.current = true;
      histRef.current = [0.54, 0.44, 0.34, 0.24, 0.14, 0.06];
      if (wasHidden) setWidth(W_LISTEN, true);
      openInstant();
      enterMode('listen');
      timers.current.demo = window.setTimeout(() => {
        if (modeRef.current === 'listen') enterMode('lock');
      }, 40);
    },
    triggerProcDemo: () => {
      clearTimers();
      hideTip();
      const wasHidden = modeRef.current === 'hidden';
      pillRef.current?.classList.remove('ms', 'lk', 'closing');
      heardRef.current = true;
      setWidth(W_PROC, wasHidden);
      openInstant();
      enterMode('proc');
      timers.current.proc = window.setTimeout(() => {
        if (modeRef.current === 'proc') {
          onCompleteRef.current('speech');
          closeSnappy();
        }
      }, 1500);
    },
    triggerSilenceDemo: () => {
      clearTimers();
      hideTip();
      const wasHidden = modeRef.current === 'hidden';
      pillRef.current?.classList.remove('ms', 'lk', 'pr', 'closing');
      downAtRef.current = performance.now() - 1250;
      lastVoiceRef.current = downAtRef.current;
      heardRef.current = false;
      histRef.current = [0, 0, 0, 0, 0, 0];
      setWidth(W_LISTEN, wasHidden);
      openInstant();
      enterMode('listen');
      onStateRef.current?.('listen', 'Silent hold');
      timers.current.demo = window.setTimeout(() => {
        if (modeRef.current === 'listen') showMsg('Nothing heard');
      }, 1700);
    },
    triggerNoMicDemo: () => {
      clearTimers();
      showMsg('No microphone');
    },
    triggerNoFieldDemo: () => {
      clearTimers();
      hideTip();
      const wasHidden = modeRef.current === 'hidden';
      pillRef.current?.classList.remove('ms', 'lk', 'pr', 'closing');
      downAtRef.current = performance.now();
      lastVoiceRef.current = downAtRef.current;
      heardRef.current = true;
      setWidth(W_LISTEN, wasHidden);
      openInstant();
      enterMode('listen');
      timers.current.demo = window.setTimeout(() => {
        if (modeRef.current === 'listen') finish();
      }, 800);
    },
    triggerShortDemo: () => {
      clearTimers();
      hideTip();
      pillRef.current?.classList.remove('ms', 'lk', 'pr', 'closing');
      downAtRef.current = performance.now();
      lastVoiceRef.current = downAtRef.current;
      heardRef.current = false;
      setWidth(W_LISTEN, true);
      openInstant();
      enterMode('listen');
      timers.current.demo = window.setTimeout(() => {
        closeSnappy(() => showTip(`Hold ${hotRef.current} to speak`));
      }, 220);
    },
  }));

  // Re-sync imperative pill state classes if edge position ever changes while visible
  useLayoutEffect(() => {
    const el = pillRef.current;
    if (!el) return;
    const m = modeRef.current;
    if (m !== 'hidden') {
      el.classList.add('on');
      el.classList.toggle('lk', m === 'lock');
      el.classList.toggle('pr', m === 'proc');
      el.classList.toggle('ms', m === 'msg');
      el.classList.toggle('copyable', Boolean(copyPayload));
    }
  }, [position]);

  useEffect(() => {
    return () => {
      clearTimers();
      cancelAnimationFrame(rafRef.current);
    };
  }, []);

  const hoverLabel =
    hoverTip === 'cancel'
      ? 'Cancel'
      : hoverTip === 'finish'
        ? 'Finish and paste'
        : hoverTip === 'bars'
          ? `Press ${hotkeyLabel} to finish`
          : null;

  return (
    <>
      <div
        ref={tipRef}
        className={`dt-tip pos-${position}`}
        role="status"
        aria-live="polite"
      >
        Hold {hotkeyLabel} to speak
      </div>

      {hoverLabel && (
        <div className={`dt-htip pos-${position}`} role="tooltip">
          {hoverLabel}
        </div>
      )}

      <div
        ref={pillRef}
        className={`dt-pill pos-${position}${isVertical ? ' vert' : ''}`}
        role="status"
        aria-live="polite"
        onMouseEnter={() => {
          if (copyPayload) {
            copyHoverRef.current = true;
            clearTimeout(timers.current.msg);
          }
        }}
        onMouseLeave={() => {
          setHoverTip(null);
          if (copyPayload) {
            copyHoverRef.current = false;
            scheduleCopyAutoClose(2000);
          }
        }}
        onClick={() => {
          if (!copyPayload) return;
          const payload = copyPayload;
          setCopyPayload(null);
          copyHoverRef.current = false;
          void nativeCopyToClipboard(payload);
          showMsg('Copied');
        }}
      >
        <button
          type="button"
          className="dt-pbtn dt-px"
          aria-label="Cancel"
          onMouseEnter={() => setHoverTip('cancel')}
          onMouseLeave={() => setHoverTip(null)}
          onClick={cancel}
        >
          <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round">
            <path d="M3 3l6 6M9 3l-6 6" />
          </svg>
        </button>

        <div
          className="dt-bars"
          aria-hidden="true"
          onMouseEnter={() => {
            if (modeRef.current === 'lock') setHoverTip('bars');
          }}
          onMouseLeave={() => setHoverTip(null)}
        >
          {Array.from({ length: BAR_COUNT }, (_, i) => (
            <i
              key={i}
              ref={(el) => {
                barRefs.current[i] = el;
              }}
            />
          ))}
        </div>

        <div className="dt-spin" aria-hidden="true">
          <svg viewBox="0 0 16 16">
            <g stroke="#FFFFFF" strokeWidth="1.7" strokeLinecap="round">
              <line x1="8" y1="1.6" x2="8" y2="4.2" opacity="1" />
              <line x1="12.5" y1="3.5" x2="10.7" y2="5.3" opacity="0.86" />
              <line x1="14.4" y1="8" x2="11.8" y2="8" opacity="0.72" />
              <line x1="12.5" y1="12.5" x2="10.7" y2="10.7" opacity="0.58" />
              <line x1="8" y1="14.4" x2="8" y2="11.8" opacity="0.44" />
              <line x1="3.5" y1="12.5" x2="5.3" y2="10.7" opacity="0.30" />
              <line x1="1.6" y1="8" x2="4.2" y2="8" opacity="0.20" />
              <line x1="3.5" y1="3.5" x2="5.3" y2="5.3" opacity="0.12" />
            </g>
          </svg>
        </div>

        <div className="dt-pm-wrap" aria-hidden="false">
          {copyPayload && (
            <svg
              className="dt-pm-ic"
              viewBox="0 0 14 14"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <rect x="4.6" y="4.6" width="6.8" height="7.4" rx="1.4" />
              <path d="M9.4 4.6V3.2A1.2 1.2 0 0 0 8.2 2H3.4A1.2 1.2 0 0 0 2.2 3.2v5.4a1.2 1.2 0 0 0 1.2 1.2h1.2" />
            </svg>
          )}
          {!copyPayload && copiedFlash && (
            <svg
              className="dt-pm-ic"
              viewBox="0 0 14 14"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.9"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M2.8 7.3l2.7 2.8 5.7-5.8" />
            </svg>
          )}
          <span ref={pmRef} className="dt-pm-txt" />
        </div>

        <button
          type="button"
          className="dt-pbtn dt-ps"
          aria-label="Finish and paste"
          onMouseEnter={() => setHoverTip('finish')}
          onMouseLeave={() => setHoverTip(null)}
          onClick={() => {
            if (modeRef.current === 'lock') finish();
          }}
        >
          <svg
            viewBox="0 0 12 12"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.05"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M2.3 6.3L4.9 8.9L9.8 3.4" />
          </svg>
        </button>
      </div>
    </>
  );
});
