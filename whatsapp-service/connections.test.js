import assert from "node:assert/strict";
import test from "node:test";
import { Connections, messageAcknowledgment, registeredAddress, verifiedSelfDestination } from "./connections.js";
import { activityActor } from "./store.js";

const approved = "5500991234567";
const requested = approved + "@s.whatsapp.net";
const canonical = "550091234567@s.whatsapp.net";
const lid = "99887766554433@lid";

test("uses the exact authorized number from an authenticated device address", async () => {
  const socket = { user: { id: approved + ":7@c.us" } };
  assert.equal(await verifiedSelfDestination(socket, approved), requested);
  socket.user.lid = lid;
  assert.equal(await verifiedSelfDestination(socket, approved), lid);
});

test("uses the legacy phone address only when WhatsApp resolves it for the authorized number", async () => {
  const socket = {
    user: { id: "550091234567:7@s.whatsapp.net" },
    async onWhatsApp(number) {
      assert.equal(number, approved);
      return [{ exists: true, jid: canonical }];
    },
  };
  assert.equal(await verifiedSelfDestination(socket, approved), canonical);
  socket.onWhatsApp = async () => [{ exists: true, jid: requested }];
  assert.equal(await verifiedSelfDestination(socket, approved), null);
});

test("matches a device LID against the provider mapping of the authorized phone", async () => {
  const socket = {
    user: { id: "99887766554433:7@lid" },
    onWhatsApp: async () => [{ exists: true, jid: canonical }],
    signalRepository: { lidMapping: { getLIDForPN: async jid => {
      assert.equal(jid, canonical);
      return lid;
    } } },
  };
  assert.equal(await verifiedSelfDestination(socket, approved), lid);
  socket.signalRepository.lidMapping.getLIDForPN = async () => "99887766554434@lid";
  assert.equal(await verifiedSelfDestination(socket, approved), null);
});

test("recognizes only a WhatsApp acknowledgment for the outstanding message", () => {
  const attrs = { id: "test-send", class: "message" };
  assert.equal(messageAcknowledgment({ tag: "iq", attrs }, "test-send"), null);
  assert.equal(messageAcknowledgment({ tag: "ack", attrs }, "another-send"), null);
  assert.deepEqual(messageAcknowledgment({ tag: "ack", attrs }, "test-send"), { status: "accepted", detail: null });
  assert.deepEqual(messageAcknowledgment({ tag: "ack", attrs: { ...attrs, error: "479" } }, "test-send"),
    { status: "failed", detail: "recusa_479" });
});

test("rejects ambiguous provider responses and treats unavailable lookups as transient", async () => {
  const socket = {
    user: { id: canonical },
    onWhatsApp: async () => [{ exists: true, jid: canonical }, { exists: true, jid: requested }],
  };
  await assert.rejects(verifiedSelfDestination(socket, approved), /ambígua/);
  socket.onWhatsApp = async () => undefined;
  await assert.rejects(verifiedSelfDestination(socket, approved), /indisponível/);
});

test("sends through the verified sender to the registered address of the selected recipient", async () => {
  const senderNumber = "550037400000";
  const senderAddress = `${senderNumber}@s.whatsapp.net`;
  const item = { id: "message", connection_id: "shop", phone: approved, content: "encrypted" };
  const calls = [];
  const store = {
    isNotificationRecipient: phone => phone === approved,
    claim: () => item,
    unseal: () => "Aviso local",
    registerProviderId: () => {},
    finish: (_, status, detail) => calls.push({ status, detail }),
  };
  const socket = {
    user: { id: senderAddress },
    async onWhatsApp(number) {
      assert.equal(number, approved);
      return [{ exists: true, jid: canonical }];
    },
    waitForMessage: async id => ({ tag: "ack", attrs: { id, class: "message" } }),
    async sendMessage(address, content, { messageId }) {
      calls.push({ address, content });
      return { key: { id: messageId } };
    },
  };
  const connections = new Connections(store, senderNumber);
  connections.running.set("shop", { ready: true, phone: senderNumber, destination: senderAddress, socket });
  await connections.deliverNext();
  assert.deepEqual(calls, [{ address: canonical, content: { text: "Aviso local" } }, { status: "accepted", detail: null }]);
  calls.length = 0;
  item.actor = activityActor;
  await connections.deliverNext();
  assert.equal(calls[0].address, canonical);
  assert.equal(calls[0].content.caption, "Aviso local");
  assert.equal(calls[0].content.mimetype, "image/jpeg");
  assert.equal(calls[0].content.image.readUInt16BE(0), 0xffd8);
  assert.equal(calls[1].status, "accepted");
  calls.length = 0;
  item.phone = "5500990000000";
  await connections.deliverNext();
  assert.deepEqual(calls, [{ status: "failed", detail: "destino_nao_autorizado" }]);
  assert.equal(await registeredAddress({ onWhatsApp: async () => [] }, approved), null);
});
