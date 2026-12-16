import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { formatAge } from "../shared/detect";
import { CREATOR, DICT, detectLang, isLang, LANGS, type Lang } from "../shared/i18n";
import { serverCode, type Kind, type NotificationRecord, type RadarStatus, type Region, type SubscriptionPrefs, type TrackedServer } from "../shared/types";
import { api } from "./api";
import { currentSubscription, disablePush, enablePush, isIOS, pushSupport, registerSW } from "./push";

const REFRESH_MS = 5000;
const DEFAULT_PREFS: SubscriptionPrefs = { enabled: true, regions: ["eu", "us"], kinds: ["first", "veterans"] };
const LANG_KEY = "rr-radar-lang";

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
    const onVis = () => document.visibilityState === "visible" && refresh();
    document.addEventListener("visibilitychange", onVis);
    const onMsg = (e: MessageEvent) => e.data?.type === "push" && refresh();
    navigator.serviceWorker?.addEventListener("message", onMsg);
    registerSW().catch(() => undefined);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVis);
      navigator.serviceWorker?.removeEventListener("message", onMsg);
    };
  }, [refresh]);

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

  const fresh = servers.filter((s) => now - s.startedAt <= 5 * 60_000);
  const lastHour = servers;
  const detections24h = history.filter((h) => now - h.detectedAt < 86400_000).length;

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

      {tab === "history" && <History items={history} now={now} />}
      {tab === "settings" && <Settings />}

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

function Settings() {
  const t = useT();
  const { lang } = useContext(LangCtx);
  const support = pushSupport();
  const [sub, setSub] = useState<PushSubscription | null>(null);
  const [prefs, setPrefs] = useState<SubscriptionPrefs>(DEFAULT_PREFS);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    if (support !== "ok") return;
    currentSubscription().then(async (s) => {
      setSub(s);
      if (s) {
        const r = await api.prefs(s.endpoint).catch(() => null);
        if (r?.prefs) setPrefs(r.prefs);
        else if (r && !r.prefs) setSub(null); // servidor não conhece mais este aparelho
      }
    });
  }, [support]);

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

  const save = (p: SubscriptionPrefs) =>
    run(async () => {
      setPrefs(p);
      if (sub) await api.subscribe(sub.toJSON() as PushSubscriptionJSON, p);
    });

  // o idioma das notificações acompanha o idioma escolhido no app
  useEffect(() => {
    if (sub && prefs.lang !== lang) save({ ...prefs, lang });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lang, sub]);

  const toggle = <T extends Region | Kind>(arr: T[], v: T) => (arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v]);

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
          <p className="hint">{sub ? (prefs.enabled ? t.on : t.paused) : t.off}</p>
        </div>
        {!sub ? (
          <button className="btn primary" disabled={busy} onClick={() => run(async () => setSub(await enablePush({ ...prefs, lang }, t.permissionDenied)))}>{t.enable}</button>
        ) : (
          <label className="switch">
            <input type="checkbox" checked={prefs.enabled} disabled={busy} onChange={(e) => save({ ...prefs, enabled: e.target.checked })} />
            <span />
          </label>
        )}
      </div>

      {sub && (
        <>
          <h3>{t.regions}</h3>
          <div className="chips">
            {(["eu", "us"] as Region[]).map((r) => (
              <button key={r} className={`chip toggle ${prefs.regions.includes(r) ? "on" : ""}`} onClick={() => save({ ...prefs, regions: toggle(prefs.regions, r) })}>
                {t.region[r]}
              </button>
            ))}
          </div>
          <h3>{t.serverType}</h3>
          <div className="chips">
            {(["first", "veterans"] as Kind[]).map((k) => (
              <button key={k} className={`chip toggle ${prefs.kinds.includes(k) ? "on" : ""}`} onClick={() => save({ ...prefs, kinds: toggle(prefs.kinds, k) })}>
                {t.kind[k]}
              </button>
            ))}
          </div>
          <div className="actions">
            <button className="btn" disabled={busy} onClick={() => run(async () => { const r = await api.test(sub.endpoint); setMsg(r.ok ? t.testSent : `${t.failed} (${r.status})`); })}>
              {t.sendTest}
            </button>
            <button className="btn danger" disabled={busy} onClick={() => run(async () => { await disablePush(); setSub(null); })}>
              {t.removeDevice}
            </button>
          </div>
        </>
      )}
      {msg && <p className="hint">{msg}</p>}
      <p className="hint">{t.notifHint}</p>
    </section>
  );
}
