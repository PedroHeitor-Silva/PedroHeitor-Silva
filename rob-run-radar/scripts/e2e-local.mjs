/**
 * Teste ponta a ponta LOCAL do backend real (Worker + Durable Object + SQLite + Web Push),
 * rodando no workerd via `wrangler dev`. Substitui apenas as duas pontas externas:
 *   - a fonte (robrundb) → servidor falso que gera o mesmo Markdown, com horários "agora";
 *   - o serviço de push (Apple) → servidor falso que DESCRIPTOGRAFA a mensagem com as chaves
 *     de um "navegador" falso, provando que o iPhone conseguiria ler o conteúdo.
 *
 * Uso: npm run build && node scripts/e2e-local.mjs
 */
import { spawn } from "node:child_process";
import { createECDH, randomBytes } from "node:crypto";
import { writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";

const ece = createRequire(import.meta.url)("http_ece");
const MOCK_PORT = 9911;
const WORKER = "http://127.0.0.1:8788";
const b64u = (b) => Buffer.from(b).toString("base64url");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (cond, msg) => {
  console.log(`${cond ? "✅" : "❌"} ${msg}`);
  if (!cond) failures++;
};

// ---------- fonte falsa ----------
function fmtWipe(ts) {
  const d = new Date(ts);
  let h = d.getUTCHours();
  const ap = h >= 12 ? "PM" : "AM";
  h = h % 12 || 12;
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${h}:${String(d.getUTCMinutes()).padStart(2, "0")} ${ap}`;
}
function fmtOpen(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}
const lists = [
  { region: "EU", servers: [] },
  { region: "EU", servers: [] },
  { region: "US", servers: [] },
  { region: "US", servers: [] },
];
// servidores antigos (não devem notificar no primeiro boot)
let nid = 1000;
for (const l of lists) for (let i = 0; i < 5; i++) l.servers.push({ id: nid++, name: `Old Town ${nid}`, startedAt: Date.now() - (2 + i) * 3600_000, pop: "Medium" });

function sourceMarkdown() {
  const now = Date.now();
  let md = "---\ntitle: test\n---\n\n# Server list\n\n";
  for (const l of lists) {
    md += "Newest\n\nNameOpen forWipesPopulation\n\n";
    for (const s of [...l.servers].sort((a, b) => b.startedAt - a.startedAt)) {
      const isNew = now - s.startedAt < 3600_000 ? "New" : "";
      const w = fmtWipe(s.startedAt + 7 * 86400_000);
      const o = fmtOpen(now - s.startedAt);
      md += `${s.name}${isNew}${l.region} ${s.id}${s.pop}\n\n${o}${w}${s.pop}**${o}**wipes ${w}\n\n`;
    }
    md += "Show 0 more\n\n## Closed in the last 3 days\n\n0\n";
  }
  return md;
}
let sourceStatus = 200;
let sourceHits = 0;

// ---------- serviço de push falso ----------
const ua = createECDH("prime256v1");
ua.generateKeys();
const authSecret = randomBytes(16);
const pushes = [];

const mock = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    if (req.url === "/source") {
      sourceHits++;
      if (sourceStatus !== 200) {
        res.writeHead(sourceStatus).end("boom");
        return;
      }
      res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" }).end(sourceMarkdown());
      return;
    }
    if (req.url?.startsWith("/push/")) {
      const body = Buffer.concat(chunks);
      let payload = null;
      try {
        payload = JSON.parse(ece.decrypt(body, { version: "aes128gcm", privateKey: ua, authSecret }).toString("utf8"));
      } catch (e) {
        payload = { decryptError: String(e) };
      }
      pushes.push({ at: Date.now(), headers: req.headers, payload });
      res.writeHead(201).end();
      return;
    }
    res.writeHead(404).end();
  });
});
await new Promise((r) => mock.listen(MOCK_PORT, "127.0.0.1", r));

// ---------- sobe o worker real ----------
writeFileSync(
  ".dev.vars",
  [`SOURCE_URL=http://127.0.0.1:${MOCK_PORT}/source`, "ALLOW_INSECURE_PUSH=1", "POLL_INTERVAL_SECONDS=15"].join("\n"),
);
rmSync(".wrangler/state", { recursive: true, force: true });
const wr = spawn("npx", ["wrangler", "dev", "--port", "8788", "--ip", "127.0.0.1", "--local"], { stdio: ["ignore", "pipe", "pipe"], detached: true, env: { ...process.env, NO_PROXY: "127.0.0.1,localhost", WRANGLER_SEND_METRICS: "false" } });
let wrLog = "";
wr.stdout.on("data", (d) => (wrLog += d));
wr.stderr.on("data", (d) => (wrLog += d));
const cleanup = () => {
  try {
    process.kill(-wr.pid, "SIGTERM"); // mata o grupo (npx → wrangler → workerd)
  } catch {}
  mock.close();
  rmSync(".dev.vars", { force: true });
};

try {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${WORKER}/api/status`);
      if (r.ok) break;
    } catch {}
    await sleep(1000);
  }
  const st0 = await (await fetch(`${WORKER}/api/status`)).json();
  check(st0.pollIntervalMs === 15000, `worker no ar (intervalo ${st0.pollIntervalMs} ms)`);

  // PWA servida pelo mesmo worker
  const html = await (await fetch(`${WORKER}/`)).text();
  check(html.includes("ROB RUN Radar"), "PWA (index.html) servida pelo worker");
  const sw = await fetch(`${WORKER}/sw.js`);
  check(sw.ok, "service worker /sw.js servido");

  // inscreve o "iPhone" falso
  const sub = { endpoint: `http://127.0.0.1:${MOCK_PORT}/push/device1`, keys: { p256dh: b64u(ua.getPublicKey()), auth: b64u(authSecret) } };
  const sr = await fetch(`${WORKER}/api/subscriptions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ subscription: sub, prefs: { enabled: true, regions: ["eu", "us"], kinds: ["first", "veterans"] } }) });
  check(sr.ok, "inscrição de push aceita");
  const vk1 = (await (await fetch(`${WORKER}/api/vapid`)).json()).publicKey;
  const vk2 = (await (await fetch(`${WORKER}/api/vapid`)).json()).publicKey;
  check(typeof vk1 === "string" && vk1.length === 87 && vk1 === vk2, "chave VAPID gerada automaticamente e estável");

  // espera a primeira leitura (baseline)
  for (let i = 0; i < 30 && sourceHits === 0; i++) await sleep(1000);
  await sleep(1500);
  const st1 = await (await fetch(`${WORKER}/api/status`)).json();
  check(st1.active && st1.serversInLastSnapshot === 20, `primeira leitura ok (${st1.serversInLastSnapshot} servidores, ativo=${st1.active})`);
  check(pushes.length === 0, "nenhum alerta falso para servidores antigos no primeiro boot");

  // teste manual de notificação
  const tr = await (await fetch(`${WORKER}/api/subscriptions/test`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ endpoint: sub.endpoint }) })).json();
  check(tr.ok && pushes.at(-1)?.payload?.title?.includes("Teste"), "notificação de teste entregue e descriptografada");
  const baselinePushes = pushes.length;

  // NASCE um servidor novo
  const bornAt = Date.now() - 20_000; // abriu há 20 s
  lists[0].servers.push({ id: 4242, name: "Coastal Test", startedAt: bornAt, pop: "Low" });
  const addedAt = Date.now();
  // e também um "antigo" que só agora apareceu (> 5 min) — não deve notificar
  lists[2].servers.push({ id: 5555, name: "Late Listed", startedAt: Date.now() - 9 * 60_000, pop: "Large" });

  for (let i = 0; i < 40 && pushes.length === baselinePushes; i++) await sleep(500);
  const p = pushes[baselinePushes];
  check(!!p, "push recebido após o servidor nascer");
  if (p) {
    const lat = (p.at - addedAt) / 1000;
    check(lat <= 16, `latência radar → push: ${lat.toFixed(1)} s (intervalo de varredura 15 s)`);
    check(p.payload.title === "🚨 NOVO SERVIDOR (< 1 MIN)!", `título prioritário: "${p.payload.title}"`);
    // idade real ≈ 20–35 s; a fonte dá a abertura com resolução de 1 min (±30 s)
    check(/Servidor: EU 4242 · Coastal Test/.test(p.payload.body) && /Idade: (00:[0-5]\d|01:[0-2]\d)/.test(p.payload.body), `corpo: ${JSON.stringify(p.payload.body)}`);
    check(p.headers.urgency === "high" && p.headers["content-encoding"] === "aes128gcm" && p.headers.authorization?.endsWith(`k=${vk1}`), "cabeçalhos Web Push (Urgency high, aes128gcm, VAPID)");
  }

  // espera mais 2 ciclos: não pode duplicar
  await sleep(32_000);
  const forNew = pushes.filter((x) => x.payload?.server?.id === 4242).length;
  check(forNew === 1, `sem duplicata após 2 ciclos extras (alertas para EU 4242: ${forNew})`);
  check(!pushes.some((x) => x.payload?.server?.id === 5555), "servidor listado tarde (9 min) não gerou alerta");

  const servers = await (await fetch(`${WORKER}/api/servers?maxAgeMin=60`)).json();
  check(servers[0]?.id === 4242 && servers.length === 2, `API /servers lista os recém-criados (${servers.map((s) => s.id).join(", ")})`);
  const hist = await (await fetch(`${WORKER}/api/notifications`)).json();
  check(hist.length === 1 && hist[0].id === 4242 && hist[0].sentTo === 1, "histórico com 1 notificação, entregue a 1 aparelho");

  // filtro: desliga a Europa → servidor novo EU não notifica; US sim
  await fetch(`${WORKER}/api/subscriptions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ subscription: sub, prefs: { enabled: true, regions: ["us"], kinds: ["first", "veterans"] } }) });
  const before = pushes.length;
  lists[0].servers.push({ id: 4343, name: "EU Filtered", startedAt: Date.now() - 10_000, pop: "Low" });
  lists[2].servers.push({ id: 6464, name: "US Allowed", startedAt: Date.now() - 10_000, pop: "Low" });
  await sleep(17_000);
  const got = pushes.slice(before).map((x) => x.payload?.server?.id);
  check(got.length === 1 && got[0] === 6464, `filtro de região respeitado (alertas: ${got.join(", ")})`);

  // falha da fonte → erro + backoff, depois recupera
  sourceStatus = 503;
  await sleep(17_000);
  const st2 = await (await fetch(`${WORKER}/api/status`)).json();
  check(st2.consecutiveErrors >= 1 && /503/.test(st2.lastError ?? ""), `erro da fonte registrado (${st2.consecutiveErrors}x: ${st2.lastError})`);
  sourceStatus = 200;
  for (let i = 0; i < 70; i++) {
    const s = await (await fetch(`${WORKER}/api/status`)).json();
    if (s.consecutiveErrors === 0) break;
    await sleep(1000);
  }
  const st3 = await (await fetch(`${WORKER}/api/status`)).json();
  check(st3.consecutiveErrors === 0 && st3.active, "reconexão automática após a fonte voltar");

  console.log(`\nAlertas recebidos: ${pushes.length}`);
} catch (e) {
  console.error(e);
  failures++;
} finally {
  if (failures) console.log("\n--- log do wrangler ---\n" + wrLog.slice(-4000));
  cleanup();
  console.log(failures ? `\n${failures} verificação(ões) falharam` : "\nTODAS AS VERIFICAÇÕES PASSARAM");
  process.exit(failures ? 1 : 0);
}
