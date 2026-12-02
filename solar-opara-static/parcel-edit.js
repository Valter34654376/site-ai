export function computeReceivableStatus(amountCents, paidCents) {
  if (paidCents >= amountCents) return "paid";
  if (paidCents > 0) return "partial";
  return "pending";
}

function isValidIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.toISOString().slice(0, 10) === value;
}

export function validateParcelEdit({ description, amount, dueDate, status }, paidCents, formatMoney = v => `R$ ${Number(v).toFixed(2)}`) {
  const cleanDescription = String(description ?? "").trim();
  if (!cleanDescription) return { ok: false, error: "Informe a descrição da parcela." };
  if (cleanDescription.length > 200) return { ok: false, error: "A descrição deve ter no máximo 200 caracteres." };

  const cleanDate = String(dueDate ?? "").trim();
  if (!isValidIsoDate(cleanDate)) return { ok: false, error: "Informe uma data de vencimento válida." };

  const rawAmount = typeof amount === "string" ? amount.trim().replace(",", ".") : amount;
  const numericAmount = Number(rawAmount);
  const amountCents = Math.round(numericAmount * 100);
  if (!Number.isFinite(numericAmount) || Math.abs(numericAmount * 100 - amountCents) > 1e-6 || amountCents < 1) {
    return { ok: false, error: "Informe um valor válido com até duas casas decimais." };
  }
  if (amountCents < paidCents) {
    return {
      ok: false,
      error: `O valor da parcela não pode ser menor que o total já recebido (${formatMoney(paidCents / 100)}).`,
    };
  }

  const mode = status === "cancelled" ? "cancelled" : "active";

  return {
    ok: true,
    description: cleanDescription,
    dueDate: cleanDate,
    amountCents,
    amount: amountCents / 100,
    mode,
  };
}

export async function saveParcelEdit({ client, audit, receivableId, input, formatMoney }) {
  const [{ data: rec, error: recErr }, { data: payments, error: payErr }, { data: activeLinks, error: linkErr }] = await Promise.all([
    client.from("so_receivables").select("id,contract_id,description,amount,due_date,status,is_entry,so_contracts(status)").eq("id", receivableId).single(),
    client.from("so_payments").select("id,amount").eq("receivable_id", receivableId).eq("reversed", false),
    client.from("so_online_checkouts").select("receivable_id,state").in("state", ["preparing", "open", "review"]).eq("receivable_id", receivableId),
  ]);

  if (recErr || payErr || linkErr || !rec) {
    throw new Error(recErr?.message || payErr?.message || linkErr?.message || "Parcela não encontrada.");
  }
  if (activeLinks?.length) {
    throw new Error("Esta parcela possui link de pagamento online ativo. Resolva o link antes de editar.");
  }
  if (rec.so_contracts?.status === "cancelled") {
    throw new Error("Esta parcela pertence a um contrato cancelado e não pode ser editada.");
  }

  const paidCents = (payments || []).reduce((sum, item) => sum + Math.round(Number(item.amount) * 100), 0);
  const validated = validateParcelEdit(input, paidCents, formatMoney);
  if (!validated.ok) throw new Error(validated.error);

  const status = validated.mode === "cancelled"
    ? "cancelled"
    : computeReceivableStatus(validated.amountCents, paidCents);

  const prevCents = Math.round(Number(rec.amount) * 100);
  const unchanged =
    validated.description === String(rec.description ?? "").trim() &&
    validated.dueDate === String(rec.due_date ?? "") &&
    validated.amountCents === prevCents &&
    status === rec.status;

  if (unchanged) return { ok: true, unchanged: true };

  const { data: updatedRows, error: updateError } = await client
    .from("so_receivables")
    .update({
      description: validated.description,
      amount: validated.amount,
      due_date: validated.dueDate,
      status,
    })
    .eq("id", receivableId)
    .select("id");

  if (updateError) throw new Error(updateError.message);
  if (!updatedRows?.length) {
    throw new Error("Não foi possível atualizar a parcela (registro não encontrado ou sem permissão no banco).");
  }

  let auditError = null;
  try {
    await audit("update", "receivable", receivableId, {
      contract_id: rec.contract_id,
      previous: {
        description: rec.description,
        amount: prevCents / 100,
        due_date: rec.due_date,
        status: rec.status,
      },
      current: {
        description: validated.description,
        amount: validated.amount,
        due_date: validated.dueDate,
        status,
      },
    });
  } catch (err) {
    auditError = err;
  }

  return {
    ok: true,
    unchanged: false,
    status,
    amount: validated.amount,
    dueDate: validated.dueDate,
    description: validated.description,
    auditError,
  };
}

export async function openEditParcelModal(dialog, receivableId, { client, audit, esc, money, toast, refresh }) {
  if (!dialog || dialog.open) return;

  const setCloseHandler = () => {
    const closeBtn = dialog.querySelector("[data-close-parcel]");
    if (closeBtn) closeBtn.onclick = () => dialog.close();
  };

  dialog.innerHTML = '<h2 id="parcelEditTitle">Carregando parcela…</h2><button type="button" class="btn gray" data-close-parcel>Fechar</button>';
  setCloseHandler();
  dialog.oncancel = null;
  dialog.showModal();

  const [{ data: r, error: recErr }, { data: p, error: payErr }, { data: activeLinks, error: linkErr }] = await Promise.all([
    client.from("so_receivables").select("*,so_contracts(event_name,payment_terms,status,so_clients(name))").eq("id", receivableId).single(),
    client.from("so_payments").select("id,amount").eq("receivable_id", receivableId).eq("reversed", false),
    client.from("so_online_checkouts").select("receivable_id,state").in("state", ["preparing", "open", "review"]).eq("receivable_id", receivableId),
  ]);

  if (!dialog.open || !dialog.isConnected) return;

  if (activeLinks?.length) {
    dialog.innerHTML = `<h2 id="parcelEditTitle">Esta parcela tem cobrança online</h2>
      <p>Resolva ou aguarde o link de pagamento online em Cobranças antes de editar a parcela.</p>
      <button type="button" class="btn gray" data-close-parcel>Fechar</button>`;
    setCloseHandler();
    return;
  }

  if (recErr || payErr || linkErr || !r) {
    dialog.innerHTML = `<h2 id="parcelEditTitle">${esc(recErr?.message || payErr?.message || linkErr?.message || "Parcela não encontrada.")}</h2>
      <button type="button" class="btn gray" data-close-parcel>Fechar</button>`;
    setCloseHandler();
    return;
  }

  if (r.so_contracts?.status === "cancelled") {
    dialog.innerHTML = `<h2 id="parcelEditTitle">Contrato cancelado</h2>
      <p>Esta parcela pertence a um contrato cancelado e não pode ser editada.</p>
      <button type="button" class="btn gray" data-close-parcel>Fechar</button>`;
    setCloseHandler();
    return;
  }

  const paidCents = (p || []).reduce((sum, item) => sum + Math.round(Number(item.amount) * 100), 0);
  const minAmount = Math.max(1, paidCents) / 100;
  const kindLabel = r.is_entry ? "Entrada do contrato" : "Parcela do contrato";
  const isCancelled = r.status === "cancelled";

  dialog.innerHTML = `<h2 id="parcelEditTitle">Editar parcela</h2>
    <p><b>Cliente:</b> ${esc(r.so_contracts?.so_clients?.name || "—")}</p>
    <p><b>Evento:</b> ${esc(r.so_contracts?.event_name || "—")} · <span class="muted">${esc(kindLabel)} · ${esc(r.so_contracts?.payment_terms || "PIX")}</span></p>
    ${paidCents > 0 ? `<p class="muted">Já recebido nesta parcela: <b>${esc(money(paidCents / 100))}</b>. O valor mínimo permitido é ${esc(money(minAmount))}.</p>` : ""}
    <form id="pef" class="form">
      <label class="full">Descrição<input name="description" maxlength="200" required value="${esc(r.description || "")}"></label>
      <label>Valor (R$)<input type="number" inputmode="decimal" step="0.01" min="${minAmount.toFixed(2)}" name="amount" required value="${Number(r.amount || 0).toFixed(2)}"></label>
      <label>Vencimento<input type="date" name="due_date" required value="${esc(r.due_date || "")}"></label>
      <label class="full">Situação da parcela<select name="status">
        <option value="active"${!isCancelled ? " selected" : ""}>Ativa (status calculado pelos recebimentos)</option>
        <option value="cancelled"${isCancelled ? " selected" : ""}>Cancelada</option>
      </select></label>
      <p class="full" role="alert" id="parcelError" hidden></p>
      <div class="full row">
        <button class="btn" type="submit">Salvar alterações</button>
        <button type="button" class="btn gray" data-close-parcel>Cancelar</button>
      </div>
    </form>`;
  setCloseHandler();

  const form = dialog.querySelector("#pef");
  const errorBox = dialog.querySelector("#parcelError");
  const submit = form.querySelector('[type="submit"]');
  const cancel = form.querySelector("[data-close-parcel]");

  const showError = msg => {
    errorBox.textContent = msg;
    errorBox.hidden = false;
  };

  form.onsubmit = async event => {
    event.preventDefault();
    const formData = new FormData(form);
    const input = {
      description: String(formData.get("description") || ""),
      amount: String(formData.get("amount") || ""),
      dueDate: String(formData.get("due_date") || ""),
      status: String(formData.get("status") || "active"),
    };

    const previewCheck = validateParcelEdit(input, paidCents, money);
    if (!previewCheck.ok) return showError(previewCheck.error);

    errorBox.hidden = true;
    submit.disabled = cancel.disabled = true;
    dialog.oncancel = e => e.preventDefault();

    try {
      const result = await saveParcelEdit({
        client,
        audit,
        receivableId,
        input,
        formatMoney: money,
      });
      if (result.unchanged) {
        toast("Nenhuma alteração realizada.");
      } else if (result.auditError) {
        toast("Parcela atualizada, mas não foi possível registrar no histórico.");
      } else {
        toast("Parcela atualizada.");
      }
      dialog.oncancel = null;
      dialog.close();
      await refresh();
    } catch (err) {
      showError(err?.message || String(err));
      submit.disabled = cancel.disabled = false;
      dialog.oncancel = null;
    }
  };
}
