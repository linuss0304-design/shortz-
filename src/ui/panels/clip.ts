import { store } from '../../state';
import { MAX_SHORT, type Marker } from '../../types';
import { fmtTime, fmtBytes } from '../../core/format';
import { analyzeAudio, NoAudioError } from '../../analysis/runAnalysis';
import { h, svgIcon, ICONS, section, toast, toggle, segmented } from '../dom';
import { timeField } from '../timeField';
import { MARKER_META } from '../timeline';
import type { AppCtx, Panel } from '../ctx';

export function clipPanel(app: AppCtx): Panel {
  const infoGrid = h('dl', { class: 'info-grid' });
  const startLbl = h('strong', { class: 'tabular-nums' });
  const endLbl = h('strong', { class: 'tabular-nums' });
  const lenLbl = h('strong', { class: 'tabular-nums' });
  const now = () => app.preview.currentTime;

  const nudge = (which: 'start' | 'end', d: number) =>
    store.update((p) => {
      const dur = p.media?.duration ?? 0;
      if (which === 'start') {
        p.trimStart = Math.max(0, Math.min(p.trimEnd - 1, p.trimStart + d));
        if (p.trimEnd - p.trimStart > MAX_SHORT) p.trimEnd = p.trimStart + MAX_SHORT;
      } else {
        p.trimEnd = Math.min(dur, Math.max(p.trimStart + 1, p.trimEnd + d));
        if (p.trimEnd - p.trimStart > MAX_SHORT) p.trimStart = p.trimEnd - MAX_SHORT;
      }
    }, 'trim');

  const setAt = (which: 'start' | 'end') =>
    store.update((p) => {
      const t = now();
      const dur = p.media?.duration ?? 0;
      if (which === 'start') {
        p.trimStart = Math.max(0, Math.min(t, dur - 1));
        if (p.trimEnd <= p.trimStart + 1) p.trimEnd = Math.min(dur, p.trimStart + 15);
        if (p.trimEnd - p.trimStart > MAX_SHORT) p.trimEnd = p.trimStart + MAX_SHORT;
      } else {
        p.trimEnd = Math.min(dur, Math.max(t, 1));
        if (p.trimEnd <= p.trimStart + 1) p.trimStart = Math.max(0, p.trimEnd - 15);
        if (p.trimEnd - p.trimStart > MAX_SHORT) p.trimStart = p.trimEnd - MAX_SHORT;
      }
    }, 'trim');

  const setLength = (len: number) =>
    store.update((p) => {
      const dur = p.media?.duration ?? 0;
      p.trimEnd = Math.min(dur, p.trimStart + len);
      if (p.trimEnd - p.trimStart < len) p.trimStart = Math.max(0, p.trimEnd - len);
    }, 'trim');

  const trimCard = section(
    'Trimma klippet',
    h('p', { class: 'hint' }, 'Dra handtagen på tidslinjen eller använd knapparna. Max 60 s för Shorts.'),
    h(
      'div',
      { class: 'trim-grid' },
      h('div', { class: 'trim-col' },
        h('span', { class: 'muted' }, 'Start'), startLbl,
        h('div', { class: 'btn-row' },
          h('button', { type: 'button', class: 'btn-sm', onclick: () => nudge('start', -0.1) }, '−0.1'),
          h('button', { type: 'button', class: 'btn-sm', onclick: () => nudge('start', 0.1) }, '+0.1')),
        h('button', { type: 'button', class: 'btn-sm btn-accent', onclick: () => setAt('start') }, 'Start här')),
      h('div', { class: 'trim-col' }, h('span', { class: 'muted' }, 'Längd'), lenLbl),
      h('div', { class: 'trim-col' },
        h('span', { class: 'muted' }, 'Slut'), endLbl,
        h('div', { class: 'btn-row' },
          h('button', { type: 'button', class: 'btn-sm', onclick: () => nudge('end', -0.1) }, '−0.1'),
          h('button', { type: 'button', class: 'btn-sm', onclick: () => nudge('end', 0.1) }, '+0.1')),
        h('button', { type: 'button', class: 'btn-sm btn-accent', onclick: () => setAt('end') }, 'Slut här')),
    ),
    h('div', { class: 'chip-row' }, ...[15, 30, 45, 60].map((n) => h('button', { type: 'button', class: 'chip', onclick: () => setLength(n) }, `${n} s`))),
  );

  /* ---------------- Höjdpunkter ---------------- */
  const progBar = h('div', { class: 'bar-fill' });
  const progWrap = h('div', { class: 'bar hidden' }, progBar);
  const progText = h('p', { class: 'hint hidden' });
  const markerList = h('div', { class: 'marker-list' });
  const markerDetail = h('div', { class: 'marker-detail hidden' });
  let busy = false;

  const findBtn = h(
    'button',
    { type: 'button', class: 'btn-neon w-full', onclick: () => void runFind() },
    svgIcon(ICONS.flame, 'w-6 h-6'),
    h('span', null, 'Hitta höjdpunkter'),
  );

  async function runFind() {
    const p = store.get();
    if (!store.file || !p.media || busy) return;
    busy = true;
    findBtn.disabled = true;
    progWrap.classList.remove('hidden');
    progText.classList.remove('hidden');
    const t0 = performance.now();
    try {
      const res = await analyzeAudio(store.file, p.media.duration, (pr, label) => {
        progBar.style.width = `${Math.round(pr * 100)}%`;
        progText.textContent = `${label} ${Math.round(pr * 100)} %`;
      });
      store.energy = res.energy;
      store.update((q) => (q.markers = res.markers), 'markers');
      const secs = ((performance.now() - t0) / 1000).toFixed(1);
      progText.textContent = res.markers.length
        ? `${res.markers.length} höjdpunkter hittade på ${secs} s (${res.method === 'webcodecs' ? 'strömmande WebCodecs' : 'Web Audio API'}). Tryck på en markör.`
        : 'Inga tydliga action-toppar hittades i ljudet.';
      toast(res.markers.length ? `🔥 ${res.markers.length} höjdpunkter` : 'Inga höjdpunkter hittades', res.markers.length ? 'ok' : 'info');
    } catch (err) {
      progText.textContent = err instanceof NoAudioError ? 'Klippet saknar ljudspår – inget att analysera.' : `Analysen misslyckades: ${(err as Error).message}`;
      toast(progText.textContent, 'error');
    } finally {
      busy = false;
      findBtn.disabled = false;
      progWrap.classList.add('hidden');
    }
  }

  function clipAround(m: Marker, len: number) {
    store.update((p) => {
      const dur = p.media?.duration ?? 0;
      let s = Math.max(0, m.t - len * 0.35);
      let e = Math.min(dur, s + len);
      s = Math.max(0, e - len);
      e = Math.min(dur, s + len);
      p.trimStart = s;
      p.trimEnd = e;
    }, 'trim');
    app.preview.seek(store.get().trimStart);
    toast(`Klipp satt runt ${MARKER_META[m.kind].label.toLowerCase()} (${len} s)`, 'ok');
  }

  function showMarker(m: Marker) {
    const meta = MARKER_META[m.kind];
    markerDetail.classList.remove('hidden');
    markerDetail.replaceChildren(
      h('div', { class: 'marker-detail-head' },
        h('span', { class: 'text-2xl' }, meta.icon),
        h('div', null,
          h('strong', null, `${meta.label}${m.count > 1 ? ` ×${m.count}` : ''}`),
          h('div', { class: 'muted tabular-nums' }, `vid ${fmtTime(m.t)} · styrka ${m.score.toFixed(0)}`))),
      h('p', { class: 'hint' }, 'Gör ett klipp runt höjdpunkten (action hamnar ca 1/3 in):'),
      h('div', { class: 'chip-row' }, ...[10, 15, 30, 60].map((n) => h('button', { type: 'button', class: 'chip chip-accent', onclick: () => clipAround(m, n) }, `${n} s`))),
      h('button', { type: 'button', class: 'btn-sm btn-accent', onclick: () => slowAround(m.t) }, '🐢 Slow-mo på höjdpunkten'),
    );
    renderMarkers();
  }

  function renderMarkers() {
    const p = store.get();
    markerList.replaceChildren(
      ...p.markers.map((m) => {
        const meta = MARKER_META[m.kind];
        return h(
          'button',
          {
            type: 'button',
            class: `marker-chip${app.timeline.selectedMarker === m.id ? ' is-selected' : ''}`,
            style: `--mc:${meta.color}`,
            onclick: () => {
              app.timeline.selectedMarker = m.id;
              app.preview.seek(Math.max(0, m.t - 0.4));
              app.timeline.render();
              showMarker(m);
            },
          },
          h('span', null, meta.icon),
          h('span', { class: 'tabular-nums' }, fmtTime(m.t, 1)),
          m.count > 1 ? h('span', { class: 'muted' }, `×${m.count}`) : null,
        );
      }),
    );
  }

  /* ---------------- Slow-motion ---------------- */
  const sm = () => store.get().slowmo;
  const updSlow = (fn: (s: ReturnType<typeof sm>) => void) => store.update((p) => fn(p.slowmo), 'slowmo');

  function clampRangeToTrim() {
    updSlow((s) => {
      const p = store.get();
      if (s.end <= s.start || s.start < p.trimStart || s.end > p.trimEnd) {
        const t = Math.max(p.trimStart, Math.min(now(), p.trimEnd - 0.5));
        s.start = Math.max(p.trimStart, t - 0.5);
        s.end = Math.min(p.trimEnd, s.start + 2);
      }
    });
  }

  function slowAround(t: number) {
    updSlow((s) => {
      const p = store.get();
      s.enabled = true;
      s.mode = 'range';
      s.start = Math.max(p.trimStart, t - 0.4);
      s.end = Math.min(p.trimEnd, t + 1.6);
    });
    syncSlow();
    app.preview.seek(Math.max(store.get().trimStart, sm().start - 1));
    toast('🐢 Slow-motion lagd runt höjdpunkten', 'ok');
  }

  const slowOn = toggle('Slow-motion', sm().enabled, (v) => {
    updSlow((s) => (s.enabled = v));
    if (v && sm().mode === 'range') clampRangeToTrim();
    syncSlow();
  });
  const speedSeg = segmented<number>(
    [
      { value: 0.5, label: '0,5×' },
      { value: 0.25, label: '0,25×' },
    ],
    sm().speed,
    (v) => updSlow((s) => (s.speed = v as 0.5 | 0.25)),
  );
  const modeSeg = segmented<string>(
    [
      { value: 'all', label: 'Hela klippet' },
      { value: 'range', label: 'Valt intervall' },
    ],
    sm().mode,
    (v) => {
      updSlow((s) => (s.mode = v as 'all' | 'range'));
      if (v === 'range') clampRangeToTrim();
      syncSlow();
    },
  );
  const audioSeg = segmented<string>(
    [
      { value: 'pitch', label: '🔊 Djupt (filmiskt)' },
      { value: 'mute', label: '🔇 Tyst' },
    ],
    sm().audio,
    (v) => updSlow((s) => (s.audio = v as 'pitch' | 'mute')),
  );
  // Flyttas starten förbi slutet (eller slutet före starten) följer den andra kanten med, med bibehållen längd
  const setSlowStart = (v: number) =>
    updSlow((s) => {
      const p = store.get();
      const len = Math.max(0.1, s.end - s.start);
      s.start = Math.max(p.trimStart, Math.min(v, p.trimEnd - 0.1));
      if (s.end <= s.start) s.end = Math.min(p.trimEnd, s.start + len);
    });
  const setSlowEnd = (v: number) =>
    updSlow((s) => {
      const p = store.get();
      const len = Math.max(0.1, s.end - s.start);
      s.end = Math.min(p.trimEnd, Math.max(v, p.trimStart + 0.1));
      if (s.start >= s.end) s.start = Math.max(p.trimStart, s.end - len);
    });
  const slowA = timeField('Från', () => sm().start, setSlowStart, now, 'source');
  const slowB = timeField('Till', () => sm().end, setSlowEnd, now, 'source');
  const rangeBox = h('div', { class: 'stack-sm' },
    h('div', { class: 'time-pair' }, slowA.el, slowB.el),
    h('button', { type: 'button', class: 'btn-sm', onclick: () => slowAround(now()) }, 'Markera runt spelhuvudet'),
    h('p', { class: 'hint' }, 'Dra de små handtagen i det röda slow-motion-spåret under tidslinjen.'));
  const slowOut = h('p', { class: 'hint tabular-nums' });
  const slowBody = h('div', { class: 'stack-sm' },
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Hastighet'), speedSeg.el),
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Omfång'), modeSeg.el),
    rangeBox,
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Spelljud under slow-motion'), audioSeg.el),
    slowOut);

  function syncSlow() {
    const s = sm();
    slowOn.set(s.enabled);
    speedSeg.set(s.speed);
    modeSeg.set(s.mode);
    audioSeg.set(s.audio);
    slowBody.classList.toggle('hidden', !s.enabled);
    rangeBox.classList.toggle('hidden', s.mode !== 'range');
    slowA.sync();
    slowB.sync();
    const map = store.timeMap();
    const out = map.duration;
    const p = store.get();
    slowOut.textContent = `Färdig längd: ${out.toFixed(1)} s (källa ${(p.trimEnd - p.trimStart).toFixed(1)} s)${
      out > MAX_SHORT ? ' ⚠️ Längre än 60 s – korta klippet eller intervallet.' : ''
    } Tips: klipp inspelade i 60 fps eller mer blir mjukast i slow-motion.`;
  }

  const slowCard = section('Slow-motion', slowOn.el, slowBody);

  app.timeline.onMarkerTap = (m) => {
    app.showTab('clip');
    showMarker(m);
  };

  const hlCard = section(
    'Automatisk action-detektor',
    h('p', { class: 'hint' }, 'Analyserar ljudspåret direkt i mobilen och markerar explosioner, krascher och skottlossning på tidslinjen.'),
    findBtn,
    progWrap,
    progText,
    markerList,
    markerDetail,
  );

  const infoCard = section(
    'Klippinfo',
    infoGrid,
    h('button', { type: 'button', class: 'btn-ghost w-full', onclick: () => app.pickVideo() }, svgIcon(ICONS.film, 'w-5 h-5'), 'Byt klipp'),
  );

  function refresh(reason: string) {
    const p = store.get();
    const m = p.media;
    if (!m) return;
    if (reason === 'media') {
      markerDetail.classList.add('hidden');
      progText.classList.add('hidden');
      const rows: [string, string][] = [
        ['Fil', m.name],
        ['Upplösning', `${m.width} × ${m.height}`],
        ['Längd', fmtTime(m.duration, 2)],
        ['FPS', m.fps ? `${m.fps}` : 'okänd'],
        ['Video', (m.videoCodec ?? 'okänd').toUpperCase()],
        ['Ljud', m.hasAudio ? `${(m.audioCodec ?? '?').toUpperCase()}${m.audioSampleRate ? ` · ${(m.audioSampleRate / 1000).toFixed(1)} kHz` : ''}` : 'inget'],
        ['Storlek', fmtBytes(m.size)],
      ];
      infoGrid.replaceChildren(...rows.flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)]));
    }
    startLbl.textContent = fmtTime(p.trimStart);
    endLbl.textContent = fmtTime(p.trimEnd);
    lenLbl.textContent = `${(p.trimEnd - p.trimStart).toFixed(1)} s`;
    if (reason !== 'markers') syncSlow();
    if (reason === 'markers' || reason === 'media') renderMarkers();
  }

  return { el: h('div', { class: 'panel-stack' }, trimCard, slowCard, hlCard, infoCard), refresh };
}
