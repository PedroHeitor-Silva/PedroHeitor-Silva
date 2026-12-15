/**
 * Teste real de detecção e latência, sem backend: consulta a fonte no mesmo ritmo
 * do radar e registra, para cada servidor novo, quanto tempo após a abertura nós o vimos.
 *   npm run probe -- [intervaloSeg=20] [arquivo.jsonl]
 */
import { appendFileSync } from "node:fs";
import { diffSnapshot, formatAge } from "../src/shared/detect";
import { serverCode } from "../src/shared/types";
import { fetchSnapshot } from "../src/worker/sources";

const intervalMs = Math.max(15, Number(process.argv[2] ?? 20)) * 1000;
const out = process.argv[3];
const known = new Map<string, { startedAt: number; notified: boolean }>();
let first = true;

function log(o: Record<string, unknown>) {
  const line = JSON.stringify({ t: new Date().toISOString(), ...o });
  console.log(line);
  if (out) appendFileSync(out, line + "\n");
}

for (;;) {
  const t0 = Date.now();
  try {
    const snap = await fetchSnapshot("robrundb-md");
    const d = diffSnapshot(known, snap.servers, snap.fetchedAt);
    for (const u of d.upserts) known.set(u.key, { startedAt: u.startedAt, notified: u.notified });
    if (first) {
      log({ event: "baseline", servers: snap.servers.length, fetchMs: snap.fetchedAt - t0 });
      first = false;
    } else {
      for (const u of d.upserts) {
        log({
          event: u.notified ? "DETECTED" : "late-or-old",
          server: serverCode(u), name: u.name, kind: u.kind,
          startedAt: new Date(u.startedAt).toISOString(),
          lagSec: Math.round((snap.fetchedAt - u.startedAt) / 1000),
          lag: formatAge(snap.fetchedAt - u.startedAt),
        });
      }
    }
  } catch (e) {
    log({ event: "error", error: (e as Error).message });
  }
  await new Promise((r) => setTimeout(r, Math.max(0, intervalMs - (Date.now() - t0))));
}
