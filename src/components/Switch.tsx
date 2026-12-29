import { useEffect, useRef } from 'react';
import { stepCriticallyDamped, type SpringState } from '../lib/spring';

interface SwitchProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  ariaLabel: string;
}

/**
 * Refined 40x22 desktop toggle driven by an analytical critically damped spring
 * (omega = 28/s) with clamped velocity glide strictly inside the 2.5px track inset.
 */
export function Switch({ checked, onChange, ariaLabel }: SwitchProps) {
  const knobRef = useRef<HTMLSpanElement>(null);
  const stateRef = useRef<SpringState>({ value: checked ? 18 : 0, velocity: 0 });
  const targetRef = useRef<number>(checked ? 18 : 0);
  const downRef = useRef<boolean>(false);
  const rafRef = useRef<number>(0);
  const prevRef = useRef<number>(0);

  const paint = () => {
    const kn = knobRef.current;
    if (!kn) return;
    const st = stateRef.current;
    const velStretch = Math.min(2.6, Math.abs(st.velocity) * 0.011);
    const pressStretch = downRef.current ? 2.2 : 0;
    const w = 17 + Math.max(velStretch, pressStretch);
    const maxTravel = 35 - w; // 40 - 2.5 - 2.5 = 35px inner track
    const p = Math.max(0, Math.min(1, st.value / 18));
    const cx = Math.max(0, Math.min(maxTravel, st.value - (w - 17) * p));
    kn.style.width = `${w.toFixed(2)}px`;
    kn.style.transform = `translateX(${cx.toFixed(2)}px)`;
  };

  const kick = () => {
    if (rafRef.current) return;
    prevRef.current = performance.now();
    const frame = (now: number) => {
      const dt = Math.max(0, Math.min((now - prevRef.current) / 1000, 1 / 30));
      prevRef.current = now;
      const done = stepCriticallyDamped(stateRef.current, targetRef.current, 28, dt);
      paint();
      if (!done || downRef.current) {
        rafRef.current = requestAnimationFrame(frame);
      } else {
        rafRef.current = 0;
      }
    };
    rafRef.current = requestAnimationFrame(frame);
  };

  useEffect(() => {
    targetRef.current = checked ? 18 : 0;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
      stateRef.current = { value: targetRef.current, velocity: 0 };
      paint();
      return;
    }
    kick();
  }, [checked]);

  useEffect(() => {
    paint();
    return () => cancelAnimationFrame(rafRef.current);
  }, []);

  return (
    <button
      type="button"
      className="dt-switch"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      onPointerDown={() => {
        downRef.current = true;
        paint();
      }}
      onPointerUp={() => {
        downRef.current = false;
        kick();
      }}
      onPointerLeave={() => {
        if (downRef.current) {
          downRef.current = false;
          kick();
        }
      }}
      onPointerCancel={() => {
        downRef.current = false;
        kick();
      }}
      onClick={() => onChange(!checked)}
    >
      <span className="dt-switch-knob" ref={knobRef} />
    </button>
  );
}
