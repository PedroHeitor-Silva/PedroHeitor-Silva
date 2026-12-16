const { chromium, devices } = require("playwright");
const { readFileSync, existsSync } = require("fs");
const path = require("path");
// Teste da interface no navegador: filtro persistente + botão Atualizar.
// Uso: npm run build && NODE_PATH=$(npm root -g) node scripts/ui-test.cjs
const dist = path.join(__dirname, "..", "dist");
let fails = 0; const check = (c, m) => { console.log((c ? "✅ " : "❌ ") + m); if (!c) fails++; };
const now = Date.now();
const mk = (region, kind, id, age) => ({ key: `${region}:${id}`, region, kind, id, name: "S" + id, startedAt: now - age, startedAtUncertaintyMs: 30000, population: "Low", firstSeenAt: now - age, lastSeenAt: now, ageAtDetectionMs: 1000, notified: true });
const servers = [mk("eu","first",1111,60000), mk("us","first",2222,120000), mk("us","veterans",3333,600000)];
let serverPrefs = { enabled: true, regions: ["us"], kinds: ["first","veterans"], lang: "pt" };
const posts = [];
let bundleOverride = null;
(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ ...devices["Desktop Chrome"], locale: "pt-BR" });
  // aparelho já inscrito (simula a assinatura push existente)
  await ctx.addInitScript(() => {
    const fakeSub = { endpoint: "https://web.push.apple.com/fake", toJSON() { return { endpoint: this.endpoint, keys: { p256dh: "x", auth: "y" } }; }, unsubscribe: async () => true };
    const reg = { pushManager: { getSubscription: async () => fakeSub }, update: async () => {} };
    Object.defineProperty(navigator, "serviceWorker", { value: { register: async () => reg, getRegistration: async () => reg, ready: Promise.resolve(reg), addEventListener() {}, removeEventListener() {} } });
  });
  await ctx.route("**/*", async (route) => {
    const u = new URL(route.request().url());
    const j = (d) => route.fulfill({ contentType: "application/json", body: JSON.stringify(d) });
    if (u.pathname === "/api/status") return j({ active: true, pollIntervalMs: 20000, lastSuccessAt: Date.now(), consecutiveErrors: 0, serversInLastSnapshot: 240 });
    if (u.pathname === "/api/servers") return j(servers);
    if (u.pathname === "/api/notifications") return j([]);
    if (u.pathname === "/api/subscriptions/prefs") return j({ prefs: serverPrefs });
    if (u.pathname === "/api/subscriptions" && route.request().method() === "POST") { const body = JSON.parse(route.request().postData()); posts.push(body.prefs); serverPrefs = body.prefs; return j({ ok: true }); }
    let f = path.join(dist, u.pathname === "/" ? "index.html" : u.pathname);
    if (!existsSync(f)) f = path.join(dist, "index.html");
    let body = readFileSync(f);
    if (f.endsWith("index.html") && bundleOverride) body = body.toString().replace(/src="\/assets\/index-[^"]+\.js"/, `src="${bundleOverride}"`);
    const ct = f.endsWith(".js") ? "text/javascript" : f.endsWith(".css") ? "text/css" : f.endsWith(".png") ? "image/png" : "text/html";
    return route.fulfill({ contentType: ct, body });
  });
  const p = await ctx.newPage();
  const errs = []; p.on("pageerror", e => errs.push(String(e)));
  const chip = (txt) => p.locator("section.filter.compact button.chip", { hasText: txt });
  await p.goto("http://radar.test/"); await p.waitForTimeout(1500);
  check(posts.length === 0, `ao abrir, nada é regravado no servidor (POSTs: ${posts.length})`);
  check(await chip("Europa").getAttribute("aria-pressed") === "false", "Europa aparece DESLIGADA (veio do servidor)");
  check(await p.locator("article.card").count() === 2 && !(await p.locator("text=EU 1111").count()), "lista mostra só servidores da América do Norte");

  await p.reload(); await p.waitForTimeout(1500);
  check(posts.length === 0 && serverPrefs.regions.join() === "us", `após recarregar, Europa continua desligada no servidor (${serverPrefs.regions})`);

  await p.click("nav.tabs button:has-text(\"Notificações\")"); await p.waitForTimeout(500);
  check(await p.locator("section.filter:not(.compact) button.chip", { hasText: "Europa" }).getAttribute("aria-pressed") === "false", "aba Notificações mostra o mesmo filtro");
  await p.click("nav.tabs button:has-text(\"Radar\")"); await p.waitForTimeout(300);

  await chip("Europa").click(); await p.waitForTimeout(800);
  check(serverPrefs.regions.includes("eu") && await p.locator("text=EU 1111").count() === 1, "ligar Europa: salva no servidor e mostra EU 1111");
  await chip("Europa").click(); await p.waitForTimeout(800);
  check(serverPrefs.regions.join() === "us", "desligar Europa de novo: salvo no servidor");
  await chip("América do Norte").click(); await p.waitForTimeout(500);
  check(serverPrefs.regions.join() === "us", "não deixa desligar todas as regiões (fica pelo menos 1)");
  await chip("Veteranos").click(); await p.waitForTimeout(800);
  check(serverPrefs.kinds.join() === "first" && await p.locator("article.card").count() === 1, "filtro de tipo: só Estreantes na lista e no servidor");
  const before = posts.length;
  await p.reload(); await p.waitForTimeout(1500);
  check(posts.length === before && serverPrefs.regions.join() === "us" && serverPrefs.kinds.join() === "first", "recarregar não desfaz nada");

  // botão Atualizar
  await p.click("button.refresh"); await p.waitForTimeout(400);
  check((await p.locator("button.refresh").innerText()).includes("Atualizado"), "Atualizar (sem versão nova): busca dados e mostra 'Atualizado'");
  const realBundle = readFileSync(path.join(dist, "index.html"), "utf8").match(/src="(\/assets\/index-[^"]+\.js)"/)[1];
  bundleOverride = realBundle.replace(".js", "-v2.js"); // simula deploy novo
  await ctx.route("**/assets/*-v2.js", (r) => r.fulfill({ contentType: "text/javascript", body: readFileSync(path.join(dist, realBundle)) }));
  let navigated = false; p.on("framenavigated", (f) => { if (f === p.mainFrame()) navigated = true; });
  await p.click("button.refresh"); await p.waitForTimeout(300);
  const txt = await p.locator("button.refresh").innerText().catch(() => "");
  await p.waitForTimeout(1500);
  check(txt.includes("Nova versão") && navigated, "com versão nova publicada: avisa e recarrega o app sozinho");
  check(errs.length === 0, "sem erros de JavaScript " + errs.join(" | "));
  await p.screenshot({ path: path.join(__dirname, "..", "docs", "filtro.png") });
  await b.close();
  console.log(fails ? `${fails} falhas` : "TUDO OK"); process.exit(fails ? 1 : 0);
})();
