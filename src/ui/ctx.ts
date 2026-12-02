import type { Preview } from './preview';
import type { Timeline } from './timeline';

export type TabId = 'clip' | 'crop' | 'audio' | 'text' | 'export';

export interface AppCtx {
  preview: Preview;
  timeline: Timeline;
  pickVideo(): void;
  showTab(id: TabId): void;
}

export interface Panel {
  el: HTMLElement;
  refresh(reason: string): void;
}
