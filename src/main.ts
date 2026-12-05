import './styles.css';
import '@fontsource/anton/400.css';
import '@fontsource/bungee/400.css';
import { registerSW } from 'virtual:pwa-register';
import { store } from './state';
import { probeFile } from './media/probe';
import { generateThumbs } from './media/thumbnails';
import { loadFonts } from './core/fonts';
import { fmtBytes } from './core/format';
import { Preview } from './ui/preview';
import { Timeline } from './ui/timeline';
import { h, svgIcon, ICONS, toast } from './ui/dom';
import { clipPanel } from './ui/panels/clip';
import { cropPanel } from './ui/panels/crop';
import { audioPanel } from './ui/panels/audio';
import { textPanel } from './ui/panels/text';
import { exportPanel } from './ui/panels/export';
import type { AppCtx, Panel, TabId } from './ui/ctx';
import { webCodecsLikelySupported } from './export/exporter';

const ACCEPT = 'video/mp4,video/quicktime,video/webm,video/*,.mp4,.mov,.m4v,.webm';

function boot() {
  const root = document.getElementById('app')!;
  void loadFonts();

  const preview = new Preview();
  const timeline = new Timeline(preview);
  const fileInput = h('input', { type: 'file', accept: ACCEPT, multiple: true, class: 'hidden', 'aria-hidden': 'true' });
  /** Vad nästa filval gör: lägga till klipp eller ersätta det aktiva */
  let pickMode: 'add' | 'replace' = 'add';

  const tabs: { id: TabId; label: string; icon: string }[] = [
    { id: 'clip', label: 'Klipp', icon: ICONS.scissors },
    { id: 'crop', label: 'Beskär', icon: ICONS.crop },
    { id: 'audio', label: 'Ljud', icon: ICONS.audio },
    { id: 'text', label: 'Text', icon: ICONS.text },
    { id: 'export', label: 'Export', icon: ICONS.export },
  ];
  let current: TabId = 'clip';

  const app: AppCtx = {
    preview,
    timeline,
    pickVideo: (mode = 'add') => {
      pickMode = mode;
      fileInput.multiple = mode === 'add';
      fileInput.click();
    },
    showTab,
  };

  const panels: Record<TabId, Panel> = {
    clip: clipPanel(app),
    crop: cropPanel(app),
    audio: audioPanel(app),
    text: textPanel(app),
    export: exportPanel(app),
  };

  /* ---------- Importskärm ---------- */
  const importStatus = h('p', { class: 'import-status', role: 'status', 'aria-live': 'polite' });
  const importScreen = h(
    'section',
    { class: 'import-screen' },
    h('div', { class: 'import-hero' },
      h('div', { class: 'hero-glow', 'aria-hidden': 'true' }),
      h('h1', { class: 'brand-xl' }, 'LI3'),
      h('p', { class: 'brand-xl-sub' }, 'SHORTS STUDIO'),
      h('p', { class: 'tagline' }, 'Gör YouTube Shorts av dina spelklipp – direkt i mobilen. Ingen server, ingen uppladdning.')),
    h('button', { type: 'button', class: 'import-btn', onclick: () => app.pickVideo('add') },
      svgIcon(ICONS.upload, 'w-12 h-12'),
      h('span', { class: 'import-btn-title' }, 'VÄLJ SPELKLIPP'),
      h('span', { class: 'import-btn-sub' }, 'MP4 · MOV · WEBM · välj ett eller flera klipp')),
    importStatus,
    h('ul', { class: 'feature-list' },
      h('li', null, '✂️ Trimma upp till 60 s med fingret'),
      h('li', null, '🎞️ Lägg ihop flera klipp till en Short'),
      h('li', null, '🔥 Hitta explosioner & skottlossning automatiskt'),
      h('li', null, '📻 Radioskydd mot upphovsrättsmusik'),
      h('li', null, `⚡ ${webCodecsLikelySupported() ? 'Hårdvaruaccelererad WebCodecs-export' : 'Export via MediaRecorder'} i 1080×1920`)),
  );

  /* ---------- Editor ---------- */
  const panelHost = h('div', { class: 'panel-host' });
  const editor = h('section', { class: 'editor hidden' },
    h('div', { class: 'editor-top' }, preview.root, timeline.root),
    panelHost);

  const tabBtns = tabs.map((t) =>
    h('button', { type: 'button', class: 'tab', 'aria-current': 'false', onclick: () => showTab(t.id), disabled: true },
      svgIcon(t.icon, 'w-6 h-6'), h('span', null, t.label)),
  );
  const tabbar = h('nav', { class: 'tabbar', 'aria-label': 'Verktyg' }, tabBtns);

  const installBtn = h('button', { type: 'button', class: 'chip chip-accent hidden' }, 'Installera');
  const header = h('header', { class: 'topbar' },
    h('div', { class: 'brand' }, h('span', { class: 'brand-li3' }, 'LI3'), h('span', { class: 'brand-sub' }, 'SHORTS')),
    h('div', { class: 'flex items-center gap-2' },
      installBtn,
      h('span', { class: `engine-pill ${webCodecsLikelySupported() ? 'ok' : 'warn'}` }, webCodecsLikelySupported() ? 'WebCodecs' : 'Fallback')));

  root.append(header, h('main', { class: 'main' }, importScreen, editor), tabbar, fileInput);

  function showTab(id: TabId) {
    current = id;
    tabBtns.forEach((b, i) => b.setAttribute('aria-current', String(tabs[i].id === id)));
    panelHost.replaceChildren(panels[id].el);
    panels[id].refresh('show');
    document.body.dataset.tab = id;
    panelHost.scrollTop = 0;
  }

  store.on((_p, reason) => {
    if (reason === 'view' || reason === 'thumbs' || reason === 'thumbs-other') return;
    panels[current].refresh(reason);
    if (reason === 'media') for (const k of Object.keys(panels) as TabId[]) if (k !== current) panels[k].refresh('media');
  });

  /* ---------- Import ---------- */
  function showEditor(on: boolean) {
    importScreen.classList.toggle('hidden', on);
    editor.classList.toggle('hidden', !on);
    tabBtns.forEach((b) => (b.disabled = !on));
    document.body.classList.toggle('has-media', on);
  }

  // Miniatyrer genereras ett klipp i taget (en avkodare åt gången – snällt mot mobilens minne)
  let thumbQueue: Promise<void> = Promise.resolve();
  const queueThumbs = (id: string, file: File, duration: number) => {
    thumbQueue = thumbQueue.then(() =>
      store.fileOf(id) ? generateThumbs(file, duration, 32, 72, (t) => store.addThumb(id, t), { get cancelled() { return !store.fileOf(id); } }).catch(() => {}) : undefined,
    );
  };

  /** Läser metadata med ett eget, tillfälligt videoelement (förhandsvisningen störs inte). */
  async function probe(file: File) {
    const v = document.createElement('video');
    v.preload = 'metadata';
    v.muted = true;
    const url = URL.createObjectURL(file);
    v.src = url;
    try {
      return await probeFile(file, v);
    } finally {
      v.removeAttribute('src');
      v.load();
      URL.revokeObjectURL(url);
    }
  }

  fileInput.addEventListener('change', async () => {
    const files = [...(fileInput.files ?? [])];
    fileInput.value = '';
    if (!files.length) return;
    const mode = pickMode;
    pickMode = 'add';
    const first = !store.clips.length;
    let firstNew = -1;
    let added = 0;
    for (const file of files) {
      importStatus.textContent = `Läser ${file.name} (${fmtBytes(file.size)})…`;
      try {
        const info = await probe(file);
        const active = store.activeClip();
        if (mode === 'replace' && active) {
          store.replaceClip(active.id, file, info);
          queueThumbs(store.activeClip()!.id, file, info.duration);
        } else {
          const id = store.addClip(file, info);
          if (firstNew < 0) firstNew = store.clips.findIndex((c) => c.id === id);
          queueThumbs(id, file, info.duration);
        }
        added++;
        if (files.length === 1) {
          toast(`${info.width}×${info.height} · ${info.fps ? `${info.fps} fps` : 'okänd fps'} · ${info.duration.toFixed(1)} s`, 'ok');
          if (info.duration > 60 && first) setTimeout(() => toast('Klippet är längre än 60 s – trimma eller tryck "Hitta höjdpunkter"'), 3400);
        }
      } catch (err) {
        console.error(err);
        importStatus.textContent = `${file.name}: ${(err as Error).message}`;
        toast(`${file.name}: ${(err as Error).message}`, 'error', 6000);
      }
    }
    if (!added) return;
    if (files.length > 1) toast(`🎞️ ${added} klipp tillagda · totalt ${store.sequence().duration.toFixed(1)} s`, 'ok');
    if (firstNew >= 0) {
      // Visa det första nya klippet (tom → första klippet; annars det man nyss lade till)
      if (store.get().active !== firstNew) store.setActive(firstNew);
      else store.emit('media');
    }
    if (first) {
      showEditor(true);
      showTab('clip');
      for (const k of Object.keys(panels) as TabId[]) panels[k].refresh('init');
    }
    requestAnimationFrame(() => timeline.render());
  });

  store.on((_p, reason) => {
    if (reason === 'clips' && !store.clips.length) {
      showEditor(false);
      importStatus.textContent = '';
    }
  });

  /* ---------- PWA ---------- */
  registerSW({ immediate: true, onOfflineReady: () => toast('Appen fungerar nu offline ✓', 'ok') });
  let deferred: (Event & { prompt(): Promise<void> }) | null = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e as typeof deferred;
    installBtn.classList.remove('hidden');
  });
  installBtn.addEventListener('click', async () => {
    if (!deferred) return;
    await deferred.prompt();
    deferred = null;
    installBtn.classList.add('hidden');
  });
  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const standalone = matchMedia('(display-mode: standalone)').matches || (navigator as unknown as { standalone?: boolean }).standalone;
  if (isIos && !standalone) {
    try {
      if (!localStorage.getItem('ios-install-hint')) {
        setTimeout(() => toast('Tips: Dela → "Lägg till på hemskärmen" för att installera appen', 'info', 6000), 1500);
        localStorage.setItem('ios-install-hint', '1');
      }
    } catch {
      /* ignorera */
    }
  }

  // Tangentbordsgenvägar på desktop
  window.addEventListener('keydown', (e) => {
    const tag = (e.target as HTMLElement).tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (e.code === 'Space' && store.get().media) {
      e.preventDefault();
      preview.togglePlay();
    }
  });
}

boot();
