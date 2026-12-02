import assert from "node:assert/strict";
import test from "node:test";
import { computeReceivableStatus, saveParcelEdit, validateParcelEdit } from "../solar-opara-static/parcel-edit.js";

function createFakeClient({ receivable, payments = [], checkouts = [], updateError = null, updateAffectsZero = false }) {
  const updates = [];
  const client = {
    from(table) {
      let filters = {};
      let inFilters = {};
      let pendingUpdate = null;
      const builder = {
        select() { return builder; },
        update(values) { pendingUpdate = values; return builder; },
        eq(field, value) { filters[field] = value; return builder; },
        in(field, values) { inFilters[field] = values; return builder; },
        single() {
          if (table === "so_receivables" && receivable && receivable.id === filters.id) {
            return Promise.resolve({ data: { ...receivable }, error: null });
          }
          return Promise.resolve({ data: null, error: { message: "Not found" } });
        },
        then(resolve) {
          if (pendingUpdate && table === "so_receivables") {
            if (updateError) return resolve({ data: null, error: updateError });
            if (updateAffectsZero) return resolve({ data: [], error: null });
            updates.push({ id: filters.id, values: pendingUpdate });
            Object.assign(receivable, pendingUpdate);
            return resolve({ data: [{ id: receivable.id }], error: null });
          }
          if (table === "so_payments") {
            const data = payments.filter(p =>
              (filters.receivable_id === undefined || p.receivable_id === filters.receivable_id) &&
              (filters.reversed === undefined || p.reversed === filters.reversed)
            );
            return resolve({ data, error: null });
          }
          if (table === "so_online_checkouts") {
            const data = checkouts.filter(c =>
              (filters.receivable_id === undefined || c.receivable_id === filters.receivable_id) &&
              (inFilters.state === undefined || inFilters.state.includes(c.state))
            );
            return resolve({ data, error: null });
          }
          return resolve({ data: [], error: null });
        },
      };
      return builder;
    },
  };
  return { client, updates };
}

test("computeReceivableStatus derives pending, partial, and paid from cents", () => {
  assert.equal(computeReceivableStatus(10000, 0), "pending");
  assert.equal(computeReceivableStatus(10000, 5000), "partial");
  assert.equal(computeReceivableStatus(10000, 10000), "paid");
  assert.equal(computeReceivableStatus(10000, 12000), "paid");
});

test("validateParcelEdit validates description, calendar date, amount precision, and paid floor", () => {
  assert.deepEqual(
    validateParcelEdit({ description: " Parcela 1/6 ", amount: "1183.34", dueDate: "2026-02-15" }, 0),
    { ok: true, description: "Parcela 1/6", dueDate: "2026-02-15", amountCents: 118334, amount: 1183.34, mode: "active" },
  );
  assert.equal(validateParcelEdit({ description: "   ", amount: "100", dueDate: "2026-02-15" }, 0).ok, false);
  assert.equal(validateParcelEdit({ description: "Parcela", amount: "100", dueDate: "2026-02-30" }, 0).ok, false);
  assert.equal(validateParcelEdit({ description: "Parcela", amount: "0", dueDate: "2026-02-15" }, 0).ok, false);
  assert.equal(validateParcelEdit({ description: "Parcela", amount: "10.123", dueDate: "2026-02-15" }, 0).ok, false);

  const belowPaid = validateParcelEdit({ description: "Parcela", amount: "499.99", dueDate: "2026-02-15" }, 50000);
  assert.equal(belowPaid.ok, false);
  assert.match(belowPaid.error, /total já recebido/);
});

test("saveParcelEdit updates receivable, recalculates status, and records audit", async () => {
  const receivable = {
    id: "rec-1",
    contract_id: "ctr-1",
    description: "Contrato - CASAMENTO | Parcela 1/6",
    amount: 1183.34,
    due_date: "2025-09-15",
    status: "partial",
    is_entry: false,
    so_contracts: { status: "active" },
  };
  const payments = [
    { id: "pay-1", receivable_id: "rec-1", amount: 500, reversed: false },
    { id: "pay-2", receivable_id: "rec-1", amount: 300, reversed: true },
  ];
  const { client, updates } = createFakeClient({ receivable, payments });
  const audits = [];
  const audit = async (...args) => { audits.push(args); };

  const res = await saveParcelEdit({
    client,
    audit,
    receivableId: "rec-1",
    input: { description: "Entrada negociada", amount: "500.00", dueDate: "2025-10-01" },
  });

  assert.equal(res.ok, true);
  assert.equal(res.unchanged, false);
  assert.equal(res.status, "paid");
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].values, {
    description: "Entrada negociada",
    amount: 500,
    due_date: "2025-10-01",
    status: "paid",
  });
  assert.equal(audits.length, 1);
  assert.equal(audits[0][0], "update");
  assert.equal(audits[0][1], "receivable");
  assert.equal(audits[0][2], "rec-1");
});

test("saveParcelEdit transitions paid parcel back to partial if amount increases", async () => {
  const receivable = {
    id: "rec-2",
    contract_id: "ctr-1",
    description: "Parcela única",
    amount: 500,
    due_date: "2025-09-15",
    status: "paid",
    is_entry: false,
    so_contracts: { status: "active" },
  };
  const payments = [{ id: "pay-1", receivable_id: "rec-2", amount: 500, reversed: false }];
  const { client, updates } = createFakeClient({ receivable, payments });

  const res = await saveParcelEdit({
    client,
    audit: async () => {},
    receivableId: "rec-2",
    input: { description: "Parcela única", amount: "650.00", dueDate: "2025-09-15" },
  });

  assert.equal(res.status, "partial");
  assert.equal(updates[0].values.status, "partial");
});

test("saveParcelEdit skips update when no fields changed", async () => {
  const receivable = {
    id: "rec-3",
    contract_id: "ctr-1",
    description: "Parcela 1/2",
    amount: 250,
    due_date: "2025-09-15",
    status: "pending",
    is_entry: false,
    so_contracts: { status: "active" },
  };
  const { client, updates } = createFakeClient({ receivable });
  let auditCalls = 0;

  const res = await saveParcelEdit({
    client,
    audit: async () => { auditCalls++; },
    receivableId: "rec-3",
    input: { description: " Parcela 1/2 ", amount: "250.00", dueDate: "2025-09-15" },
  });

  assert.deepEqual(res, { ok: true, unchanged: true });
  assert.equal(updates.length, 0);
  assert.equal(auditCalls, 0);
});

test("saveParcelEdit protects online-linked and cancelled-contract receivables while updating installment status", async () => {
  const base = {
    id: "rec-4",
    contract_id: "ctr-1",
    description: "Parcela 1/2",
    amount: 250,
    due_date: "2025-09-15",
    status: "pending",
    is_entry: false,
    so_contracts: { status: "active" },
  };

  const onlineClient = createFakeClient({
    receivable: { ...base },
    checkouts: [{ receivable_id: "rec-4", state: "open" }],
  });
  await assert.rejects(
    () => saveParcelEdit({
      client: onlineClient.client,
      audit: async () => {},
      receivableId: "rec-4",
      input: { description: "X", amount: "300", dueDate: "2025-09-20" },
    }),
    /link de pagamento online/,
  );

  const cancelledBase = {
    ...base,
    id: "rec-5",
    status: "cancelled",
  };
  const reactivateClient = createFakeClient({ receivable: { ...cancelledBase } });
  const reactivated = await saveParcelEdit({
    client: reactivateClient.client,
    audit: async () => {},
    receivableId: "rec-5",
    input: { description: "Reativada", amount: "300", dueDate: "2025-09-20", status: "active" },
  });
  assert.equal(reactivated.status, "pending");
  assert.equal(reactivateClient.updates[0].values.status, "pending");

  const cancelledContractClient = createFakeClient({
    receivable: {
      ...base,
      id: "rec-6",
      so_contracts: { status: "cancelled" },
    },
  });
  await assert.rejects(
    () => saveParcelEdit({
      client: cancelledContractClient.client,
      audit: async () => {},
      receivableId: "rec-6",
      input: { description: "X", amount: "300", dueDate: "2025-09-20", status: "active" },
    }),
    /contrato cancelado/,
  );
  assert.equal(cancelledContractClient.updates.length, 0);

  const cancelClient = createFakeClient({ receivable: { ...base } });
  const cancelled = await saveParcelEdit({
    client: cancelClient.client,
    audit: async () => {},
    receivableId: "rec-4",
    input: { description: "Cancelada", amount: "250", dueDate: "2025-09-15", status: "cancelled" },
  });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelClient.updates[0].values.status, "cancelled");

  const zeroRowClient = createFakeClient({ receivable: { ...base }, updateAffectsZero: true });
  await assert.rejects(
    () => saveParcelEdit({
      client: zeroRowClient.client,
      audit: async () => {},
      receivableId: "rec-4",
      input: { description: "Sem permissão", amount: "300", dueDate: "2025-09-20", status: "active" },
    }),
    /sem permissão no banco/,
  );
});
