import { bindPhoneAlerts } from "./phone-alerts.js";

const statusLabels = {
  disconnected: "Desconectada", connecting: "Conectando", pairing: "Aguardando leitura",
  verifying: "Conferindo número", reconnecting: "Reconectando", connected: "Conectada", error: "Erro de conexão",
  queued: "Na fila", sending: "Aguardando WhatsApp", sent: "Submetida sem confirmação", accepted: "Aceita pelo WhatsApp", delivered: "Entrega confirmada",
  failed: "Falhou", unknown: "Resultado incerto", cancelled: "Cancelado",
};

const eventLabels = {
  connection_added: "Conexão cadastrada", connecting: "Início da conexão", pairing: "QR Code disponível",
  reconnecting: "Tentativa de reconexão", connected: "Número vinculado", disconnected: "Sessão desconectada",
  connection_error: "Falha de conexão", unlink_on_phone: "Remoção no aparelho pendente",
  recipient_added: "Destinatário cadastrado", message_queued: "Mensagem entrou na fila",
  notification_recipient_changed: "Destinatário dos avisos alterado",
  message_sent: "Mensagem submetida", message_accepted: "WhatsApp aceitou a mensagem", message_delivered: "Entrega confirmada",
  message_unknown: "Envio sem confirmação", message_failed: "Envio recusado",
};

const reasons = {
  numero_nao_autorizado: "O WhatsApp não confirmou o número autorizado", qr_expirado: "Tempo para leitura encerrado",
  identidade_indisponivel: "A conferência do número ficou indisponível. Tente novamente.",
  armazenamento: "Erro de armazenamento", conexao: "Erro do provedor",
  tentativas_esgotadas: "Limite de tentativas atingido", sessao_indisponivel: "Vinculação necessária",
  desconectado: "Sessão desconectada", interrupcao: "Serviço reiniciado durante o envio",
  resposta_indisponivel: "Não foi possível confirmar o envio", sem_confirmacao_whatsapp: "O WhatsApp ainda não confirmou este envio",
  recusa_whatsapp: "O WhatsApp recusou este envio", destino_nao_autorizado: "Destino bloqueado",
  destino_alterado: "Contato anterior substituído", destino_sem_whatsapp: "O WhatsApp não encontrou este número",
  consulta_destino_indisponivel: "Não foi possível conferir o destinatário no WhatsApp",
};

function describeReason(reason) {
  const code = /^recusa_(\d{3,4})$/.exec(reason || "")?.[1];
  return code ? `O WhatsApp recusou este envio (código ${code}).` : reasons[reason];
}

const date = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "short",
});

export function renderWhatsApp(allowed) {
  if (!allowed) return '<div class="card"><h1>WhatsApp</h1><p class="muted">Área disponível apenas para administradores.</p></div>';
  return `<section class="wa-page" aria-labelledby="wa-title">
    <header class="top"><div><h1 id="wa-title">WhatsApp</h1><p class="muted">Avisos de contratos, pagamentos e eventos do Solar Opará.</p></div></header>
    <div class="wa-status" data-wa-status role="status">Carregando a central…</div>
    <section class="card wa-phone-alerts" aria-labelledby="wa-phone-title" data-phone-alerts hidden>
      <div><h2 id="wa-phone-title">Alertas no celular</h2><p class="muted" data-phone-status role="status"></p></div>
      <div class="wa-phone-actions">
        <button type="button" class="btn" data-phone-activate hidden>Ativar neste aparelho</button>
        <button type="button" class="btn" data-phone-test hidden>Testar alerta</button>
        <button type="button" class="btn gray" data-phone-deactivate hidden>Desativar neste aparelho</button>
      </div>
    </section>
    <div class="wa-layout">
      <section class="card wa-connections" aria-labelledby="wa-connections">
        <h2 id="wa-connections">WhatsApp remetente</h2>
        <form class="wa-create" data-wa-form="connections">
          <label>Nome da conexão<input name="label" required maxlength="64" placeholder="Ex. WhatsApp da loja"></label>
          <button class="btn" type="submit">Adicionar conexão</button>
        </form>
        <p class="muted" data-wa-empty>Nenhuma conexão cadastrada.</p>
        <ul class="wa-connection-list" data-wa-connections></ul>
      </section>
      <div class="wa-forms">
        <section class="card" aria-labelledby="wa-recipients">
          <h2 id="wa-recipients">Quem recebe os avisos</h2>
          <p class="muted wa-send-hint" data-wa-current-recipient role="status"></p>
          <form data-wa-form="notification-recipient">
            <label>Contato<select name="recipientId" required><option value="">Selecione</option></select></label>
            <button class="btn" type="submit" disabled>Salvar destinatário</button>
          </form>
          <details class="wa-add-recipient">
            <summary>Cadastrar outro contato</summary>
            <form data-wa-form="recipients">
              <label>Nome<input name="name" required maxlength="80"></label>
              <label>Número com DDI e DDD<input name="phone" type="tel" required maxlength="25" placeholder="+55"></label>
              <button class="btn gray" type="submit">Cadastrar contato</button>
            </form>
          </details>
        </section>
        <section class="card" aria-labelledby="wa-send">
          <h2 id="wa-send">Envio de teste</h2>
          <p class="muted wa-send-hint" data-wa-send-hint hidden></p>
          <form data-wa-form="messages">
            <label>Conexão<select name="connectionId" required><option value="">Selecione</option></select></label>
            <label>Destinatário<select name="recipientId" required><option value="">Selecione</option></select></label>
            <label>Mensagem<textarea name="text" required maxlength="500" rows="3"></textarea></label>
            <button class="btn" type="submit" disabled>Adicionar à fila</button>
          </form>
        </section>
      </div>
    </div>
    <section class="card wa-history" aria-labelledby="wa-history-title">
      <h2 id="wa-history-title">Fila e histórico de envios</h2>
      <div data-wa-history></div>
    </section>
    <section class="card wa-history" aria-labelledby="wa-events-title">
      <h2 id="wa-events-title">Atividade da central</h2>
      <div data-wa-events></div>
    </section>
  </section>`;
}

export function bindWhatsApp(page, { sessionToken, esc, notify }) {
  const find = selector => page.querySelector(selector);
  const status = find("[data-wa-status]");
  const send = find('[data-wa-form="messages"]');
  const recipientForm = find('[data-wa-form="notification-recipient"]');
  const recipientSelect = recipientForm.elements.recipientId;
  const recipientButton = recipientForm.querySelector("button");
  let timer, pending, snapshot, latest;
  let pendingRecipientId;
  const setStatus = text => { if (status.textContent !== text) status.textContent = text; };

  async function api(action, values) {
    const response = await fetch("/api/whatsapp/" + action, {
      method: values ? "POST" : "GET",
      headers: { "X-Solar-Session": sessionToken, ...(values ? { "Content-Type": "application/json" } : {}) },
      body: values ? JSON.stringify(values) : undefined,
      cache: "no-store",
      signal: AbortSignal.timeout(12_000),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error || "Central indisponível. Tentando reconectar.");
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function updateSelect(select, options, text, initial = "") {
    const saved = select.value;
    select.innerHTML = '<option value="">Selecione</option>' + options
      .map(item => `<option value="${esc(item.id)}">${esc(text(item))}</option>`).join("");
    if (options.some(item => item.id === saved)) select.value = saved;
    else if (options.some(item => item.id === initial)) select.value = initial;
    else if (options.length === 1) select.value = options[0].id;
  }

  const contactLabel = item => `${item.name} (+${item.phone})`;

  function updateRecipientButton() {
    const selected = latest?.recipients.find(item => item.id === recipientSelect.value);
    recipientButton.disabled = !selected || selected.phone === latest.recipientNumber || !latest.senderNumber;
  }

  function render(data) {
    data.senderNumber ??= data.testNumber;
    data.recipientNumber ??= data.testNumber;
    latest = data;
    const linked = data.connections.some(item => item.status === "connected" && item.phone === data.senderNumber);
    setStatus(data.senderNumber
      ? `Remetente +${data.senderNumber} · ${linked ? "Conectado" : "Aguardando vinculação"}`
      : "Aguardando a configuração do WhatsApp remetente.");
    const serialized = JSON.stringify(data);
    if (serialized === snapshot) return;
    snapshot = serialized;
    find("[data-wa-empty]").hidden = data.connections.length > 0;
    find("[data-wa-connections]").innerHTML = data.connections.map(item => {
      const qr = typeof item.qr === "string" && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(item.qr) ? item.qr : null;
      const active = Boolean(item.enabled);
      const action = active || item.status === "error" ? `<button type="button" class="btn gray" data-wa-action="disconnect" data-wa-id="${esc(item.id)}">Desconectar</button>` : "";
      const connect = active ? "" : `<button type="button" class="btn" data-wa-action="connect" data-wa-id="${esc(item.id)}"${data.senderNumber ? "" : " disabled"}>${item.status === "error" ? "Tentar novamente" : "Gerar QR Code"}</button>`;
      return `<li class="wa-connection">
        <div class="wa-connection-head"><div><strong>${esc(item.label)}</strong>${item.phone ? `<span>+${esc(item.phone)}</span>` : ""}</div>
        <span class="wa-badge" data-state="${esc(item.status)}">${esc(statusLabels[item.status] || item.status)}</span></div>
        ${qr ? `<figure class="wa-qr"><img src="${qr}" width="224" height="224" alt="QR Code de vinculação"><figcaption>No WhatsApp +${esc(data.senderNumber)}, abra Aparelhos conectados e escaneie este código.</figcaption></figure>` : ""}
        ${connect || action ? `<div class="wa-actions">${connect}${action}</div>` : ""}
      </li>`;
    }).join("");
    const eligible = data.connections.filter(item => item.enabled && item.phone === data.senderNumber);
    const recipients = data.recipients.filter(item => item.phone === data.recipientNumber);
    const selectedContact = recipients[0];
    find("[data-wa-current-recipient]").textContent = selectedContact ? `Recebendo avisos · ${contactLabel(selectedContact)}`
      : data.recipientNumber ? `Número configurado · +${data.recipientNumber}` : "Escolha quem vai receber os avisos automáticos.";
    updateSelect(recipientSelect, data.recipients.filter(item => item.phone !== data.senderNumber), contactLabel, selectedContact?.id);
    if (pendingRecipientId && data.recipients.some(item => item.id === pendingRecipientId)) {
      recipientSelect.value = pendingRecipientId;
      pendingRecipientId = null;
    }
    if (!recipientForm.dataset.saving) updateRecipientButton();
    const hint = find("[data-wa-send-hint]");
    const awaiting = data.connections.some(item => item.status === "verifying");
    hint.textContent = awaiting ? "Aguarde enquanto o WhatsApp confirma o número."
      : !eligible.length ? "Vincule a conexão por QR Code para liberar o envio."
      : !recipients.length ? "Cadastre o contato que receberá os avisos."
      : !eligible.some(item => item.status === "connected") ? "A fila enviará a mensagem quando a conexão voltar."
      : data.senderNumber === data.recipientNumber ? "Confira o teste na conversa Mensagem para você."
      : "Confira a entrega na conversa com o WhatsApp remetente.";
    hint.hidden = !data.senderNumber;
    updateSelect(send.elements.connectionId, eligible, item => item.label);
    updateSelect(send.elements.recipientId, recipients, contactLabel);
    if (!send.dataset.sending) send.querySelector("button").disabled = !eligible.length || !recipients.length;
    find("[data-wa-history]").innerHTML = data.messages.length ? `<ul class="wa-entries">${data.messages.map(item => `<li>
      <div><strong>${esc(item.recipient)}</strong><span>${esc(item.connection)} · ${date.format(item.created_at)}</span>
      ${describeReason(item.detail) ? `<span>${esc(describeReason(item.detail))}</span>` : ""}</div>
      <span class="wa-badge" data-state="${esc(item.status)}">${esc(statusLabels[item.status] || item.status)}</span></li>`).join("")}</ul>` :
      '<p class="muted">Nenhum envio registrado.</p>';
    find("[data-wa-events]").innerHTML = data.events.length ? `<ul class="wa-entries">${data.events.map(item => `<li>
      <div><strong>${esc(eventLabels[item.kind] || item.kind)}</strong><span>${item.connection ? esc(item.connection) + " · " : ""}${date.format(item.created_at)}</span></div>
      ${describeReason(item.detail) ? `<span>${esc(describeReason(item.detail))}</span>` : ""}</li>`).join("")}</ul>` :
      '<p class="muted">Nenhuma atividade registrada.</p>';
  }

  async function refresh() {
    clearTimeout(timer);
    if (!page.isConnected) return;
    if (!pending && !document.hidden) {
      pending = true;
      try {
        const data = await api("state");
        if (page.isConnected) render(data);
      } catch (error) {
        setStatus(error.message);
      } finally {
        pending = false;
      }
    }
    if (page.isConnected) timer = setTimeout(refresh, 3500);
  }

  for (const form of page.querySelectorAll("[data-wa-form]")) {
    form.onsubmit = async event => {
      event.preventDefault();
      const button = form.querySelector('[type="submit"]');
      if (button.disabled) return;
      const values = Object.fromEntries(new FormData(form));
      const type = form.dataset.waForm;
      if (type === "messages") {
        values.requestKey = form.dataset.requestKey ||= crypto.randomUUID();
        form.dataset.sending = "1";
      }
      if (type === "notification-recipient") {
        const contact = latest.recipients.find(item => item.id === values.recipientId);
        if (!contact || !confirm(`Confirma que ${contactLabel(contact)} autorizou receber os avisos do painel? Envios pendentes para o contato anterior serão cancelados.`)) return;
        values.authorized = true;
        form.dataset.saving = "1";
      }
      button.disabled = true;
      try {
        const result = await api(type, values);
        form.reset();
        delete form.dataset.requestKey;
        if (type === "recipients") {
          pendingRecipientId = result.id;
          form.closest("details").open = false;
        }
        notify(type === "messages" ? (result.duplicate ? "Envio já registrado." : "Mensagem adicionada à fila.")
          : type === "notification-recipient" ? "Destinatário dos avisos atualizado." : "Cadastro concluído.");
      } catch (error) {
        notify(error.message);
      } finally {
        delete form.dataset.sending;
        delete form.dataset.saving;
        if (type === "notification-recipient") updateRecipientButton();
        else button.disabled = type === "messages" && (!latest?.connections.some(item => item.enabled && item.phone === latest.senderNumber)
          || !latest?.recipients.some(item => item.phone === latest.recipientNumber));
        snapshot = null;
        refresh();
      }
    };
  }
  recipientSelect.onchange = updateRecipientButton;
  send.oninput = () => { if (!send.dataset.sending) delete send.dataset.requestKey; };

  page.onclick = async event => {
    const button = event.target.closest("[data-wa-action]");
    if (!button || button.disabled) return;
    const action = button.dataset.waAction;
    if (action === "disconnect" && !confirm("Desconectar o WhatsApp e cancelar os envios ainda na fila?")) return;
    button.disabled = true;
    try {
      const result = await api(action, { id: button.dataset.waId });
      if (action === "disconnect") notify(result.revoked ? "Dispositivo desconectado." : "Sessão local encerrada. Confira o aparelho na lista do WhatsApp.");
    } catch (error) {
      notify(error.message);
    } finally {
      button.disabled = false;
      refresh();
    }
  };

  refresh();
  bindPhoneAlerts(find("[data-phone-alerts]"), api).catch(() => {});
}
