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
    const values = { connectionId, recipientId, text: "teste local", requestKey: randomUUID(), actor: "admin", testNumber };
    assert.throws(() => store.queue({ ...values, testNumber: null }), /autorização/);
    assert.throws(() => store.queue(values), /Vincule/);
    store.updateConnection(connectionId, "connected", true, testNumber);
    assert.throws(() => store.queue({ ...values, recipientId: other }), /próprio/);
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
