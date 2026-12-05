import { store } from '../state';
import { MAX_SHORT, type Marker } from '../types';
import { fmtTime } from '../core/format';
import { h, svgIcon, ICONS } from './dom';
import type { Preview } from './preview';
import type { Thumb } from '../media/thumbnails';

export const MARKER_META: Record<Marker['kind'], { icon: string; label: string; color: string }> = {
  explosion: { icon: '💥', label: 'Explosion', color: '#ff1a3c' },
  gunfire: { icon: '🔫', label: 'Skottlossning', color: '#ff4d63' },
  crash: { icon: '🚗', label: 'Krasch', color: '#ff2a4b' },
  impact: { icon: '⚡', label: 'Smäll', color: '#c0122f' },
};

const MIN_CLIP = 1;

/**
 * Fingervänlig tidslinje: miniatyrer, energikurva, trim-handtag (max 60 s), spelhuvud,
 * tryckbara action-markörer och radioskydds-intervall. Nyp för att zooma tidsaxeln.
 */
export class Timeline {
  readonly root: HTMLElement;
  private track: HTMLElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private markersLane: HTMLElement;
  private radioLane: HTMLElement;
  private slowLane: HTMLElement;
  private slowBand: HTMLElement;
  private slowA: HTMLElement;
  private slowB: HTMLElement;
  private winEl: HTMLElement;
  private hStart: HTMLElement;
  private hEnd: HTMLElement;
  private playhead: HTMLElement;
  private footStart: HTMLElement;
  private footLen: HTMLElement;
  private footEnd: HTMLElement;
  private zoomBtn: HTMLButtonElement;
  private v0 = 0;
  private v1 = 1;
  private zoomed = false;
  selectedMarker: string | null = null;
  onMarkerTap: ((m: Marker) => void) | null = null;
  onRangeTap: ((id: string) => void) | null = null;

  constructor(private preview: Preview) {
    this.canvas = h('canvas', { class: 'tl-canvas' });
    this.ctx = this.canvas.getContext('2d')!;
    this.winEl = h('div', { class: 'tl-window' });
    this.hStart = h('div', { class: 'tl-handle tl-handle-start', role: 'slider', 'aria-label': 'Trim start', tabindex: '0' }, h('span'));
    this.hEnd = h('div', { class: 'tl-handle tl-handle-end', role: 'slider', 'aria-label': 'Trim slut', tabindex: '0' }, h('span'));
    this.playhead = h('div', { class: 'tl-playhead' });
    this.track = h('div', { class: 'tl-track' }, this.canvas, this.winEl, this.playhead, this.hStart, this.hEnd);
    this.markersLane = h('div', { class: 'tl-markers' });
    this.radioLane = h('div', { class: 'tl-radio' });
    this.slowBand = h('div', { class: 'tl-slow-band' }, h('span', { class: 'tl-slow-label' }, ''));
    this.slowA = h('div', { class: 'tl-slow-handle', role: 'slider', 'aria-label': 'Slow-motion start', tabindex: '0' });
    this.slowB = h('div', { class: 'tl-slow-handle', role: 'slider', 'aria-label': 'Slow-motion slut', tabindex: '0' });
    this.slowLane = h('div', { class: 'tl-slow hidden' }, this.slowBand, this.slowA, this.slowB);
    this.footStart = h('span', { class: 'tabular-nums' });
    this.footLen = h('span', { class: 'tl-len' });
    this.footEnd = h('span', { class: 'tabular-nums' });
    this.zoomBtn = h('button', { type: 'button', class: 'chip', onclick: () => this.toggleZoom() }, svgIcon(ICONS.zoom, 'w-4 h-4'), h('span', null, 'Zooma'));
    this.root = h(
      'div',
      { class: 'timeline' },
      this.markersLane,
      this.track,
      this.slowLane,
      this.radioLane,
      h('div', { class: 'tl-foot' }, this.footStart, this.footLen, this.zoomBtn, this.footEnd),
    );

    this.bind();
    store.on((_p, reason) => {
      if (reason === 'thumbs-other') return;
      if (reason === 'media') {
        this.zoomed = false;
        this.zoomBtn.querySelector('span')!.textContent = 'Zooma';
        this.selectedMarker = null;
      }
      if (reason !== 'view') this.render();
    });
    preview.onTime((t) => this.updatePlayhead(t));
    new ResizeObserver(() => this.render()).observe(this.track);
  }

  /** Miniatyrer för det aktiva klippet */
  private get thumbs(): Thumb[] {
    return store.thumbs(store.activeClip()?.id);
  }

  private get duration() {
    return store.get().media?.duration ?? 1;
  }

  private viewRange(): [number, number] {
    if (!this.zoomed) return [0, this.duration];
    return [this.v0, this.v1];
  }

  private toggleZoom() {
    const p = store.get();
    this.zoomed = !this.zoomed;
    if (this.zoomed) {
      const len = p.trimEnd - p.trimStart;
      const pad = Math.max(2, len * 0.25);
      this.v0 = Math.max(0, p.trimStart - pad);
      this.v1 = Math.min(this.duration, p.trimEnd + pad);
    }
    this.zoomBtn.querySelector('span')!.textContent = this.zoomed ? 'Hela' : 'Zooma';
    this.render();
  }

  private x(t: number) {
    const [a, b] = this.viewRange();
    return ((t - a) / Math.max(0.001, b - a)) * this.track.clientWidth;
  }

  private t(x: number) {
    const [a, b] = this.viewRange();
    return a + (x / Math.max(1, this.track.clientWidth)) * (b - a);
  }

  render() {
    const p = store.get();
    if (!p.media) return;
    const W = this.track.clientWidth;
    const xs = this.x(p.trimStart);
    const xe = this.x(p.trimEnd);
    this.winEl.style.left = `${xs}px`;
    this.winEl.style.width = `${Math.max(0, xe - xs)}px`;
    this.hStart.style.left = `${xs}px`;
    this.hEnd.style.left = `${xe}px`;
    this.hStart.setAttribute('aria-valuetext', fmtTime(p.trimStart));
    this.hEnd.setAttribute('aria-valuetext', fmtTime(p.trimEnd));
    const len = p.trimEnd - p.trimStart;
    const map = store.timeMap();
    this.footStart.textContent = fmtTime(p.trimStart);
    this.footEnd.textContent = fmtTime(p.trimEnd);
    const outLen = map.duration;
    this.footLen.textContent = map.slow
      ? `${len.toFixed(1)} s → ${outLen.toFixed(1)} s`
      : `${len.toFixed(1)} s${len >= MAX_SHORT - 0.05 ? ' · MAX' : ''}`;
    this.footLen.classList.toggle('is-max', outLen >= MAX_SHORT - 0.05);

    // Slow-motion-spår
    const sm = p.slowmo;
    this.slowLane.classList.toggle('hidden', !sm.enabled);
    if (sm.enabled) {
      const a = sm.mode === 'all' ? p.trimStart : Math.max(p.trimStart, Math.min(p.trimEnd, sm.start));
      const b = sm.mode === 'all' ? p.trimEnd : Math.max(p.trimStart, Math.min(p.trimEnd, sm.end));
      const xa = this.x(a);
      const xb = this.x(b);
      this.slowBand.style.left = `${xa}px`;
      this.slowBand.style.width = `${Math.max(2, xb - xa)}px`;
      (this.slowBand.firstChild as HTMLElement).textContent = `${sm.speed}×`;
      const handles = sm.mode === 'range';
      this.slowA.classList.toggle('hidden', !handles);
      this.slowB.classList.toggle('hidden', !handles);
      this.slowA.style.left = `${xa}px`;
      this.slowB.style.left = `${xb}px`;
      this.slowA.setAttribute('aria-valuetext', fmtTime(a));
      this.slowB.setAttribute('aria-valuetext', fmtTime(b));
    }

    // Markörer
    this.markersLane.replaceChildren(
      ...p.markers
        .filter((m) => {
          const x = this.x(m.t);
          return x >= -10 && x <= W + 10;
        })
        .map((m) => {
          const meta = MARKER_META[m.kind];
          const b = h(
            'button',
            {
              type: 'button',
              class: `tl-marker${m.id === this.selectedMarker ? ' is-selected' : ''}`,
              style: `left:${this.x(m.t)}px;--mc:${meta.color}`,
              'aria-label': `${meta.label} vid ${fmtTime(m.t)}`,
              onclick: () => {
                this.selectedMarker = m.id;
                this.preview.seek(Math.max(0, m.t - 0.4));
                this.onMarkerTap?.(m);
                this.render();
              },
            },
            meta.icon,
          );
          return b;
        }),
    );

    // Radioskydd
    this.radioLane.replaceChildren(
      ...p.ranges.map((r) =>
        h('button', {
          type: 'button',
          class: `tl-range ${r.mode === 'mute' ? 'is-mute' : 'is-duck'}`,
          style: `left:${this.x(r.start)}px;width:${Math.max(4, this.x(r.end) - this.x(r.start))}px`,
          'aria-label': `Radioskydd ${fmtTime(r.start)}–${fmtTime(r.end)}`,
          onclick: () => this.onRangeTap?.(r.id),
        }),
      ),
    );
    this.updatePlayhead(this.preview.currentTime);
    this.drawCanvas();
  }

  private updatePlayhead(t: number) {
    this.playhead.style.transform = `translateX(${this.x(t)}px)`;
  }

  private drawCanvas() {
    const p = store.get();
    if (!p.media) return;
    const r = this.track.getBoundingClientRect();
    if (!r.width) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = Math.round(r.width * dpr);
    const H = Math.round(r.height * dpr);
    if (this.canvas.width !== W || this.canvas.height !== H) {
      this.canvas.width = W;
      this.canvas.height = H;
    }
    const ctx = this.ctx;
    ctx.fillStyle = '#0a0a0a';
    ctx.fillRect(0, 0, W, H);
    // Miniatyrer
    if (this.thumbs.length) {
      const aspect = p.media.width / p.media.height;
      const tw = Math.max(8, H * aspect);
      for (let x = 0; x < W; x += tw) {
        const tt = this.t((x + tw / 2) / dpr);
        let best = this.thumbs[0];
        for (const th of this.thumbs) if (Math.abs(th.t - tt) < Math.abs(best.t - tt)) best = th;
        ctx.drawImage(best.img, x, 0, tw, H);
      }
      ctx.fillStyle = 'rgba(0,0,0,0.35)';
      ctx.fillRect(0, 0, W, H);
    }
    // Energikurva
    const energy = store.energy;
    if (energy) {
      ctx.beginPath();
      ctx.moveTo(0, H);
      for (let x = 0; x <= W; x += 2) {
        const tt = this.t(x / dpr);
        const idx = Math.min(energy.length - 1, Math.max(0, Math.floor((tt / this.duration) * energy.length)));
        ctx.lineTo(x, H - energy[idx] * H * 0.85);
      }
      ctx.lineTo(W, H);
      ctx.closePath();
      const g = ctx.createLinearGradient(0, 0, 0, H);
      g.addColorStop(0, 'rgba(255,26,60,0.9)');
      g.addColorStop(1, 'rgba(255,26,60,0.2)');
      ctx.fillStyle = g;
      ctx.fill();
    }
    // Mörka ytan utanför trim
    const xs = this.x(p.trimStart) * dpr;
    const xe = this.x(p.trimEnd) * dpr;
    ctx.fillStyle = 'rgba(0,0,0,0.6)';
    ctx.fillRect(0, 0, Math.max(0, xs), H);
    ctx.fillRect(xe, 0, Math.max(0, W - xe), H);
  }

  private setTrim(start: number, end: number, moved: 'start' | 'end') {
    const d = this.duration;
    start = Math.max(0, Math.min(start, d - MIN_CLIP));
    end = Math.max(MIN_CLIP, Math.min(end, d));
    if (moved === 'start') {
      if (end - start < MIN_CLIP) start = end - MIN_CLIP;
      // Slutet följer med så att klippet aldrig blir längre än 60 s
      if (end - start > MAX_SHORT) end = start + MAX_SHORT;
    } else {
      if (end - start < MIN_CLIP) end = start + MIN_CLIP;
      if (end - start > MAX_SHORT) start = end - MAX_SHORT;
    }
    store.update((p) => {
      p.trimStart = Math.max(0, start);
      p.trimEnd = Math.min(d, end);
    }, 'trim');
  }

  private bind() {
    const dragHandle = (el: HTMLElement, which: 'start' | 'end') => {
      el.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
        el.setPointerCapture(e.pointerId);
        el.classList.add('is-drag');
        this.preview.pause();
        const tr = this.track.getBoundingClientRect();
        const move = (ev: PointerEvent) => {
          const t = this.t(ev.clientX - tr.left);
          const p = store.get();
          if (which === 'start') this.setTrim(t, p.trimEnd, 'start');
          else this.setTrim(p.trimStart, t, 'end');
          const q = store.get();
          this.preview.seek(which === 'start' ? q.trimStart : Math.max(q.trimStart, q.trimEnd - 0.05));
        };
        const up = () => {
          el.classList.remove('is-drag');
          el.removeEventListener('pointermove', move);
          el.removeEventListener('pointerup', up);
          el.removeEventListener('pointercancel', up);
        };
        el.addEventListener('pointermove', move);
        el.addEventListener('pointerup', up);
        el.addEventListener('pointercancel', up);
      });
      el.addEventListener('keydown', (e) => {
        const step = e.shiftKey ? 1 : 0.1;
        const dir = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
        if (!dir) return;
        e.preventDefault();
        const p = store.get();
        if (which === 'start') this.setTrim(p.trimStart + dir * step, p.trimEnd, 'start');
        else this.setTrim(p.trimStart, p.trimEnd + dir * step, 'end');
      });
    };
    dragHandle(this.hStart, 'start');
    dragHandle(this.hEnd, 'end');

    // Slow-motion-handtag (valt intervall), begränsade till trim-fönstret
    const setSlow = (which: 'a' | 'b', t: number) =>
      store.update((p) => {
        const sm = p.slowmo;
        const lo = p.trimStart;
        const hi = p.trimEnd;
        if (which === 'a') sm.start = Math.max(lo, Math.min(t, Math.min(hi, sm.end) - 0.1));
        else sm.end = Math.min(hi, Math.max(t, Math.max(lo, sm.start) + 0.1));
      }, 'slowmo');
    const dragSlow = (el: HTMLElement, which: 'a' | 'b') => {
      el.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
        el.setPointerCapture(e.pointerId);
        el.classList.add('is-drag');
        this.preview.pause();
        const tr = this.track.getBoundingClientRect();
        const move = (ev: PointerEvent) => {
          setSlow(which, this.t(ev.clientX - tr.left));
          const sm = store.get().slowmo;
          this.preview.seek(which === 'a' ? sm.start : sm.end - 0.05);
        };
        const up = () => {
          el.classList.remove('is-drag');
          el.removeEventListener('pointermove', move);
          el.removeEventListener('pointerup', up);
          el.removeEventListener('pointercancel', up);
        };
        el.addEventListener('pointermove', move);
        el.addEventListener('pointerup', up);
        el.addEventListener('pointercancel', up);
      });
      el.addEventListener('keydown', (e) => {
        const dir = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
        if (!dir) return;
        e.preventDefault();
        const sm = store.get().slowmo;
        setSlow(which, (which === 'a' ? sm.start : sm.end) + dir * (e.shiftKey ? 1 : 0.1));
      });
    };
    dragSlow(this.slowA, 'a');
    dragSlow(this.slowB, 'b');

    // Skrubbning + nyp-zoom på spåret
    const pts = new Map<number, number>();
    let pinch: { d: number; a: number; b: number; mid: number } | null = null;
    const tr = () => this.track.getBoundingClientRect();
    this.track.addEventListener('pointerdown', (e) => {
      if (!store.get().media) return;
      this.track.setPointerCapture(e.pointerId);
      pts.set(e.pointerId, e.clientX - tr().left);
      if (pts.size === 1) {
        this.preview.pause();
        this.preview.seek(this.t(e.clientX - tr().left));
      } else if (pts.size === 2) {
        const [x1, x2] = [...pts.values()];
        const [a, b] = this.viewRange();
        pinch = { d: Math.abs(x1 - x2), a, b, mid: this.t((x1 + x2) / 2) };
      }
    });
    this.track.addEventListener('pointermove', (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.set(e.pointerId, e.clientX - tr().left);
      if (pts.size === 1 && !pinch) {
        this.preview.seek(this.t(e.clientX - tr().left));
      } else if (pts.size === 2 && pinch) {
        const [x1, x2] = [...pts.values()];
        const ratio = Math.max(0.05, Math.abs(x1 - x2) / Math.max(10, pinch.d));
        const span = Math.min(this.duration, Math.max(2, (pinch.b - pinch.a) / ratio));
        const W = this.track.clientWidth;
        const midX = (x1 + x2) / 2;
        let a = pinch.mid - (midX / W) * span;
        a = Math.max(0, Math.min(this.duration - span, a));
        this.v0 = a;
        this.v1 = a + span;
        this.zoomed = span < this.duration - 0.01;
        this.zoomBtn.querySelector('span')!.textContent = this.zoomed ? 'Hela' : 'Zooma';
        this.render();
      }
    });
    const up = (e: PointerEvent) => {
      pts.delete(e.pointerId);
      if (pts.size < 2) pinch = null;
    };
    this.track.addEventListener('pointerup', up);
    this.track.addEventListener('pointercancel', up);
  }
}
