import { createHash, randomUUID } from "node:crypto";
import webPush from "web-push";
import { ApiError } from "./store.js";

const providers = new Set([
  "fcm.googleapis.com", "android.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com",
]);
const titles = {
  contract_created: "Novo contrato registrado.",
  payment_confirmed: "Pagamento confirmado.",
  booking_approved: "Solicitação de evento aprovada.",
  contract_cancelled: "Contrato cancelado. Consulte o motivo no WhatsApp ou no painel.",
  booking_cancelled: "Reserva cancelada. Consulte o motivo no WhatsApp ou no painel.",
  booking_rejected: "Solicitação de evento recusada. Consulte o motivo no WhatsApp ou no painel.",
  payment_reversed: "Pagamento estornado. Consulte o motivo no WhatsApp ou no painel.",
};

function endpointKey(value) {
  const endpoint = typeof value === "string" && value.length <= 2048 ? URL.parse(value) : null;
  if (!endpoint || endpoint.protocol !== "https:" || endpoint.port || endpoint.username || endpoint.password ||
      endpoint.hash || !providers.has(endpoint.hostname) || endpoint.pathname === "/") {
    throw new ApiError(400, "Endereço de notificações inválido.");
  }
  return createHash("sha256").update(endpoint.href).digest("hex");
}

function keyBytes(value, bytes) {
  return typeof value === "string" && /^[A-Za-z0-9_-]+$/.test(value) &&
    Buffer.from(value, "base64url").length === bytes;
}

export function normalizePushSubscription(value) {
  const id = endpointKey(value?.endpoint);
  const { p256dh, auth } = value?.keys || {};
  if (!keyBytes(p256dh, 65) || Buffer.from(p256dh, "base64url")[0] !== 4 || !keyBytes(auth, 16)) {
    throw new ApiError(400, "Chaves de notificações inválidas.");
  }
  return { id, endpoint: new URL(value.endpoint).href, keys: { p256dh, auth } };
}

export class PhoneAlerts {
  constructor(store, { owner, publicKey, privateKey, origin } = {}) {
    this.store = store;
    this.db = store.db;
    this.owner = owner;
    this.active = /^[a-f0-9-]{36}$/.test(owner || "") && keyBytes(publicKey, 65) && keyBytes(privateKey, 32);
    if (!this.active) return;
    this.publicKey = publicKey;
    this.vapidDetails = { subject: origin, publicKey, privateKey };
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS phone_subscriptions (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, value BLOB NOT NULL,
        registered_at INTEGER NOT NULL, tested_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS phone_alerts (
        event_id TEXT NOT NULL, subscription_id TEXT NOT NULL REFERENCES phone_subscriptions(id) ON DELETE CASCADE,
        kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        available_at INTEGER NOT NULL, PRIMARY KEY(event_id, subscription_id)
      );
      CREATE INDEX IF NOT EXISTS phone_alerts_pending
        ON phone_alerts(available_at) WHERE status = 'pending';
      UPDATE phone_alerts SET status = 'pending' WHERE status = 'sending';
    `);
  }

  requireOwner(actor) {
    if (!this.active || actor !== this.owner) throw new ApiError(403, "Alertas disponíveis na conta autorizada.");
  }

  subscribe(actor, body) {
    this.requireOwner(actor);
    const { id, endpoint, keys } = normalizePushSubscription(body);
    this.store.transaction(() => {
      const known = this.db.prepare("SELECT owner FROM phone_subscriptions WHERE id = ?").get(id);
      const count = this.db.prepare("SELECT count(*) AS total FROM phone_subscriptions WHERE owner = ?").get(actor).total;
      if (known?.owner !== actor && count >= 4) throw new ApiError(409, "Limite de quatro aparelhos ativos.");
      this.db.prepare(`INSERT INTO phone_subscriptions (id, owner, value, registered_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, value = excluded.value`)
        .run(id, actor, this.store.seal(JSON.stringify({ endpoint, keys }), "push:" + id), Date.now());
    });
  }

  unsubscribe(actor, endpoint) {
    this.requireOwner(actor);
    this.db.prepare("DELETE FROM phone_subscriptions WHERE id = ? AND owner = ?").run(endpointKey(endpoint), actor);
  }

  enqueue(eventId, kind) {
    if (!this.active || !Object.hasOwn(titles, kind)) return;
    this.db.prepare(`INSERT INTO phone_alerts (event_id, subscription_id, kind, available_at)
      SELECT ?, id, ?, ? FROM phone_subscriptions WHERE owner = ?
      ON CONFLICT DO NOTHING`).run(eventId, kind, Date.now(), this.owner);
  }

  async test(actor, endpoint) {
    this.requireOwner(actor);
    const id = endpointKey(endpoint);
    const row = this.db.prepare("SELECT id, value, tested_at FROM phone_subscriptions WHERE id = ? AND owner = ?").get(id, actor);
    if (!row) throw new ApiError(409, "Ative os alertas neste aparelho.");
    if (row.tested_at && row.tested_at > Date.now() - 20_000) throw new ApiError(429, "Aguarde 20 segundos para testar novamente.");
    this.db.prepare("UPDATE phone_subscriptions SET tested_at = ? WHERE id = ?").run(Date.now(), id);
    try {
      await this.send(row, "Os alertas do Solar Opará estão ativos neste aparelho.", randomUUID());
    } catch (error) {
      if ([404, 410].includes(error.statusCode)) {
        this.unsubscribe(actor, endpoint);
        throw new ApiError(409, "A inscrição expirou. Ative os alertas novamente.");
      }
      throw new ApiError(503, "O navegador ainda não aceitou o alerta de teste.");
    }
  }

  send(row, message, tag) {
    const subscription = JSON.parse(this.store.unseal(row.value, "push:" + row.id));
    normalizePushSubscription(subscription);
    return webPush.sendNotification(subscription, JSON.stringify({ message, tag }), {
      vapidDetails: this.vapidDetails,
      TTL: 900, urgency: "high", topic: tag.replaceAll("-", "").slice(0, 32), timeout: 7000,
    });
  }

  start() {
    if (!this.active) return () => {};
    let busy = false;
    const tick = async () => {
      if (busy) return;
      busy = true;
      let row;
      try {
        const now = Date.now();
        row = this.db.prepare(`SELECT a.event_id, a.kind, a.attempts, s.id, s.value
          FROM phone_alerts a JOIN phone_subscriptions s ON s.id = a.subscription_id
          WHERE a.status = 'pending' AND a.available_at <= ? AND s.owner = ?
          ORDER BY a.available_at LIMIT 1`).get(now, this.owner);
        if (!row) return;
        this.db.prepare("UPDATE phone_alerts SET status = 'sending', attempts = attempts + 1 WHERE event_id = ? AND subscription_id = ?")
          .run(row.event_id, row.id);
        await this.send(row, titles[row.kind], row.event_id);
        this.db.prepare("UPDATE phone_alerts SET status = 'accepted' WHERE event_id = ? AND subscription_id = ?").run(row.event_id, row.id);
        console.info("Solar Opará: alerta aceito pelo serviço do navegador.");
      } catch (error) {
        if (!row) {
          console.warn("Solar Opará: consulta à fila de alertas indisponível.");
          return;
        }
        if ([404, 410].includes(error.statusCode)) this.db.prepare("DELETE FROM phone_subscriptions WHERE id = ?").run(row.id);
        else {
          const retry = row.attempts < 2 && (!error.statusCode || error.statusCode >= 500 || error.statusCode === 429);
          this.db.prepare("UPDATE phone_alerts SET status = ?, available_at = ? WHERE event_id = ? AND subscription_id = ?")
            .run(retry ? "pending" : "failed", Date.now() + (row.attempts + 1) * 30_000, row.event_id, row.id);
        }
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(() => tick().catch(() => console.warn("Solar Opará: alerta pendente.")), 4000);
    timer.unref();
    return () => clearInterval(timer);
  }
}
