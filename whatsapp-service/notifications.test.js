import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { activityMessage } from "./notifications.js";
import { Store } from "./store.js";

test("builds a consistent personalized message from each kind of event", () => {
  const input = { client: "Cliente local\n*teste*", event: "Casamento", event_date: "2026-12-10", amount: 250.50 };
  const contract = activityMessage("contract_created", input, "Valter");
  const payment = activityMessage("payment_confirmed", { ...input, paid_at: "2026-12-05T02:59:00Z", method: "Pix" });
  const booking = activityMessage("booking_approved", { ...input, amount: null });
  for (const message of [contract, payment, booking]) {
    assert.match(message, /^☀️ \*Solar Opará Eventos\*\n/);
    assert.match(message, /\*Data do evento\* · 10\/12\/2026/);
    assert.ok(!message.includes("*teste*"));
  }
  assert.match(contract, /Novo contrato/);
  assert.match(contract, /Olá, Valter!/);
  assert.match(payment, /\*Recebido em\* · 04\/12\/2026/);
  assert.match(payment, /\*Valor\* · R\$\s250,50/);
  assert.match(booking, /Solicitação de evento aprovada/);
  assert.ok(!booking.includes("*Valor*"));
});

test("includes the recorded reason for all cancellation and reversal notices", () => {
  const payload = { reason: "Mudança de data\nsolicitada pelo cliente", event: "Celebração" };
  for (const kind of ["contract_cancelled", "booking_cancelled", "booking_rejected", "payment_reversed"]) {
    const message = activityMessage(kind, payload);
    assert.match(message, /\*Motivo\* · Mudança de data solicitada pelo cliente/);
    assert.ok(!message.includes("Olá, Valter"));
  }
  assert.match(activityMessage("payment_reversed", {}), /Não informado no registro/);
});

test("fans out each activity to its original recipients exactly once, even when upstream retries", () => {
  const store = new Store(":memory:", randomBytes(32).toString("hex"));
  try {
    const sender = "550037400000";
    const phones = ["5500991234567", "5500991234568"];
    const third = "5500991234569";
    store.migrateNotificationRecipients(phones[0]);
    store.enableNotificationRecipient(phones[1], "admin", sender);
    const connection = store.addConnection("Teste local", "admin").id;
    store.updateConnection(connection, "connected", true, sender);
    const id = randomUUID();
    const deliveries = phones.map(phone => ({ phone, text: "Aviso local de pagamento" }));
    assert.equal(store.stageActivity(id, deliveries), true);
    store.enableNotificationRecipient(third, "admin", sender);
    assert.equal(store.stageActivity(id, [...deliveries, { phone: third, text: deliveries[0].text }]), false);
    store.flushActivities(connection, sender);
    store.flushActivities(connection, sender);
    const messages = store.summary().messages;
    assert.equal(messages.length, 2);
    assert.deepEqual(messages.map(item => item.recipient).sort(), phones.map(phone => "+" + phone).sort());
    assert.equal(store.stageActivity(randomUUID(), deliveries), true);
    store.flushActivities(connection, sender);
    assert.equal(store.summary().messages.length, 4);
  } finally {
    store.db.close();
  }
});
