import assert from "node:assert/strict";
import test from "node:test";
import {
  createReceivableWithAudit,
  deleteClient,
  deleteContract,
  deleteEntityWithAudit,
  deleteReceivable,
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

test("deletes a parcel or contract through a single parent-row operation", async () => {
  const db = createFakeDb({
    so_receivables: [{ id: "rec-1" }],
    so_contracts: [{ id: "ctr-1" }],
  });

  await deleteReceivable({ client: db, receivableId: "rec-1" });
  await deleteContract({ client: db, contractId: "ctr-1" });
  assert.deepEqual(db.tables.so_receivables, []);
  assert.deepEqual(db.tables.so_contracts, []);
  await assert.rejects(() => deleteContract({ client: db, contractId: "ctr-1" }), /sem permissão/);
});

test("reports the online checkout foreign key without attempting a partial delete", async () => {
  const db = {
    from(table) {
      assert.equal(table, "so_contracts");
      return {
        delete() { return this; },
        eq() { return this; },
        select() {
          return Promise.resolve({
            data: null,
            error: { code: "23503", message: 'violates foreign key constraint on table "so_online_checkouts"' },
          });
        },
      };
    },
  };
  await assert.rejects(() => deleteContract({ client: db, contractId: "ctr-1" }), /Sicoob/);
});

test("delegates client and contract deletion to the database with explicit confirmation", async () => {
  const calls = [];
  const db = {
    async rpc(name, args) {
      calls.push([name, args]);
      return args.p_cascade_contracts
        ? { error: null }
        : { error: { message: "Este cliente possui 1 contrato(s) vinculado(s)." } };
    },
  };

  await assert.rejects(() => deleteClient({ client: db, clientId: "cli-1" }), /contrato\(s\) vinculado/);
  await deleteClient({ client: db, clientId: "cli-1", cascadeContracts: true });
  assert.deepEqual(calls, [
    ["so_delete_client", { p_client_id: "cli-1", p_cascade_contracts: false }],
    ["so_delete_client", { p_client_id: "cli-1", p_cascade_contracts: true }],
  ]);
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
