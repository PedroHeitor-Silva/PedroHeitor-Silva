// Embute o build da PWA (dist/) no próprio Worker: um único deploy, sem upload separado de assets.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
const dist = new URL("../dist/", import.meta.url).pathname;
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json", ".json": "application/json" };
const files = {};
(function walk(dir) {
  for (const f of readdirSync(dir)) {
    const p = path.join(dir, f);
    if (statSync(p).isDirectory()) walk(p);
    else files["/" + path.relative(dist, p).split(path.sep).join("/")] = { type: types[path.extname(p)] ?? "application/octet-stream", b64: readFileSync(p).toString("base64") };
  }
})(dist);
writeFileSync(new URL("../src/worker/embedded-assets.ts", import.meta.url), `// GERADO por scripts/embed-assets.mjs — não edite.\nexport const ASSETS: Record<string, { type: string; b64: string }> = ${JSON.stringify(files)};\n`);
console.log(`embutidos ${Object.keys(files).length} arquivos`);
