import { store } from '../../state';
import type { CropMode, ViewKey } from '../../types';
import { zoomLimits, regionsFor, normalizeView } from '../../core/geometry';
import { h, svgIcon, ICONS, section, slider, toggle } from '../dom';
import type { AppCtx, Panel } from '../ctx';

const MODES: { id: CropMode; title: string; desc: string; art: string }[] = [
  {
    id: 'crop',
    title: 'Full 9:16 Crop',
    desc: 'Fyller hela skärmen. Dra för att centrera karaktären.',
    art: '<rect x="1" y="1" width="22" height="38" rx="3" class="a-frame"/><rect x="1" y="1" width="22" height="38" rx="3" class="a-fill"/>',
  },
  {
    id: 'blur',
    title: 'Leonida Blur-Fill',
    desc: 'Hela 16:9-bilden + suddig neonbakgrund. Minimap & HUD syns.',
    art: '<rect x="1" y="1" width="22" height="38" rx="3" class="a-blur"/><rect x="1" y="14" width="22" height="12" class="a-fill"/>',
  },
  {
    id: 'split',
    title: 'Action Split',
    desc: 'Inzoomad action överst, översikt/HUD nederst.',
    art: '<rect x="1" y="1" width="22" height="18.5" rx="3" class="a-fill"/><rect x="1" y="20.5" width="22" height="18.5" rx="3" class="a-fill2"/>',
  },
];

export function cropPanel(app: AppCtx): Panel {
  const cards = MODES.map((m) => {
    const svg = `<svg viewBox="0 0 24 40" class="mode-art" aria-hidden="true">${m.art}</svg>`;
    const b = h(
      'button',
      {
        type: 'button',
        class: 'mode-card',
        'aria-pressed': 'false',
        onclick: () => store.update((p) => (p.mode = m.id), 'mode'),
      },
      h('span', { class: 'mode-art-wrap' }),
      h('span', { class: 'mode-title' }, m.title),
      h('span', { class: 'mode-desc' }, m.desc),
    );
    (b.firstChild as HTMLElement).innerHTML = svg;
    return { id: m.id, b };
  });

  const zoomBox = h('div', { class: 'stack-sm' });
  const blurBox = h('div', { class: 'stack-sm' });
  const sliders = new Map<ViewKey, ReturnType<typeof slider>>();

  const zoomLabel: Record<ViewKey, string> = {
    crop: 'Zoom',
    blur: 'Förgrundszoom',
    splitTop: 'Zoom – övre (action)',
    splitBottom: 'Zoom – nedre (översikt)',
  };

  function buildZoom() {
    const p = store.get();
    const m = p.media;
    zoomBox.replaceChildren();
    sliders.clear();
    if (!m) return;
    for (const { key, rect } of regionsFor(p.mode)) {
      const [zmin, zmax] = zoomLimits(key, m.width, m.height);
      const s = slider({
        label: zoomLabel[key],
        min: zmin,
        max: zmax,
        step: 0.01,
        value: p.views[key].zoom,
        format: (v) => `${(v / zmin).toFixed(2)}×`,
        onInput: (v) => {
          const cur = store.get().views[key];
          store.setView(key, normalizeView(m.width, m.height, rect, { ...cur, zoom: v }, key));
        },
      });
      sliders.set(key, s);
      zoomBox.append(s.el);
    }
  }

  const darken = slider({
    label: 'Bakgrundsmörkning',
    min: 0,
    max: 0.9,
    step: 0.01,
    value: store.get().blur.darken,
    format: (v) => `${Math.round(v * 100)} %`,
    onInput: (v) => store.update((p) => (p.blur.darken = v), 'blur'),
  });
  const neon = toggle('Neon-ton & scanlines', store.get().blur.neon, (v) => store.update((p) => (p.blur.neon = v), 'blur'));
  blurBox.append(darken.el, neon.el);

  const safe = toggle('Visa Shorts säkra zon', false, (v) => app.preview.setSafeZone(v));

  const modeCard = section(
    'Beskärningsläge',
    h('div', { class: 'mode-grid' }, cards.map((c) => c.b)),
    h('p', { class: 'hint' }, '☝️ Dra i förhandsvisningen för att panorera · 🤏 nyp för att zooma · dubbeltryck för att återställa.'),
  );
  const adjustCard = section(
    'Justera',
    zoomBox,
    blurBox,
    safe.el,
    h('button', { type: 'button', class: 'btn-ghost w-full', onclick: () => app.preview.resetView() }, svgIcon(ICONS.reset, 'w-5 h-5'), 'Återställ vy'),
  );

  function refresh(reason: string) {
    const p = store.get();
    cards.forEach((c) => c.b.setAttribute('aria-pressed', String(c.id === p.mode)));
    blurBox.classList.toggle('hidden', p.mode === 'crop');
    if (reason === 'mode' || reason === 'media' || reason === 'init' || sliders.size === 0) buildZoom();
    else for (const [k, s] of sliders) s.set(p.views[k].zoom);
    darken.set(p.blur.darken);
    neon.set(p.blur.neon);
  }

  store.on((_p, reason) => {
    if (reason === 'view') for (const [k, s] of sliders) s.set(store.get().views[k].zoom);
  });

  return { el: h('div', { class: 'panel-stack' }, modeCard, adjustCard), refresh };
}
