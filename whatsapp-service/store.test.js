import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Store, phoneNumber } from "./store.js";

test("preserves encrypted credentials and rejects a different encryption key after restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "solar-wa-test-"));
  const path = join(dir, "state.sqlite");
  const key = randomBytes(32).toString("hex");
  const material = "example-credential-" + randomUUID();
  let store = new Store(path, key);
  try {
    const { id } = store.addConnection("Teste local", "admin");
    store.saveSecrets(id, [["credentials", material], ["signal-key", material]]);
    store.db.close();
    assert.ok(!readFileSync(path).includes(material));
    assert.throws(() => new Store(path, randomBytes(32).toString("hex")));
    store = new Store(path, key);
    assert.equal(store.secret(id, "credentials"), material);
    assert.equal(store.secret(id, "signal-key"), material);
    store.disconnect(id, "admin");
    assert.equal(store.secret(id, "signal-key"), null);
  } finally {
    if (store.db.isOpen) store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("locks pilot sends, deduplicates, spaces claims, and never retries a send interrupted by restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "solar-wa-test-"));
  const path = join(dir, "state.sqlite");
  const key = randomBytes(32).toString("hex");
  let store = new Store(path, key);
  try {
    const connectionId = store.addConnection("Teste local", "admin").id;
    const testNumber = phoneNumber("+55 (00) 90000-0000");
    const recipientId = store.addRecipient("Autorizado para teste local", testNumber, "admin").id;
    const other = store.addRecipient("Outro", "5500900000001", "admin").id;
    store.migrateNotificationRecipients(testNumber);
    const values = { connectionId, recipientId, text: "teste local", requestKey: randomUUID(), actor: "admin", senderNumber: testNumber };
    assert.throws(() => store.queue({ ...values, senderNumber: null }), /autorização/);
    assert.throws(() => store.queue(values), /Vincule/);
    store.updateConnection(connectionId, "connected", true, testNumber);
    assert.throws(() => store.queue({ ...values, recipientId: other }), /lista de transmissão/);
    const first = store.queue(values);
    assert.equal(store.queue(values).id, first.id);
    const alias = { ...values, requestKey: randomUUID() };
    assert.equal(store.queue(alias).id, first.id);
    assert.equal(store.queue({ ...alias, now: Date.now() + 600_000 }).id, first.id);
    assert.throws(() => store.queue({ ...alias, text: "outro texto" }), /já usada/);
    assert.throws(() => store.queue({ ...values, text: "outro texto" }), /já usada/);
    const next = store.queue({ ...values, requestKey: randomUUID(), text: "segundo teste" });
    const claim = store.claim([connectionId]);
    assert.ok([first.id, next.id].includes(claim.id));
    store.registerProviderId(claim.id, "test-provider-id");
    assert.equal(store.claim([connectionId]), null);
    store.db.close();
    store = new Store(path, key);
    const restarted = store.summary().messages.find(item => item.id === claim.id);
    assert.equal(restarted.status, "unknown");
    assert.equal(store.delivery(connectionId, "unrelated-id", "delivered"), false);
    assert.equal(store.delivery(connectionId, "test-provider-id", "accepted"), true);
    assert.equal(store.delivery(connectionId, "test-provider-id", "delivered"), true);
    assert.equal(store.delivery(connectionId, "test-provider-id", "accepted"), false);
    assert.equal(store.finish(claim, "unknown"), false);
    assert.equal(store.summary().messages.find(item => item.id === claim.id).status, "delivered");
    assert.equal(store.claim([connectionId]), null);
    store.disconnect(connectionId, "admin");
    assert.equal(store.summary().messages.filter(item => item.status === "cancelled").length, 1);
  } finally {
    if (store.db.isOpen) store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("migrates the previous recipient and removes only the selected phone's pending activity", () => {
  const dir = mkdtempSync(join(tmpdir(), "solar-wa-route-"));
  const path = join(dir, "state.sqlite");
  const key = randomBytes(32).toString("hex");
  let store = new Store(path, key);
  try {
    const senderNumber = "550037400000";
    const previous = store.addRecipient("Anterior", "5500990000000", "admin");
    const nextPhone = "5500990000001";
    store.db.prepare("INSERT INTO metadata VALUES ('notification_recipient', ?)").run(previous.id);
    const legacy = randomUUID();
    store.db.prepare("INSERT INTO activity_buffer VALUES (?, ?, ?, ?)")
      .run(legacy, previous.phone, store.seal("Aviso anterior", "activity:" + legacy), Date.now());
    store.migrateNotificationRecipients("5500990000002");
    assert.deepEqual(store.notificationRecipients().map(r => r.phone), [previous.phone]);
    assert.equal(store.stageActivity(legacy, [{ phone: previous.phone, text: "Aviso anterior" }]), false);
    assert.throws(() => store.enableNotificationRecipient(senderNumber, "admin", senderNumber), /diferente/);
    const next = store.enableNotificationRecipient(nextPhone, "admin", senderNumber);
    assert.equal(store.enableNotificationRecipient(nextPhone, "admin", senderNumber).id, next.id);
    const { id: connectionId } = store.addConnection("Loja", "admin");
    store.updateConnection(connectionId, "connected", true, senderNumber);
    const deliveries = [previous, next].map(r => ({ phone: r.phone, text: "Aviso" }));
    store.stageActivity(randomUUID(), deliveries);
    store.flushActivities(connectionId, senderNumber);
    store.stageActivity(randomUUID(), deliveries);
    store.disableNotificationRecipient(previous.phone, "admin");
    assert.equal(store.summary().messages.filter(m => m.status === "cancelled").length, 2);
    assert.equal(store.db.prepare("SELECT count(*) AS count FROM activity_buffer WHERE destination = ? AND content IS NOT NULL").get(previous.phone).count, 0);
    store.db.close();
    store = new Store(path, key);
    store.migrateNotificationRecipients(previous.phone);
    assert.deepEqual(store.notificationRecipients().map(r => r.phone), [next.phone]);
    const values = { connectionId, recipientId: next.id, text: "Novo teste", requestKey: randomUUID(), actor: "admin", senderNumber };
    assert.throws(() => store.queue({ ...values, recipientId: previous.id }), /lista de transmissão/);
    assert.equal(store.queue(values).status, "queued");
    assert.equal(store.claim([connectionId]).phone, next.phone);
    assert.throws(() => store.disableNotificationRecipient(next.phone, "admin"), /em andamento/);
  } finally {
    if (store.db.isOpen) store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
