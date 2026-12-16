import { DurableObject } from "cloudflare:workers";
import { diffSnapshot, formatAge, type Detection } from "../shared/detect";
import { DICT, isLang, type Lang } from "../shared/i18n";
import { serverCode, type Kind, type NotificationRecord, type RadarStatus, type Region, type SubscriptionPrefs, type TrackedServer } from "../shared/types";
import { generateVapidKeys, sendWebPush, type PushSubscriptionJSON, type VapidKeys } from "./push/webpush";
import { fetchSnapshot, SOURCE_INFO, type SourceName } from "./sources";

export interface Env {
  RADAR: DurableObjectNamespace<Radar>;
  /** Opcionais: se ausentes, o radar gera um par VAPID no 1º uso e guarda no próprio Durable Object. */
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  /** "mailto:..." ou "https://..."; padrão: a URL pública do app. */
  VAPID_SUBJECT?: string;
  SOURCE?: string;
  POLL_INTERVAL_SECONDS?: string;
  NEW_MAX_AGE_SECONDS?: string;
  /** Apenas testes locais: substitui a URL da fonte. */
  SOURCE_URL?: string;
  /** Apenas testes locais: aceita endpoints de push http://127.0.0.1. */
  ALLOW_INSECURE_PUSH?: string;
}

const MIN_INTERVAL_MS = 15_000; // proteção contra excesso de requisições à fonte
const MAX_BACKOFF_MS = 5 * 60_000;
const MAX_SUBSCRIPTIONS = 50;
const DEFAULT_PREFS: SubscriptionPrefs = { enabled: true, regions: ["eu", "us"], kinds: ["first", "veterans"] };

type Row = Record<string, SqlStorageValue>;

export class Radar extends DurableObject<Env> {
  private sql: SqlStorage;
  private lastSnapshotCount = 0;
  private testRate = new Map<string, number>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => this.migrate());
  }

  private migrate() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS servers (
        key TEXT PRIMARY KEY, region TEXT NOT NULL, kind TEXT NOT NULL, id INTEGER NOT NULL, name TEXT NOT NULL,
        started_at INTEGER NOT NULL, unc_ms INTEGER NOT NULL, population TEXT,
        first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, age_at_detection_ms INTEGER NOT NULL, notified INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS servers_started ON servers(started_at);
      CREATE TABLE IF NOT EXISTS notifications (
        nkey TEXT PRIMARY KEY, key TEXT NOT NULL, region TEXT NOT NULL, kind TEXT NOT NULL, id INTEGER NOT NULL, name TEXT NOT NULL,
        population TEXT, started_at INTEGER NOT NULL, detected_at INTEGER NOT NULL, age_ms INTEGER NOT NULL,
        priority TEXT NOT NULL, sent_to INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS subscriptions (
        endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, prefs TEXT NOT NULL,
        created_at INTEGER NOT NULL, last_ok_at INTEGER, failures INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
    `);
  }

  // ---------- config ----------
  private get source(): SourceName {
    const s = (this.env.SOURCE ?? "robrundb-md") as SourceName;
    return s in SOURCE_INFO ? s : "robrundb-md";
  }
  private get intervalMs(): number {
    return Math.max(MIN_INTERVAL_MS, Number(this.env.POLL_INTERVAL_SECONDS ?? 20) * 1000 || 20_000);
  }
  private get newMaxAgeMs(): number {
    return Math.max(60_000, Number(this.env.NEW_MAX_AGE_SECONDS ?? 300) * 1000 || 300_000);
  }
  private async vapid(): Promise<VapidKeys> {
    let publicKey = this.env.VAPID_PUBLIC_KEY;
    let privateKey = this.env.VAPID_PRIVATE_KEY;
    if (!publicKey || !privateKey) {
      publicKey = this.meta("vapid_public") ?? undefined;
      privateKey = this.meta("vapid_private") ?? undefined;
      if (!publicKey || !privateKey) {
        const k = await generateVapidKeys();
        // grava só se ainda não existir (evita corrida entre requisições simultâneas)
        this.sql.exec("INSERT OR IGNORE INTO meta (k, v) VALUES ('vapid_public', ?), ('vapid_private', ?)", k.publicKey, k.privateKey);
        publicKey = this.meta("vapid_public")!;
        privateKey = this.meta("vapid_private")!;
      }
    }
    const subject = this.env.VAPID_SUBJECT || this.meta("origin") || "mailto:rob-run-radar@example.com";
    return { publicKey, privateKey, subject };
  }

  async vapidPublicKey(origin?: string): Promise<string> {
    if (origin && origin.startsWith("https://") && this.meta("origin") === null) this.setMeta("origin", origin);
    return (await this.vapid()).publicKey;
  }
  private meta(k: string): string | null {
    const r = this.sql.exec("SELECT v FROM meta WHERE k = ?", k).toArray()[0];
    return (r?.v as string | undefined) ?? null;
  }
  private setMeta(k: string, v: string | number | null) {
    this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v === null ? null : String(v));
  }

  // ---------- loop ----------
  /** Chamado pelo cron a cada minuto: garante que o alarme esteja sempre armado (auto-recuperação). */
  async ensureRunning(): Promise<void> {
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm < Date.now() - 60_000) await this.ctx.storage.setAlarm(Date.now() + 1000);
  }

  async alarm(): Promise<void> {
    let next = this.intervalMs;
    try {
      await this.pollOnce();
      this.setMeta("consecutive_errors", 0);
    } catch (e) {
      const n = Number(this.meta("consecutive_errors") ?? 0) + 1;
      this.setMeta("consecutive_errors", n);
      this.setMeta("last_error", `${new Date().toISOString()} ${(e as Error).message}`.slice(0, 500));
      const sample = (e as { sample?: string }).sample;
      if (sample) this.setMeta("last_source_sample", sample);
      next = Math.min(MAX_BACKOFF_MS, this.intervalMs * 2 ** Math.min(n - 1, 5));
      console.error("poll falhou", n, (e as Error).message);
    } finally {
      // reagenda sempre — o cron é só o "cão de guarda"
      this.setMeta("next_poll_at", Date.now() + next);
      await this.ctx.storage.setAlarm(Date.now() + next);
    }
  }

  async pollOnce(): Promise<{ detections: number; servers: number }> {
    this.setMeta("last_poll_at", Date.now());
    const snap = await fetchSnapshot(this.source, fetch, 10_000, this.env.SOURCE_URL);
    const now = snap.fetchedAt;
    this.lastSnapshotCount = snap.servers.length;
    this.setMeta("last_snapshot_count", snap.servers.length);

    const known = new Map<string, { startedAt: number; notified: boolean }>();
    for (const r of this.sql.exec("SELECT key, started_at, notified FROM servers").toArray()) {
      known.set(r.key as string, { startedAt: r.started_at as number, notified: !!r.notified });
    }
    const diff = diffSnapshot(known, snap.servers, now, { newMaxAgeMs: this.newMaxAgeMs, criticalAgeMs: 60_000 });

    this.ctx.storage.transactionSync(() => {
      for (const s of diff.upserts) {
        this.sql.exec(
          `INSERT INTO servers (key, region, kind, id, name, started_at, unc_ms, population, first_seen_at, last_seen_at, age_at_detection_ms, notified)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(key) DO UPDATE SET kind=excluded.kind, name=excluded.name, started_at=excluded.started_at, unc_ms=excluded.unc_ms,
             population=excluded.population, first_seen_at=excluded.first_seen_at, last_seen_at=excluded.last_seen_at,
             age_at_detection_ms=excluded.age_at_detection_ms, notified=excluded.notified`,
          s.key, s.region, s.kind, s.id, s.name, s.startedAt, s.startedAtUncertaintyMs, s.population, s.firstSeenAt, s.lastSeenAt, s.ageAtDetectionMs, s.notified ? 1 : 0,
        );
      }
      // atualiza lastSeen e lotação dos já conhecidos
      for (const o of snap.servers) {
        this.sql.exec("UPDATE servers SET last_seen_at = ?, population = COALESCE(?, population) WHERE key = ?", now, o.population, `${o.region}:${o.id}`);
      }
      // limpeza: servidores que sumiram há > 8 dias e histórico > 500
      this.sql.exec("DELETE FROM servers WHERE last_seen_at < ?", now - 8 * 86400_000);
      this.sql.exec("DELETE FROM notifications WHERE nkey NOT IN (SELECT nkey FROM notifications ORDER BY detected_at DESC LIMIT 500)");
    });

    if (diff.detections.length) await this.notify(diff.detections, now);
    this.setMeta("last_success_at", now);
    if (this.meta("first_success_at") === null) this.setMeta("first_success_at", now);
    return { detections: diff.detections.length, servers: snap.servers.length };
  }

  // ---------- push ----------
  private payloadFor(d: Detection, now: number, lang: Lang) {
    const t = DICT[lang];
    const s = d.server;
    const age = formatAge(now - s.startedAt);
    const critical = d.priority === "critical";
    return {
      title: critical ? t.pushTitleCritical : t.pushTitle,
      body: [
        `${t.pushServer}: ${serverCode(s)} · ${s.name}`,
        `${t.pushRegion}: ${t.region[s.region]} · ${t.kind[s.kind]}`,
        `${t.pushAge}: ${age}`,
        `${t.pushStatus}${s.population ? ` (${t.pushPopulation}: ${s.population})` : ""}`,
      ].join("\n"),
      tag: `server-${s.region}-${s.id}`,
      url: `/?server=${s.region}-${s.id}`,
      server: { region: s.region, kind: s.kind, id: s.id, name: s.name, startedAt: s.startedAt, code: serverCode(s) },
      priority: d.priority,
      detectedAt: now,
    };
  }

  private async notify(detections: Detection[], now: number) {
    const subs = this.sql.exec("SELECT endpoint, p256dh, auth, prefs FROM subscriptions").toArray();
    const vapid = await this.vapid();
    for (const d of detections) {
      const s = d.server;
      const nkey = `${s.key}:${Math.round(s.startedAt / 3600_000)}`;
      // dedupe definitivo: se esta notificação já existe, não reenvia
      const exists = this.sql.exec("SELECT 1 FROM notifications WHERE nkey = ?", nkey).toArray().length > 0;
      if (exists) continue;
      this.sql.exec(
        "INSERT INTO notifications (nkey, key, region, kind, id, name, population, started_at, detected_at, age_ms, priority) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        nkey, s.key, s.region, s.kind, s.id, s.name, s.population, s.startedAt, now, d.ageMs, d.priority,
      );
      const targets = subs.filter((r) => matches(parsePrefs(r.prefs as string), s.region, s.kind));
      const results = await Promise.allSettled(
        targets.map((r) => {
          const payload = this.payloadFor(d, now, parsePrefs(r.prefs as string).lang ?? "pt");
          return sendWebPush(toSub(r), payload, vapid, { urgency: "high", ttlSeconds: d.priority === "critical" ? 300 : 600, topic: payload.tag }).then((res) => ({ r, res }));
        }),
      );
      let ok = 0, failed = 0;
      for (const x of results) {
        if (x.status === "fulfilled" && x.value.res.ok) {
          ok++;
          this.sql.exec("UPDATE subscriptions SET last_ok_at = ?, failures = 0 WHERE endpoint = ?", now, x.value.r.endpoint as string);
        } else {
          failed++;
          if (x.status === "fulfilled" && x.value.res.gone) this.sql.exec("DELETE FROM subscriptions WHERE endpoint = ?", x.value.r.endpoint as string);
          else if (x.status === "fulfilled") {
            this.sql.exec("UPDATE subscriptions SET failures = failures + 1 WHERE endpoint = ?", x.value.r.endpoint as string);
            console.error("push falhou", x.value.res.status, x.value.res.body);
          } else console.error("push erro", String(x.reason));
        }
      }
      this.sql.exec("UPDATE notifications SET sent_to = ?, failed = ? WHERE nkey = ?", ok, failed, nkey);
    }
  }

  // ---------- API (chamada pelo Worker) ----------
  async status(): Promise<RadarStatus> {
    const lastSuccess = numOrNull(this.meta("last_success_at"));
    const now = Date.now();
    return {
      active: lastSuccess !== null && now - lastSuccess < Math.max(3 * this.intervalMs, 90_000),
      source: SOURCE_INFO[this.source].credit,
      pollIntervalMs: this.intervalMs,
      lastPollAt: numOrNull(this.meta("last_poll_at")),
      lastSuccessAt: lastSuccess,
      lastError: this.meta("last_error"),
      consecutiveErrors: Number(this.meta("consecutive_errors") ?? 0),
      nextPollAt: numOrNull(this.meta("next_poll_at")),
      serversInLastSnapshot: Number(this.meta("last_snapshot_count") ?? this.lastSnapshotCount),
      trackedServers: Number(this.sql.exec("SELECT COUNT(*) AS n FROM servers").one().n),
      subscriptions: Number(this.sql.exec("SELECT COUNT(*) AS n FROM subscriptions").one().n),
      newMaxAgeMs: this.newMaxAgeMs,
    };
  }

  async sourceSample(): Promise<string> {
    return this.meta("last_source_sample") ?? "(sem amostra)";
  }

  async listServers(maxAgeMs: number, limit: number): Promise<TrackedServer[]> {
    const rows = this.sql
      .exec("SELECT * FROM servers WHERE started_at >= ? AND last_seen_at >= ? ORDER BY started_at DESC LIMIT ?", Date.now() - maxAgeMs, Date.now() - 10 * 60_000, limit)
      .toArray();
    return rows.map(rowToServer);
  }

  async history(limit: number): Promise<NotificationRecord[]> {
    return this.sql.exec("SELECT * FROM notifications ORDER BY detected_at DESC LIMIT ?", limit).toArray().map((r) => ({
      key: r.key as string, region: r.region as Region, kind: r.kind as Kind, id: r.id as number, name: r.name as string,
      population: (r.population as string) ?? null, startedAt: r.started_at as number, detectedAt: r.detected_at as number,
      ageAtDetectionMs: r.age_ms as number, priority: r.priority as "critical" | "high", sentTo: r.sent_to as number, failed: r.failed as number,
    }));
  }

  async subscribe(sub: PushSubscriptionJSON, prefs?: Partial<SubscriptionPrefs>): Promise<{ ok: boolean; error?: string }> {
    if (!validSub(sub, this.env.ALLOW_INSECURE_PUSH === "1")) return { ok: false, error: "assinatura inválida" };
    const exists = this.sql.exec("SELECT 1 FROM subscriptions WHERE endpoint = ?", sub.endpoint).toArray().length > 0;
    if (!exists && Number(this.sql.exec("SELECT COUNT(*) AS n FROM subscriptions").one().n) >= MAX_SUBSCRIPTIONS) return { ok: false, error: "limite de dispositivos atingido" };
    const p = JSON.stringify(normalizePrefs(prefs));
    this.sql.exec(
      `INSERT INTO subscriptions (endpoint, p256dh, auth, prefs, created_at) VALUES (?,?,?,?,?)
       ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth, prefs=excluded.prefs`,
      sub.endpoint, sub.keys.p256dh, sub.keys.auth, p, Date.now(),
    );
    await this.ensureRunning();
    return { ok: true };
  }

  async getPrefs(endpoint: string): Promise<SubscriptionPrefs | null> {
    const r = this.sql.exec("SELECT prefs FROM subscriptions WHERE endpoint = ?", endpoint).toArray()[0];
    return r ? parsePrefs(r.prefs as string) : null;
  }

  async unsubscribe(endpoint: string): Promise<{ ok: boolean }> {
    this.sql.exec("DELETE FROM subscriptions WHERE endpoint = ?", endpoint);
    return { ok: true };
  }

  async testPush(endpoint: string): Promise<{ ok: boolean; status?: number; error?: string }> {
    const last = this.testRate.get(endpoint) ?? 0;
    if (Date.now() - last < 10_000) return { ok: false, error: "aguarde 10 s entre testes" };
    this.testRate.set(endpoint, Date.now());
    const r = this.sql.exec("SELECT endpoint, p256dh, auth, prefs FROM subscriptions WHERE endpoint = ?", endpoint).toArray()[0];
    if (!r) return { ok: false, error: "dispositivo não inscrito" };
    const t = DICT[parsePrefs(r.prefs as string).lang ?? "pt"];
    const res = await sendWebPush(
      toSub(r),
      { title: t.testTitle, body: `${t.testBody}\n${t.testSentAt} ${new Date().toISOString().slice(11, 19)} UTC`, tag: "test", url: "/" },
      await this.vapid(),
      { urgency: "high", ttlSeconds: 120 },
    );
    if (res.gone) this.sql.exec("DELETE FROM subscriptions WHERE endpoint = ?", endpoint);
    return { ok: res.ok, status: res.status, error: res.ok ? undefined : res.body };
  }
}

// ---------- helpers ----------
function numOrNull(v: string | null): number | null {
  return v === null ? null : Number(v);
}
function toSub(r: Row): PushSubscriptionJSON {
  return { endpoint: r.endpoint as string, keys: { p256dh: r.p256dh as string, auth: r.auth as string } };
}
function rowToServer(r: Row): TrackedServer {
  return {
    key: r.key as string, region: r.region as Region, kind: r.kind as Kind, id: r.id as number, name: r.name as string,
    startedAt: r.started_at as number, startedAtUncertaintyMs: r.unc_ms as number, population: (r.population as string) ?? null,
    firstSeenAt: r.first_seen_at as number, lastSeenAt: r.last_seen_at as number, ageAtDetectionMs: r.age_at_detection_ms as number, notified: !!r.notified,
  };
}
export function validSub(s: unknown, allowInsecureLocal = false): s is PushSubscriptionJSON {
  const x = s as PushSubscriptionJSON;
  if (!x || typeof x.endpoint !== "string" || !x.keys || typeof x.keys.p256dh !== "string" || typeof x.keys.auth !== "string") return false;
  try {
    const u = new URL(x.endpoint);
    const okProto = u.protocol === "https:" || (allowInsecureLocal && u.hostname === "127.0.0.1");
    return okProto && x.endpoint.length < 1000 && x.keys.p256dh.length < 200 && x.keys.auth.length < 100;
  } catch {
    return false;
  }
}
export function normalizePrefs(p?: Partial<SubscriptionPrefs>): SubscriptionPrefs {
  const regions = (p?.regions ?? DEFAULT_PREFS.regions).filter((r): r is Region => r === "eu" || r === "us");
  const kinds = (p?.kinds ?? DEFAULT_PREFS.kinds).filter((k): k is Kind => k === "first" || k === "veterans");
  return { enabled: p?.enabled ?? true, regions, kinds, lang: isLang(p?.lang) ? p.lang : "pt" };
}
function parsePrefs(s: string): SubscriptionPrefs {
  try {
    return normalizePrefs(JSON.parse(s));
  } catch {
    return DEFAULT_PREFS;
  }
}
export function matches(p: SubscriptionPrefs, region: Region, kind: Kind): boolean {
  return p.enabled && p.regions.includes(region) && p.kinds.includes(kind);
}
