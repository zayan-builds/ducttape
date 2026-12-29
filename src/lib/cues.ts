export type CueName = 'start' | 'end';

const CUE_URLS: Record<CueName, string> = {
  start: '/cues/start.wav',
  end: '/cues/end.wav',
};

let audioCtx: AudioContext | null = null;
const bufferCache = new Map<CueName, AudioBuffer>();
const loadingPromises = new Map<CueName, Promise<AudioBuffer | null>>();

function getContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  if (!audioCtx) {
    const Ctor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    audioCtx = new Ctor();
  }
  if (audioCtx.state === 'suspended') {
    void audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

async function loadCue(name: CueName): Promise<AudioBuffer | null> {
  if (bufferCache.has(name)) return bufferCache.get(name)!;
  const existing = loadingPromises.get(name);
  if (existing) return existing;

  const p = (async () => {
    try {
      const ctx = getContext();
      if (!ctx) return null;
      const res = await fetch(CUE_URLS[name]);
      if (!res.ok) return null;
      const arr = await res.arrayBuffer();
      const decoded = await ctx.decodeAudioData(arr);
      bufferCache.set(name, decoded);
      return decoded;
    } catch {
      return null;
    }
  })();

  loadingPromises.set(name, p);
  return p;
}

/** Pre-decodes Start and End interaction cues into RAM for <2 ms playback latency. */
export function preloadCues(): void {
  (['start', 'end'] as CueName[]).forEach((name) => {
    void loadCue(name);
  });
}

/** Plays a studio interaction cue immediately via Web Audio API. */
export function playCue(name: CueName, volume = 0.78): void {
  const ctx = getContext();
  if (!ctx) return;

  const playBuffer = (buf: AudioBuffer | null) => {
    if (!buf) return;
    try {
      const src = ctx.createBufferSource();
      const gain = ctx.createGain();
      gain.gain.value = volume;
      src.buffer = buf;
      src.connect(gain);
      gain.connect(ctx.destination);
      src.start(0);
    } catch {
      // ignore playback errors if audio device is locked
    }
  };

  const cached = bufferCache.get(name);
  if (cached) {
    playBuffer(cached);
  } else {
    void loadCue(name).then(playBuffer);
  }
}
