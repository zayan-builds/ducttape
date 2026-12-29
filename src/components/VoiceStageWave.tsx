import { useEffect, useRef } from 'react';
import { stepCriticallyDamped, type SpringState } from '../lib/spring';

const WEIGHTS = [0.34, 0.56, 0.78, 0.94, 1.0, 0.94, 0.78, 0.56, 0.34];

interface VoiceStageWaveProps {
  mode: string;
  levelRef: React.MutableRefObject<number>;
  compact?: boolean;
}

/**
 * 60 fps critically damped spring waveform for Studio Voice Stage & Scratchpad.
 * Zero React re-renders per audio frame — GPU scaleY transforms only.
 */
export function VoiceStageWave({ mode, levelRef, compact = false }: VoiceStageWaveProps) {
  const barRefs = useRef<Array<HTMLElement | null>>([]);
  const springsRef = useRef<SpringState[]>(
    WEIGHTS.map((w) => ({ value: 0.24 + w * 0.14, velocity: 0 })),
  );
  const modeRef = useRef(mode);
  modeRef.current = mode;

  useEffect(() => {
    let raf = 0;
    let prev = performance.now();
    const hist = [0, 0, 0, 0, 0];
    let lastSample = 0;

    const tick = (now: number) => {
      const dt = Math.min(0.032, Math.max(0.004, (now - prev) / 1000));
      prev = now;
      const m = modeRef.current;
      const isLive = m === 'listen' || m === 'lock' || m === 'wait';
      const isProc = m === 'proc';

      if (isLive && now - lastSample >= 28) {
        lastSample = now;
        const raw = Math.max(0, Math.min(1, levelRef.current || 0));
        // Gentle decay when silent between packets so bars stay fluid
        const next = raw > 0.02 ? raw : hist[0] * 0.78;
        hist.unshift(next);
        hist.length = 5;
      }

      const center = Math.floor(WEIGHTS.length / 2);
      for (let i = 0; i < WEIGHTS.length; i++) {
        const w = WEIGHTS[i];
        let target: number;
        if (isLive) {
          const dist = Math.abs(i - center);
          const energy = hist[Math.min(dist, hist.length - 1)];
          const ripple = 0.86 + 0.14 * Math.sin(now / 150 + i * 0.85);
          target = 0.24 + energy * 0.82 * w * ripple;
        } else if (isProc) {
          const sweep = 0.5 + 0.5 * Math.sin(now / 210 - i * 0.65);
          target = 0.24 + (0.28 + sweep * 0.42) * w;
        } else {
          // Calm, slow acoustic horizon breathing at idle
          const breathe = 0.5 + 0.5 * Math.sin(now / 950 + i * 0.52);
          target = 0.19 + (0.09 + breathe * 0.11) * w;
        }

        const sp = springsRef.current[i];
        const omega = isLive ? (target > sp.value ? 26 : 16) : 10;
        stepCriticallyDamped(sp, target, omega, dt);
        const clamped = Math.max(0.18, Math.min(1, sp.value));
        const node = barRefs.current[i];
        if (node) {
          node.style.transform = `scaleY(${clamped.toFixed(3)})`;
        }
      }

      raf = requestAnimationFrame(tick);
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [levelRef]);

  return (
    <div className={`vs-wave${compact ? ' compact' : ''}`} aria-hidden="true">
      {WEIGHTS.map((_, idx) => (
        <i
          key={idx}
          ref={(el) => {
            barRefs.current[idx] = el;
          }}
        />
      ))}
    </div>
  );
}
