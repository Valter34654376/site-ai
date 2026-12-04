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
    const values = { connectionId, recipientId, text: "teste local", requestKey: randomUUID(), actor: "admin",
      senderNumber: testNumber, recipientNumber: testNumber };
    assert.throws(() => store.queue({ ...values, senderNumber: null }), /autorização/);
    assert.throws(() => store.queue(values), /Vincule/);
    store.updateConnection(connectionId, "connected", true, testNumber);
    assert.throws(() => store.queue({ ...values, recipientId: other }), /destinatário dos avisos/);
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

test("persists a different recipient and cancels pending activity for the previous contact", () => {
  const dir = mkdtempSync(join(tmpdir(), "solar-wa-route-"));
  const path = join(dir, "state.sqlite");
  const key = randomBytes(32).toString("hex");
  let store = new Store(path, key);
  try {
    const senderNumber = "550037400000";
    const previous = store.addRecipient("Anterior", "5500990000000", "admin");
    const next = store.addRecipient("Próximo", "5500990000001", "admin");
    const senderContact = store.addRecipient("Remetente", senderNumber, "admin");
    const { id: connectionId } = store.addConnection("Loja", "admin");
    const pending = randomUUID();
    store.updateConnection(connectionId, "connected", true, senderNumber);
    store.stageActivity(randomUUID(), "Aviso que já entrou na fila", previous.phone);
    store.flushActivities(connectionId, senderNumber, previous.phone);
    store.stageActivity(pending, "Aviso ainda no buffer", previous.phone);
    assert.deepEqual({ ...store.notificationRecipient(previous.phone) }, previous);
    assert.throws(() => store.setNotificationRecipient(senderContact.id, "admin", previous.phone, senderNumber), /diferente/);
    assert.deepEqual({ ...store.setNotificationRecipient(next.id, "admin", previous.phone, senderNumber) }, next);
    assert.equal(store.summary().messages[0].status, "cancelled");
    assert.equal(store.db.prepare("SELECT content FROM activity_buffer WHERE request_key = ?").get(pending).content, null);
    store.db.close();
    store = new Store(path, key);
    assert.deepEqual({ ...store.notificationRecipient(previous.phone) }, next);
    const values = { connectionId, recipientId: next.id, text: "Novo teste", requestKey: randomUUID(), actor: "admin",
      senderNumber, recipientNumber: next.phone };
    assert.throws(() => store.queue({ ...values, recipientId: previous.id }), /destinatário dos avisos/);
    assert.equal(store.queue(values).status, "queued");
    assert.equal(store.claim([connectionId]).phone, next.phone);
    assert.throws(() => store.setNotificationRecipient(previous.id, "admin", previous.phone, senderNumber), /em andamento/);
  } finally {
    if (store.db.isOpen) store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
