// Genererar PWA-ikonerna för LI3 (SVG → PNG) med Playwright/Chromium. Körs lokalt: `npm run icons`.
// Bokstäverna är ritade som SVG-banor (neonrör), så ikonen beror inte på något typsnitt.
import { writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

// "LI3" i en 512-ruta: höjd 200, baslinje y=356
const LETTERS = [
  'M86 156 V356 H184', // L
  'M250 156 V356', // I
  'M300 160 H416 L350 246 C 404 240 432 270 432 304 C 432 340 404 360 366 360 C 340 360 316 352 298 334', // 3
].join(' ');

function iconSvg({ maskable = false } = {}) {
  const s = maskable ? 0.78 : 0.92; // maskable: innehåll inom säker zon
  const rx = maskable ? 0 : 112;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <defs>
    <filter id="glow" x="-30%" y="-30%" width="160%" height="160%">
      <feGaussianBlur stdDeviation="14" result="b1"/>
      <feGaussianBlur in="SourceGraphic" stdDeviation="5" result="b2"/>
      <feMerge><feMergeNode in="b1"/><feMergeNode in="b1"/><feMergeNode in="b2"/><feMergeNode in="SourceGraphic"/></feMerge>
    </filter>
    <clipPath id="tile"><rect width="512" height="512" rx="${rx}"/></clipPath>
  </defs>
  <rect width="512" height="512" rx="${rx}" fill="#000"/>
  <g clip-path="url(#tile)">
    <g transform="translate(256 258) scale(${s}) translate(-262 -258)" fill="none" stroke-linecap="round" stroke-linejoin="round">
      <path d="${LETTERS}" stroke="#ff1a3c" stroke-width="34" filter="url(#glow)"/>
      <path d="${LETTERS}" stroke="#ff2a4b" stroke-width="26"/>
      <path d="${LETTERS}" stroke="#ffb3bf" stroke-width="8" opacity="0.9"/>
    </g>
  </g>
  ${maskable ? '' : `<rect x="8" y="8" width="496" height="496" rx="106" fill="none" stroke="#5a0614" stroke-width="4"/>`}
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
