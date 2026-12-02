import { Input, BlobSource, ALL_FORMATS } from 'mediabunny';
import type { MediaInfo } from '../types';

/** Läser metadata utan att läsa in hela filen (BlobSource läser bara de byte-intervall som behövs). */
export async function probeFile(file: File, video: HTMLVideoElement): Promise<MediaInfo> {
  const info: MediaInfo = {
    name: file.name,
    size: file.size,
    type: file.type,
    width: 0,
    height: 0,
    duration: 0,
    fps: null,
    videoCodec: null,
    audioCodec: null,
    hasAudio: false,
    audioSampleRate: null,
    audioChannels: null,
    demuxable: false,
  };

  // 1) Videoelementet – det är det som spelar upp förhandsvisningen, så det måste klara filen.
  await new Promise<void>((resolve, reject) => {
    const ok = () => {
      cleanup();
      resolve();
    };
    const fail = () => {
      cleanup();
      reject(new Error('Webbläsaren kan inte spela upp den här filen. Prova MP4 (H.264) eller MOV.'));
    };
    const cleanup = () => {
      video.removeEventListener('loadedmetadata', ok);
      video.removeEventListener('error', fail);
    };
    if (video.readyState >= 1) return resolve();
    video.addEventListener('loadedmetadata', ok);
    video.addEventListener('error', fail);
  });
  info.width = video.videoWidth;
  info.height = video.videoHeight;
  info.duration = Number.isFinite(video.duration) ? video.duration : 0;

  // 2) mediabunny för FPS, codec och ljudinfo
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const v = await input.getPrimaryVideoTrack();
    if (v) {
      info.demuxable = true;
      info.videoCodec = await v.getCodec();
      const dw = await v.getDisplayWidth();
      const dh = await v.getDisplayHeight();
      if (!info.width || !info.height) {
        info.width = dw;
        info.height = dh;
      }
      try {
        const m = await v.computeFrameRateMetrics({ targetPacketCount: 240 });
        info.fps = Math.round(m.bestGuessFrameRate * 100) / 100;
      } catch {
        const st = await v.computePacketStats(240);
        info.fps = Math.round(st.averagePacketRate * 100) / 100;
      }
      if (!info.duration) info.duration = (await input.getDurationFromMetadata()) ?? (await input.computeDuration());
    }
    const a = await input.getPrimaryAudioTrack();
    if (a) {
      info.hasAudio = true;
      info.audioCodec = await a.getCodec();
      info.audioSampleRate = await a.getSampleRate();
      info.audioChannels = await a.getNumberOfChannels();
    }
  } catch (err) {
    console.warn('[probe] mediabunny kunde inte läsa filen', err);
    info.hasAudio = true; // anta ljud – videoelementet avgör vid uppspelning
  } finally {
    input.dispose();
  }
  if (!info.width || !info.height || !info.duration) throw new Error('Kunde inte läsa videons upplösning eller längd.');
  return info;
}
