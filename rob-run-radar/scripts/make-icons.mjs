// Gera os PNGs do ícone a partir de public/icons/icon.svg (usa o Chromium do Playwright)
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
// playwright pode estar global: NODE_PATH=$(npm root -g) npm run icons
const { chromium } = createRequire(import.meta.url)("playwright");
const svg = readFileSync(new URL("../public/icons/icon.svg", import.meta.url), "utf8");
const b = await chromium.launch();
const p = await b.newPage();
for (const [name, size, pad] of [["icon-192.png", 192, 0], ["icon-512.png", 512, 0], ["apple-touch-icon.png", 180, 0], ["icon-512-maskable.png", 512, 0.1]]) {
  await p.setViewportSize({ width: size, height: size });
  await p.setContent(`<body style="margin:0;background:#05080d"><div style="width:${size}px;height:${size}px;display:flex;align-items:center;justify-content:center">${svg.replace("<svg ", `<svg width="${size * (1 - 2 * pad)}" height="${size * (1 - 2 * pad)}" `)}</div></body>`);
  await p.screenshot({ path: new URL(`../public/icons/${name}`, import.meta.url).pathname });
}
await b.close();
