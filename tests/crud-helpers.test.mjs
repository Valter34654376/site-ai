import assert from "node:assert/strict";
import test from "node:test";
import {
  createReceivableWithAudit,
  deleteClientWithAudit,
  deleteContractWithAudit,
  deleteEntityWithAudit,
  deleteReceivableWithAudit,
  reverseOrDeletePaymentWithAudit,
  updateEntityWithAudit,
  validateNewReceivable,
} from "../solar-opara-static/crud-helpers.js";

function createFakeDb(seed = {}, { rpcImpl } = {}) {
  const tables = Object.fromEntries(Object.entries(seed).map(([k, v]) => [k, v.map(row => ({ ...row }))]));
  let seq = 1;

  const matches = (row, eqs, ins) => {
    for (const [k, v] of Object.entries(eqs)) if (row[k] !== v) return false;
    for (const [k, arr] of Object.entries(ins)) if (!arr.includes(row[k])) return false;
    return true;
  };

  return {
    tables,
    rpc(name, args) {
      if (rpcImpl) return rpcImpl(name, args, tables);
      return Promise.resolve({ data: null, error: { message: `Could not find the function ${name}` } });
    },
    from(table) {
      let op = "select";
      let payload = null;
      const eqs = {};
      const ins = {};
      let wantSingle = false;

      const exec = () => {
        const list = tables[table] || (tables[table] = []);
        if (op === "insert") {
          const row = { id: payload.id || `${table}-${seq++}`, ...payload };
          list.push(row);
          return wantSingle ? { data: { ...row }, error: null } : { data: [{ ...row }], error: null };
        }
        if (op === "update") {
          const updated = [];
          for (const row of list) {
            if (matches(row, eqs, ins)) {
              Object.assign(row, payload);
              updated.push({ ...row });
            }
          }
          if (wantSingle) return updated[0] ? { data: updated[0], error: null } : { data: null, error: { message: "Not found" } };
          return { data: updated, error: null };
        }
        if (op === "delete") {
          const deleted = list.filter(row => matches(row, eqs, ins)).map(r => ({ ...r }));
          tables[table] = list.filter(row => !matches(row, eqs, ins));
          return { data: deleted, error: null };
        }
        const rows = list.filter(row => matches(row, eqs, ins)).map(r => ({ ...r }));
        if (wantSingle) return rows[0] ? { data: rows[0], error: null } : { data: null, error: { message: "Not found" } };
        return { data: rows, error: null };
      };

      const builder = {
        select() { return builder; },
        insert(values) { op = "insert"; payload = values; return builder; },
        update(values) { op = "update"; payload = values; return builder; },
        delete() { op = "delete"; return builder; },
        eq(k, v) { eqs[k] = v; return builder; },
        in(k, arr) { ins[k] = arr; return builder; },
        single() { wantSingle = true; return Promise.resolve(exec()); },
        then(resolve) { return Promise.resolve(exec()).then(resolve); },
      };
      return builder;
    },
  };
}

test("validateNewReceivable validates fields and normalizes decimals", () => {
  assert.deepEqual(
    validateNewReceivable({ contractId: "ctr-1", description: " Parcela extra ", amount: "350,50", dueDate: "2026-06-10" }),
    { ok: true, contractId: "ctr-1", description: "Parcela extra", dueDate: "2026-06-10", amount: 350.5, amountCents: 35050 },
  );
  assert.equal(validateNewReceivable({ description: "", amount: "100", dueDate: "2026-06-10" }).ok, false);
  assert.equal(validateNewReceivable({ description: "X", amount: "0", dueDate: "2026-06-10" }).ok, false);
  assert.equal(validateNewReceivable({ description: "X", amount: "10", dueDate: "2026-02-29" }).ok, false);
});

test("createReceivableWithAudit inserts pending receivable with txid and records audit", async () => {
  const db = createFakeDb({ so_receivables: [] });
  const audits = [];
  const res = await createReceivableWithAudit({
    client: db,
    audit: async (...args) => audits.push(args),
    input: { contractId: "", description: "Taxa extra", amount: "200.00", dueDate: "2026-07-15" },
  });

  assert.equal(res.ok, true);
  assert.equal(db.tables.so_receivables.length, 1);
  assert.equal(db.tables.so_receivables[0].contract_id, null);
  assert.equal(db.tables.so_receivables[0].status, "pending");
  assert.match(db.tables.so_receivables[0].txid, /^SO[A-Z0-9]+$/);
  assert.equal(audits[0][0], "create");
  assert.equal(audits[0][1], "receivable");
});

test("deleteReceivableWithAudit removes manual payments and receivable and logs audit", async () => {
  const db = createFakeDb({
    so_receivables: [{ id: "rec-1", contract_id: "ctr-1", description: "P1", amount: 500, due_date: "2026-01-10", status: "paid" }],
    so_payments: [{ id: "pay-1", receivable_id: "rec-1", amount: 500, reversed: false }],
    so_online_checkouts: [],
  });
  const audits = [];
  const res = await deleteReceivableWithAudit({
    client: db,
    audit: async (...args) => audits.push(args),
    receivableId: "rec-1",
  });

  assert.equal(res.ok, true);
  assert.equal(res.deletedPayments, 1);
  assert.equal(db.tables.so_payments.length, 0);
  assert.equal(db.tables.so_receivables.length, 0);
  assert.equal(audits[0][0], "delete");
  assert.equal(audits[0][1], "receivable");
});

test("deleteContractWithAudit deletes dependencies and blocks contracts with online checkouts", async () => {
  const db = createFakeDb({
    so_contracts: [
      { id: "ctr-1", client_id: "cli-1", event_name: "Casamento", event_date: "2026-10-10", rental_value: 1000, cleaning_fee: 100, additional_value: 0, status: "active" },
      { id: "ctr-2", client_id: "cli-1", event_name: "Formatura", event_date: "2026-11-10", rental_value: 2000, cleaning_fee: 0, additional_value: 0, status: "active" },
    ],
    so_receivables: [
      { id: "rec-1", contract_id: "ctr-1", amount: 1100, description: "P1" },
      { id: "rec-2", contract_id: "ctr-2", amount: 2000, description: "P1" },
    ],
    so_payments: [{ id: "pay-1", receivable_id: "rec-1", amount: 500 }],
    so_nfse: [{ id: "nf-1", contract_id: "ctr-1", status: "draft" }],
    so_online_checkouts: [{ receivable_id: "rec-2", state: "paid" }],
  });
  const audits = [];

  const res = await deleteContractWithAudit({ client: db, audit: async (...a) => audits.push(a), contractId: "ctr-1" });
  assert.equal(res.ok, true);
  assert.equal(db.tables.so_contracts.length, 1);
  assert.equal(db.tables.so_payments.length, 0);
  assert.equal(db.tables.so_nfse.length, 0);
  assert.equal(audits[0][0], "delete");
  assert.equal(audits[0][1], "contract");

  await assert.rejects(
    () => deleteContractWithAudit({ client: db, audit: async () => {}, contractId: "ctr-2" }),
    /cobrança online Sicoob/,
  );
});

test("deleteClientWithAudit requires cascadeContracts when contracts exist and audits deletion", async () => {
  const db = createFakeDb({
    so_clients: [{ id: "cli-1", name: "Maria", document: "123", email: "m@test.com", phone: "999" }],
    so_contracts: [{ id: "ctr-1", client_id: "cli-1", event_name: "Festa", event_date: "2026-08-01", rental_value: 500, cleaning_fee: 0, additional_value: 0 }],
    so_receivables: [{ id: "rec-1", contract_id: "ctr-1", amount: 500, description: "Única" }],
    so_payments: [],
    so_nfse: [],
    so_online_checkouts: [],
  });
  const audits = [];

  await assert.rejects(
    () => deleteClientWithAudit({ client: db, audit: async () => {}, clientId: "cli-1", cascadeContracts: false }),
    /contrato\(s\) vinculado/,
  );

  const res = await deleteClientWithAudit({ client: db, audit: async (...a) => audits.push(a), clientId: "cli-1", cascadeContracts: true });
  assert.equal(res.ok, true);
  assert.equal(res.deletedContracts, 1);
  assert.equal(db.tables.so_clients.length, 0);
  assert.equal(db.tables.so_contracts.length, 0);
  assert.equal(audits.some(a => a[0] === "delete" && a[1] === "contract"), true);
  assert.equal(audits.some(a => a[0] === "delete" && a[1] === "client"), true);
});

test("reverseOrDeletePaymentWithAudit reverses via RPC or falls back to delete and updates receivable status", async () => {
  const dbWithRpc = createFakeDb({
    so_payments: [{ id: "pay-1", receivable_id: "rec-1", amount: 300, method: "PIX", reversed: false }],
    so_online_transactions: [],
  }, {
    rpcImpl(name, args, tables) {
      assert.equal(name, "so_reverse_payment");
      const p = tables.so_payments.find(x => x.id === args.p_payment_id);
      p.reversed = true;
      return Promise.resolve({ data: { ok: true }, error: null });
    },
  });
  const audits = [];
  const r1 = await reverseOrDeletePaymentWithAudit({
    client: dbWithRpc,
    audit: async (...a) => audits.push(a),
    paymentId: "pay-1",
    reason: "Erro",
  });
  assert.equal(r1.mode, "reversed");
  assert.equal(audits[0][0], "reverse_payment");

  const dbFallback = createFakeDb({
    so_receivables: [{ id: "rec-2", amount: 500, status: "paid" }],
    so_payments: [{ id: "pay-2", receivable_id: "rec-2", amount: 500, method: "PIX", reversed: false }],
    so_online_transactions: [],
  });
  const r2 = await reverseOrDeletePaymentWithAudit({
    client: dbFallback,
    audit: async (...a) => audits.push(a),
    paymentId: "pay-2",
    reason: "Duplicado",
  });
  assert.equal(r2.mode, "deleted");
  assert.equal(dbFallback.tables.so_payments.length, 0);
  assert.equal(dbFallback.tables.so_receivables[0].status, "pending");
});

test("updateEntityWithAudit and deleteEntityWithAudit persist changes and audit", async () => {
  const db = createFakeDb({
    so_legacy_events: [{ id: "ev-1", event_date: "2026-05-01", description: "Antigo", source_sheet: "2026" }],
  });
  const audits = [];
  const audit = async (...a) => audits.push(a);

  await updateEntityWithAudit({
    client: db,
    audit,
    table: "so_legacy_events",
    entity: "legacy_event",
    id: "ev-1",
    values: { description: "Atualizado" },
    previous: { description: "Antigo" },
  });
  assert.equal(db.tables.so_legacy_events[0].description, "Atualizado");

  await deleteEntityWithAudit({
    client: db,
    audit,
    table: "so_legacy_events",
    entity: "legacy_event",
    id: "ev-1",
    snapshot: { description: "Atualizado" },
  });
  assert.equal(db.tables.so_legacy_events.length, 0);
  assert.deepEqual(audits.map(a => a[0]), ["update", "delete"]);
});

test("updateEntityWithAudit and deleteEntityWithAudit fail clearly when RLS affects zero rows", async () => {
  const zeroRowDb = {
    from() {
      const builder = {
        update() { return builder; },
        delete() { return builder; },
        eq() { return builder; },
        select() { return Promise.resolve({ data: [], error: null }); },
      };
      return builder;
    },
  };
  let auditCalls = 0;
  const audit = async () => { auditCalls++; };

  await assert.rejects(
    () => updateEntityWithAudit({ client: zeroRowDb, audit, table: "so_clients", entity: "client", id: "cli-1", values: { name: "X" } }),
    /sem permissão no banco/,
  );
  await assert.rejects(
    () => deleteEntityWithAudit({ client: zeroRowDb, audit, table: "so_clients", entity: "client", id: "cli-1" }),
    /sem permissão no banco/,
  );
  assert.equal(auditCalls, 0);
});
