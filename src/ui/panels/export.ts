import { store } from '../../state';
import { fmtBytes } from '../../core/format';
import { ExportSession, UnsupportedError, webCodecsLikelySupported, type ExportResult } from '../../export/exporter';
import { h, svgIcon, ICONS, section, segmented, toast, toggle } from '../dom';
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

  // "Förbättra kvalitet" – 1-knappsläge med live-förhandsvisning (compositorn läser exportSettings.enhance)
  const enhanceState = h('span', { class: 'enhance-state' });
  const enhanceBtn = h(
    'button',
    {
      type: 'button',
      class: 'enhance-btn',
      'aria-pressed': 'false',
      onclick: () => {
        store.update((p) => (p.exportSettings.enhance = !p.exportSettings.enhance), 'export');
        syncEnhance();
        toast(es().enhance ? '✨ Förbättra kvalitet: PÅ – se förhandsvisningen' : 'Förbättra kvalitet: AV');
      },
    },
    h('span', { class: 'enhance-icon', 'aria-hidden': 'true' }, '✨'),
    h('span', { class: 'enhance-text' },
      h('strong', null, 'Förbättra kvalitet'),
      h('small', null, 'Skärpa + klarhet + kontrast/färgdjup · 18–24 Mbps')),
    enhanceState,
  );
  function syncEnhance() {
    const on = es().enhance;
    enhanceBtn.setAttribute('aria-pressed', String(on));
    enhanceState.textContent = on ? 'PÅ' : 'AV';
  }
  syncEnhance();
  const autoSave = toggle('Spara till mobilen automatiskt när exporten är klar', es().autoSave, (v) =>
    store.update((p) => (p.exportSettings.autoSave = v), 'export'),
  );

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
    const files = store.clips.map((c) => store.fileOf(c.id));
    if (!files.length || files.some((f) => !f)) return toast('Importera ett klipp först', 'error');
    app.preview.pause();
    const req = {
      files: files as File[],
      spec: store.renderSpec(),
      audio: store.audioSpec(),
      musicFile: store.musicFile,
      music: p.music ? { ...p.music } : null,
      fps: p.exportSettings.fps,
      quality: p.exportSettings.quality,
    };
    session = new ExportSession(req);
    const useRecorder = forceRecorder || p.exportSettings.engine === 'recorder' || !wc || store.clips.some((c) => !c.media.demuxable);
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
    const filename = `li3-short-${stamp}.${r.ext}`;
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

    const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    // Ett tryck = direkt nedladdning (ingen delningsmeny). "Dela" finns som valfri knapp bredvid.
    resultView.replaceChildren(
      h('h3', { class: 'card-title' }, '✅ Din Short är klar'),
      video,
      h('p', { class: 'hint tabular-nums' }, `${r.width}×${r.height} · ${fmtBytes(r.blob.size)} · ${r.note ?? r.method} · ${secs.toFixed(1)} s`),
      h('div', { class: 'save-row' },
        h('button', { type: 'button', class: 'btn-export', onclick: download }, svgIcon(ICONS.download, 'w-7 h-7'), h('span', null, 'SPARA TILL MOBILEN')),
        ...(canShare
          ? [h('button', { type: 'button', class: 'btn-share', onclick: share, 'aria-label': 'Dela' }, svgIcon(ICONS.share, 'w-6 h-6'), h('span', null, 'Dela'))]
          : [])),
      h('p', { class: 'hint' }, isIos
        ? 'iPhone: filen sparas i Filer → Hämtade filer. Vill du ha den i Bilder, tryck "Dela" → "Spara video".'
        : 'Filen sparas direkt i Hämtade filer / Nedladdningar.'),
    );
    resultView.classList.remove('hidden');
    // Scrolla bara panelen (scrollIntoView skulle även flytta hela sidan och dölja förhandsvisningen)
    const host = resultView.closest('.panel-host');
    if (host) host.scrollTo({ top: host.scrollTop + resultView.getBoundingClientRect().top - host.getBoundingClientRect().top - 8, behavior: 'smooth' });
    else resultView.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    if (es().autoSave) download();
  }

  function refresh() {
    const p = store.get();
    if (!p.media) return;
    const clips = store.clips;
    const len = store.sequence().duration;
    const modeName = { crop: 'Full 9:16 Crop', blur: 'Leonida Blur-Fill', split: 'Action Split' };
    const modes = [...new Set(clips.map((c) => modeName[c.mode]))].join(' / ');
    const slowN = clips.filter((c) => c.slowmo.enabled).length;
    const slow = slowN
      ? clips.length > 1
        ? ` · slow-mo i ${slowN} klipp`
        : ` · slow-mo ${p.slowmo.speed}× (${p.slowmo.mode === 'all' ? 'hela' : 'intervall'})`
      : '';
    const subs = clips.reduce((a, c) => a + c.subtitles.length, 0);
    const ranges = clips.reduce((a, c) => a + c.ranges.length, 0);
    const extras = [
      p.hook.enabled ? 'hook' : '',
      subs ? `${subs} undertexter` : '',
      ranges ? `${ranges} radioskydd` : '',
      p.music ? 'musik' : '',
      p.frame.enabled ? `neonröd ram (${{ thin: 'tunn', medium: 'mellan', strong: 'kraftig' }[p.frame.strength]})` : '',
      p.exportSettings.enhance ? '✨ förbättrad' : '',
    ].filter(Boolean);
    summary.textContent =
      `${len.toFixed(1)} s · ${clips.length > 1 ? `${clips.length} klipp · ` : ''}${modes}${slow} · ${extras.length ? extras.join(' · ') : 'rent klipp (inga tillägg)'}` +
      (len > 60 ? ' · ⚠️ över 60 s' : '');
    syncEnhance();
  }

  const settings = section(
    'Export 1080 × 1920',
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Bildfrekvens'), fps.el),
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Kvalitet'), quality.el),
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Motor'), engine.el),
    engineInfo,
    autoSave.el,
  );
  const action = h('section', { class: 'card card-glow' }, summary, enhanceBtn, exportBtn, fallbackBtn, progressView, resultView);
  return { el: h('div', { class: 'panel-stack' }, action, settings), refresh };
}
