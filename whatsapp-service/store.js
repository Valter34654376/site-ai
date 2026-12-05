import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const minute = 60_000;
export const activityActor = "solar_activity";

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function phoneNumber(value) {
  if (typeof value !== "string" || !/^\+?[0-9 ()-]{9,25}$/.test(value)) {
    throw new ApiError(400, "Informe o número com DDI e DDD.");
  }
  const number = value.replace(/\D/g, "");
  if (!/^[1-9]\d{8,14}$/.test(number)) throw new ApiError(400, "Número inválido.");
  return number;
}

export class Store {
  constructor(path, key) {
    if (!/^[a-f0-9]{64}$/i.test(key || "")) throw new Error("WA_STORAGE_KEY precisa ter 32 bytes em hexadecimal.");
    this.key = Buffer.from(key, "hex");
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA secure_delete = ON;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS metadata (name TEXT PRIMARY KEY, value BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS connections (
        id TEXT PRIMARY KEY, label TEXT NOT NULL, phone TEXT,
        enabled INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'disconnected', updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS secrets (
        connection_id TEXT NOT NULL REFERENCES connections(id),
        name TEXT NOT NULL, value BLOB NOT NULL, PRIMARY KEY(connection_id, name)
      );
      CREATE TABLE IF NOT EXISTS recipients (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS notification_recipients (
        phone TEXT PRIMARY KEY REFERENCES recipients(phone)
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, request_key TEXT NOT NULL UNIQUE,
        connection_id TEXT NOT NULL REFERENCES connections(id), recipient_id TEXT NOT NULL REFERENCES recipients(id),
        content BLOB, fingerprint TEXT NOT NULL, actor TEXT NOT NULL, status TEXT NOT NULL,
        provider_id TEXT, detail TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, started_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS message_queue ON messages(status, created_at);
      CREATE INDEX IF NOT EXISTS message_attempts ON messages(connection_id, started_at);
      CREATE INDEX IF NOT EXISTS message_duplicates ON messages(connection_id, recipient_id, fingerprint, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS message_provider ON messages(connection_id, provider_id) WHERE provider_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS duplicate_requests (
        request_key TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES messages(id), actor TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS activity_buffer (
        request_key TEXT PRIMARY KEY, destination TEXT NOT NULL, content BLOB, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS activity_buffer_pending ON activity_buffer(created_at) WHERE content IS NOT NULL;
      CREATE TABLE IF NOT EXISTS activity_events (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY, connection_id TEXT REFERENCES connections(id),
        actor TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT, created_at INTEGER NOT NULL
      );
    `);
    this.transaction(() => {
      const check = this.db.prepare("SELECT value FROM metadata WHERE name = 'key_check'").get();
      if (check) this.unseal(check.value, "key_check");
      else this.db.prepare("INSERT INTO metadata VALUES ('key_check', ?)").run(this.seal("solar-whatsapp", "key_check"));
      const pending = this.db.prepare("SELECT id, connection_id FROM messages WHERE status = 'sending'").all();
      for (const item of pending) this.finish(item, "unknown", "interrupcao");
    });
  }

  transaction(work) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  seal(text, context) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(context));
    const ciphertext = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
  }

  unseal(data, context) {
    const bytes = Buffer.from(data);
    const decipher = createDecipheriv("aes-256-gcm", this.key, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(context));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
  }

  secret(id, name) {
    const row = this.db.prepare("SELECT value FROM secrets WHERE connection_id = ? AND name = ?").get(id, name);
    return row ? this.unseal(row.value, JSON.stringify([id, name])) : null;
  }

  saveSecrets(id, entries) {
    this.transaction(() => {
      const upsert = this.db.prepare("INSERT INTO secrets VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET value = excluded.value");
      const remove = this.db.prepare("DELETE FROM secrets WHERE connection_id = ? AND name = ?");
      for (const [name, text] of entries) {
        if (text === null) remove.run(id, name);
        else upsert.run(id, name, this.seal(text, JSON.stringify([id, name])));
      }
    });
  }

  event(id, actor, kind, detail = null) {
    this.db.prepare("INSERT INTO events (connection_id, actor, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, actor, kind, detail, Date.now());
  }

  connections() {
    return this.db.prepare("SELECT * FROM connections ORDER BY label, id").all();
  }

  connection(id) {
    const row = this.db.prepare("SELECT * FROM connections WHERE id = ?").get(id);
    if (!row) throw new ApiError(404, "Conexão não encontrada.");
    return row;
  }

  addConnection(label, actor) {
    return this.transaction(() => {
      if (this.connections().length >= 5) throw new ApiError(409, "Limite de cinco conexões cadastradas.");
      const id = randomUUID();
      this.db.prepare("INSERT INTO connections (id, label, updated_at) VALUES (?, ?, ?)").run(id, label, Date.now());
      this.event(id, actor, "connection_added");
      return this.connection(id);
    });
  }

  updateConnection(id, status, enabled, phone = null) {
    this.db.prepare("UPDATE connections SET status = ?, enabled = ?, phone = ?, updated_at = ? WHERE id = ?")
      .run(status, Number(enabled), phone, Date.now(), id);
  }

  disconnect(id, actor, reason = null) {
    this.transaction(() => {
      this.updateConnection(id, "disconnected", false);
      this.db.prepare("DELETE FROM secrets WHERE connection_id = ?").run(id);
      this.db.prepare("UPDATE messages SET status = 'cancelled', content = NULL, detail = 'desconectado', updated_at = ? WHERE connection_id = ? AND status = 'queued'").run(Date.now(), id);
      this.event(id, actor, "disconnected", reason);
    });
  }

  addRecipient(name, phone, actor) {
    return this.transaction(() => {
      if (this.recipient(phone)) throw new ApiError(409, "Este número já está cadastrado.");
      return this.insertRecipient(name, phone, actor);
    });
  }

  recipient(phone) {
    return this.db.prepare("SELECT id, name, phone FROM recipients WHERE phone = ?").get(phone);
  }

  insertRecipient(name, phone, actor) {
    if (this.db.prepare("SELECT count(*) AS total FROM recipients").get().total >= 500) {
      throw new ApiError(409, "Limite de destinatários atingido.");
    }
    const id = randomUUID();
    this.db.prepare("INSERT INTO recipients VALUES (?, ?, ?, ?)").run(id, name, phone, Date.now());
    this.event(null, actor, "recipient_added");
    return { id, name, phone };
  }

  migrateNotificationRecipients(defaultPhone) {
    return this.transaction(() => {
      const migration = this.db.prepare("INSERT OR IGNORE INTO metadata VALUES ('notification_recipients_migrated', '1')").run();
      if (!migration.changes) return;
      const previous = this.db.prepare(`SELECT phone FROM recipients
        WHERE id = (SELECT value FROM metadata WHERE name = 'notification_recipient')`).get();
      const phone = previous?.phone ?? defaultPhone;
      if (phone) {
        this.db.prepare("INSERT OR IGNORE INTO recipients VALUES (?, '', ?, ?)").run(randomUUID(), phone, Date.now());
        this.db.prepare("INSERT OR IGNORE INTO notification_recipients VALUES (?)").run(phone);
      }
      this.db.exec("INSERT OR IGNORE INTO activity_events SELECT request_key FROM activity_buffer");
    });
  }

  notificationRecipients() {
    return this.db.prepare(`SELECT r.id, r.name, r.phone FROM notification_recipients n
      JOIN recipients r ON r.phone = n.phone ORDER BY r.created_at, r.phone`).all();
  }

  isNotificationRecipient(phone) {
    return Boolean(this.db.prepare("SELECT 1 FROM notification_recipients WHERE phone = ?").get(phone));
  }

  enableNotificationRecipient(phone, actor, senderNumber) {
    if (phone === senderNumber) throw new ApiError(400, "Informe um telefone diferente do WhatsApp remetente.");
    return this.transaction(() => {
      const recipient = this.recipient(phone) ?? this.insertRecipient("", phone, actor);
      if (this.db.prepare("INSERT OR IGNORE INTO notification_recipients VALUES (?)").run(phone).changes) {
        this.event(null, actor, "notification_recipient_enabled", recipient.id);
      }
      return recipient;
    });
  }

  disableNotificationRecipient(phone, actor) {
    this.transaction(() => {
      const recipient = this.recipient(phone);
      if (!recipient || !this.isNotificationRecipient(phone)) return;
      if (this.db.prepare("SELECT 1 FROM messages WHERE recipient_id = ? AND status = 'sending' LIMIT 1").get(recipient.id)) {
        throw new ApiError(409, "Aguarde o envio em andamento antes de remover este número.");
      }
      this.db.prepare("DELETE FROM notification_recipients WHERE phone = ?").run(phone);
      this.db.prepare(`UPDATE messages SET status = 'cancelled', detail = 'destino_alterado', content = NULL, updated_at = ?
        WHERE status = 'queued' AND recipient_id = ?`).run(Date.now(), recipient.id);
      this.db.prepare("UPDATE activity_buffer SET content = NULL WHERE content IS NOT NULL AND destination = ?").run(phone);
      this.event(null, actor, "notification_recipient_disabled", recipient.id);
    });
  }

  stageActivity(eventId, deliveries) {
    return this.transaction(() => {
      if (!this.db.prepare("INSERT OR IGNORE INTO activity_events VALUES (?)").run(eventId).changes) return false;
      const insert = this.db.prepare("INSERT INTO activity_buffer VALUES (?, ?, ?, ?)");
      const now = Date.now();
      for (const { phone, text } of deliveries) {
        const key = randomUUID();
        insert.run(key, phone, this.seal(text, "activity:" + key), now);
      }
      return true;
    });
  }

  flushActivities(connectionId, senderNumber) {
    const pending = this.db.prepare(`SELECT a.request_key, a.content, r.id AS recipient_id FROM activity_buffer a
      JOIN notification_recipients n ON n.phone = a.destination JOIN recipients r ON r.phone = n.phone
      WHERE a.content IS NOT NULL ORDER BY a.created_at, a.rowid LIMIT 10`).all();
    for (const row of pending) {
      this.queue({ requestKey: row.request_key, connectionId, recipientId: row.recipient_id, senderNumber,
        actor: activityActor, text: this.unseal(row.content, "activity:" + row.request_key) });
      this.db.prepare("UPDATE activity_buffer SET content = NULL WHERE request_key = ?").run(row.request_key);
    }
  }

  queue({ connectionId, recipientId, text, requestKey, actor, senderNumber, now = Date.now() }) {
    if (!senderNumber) throw new ApiError(409, "Aguardando autorização do remetente.");
    const fingerprint = createHmac("sha256", this.key).update(text).digest("hex");
    return this.transaction(() => {
      const previous = this.db.prepare(`SELECT id, status, connection_id, recipient_id, fingerprint, actor FROM messages WHERE request_key = ?
        UNION ALL SELECT m.id, m.status, m.connection_id, m.recipient_id, m.fingerprint, d.actor
        FROM duplicate_requests d JOIN messages m ON m.id = d.message_id WHERE d.request_key = ?`).get(requestKey, requestKey);
      if (previous) {
        if ((actor !== activityActor && previous.connection_id !== connectionId) || previous.recipient_id !== recipientId ||
          previous.fingerprint !== fingerprint || previous.actor !== actor) throw new ApiError(409, "Chave de envio já usada.");
        return { id: previous.id, status: previous.status, duplicate: true };
      }
      const connection = this.connection(connectionId);
      if (!connection.enabled || connection.phone !== senderNumber) throw new ApiError(409, "Vincule o WhatsApp remetente autorizado.");
      const recipient = this.db.prepare("SELECT phone FROM recipients WHERE id = ?").get(recipientId);
      if (!recipient) throw new ApiError(404, "Destinatário não encontrado.");
      if (!this.isNotificationRecipient(recipient.phone)) throw new ApiError(403, "Escolha um número cadastrado na lista de transmissão.");
      const recent = actor === activityActor ? null : this.db.prepare(`SELECT id, status FROM messages WHERE connection_id = ? AND recipient_id = ?
        AND fingerprint = ? AND created_at > ? AND status NOT IN ('failed', 'cancelled') ORDER BY created_at DESC LIMIT 1`)
        .get(connectionId, recipientId, fingerprint, now - 5 * minute);
      if (recent) {
        this.db.prepare("INSERT INTO duplicate_requests VALUES (?, ?, ?)").run(requestKey, recent.id, actor);
        return { ...recent, duplicate: true };
      }
      const count = this.db.prepare("SELECT count(*) AS total FROM messages WHERE created_at > ?").get(now - 60 * minute).total;
      if (count >= 20) throw new ApiError(429, "Limite de 20 envios por hora atingido.");
      const queued = this.db.prepare("SELECT count(*) AS total FROM messages WHERE status IN ('queued','sending')").get().total;
      if (queued >= 20) throw new ApiError(429, "Fila cheia. Aguarde os envios pendentes.");
      const id = randomUUID();
      this.db.prepare(`INSERT INTO messages
        (id, request_key, connection_id, recipient_id, content, fingerprint, actor, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`)
        .run(id, requestKey, connectionId, recipientId, this.seal(text, id), fingerprint, actor, now, now);
      this.event(connectionId, actor, "message_queued", id);
      return { id, status: "queued", duplicate: false };
    });
  }

  claim(connectedIds, now = Date.now()) {
    if (!connectedIds.length) return null;
    return this.transaction(() => {
      const placeholders = connectedIds.map(() => "?").join(",");
      const item = this.db.prepare(`SELECT m.*, r.phone FROM messages m JOIN recipients r ON r.id = m.recipient_id
        JOIN connections c ON c.id = m.connection_id
        WHERE m.status = 'queued' AND c.enabled = 1 AND m.connection_id IN (${placeholders})
          AND NOT EXISTS (SELECT 1 FROM messages n WHERE n.connection_id = m.connection_id AND n.started_at > ?)
        ORDER BY m.created_at, m.id LIMIT 1`).get(...connectedIds, now - 15_000);
      if (!item) return null;
      const attempts = this.db.prepare("SELECT count(*) AS total FROM messages WHERE started_at > ?").get(now - 60 * minute).total;
      if (attempts >= 20) return null;
      this.db.prepare("UPDATE messages SET status = 'sending', started_at = ?, updated_at = ? WHERE id = ?").run(now, now, item.id);
      return item;
    });
  }

  registerProviderId(id, providerId) {
    this.db.prepare("UPDATE messages SET provider_id = ? WHERE id = ? AND status = 'sending'").run(providerId, id);
  }

  finish(item, status, detail = null) {
    const result = this.db.prepare("UPDATE messages SET status = ?, detail = ?, content = NULL, updated_at = ? WHERE id = ? AND status = 'sending'")
      .run(status, detail, Date.now(), item.id);
    if (result.changes) this.event(item.connection_id, "service", "message_" + status, detail || item.id);
    return Boolean(result.changes);
  }

  delivery(connectionId, providerId, status, detail = null) {
    const result = this.db.prepare(`UPDATE messages SET status = ?, detail = ?, content = NULL, updated_at = ?
      WHERE connection_id = ? AND provider_id = ? AND
        (status IN ('sending', 'sent', 'unknown') OR (status = 'accepted' AND ? != 'accepted'))`)
      .run(status, detail, Date.now(), connectionId, providerId, status);
    if (result.changes) this.event(connectionId, "service", "message_" + status, detail);
    return Boolean(result.changes);
  }

  lastMessageStatus() {
    return this.db.prepare("SELECT status FROM messages ORDER BY created_at DESC LIMIT 1").get()?.status;
  }

  summary() {
    return {
      recipients: this.db.prepare("SELECT id, name, phone FROM recipients ORDER BY name LIMIT 500").all(),
      messages: this.db.prepare(`SELECT m.id, m.status, m.detail, m.created_at, c.label AS connection,
        COALESCE(NULLIF(r.name, ''), '+' || r.phone) AS recipient
        FROM messages m JOIN connections c ON c.id = m.connection_id JOIN recipients r ON r.id = m.recipient_id
        ORDER BY m.created_at DESC LIMIT 50`).all(),
      events: this.db.prepare(`SELECT e.id, e.kind, e.detail, e.created_at, c.label AS connection
        FROM events e LEFT JOIN connections c ON c.id = e.connection_id ORDER BY e.id DESC LIMIT 50`).all(),
    };
  }
}
