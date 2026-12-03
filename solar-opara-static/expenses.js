export function renderExpenseDialog() {
  return `<dialog class="expense-dialog" aria-labelledby="expense-dialog-title">
    <header class="expense-dialog-header">
      <h2 id="expense-dialog-title">Nova despesa</h2>
      <button type="button" class="expense-close" data-close-expense aria-label="Fechar">×</button>
    </header>
    <form id="ef" class="expense-form">
      <input type="hidden" name="id">
      <fieldset class="expense-fields">
        <label class="expense-field-wide">Descrição<input name="description" required autofocus></label>
        <label class="expense-field-wide">Categoria<input name="category"></label>
        <label>Valor em reais<input name="amount" type="number" step="0.01" min="0.01" inputmode="decimal" required></label>
        <label>Data<input name="expense_date" type="date" required></label>
        <label class="expense-field-wide">Observações<textarea name="notes" rows="2"></textarea></label>
      </fieldset>
      <p class="expense-form-error" role="alert" hidden></p>
      <footer class="expense-dialog-footer"><button class="expense-button expense-primary" type="submit">Salvar despesa</button></footer>
    </form>
  </dialog>`;
}

function expenseLedger(records, { dateBR, esc, money }, canWrite, canDelete) {
  const cents = records.reduce((sum, row) => sum + Math.round(Number(row.amount) * 100), 0);
  const count = `${records.length.toLocaleString("pt-BR")} ${records.length === 1 ? "lançamento" : "lançamentos"}`;
  const summary = `<div class="expense-summary">
    <dl><dt>Total registrado</dt><dd>${money(cents / 100)}</dd></dl>
    <span class="expense-count">${count}</span>
  </div>`;
  if (!records.length) {
    return `${summary}<section class="expense-card expense-empty" aria-labelledby="expense-empty-title">
      <span class="expense-receipt" aria-hidden="true"><i></i></span>
      <h2 id="expense-empty-title">Nenhuma despesa registrada</h2>
      ${canWrite ? "<p>Use Nova despesa para registrar a primeira saída.</p>" : ""}
    </section>`;
  }

  const ordered = [...records].sort((a, b) => String(b.expense_date || "").localeCompare(String(a.expense_date || "")));
  return `${summary}<section class="expense-card" aria-labelledby="expense-ledger-title">
    <h2 class="expense-ledger-title" id="expense-ledger-title">Histórico de despesas</h2>
    <ul class="expense-list" role="list">
      ${ordered.map(item => `<li class="expense-row">
        <span class="expense-row-icon" aria-hidden="true"></span>
        <div class="expense-row-detail">
          <strong>${esc(item.description || "Despesa")}</strong>
          <div class="expense-row-meta">
            ${item.expense_date ? `<time datetime="${esc(item.expense_date)}">${dateBR(item.expense_date)}</time>` : ""}
            ${item.category ? `<span>${esc(item.category)}</span>` : ""}
          </div>
        </div>
        <div class="expense-row-end">
          <strong class="expense-amount">${money(item.amount)}</strong>
          ${canWrite ? `<div class="expense-row-actions">
            <button type="button" class="expense-button expense-secondary expense-small" data-edit-expense="${esc(item.id)}">Editar</button>
            ${canDelete ? `<button type="button" class="expense-button expense-danger expense-small" data-delete-expense="${esc(item.id)}">Excluir</button>` : ""}
          </div>` : ""}
        </div>
      </li>`).join("")}
    </ul>
  </section>`;
}

export function renderExpenses(records, format, canWrite, canDelete = canWrite) {
  return `<section class="expense-page" aria-labelledby="expense-page-title">
    <header class="expense-page-header">
      <h1 id="expense-page-title">Despesas</h1>
      ${canWrite ? '<button type="button" class="expense-button expense-primary" id="newExpense" aria-haspopup="dialog"><span aria-hidden="true">+</span> Nova despesa</button>' : ""}
    </header>
    ${records ? expenseLedger(records, format, canWrite, canDelete) : `<section class="expense-card expense-empty" aria-labelledby="expense-error-title">
      <h2 id="expense-error-title">Não foi possível carregar as despesas</h2>
      <button type="button" class="expense-button expense-secondary" data-retry-expenses>Tentar novamente</button>
    </section>`}
    ${canWrite ? renderExpenseDialog() : ""}
  </section>`;
}

export function bindExpenses(page, { client, audit, notify, refresh, records = [] }) {
  const retry = page.querySelector("[data-retry-expenses]");
  if (retry) retry.onclick = async () => {
    retry.disabled = true;
    await refresh();
  };

  const dialog = page.querySelector(".expense-dialog");
  if (!dialog) return;
  const open = page.querySelector("#newExpense");
  const title = dialog.querySelector("#expense-dialog-title");
  const close = dialog.querySelector("[data-close-expense]");
  const form = dialog.querySelector("form");
  const fields = form.querySelector("fieldset");
  const submit = form.querySelector('[type="submit"]');
  const errorBox = form.querySelector('[role="alert"]');
  const byId = new Map((records || []).map(item => [String(item.id), item]));
  let saving = false;

  const openModal = (expense = null) => {
    if (dialog.open) return;
    form.reset();
    errorBox.hidden = true;
    form.elements.id.value = expense?.id || "";
    form.elements.description.value = expense?.description || "";
    form.elements.category.value = expense?.category || "";
    form.elements.amount.value = expense?.amount != null ? Number(expense.amount).toFixed(2) : "";
    form.elements.expense_date.value = expense?.expense_date || "";
    form.elements.notes.value = expense?.notes || "";
    title.textContent = expense ? "Editar despesa" : "Nova despesa";
    submit.textContent = expense ? "Salvar alterações" : "Salvar despesa";
    dialog.showModal();
  };

  if (open) open.onclick = () => openModal(null);

  page.querySelectorAll("[data-edit-expense]").forEach(button => {
    button.onclick = () => {
      const record = byId.get(String(button.dataset.editExpense));
      if (!record) return notify("Despesa não encontrada.");
      openModal(record);
    };
  });

  page.querySelectorAll("[data-delete-expense]").forEach(button => {
    button.onclick = async () => {
      if (saving) return;
      const record = byId.get(String(button.dataset.deleteExpense));
      if (!record) return notify("Despesa não encontrada.");
      if (!confirm(`Excluir a despesa "${record.description || "Despesa"}"?`)) return;
      button.disabled = true;
      try {
        const { data: deleted, error } = await client.from("so_expenses").delete().eq("id", record.id).select("id");
        if (error) throw error;
        if (!deleted?.length) throw new Error("Não foi possível excluir a despesa (verifique a permissão no banco).");
        await audit("delete", "expense", record.id, {
          description: record.description,
          category: record.category || null,
          amount: Number(record.amount),
          expense_date: record.expense_date,
        }).catch(console.error);
        notify("Despesa excluída.");
        await refresh();
      } catch (error) {
        button.disabled = false;
        notify(error?.message || "Não foi possível excluir a despesa.");
      }
    };
  });

  close.onclick = () => dialog.close();
  dialog.oncancel = event => {
    if (saving) event.preventDefault();
  };

  form.onsubmit = async event => {
    event.preventDefault();
    if (saving) return;
    const { id, ...values } = Object.fromEntries(new FormData(form));
    values.amount = Number(values.amount);
    const editing = Boolean(id);
    const previous = editing ? byId.get(String(id)) : null;
    saving = true;
    close.disabled = submit.disabled = fields.disabled = true;
    submit.textContent = "Salvando…";
    errorBox.hidden = true;

    let expense;
    try {
      const query = editing
        ? client.from("so_expenses").update(values).eq("id", id).select().single()
        : client.from("so_expenses").insert(values).select().single();
      const { data, error } = await query;
      if (error) throw error;
      expense = data;
    } catch (error) {
      errorBox.textContent = error?.message || "Não foi possível salvar a despesa.";
      errorBox.hidden = false;
    } finally {
      saving = false;
      close.disabled = submit.disabled = fields.disabled = false;
      submit.textContent = editing ? "Salvar alterações" : "Salvar despesa";
    }
    if (!expense) return;

    dialog.close();
    if (editing) {
      await audit("update", "expense", expense.id, {
        previous: previous ? {
          description: previous.description,
          category: previous.category,
          amount: Number(previous.amount),
          expense_date: previous.expense_date,
          notes: previous.notes || null,
        } : null,
        current: values,
      }).catch(console.error);
      notify("Despesa atualizada.");
    } else {
      await audit("create", "expense", expense.id, { amount: expense.amount }).catch(console.error);
      notify("Despesa salva.");
    }
    if (await refresh()) page.ownerDocument.getElementById("newExpense")?.focus({ preventScroll: true });
  };
}
