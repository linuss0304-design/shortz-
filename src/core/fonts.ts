import antonUrl from '@fontsource/anton/files/anton-latin-400-normal.woff2?url';
import bungeeUrl from '@fontsource/bungee/files/bungee-latin-400-normal.woff2?url';

export const FONT_DISPLAY = '"Bungee", "Arial Black", Impact, sans-serif';
export const FONT_HEAVY = '"Anton", Impact, "Arial Narrow", "Arial Black", sans-serif';

let loaded: Promise<void> | null = null;

/**
 * Laddar typsnitten både i huvudtråden och i Web Workers (där document saknas).
 * Misslyckas tyst – canvas faller då tillbaka till systemtypsnitt.
 */
export function loadFonts(): Promise<void> {
  if (loaded) return loaded;
  loaded = (async () => {
    const g = globalThis as unknown as { fonts?: FontFaceSet };
    const set = g.fonts ?? (typeof document !== 'undefined' ? document.fonts : undefined);
    if (!set || typeof FontFace === 'undefined') return;
    const faces: [string, string][] = [
      ['Anton', antonUrl],
      ['Bungee', bungeeUrl],
    ];
    await Promise.all(
      faces.map(async ([family, url]) => {
        try {
          const abs = new URL(url, globalThis.location?.href).href;
          const face = new FontFace(family, `url(${abs})`, { weight: '400', style: 'normal' });
          await face.load();
          set.add(face);
        } catch {
          /* offline utan cache eller saknat stöd – systemtypsnitt används */
        }
      }),
    );
  })();
  return loaded;
}
