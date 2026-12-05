import { ApiError } from "./store.js";

const currency = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const localDay = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeZone: "America/Sao_Paulo" });
const calendarDay = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeZone: "UTC" });
const eventKey = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

const display = (value, limit = 84) => String(value ?? "").replace(/[\x00-\x1F\x7F*_~`]/g, " ").replace(/\s+/g, " ").trim().slice(0, limit);
const day = (value, dateOnly = true) => {
  if (!value) return null;
  const date = new Date(dateOnly ? `${value}T00:00:00Z` : value);
  return Number.isNaN(date.getTime()) ? null : (dateOnly ? calendarDay : localDay).format(date);
};

const activityTypes = {
  contract_created: { title: "Novo contrato", icon: "📄", intro: "Um contrato foi registrado no painel." },
  payment_confirmed: { title: "Pagamento confirmado", icon: "✅", intro: "Um recebimento foi confirmado no painel." },
  booking_approved: { title: "Solicitação de evento aprovada", icon: "📅", intro: "A reserva foi aprovada no painel." },
  contract_cancelled: { title: "Contrato cancelado", icon: "⚠️", intro: "Um contrato teve a situação alterada para cancelado.", reason: true },
  booking_cancelled: { title: "Reserva cancelada", icon: "⚠️", intro: "Uma reserva aprovada foi cancelada.", reason: true },
  booking_rejected: { title: "Solicitação de evento recusada", icon: "⚠️", intro: "Uma solicitação de evento foi recusada.", reason: true },
  payment_reversed: { title: "Pagamento estornado", icon: "↩️", intro: "Um recebimento foi estornado.", reason: true },
};

export function activityMessage(kind, payload, recipientName = "") {
  const type = Object.hasOwn(activityTypes, kind) ? activityTypes[kind] : null;
  if (!type || !payload || typeof payload !== "object") throw new Error("Evento de WhatsApp inválido.");
  const amount = payload.amount != null ? Number(payload.amount) : NaN;
  const fields = [
    ["Cliente", display(payload.client)],
    ["Evento", display(payload.event)],
    ["Data do evento", day(payload.event_date)],
    [kind === "payment_reversed" ? "Valor estornado" : "Valor", Number.isFinite(amount) ? currency.format(amount) : null],
    ["Forma de pagamento", display(payload.method)],
    ["Recebido em", day(payload.paid_at, false)],
    ["Motivo", type.reason ? display(payload.reason, 300) || "Não informado no registro." : null],
  ];
  const name = display(recipientName);
  const greeting = name ? `Olá, ${name}! ${type.intro}` : type.intro;
  return ["☀️ *Solar Opará Eventos*", `${type.icon} *${type.title}*`, "", greeting, "",
    ...fields.filter(([, value]) => value).map(([label, value]) => `*${label}* · ${value}`)].join("\n").trimEnd();
}

export function startActivityNotifications({ store, phoneAlerts, supabase, publishableKey, senderNumber, token }) {
  if (!token) return () => {};
  if (!/^[a-f0-9]{64}$/.test(token) || !senderNumber) {
    console.warn("Avisos automáticos do WhatsApp aguardam configuração do remetente autorizado.");
    return () => {};
  }
  const endpoint = new URL("/rest/v1/rpc/so_whatsapp_dispatch_activities", supabase);
  let busy = false;
  let stopped = false;
  let validated = false;
  let unavailable = false;

  async function dispatch(ids = []) {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { apikey: publishableKey, "content-type": "application/json" },
      body: JSON.stringify({ p_key: token, p_ack: ids }),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("Fila do Supabase indisponível.");
    const data = await response.json();
    if (!Array.isArray(data)) throw new Error("Resposta de fila inesperada.");
    if (!validated || unavailable) console.info("WhatsApp: fila de avisos autorizada.");
    validated = true;
    unavailable = false;
    return data;
  }

  async function tick() {
    if (stopped || busy) return;
    busy = true;
    const ack = [];
    try {
      try {
        const events = await dispatch();
        const recipients = store.notificationRecipients();
        for (const event of events) {
          if (stopped) break;
          if (!eventKey.test(event.id)) throw new Error("Chave de evento inválida.");
          const deliveries = recipients.map(({ phone, name }) => ({ phone, text: activityMessage(event.kind, event.payload, name) }));
          if (store.stageActivity(event.id, deliveries)) {
            console.info(`WhatsApp: aviso ${event.kind} recebido pela central; ${deliveries.length} destinatário(s).`);
          }
          phoneAlerts.enqueue(event.id, event.kind);
          ack.push(event.id);
        }
      } finally {
        if (ack.length) await dispatch(ack);
      }
    } catch {
      if (!unavailable) console.warn("WhatsApp: fila de avisos temporariamente indisponível.");
      unavailable = true;
    }
    try {
      const connection = !stopped && store.connections().find(row => row.enabled && row.phone === senderNumber && row.status === "connected");
      if (connection) store.flushActivities(connection.id, senderNumber);
    } catch (error) {
      if (!(error instanceof ApiError && [409, 429].includes(error.status))) console.warn("WhatsApp: transferência de avisos pendente.");
    } finally {
      busy = false;
    }
  }

  const timer = setInterval(tick, 10_000);
  timer.unref();
  void tick();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
