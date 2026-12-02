import type { Marker, MarkerKind } from '../types';

/**
 * Strömmande action-detektor för spelljud.
 *
 * Metod (heuristisk DSP, ingen ML):
 *  1. Signalen delas i tre band med RBJ-biquadfilter: bas (<160 Hz), full, diskant (>3 kHz).
 *  2. Energi (dB) räknas per 10 ms-hopp för varje band.
 *  3. Onset-styrka = positiv energiökning mot de närmast föregående 50 ms (flerbands "spectral flux light").
 *  4. Kandidater = lokala onset-toppar som både sticker ut statistiskt och är tydligt högre än
 *     omgivningens ljudnivå (rörligt 4 s-medel).
 *  5. Klassning på klangfärg + avklingning: explosion = basrik + lång avklingning, skottlossning = kort,
 *     diskantrik transient (ofta i salvor), krasch = bredbandig med medellång avklingning.
 *
 * Allt hålls i små Float32-buffertar (≈ 3 värden per 10 ms), så även långa klipp ryms i minnet.
 */

class Biquad {
  private b0 = 0;
  private b1 = 0;
  private b2 = 0;
  private a1 = 0;
  private a2 = 0;
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;

  constructor(type: 'lowpass' | 'highpass', freq: number, sr: number, q = Math.SQRT1_2) {
    const w0 = (2 * Math.PI * Math.min(freq, sr * 0.45)) / sr;
    const cos = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    const a0 = 1 + alpha;
    if (type === 'lowpass') {
      this.b0 = (1 - cos) / 2 / a0;
      this.b1 = (1 - cos) / a0;
      this.b2 = (1 - cos) / 2 / a0;
    } else {
      this.b0 = (1 + cos) / 2 / a0;
      this.b1 = -(1 + cos) / a0;
      this.b2 = (1 + cos) / 2 / a0;
    }
    this.a1 = (-2 * cos) / a0;
    this.a2 = (1 - alpha) / a0;
  }

  step(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }
}

class GrowArray {
  data = new Float32Array(4096);
  length = 0;
  push(v: number) {
    if (this.length === this.data.length) {
      const n = new Float32Array(this.data.length * 2);
      n.set(this.data);
      this.data = n;
    }
    this.data[this.length++] = v;
  }
  view() {
    return this.data.subarray(0, this.length);
  }
}

export interface DetectionResult {
  markers: Marker[];
  /** Ljudintensitet 0..1, jämnt samplad över hela spåret */
  energy: Float32Array;
  hop: number;
}

const HOP_SEC = 0.01;
const toDb = (e: number) => 10 * Math.log10(e + 1e-10);

export class ActionDetector {
  private hopLen: number;
  private low: Biquad;
  private low2: Biquad;
  private high: Biquad;
  private accFull = 0;
  private accLow = 0;
  private accHigh = 0;
  private n = 0;
  private full = new GrowArray();
  private lowE = new GrowArray();
  private highE = new GrowArray();
  /** Källtid för första hoppet */
  startTime = 0;

  readonly sampleRate: number;

  constructor(sampleRate: number) {
    this.sampleRate = sampleRate;
    this.hopLen = Math.max(1, Math.round(sampleRate * HOP_SEC));
    this.low = new Biquad('lowpass', 160, sampleRate);
    this.low2 = new Biquad('lowpass', 160, sampleRate);
    this.high = new Biquad('highpass', 3000, sampleRate);
  }

  push(mono: Float32Array) {
    const hop = this.hopLen;
    for (let i = 0; i < mono.length; i++) {
      const x = mono[i];
      const l = this.low2.step(this.low.step(x));
      const h = this.high.step(x);
      this.accFull += x * x;
      this.accLow += l * l;
      this.accHigh += h * h;
      if (++this.n === hop) {
        this.full.push(toDb(this.accFull / hop));
        this.lowE.push(toDb(this.accLow / hop));
        this.highE.push(toDb(this.accHigh / hop));
        this.accFull = this.accLow = this.accHigh = 0;
        this.n = 0;
      }
    }
  }

  get processedSeconds() {
    return this.full.length * HOP_SEC;
  }

  finish(totalDuration: number, energyPoints = 600): DetectionResult {
    const F = this.full.view();
    const L = this.lowE.view();
    const Hh = this.highE.view();
    const N = F.length;
    const empty: DetectionResult = { markers: [], energy: new Float32Array(energyPoints), hop: HOP_SEC };
    if (N < 50) return empty;

    // Bakgrundsnivå: rörligt medel över ±2 s via prefixsummor
    const pre = new Float64Array(N + 1);
    for (let i = 0; i < N; i++) pre[i + 1] = pre[i] + F[i];
    const W = Math.round(2 / HOP_SEC);
    const bg = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const a = Math.max(0, i - W);
      const b = Math.min(N, i + W);
      bg[i] = (pre[b] - pre[a]) / (b - a);
    }

    // Onset-styrka per band
    const onset = new Float32Array(N);
    const diff = (arr: Float32Array, i: number) => {
      let m = 0;
      let c = 0;
      for (let k = 1; k <= 5 && i - k >= 0; k++) {
        m += arr[i - k];
        c++;
      }
      return c ? Math.max(0, arr[i] - m / c) : 0;
    };
    let sum = 0;
    let sum2 = 0;
    for (let i = 0; i < N; i++) {
      const o = 0.4 * diff(F, i) + 0.35 * diff(L, i) + 0.25 * diff(Hh, i);
      onset[i] = o;
      sum += o;
      sum2 += o * o;
    }
    const mean = sum / N;
    const std = Math.sqrt(Math.max(0, sum2 / N - mean * mean));
    const thr = mean + 2.2 * std;

    // Ljudlöst klipp?
    let maxDb = -200;
    for (let i = 0; i < N; i++) if (F[i] > maxDb) maxDb = F[i];
    if (maxDb < -70) return empty;

    // Utjämnad envelope (±20 ms) – stabilare avklingningsmått när t.ex. basljud svävar
    const Fs = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const a = Math.max(0, i - 2);
      const b = Math.min(N, i + 3);
      Fs[i] = (pre[b] - pre[a]) / (b - a);
    }

    type Cand = { i: number; kind: MarkerKind; score: number; decay: number };
    const cands: Cand[] = [];
    const R = 6; // ±60 ms lokal topp (skott i salvor ligger ofta ~100 ms isär)
    for (let i = 5; i < N - 5; i++) {
      const o = onset[i];
      if (o < thr || o < 4) continue;
      let isMax = true;
      for (let k = Math.max(0, i - R); k <= Math.min(N - 1, i + R); k++) {
        if (onset[k] > o) {
          isMax = false;
          break;
        }
      }
      if (!isMax) continue;
      // topp inom 100 ms
      let peak = -200;
      let pi = i;
      for (let k = i; k < Math.min(N, i + 10); k++) if (F[k] > peak) ((peak = F[k]), (pi = k));
      const excess = peak - bg[i];
      if (excess < 6 || peak < maxDb - 40) continue;
      // avklingning till -12 dB under utjämnad topp
      let sp = -200;
      let spi = i;
      for (let k = i; k < Math.min(N, i + 12); k++) if (Fs[k] > sp) ((sp = Fs[k]), (spi = k));
      let d = spi;
      while (d < N - 1 && d - spi < 150 && Fs[d] > sp - 12) d++;
      const decay = (d - spi) * HOP_SEC;
      let lowShare = 0;
      let cnt = 0;
      for (let k = pi; k < Math.min(N, pi + 30); k++, cnt++) lowShare += L[k] - F[k];
      lowShare /= Math.max(1, cnt);
      let highShare = 0;
      cnt = 0;
      for (let k = i; k < Math.min(N, i + 5); k++, cnt++) highShare += Hh[k] - F[k];
      highShare /= Math.max(1, cnt);

      let kind: MarkerKind;
      if (lowShare > -8 && decay >= 0.3) kind = 'explosion';
      else if (decay < 0.12 && highShare > -14) kind = 'gunfire';
      else if (decay >= 0.12 && highShare > -16) kind = 'crash';
      else kind = 'impact';
      const weight = kind === 'explosion' ? 1.35 : kind === 'crash' ? 1.15 : kind === 'gunfire' ? 1 : 0.8;
      const score = excess * (1 + o / 20) * weight;
      cands.push({ i, kind, score, decay });
    }

    // Slå ihop skottsalvor (skott inom 0.45 s)
    const merged: Marker[] = [];
    let lastShotT = -10;
    for (const c of cands) {
      const t = this.startTime + c.i * HOP_SEC;
      const last = merged[merged.length - 1];
      if (last && last.kind === 'gunfire' && c.kind === 'gunfire' && t - lastShotT < 0.5) {
        last.count++;
        last.score = Math.max(last.score, c.score) + 1.5;
        lastShotT = t;
        continue;
      }
      if (c.kind === 'gunfire') lastShotT = t;
      merged.push({ id: '', t, kind: c.kind, score: c.score, count: 1 });
    }

    // Non-max suppression inom 1.2 s
    const sorted = [...merged].sort((a, b) => b.score - a.score);
    const kept: Marker[] = [];
    for (const m of sorted) {
      if (kept.some((k) => Math.abs(k.t - m.t) < 1.2)) continue;
      kept.push(m);
      if (kept.length >= 24) break;
    }
    kept.sort((a, b) => a.t - b.t);
    kept.forEach((m, i) => (m.id = `m${i}`));

    // Energikurva för tidslinjen
    const energy = new Float32Array(energyPoints);
    const dur = Math.max(totalDuration, N * HOP_SEC);
    const floorDb = Math.max(maxDb - 45, -80);
    for (let p = 0; p < energyPoints; p++) {
      const a = Math.floor(((p / energyPoints) * dur - this.startTime) / HOP_SEC);
      const b = Math.floor((((p + 1) / energyPoints) * dur - this.startTime) / HOP_SEC);
      let m = -200;
      for (let k = Math.max(0, a); k < Math.min(N, Math.max(b, a + 1)); k++) if (F[k] > m) m = F[k];
      energy[p] = Math.max(0, Math.min(1, (m - floorDb) / (maxDb - floorDb)));
    }
    return { markers: kept, energy, hop: HOP_SEC };
  }
}

/** Nedmixning av planara kanaler till mono. */
export function downmix(channels: Float32Array[], frames: number, out?: Float32Array): Float32Array {
  const mono = out && out.length >= frames ? out.subarray(0, frames) : new Float32Array(frames);
  const n = channels.length;
  if (n === 1) {
    mono.set(channels[0].subarray(0, frames));
    return mono;
  }
  const inv = 1 / n;
  for (let i = 0; i < frames; i++) {
    let s = 0;
    for (let c = 0; c < n; c++) s += channels[c][i];
    mono[i] = s * inv;
  }
  return mono;
}
