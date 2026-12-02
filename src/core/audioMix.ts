import type { RadioRange } from '../types';

export const RANGE_FADE = 0.08;

/**
 * Förstärkning (0..1) från radioskydds-intervallen vid källtid t.
 * Mjuka övergångar (80 ms) undviker klickljud vid in-/utgång.
 */
export function radioGain(ranges: RadioRange[], t: number, fade = RANGE_FADE): number {
  let g = 1;
  for (const r of ranges) {
    if (t < r.start - fade || t > r.end + fade) continue;
    const target = r.mode === 'mute' ? 0 : Math.max(0, Math.min(1, r.level));
    const f = Math.max(0, Math.min(1, Math.min(t - (r.start - fade), r.end + fade - t) / fade));
    const gr = 1 - f * (1 - target);
    if (gr < g) g = gr;
  }
  return g;
}

/** Mjuk klippning ovanför 0.9 (tanh-knä) så att mixen aldrig klipper hårt. Max ±1. */
export function softClip(x: number): number {
  const a = Math.abs(x);
  if (a <= 0.9) return x;
  return Math.sign(x) * (0.9 + 0.1 * Math.tanh((a - 0.9) / 0.1));
}
