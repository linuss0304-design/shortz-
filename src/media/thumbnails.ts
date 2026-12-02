import { Input, BlobSource, ALL_FORMATS, CanvasSink } from 'mediabunny';

export interface Thumb {
  t: number;
  img: HTMLCanvasElement;
}

/**
 * Skapar miniatyrbilder för tidslinjen. Primärt WebCodecs-avkodning (snabb, sparsam),
 * annars sökning i ett dolt videoelement.
 */
export async function generateThumbs(
  file: File,
  duration: number,
  count: number,
  height: number,
  onThumb: (t: Thumb) => void,
  signal: { cancelled: boolean },
): Promise<void> {
  const times = Array.from({ length: count }, (_, i) => ((i + 0.5) / count) * duration);
  try {
    await viaMediabunny(file, times, height, onThumb, signal);
  } catch (err) {
    console.warn('[thumbs] WebCodecs misslyckades, använder videoelement', err);
    await viaVideo(file, times, height, onThumb, signal);
  }
}

function copyCanvas(src: CanvasImageSource, w: number, h: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  c.getContext('2d')!.drawImage(src, 0, 0, c.width, c.height);
  return c;
}

async function viaMediabunny(file: File, times: number[], height: number, onThumb: (t: Thumb) => void, signal: { cancelled: boolean }) {
  if (typeof VideoDecoder === 'undefined') throw new Error('VideoDecoder saknas');
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track || !(await track.canDecode())) throw new Error('kan inte avkoda');
    const dw = await track.getDisplayWidth();
    const dh = await track.getDisplayHeight();
    const width = Math.round((dw / dh) * height);
    const sink = new CanvasSink(track, { width, height, fit: 'fill', poolSize: 2 });
    let i = 0;
    for await (const wc of sink.canvasesAtTimestamps(times)) {
      if (signal.cancelled) break;
      if (wc) onThumb({ t: times[i], img: copyCanvas(wc.canvas, width, height) });
      i++;
    }
  } finally {
    input.dispose();
  }
}

async function viaVideo(file: File, times: number[], height: number, onThumb: (t: Thumb) => void, signal: { cancelled: boolean }) {
  const url = URL.createObjectURL(file);
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.preload = 'auto';
  v.src = url;
  try {
    await new Promise<void>((res, rej) => {
      v.onloadeddata = () => res();
      v.onerror = () => rej(new Error('video error'));
    });
    const width = Math.round((v.videoWidth / v.videoHeight) * height);
    for (const t of times) {
      if (signal.cancelled) break;
      await new Promise<void>((res) => {
        const done = () => {
          v.removeEventListener('seeked', done);
          res();
        };
        v.addEventListener('seeked', done);
        v.currentTime = t;
        setTimeout(done, 1500);
      });
      onThumb({ t, img: copyCanvas(v, width, height) });
    }
  } finally {
    v.removeAttribute('src');
    v.load();
    URL.revokeObjectURL(url);
  }
}
