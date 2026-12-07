// A separate cost per warehouse (db/migrations/0129): each warehouse keeps its own value of every item, so its own average cost.
// Receipts add to the warehouse they land in, deliveries and counts take the warehouse's average, a transfer carries the value
// it takes out of the sending warehouse, and the warehouses still add up to the item and to 1300 Inventory in the books.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as I from '../src/books/inventoryService.js';
import * as D from '../src/books/stockDepthService.js';
import * as S from '../src/books/documentsService.js';

let f: Fixture, item: string, supplier: string, customer: string, main: string, shop: string, adjustment: string;
beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1200', 'Input VAT', 'asset'], ['1300', 'Inventory', 'asset'], ['2000', 'Payables', 'liability'], ['2050', 'GRNI', 'liability'],
    ['3000', 'Owner', 'equity'], ['1100', 'Receivables', 'asset'], ['5000', 'Cost of sales', 'expense'], ['5070', 'Stock adjustments', 'expense']])
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [f.a.id, code, name, type]);
  adjustment = (await owner.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '5070'`, [f.a.id])).rows[0].id;
  item = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'ST-12', name: 'Steel beam', unit: 'pcs', salePrice: '650.00' }));
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Najd Wholesale' }));
  customer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Steel' }));
  main = (await as(f.staff, (db) => D.listWarehouses(db, f.a.id))).find((w) => w.isDefault)!.id;
  shop = await as(f.staff, (db) => D.saveWarehouse(db, f.a.id, { name: 'Shop' }));
});
const grn = (qty: string, cost: string, warehouseId: string) =>
  as(f.a.clientAccountant, async (db) => { const id = await I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-11-03', contactId: supplier, warehouseId, lines: [{ itemId: item, quantity: qty, unitCost: cost }] }); await I.postNote(db, id); return id; });
const gdn = (qty: string, warehouseId: string) =>
  as(f.a.clientAccountant, async (db) => { const id = await I.saveNoteDraft(db, f.a.id, { type: 'gdn', date: '2026-11-04', contactId: customer, warehouseId, lines: [{ itemId: item, quantity: qty }] }); await I.postNote(db, id); return id; });
const cell = async (wh: string) => (await owner.query(`SELECT qty_on_hand::text AS q, value_on_hand::text AS v FROM item_stock WHERE item_id = $1 AND warehouse_id = $2`, [item, wh])).rows[0];
const total = async () => (await owner.query(`SELECT qty_on_hand::text AS q, value_on_hand::text AS v FROM items WHERE id = $1`, [item])).rows[0];
const addsUp = async () => (await owner.query(
  `SELECT i.sku FROM items i WHERE i.company_id = $1 AND (i.qty_on_hand <> coalesce((SELECT sum(s.qty_on_hand) FROM item_stock s WHERE s.item_id = i.id), 0)
      OR i.value_on_hand <> coalesce((SELECT sum(s.value_on_hand) FROM item_stock s WHERE s.item_id = i.id), 0))`, [f.a.id])).rows;
const books = async () => (await owner.query(`SELECT coalesce(sum(l.debit - l.credit),0)::text AS v FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.company_id = $1 AND a.code = '1300'`, [f.a.id])).rows[0].v;

describe('each warehouse has its own cost', () => {
  it('a receipt adds its value to its own warehouse only', async () => {
    await grn('10', '500.00', main);
    await grn('10', '900.00', shop);
    expect(await cell(main)).toEqual({ q: '10.000', v: '5000.00' });
    expect(await cell(shop)).toEqual({ q: '10.000', v: '9000.00' });
    expect(await total()).toEqual({ q: '20.000', v: '14000.00' });
    expect(await addsUp()).toEqual([]);
  });
  it('a delivery is costed at the average of the warehouse it leaves, and the ledger posts that cost', async () => {
    const a = await gdn('4', main);
    const b = await gdn('2', shop);
    const cost = async (id: string) => (await owner.query(`SELECT total_value::text AS v FROM stock_notes WHERE id = $1`, [id])).rows[0].v;
    expect(await cost(a)).toBe('2000.00');   // 4 x 500
    expect(await cost(b)).toBe('1800.00');   // 2 x 900
    expect(await cell(main)).toEqual({ q: '6.000', v: '3000.00' });
    expect(await cell(shop)).toEqual({ q: '8.000', v: '7200.00' });
    expect(await addsUp()).toEqual([]);
    expect(await books()).toBe((await total()).v);      // 1300 Inventory still equals the stock value
  });
  it('the last unit out takes the last cent, so a warehouse never keeps value without stock', async () => {
    await grn('3', '10.00', shop);                     // shop: 11 pcs, 7,230.00
    await gdn('11', shop);
    expect(await cell(shop)).toEqual({ q: '0.000', v: '0.00' });
    expect(await addsUp()).toEqual([]);
  });
});

describe('transfers carry the cost', () => {
  it('the receiving warehouse takes the value at the sending warehouse cost; the item total and the books do not move', async () => {
    await grn('10', '800.00', shop);                   // shop: 10 pcs, 8,000.00; main: 6 pcs, 3,000.00 (500 each)
    const before = { total: await total(), books: await books() };
    const t = await as(f.a.clientAccountant, async (db) => { const id = await D.saveTransferDraft(db, f.a.id, { date: '2026-11-05', fromWarehouseId: main, toWarehouseId: shop, lines: [{ itemId: item, quantity: '2' }] }); await D.postTransfer(db, id); return id; });
    expect(t).toBeTruthy();
    expect(await cell(main)).toEqual({ q: '4.000', v: '2000.00' });
    expect(await cell(shop)).toEqual({ q: '12.000', v: '9000.00' });   // 8,000 + 2 x 500
    expect({ total: await total(), books: await books() }).toEqual(before);
    expect(await addsUp()).toEqual([]);
  });
});

describe('counts and reports', () => {
  it('a count gain in a warehouse with stock is costed at that warehouse average', async () => {
    const c = await as(f.a.clientAccountant, async (db) => { const id = await D.saveCountDraft(db, f.a.id, { date: '2026-11-06', warehouseId: main, adjustmentAccountId: adjustment, lines: [{ itemId: item, countedQty: '5' }] }); await D.postCount(db, id); return id; });
    expect(c).toBeTruthy();
    expect(await cell(main)).toEqual({ q: '5.000', v: '2500.00' });   // 1 extra unit at 500
    expect(await addsUp()).toEqual([]);
  });
  it('the warehouse list and the stock report show each warehouse its own value and average cost', async () => {
    const list = await as(f.staff, (db) => D.listWarehouses(db, f.a.id));
    expect(list.find((w) => w.id === main)!.value).toBe('2500.00');
    expect(list.find((w) => w.id === shop)!.value).toBe('9000.00');
    const rows = await as(f.staff, (db) => D.stockByWarehouse(db, f.a.id));
    expect(rows.find((r: any) => r.warehouseId === shop)).toMatchObject({ qty: '12.000', value: '9000.00', averageCost: '750.00' });
    expect(rows.find((r: any) => r.warehouseId === main)).toMatchObject({ qty: '5.000', value: '2500.00', averageCost: '500.00' });
    const it = await as(f.staff, (db) => I.getItem(db, item));
    expect(it.warehouses.find((w: any) => w.warehouseId === shop)).toMatchObject({ qty: '12.000', value: '9000.00', averageCost: '750.00' });
  });
});
