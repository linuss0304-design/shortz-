import type { RenderSpec, HookSettings, Subtitle, SubtitleStyle, Accent, FrameStrength } from '../types';
import { OUT_W, OUT_H } from '../types';
import { placement, regionsFor, clamp, type Rect } from './geometry';
import { makeCanvas, ctx2d, type AnyCanvas, type Ctx2D } from './canvas';
import { FONT_DISPLAY, FONT_HEAVY } from './fonts';
import { Sequence } from './timemap';

export const NEON_PINK = '#ff2a85';
export const NEON_CYAN = '#00f0ff';
export const SUNSET_GOLD = '#ffb800';
export const ACCENTS: Record<Accent, string> = { pink: NEON_PINK, cyan: NEON_CYAN, gold: SUNSET_GOLD };

export interface FrameSource {
  img: CanvasImageSource;
  w: number;
  h: number;
}

const easeOutBack = (t: number) => {
  const c1 = 1.70158;
  const c3 = c1 + 1;
  return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
};
const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/**
 * Billig, plattformsoberoende oskärpa: nedskalning i två steg + bilinjär uppskalning.
 * Fungerar i OffscreenCanvas i Web Workers även där ctx.filter saknas (t.ex. Safari).
 */
class BlurCache {
  private cache = new Map<string, { a: AnyCanvas; ac: Ctx2D; b: AnyCanvas; bc: Ctx2D }>();

  get(rect: Rect) {
    const key = `${rect.w}x${rect.h}`;
    let e = this.cache.get(key);
    if (!e) {
      const a = makeCanvas(Math.max(8, Math.round(rect.w / 6)), Math.max(8, Math.round(rect.h / 6)));
      const b = makeCanvas(Math.max(4, Math.round(rect.w / 24)), Math.max(4, Math.round(rect.h / 24)));
      e = { a, ac: ctx2d(a), b, bc: ctx2d(b) };
      this.cache.set(key, e);
    }
    return e;
  }
}

/**
 * "Förbättra kvalitet": balanserad skärpa + klarhet + kontrast/färgdjup.
 *
 * Ingen ctx.filter och ingen getImageData (saknas/är långsamt i Safari och i workers). Istället
 * byggs en high-pass-bild med blandningslägen:  hp = ½·orig + ½·(1 − blur) = 0.5 + (orig − blur)/2,
 * som sedan läggs på med 'overlay' (klassisk high-pass-skärpning ≈ unsharp mask):
 *   overlay(b, 0.5 + d/2) = b + d·b (b < 0.5) resp. b + d·(1 − b) (b ≥ 0.5)
 * Två radier: fin (≈ 1,5 px → skärpa) och grov (≈ 12 px → "clarity"/lokal kontrast).
 * Kontrast/färgdjup: bilden läggs på sig själv med 'soft-light' (S-kurva som även ökar mättnaden).
 */
class Enhancer {
  private copy: AnyCanvas | null = null;
  private copyCtx: Ctx2D | null = null;
  private hp: AnyCanvas | null = null;
  private hpCtx: Ctx2D | null = null;
  private half: AnyCanvas | null = null;
  private halfCtx: Ctx2D | null = null;
  private halfHp: AnyCanvas | null = null;
  private halfHpCtx: Ctx2D | null = null;
  private small = new Map<string, { c: AnyCanvas; x: Ctx2D }>();

  private ensure(W: number, H: number) {
    if (!this.copy || this.copy.width !== W || this.copy.height !== H) {
      this.copy = makeCanvas(W, H);
      this.copyCtx = ctx2d(this.copy);
      this.hp = makeCanvas(W, H);
      this.hpCtx = ctx2d(this.hp);
      const hw = Math.max(2, Math.round(W / 2));
      const hh = Math.max(2, Math.round(H / 2));
      this.half = makeCanvas(hw, hh);
      this.halfCtx = ctx2d(this.half);
      this.halfHp = makeCanvas(hw, hh);
      this.halfHpCtx = ctx2d(this.halfHp);
      this.small.clear();
    }
  }

  private smallFor(w: number, h: number) {
    const key = `${w}x${h}`;
    let e = this.small.get(key);
    if (!e) {
      const c = makeCanvas(w, h);
      e = { c, x: ctx2d(c) };
      this.small.set(key, e);
    }
    return e;
  }

  /**
   * High-pass av `src` (storlek W×H) med oskärperadie ≈ div px, skriven till `hp`:
   * hp = ½·src + ½·(1 − blur). Inverteringen görs på den lilla canvasen (billigt),
   * så att bara två helbildsoperationer krävs.
   */
  private buildHighPass(src: AnyCanvas, hp: Ctx2D, W: number, H: number, div: number) {
    const s = this.smallFor(Math.max(2, Math.round(W / div)), Math.max(2, Math.round(H / div)));
    s.x.globalCompositeOperation = 'source-over';
    s.x.imageSmoothingEnabled = true;
    s.x.imageSmoothingQuality = 'high';
    s.x.drawImage(src, 0, 0, s.c.width, s.c.height);
    s.x.globalCompositeOperation = 'difference';
    s.x.fillStyle = '#fff';
    s.x.fillRect(0, 0, s.c.width, s.c.height); // 1 − blur (liten canvas)
    s.x.globalCompositeOperation = 'source-over';
    hp.globalCompositeOperation = 'source-over';
    hp.globalAlpha = 1;
    hp.imageSmoothingEnabled = true;
    hp.imageSmoothingQuality = 'high';
    hp.drawImage(s.c, 0, 0, W, H);
    hp.globalAlpha = 0.5;
    hp.drawImage(src, 0, 0, W, H);
    hp.globalAlpha = 1;
  }

  apply(ctx: Ctx2D, W: number, H: number) {
    this.ensure(W, H);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.copyCtx!.globalCompositeOperation = 'source-over';
    this.copyCtx!.globalAlpha = 1;
    this.copyCtx!.drawImage(ctx.canvas, 0, 0);
    // Radierna skalar med upplösningen, så förhandsvisningen motsvarar exporten
    // 1) Skärpa: fin high-pass (≈ 2 px vid 1080 bred) i full upplösning
    this.buildHighPass(this.copy!, this.hpCtx!, W, H, Math.max(2, W / 540));
    ctx.globalCompositeOperation = 'overlay';
    ctx.globalAlpha = 0.75;
    ctx.drawImage(this.hp!, 0, 0);
    // 2) Clarity: grov high-pass (≈ 24 px) räknad i halv upplösning – innehåller inga fina detaljer ändå
    const hw = this.half!.width;
    const hh = this.half!.height;
    this.halfCtx!.imageSmoothingEnabled = true;
    this.halfCtx!.drawImage(this.copy!, 0, 0, hw, hh);
    this.buildHighPass(this.half!, this.halfHpCtx!, hw, hh, Math.max(4, hw / 45));
    ctx.globalAlpha = 0.3;
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(this.halfHp!, 0, 0, W, H);
    // 3) Kontrast + färgdjup (S-kurva via soft-light av bilden på sig själv)
    ctx.globalCompositeOperation = 'soft-light';
    ctx.globalAlpha = 0.45;
    ctx.drawImage(this.copy!, 0, 0);
    ctx.restore();
  }
}

export class Compositor {
  private blur = new BlurCache();
  private enhancer = new Enhancer();

  /**
   * Ritar en komplett 9:16-bildruta. ctx kan ha valfri upplösning – allt ritas i 1080x1920-koordinater.
   * @param clipIndex vilket klipp i spec.clips bilden kommer från (beskärning, undertexter)
   * @param tSrc källtid (sek) i klippet – används för undertexter
   * @param tOut utdatatid (sek, 0 = början av hela videon). Beräknas från sekvensen om den utelämnas.
   */
  drawFrame(ctx: Ctx2D, W: number, H: number, src: FrameSource | null, spec: RenderSpec, clipIndex: number, tSrc: number, tOut?: number) {
    const clip = spec.clips[clipIndex];
    ctx.setTransform(W / OUT_W, 0, 0, H / OUT_H, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, OUT_W, OUT_H);

    if (clip && src && src.w > 0 && src.h > 0) {
      for (const { key, rect } of regionsFor(clip.mode)) {
        const r = clip.mode === 'split' ? snapSplit(rect, H) : rect;
        const p = placement(src.w, src.h, r, clip.views[key], key);
        const covers = p.x <= r.x + 0.5 && p.y <= r.y + 0.5 && p.x + p.w >= r.x + r.w - 0.5 && p.y + p.h >= r.y + r.h - 0.5;
        // Action Split: båda halvorna fyller alltid sin yta (cover) – ingen bakgrund, ingen avdelare
        if (clip.mode === 'blur' || (!covers && clip.mode !== 'split')) this.drawBlurBackground(ctx, src, r, clip.blur.darken, clip.blur.neon);
        drawPlaced(ctx, src, p, r);
        if (clip.mode === 'blur' && clip.blur.neon && !covers) {
          if (p.y > r.y + 4) neonLine(ctx, p.y - 3, 6);
          if (p.y + p.h < r.y + r.h - 4) neonLine(ctx, p.y + p.h - 3, 6);
        }
      }
      if (spec.enhance) this.enhancer.apply(ctx, W, H);
      ctx.setTransform(W / OUT_W, 0, 0, H / OUT_H, 0, 0);
    }
    if (spec.frame?.enabled) drawNeonFrame(ctx, spec.frame.strength);

    const seq = new Sequence(spec.clips);
    const outT = tOut ?? seq.toGlobal(clipIndex, tSrc);
    const total = Math.max(0.01, seq.duration);
    const hookState = hookTiming(spec.hook, outT, total);
    if (hookState && (spec.hook.style === 'wasted' || spec.hook.style === 'busted')) {
      desaturate(ctx, hookState.inP * hookState.outP, spec.hook.style);
    }
    if (hookState) drawHook(ctx, spec.hook, hookState);
    if (clip) drawSubtitles(ctx, clip.subtitles, spec.subStyle, tSrc);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  private drawBlurBackground(ctx: Ctx2D, src: FrameSource, rect: Rect, darken: number, neon: boolean) {
    const e = this.blur.get(rect);
    const aw = e.a.width;
    const ah = e.a.height;
    // "cover" med lätt överzoom för en mer abstrakt bakgrund
    const s = Math.max(aw / src.w, ah / src.h) * 1.15;
    const dw = src.w * s;
    const dh = src.h * s;
    e.ac.imageSmoothingEnabled = true;
    e.ac.imageSmoothingQuality = 'low';
    e.ac.drawImage(src.img, (aw - dw) / 2, (ah - dh) / 2, dw, dh);
    e.bc.imageSmoothingEnabled = true;
    e.bc.drawImage(e.a, 0, 0, e.b.width, e.b.height);

    ctx.save();
    ctx.beginPath();
    ctx.rect(rect.x, rect.y, rect.w, rect.h);
    ctx.clip();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(e.b, rect.x - 8, rect.y - 8, rect.w + 16, rect.h + 16);
    ctx.fillStyle = `rgba(6,0,16,${clamp(darken, 0, 0.95)})`;
    ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    if (neon) {
      const g = ctx.createLinearGradient(0, rect.y, 0, rect.y + rect.h);
      g.addColorStop(0, 'rgba(255,42,133,0.55)');
      g.addColorStop(0.5, 'rgba(120,20,180,0.15)');
      g.addColorStop(1, 'rgba(0,240,255,0.5)');
      ctx.globalCompositeOperation = 'overlay';
      ctx.fillStyle = g;
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
      ctx.globalCompositeOperation = 'source-over';
      // svaga scanlines för retro-känsla
      ctx.fillStyle = 'rgba(0,0,0,0.12)';
      for (let y = rect.y; y < rect.y + rect.h; y += 8) ctx.fillRect(rect.x, y, rect.w, 3);
    }
    ctx.restore();
  }
}

function drawPlaced(ctx: Ctx2D, src: FrameSource, p: { x: number; y: number; w: number; h: number; s: number }, r: Rect) {
  const x0 = Math.max(p.x, r.x);
  const y0 = Math.max(p.y, r.y);
  const x1 = Math.min(p.x + p.w, r.x + r.w);
  const y1 = Math.min(p.y + p.h, r.y + r.h);
  if (x1 <= x0 || y1 <= y0) return;
  const sx = (x0 - p.x) / p.s;
  const sy = (y0 - p.y) / p.s;
  const sw = (x1 - x0) / p.s;
  const sh = (y1 - y0) / p.s;
  ctx.drawImage(src.img, sx, sy, sw, sh, x0, y0, x1 - x0, y1 - y0);
}

function neonLine(ctx: Ctx2D, y: number, h: number) {
  ctx.save();
  const g = ctx.createLinearGradient(0, 0, OUT_W, 0);
  g.addColorStop(0, NEON_PINK);
  g.addColorStop(0.5, SUNSET_GOLD);
  g.addColorStop(1, NEON_CYAN);
  ctx.shadowColor = NEON_PINK;
  ctx.shadowBlur = 24;
  ctx.fillStyle = g;
  ctx.fillRect(0, y, OUT_W, h);
  ctx.restore();
}

/**
 * Action Split: gränsen mellan halvorna läggs på en hel pixel i målupplösningen. Annars kantutjämnas
 * båda halvorna mot bakgrunden på samma pixelrad och det syns en mörk söm. Halvorna möts kant i kant.
 */
function snapSplit(rect: Rect, H: number): Rect {
  const ys = (Math.round(H / 2) * OUT_H) / H;
  return rect.y === 0 ? { ...rect, h: ys } : { ...rect, y: ys, h: OUT_H - ys };
}

export const FRAME_WIDTH: Record<FrameStrength, number> = { thin: 8, medium: 16, strong: 28 };

/**
 * Valfri neonröd ram (#ff1a3c/#ff2a4b) med vanlig Canvas 2D – fyllda rektanglar och linjära
 * gradienter, ingen ctx.filter och ingen shadowBlur (billigt även i workers och på mobil).
 */
export function drawNeonFrame(ctx: Ctx2D, strength: FrameStrength) {
  const t = FRAME_WIDTH[strength] ?? 16;
  const glow = t * 3;
  ctx.save();
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  // 1) Inre sken: gradient från kanten och inåt på alla fyra sidor
  const side = (x0: number, y0: number, x1: number, y1: number, x: number, y: number, w: number, h: number) => {
    const g = ctx.createLinearGradient(x0, y0, x1, y1);
    g.addColorStop(0, 'rgba(255,26,60,0.55)');
    g.addColorStop(0.35, 'rgba(255,26,60,0.22)');
    g.addColorStop(1, 'rgba(255,26,60,0)');
    ctx.fillStyle = g;
    ctx.fillRect(x, y, w, h);
  };
  side(0, t, 0, t + glow, 0, t, OUT_W, glow); // överkant
  side(0, OUT_H - t, 0, OUT_H - t - glow, 0, OUT_H - t - glow, OUT_W, glow); // nederkant
  side(t, 0, t + glow, 0, t, t, glow, OUT_H - 2 * t); // vänster
  side(OUT_W - t, 0, OUT_W - t - glow, 0, OUT_W - t - glow, t, glow, OUT_H - 2 * t); // höger
  // 2) Själva ramen
  const band = (c: string, inset: number, w: number) => {
    ctx.fillStyle = c;
    ctx.fillRect(inset, inset, OUT_W - 2 * inset, w);
    ctx.fillRect(inset, OUT_H - inset - w, OUT_W - 2 * inset, w);
    ctx.fillRect(inset, inset + w, w, OUT_H - 2 * inset - 2 * w);
    ctx.fillRect(OUT_W - inset - w, inset + w, w, OUT_H - 2 * inset - 2 * w);
  };
  band('#ff1a3c', 0, t);
  // 3) Ljus "neonrörs"-kärna mitt i ramen
  const core = Math.max(2, Math.round(t * 0.3));
  band('#ff2a4b', Math.round((t - core * 2) / 2), core * 2);
  band('#ff9aa8', Math.round((t - core) / 2), core);
  ctx.restore();
}

function desaturate(ctx: Ctx2D, amount: number, style: 'wasted' | 'busted') {
  if (amount <= 0.01) return;
  ctx.save();
  ctx.globalCompositeOperation = 'saturation';
  ctx.fillStyle = `rgba(128,128,128,${0.9 * amount})`;
  ctx.fillRect(0, 0, OUT_W, OUT_H);
  ctx.globalCompositeOperation = 'soft-light';
  ctx.fillStyle = style === 'wasted' ? `rgba(200,0,30,${0.35 * amount})` : `rgba(20,80,255,${0.35 * amount})`;
  ctx.fillRect(0, 0, OUT_W, OUT_H);
  ctx.restore();
}

/* ------------------------------------------------------------------ */
/* Hook-rubriker                                                       */
/* ------------------------------------------------------------------ */

interface HookState {
  local: number;
  inP: number;
  outP: number;
}

export function hookTiming(hook: HookSettings, tOut: number, clipDur: number): HookState | null {
  if (!hook.enabled) return null;
  const local = tOut - hook.start;
  if (local < 0) return null;
  const dur = hook.duration > 0 ? hook.duration : Math.max(0.1, clipDur - hook.start);
  if (local > dur) return null;
  return {
    local,
    inP: clamp(local / 0.55, 0, 1),
    outP: hook.duration > 0 ? clamp((dur - local) / 0.3, 0, 1) : 1,
  };
}

function setFont(ctx: Ctx2D, size: number, family: string) {
  ctx.font = `${Math.round(size)}px ${family}`;
}

/** Bryter text på ord så att varje rad ryms i maxWidth. */
function wrap(ctx: Ctx2D, text: string, maxWidth: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const w of words) {
    const test = line ? `${line} ${w}` : w;
    if (ctx.measureText(test).width > maxWidth && line) {
      lines.push(line);
      line = w;
    } else line = test;
  }
  if (line) lines.push(line);
  return lines;
}

/** Väljer största typsnittsstorlek så att texten ryms på maxLines rader. */
function fitLines(ctx: Ctx2D, text: string, family: string, maxSize: number, minSize: number, maxWidth: number, maxLines: number) {
  let size = maxSize;
  let lines: string[] = [];
  while (size >= minSize) {
    setFont(ctx, size, family);
    lines = wrap(ctx, text, maxWidth);
    const widest = Math.max(0, ...lines.map((l) => ctx.measureText(l).width));
    if (lines.length <= maxLines && widest <= maxWidth) break;
    size -= 4;
  }
  return { size: Math.max(size, minSize), lines };
}

function drawHook(ctx: Ctx2D, hook: HookSettings, st: HookState) {
  switch (hook.style) {
    case 'neon':
      return hookNeon(ctx, hook, st);
    case 'wanted':
      return hookWanted(ctx, hook, st);
    case 'wasted':
    case 'busted':
      return hookBanner(ctx, hook, st);
  }
}

function hookNeon(ctx: Ctx2D, hook: HookSettings, st: HookState) {
  const text = (hook.text || 'VICE MOMENT').toUpperCase();
  ctx.save();
  ctx.translate(OUT_W / 2, hook.y);
  ctx.rotate(-0.045);
  const sc = lerp(1.8, 1, easeOutBack(st.inP));
  ctx.scale(sc, sc);
  ctx.globalAlpha = clamp(st.inP * 1.6, 0, 1) * st.outP;
  const { size, lines } = fitLines(ctx, text, FONT_DISPLAY, 118, 48, 940, 3);
  setFont(ctx, size, FONT_DISPLAY);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  const lh = size * 1.08;
  const y0 = -((lines.length - 1) * lh) / 2;
  // flimmer i början, som ett neonrör som tänds
  const flicker = st.local < 0.7 && Math.floor(st.local * 22) % 4 === 0 ? 0.55 : 1;
  lines.forEach((line, i) => {
    const y = y0 + i * lh;
    ctx.shadowBlur = 0;
    ctx.lineWidth = size * 0.3;
    ctx.strokeStyle = '#14001f';
    ctx.strokeText(line, 0, y);
    ctx.fillStyle = NEON_CYAN;
    ctx.fillText(line, 6, y + 6);
    const g = ctx.createLinearGradient(0, y - size / 2, 0, y + size / 2);
    g.addColorStop(0, '#fff1b8');
    g.addColorStop(0.35, SUNSET_GOLD);
    g.addColorStop(1, NEON_PINK);
    ctx.shadowColor = NEON_PINK;
    ctx.shadowBlur = 36 * flicker;
    ctx.fillStyle = g;
    ctx.fillText(line, 0, y);
  });
  ctx.restore();
}

function starPath(ctx: Ctx2D, cx: number, cy: number, r: number) {
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const rr = i % 2 === 0 ? r : r * 0.45;
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const x = cx + Math.cos(a) * rr;
    const y = cy + Math.sin(a) * rr;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
}

function hookWanted(ctx: Ctx2D, hook: HookSettings, st: HookState) {
  ctx.save();
  ctx.globalAlpha = st.outP;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  const text = (hook.text || 'WANTED').toUpperCase();
  const { size, lines } = fitLines(ctx, text, FONT_HEAVY, 104, 48, 960, 2);
  const lh = size * 1.05;
  const textH = lines.length * lh;
  const starsY = hook.y + textH / 2 + 70;
  const ty0 = hook.y - textH / 2 + lh / 2 - 20;
  const slide = lerp(-60, 0, easeOutCubic(st.inP));
  setFont(ctx, size, FONT_HEAVY);
  ctx.globalAlpha = st.outP * clamp(st.inP * 2, 0, 1);
  lines.forEach((line, i) => {
    const y = ty0 + i * lh + slide;
    ctx.lineWidth = size * 0.24;
    ctx.strokeStyle = '#000';
    ctx.strokeText(line, OUT_W / 2, y);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(line, OUT_W / 2, y);
  });
  // Stjärnor
  const n = 5;
  const r = 50;
  const gap = 128;
  const x0 = OUT_W / 2 - ((n - 1) * gap) / 2;
  const blinkOn = !(st.local > 1.0 && st.local < 2.4 && Math.floor(st.local * 7) % 2 === 0);
  for (let i = 0; i < n; i++) {
    const appear = clamp((st.local - 0.2 - i * 0.12) / 0.3, 0, 1);
    if (appear <= 0) continue;
    const s = easeOutBack(appear);
    const filled = i < hook.stars;
    ctx.save();
    ctx.translate(x0 + i * gap, starsY);
    ctx.scale(s, s);
    ctx.globalAlpha = st.outP * appear;
    starPath(ctx, 0, 0, r);
    ctx.lineWidth = 10;
    ctx.strokeStyle = '#000';
    ctx.stroke();
    if (filled) {
      ctx.fillStyle = blinkOn ? '#ffffff' : SUNSET_GOLD;
      ctx.shadowColor = SUNSET_GOLD;
      ctx.shadowBlur = blinkOn ? 26 : 8;
      ctx.fill();
    } else {
      ctx.fillStyle = 'rgba(255,255,255,0.12)';
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(255,255,255,0.5)';
      ctx.stroke();
    }
    ctx.restore();
  }
  ctx.restore();
}

function hookBanner(ctx: Ctx2D, hook: HookSettings, st: HookState) {
  const wasted = hook.style === 'wasted';
  const color = wasted ? '#e3122b' : '#3b8cff';
  const text = (hook.text || (wasted ? 'WASTED' : 'BUSTED')).toUpperCase();
  ctx.save();
  ctx.globalAlpha = st.outP;
  const bandH = 230;
  const wipe = easeOutCubic(clamp(st.local / 0.35, 0, 1));
  const bw = OUT_W * wipe;
  const g = ctx.createLinearGradient(0, 0, OUT_W, 0);
  g.addColorStop(0, 'rgba(0,0,0,0)');
  g.addColorStop(0.18, 'rgba(0,0,0,0.72)');
  g.addColorStop(0.82, 'rgba(0,0,0,0.72)');
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect((OUT_W - bw) / 2, hook.y - bandH / 2, bw, bandH);

  const tp = clamp((st.local - 0.15) / 0.45, 0, 1);
  if (tp > 0) {
    ctx.translate(OUT_W / 2, hook.y);
    const sc = lerp(1.45, 1, easeOutCubic(tp));
    ctx.scale(sc, sc);
    ctx.globalAlpha = st.outP * tp;
    const { size, lines } = fitLines(ctx, text, FONT_DISPLAY, 150, 50, 900, 2);
    setFont(ctx, size, FONT_DISPLAY);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    const lh = size * 1.02;
    const y0 = -((lines.length - 1) * lh) / 2;
    lines.forEach((line, i) => {
      const y = y0 + i * lh;
      ctx.lineWidth = size * 0.16;
      ctx.strokeStyle = '#000';
      ctx.strokeText(line, 0, y);
      ctx.shadowColor = color;
      ctx.shadowBlur = 30;
      ctx.fillStyle = color;
      ctx.fillText(line, 0, y);
    });
  }
  ctx.restore();
}

/* ------------------------------------------------------------------ */
/* Undertexter                                                         */
/* ------------------------------------------------------------------ */

interface Word {
  text: string;
  hi: boolean;
  w: number;
}

export function activeSubtitle(subs: Subtitle[], tSrc: number): Subtitle | null {
  for (const s of subs) if (tSrc >= s.start && tSrc < s.end && s.text.trim()) return s;
  return null;
}

function drawSubtitles(ctx: Ctx2D, subs: Subtitle[], st: SubtitleStyle, tSrc: number) {
  const sub = activeSubtitle(subs, tSrc);
  if (!sub) return;
  const accent = ACCENTS[st.accent];
  let size = st.size;
  const maxW = 940;
  const raw = sub.text.trim().split(/\s+/);
  let words: Word[] = [];
  let lines: Word[][] = [];
  for (let attempt = 0; attempt < 8; attempt++) {
    setFont(ctx, size, FONT_HEAVY);
    words = raw.map((r) => {
      const hi = /^\*.+\*[.,!?]*$/.test(r);
      let text = hi ? r.replace(/\*/g, '') : r;
      if (st.uppercase) text = text.toUpperCase();
      return { text, hi, w: ctx.measureText(text).width };
    });
    const space = ctx.measureText(' ').width;
    lines = [];
    let cur: Word[] = [];
    let cw = 0;
    for (const w of words) {
      const add = cur.length ? space + w.w : w.w;
      if (cw + add > maxW && cur.length) {
        lines.push(cur);
        cur = [w];
        cw = w.w;
      } else {
        cur.push(w);
        cw += add;
      }
    }
    if (cur.length) lines.push(cur);
    if (lines.length <= 3) break;
    size *= 0.88;
  }

  // Karaoke: aktivt ord efter tid, viktat på ordlängd
  let activeIdx = -1;
  if (st.karaoke) {
    const total = words.reduce((a, w) => a + w.text.length + 1, 0);
    const frac = (tSrc - sub.start) / Math.max(0.05, sub.end - sub.start);
    let acc = 0;
    for (let i = 0; i < words.length; i++) {
      acc += (words[i].text.length + 1) / total;
      if (frac < acc) {
        activeIdx = i;
        break;
      }
    }
  }

  const local = tSrc - sub.start;
  const pop = 0.82 + 0.18 * easeOutBack(clamp(local / 0.14, 0, 1));
  const lh = size * 1.12;
  const space = ctx.measureText(' ').width;
  ctx.save();
  ctx.translate(OUT_W / 2, st.y);
  ctx.scale(pop, pop);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;
  const y0 = -((lines.length - 1) * lh) / 2;
  let idx = 0;
  lines.forEach((line, li) => {
    const lw = line.reduce((a, w) => a + w.w, 0) + space * (line.length - 1);
    let x = -lw / 2;
    const y = y0 + li * lh;
    for (const w of line) {
      const active = idx === activeIdx;
      ctx.save();
      if (active) {
        ctx.translate(x + w.w / 2, y);
        ctx.scale(1.1, 1.1);
        ctx.translate(-(x + w.w / 2), -y);
      }
      ctx.lineWidth = size * 0.24;
      ctx.strokeStyle = '#000';
      ctx.strokeText(w.text, x, y);
      if (w.hi || active) {
        ctx.shadowColor = accent;
        ctx.shadowBlur = 22;
        ctx.fillStyle = accent;
      } else {
        ctx.fillStyle = '#ffffff';
      }
      ctx.fillText(w.text, x, y);
      ctx.restore();
      x += w.w + space;
      idx++;
    }
  });
  ctx.restore();
}
