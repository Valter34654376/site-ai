import assert from "node:assert/strict";
import test from "node:test";
import { currentDreMonth, drePeriod, loadDre } from "../solar-opara-static/dre.js";

function readClient(tables) {
  return {
    from(name) {
      let rows = [...tables[name]].sort((a, b) => a.id.localeCompare(b.id));
      return {
        select() { return this; },
        eq(key, value) { rows = rows.filter(row => row[key] === value); return this; },
        gte(key, value) { rows = rows.filter(row => row[key] >= value); return this; },
        lt(key, value) { rows = rows.filter(row => row[key] < value); return this; },
        gt(key, value) { rows = rows.filter(row => row[key] > value); return this; },
        order() { return this; },
        limit() { return this; },
        then(resolve) { resolve({ data: rows.slice(0, 2), count: rows.length, error: null }); },
      };
    },
  };
}

test("DRE period is one calendar month and defaults using São Paulo time", () => {
  assert.equal(currentDreMonth(new Date("2026-12-01T02:59:59Z")), "2026-11");
  assert.equal(currentDreMonth(new Date("2026-12-01T03:00:00Z")), "2026-12");
  assert.equal(drePeriod("2028-02").end, "2028-02-29");
  assert.equal(drePeriod("2026-12").next, "2027-01-01");
  assert.throws(() => drePeriod("todos"), /mês de referência/);
});

test("DRE totals closed months and excludes reversals and future movements from the current month", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2027-01-01T03:00:00Z") });
  const payment = (id, paid_at, amount, method = "PIX", reversed = false) => ({ id, paid_at, amount, method, reversed });
  const db = readClient({
    so_contracts: [],
    so_receivables: [],
    so_payments: [
      payment("1", "2026-12-01T02:59:59Z", "87.89"),
      payment("2", "2026-12-01T03:00:00Z", "20.10"),
      payment("3", "2026-12-03T03:01:00Z", "30.45", "Dinheiro"),
      payment("4", "2027-01-01T02:59:59Z", "0.01"),
      payment("5", "2027-01-01T03:00:00Z", "71.92"),
      payment("6", "2026-12-02T03:00:00Z", "60.00", "PIX", true),
    ],
    so_expenses: [
      { id: "a", expense_date: "2026-11-30", amount: "50.00" },
      { id: "b", expense_date: "2026-12-01", amount: "3.01", category: "Material" },
      { id: "c", expense_date: "2026-12-03", amount: "0.30", category: "Material" },
      { id: "d", expense_date: "2026-12-31", amount: "0.10" },
      { id: "e", expense_date: "2027-01-01", amount: "112.05" },
    ],
  });

  const december = await loadDre(db, drePeriod("2026-12"));
  assert.deepEqual(december.receipts.map(({ id, date }) => [id, date]), [
    ["2", "2026-12-01"], ["3", "2026-12-03"], ["4", "2026-12-31"],
  ]);
  assert.deepEqual([december.revenue, december.costs, december.result], [5056, 341, 4715]);
  assert.deepEqual(december.expenseGroups, [
    { label: "Material", count: 2, cents: 331 },
    { label: "Sem categoria", count: 1, cents: 10 },
  ]);
  const november = await loadDre(db, drePeriod("2026-11"));
  assert.deepEqual([november.revenue, november.costs, november.result], [8789, 5000, 3789]);

  t.mock.timers.setTime(Date.parse("2026-12-04T15:00:00Z"));
  const current = await loadDre(db, drePeriod("2026-12"));
  assert.deepEqual([current.revenue, current.costs, current.result], [5055, 331, 4724]);
});
