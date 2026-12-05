import type { RenderSpec, AudioSpec, MusicSettings } from '../types';
import { OUT_W, OUT_H } from '../types';
import { Compositor } from '../core/compositor';
import { radioGain } from '../core/audioMix';
import { getAudioCtx, disablePitchCorrection } from '../core/audioCtx';
import { Sequence } from '../core/timemap';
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
  /** En fil per klipp, i samma ordning som spec.clips */
  files: File[];
  spec: RenderSpec;
  audio: AudioSpec;
  musicFile: File | null;
  music: MusicSettings | null;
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
  private req: ExportRequest;

  constructor(req: ExportRequest) {
    this.req = req;
  }

  /** Måste anropas synkront i klick-hanteraren. */
  prime() {
    this.kit = primeRecorderKit(this.req.files[0], this.req.musicFile);
  }

  cancel() {
    this.cancelled = true;
    this.worker?.postMessage({ type: 'cancel' });
    this.recorderStop?.();
  }

  async runWebCodecs(onProgress: Progress): Promise<ExportResult> {
    const { req } = this;
    // Musiken följer utdatatiden för hela sekvensen (blir längre med slow-motion)
    const dur = new Sequence(req.spec.clips).duration;
    let music: ExportJob['music'] = null;
    if (req.musicFile && req.music) {
      onProgress(0, 'Förbereder musik…');
      music = await prepareMusic(req.musicFile, req.music, dur, 48000);
    }
    const job: ExportJob = { files: req.files, spec: req.spec, audio: req.audio, music, fps: req.fps, quality: req.quality };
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
    const kit = this.kit ?? primeRecorderKit(this.req.files[0], this.req.musicFile);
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
  /** Byter videoelementets källa (nästa klipp); föregående objekt-URL släpps direkt */
  setVideo(file: File): void;
  dispose(): void;
}

function primeRecorderKit(file: File, musicFile: File | null): RecorderKit {
  const ac = getAudioCtx();
  let vurl: string | null = null;
  let murl: string | null = null;
  const video = document.createElement('video');
  video.playsInline = true;
  video.preload = 'auto';
  const setVideo = (f: File) => {
    if (vurl) URL.revokeObjectURL(vurl);
    vurl = URL.createObjectURL(f);
    video.src = vurl;
  };
  setVideo(file);
  const dest = ac.createMediaStreamDestination();
  const gameGain = ac.createGain();
  // Ljudet går bara till inspelningen, inte till högtalaren
  ac.createMediaElementSource(video).connect(gameGain).connect(dest);

  let music: HTMLAudioElement | null = null;
  let musicGain: GainNode | null = null;
  if (musicFile) {
    music = new Audio();
    murl = URL.createObjectURL(musicFile);
    music.src = murl;
    music.preload = 'auto';
    musicGain = ac.createGain();
    ac.createMediaElementSource(music).connect(musicGain).connect(dest);
  }
  // Lås upp uppspelning inom gesten (iOS) – samma element återanvänds sedan för alla klipp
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
    setVideo,
    dispose() {
      video.pause();
      music?.pause();
      video.removeAttribute('src');
      video.load();
      if (music) {
        music.removeAttribute('src');
        music.load();
      }
      if (vurl) URL.revokeObjectURL(vurl);
      if (murl) URL.revokeObjectURL(murl);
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

/**
 * Realtidsinspelning av hela sekvensen. Klippen spelas ett i taget i samma (upplåsta) videoelement;
 * medan nästa klipp laddas och söks fram är MediaRecorder pausad, så att den inspelade tidslinjen
 * blir sömlös. Musiken pausas och synkas om vid varje klippstart.
 */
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
  const seq = new Sequence(spec.clips);
  const n = spec.clips.length;

  if (music && req.music) kit.musicGain!.gain.value = req.music.volume;

  const canvasStream = (canvas as HTMLCanvasElement & { captureStream(fps?: number): MediaStream }).captureStream(fps);
  const stream = new MediaStream([...canvasStream.getVideoTracks(), ...kit.dest.stream.getAudioTracks()]);
  const mimeType = pickRecorderMime();
  const rec = new MediaRecorder(stream, {
    ...(mimeType ? { mimeType } : {}),
    videoBitsPerSecond: spec.enhance ? (fps >= 60 ? 24_000_000 : 18_000_000) : fps >= 60 ? 14_000_000 : 10_000_000,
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

  let drawSpec = spec;
  const drawTimes: number[] = [];
  let enhanceDropped = false;
  disablePitchCorrection(video);

  for (let k = 0; k < n && running; k++) {
    const clip = spec.clips[k];
    const map = seq.maps[k];
    if (k > 0) {
      kit.setVideo(req.files[k]);
      await waitEvent(video, 'loadedmetadata');
    }
    video.pause();
    video.currentTime = clip.trimStart;
    await waitEvent(video, 'seeked', 5000);
    if (!running) break;
    const src = () => ({ img: video, w: video.videoWidth, h: video.videoHeight });
    comp.drawFrame(ctx, W, H, src(), drawSpec, k, clip.trimStart, seq.offsets[k]);
    if (music && req.music) music.currentTime = req.music.offset + seq.offsets[k];

    const muteSlow = clip.slowmo.enabled && clip.slowmo.audio === 'mute';
    /*
     * Slow-motion i realtid: videoelementets hastighet följer samma mappning som WebCodecs-exporten.
     * Bild och ljud kommer från samma element och glider därför aldrig isär, men hastighetsbytet måste
     * ske nära gränsen – annars hamnar slow-mo-avsnittet förskjutet. Därför (1) en timer riktad exakt
     * mot nästa gräns och (2) lookahead i ritloopen utifrån uppmätt tid per bildruta.
     */
    // Gränser: slow-motion-intervallet och klippets slut (då pausas video + inspelning direkt,
    // så att inget efter trim-slutet hinner spelas in – annars förskjuts efterföljande klipp)
    const boundaries = (map.slow ? [map.slow.a, map.slow.b] : []).concat(clip.trimEnd);
    let frameWall = 1 / 30;
    let lastWall = performance.now();
    let rateTimer: ReturnType<typeof setTimeout> | undefined;
    let clipRunning = true;
    const endClip = () => {
      if (!clipRunning) return;
      clipRunning = false;
      clearTimeout(rateTimer);
      video.pause();
      music?.pause();
      if (k < n - 1 && rec.state === 'recording') rec.pause();
    };
    const syncRate = (lookahead: number) => {
      const t = video.currentTime;
      if (t >= clip.trimEnd - 0.002) return endClip();
      const tq = t + lookahead * video.playbackRate * 0.5;
      const rate = map.rateAt(boundaries.some((x) => t < x && tq >= x) ? tq : t);
      if (Math.abs(video.playbackRate - rate) > 1e-3) video.playbackRate = rate;
      clearTimeout(rateTimer);
      const next = boundaries.find((x) => x > t + 1e-3);
      if (next !== undefined && clipRunning) {
        const wall = (next - t) / video.playbackRate;
        rateTimer = setTimeout(() => syncRate(0), Math.max(0, wall * 1000 - 4));
      }
    };
    const draw = () => {
      const t = video.currentTime;
      const now = performance.now();
      frameWall = 0.8 * frameWall + 0.2 * Math.min(0.5, (now - lastWall) / 1000);
      lastWall = now;
      syncRate(frameWall);
      const g = audio.gameVolume * radioGain(clip.ranges, t) * (muteSlow ? 1 - map.slowAmount(t) : 1);
      kit.gameGain.gain.setTargetAtTime(g, ac.currentTime, 0.01);
      const d0 = performance.now();
      comp.drawFrame(ctx, W, H, src(), drawSpec, k, Math.min(t, clip.trimEnd));
      // Realtidsinspelning: hinner enheten inte med förbättringen tappas bildrutor. Mät bildrutorna
      // 5–14 (efter uppvärmning) och stäng av förbättringen om medianen klart överskrider budgeten.
      if (drawSpec.enhance && drawTimes.length < 15) {
        drawTimes.push(performance.now() - d0);
        if (drawTimes.length === 15) {
          const m = drawTimes.slice(5).sort((x, y) => x - y)[5];
          if (m > 1000 / fps) {
            drawSpec = { ...drawSpec, enhance: false };
            enhanceDropped = true;
          }
        }
      }
      const o = seq.toGlobal(k, Math.min(t, clip.trimEnd));
      onProgress(Math.min(0.99, o / seq.duration), `Spelar in i realtid${n > 1 ? ` · klipp ${k + 1}/${n}` : ''} (kompatibilitetsläge)…`);
      if (t >= clip.trimEnd || video.ended) endClip();
    };

    video.playbackRate = map.rateAt(clip.trimStart);
    kit.gameGain.gain.value = audio.gameVolume * radioGain(clip.ranges, clip.trimStart);
    if (k === 0) rec.start(500);
    else rec.resume();
    await video.play();
    if (music) await music.play().catch(() => {});
    // Vid slow-motion kommer nya videobildrutor glesare – rita med rAF så att overlays animeras mjukt
    const vfc = 'requestVideoFrameCallback' in video && !map.slow;
    await new Promise<void>((resolve) => {
      const loop = () => {
        if (!running || !clipRunning) return resolve();
        draw();
        if (!running || !clipRunning) return resolve();
        if (vfc) (video as HTMLVideoElement).requestVideoFrameCallback(loop);
        else requestAnimationFrame(loop);
      };
      loop();
      // säkerhetsnät om bildruteanrop slutar komma (t.ex. vid sista bildrutan)
      const guard = setInterval(() => {
        if (!running || !clipRunning || video.currentTime >= clip.trimEnd || video.ended || video.paused) {
          endClip();
          clearInterval(guard);
          resolve();
        }
      }, 250);
    });
    // Pausa inspelningen medan nästa klipp laddas – ingen frusen bild eller tystnad i filen
    endClip();
  }
  if (rec.state !== 'inactive') {
    rec.stop();
    await stopped;
  }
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
    note:
      (ext === 'mp4' ? 'MediaRecorder (MP4)' : 'MediaRecorder (WebM – enheten saknar MP4-inspelning)') +
      (enhanceDropped ? ' · skärpning avstängd (enheten hann inte i realtid, hög bitrate behölls)' : ''),
  };
}
