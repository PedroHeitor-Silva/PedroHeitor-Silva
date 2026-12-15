import type { ServerObservation, TrackedServer } from "./types";

export interface DetectConfig {
  /** Só notifica servidores com idade estimada ≤ isto no momento da detecção. */
  newMaxAgeMs: number;
  /** Idade abaixo da qual a notificação é "crítica" (prioridade máxima). */
  criticalAgeMs: number;
}

export const DEFAULT_DETECT: DetectConfig = { newMaxAgeMs: 5 * 60_000, criticalAgeMs: 60_000 };

/** Se o mesmo número reaparecer com abertura > 6h diferente, é outro servidor (ID reutilizado). */
const SAME_SERVER_WINDOW_MS = 6 * 3600_000;

export function trackKey(s: { region: string; id: number }): string {
  return `${s.region}:${s.id}`;
}

export interface Detection {
  server: TrackedServer;
  ageMs: number;
  priority: "critical" | "high";
}

export interface DiffResult {
  /** Servidores nunca vistos (ou renascidos) — devem ser inseridos/atualizados. */
  upserts: TrackedServer[];
  /** Subconjunto de upserts que merece notificação. */
  detections: Detection[];
  /** Chaves já conhecidas e vistas novamente (atualizar lastSeenAt). */
  stillSeen: string[];
}

/**
 * Compara a foto atual com o que já está no banco.
 * Regras anti-falso-positivo:
 *  - só notifica o que NUNCA foi visto antes (chave região:id + janela de abertura);
 *  - só notifica se a idade estimada ≤ newMaxAgeMs (um servidor antigo que aparece pela
 *    primeira vez — ex.: primeiro boot do radar — é guardado mas não gera alerta);
 *  - idade negativa (relógio) é tratada como 0.
 */
export function diffSnapshot(
  known: Map<string, Pick<TrackedServer, "startedAt" | "notified">>,
  observed: ServerObservation[],
  now: number,
  cfg: DetectConfig = DEFAULT_DETECT,
): DiffResult {
  const upserts: TrackedServer[] = [];
  const detections: Detection[] = [];
  const stillSeen: string[] = [];
  const seenThisRound = new Set<string>();

  for (const o of observed) {
    const key = trackKey(o);
    if (seenThisRound.has(key)) continue;
    seenThisRound.add(key);
    const prev = known.get(key);
    if (prev && Math.abs(prev.startedAt - o.startedAt) < SAME_SERVER_WINDOW_MS) {
      stillSeen.push(key);
      continue;
    }
    const ageMs = Math.max(0, now - o.startedAt);
    const isNew = ageMs <= cfg.newMaxAgeMs;
    const tracked: TrackedServer = {
      ...o,
      key,
      firstSeenAt: now,
      lastSeenAt: now,
      ageAtDetectionMs: ageMs,
      notified: isNew,
    };
    upserts.push(tracked);
    if (isNew) detections.push({ server: tracked, ageMs, priority: ageMs < cfg.criticalAgeMs ? "critical" : "high" });
  }
  // mais novos primeiro
  detections.sort((a, b) => a.ageMs - b.ageMs);
  return { upserts, detections, stillSeen };
}

export function formatAge(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  return `${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}
