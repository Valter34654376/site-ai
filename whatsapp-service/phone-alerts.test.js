import assert from "node:assert/strict";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
import webPush from "web-push";
import { PhoneAlerts, normalizePushSubscription } from "./phone-alerts.js";
import { Store } from "./store.js";

function subscription() {
  const key = createECDH("prime256v1");
  return { endpoint: "https://fcm.googleapis.com/fcm/send/local-test", keys: {
    p256dh: key.generateKeys().toString("base64url"), auth: randomBytes(16).toString("base64url"),
  } };
}

test("rejects subscriptions targeting an arbitrary host or containing invalid keys", () => {
  const valid = subscription();
  assert.equal(normalizePushSubscription(valid).endpoint, valid.endpoint);
  for (const endpoint of ["http://fcm.googleapis.com/send/local", "https://127.0.0.1/send/local",
    "https://fcm.googleapis.com.evil.invalid/send/local", "https://fcm.googleapis.com:9999/send/local",
    "https://local@fcm.googleapis.com/send/local", "https://fcm.googleapis.com/"]) {
    assert.throws(() => normalizePushSubscription({ ...valid, endpoint }), /inválido/);
  }
  assert.throws(() => normalizePushSubscription({ ...valid, keys: {} }), /Chaves/);
});

test("authorizes only the owner, encrypts subscriptions and deduplicates activity alerts", async () => {
  const store = new Store(":memory:", randomBytes(32).toString("hex"));
  try {
    const owner = randomUUID();
    const alerts = new PhoneAlerts(store, { owner, origin: "https://solar.example.com", ...webPush.generateVAPIDKeys() });
    const device = subscription();
    const id = randomUUID();
    assert.throws(() => alerts.subscribe(randomUUID(), device), /autorizada/);
    alerts.subscribe(owner, device);
    const ciphertext = store.db.prepare("SELECT value FROM phone_subscriptions").get().value;
    assert.ok(!Buffer.from(ciphertext).includes(device.endpoint));
    alerts.enqueue(id, "payment_confirmed");
    alerts.enqueue(id, "payment_confirmed");
    assert.equal(store.db.prepare("SELECT count(*) AS total FROM phone_alerts").get().total, 1);
    let tests = 0;
    alerts.send = async () => { tests++; };
    await alerts.test(owner, device.endpoint);
    await assert.rejects(alerts.test(owner, device.endpoint), /20 segundos/);
    assert.equal(tests, 1);
    alerts.unsubscribe(owner, device.endpoint);
    assert.equal(store.db.prepare("SELECT count(*) AS total FROM phone_alerts").get().total, 0);
  } finally {
    store.db.close();
  }
});

test("keeps automatic WhatsApp activity for the configured destination while the session is offline", () => {
  const store = new Store(":memory:", randomBytes(32).toString("hex"));
  try {
    const destination = "5500991234567";
    const other = "5500991234568";
    const connection = store.addConnection("Teste local", "admin");
    const id = randomUUID();
    store.migrateNotificationRecipients(destination);
    const deliveries = [{ phone: destination, text: "Teste local de aviso" }];
    store.stageActivity(id, deliveries);
    store.stageActivity(id, deliveries);
    store.updateConnection(connection.id, "connected", true, other);
    assert.throws(() => store.flushActivities(connection.id, destination), /Vincule/);
    assert.equal(store.summary().messages.length, 0);
    store.updateConnection(connection.id, "connected", true, destination);
    store.flushActivities(connection.id, destination);
    store.flushActivities(connection.id, destination);
    assert.equal(store.summary().messages.length, 1);
    assert.equal(store.summary().recipients[0].phone, destination);
  } finally {
    store.db.close();
  }
});

test("the phone worker displays a native alert and opens the WhatsApp panel", async () => {
  const handlers = new Map();
  const calls = [];
  const self = {
    addEventListener: (name, handler) => handlers.set(name, handler),
    registration: { showNotification: async (title, options) => calls.push([title, options.body, options.tag]) },
    clients: { matchAll: async () => [], openWindow: async url => calls.push(url) },
  };
  runInNewContext(readFileSync(new URL("../solar-opara-static/solar-alertas-sw.js", import.meta.url), "utf8"), { self });
  let pending;
  const waitUntil = promise => { pending = promise; };
  handlers.get("push")({ data: { json: () => ({ message: "Pagamento confirmado.", tag: "local-test" }) }, waitUntil });
  await pending;
  handlers.get("notificationclick")({ notification: { close() {} }, waitUntil });
  await pending;
  assert.deepEqual(calls, [["Solar Opará", "Pagamento confirmado.", "local-test"], "/whatsapp"]);
});
