// Production, step P2 (db/migrations/0161_production_conversion_costs.sql): conversion costs in the cost of the finished goods, normal and abnormal waste (IAS 2).
// Wages, depreciation and overhead stay where payroll and the depreciation run posted them; completing a run moves the production share into Inventory (1300),
// and the cost of sales gets it when the goods are sold. Abnormal waste and material beyond the formula go to 5360, which is part of cost of sales.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as I from '../src/books/inventoryService.js';
import * as D from '../src/books/stockDepthService.js';
import * as S from '../src/books/documentsService.js';
import * as P from '../src/books/productionService.js';
import { postEntry } from '../src/ledger/ledger.js';
import { runFigures } from '../src/production/rules.js';
import { isMoneyKey, maskMoney } from '../src/books/roleLimits.js';

let f: Fixture, flour: string, mix: string, supplier: string, main: string, bom: string, bomScrap: string;
let wages: string, depreciation: string, utilities: string, cogs: string, sellingCost: string;
const acct = async (code: string) => (await owner.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = $2`, [f.a.id, code])).rows[0].id as string;
const record = (accountId: string, amount: string, date = '2026-11-05') => as(f.a.clientAccountant, (db) => postEntry(db, {
  companyId: f.a.id, entryDate: date, memo: 'cost for test', lines: [{ accountId, debit: amount }, { accountId: f.a.cash, credit: amount }] }));
const grn = (itemId: string, qty: string, cost: string) => as(f.a.clientAccountant, async (db) => {
  const id = await I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-11-03', contactId: supplier, warehouseId: main, lines: [{ itemId, quantity: qty, unitCost: cost }] });
  await I.postNote(db, id);
});

beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1200', 'Input VAT', 'asset'], ['1300', 'Inventory', 'asset'], ['2000', 'Payables', 'liability'], ['2050', 'GRNI', 'liability'], ['3000', 'Owner', 'equity'],
    ['5000', 'Cost of sales', 'expense'], ['5070', 'Stock adjustments', 'expense'], ['5230', 'Commission expense', 'expense'], ['5050', 'Depreciation', 'expense'], ['5200', 'Salaries', 'expense'], ['5300', 'Utilities', 'expense'], ['5400', 'Marketing', 'expense']])
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [f.a.id, code, name, type]);
  await owner.query(`UPDATE companies SET modules = ARRAY['Inventory', 'Production'] WHERE id = $1`, [f.a.id]);
  [wages, depreciation, utilities, cogs, sellingCost] = [await acct('5200'), await acct('5050'), await acct('5300'), await acct('5000'), await acct('5400')];
  flour = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'FL-1', name: 'Flour', unit: 'kg' }));
  mix = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'CM-10', name: 'Cake mix', unit: 'bag' }));
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Najd Wholesale' }));
  main = (await as(f.staff, (db) => D.listWarehouses(db, f.a.id))).find((w) => w.isDefault)!.id;
  await grn(flour, '1000', '2.00');                                     // 2,000.00 of flour
  bom = await as(f.staff, (db) => P.saveBom(db, f.a.id, { name: 'Mix, no normal scrap', itemId: mix, batchQty: '10', lines: [{ itemId: flour, quantity: '10' }] }));            // 10 kg per 10 bags: 2.00 per bag
  bomScrap = await as(f.staff, (db) => P.saveBom(db, f.a.id, { name: 'Mix, 10% normal scrap', itemId: mix, batchQty: '10', normalScrapPct: '10', lines: [{ itemId: flour, quantity: '10' }] }));
  await record(wages, '1000.00'); await record(depreciation, '600.00'); await record(utilities, '300.00'); await record(sellingCost, '700.00');
});

const order = (b: string, planned: string, costs: P.CostInput[] = []) => as(f.staff, (db) => P.saveOrder(db, f.a.id, { bomId: b, plannedQty: planned, orderDate: '2026-11-10', costs }));
const complete = (id: string, o: P.CompleteInput) => as(f.a.clientAccountant, (db) => P.completeOrder(db, id, o));
const entryLines = async (entryId: string) => (await owner.query(
  `SELECT a.code, l.debit::text AS d, l.credit::text AS c, l.cost_centre_id AS cc FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = $1 ORDER BY a.code, l.debit DESC`, [entryId])).rows;
const stockValue = async () => (await owner.query(`SELECT value_on_hand::text AS v FROM items WHERE id = $1`, [mix])).rows[0].v as string;
const addsUp = async () => (await owner.query(
  `SELECT i.sku FROM items i WHERE i.company_id = $1 AND (i.qty_on_hand <> coalesce((SELECT sum(s.qty_on_hand) FROM item_stock s WHERE s.item_id = i.id), 0)
      OR i.value_on_hand <> coalesce((SELECT sum(s.value_on_hand) FROM item_stock s WHERE s.item_id = i.id), 0))`, [f.a.id])).rows;

describe('conversion costs in the cost of the finished goods', () => {
  it('labour is moved from the wages expense into the finished goods: Dr Inventory / Cr Salaries, and the unit cost carries it', async () => {
    const id = await order(bom, '10', [{ kind: 'labour', description: 'Mixing crew', accountId: wages, amount: '100.00' }]);
    const r = await complete(id, { date: '2026-11-12', goodQty: '10', scrapQty: '0' });
    expect(r).toMatchObject({ materialValue: '20.00', conversionValue: '100.00', lossValue: '0.00', finishedValue: '120.00', unitCost: '12.00' });
    const lines = await entryLines(r.journalEntryId!);
    expect(lines.map((l: { code: string; d: string; c: string }) => [l.code, l.d, l.c])).toEqual([['1300', '100.00', '0.00'], ['5200', '0.00', '100.00']]);
    const o = await as(f.staff, (db) => P.getOrder(db, id));
    expect(o.costs[0]).toMatchObject({ kind: 'labour', poolAmount: '100.00', amount: '100.00' });
    expect(await addsUp()).toEqual([]);
  });
  it('fixed overhead is allocated on normal capacity: a quiet period absorbs only its share, a busy one absorbs all of it and no more', async () => {
    const quiet = await order(bom, '10', [{ kind: 'depreciation', description: 'Mixer', accountId: depreciation, amount: '200.00', normalCapacity: '40' }]);
    const q = await complete(quiet, { date: '2026-11-13', goodQty: '10', scrapQty: '0' });
    expect(q.conversionValue).toBe('50.00');                                  // 200.00 x 10 of a normal 40 units
    const busy = await order(bom, '60', [{ kind: 'depreciation', description: 'Mixer', accountId: depreciation, amount: '200.00', normalCapacity: '40' }]);
    const b = await complete(busy, { date: '2026-11-14', goodQty: '60', scrapQty: '0' });
    expect(b.conversionValue).toBe('200.00');                                 // above normal capacity the unit cost falls, it never absorbs more than the cost
    expect(await addsUp()).toEqual([]);
  });
  it('variable overhead is absorbed in full; the expense account keeps the part not moved into stock', async () => {
    const id = await order(bom, '10', [{ kind: 'variable_overhead', description: 'Power', accountId: utilities, amount: '60.00' }]);
    const r = await complete(id, { date: '2026-11-15', goodQty: '10', scrapQty: '0' });
    expect(r.conversionValue).toBe('60.00');
    const left = (await owner.query(`SELECT coalesce(sum(l.debit - l.credit),0)::text AS v FROM journal_lines l WHERE l.account_id = $1`, [utilities])).rows[0].v;
    expect(left).toBe('240.00');                                              // 300.00 recorded, 60.00 moved into stock
  });
  it('costs can also be given when the order is completed, and replace the ones saved on the order', async () => {
    const id = await order(bom, '10', [{ kind: 'labour', description: 'Old', accountId: wages, amount: '1.00' }]);
    const r = await complete(id, { date: '2026-11-16', goodQty: '10', scrapQty: '0', costs: [{ kind: 'labour', description: 'Real', accountId: wages, amount: '30.00' }] });
    expect(r.conversionValue).toBe('30.00');
    expect((await as(f.staff, (db) => P.getOrder(db, id))).costs).toHaveLength(1);
  });
});

describe('what may and may not be moved into the cost of stock', () => {
  it('refuses selling, cost-of-sales, stock-adjustment, commission and wastage accounts, and non-expense accounts (IAS 2.16)', async () => {
    for (const code of ['5000', '5070', '5230', '5360'])
      await expect(order(bom, '10', [{ kind: 'labour', accountId: await acct(code), amount: '1.00' }])).rejects.toMatchObject({ key: 'err.costAccount' });
    await expect(order(bom, '10', [{ kind: 'labour', accountId: f.a.cash, amount: '1.00' }])).rejects.toMatchObject({ key: 'err.costAccount' });
  });
  it('refuses a bad kind, a zero or non-numeric amount, and fixed overhead with no normal capacity', async () => {
    const t = (c: Partial<P.CostInput>) => order(bom, '10', [{ kind: 'labour', accountId: wages, amount: '1.00', ...c } as P.CostInput]);
    await expect(t({ kind: 'bonus' as never })).rejects.toMatchObject({ key: 'err.costKind' });
    await expect(t({ amount: '0' })).rejects.toMatchObject({ key: 'err.costAmount' });
    await expect(t({ amount: 'abc' })).rejects.toMatchObject({ key: 'err.costAmount' });
    await expect(t({ kind: 'fixed_overhead', accountId: utilities })).rejects.toMatchObject({ key: 'err.costCapacity' });
  });
  it('refuses to move into stock more than has been recorded as an expense in that account, so nothing is counted twice', async () => {
    const id = await order(bom, '10', [{ kind: 'labour', accountId: wages, amount: '5000.00' }]);
    await expect(complete(id, { date: '2026-11-17', goodQty: '10', scrapQty: '0' })).rejects.toMatchObject({ key: 'err.prodCostExceeds' });
    expect((await as(f.staff, (db) => P.getOrder(db, id))).status).toBe('draft');
  });
  it('saving an order without a cost list leaves its cost lines alone (a role that cannot see amounts must not wipe them); an empty list clears them', async () => {
    const id = await order(bom, '10', [{ kind: 'labour', accountId: wages, amount: '12.00' }]);
    await as(f.staff, (db) => P.saveOrder(db, f.a.id, { bomId: bom, plannedQty: '12', orderDate: '2026-11-10' }, id));
    expect((await as(f.staff, (db) => P.getOrder(db, id))).costs).toHaveLength(1);
    await as(f.staff, (db) => P.saveOrder(db, f.a.id, { bomId: bom, plannedQty: '12', orderDate: '2026-11-10', costs: [] }, id));
    expect((await as(f.staff, (db) => P.getOrder(db, id))).costs).toHaveLength(0);
  });
  it('the cost of a completed run can no longer be changed', async () => {
    const id = await order(bom, '10', [{ kind: 'labour', accountId: wages, amount: '10.00' }]);
    await complete(id, { date: '2026-11-18', goodQty: '10', scrapQty: '0' });
    await expect(owner.query(`UPDATE production_order_costs SET pool_amount = 1 WHERE order_id = $1`, [id])).rejects.toThrow();
    await expect(owner.query(`DELETE FROM production_order_costs WHERE order_id = $1`, [id])).rejects.toThrow();
    await expect(owner.query(`UPDATE production_order_costs SET amount = 999 WHERE order_id = $1`, [id])).rejects.toThrow();
  });
});

describe('waste: normal waste is part of the cost, abnormal waste is an expense (IAS 2.16)', () => {
  it('scrap within the formula\'s normal percentage costs nothing extra: the good units carry all of it', async () => {
    const id = await order(bomScrap, '20');
    const r = await complete(id, { date: '2026-11-19', goodQty: '18', scrapQty: '2' });       // 2 of 20 = the normal 10%
    expect(r).toMatchObject({ materialValue: '40.00', abnormalScrapValue: '0.00', lossValue: '0.00', finishedValue: '40.00', unitCost: '2.22' });
    expect(r.journalEntryId).toBeNull();                                                      // nothing moved between accounts, so no entry
  });
  it('scrap beyond the normal percentage is abnormal: its share is written off to Production wastage (5360)', async () => {
    const id = await order(bomScrap, '20');
    const r = await complete(id, { date: '2026-11-20', goodQty: '16', scrapQty: '4' });       // 4 of 20, normal is 2: 2 units abnormal = 2/20 of the cost
    expect(r).toMatchObject({ materialValue: '40.00', abnormalScrapValue: '4.00', lossValue: '4.00', finishedValue: '36.00', unitCost: '2.25' });
    expect((await entryLines(r.journalEntryId!)).map((l: { code: string; d: string; c: string }) => [l.code, l.d, l.c])).toEqual([['1300', '0.00', '4.00'], ['5360', '4.00', '0.00']]);
  });
  it('conversion cost follows the same rule: abnormal scrap carries its share of labour', async () => {
    const id = await order(bom, '20', [{ kind: 'labour', accountId: wages, amount: '40.00' }]);
    const r = await complete(id, { date: '2026-11-21', goodQty: '16', scrapQty: '4' });       // nothing normal: 4 of 20 units abnormal; (40 material + 40 labour) x 4/20 = 16
    expect(r).toMatchObject({ materialValue: '40.00', conversionValue: '40.00', abnormalScrapValue: '16.00', lossValue: '16.00', finishedValue: '64.00' });
    expect((await entryLines(r.journalEntryId!)).map((l: { code: string; d: string; c: string }) => [l.code, l.d, l.c]))
      .toEqual([['1300', '40.00', '0.00'], ['1300', '0.00', '16.00'], ['5200', '0.00', '40.00'], ['5360', '16.00', '0.00']]);
    expect(await addsUp()).toEqual([]);
  });
  it('production wastage is part of cost of sales on the profit and loss', async () => {
    const g = (await owner.query(`SELECT pnl_group FROM accounts WHERE company_id = $1 AND code = '5360'`, [f.a.id])).rows[0].pnl_group;
    expect(g).toBe('cost_of_sales');
  });
});

describe('the database function and the TypeScript rules agree', () => {
  it('production_figures() returns the same figures as runFigures() for a run with a short quantity, scrap and costs', async () => {
    const id = await order(bomScrap, '20', [
      { kind: 'labour', accountId: wages, amount: '33.33' },
      { kind: 'fixed_overhead', accountId: utilities, amount: '90.00', normalCapacity: '30' }]);
    const o = await as(f.staff, (db) => P.getOrder(db, id));
    await owner.query(`UPDATE production_order_lines SET actual_qty = 22 WHERE order_id = $1`, [id]);
    const db = (await owner.query(`SELECT production_figures(o, 15, 3) AS f FROM production_orders o WHERE o.id = $1`, [id])).rows[0].f;
    const lineValue = db.lines[0].value as string;
    const ts = runFigures({
      // the formula allows 20 kg per 20 bags, so for the 18 bags made (15 good, 3 scrap) it allows 18 kg, and 22 kg were used
      lines: [{ value: lineValue, actualQty: '22.000', allowedQty: '18.000' }],
      costs: db.costs.map((c: { absorbed: string }) => ({ absorbed: c.absorbed })), goodQty: '15', scrapQty: '3', normalScrapPct: '10' });
    expect({ material: db.material, excess: db.excess, conversion: db.conversion, abnormal_scrap: db.abnormal_scrap, loss: db.loss, finished: db.finished })
      .toEqual({ material: ts.material, excess: ts.excess, conversion: ts.conversion, abnormal_scrap: ts.abnormalScrap, loss: ts.loss, finished: ts.finished });
    expect(db.costs.map((c: { absorbed: string }) => c.absorbed)).toEqual(['33.33', '54.00']);   // fixed overhead: 90.00 x the 18 units run (15 good + 3 scrap, the plant ran for all of them) of a normal 30 units
  });
});

describe('the posted entry is checked by the database, not only by the screen', () => {
  it('an order cannot be set to completed by hand with a made-up conversion value or without its entry', async () => {
    const id = await order(bom, '10', [{ kind: 'labour', accountId: wages, amount: '10.00' }]);
    await expect(owner.query(`UPDATE production_orders SET status = 'completed', completed_date = '2026-11-22', good_qty = 10, scrap_qty = 0 WHERE id = $1`, [id])).rejects.toThrow();
    await owner.query(`UPDATE production_orders SET conversion_value = 5, excess_value = 5, abnormal_scrap_value = 5 WHERE id = $1`, [id]);   // quietly ignored: only completing sets them
    const o = await as(f.staff, (db) => P.getOrder(db, id));
    expect(o).toMatchObject({ status: 'draft', conversionValue: null, excessValue: null, abnormalScrapValue: null });
  });
  it('a locked month refuses the completion, and another company cannot see the order', async () => {
    await owner.query(`INSERT INTO periods (company_id, start_date, end_date, locked_at) VALUES ($1, '2026-12-01', '2026-12-31', now())`, [f.a.id]);
    const id = await order(bom, '10', [{ kind: 'labour', accountId: wages, amount: '10.00' }]);
    await expect(complete(id, { date: '2026-12-10', goodQty: '10', scrapQty: '0' })).rejects.toMatchObject({ key: 'err.periodLocked' });
    await expect(as(f.b.clientAccountant, (db) => P.getOrder(db, id))).rejects.toThrow();   // another company's accountant cannot see it
  });
});

describe('controls and money', () => {
  it('another company cannot read or add cost lines of this company\'s orders (row-level security)', async () => {
    const id = await order(bom, '10', [{ kind: 'labour', accountId: wages, amount: '5.00' }]);
    const seen = await as(f.b.clientAccountant, (db) => db.query(`SELECT count(*)::int AS n FROM production_order_costs WHERE order_id = $1`, [id]));
    expect(seen.rows[0].n).toBe(0);
    await expect(as(f.b.clientAccountant, (db) => db.query(
      `INSERT INTO production_order_costs (company_id, order_id, line_no, kind, account_id, pool_amount) VALUES ($1, $2, 9, 'labour', $3, 1)`, [f.a.id, id, wages]))).rejects.toThrow();
    await expect(as(f.b.clientAccountant, (db) => P.saveOrder(db, f.a.id, { bomId: bom, plannedQty: '1', orderDate: '2026-11-10' }))).rejects.toThrow();
  });
  it('the audit log records the cost lines and the completion', async () => {
    const id = await order(bom, '10', [{ kind: 'labour', accountId: wages, amount: '7.00' }]);
    await complete(id, { date: '2026-11-23', goodQty: '10', scrapQty: '0' });
    const rows = (await owner.query(`SELECT DISTINCT table_name FROM audit_log WHERE company_id = $1 AND (row_id = $2 OR detail::text LIKE '%' || $2 || '%')`, [f.a.id, id])).rows.map((r) => r.table_name);
    expect(rows).toEqual(expect.arrayContaining(['production_orders', 'production_order_costs']));
  });
  it('the posted production entry cannot be edited or deleted, and the ledger still balances', async () => {
    const id = await order(bom, '10', [{ kind: 'labour', accountId: wages, amount: '8.00' }]);
    const r = await complete(id, { date: '2026-11-24', goodQty: '10', scrapQty: '0' });
    await expect(owner.query(`UPDATE journal_lines SET debit = 1 WHERE entry_id = $1 AND debit > 0`, [r.journalEntryId])).rejects.toThrow();
    await expect(owner.query(`DELETE FROM journal_lines WHERE entry_id = $1`, [r.journalEntryId])).rejects.toThrow();
    const tb = (await owner.query(`SELECT sum(l.debit)::text AS d, sum(l.credit)::text AS c FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.company_id = $1`, [f.a.id])).rows[0];
    expect(tb.d).toBe(tb.c);
  });
  it('money check by hand: the cost left in each expense account + the value in Inventory equals what was recorded, whatever has been moved', async () => {
    const bal = async (accountId: string) => Number((await owner.query(`SELECT coalesce(sum(debit - credit), 0)::text AS v FROM journal_lines WHERE account_id = $1`, [accountId])).rows[0].v);
    const movedOut = 1000 - (await bal(wages));                                             // wages moved out of the expense into stock so far
    const intoStock = (await owner.query(`SELECT coalesce(sum(a.amount), 0)::text AS v FROM production_order_costs a JOIN production_orders o ON o.id = a.order_id WHERE o.company_id = $1 AND o.status = 'completed' AND a.account_id = $2`, [f.a.id, wages])).rows[0].v;
    expect(movedOut).toBeCloseTo(Number(intoStock), 2);
  });
  it('two completions at once (a double click) post the run once: the second is refused and the stock and the entry are not doubled', async () => {
    const id = await order(bom, '10', [{ kind: 'labour', accountId: wages, amount: '6.00' }]);
    const before = await stockValue();
    const r = await Promise.allSettled([complete(id, { date: '2026-11-25', goodQty: '10', scrapQty: '0' }), complete(id, { date: '2026-11-25', goodQty: '10', scrapQty: '0' })]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(r.filter((x) => x.status === 'rejected')).toHaveLength(1);
    expect(Number(await stockValue()) - Number(before)).toBeCloseTo(26.0, 2);              // 20.00 of materials + 6.00 of wages, once
    expect((await owner.query(`SELECT count(*)::int AS n FROM journal_entries WHERE source_id = $1`, [id])).rows[0].n).toBe(1);
    expect(await addsUp()).toEqual([]);
  });
  it('the amounts of a run are hidden from a role that has its amounts hidden; quantities stay', () => {
    for (const k of ['conversionValue', 'excessValue', 'abnormalScrapValue', 'poolAmount', 'amount', 'materialValue', 'finishedValue', 'lossValue', 'unitCost']) expect(isMoneyKey(k), k).toBe(true);
    for (const k of ['normalCapacity', 'plannedQty', 'goodQty', 'scrapQty', 'accountId', 'normalScrapPct']) expect(isMoneyKey(k), k).toBe(false);
    expect(maskMoney({ goodQty: '10', conversionValue: '40.00', costs: [{ kind: 'labour', poolAmount: '40.00', normalCapacity: '20' }] }))
      .toEqual({ goodQty: '10', conversionValue: null, costs: null });                  // the whole block of cost lines is hidden, so the screen must not save over it
  });
});
