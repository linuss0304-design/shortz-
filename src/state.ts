import type { Project, RenderSpec, AudioSpec, MediaInfo, View, ClipData, ClipSpec, CropMode, BlurSettings } from './types';
import { TimeMap, Sequence } from './core/timemap';
import { MAX_SHORT } from './types';
import { defaultViews } from './core/geometry';
import type { Thumb } from './media/thumbnails';

type Listener = (p: Project, reason: string) => void;

const PREFS_KEY = 'leonida-shorts-prefs-v1';

/** Fält som hör till ett klipp. På Project är de accessorer mot det aktiva klippet. */
const CLIP_KEYS = ['trimStart', 'trimEnd', 'mode', 'views', 'blur', 'slowmo', 'markers', 'ranges', 'subtitles'] as const;

export const uid = () => Math.random().toString(36).slice(2, 10);

function newClip(info: MediaInfo, mode: CropMode, blur: BlurSettings): ClipData {
  const trimEnd = Math.min(info.duration, MAX_SHORT);
  return {
    id: uid(),
    media: info,
    trimStart: 0,
    trimEnd,
    mode,
    views: defaultViews(info.width, info.height),
    blur: { ...blur },
    slowmo: { enabled: false, speed: 0.5, mode: 'range', start: 0, end: Math.min(2, trimEnd), audio: 'pitch' },
    markers: [],
    ranges: [],
    subtitles: [],
  };
}

/** Platshållare när inga klipp finns – gör att accessorerna alltid har något att läsa. */
const EMPTY_INFO: MediaInfo = {
  name: '', size: 0, type: '', width: 1920, height: 1080, duration: 0, fps: null, videoCodec: null, audioCodec: null,
  hasAudio: false, audioSampleRate: null, audioChannels: null, demuxable: false,
};

function defaultProject(): Project {
  // Alla visuella tillägg (hook, undertexter, ram, neon-ton) är AV från början – klippet är rent
  return {
    clips: [],
    active: 0,
    gameVolume: 1,
    music: null,
    hook: { enabled: false, text: 'NÄR ALLT GÅR FEL I LEONIDA', style: 'neon', stars: 5, start: 0, duration: 4, y: 330 },
    subStyle: { y: 1380, size: 88, accent: 'pink', karaoke: true, uppercase: true },
    frame: { enabled: false, strength: 'medium' },
    exportSettings: { fps: 30, quality: 'standard', engine: 'auto', enhance: false, autoSave: true },
  } as unknown as Project;
}

class Store {
  private p: Project;
  private listeners = new Set<Listener>();
  private placeholder: ClipData;
  /** Mall för nya klipp (senast valda beskärningsläge/bakgrund) */
  private template: { mode: CropMode; blur: BlurSettings } = { mode: 'blur', blur: { darken: 0.45, neon: false } };
  /** Filer hålls utanför projektobjektet (de läses aldrig in helt i RAM) */
  private files = new Map<string, File>();
  private energies = new Map<string, Float32Array>();
  private thumbMap = new Map<string, Thumb[]>();
  musicFile: File | null = null;

  constructor() {
    this.p = defaultProject();
    this.placeholder = newClip(EMPTY_INFO, 'blur', this.template.blur);
    this.placeholder.trimEnd = 0;
    const p = this.p;
    Object.defineProperty(p, 'media', { enumerable: true, get: () => (p.clips.length ? this.activeClip()!.media : null) });
    for (const k of CLIP_KEYS) {
      Object.defineProperty(p, k, {
        enumerable: true,
        get: () => (this.activeClip() ?? this.placeholder)[k],
        set: (v) => {
          ((this.activeClip() ?? this.placeholder) as unknown as Record<string, unknown>)[k] = v;
        },
      });
    }
    this.loadPrefs();
  }

  private loadPrefs() {
    try {
      const raw = localStorage.getItem(PREFS_KEY);
      if (!raw) return;
      const prefs = JSON.parse(raw);
      const p = this.p;
      // På/av-lägen för visuella tillägg sparas medvetet INTE – de startar alltid avstängda
      if (prefs.hook) p.hook = { ...p.hook, ...prefs.hook, enabled: false };
      if (prefs.subStyle) p.subStyle = { ...p.subStyle, ...prefs.subStyle };
      if (prefs.exportSettings) p.exportSettings = { ...p.exportSettings, ...prefs.exportSettings };
      if (prefs.frame?.strength) p.frame.strength = prefs.frame.strength;
      if (prefs.blur) this.template.blur = { ...this.template.blur, ...prefs.blur, neon: false };
      if (prefs.mode) this.template.mode = prefs.mode;
    } catch {
      /* privat läge / blockerad lagring – kör vidare med standardvärden */
    }
  }

  private savePending = 0;
  private savePrefs() {
    clearTimeout(this.savePending);
    const p = this.p;
    if (p.clips.length) this.template = { mode: p.mode, blur: { ...p.blur } };
    this.savePending = window.setTimeout(() => {
      try {
        localStorage.setItem(
          PREFS_KEY,
          JSON.stringify({ hook: p.hook, subStyle: p.subStyle, exportSettings: p.exportSettings, blur: this.template.blur, mode: this.template.mode, frame: p.frame }),
        );
      } catch {
        /* ignorera */
      }
    }, 400);
  }

  get(): Project {
    return this.p;
  }

  update(mut: (p: Project) => void, reason = 'update') {
    mut(this.p);
    this.savePrefs();
    this.emit(reason);
  }

  emit(reason: string) {
    for (const l of this.listeners) l(this.p, reason);
  }

  on(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  /* ---------------- Klipp ---------------- */

  get clips(): readonly ClipData[] {
    return this.p.clips;
  }

  activeClip(): ClipData | null {
    return this.p.clips[this.p.active] ?? null;
  }

  /** Det aktiva klippets fil (den som förhandsvisas och redigeras) */
  get file(): File | null {
    const c = this.activeClip();
    return c ? (this.files.get(c.id) ?? null) : null;
  }

  fileOf(id: string): File | null {
    return this.files.get(id) ?? null;
  }

  /** Energikurva för tidslinjen (0..1) för det aktiva klippet */
  get energy(): Float32Array | null {
    const c = this.activeClip();
    return c ? (this.energies.get(c.id) ?? null) : null;
  }

  set energy(e: Float32Array | null) {
    const c = this.activeClip();
    if (!c) return;
    if (e) this.energies.set(c.id, e);
    else this.energies.delete(c.id);
  }

  /** Resultat från action-detektorn för ett visst klipp (även om man hunnit byta aktivt klipp). */
  setAnalysis(id: string, energy: Float32Array, markers: ClipData['markers']) {
    const c = this.p.clips.find((x) => x.id === id);
    if (!c) return;
    this.energies.set(id, energy);
    c.markers = markers;
    this.emit('markers');
  }

  thumbs(id: string | undefined): Thumb[] {
    return (id && this.thumbMap.get(id)) || [];
  }

  addThumb(id: string, t: Thumb) {
    const arr = this.thumbMap.get(id) ?? [];
    arr.push(t);
    arr.sort((a, b) => a.t - b.t);
    this.thumbMap.set(id, arr);
    this.emit(id === this.activeClip()?.id ? 'thumbs' : 'thumbs-other');
  }

  /** Lägger till ett klipp sist (eller på plats `at`). Nya klipp ärver beskärningsläge och bakgrund. */
  addClip(file: File, info: MediaInfo, at = this.p.clips.length): string {
    const c = newClip(info, this.template.mode, this.template.blur);
    this.files.set(c.id, file);
    this.p.clips.splice(at, 0, c);
    this.emit('clips');
    return c.id;
  }

  /** Ersätter filen för ett klipp (behåller platsen i sekvensen, nollställer klippets inställningar). */
  replaceClip(id: string, file: File, info: MediaInfo) {
    const i = this.p.clips.findIndex((c) => c.id === id);
    if (i < 0) return;
    this.dropClipData(id);
    const c = newClip(info, this.p.clips[i].mode, this.p.clips[i].blur);
    this.files.set(c.id, file);
    this.p.clips[i] = c;
    this.emit('clips');
    if (i === this.p.active) this.emit('media');
  }

  private dropClipData(id: string) {
    this.files.delete(id);
    this.energies.delete(id);
    this.thumbMap.delete(id);
  }

  removeClip(id: string) {
    const p = this.p;
    const i = p.clips.findIndex((c) => c.id === id);
    if (i < 0) return;
    const wasActive = i === p.active;
    p.clips.splice(i, 1);
    this.dropClipData(id);
    if (i < p.active || p.active >= p.clips.length) p.active = Math.max(0, p.active - 1);
    this.emit('clips');
    if (wasActive && p.clips.length) this.emit('media');
  }

  moveClip(id: string, dir: -1 | 1) {
    const p = this.p;
    const i = p.clips.findIndex((c) => c.id === id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= p.clips.length) return;
    const activeId = this.activeClip()?.id;
    [p.clips[i], p.clips[j]] = [p.clips[j], p.clips[i]];
    p.active = Math.max(0, p.clips.findIndex((c) => c.id === activeId));
    this.emit('clips');
  }

  setActive(i: number) {
    const p = this.p;
    if (i < 0 || i >= p.clips.length || i === p.active) return;
    p.active = i;
    this.emit('media');
  }

  /** "Trimma alla till N s": behåller varje klipps start (flyttar bakåt om klippet tar slut). */
  trimAllTo(len: number) {
    for (const c of this.p.clips) {
      const d = c.media.duration;
      const L = Math.min(len, d);
      let s = Math.min(c.trimStart, Math.max(0, d - L));
      c.trimStart = s;
      c.trimEnd = Math.min(d, s + L);
      s = c.trimStart;
      // Håll slow-motion-intervallet innanför trim
      if (c.slowmo.mode === 'range') {
        const l = Math.max(0.1, c.slowmo.end - c.slowmo.start);
        c.slowmo.start = Math.max(s, Math.min(c.slowmo.start, c.trimEnd - 0.1));
        c.slowmo.end = Math.min(c.trimEnd, c.slowmo.start + l);
      }
    }
    this.emit('clips');
    this.emit('trim');
  }

  /* ---------------- Tid ---------------- */

  /** Det aktiva klippets tidsmappning källa ↔ utdata (slow-motion). */
  timeMap(): TimeMap {
    const p = this.p;
    return new TimeMap(p.trimStart, p.trimEnd, p.slowmo);
  }

  sequence(): Sequence {
    return new Sequence(this.p.clips);
  }

  /** Källtid i det aktiva klippet → tid i den färdiga videon (alla klipp). */
  toGlobal(tSrc: number): number {
    return this.sequence().toGlobal(this.p.active, tSrc);
  }

  /** Tid i den färdiga videon → källtid i det aktiva klippet (begränsat till klippet). */
  fromGlobal(o: number): number {
    const seq = this.sequence();
    const m = seq.maps[this.p.active];
    if (!m) return 0;
    return Math.max(m.t0, Math.min(m.t1, m.toSource(o - seq.offsets[this.p.active])));
  }

  setView(key: keyof Project['views'], v: View) {
    this.p.views[key] = v;
    this.emit('view');
  }

  /* ---------------- Specar för rendering/export ---------------- */

  private clipSpec(c: ClipData): ClipSpec {
    return {
      id: c.id,
      trimStart: c.trimStart,
      trimEnd: c.trimEnd,
      mode: c.mode,
      views: c.views,
      blur: c.blur,
      slowmo: c.slowmo,
      ranges: c.ranges,
      subtitles: c.subtitles,
    };
  }

  /** Utan kopiering – för förhandsvisningens renderloop (läses bara). */
  liveSpec(): RenderSpec {
    const p = this.p;
    return { clips: p.clips.map((c) => this.clipSpec(c)), hook: p.hook, subStyle: p.subStyle, frame: p.frame, enhance: p.exportSettings.enhance };
  }

  renderSpec(): RenderSpec {
    return structuredClone(this.liveSpec());
  }

  audioSpec(): AudioSpec {
    const p = this.p;
    return { gameVolume: p.gameVolume, musicVolume: p.music?.volume ?? 0 };
  }
}

export const store = new Store();
