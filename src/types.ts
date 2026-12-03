export type CropMode = 'crop' | 'blur' | 'split';
export type ViewKey = 'crop' | 'blur' | 'splitTop' | 'splitBottom';

/** Pan/zoom för en vy. cx/cy = normaliserad källpunkt (0..1) i vyns mitt, zoom = relativt "cover"-skala. */
export interface View {
  cx: number;
  cy: number;
  zoom: number;
}

export interface RadioRange {
  id: string;
  /** Källtid i sekunder */
  start: number;
  end: number;
  mode: 'mute' | 'duck';
  /** Nivå 0..1 vid duck */
  level: number;
}

export interface Subtitle {
  id: string;
  /** Källtid i sekunder (förankrad i innehållet, oberoende av trim) */
  start: number;
  end: number;
  text: string;
}

export type HookStyle = 'neon' | 'wanted' | 'wasted' | 'busted';

export interface HookSettings {
  enabled: boolean;
  text: string;
  style: HookStyle;
  stars: number;
  /** Klipptid (0 = början av exporten) */
  start: number;
  /** 0 = hela klippet */
  duration: number;
  /** Vertikal position i 1080x1920-koordinater */
  y: number;
}

export type Accent = 'pink' | 'cyan' | 'gold';

export interface SubtitleStyle {
  y: number;
  size: number;
  accent: Accent;
  karaoke: boolean;
  uppercase: boolean;
}

export type MarkerKind = 'explosion' | 'gunfire' | 'crash' | 'impact';

export interface Marker {
  id: string;
  t: number;
  kind: MarkerKind;
  score: number;
  count: number;
}

export interface MediaInfo {
  name: string;
  size: number;
  type: string;
  width: number;
  height: number;
  duration: number;
  fps: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  hasAudio: boolean;
  audioSampleRate: number | null;
  audioChannels: number | null;
  /** true om mediabunny (WebCodecs-demuxern) kunde läsa filen */
  demuxable: boolean;
}

export interface MusicSettings {
  name: string;
  duration: number;
  volume: number;
  /** Var i låten musiken ska starta (sek) */
  offset: number;
}

export interface BlurSettings {
  darken: number;
  neon: boolean;
}

export interface ExportSettings {
  fps: 30 | 60;
  quality: 'standard' | 'high';
  engine: 'auto' | 'recorder';
  /** "Förbättra kvalitet": skärpa/klarhet/kontrast + högre bitrate */
  enhance: boolean;
  /** Starta nedladdningen direkt när exporten är klar */
  autoSave: boolean;
}

export interface SlowMoSettings {
  enabled: boolean;
  speed: 0.5 | 0.25;
  mode: 'all' | 'range';
  /** Källtid (sek) för valt intervall */
  start: number;
  end: number;
  /** Spelljud under slow-motion: sänkt tonhöjd (varispeed) eller tyst */
  audio: 'pitch' | 'mute';
}

export interface Project {
  media: MediaInfo | null;
  trimStart: number;
  trimEnd: number;
  mode: CropMode;
  views: Record<ViewKey, View>;
  blur: BlurSettings;
  gameVolume: number;
  ranges: RadioRange[];
  music: MusicSettings | null;
  hook: HookSettings;
  subtitles: Subtitle[];
  subStyle: SubtitleStyle;
  markers: Marker[];
  slowmo: SlowMoSettings;
  exportSettings: ExportSettings;
}

/** Det som behövs för att rita en bildruta – serialiserbart till Web Worker. */
export interface RenderSpec {
  mode: CropMode;
  views: Record<ViewKey, View>;
  blur: BlurSettings;
  hook: HookSettings;
  subtitles: Subtitle[];
  subStyle: SubtitleStyle;
  trimStart: number;
  trimEnd: number;
  slowmo: SlowMoSettings;
  enhance: boolean;
}

export interface AudioSpec {
  trimStart: number;
  trimEnd: number;
  gameVolume: number;
  ranges: RadioRange[];
  musicVolume: number;
  slowmo: SlowMoSettings;
}

export const OUT_W = 1080;
export const OUT_H = 1920;
export const MAX_SHORT = 60;
