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
import { TimeMap } from '../core/timemap';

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

export function bitrateFor(w: number, h: number, fps: number, quality: 'standard' | 'high', enhance = false) {
  const base = (w * h) / (1080 * 1920);
  let mbps = (fps >= 60 ? 14 : 10) * (quality === 'high' ? 1.6 : 1);
  // "Förbättra kvalitet": minst 18 Mbps (30 fps) / 24 Mbps (60 fps) vid 1080x1920,
  // så att detaljerna överlever YouTubes omkodning bättre
  if (enhance) mbps = Math.max(mbps, fps >= 60 ? 24 : 18);
  return Math.round(mbps * base * 1_000_000);
}

async function pickVideoSize(fps: number, quality: 'standard' | 'high', enhance: boolean) {
  if (typeof VideoEncoder === 'undefined') return null;
  for (const [w, h] of [
    [1080, 1920],
    [720, 1280],
  ] as const) {
    const bitrate = bitrateFor(w, h, fps, quality, enhance);
    // Kvalitetsläget vill ha konstant bitrate (VBR underskrider målet på enkelt innehåll), men alla
    // hårdvarukodare stöder inte det – då samma höga bitrate i variabelt läge.
    const modes: ('constant' | 'variable')[] = enhance ? ['constant', 'variable'] : ['variable'];
    for (const bitrateMode of modes) {
      if (await canEncodeVideo('avc', { width: w, height: h, quality: new Quality({ bitrate, bitrateMode }), frameRate: fps })) return { w, h, bitrate, bitrateMode };
    }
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
    const size = await pickVideoSize(fps, job.quality, spec.enhance);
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
    console.info(`[LI3] video ${W}x${H} @${fps} fps · ${(size.bitrate / 1e6).toFixed(1)} Mbps (${size.bitrateMode})${spec.enhance ? ' · förbättrad' : ''}`);
    const canvas = new OffscreenCanvas(W, H);
    const ctx = canvas.getContext('2d', { alpha: false }) as Ctx2D;
    const comp = new Compositor();

    const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
    activeOutput = output;
    const videoSource = new CanvasSource(canvas, {
      codec: 'avc',
      quality: new Quality({ bitrate: size.bitrate, bitrateMode: size.bitrateMode }),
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
    // Utdatatid ↔ källtid (slow-motion). Varje bildruta och varje ljudsampel mappas med samma funktion.
    const map = new TimeMap(t0, t1, spec.slowmo);
    const dur = map.duration;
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
        const tOut = i / fps;
        const tSrc = Math.min(t1, map.toSource(tOut));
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
        comp.drawFrame(ctx, W, H, src, spec, tSrc, tOut);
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
 * Strömmande ljudmix: spelljud (radioskydd + volym + slow-motion) + egen musik.
 *
 * Ljudet genereras i *utdatatid*: för varje utdatasampel n (tid τ = n/sr) slås källtiden
 * t = map.toSource(τ) upp och spelljudet interpoleras linjärt där. I slow-motion blir det
 * varispeed (lägre tonhöjd, som när man saktar ner film) och synken mot bilden är exakt per sampel,
 * eftersom videon använder samma mappning. Musiken följer utdatatiden och spelas i normal fart.
 * Avkodade AudioSamples kopieras till en liten ringbuffert och stängs direkt.
 */
function makeAudioPump(dest: AudioSampleSource, aTrack: import('mediabunny').InputAudioTrack | null, job: ExportJob) {
  const { audio, music } = job;
  const t0 = audio.trimStart;
  const t1 = audio.trimEnd;
  const map = new TimeMap(t0, t1, audio.slowmo);
  const dur = map.duration;
  const muteSlow = audio.slowmo.enabled && audio.slowmo.audio === 'mute';
  const musicRate = music?.sampleRate ?? 48000;

  let srcIter: AsyncIterator<AudioSample> | null = aTrack
    ? new AudioSampleSink(aTrack).samples(Math.max(0, t0 - 0.05), t1 + 0.1)[Symbol.asyncIterator]()
    : null;
  let srcDone = !srcIter;
  let sr = 0; // samplingsfrekvens (källans om den finns, annars musikens)

  // Ringbuffert för källjud (stereo) – index 0 motsvarar källtid bufT0
  let bufL = new Float32Array(0);
  let bufR = new Float32Array(0);
  let bufStart = 0; // första giltiga index
  let bufLen = 0; // antal giltiga sampel från bufStart
  let bufT0 = 0; // källtid för index bufStart
  let haveSrc = false;

  const ensureCap = (extra: number) => {
    if (bufStart + bufLen + extra <= bufL.length) return;
    const need = bufLen + extra;
    const cap = Math.max(need * 2, 65536);
    const nL = new Float32Array(cap);
    const nR = new Float32Array(cap);
    nL.set(bufL.subarray(bufStart, bufStart + bufLen));
    nR.set(bufR.subarray(bufStart, bufStart + bufLen));
    bufL = nL;
    bufR = nR;
    bufStart = 0;
  };

  /** Läser en AudioSample till ringbufferten. Returnerar false när källan är slut. */
  async function pullSource(): Promise<boolean> {
    if (srcDone || !srcIter) return false;
    const r = await srcIter.next();
    if (r.done) {
      srcDone = true;
      return false;
    }
    const s = r.value;
    try {
      const ch = s.numberOfChannels;
      const fr = s.numberOfFrames;
      if (!haveSrc) {
        sr = s.sampleRate;
        bufT0 = s.timestamp;
        haveSrc = true;
      }
      // Placera enligt tidsstämpel: luckor fylls med tystnad, överlapp hoppas över
      const endT = bufT0 + bufLen / sr;
      let skip = 0;
      let pad = Math.round((s.timestamp - endT) * sr);
      if (pad < 0) {
        skip = Math.min(fr, -pad);
        pad = 0;
      }
      pad = Math.min(pad, sr * 2);
      const n = fr - skip;
      if (n <= 0 && pad === 0) return true;
      ensureCap(pad + Math.max(0, n));
      const w = bufStart + bufLen;
      bufL.fill(0, w, w + pad);
      bufR.fill(0, w, w + pad);
      if (n > 0) {
        const tmp = new Float32Array(n);
        s.copyTo(tmp, { planeIndex: 0, format: 'f32-planar', frameOffset: skip, frameCount: n });
        bufL.set(tmp, w + pad);
        if (ch > 1) s.copyTo(tmp, { planeIndex: 1, format: 'f32-planar', frameOffset: skip, frameCount: n });
        bufR.set(tmp, w + pad);
      }
      bufLen += pad + Math.max(0, n);
      return true;
    } finally {
      s.close();
    }
  }

  /** Släpp sampel som ligger före källtid t (behåll lite marginal). */
  const dropBefore = (t: number) => {
    const k = Math.floor((t - bufT0) * sr) - 4;
    if (k > 0) {
      const d = Math.min(k, bufLen);
      bufStart += d;
      bufLen -= d;
      bufT0 += d / sr;
    }
  };

  const musicAt = (ch: number, outT: number) => {
    if (!music) return 0;
    const idx = Math.floor(outT * musicRate);
    const arr = music.channels[Math.min(ch, music.channels.length - 1)];
    return idx >= 0 && idx < arr.length ? arr[idx] : 0;
  };

  let written = 0; // antal utdatasampel som skrivits
  const CHUNK = 2048;

  return {
    async fillUntil(outLimit: number, flush = false) {
      // Fastställ samplingsfrekvens (behöver första källsamplet)
      if (!sr) {
        if (srcIter && !srcDone) await pullSource();
        if (!sr) sr = musicRate;
      }
      const limitT = Math.min(outLimit, dur);
      const total = Math.round(dur * sr);
      while (written < total && written / sr < limitT - 1e-9) {
        const n = Math.min(CHUNK, total - written);
        // Källtid som behövs för sista sampel i blocket (+1 för interpolation)
        const needT = map.toSource((written + n) / sr) + 2 / sr;
        while (!srcDone && (!haveSrc || bufT0 + bufLen / sr < needT)) {
          if (!(await pullSource())) break;
        }
        const L = new Float32Array(n);
        const R = new Float32Array(n);
        for (let k = 0; k < n; k++) {
          const outT = (written + k) / sr;
          const tSrc = map.toSource(outT);
          let gl = 0;
          let gr = 0;
          if (haveSrc && tSrc >= t0 && tSrc < t1) {
            const pos = (tSrc - bufT0) * sr;
            const i0 = Math.floor(pos);
            const f = pos - i0;
            if (i0 >= 0 && i0 + 1 < bufLen) {
              const a = bufStart + i0;
              gl = bufL[a] + (bufL[a + 1] - bufL[a]) * f;
              gr = bufR[a] + (bufR[a + 1] - bufR[a]) * f;
            } else if (i0 >= 0 && i0 < bufLen) {
              gl = bufL[bufStart + i0];
              gr = bufR[bufStart + i0];
            }
            let g = audio.gameVolume * radioGain(audio.ranges, tSrc);
            if (muteSlow) g *= 1 - map.slowAmount(tSrc);
            gl *= g;
            gr *= g;
          }
          L[k] = softClip(gl + musicAt(0, outT) * audio.musicVolume);
          R[k] = softClip(gr + musicAt(1, outT) * audio.musicVolume);
        }
        const data = new Float32Array(n * 2);
        data.set(L, 0);
        data.set(R, n);
        const sample = new AudioSample({ data, format: 'f32-planar', numberOfChannels: 2, sampleRate: sr, timestamp: written / sr });
        try {
          await dest.add(sample);
        } finally {
          sample.close();
        }
        written += n;
        if (haveSrc) dropBefore(map.toSource(written / sr));
      }
      if (flush && srcIter && !srcDone) {
        await srcIter.return?.(undefined);
        srcDone = true;
        srcIter = null;
      }
    },
  };
}
