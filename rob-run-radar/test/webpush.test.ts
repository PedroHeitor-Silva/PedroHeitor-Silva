import { createECDH, createPublicKey, randomBytes, verify } from "node:crypto";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
const ece = createRequire(import.meta.url)("http_ece");
import { b64urlDecode, b64urlEncode, encryptPayload, generateVapidKeys, sendWebPush, vapidAuthorization } from "../src/worker/push/webpush";

function fakeBrowserSubscription() {
  const ua = createECDH("prime256v1");
  ua.generateKeys();
  const auth = randomBytes(16);
  return {
    ua,
    auth,
    sub: { endpoint: "https://web.push.apple.com/QWERTY123", keys: { p256dh: b64urlEncode(ua.getPublicKey()), auth: b64urlEncode(auth) } },
  };
}

describe("Web Push aes128gcm (RFC 8291)", () => {
  it("o navegador consegue descriptografar (validado com a lib de referência http_ece)", async () => {
    const { ua, auth, sub } = fakeBrowserSubscription();
    const msg = JSON.stringify({ title: "🚨 NOVO SERVIDOR DETECTADO!", body: "Servidor: EU 3627" });
    const body = await encryptPayload(sub, new TextEncoder().encode(msg));
    const plain = ece.decrypt(Buffer.from(body), { version: "aes128gcm", privateKey: ua, authSecret: auth });
    expect(plain.toString("utf8")).toBe(msg);
  });
});

describe("VAPID (RFC 8292)", () => {
  it("gera JWT ES256 válido com aud = origem do endpoint", async () => {
    const keys = await generateVapidKeys();
    const v = { ...keys, subject: "mailto:teste@example.com" };
    const header = await vapidAuthorization("https://web.push.apple.com/abc", v, 1_800_000_000);
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header)!;
    expect(m).toBeTruthy();
    const claims = JSON.parse(Buffer.from(b64urlDecode(m[2])).toString());
    expect(claims).toEqual({ aud: "https://web.push.apple.com", exp: 1_800_000_000 + 43200, sub: "mailto:teste@example.com" });
    expect(m[4]).toBe(keys.publicKey);
    const pub = b64urlDecode(keys.publicKey);
    const pk = createPublicKey({ key: { kty: "EC", crv: "P-256", x: b64urlEncode(pub.slice(1, 33)), y: b64urlEncode(pub.slice(33)) }, format: "jwk" });
    const ok = verify("sha256", Buffer.from(`${m[1]}.${m[2]}`), { key: pk, dsaEncoding: "ieee-p1363" }, Buffer.from(b64urlDecode(m[3])));
    expect(ok).toBe(true);
  });

  it("sendWebPush monta os cabeçalhos certos e marca 410 como assinatura morta", async () => {
    const keys = await generateVapidKeys();
    const { sub } = fakeBrowserSubscription();
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response("", { status: calls.length === 1 ? 201 : 410 });
    }) as unknown as typeof fetch;
    const r1 = await sendWebPush(sub, { title: "x" }, { ...keys, subject: "mailto:a@b.c" }, { urgency: "high", topic: "server-eu-3627" }, fakeFetch);
    expect(r1).toMatchObject({ ok: true, status: 201, gone: false });
    const h = calls[0].init.headers as Record<string, string>;
    expect(h["Content-Encoding"]).toBe("aes128gcm");
    expect(h.Urgency).toBe("high");
    expect(h.Topic).toBe("server-eu-3627");
    expect(h.Authorization.startsWith("vapid t=")).toBe(true);
    const r2 = await sendWebPush(sub, { title: "x" }, { ...keys, subject: "mailto:a@b.c" }, {}, fakeFetch);
    expect(r2.gone).toBe(true);
  });
});
