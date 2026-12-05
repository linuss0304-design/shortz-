import { store, uid } from '../../state';
import type { RadioRange } from '../../types';
import { fmtTime } from '../../core/format';
import { decodeAudio } from '../../core/audioCtx';
import { h, svgIcon, ICONS, section, slider, segmented, toast } from '../dom';
import { timeField } from '../timeField';
import type { AppCtx, Panel } from '../ctx';

export function audioPanel(app: AppCtx): Panel {
  const playhead = () => app.preview.currentTime;
  let selected: string | null = null;

  const gameVol = slider({
    label: 'Spelljud',
    min: 0,
    max: 1.5,
    step: 0.01,
    value: store.get().gameVolume,
    format: (v) => `${Math.round(v * 100)} %`,
    onInput: (v) => store.update((p) => (p.gameVolume = v), 'audio'),
  });

  /* ---------------- Radioskydd ---------------- */
  const rangeList = h('div', { class: 'stack-sm' });

  function addRange() {
    const p = store.get();
    if (!p.media) return;
    const t = Math.max(p.trimStart, Math.min(playhead(), p.trimEnd - 0.5));
    const r: RadioRange = { id: uid(), start: t, end: Math.min(p.trimEnd, t + 5), mode: 'mute', level: 0.2 };
    selected = r.id;
    store.update((q) => q.ranges.push(r), 'ranges');
    renderRanges();
  }

  function patch(id: string, fn: (r: RadioRange) => void) {
    store.update((p) => {
      const r = p.ranges.find((x) => x.id === id);
      if (r) {
        fn(r);
        if (r.end < r.start + 0.1) r.end = r.start + 0.1;
      }
      p.ranges.sort((a, b) => a.start - b.start);
    }, 'ranges');
  }

  function renderRanges() {
    const p = store.get();
    if (!p.ranges.length) {
      rangeList.replaceChildren(h('p', { class: 'empty' }, 'Inga intervall ännu. Spola till där bilradion börjar och tryck "Lägg till".'));
      return;
    }
    rangeList.replaceChildren(
      ...p.ranges.map((r, i) => {
        const level = slider({
          label: 'Nivå',
          min: 0,
          max: 0.8,
          step: 0.01,
          value: r.level,
          format: (v) => `${Math.round(v * 100)} %`,
          onInput: (v) => patch(r.id, (x) => (x.level = v)),
        });
        level.el.classList.toggle('hidden', r.mode !== 'duck');
        const mode = segmented(
          [
            { value: 'mute', label: '🔇 Muta' },
            { value: 'duck', label: '🔉 Sänk' },
          ],
          r.mode,
          (v) => {
            patch(r.id, (x) => (x.mode = v as RadioRange['mode']));
            level.el.classList.toggle('hidden', v !== 'duck');
          },
        );
        const startF = timeField('Från', () => store.get().ranges.find((x) => x.id === r.id)?.start ?? 0, (v) => patch(r.id, (x) => (x.start = Math.max(0, v))), playhead);
        const endF = timeField('Till', () => store.get().ranges.find((x) => x.id === r.id)?.end ?? 0, (v) => patch(r.id, (x) => (x.end = v)), playhead);
        return h(
          'div',
          { class: `list-item${selected === r.id ? ' is-selected' : ''}`, 'data-id': r.id },
          h('div', { class: 'list-item-head' },
            h('span', { class: 'badge badge-radio' }, svgIcon(ICONS.radio, 'w-4 h-4'), `Radio #${i + 1}`),
            h('button', { type: 'button', class: 'chip', onclick: () => app.preview.seek(r.start) }, `▶ ${fmtTime(store.toGlobal(r.start))}`),
            h('button', { type: 'button', class: 'icon-btn danger', 'aria-label': 'Ta bort intervall', onclick: () => {
              store.update((q) => (q.ranges = q.ranges.filter((x) => x.id !== r.id)), 'ranges');
              renderRanges();
            } }, svgIcon(ICONS.trash, 'w-4 h-4'))),
          h('div', { class: 'time-pair' }, startF.el, endF.el),
          mode.el,
          level.el,
        );
      }),
    );
  }

  app.timeline.onRangeTap = (id) => {
    selected = id;
    app.showTab('audio');
    renderRanges();
    rangeList.querySelector(`[data-id="${id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  /* ---------------- Musik ---------------- */
  const musicInput = h('input', { type: 'file', accept: 'audio/*,.mp3,.m4a,.aac,.wav,.ogg', class: 'hidden' });
  const musicInfo = h('div', { class: 'stack-sm' });
  const musicVol = slider({
    label: 'Musikvolym',
    min: 0,
    max: 1.5,
    step: 0.01,
    value: 0.6,
    format: (v) => `${Math.round(v * 100)} %`,
    onInput: (v) => store.update((p) => p.music && (p.music.volume = v), 'audio'),
  });
  let offsetSlider: ReturnType<typeof slider> | null = null;

  musicInput.addEventListener('change', async () => {
    const f = musicInput.files?.[0];
    musicInput.value = '';
    if (!f) return;
    try {
      const dur = await probeAudioDuration(f);
      store.musicFile = f;
      store.update((p) => (p.music = { name: f.name, duration: dur, volume: musicVol.input.valueAsNumber || 0.6, offset: 0 }), 'music');
      app.preview.setMusic(f);
      renderMusic();
      toast('🎵 Musik tillagd', 'ok');
    } catch (err) {
      toast(`Kunde inte läsa ljudfilen: ${(err as Error).message}`, 'error');
    }
  });

  function renderMusic() {
    const m = store.get().music;
    if (!m) {
      musicInfo.replaceChildren(
        h('button', { type: 'button', class: 'btn-ghost w-full', onclick: () => musicInput.click() }, svgIcon(ICONS.music, 'w-5 h-5'), 'Välj egen ljudfil'),
        h('p', { class: 'hint' }, 'Använd bara musik du har rätt att publicera.'),
      );
      return;
    }
    offsetSlider = slider({
      label: 'Starta låten vid',
      min: 0,
      max: Math.max(0, m.duration - 1),
      step: 0.1,
      value: m.offset,
      format: (v) => fmtTime(v),
      onInput: (v) => store.update((p) => p.music && (p.music.offset = v), 'audio'),
    });
    musicInfo.replaceChildren(
      h('div', { class: 'list-item-head' },
        h('span', { class: 'badge' }, svgIcon(ICONS.music, 'w-4 h-4'), h('span', { class: 'truncate max-w-[12rem]' }, m.name)),
        h('span', { class: 'muted tabular-nums' }, fmtTime(m.duration)),
        h('button', { type: 'button', class: 'icon-btn danger', 'aria-label': 'Ta bort musik', onclick: () => {
          store.musicFile = null;
          app.preview.setMusic(null);
          store.update((p) => (p.music = null), 'music');
          renderMusic();
        } }, svgIcon(ICONS.trash, 'w-4 h-4'))),
      musicVol.el,
      offsetSlider.el,
      h('button', { type: 'button', class: 'btn-sm', onclick: () => musicInput.click() }, 'Byt låt'),
    );
    musicVol.set(m.volume);
  }

  const card1 = section('Volym', gameVol.el);
  const radioTitle = h('span', null, 'Radioskydd');
  const card2 = section(
    radioTitle,
    h('p', { class: 'hint' }, 'Muta eller sänk spelljudet där bilradion spelar upphovsrättsskyddad musik. Visas som band under tidslinjen.'),
    h('button', { type: 'button', class: 'btn-neon-cyan w-full', onclick: addRange }, svgIcon(ICONS.plus, 'w-5 h-5'), 'Lägg till intervall vid spelhuvud'),
    rangeList,
  );
  const card3 = section('Egen musik', musicInput, musicInfo);

  function refresh(reason: string) {
    gameVol.set(store.get().gameVolume);
    const n = store.clips.length;
    radioTitle.textContent = n > 1 ? `Radioskydd · klipp ${store.get().active + 1} av ${n}` : 'Radioskydd';
    if (reason === 'media' || reason === 'init') {
      renderRanges();
      renderMusic();
    }
    // Tidskoder visas relativt klippstart → rita om när trimningen ändras
    if ((reason === 'trim' || reason === 'slowmo') && !rangeList.contains(document.activeElement)) renderRanges();
  }

  return { el: h('div', { class: 'panel-stack' }, card1, card2, card3), refresh };
}

async function probeAudioDuration(f: File): Promise<number> {
  const url = URL.createObjectURL(f);
  try {
    const a = new Audio();
    a.preload = 'metadata';
    a.src = url;
    const d = await new Promise<number>((res, rej) => {
      a.onloadedmetadata = () => res(a.duration);
      a.onerror = () => rej(new Error('format stöds inte'));
      setTimeout(() => rej(new Error('timeout')), 8000);
    });
    if (Number.isFinite(d) && d > 0) return d;
  } catch {
    /* försök med Web Audio nedan */
  } finally {
    URL.revokeObjectURL(url);
  }
  const OAC = window.OfflineAudioContext ?? (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext }).webkitOfflineAudioContext;
  const buf = await decodeAudio(new OAC(1, 1, 22050), await f.arrayBuffer());
  return buf.duration;
}
