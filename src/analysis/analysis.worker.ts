/// <reference lib="webworker" />
import { Input, BlobSource, ALL_FORMATS, AudioSampleSink } from 'mediabunny';
import { ActionDetector, downmix } from './actionDetector';

/**
 * Analyserar ljudspåret strömmande: WebCodecs AudioDecoder (via mediabunny) avkodar bit för bit,
 * varje AudioSample stängs direkt – hela filen läses aldrig in i RAM.
 */
self.onmessage = async (e: MessageEvent<{ file: File; duration: number }>) => {
  const { file, duration } = e.data;
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track) {
      postMessage({ type: 'noaudio' });
      return;
    }
    if (typeof AudioDecoder === 'undefined' || !(await track.canDecode())) {
      postMessage({ type: 'unsupported' });
      return;
    }
    const sr = await track.getSampleRate();
    const det = new ActionDetector(sr);
    const sink = new AudioSampleSink(track);
    let planes: Float32Array[] = [];
    let mono = new Float32Array(0);
    let first = true;
    let lastPost = 0;
    for await (const s of sink.samples()) {
      try {
        if (first) {
          det.startTime = Math.max(0, s.timestamp);
          first = false;
        }
        const ch = s.numberOfChannels;
        const fr = s.numberOfFrames;
        if (planes.length !== ch || planes[0].length < fr) {
          planes = Array.from({ length: ch }, () => new Float32Array(fr));
          mono = new Float32Array(fr);
        }
        for (let c = 0; c < ch; c++) s.copyTo(planes[c], { planeIndex: c, format: 'f32-planar', frameCount: fr });
        det.push(downmix(planes, fr, mono));
        const now = performance.now();
        if (now - lastPost > 150) {
          lastPost = now;
          postMessage({ type: 'progress', p: Math.min(0.99, (s.timestamp + s.duration) / Math.max(0.1, duration)) });
        }
      } finally {
        s.close();
      }
    }
    const res = det.finish(duration);
    postMessage({ type: 'done', markers: res.markers, energy: res.energy }, [res.energy.buffer]);
  } catch (err) {
    postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) });
  } finally {
    input.dispose();
  }
};
