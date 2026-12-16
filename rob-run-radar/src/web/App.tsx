import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { formatAge } from "../shared/detect";
import { CREATOR, DICT, detectLang, isLang, LANGS, type Lang } from "../shared/i18n";
import { serverCode, type Kind, type NotificationRecord, type RadarStatus, type Region, type SubscriptionPrefs, type TrackedServer } from "../shared/types";
import { api } from "./api";
import { currentSubscription, disablePush, enablePush, isIOS, pushSupport, registerSW } from "./push";

const REFRESH_MS = 5000;
const LANG_KEY = "rr-radar-lang";
const FILTER_KEY = "rr-radar-filter";
const ALL_REGIONS: Region[] = ["eu", "us"];
const ALL_KINDS: Kind[] = ["first", "veterans"];

interface Filter {
  regions: Region[];
  kinds: Kind[];
}

function loadFilter(): Filter | null {
  try {
    const f = JSON.parse(localStorage.getItem(FILTER_KEY) ?? "null");
    if (!f) return null;
    const regions = ALL_REGIONS.filter((r) => f.regions?.includes(r));
    const kinds = ALL_KINDS.filter((k) => f.kinds?.includes(k));
    return regions.length && kinds.length ? { regions, kinds } : null;
  } catch {
    return null;
  }
}

function sameSet<T>(a: T[], b: T[]) {
  return a.length === b.length && a.every((x) => b.includes(x));
}

/** Caminho do JS principal da versão carregada e da versão publicada agora. */
function currentBundle(): string | null {
  const el = document.querySelector<HTMLScriptElement>('script[type="module"][src]');
  return el ? new URL(el.src).pathname : null;
}
async function latestBundle(): Promise<string | null> {
  const html = await (await fetch("/", { cache: "no-store" })).text();
  return /<script[^>]+type="module"[^>]+src="([^"]+)"/.exec(html)?.[1] ?? null;
}

const LangCtx = createContext<{ lang: Lang; setLang: (l: Lang) => void }>({ lang: "pt", setLang: () => undefined });
const useT = () => DICT[useContext(LangCtx).lang];

function initialLang(): Lang {
  const saved = localStorage.getItem(LANG_KEY);
  return isLang(saved) ? saved : detectLang(navigator.language);
}

function useNow(ms = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

function ago(ts: number | null, now: number, t: (typeof DICT)[Lang]): string {
  if (!ts) return "—";
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return t.ago(`${s}s`);
  if (s < 3600) return t.ago(`${Math.floor(s / 60)} min`);
  return t.ago(`${Math.floor(s / 3600)} h`);
}

const LOCALE: Record<Lang, string> = { pt: "pt-BR", en: "en-US", es: "es-ES" };
function hhmm(ts: number, lang: Lang): string {
  return new Date(ts).toLocaleTimeString(LOCALE[lang], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export default function App() {
  const [lang, setLangState] = useState<Lang>(initialLang);
  const setLang = (l: Lang) => {
    localStorage.setItem(LANG_KEY, l);
    document.documentElement.lang = LOCALE[l];
    setLangState(l);
  };
  useEffect(() => {
    document.documentElement.lang = LOCALE[lang];
  }, [lang]);
  return (
    <LangCtx.Provider value={{ lang, setLang }}>
      <Dashboard />
    </LangCtx.Provider>
  );
}

function LangSelect() {
  const { lang, setLang } = useContext(LangCtx);
  const t = useT();
  return (
    <label className="lang">
      <span aria-hidden>🌐</span>
      <select aria-label={t.language} value={lang} onChange={(e) => isLang(e.target.value) && setLang(e.target.value)}>
        {LANGS.map((l) => (
          <option key={l.code} value={l.code}>{l.label}</option>
        ))}
      </select>
    </label>
  );
}

function Dashboard() {
  const t = useT();
  const { lang } = useContext(LangCtx);
  const now = useNow();
  const [status, setStatus] = useState<RadarStatus | null>(null);
  const [servers, setServers] = useState<TrackedServer[]>([]);
  const [history, setHistory] = useState<NotificationRecord[]>([]);
  const [netError, setNetError] = useState<string | null>(null);
  const [tab, setTab] = useState<"radar" | "history" | "settings">("radar");
  const [copied, setCopied] = useState<string | null>(null);
  const highlight = useMemo(() => new URLSearchParams(location.search).get("server"), []);

  // ----- filtro (fonte da verdade: este aparelho) -----
  const [filter, setFilterState] = useState<Filter>(() => loadFilter() ?? { regions: ALL_REGIONS, kinds: ALL_KINDS });
  // ----- push deste aparelho -----
  const push = usePushSync(filter, lang);

  const setFilter = (f: Filter) => {
    if (!f.regions.length || !f.kinds.length) return; // pelo menos 1 de cada
    localStorage.setItem(FILTER_KEY, JSON.stringify(f));
    setFilterState(f);
  };
  // se o servidor tinha um filtro e este aparelho ainda não, adota o do servidor (uma vez)
  useEffect(() => {
    if (push.serverFilter && !loadFilter()) setFilter(push.serverFilter);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [push.serverFilter]);

  // ----- botão Atualizar -----
  const [refreshState, setRefreshState] = useState<"idle" | "busy" | "done" | "reload">("idle");
  const checkVersion = useCallback(async () => {
    const cur = currentBundle();
    const latest = await latestBundle().catch(() => null);
    if (cur && latest && cur !== latest) {
      setRefreshState("reload");
      const reg = await navigator.serviceWorker?.getRegistration("/");
      await reg?.update().catch(() => undefined);
      setTimeout(() => location.reload(), 600);
      return true;
    }
    return false;
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [st, sv, hi] = await Promise.all([api.status(), api.servers(60), api.history()]);
      setStatus(st);
      setServers(sv);
      setHistory(hi);
      setNetError(null);
    } catch (e) {
      setNetError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    refresh();
    const t = setInterval(() => document.visibilityState === "visible" && refresh(), REFRESH_MS);
    const onVis = () => {
      if (document.visibilityState !== "visible") return;
      refresh();
      checkVersion(); // ao voltar para o app, pega a versão nova se houver
    };
    document.addEventListener("visibilitychange", onVis);
    const onMsg = (e: MessageEvent) => e.data?.type === "push" && refresh();
    navigator.serviceWorker?.addEventListener("message", onMsg);
    registerSW().catch(() => undefined);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVis);
      navigator.serviceWorker?.removeEventListener("message", onMsg);
    };
  }, [refresh, checkVersion]);

  const manualRefresh = async () => {
    setRefreshState("busy");
    const reloading = await checkVersion();
    if (reloading) return;
    await refresh();
    setRefreshState("done");
    setTimeout(() => setRefreshState("idle"), 1500);
  };

  const copy = async (s: { region: Region; id: number }) => {
    const text = String(s.id);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    setCopied(`${s.region}-${s.id}`);
    setTimeout(() => setCopied(null), 1500);
  };

  const pass = (x: { region: Region; kind: Kind }) => filter.regions.includes(x.region) && filter.kinds.includes(x.kind);
  const lastHour = servers.filter(pass);
  const fresh = lastHour.filter((s) => now - s.startedAt <= 5 * 60_000);
  const shownHistory = history.filter(pass);
  const detections24h = shownHistory.filter((h) => now - h.detectedAt < 86400_000).length;

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <div className="radar-icon" aria-hidden>
            <span className="sweep" />
          </div>
          <div>
            <h1>ROB RUN RADAR</h1>
            <p className="sub">{t.subtitle}</p>
          </div>
        </div>
        <div className="top-right">
          <StatusPill status={status} netError={netError} />
          <LangSelect />
        </div>
      </header>

      <section className="meta-row">
        <span>{t.lastRead}: <b>{ago(status?.lastSuccessAt ?? null, now, t)}</b></span>
        <span>{t.interval}: <b>{status ? status.pollIntervalMs / 1000 : "—"}s</b></span>
        <button className={`refresh ${refreshState}`} onClick={manualRefresh} disabled={refreshState === "busy" || refreshState === "reload"}>
          <span className="refresh-icon" aria-hidden>↻</span>
          {refreshState === "busy" ? t.refreshing : refreshState === "done" ? t.refreshed : refreshState === "reload" ? t.newVersion : t.refresh}
        </button>
      </section>
      {status?.consecutiveErrors ? <div className="warn">⚠ {t.sourceError} ({status.consecutiveErrors}x): {status.lastError}</div> : null}
      {netError && <div className="warn">⚠ {t.noBackend}: {netError}</div>}

      <section className="tiles">
        <Tile label={t.tileSource} value={status?.serversInLastSnapshot ?? "—"} />
        <Tile label={t.tileNew} value={fresh.length} accent={fresh.length > 0} />
        <Tile label={t.tileHour} value={lastHour.length} />
        <Tile label={t.tileAlerts} value={detections24h} />
      </section>

      <nav className="tabs">
        <button className={tab === "radar" ? "on" : ""} onClick={() => setTab("radar")}>{t.tabRadar}</button>
        <button className={tab === "history" ? "on" : ""} onClick={() => setTab("history")}>{t.tabHistory}</button>
        <button className={tab === "settings" ? "on" : ""} onClick={() => setTab("settings")}>{t.tabNotif}</button>
      </nav>

      {tab !== "settings" && <FilterBar filter={filter} setFilter={setFilter} />}

      {tab === "radar" && (
        <section className="list">
          {lastHour.length === 0 && <div className="empty">{t.emptyRadar}</div>}
          {lastHour.map((s) => {
            const age = now - s.startedAt;
            const cls = age < 60_000 ? "card hot" : age <= 5 * 60_000 ? "card new" : "card";
            const k = `${s.region}-${s.id}`;
            return (
              <article key={s.key} className={`${cls} ${highlight === k ? "focus" : ""}`}>
                <div className="card-head">
                  <div>
                    <div className="code">{serverCode(s)}</div>
                    <div className="name">{s.name}</div>
                  </div>
                  <div className="age">
                    <span className="age-val">{formatAge(age)}</span>
                    <span className="age-lbl">{age < 60_000 ? t.justBorn : age <= 5 * 60_000 ? t.isNew : t.age}</span>
                  </div>
                </div>
                <div className="chips">
                  <span className="chip">{t.region[s.region]}</span>
                  <span className="chip">{t.kind[s.kind]}</span>
                  {s.population && <span className="chip">{t.population}: {s.population}</span>}
                  <span className="chip dim">{t.detectedAt} {hhmm(s.firstSeenAt, lang)}</span>
                </div>
                <div className="actions">
                  <button className="btn primary" onClick={() => copy(s)}>{copied === k ? t.copied : `${t.copyId} ${s.id}`}</button>
                  {!isIOS() && <a className="btn" href="steam://rungameid/4262460">{t.openGame}</a>}
                </div>
              </article>
            );
          })}
          <p className="hint">{t.howToJoin}</p>
        </section>
      )}

      {tab === "history" && <History items={shownHistory} now={now} />}
      {tab === "settings" && <Settings push={push} filter={filter} setFilter={setFilter} />}

      <footer className="foot">
        {t.footerData}: <a href="https://robrundb.com/servers" target="_blank" rel="noreferrer">ROB RUN Database</a> {t.footerRest}
      </footer>
      <div className="creator">
        {t.createdBy} <b>{CREATOR}</b>
      </div>
    </div>
  );
}

function StatusPill({ status, netError }: { status: RadarStatus | null; netError: string | null }) {
  const t = useT();
  const active = !!status?.active && !netError;
  return (
    <div className={`pill ${active ? "ok" : "bad"}`}>
      <span className="dot" />
      {active ? t.active : t.inactive}
    </div>
  );
}

function Tile({ label, value, accent }: { label: string; value: number | string; accent?: boolean }) {
  return (
    <div className={`tile ${accent ? "accent" : ""}`}>
      <div className="tile-val">{value}</div>
      <div className="tile-lbl">{label}</div>
    </div>
  );
}

function History({ items, now }: { items: NotificationRecord[]; now: number }) {
  const t = useT();
  const { lang } = useContext(LangCtx);
  if (!items.length) return <section className="list"><div className="empty">{t.emptyHistory}</div></section>;
  return (
    <section className="list">
      {items.map((h) => (
        <div key={`${h.key}-${h.detectedAt}`} className={`hist ${h.priority === "critical" ? "crit" : ""}`}>
          <div className="hist-main">
            <b>{serverCode(h)}</b> · {h.name}
            <div className="hist-sub">
              {t.region[h.region]} · {t.kind[h.kind]} · {t.ageAtDetection} {formatAge(h.ageAtDetectionMs)}
            </div>
          </div>
          <div className="hist-side">
            <div>{hhmm(h.detectedAt, lang)}</div>
            <div className="hist-sub">{ago(h.detectedAt, now, t)} · {h.sentTo}✓{h.failed ? ` ${h.failed}✗` : ""}</div>
          </div>
        </div>
      ))}
    </section>
  );
}

function FilterBar({ filter, setFilter, compact = true }: { filter: Filter; setFilter: (f: Filter) => void; compact?: boolean }) {
  const t = useT();
  const toggle = <T,>(arr: T[], v: T) => (arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v]);
  return (
    <section className={`filter ${compact ? "compact" : ""}`}>
      <div className="chips">
        {ALL_REGIONS.map((r) => (
          <button key={r} className={`chip toggle ${filter.regions.includes(r) ? "on" : ""}`} aria-pressed={filter.regions.includes(r)}
            onClick={() => setFilter({ ...filter, regions: ALL_REGIONS.filter((x) => toggle(filter.regions, r).includes(x)) })}>
            {t.region[r]}
          </button>
        ))}
        {ALL_KINDS.map((k) => (
          <button key={k} className={`chip toggle ${filter.kinds.includes(k) ? "on" : ""}`} aria-pressed={filter.kinds.includes(k)}
            onClick={() => setFilter({ ...filter, kinds: ALL_KINDS.filter((x) => toggle(filter.kinds, k).includes(x)) })}>
            {t.kind[k]}
          </button>
        ))}
      </div>
    </section>
  );
}

interface PushState {
  support: ReturnType<typeof pushSupport>;
  sub: PushSubscription | null;
  enabled: boolean;
  /** true depois de ler as preferências que o servidor tem deste aparelho */
  loaded: boolean;
  serverFilter: Filter | null;
  syncing: boolean;
  setSub: (s: PushSubscription | null) => void;
  setEnabled: (v: boolean) => Promise<void>;
}

/**
 * Mantém as preferências de push no servidor iguais às deste aparelho.
 * Correção do bug "a Europa volta sozinha": nada é enviado ao servidor antes de
 * ler o que ele já tem (loaded), e o filtro local é a fonte da verdade.
 */
function usePushSync(filter: Filter, lang: Lang): PushState {
  const support = pushSupport();
  const [sub, setSub] = useState<PushSubscription | null>(null);
  const [enabled, setEnabledState] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [serverFilter, setServerFilter] = useState<Filter | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [server, setServer] = useState<SubscriptionPrefs | null>(null);

  useEffect(() => {
    if (support !== "ok") return;
    registerSW()
      .then(() => currentSubscription())
      .then(async (s) => {
        if (!s) return setLoaded(true);
        const r = await api.prefs(s.endpoint).catch(() => null);
        if (r?.prefs) {
          setSub(s);
          setServer(r.prefs);
          setEnabledState(r.prefs.enabled);
          setServerFilter({ regions: r.prefs.regions, kinds: r.prefs.kinds });
        }
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, [support]);

  const desired = (en = enabled): SubscriptionPrefs => ({ enabled: en, regions: filter.regions, kinds: filter.kinds, lang });

  // envia ao servidor só quando algo realmente difere do que ele tem
  useEffect(() => {
    if (!loaded || !sub || !server) return;
    // aparelho sem filtro salvo: o servidor manda até o filtro dele ser adotado (evita regravar o padrão "tudo")
    if (!loadFilter() && sameSet(server.regions, filter.regions) === false) return;
    if (!loadFilter() && sameSet(server.kinds, filter.kinds) === false) return;
    const d = desired();
    if (server.enabled === d.enabled && server.lang === d.lang && sameSet(server.regions, d.regions) && sameSet(server.kinds, d.kinds)) return;
    setSyncing(true);
    api
      .subscribe(sub.toJSON() as PushSubscriptionJSON, d)
      .then(() => setServer(d))
      .catch(() => undefined)
      .finally(() => setSyncing(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, sub, server, filter, lang, enabled]);

  return {
    support,
    sub,
    enabled,
    loaded,
    serverFilter,
    syncing,
    setSub: (s) => {
      setSub(s);
      setServer(s ? desired(true) : null);
      setEnabledState(true);
    },
    setEnabled: async (v) => setEnabledState(v),
  };
}

function Settings({ push, filter, setFilter }: { push: PushState; filter: Filter; setFilter: (f: Filter) => void }) {
  const t = useT();
  const { lang } = useContext(LangCtx);
  const { support, sub } = push;
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
    } catch (e) {
      setMsg(`${t.error}: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  if (support === "needs-install")
    return (
      <section className="panel">
        <h2>{t.installTitle}</h2>
        <ol className="steps">
          <li>{t.install1}</li>
          <li>{t.install2}</li>
          <li>{t.install3}</li>
        </ol>
        <p className="hint">{t.installHint}</p>
      </section>
    );
  if (support === "unsupported") return <section className="panel"><p>{t.unsupported}</p></section>;

  return (
    <section className="panel">
      <div className="row">
        <div>
          <h2>{t.notifThisDevice}</h2>
          <p className="hint">{sub ? (push.enabled ? t.on : t.paused) : t.off}{push.syncing ? ` · ${t.syncing}` : ""}</p>
        </div>
        {!sub ? (
          <button className="btn primary" disabled={busy || !push.loaded}
            onClick={() => run(async () => push.setSub(await enablePush({ enabled: true, regions: filter.regions, kinds: filter.kinds, lang }, t.permissionDenied)))}>
            {t.enable}
          </button>
        ) : (
          <label className="switch">
            <input type="checkbox" checked={push.enabled} disabled={busy} onChange={(e) => push.setEnabled(e.target.checked)} />
            <span />
          </label>
        )}
      </div>

      <h3>{t.filterTitle}</h3>
      <FilterBar filter={filter} setFilter={setFilter} compact={false} />
      <p className="hint">{t.filterHint}</p>

      {sub && (
        <div className="actions">
          <button className="btn" disabled={busy} onClick={() => run(async () => { const r = await api.test(sub.endpoint); setMsg(r.ok ? t.testSent : `${t.failed} (${r.status})`); })}>
            {t.sendTest}
          </button>
          <button className="btn danger" disabled={busy} onClick={() => run(async () => { await disablePush(); push.setSub(null); })}>
            {t.removeDevice}
          </button>
        </div>
      )}
      {msg && <p className="hint">{msg}</p>}
      <p className="hint">{t.notifHint}</p>
    </section>
  );
}
