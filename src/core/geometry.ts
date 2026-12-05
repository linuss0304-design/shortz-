import type { View, ViewKey, CropMode } from '../types';
import { OUT_W, OUT_H } from '../types';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const FULL: Rect = { x: 0, y: 0, w: OUT_W, h: OUT_H };
export const SPLIT_TOP: Rect = { x: 0, y: 0, w: OUT_W, h: OUT_H / 2 };
export const SPLIT_BOTTOM: Rect = { x: 0, y: OUT_H / 2, w: OUT_W, h: OUT_H / 2 };

export const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);

/** Vilka vyer (och rektanglar) ett läge använder. */
export function regionsFor(mode: CropMode): { key: ViewKey; rect: Rect }[] {
  switch (mode) {
    case 'crop':
      return [{ key: 'crop', rect: FULL }];
    case 'blur':
      return [{ key: 'blur', rect: FULL }];
    case 'split':
      return [
        { key: 'splitTop', rect: SPLIT_TOP },
        { key: 'splitBottom', rect: SPLIT_BOTTOM },
      ];
  }
}

/** zoom-värdet som gör att hela källbilden precis får plats ("contain") i rektangeln. */
export function containZoom(srcW: number, srcH: number, r: Rect): number {
  const cover = Math.max(r.w / srcW, r.h / srcH);
  const contain = Math.min(r.w / srcW, r.h / srcH);
  return contain / cover;
}

export function zoomLimits(key: ViewKey, srcW: number, srcH: number): [number, number] {
  switch (key) {
    case 'crop':
    case 'splitTop':
      return [1, 5];
    case 'blur':
      return [containZoom(srcW, srcH, FULL), 5];
    case 'splitBottom':
      // Action Split: båda halvorna fyller alltid sin yta, så att bara video syns kant i kant
      return [1, 5];
  }
}

export function defaultViews(srcW: number, srcH: number): Record<ViewKey, View> {
  return {
    crop: { cx: 0.5, cy: 0.5, zoom: 1 },
    blur: { cx: 0.5, cy: 0.5, zoom: containZoom(srcW, srcH, FULL) },
    splitTop: { cx: 0.5, cy: 0.5, zoom: 1.6 },
    splitBottom: { cx: 0.5, cy: 0.5, zoom: 1 },
  };
}

function clampAxis(p: number, r0: number, rl: number, il: number): number {
  return il >= rl ? clamp(p, r0 + rl - il, r0) : clamp(p, r0, r0 + rl - il);
}

/** Var källbilden hamnar (i utdatakoordinater) för en vy i en rektangel. */
export function placement(srcW: number, srcH: number, r: Rect, v: View, key: ViewKey) {
  const [zmin, zmax] = zoomLimits(key, srcW, srcH);
  const zoom = clamp(v.zoom, zmin, zmax);
  const s = Math.max(r.w / srcW, r.h / srcH) * zoom;
  const w = srcW * s;
  const h = srcH * s;
  const x = clampAxis(r.x + r.w / 2 - v.cx * w, r.x, r.w, w);
  const y = clampAxis(r.y + r.h / 2 - v.cy * h, r.y, r.h, h);
  return { x, y, w, h, s, zoom };
}

/** Normaliserar en vy så att cx/cy motsvarar den faktiskt (klampade) placeringen. */
export function normalizeView(srcW: number, srcH: number, r: Rect, v: View, key: ViewKey): View {
  const p = placement(srcW, srcH, r, v, key);
  return {
    zoom: p.zoom,
    cx: (r.x + r.w / 2 - p.x) / p.w,
    cy: (r.y + r.h / 2 - p.y) / p.h,
  };
}

/** Panorering i utdatapixlar. */
export function panView(srcW: number, srcH: number, r: Rect, v: View, key: ViewKey, dx: number, dy: number): View {
  const p = placement(srcW, srcH, r, v, key);
  return normalizeView(srcW, srcH, r, { zoom: v.zoom, cx: v.cx - dx / p.w, cy: v.cy - dy / p.h }, key);
}

/** Zoom kring en fokuspunkt (utdatakoordinater). */
export function zoomView(
  srcW: number,
  srcH: number,
  r: Rect,
  v: View,
  key: ViewKey,
  factor: number,
  fx: number,
  fy: number,
): View {
  const p = placement(srcW, srcH, r, v, key);
  const [zmin, zmax] = zoomLimits(key, srcW, srcH);
  const nz = clamp(p.zoom * factor, zmin, zmax);
  // Källpunkt under fingret
  const u = (fx - p.x) / p.w;
  const w2 = p.w * (nz / p.zoom);
  const h2 = p.h * (nz / p.zoom);
  // Ny bildposition så att u hamnar under fingret igen
  const nx = fx - u * w2;
  const vv = (fy - p.y) / p.h;
  const ny = fy - vv * h2;
  const cx = (r.x + r.w / 2 - nx) / w2;
  const cy = (r.y + r.h / 2 - ny) / h2;
  return normalizeView(srcW, srcH, r, { zoom: nz, cx, cy }, key);
}

export function hitRegion(mode: CropMode, y: number): { key: ViewKey; rect: Rect } {
  const regions = regionsFor(mode);
  for (const reg of regions) if (y >= reg.rect.y && y < reg.rect.y + reg.rect.h) return reg;
  return regions[regions.length - 1];
}
