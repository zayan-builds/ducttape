export interface SpringState {
  value: number;
  velocity: number;
}

/**
 * Exact closed-form analytical solution for a critically damped spring.
 * Preserves position and velocity when retargeted mid-flight and exhibits
 * zero integration drift across 60 Hz, 120 Hz, and 144 Hz displays.
 */
export function stepCriticallyDamped(
  state: SpringState,
  target: number,
  omega: number,
  dt: number,
): boolean {
  const x = state.value - target;
  const c = state.velocity + omega * x;
  const e = Math.exp(-omega * dt);
  state.value = target + (x + c * dt) * e;
  state.velocity = (state.velocity - omega * c * dt) * e;

  if (Math.abs(state.value - target) < 0.003 && Math.abs(state.velocity) < 0.05) {
    state.value = target;
    state.velocity = 0;
    return true;
  }
  return false;
}

/**
 * Smooth Gaussian bell-curve envelope for the 11 micro-pill voice bars.
 */
export const BAR_COUNT = 11;
export const BAR_CENTER = 5;

export const BAR_ENVELOPE: readonly number[] = Array.from({ length: BAR_COUNT }, (_, i) => {
  const d = (i - BAR_CENTER) / 3.35;
  return 0.30 + 0.70 * Math.exp(-d * d);
});

/**
 * Generates an exact superellipse(1.4) SVG path (exponent 2^1.4 ~= 2.639)
 * with continuous curvature at the transitions between straight edges and rounded ends.
 */
export function superellipsePillPath(width: number, height: number, exp = Math.pow(2, 1.4)): string {
  const r = height / 2;
  const e = 2 / exp;
  const pts: string[] = [];
  const ends: Array<[number, number]> = [
    [width - r, -90],
    [r, 90],
  ];
  for (const [cx, a0] of ends) {
    for (let i = 0; i <= 48; i++) {
      const a = ((a0 + (i * 180) / 48) * Math.PI) / 180;
      const c = Math.cos(a);
      const s = Math.sin(a);
      const px = cx + r * Math.sign(c) * Math.pow(Math.abs(c), e);
      const py = r + r * Math.sign(s) * Math.pow(Math.abs(s), e);
      pts.push(`${px.toFixed(2)} ${py.toFixed(2)}`);
    }
  }
  return `M${pts.join('L')}Z`;
}
