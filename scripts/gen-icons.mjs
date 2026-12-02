// Genererar PWA-ikonerna (SVG → PNG) med Playwright/Chromium. Körs lokalt: `npm run icons`.
import { writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

function iconSvg({ maskable = false } = {}) {
  // maskable: utfallande bakgrund + innehåll inom 80 % säker zon
  const s = maskable ? 0.72 : 0.9;
  const rx = maskable ? 0 : 112;
  const stripes = [0, 1, 2, 3, 4]
    .map((i) => `<rect x="-200" y="${8 + i * 26 + i * i * 2}" width="400" height="${6 + i * 3}" fill="#0b0418"/>`)
    .join('');
  const grid = [0, 1, 2, 3, 4, 5]
    .map((i) => `<line x1="${-260 + i * 104}" y1="70" x2="${-520 + i * 208}" y2="240" />`)
    .join('') + [0, 1, 2, 3].map((i) => `<line x1="-400" y1="${86 + i * i * 14 + i * 16}" x2="400" y2="${86 + i * i * 14 + i * 16}"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2a0a52"/><stop offset="0.55" stop-color="#12052a"/><stop offset="1" stop-color="#07020f"/></linearGradient>
    <linearGradient id="sun" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffe066"/><stop offset="0.35" stop-color="#ffb800"/><stop offset="0.75" stop-color="#ff2a85"/><stop offset="1" stop-color="#7b2cff"/></linearGradient>
    <filter id="glow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="9" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
    <clipPath id="sunclip"><circle cx="0" cy="0" r="150"/></clipPath>
    <clipPath id="tile"><rect width="512" height="512" rx="${rx}"/></clipPath>
  </defs>
  <rect width="512" height="512" rx="${rx}" fill="url(#bg)"/>
  <g clip-path="url(#tile)"><g transform="translate(256 262) scale(${s})">
    <g transform="translate(0 -40)">
      <circle r="150" fill="url(#sun)" filter="url(#glow)"/>
      <g clip-path="url(#sunclip)">${stripes}</g>
    </g>
    <g stroke="#00f0ff" stroke-width="4" opacity="0.85" filter="url(#glow)">${grid}</g>
    <rect x="-82" y="-150" width="164" height="292" rx="26" fill="none" stroke="#00f0ff" stroke-width="14" filter="url(#glow)"/>
    <path d="M-30 -48 L52 0 L-30 48 Z" fill="#fff" stroke="#fff" stroke-width="10" stroke-linejoin="round" filter="url(#glow)"/>
  </g></g>
  ${maskable ? '' : `<rect x="10" y="10" width="492" height="492" rx="104" fill="none" stroke="#ff2a85" stroke-width="8" opacity="0.9" filter="url(#glow)"/>`}
</svg>`;
}

mkdirSync('public/icons', { recursive: true });
writeFileSync('public/icons/icon.svg', iconSvg());
const browser = await chromium.launch();
const page = await browser.newPage();
const shots = [
  ['icon-192.png', 192, false],
  ['icon-512.png', 512, false],
  ['icon-maskable-512.png', 512, true],
  ['apple-touch-icon.png', 180, true],
];
for (const [name, size, maskable] of shots) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<html><body style="margin:0;background:transparent">${iconSvg({ maskable }).replace('width="512" height="512"', `width="${size}" height="${size}"`)}</body></html>`);
  await page.screenshot({ path: `public/icons/${name}`, omitBackground: !maskable, clip: { x: 0, y: 0, width: size, height: size } });
  console.log('skrev', name);
}
await browser.close();
