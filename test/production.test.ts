// Production, step P1 (db/migrations/0160_production.sql): formulas (bills of materials), production orders, and the one-step completion.
// Completing an order takes the materials out of the warehouse at ITS average cost and puts the finished goods in at that cost. Materials and
// finished goods are both on 1300 Inventory, so the ledger moves only for the scrapped share: Dr 5360 Production wastage / Cr 1300 Inventory.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, addPeriod, type Fixture } from './helpers.js';
import * as I from '../src/books/inventoryService.js';
import * as D from '../src/books/stockDepthService.js';
import * as S from '../src/books/documentsService.js';
import * as P from '../src/books/productionService.js';
import { reverseFromJournal } from '../src/books/ledgerService.js';

let f: Fixture, flour: string, sugar: string, mix: string, supplier: string, main: string, store: string, bom: string, otherItem: string;
beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1200', 'Input VAT', 'asset'], ['1300', 'Inventory', 'asset'], ['2000', 'Payables', 'liability'], ['2050', 'GRNI', 'liability'], ['3000', 'Owner', 'equity']])
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [f.a.id, code, name, type]);
  await owner.query(`UPDATE companies SET modules = ARRAY['Inventory', 'Production'] WHERE id = $1`, [f.a.id]);
  flour = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'FL-1', name: 'Flour', unit: 'kg' }));
  sugar = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'SG-1', name: 'Sugar', unit: 'kg' }));
  mix = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'CM-10', name: 'Cake mix 10 kg', unit: 'bag' }));
  otherItem = await as(f.partner, (db) => I.saveItem(db, f.b.id, { sku: 'OT-1', name: 'Other company item', unit: 'kg' }));
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Najd Wholesale' }));
  main = (await as(f.staff, (db) => D.listWarehouses(db, f.a.id))).find((w) => w.isDefault)!.id;
  store = await as(f.staff, (db) => D.saveWarehouse(db, f.a.id, { name: 'Finished store' }));
  const grn = (itemId: string, qty: string, cost: string) => as(f.a.clientAccountant, async (db) => {
    const id = await I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-11-03', contactId: supplier, warehouseId: main, lines: [{ itemId, quantity: qty, unitCost: cost }] });
    await I.postNote(db, id);
  });
  await grn(flour, '100', '2.00');     // 200.00
  await grn(sugar, '50', '4.00');      // 200.00
  bom = await as(f.staff, (db) => P.saveBom(db, f.a.id, { name: 'Cake mix, 10 kg bag', itemId: mix, batchQty: '10', lines: [{ itemId: flour, quantity: '6' }, { itemId: sugar, quantity: '4', wastagePct: '5' }] }));
});

const stock = async (itemId: string, wh = main) => (await owner.query(`SELECT qty_on_hand::text AS q, value_on_hand::text AS v FROM item_stock WHERE item_id = $1 AND warehouse_id = $2`, [itemId, wh])).rows[0];
const totals = async (itemId: string) => (await owner.query(`SELECT qty_on_hand::text AS q, value_on_hand::text AS v FROM items WHERE id = $1`, [itemId])).rows[0];
const addsUp = async () => (await owner.query(
  `SELECT i.sku FROM items i WHERE i.company_id = $1 AND (i.qty_on_hand <> coalesce((SELECT sum(s.qty_on_hand) FROM item_stock s WHERE s.item_id = i.id), 0)
      OR i.value_on_hand <> coalesce((SELECT sum(s.value_on_hand) FROM item_stock s WHERE s.item_id = i.id), 0))`, [f.a.id])).rows;
const books = async () => (await owner.query(`SELECT coalesce(sum(l.debit - l.credit),0)::text AS v FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.company_id = $1 AND a.code = '1300'`, [f.a.id])).rows[0].v;
const order = (planned: string, extra: Partial<P.OrderInput> = {}) => as(f.staff, (db) => P.saveOrder(db, f.a.id, { bomId: bom, plannedQty: planned, orderDate: '2026-11-10', ...extra }));
const complete = (id: string, o: P.CompleteInput) => as(f.a.clientAccountant, (db) => P.completeOrder(db, id, o));
const line = (o: { lines: { itemId: string; id: string; plannedQty: string }[] }, itemId: string) => o.lines.find((l) => l.itemId === itemId)!;

describe('formulas', () => {
  it('a formula keeps its finished item, batch size and materials with their wastage', async () => {
    const b = await as(f.staff, (db) => P.getBom(db, bom));
    expect(b).toMatchObject({ name: 'Cake mix, 10 kg bag', itemId: mix, batchQty: '10.000', status: 'active' });
    expect(b.lines.map((l: { itemId: string; quantity: string; wastagePct: string }) => [l.itemId, l.quantity, l.wastagePct])).toEqual([[flour, '6.000', '0.00'], [sugar, '4.000', '5.00']]);
    const list = await as(f.staff, (db) => P.listBoms(db, f.a.id));
    expect(list.find((x: { id: string }) => x.id === bom)).toMatchObject({ lineCount: 2, itemName: 'Cake mix 10 kg' });
  });
  it('is refused without a name, an item, a batch size or any material', async () => {
    const t = (o: Partial<P.BomInput>) => as(f.staff, (db) => P.saveBom(db, f.a.id, { name: 'X', itemId: mix, batchQty: '1', lines: [{ itemId: flour, quantity: '1' }], ...o }));
    await expect(t({ name: ' ' })).rejects.toMatchObject({ key: 'err.bomName' });
    await expect(t({ itemId: undefined })).rejects.toMatchObject({ key: 'err.bomItem' });
    await expect(t({ batchQty: '0' })).rejects.toMatchObject({ key: 'err.bomBatch' });
    await expect(t({ batchQty: 'abc' })).rejects.toMatchObject({ key: 'err.bomBatch' });
    await expect(t({ lines: [] })).rejects.toMatchObject({ key: 'err.bomNoLines' });
  });
  it('is refused with a bad quantity or wastage, a repeated material, its own finished item as a material, or another company\'s item', async () => {
    const t = (lines: P.BomLineInput[]) => as(f.staff, (db) => P.saveBom(db, f.a.id, { name: 'Y', itemId: mix, batchQty: '1', lines }));
    await expect(t([{ itemId: flour, quantity: '0' }])).rejects.toMatchObject({ key: 'err.bomLineQty' });
    await expect(t([{ itemId: flour, quantity: '1.2345' }])).rejects.toMatchObject({ key: 'err.bomLineQty' });
    await expect(t([{ itemId: flour, quantity: '1', wastagePct: '101' }])).rejects.toMatchObject({ key: 'err.bomWastage' });
    await expect(t([{ itemId: flour, quantity: '1', wastagePct: '-1' }])).rejects.toMatchObject({ key: 'err.bomWastage' });
    await expect(t([{ itemId: flour, quantity: '1' }, { itemId: flour, quantity: '2' }])).rejects.toMatchObject({ key: 'err.bomDuplicate' });
    await expect(t([{ itemId: mix, quantity: '1' }])).rejects.toMatchObject({ key: 'err.bomSelf' });
    await expect(t([{ itemId: otherItem, quantity: '1' }])).rejects.toMatchObject({ key: 'err.notFound' });
  });
  it('can be edited (the materials are replaced) and archived; a formula name is unique in the company', async () => {
    const id = await as(f.staff, (db) => P.saveBom(db, f.a.id, { name: 'Scratch formula', itemId: mix, batchQty: '2', lines: [{ itemId: flour, quantity: '1' }] }));
    await as(f.staff, (db) => P.saveBom(db, f.a.id, { name: 'Scratch formula', itemId: mix, batchQty: '4', lines: [{ itemId: sugar, quantity: '3' }] }, id));
    const b = await as(f.staff, (db) => P.getBom(db, id));
    expect(b.batchQty).toBe('4.000');
    expect(b.lines.map((l: { itemId: string }) => l.itemId)).toEqual([sugar]);
    await expect(as(f.staff, (db) => P.saveBom(db, f.a.id, { name: 'scratch FORMULA', itemId: mix, batchQty: '1', lines: [{ itemId: flour, quantity: '1' }] }))).rejects.toMatchObject({ key: 'err.bomDuplicateName' });
    await as(f.staff, (db) => P.saveBom(db, f.a.id, { name: 'Scratch formula', itemId: mix, batchQty: '4', status: 'archived', lines: [{ itemId: sugar, quantity: '3' }] }, id));
    expect((await as(f.staff, (db) => P.getBom(db, id))).status).toBe('archived');
    await expect(order('5', { bomId: id })).rejects.toMatchObject({ key: 'err.orderBomArchived' });
  });
});

describe('a production order', () => {
  it('works out the materials from the formula: per batch, times the batches, plus the wastage; and shows what the warehouse holds', async () => {
    const id = await order('50');
    const o = await as(f.staff, (db) => P.getOrder(db, id));
    expect(o).toMatchObject({ status: 'draft', itemId: mix, plannedQty: '50.000', warehouseId: main, outputWarehouseId: main, number: expect.stringMatching(/^PRD-/) });
    expect(line(o, flour)).toMatchObject({ plannedQty: '30.000', actualQty: '30.000', available: '100.000', short: false });
    expect(line(o, sugar)).toMatchObject({ plannedQty: '21.000', actualQty: '21.000', available: '50.000', short: false });
    expect(o.anyShort).toBe(false);
  });
  it('flags what is short, and a draft can be changed; a changed quantity works the materials out again', async () => {
    const id = await order('200');
    let o = await as(f.staff, (db) => P.getOrder(db, id));
    expect(line(o, flour)).toMatchObject({ plannedQty: '120.000', short: true });
    expect(o.anyShort).toBe(true);
    await as(f.staff, (db) => P.saveOrder(db, f.a.id, { bomId: bom, plannedQty: '10', orderDate: '2026-11-11' }, id));
    o = await as(f.staff, (db) => P.getOrder(db, id));
    expect(line(o, flour).plannedQty).toBe('6.000');
    expect(o.anyShort).toBe(false);
    expect(o.orderDate).toBe('2026-11-11');
  });
  it('numbers its orders one after another, and is refused for a missing quantity or date, or another company\'s warehouse or formula', async () => {
    const a = await order('1'), b = await order('1');
    const num = async (id: string) => (await as(f.staff, (db) => P.getOrder(db, id))).number as string;
    expect(Number((await num(b)).replace(/\D/g, ''))).toBe(Number((await num(a)).replace(/\D/g, '')) + 1);
    await expect(order('0')).rejects.toMatchObject({ key: 'err.orderQty' });
    await expect(order('-3')).rejects.toMatchObject({ key: 'err.orderQty' });
    await expect(order('5', { orderDate: '' })).rejects.toMatchObject({ key: 'err.orderDate' });
    const foreign = (await as(f.partner, (db) => D.listWarehouses(db, f.b.id)))[0]!.id;
    await expect(order('5', { warehouseId: foreign })).rejects.toMatchObject({ key: 'err.notFound' });
    const bMods = (await owner.query(`SELECT modules FROM companies WHERE id = $1`, [f.b.id])).rows[0].modules;
    await owner.query(`UPDATE companies SET modules = ARRAY['Inventory', 'Production'] WHERE id = $1`, [f.b.id]);
    try {
      await expect(as(f.partner, (db) => P.saveOrder(db, f.b.id, { bomId: bom, plannedQty: '1', orderDate: '2026-11-10' }))).rejects.toMatchObject({ key: 'err.notFound' });   // a formula of company A
    } finally { await owner.query(`UPDATE companies SET modules = $2 WHERE id = $1`, [f.b.id, bMods]); }
  });
  it('a draft can be cancelled, and a cancelled order cannot be completed or changed', async () => {
    const id = await order('3');
    await as(f.staff, (db) => P.cancelOrder(db, id));
    expect((await as(f.staff, (db) => P.getOrder(db, id))).status).toBe('cancelled');
    await expect(complete(id, { date: '2026-11-12', goodQty: '3', scrapQty: '0' })).rejects.toMatchObject({ key: 'err.orderNotDraft' });
    await expect(as(f.staff, (db) => P.saveOrder(db, f.a.id, { bomId: bom, plannedQty: '4', orderDate: '2026-11-11' }, id))).rejects.toMatchObject({ key: 'err.orderNotDraft' });
  });
});

describe('completing an order', () => {
  let first: string, second: string;
  it('refuses to complete when the warehouse does not hold enough, and changes nothing', async () => {
    const big = await order('500');
    const before = [await stock(flour), await stock(sugar)];
    await expect(complete(big, { date: '2026-11-12', goodQty: '500', scrapQty: '0' })).rejects.toMatchObject({ key: 'err.prodNotEnough' });
    expect([await stock(flour), await stock(sugar)]).toEqual(before);
    expect((await as(f.staff, (db) => P.getOrder(db, big))).status).toBe('draft');
  });
  it('good units only: the materials leave at the warehouse average, the finished goods come in at that cost, and the ledger does not move', async () => {
    first = await order('50');
    const books0 = await books();
    const r = await complete(first, { date: '2026-11-12', goodQty: '50', scrapQty: '0' });
    expect(r).toMatchObject({ materialValue: '144.00', finishedValue: '144.00', lossValue: '0.00', unitCost: '2.88', journalEntryId: null });
    expect(await stock(flour)).toEqual({ q: '70.000', v: '140.00' });       // 30 kg at 2.00
    expect(await stock(sugar)).toEqual({ q: '29.000', v: '116.00' });       // 21 kg at 4.00
    expect(await stock(mix)).toEqual({ q: '50.000', v: '144.00' });
    expect(await totals(mix)).toEqual({ q: '50.000', v: '144.00' });
    expect(await addsUp()).toEqual([]);
    expect(await books()).toBe(books0);                                      // no entry: the value only moved inside Inventory
    const o = await as(f.staff, (db) => P.getOrder(db, first));
    expect(o).toMatchObject({ status: 'completed', goodQty: '50.000', scrapQty: '0.000', materialValue: '144.00', finishedValue: '144.00', lossValue: '0.00', completedDate: '2026-11-12' });
    expect(line(o, flour)).toMatchObject({ actualQty: '30.000', value: '60.00' });
    expect(line(o, sugar)).toMatchObject({ actualQty: '21.000', value: '84.00' });
  });
  it('with scrap: the finished goods carry their share, and the scrapped share is written off to Production wastage, balanced and tagged to the order', async () => {
    second = await order('20');
    const books0 = await books();
    const r = await complete(second, { date: '2026-11-13', goodQty: '18', scrapQty: '2' });
    expect(r).toMatchObject({ materialValue: '57.60', finishedValue: '51.84', lossValue: '5.76', unitCost: '2.88' });
    expect(r.journalEntryId).toBeTruthy();
    expect(await stock(mix)).toEqual({ q: '68.000', v: '195.84' });
    expect(await addsUp()).toEqual([]);
    const lines = (await owner.query(
      `SELECT a.code, l.debit::text AS d, l.credit::text AS c FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = $1 ORDER BY a.code`, [r.journalEntryId])).rows;
    expect(lines).toEqual([{ code: '1300', d: '0.00', c: '5.76' }, { code: '5360', d: '5.76', c: '0.00' }]);
    const e = (await owner.query(`SELECT source_type, source_id, entry_date::text AS d FROM journal_entries WHERE id = $1`, [r.journalEntryId])).rows[0];
    expect(e).toMatchObject({ source_type: 'production', source_id: second, d: '2026-11-13' });
    expect(Number(await books()) - Number(books0)).toBeCloseTo(-5.76, 2);   // Inventory in the books fell by the loss, as did the stock value
  });
  it('the actual quantities can differ from the plan: the stock really used leaves the warehouse, but material beyond the formula is expensed as abnormal waste, not added to the finished goods (IAS 2.16)', async () => {
    const id = await order('10');
    const o = await as(f.staff, (db) => P.getOrder(db, id));
    const r = await complete(id, { date: '2026-11-14', goodQty: '10', scrapQty: '0', lines: [{ id: line(o, flour).id, actualQty: '7' }] });
    // 7 kg flour = 14.00 and 4.2 kg sugar = 16.80 left stock; the formula allows 6 kg flour (12.00), so 2.00 is expensed and the units carry 28.80
    expect(r).toMatchObject({ materialValue: '30.80', excessValue: '2.00', lossValue: '2.00', finishedValue: '28.80', unitCost: '2.88' });
    expect(await addsUp()).toEqual([]);
    expect(await stock(flour)).toEqual({ q: '51.000', v: '102.00' });
    expect((await as(f.staff, (db) => P.getOrder(db, id))).lines.find((l: { itemId: string }) => l.itemId === flour).actualQty).toBe('7.000');
  });
  it('the finished goods can go to another warehouse than the one the materials came from', async () => {
    const id = await order('10', { outputWarehouseId: store });
    await complete(id, { date: '2026-11-15', goodQty: '10', scrapQty: '0' });
    expect(await stock(mix, store)).toMatchObject({ q: '10.000' });
    expect((await stock(mix, main)).q).toBe('78.000');                       // 50 + 18 + 10 (order three) stayed in the main warehouse
    expect(await addsUp()).toEqual([]);
  });
  it('a run that made nothing good writes all the materials off', async () => {
    const id = await order('10');
    const r = await complete(id, { date: '2026-11-16', goodQty: '0', scrapQty: '10' });
    expect(r).toMatchObject({ finishedValue: '0.00', unitCost: null });
    expect(r.lossValue).toBe(r.materialValue);
    expect(r.journalEntryId).toBeTruthy();
    expect(await addsUp()).toEqual([]);
  });
  it('needs a good or a scrapped quantity, a date, and valid quantities', async () => {
    const id = await order('5');
    await expect(complete(id, { date: '2026-11-17', goodQty: '0', scrapQty: '0' })).rejects.toMatchObject({ key: 'err.prodOutput' });
    await expect(complete(id, { date: '', goodQty: '5', scrapQty: '0' })).rejects.toMatchObject({ key: 'err.orderDate' });
    await expect(complete(id, { date: '2026-11-17', goodQty: '-1', scrapQty: '0' })).rejects.toMatchObject({ key: 'err.prodOutput' });
    await expect(complete(id, { date: '2026-11-17', goodQty: '5', scrapQty: '0', lines: [{ id: 'not-a-line', actualQty: '1' }] })).rejects.toBeTruthy();
    expect((await as(f.staff, (db) => P.getOrder(db, id))).status).toBe('draft');
  });
  it('a completed order cannot be completed again, changed or cancelled, in the service or straight in the database', async () => {
    await expect(complete(first, { date: '2026-11-12', goodQty: '50', scrapQty: '0' })).rejects.toMatchObject({ key: 'err.orderNotDraft' });
    await expect(as(f.staff, (db) => P.cancelOrder(db, first))).rejects.toMatchObject({ key: 'err.orderNotDraft' });
    await expect(owner.query(`UPDATE production_orders SET planned_qty = 1 WHERE id = $1`, [first])).rejects.toThrow();
    await expect(owner.query(`UPDATE production_orders SET status = 'cancelled' WHERE id = $1`, [first])).rejects.toThrow();
    await expect(owner.query(`DELETE FROM production_orders WHERE id = $1`, [first])).rejects.toThrow();
    await expect(owner.query(`UPDATE production_order_lines SET actual_qty = 1 WHERE order_id = $1`, [first])).rejects.toThrow();
  });
  it('the database refuses a completion that was not made by the service: no values, or values that are not the warehouse average', async () => {
    const id = await order('5');
    await expect(owner.query(`UPDATE production_orders SET status = 'completed', completed_date = '2026-11-18', good_qty = 4, scrap_qty = 1 WHERE id = $1`, [id])).rejects.toThrow();   // a loss with no entry for it
    await expect(owner.query(`UPDATE production_orders SET status = 'completed', completed_date = '2026-11-18', good_qty = 0, scrap_qty = 0 WHERE id = $1`, [id])).rejects.toThrow();   // nothing made, nothing lost
    await expect(owner.query(`UPDATE production_order_lines SET value = 1.00 WHERE order_id = $1`, [id])).rejects.toThrow();    // a line's value is set only by completing
    expect((await as(f.staff, (db) => P.getOrder(db, id))).status).toBe('draft');
    expect(await addsUp()).toEqual([]);
  });
  it('a loss entry made by production cannot be reversed from the journal', async () => {
    const entry = (await owner.query(`SELECT journal_entry_id AS id FROM production_orders WHERE id = $1`, [second])).rows[0].id;
    await expect(as(f.a.clientAccountant, (db) => reverseFromJournal(db, entry, '2026-11-20'))).rejects.toMatchObject({ key: 'err.reverseSystemEntry' });
  });
  it('is refused in a locked period, whether or not there is a loss', async () => {
    await addPeriod(f.a.id, '2026-01-01', '2026-01-31', true);
    const id = await order('5', { orderDate: '2026-01-20' });
    await expect(complete(id, { date: '2026-01-20', goodQty: '5', scrapQty: '0' })).rejects.toMatchObject({ key: 'err.periodLocked' });
    await expect(complete(id, { date: '2026-01-20', goodQty: '4', scrapQty: '1' })).rejects.toMatchObject({ key: 'err.periodLocked' });
    expect((await as(f.staff, (db) => P.getOrder(db, id))).status).toBe('draft');
  });
  it('the orders list shows each order with its number, item, quantity and status, newest drafts first', async () => {
    const list = await as(f.staff, (db) => P.listOrders(db, f.a.id));
    expect(list.length).toBeGreaterThan(5);
    expect(list.find((o: { id: string }) => o.id === first)).toMatchObject({ status: 'completed', itemName: 'Cake mix 10 kg', goodQty: '50.000' });
    const drafts = list.filter((o: { status: string }) => o.status === 'draft').length;
    expect(list.slice(0, drafts).every((o: { status: string }) => o.status === 'draft')).toBe(true);
    expect((await as(f.staff, (db) => P.listOrders(db, f.a.id, 'zzz-no-match'))).length).toBe(0);
  });
});

describe('separation between companies', () => {
  it('another company sees none of these formulas or orders', async () => {
    expect(await as(f.partner, (db) => P.listBoms(db, f.b.id))).toEqual([]);
    expect(await as(f.partner, (db) => P.listOrders(db, f.b.id))).toEqual([]);
    await expect(as(f.partner, (db) => P.getBom(db, bom, f.b.id))).rejects.toMatchObject({ status: 404 });
  });
  it('a company without the Production module cannot make a formula', async () => {
    await expect(as(f.partner, (db) => P.saveBom(db, f.b.id, { name: 'N', itemId: otherItem, batchQty: '1', lines: [{ itemId: otherItem, quantity: '1' }] }))).rejects.toBeTruthy();
  });
});

describe('the lists for the forms', () => {
  it('offer the active items, the active warehouses and the cost centres of this company only', async () => {
    const p = await as(f.staff, (db) => P.pickLists(db, f.a.id));
    expect(p.items.map((i: { id: string }) => i.id)).toEqual(expect.arrayContaining([flour, sugar, mix]));
    expect(p.items.some((i: { id: string }) => i.id === otherItem)).toBe(false);
    expect(p.warehouses.map((w: { id: string }) => w.id)).toEqual(expect.arrayContaining([main, store]));
    expect(Array.isArray(p.costCentres)).toBe(true);
    await expect(as(f.partner, (db) => P.pickLists(db, f.b.id))).rejects.toMatchObject({ key: 'err.prodOff' });
  });
});
