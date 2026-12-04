import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { activityMessage } from "./notifications.js";
import { Store } from "./store.js";

test("builds a consistent personalized message from each kind of event", () => {
  const input = { client: "Cliente local\n*teste*", event: "Casamento", event_date: "2026-12-10", amount: 250.50 };
  const contract = activityMessage("contract_created", input);
  const payment = activityMessage("payment_confirmed", { ...input, paid_at: "2026-12-05T02:59:00Z", method: "Pix" });
  const booking = activityMessage("booking_approved", { ...input, amount: null });
  for (const message of [contract, payment, booking]) {
    assert.match(message, /^\*Solar Opará \| Aviso do painel\*\nOlá, Valter!/);
    assert.match(message, /Data do evento · 10\/12\/2026/);
    assert.ok(!message.includes("*teste*"));
  }
  assert.match(contract, /Novo contrato/);
  assert.match(payment, /Recebido em · 04\/12\/2026/);
  assert.match(payment, /Valor · R\$\s250,50/);
  assert.match(booking, /Solicitação de evento aprovada/);
  assert.ok(!booking.includes("Valor ·"));
});

test("retries the same activity id once while preserving two real events with equal content", () => {
  const store = new Store(":memory:", randomBytes(32).toString("hex"));
  try {
    const authorized = "5500991234567";
    const initial = store.addConnection("Teste local", "admin").id;
    store.updateConnection(initial, "connected", true, authorized);
    const activity = { connectionId: initial, requestKey: randomUUID(), text: "Aviso local de pagamento",
      senderNumber: authorized, recipientNumber: authorized };
    const first = store.queueActivity(activity);
    assert.equal(store.queueActivity(activity).id, first.id);
    assert.notEqual(store.queueActivity({ ...activity, requestKey: randomUUID() }).id, first.id);
    const changed = store.addConnection("Outra conexão", "admin").id;
    assert.equal(store.queueActivity({ ...activity, connectionId: changed }).id, first.id);
    assert.throws(() => store.queueActivity({ ...activity, requestKey: randomUUID(), connectionId: changed }), /Vincule/);
    assert.equal(store.summary().messages.length, 2);
    assert.equal(store.summary().recipients[0].phone, authorized);
  } finally {
    store.db.close();
  }
});
