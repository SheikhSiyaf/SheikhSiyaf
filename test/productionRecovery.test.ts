// Production, step P3 (db/migrations/0162_production_recoveries.sql): scrap and by-products kept in stock (IAS 2.14).
// The accountant's estimate of what is kept first reduces the loss written off to 5360, then the cost of the good units; the items go into their warehouse.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as I from '../src/books/inventoryService.js';
import * as D from '../src/books/stockDepthService.js';
import * as S from '../src/books/documentsService.js';
import * as P from '../src/books/productionService.js';
import { runFigures } from '../src/production/rules.js';

let f: Fixture, flour: string, mix: string, offcuts: string, husk: string, otherItem: string, supplier: string, main: string, scrapStore: string, otherWh: string, bom: string, bomUses: string;
const grn = (itemId: string, qty: string, cost: string) => as(f.a.clientAccountant, async (db) => {
  const id = await I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-11-03', contactId: supplier, warehouseId: main, lines: [{ itemId, quantity: qty, unitCost: cost }] });
  await I.postNote(db, id);
});
beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1200', 'Input VAT', 'asset'], ['1300', 'Inventory', 'asset'], ['2000', 'Payables', 'liability'], ['2050', 'GRNI', 'liability'], ['3000', 'Owner', 'equity'], ['5000', 'Cost of sales', 'expense']])
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [f.a.id, code, name, type]);
  await owner.query(`UPDATE companies SET modules = ARRAY['Inventory', 'Production'] WHERE id = $1`, [f.a.id]);
  const item = (sku: string, name: string, unit: string) => as(f.staff, (db) => I.saveItem(db, f.a.id, { sku, name, unit }));
  flour = await item('FL-1', 'Flour', 'kg'); mix = await item('CM-10', 'Cake mix', 'bag'); offcuts = await item('OF-1', 'Flour offcuts', 'kg'); husk = await item('HK-1', 'Husk', 'kg');
  otherItem = await as(f.partner, (db) => I.saveItem(db, f.b.id, { sku: 'OT-1', name: 'Other company item', unit: 'kg' }));
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Najd Wholesale' }));
  main = (await as(f.staff, (db) => D.listWarehouses(db, f.a.id))).find((w) => w.isDefault)!.id;
  scrapStore = await as(f.staff, (db) => D.saveWarehouse(db, f.a.id, { name: 'Scrap store' }));
  otherWh = await as(f.partner, (db) => D.saveWarehouse(db, f.b.id, { name: 'Other warehouse' }));
  await grn(flour, '1000', '2.00');
  bom = await as(f.staff, (db) => P.saveBom(db, f.a.id, { name: 'Mix', itemId: mix, batchQty: '10', lines: [{ itemId: flour, quantity: '10' }] }));            // 2.00 per bag
  bomUses = await as(f.staff, (db) => P.saveBom(db, f.a.id, { name: 'Mix from offcuts', itemId: mix, batchQty: '10', lines: [{ itemId: offcuts, quantity: '10' }] }));
});

const order = (planned: string, outputs?: P.OutputInput[], b = bom) => as(f.staff, (db) => P.saveOrder(db, f.a.id, { bomId: b, plannedQty: planned, orderDate: '2026-11-10', outputs }));
const complete = (id: string, o: P.CompleteInput) => as(f.a.clientAccountant, (db) => P.completeOrder(db, id, o));
const stock = async (itemId: string, wh: string) => (await owner.query(`SELECT qty_on_hand::text AS q, value_on_hand::text AS v FROM item_stock WHERE item_id = $1 AND warehouse_id = $2`, [itemId, wh])).rows[0];
const ledger1300 = async () => Number((await owner.query(`SELECT coalesce(sum(l.debit - l.credit),0)::text AS v FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.company_id = $1 AND a.code = '1300'`, [f.a.id])).rows[0].v);
const subLedger = async () => Number((await owner.query(`SELECT coalesce(sum(value_on_hand),0)::text AS v FROM items WHERE company_id = $1`, [f.a.id])).rows[0].v);
const addsUp = async () => (await owner.query(
  `SELECT i.sku FROM items i WHERE i.company_id = $1 AND (i.qty_on_hand <> coalesce((SELECT sum(s.qty_on_hand) FROM item_stock s WHERE s.item_id = i.id), 0)
      OR i.value_on_hand <> coalesce((SELECT sum(s.value_on_hand) FROM item_stock s WHERE s.item_id = i.id), 0))`, [f.a.id])).rows;
const entry = async (id: string) => (await owner.query(`SELECT a.code, l.debit::text AS d, l.credit::text AS c FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = $1 ORDER BY a.code`, [id])).rows;

describe('scrap kept in stock', () => {
  it('what is kept first reduces the abnormal-scrap loss written off to 5360, and the items go into their warehouse at that value', async () => {
    const id = await order('20', [{ itemId: offcuts, quantity: '5', unitValue: '1.20', warehouseId: scrapStore }]);
    const l0 = await ledger1300();
    const r = await complete(id, { date: '2026-11-12', goodQty: '16', scrapQty: '4' });          // 40.00 of flour; 4 of 20 bags abnormal = 8.00; 5 kg x 1.20 = 6.00 kept
    expect(r).toMatchObject({ materialValue: '40.00', abnormalScrapValue: '8.00', recoveredValue: '6.00', lossValue: '2.00', finishedValue: '32.00', unitCost: '2.00' });
    expect(await stock(offcuts, scrapStore)).toEqual({ q: '5.000', v: '6.00' });
    expect((await entry(r.journalEntryId!)).map((x) => [x.code, x.d, x.c])).toEqual([['1300', '0.00', '2.00'], ['5360', '2.00', '0.00']]);
    expect(await ledger1300() - l0).toBeCloseTo(-2.0, 2);
    expect(await addsUp()).toEqual([]);
    expect(await subLedger()).toBeCloseTo(await ledger1300(), 2);                                // the stock records and the ledger still agree
  });
  it('what is kept beyond the loss lowers the cost of the good units; with nothing written off there is no entry', async () => {
    const id = await order('20', [{ itemId: offcuts, quantity: '10', unitValue: '1.20', warehouseId: scrapStore }]);
    const l0 = await ledger1300();
    const r = await complete(id, { date: '2026-11-13', goodQty: '16', scrapQty: '4' });          // 12.00 kept: 8.00 against the loss, 4.00 off the good units
    expect(r).toMatchObject({ abnormalScrapValue: '8.00', recoveredValue: '12.00', lossValue: '0.00', finishedValue: '28.00', unitCost: '1.75' });
    expect(r.journalEntryId).toBeNull();
    expect(await ledger1300()).toBeCloseTo(l0, 2);
    expect(await subLedger()).toBeCloseTo(await ledger1300(), 2);
    expect(await addsUp()).toEqual([]);
  });
  it('a by-product with no scrap at all lowers the cost of the good units', async () => {
    const id = await order('10', [{ itemId: husk, quantity: '2', unitValue: '3.00' }]);          // goes to the order\'s output warehouse
    const r = await complete(id, { date: '2026-11-14', goodQty: '10', scrapQty: '0' });
    expect(r).toMatchObject({ recoveredValue: '6.00', lossValue: '0.00', finishedValue: '14.00' });
    expect(await stock(husk, main)).toEqual({ q: '2.000', v: '6.00' });
    expect(await subLedger()).toBeCloseTo(await ledger1300(), 2);
  });
  it('with no estimate the value is 0: the quantity is recorded and nothing changes in the cost', async () => {
    const id = await order('20', [{ itemId: offcuts, quantity: '5', warehouseId: scrapStore }]);
    const before = await stock(offcuts, scrapStore);
    const r = await complete(id, { date: '2026-11-15', goodQty: '16', scrapQty: '4' });
    expect(r).toMatchObject({ recoveredValue: '0.00', lossValue: '8.00', finishedValue: '32.00' });
    const after = await stock(offcuts, scrapStore);
    expect(Number(after.q) - Number(before.q)).toBe(5);
    expect(after.v).toBe(before.v);
  });
  it('a value that is more than the cost of the run is refused and nothing moves', async () => {
    const id = await order('20', [{ itemId: offcuts, quantity: '100', unitValue: '1.20', warehouseId: scrapStore }]);   // 120.00 against a run that cost 40.00
    const before = await stock(flour, main);
    await expect(complete(id, { date: '2026-11-16', goodQty: '16', scrapQty: '4' })).rejects.toMatchObject({ key: 'err.prodRecoveryHigh' });
    expect(await stock(flour, main)).toEqual(before);
    expect((await as(f.staff, (db) => P.getOrder(db, id))).status).toBe('draft');
    const none = await order('20', [{ itemId: offcuts, quantity: '50', unitValue: '1.00' }]);   // a run that made nothing good can keep value only up to its own loss (40.00), 50.00 is too much
    await expect(complete(none, { date: '2026-11-16', goodQty: '0', scrapQty: '20' })).rejects.toMatchObject({ key: 'err.prodRecoveryHigh' });
  });
  it('the kept items can be used as a material later, at the value they were recorded at', async () => {
    const have = await stock(offcuts, scrapStore);
    expect(Number(have.q)).toBeGreaterThan(0);
    const id = await as(f.staff, (db) => P.saveOrder(db, f.a.id, { bomId: bomUses, plannedQty: '10', orderDate: '2026-11-20', warehouseId: scrapStore, outputWarehouseId: main }));
    const r = await complete(id, { date: '2026-11-20', goodQty: '10', scrapQty: '0' });
    expect(Number(r.materialValue)).toBeGreaterThan(0);
    expect(await subLedger()).toBeCloseTo(await ledger1300(), 2);
    expect(await addsUp()).toEqual([]);
  });
});

describe('what may be kept', () => {
  it('is refused for the item the order makes, a bad quantity or value, another company\'s item or warehouse', async () => {
    const t = (o: Partial<P.OutputInput>) => order('10', [{ itemId: offcuts, quantity: '1', unitValue: '1.00', ...o }]);
    await expect(t({ itemId: mix })).rejects.toMatchObject({ key: 'err.outputSelf' });
    await expect(t({ itemId: undefined })).rejects.toMatchObject({ key: 'err.outputItem' });
    await expect(t({ quantity: '0' })).rejects.toMatchObject({ key: 'err.outputQty' });
    await expect(t({ quantity: 'abc' })).rejects.toMatchObject({ key: 'err.outputQty' });
    await expect(t({ unitValue: '-1' })).rejects.toMatchObject({ key: 'err.outputValue' });
    await expect(t({ unitValue: '1.234' })).rejects.toMatchObject({ key: 'err.outputValue' });
    await expect(t({ itemId: otherItem })).rejects.toMatchObject({ key: 'err.notFound' });
    await expect(t({ warehouseId: otherWh })).rejects.toThrow();
  });
  it('saving without a value keeps the estimate already given (a role that cannot see amounts must not wipe it); a new line with no value is 0', async () => {
    const id = await order('10', [{ itemId: offcuts, quantity: '3', unitValue: '1.50' }]);
    const first = (await as(f.staff, (db) => P.getOrder(db, id))).outputs;
    expect(first[0]).toMatchObject({ quantity: '3.000', unitValue: '1.50' });
    await as(f.staff, (db) => P.saveOrder(db, f.a.id, { bomId: bom, plannedQty: '10', orderDate: '2026-11-10', outputs: [{ id: first[0].id, itemId: offcuts, quantity: '4' }, { itemId: husk, quantity: '1' }] }, id));
    const next = (await as(f.staff, (db) => P.getOrder(db, id))).outputs;
    expect(next.map((x: { itemId: string; quantity: string; unitValue: string }) => [x.itemId, x.quantity, x.unitValue])).toEqual([[offcuts, '4.000', '1.50'], [husk, '1.000', '0.00']]);
    await as(f.staff, (db) => P.saveOrder(db, f.a.id, { bomId: bom, plannedQty: '10', orderDate: '2026-11-10' }, id));                   // no list: left alone
    expect((await as(f.staff, (db) => P.getOrder(db, id))).outputs).toHaveLength(2);
    await as(f.staff, (db) => P.saveOrder(db, f.a.id, { bomId: bom, plannedQty: '10', orderDate: '2026-11-10', outputs: [] }, id));       // an empty list clears it
    expect((await as(f.staff, (db) => P.getOrder(db, id))).outputs).toHaveLength(0);
  });
  it('can be given when the order is completed, and a completed order\'s kept stock can no longer change', async () => {
    const id = await order('20');
    const r = await complete(id, { date: '2026-11-17', goodQty: '16', scrapQty: '4', outputs: [{ itemId: offcuts, quantity: '2', unitValue: '1.00', warehouseId: scrapStore }] });
    expect(r.recoveredValue).toBe('2.00');
    const o = await as(f.staff, (db) => P.getOrder(db, id));
    expect(o.outputs[0]).toMatchObject({ quantity: '2.000', unitValue: '1.00', value: '2.00', warehouseName: 'Scrap store' });
    await expect(owner.query(`UPDATE production_order_outputs SET quantity = 9 WHERE order_id = $1`, [id])).rejects.toThrow();
    await expect(owner.query(`DELETE FROM production_order_outputs WHERE order_id = $1`, [id])).rejects.toThrow();
    await expect(owner.query(`UPDATE production_order_outputs SET value = 999 WHERE order_id = $1`, [id])).rejects.toThrow();
  });
  it('the value of a draft line cannot be set by hand: only completing sets it', async () => {
    const id = await order('10', [{ itemId: offcuts, quantity: '1', unitValue: '1.00' }]);
    await expect(owner.query(`UPDATE production_order_outputs SET value = 99 WHERE order_id = $1`, [id])).rejects.toThrow();
    await owner.query(`UPDATE production_orders SET recovered_value = 5 WHERE id = $1`, [id]);                                           // quietly ignored
    expect((await as(f.staff, (db) => P.getOrder(db, id))).recoveredValue).toBeNull();
  });
});

describe('controls and money', () => {
  it('another company cannot see or add kept stock of this company\'s orders (row-level security)', async () => {
    const id = await order('10', [{ itemId: offcuts, quantity: '1', unitValue: '1.00' }]);
    expect((await as(f.b.clientAccountant, (db) => db.query(`SELECT count(*)::int AS n FROM production_order_outputs WHERE order_id = $1`, [id]))).rows[0].n).toBe(0);
    await expect(as(f.b.clientAccountant, (db) => db.query(`INSERT INTO production_order_outputs (company_id, order_id, line_no, item_id, warehouse_id, quantity) VALUES ($1,$2,9,$3,$4,1)`, [f.a.id, id, offcuts, main]))).rejects.toThrow();
  });
  it('the audit log records the kept stock', async () => {
    const id = await order('10', [{ itemId: husk, quantity: '1', unitValue: '1.00' }]);
    await complete(id, { date: '2026-11-18', goodQty: '10', scrapQty: '0' });
    const rows = (await owner.query(`SELECT DISTINCT table_name FROM audit_log WHERE company_id = $1 AND (row_id = $2 OR detail::text LIKE '%' || $2 || '%')`, [f.a.id, id])).rows.map((r) => r.table_name);
    expect(rows).toEqual(expect.arrayContaining(['production_orders', 'production_order_outputs']));
  });
  it('two completions at once post the kept stock once', async () => {
    const id = await order('10', [{ itemId: husk, quantity: '2', unitValue: '1.00' }]);
    const before = await stock(husk, main);
    const r = await Promise.allSettled([complete(id, { date: '2026-11-19', goodQty: '10', scrapQty: '0' }), complete(id, { date: '2026-11-19', goodQty: '10', scrapQty: '0' })]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(Number((await stock(husk, main)).q) - Number(before.q)).toBe(2);
    expect(await addsUp()).toEqual([]);
    expect(await subLedger()).toBeCloseTo(await ledger1300(), 2);
  });
  it('production_figures() agrees with runFigures() when something is kept', async () => {
    const id = await order('20', [{ itemId: offcuts, quantity: '5', unitValue: '1.20' }, { itemId: husk, quantity: '2', unitValue: '0.50' }]);
    await owner.query(`UPDATE production_order_lines SET actual_qty = 22 WHERE order_id = $1`, [id]);
    const db = (await owner.query(`SELECT production_figures(o, 16, 4) AS f FROM production_orders o WHERE o.id = $1`, [id])).rows[0].f;
    const ts = runFigures({ lines: [{ value: db.lines[0].value, actualQty: '22.000', allowedQty: '20.000' }], costs: [], goodQty: '16', scrapQty: '4', normalScrapPct: '0', recovered: '7.00' });
    expect({ recovered: db.recovered, loss_gross: db.loss_gross, recovered_to_loss: db.recovered_to_loss, recovered_to_good: db.recovered_to_good, loss: db.loss, finished: db.finished, excess: db.excess })
      .toEqual({ recovered: ts.recovered, loss_gross: ts.lossGross, recovered_to_loss: ts.recoveredToLoss, recovered_to_good: ts.recoveredToGood, loss: ts.loss, finished: ts.finished, excess: ts.excess });
  });
});
