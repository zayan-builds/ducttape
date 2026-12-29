import { useEffect, useLayoutEffect, useRef } from 'react';
import { stepCriticallyDamped, type SpringState } from './spring';

/**
 * Analytical critically damped spring sliding indicator for vertical navigation lists.
 * Drives pure GPU translate3d(0, y, 0) with zero layout thrash.
 */
export function useSpringNavIndicator(activeKey: string, enabled = true) {
  const indicatorRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  const ySpring = useRef<SpringState>({ value: 0, velocity: 0 });
  const hSpring = useRef<SpringState>({ value: 32, velocity: 0 });
  const targetY = useRef<number>(0);
  const targetH = useRef<number>(32);
  const initialized = useRef<boolean>(false);
  const rafRef = useRef<number>(0);
  const prevRef = useRef<number>(0);

  const registerItem = (key: string) => (el: HTMLButtonElement | null) => {
    itemRefs.current[key] = el;
  };

  useLayoutEffect(() => {
    if (!enabled) return;
    const btn = itemRefs.current[activeKey];
    const ind = indicatorRef.current;
    if (!btn || !ind) return;

    const nextY = btn.offsetTop;
    const nextH = btn.offsetHeight;
    targetY.current = nextY;
    targetH.current = nextH;

    if (!initialized.current) {
      initialized.current = true;
      ySpring.current = { value: nextY, velocity: 0 };
      hSpring.current = { value: nextH, velocity: 0 };
      ind.style.transform = `translate3d(0, ${nextY}px, 0)`;
      ind.style.height = `${nextH}px`;
      ind.style.opacity = '1';
      return;
    }

    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    prevRef.current = performance.now();

    const tick = (now: number) => {
      rafRef.current = 0;
      const dt = Math.min(0.032, Math.max(0.004, (now - prevRef.current) / 1000));
      prevRef.current = now;

      const d1 = stepCriticallyDamped(ySpring.current, targetY.current, 28, dt);
      const d2 = stepCriticallyDamped(hSpring.current, targetH.current, 28, dt);
      if (indicatorRef.current) {
        indicatorRef.current.style.transform = `translate3d(0, ${ySpring.current.value.toFixed(2)}px, 0)`;
        indicatorRef.current.style.height = `${hSpring.current.value.toFixed(2)}px`;
        indicatorRef.current.style.opacity = '1';
      }
      if (!d1 || !d2) {
        rafRef.current = requestAnimationFrame(tick);
      }
    };
    rafRef.current = requestAnimationFrame(tick);
  }, [activeKey, enabled]);

  useEffect(() => {
    if (!enabled) initialized.current = false;
    return () => cancelAnimationFrame(rafRef.current);
  }, [enabled]);

  return { indicatorRef, registerItem };
}
