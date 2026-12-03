import { store } from '../state';
import { Compositor } from '../core/compositor';
import { hitRegion, panView, zoomView, regionsFor, defaultViews } from '../core/geometry';
import { radioGain } from '../core/audioMix';
import { getAudioCtx, disablePitchCorrection } from '../core/audioCtx';
import { fmtTime } from '../core/format';
import { OUT_W, OUT_H, type ViewKey } from '../types';
import { h, svgIcon, ICONS } from './dom';
import type { Rect } from '../core/geometry';

type TimeListener = (t: number, playing: boolean) => void;

/**
 * Live-förhandsvisning: videoelement → samma Compositor som exporten använder → canvas.
 * Hanterar uppspelning inom trim-fönstret, ljudmix (Web Audio) och pan/zoom-gester.
 */
export class Preview {
  readonly video: HTMLVideoElement;
  readonly root: HTMLElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private comp = new Compositor();
  private dirty = true;
  private url: string | null = null;
  private musicEl: HTMLAudioElement | null = null;
  private musicUrl: string | null = null;
  private gameGain: GainNode | null = null;
  private musicGain: GainNode | null = null;
  private audioWired = false;
  private timeListeners = new Set<TimeListener>();
  private playBtn: HTMLButtonElement;
  private timeLabel: HTMLElement;
  private safeZone: HTMLElement;
  private regionHint: HTMLElement;
  private lastT = -1;

  constructor() {
    this.video = h('video', { playsInline: true, preload: 'auto', class: 'hidden' });
    this.video.setAttribute('playsinline', '');
    this.video.setAttribute('webkit-playsinline', '');
    disablePitchCorrection(this.video);
    this.canvas = h('canvas', { class: 'preview-canvas', 'aria-label': 'Förhandsvisning 9:16. Dra för att panorera, nyp för att zooma.' });
    this.ctx = this.canvas.getContext('2d', { alpha: false })!;
    this.playBtn = h('button', { type: 'button', class: 'play-btn', 'aria-label': 'Spela/pausa', onclick: () => this.togglePlay() }, svgIcon(ICONS.play, 'w-7 h-7'));
    this.timeLabel = h('div', { class: 'time-chip' }, '0:00.0');
    this.safeZone = h('div', { class: 'safe-zone hidden', 'aria-hidden': 'true' }, h('div', { class: 'sz-bottom' }), h('div', { class: 'sz-right' }));
    this.regionHint = h('div', { class: 'region-hint', 'aria-hidden': 'true' });
    this.root = h(
      'div',
      { class: 'stage' },
      h('div', { class: 'stage-frame' }, this.canvas, this.safeZone, this.regionHint, this.timeLabel, this.playBtn),
      this.video,
    );
    this.bindGestures();
    this.video.addEventListener('seeked', () => (this.dirty = true));
    this.video.addEventListener('loadeddata', () => (this.dirty = true));
    this.video.addEventListener('play', () => this.syncPlayIcon());
    this.video.addEventListener('pause', () => this.syncPlayIcon());
    store.on(() => (this.dirty = true));
    new ResizeObserver(() => this.resize()).observe(this.canvas);
    requestAnimationFrame(this.loop);
  }

  load(file: File) {
    this.pause();
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = URL.createObjectURL(file);
    this.video.src = this.url;
    this.video.load();
  }

  setMusic(file: File | null) {
    this.musicEl?.pause();
    if (this.musicUrl) URL.revokeObjectURL(this.musicUrl);
    this.musicUrl = null;
    if (!file) {
      this.musicEl = null;
      return;
    }
    this.musicUrl = URL.createObjectURL(file);
    if (!this.musicEl) {
      this.musicEl = new Audio();
      this.musicEl.preload = 'auto';
      this.musicWired = false;
    }
    this.musicEl.src = this.musicUrl;
  }
  private musicWired = false;

  setSafeZone(on: boolean) {
    this.safeZone.classList.toggle('hidden', !on);
  }

  onTime(l: TimeListener) {
    this.timeListeners.add(l);
    return () => this.timeListeners.delete(l);
  }

  get currentTime() {
    return this.video.currentTime || 0;
  }

  get playing() {
    return !this.video.paused && !this.video.ended;
  }

  seek(t: number) {
    const d = this.video.duration || store.get().media?.duration || 0;
    this.video.currentTime = Math.max(0, Math.min(d, t));
    this.dirty = true;
    this.syncMusic(true);
    this.emitTime();
  }

  /** Ansluter video + musik till Web Audio (måste ske i en användargest p.g.a. iOS). */
  private wireAudio() {
    try {
      const ac = getAudioCtx();
      if (!this.audioWired) {
        this.gameGain = ac.createGain();
        ac.createMediaElementSource(this.video).connect(this.gameGain).connect(ac.destination);
        this.audioWired = true;
      }
      if (this.musicEl && !this.musicWired) {
        this.musicGain = ac.createGain();
        ac.createMediaElementSource(this.musicEl).connect(this.musicGain).connect(ac.destination);
        this.musicWired = true;
      }
    } catch (err) {
      console.warn('[preview] Web Audio kunde inte kopplas in, använder elementvolym', err);
    }
  }

  async play() {
    const p = store.get();
    if (!p.media) return;
    this.wireAudio();
    const t = this.video.currentTime;
    if (t < p.trimStart - 0.05 || t >= p.trimEnd - 0.05) this.video.currentTime = p.trimStart;
    try {
      await this.video.play();
    } catch (err) {
      console.warn(err);
    }
    this.syncMusic(true);
  }

  pause() {
    this.video.pause();
    this.musicEl?.pause();
  }

  togglePlay() {
    if (this.playing) this.pause();
    else void this.play();
  }

  private syncPlayIcon() {
    this.playBtn.replaceChildren(svgIcon(this.playing ? ICONS.pause : ICONS.play, 'w-7 h-7'));
    this.playBtn.classList.toggle('is-playing', this.playing);
  }

  private syncMusic(force = false) {
    const m = this.musicEl;
    const s = store.get().music;
    if (!m || !s) return;
    const p = store.get();
    // Musiken går i utdatatid (oberoende av slow-motion i videon)
    const want = s.offset + store.timeMap().toOutput(this.video.currentTime);
    const inside = this.video.currentTime >= p.trimStart && want >= 0 && want < (m.duration || s.duration);
    if (!this.playing || !inside) {
      if (!m.paused) m.pause();
      if (force && want >= 0) m.currentTime = Math.max(0, want);
      return;
    }
    if (force || Math.abs(m.currentTime - want) > 0.25) m.currentTime = want;
    if (m.paused) void m.play().catch(() => {});
  }

  private applyGain() {
    const p = store.get();
    const t = this.video.currentTime;
    const map = store.timeMap();
    const muteSlow = p.slowmo.enabled && p.slowmo.audio === 'mute';
    const g = p.gameVolume * radioGain(p.ranges, t) * (muteSlow ? 1 - map.slowAmount(t) : 1);
    if (this.gameGain) {
      const ac = this.gameGain.context;
      this.gameGain.gain.setTargetAtTime(g, ac.currentTime, 0.015);
    } else {
      this.video.volume = Math.max(0, Math.min(1, g));
    }
    const mv = p.music?.volume ?? 0;
    if (this.musicGain) this.musicGain.gain.setTargetAtTime(mv, this.musicGain.context.currentTime, 0.02);
    else if (this.musicEl) this.musicEl.volume = Math.max(0, Math.min(1, mv));
  }

  private emitTime() {
    const t = this.video.currentTime;
    const map = store.timeMap();
    const slow = map.rateAt(t) < 1 ? ` · ${map.rateAt(t)}×` : '';
    this.timeLabel.textContent = `${fmtTime(Math.max(0, map.toOutput(t)))} / ${fmtTime(map.duration)}${slow}`;
    for (const l of this.timeListeners) l(t, this.playing);
  }

  private resize() {
    const r = this.canvas.getBoundingClientRect();
    if (!r.width) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.min(720, Math.round(r.width * dpr));
    const hgt = Math.round((w * OUT_H) / OUT_W);
    if (this.canvas.width !== w || this.canvas.height !== hgt) {
      this.canvas.width = w;
      this.canvas.height = hgt;
      this.dirty = true;
    }
  }

  private loop = () => {
    requestAnimationFrame(this.loop);
    const p = store.get();
    if (!p.media) return;
    const t = this.video.currentTime;
    // Slow-motion: videoelementets hastighet följer tidsmappningen (samma som exporten)
    const rate = store.timeMap().rateAt(t);
    if (Math.abs(this.video.playbackRate - rate) > 1e-3) this.video.playbackRate = rate;
    if (this.playing) {
      if (t >= p.trimEnd || t < p.trimStart - 0.25) {
        this.video.currentTime = p.trimStart;
        this.syncMusic(true);
      }
      this.applyGain();
      this.syncMusic();
      this.dirty = true;
    }
    if (t !== this.lastT) {
      this.lastT = t;
      this.emitTime();
    }
    if (!this.dirty) return;
    this.dirty = false;
    const v = this.video;
    const src = v.readyState >= 2 && v.videoWidth ? { img: v, w: v.videoWidth, h: v.videoHeight } : null;
    this.comp.drawFrame(this.ctx, this.canvas.width, this.canvas.height, src, store.liveSpec(), t);
  };

  /* --------------------------- Gester --------------------------- */

  private toDesign(e: { clientX: number; clientY: number }) {
    const r = this.canvas.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * OUT_W, y: ((e.clientY - r.top) / r.height) * OUT_H };
  }

  private showRegion(rect: Rect | null) {
    if (!rect) {
      this.regionHint.style.opacity = '0';
      return;
    }
    this.regionHint.style.opacity = '1';
    this.regionHint.style.top = `${(rect.y / OUT_H) * 100}%`;
    this.regionHint.style.height = `${(rect.h / OUT_H) * 100}%`;
  }

  private bindGestures() {
    const c = this.canvas;
    const pts = new Map<number, { x: number; y: number }>();
    let region: { key: ViewKey; rect: Rect } | null = null;
    let moved = false;
    let downAt = 0;
    let lastTap = 0;
    let pinchPrev: { d: number; mx: number; my: number } | null = null;

    const media = () => store.get().media;
    const pinchState = () => {
      const [a, b] = [...pts.values()];
      return { d: Math.hypot(a.x - b.x, a.y - b.y), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
    };

    c.addEventListener('pointerdown', (e) => {
      if (!media()) return;
      c.setPointerCapture(e.pointerId);
      const p = this.toDesign(e);
      pts.set(e.pointerId, p);
      if (pts.size === 1) {
        region = hitRegion(store.get().mode, p.y);
        moved = false;
        downAt = performance.now();
        this.showRegion(store.get().mode === 'split' ? region.rect : null);
      } else if (pts.size === 2) {
        pinchPrev = pinchState();
        moved = true;
      }
    });

    c.addEventListener('pointermove', (e) => {
      const prev = pts.get(e.pointerId);
      const m = media();
      if (!prev || !m || !region) return;
      const p = this.toDesign(e);
      pts.set(e.pointerId, p);
      const proj = store.get();
      const view = proj.views[region.key];
      if (pts.size === 1) {
        const dx = p.x - prev.x;
        const dy = p.y - prev.y;
        if (!moved && Math.hypot(dx, dy) < 4) {
          pts.set(e.pointerId, prev);
          return;
        }
        moved = true;
        store.setView(region.key, panView(m.width, m.height, region.rect, view, region.key, dx, dy));
      } else if (pts.size === 2 && pinchPrev) {
        const cur = pinchState();
        let v = zoomView(m.width, m.height, region.rect, view, region.key, cur.d / Math.max(1, pinchPrev.d), cur.mx, cur.my);
        v = panView(m.width, m.height, region.rect, v, region.key, cur.mx - pinchPrev.mx, cur.my - pinchPrev.my);
        store.setView(region.key, v);
        pinchPrev = cur;
      }
    });

    const end = (e: PointerEvent) => {
      if (!pts.has(e.pointerId)) return;
      pts.delete(e.pointerId);
      if (pts.size < 2) pinchPrev = null;
      if (pts.size === 0) {
        const now = performance.now();
        if (!moved && now - downAt < 300) {
          if (now - lastTap < 320 && region) {
            this.resetView(region.key);
            lastTap = 0;
          } else {
            lastTap = now;
            this.togglePlay();
          }
        }
        this.showRegion(null);
        region = null;
      }
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);

    c.addEventListener(
      'wheel',
      (e) => {
        const m = media();
        if (!m) return;
        e.preventDefault();
        const p = this.toDesign(e);
        const reg = hitRegion(store.get().mode, p.y);
        const f = Math.exp(-e.deltaY * 0.0015);
        store.setView(reg.key, zoomView(m.width, m.height, reg.rect, store.get().views[reg.key], reg.key, f, p.x, p.y));
      },
      { passive: false },
    );
  }

  resetView(key?: ViewKey) {
    const m = store.get().media;
    if (!m) return;
    const d = defaultViews(m.width, m.height);
    const keys = key ? [key] : regionsFor(store.get().mode).map((r) => r.key);
    for (const k of keys) store.setView(k, d[k]);
  }
}
