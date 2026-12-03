# LI3 – Shorts Studio

En 100 % klientbaserad mobil-webbapp (PWA) som gör YouTube Shorts (1080×1920, 9:16) av spelklipp direkt i webbläsaren. Den behöver ingen server, och inget laddas upp. Gränssnittet är helt svart (`#000000`) med mörka paneler (`#0a0a0a`/`#111111`), tunna mörkröda kanter och neonröd text och accenter (`#ff1a3c`/`#ff2a4b`). Appikonen visar "LI3" i neonrött på svart. Videons overlays (hook-stilar och undertextfärger) har kvar sina egna färger.

## Funktioner

| Flik | Innehåll |
| --- | --- |
| **Klipp** | Visar klippinfo (upplösning, längd, FPS, codec och ljud). Du trimmar med handtag på tidslinjen (max 60 s), med ±0,1 s-knappar, "Start/Slut här" eller snabbval för längden. **Hitta höjdpunkter** sätter tryckbara markörer för explosioner 💥, skottlossning 🔫 och krascher 🚗. Med "Gör klipp runt denna" lägger du klippet runt en markör, och med "Slow-mo på höjdpunkten" lägger du slow-motion där. |
| **Slow-motion** (i Klipp) | 0,5× eller 0,25× för **hela klippet** eller ett **valt intervall**. Intervallet sätts med A/B-handtag på tidslinjen (eget rött band) eller med tidsfälten Från/Till. Ljudet kan antingen sträckas ut (djupare, filmiskt) eller tystas under slow-mo. Den färdiga längden visas, och du får en varning om den blir över 60 s. |
| **Beskär** | Tre lägen: *Full 9:16 Crop*, *Leonida Blur-Fill* och *Action Split*. Du drar för att panorera, nyper för att zooma och dubbeltrycker för att återställa. Det finns zoomreglage, inställningar för bakgrundens mörkning och neonton, och en visning av Shorts säkra zon. |
| **Ljud** | Volym för spelljudet. **Radioskydd** låter dig muta eller sänka valfria intervall, som visas som band under tidslinjen. Du kan också lägga till en egen ljudfil och ställa in dess volym och startpunkt. |
| **Text** | Hook-rubrik med fyra stilar (Neon Vice, Wanted Stars ★★★★★, Wasted, Busted) och animerad entré. Undertexterna har tidskoder relativt klippstart, fet text med svart kontur och neon-highlight. Neon-highlighten kan styras med `*ord*` eller köras som karaoke ord för ord. Du kan även importera undertexter från .srt. |
| **Export** | 1080×1920 i 30 eller 60 fps med procentmätare i realtid. **✨ Förbättra kvalitet** (på/av, syns direkt i förhandsvisningen) lägger på skärpa, clarity, kontrast och färgdjup och exporterar med minst 18 Mbps (30 fps) eller 24 Mbps (60 fps), i konstant bitrate där kodaren stöder det. **Spara till mobilen** laddar ner filen med ett tryck, och den sparas automatiskt när exporten är klar (kan stängas av). Bredvid finns en valfri **Dela**-knapp (Web Share API). |

## Arkitektur

```
src/
  core/compositor.ts     All bildkomposition (crop/blur/split, kvalitetsförbättring, hook, undertexter). Samma kod i förhandsvisning och export.
  core/timemap.ts        Styckvis linjär tidsmappning källa ↔ utdata för slow-motion (delas av förhandsvisning, export och ljud).
  core/geometry.ts       Pan/zoom-matematik per vy (cover/contain-gränser, nyp kring fokuspunkt).
  core/audioMix.ts       Envelope för radioskyddet (80 ms övergångar) och mjuk klippning.
  export/export.worker.ts  WebCodecs-export: mediabunny demux → VideoDecoder → OffscreenCanvas → VideoEncoder (H.264) + AAC → MP4.
  export/exporter.ts     Styrning och fallback: Canvas.captureStream + MediaRecorder (realtid).
  analysis/actionDetector.ts  Strömmande DSP för action-detektion.
  analysis/analysis.worker.ts Ljudavkodning bit för bit i Web Worker (fallback: AudioContext.decodeAudioData).
  ui/                    Förhandsvisning, tidslinje och paneler (vanilla TS + Tailwind v4).
```

**Minneshantering.** Filer läses med `BlobSource`, alltså bara de byteintervall som behövs, så hela videon läses aldrig in i RAM. Varje avkodad `VideoSample` eller `AudioSample` stängs (`close()`) så snart den har ritats eller mixats. Bilder som ersatts vid FPS-konvertering stängs direkt. Bara utfilen (≈ 10–25 MB för 60 s) och den förrenderade musiken (≤ 60 s) ligger i minnet.

**Fallback-kedja.**

1. WebCodecs i en worker. Om H.264-kodaren inte klarar 1080×1920 provas 720×1280. AAC kodas med webbläsarens egen kodare, annars med den WASM-baserade `@mediabunny/aac-encoder`, annars med Opus.
2. Canvas + MediaRecorder i realtid, som ger MP4 där det stöds och annars WebM. Mediaelementen låses upp redan i klick-gesten, så att det fungerar på iOS.

**Slow-motion och synk.** All tidshantering går via `TimeMap`, som består av segment med hastighet 1, 0,5 eller 0,25. Exporten går i utdatatid: bildruta *i* hämtar källbilden vid `toSource(i/fps)`. Ljudet genereras sampel för sampel på samma sätt (`toSource(n/48000)`, med linjär interpolation ur en ringbuffert, alltså varispeed). Bild och ljud räknas därmed från samma funktion och kan inte glida isär. Hook-animationer, undertexter, radioskydd och musik följer också utdatatiden. I förhandsvisningen och MediaRecorder-läget styrs videoelementets `playbackRate` per segment, med tonhöjdskorrigeringen avstängd. I MediaRecorder-läget sker bytet via en timer riktad mot segmentgränsen.

**Förbättra kvalitet** använder bara canvas-blandlägen, utan `ctx.filter` (som saknas i Safari) och utan pixelloopar. Först görs en high-pass, `½·bild + ½·(1 − oskärpa)`, där oskärpan tas fram genom nedskalning i ett litet lager. Den läggs på med *overlay*: fint (≈ 2 px, skärpa) och grovt (≈ 24 px i halv upplösning, clarity). Till sist läggs bilden på sig själv med *soft-light*, vilket ger en S-kurva för kontrast och färgdjup. Radierna skalar med upplösningen, så förhandsvisningen motsvarar exporten. Om förbättringen gör MediaRecorder-läget för långsamt i realtid på enheten stängs den av automatiskt, och resultatet säger det.

**Action-detektorn** är heuristisk DSP, ingen maskininlärning. Den delar upp ljudet i tre band (bas under 160 Hz, fullt band och diskant över 3 kHz) och mäter energin var 10:e millisekund. Ur det räknar den onset-styrka i flera band och jämför mot omgivningens nivå (rörligt medel över ±2 s). Varje händelse klassas sedan efter klangfärg och avklingningstid:

- **Explosion:** basrik med avklingning på minst 0,3 s.
- **Skott:** avklingning under 0,12 s. Skott som kommer tätt slås ihop till salvor.
- **Krasch:** bredbandig med medellång avklingning.

## Utveckling

```bash
npm install
npm run dev        # http://localhost:5173 (--host för test i mobilen på samma nät)
npm run build      # tsc --noEmit + vite build → dist/
npm run icons      # genererar om PWA-ikonerna (kräver Playwright/Chromium)
```

WebCodecs, service worker och Web Share kräver en säker kontext, alltså HTTPS eller `localhost`.

## Publicering (GitHub Pages)

`.github/workflows/deploy.yml` kör typkontroll och bygge vid varje push och pull request. När standardgrenen pushas publiceras resultatet till GitHub Pages under `https://<användare>.github.io/<repo>/`. Bygget sätter `BASE_PATH=/<repo>/`.

Engångsinställning: **Settings → Pages → Build and deployment → Source: GitHub Actions**.

## Webbläsarstöd

| Plattform | Export |
| --- | --- |
| Chrome/Edge (Android och desktop) | WebCodecs, snabbare än realtid |
| Safari 17+/iOS 17+ | WebCodecs för video. Ljudet går via webbläsarens AAC-kodare eller WASM-AAC. Annars används MediaRecorder. |
| Firefox 130+ | WebCodecs om H.264-kodning finns i systemet, annars MediaRecorder (WebM) |

Förhandsvisningen använder `<video>`-elementet. Filformat som webbläsaren inte kan spela upp kan därför inte redigeras (gäller t.ex. WebM på äldre iOS).
