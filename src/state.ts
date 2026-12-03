import type { Project, RenderSpec, AudioSpec, MediaInfo, View } from './types';
import { TimeMap } from './core/timemap';
import { MAX_SHORT } from './types';
import { defaultViews } from './core/geometry';

type Listener = (p: Project, reason: string) => void;

const PREFS_KEY = 'leonida-shorts-prefs-v1';

function defaultProject(): Project {
  return {
    media: null,
    trimStart: 0,
    trimEnd: 0,
    mode: 'blur',
    views: defaultViews(1920, 1080),
    blur: { darken: 0.45, neon: true },
    gameVolume: 1,
    ranges: [],
    music: null,
    hook: { enabled: true, text: 'NÄR ALLT GÅR FEL I LEONIDA', style: 'neon', stars: 5, start: 0, duration: 4, y: 330 },
    subtitles: [],
    subStyle: { y: 1380, size: 88, accent: 'pink', karaoke: true, uppercase: true },
    markers: [],
    slowmo: { enabled: false, speed: 0.5, mode: 'range', start: 0, end: 0, audio: 'pitch' },
    exportSettings: { fps: 30, quality: 'standard', engine: 'auto', enhance: false, autoSave: true },
  };
}

function loadPrefs(p: Project): Project {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return p;
    const prefs = JSON.parse(raw);
    if (prefs.hook) p.hook = { ...p.hook, ...prefs.hook };
    if (prefs.subStyle) p.subStyle = { ...p.subStyle, ...prefs.subStyle };
    if (prefs.exportSettings) p.exportSettings = { ...p.exportSettings, ...prefs.exportSettings };
    if (prefs.blur) p.blur = { ...p.blur, ...prefs.blur };
    if (prefs.mode) p.mode = prefs.mode;
  } catch {
    /* privat läge / blockerad lagring – kör vidare med standardvärden */
  }
  return p;
}

let savePending = 0;
function savePrefs(p: Project) {
  clearTimeout(savePending);
  savePending = window.setTimeout(() => {
    try {
      localStorage.setItem(
        PREFS_KEY,
        JSON.stringify({ hook: p.hook, subStyle: p.subStyle, exportSettings: p.exportSettings, blur: p.blur, mode: p.mode }),
      );
    } catch {
      /* ignorera */
    }
  }, 400);
}

class Store {
  private p: Project = loadPrefs(defaultProject());
  private listeners = new Set<Listener>();
  /** Filer hålls utanför projektobjektet (de läses aldrig in helt i RAM) */
  file: File | null = null;
  musicFile: File | null = null;
  /** Energikurva för tidslinjen (0..1), samplad jämnt över hela videon */
  energy: Float32Array | null = null;

  get(): Project {
    return this.p;
  }

  update(mut: (p: Project) => void, reason = 'update') {
    mut(this.p);
    savePrefs(this.p);
    this.emit(reason);
  }

  emit(reason: string) {
    for (const l of this.listeners) l(this.p, reason);
  }

  on(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  loadMedia(file: File, info: MediaInfo) {
    this.file = file;
    this.energy = null;
    const p = this.p;
    p.media = info;
    p.trimStart = 0;
    p.trimEnd = Math.min(info.duration, MAX_SHORT);
    p.views = defaultViews(info.width, info.height);
    p.ranges = [];
    p.markers = [];
    p.subtitles = [];
    p.slowmo = { ...p.slowmo, enabled: false, start: 0, end: Math.min(2, p.trimEnd) };
    this.emit('media');
  }

  /** Aktuell tidsmappning källa ↔ utdata (slow-motion). */
  timeMap(): TimeMap {
    const p = this.p;
    return new TimeMap(p.trimStart, p.trimEnd, p.slowmo);
  }

  setView(key: keyof Project['views'], v: View) {
    this.p.views[key] = v;
    this.emit('view');
  }

  /** Utan kopiering – för förhandsvisningens renderloop (läses bara). */
  liveSpec(): RenderSpec {
    const p = this.p;
    return {
      mode: p.mode,
      views: p.views,
      blur: p.blur,
      hook: p.hook,
      subtitles: p.subtitles,
      subStyle: p.subStyle,
      trimStart: p.trimStart,
      trimEnd: p.trimEnd,
      slowmo: p.slowmo,
      enhance: p.exportSettings.enhance,
    };
  }

  renderSpec(): RenderSpec {
    const p = this.p;
    return structuredClone({
      mode: p.mode,
      views: p.views,
      blur: p.blur,
      hook: p.hook,
      subtitles: p.subtitles,
      subStyle: p.subStyle,
      trimStart: p.trimStart,
      trimEnd: p.trimEnd,
      slowmo: p.slowmo,
      enhance: p.exportSettings.enhance,
    });
  }

  audioSpec(): AudioSpec {
    const p = this.p;
    return structuredClone({
      trimStart: p.trimStart,
      trimEnd: p.trimEnd,
      gameVolume: p.gameVolume,
      ranges: p.ranges,
      musicVolume: p.music?.volume ?? 0,
      slowmo: p.slowmo,
    });
  }
}

export const store = new Store();

export const uid = () => Math.random().toString(36).slice(2, 10);
