export type Region = "eu" | "us";
/** "first" = Fresh Fish (estreantes) · "veterans" = Seasoned (veteranos) */
export type Kind = "first" | "veterans";

/** Um servidor como a fonte o descreve num instante. */
export interface ServerObservation {
  region: Region;
  kind: Kind;
  /** Número do servidor, ex.: 3627 (o jogo mostra "EU-0 3627"). */
  id: number;
  name: string;
  /** Momento estimado de abertura (epoch ms). */
  startedAt: number;
  /** Incerteza de startedAt em ms (0 quando a fonte dá o valor exato). */
  startedAtUncertaintyMs: number;
  /** "Low" | "Medium" | "Large" | ... (lotação textual da fonte), ou null. */
  population: string | null;
}

export interface SourceSnapshot {
  source: string;
  fetchedAt: number;
  servers: ServerObservation[];
}

/** Servidor guardado no banco, com o horário em que NÓS o vimos pela primeira vez. */
export interface TrackedServer extends ServerObservation {
  key: string;
  firstSeenAt: number;
  lastSeenAt: number;
  /** Idade (ms) no momento em que foi detectado por nós. */
  ageAtDetectionMs: number;
  notified: boolean;
}

export interface NotificationRecord {
  key: string;
  region: Region;
  kind: Kind;
  id: number;
  name: string;
  population: string | null;
  startedAt: number;
  detectedAt: number;
  ageAtDetectionMs: number;
  priority: "critical" | "high";
  sentTo: number;
  failed: number;
}

export interface RadarStatus {
  active: boolean;
  source: string;
  pollIntervalMs: number;
  lastPollAt: number | null;
  lastSuccessAt: number | null;
  lastError: string | null;
  consecutiveErrors: number;
  nextPollAt: number | null;
  serversInLastSnapshot: number;
  trackedServers: number;
  subscriptions: number;
  newMaxAgeMs: number;
}

export interface SubscriptionPrefs {
  enabled: boolean;
  regions: Region[];
  kinds: Kind[];
}

export const KIND_LABEL: Record<Kind, string> = {
  first: "Estreantes (Fresh Fish)",
  veterans: "Veteranos (Seasoned)",
};

export const REGION_LABEL: Record<Region, string> = {
  eu: "Europa",
  us: "América do Norte (East US)",
};

export function serverCode(s: { region: Region; id: number }): string {
  return `${s.region.toUpperCase()} ${s.id}`;
}
