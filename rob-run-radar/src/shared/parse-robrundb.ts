import type { Kind, Region, ServerObservation } from "./types";

/**
 * Parser da página pública https://robrundb.com/servers servida como Markdown
 * (Accept: text/markdown). O robots.txt do site permite "/" e os termos
 * permitem reuso com crédito visível. Ver README → "Fonte de dados".
 *
 * Estrutura observada (dez/2026), em quatro blocos na ordem das abas
 * "Europe · Fresh Fish", "Europe · Seasoned", "North America · Fresh Fish",
 * "North America · Seasoned"; cada bloco termina em "## Closed in the last 3 days":
 *
 *   Coastal RidgeNewEU 3627Medium
 *
 *   4mDec 22, 5:36 PMMedium**4m**wipes Dec 22, 5:36 PM
 */

const BLOCK_KINDS: Array<{ region: Region; kind: Kind }> = [
  { region: "eu", kind: "first" },
  { region: "eu", kind: "veterans" },
  { region: "us", kind: "first" },
  { region: "us", kind: "veterans" },
];

const HEADER_RE = /^(.+?)(New)?(EU|US) (\d{1,6})([A-Z][A-Za-z ]*)?$/;
// Layout v2 (16/12/2026): tudo numa linha → "Lone TierraNew**21m**EU 5453Fullwipes Dec 23, 12:55 PM"
const ONE_LINE_RE = /^(.+?)(New)?\*\*([^*]+)\*\*(EU|US) (\d{1,6})([A-Z][A-Za-z ]*?)?wipes ([A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} [AP]M)\s*$/;
const DETAIL_RE = /\*\*([^*]+)\*\*wipes ([A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} [AP]M)\s*$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export const WIPE_CYCLE_MS = 7 * 24 * 3600 * 1000;

export class ParseError extends Error {}

/** "4m" → [4min, 5min) ; "1h" → [1h, 2h) ; "5d 4h" → [5d4h, 5d5h) ; "now"/"<1m"/"0m" → [0, 1min) */
export function parseOpenFor(text: string): { minMs: number; maxMs: number } | null {
  const t = text.trim().toLowerCase();
  if (t === "now" || t === "just now" || t === "<1m" || t === "< 1m") return { minMs: 0, maxMs: 60_000 };
  const parts = [...t.matchAll(/(\d+)\s*([dhms])/g)];
  if (parts.length === 0 || parts.map((p) => p[0]).join("").replace(/\s/g, "") !== t.replace(/\s/g, "")) return null;
  const unit: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
  let total = 0;
  for (const p of parts) total += Number(p[1]) * unit[p[2]];
  const smallest = unit[parts[parts.length - 1][2]];
  return { minMs: total, maxMs: total + smallest };
}

/** "Dec 22, 5:36 PM" (UTC, sem ano) → epoch ms; escolhe o ano mais próximo de `now`. */
export function parseWipeTime(text: string, now: number): number | null {
  const m = /^([A-Z][a-z]{2}) (\d{1,2}), (\d{1,2}):(\d{2}) ([AP]M)$/.exec(text.trim());
  if (!m) return null;
  const month = MONTHS.indexOf(m[1]);
  if (month < 0) return null;
  let hour = Number(m[3]) % 12;
  if (m[5] === "PM") hour += 12;
  const year = new Date(now).getUTCFullYear();
  let best: number | null = null;
  for (const y of [year - 1, year, year + 1]) {
    const ts = Date.UTC(y, month, Number(m[2]), hour, Number(m[4]));
    if (best === null || Math.abs(ts - now) < Math.abs(best - now)) best = ts;
  }
  return best;
}

/**
 * Estima o instante de abertura. Pista principal: horário do wipe (absoluto, UTC,
 * resolução de 1 min) − 7 dias (regra atual da Kefir) → erro ≤ 30 s.
 * O texto "Open for" (ex.: "4m") é relativo ao instante em que a LISTA foi gerada,
 * que pode estar alguns minutos atrasado; por isso serve só como checagem de sanidade.
 * Se as duas pistas divergirem demais (ex.: a Kefir mudou o ciclo de 7 dias),
 * usamos apenas "Open for".
 */
export const AGE_SANITY_TOLERANCE_MS = 20 * 60_000;

export function estimateStartedAt(openFor: string, wipe: string, now: number): { startedAt: number; uncertaintyMs: number } | null {
  const age = parseOpenFor(openFor);
  if (!age) return null;
  const lo = now - age.maxMs;
  const hi = now - age.minMs;
  const wipeAt = parseWipeTime(wipe, now);
  if (wipeAt !== null) {
    const fromWipe = wipeAt - WIPE_CYCLE_MS + 30_000;
    if (fromWipe >= lo - AGE_SANITY_TOLERANCE_MS && fromWipe <= hi + 60_000) return { startedAt: fromWipe, uncertaintyMs: 30_000 };
  }
  return { startedAt: Math.round((lo + hi) / 2), uncertaintyMs: Math.round((hi - lo) / 2) };
}

export function parseRobRunDbMarkdown(md: string, now: number): ServerObservation[] {
  const lines = md.split(/\r?\n/);
  const out: ServerObservation[] = [];
  let block = 0;
  let sawListHeader = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith("## Closed in the last")) {
      block++;
      continue;
    }
    if (line.startsWith("## ") || line.startsWith("* ")) continue;
    const one = ONE_LINE_RE.exec(line);
    if (one) {
      if (block >= BLOCK_KINDS.length) break;
      const region = one[4].toLowerCase() as Region;
      const expected = BLOCK_KINDS[block];
      if (region !== expected.region) throw new ParseError(`Bloco ${block} deveria ser ${expected.region} mas contém ${region} ${one[5]} — layout da página mudou`);
      const est = estimateStartedAt(one[3], one[7], now);
      if (!est) continue;
      sawListHeader = true;
      out.push({ region, kind: expected.kind, id: Number(one[5]), name: one[1].trim(), startedAt: est.startedAt, startedAtUncertaintyMs: est.uncertaintyMs, population: one[6]?.trim() || null });
      continue;
    }
    const h = HEADER_RE.exec(line);
    if (!h) continue;
    // a linha de detalhe é a próxima não vazia
    let j = i + 1;
    while (j < lines.length && lines[j].trim() === "") j++;
    const d = DETAIL_RE.exec(lines[j]?.trim() ?? "");
    if (!d) continue;
    if (block >= BLOCK_KINDS.length) break;
    sawListHeader = true;
    const region = h[3].toLowerCase() as Region;
    const expected = BLOCK_KINDS[block];
    if (region !== expected.region) {
      throw new ParseError(`Bloco ${block} deveria ser ${expected.region} mas contém ${region} ${h[4]} — layout da página mudou`);
    }
    const est = estimateStartedAt(d[1], d[2], now);
    if (!est) continue;
    out.push({
      region,
      kind: expected.kind,
      id: Number(h[4]),
      name: h[1].trim(),
      startedAt: est.startedAt,
      startedAtUncertaintyMs: est.uncertaintyMs,
      population: h[5]?.trim() || null,
    });
    i = j;
  }
  if (!sawListHeader) throw new ParseError("Nenhum servidor encontrado — layout da página mudou ou resposta inesperada");
  return out;
}

/** Formato do endpoint JSON /api/servers/latest (uso apenas com autorização do dono do site). */
export interface RobRunDbLatest {
  lists: Array<{ region: Region; kind: Kind; servers: Array<{ id: number; name: string; startedAt: number }> }>;
}

export function parseRobRunDbLatest(json: RobRunDbLatest): ServerObservation[] {
  if (!json || !Array.isArray(json.lists)) throw new ParseError("JSON inesperado");
  const out: ServerObservation[] = [];
  for (const l of json.lists) {
    if ((l.region !== "eu" && l.region !== "us") || (l.kind !== "first" && l.kind !== "veterans")) continue;
    for (const s of l.servers) {
      if (typeof s.id !== "number" || typeof s.startedAt !== "number") continue;
      out.push({ region: l.region, kind: l.kind, id: s.id, name: String(s.name), startedAt: s.startedAt, startedAtUncertaintyMs: 0, population: null });
    }
  }
  return out;
}
