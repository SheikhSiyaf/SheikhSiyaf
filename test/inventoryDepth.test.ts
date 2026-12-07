// Inventory depth (migration 0111): warehouses, transfers, stock counts that post gains and losses, price lists.
// Rules checked here: the warehouses always add up to the item, value never moves in a transfer, a count posts ordinary
// goods notes, posted documents never change, and a company never sees or touches another company's stock.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as I from '../src/books/inventoryService.js';
import * as D from '../src/books/stockDepthService.js';
import * as S from '../src/books/documentsService.js';

let f: Fixture;
let steel: string, bolts: string, supplier: string, customer: string, main: string, shop: string, adjustment: string;

beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1200', 'Input VAT', 'asset'], ['1300', 'Inventory', 'asset'], ['2000', 'Payables', 'liability'],
    ['2050', 'Goods received not yet billed', 'liability'], ['3000', 'Owner', 'equity'], ['1100', 'Receivables', 'asset'], ['5000', 'Cost of sales', 'expense'], ['5070', 'Stock adjustments', 'expense']]) {
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [f.a.id, code, name, type]);
  }
  adjustment = (await owner.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '5070'`, [f.a.id])).rows[0].id;
  steel = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'ST-12', name: 'Steel beam 12m', unit: 'pcs', salePrice: '650.00' }));
  bolts = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'BL-10', name: 'Bolts M10 (box)', unit: 'box', salePrice: '40.00' }));
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Najd Wholesale' }));
  customer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Steel' }));
  main = (await as(f.staff, (db) => D.listWarehouses(db, f.a.id))).find((w) => w.isDefault)!.id;
  shop = await as(f.staff, (db) => D.saveWarehouse(db, f.a.id, { name: 'Shop', nameAr: 'المعرض' }));
});

const grn = (item: string, qty: string, cost: string, over: Partial<I.NoteInput> = {}) =>
  as(f.a.clientAccountant, async (db) => { const id = await I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-11-03', contactId: supplier, lines: [{ itemId: item, quantity: qty, unitCost: cost }], ...over }); await I.postNote(db, id); return id; });
const gdn = (item: string, qty: string, over: Partial<I.NoteInput> = {}) =>
  as(f.a.clientAccountant, async (db) => { const id = await I.saveNoteDraft(db, f.a.id, { type: 'gdn', date: '2026-11-04', contactId: customer, lines: [{ itemId: item, quantity: qty }], ...over }); await I.postNote(db, id); return id; });
const stockIn = async (item: string, wh: string) => (await owner.query(`SELECT qty_on_hand::text AS q FROM item_stock WHERE item_id = $1 AND warehouse_id = $2`, [item, wh])).rows[0]?.q ?? '0';
const total = async (item: string) => (await owner.query(`SELECT qty_on_hand::text AS q, value_on_hand::text AS v FROM items WHERE id = $1`, [item])).rows[0];
/** The rule behind every test below: each item's warehouses add up to the item. */
const addsUp = async () => (await owner.query(
  `SELECT i.sku FROM items i WHERE i.company_id = $1 AND i.qty_on_hand <> coalesce((SELECT sum(s.qty_on_hand) FROM item_stock s WHERE s.item_id = i.id), 0)`, [f.a.id])).rows;

describe('Warehouses', () => {
  it('every company has a default Main warehouse; names are unique; a second default replaces the first', async () => {
    const list = await as(f.staff, (db) => D.listWarehouses(db, f.a.id));
    expect(list.filter((w) => w.isDefault).map((w) => w.name)).toEqual(['Main warehouse']);
    await expect(as(f.staff, (db) => D.saveWarehouse(db, f.a.id, { name: 'shop' }))).rejects.toThrow(/already exists/);
    await expect(as(f.staff, (db) => D.saveWarehouse(db, f.a.id, { name: '  ' }))).rejects.toThrow(/warehouse name/);
  });

  it('goods received go to the chosen warehouse, or to the default one; the warehouses add up to the item', async () => {
    await grn(steel, '10', '500.00');                             // default warehouse
    await grn(steel, '4', '600.00', { warehouseId: shop });
    expect(await stockIn(steel, main)).toBe('10.000');
    expect(await stockIn(steel, shop)).toBe('4.000');
    expect(await total(steel)).toEqual({ q: '14.000', v: '7400.00' });   // one average cost for the company: 7,400 / 14
    expect(await addsUp()).toEqual([]);
    const item = await as(f.staff, (db) => I.getItem(db, steel));
    expect(item.warehouses.map((w: { name: string; qty: string }) => [w.name, w.qty])).toEqual([['Main warehouse', '10.000'], ['Shop', '4.000']]);
  });

  it('goods delivered cannot take more than the warehouse holds, even if the company has it elsewhere', async () => {
    await expect(gdn(steel, '5', { warehouseId: shop })).rejects.toThrow(/Not enough stock.*in this warehouse/);
    await gdn(steel, '2', { warehouseId: shop });
    expect(await stockIn(steel, shop)).toBe('2.000');
    expect(await addsUp()).toEqual([]);
    expect((await total(steel)).q).toBe('12.000');
  });

  it('stock cannot be changed directly, and a warehouse holding stock cannot be archived', async () => {
    await expect(owner.query(`UPDATE item_stock SET qty_on_hand = 99 WHERE item_id = $1 AND warehouse_id = $2`, [steel, shop])).rejects.toThrow(/Stock changes only through/);
    await expect(as(f.staff, (db) => D.saveWarehouse(db, f.a.id, { name: 'Shop', status: 'archived' }, shop))).rejects.toThrow(/still holds stock/);
    await expect(as(f.staff, (db) => D.saveWarehouse(db, f.a.id, { name: 'Main warehouse', status: 'archived' }, main))).rejects.toThrow(/another warehouse the default/);
    const empty = await as(f.staff, (db) => D.saveWarehouse(db, f.a.id, { name: 'Old store' }));
    await as(f.staff, (db) => D.saveWarehouse(db, f.a.id, { name: 'Old store', status: 'archived' }, empty));
    await expect(grn(steel, '1', '500.00', { warehouseId: empty })).rejects.toThrow(/archived/);
  });

  it('the default can move to another warehouse', async () => {
    await as(f.staff, (db) => D.saveWarehouse(db, f.a.id, { name: 'Shop', isDefault: true }, shop));
    expect((await as(f.staff, (db) => D.listWarehouses(db, f.a.id))).filter((w) => w.isDefault).map((w) => w.name)).toEqual(['Shop']);
    await as(f.staff, (db) => D.saveWarehouse(db, f.a.id, { name: 'Main warehouse', isDefault: true }, main));
    expect((await as(f.staff, (db) => D.listWarehouses(db, f.a.id))).filter((w) => w.isDefault).map((w) => w.name)).toEqual(['Main warehouse']);
  });
});

describe('Transfers', () => {
  it('move quantity between warehouses without changing value or posting an entry', async () => {
    const before = await total(steel);
    const entries = (await owner.query(`SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1`, [f.a.id])).rows[0].n;
    const id = await as(f.staff, async (db) => { const t = await D.saveTransferDraft(db, f.a.id, { date: '2026-11-05', fromWarehouseId: main, toWarehouseId: shop, lines: [{ itemId: steel, quantity: '3' }] }); await D.postTransfer(db, t); return t; });
    expect(await stockIn(steel, main)).toBe('7.000');
    expect(await stockIn(steel, shop)).toBe('5.000');
    expect(await total(steel)).toEqual(before);
    expect((await owner.query(`SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1`, [f.a.id])).rows[0].n).toBe(entries);
    expect(await addsUp()).toEqual([]);
    expect(await as(f.staff, (db) => D.getTransfer(db, id))).toMatchObject({ status: 'posted', number: 'TRF-0001', fromName: 'Main warehouse', toName: 'Shop' });
  });

  it('refuse more than the sending warehouse holds, the same warehouse twice, and empty transfers; posted ones never change', async () => {
    const mk = (over: Partial<D.TransferInput>) => as(f.staff, async (db) => { const t = await D.saveTransferDraft(db, f.a.id, { date: '2026-11-05', fromWarehouseId: main, toWarehouseId: shop, lines: [{ itemId: steel, quantity: '1' }], ...over }); await D.postTransfer(db, t); return t; });
    await expect(mk({ lines: [{ itemId: steel, quantity: '8' }] })).rejects.toThrow(/Not enough stock.*sending warehouse/);
    await expect(mk({ toWarehouseId: main })).rejects.toThrow(/two different warehouses/);
    await expect(mk({ lines: [] })).rejects.toThrow(/at least one item/);
    await expect(mk({ lines: [{ itemId: steel, quantity: '0' }] })).rejects.toThrow(/quantity/);
    const posted = (await owner.query(`SELECT id FROM stock_transfers WHERE status = 'posted' LIMIT 1`)).rows[0].id;
    await expect(owner.query(`UPDATE stock_transfers SET notes = 'x' WHERE id = $1`, [posted])).rejects.toThrow(/never changed/);
    await expect(owner.query(`DELETE FROM stock_transfer_lines WHERE transfer_id = $1`, [posted])).rejects.toThrow(/never changed/);
    expect(await addsUp()).toEqual([]);
  });

  it('two transfers posted at once cannot take the same stock twice', async () => {
    await grn(bolts, '10', '20.00');
    const draft = () => as(f.staff, (db) => D.saveTransferDraft(db, f.a.id, { date: '2026-11-06', fromWarehouseId: main, toWarehouseId: shop, lines: [{ itemId: bolts, quantity: '8' }] }));
    const [a, b] = [await draft(), await draft()];
    const results = await Promise.allSettled([as(f.staff, (db) => D.postTransfer(db, a)), as(f.staff, (db) => D.postTransfer(db, b))]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await stockIn(bolts, main)).toBe('2.000');
    expect(await stockIn(bolts, shop)).toBe('8.000');
    expect(await addsUp()).toEqual([]);
  });
});

describe('Stock counts', () => {
  const count = (wh: string, lines: D.CountLineInput[], over: Partial<D.CountInput> = {}) =>
    as(f.a.clientAccountant, (db) => D.saveCountDraft(db, f.a.id, { date: '2026-11-30', warehouseId: wh, lines, ...over }));
  const post = (id: string) => as(f.a.clientAccountant, (db) => D.postCount(db, id));
  const books = async () => Number((await owner.query(
    `SELECT coalesce(sum(l.debit - l.credit), 0)::numeric AS v FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.company_id = $1 AND a.code = '1300'`, [f.a.id])).rows[0].v);

  it('a loss is posted at the average cost: Dr Stock adjustments / Cr Inventory; the books still equal the stock value', async () => {
    const before = await total(steel);                              // main 7 at 500, shop 5 at 600: each warehouse has its own cost
    const id = await count(main, [{ itemId: steel, countedQty: '6' }]);
    const draft = await as(f.staff, (db) => D.getCount(db, id));
    expect(draft.lines[0]).toMatchObject({ systemQty: '7.000', countedQty: '6.000', difference: '-1.000' });
    const r = await post(id);
    expect(r.gainNoteId).toBeNull();
    expect(await stockIn(steel, main)).toBe('6.000');
    const after = await total(steel);
    expect(Number(before.v) - Number(after.v)).toBeCloseTo(500, 2);
    const posted = await as(f.staff, (db) => D.getCount(db, id));
    expect(posted).toMatchObject({ status: 'posted', number: 'CNT-0001' });
    expect(posted.adjustmentNotes.map((n: { type: string; totalValue: string }) => [n.type, n.totalValue])).toEqual([['gdn', '500.00']]);
    const lines = (await owner.query(`SELECT a.code, l.debit::text, l.credit::text FROM stock_notes n JOIN journal_lines l ON l.entry_id = n.journal_entry_id JOIN accounts a ON a.id = l.account_id WHERE n.id = $1 ORDER BY a.code`, [r.lossNoteId])).rows.map((x) => [x.code, x.debit, x.credit]);
    expect(lines).toEqual([['1300', '0.00', '500.00'], ['5070', '500.00', '0.00']]);
    const stockValue = await as(f.staff, (db) => I.stockValue(db, f.a.id));
    expect(stockValue.difference).toBe('0.00');
    expect(await addsUp()).toEqual([]);
  });

  it('a gain is posted at the average cost: Dr Inventory / Cr Stock adjustments, and the system quantity is read when posting', async () => {
    const id = await count(shop, [{ itemId: steel, countedQty: '6' }]);       // shop holds 5
    await grn(steel, '1', '600.00', { warehouseId: shop });                    // stock moves after the count sheet was started
    const r = await post(id);                                                  // so the system quantity is 6 now: nothing to adjust
    expect(r).toEqual({ gainNoteId: null, lossNoteId: null });
    const line = (await as(f.staff, (db) => D.getCount(db, id))).lines[0];
    expect(line).toMatchObject({ systemQty: '6.000', difference: '0.000' });
    const id2 = await count(shop, [{ itemId: steel, countedQty: '8' }]);
    const r2 = await post(id2);
    const note = await as(f.staff, (db) => I.getNote(db, r2.gainNoteId!));
    expect(note).toMatchObject({ type: 'grn', adjustment: true, warehouseName: 'Shop' });
    expect(note.lines[0]).toMatchObject({ quantity: '2.000' });
    expect(await stockIn(steel, shop)).toBe('8.000');
    expect(await addsUp()).toEqual([]);
    expect((await as(f.staff, (db) => I.stockValue(db, f.a.id))).difference).toBe('0.00');
  });

  it('a gain on an item with no stock value needs a cost; with one it is posted', async () => {
    const nails = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'NL-1', name: 'Nails', unit: 'kg' }));
    const id = await count(main, [{ itemId: nails, countedQty: '10' }]);
    await expect(post(id)).rejects.toThrow(/Enter the cost per unit of Nails/);
    expect((await as(f.staff, (db) => D.getCount(db, id))).lines[0]).toMatchObject({ needsCost: true });
    const id2 = await count(main, [{ itemId: nails, countedQty: '10', gainCost: '3.50' }]);
    const r = await post(id2);
    expect((await as(f.staff, (db) => I.getNote(db, r.gainNoteId!))).totalValue).toBe('35.00');
    expect(await total(nails)).toEqual({ q: '10.000', v: '35.00' });
  });

  it('counting everything gone takes all the value; a count cannot be posted twice or edited after posting', async () => {
    const id = await count(main, [{ itemId: bolts, countedQty: '0' }]);
    const r = await post(id);
    expect(await stockIn(bolts, main)).toBe('0.000');
    const t = await total(bolts);                                              // 8 left in the shop at 20.00 each
    expect(t).toEqual({ q: '8.000', v: '160.00' });
    expect(r.lossNoteId).not.toBeNull();
    await expect(post(id)).rejects.toThrow(/already been posted/);
    await expect(owner.query(`UPDATE stock_counts SET notes = 'x' WHERE id = $1`, [id])).rejects.toThrow(/never changed/);
    await expect(owner.query(`UPDATE stock_count_lines SET counted_qty = 5 WHERE count_id = $1`, [id])).rejects.toThrow(/never changed/);
    await expect(as(f.staff, (db) => D.deleteCountDraft(db, id))).rejects.toThrow(/never changed/);
  });

  it('checks the input: date, warehouse, duplicates, quantities, expense account, empty count', async () => {
    await expect(count(main, [{ itemId: steel, countedQty: '1' }], { date: '' })).rejects.toThrow(/date/);
    await expect(count(main, [{ itemId: steel, countedQty: '1' }, { itemId: steel, countedQty: '2' }])).rejects.toThrow(/already on the count/);
    await expect(count(main, [{ itemId: steel, countedQty: '-1' }])).rejects.toThrow(/counted quantity/);
    await expect(count(main, [{ itemId: steel, countedQty: '' }])).rejects.toThrow(/counted quantity/);
    const asset = (await owner.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '1300'`, [f.a.id])).rows[0].id;
    await expect(count(main, [{ itemId: steel, countedQty: '1' }], { adjustmentAccountId: asset })).rejects.toThrow(/expense account/);
    const empty = await count(main, []);
    await expect(post(empty)).rejects.toThrow(/at least one item/);
  });

  it('the adjustment notes belong to their count: they cannot be edited, nor made by hand', async () => {
    const note = (await owner.query(`SELECT id FROM stock_notes WHERE adjustment LIMIT 1`)).rows[0].id;
    await expect(as(f.staff, (db) => I.saveNoteDraft(db, f.a.id, { date: '2026-12-01', lines: [] }, note))).rejects.toThrow();
    await expect(owner.query(`INSERT INTO stock_notes (company_id, type, note_date, other_account_id, warehouse_id, adjustment, created_by) VALUES ($1,'grn','2026-12-01',$2,$3,true,$4)`, [f.a.id, adjustment, main, f.staff])).rejects.toThrow();
  });
});

describe('Price lists', () => {
  it('give a customer their own price per item; items without a list price keep the item price', async () => {
    const list = await as(f.staff, (db) => D.savePriceList(db, f.a.id, { name: 'Contractors', items: [{ itemId: steel, price: '600.00' }] }));
    await as(f.staff, (db) => D.setContactPriceList(db, customer, list));
    const items = await as(f.staff, (db) => I.listItems(db, f.a.id, '', customer));
    expect(items.find((i) => i.id === steel)).toMatchObject({ price: '600.00', fromPriceList: true, salePrice: '650.00' });
    expect(items.find((i) => i.id === bolts)).toMatchObject({ price: '40.00', fromPriceList: false });
    expect((await as(f.staff, (db) => I.listItems(db, f.a.id, '', null))).find((i) => i.id === steel)).not.toHaveProperty('price');
    const got = await as(f.staff, (db) => D.getPriceList(db, list));
    expect(got.items.map((x: { sku: string; price: string }) => [x.sku, x.price])).toEqual([['ST-12', '600.00']]);
    expect(got.customers.map((c: { name: string }) => c.name)).toEqual(['Gulf Steel']);
    expect((await as(f.staff, (db) => D.listPriceLists(db, f.a.id)))[0]).toMatchObject({ itemCount: 1, customerCount: 1 });
  });

  it('an archived list is ignored; prices must be exact; only customers can be on a list; names are unique', async () => {
    const list = (await as(f.staff, (db) => D.listPriceLists(db, f.a.id)))[0]!.id;
    await as(f.staff, (db) => D.savePriceList(db, f.a.id, { name: 'Contractors', status: 'archived' }, list));
    expect((await as(f.staff, (db) => I.listItems(db, f.a.id, '', customer))).find((i) => i.id === steel)).toMatchObject({ price: '650.00', fromPriceList: false });
    await as(f.staff, (db) => D.savePriceList(db, f.a.id, { name: 'Contractors', status: 'active' }, list));
    await expect(as(f.staff, (db) => D.savePriceList(db, f.a.id, { name: 'contractors' }))).rejects.toThrow(/already exists/);
    await expect(as(f.staff, (db) => D.savePriceList(db, f.a.id, { name: 'Bad', items: [{ itemId: steel, price: '1.234' }] }))).rejects.toThrow(/enter the price/i);
    await expect(as(f.staff, (db) => D.savePriceList(db, f.a.id, { name: 'Bad', items: [{ itemId: steel, price: '-5' }] }))).rejects.toThrow(/enter the price/i);
    await expect(as(f.staff, (db) => D.setContactPriceList(db, supplier, list))).rejects.toThrow(/customer/);
    const old = await as(f.staff, (db) => D.getPriceList(db, list));
    await as(f.staff, (db) => D.savePriceList(db, f.a.id, { name: 'Contractors', items: [] }, list));
    expect((await as(f.staff, (db) => D.getPriceList(db, list))).items).toEqual([]);
    expect(old.items).toHaveLength(1);
  });
});

describe('Separation and roles', () => {
  it("another company cannot see, use or change this company's warehouses, counts, transfers or price lists", async () => {
    const [list] = await as(f.staff, (db) => D.listPriceLists(db, f.a.id));
    expect(await as(f.b.clientAccountant, (db) => D.listWarehouses(db, f.b.id))).toHaveLength(1);                  // their own default only
    expect(await as(f.b.clientAccountant, (db) => D.stockByWarehouse(db, f.a.id))).toEqual([]);
    await expect(as(f.b.clientAccountant, (db) => D.getPriceList(db, list!.id))).rejects.toThrow(/Not found/);
    await expect(as(f.b.clientAccountant, (db) => D.saveTransferDraft(db, f.b.id, { date: '2026-12-01', fromWarehouseId: main, toWarehouseId: shop, lines: [{ itemId: steel, quantity: '1' }] }))).rejects.toThrow();
    await expect(as(f.b.clientAccountant, (db) => D.saveCountDraft(db, f.b.id, { date: '2026-12-01', warehouseId: main, lines: [{ itemId: steel, countedQty: '1' }] }))).rejects.toThrow();
    await expect(as(f.b.clientAccountant, (db) => D.setContactPriceList(db, customer, list!.id))).rejects.toThrow();
    await expect(as(f.b.clientAccountant, (db) => D.saveWarehouse(db, f.a.id, { name: 'Sneaky' }))).rejects.toThrow();
    await expect(as(f.b.clientAccountant, (db) => db.query('SELECT default_warehouse($1)', [f.a.id]))).rejects.toThrow(/different company/);
  });

  it('view-only people can read but not change', async () => {
    expect((await as(f.a.clientViewer, (db) => D.listWarehouses(db, f.a.id))).length).toBeGreaterThan(1);
    await expect(as(f.a.clientViewer, (db) => D.saveWarehouse(db, f.a.id, { name: 'Nope' }))).rejects.toThrow();
    await expect(as(f.a.clientViewer, (db) => D.saveTransferDraft(db, f.a.id, { date: '2026-12-01', fromWarehouseId: main, toWarehouseId: shop, lines: [{ itemId: steel, quantity: '1' }] }))).rejects.toThrow();
    await expect(as(f.a.clientViewer, (db) => D.savePriceList(db, f.a.id, { name: 'Nope' }))).rejects.toThrow();
  });

  it('every change is in the audit log', async () => {
    for (const t of ['warehouses', 'stock_transfers', 'stock_counts', 'stock_count_lines', 'price_lists', 'price_list_items']) {
      expect((await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE table_name = $1 AND company_id = $2`, [t, f.a.id])).rows[0].n, t).toBeGreaterThan(0);
    }
  });
});
