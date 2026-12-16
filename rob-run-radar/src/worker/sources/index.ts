import { parseRobRunDbLatest, parseRobRunDbMarkdown, type RobRunDbLatest } from "../../shared/parse-robrundb";
import type { SourceSnapshot } from "../../shared/types";

export type SourceName = "robrundb-md" | "robrundb-api";

export const SOURCE_INFO: Record<SourceName, { url: string; credit: string }> = {
  // Página pública permitida pelo robots.txt; os termos pedem crédito visível (o app mostra).
  "robrundb-md": { url: "https://robrundb.com/servers", credit: "ROB RUN Database (robrundb.com/servers)" },
  // JSON usado pelo próprio site; robots.txt proíbe /api/ para robôs → só ative com autorização do dono.
  "robrundb-api": { url: "https://robrundb.com/api/servers/latest", credit: "ROB RUN Database (robrundb.com)" },
};

const USER_AGENT = "RobRunRadar/1.0 (personal new-server notifier; polls at most every 15s)";

export async function fetchSnapshot(source: SourceName, fetchImpl: typeof fetch = fetch, timeoutMs = 10_000, urlOverride?: string): Promise<SourceSnapshot> {
  const base = SOURCE_INFO[source];
  if (!base) throw new Error(`Fonte desconhecida: ${source}`);
  // urlOverride: só para testes locais (ex.: servidor falso com a fixture)
  const info = { ...base, url: urlOverride || base.url };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl.call(globalThis, info.url, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: source === "robrundb-md" ? "text/markdown" : "application/json",
      },
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} em ${info.url}`);
    const fetchedAt = Date.now();
    if (source === "robrundb-md") {
      const ct = res.headers.get("content-type") ?? "";
      const text = await res.text();
      if (!ct.includes("markdown")) throw new Error(`Resposta não é markdown (${ct || "sem content-type"})`);
      try {
        return { source, fetchedAt, servers: parseRobRunDbMarkdown(text, fetchedAt) };
      } catch (e) {
        // guarda um trecho da resposta para diagnóstico (/api/debug/source)
        throw Object.assign(e as Error, { sample: `HTTP ${res.status} ${ct}\n${text.length} bytes\n---\n${text.slice(0, 100_000)}` });
      }
    }
    return { source, fetchedAt, servers: parseRobRunDbLatest((await res.json()) as RobRunDbLatest) };
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") throw new Error(`Timeout (${timeoutMs} ms) em ${info.url}`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
