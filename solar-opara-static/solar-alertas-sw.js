self.addEventListener("push", event => {
  let data = {};
  try {
    data = event.data?.json() || {};
  } catch {
    // A generic app alert remains useful without a payload.
  }
  const message = typeof data.message === "string" ? data.message.slice(0, 160) : "Você tem uma atualização no painel.";
  const tag = typeof data.tag === "string" && /^[A-Za-z0-9-]{1,36}$/.test(data.tag) ? data.tag : "solar-opara";
  event.waitUntil(self.registration.showNotification("Solar Opará", {
    body: message, tag, icon: "/painel-icon-192.png",
  }));
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const panel = windows.find(window => new URL(window.url).pathname === "/whatsapp");
    if (panel) return panel.focus();
    return self.clients.openWindow("/whatsapp");
  })());
});
