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
import { Sequence } from '../core/timemap';

export interface ExportJob {
  /** En fil per klipp, i samma ordning som spec.clips */
  files: File[];
  spec: RenderSpec;
  audio: AudioSpec;
  /** Förrenderad musik (redan klippt till exportlängd) i 48 kHz */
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

const OUT_RATE = 48000;

interface ClipProbe {
  rotation: number;
  /** Ljudspåret finns och kan avkodas */
  audioOk: boolean;
}

/** Kontrollerar alla klipp innan rendering. Varje Input stängs direkt efteråt. */
async function probeClips(files: File[]): Promise<ClipProbe[] | { reason: string }> {
  const out: ClipProbe[] = [];
  for (let k = 0; k < files.length; k++) {
    const input = new Input({ source: new BlobSource(files[k]), formats: ALL_FORMATS });
    try {
      const v = await input.getPrimaryVideoTrack();
      if (!v) return { reason: `Klipp ${k + 1}: inget videospår hittades` };
      if (!(await v.canDecode())) return { reason: `Klipp ${k + 1}: videokodeken (${await v.getCodec()}) kan inte avkodas med WebCodecs här` };
      const a = await input.getPrimaryAudioTrack();
      const audioOk = !!a && typeof AudioDecoder !== 'undefined' && (await a.canDecode());
      if (a && !audioOk) return { reason: `Klipp ${k + 1}: ljudspåret kan inte avkodas med WebCodecs här` };
      out.push({ rotation: await v.getRotation(), audioOk });
    } finally {
      input.dispose();
    }
  }
  return out;
}

/** Strömmande videoläsare för ett klipp. close() stänger bildrutor, avkodare och filläsare direkt. */
async function openClipVideo(file: File, t0: number, t1: number) {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const track = (await input.getPrimaryVideoTrack())!;
  const iter = new VideoSampleSink(track).samples(t0, t1 + 0.5)[Symbol.asyncIterator]();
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
  return {
    /** Bildrutan som visas vid källtid t (ersatta bildrutor stängs direkt) */
    async frameAt(t: number): Promise<VideoSample | null> {
      while (next && next.timestamp <= t + 1e-4) {
        cur?.close();
        cur = next;
        next = await pull();
      }
      return cur ?? next;
    },
    async close() {
      cur?.close();
      next?.close();
      cur = next = null;
      try {
        await iter.return?.(undefined); // stänger VideoDecoder
      } finally {
        input.dispose();
      }
    },
  };
}

async function runExport(job: ExportJob) {
  const { spec, fps } = job;
  if (typeof OffscreenCanvas === 'undefined' || typeof VideoDecoder === 'undefined') {
    return post({ type: 'unsupported', reason: 'WebCodecs/OffscreenCanvas saknas i den här webbläsaren' });
  }
  if (!spec.clips.length || spec.clips.length !== job.files.length) throw new Error('Inga klipp att exportera');
  post({ type: 'progress', p: 0, fps: 0, stage: 'Förbereder…' });

  const fontsReady = loadFonts();
  const probes = await probeClips(job.files);
  if (!Array.isArray(probes)) return post({ type: 'unsupported', reason: probes.reason });
  const size = await pickVideoSize(fps, job.quality, spec.enhance);
  if (!size) return post({ type: 'unsupported', reason: 'H.264-kodning via WebCodecs stöds inte på enheten' });

  const anyAudio = probes.some((p) => p.audioOk);
  const wantAudio = anyAudio || !!job.music;
  const audioCodec = wantAudio ? await pickAudioCodec() : null;
  if (wantAudio && !audioCodec) return post({ type: 'unsupported', reason: 'Ingen ljudkodare (AAC/Opus) tillgänglig' });

  await fontsReady;

  const W = size.w;
  const H = size.h;
  console.info(
    `[LI3] video ${W}x${H} @${fps} fps · ${(size.bitrate / 1e6).toFixed(1)} Mbps (${size.bitrateMode})${spec.enhance ? ' · förbättrad' : ''} · ${spec.clips.length} klipp${spec.frame.enabled ? ` · ram ${spec.frame.strength}` : ''}`,
  );
  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext('2d', { alpha: false }) as Ctx2D;
  const comp = new Compositor();

  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
  activeOutput = output;
  let clipVideo: Awaited<ReturnType<typeof openClipVideo>> | null = null;
  let audioPump: ReturnType<typeof makeAudioPump> | null = null;
  try {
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
        transform: { numberOfChannels: 2, sampleRate: OUT_RATE },
      });
      output.addAudioTrack(audioSource);
    }
    await output.start();

    // Utdatatid ↔ (klipp, källtid). Varje bildruta och varje ljudsampel mappas med samma sekvens.
    const seq = new Sequence(spec.clips);
    const dur = seq.duration;
    const totalFrames = Math.max(1, Math.round(dur * fps));
    const n = spec.clips.length;

    audioPump = audioSource ? makeAudioPump(audioSource, job, seq, probes) : null;

    // Mellanlager för roterade (t.ex. stående mobil-)klipp
    let rotCanvas: OffscreenCanvas | null = null;
    let rotCtx: OffscreenCanvasRenderingContext2D | null = null;

    const started = performance.now();
    let lastPost = 0;
    let k = -1;
    for (let i = 0; i < totalFrames; i++) {
      if (cancelled) throw new Error('Avbruten');
      const tOut = i / fps;
      const loc = seq.locate(tOut, Math.max(0, k));
      if (loc.i !== k) {
        // Nytt klipp: stäng föregående klipps avkodare + bildrutor + fil innan nästa öppnas
        await clipVideo?.close();
        clipVideo = null;
        k = loc.i;
        const c = spec.clips[k];
        clipVideo = await openClipVideo(job.files[k], c.trimStart, c.trimEnd);
      }
      const frame = await clipVideo!.frameAt(loc.tSrc);
      let src: FrameSource | null = null;
      if (frame) {
        if (probes[k].rotation !== 0) {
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
      comp.drawFrame(ctx, W, H, src, spec, k, loc.tSrc, tOut);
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
          stage: `${n > 1 ? `Klipp ${k + 1}/${n} · ` : ''}bildruta ${done} / ${totalFrames}`,
        });
      }
    }
    await clipVideo?.close();
    clipVideo = null;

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
    await clipVideo?.close().catch(() => {});
    await audioPump?.close().catch(() => {});
  }
}

/**
 * Strömmande ljudläsare för ett klipp: avkodade AudioSamples kopieras till en liten stereo-
 * ringbuffert (i klippets egen samplingsfrekvens) och stängs direkt.
 */
function openClipAudio(file: File) {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  let srcIter: AsyncIterator<AudioSample> | null = null;
  let srcDone = false;
  let started = false;
  let sr = 0;
  let bufL = new Float32Array(0);
  let bufR = new Float32Array(0);
  let bufStart = 0; // första giltiga index
  let bufLen = 0; // antal giltiga sampel från bufStart
  let bufT0 = 0; // källtid för index bufStart
  let have = false;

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

  async function pull(): Promise<boolean> {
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
      if (!have) {
        sr = s.sampleRate;
        bufT0 = s.timestamp;
        have = true;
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

  return {
    async start(t0: number, t1: number) {
      if (started) return;
      started = true;
      const a = await input.getPrimaryAudioTrack();
      if (!a) {
        srcDone = true;
        return;
      }
      srcIter = new AudioSampleSink(a).samples(Math.max(0, t0 - 0.05), t1 + 0.1)[Symbol.asyncIterator]();
    },
    /** Se till att källjud finns fram till källtid t */
    async ensure(t: number) {
      while (!srcDone && (!have || bufT0 + bufLen / sr < t)) if (!(await pull())) break;
    },
    /** Linjärt interpolerat stereosampel vid källtid t (0 utanför bufferten) */
    read(t: number, out: [number, number]) {
      out[0] = 0;
      out[1] = 0;
      if (!have) return;
      const pos = (t - bufT0) * sr;
      const i0 = Math.floor(pos);
      const f = pos - i0;
      if (i0 >= 0 && i0 + 1 < bufLen) {
        const a = bufStart + i0;
        out[0] = bufL[a] + (bufL[a + 1] - bufL[a]) * f;
        out[1] = bufR[a] + (bufR[a + 1] - bufR[a]) * f;
      } else if (i0 >= 0 && i0 < bufLen) {
        out[0] = bufL[bufStart + i0];
        out[1] = bufR[bufStart + i0];
      }
    },
    /** Släpp sampel före källtid t (behåll lite marginal) */
    dropBefore(t: number) {
      if (!have) return;
      const k = Math.floor((t - bufT0) * sr) - 4;
      if (k > 0) {
        const d = Math.min(k, bufLen);
        bufStart += d;
        bufLen -= d;
        bufT0 += d / sr;
      }
    },
    async close() {
      srcDone = true;
      bufL = bufR = new Float32Array(0);
      try {
        await srcIter?.return?.(undefined); // stänger AudioDecoder
      } finally {
        srcIter = null;
        input.dispose();
      }
    },
  };
}

/**
 * Strömmande ljudmix för hela sekvensen: spelljud per klipp (radioskydd + volym + slow-motion) + musik.
 *
 * Ljudet genereras i *utdatatid* med fast 48 kHz: för varje utdatasampel n (tid τ = n/48000) slås
 * klipp k och källtid t = maps[k].toSource(τ − offset[k]) upp och spelljudet interpoleras linjärt där
 * (varispeed i slow-motion, och omsampling från klippets egen frekvens). Videon använder samma
 * sekvens, så bild och ljud kan inte glida isär – inte heller över klippgränserna. Bara klippet som
 * spelas har en öppen ljudavkodare; föregående klipps avkodare stängs så snart dess sista sampel skrivits.
 * Varje klipp tonas in/ut 8 ms för att undvika klick vid klippbytet.
 */
function makeAudioPump(dest: AudioSampleSource, job: ExportJob, seq: Sequence, probes: ClipProbe[]) {
  const { audio, music, spec } = job;
  const sr = OUT_RATE;
  const dur = seq.duration;
  const total = Math.round(dur * sr);
  const bounds = seq.offsets.map((o) => Math.round(o * sr)).concat(total);
  const musicRate = music?.sampleRate ?? sr;
  const FADE = 0.008;

  let k = -1;
  let reader: ReturnType<typeof openClipAudio> | null = null;
  let written = 0;
  const CHUNK = 2048;
  const tmp: [number, number] = [0, 0];

  const musicAt = (ch: number, outT: number) => {
    if (!music) return 0;
    const idx = Math.floor(outT * musicRate);
    const arr = music.channels[Math.min(ch, music.channels.length - 1)];
    return idx >= 0 && idx < arr.length ? arr[idx] : 0;
  };

  return {
    async fillUntil(outLimit: number, flush = false) {
      const limitN = Math.min(total, Math.ceil(Math.min(outLimit, dur) * sr));
      while (written < total && (written < limitN || flush)) {
        // Vilket klipp hör nästa sampel till? Byt läsare vid gränsen.
        let kk = Math.max(0, k);
        while (kk < seq.length - 1 && written >= bounds[kk + 1]) kk++;
        if (kk !== k) {
          await reader?.close();
          reader = null;
          k = kk;
          const c = spec.clips[k];
          if (probes[k].audioOk) {
            reader = openClipAudio(job.files[k]);
            await reader.start(c.trimStart, c.trimEnd);
          }
        }
        const c = spec.clips[k];
        const map = seq.maps[k];
        const off = seq.offsets[k];
        const clipDur = map.duration;
        const muteSlow = c.slowmo.enabled && c.slowmo.audio === 'mute';
        // Blocket stannar vid klippgränsen så att ett block alltid hör till ett klipp
        const n = Math.min(CHUNK, bounds[k + 1] - written, total - written);
        if (n <= 0) break; // kan inte inträffa (gränsen hanteras ovan) – skydd mot oändlig loop
        if (reader) await reader.ensure(map.toSource((written + n) / sr - off) + 4 / sr);
        const data = new Float32Array(n * 2);
        for (let j = 0; j < n; j++) {
          const outT = (written + j) / sr;
          const local = outT - off;
          const tSrc = map.toSource(local);
          let gl = 0;
          let gr = 0;
          if (reader && tSrc >= c.trimStart && tSrc < c.trimEnd) {
            reader.read(tSrc, tmp);
            let g = audio.gameVolume * radioGain(c.ranges, tSrc);
            if (muteSlow) g *= 1 - map.slowAmount(tSrc);
            g *= Math.min(1, local / FADE, (clipDur - local) / FADE);
            gl = tmp[0] * g;
            gr = tmp[1] * g;
          }
          data[j] = softClip(gl + musicAt(0, outT) * audio.musicVolume);
          data[n + j] = softClip(gr + musicAt(1, outT) * audio.musicVolume);
        }
        const sample = new AudioSample({ data, format: 'f32-planar', numberOfChannels: 2, sampleRate: sr, timestamp: written / sr });
        try {
          await dest.add(sample);
        } finally {
          sample.close();
        }
        written += n;
        reader?.dropBefore(map.toSource(written / sr - off));
      }
      if (flush) {
        await reader?.close();
        reader = null;
      }
    },
    async close() {
      await reader?.close();
      reader = null;
    },
  };
}
