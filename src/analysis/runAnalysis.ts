import type { Marker } from '../types';
import { ActionDetector, downmix } from './actionDetector';
import AnalysisWorker from './analysis.worker.ts?worker';

export interface AnalysisOutput {
  markers: Marker[];
  energy: Float32Array;
  method: 'webcodecs' | 'webaudio';
}

const FALLBACK_MAX_BYTES = 350 * 1024 * 1024;

/** Kör action-detektorn. Primärt strömmande i Web Worker, annars Web Audio API (decodeAudioData). */
export async function analyzeAudio(
  file: File,
  duration: number,
  onProgress: (p: number, label: string) => void,
): Promise<AnalysisOutput> {
  try {
    return await runWorker(file, duration, onProgress);
  } catch (err) {
    if (err instanceof NoAudioError) throw err;
    console.warn('[analys] worker-vägen misslyckades, provar Web Audio API', err);
    return await runWebAudio(file, duration, onProgress);
  }
}

export class NoAudioError extends Error {
  constructor() {
    super('Klippet saknar ljudspår');
  }
}

function runWorker(file: File, duration: number, onProgress: (p: number, label: string) => void): Promise<AnalysisOutput> {
  return new Promise((resolve, reject) => {
    const w = new AnalysisWorker();
    w.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'progress') onProgress(m.p, 'Analyserar ljud (strömmande)…');
      else if (m.type === 'done') {
        w.terminate();
        resolve({ markers: m.markers, energy: m.energy, method: 'webcodecs' });
      } else if (m.type === 'noaudio') {
        w.terminate();
        reject(new NoAudioError());
      } else {
        w.terminate();
        reject(new Error(m.message ?? m.type));
      }
    };
    w.onerror = (ev) => {
      w.terminate();
      reject(new Error(ev.message || 'Worker-fel'));
    };
    w.postMessage({ file, duration });
  });
}

/**
 * Fallback: AudioContext.decodeAudioData. Kräver att filen läses in, så den används bara när
 * WebCodecs saknas och filen är rimligt stor. Avkodas till 22,05 kHz för att halvera minnet.
 */
async function runWebAudio(file: File, duration: number, onProgress: (p: number, label: string) => void): Promise<AnalysisOutput> {
  if (file.size > FALLBACK_MAX_BYTES) {
    throw new Error('Filen är för stor för analys utan WebCodecs-stöd. Korta ner klippet och försök igen.');
  }
  onProgress(0.05, 'Avkodar ljud med Web Audio API…');
  const Offline =
    window.OfflineAudioContext ?? (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext }).webkitOfflineAudioContext;
  const ctx = new Offline(1, 1, 22050);
  const buf = await file.arrayBuffer();
  const audio = await new Promise<AudioBuffer>((res, rej) => ctx.decodeAudioData(buf, res, rej));
  const det = new ActionDetector(audio.sampleRate);
  const chans = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i));
  const CH = audio.sampleRate * 5;
  const mono = new Float32Array(CH);
  for (let off = 0; off < audio.length; off += CH) {
    const n = Math.min(CH, audio.length - off);
    det.push(downmix(chans.map((c) => c.subarray(off, off + n)), n, mono));
    onProgress(0.1 + 0.85 * (off / audio.length), 'Analyserar ljud…');
    await new Promise((r) => setTimeout(r, 0));
  }
  const res = det.finish(duration);
  return { markers: res.markers, energy: res.energy, method: 'webaudio' };
}
