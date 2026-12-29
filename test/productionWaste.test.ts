// Production: reusable waste (db/migrations/0194_production_waste.sql). Kept scrap stays in stock until a quantity is disposed of, scrapped or sold.
// Each action is a goods-delivered note at the warehouse's average cost: disposed and scrapped go to 5360 Production wastage, sold goes to cost of sales with the buyer on the note.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as I from '../src/books/inventoryService.js';
import * as D from '../src/books/stockDepthService.js';
import * as S from '../src/books/documentsService.js';
import * as P from '../src/books/productionService.js';

let f: Fixture, flour: string, mix: string, offcuts: string, otherItem: string, supplier: string, buyer: string, main: string, scrapStore: string;
beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1200', 'Input VAT', 'asset'], ['1300', 'Inventory', 'asset'], ['2000', 'Payables', 'liability'], ['2050', 'GRNI', 'liability'], ['3000', 'Owner', 'equity'], ['5000', 'Cost of sales', 'expense']])
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [f.a.id, code, name, type]);
  await owner.query(`UPDATE companies SET modules = ARRAY['Inventory', 'Production'] WHERE id = $1`, [f.a.id]);
  const item = (sku: string, name: string, unit: string) => as(f.staff, (db) => I.saveItem(db, f.a.id, { sku, name, unit }));
  flour = await item('FL-1', 'Flour', 'kg'); mix = await item('CM-10', 'Cake mix', 'bag'); offcuts = await item('OF-1', 'Flour offcuts', 'kg');
  otherItem = await as(f.partner, (db) => I.saveItem(db, f.b.id, { sku: 'OT-1', name: 'Other company item', unit: 'kg' }));
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Najd Wholesale' }));
  buyer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Scrap Buyer' }));
  main = (await as(f.staff, (db) => D.listWarehouses(db, f.a.id))).find((w) => w.isDefault)!.id;
  scrapStore = await as(f.staff, (db) => D.saveWarehouse(db, f.a.id, { name: 'Scrap store' }));
  await as(f.a.clientAccountant, async (db) => {
    const id = await I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-11-03', contactId: supplier, warehouseId: main, lines: [{ itemId: flour, quantity: '1000', unitCost: '2.00' }] });
    await I.postNote(db, id);
  });
  const bom = await as(f.staff, (db) => P.saveBom(db, f.a.id, { name: 'Mix', itemId: mix, batchQty: '10', lines: [{ itemId: flour, quantity: '10' }] }));
  const id = await as(f.staff, (db) => P.saveOrder(db, f.a.id, { bomId: bom, plannedQty: '20', orderDate: '2026-11-10', outputs: [{ itemId: offcuts, quantity: '5', unitValue: '1.20', warehouseId: scrapStore }] }));
  await as(f.a.clientAccountant, (db) => P.completeOrder(db, id, { date: '2026-11-12', goodQty: '16', scrapQty: '4' }));   // 5 kg of offcuts kept at 6.00
});

const act = (w: P.WasteInput) => as(f.a.clientAccountant, (db) => P.recordWaste(db, f.a.id, { itemId: offcuts, warehouseId: scrapStore, date: '2026-11-20', ...w }));
const list = () => as(f.a.clientAccountant, (db) => P.reusableWaste(db, f.a.id));
const stock = async () => (await owner.query(`SELECT qty_on_hand::text AS q, value_on_hand::text AS v FROM item_stock WHERE item_id = $1 AND warehouse_id = $2`, [offcuts, scrapStore])).rows[0];
const entryOf = async (noteId: string) => (await owner.query(
  `SELECT a.code, l.debit::text AS d, l.credit::text AS c FROM stock_notes n JOIN journal_lines l ON l.entry_id = n.journal_entry_id JOIN accounts a ON a.id = l.account_id WHERE n.id = $1 ORDER BY a.code`, [noteId])).rows.map((x) => [x.code, x.d, x.c]);
const ledger1300 = async () => Number((await owner.query(`SELECT coalesce(sum(l.debit - l.credit),0)::text AS v FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.company_id = $1 AND a.code = '1300'`, [f.a.id])).rows[0].v);
const subLedger = async () => Number((await owner.query(`SELECT coalesce(sum(value_on_hand),0)::text AS v FROM items WHERE company_id = $1`, [f.a.id])).rows[0].v);

describe('reusable waste', () => {
  it('lists what a run kept and is still in stock, and only that', async () => {
    const r = await list();
    expect(r.stock.map((x) => [x.itemName, x.warehouseName, x.qty, x.value, x.lastOrder !== null])).toEqual([['Flour offcuts', 'Scrap store', '5.000', '6.00', true]]);
    expect(r.totalValue).toBe('6.00');
    expect(r.history).toEqual([]);
  });
  it('disposing of a quantity takes it out at average cost and charges 5360 Production wastage', async () => {
    const r = await act({ action: 'dispose', quantity: '2', reason: 'Damp' });
    expect(r.value).toBe('2.40');
    expect(await stock()).toEqual({ q: '3.000', v: '3.60' });
    expect(await entryOf(r.noteId)).toEqual([['1300', '0.00', '2.40'], ['5360', '2.40', '0.00']]);
    expect((await list()).history.map((h) => [h.action, h.qty, h.value, h.reason])).toEqual([['dispose', '2.000', '2.40', 'Damp']]);
  });
  it('a sale takes the stock out to cost of sales with the buyer on the note, and needs a buyer', async () => {
    await expect(act({ action: 'sell', quantity: '1' })).rejects.toMatchObject({ status: 400 });
    const r = await act({ action: 'sell', quantity: '1', contactId: buyer });
    expect(await entryOf(r.noteId)).toEqual([['1300', '0.00', '1.20'], ['5000', '1.20', '0.00']]);
    expect((await owner.query(`SELECT contact_id FROM stock_notes WHERE id = $1`, [r.noteId])).rows[0].contact_id).toBe(buyer);
    expect(await stock()).toEqual({ q: '2.000', v: '2.40' });
  });
  it('scrapping the rest empties the list; the books and the stock records agree throughout', async () => {
    const r = await act({ action: 'scrap', quantity: '2' });
    expect(await entryOf(r.noteId)).toEqual([['1300', '0.00', '2.40'], ['5360', '2.40', '0.00']]);
    expect((await list()).stock).toEqual([]);
    expect((await list()).history.map((h) => h.action).sort()).toEqual(['dispose', 'scrap', 'sell']);
    expect(await subLedger()).toBeCloseTo(await ledger1300(), 2);
  });
  it('refuses more than is there, items a run never kept, another company\'s item and a bad action', async () => {
    await expect(act({ action: 'dispose', quantity: '1' })).rejects.toMatchObject({ status: 400 });                      // nothing left
    await expect(act({ itemId: flour, warehouseId: main, action: 'dispose', quantity: '1' })).rejects.toMatchObject({ status: 400 });   // flour is a material, not kept waste
    await expect(act({ itemId: otherItem, action: 'dispose', quantity: '1' })).rejects.toBeTruthy();
    await expect(act({ action: 'burn', quantity: '1' })).rejects.toMatchObject({ status: 400 });
    await expect(act({ action: 'dispose', quantity: '0' })).rejects.toMatchObject({ status: 400 });
  });
  it('what was done with waste is never changed or removed', async () => {
    await expect(owner.query(`UPDATE production_waste_actions SET quantity = 9 WHERE company_id = $1`, [f.a.id])).rejects.toThrow(/never changed/);
    await expect(owner.query(`DELETE FROM production_waste_actions WHERE company_id = $1`, [f.a.id])).rejects.toThrow(/never changed/);
  });
});

describe('the monthly production summary', () => {
  const summary = (month?: string) => as(f.a.clientAccountant, (db) => P.monthlySummary(db, f.a.id, month));
  it('adds up a month of runs, waste actions and ties them to Inventory and to 5360', async () => {
    // a second run, making two grades: 12 bags of mix and 6 of a lighter mix from 40.00 of flour, 2 bags scrapped (abnormal, no normal rate)
    const lite = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'CM-11', name: 'Light cake mix', unit: 'bag' }));
    const bom = await as(f.staff, (db) => P.saveBom(db, f.a.id, { name: 'Mix and light mix', itemId: mix, batchQty: '10', lines: [{ itemId: flour, quantity: '10' }], coProducts: [{ itemId: lite }] }));
    const o = await as(f.staff, async (db) => P.getOrder(db, await P.saveOrder(db, f.a.id, { bomId: bom, plannedQty: '20', orderDate: '2026-11-24' })));
    await as(f.a.clientAccountant, (db) => P.completeOrder(db, o.id, { date: '2026-11-25', goodQty: '12', scrapQty: '2', coProducts: [{ id: o.coProducts[0].id, quantity: '6' }] }));
    const r = await summary('2026-11');
    expect(r.totals).toMatchObject({ orders: 2, material: '80.00', conversion: '0.00', finished: '68.00', loss: '6.00', recovered: '6.00', goodQty: '34.000', scrapQty: '6.000', yieldPct: '85.00' });
    expect(r.made.map((x) => [x.itemName, x.qty, x.value, x.unitCost])).toEqual([['Cake mix', '28.000', '56.00', '2.00'], ['Light cake mix', '6.000', '12.00', '2.00']]);
    expect(r.materials.map((x) => [x.itemName, x.used, x.value])).toEqual([['Flour', '40.000', '80.00']]);
    expect(r.kept.map((x) => [x.itemName, x.qty, x.value])).toEqual([['Flour offcuts', '5.000', '6.00']]);
    expect(r.wasteTotals).toEqual({ disposed: '2.40', scrapped: '2.40', sold: '1.20' });
    expect(r.inventory).toMatchObject({ stockOut: '80.00', stockIn: '74.00', change: '-6.00', ledgerMovement: '-6.00', agrees: true });
    expect(r.wastage).toEqual({ fromRuns: '6.00', disposedScrapped: '4.80', books: '10.80', other: '0.00' });
    expect(await subLedger()).toBeCloseTo(await ledger1300(), 2);
  });
  it('an empty month is all zeros and ties; a bad month falls back to the current month', async () => {
    const r = await summary('2026-10');
    expect(r.totals).toMatchObject({ orders: 0, material: '0.00', finished: '0.00', yieldPct: null });
    expect(r.made).toEqual([]);
    expect(r.inventory).toMatchObject({ change: '0.00', ledgerMovement: '0.00', agrees: true });
    expect((await summary('nonsense')).month).toMatch(/^\d{4}-\d{2}$/);
  });
});
