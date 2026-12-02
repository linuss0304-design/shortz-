import type { RenderSpec, AudioSpec, MusicSettings } from '../types';
import { OUT_W, OUT_H } from '../types';
import { Compositor } from '../core/compositor';
import { radioGain } from '../core/audioMix';
import { getAudioCtx } from '../core/audioCtx';
import { loadFonts } from '../core/fonts';
import { prepareMusic } from './musicPrep';
import type { ExportJob, WorkerMsg } from './export.worker';
import ExportWorker from './export.worker.ts?worker';

export interface ExportResult {
  blob: Blob;
  ext: 'mp4' | 'webm';
  method: 'webcodecs' | 'mediarecorder';
  width: number;
  height: number;
  note?: string;
}

export interface ExportRequest {
  file: File;
  spec: RenderSpec;
  audio: AudioSpec;
  musicFile: File | null;
  music: MusicSettings | null;
  sourceSampleRate: number | null;
  fps: 30 | 60;
  quality: 'standard' | 'high';
}

export type Progress = (p: number, stage: string, fps?: number) => void;

export class UnsupportedError extends Error {}

export function webCodecsLikelySupported(): boolean {
  return (
    typeof VideoEncoder !== 'undefined' &&
    typeof VideoDecoder !== 'undefined' &&
    typeof OffscreenCanvas !== 'undefined' &&
    typeof Worker !== 'undefined'
  );
}

export class ExportSession {
  private worker: Worker | null = null;
  private cancelled = false;
  private recorderStop: (() => void) | null = null;
  /** Element som "låses upp" direkt i klick-gesten, så att fallbacken får spela ljud på iOS. */
  private kit: RecorderKit | null = null;

  constructor(private req: ExportRequest) {}

  /** Måste anropas synkront i klick-hanteraren. */
  prime() {
    this.kit = primeRecorderKit(this.req.file, this.req.musicFile);
  }

  cancel() {
    this.cancelled = true;
    this.worker?.postMessage({ type: 'cancel' });
    this.recorderStop?.();
  }

  async runWebCodecs(onProgress: Progress): Promise<ExportResult> {
    const { req } = this;
    const dur = req.audio.trimEnd - req.audio.trimStart;
    let music: ExportJob['music'] = null;
    if (req.musicFile && req.music) {
      onProgress(0, 'Förbereder musik…');
      music = await prepareMusic(req.musicFile, req.music, dur, req.sourceSampleRate ?? 48000);
    }
    const job: ExportJob = { file: req.file, spec: req.spec, audio: req.audio, music, fps: req.fps, quality: req.quality };
    return new Promise<ExportResult>((resolve, reject) => {
      const w = new ExportWorker();
      this.worker = w;
      w.onmessage = (e: MessageEvent<WorkerMsg>) => {
        const m = e.data;
        switch (m.type) {
          case 'progress':
            onProgress(m.p, m.stage, m.fps);
            break;
          case 'done':
            w.terminate();
            this.worker = null;
            resolve({
              blob: new Blob([m.buffer], { type: 'video/mp4' }),
              ext: 'mp4',
              method: 'webcodecs',
              width: m.width,
              height: m.height,
              note: m.audioCodec ? `H.264 + ${m.audioCodec.toUpperCase()}` : 'H.264 (utan ljud)',
            });
            break;
          case 'unsupported':
            w.terminate();
            this.worker = null;
            reject(new UnsupportedError(m.reason));
            break;
          case 'error':
            w.terminate();
            this.worker = null;
            reject(new Error(m.message));
            break;
        }
      };
      w.onerror = (ev) => {
        w.terminate();
        this.worker = null;
        reject(new UnsupportedError(ev.message || 'Export-workern kunde inte starta'));
      };
      const transfer = music ? music.channels.map((c) => c.buffer as ArrayBuffer) : [];
      w.postMessage({ type: 'start', job }, transfer);
    });
  }

  async runRecorder(onProgress: Progress): Promise<ExportResult> {
    if (this.cancelled) throw new Error('Avbruten');
    const kit = this.kit ?? primeRecorderKit(this.req.file, this.req.musicFile);
    try {
      return await recordRealtime(this.req, kit, onProgress, (stop) => (this.recorderStop = stop));
    } finally {
      kit.dispose();
      this.kit = null;
    }
  }

  disposeKit() {
    this.kit?.dispose();
    this.kit = null;
  }
}

/* ------------------------------------------------------------------ */
/* Fallback: HTML5 Canvas + MediaRecorder (realtid)                    */
/* ------------------------------------------------------------------ */

interface RecorderKit {
  video: HTMLVideoElement;
  music: HTMLAudioElement | null;
  ac: AudioContext;
  dest: MediaStreamAudioDestinationNode;
  gameGain: GainNode;
  musicGain: GainNode | null;
  dispose(): void;
}

function primeRecorderKit(file: File, musicFile: File | null): RecorderKit {
  const ac = getAudioCtx();
  const urls: string[] = [];
  const video = document.createElement('video');
  video.playsInline = true;
  video.preload = 'auto';
  const vurl = URL.createObjectURL(file);
  urls.push(vurl);
  video.src = vurl;
  const dest = ac.createMediaStreamDestination();
  const gameGain = ac.createGain();
  // Ljudet går bara till inspelningen, inte till högtalaren
  ac.createMediaElementSource(video).connect(gameGain).connect(dest);

  let music: HTMLAudioElement | null = null;
  let musicGain: GainNode | null = null;
  if (musicFile) {
    music = new Audio();
    const murl = URL.createObjectURL(musicFile);
    urls.push(murl);
    music.src = murl;
    music.preload = 'auto';
    musicGain = ac.createGain();
    ac.createMediaElementSource(music).connect(musicGain).connect(dest);
  }
  // Lås upp uppspelning inom gesten (iOS)
  for (const el of [video, music]) {
    if (!el) continue;
    const p = el.play();
    if (p) p.then(() => el.pause()).catch(() => {});
  }
  return {
    video,
    music,
    ac,
    dest,
    gameGain,
    musicGain,
    dispose() {
      video.pause();
      music?.pause();
      video.removeAttribute('src');
      video.load();
      if (music) {
        music.removeAttribute('src');
        music.load();
      }
      urls.forEach((u) => URL.revokeObjectURL(u));
    },
  };
}

function pickRecorderMime(): string {
  const cands = [
    'video/mp4;codecs=avc1.640028,mp4a.40.2',
    'video/mp4;codecs=avc1,mp4a',
    'video/mp4;codecs=avc1',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ];
  for (const c of cands) if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(c)) return c;
  return '';
}

function waitEvent(el: HTMLMediaElement, ev: string, timeout = 8000) {
  return new Promise<void>((res) => {
    const done = () => {
      el.removeEventListener(ev, done);
      res();
    };
    el.addEventListener(ev, done);
    setTimeout(done, timeout);
  });
}

async function recordRealtime(
  req: ExportRequest,
  kit: RecorderKit,
  onProgress: Progress,
  registerStop: (stop: () => void) => void,
): Promise<ExportResult> {
  if (typeof MediaRecorder === 'undefined') throw new Error('MediaRecorder stöds inte i den här webbläsaren');
  const { video, music, ac } = kit;
  if (ac.state === 'suspended') await ac.resume();
  await loadFonts();
  if (video.readyState < 1) await waitEvent(video, 'loadedmetadata');

  const W = OUT_W;
  const H = OUT_H;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d', { alpha: false })!;
  const comp = new Compositor();
  const { spec, audio, fps } = req;

  video.pause();
  video.currentTime = audio.trimStart;
  await waitEvent(video, 'seeked', 5000);
  if (music && req.music) {
    music.currentTime = req.music.offset;
    kit.musicGain!.gain.value = req.music.volume;
  }
  comp.drawFrame(ctx, W, H, { img: video, w: video.videoWidth, h: video.videoHeight }, spec, audio.trimStart);

  const canvasStream = (canvas as HTMLCanvasElement & { captureStream(fps?: number): MediaStream }).captureStream(fps);
  const stream = new MediaStream([...canvasStream.getVideoTracks(), ...kit.dest.stream.getAudioTracks()]);
  const mimeType = pickRecorderMime();
  const rec = new MediaRecorder(stream, {
    ...(mimeType ? { mimeType } : {}),
    videoBitsPerSecond: fps >= 60 ? 14_000_000 : 10_000_000,
    audioBitsPerSecond: 192_000,
  });
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const stopped = new Promise<void>((res) => (rec.onstop = () => res()));

  let running = true;
  let aborted = false;
  registerStop(() => {
    aborted = true;
    running = false;
  });

  const dur = audio.trimEnd - audio.trimStart;
  const draw = () => {
    const t = video.currentTime;
    kit.gameGain.gain.setTargetAtTime(audio.gameVolume * radioGain(audio.ranges, t), ac.currentTime, 0.01);
    comp.drawFrame(ctx, W, H, { img: video, w: video.videoWidth, h: video.videoHeight }, spec, t);
    onProgress(Math.min(0.99, (t - audio.trimStart) / dur), 'Spelar in i realtid (kompatibilitetsläge)…');
    if (t >= audio.trimEnd || video.ended) running = false;
  };

  rec.start(500);
  await video.play();
  if (music) await music.play().catch(() => {});
  const vfc = 'requestVideoFrameCallback' in video;
  await new Promise<void>((resolve) => {
    const loop = () => {
      if (!running) return resolve();
      draw();
      if (!running) return resolve();
      if (vfc) (video as HTMLVideoElement).requestVideoFrameCallback(loop);
      else requestAnimationFrame(loop);
    };
    loop();
    // säkerhetsnät om bildruteanrop slutar komma (t.ex. vid sista bildrutan)
    const guard = setInterval(() => {
      if (!running || video.currentTime >= audio.trimEnd || video.ended || video.paused) {
        running = false;
        clearInterval(guard);
        resolve();
      }
    }, 250);
  });
  video.pause();
  music?.pause();
  rec.stop();
  await stopped;
  canvasStream.getTracks().forEach((t) => t.stop());
  if (aborted) throw new Error('Avbruten');
  const type = rec.mimeType || mimeType || 'video/webm';
  const ext = type.includes('mp4') ? 'mp4' : 'webm';
  return {
    blob: new Blob(chunks, { type: type.split(';')[0] }),
    ext,
    method: 'mediarecorder',
    width: W,
    height: H,
    note: ext === 'mp4' ? 'MediaRecorder (MP4)' : 'MediaRecorder (WebM – enheten saknar MP4-inspelning)',
  };
}
