import { readFileSync } from "node:fs";
import makeWASocket, { Browsers, BufferJSON, DisconnectReason, generateMessageIDV2, initAuthCreds, jidDecode, proto } from "baileys";
import pino from "pino";
import QRCode from "qrcode";
import { ApiError, activityActor } from "./store.js";

const logger = pino({ level: "silent" });
const activityLogo = readFileSync(new URL("./solar-opara-logo.jpg", import.meta.url));
const terminal = new Set([
  DisconnectReason.loggedOut, DisconnectReason.badSession, DisconnectReason.connectionReplaced,
  DisconnectReason.multideviceMismatch, DisconnectReason.forbidden,
]);
const encode = value => JSON.stringify(value, BufferJSON.replacer);
const decode = value => JSON.parse(value, BufferJSON.reviver);
const receiptStatus = proto.WebMessageInfo.Status;
const rejectDetail = code => /^\d{3,4}$/.test(String(code)) ? `recusa_${code}` : "recusa_whatsapp";

function accountAddress(address) {
  const jid = jidDecode(address);
  if (!jid || !/^[1-9]\d{8,18}$/.test(jid.user)) return null;
  if (["s.whatsapp.net", "c.us", "hosted"].includes(jid.server)) return `${jid.user}@s.whatsapp.net`;
  if (jid.server === "lid" || jid.server === "hosted.lid") return `${jid.user}@lid`;
  return null;
}

export async function registeredAddress(socket, number) {
  const results = await socket.onWhatsApp(number);
  if (!Array.isArray(results)) throw new Error("Consulta de identidade indisponível.");
  const addresses = new Set(results.filter(row => row.exists === true).map(row => accountAddress(row.jid)).filter(Boolean));
  if (addresses.size > 1) throw new Error("Identidade do número ambígua.");
  return [...addresses][0] ?? null;
}

export async function verifiedSelfDestination(socket, number) {
  const requested = `${number}@s.whatsapp.net`;
  const own = [socket.user?.id, socket.user?.phoneNumber, socket.user?.lid].map(accountAddress).filter(Boolean);
  const ownLid = own.find(jid => jid.endsWith("@lid"));
  if (own.includes(requested)) return ownLid || requested;
  if (!own.length) throw new Error("Identidade da conta indisponível.");

  // Compare aliases resolved by WhatsApp itself. Never remove a Brazilian ninth digit by guesswork.
  const registered = await registeredAddress(socket, number);
  if (registered && own.includes(registered)) return ownLid || registered;

  const candidate = registered || requested;
  if (!ownLid || !candidate.endsWith("@s.whatsapp.net")) return null;
  const mapped = await socket.signalRepository.lidMapping.getLIDForPN(candidate);
  return accountAddress(mapped) === ownLid ? ownLid : null;
}

export function messageAcknowledgment(node, expectedId) {
  const attrs = node?.attrs;
  if (node?.tag !== "ack" || attrs?.class !== "message" || attrs?.id !== expectedId) return null;
  return attrs.error ? { status: "failed", detail: rejectDetail(attrs.error) } : { status: "accepted", detail: null };
}

function timeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); }),
  ]).finally(() => clearTimeout(timer));
}

function authentication(store, id, active) {
  const saved = store.secret(id, "credentials");
  const creds = saved ? decode(saved) : initAuthCreds();
  return {
    state: {
      creds,
      keys: {
        async get(type, ids) {
          const keys = Object.create(null);
          if (!active()) return keys;
          for (const key of ids) {
            const found = store.secret(id, JSON.stringify([type, key]));
            if (found === null) continue;
            const value = decode(found);
            keys[key] = type === "app-state-sync-key" ? proto.Message.AppStateSyncKeyData.fromObject(value) : value;
          }
          return keys;
        },
        async set(changes) {
          if (!active()) return;
          const entries = Object.entries(changes).flatMap(([type, values]) => Object.entries(values)
            .map(([key, value]) => [JSON.stringify([type, key]), value == null ? null : encode(value)]));
          store.saveSecrets(id, entries);
        },
      },
    },
    save: () => {
      if (active()) store.saveSecrets(id, [["credentials", encode(creds)]]);
    },
  };
}

export class Connections {
  constructor(store, senderNumber) {
    this.store = store;
    this.senderNumber = senderNumber;
    this.running = new Map();
    this.closing = new Set();
    this.sending = false;
  }

  restore() {
    const previous = this.store.lastMessageStatus();
    if (previous) console.info(`WhatsApp: estado do último teste ${previous}.`);
    for (const connection of this.store.connections()) {
      if (!connection.enabled) continue;
      const saved = this.store.secret(connection.id, "credentials");
      if (!this.senderNumber || !saved || !decode(saved).me?.id ||
        (connection.phone && connection.phone !== this.senderNumber)) {
        this.store.disconnect(connection.id, "service", "sessao_indisponivel");
        continue;
      }
      this.start(connection.id, "service");
    }
    this.worker = setInterval(() => {
      this.deliverNext().catch(() => console.error("Falha interna na fila de WhatsApp."));
    }, 1500);
    this.worker.unref();
  }

  snapshot() {
    const connections = this.store.connections().map(row => {
      const { qr, expires } = this.running.get(row.id) || {};
      return { ...row, qr: expires > Date.now() ? qr : null, qr_expires_at: expires > Date.now() && qr ? expires : null };
    });
    const notificationRecipients = this.store.notificationRecipients();
    return { ...this.store.summary(), connections, senderNumber: this.senderNumber, notificationRecipients,
      recipientNumber: notificationRecipients[0]?.phone ?? null };
  }

  start(id, actor) {
    if (!this.senderNumber) throw new ApiError(409, "Aguardando a configuração do WhatsApp remetente.");
    const connection = this.store.connection(id);
    if (this.closing.has(id)) throw new ApiError(409, "Aguarde o término da desconexão.");
    if (this.running.has(id)) return;
    if (this.store.connections().some(row => row.id !== id && row.enabled)) {
      throw new ApiError(409, "Desconecte a sessão ativa para usar esta conexão.");
    }
    const runtime = { retries: 0, deadline: Date.now() + 180_000, phone: connection.phone, ready: false };
    this.running.set(id, runtime);
    this.store.updateConnection(id, "connecting", true, runtime.phone);
    this.store.event(id, actor, "connecting");
    this.open(id, runtime);
  }

  open(id, runtime) {
    let auth;
    try {
      const generation = Symbol();
      runtime.authGeneration = generation;
      auth = authentication(this.store, id, () => this.running.get(id) === runtime && runtime.authGeneration === generation);
      const socket = makeWASocket({
        auth: auth.state,
        logger,
        browser: Browsers.ubuntu("Chrome"),
        connectTimeoutMs: 20_000,
        defaultQueryTimeoutMs: 15_000,
        qrTimeout: 25_000,
        markOnlineOnConnect: false,
        emitOwnEvents: false,
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        getMessage: async () => undefined,
      });
      runtime.socket = socket;
      const active = () => this.running.get(id) === runtime && runtime.socket === socket;
      socket.ev.on("creds.update", () => {
        if (!active()) return;
        try {
          auth.save();
        } catch {
          this.fail(id, runtime, "armazenamento");
        }
      });
      socket.ev.on("connection.update", update => {
        if (!active()) return;
        this.onUpdate(id, runtime, socket, update, auth).catch(() => {
          if (active()) this.fail(id, runtime, "conexao");
        });
      });
      socket.ev.on("messages.update", updates => {
        if (!active()) return;
        for (const { key, update } of updates) {
          if (!key.id) continue;
          const status = update.status === receiptStatus.ERROR && key.fromMe ? "failed"
            : update.status >= receiptStatus.DELIVERY_ACK ? "delivered"
            : update.status === receiptStatus.SERVER_ACK && key.fromMe ? "accepted" : null;
          if (!status) continue;
          const detail = status === "failed" ? rejectDetail(update.messageStubParameters?.[0]) : null;
          if (this.store.delivery(id, key.id, status, detail)) console.info(`WhatsApp: confirmação ${status}${detail ? ` (${detail})` : ""}.`);
        }
      });
      if (!auth.state.creds.me?.id && !runtime.deadlineTimer) {
        runtime.deadlineTimer = setTimeout(() => this.fail(id, runtime, "qr_expirado"), Math.max(1, runtime.deadline - Date.now()));
      }
    } catch {
      this.fail(id, runtime, "conexao");
    }
  }

  async onUpdate(id, runtime, socket, { qr, connection, lastDisconnect }, auth) {
    if (connection === "close") {
      const reason = Number(lastDisconnect?.error?.output?.statusCode) || null;
      runtime.socket = undefined;
      runtime.authGeneration = undefined;
      runtime.ready = false;
      runtime.destination = null;
      runtime.verifying = false;
      runtime.qr = null;
      if (terminal.has(reason)) {
        this.stopRuntime(id);
        this.store.disconnect(id, "service", `whatsapp_${reason}`);
        return;
      }
      if (++runtime.retries > 8) {
        this.fail(id, runtime, "tentativas_esgotadas");
        return;
      }
      this.store.updateConnection(id, "reconnecting", true, runtime.phone);
      this.store.event(id, "service", "reconnecting", reason ? `whatsapp_${reason}` : null);
      const delay = reason === DisconnectReason.restartRequired ? 300 : Math.min(60_000, 1000 * 2 ** runtime.retries);
      runtime.retry = setTimeout(() => this.open(id, runtime), delay);
      return;
    }
    if (connection === "open") {
      if (runtime.ready || runtime.verifying) return;
      clearTimeout(runtime.deadlineTimer);
      runtime.qr = null;
      runtime.verifying = true;
      this.store.updateConnection(id, "verifying", true, runtime.phone);
      let destination;
      try {
        destination = await timeout(verifiedSelfDestination(socket, this.senderNumber), 18_000);
      } catch {
        if (this.running.get(id) === runtime && runtime.socket === socket) {
          console.warn("WhatsApp: consulta de identidade indisponível.");
          this.fail(id, runtime, "identidade_indisponivel");
        }
        return;
      }
      if (this.running.get(id) !== runtime || runtime.socket !== socket) return;
      runtime.verifying = false;
      if (!destination) {
        console.warn("WhatsApp: vínculo recusado pela conferência de identidade.");
        await this.disconnect(id, "service", "numero_nao_autorizado");
        return;
      }
      auth.save();
      runtime.phone = this.senderNumber;
      runtime.destination = destination;
      runtime.ready = true;
      runtime.retries = 0;
      this.store.updateConnection(id, "connected", true, runtime.phone);
      this.store.event(id, "service", "connected");
      console.info("WhatsApp: vínculo autorizado confirmado.");
      return;
    }
    if (qr) {
      const version = (runtime.qrVersion || 0) + 1;
      runtime.qrVersion = version;
      const image = await QRCode.toDataURL(qr, { width: 288, margin: 3, errorCorrectionLevel: "M" });
      if (runtime.socket !== socket || runtime.ready || runtime.verifying || runtime.qrVersion !== version) return;
      runtime.qr = image;
      runtime.expires = Math.min(Date.now() + 20_000, runtime.deadline);
      if (this.store.connection(id).status !== "pairing") this.store.event(id, "service", "pairing");
      this.store.updateConnection(id, "pairing", true, runtime.phone);
    }
  }

  stopRuntime(id) {
    const runtime = this.running.get(id);
    if (!runtime) return;
    this.running.delete(id);
    clearTimeout(runtime.retry);
    clearTimeout(runtime.deadlineTimer);
    runtime.ready = false;
    return runtime.socket;
  }

  fail(id, runtime, reason) {
    if (this.running.get(id) !== runtime) return;
    const socket = this.stopRuntime(id);
    socket?.end(undefined);
    this.store.updateConnection(id, "error", false, runtime.phone);
    this.store.event(id, "service", "connection_error", reason);
  }

  async disconnect(id, actor, reason = null) {
    const connection = this.store.connection(id);
    if (this.closing.has(id)) return { revoked: false };
    this.closing.add(id);
    const socket = this.stopRuntime(id);
    const linkedOnDevice = Boolean(socket?.user || connection.phone);
    let revoked = false;
    try {
      this.store.disconnect(id, actor, reason);
      if (socket?.user) {
        await timeout(socket.logout(), 6000);
        revoked = true;
      }
    } catch {
      if (this.store.connection(id).enabled) throw new Error("Falha ao remover a sessão.");
    } finally {
      socket?.end(undefined);
      this.closing.delete(id);
    }
    if (!revoked && linkedOnDevice) this.store.event(id, actor, "unlink_on_phone");
    return { revoked };
  }

  async deliverNext() {
    if (this.sending || !this.senderNumber) return;
    const candidates = [...this.running].filter(([, value]) => value.ready && value.phone === this.senderNumber);
    const item = this.store.claim(candidates.map(([id]) => id));
    if (!item) return;
    this.sending = true;
    try {
      const runtime = this.running.get(item.connection_id);
      const authorized = () => this.store.isNotificationRecipient(item.phone);
      if (!runtime?.ready || !runtime.destination || runtime.phone !== this.senderNumber || !authorized()) {
        this.store.finish(item, "failed", "destino_nao_autorizado");
        return;
      }
      const socket = runtime.socket;
      let destination = runtime.destination;
      if (item.phone !== this.senderNumber) {
        try {
          destination = await timeout(registeredAddress(socket, item.phone), 18_000);
        } catch {
          this.store.finish(item, "failed", "consulta_destino_indisponivel");
          return;
        }
      }
      if (!destination) {
        this.store.finish(item, "failed", "destino_sem_whatsapp");
        return;
      }
      if (!runtime.ready || runtime.socket !== socket || this.running.get(item.connection_id) !== runtime || !authorized()) {
        this.store.finish(item, "failed", "destino_nao_autorizado");
        return;
      }
      const text = this.store.unseal(item.content, item.id);
      const content = item.actor === activityActor ? { image: activityLogo, caption: text, mimetype: "image/jpeg" } : { text };
      const providerId = generateMessageIDV2(socket.user?.id);
      this.store.registerProviderId(item.id, providerId);
      const reply = socket.waitForMessage(providerId, 65_000).catch(() => null);
      const submitted = await timeout(socket.sendMessage(destination, content, { messageId: providerId }), 55_000)
        .then(message => message?.key?.id === providerId, () => false);
      const confirmation = messageAcknowledgment(await reply, providerId);
      const status = confirmation?.status ?? "unknown";
      const detail = confirmation ? confirmation.detail : submitted ? "sem_confirmacao_whatsapp" : "resposta_indisponivel";
      if (this.store.finish(item, status, detail)) console.info(`WhatsApp: envio ${status}${detail ? ` (${detail})` : ""}.`);
    } finally {
      this.sending = false;
    }
  }

  stop() {
    clearInterval(this.worker);
    for (const id of this.running.keys()) this.stopRuntime(id)?.end(undefined);
  }
}
