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

// Reuse the dashboard's existing read-only tables, fields and authenticated client.
// Current contract/parcel status is used; the system does not provide historical status snapshots.
const cents = amount => {
  const n = Math.round(Number(amount) * 100);
  if (amount == null || !Number.isSafeInteger(n)) throw new Error("Valor financeiro inválido.");
  return n;
};
const sum = (rows, value) => rows.reduce((total,row) => total + value(row),0);
export async function loadDreContext(client) {
  const [contracts, receivables, payments, expenses] = await Promise.all([
    readRows(client,"so_contracts","id,status,event_date"),
    readRows(client,"so_receivables","id,contract_id,status,due_date,amount"),
    readRows(client,"so_payments","id,receivable_id,amount,paid_at",query=>query.eq("reversed",false)),
    readRows(client,"so_expenses","id,expense_date,amount")
  ]);
  return {contracts,receivables,payments,expenses};
}

export function summarizeDreContext(context, period, today = localDay.format(new Date())) {
  if (!context) return null;
  const cutoff = period.end < today ? period.end : today;
  const current = today.slice(0,7) === period.month;
  const contracts = new Map(context.contracts.map(row=>[row.id,row]));
  const paid = new Map();
  let cumulativeReceipts=0;
  for (const row of context.payments) {
    const date=localDay.format(new Date(row.paid_at));
    if (date>cutoff) continue;
    const amount=cents(row.amount);
    cumulativeReceipts+=amount;
    paid.set(row.receivable_id,(paid.get(row.receivable_id)||0)+amount);
  }
  let due=0, settled=0, outstanding=0, overdue=0, upcoming=0, overdueAll=0, undated=0;
  let dueCount=0, outstandingCount=0, overdueCount=0, portfolioOpen=0, portfolioUpcoming=0;
  for (const row of context.receivables) {
    const contract=contracts.get(row.contract_id);
    if (row.status==="cancelled" || contract?.status==="cancelled") continue;
    const amount=cents(row.amount);
    if (amount<=0) continue;
    const collected=Math.min(amount,Math.max(0,paid.get(row.id)||0));
    const balance=amount-collected;
    const date=row.due_date;
    // Vencimento hoje não é atraso, seguindo a regra do dashboard.
    if (date && date<cutoff) overdueAll+=balance;
    if (current) {
      portfolioOpen+=balance;
      if (!date) undated+=balance;
      else if (date>=cutoff) portfolioUpcoming+=balance;
    }
    if (!date || !inPeriod(date,period)) continue;
    due+=amount; settled+=collected; outstanding+=balance; dueCount++;
    if (balance>0) {
      outstandingCount++;
      if (date<cutoff) { overdue+=balance; overdueCount++; }
      else upcoming+=balance;
    }
  }
  const cumulativeCosts=sum(context.expenses.filter(row=>row.expense_date<=cutoff),row=>cents(row.amount));
  const futureCosts=sum(context.expenses.filter(row=>row.expense_date>cutoff&&inPeriod(row.expense_date,period)),row=>cents(row.amount));
  const activeEvents=context.contracts.filter(row=>["active","completed"].includes(row.status)&&row.event_date&&inPeriod(row.event_date,period)).length;
  const currentMonthReceipts=sum(context.payments.filter(row=>{
    const date=localDay.format(new Date(row.paid_at)); return date<=cutoff&&inPeriod(date,period);
  }),row=>cents(row.amount));
  return {cutoff,due,settled,outstanding,overdue,upcoming,overdueAll,undated:current?undated:null,
    dueCount,outstandingCount,overdueCount,activeEvents,cumulativeReceipts,cumulativeCosts,
    portfolioOpen:current?portfolioOpen:null,portfolioUpcoming:current?portfolioUpcoming:null,
    cumulativeBalance:cumulativeReceipts-cumulativeCosts,futureCosts:current?futureCosts:null,
    delinquency:due>0?percent.format(overdue/due):"—",
    projectedReceipts:current?currentMonthReceipts+upcoming:null,
    projectedBalance:current?cumulativeReceipts-cumulativeCosts+upcoming-futureCosts:null};
}

export async function loadDre(client, period, contextPromise = loadDreContext(client).catch(error=>{console.warn('Indicadores complementares indisponíveis',error);return null;})) {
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

  const today=localDay.format(new Date());
  const cutoff=period.end<today?period.end:today;
  const realizedReceipts=receipts.filter(row=>row.date<=cutoff);
  const realizedExpenses=expenses.filter(row=>row.date<=cutoff);
  const revenue=sum(realizedReceipts,row=>row.cents);
  const costs=sum(realizedExpenses,row=>row.cents);
  let indicators=null;
  try { indicators=summarizeDreContext(await contextPromise,period,today); }
  catch(error) { console.warn("Indicadores complementares indisponíveis",error); }
  const result = revenue - costs;
  return {
    period, receipts, expenses, realizedReceiptCount:realizedReceipts.length, realizedExpenseCount:realizedExpenses.length, revenue, costs, result, indicators, cutoff,
    margin: revenue > 0 ? percent.format(result / revenue) : "—",
    receiptGroups: breakdown(realizedReceipts, "method"),
    expenseGroups: breakdown(realizedExpenses, "categoryLabel"),
  };
}

// A single financial statement, derived exclusively from the loaded cash-basis reports.
const receivableKeys=new Set(["due","settled","outstanding","overdue","upcoming","dueCount","outstandingCount","overdueCount","delinquency"]);
const projectionKeys=new Set(["projectedReceipts","futureCosts","projectedBalance"]);
export const dreFilterGroups=[
  ["receitas","Receitas"],["despesas","Despesas"],["resultado","Resultado e margem"],
  ["recebiveis","Contas a receber"],["indicadores","Indicadores complementares"],["projecao","Projeções"]
];
export function filterStatementRows(rows, selectedKeys) {
  if (selectedKeys == null) return rows;
  const keys=new Set(selectedKeys);
  const groups=new Set(rows.filter(row=>!row.heading&&keys.has(row.key)).map(row=>row.group));
  return rows.filter(row=>row.heading?groups.has(row.group):keys.has(row.key));
}

function filterControls(reports,{esc}) {
  const rows=statementRows(reports).filter(row=>!row.heading);
  return dreFilterGroups.map(([group,label])=>{
    const items=rows.filter(row=>row.group===group);
    return `<fieldset class="dre-filter-group">
      <legend><label><input type="checkbox" data-dre-group="${group}" checked> ${esc(label)}</label></legend>
      <details class="dre-filter-items" data-dre-expand="${group}">
        <summary>Escolher indicadores <span data-dre-group-count="${group}">${items.length}/${items.length}</span></summary>
        <div class="dre-filter-options">${items.map(row=>`<label><input type="checkbox" data-dre-key="${esc(row.key)}" checked> ${esc(row.label)}</label>`).join("")}</div>
      </details>
    </fieldset>`;
  }).join("");
}

export function statementRows(reports) {
  const names = key => [...new Set(reports.flatMap(report => report[key].map(group => group.label)))].sort((a,b) => a.localeCompare(b,"pt-BR"));
  const groups = (key, kind) => names(key).map(label => ({
    label, kind, key:key+":"+label, group:key==="receiptGroups"?"receitas":"despesas", values: reports.map(report => report[key].find(group => group.label === label)?.cents ?? 0)
  }));
  const total = (label, key, kind, id) => ({label, kind, id, key, group:key==="revenue"?"receitas":key==="costs"?"despesas":"resultado", values:reports.map(report => report[key])});
  const extra = (label,key,kind="detail",type="money") => ({label,kind,key,group:receivableKeys.has(key)?"recebiveis":projectionKeys.has(key)?"projecao":"indicadores",values:reports.map(report=>{
    const value=report.indicators?.[key];
    return value==null?"—":type==="count"?String(value):value;
  })});
  const section = (label,group) => ({label,kind:"total",heading:true,group,key:"heading:"+group,values:reports.map(()=>"")});
  return [
    total("(+) Receitas confirmadas","revenue","total","dreRevenue"),
    ...groups("receiptGroups","detail"),
    total("(-) Despesas registradas","costs","total","dreCosts"),
    ...groups("expenseGroups","detail"),
    total("(=) Resultado do mês","result","result","dreResult"),
    total("Margem de caixa","margin","margin"),
    section("CONTAS A RECEBER — vencimentos do mês","recebiveis"),
    extra("Total de parcelas com vencimento no mês","due","total"),
    extra("Valor dessas parcelas já pago até a data-base","settled"),
    extra("Saldo a receber dessas parcelas","outstanding","total"),
    extra("Saldo vencido das parcelas do mês","overdue"),
    extra("Saldo a vencer no mês (inclui hoje)","upcoming"),
    extra("Parcelas com vencimento no mês","dueCount","detail","count"),
    extra("Parcelas do mês com saldo","outstandingCount","detail","count"),
    extra("Parcelas vencidas do mês","overdueCount","detail","count"),
    extra("Inadimplência sobre parcelas do mês","delinquency","margin","text"),
    section("INDICADORES COMPLEMENTARES","indicadores"),
    extra("Eventos contratados (ativos ou concluídos)","activeEvents","detail","count"),
    extra("Saldo vencido acumulado (todos os meses)","overdueAll"),
    extra("Carteira total a receber (mês atual)","portfolioOpen","total"),
    extra("Carteira a vencer (todos os meses, mês atual)","portfolioUpcoming"),
    extra("Saldo sem vencimento (mês atual)","undated"),
    extra("Recebimentos acumulados registrados","cumulativeReceipts"),
    extra("Despesas acumuladas registradas","cumulativeCosts"),
    extra("Saldo acumulado registrado","cumulativeBalance","total"),
    section("PROJEÇÃO DO MÊS ATUAL — não realizada","projecao"),
    extra("Recebido + parcelas a vencer no mês","projectedReceipts"),
    extra("Despesas futuras já cadastradas","futureCosts"),
    extra("Saldo acumulado projetado, sem recuperar atrasados","projectedBalance","total")
  ];
}

export function comparisonMonths(month) {
  if (!monthPattern.test(month)) throw new Error("Escolha um mês válido.");
  const [year,last] = month.split("-");
  return Array.from({length:Number(last)}, (_,i) => year+"-"+String(i+1).padStart(2,"0"));
}

export async function loadDreComparison(client, selectedReport) {
  const months = comparisonMonths(selectedReport.period.month);
  const reports = [];
  const contextPromise=loadDreContext(client).catch(error=>{console.warn("Indicadores complementares indisponíveis",error);return null;});
  for (let offset=0; offset<months.length; offset+=3) {
    const batch = await Promise.all(months.slice(offset,offset+3).map(month =>
      month === selectedReport.period.month ? selectedReport : loadDre(client,drePeriod(month),contextPromise)));
    reports.push(...batch);
  }
  return reports;
}

function statementTable(reports, selectedMonth, { money, esc }, selectedKeys) {
  const rows=filterStatementRows(statementRows(reports),selectedKeys);
  if (!rows.length) return '<p class="muted" role="status">Nenhum indicador selecionado. Marque os itens desejados acima.</p>';
  return `<div class="dre-table-scroll" tabindex="0" role="region" aria-label="Demonstrativo financeiro"><table class="dre-statement">
    <thead><tr><th scope="col">Descrição</th>${reports.map(r => `<th scope="col" class="dre-number${r.period.month===selectedMonth?" dre-selected":""}">${esc(r.period.label)}</th>`).join("")}</tr></thead>
    <tbody>${rows.map(row => `<tr class="dre-row-${row.kind}"><th scope="row">${esc(row.label)}</th>${row.values.map((value,i) => `<td${row.id&&reports[i].period.month===selectedMonth?' id="'+row.id+'"':""} class="dre-number${reports[i].period.month===selectedMonth?" dre-selected":""}${typeof value==="number"&&value<0?" dre-negative":""}">${typeof value==="number"?money(value/100):esc(value)}</td>`).join("")}</tr>`).join("")}</tbody>
  </table></div>`;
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

export const dreBasis = "Regime de caixa até a data-base: recebimentos confirmados pela data do pagamento e despesas pela data registrada. Recebíveis e projeções não compõem o resultado realizado.";
export const dreContextNote = "Recebíveis por vencimento, descontados os pagamentos não estornados até a data-base. Contratos e parcelas cancelados são excluídos dos recebíveis. Histórico reconstituído com os cadastros atuais; sem fotografia histórica dos status. Projeção do mês atual considera parcelas a vencer e despesas futuras cadastradas, não garante recebimento. Saldo registrado não equivale ao saldo bancário.";

export function renderDre(period, report, { format, canWrite, latestMonth, expenseDialog }) {
  const { esc, money, dateBR } = format;
  const receiptAction = canWrite ? row => row.online ? '<span class="badge paid">Online</span>' :
    `<button type="button" class="btn small gray" data-payment-edit="${esc(row.id)}" data-receivable="${esc(row.receivableId)}">Editar pagamento</button>` : null;
  const expenseAction = canWrite ? row => `<button type="button" class="btn small gray" data-edit-expense="${esc(row.id)}">Editar despesa</button>` : null;
  const records = report ? `
    <section class="card dre-statement-card" aria-labelledby="dreStatementTitle">
      <header class="dre-statement-header"><div><h2 id="dreStatementTitle">Demonstrativo financeiro</h2><p class="muted">Resultado de caixa, contas a receber e indicadores do painel, sem duplicar receitas.</p></div>
        <button type="button" class="btn gray" data-dre-compare aria-pressed="false">Comparar meses do ano</button>
      </header>
      <p class="muted" data-dre-comparison-status role="status"></p>
      ${report.indicators?"":'<p role="alert" class="muted">Indicadores complementares indisponíveis nesta consulta. Os valores de caixa continuam disponíveis; traços não significam zero.</p>'}
      <p class="muted">Data-base: ${dateBR(report.cutoff||period.end)}.</p>
      <details class="dre-filter-panel">
        <summary><span class="dre-filter-summary-title">Filtros do relatório <span data-dre-filter-count></span></span><span class="dre-filter-summary-action">Personalizar</span></summary>
        <div class="dre-filter-toolbar"><p class="muted">Selecione os grupos ou abra cada grupo para escolher indicadores específicos.</p>
          <button type="button" class="btn small gray" data-dre-select-all>Selecionar tudo</button>
          <button type="button" class="btn small gray" data-dre-select-none>Limpar seleção</button>
        </div>
        <div class="dre-filter-grid" data-dre-filters>${filterControls([report],format)}</div>
        <fieldset class="dre-filter-details"><legend>Lançamentos detalhados do mês de referência (opcional)</legend>
          <label><input type="checkbox" data-dre-include="receipts" checked> Recebimentos individuais</label>
          <label><input type="checkbox" data-dre-include="expenses" checked> Despesas individuais</label>
        </fieldset>
        <p class="muted">A seleção determina quais informações aparecem no relatório e no PDF. Ocultar uma linha não altera os totais nem os dados cadastrados.</p>
      </details>
      <div data-dre-statement>${statementTable([report],period.month,format)}</div>
      <p class="muted dre-statement-note">O PDF respeita os indicadores e meses exibidos. Edição e lançamentos individuais permanecem no mês de referência.</p>
      <details class="dre-methodology"><summary>Critérios de cálculo e observações</summary><p class="muted">Valores em reais, exceto contagens e percentuais. ${dreContextNote}</p></details>
    </section>
    <details class="dre-details" data-dre-ledger="receipts"><summary>Recebimentos do mês (${report.receipts.length})</summary>
      ${ledger(report.receipts, { title: "Recebimentos cadastrados no mês (inclui datas futuras, se houver)", category: "Forma", field: "method", format, action: receiptAction })}
    </details>
    <details class="dre-details" data-dre-ledger="expenses"><summary>Despesas do mês (${report.expenses.length})</summary>
      ${ledger(report.expenses, { title: "Despesas cadastradas no mês (inclui datas futuras, se houver)", category: "Categoria", field: "categoryLabel", format, action: expenseAction,
        headerAction: canWrite ? '<button type="button" class="btn small gray" id="newExpense">+ Nova despesa</button>' : "" })}
    </details>
    ${canWrite ? `${expenseDialog}<dialog id="pixModal" aria-labelledby="paymentTitle"></dialog>` : ""}` :
    '<div class="card" role="alert"><h2>Não foi possível apurar o mês</h2><p class="muted">Tente carregar os lançamentos novamente.</p><button type="button" class="btn gray" data-dre-retry>Tentar novamente</button></div>';

  return `<section class="dre-page" aria-labelledby="dreTitle">
    <header class="top"><div><h1 id="dreTitle">DRE mensal</h1><p class="muted">${dreBasis}</p></div>
      ${report ? '<button type="button" class="btn" data-dre-pdf>Exportar PDF da seleção</button>' : ""}</header>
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

export function bindDre(page, period, report, { latestMonth, changeMonth, loadPdf, format, notify, documentNumber, loadComparison }) {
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
  const compare = page.querySelector("[data-dre-compare]");
  let visibleReports=report?[report]:[];
  const groupEnabled=new Map(dreFilterGroups.map(([group])=>[group,true]));
  const overrides=new Map();
  const included={receipts:true,expenses:true};
  const selected = row => overrides.has(row.key)?overrides.get(row.key):groupEnabled.get(row.group)!==false;
  const available = () => statementRows(visibleReports).filter(row=>!row.heading);
  const selection = () => available().filter(selected).map(row=>row.key);
  let comparing=false, exporting=false;
  function syncFilters(rebuild=false) {
    if (!report) return;
    const rows=available();
    const chosen=selection();
    const controls=page.querySelector("[data-dre-filters]");
    if (rebuild) {
      const expanded=new Set([...controls.querySelectorAll("[data-dre-expand][open]")].map(el=>el.dataset.dreExpand));
      controls.innerHTML=filterControls(visibleReports,format);
      for (const el of controls.querySelectorAll("[data-dre-expand]")) el.open=expanded.has(el.dataset.dreExpand);
    }
    for (const input of controls.querySelectorAll("[data-dre-key]")) {
      input.checked=selected(rows.find(row=>row.key===input.dataset.dreKey));
    }
    for (const input of controls.querySelectorAll("[data-dre-group]")) {
      const groupRows=rows.filter(row=>row.group===input.dataset.dreGroup);
      const count=groupRows.filter(selected).length;
      input.checked=count===groupRows.length&&count>0;
      input.indeterminate=count>0&&count<groupRows.length;
      const counter=controls.querySelector(`[data-dre-group-count="${input.dataset.dreGroup}"]`);
      if(counter)counter.textContent=count+"/"+groupRows.length;
    }
    for (const input of page.querySelectorAll("[data-dre-include]")) {
      input.checked=included[input.dataset.dreInclude];
    }
    for (const ledger of page.querySelectorAll("[data-dre-ledger]")) ledger.hidden=!included[ledger.dataset.dreLedger];
    page.querySelector("[data-dre-filter-count]").textContent=chosen.length+" de "+rows.length+" indicadores";
    page.querySelector("[data-dre-statement]").innerHTML=statementTable(visibleReports,period.month,format,chosen);
    download.disabled=exporting||comparing||(!chosen.length&&!included.receipts&&!included.expenses);
  }
  function disableDetailsIfFiltered(group) {
    const key=group==="receitas"?"receipts":group==="despesas"?"expenses":null;
    if (key && available().some(row=>row.group===group&&!selected(row))) included[key]=false;
  }
  if (report) {
    const filters=page.querySelector(".dre-filter-panel");
    filters.onchange=event=>{
      const input=event.target;
      if (input.dataset.dreGroup) {
        const group=input.dataset.dreGroup;
        groupEnabled.set(group,input.checked);
        for (const row of available().filter(row=>row.group===group)) overrides.delete(row.key);
        disableDetailsIfFiltered(group);
      } else if (input.dataset.dreKey) {
        const row=available().find(row=>row.key===input.dataset.dreKey);
        if (row) { overrides.set(row.key,input.checked); disableDetailsIfFiltered(row.group); }
      } else if (input.dataset.dreInclude) included[input.dataset.dreInclude]=input.checked;
      syncFilters();
    };
    const selectAll=value=>{
      for (const [group] of dreFilterGroups) groupEnabled.set(group,value);
      overrides.clear();
      included.receipts=value;included.expenses=value;
      syncFilters();
    };
    filters.querySelector("[data-dre-select-all]").onclick=()=>selectAll(true);
    filters.querySelector("[data-dre-select-none]").onclick=()=>selectAll(false);
    syncFilters();
  }
  if (compare && report && loadComparison) {
    const status = page.querySelector("[data-dre-comparison-status]");
    compare.onclick = async () => {
      if (compare.getAttribute("aria-pressed")==="true") {
        visibleReports=[report];
        compare.setAttribute("aria-pressed","false");
        compare.textContent="Comparar meses do ano";
        status.textContent="";
        syncFilters(true);
        return;
      }
      compare.disabled=true;
      comparing=true;syncFilters();
      status.textContent="Carregando meses até o mês selecionado…";
      try {
        const reports=await loadComparison(report);
        if (!page.isConnected) return;
        visibleReports=reports;
        compare.setAttribute("aria-pressed","true");
        compare.textContent="Mostrar somente o mês";
        status.textContent="Comparação de janeiro até o mês selecionado. O PDF inclui os meses exibidos e os detalhes selecionados do mês de referência.";
      } catch(error) {
        console.error(error);
        status.textContent="Não foi possível carregar a comparação. Os dados do mês selecionado foram preservados.";
      } finally { compare.disabled=false;comparing=false;if(page.isConnected)syncFilters(true); }
    };
  }
  const retry = page.querySelector("[data-dre-retry]");
  if (retry) retry.onclick = () => selectMonth(period.month);
  if (download) download.onclick = async () => {
    const options={reports:[...visibleReports],selectedKeys:selection(),includeReceipts:included.receipts,includeExpenses:included.expenses};
    if (!options.selectedKeys.length&&!options.includeReceipts&&!options.includeExpenses) return;
    exporting=true;syncFilters();
    download.textContent = "Gerando PDF…";
    try {
      const [JsPDF, { buildDrePdf }] = await Promise.all([loadPdf(), import("./dre-pdf.js?v=filters3")]);
      buildDrePdf(JsPDF, report, format, documentNumber, new Date(),options).save(`Solar-Opara-DRE-${period.month}-selecionada.pdf`);
    } catch (error) {
      console.error(error);
      notify("Não foi possível gerar o PDF. Tente novamente.");
    } finally {
      exporting=false;if(page.isConnected)syncFilters();
      download.textContent = "Exportar PDF da seleção";
    }
  };
}
