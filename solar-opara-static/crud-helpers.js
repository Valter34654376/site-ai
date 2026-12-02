import { computeReceivableStatus } from "./parcel-edit.js";

function isValidIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.toISOString().slice(0, 10) === value;
}

function generateTxid() {
  const raw = typeof crypto?.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`.padEnd(32, "0");
  return `SO${raw.replaceAll("-", "")}`.slice(0, 25).toUpperCase();
}

export function validateNewReceivable({ contractId, description, amount, dueDate }) {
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

  return {
    ok: true,
    contractId: contractId ? String(contractId).trim() : null,
    description: cleanDescription,
    dueDate: cleanDate,
    amount: amountCents / 100,
    amountCents,
  };
}

export async function createReceivableWithAudit({ client, audit, input }) {
  const validated = validateNewReceivable(input);
  if (!validated.ok) throw new Error(validated.error);

  const payload = {
    contract_id: validated.contractId,
    description: validated.description,
    amount: validated.amount,
    due_date: validated.dueDate,
    status: "pending",
    txid: generateTxid(),
  };

  const { data, error } = await client.from("so_receivables").insert(payload).select().single();
  if (error || !data) throw new Error(error?.message || "Não foi possível criar a parcela.");

  let auditError = null;
  try {
    await audit("create", "receivable", data.id, {
      contract_id: validated.contractId,
      description: validated.description,
      amount: validated.amount,
      due_date: validated.dueDate,
    });
  } catch (err) {
    auditError = err;
  }

  return { ok: true, receivable: data, auditError };
}

export async function deleteReceivableWithAudit({ client, audit, receivableId }) {
  const [{ data: rec, error: recErr }, { data: payments, error: payErr }, { data: checkouts, error: chkErr }] = await Promise.all([
    client.from("so_receivables").select("id,contract_id,description,amount,due_date,status").eq("id", receivableId).single(),
    client.from("so_payments").select("id,amount,reversed").eq("receivable_id", receivableId),
    client.from("so_online_checkouts").select("receivable_id,state").eq("receivable_id", receivableId),
  ]);

  if (recErr || payErr || chkErr || !rec) {
    throw new Error(recErr?.message || payErr?.message || chkErr?.message || "Parcela não encontrada.");
  }
  if (checkouts?.length) {
    throw new Error("Esta parcela possui cobrança online Sicoob vinculada e não pode ser apagada.");
  }

  const paymentIds = (payments || []).map(p => p.id);
  if (paymentIds.length) {
    const { data: delPays, error: delPayErr } = await client.from("so_payments").delete().in("id", paymentIds).select("id");
    if (delPayErr) throw new Error(delPayErr.message);
    if ((delPays?.length || 0) < paymentIds.length) {
      throw new Error("Não foi possível excluir os pagamentos vinculados (verifique a permissão no banco).");
    }
  }

  const { data: delRecs, error: delRecErr } = await client.from("so_receivables").delete().eq("id", receivableId).select("id");
  if (delRecErr) throw new Error(delRecErr.message);
  if (!delRecs?.length) {
    throw new Error("Não foi possível excluir a parcela (registro não encontrado ou sem permissão no banco).");
  }

  let auditError = null;
  try {
    await audit("delete", "receivable", receivableId, {
      contract_id: rec.contract_id,
      description: rec.description,
      amount: Number(rec.amount),
      due_date: rec.due_date,
      deleted_payments: paymentIds.length,
    });
  } catch (err) {
    auditError = err;
  }

  return { ok: true, deletedPayments: paymentIds.length, auditError };
}

export async function deleteContractWithAudit({ client, audit, contractId }) {
  const [{ data: contract, error: cErr }, { data: receivables, error: rErr }, { data: nfses, error: nErr }] = await Promise.all([
    client.from("so_contracts").select("id,client_id,event_name,event_date,rental_value,cleaning_fee,additional_value,status").eq("id", contractId).single(),
    client.from("so_receivables").select("id,amount,description").eq("contract_id", contractId),
    client.from("so_nfse").select("id,status,nfse_number").eq("contract_id", contractId),
  ]);

  if (cErr || rErr || nErr || !contract) {
    throw new Error(cErr?.message || rErr?.message || nErr?.message || "Contrato não encontrado.");
  }

  const receivableIds = (receivables || []).map(r => r.id);
  if (receivableIds.length) {
    const { data: checkouts, error: chkErr } = await client
      .from("so_online_checkouts")
      .select("receivable_id,state")
      .in("receivable_id", receivableIds);
    if (chkErr) throw new Error(chkErr.message);
    if (checkouts?.length) {
      throw new Error("Este contrato possui cobrança online Sicoob vinculada e não pode ser apagado.");
    }
  }

  let deletedPayments = 0;
  if (receivableIds.length) {
    const { data: payments, error: pErr } = await client
      .from("so_payments")
      .select("id")
      .in("receivable_id", receivableIds);
    if (pErr) throw new Error(pErr.message);
    const paymentIds = (payments || []).map(p => p.id);
    if (paymentIds.length) {
      const { data: delPays, error: delPayErr } = await client.from("so_payments").delete().in("id", paymentIds).select("id");
      if (delPayErr) throw new Error(delPayErr.message);
      if ((delPays?.length || 0) < paymentIds.length) {
        throw new Error("Não foi possível excluir os pagamentos do contrato (verifique a permissão no banco).");
      }
      deletedPayments = paymentIds.length;
    }
    const { data: delRecs, error: delRecErr } = await client.from("so_receivables").delete().in("id", receivableIds).select("id");
    if (delRecErr) throw new Error(delRecErr.message);
    if ((delRecs?.length || 0) < receivableIds.length) {
      throw new Error("Não foi possível excluir as parcelas do contrato (verifique a permissão no banco).");
    }
  }

  const nfseIds = (nfses || []).map(n => n.id);
  if (nfseIds.length) {
    const { data: delNfs, error: delNfErr } = await client.from("so_nfse").delete().in("id", nfseIds).select("id");
    if (delNfErr) throw new Error(delNfErr.message);
    if ((delNfs?.length || 0) < nfseIds.length) {
      throw new Error("Não foi possível excluir as notas fiscais do contrato (verifique a permissão no banco).");
    }
  }

  const { data: delContracts, error: delContractErr } = await client.from("so_contracts").delete().eq("id", contractId).select("id");
  if (delContractErr) throw new Error(delContractErr.message);
  if (!delContracts?.length) {
    throw new Error("Não foi possível excluir o contrato (registro não encontrado ou sem permissão no banco).");
  }

  let auditError = null;
  try {
    await audit("delete", "contract", contractId, {
      client_id: contract.client_id,
      event_name: contract.event_name,
      event_date: contract.event_date,
      total: Number(contract.rental_value || 0) + Number(contract.cleaning_fee || 0) + Number(contract.additional_value || 0),
      deleted_receivables: receivableIds.length,
      deleted_payments: deletedPayments,
      deleted_nfse: nfseIds.length,
    });
  } catch (err) {
    auditError = err;
  }

  return {
    ok: true,
    deletedReceivables: receivableIds.length,
    deletedPayments,
    deletedNfse: nfseIds.length,
    auditError,
  };
}

export async function deleteClientWithAudit({ client, audit, clientId, cascadeContracts = false }) {
  const [{ data: cl, error: clErr }, { data: contracts, error: ctrErr }] = await Promise.all([
    client.from("so_clients").select("id,name,document,email,phone").eq("id", clientId).single(),
    client.from("so_contracts").select("id,event_name").eq("client_id", clientId),
  ]);

  if (clErr || ctrErr || !cl) {
    throw new Error(clErr?.message || ctrErr?.message || "Cliente não encontrado.");
  }

  const linkedContracts = contracts || [];
  if (linkedContracts.length && !cascadeContracts) {
    throw new Error(`Este cliente possui ${linkedContracts.length} contrato(s) vinculado(s).`);
  }

  for (const contract of linkedContracts) {
    await deleteContractWithAudit({ client, audit, contractId: contract.id });
  }

  const { data: delClients, error: delErr } = await client.from("so_clients").delete().eq("id", clientId).select("id");
  if (delErr) throw new Error(delErr.message);
  if (!delClients?.length) {
    throw new Error("Não foi possível excluir o cliente (registro não encontrado ou sem permissão no banco).");
  }

  let auditError = null;
  try {
    await audit("delete", "client", clientId, {
      name: cl.name,
      document: cl.document,
      email: cl.email,
      deleted_contracts: linkedContracts.length,
    });
  } catch (err) {
    auditError = err;
  }

  return { ok: true, deletedContracts: linkedContracts.length, auditError };
}

export async function reverseOrDeletePaymentWithAudit({ client, audit, paymentId, reason }) {
  const cleanReason = String(reason ?? "").trim();
  if (!cleanReason) throw new Error("Informe o motivo do estorno/exclusão.");

  const [{ data: payment, error: pErr }, { data: onlineTx, error: txErr }] = await Promise.all([
    client.from("so_payments").select("id,receivable_id,amount,method,paid_at,reference").eq("id", paymentId).single(),
    client.from("so_online_transactions").select("payment_id").eq("payment_id", paymentId),
  ]);

  if (pErr || txErr || !payment) {
    throw new Error(pErr?.message || txErr?.message || "Pagamento não encontrado.");
  }
  if (onlineTx?.length) {
    throw new Error("Pagamento conciliado pelo Sicoob. Estorne pela operadora.");
  }

  let mode = "reversed";
  const rpcResult = await client.rpc("so_reverse_payment", { p_payment_id: paymentId, p_reason: cleanReason });
  if (rpcResult.error) {
    const msg = String(rpcResult.error.message || "");
    if (/Could not find the function|function .* does not exist/i.test(msg)) {
      mode = "deleted";
      const { data: delPays, error: delErr } = await client.from("so_payments").delete().eq("id", paymentId).select("id");
      if (delErr) throw new Error(delErr.message);
      if (!delPays?.length) {
        throw new Error("Não foi possível excluir o pagamento (registro não encontrado ou sem permissão no banco).");
      }
      const [{ data: rec, error: recErr }, { data: remaining, error: remErr }] = await Promise.all([
        client.from("so_receivables").select("amount,status").eq("id", payment.receivable_id).single(),
        client.from("so_payments").select("amount").eq("receivable_id", payment.receivable_id).eq("reversed", false),
      ]);
      if (recErr || remErr) throw new Error(recErr?.message || remErr?.message);
      if (rec && rec.status !== "cancelled") {
        const totalCents = Math.round(Number(rec.amount) * 100);
        const paidCents = (remaining || []).reduce((sum, item) => sum + Math.round(Number(item.amount) * 100), 0);
        const nextStatus = computeReceivableStatus(totalCents, paidCents);
        const { data: updRows, error: updErr } = await client.from("so_receivables").update({ status: nextStatus }).eq("id", payment.receivable_id).select("id");
        if (updErr) throw new Error(updErr.message);
        if (!updRows?.length) throw new Error("Não foi possível recalcular o status da parcela (verifique a permissão no banco).");
      }
    } else {
      throw new Error(msg);
    }
  }

  let auditError = null;
  try {
    await audit(mode === "reversed" ? "reverse_payment" : "delete", "payment", paymentId, {
      receivable_id: payment.receivable_id,
      amount: Number(payment.amount),
      method: payment.method,
      reason: cleanReason,
    });
  } catch (err) {
    auditError = err;
  }

  return { ok: true, mode, auditError };
}

export async function updateEntityWithAudit({ client, audit, table, entity, id, values, previous }) {
  const { data, error } = await client.from(table).update(values).eq("id", id).select("id");
  if (error) throw new Error(error.message);
  if (!data?.length) {
    throw new Error("Não foi possível salvar a alteração (registro não encontrado ou sem permissão no banco).");
  }

  let auditError = null;
  try {
    await audit("update", entity, id, { previous: previous || null, current: values });
  } catch (err) {
    auditError = err;
  }

  return { ok: true, data: data[0], auditError };
}

export async function deleteEntityWithAudit({ client, audit, table, entity, id, snapshot }) {
  const { data, error } = await client.from(table).delete().eq("id", id).select("id");
  if (error) throw new Error(error.message);
  if (!data?.length) {
    throw new Error("Não foi possível excluir o registro (registro não encontrado ou sem permissão no banco).");
  }

  let auditError = null;
  try {
    await audit("delete", entity, id, snapshot || {});
  } catch (err) {
    auditError = err;
  }

  return { ok: true, auditError };
}
