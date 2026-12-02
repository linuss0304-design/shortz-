/// <reference lib="webworker" />
import {
  Input,
  BlobSource,
  ALL_FORMATS,
  VideoSampleSink,
  AudioSampleSink,
  Output,
  Mp4OutputFormat,
  BufferTarget,
  CanvasSource,
  AudioSampleSource,
  AudioSample,
  canEncodeVideo,
  canEncodeAudio,
  Quality,
  type VideoSample,
  type AudioCodec,
} from 'mediabunny';
import { Compositor, type FrameSource } from '../core/compositor';
import { loadFonts } from '../core/fonts';
import { radioGain, softClip } from '../core/audioMix';
import type { RenderSpec, AudioSpec } from '../types';
import type { Ctx2D } from '../core/canvas';

export interface ExportJob {
  file: File;
  spec: RenderSpec;
  audio: AudioSpec;
  /** Förrenderad musik (redan klippt till exportlängd), i samma samplingsfrekvens som musicRate */
  music: { channels: Float32Array[]; sampleRate: number } | null;
  fps: 30 | 60;
  quality: 'standard' | 'high';
}

export type WorkerMsg =
  | { type: 'progress'; p: number; fps: number; stage: string }
  | { type: 'unsupported'; reason: string }
  | { type: 'error'; message: string }
  | { type: 'done'; buffer: ArrayBuffer; mime: string; width: number; height: number; audioCodec: string | null; videoCodec: string };

const post = (m: WorkerMsg, transfer: Transferable[] = []) => postMessage(m, transfer);

let cancelled = false;
let activeOutput: Output | null = null;

self.onmessage = async (e: MessageEvent<{ type: 'start'; job: ExportJob } | { type: 'cancel' }>) => {
  if (e.data.type === 'cancel') {
    cancelled = true;
    try {
      await activeOutput?.cancel();
    } catch {
      /* redan avslutad */
    }
    return;
  }
  cancelled = false;
  try {
    await runExport(e.data.job);
  } catch (err) {
    if (cancelled) post({ type: 'error', message: 'Avbruten' });
    else post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
  }
};

function bitrateFor(w: number, h: number, fps: number, quality: 'standard' | 'high') {
  const base = (w * h) / (1080 * 1920);
  const mbps = (fps >= 60 ? 14 : 10) * (quality === 'high' ? 1.6 : 1) * base;
  return Math.round(mbps * 1_000_000);
}

async function pickVideoSize(fps: number, quality: 'standard' | 'high') {
  if (typeof VideoEncoder === 'undefined') return null;
  for (const [w, h] of [
    [1080, 1920],
    [720, 1280],
  ] as const) {
    const bitrate = bitrateFor(w, h, fps, quality);
    if (await canEncodeVideo('avc', { width: w, height: h, quality: new Quality({ bitrate }), frameRate: fps })) return { w, h, bitrate };
  }
  return null;
}

async function pickAudioCodec(): Promise<AudioCodec | null> {
  const opts = { numberOfChannels: 2, sampleRate: 48000, quality: new Quality({ bitrate: 192_000 }) };
  if (typeof AudioEncoder !== 'undefined' && (await canEncodeAudio('aac', opts))) return 'aac';
  // WASM-baserad AAC-encoder (libavcodec) som laddas först när den behövs
  try {
    const { registerAacEncoder } = await import('@mediabunny/aac-encoder');
    registerAacEncoder();
    if (await canEncodeAudio('aac', opts)) return 'aac';
  } catch (err) {
    console.warn('[export] AAC-polyfill kunde inte laddas', err);
  }
  if (typeof AudioEncoder !== 'undefined' && (await canEncodeAudio('opus', opts))) return 'opus';
  return null;
}

async function runExport(job: ExportJob) {
  const { spec, audio, fps } = job;
  if (typeof OffscreenCanvas === 'undefined' || typeof VideoDecoder === 'undefined') {
    return post({ type: 'unsupported', reason: 'WebCodecs/OffscreenCanvas saknas i den här webbläsaren' });
  }
  post({ type: 'progress', p: 0, fps: 0, stage: 'Förbereder…' });

  const fontsReady = loadFonts();
  const input = new Input({ source: new BlobSource(job.file), formats: ALL_FORMATS });
  try {
    const vTrack = await input.getPrimaryVideoTrack();
    if (!vTrack) throw new Error('Inget videospår hittades');
    if (!(await vTrack.canDecode())) {
      return post({ type: 'unsupported', reason: `Videokodeken (${await vTrack.getCodec()}) kan inte avkodas med WebCodecs här` });
    }
    const size = await pickVideoSize(fps, job.quality);
    if (!size) return post({ type: 'unsupported', reason: 'H.264-kodning via WebCodecs stöds inte på enheten' });

    const aTrack = await input.getPrimaryAudioTrack();
    const sourceAudioOk = !!aTrack && typeof AudioDecoder !== 'undefined' && (await aTrack.canDecode());
    const wantAudio = sourceAudioOk || !!job.music;
    const audioCodec = wantAudio ? await pickAudioCodec() : null;
    if (wantAudio && !audioCodec) return post({ type: 'unsupported', reason: 'Ingen ljudkodare (AAC/Opus) tillgänglig' });
    if (aTrack && !sourceAudioOk && !job.music) {
      return post({ type: 'unsupported', reason: 'Ljudspåret kan inte avkodas med WebCodecs här' });
    }

    await fontsReady;

    const W = size.w;
    const H = size.h;
    const canvas = new OffscreenCanvas(W, H);
    const ctx = canvas.getContext('2d', { alpha: false }) as Ctx2D;
    const comp = new Compositor();

    const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
    activeOutput = output;
    const videoSource = new CanvasSource(canvas, {
      codec: 'avc',
      quality: new Quality({ bitrate: size.bitrate }),
      keyFrameInterval: 1,
      latencyMode: 'quality',
    });
    output.addVideoTrack(videoSource, { frameRate: fps });

    let audioSource: AudioSampleSource | null = null;
    if (audioCodec) {
      audioSource = new AudioSampleSource({
        codec: audioCodec,
        quality: new Quality({ bitrate: 192_000 }),
        transform: { numberOfChannels: 2, sampleRate: 48000 },
      });
      output.addAudioTrack(audioSource);
    }
    await output.start();

    const t0 = audio.trimStart;
    const t1 = audio.trimEnd;
    const dur = t1 - t0;
    const totalFrames = Math.max(1, Math.round(dur * fps));

    // ---------- Ljud (strömmande, interfolieras med video) ----------
    const audioPump = audioSource ? makeAudioPump(audioSource, sourceAudioOk ? aTrack : null, job) : null;

    // ---------- Video ----------
    const rotation = await vTrack.getRotation();
    const sink = new VideoSampleSink(vTrack);
    const iter = sink.samples(t0, t1 + 0.5)[Symbol.asyncIterator]();
    let cur: VideoSample | null = null;
    let next: VideoSample | null = null;
    let ended = false;
    const pull = async () => {
      if (ended) return null;
      const r = await iter.next();
      if (r.done) {
        ended = true;
        return null;
      }
      return r.value;
    };
    next = await pull();

    // Mellanlager för roterade (t.ex. stående mobil-)klipp
    let rotCanvas: OffscreenCanvas | null = null;
    let rotCtx: OffscreenCanvasRenderingContext2D | null = null;

    const started = performance.now();
    let lastPost = 0;
    try {
      for (let i = 0; i < totalFrames; i++) {
        if (cancelled) throw new Error('Avbruten');
        const tSrc = t0 + i / fps;
        // Stega fram källbildrutor; stäng varje ersatt bildruta direkt (minnessnålt)
        while (next && next.timestamp <= tSrc + 1e-4) {
          cur?.close();
          cur = next;
          next = await pull();
        }
        const frame = cur ?? next;
        let src: FrameSource | null = null;
        if (frame) {
          if (rotation !== 0) {
            const dw = frame.displayWidth;
            const dh = frame.displayHeight;
            if (!rotCanvas || rotCanvas.width !== dw || rotCanvas.height !== dh) {
              rotCanvas = new OffscreenCanvas(dw, dh);
              rotCtx = rotCanvas.getContext('2d');
            }
            frame.drawWithFit(rotCtx!, { fit: 'fill' });
            src = { img: rotCanvas, w: dw, h: dh };
          } else {
            src = { img: frame.toCanvasImageSource(), w: frame.displayWidth, h: frame.displayHeight };
          }
        }
        comp.drawFrame(ctx, W, H, src, spec, tSrc);
        await videoSource.add(i / fps, 1 / fps);
        if (audioPump) await audioPump.fillUntil((i + 1) / fps + 0.3);

        const now = performance.now();
        if (now - lastPost > 120 || i === totalFrames - 1) {
          lastPost = now;
          const done = i + 1;
          post({
            type: 'progress',
            p: (done / totalFrames) * 0.97,
            fps: done / ((now - started) / 1000),
            stage: `Renderar bildruta ${done} / ${totalFrames}`,
          });
        }
      }
    } finally {
      cur?.close();
      next?.close();
      await iter.return?.(undefined);
    }

    if (audioPump) await audioPump.fillUntil(dur + 1, true);
    videoSource.close();
    audioSource?.close();
    post({ type: 'progress', p: 0.98, fps: 0, stage: 'Skriver MP4…' });
    await output.finalize();
    const buffer = (output.target as BufferTarget).buffer!;
    post(
      {
        type: 'done',
        buffer,
        mime: await output.getMimeType(),
        width: W,
        height: H,
        audioCodec,
        videoCodec: 'avc',
      },
      [buffer],
    );
  } finally {
    activeOutput = null;
    input.dispose();
  }
}

/**
 * Strömmande ljudmix: spelljud (med radioskydd + volym) + egen musik.
 * Varje avkodad AudioSample kopieras till små buffertar, mixas och stängs direkt.
 */
function makeAudioPump(dest: AudioSampleSource, aTrack: import('mediabunny').InputAudioTrack | null, job: ExportJob) {
  const { audio, music } = job;
  const t0 = audio.trimStart;
  const t1 = audio.trimEnd;
  const dur = t1 - t0;
  let written = 0; // sekunder (utdatatid) som skrivits
  let srcIter: AsyncIterator<AudioSample> | null = aTrack ? new AudioSampleSink(aTrack).samples(t0, t1)[Symbol.asyncIterator]() : null;
  let srcDone = !srcIter;
  const musicRate = music?.sampleRate ?? 48000;
  let lastSrcRate = 0;

  const musicAt = (ch: number, outT: number) => {
    if (!music) return 0;
    const idx = Math.floor(outT * musicRate);
    const arr = music.channels[Math.min(ch, music.channels.length - 1)];
    return idx >= 0 && idx < arr.length ? arr[idx] : 0;
  };

  async function emit(planes: Float32Array[], frames: number, sampleRate: number, outT: number) {
    const data = new Float32Array(frames * 2);
    data.set(planes[0].subarray(0, frames), 0);
    data.set(planes[1].subarray(0, frames), frames);
    const s = new AudioSample({ data, format: 'f32-planar', numberOfChannels: 2, sampleRate, timestamp: outT });
    try {
      await dest.add(s);
    } finally {
      s.close();
    }
  }

  return {
    async fillUntil(outLimit: number, flush = false) {
      const limit = Math.min(outLimit, dur);
      while (written < limit - 1e-6) {
        if (!srcDone && srcIter) {
          const r = await srcIter.next();
          if (r.done) {
            srcDone = true;
            continue;
          }
          const s = r.value;
          try {
            const sr = s.sampleRate;
            lastSrcRate = sr;
            const ch = s.numberOfChannels;
            const fr = s.numberOfFrames;
            // Trimma bort delar utanför [t0, t1]
            let startF = Math.max(0, Math.ceil((t0 - s.timestamp) * sr));
            let endF = Math.min(fr, Math.floor((t1 - s.timestamp) * sr));
            // Undvik överlapp med redan skrivet ljud
            const writtenSrcT = t0 + written;
            startF = Math.max(startF, Math.round((writtenSrcT - s.timestamp) * sr));
            if (endF <= startF) continue;
            const n = endF - startF;
            const inPlanes: Float32Array[] = [];
            for (let c = 0; c < ch; c++) {
              const p = new Float32Array(n);
              s.copyTo(p, { planeIndex: c, format: 'f32-planar', frameOffset: startF, frameCount: n });
              inPlanes.push(p);
            }
            const L = new Float32Array(n);
            const R = new Float32Array(n);
            const baseT = s.timestamp + startF / sr;
            for (let k = 0; k < n; k++) {
              const tSrc = baseT + k / sr;
              const g = audio.gameVolume * radioGain(audio.ranges, tSrc);
              const outT = tSrc - t0;
              const l = inPlanes[0][k];
              const r2 = ch > 1 ? inPlanes[1][k] : l;
              L[k] = softClip(l * g + musicAt(0, outT) * audio.musicVolume);
              R[k] = softClip(r2 * g + musicAt(1, outT) * audio.musicVolume);
            }
            await emit([L, R], n, sr, baseT - t0);
            written = Math.max(written, baseT - t0 + n / sr);
          } finally {
            s.close();
          }
        } else {
          // Inget (mer) spelljud: fyll med musik/tystnad i 100 ms-block
          const sr = lastSrcRate || musicRate;
          const n = Math.max(1, Math.min(Math.round(sr * 0.1), Math.round((dur - written) * sr)));
          if (dur - written <= 1 / sr) break;
          const L = new Float32Array(n);
          const R = new Float32Array(n);
          for (let k = 0; k < n; k++) {
            const outT = written + k / sr;
            L[k] = softClip(musicAt(0, outT) * audio.musicVolume);
            R[k] = softClip(musicAt(1, outT) * audio.musicVolume);
          }
          await emit([L, R], n, sr, written);
          written += n / sr;
        }
      }
      if (flush && srcIter && !srcDone) {
        await srcIter.return?.(undefined);
        srcDone = true;
      }
      srcIter = srcDone ? null : srcIter;
    },
  };
}
