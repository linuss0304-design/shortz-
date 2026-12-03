let ctx: AudioContext | null = null;

/** Delad AudioContext (skapas/återupptas helst i en användargest – krav på iOS). */
export function getAudioCtx(): AudioContext {
  if (!ctx) {
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    ctx = new AC({ latencyHint: 'interactive' });
  }
  if (ctx.state === 'suspended') void ctx.resume();
  return ctx;
}

export function decodeAudio(ac: BaseAudioContext, buf: ArrayBuffer): Promise<AudioBuffer> {
  return new Promise((res, rej) => {
    const p = ac.decodeAudioData(buf, res, rej);
    if (p && typeof p.then === 'function') p.then(res, rej);
  });
}

/**
 * Stänger av tonhöjdskorrigering vid ändrad playbackRate, så att slow-motion i förhandsvisning
 * och kompatibilitetsexport låter som i WebCodecs-exporten (varispeed: lägre tonhöjd).
 */
export function disablePitchCorrection(el: HTMLMediaElement) {
  const m = el as HTMLMediaElement & { preservesPitch?: boolean; webkitPreservesPitch?: boolean; mozPreservesPitch?: boolean };
  m.preservesPitch = false;
  m.webkitPreservesPitch = false;
  m.mozPreservesPitch = false;
}
