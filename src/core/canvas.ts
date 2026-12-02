export type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;
export type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export function makeCanvas(w: number, h: number): AnyCanvas {
  if (typeof document !== 'undefined') {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }
  return new OffscreenCanvas(w, h);
}

export function ctx2d(c: AnyCanvas, opts?: CanvasRenderingContext2DSettings): Ctx2D {
  const ctx = c.getContext('2d', opts) as Ctx2D | null;
  if (!ctx) throw new Error('2D-canvas stöds inte');
  return ctx;
}
