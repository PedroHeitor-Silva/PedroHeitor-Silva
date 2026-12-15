/* Service worker do ROB RUN Radar: recebe Web Push e mostra a notificação.
 * No iOS, TODA mensagem push precisa gerar uma notificação visível, senão o
 * Safari pode revogar a permissão — por isso sempre chamamos showNotification. */

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: "ROB RUN Radar", body: event.data ? event.data.text() : "" };
  }
  const title = data.title || "🚨 NOVO SERVIDOR DETECTADO!";
  const options = {
    body: data.body || "",
    tag: data.tag || undefined,
    renotify: true,
    icon: "/icons/icon-192.png",
    badge: "/icons/icon-192.png",
    timestamp: data.detectedAt || Date.now(),
    data: { url: data.url || "/", server: data.server || null },
  };
  event.waitUntil(
    (async () => {
      await self.registration.showNotification(title, options);
      // avisa abas abertas para atualizar a lista imediatamente
      const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const c of clients) c.postMessage({ type: "push", data });
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const c of clients) {
        if ("focus" in c) {
          await c.focus();
          if ("navigate" in c) await c.navigate(url);
          return;
        }
      }
      await self.clients.openWindow(url);
    })(),
  );
});
