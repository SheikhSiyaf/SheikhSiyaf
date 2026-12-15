// Production, step P4 (db/migrations/0164_production_outside_lots.sql): outside processors, and lots with expiry dates.
// OUTSIDE PROCESSING: the processor's bill is an ordinary expense bill; moving it into the cost of the finished goods is the P2 conversion-cost machinery (Dr 1300 / Cr the
//   expense account), plus a link to the bill so the same bill can never be moved into stock for more than it is worth.
// LOTS: traceability of what production made and used (earliest expiry first, never an expired lot). It is not a lot ledger for all stock.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as I from '../src/books/inventoryService.js';
import * as D from '../src/books/stockDepthService.js';
import * as S from '../src/books/documentsService.js';
import * as P from '../src/books/productionService.js';

let f: Fixture, flour: string, mix: string, syrup: string, bottle: string, supplier: string, processor: string, otherSupplier: string, customer: string, main: string, processing: string;
let bom: string, bomLots: string, bomSyrup: string, bomBottle: string;
const acct = async (code: string) => (await owner.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = $2`, [f.a.id, code])).rows[0].id as string;
const grn = (itemId: string, qty: string, cost: string) => as(f.a.clientAccountant, async (db) => {
  const id = await I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-11-03', contactId: supplier, warehouseId: main, lines: [{ itemId, quantity: qty, unitCost: cost }] });
  await I.postNote(db, id);
});
/** An issued bill of a supplier, expensed to the processing account. */
const bill = (contactId: string, amount: string) => as(f.staff, async (db) => {
  const id = await S.saveDraft(db, f.a.id, { type: 'bill', contactId, issueDate: '2026-11-04', dueDate: '2026-12-04',
    lines: [{ description: 'Outside processing', quantity: '1', unitPrice: amount, accountId: processing, vatCode: 'zero' as const }] });
  await S.issueDocument(db, id);
  return id;
});
const order = (b: string, planned: string, extra: Partial<P.OrderInput> = {}) => as(f.staff, (db) => P.saveOrder(db, f.a.id, { bomId: b, plannedQty: planned, orderDate: '2026-11-10', ...extra }));
const complete = (id: string, o: P.CompleteInput) => as(f.a.clientAccountant, (db) => P.completeOrder(db, id, o));
const lots = async (itemId: string) => (await owner.query(
  `SELECT lot_no AS "lotNo", produced_qty::text AS produced, used_qty::text AS used, expiry_date::text AS expiry, produced_date::text AS made FROM production_lots WHERE item_id = $1 ORDER BY lot_no`, [itemId])).rows;
const entry = async (id: string) => (await owner.query(`SELECT a.code, l.debit::text AS d, l.credit::text AS c FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = $1 ORDER BY a.code`, [id])).rows;

beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['1300', 'Inventory', 'asset'], ['2000', 'Payables', 'liability'], ['2050', 'GRNI', 'liability'], ['3000', 'Owner', 'equity'],
    ['5000', 'Cost of sales', 'expense'], ['5070', 'Stock adjustments', 'expense'], ['5230', 'Commission expense', 'expense'], ['5360', 'Production wastage', 'expense'], ['5280', 'Outside processing', 'expense']])
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [f.a.id, code, name, type]);
  await owner.query(`UPDATE companies SET modules = ARRAY['Inventory', 'Production'] WHERE id = $1`, [f.a.id]);
  processing = await acct('5280');
  const item = (sku: string, name: string, unit: string) => as(f.staff, (db) => I.saveItem(db, f.a.id, { sku, name, unit }));
  flour = await item('FL-1', 'Flour', 'kg'); mix = await item('CM-10', 'Cake mix', 'bag'); syrup = await item('SY-1', 'Syrup', 'litre'); bottle = await item('BT-1', 'Bottled syrup', 'box');
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Najd Wholesale' }));
  processor = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Gulf Packing Works' }));
  otherSupplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Another Supplier' }));
  customer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Only a customer' }));
  main = (await as(f.staff, (db) => D.listWarehouses(db, f.a.id))).find((w) => w.isDefault)!.id;
  await grn(flour, '1000', '2.00');
  bom = await as(f.staff, (db) => P.saveBom(db, f.a.id, { name: 'Mix', itemId: mix, batchQty: '10', lines: [{ itemId: flour, quantity: '10' }] }));
  bomLots = await as(f.staff, (db) => P.saveBom(db, f.a.id, { name: 'Mix with lots', itemId: mix, batchQty: '10', trackLots: true, shelfLifeDays: 30, lines: [{ itemId: flour, quantity: '10' }] }));
  bomSyrup = await as(f.staff, (db) => P.saveBom(db, f.a.id, { name: 'Syrup with lots', itemId: syrup, batchQty: '10', trackLots: true, shelfLifeDays: 30, lines: [{ itemId: flour, quantity: '1' }] }));
  bomBottle = await as(f.staff, (db) => P.saveBom(db, f.a.id, { name: 'Bottled syrup', itemId: bottle, batchQty: '5', lines: [{ itemId: syrup, quantity: '10' }] }));
});

describe('outside processors', () => {
  it('the processor must be one of the company\'s suppliers', async () => {
    await expect(order(bom, '10', { processorId: customer })).rejects.toMatchObject({ key: 'err.processor' });
    await expect(order(bom, '10', { processorId: '00000000-0000-4000-8000-000000000000' })).rejects.toMatchObject({ key: 'err.processor' });
    const id = await order(bom, '10', { processorId: processor });
    const o = await as(f.staff, (db) => P.getOrder(db, id));
    expect(o).toMatchObject({ processorId: processor, processorName: 'Gulf Packing Works' });
  });

  it('the processor\'s bill moves into the cost of the goods as a conversion cost, and the ledger posts Dr 1300 / Cr the expense account', async () => {
    const b = await bill(processor, '120.00');
    const id = await order(bom, '10', { processorId: processor, costs: [{ kind: 'outside_processing', description: 'Packing', accountId: processing, amount: '120.00', billId: b }] });
    const r = await complete(id, { date: '2026-12-28', goodQty: '10', scrapQty: '0' });
    expect(r).toMatchObject({ materialValue: '20.00', conversionValue: '120.00', finishedValue: '140.00', unitCost: '14.00' });     // 10 kg of flour at 2.00, plus the processing
    expect((await entry(r.journalEntryId!)).map((x) => [x.code, x.d, x.c])).toEqual([['1300', '120.00', '0.00'], ['5280', '0.00', '120.00']]);
    const o = await as(f.staff, (db) => P.getOrder(db, id));
    expect(o.costs[0]).toMatchObject({ kind: 'outside_processing', billId: b, amount: '120.00' });
    expect(o.costs[0].billNumber).toBeTruthy();
  });

  it('a bill of another supplier, an unissued bill, or a bill on another kind of cost is refused', async () => {
    const other = await bill(otherSupplier, '50.00');
    await expect(order(bom, '10', { processorId: processor, costs: [{ kind: 'outside_processing', accountId: processing, amount: '50.00', billId: other }] })).rejects.toMatchObject({ key: 'err.costBillProcessor' });
    const draft = await as(f.staff, (db) => S.saveDraft(db, f.a.id, { type: 'bill', contactId: processor, issueDate: '2026-11-04', dueDate: '2026-12-04',
      lines: [{ description: 'x', quantity: '1', unitPrice: '10.00', accountId: processing, vatCode: 'zero' as const }] }));
    await expect(order(bom, '10', { processorId: processor, costs: [{ kind: 'outside_processing', accountId: processing, amount: '10.00', billId: draft }] })).rejects.toMatchObject({ key: 'err.costBill' });
    const good = await bill(processor, '30.00');
    await expect(order(bom, '10', { processorId: processor, costs: [{ kind: 'labour', accountId: processing, amount: '30.00', billId: good }] })).rejects.toMatchObject({ key: 'err.costBill' });
    await expect(order(bom, '10', { costs: [{ kind: 'outside_processing', accountId: processing, amount: '30.00', billId: good }] })).rejects.toMatchObject({ key: 'err.costBillProcessor' });   // no processor on the order
  });

  it('the same bill cannot be moved into stock for more than it is worth across orders; a cancelled order frees it', async () => {
    const b = await bill(processor, '500.00');
    const cost = (amount: string) => [{ kind: 'outside_processing' as const, accountId: processing, amount, billId: b }];
    const first = await order(bom, '10', { processorId: processor, costs: cost('300.00') });
    await expect(order(bom, '10', { processorId: processor, costs: cost('300.00') })).rejects.toMatchObject({ key: 'err.costBillOver' });
    const bills = await as(f.staff, (db) => P.processorBills(db, f.a.id, processor));
    expect(bills.find((x) => x.id === b)).toMatchObject({ netTotal: '500.00', left: '200.00' });
    const mine = await as(f.staff, (db) => P.processorBills(db, f.a.id, processor, first));
    expect(mine.find((x) => x.id === b)!.left).toBe('500.00');                                          // the order being edited is not counted against itself
    const second = await order(bom, '10', { processorId: processor, costs: cost('200.00') });
    expect(second).toBeTruthy();
    await as(f.staff, (db) => P.cancelOrder(db, first));
    expect((await as(f.staff, (db) => P.processorBills(db, f.a.id, processor))).find((x) => x.id === b)!.left).toBe('300.00');
  });

  it('only the amount recorded as an expense can be moved (the P2 control still applies), and a completed order keeps its processor', async () => {
    const b = await bill(processor, '40.00');
    const id = await order(bom, '10', { processorId: processor, costs: [{ kind: 'outside_processing', accountId: processing, amount: '40.00', billId: b }] });
    const done = await complete(id, { date: '2026-12-28', goodQty: '10', scrapQty: '0' });
    expect(done.conversionValue).toBe('40.00');
    await expect(owner.query(`UPDATE production_orders SET processor_id = $2 WHERE id = $1`, [id, otherSupplier])).rejects.toThrow(/final/);
  });

  it('another company cannot read the bills of this processor, and a company without Production is refused', async () => {
    await expect(as(f.b.clientAccountant, (db) => P.processorBills(db, f.a.id, processor))).rejects.toThrow();
    await expect(as(f.partner, (db) => P.processorBills(db, f.b.id, processor))).rejects.toThrow();
  });
});

describe('lots and expiry', () => {
  it('a formula that asks for lots gives the good output a lot number and an expiry date from the shelf life', async () => {
    const id = await order(bomLots, '20');
    const r = await complete(id, { date: '2026-11-12', goodQty: '18', scrapQty: '2' });
    expect(r).toMatchObject({ lotNo: expect.stringMatching(/^PRD-/), expiryDate: '2026-12-12' });
    const [lot] = await lots(mix);
    expect(lot).toMatchObject({ produced: '18.000', used: '0.000', expiry: '2026-12-12', made: '2026-11-12' });
    const o = await as(f.staff, (db) => P.getOrder(db, id));
    expect(o.lot).toMatchObject({ lotNo: r.lotNo, producedQty: '18.000', expiryDate: '2026-12-12' });
    expect(o).toMatchObject({ trackLots: true, shelfLifeDays: 30 });
  });

  it('a lot number can be given, must be new for the item, and an expiry date can be set but not before the day of production', async () => {
    const a = await order(bomLots, '10');
    await expect(complete(a, { date: '2026-11-13', goodQty: '10', lotNo: 'L-77', expiryDate: '2026-11-01' })).rejects.toMatchObject({ key: 'err.lotExpiry' });
    const r = await complete(a, { date: '2026-11-13', goodQty: '10', lotNo: 'L-77', expiryDate: '2027-01-31' });
    expect(r).toMatchObject({ lotNo: 'L-77', expiryDate: '2027-01-31' });
    const b = await order(bomLots, '10');
    await expect(complete(b, { date: '2026-11-14', goodQty: '10', lotNo: 'L-77' })).rejects.toMatchObject({ key: 'err.lotDuplicate' });
    expect((await as(f.staff, (db) => P.getOrder(db, b))).status).toBe('draft');                         // nothing was completed
    const r2 = await complete(b, { date: '2026-11-14', goodQty: '10', lotNo: 'L-78' });
    expect(r2.lotNo).toBe('L-78');
  });

  it('no lot for a formula without lots, for a draft or cancelled order, or when nothing good was made', async () => {
    const before = (await lots(mix)).length;
    const plain = await order(bom, '10');
    await complete(plain, { date: '2026-11-15', goodQty: '10' });
    const draft = await order(bomLots, '10');
    const cancelled = await order(bomLots, '10');
    await as(f.staff, (db) => P.cancelOrder(db, cancelled));
    const scrapOnly = await order(bomLots, '10');
    const r = await complete(scrapOnly, { date: '2026-11-15', goodQty: '0', scrapQty: '10' });
    expect(r.lotNo).toBeNull();
    expect((await lots(mix)).length).toBe(before);
    expect((await as(f.staff, (db) => P.getOrder(db, draft))).lot).toBeNull();
  });

  it('a shelf life needs lots, is a whole number of days, and an order keeps the setting it was made with', async () => {
    const base = { name: 'Bad shelf', itemId: mix, batchQty: '10', lines: [{ itemId: flour, quantity: '10' }] };
    await expect(as(f.staff, (db) => P.saveBom(db, f.a.id, { ...base, shelfLifeDays: 30 }))).rejects.toMatchObject({ key: 'err.shelfLifeNeedsLots' });
    await expect(as(f.staff, (db) => P.saveBom(db, f.a.id, { ...base, trackLots: true, shelfLifeDays: '0' }))).rejects.toMatchObject({ key: 'err.shelfLife' });
    await expect(as(f.staff, (db) => P.saveBom(db, f.a.id, { ...base, trackLots: true, shelfLifeDays: '2.5' }))).rejects.toMatchObject({ key: 'err.shelfLife' });
    const id = await order(bomLots, '10');
    const b = await as(f.staff, (db) => P.getBom(db, bomLots));
    await as(f.staff, (db) => P.saveBom(db, f.a.id, { ...b, trackLots: false, shelfLifeDays: null, itemId: b.itemId, lines: b.lines.map((l: { itemId: string; quantity: string; wastagePct: string }) => ({ itemId: l.itemId, quantity: l.quantity, wastagePct: l.wastagePct })) }, bomLots));
    expect((await as(f.staff, (db) => P.getOrder(db, id)))).toMatchObject({ trackLots: true, shelfLifeDays: 30 });   // the order was made when the formula had lots
    await as(f.staff, (db) => P.saveBom(db, f.a.id, { ...b, trackLots: true, shelfLifeDays: 30, itemId: b.itemId, lines: b.lines.map((l: { itemId: string; quantity: string; wastagePct: string }) => ({ itemId: l.itemId, quantity: l.quantity, wastagePct: l.wastagePct })) }, bomLots));
  });
});

describe('using lots as material', () => {
  let early: string, late: string, expired: string;
  it('the earliest expiry is used first, an expired lot is left alone and reported, and what the lots cannot cover is not matched', async () => {
    // three lots of syrup: one expired by the day of use, one expiring soon, one later
    for (const [lotNo, date, expiry] of [['X-OLD', '2026-09-01', '2026-10-01'], ['X-SOON', '2026-11-16', '2026-12-20'], ['X-LATE', '2026-11-17', '2027-03-01']] as const) {
      const id = await order(bomSyrup, '10');
      await complete(id, { date, goodQty: '10', lotNo, expiryDate: expiry });
    }
    [expired, early, late] = ['X-OLD', 'X-SOON', 'X-LATE'];
    const use = await order(bomBottle, '5');                                                        // 5 boxes need 10 litres of syrup
    const r = await complete(use, { date: '2026-12-01', goodQty: '5', scrapQty: '0', lines: [{ id: (await as(f.staff, (db) => P.getOrder(db, use))).lines[0].id, actualQty: '14' }] });
    expect(r.expiredLots).toEqual([expired]);
    const byNo = Object.fromEntries((await lots(syrup)).map((l) => [l.lotNo, l]));
    expect(byNo[early]).toMatchObject({ used: '10.000' });                                           // the lot that expires first is used up first
    expect(byNo[late]).toMatchObject({ used: '4.000' });                                             // then the next one
    expect(byNo[expired]).toMatchObject({ used: '0.000' });
    const o = await as(f.staff, (db) => P.getOrder(db, use));
    expect(o.lotUses.map((u: { lotNo: string; qty: string }) => [u.lotNo, u.qty])).toEqual([[early, '10.000'], [late, '4.000']]);
  });

  it('the expiring list shows lots that expire within the days asked and still have stock, earliest first', async () => {
    const all = await as(f.staff, (db) => P.listLots(db, f.a.id));
    const dated = all.filter((l) => l.expiryDate);
    expect(dated.map((l) => l.expiryDate)).toEqual([...dated.map((l) => l.expiryDate)].sort());
    const soon = await as(f.staff, (db) => P.listLots(db, f.a.id, { days: '30', asOf: '2026-12-01' }));
    expect(soon.map((l) => l.lotNo)).toContain('X-OLD');                                             // already expired and not used
    expect(soon.map((l) => l.lotNo)).not.toContain('X-SOON');                                        // used up
    expect(soon.map((l) => l.lotNo)).not.toContain('X-LATE');                                        // expires in 2027
    expect(soon.find((l) => l.lotNo === 'X-OLD')).toMatchObject({ daysLeft: -61, left: '10.000' });
  });
});

describe('integrity of lots', () => {
  it('a lot is never deleted or edited, what production used can only go up, and a lot needs a completed order of its own item', async () => {
    const [lot] = (await owner.query(`SELECT id, order_id FROM production_lots WHERE lot_no = 'X-LATE'`)).rows;
    await expect(owner.query(`DELETE FROM production_lots WHERE id = $1`, [lot.id])).rejects.toThrow(/never deleted/);
    await expect(owner.query(`UPDATE production_lots SET produced_qty = 99 WHERE id = $1`, [lot.id])).rejects.toThrow(/never changed/);
    await expect(owner.query(`UPDATE production_lots SET used_qty = 1 WHERE id = $1`, [lot.id])).rejects.toThrow(/cannot go down/);
    await expect(owner.query(`UPDATE production_lots SET used_qty = 11 WHERE id = $1`, [lot.id])).rejects.toThrow();                  // more than was produced
    const draft = await order(bomLots, '10');
    await expect(owner.query(`INSERT INTO production_lots (company_id, order_id, item_id, warehouse_id, lot_no, produced_qty, produced_date) VALUES ($1,$2,$3,$4,'BAD',1,'2026-11-01')`,
      [f.a.id, draft, mix, main])).rejects.toThrow(/completing a production order/);
    await expect(owner.query(`DELETE FROM production_lot_uses`)).rejects.toThrow(/never changed/);
  });

  it('every lot change is in the audit log, and another company cannot see lots', async () => {
    const n = await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE table_name = 'production_lots'`);
    expect(n.rows[0].n).toBeGreaterThan(0);
    expect(await as(f.b.clientAccountant, (db) => P.listLots(db, f.a.id))).toEqual([]);
    expect((await as(f.b.clientAccountant, (db) => db.query(`SELECT id FROM production_lots`))).rows).toEqual([]);
    expect((await as(f.b.clientAccountant, (db) => db.query(`SELECT id FROM production_lot_uses`))).rows).toEqual([]);
  });
});
