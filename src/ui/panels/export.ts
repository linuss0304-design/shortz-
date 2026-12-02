import { store } from '../../state';
import { fmtBytes } from '../../core/format';
import { ExportSession, UnsupportedError, webCodecsLikelySupported, type ExportResult } from '../../export/exporter';
import { h, svgIcon, ICONS, section, segmented, toast } from '../dom';
import type { AppCtx, Panel } from '../ctx';

export function exportPanel(app: AppCtx): Panel {
  const es = () => store.get().exportSettings;
  const fps = segmented(
    [
      { value: 30, label: '30 fps' },
      { value: 60, label: '60 fps' },
    ],
    es().fps,
    (v) => store.update((p) => (p.exportSettings.fps = v as 30 | 60), 'export'),
  );
  const quality = segmented(
    [
      { value: 'standard', label: 'Standard' },
      { value: 'high', label: 'Hög bitrate' },
    ],
    es().quality,
    (v) => store.update((p) => (p.exportSettings.quality = v as 'standard' | 'high'), 'export'),
  );
  const engine = segmented(
    [
      { value: 'auto', label: 'Auto (WebCodecs)' },
      { value: 'recorder', label: 'Kompatibilitet' },
    ],
    es().engine,
    (v) => store.update((p) => (p.exportSettings.engine = v as 'auto' | 'recorder'), 'export'),
  );
  const wc = webCodecsLikelySupported();
  const engineInfo = h(
    'p',
    { class: `hint ${wc ? 'ok' : 'warn'}` },
    wc
      ? '⚡ WebCodecs finns: hårdvaruaccelererad H.264-export i bakgrundstråd, snabbare än realtid.'
      : '⚠️ WebCodecs saknas: exporten spelas in i realtid med Canvas + MediaRecorder.',
  );

  const summary = h('p', { class: 'export-summary' });

  // Progress-vy
  const pct = h('div', { class: 'pct' }, '0', h('span', null, '%'));
  const barFill = h('div', { class: 'bar-fill' });
  const stage = h('p', { class: 'hint tabular-nums' });
  const cancelBtn = h('button', { type: 'button', class: 'btn-ghost w-full' }, svgIcon(ICONS.x, 'w-5 h-5'), 'Avbryt');
  const progressView = h('div', { class: 'progress-view hidden', role: 'status', 'aria-live': 'polite' }, pct, h('div', { class: 'bar bar-lg' }, barFill), stage, cancelBtn);

  // Resultat-vy
  const resultView = h('div', { class: 'result-view hidden' });
  let resultUrl: string | null = null;

  const exportBtn = h('button', { type: 'button', class: 'btn-export', onclick: () => start() }, svgIcon(ICONS.export, 'w-7 h-7'), h('span', null, 'EXPORTERA SHORT'));
  const fallbackBtn = h('button', { type: 'button', class: 'btn-ghost w-full hidden', onclick: () => start(true) }, 'Försök i kompatibilitetsläge (realtid)');

  let session: ExportSession | null = null;
  cancelBtn.addEventListener('click', () => session?.cancel());

  function setProgress(p: number, label: string, speed?: number) {
    const v = Math.max(0, Math.min(100, Math.floor(p * 100)));
    pct.firstChild!.textContent = String(v);
    barFill.style.width = `${v}%`;
    const sp = speed && speed > 0 ? ` · ${speed.toFixed(0)} fps (${(speed / es().fps).toFixed(1)}× realtid)` : '';
    stage.textContent = `${label}${sp}`;
  }

  async function start(forceRecorder = false) {
    const p = store.get();
    if (!store.file || !p.media) return toast('Importera ett klipp först', 'error');
    app.preview.pause();
    const req = {
      file: store.file,
      spec: store.renderSpec(),
      audio: store.audioSpec(),
      musicFile: store.musicFile,
      music: p.music ? { ...p.music } : null,
      sourceSampleRate: p.media.audioSampleRate,
      fps: p.exportSettings.fps,
      quality: p.exportSettings.quality,
    };
    session = new ExportSession(req);
    const useRecorder = forceRecorder || p.exportSettings.engine === 'recorder' || !wc || !p.media.demuxable;
    // Lås upp media-element medan vi fortfarande är i klick-gesten (iOS)
    if (useRecorder) session.prime();

    exportBtn.disabled = true;
    fallbackBtn.classList.add('hidden');
    resultView.classList.add('hidden');
    progressView.classList.remove('hidden');
    setProgress(0, 'Startar…');
    const started = performance.now();
    let result: ExportResult | null = null;
    try {
      if (useRecorder) result = await session.runRecorder(setProgress);
      else {
        try {
          result = await session.runWebCodecs(setProgress);
        } catch (err) {
          if (err instanceof UnsupportedError) {
            toast(`WebCodecs räckte inte (${err.message}). Tryck för kompatibilitetsläge.`, 'error', 6000);
            fallbackBtn.classList.remove('hidden');
            return;
          }
          throw err;
        }
      }
      setProgress(1, 'Klar!');
      showResult(result, (performance.now() - started) / 1000);
    } catch (err) {
      const msg = (err as Error).message;
      if (msg === 'Avbruten') toast('Exporten avbröts');
      else {
        console.error(err);
        toast(`Exporten misslyckades: ${msg}`, 'error', 6000);
        if (!useRecorder) fallbackBtn.classList.remove('hidden');
      }
    } finally {
      session?.disposeKit();
      session = null;
      exportBtn.disabled = false;
      progressView.classList.add('hidden');
    }
  }

  function showResult(r: ExportResult, secs: number) {
    if (resultUrl) URL.revokeObjectURL(resultUrl);
    resultUrl = URL.createObjectURL(r.blob);
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const filename = `leonida-short-${stamp}.${r.ext}`;
    const file = new File([r.blob], filename, { type: r.blob.type || (r.ext === 'mp4' ? 'video/mp4' : 'video/webm') });
    const video = h('video', { src: resultUrl, controls: true, playsInline: true, loop: true, class: 'result-video' });
    video.setAttribute('playsinline', '');
    const canShare = !!navigator.canShare?.({ files: [file] });

    const share = async () => {
      try {
        await navigator.share({ files: [file], title: 'Min Short', text: '#Shorts' });
      } catch (err) {
        if ((err as Error).name !== 'AbortError') {
          toast('Delning misslyckades – laddar ner istället', 'error');
          download();
        }
      }
    };
    const download = () => {
      const a = h('a', { href: resultUrl!, download: filename });
      document.body.append(a);
      a.click();
      a.remove();
      toast('Nedladdning startad', 'ok');
    };

    resultView.replaceChildren(
      h('h3', { class: 'card-title' }, '✅ Din Short är klar'),
      video,
      h('p', { class: 'hint tabular-nums' }, `${r.width}×${r.height} · ${fmtBytes(r.blob.size)} · ${r.note ?? r.method} · ${secs.toFixed(1)} s`),
      ...(canShare
        ? [h('button', { type: 'button', class: 'btn-export', onclick: share }, svgIcon(ICONS.share, 'w-7 h-7'), h('span', null, 'SPARA TILL MOBILEN / DELA'))]
        : []),
      h('button', { type: 'button', class: canShare ? 'btn-ghost w-full' : 'btn-export', onclick: download }, svgIcon(ICONS.download, canShare ? 'w-5 h-5' : 'w-7 h-7'), h('span', null, canShare ? 'Ladda ner fil' : 'SPARA TILL MOBILEN')),
      h('p', { class: 'hint' }, canShare ? 'Tips: välj "Spara video" i delningsmenyn för att lägga den i kamerarullen.' : 'Filen hamnar i Hämtade filer.'),
    );
    resultView.classList.remove('hidden');
    resultView.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function refresh() {
    const p = store.get();
    if (!p.media) return;
    const len = p.trimEnd - p.trimStart;
    const modeName = { crop: 'Full 9:16 Crop', blur: 'Leonida Blur-Fill', split: 'Action Split' }[p.mode];
    summary.textContent = `${len.toFixed(1)} s · ${modeName} · ${p.subtitles.length} undertexter · ${p.ranges.length} radioskydd${p.music ? ' · musik' : ''}`;
  }

  const settings = section(
    'Export 1080 × 1920',
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Bildfrekvens'), fps.el),
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Kvalitet'), quality.el),
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Motor'), engine.el),
    engineInfo,
  );
  const action = h('section', { class: 'card card-glow' }, summary, exportBtn, fallbackBtn, progressView, resultView);
  return { el: h('div', { class: 'panel-stack' }, action, settings), refresh };
}
