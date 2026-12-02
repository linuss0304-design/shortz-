import type { MusicSettings } from '../types';
import { decodeAudio } from '../core/audioCtx';

/**
 * Avkodar musikfilen och renderar exakt den bit som behövs (offset → offset + längd)
 * i målfrekvensen med OfflineAudioContext. Resultatet (≤ 60 s stereo) skickas till export-workern.
 */
export async function prepareMusic(
  file: File,
  settings: MusicSettings,
  duration: number,
  sampleRate: number,
): Promise<{ channels: Float32Array[]; sampleRate: number }> {
  const OAC =
    window.OfflineAudioContext ?? (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext }).webkitOfflineAudioContext;
  const decoded = await decodeAudio(new OAC(2, 1, sampleRate), await file.arrayBuffer());
  const len = Math.max(1, Math.ceil(duration * sampleRate));
  const off = new OAC(2, len, sampleRate);
  const src = off.createBufferSource();
  src.buffer = decoded;
  const g = off.createGain();
  const fade = Math.min(1.5, duration / 4);
  g.gain.setValueAtTime(1, Math.max(0, duration - fade));
  g.gain.linearRampToValueAtTime(0, duration);
  src.connect(g).connect(off.destination);
  src.start(0, Math.max(0, Math.min(settings.offset, decoded.duration - 0.05)));
  const rendered: AudioBuffer = await new Promise((res, rej) => {
    off.oncomplete = (e) => res(e.renderedBuffer);
    const p = off.startRendering() as unknown as Promise<AudioBuffer> | undefined;
    if (p && typeof p.then === 'function') p.then(res, rej);
  });
  const channels = [0, 1].map((c) => rendered.getChannelData(Math.min(c, rendered.numberOfChannels - 1)).slice());
  return { channels, sampleRate };
}
