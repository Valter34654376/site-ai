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

function throwDeleteError(error) {
  if (error.code === "23503" && /so_online_(checkouts|transactions)/i.test(error.message)) {
    throw new Error("Há uma cobrança ou um pagamento Sicoob vinculado a este registro. Resolva o vínculo antes de excluir.");
  }
  throw new Error(error.message);
}

export async function deleteReceivable({ client, receivableId }) {
  const { data, error } = await client.from("so_receivables").delete().eq("id", receivableId).select("id");
  if (error) throwDeleteError(error);
  if (!data?.length) throw new Error("Parcela não encontrada ou sem permissão para excluir.");
}

export async function deleteContract({ client, contractId }) {
  const { data, error } = await client.from("so_contracts").delete().eq("id", contractId).select("id");
  if (error) throwDeleteError(error);
  if (!data?.length) throw new Error("Contrato não encontrado ou sem permissão para excluir.");
}

export async function deleteClient({ client, clientId, cascadeContracts = false }) {
  const { error } = await client.rpc("so_delete_client", {
    p_client_id: clientId,
    p_cascade_contracts: cascadeContracts,
  });
  if (error) throwDeleteError(error);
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
