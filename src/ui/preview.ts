import { store } from '../state';
import { Compositor } from '../core/compositor';
import { hitRegion, panView, zoomView, regionsFor, defaultViews } from '../core/geometry';
import { radioGain } from '../core/audioMix';
import { getAudioCtx, disablePitchCorrection } from '../core/audioCtx';
import { fmtTime } from '../core/format';
import { OUT_W, OUT_H, type ViewKey, type ClipData } from '../types';
import { TimeMap } from '../core/timemap';
import { h, svgIcon, ICONS } from './dom';
import type { Rect } from '../core/geometry';

type TimeListener = (t: number, playing: boolean) => void;

/**
 * Live-förhandsvisning: videoelement → samma Compositor som exporten använder → canvas.
 * Hanterar uppspelning inom trim-fönstret, ljudmix (Web Audio) och pan/zoom-gester.
 *
 * Flera klipp: två videoelement. Det ena visar det aktiva klippet, det andra har nästa klipp
 * förladdat och framsökt till dess trim-start. Vid klippgränsen byts elementen direkt, så att
 * sekvensen spelas sömlöst (ingen laddning/svart bild mellan klippen).
 */
export class Preview {
  readonly root: HTMLElement;
  private els: [HTMLVideoElement, HTMLVideoElement];
  private cur = 0;
  /** Vilket klipp (id) som är laddat i respektive element */
  private loaded: [string | null, string | null] = [null, null];
  private urls: [string | null, string | null] = [null, null];
  private elGains: [GainNode | null, GainNode | null] = [null, null];
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private comp = new Compositor();
  private dirty = true;
  private musicEl: HTMLAudioElement | null = null;
  private musicUrl: string | null = null;
  private musicGain: GainNode | null = null;
  private audioWired = false;
  private timeListeners = new Set<TimeListener>();
  private playBtn: HTMLButtonElement;
  private timeLabel: HTMLElement;
  private safeZone: HTMLElement;
  private regionHint: HTMLElement;
  private lastT = -1;
  /** Spela upp så snart det aktiva elementet laddat och sökt fram (vid byte utan förladdning) */
  private playWhenReady = false;

  constructor() {
    const mk = () => {
      const v = h('video', { playsInline: true, preload: 'auto', class: 'hidden' });
      v.setAttribute('playsinline', '');
      v.setAttribute('webkit-playsinline', '');
      disablePitchCorrection(v);
      v.addEventListener('seeked', () => (this.dirty = true));
      v.addEventListener('loadeddata', () => (this.dirty = true));
      v.addEventListener('play', () => this.syncPlayIcon());
      v.addEventListener('pause', () => this.syncPlayIcon());
      return v;
    };
    this.els = [mk(), mk()];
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
      ...this.els,
    );
    this.bindGestures();
    store.on((_p, reason) => {
      this.dirty = true;
      this.lastT = -1; // tidschippet (total längd, klipp x/y) kan ha ändrats även utan att spelhuvudet rört sig
      if (reason === 'media' || reason === 'clips') this.syncClip();
    });
    new ResizeObserver(() => this.resize()).observe(this.canvas);
    requestAnimationFrame(this.loop);
  }

  /** Elementet som visar det aktiva klippet */
  get video(): HTMLVideoElement {
    return this.els[this.cur];
  }

  private get standby(): HTMLVideoElement {
    return this.els[1 - this.cur];
  }

  /** Laddar ett klipp i element i och söker fram till dess trim-start. */
  private loadInto(i: number, clip: ClipData) {
    const el = this.els[i];
    const file = store.fileOf(clip.id);
    if (!file) return;
    if (this.urls[i]) URL.revokeObjectURL(this.urls[i]!);
    this.urls[i] = URL.createObjectURL(file);
    this.loaded[i] = clip.id;
    el.pause();
    el.src = this.urls[i]!;
    el.load();
    el.addEventListener(
      'loadedmetadata',
      () => {
        if (this.loaded[i] !== clip.id) return;
        el.currentTime = clip.trimStart;
        if (i === this.cur && this.playWhenReady) {
          el.addEventListener('seeked', () => this.resumeIfWanted(el), { once: true });
        }
      },
      { once: true },
    );
  }

  private resumeIfWanted(el: HTMLVideoElement) {
    if (!this.playWhenReady || el !== this.video) return;
    this.playWhenReady = false;
    void el.play().catch(() => {});
    this.syncMusic(true);
  }

  /** Ser till att det aktiva klippet visas (byter till förladdat element om det redan finns där). */
  private syncClip() {
    const clip = store.activeClip();
    if (!clip) {
      this.pause();
      return;
    }
    if (this.loaded[this.cur] === clip.id) return;
    const wasPlaying = this.playing;
    this.video.pause();
    if (this.loaded[1 - this.cur] === clip.id) {
      this.cur = 1 - this.cur;
      if (this.video.readyState >= 1 && Math.abs(this.video.currentTime - clip.trimStart) > 0.05) this.video.currentTime = clip.trimStart;
      if (wasPlaying) void this.video.play().catch(() => {});
    } else {
      this.playWhenReady = wasPlaying;
      this.loadInto(this.cur, clip);
    }
    this.syncPlayIcon();
    this.dirty = true;
  }

  /** Förladda nästa klipp i det lediga elementet. */
  private preloadNext() {
    const clips = store.clips;
    if (clips.length < 2) return;
    const next = clips[(store.get().active + 1) % clips.length];
    const sb = 1 - this.cur;
    const el = this.els[sb];
    if (this.loaded[sb] !== next.id) return this.loadInto(sb, next);
    if (el.readyState >= 1 && !el.seeking && el.paused && Math.abs(el.currentTime - next.trimStart) > 0.04) el.currentTime = next.trimStart;
  }

  /** Klippgräns under uppspelning: byt till nästa klipp (sista → första, sekvensen loopar). */
  private advance() {
    const n = store.clips.length;
    const nextIdx = (store.get().active + 1) % n;
    const next = store.clips[nextIdx];
    const old = this.video;
    const sb = 1 - this.cur;
    const ready = this.loaded[sb] === next.id && this.els[sb].readyState >= 2 && Math.abs(this.els[sb].currentTime - next.trimStart) < 0.1;
    if (ready) {
      this.cur = sb;
      this.video.playbackRate = new TimeMap(next.trimStart, next.trimEnd, next.slowmo).rateAt(next.trimStart);
      this.applyGain();
      void this.video.play().catch(() => {});
      old.pause();
      store.setActive(nextIdx); // syncClip ser att klippet redan är laddat
    } else {
      this.playWhenReady = true;
      store.setActive(nextIdx);
    }
    this.syncMusic(true);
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
    return (!this.video.paused && !this.video.ended) || this.playWhenReady;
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
        // Egen gain per element: det element som inte visas hålls alltid tyst
        this.els.forEach((el, i) => {
          const g = ac.createGain();
          g.gain.value = 0;
          ac.createMediaElementSource(el).connect(g).connect(ac.destination);
          this.elGains[i] = g;
        });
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
    this.applyGain();
    // iOS: lås upp även reservelementet i gesten (tyst via sin gain), så att klippbytet får spela ljud
    const sb = this.standby;
    if (sb.src && sb.paused) {
      const pr = sb.play();
      if (pr) pr.then(() => sb !== this.video && sb.pause()).catch(() => {});
    }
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
    this.playWhenReady = false;
    for (const el of this.els) el.pause();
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
    // Musiken går i utdatatid för hela sekvensen (oberoende av slow-motion i videon)
    const want = s.offset + store.toGlobal(this.video.currentTime);
    const inside = this.video.currentTime >= p.trimStart - 0.05 && want >= 0 && want < (m.duration || s.duration);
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
    this.els.forEach((el, i) => {
      const gi = i === this.cur ? g : 0;
      const node = this.elGains[i];
      if (node) node.gain.setTargetAtTime(gi, node.context.currentTime, i === this.cur ? 0.015 : 0.002);
      else el.volume = Math.max(0, Math.min(1, gi));
    });
    const mv = p.music?.volume ?? 0;
    if (this.musicGain) this.musicGain.gain.setTargetAtTime(mv, this.musicGain.context.currentTime, 0.02);
    else if (this.musicEl) this.musicEl.volume = Math.max(0, Math.min(1, mv));
  }

  private emitTime() {
    const t = this.video.currentTime;
    const map = store.timeMap();
    const seq = store.sequence();
    const slow = map.rateAt(t) < 1 ? ` · ${map.rateAt(t)}×` : '';
    const n = seq.length;
    const clipTag = n > 1 ? ` · klipp ${store.get().active + 1}/${n}` : '';
    this.timeLabel.textContent = `${fmtTime(Math.max(0, store.toGlobal(t)))} / ${fmtTime(seq.duration)}${clipTag}${slow}`;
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
    const v = this.video;
    const t = v.currentTime;
    // Slow-motion: videoelementets hastighet följer tidsmappningen (samma som exporten)
    const rate = store.timeMap().rateAt(t);
    if (Math.abs(v.playbackRate - rate) > 1e-3) v.playbackRate = rate;
    if (!v.paused && !v.ended) {
      if (t >= p.trimEnd || v.ended) {
        if (store.clips.length > 1) this.advance();
        else {
          v.currentTime = p.trimStart;
          this.syncMusic(true);
        }
      } else if (t < p.trimStart - 0.25) {
        v.currentTime = p.trimStart;
        this.syncMusic(true);
      }
      this.applyGain();
      this.syncMusic();
      this.dirty = true;
    }
    this.preloadNext();
    if (t !== this.lastT) {
      this.lastT = t;
      this.emitTime();
    }
    if (!this.dirty) return;
    this.dirty = false;
    const cv = this.video;
    const src = cv.readyState >= 2 && cv.videoWidth ? { img: cv, w: cv.videoWidth, h: cv.videoHeight } : null;
    const tt = cv.currentTime;
    this.comp.drawFrame(this.ctx, this.canvas.width, this.canvas.height, src, store.liveSpec(), p.active, tt, store.toGlobal(tt));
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
