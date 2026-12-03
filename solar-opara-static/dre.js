import { readRows } from "./dashboard.js";

const timeZone = "America/Sao_Paulo";
const localDay = new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short" });
const monthName = new Intl.DateTimeFormat("pt-BR", { timeZone: "UTC", month: "long", year: "numeric" });
const percent = new Intl.NumberFormat("pt-BR", { style: "percent", maximumFractionDigits: 1 });
const monthPattern = /^[1-9]\d{3}-(0[1-9]|1[0-2])$/;

export const currentDreMonth = (now = new Date()) => localDay.format(now).slice(0, 7);

export function drePeriod(month) {
  if (!monthPattern.test(month)) throw new Error("Escolha um mês de referência válido.");
  const start = `${month}-01`;
  const firstDay = new Date(`${start}T00:00:00Z`);
  const nextMonth = new Date(firstDay);
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  const day = value => value.toISOString().slice(0, 10);
  const end = day(new Date(nextMonth.getTime() - 86400000));
  return { month, start, end, next: day(nextMonth), label: monthName.format(firstDay) };
}

function inPeriod(date, period) {
  return date >= period.start && date <= period.end;
}

function breakdown(rows, property) {
  const grouped = new Map();
  for (const row of rows) {
    const label = row[property];
    const group = grouped.get(label) || { label, count: 0, cents: 0 };
    group.count++;
    group.cents += row.cents;
    grouped.set(label, group);
  }
  return [...grouped.values()].sort((a, b) => b.cents - a.cents || a.label.localeCompare(b.label, "pt-BR"));
}

export async function loadDre(client, period) {
  const [payments, expenseRecords] = await Promise.all([
    // Read a UTC range covering both local boundaries, then use the local payment day.
    readRows(client, "so_payments", "id,receivable_id,paid_at,amount,method,reference,notes,so_receivables(description,so_contracts(event_name,so_clients(name))),so_online_transactions(payment_id)", query =>
      query.eq("reversed", false).gte("paid_at", `${period.start}T00:00:00Z`).lt("paid_at", `${period.next}T12:00:00Z`)),
    readRows(client, "so_expenses", "id,expense_date,description,category,amount,notes", query =>
      query.gte("expense_date", period.start).lt("expense_date", period.next)),
  ]);

  const receipts = payments.map(payment => {
    const receivable = payment.so_receivables;
    const contract = receivable?.so_contracts;
    const transaction = payment.so_online_transactions;
    return {
      id: payment.id,
      receivableId: payment.receivable_id,
      date: localDay.format(new Date(payment.paid_at)),
      paidAt: payment.paid_at,
      title: [contract?.so_clients?.name, contract?.event_name].filter(Boolean).join(" · ") || "Recebimento",
      details: [receivable?.description, payment.reference && `Ref. ${payment.reference}`, payment.notes].filter(Boolean),
      method: payment.method?.trim() || "Forma não informada",
      cents: Math.round(Number(payment.amount) * 100),
      online: Array.isArray(transaction) ? transaction.length > 0 : Boolean(transaction?.payment_id),
    };
  }).filter(row => inPeriod(row.date, period))
    .sort((a, b) => Date.parse(a.paidAt) - Date.parse(b.paidAt));
  const expenses = expenseRecords.map(row => ({
    ...row,
    date: row.expense_date,
    title: row.description,
    categoryLabel: row.category?.trim() || "Sem categoria",
    details: row.notes ? [row.notes] : [],
    cents: Math.round(Number(row.amount) * 100),
  })).filter(row => inPeriod(row.date, period)).sort((a, b) => a.date.localeCompare(b.date));

  const revenue = receipts.reduce((sum, row) => sum + row.cents, 0);
  const costs = expenses.reduce((sum, row) => sum + row.cents, 0);
  const result = revenue - costs;
  return {
    period, receipts, expenses, revenue, costs, result,
    margin: revenue > 0 ? percent.format(result / revenue) : "—",
    receiptGroups: breakdown(receipts, "method"),
    expenseGroups: breakdown(expenses, "categoryLabel"),
  };
}

function groupTable(groups, label, { money, esc }) {
  if (!groups.length) return '<p class="muted">Sem lançamentos no mês.</p>';
  return `<table><thead><tr><th scope="col">${label}</th><th scope="col" class="dre-number">Qtd.</th><th scope="col" class="dre-number">Total</th></tr></thead>
    <tbody>${groups.map(group => `<tr><td>${esc(group.label)}</td><td class="dre-number">${group.count}</td><td class="dre-number">${money(group.cents / 100)}</td></tr>`).join("")}</tbody></table>`;
}

function ledger(rows, { title, category, field, format, action, headerAction = "" }) {
  const { dateBR, esc, money } = format;
  return `<section class="card dre-ledger" aria-label="${title}">
    <header><h2>${title}</h2>${headerAction}</header>
    ${rows.length ? `<div class="dre-table-scroll"><table><thead><tr>
      <th scope="col">Data</th><th scope="col">Lançamento</th><th scope="col">${category}</th>
      <th scope="col" class="dre-number">Valor</th>${action ? '<th scope="col">Ações</th>' : ""}
    </tr></thead><tbody>${rows.map(row => `<tr>
      <td><time datetime="${row.date}">${dateBR(row.date)}</time></td>
      <td><strong>${esc(row.title)}</strong>${row.details.map(detail => `<small class="muted">${esc(detail)}</small>`).join("")}</td>
      <td>${esc(row[field])}</td><td class="dre-number">${money(row.cents / 100)}</td>${action ? `<td>${action(row)}</td>` : ""}
    </tr>`).join("")}</tbody></table></div>` : '<p class="muted">Sem lançamentos no mês.</p>'}
  </section>`;
}

export const dreBasis = "Regime de caixa. Recebimentos confirmados pela data do pagamento e despesas pela data registrada.";

export function renderDre(period, report, { format, canWrite, latestMonth, expenseDialog }) {
  const { esc, money, dateBR } = format;
  const receiptAction = canWrite ? row => row.online ? '<span class="badge paid">Online</span>' :
    `<button type="button" class="btn small gray" data-payment-edit="${esc(row.id)}" data-receivable="${esc(row.receivableId)}">Editar pagamento</button>` : null;
  const expenseAction = canWrite ? row => `<button type="button" class="btn small gray" data-edit-expense="${esc(row.id)}">Editar despesa</button>` : null;
  const records = report ? `
    <dl class="dre-totals" aria-label="Resultado financeiro do mês">
      <div class="card"><dt>Receitas confirmadas</dt><dd id="dreRevenue">${money(report.revenue / 100)}</dd><small class="muted">${report.receipts.length} ${report.receipts.length === 1 ? "recebimento" : "recebimentos"}</small></div>
      <div class="card"><dt>Despesas registradas</dt><dd id="dreCosts">${money(report.costs / 100)}</dd><small class="muted">${report.expenses.length} ${report.expenses.length === 1 ? "lançamento" : "lançamentos"}</small></div>
      <div class="card dre-result"><dt>Resultado do mês</dt><dd id="dreResult"${report.result < 0 ? ' class="dre-negative"' : ""}>${money(report.result / 100)}</dd><small>Margem ${report.margin}</small></div>
    </dl>
    <div class="dre-breakdowns">
      <section class="card"><h2>Receitas por forma de pagamento</h2>${groupTable(report.receiptGroups, "Forma", format)}</section>
      <section class="card"><h2>Despesas por categoria</h2>${groupTable(report.expenseGroups, "Categoria", format)}</section>
    </div>
    ${ledger(report.receipts, { title: "Recebimentos do mês", category: "Forma", field: "method", format, action: receiptAction })}
    ${ledger(report.expenses, { title: "Despesas do mês", category: "Categoria", field: "categoryLabel", format, action: expenseAction,
      headerAction: canWrite ? '<button type="button" class="btn small gray" id="newExpense">+ Nova despesa</button>' : "" })}
    ${canWrite ? `${expenseDialog}<dialog id="pixModal" aria-labelledby="paymentTitle"></dialog>` : ""}` :
    '<div class="card" role="alert"><h2>Não foi possível apurar o mês</h2><p class="muted">Tente carregar os lançamentos novamente.</p><button type="button" class="btn gray" data-dre-retry>Tentar novamente</button></div>';

  return `<section class="dre-page" aria-labelledby="dreTitle">
    <header class="top"><div><h1 id="dreTitle">DRE mensal</h1><p class="muted">${dreBasis}</p></div>
      ${report ? '<button type="button" class="btn" data-dre-pdf>Exportar PDF</button>' : ""}</header>
    <div class="card dre-period">
      <div><h2>${period.label}</h2><p class="muted">${dateBR(period.start)} a ${dateBR(period.end)}</p></div>
      <div class="dre-period-controls">
        <button type="button" class="btn gray" data-dre-previous aria-label="Mês anterior"${period.month === "1000-01" ? " disabled" : ""}>‹</button>
        <label>Mês de referência<input type="month" data-dre-month value="${period.month}" min="1000-01" max="${latestMonth}" placeholder="aaaa-mm" required></label>
        <button type="button" class="btn gray" data-dre-next aria-label="Próximo mês"${period.month >= latestMonth ? " disabled" : ""}>›</button>
      </div>
    </div>
    ${records}
  </section>`;
}

export function bindDre(page, period, report, { latestMonth, changeMonth, loadPdf, format, notify, documentNumber }) {
  const input = page.querySelector("[data-dre-month]");
  const download = page.querySelector("[data-dre-pdf]");
  const selectMonth = month => {
    if (!monthPattern.test(month) || month > latestMonth) {
      input.value = period.month;
      notify("Escolha um mês válido até o mês atual.");
      return;
    }
    if (download) download.disabled = true;
    changeMonth(month);
  };
  input.onchange = () => selectMonth(input.value);
  page.querySelector("[data-dre-previous]").onclick = () => {
    const previousDay = new Date(Date.parse(`${period.start}T00:00:00Z`) - 86400000);
    selectMonth(previousDay.toISOString().slice(0, 7));
  };
  page.querySelector("[data-dre-next]").onclick = () => selectMonth(period.next.slice(0, 7));
  const retry = page.querySelector("[data-dre-retry]");
  if (retry) retry.onclick = () => selectMonth(period.month);
  if (download) download.onclick = async () => {
    download.disabled = true;
    download.textContent = "Gerando PDF…";
    try {
      const [JsPDF, { buildDrePdf }] = await Promise.all([loadPdf(), import("./dre-pdf.js")]);
      buildDrePdf(JsPDF, report, format, documentNumber).save(`Solar-Opara-DRE-${period.month}.pdf`);
    } catch (error) {
      console.error(error);
      notify("Não foi possível gerar o PDF. Tente novamente.");
    } finally {
      download.disabled = false;
      download.textContent = "Exportar PDF";
    }
  };
}
