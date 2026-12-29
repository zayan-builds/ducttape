import { useEffect, useRef, useState } from 'react';
import { stepCriticallyDamped, superellipsePillPath, type SpringState } from '../lib/spring';
import { nativeCopyToClipboard } from '../lib/tauriBridge';

interface LiquidCopyButtonProps {
  text: string;
  compact?: boolean;
  dark?: boolean;
}

const LEVELS = 10;
const OMEGA = 15;
const HOLD_MS = 1300; // Calibrated 1.3s revert hold

const clamp = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth = (a: number, b: number, v: number) => {
  const t = clamp((v - a) / (b - a));
  return t * t * (3 - 2 * t);
};

function gaussianBlur(src: Float32Array, w: number, h: number, sigma: number): Float32Array {
  if (sigma < 0.05) return src;
  const r = Math.ceil(sigma * 2.6);
  const kernel: number[] = [];
  let sum = 0;
  for (let i = -r; i <= r; i++) {
    const val = Math.exp(-(i * i) / (2 * sigma * sigma));
    kernel.push(val);
    sum += val;
  }
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const v = src[row + x];
      if (v < 1e-4) continue;
      for (let i = -r; i <= r; i++) {
        const q = x + i;
        if (q >= 0 && q < w) tmp[row + q] += (v * kernel[i + r]) / sum;
      }
    }
  }
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const v = tmp[row + x];
      if (v < 1e-4) continue;
      for (let i = -r; i <= r; i++) {
        const q = y + i;
        if (q >= 0 && q < h) out[q * w + x] += (v * kernel[i + r]) / sum;
      }
    }
  }
  return out;
}

const maskCache = new Map<string, [Float32Array[], Float32Array[]]>();

function drawCopyIcon(ctx: CanvasRenderingContext2D, w: number, h: number) {
  const cx = w / 2;
  const cy = h / 2;
  ctx.lineWidth = 1.5;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  // Back sheet
  ctx.beginPath();
  ctx.roundRect(cx - 5.2, cy - 5.4, 7.2, 8.2, 1.5);
  ctx.stroke();
  // Front sheet (clear + stroke for crisp overlap)
  ctx.clearRect(cx - 2.3, cy - 2.7, 7.6, 8.6);
  ctx.beginPath();
  ctx.roundRect(cx - 2.0, cy - 2.4, 7.2, 8.2, 1.5);
  ctx.stroke();
}

function drawCopyLabel(ctx: CanvasRenderingContext2D, w: number, h: number) {
  ctx.font = '500 13px "Valley Sans", system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('Copy', w / 2, h / 2 + 0.4);
}

function drawCheck(ctx: CanvasRenderingContext2D, w: number, h: number) {
  const cx = w / 2;
  const cy = h / 2;
  ctx.lineWidth = 1.85;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(cx - 4.8, cy + 0.2);
  ctx.lineTo(cx - 1.4, cy + 3.6);
  ctx.lineTo(cx + 5.2, cy - 3.4);
  ctx.stroke();
}

function getMasks(w: number, h: number, dpr: number, compact: boolean): [Float32Array[], Float32Array[]] {
  const key = `${w}x${h}@${dpr}:${compact ? 'i' : 't'}`;
  const cached = maskCache.get(key);
  if (cached) return cached;

  const pw = Math.round(w * dpr);
  const ph = Math.round(h * dpr);
  const maxBlur = (compact ? 1.7 : 2.0) * dpr;

  const build = (drawFn: (ctx: CanvasRenderingContext2D, w: number, h: number) => void) => {
    const c = document.createElement('canvas');
    c.width = pw;
    c.height = ph;
    const ctx = c.getContext('2d');
    if (!ctx) return [new Float32Array(pw * ph)];
    ctx.scale(pw / w, ph / h);
    ctx.fillStyle = '#000';
    ctx.strokeStyle = '#000';
    drawFn(ctx, w, h);
    const data = ctx.getImageData(0, 0, pw, ph).data;
    const base = new Float32Array(pw * ph);
    for (let i = 0; i < base.length; i++) base[i] = data[i * 4 + 3] / 255;
    const levels: Float32Array[] = [base];
    for (let i = 1; i <= LEVELS; i++) {
      levels.push(gaussianBlur(base, pw, ph, (maxBlur * i) / LEVELS));
    }
    return levels;
  };

  const pair: [Float32Array[], Float32Array[]] = [
    build(compact ? drawCopyIcon : drawCopyLabel),
    build(drawCheck),
  ];
  maskCache.set(key, pair);
  return pair;
}

/**
 * Superellipse(1.4) copy control with pre-computed Gaussian liquid morph,
 * analytical critically damped spring (omega = 15/s), 90ms press floor,
 * and 1.3s auto-revert. Settled states are 100% crisp; blur exists only in transit.
 */
export function LiquidCopyButton({ text, compact = false, dark = false }: LiquidCopyButtonProps) {
  const W = compact ? 30 : 58;
  const H = compact ? 28 : 28;

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const springRef = useRef<SpringState>({ value: 0, velocity: 0 });
  const targetRef = useRef<number>(0);
  const rafRef = useRef<number>(0);
  const prevRef = useRef<number>(0);
  const holdRef = useRef<number>(0);
  const pressAtRef = useRef<number>(0);
  const releaseTimerRef = useRef<number>(0);
  const tokenRef = useRef<number>(0);

  const [down, setDown] = useState(false);
  const [status, setStatus] = useState('');
  const [failed, setFailed] = useState(false);

  const paint = () => {
    const cv = canvasRef.current;
    if (!cv) return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const pw = Math.round(W * dpr);
    const ph = Math.round(H * dpr);
    if (cv.width !== pw || cv.height !== ph) {
      cv.width = pw;
      cv.height = ph;
    }

    const [setA, setB] = getMasks(W, H, dpr, compact);
    const q = clamp(springRef.current.value);
    const mid = Math.sin(Math.PI * q);
    const lift = 1 + 0.42 * Math.pow(mid, 4);
    const goo = 0.86 * smooth(0, 0.5, mid);
    const wb = smooth(0.28, 0.72, q);
    const wa = 1 - wb;

    const pick = (levels: Float32Array[], amt: number): [Float32Array, Float32Array, number] => {
      const l = smooth(0, 0.6, amt) * LEVELS;
      const idx = Math.min(Math.floor(l), LEVELS - 1);
      return [levels[idx], levels[idx + 1], l - idx];
    };

    const [a0, a1, af] = pick(setA, q);
    const [b0, b1, bf] = pick(setB, 1 - q);

    const img = ctx.createImageData(pw, ph);
    const d = img.data;
    const ink = dark ? 242 : 20;

    for (let i = 0, j = 0; i < a0.length; i++, j += 4) {
      d[j] = ink;
      d[j + 1] = ink;
      d[j + 2] = ink;
      const a = Math.min(
        1,
        lift * (wa * (a0[i] + (a1[i] - a0[i]) * af) + wb * (b0[i] + (b1[i] - b0[i]) * bf)),
      );
      const g = clamp((a - 0.28) * 3.6 + 0.5);
      d[j + 3] = Math.round(255 * (a + (g - a) * goo));
    }
    ctx.putImageData(img, 0, 0);
  };

  const kick = (nextTarget: number) => {
    targetRef.current = nextTarget;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
      springRef.current = { value: nextTarget, velocity: 0 };
      paint();
      return;
    }
    if (rafRef.current) return;
    prevRef.current = performance.now();
    const frame = (now: number) => {
      const dt = Math.max(0, Math.min((now - prevRef.current) / 1000, 1 / 30));
      prevRef.current = now;
      const done = stepCriticallyDamped(springRef.current, targetRef.current, OMEGA, dt);
      paint();
      if (!done) {
        rafRef.current = requestAnimationFrame(frame);
      } else {
        rafRef.current = 0;
      }
    };
    rafRef.current = requestAnimationFrame(frame);
  };

  useEffect(() => {
    paint();
  }, [dark, compact]);

  useEffect(() => {
    return () => {
      cancelAnimationFrame(rafRef.current);
      clearTimeout(holdRef.current);
      clearTimeout(releaseTimerRef.current);
    };
  }, []);

  const handleClick = async () => {
    const mine = ++tokenRef.current;
    clearTimeout(holdRef.current);
    setFailed(false);
    try {
      await nativeCopyToClipboard(text);
    } catch {
      if (mine === tokenRef.current) {
        kick(0);
        setFailed(true);
        setStatus('Copy failed');
      }
      return;
    }
    if (mine !== tokenRef.current) return;
    kick(1);
    setStatus('Copied');
    holdRef.current = window.setTimeout(() => {
      kick(0);
      setStatus('');
    }, HOLD_MS);
  };

  const handleRelease = () => {
    clearTimeout(releaseTimerRef.current);
    const remain = Math.max(0, 90 - (performance.now() - pressAtRef.current));
    releaseTimerRef.current = window.setTimeout(() => setDown(false), remain);
  };

  return (
    <span className="lcopy-wrap">
      <button
        type="button"
        className={`lcopy ${down ? 'down' : ''}`}
        aria-label="Copy"
        onClick={handleClick}
        onPointerDown={() => {
          clearTimeout(releaseTimerRef.current);
          pressAtRef.current = performance.now();
          setDown(true);
        }}
        onPointerUp={handleRelease}
        onPointerLeave={handleRelease}
        onPointerCancel={handleRelease}
        onBlur={handleRelease}
      >
        <span className="lcopy-face" style={{ width: W, height: H }}>
          <svg viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
            <path d={superellipsePillPath(W, H)} />
          </svg>
          <canvas ref={canvasRef} aria-hidden="true" />
        </span>
      </button>
      <span className={`lcopy-status ${failed ? 'fail' : ''}`} role="status">
        {status}
      </span>
    </span>
  );
}
