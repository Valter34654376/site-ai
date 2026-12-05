import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { Connections } from "./connections.js";
import { startActivityNotifications } from "./notifications.js";
import { PhoneAlerts } from "./phone-alerts.js";
import { ApiError, phoneNumber, Store } from "./store.js";

process.umask(0o077);
const env = process.env;
const dataPath = resolve(env.WA_DATA_PATH || "./data");
if (env.RAILWAY_PROJECT_ID && (!env.RAILWAY_VOLUME_MOUNT_PATH || resolve(env.RAILWAY_VOLUME_MOUNT_PATH) !== dataPath)) {
  throw new Error("Monte o volume da Railway no diretório WA_DATA_PATH.");
}
const panelOrigin = new URL(env.PANEL_ORIGIN).origin;
const supabase = new URL(env.SUPABASE_URL);
const publishableKey = env.SUPABASE_PUBLISHABLE_KEY;
if (supabase.protocol !== "https:" || !publishableKey?.startsWith("sb_publishable_")) throw new Error("Configuração da autenticação ausente.");
if (!/^[a-f0-9]{64}$/i.test(env.WA_INTERNAL_TOKEN || "")) throw new Error("Defina WA_INTERNAL_TOKEN com 32 bytes aleatórios.");
const sender = env.WA_SENDER_NUMBER || env.WA_TEST_NUMBER;
const senderNumber = sender ? phoneNumber(sender) : null;
const defaultRecipient = env.WA_NOTIFY_TARGET ? phoneNumber(env.WA_NOTIFY_TARGET) : senderNumber;
mkdirSync(dataPath, { recursive: true, mode: 0o700 });
const store = new Store(join(dataPath, "whatsapp.sqlite"), env.WA_STORAGE_KEY);
store.migrateNotificationRecipients(defaultRecipient);
const connections = new Connections(store, senderNumber);
const phoneAlerts = new PhoneAlerts(store, {
  owner: env.WA_PUSH_OWNER, publicKey: env.WA_PUSH_PUBLIC_KEY, privateKey: env.WA_PUSH_PRIVATE_KEY, origin: panelOrigin,
});

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const minute = 60_000;
const calls = new Map();
const maxBody = 8192;

function limit(key, maximum) {
  const now = Date.now();
  const interval = Math.floor(now / minute);
  const current = calls.get(key);
  const count = (current?.interval === interval ? current.count : 0) + 1;
  if (count > maximum) throw new ApiError(429, "Muitas solicitações. Aguarde um minuto.");
  calls.set(key, { interval, count });
}
setInterval(() => {
  const interval = Math.floor(Date.now() / minute);
  for (const [key, value] of calls) if (value.interval < interval) calls.delete(key);
}, minute).unref();

async function panelAdmin(request) {
  const token = request.headers["x-solar-session"];
  if (typeof token !== "string" || !/^[A-Za-z0-9_=-]{16,160}$/.test(token)) throw new ApiError(401, "Entre no painel para continuar.");
  let response;
  try {
    response = await fetch(new URL("/rest/v1/rpc/so_local_session", supabase), {
      method: "POST",
      headers: { apikey: publishableKey, authorization: `Bearer ${publishableKey}`, "content-type": "application/json" },
      body: JSON.stringify({ p_token: token }),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new ApiError(503, "A autenticação está indisponível no momento.");
  }
  if (!response.ok) throw new ApiError(503, "Não foi possível validar a sessão.");
  const result = await response.json();
  if (!result?.ok || !result?.user?.id) throw new ApiError(401, "Sessão encerrada. Entre novamente no painel.");
  if (result.user.role !== "admin") throw new ApiError(403, "Área disponível apenas para administradores.");
  return String(result.user.id);
}

function secretMatches(value) {
  if (typeof value !== "string" || !/^Bearer [a-f0-9]{64}$/i.test(value)) return false;
  return timingSafeEqual(Buffer.from(value.slice(7), "hex"), Buffer.from(env.WA_INTERNAL_TOKEN, "hex"));
}

async function jsonBody(request) {
  if (request.headers["content-type"]?.split(";", 1)[0] !== "application/json") {
    throw new ApiError(415, "Envie JSON.");
  }
  if (Number(request.headers["content-length"] || 0) > maxBody) throw new ApiError(413, "Solicitação muito grande.");
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maxBody) throw new ApiError(413, "Solicitação muito grande.");
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("invalid");
    return data;
  } catch {
    throw new ApiError(400, "JSON inválido.");
  }
}

function cleanText(value, length) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > length) throw new ApiError(400, `Preencha o campo com até ${length} caracteres.`);
  return value.trim();
}

function identifier(value) {
  if (typeof value !== "string" || !uuid.test(value)) throw new ApiError(400, "Identificador inválido.");
  return value.toLowerCase();
}

function enqueue(body, actor) {
  return store.queue({
    connectionId: identifier(body.connectionId),
    recipientId: identifier(body.recipientId),
    requestKey: identifier(body.requestKey),
    text: cleanText(body.text, 500),
    actor,
    senderNumber,
  });
}

const actions = new Map([
  ["/api/whatsapp/connections", (body, actor) => store.addConnection(cleanText(body.label, 64), actor)],
  ["/api/whatsapp/connect", (body, actor) => connections.start(identifier(body.id), actor)],
  ["/api/whatsapp/disconnect", (body, actor) => connections.disconnect(identifier(body.id), actor)],
  ["/api/whatsapp/recipients", (body, actor) => store.addRecipient(cleanText(body.name, 80), phoneNumber(body.phone), actor)],
  ["/api/whatsapp/notification-recipients", (body, actor) => {
    if (body.authorized !== true) throw new ApiError(400, "Confirme a autorização do contato para receber os avisos.");
    return store.enableNotificationRecipient(phoneNumber(body.phone), actor, senderNumber);
  }],
  ["/api/whatsapp/remove-notification-recipient", (body, actor) => store.disableNotificationRecipient(phoneNumber(body.phone), actor)],
  ["/api/whatsapp/messages", enqueue],
  ["/api/whatsapp/push-subscribe", (body, actor) => phoneAlerts.subscribe(actor, body)],
  ["/api/whatsapp/push-unsubscribe", (body, actor) => phoneAlerts.unsubscribe(actor, body.endpoint)],
  ["/api/whatsapp/push-test", (body, actor) => phoneAlerts.test(actor, body.endpoint)],
]);

function send(response, status, payload) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store, private",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(payload));
}

const server = createServer({ requestTimeout: 15_000, headersTimeout: 8000, maxHeaderSize: 8192 }, async (request, response) => {
  const path = request.url;
  try {
    if (request.method === "GET" && path === "/health") return send(response, 200, { ok: true });
    limit("all", 360);
    if (request.method === "POST" && path === "/internal/messages") {
      if (!secretMatches(request.headers.authorization)) throw new ApiError(403, "Acesso negado.");
      limit("internal", 30);
      return send(response, 202, enqueue(await jsonBody(request), "internal"));
    }
    const read = request.method === "GET" && ["/api/whatsapp/state", "/api/whatsapp/push"].includes(path);
    const action = request.method === "POST" ? actions.get(path) : null;
    if (!read && !action) throw new ApiError(404, "Rota não encontrada.");
    if ((request.headers.origin && request.headers.origin !== panelOrigin) || (action && request.headers.origin !== panelOrigin)) {
      throw new ApiError(403, "Origem inválida.");
    }
    const actor = await panelAdmin(request);
    if (read) {
      limit(`read:${actor}`, 40);
      if (path.endsWith("/push")) {
        phoneAlerts.requireOwner(actor);
        return send(response, 200, { publicKey: phoneAlerts.publicKey });
      }
      return send(response, 200, connections.snapshot());
    }
    limit(`write:${actor}`, 12);
    const result = await action(await jsonBody(request), actor);
    return send(response, path.endsWith("/messages") ? 202 : 200, result ?? { ok: true });
  } catch (error) {
    if (error instanceof ApiError) return send(response, error.status, { error: error.message });
    console.error("Falha interna na central de WhatsApp.");
    return send(response, 500, { error: "Não foi possível concluir a operação." });
  }
});

const senderLabel = env.WA_SENDER_LABEL?.trim();
if (senderLabel && senderNumber) {
  const existing = store.connections();
  if (existing.length < 5 && !existing.some(row => row.label === senderLabel)) {
    store.addConnection(cleanText(senderLabel, 64), "service");
  }
}
connections.restore();
const stopPhoneAlerts = phoneAlerts.start();
const stopActivityNotifications = startActivityNotifications({
  store, phoneAlerts, supabase, publishableKey, senderNumber, token: env.WA_NOTIFY_TOKEN,
});
server.listen(Number(env.PORT || 8080), "::", () => console.log("Central de WhatsApp pronta."));
function shutdown() {
  stopActivityNotifications();
  stopPhoneAlerts();
  connections.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
