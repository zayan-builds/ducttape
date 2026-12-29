import { useEffect, useRef, type ReactNode } from 'react';
import { stepCriticallyDamped, type SpringState } from '../lib/spring';

interface LiquidMorphButtonProps {
  active: boolean;
  onClick: () => void;
  ariaLabel: string;
  idleContent: ReactNode;
  activeContent: ReactNode;
  className?: string;
  disabled?: boolean;
  /** Spring angular frequency (default 17/s matching 1.4 liquid curve) */
  omega?: number;
  /** Peak Gaussian morph blur in px at t = 0.5 (default 2.4px, 0px when settled) */
  peakBlur?: number;
}

/**
 * Reusable 1.4 Liquid Morph button.
 * Drives an analytical critically damped spring between `idleContent` and `activeContent`
 * with a mid-flight Gaussian liquid cross-morph that settles to 0px blur at both endpoints,
 * paired with a 90ms tactile press floor (`scale(0.955)`).
 */
export function LiquidMorphButton({
  active,
  onClick,
  ariaLabel,
  idleContent,
  activeContent,
  className = '',
  disabled = false,
  omega = 17,
  peakBlur = 2.4,
}: LiquidMorphButtonProps) {
  const faceRef = useRef<HTMLSpanElement>(null);
  const idleRef = useRef<HTMLSpanElement>(null);
  const actRef = useRef<HTMLSpanElement>(null);

  const spring = useRef<SpringState>({ value: active ? 1 : 0, velocity: 0 });
  const targetRef = useRef<number>(active ? 1 : 0);
  const rafRef = useRef<number>(0);
  const prevRef = useRef<number>(0);

  const pressDownAt = useRef<number>(0);
  const pressReleaseTimer = useRef<number>(0);

  const applyFrame = (t: number) => {
    const clamped = Math.max(0, Math.min(1, t));
    // Gaussian bell peaked at t = 0.5, strictly 0 at 0 and 1 so rest states stay razor sharp
    const mid = Math.sin(clamped * Math.PI);
    const blur = mid > 0.02 ? peakBlur * mid * mid : 0;

    if (idleRef.current) {
      const op = 1 - clamped;
      const sc = 1 - clamped * 0.14;
      idleRef.current.style.opacity = op.toFixed(3);
      idleRef.current.style.transform = `scale(${sc.toFixed(3)})`;
      idleRef.current.style.filter = blur > 0.05 ? `blur(${blur.toFixed(2)}px)` : 'none';
    }
    if (actRef.current) {
      const op = clamped;
      const sc = 0.86 + clamped * 0.14;
      actRef.current.style.opacity = op.toFixed(3);
      actRef.current.style.transform = `scale(${sc.toFixed(3)})`;
      actRef.current.style.filter = blur > 0.05 ? `blur(${blur.toFixed(2)}px)` : 'none';
    }
  };

  useEffect(() => {
    targetRef.current = active ? 1 : 0;
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    prevRef.current = performance.now();

    const tick = (now: number) => {
      rafRef.current = 0;
      const dt = Math.min(0.032, Math.max(0.004, (now - prevRef.current) / 1000));
      prevRef.current = now;

      const done = stepCriticallyDamped(spring.current, targetRef.current, omega, dt);
      applyFrame(spring.current.value);

      if (!done) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        spring.current.value = targetRef.current;
        applyFrame(targetRef.current);
      }
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafRef.current);
  }, [active, omega, peakBlur]);

  useEffect(() => {
    applyFrame(active ? 1 : 0);
    return () => {
      cancelAnimationFrame(rafRef.current);
      clearTimeout(pressReleaseTimer.current);
    };
  }, []);

  const handlePointerDown = () => {
    if (disabled) return;
    clearTimeout(pressReleaseTimer.current);
    pressDownAt.current = performance.now();
    if (faceRef.current) faceRef.current.style.transform = 'scale(0.95)';
  };

  const releasePress = () => {
    const elapsed = performance.now() - pressDownAt.current;
    const wait = Math.max(0, 90 - elapsed);
    clearTimeout(pressReleaseTimer.current);
    pressReleaseTimer.current = window.setTimeout(() => {
      if (faceRef.current) faceRef.current.style.transform = 'scale(1)';
    }, wait);
  };

  return (
    <button
      type="button"
      className={`lm-btn ${className}`}
      aria-label={ariaLabel}
      aria-pressed={active}
      disabled={disabled}
      onPointerDown={handlePointerDown}
      onPointerUp={releasePress}
      onPointerLeave={releasePress}
      onPointerCancel={releasePress}
      onClick={onClick}
    >
      <span className="lm-face" ref={faceRef}>
        <span className="lm-layer" ref={idleRef}>
          {idleContent}
        </span>
        <span className="lm-layer lm-overlay" ref={actRef} aria-hidden={!active}>
          {activeContent}
        </span>
      </span>
    </button>
  );
}
