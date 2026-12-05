import type { SlowMoSettings } from '../types';

interface Seg {
  /** källtid start/slut */
  s0: number;
  s1: number;
  /** utdatatid vid s0 */
  o0: number;
  /** uppspelningshastighet (1 = normal, 0.5 = halv fart) */
  rate: number;
}

/**
 * Styckvis linjär mappning mellan källtid (originalklippet) och utdatatid (färdig Short).
 * I ett slow-motion-segment med hastighet r motsvarar 1 s källa 1/r s utdata.
 * Samma mappning används av förhandsvisning, compositor, export-worker och ljudmix,
 * vilket är det som garanterar att bild och ljud aldrig glider isär.
 */
export class TimeMap {
  readonly t0: number;
  readonly t1: number;
  readonly duration: number;
  readonly segs: Seg[];
  /** Slow-motion-intervall i källtid (null om inget) */
  readonly slow: { a: number; b: number; rate: number } | null;

  constructor(t0: number, t1: number, slow?: SlowMoSettings | null) {
    this.t0 = t0;
    this.t1 = Math.max(t0, t1);
    let a = 0;
    let b = 0;
    const active = !!slow && slow.enabled && slow.speed > 0 && slow.speed < 1;
    if (active) {
      a = slow!.mode === 'all' ? t0 : Math.max(t0, Math.min(this.t1, slow!.start));
      b = slow!.mode === 'all' ? this.t1 : Math.max(t0, Math.min(this.t1, slow!.end));
    }
    const segs: Seg[] = [];
    let o = 0;
    const push = (s0: number, s1: number, rate: number) => {
      if (s1 - s0 <= 1e-6) return;
      segs.push({ s0, s1, o0: o, rate });
      o += (s1 - s0) / rate;
    };
    if (active && b - a >= 0.05) {
      push(t0, a, 1);
      push(a, b, slow!.speed);
      push(b, this.t1, 1);
      this.slow = { a, b, rate: slow!.speed };
    } else {
      push(t0, this.t1, 1);
      this.slow = null;
    }
    if (!segs.length) segs.push({ s0: t0, s1: t0, o0: 0, rate: 1 });
    this.segs = segs;
    this.duration = o;
  }

  /** Källtid → utdatatid. Utanför trim extrapoleras med normal hastighet. */
  toOutput(t: number): number {
    if (t <= this.t0) return t - this.t0;
    if (t >= this.t1) return this.duration + (t - this.t1);
    for (const s of this.segs) if (t < s.s1) return s.o0 + (t - s.s0) / s.rate;
    return this.duration;
  }

  /** Utdatatid → källtid. Utanför [0, duration] extrapoleras med normal hastighet. */
  toSource(o: number): number {
    if (o <= 0) return this.t0 + o;
    if (o >= this.duration) return this.t1 + (o - this.duration);
    for (const s of this.segs) {
      const oe = s.o0 + (s.s1 - s.s0) / s.rate;
      if (o < oe) return s.s0 + (o - s.o0) * s.rate;
    }
    return this.t1;
  }

  rateAt(t: number): number {
    return this.slow && t >= this.slow.a && t < this.slow.b ? this.slow.rate : 1;
  }

  /** 0..1: hur mycket "inne i" slow-motion (mjuk 60 ms kant) – används för att tysta ljudet. */
  slowAmount(t: number, fade = 0.06): number {
    if (!this.slow) return 0;
    const { a, b } = this.slow;
    if (t < a - fade || t > b + fade) return 0;
    return Math.max(0, Math.min(1, Math.min(t - (a - fade), b + fade - t) / fade));
  }
}

export function timeMapFor(spec: { trimStart: number; trimEnd: number; slowmo?: SlowMoSettings | null }): TimeMap {
  return new TimeMap(spec.trimStart, spec.trimEnd, spec.slowmo);
}

/**
 * Flera klipp efter varandra. Varje klipp har sin egen TimeMap (trim + slow-motion);
 * klipp k börjar på utdatatid offsets[k]. Används av förhandsvisning, export och ljudmix.
 */
export class Sequence {
  readonly maps: TimeMap[];
  readonly offsets: number[];
  readonly duration: number;

  constructor(clips: readonly { trimStart: number; trimEnd: number; slowmo?: SlowMoSettings | null }[]) {
    this.maps = clips.map((c) => new TimeMap(c.trimStart, c.trimEnd, c.slowmo));
    this.offsets = [];
    let o = 0;
    for (const m of this.maps) {
      this.offsets.push(o);
      o += m.duration;
    }
    this.duration = o;
  }

  get length() {
    return this.maps.length;
  }

  /** Källtid i klipp i → utdatatid i hela sekvensen. */
  toGlobal(i: number, tSrc: number): number {
    if (!this.maps[i]) return 0;
    return this.offsets[i] + this.maps[i].toOutput(tSrc);
  }

  /** Vilket klipp som syns vid utdatatid o (sista klippet för o ≥ duration). */
  indexAt(o: number, hint = 0): number {
    const n = this.maps.length;
    if (!n) return -1;
    let i = Math.max(0, Math.min(n - 1, hint));
    while (i > 0 && o < this.offsets[i]) i--;
    while (i < n - 1 && o >= this.offsets[i + 1]) i++;
    return i;
  }

  /** Utdatatid → klipp + källtid i klippet. */
  locate(o: number, hint = 0): { i: number; local: number; tSrc: number } {
    const i = this.indexAt(o, hint);
    const local = o - this.offsets[i];
    const m = this.maps[i];
    return { i, local, tSrc: Math.min(m.t1, m.toSource(local)) };
  }
}
