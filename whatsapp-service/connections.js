import makeWASocket, { Browsers, BufferJSON, DisconnectReason, initAuthCreds, jidDecode, proto } from "baileys";
import pino from "pino";
import QRCode from "qrcode";
import { ApiError } from "./store.js";

const logger = pino({ level: "silent" });
const terminal = new Set([
  DisconnectReason.loggedOut, DisconnectReason.badSession, DisconnectReason.connectionReplaced,
  DisconnectReason.multideviceMismatch, DisconnectReason.forbidden,
]);
const encode = value => JSON.stringify(value, BufferJSON.replacer);
const decode = value => JSON.parse(value, BufferJSON.reviver);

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
  constructor(store, testNumber) {
    this.store = store;
    this.testNumber = testNumber;
    this.running = new Map();
    this.closing = new Set();
    this.sending = false;
  }

  restore() {
    for (const connection of this.store.connections()) {
      if (!connection.enabled) continue;
      const saved = this.store.secret(connection.id, "credentials");
      if (!this.testNumber || !saved || !decode(saved).me?.id ||
        (connection.phone && connection.phone !== this.testNumber)) {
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
    return { ...this.store.summary(), connections, testNumber: this.testNumber };
  }

  start(id, actor) {
    if (!this.testNumber) throw new ApiError(409, "Aguardando autorização do número de teste.");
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
        this.onUpdate(id, runtime, socket, update, auth).catch(() => this.fail(id, runtime, "conexao"));
      });
      socket.ev.on("messages.update", updates => {
        if (!active()) return;
        for (const { key, update } of updates) {
          if (key.fromMe && key.id && update.status >= 3) this.store.delivery(id, key.id, "delivered");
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
      clearTimeout(runtime.deadlineTimer);
      runtime.qr = null;
      const identity = jidDecode(socket.user?.id);
      const phone = identity?.server === "s.whatsapp.net" ? identity.user : null;
      if (phone !== this.testNumber) {
        await this.disconnect(id, "service", "numero_nao_autorizado");
        return;
      }
      auth.save();
      runtime.phone = phone;
      runtime.ready = true;
      runtime.retries = 0;
      this.store.updateConnection(id, "connected", true, phone);
      this.store.event(id, "service", "connected");
      return;
    }
    if (qr) {
      const version = (runtime.qrVersion || 0) + 1;
      runtime.qrVersion = version;
      const image = await QRCode.toDataURL(qr, { width: 288, margin: 3, errorCorrectionLevel: "M" });
      if (runtime.socket !== socket || runtime.ready || runtime.qrVersion !== version) return;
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
    if (!revoked && connection.phone) this.store.event(id, actor, "unlink_on_phone");
    return { revoked };
  }

  async deliverNext() {
    if (this.sending || !this.testNumber) return;
    const candidates = [...this.running].filter(([, value]) => value.ready && value.phone === this.testNumber);
    const item = this.store.claim(candidates.map(([id]) => id));
    if (!item) return;
    this.sending = true;
    try {
      const runtime = this.running.get(item.connection_id);
      if (!runtime?.ready || item.phone !== this.testNumber) {
        this.store.finish(item, "failed", "destino_nao_autorizado");
        return;
      }
      const text = this.store.unseal(item.content, item.id);
      let message;
      try {
        message = await timeout(runtime.socket.sendMessage(`${item.phone}@s.whatsapp.net`, { text }), 20_000);
      } catch {
        this.store.finish(item, "unknown", "resposta_indisponivel");
        return;
      }
      if (!message?.key?.id) this.store.finish(item, "unknown", "resposta_indisponivel");
      else this.store.finish(item, "sent", null, message.key.id);
    } finally {
      this.sending = false;
    }
  }

  stop() {
    clearInterval(this.worker);
    for (const id of this.running.keys()) this.stopRuntime(id)?.end(undefined);
  }
}
