import { useCallback, useEffect, useMemo, useState } from "react";
import { formatAge } from "../shared/detect";
import { KIND_LABEL, REGION_LABEL, serverCode, type Kind, type NotificationRecord, type RadarStatus, type Region, type SubscriptionPrefs, type TrackedServer } from "../shared/types";
import { api } from "./api";
import { currentSubscription, disablePush, enablePush, isIOS, pushSupport, registerSW } from "./push";

const REFRESH_MS = 5000;
const DEFAULT_PREFS: SubscriptionPrefs = { enabled: true, regions: ["eu", "us"], kinds: ["first", "veterans"] };

function useNow(ms = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

function ago(ts: number | null, now: number): string {
  if (!ts) return "—";
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return `há ${s}s`;
  if (s < 3600) return `há ${Math.floor(s / 60)} min`;
  return `há ${Math.floor(s / 3600)} h`;
}

function hhmm(ts: number): string {
  return new Date(ts).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export default function App() {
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
            <p className="sub">Monitor de servidores novos</p>
          </div>
        </div>
        <StatusPill status={status} netError={netError} />
      </header>

      <section className="meta-row">
        <span>Última leitura: <b>{ago(status?.lastSuccessAt ?? null, now)}</b></span>
        <span>Intervalo: <b>{status ? status.pollIntervalMs / 1000 : "—"}s</b></span>
      </section>
      {status?.consecutiveErrors ? <div className="warn">⚠ Fonte com erro ({status.consecutiveErrors}x): {status.lastError}</div> : null}
      {netError && <div className="warn">⚠ Sem conexão com o backend: {netError}</div>}

      <section className="tiles">
        <Tile label="Na fonte agora" value={status?.serversInLastSnapshot ?? "—"} />
        <Tile label="Novos (≤ 5 min)" value={fresh.length} accent={fresh.length > 0} />
        <Tile label="Abertos na última hora" value={lastHour.length} />
        <Tile label="Alertas 24 h" value={detections24h} />
      </section>

      <nav className="tabs">
        <button className={tab === "radar" ? "on" : ""} onClick={() => setTab("radar")}>Radar</button>
        <button className={tab === "history" ? "on" : ""} onClick={() => setTab("history")}>Histórico</button>
        <button className={tab === "settings" ? "on" : ""} onClick={() => setTab("settings")}>Notificações</button>
      </nav>

      {tab === "radar" && (
        <section className="list">
          {lastHour.length === 0 && <div className="empty">Nenhum servidor aberto na última hora. O radar continua varrendo…</div>}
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
                    <span className="age-lbl">{age < 60_000 ? "ACABOU DE NASCER" : age <= 5 * 60_000 ? "NOVO" : "idade"}</span>
                  </div>
                </div>
                <div className="chips">
                  <span className="chip">{REGION_LABEL[s.region]}</span>
                  <span className="chip">{KIND_LABEL[s.kind]}</span>
                  {s.population && <span className="chip">Lotação: {s.population}</span>}
                  <span className="chip dim">detectado {hhmm(s.firstSeenAt)}</span>
                </div>
                <div className="actions">
                  <button className="btn primary" onClick={() => copy(s)}>{copied === k ? "✓ Copiado" : `Copiar ID ${s.id}`}</button>
                  {!isIOS() && <a className="btn" href="steam://rungameid/4262460">Abrir ROB RUN</a>}
                </div>
              </article>
            );
          })}
          <p className="hint">
            Para entrar: no ROB RUN abra a <b>Seleção de Estado</b> (State Selection) e busque o ID. O jogo não oferece link oficial para entrar
            direto num servidor.
          </p>
        </section>
      )}

      {tab === "history" && <History items={history} now={now} />}
      {tab === "settings" && <Settings />}

      <footer className="foot">
        Dados: <a href="https://robrundb.com/servers" target="_blank" rel="noreferrer">ROB RUN Database</a> (lido do jogo a cada ~1 min). Projeto
        não oficial, sem vínculo com a Kefir.
      </footer>
    </div>
  );
}

function StatusPill({ status, netError }: { status: RadarStatus | null; netError: string | null }) {
  const active = !!status?.active && !netError;
  return (
    <div className={`pill ${active ? "ok" : "bad"}`}>
      <span className="dot" />
      {active ? "ATIVO" : "INATIVO"}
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
  if (!items.length) return <section className="list"><div className="empty">Nenhuma notificação enviada ainda.</div></section>;
  return (
    <section className="list">
      {items.map((h) => (
        <div key={`${h.key}-${h.detectedAt}`} className={`hist ${h.priority === "critical" ? "crit" : ""}`}>
          <div className="hist-main">
            <b>{serverCode(h)}</b> · {h.name}
            <div className="hist-sub">
              {REGION_LABEL[h.region]} · {KIND_LABEL[h.kind]} · idade na detecção {formatAge(h.ageAtDetectionMs)}
            </div>
          </div>
          <div className="hist-side">
            <div>{hhmm(h.detectedAt)}</div>
            <div className="hist-sub">{ago(h.detectedAt, now)} · {h.sentTo}✓{h.failed ? ` ${h.failed}✗` : ""}</div>
          </div>
        </div>
      ))}
    </section>
  );
}

function Settings() {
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
      setMsg(`Erro: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const save = (p: SubscriptionPrefs) =>
    run(async () => {
      setPrefs(p);
      if (sub) await api.subscribe(sub.toJSON() as PushSubscriptionJSON, p);
    });

  const toggle = <T extends Region | Kind>(arr: T[], v: T) => (arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v]);

  if (support === "needs-install")
    return (
      <section className="panel">
        <h2>Instale o app primeiro</h2>
        <ol className="steps">
          <li>No Safari, toque em <b>Compartilhar</b> (quadrado com seta).</li>
          <li>Escolha <b>Adicionar à Tela de Início</b>.</li>
          <li>Abra o <b>RR Radar</b> pelo ícone e volte a esta aba.</li>
        </ol>
        <p className="hint">O iOS (16.4 ou mais novo) só permite notificações push para sites instalados na Tela de Início.</p>
      </section>
    );
  if (support === "unsupported") return <section className="panel"><p>Este navegador não suporta notificações push.</p></section>;

  return (
    <section className="panel">
      <div className="row">
        <div>
          <h2>Notificações neste aparelho</h2>
          <p className="hint">{sub ? (prefs.enabled ? "Ligadas" : "Pausadas") : "Desligadas"}</p>
        </div>
        {!sub ? (
          <button className="btn primary" disabled={busy} onClick={() => run(async () => setSub(await enablePush(prefs)))}>Ativar</button>
        ) : (
          <label className="switch">
            <input type="checkbox" checked={prefs.enabled} disabled={busy} onChange={(e) => save({ ...prefs, enabled: e.target.checked })} />
            <span />
          </label>
        )}
      </div>

      {sub && (
        <>
          <h3>Regiões</h3>
          <div className="chips">
            {(["eu", "us"] as Region[]).map((r) => (
              <button key={r} className={`chip toggle ${prefs.regions.includes(r) ? "on" : ""}`} onClick={() => save({ ...prefs, regions: toggle(prefs.regions, r) })}>
                {REGION_LABEL[r]}
              </button>
            ))}
          </div>
          <h3>Tipo de servidor</h3>
          <div className="chips">
            {(["first", "veterans"] as Kind[]).map((k) => (
              <button key={k} className={`chip toggle ${prefs.kinds.includes(k) ? "on" : ""}`} onClick={() => save({ ...prefs, kinds: toggle(prefs.kinds, k) })}>
                {KIND_LABEL[k]}
              </button>
            ))}
          </div>
          <div className="actions">
            <button className="btn" disabled={busy} onClick={() => run(async () => { const r = await api.test(sub.endpoint); setMsg(r.ok ? "Teste enviado — deve chegar em segundos." : `Falhou (${r.status})`); })}>
              Enviar notificação de teste
            </button>
            <button className="btn danger" disabled={busy} onClick={() => run(async () => { await disablePush(); setSub(null); })}>
              Remover este aparelho
            </button>
          </div>
        </>
      )}
      {msg && <p className="hint">{msg}</p>}
      <p className="hint">
        Alerta quando um servidor com até 5 min de vida aparece. Menos de 1 min = alerta prioritário. Dica: em Ajustes → Notificações → RR Radar, ative
        “Na Tela Bloqueada” e “Banners”, e permita o app no Modo Foco que você usa ao jogar.
      </p>
    </section>
  );
}
