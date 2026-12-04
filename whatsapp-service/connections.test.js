import assert from "node:assert/strict";
import test from "node:test";
import { verifiedSelfDestination } from "./connections.js";

const approved = "5500991234567";
const requested = approved + "@s.whatsapp.net";
const canonical = "550091234567@s.whatsapp.net";
const lid = "99887766554433@lid";

test("uses the exact authorized number from an authenticated device address", async () => {
  const socket = { user: { id: approved + ":7@c.us" } };
  assert.equal(await verifiedSelfDestination(socket, approved), requested);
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
  assert.equal(await verifiedSelfDestination(socket, approved), canonical);
  socket.signalRepository.lidMapping.getLIDForPN = async () => "99887766554434@lid";
  assert.equal(await verifiedSelfDestination(socket, approved), null);
});

test("rejects ambiguous provider responses and treats unavailable lookups as transient", async () => {
  const socket = {
    user: { id: canonical },
    onWhatsApp: async () => [{ exists: true, jid: canonical }, { exists: true, jid: requested }],
  };
  assert.equal(await verifiedSelfDestination(socket, approved), null);
  socket.onWhatsApp = async () => undefined;
  await assert.rejects(verifiedSelfDestination(socket, approved), /indisponível/);
});
