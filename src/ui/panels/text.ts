import { store, uid } from '../../state';
import type { HookStyle, Subtitle, Accent } from '../../types';
import { fmtTime } from '../../core/format';
import { h, svgIcon, ICONS, section, slider, segmented, toggle, toast } from '../dom';
import { timeField } from '../timeField';
import type { AppCtx, Panel } from '../ctx';

const STYLES: { id: HookStyle; title: string; sample: string }[] = [
  { id: 'neon', title: 'Neon Vice', sample: 'NEON' },
  { id: 'wanted', title: 'Wanted Stars', sample: '★★★★★' },
  { id: 'wasted', title: 'Wasted', sample: 'WASTED' },
  { id: 'busted', title: 'Busted', sample: 'BUSTED' },
];

export function textPanel(app: AppCtx): Panel {
  const playhead = () => app.preview.currentTime;
  const hook = () => store.get().hook;
  const upd = (fn: (p: ReturnType<typeof store.get>) => void, reason = 'text') => store.update(fn, reason);

  /* ---------------- Hook ---------------- */
  const enabled = toggle('Visa hook-rubrik', hook().enabled, (v) => upd((p) => (p.hook.enabled = v)));
  const hookText = h('input', { type: 'text', class: 'text-input', maxlength: '80', placeholder: 'Skriv din hook…', 'aria-label': 'Hook-text' });
  hookText.value = hook().text;
  hookText.addEventListener('input', () => upd((p) => (p.hook.text = hookText.value)));

  const styleBtns = STYLES.map((s) =>
    h(
      'button',
      {
        type: 'button',
        class: `style-card style-${s.id}`,
        'aria-pressed': 'false',
        onclick: () => {
          upd((p) => {
            p.hook.style = s.id;
            // standardtext för banners om fältet är tomt
            if (!p.hook.text.trim() && (s.id === 'wasted' || s.id === 'busted')) p.hook.text = s.id.toUpperCase();
          });
          hookText.value = hook().text;
          replayHook();
        },
      },
      h('span', { class: 'style-sample' }, s.sample),
      h('span', { class: 'style-title' }, s.title),
    ),
  );
  const stars = slider({ label: 'Antal stjärnor', min: 1, max: 5, step: 1, value: hook().stars, format: (v) => '★'.repeat(v), onInput: (v) => upd((p) => (p.hook.stars = v)) });
  const durSeg = segmented(
    [
      { value: 2, label: '2 s' },
      { value: 3, label: '3 s' },
      { value: 5, label: '5 s' },
      { value: 0, label: 'Hela' },
    ],
    hook().duration,
    (v) => upd((p) => (p.hook.duration = v)),
  );
  const hookStart = slider({ label: 'Visas från', min: 0, max: 55, step: 0.1, value: hook().start, format: (v) => `${v.toFixed(1)} s`, onInput: (v) => upd((p) => (p.hook.start = v)) });
  const hookY = slider({ label: 'Höjd i bild', min: 160, max: 1000, step: 2, value: hook().y, format: (v) => `${Math.round((v / 1920) * 100)} %`, onInput: (v) => upd((p) => (p.hook.y = v)) });

  function replayHook() {
    const p = store.get();
    app.preview.seek(p.trimStart + p.hook.start);
    void app.preview.play();
  }

  const hookCard = section(
    'Hook-rubrik',
    enabled.el,
    hookText,
    h('div', { class: 'style-grid' }, styleBtns),
    stars.el,
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Visningstid'), durSeg.el),
    hookStart.el,
    hookY.el,
    h('button', { type: 'button', class: 'btn-ghost w-full', onclick: replayHook }, svgIcon(ICONS.play, 'w-4 h-4'), 'Spela entré-animationen'),
  );

  /* ---------------- Undertexter ---------------- */
  const subList = h('div', { class: 'stack-sm' });
  const srtInput = h('input', { type: 'file', accept: '.srt,text/plain', class: 'hidden' });

  function addSub() {
    const p = store.get();
    if (!p.media) return;
    const last = [...p.subtitles].sort((a, b) => b.end - a.end)[0];
    let start = playhead();
    if (start < p.trimStart || start >= p.trimEnd) start = p.trimStart;
    if (last && Math.abs(last.end - start) < 0.6) start = last.end;
    const s: Subtitle = { id: uid(), start, end: Math.min(p.trimEnd, start + 2), text: '' };
    upd((q) => q.subtitles.push(s), 'subs');
    renderSubs(s.id);
  }

  function patch(id: string, fn: (s: Subtitle) => void) {
    upd((p) => {
      const s = p.subtitles.find((x) => x.id === id);
      if (s) {
        fn(s);
        if (s.end < s.start + 0.2) s.end = s.start + 0.2;
      }
    }, 'subs');
  }

  function renderSubs(focusId?: string) {
    const p = store.get();
    const subs = [...p.subtitles].sort((a, b) => a.start - b.start);
    if (!subs.length) {
      subList.replaceChildren(h('p', { class: 'empty' }, store.clips.length > 1 ? 'Inga undertexter i det här klippet (valfritt). Spola till rätt ställe och tryck "Ny undertext".' : 'Inga undertexter (valfritt). Spola till rätt ställe och tryck "Ny undertext".'));
      return;
    }
    subList.replaceChildren(
      ...subs.map((s, i) => {
        const ta = h('textarea', { class: 'text-area', rows: 2, maxlength: '140', placeholder: 'Text… (*ord* = neon-highlight)', 'aria-label': `Undertext ${i + 1}` });
        ta.value = s.text;
        ta.addEventListener('input', () => patch(s.id, (x) => (x.text = ta.value)));
        ta.addEventListener('focus', () => app.preview.seek(s.start + 0.01));
        if (s.id === focusId) setTimeout(() => ta.focus(), 50);
        const get = (k: 'start' | 'end') => () => store.get().subtitles.find((x) => x.id === s.id)?.[k] ?? 0;
        return h(
          'div',
          { class: 'list-item' },
          h('div', { class: 'list-item-head' },
            h('span', { class: 'badge' }, `#${i + 1}`),
            h('button', { type: 'button', class: 'chip', onclick: () => app.preview.seek(s.start + 0.01) }, `▶ ${fmtTime(store.toGlobal(s.start))}`),
            h('button', { type: 'button', class: 'icon-btn danger', 'aria-label': 'Ta bort undertext', onclick: () => {
              upd((q) => (q.subtitles = q.subtitles.filter((x) => x.id !== s.id)), 'subs');
              renderSubs();
            } }, svgIcon(ICONS.trash, 'w-4 h-4'))),
          ta,
          h('div', { class: 'time-pair' },
            timeField('In', get('start'), (v) => patch(s.id, (x) => (x.start = v)), playhead).el,
            timeField('Ut', get('end'), (v) => patch(s.id, (x) => (x.end = v)), playhead).el),
        );
      }),
    );
  }

  srtInput.addEventListener('change', async () => {
    const f = srtInput.files?.[0];
    srtInput.value = '';
    if (!f) return;
    const subs = parseSrt(await f.text());
    if (!subs.length) return toast('Hittade inga undertexter i filen', 'error');
    const t0 = store.get().trimStart;
    upd((p) => (p.subtitles = subs.map((s) => ({ ...s, start: s.start + t0, end: s.end + t0 }))), 'subs');
    renderSubs();
    toast(`${subs.length} undertexter importerade`, 'ok');
  });

  const st = () => store.get().subStyle;
  const size = slider({ label: 'Textstorlek', min: 56, max: 130, step: 1, value: st().size, format: (v) => `${v}`, onInput: (v) => upd((p) => (p.subStyle.size = v)) });
  const posY = slider({ label: 'Höjd i bild', min: 900, max: 1700, step: 2, value: st().y, format: (v) => `${Math.round((v / 1920) * 100)} %`, onInput: (v) => upd((p) => (p.subStyle.y = v)) });
  const accent = segmented<Accent>(
    [
      { value: 'pink', label: 'Rosa' },
      { value: 'cyan', label: 'Turkos' },
      { value: 'gold', label: 'Guld' },
    ],
    st().accent,
    (v) => upd((p) => (p.subStyle.accent = v)),
  );
  const karaoke = toggle('Karaoke-highlight (ord för ord)', st().karaoke, (v) => upd((p) => (p.subStyle.karaoke = v)));
  const upper = toggle('VERSALER', st().uppercase, (v) => upd((p) => (p.subStyle.uppercase = v)));

  const subTitle = h('span', null, 'Undertexter');
  const subCard = section(
    subTitle,
    h('button', { type: 'button', class: 'btn-neon w-full', onclick: addSub }, svgIcon(ICONS.plus, 'w-5 h-5'), 'Ny undertext vid spelhuvud'),
    subList,
    h('button', { type: 'button', class: 'btn-sm', onclick: () => srtInput.click() }, 'Importera .srt'),
    srtInput,
  );
  const subStyleCard = section(
    'Undertextstil',
    size.el,
    posY.el,
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Neon-färg'), accent.el),
    karaoke.el,
    upper.el,
  );

  function refresh(reason: string) {
    const hk = hook();
    const n = store.clips.length;
    subTitle.textContent = n > 1 ? `Undertexter · klipp ${store.get().active + 1} av ${n}` : 'Undertexter';
    enabled.set(hk.enabled);
    styleBtns.forEach((b, i) => b.setAttribute('aria-pressed', String(STYLES[i].id === hk.style)));
    stars.el.classList.toggle('hidden', hk.style !== 'wanted');
    if (reason === 'media' || reason === 'init') renderSubs();
    if ((reason === 'trim' || reason === 'slowmo') && !subList.contains(document.activeElement)) renderSubs();
  }

  return { el: h('div', { class: 'panel-stack' }, hookCard, subCard, subStyleCard), refresh };
}

/** Enkel SRT-tolk. Tider tolkas relativt klippets start. */
export function parseSrt(src: string): { id: string; start: number; end: number; text: string }[] {
  const out: { id: string; start: number; end: number; text: string }[] = [];
  const toSec = (s: string) => {
    const m = s.trim().match(/(\d+):(\d+):(\d+)[,.](\d+)/);
    return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] + +m[4] / 1000 : NaN;
  };
  for (const block of src.replace(/\r/g, '').split(/\n\s*\n/)) {
    const lines = block.split('\n').filter(Boolean);
    const ti = lines.findIndex((l) => l.includes('-->'));
    if (ti < 0) continue;
    const [a, b] = lines[ti].split('-->');
    const start = toSec(a);
    const end = toSec(b);
    const text = lines.slice(ti + 1).join(' ').replace(/<[^>]+>/g, '').trim();
    if (Number.isFinite(start) && Number.isFinite(end) && text) out.push({ id: uid(), start, end, text });
  }
  return out;
}
