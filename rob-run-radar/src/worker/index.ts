import { ASSETS } from "./embedded-assets";
import { Radar, type Env } from "./radar";

export { Radar };

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

function serveStatic(pathname: string): Response {
  // SPA: caminho desconhecido → index.html
  const key = pathname === "/" || !(pathname in ASSETS) ? "/index.html" : pathname;
  const a = ASSETS[key];
  if (!a) return new Response("not found", { status: 404 });
  const bin = atob(a.b64);
  const body = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) body[i] = bin.charCodeAt(i);
  const immutable = key.startsWith("/assets/");
  return new Response(body, {
    headers: {
      "content-type": a.type,
      "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
      ...(key === "/sw.js" ? { "service-worker-allowed": "/" } : {}),
    },
  });
}

function radar(env: Env) {
  return env.RADAR.get(env.RADAR.idFromName("main"));
}

async function readJson<T>(req: Request): Promise<T | null> {
  if (Number(req.headers.get("content-length") ?? 0) > 8192) return null;
  try {
    return (await req.json()) as T;
  } catch {
    return null;
  }
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return serveStatic(url.pathname);

    const r = radar(env);
    // qualquer acesso à API também garante que o loop esteja vivo
    ctx.waitUntil(r.ensureRunning());

    switch (`${req.method} ${url.pathname}`) {
      case "GET /api/status":
        return json(await r.status());
      case "GET /api/servers": {
        const maxAgeMin = Math.min(7 * 24 * 60, Math.max(1, Number(url.searchParams.get("maxAgeMin") ?? 60)));
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 100)));
        return json(await r.listServers(maxAgeMin * 60_000, limit));
      }
      case "GET /api/notifications":
        return json(await r.history(Math.min(200, Number(url.searchParams.get("limit") ?? 100))));
      case "GET /api/debug/source":
        return new Response(await r.sourceSample(), { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
      case "GET /api/vapid":
        return json({ publicKey: await r.vapidPublicKey(url.origin) });
      case "POST /api/subscriptions": {
        const body = await readJson<{ subscription: never; prefs?: never }>(req);
        if (!body) return json({ ok: false, error: "corpo inválido" }, 400);
        const res = await r.subscribe(body.subscription, body.prefs);
        return json(res, res.ok ? 200 : 400);
      }
      case "POST /api/subscriptions/prefs": {
        const body = await readJson<{ endpoint: string }>(req);
        if (!body?.endpoint) return json({ ok: false }, 400);
        return json({ prefs: await r.getPrefs(body.endpoint) });
      }
      case "DELETE /api/subscriptions": {
        const body = await readJson<{ endpoint: string }>(req);
        if (!body?.endpoint) return json({ ok: false }, 400);
        return json(await r.unsubscribe(body.endpoint));
      }
      case "POST /api/subscriptions/test": {
        const body = await readJson<{ endpoint: string }>(req);
        if (!body?.endpoint) return json({ ok: false }, 400);
        const res = await r.testPush(body.endpoint);
        return json(res, res.ok ? 200 : 400);
      }
      default:
        return json({ error: "not found" }, 404);
    }
  },

  /** Cron a cada minuto: cão de guarda que rearma o alarme do Durable Object se ele parar. */
  async scheduled(_c: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(radar(env).ensureRunning());
  },
} satisfies ExportedHandler<Env>;
