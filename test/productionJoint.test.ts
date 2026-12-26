// Production, step P6 (db/migrations/0187_production_joint_products.sql): one feed, several graded products. The cost of the run is shared among the grades by weight,
// by selling value or by a fixed percentage; each grade goes into stock at its own share and gets its own lot. A formula with no other grades is unchanged.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as I from '../src/books/inventoryService.js';
import * as D from '../src/books/stockDepthService.js';
import * as S from '../src/books/documentsService.js';
import * as P from '../src/books/productionService.js';
import { splitJointCost } from '../src/production/rules.js';

let f: Fixture, raw: string, g3060: string, g30100: string, g80: string, bag: string, supplier: string, main: string, store: string;
beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1200', 'Input VAT', 'asset'], ['1300', 'Inventory', 'asset'], ['2000', 'Payables', 'liability'], ['2050', 'GRNI', 'liability'], ['3000', 'Owner', 'equity']])
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [f.a.id, code, name, type]);
  await owner.query(`UPDATE companies SET modules = ARRAY['Inventory', 'Production'] WHERE id = $1`, [f.a.id]);
  const item = (sku: string, name: string, unit: string) => as(f.staff, (db) => I.saveItem(db, f.a.id, { sku, name, unit }));
  raw = await item('GN-RAW', 'Garnet, raw', 'kg'); g3060 = await item('GN-3060', 'Garnet 30/60', 'kg'); g30100 = await item('GN-30100', 'Garnet 30/100', 'kg'); g80 = await item('GN-80', 'Garnet 80 mesh', 'kg'); bag = await item('GN-BAG', 'Bag 25 kg', 'pcs');
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Red Sea Minerals' }));
  main = (await as(f.staff, (db) => D.listWarehouses(db, f.a.id))).find((w) => w.isDefault)!.id;
  store = await as(f.staff, (db) => D.saveWarehouse(db, f.a.id, { name: 'Graded store' }));
  await as(f.a.clientAccountant, async (db) => {
    const id = await I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-11-03', contactId: supplier, warehouseId: main, lines: [{ itemId: raw, quantity: '20000', unitCost: '2.00' }] });
    await I.postNote(db, id);
  });
});

const stock = async (itemId: string, wh: string) => (await owner.query(`SELECT qty_on_hand::text AS q, value_on_hand::text AS v FROM item_stock WHERE item_id = $1 AND warehouse_id = $2`, [itemId, wh])).rows[0];
const addsUp = async () => (await owner.query(
  `SELECT i.sku FROM items i WHERE i.company_id = $1 AND (i.qty_on_hand <> coalesce((SELECT sum(s.qty_on_hand) FROM item_stock s WHERE s.item_id = i.id), 0)
      OR i.value_on_hand <> coalesce((SELECT sum(s.value_on_hand) FROM item_stock s WHERE s.item_id = i.id), 0))`, [f.a.id])).rows;
const books1300 = async () => (await owner.query(`SELECT coalesce(sum(l.debit - l.credit),0)::text AS v FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.company_id = $1 AND a.code = '1300'`, [f.a.id])).rows[0].v as string;
let n = 0;
const formula = (o: Partial<P.BomInput> = {}) => as(f.staff, (db) => P.saveBom(db, f.a.id, {
  name: `Garnet run ${++n}`, itemId: g3060, batchQty: '1000', normalScrapPct: '5', trackLots: true, shelfLifeDays: null,
  lines: [{ itemId: raw, quantity: '1000' }],
  coProducts: [{ itemId: g30100 }, { itemId: g80 }], ...o }));
const order = (bomId: string, planned = '1000') => as(f.staff, (db) => P.saveOrder(db, f.a.id, { bomId, plannedQty: planned, orderDate: '2026-11-10', outputWarehouseId: store }));
const complete = (id: string, c: P.CompleteInput) => as(f.a.clientAccountant, (db) => P.completeOrder(db, id, c));
const grade = (o: { coProducts: { id: string; itemId: string }[] }, itemId: string) => o.coProducts.find((k) => k.itemId === itemId)!;

describe('a formula with several grades', () => {
  it('keeps the other grades and how the cost is shared, and a plain formula has none', async () => {
    const id = await formula({ costSplit: 'value', mainUnitPrice: '3.00', coProducts: [{ itemId: g30100, unitPrice: '2.00' }, { itemId: g80, unitPrice: '5.00' }] });
    const b = await as(f.staff, (db) => P.getBom(db, id));
    expect(b).toMatchObject({ costSplit: 'value', mainUnitPrice: '3.00' });
    expect(b.coProducts.map((k: { itemId: string; unitPrice: string }) => [k.itemId, k.unitPrice])).toEqual([[g30100, '2.00'], [g80, '5.00']]);
    const plain = await as(f.staff, (db) => P.saveBom(db, f.a.id, { name: 'Plain', itemId: g3060, batchQty: '10', lines: [{ itemId: raw, quantity: '10' }] }));
    expect(await as(f.staff, (db) => P.getBom(db, plain))).toMatchObject({ costSplit: 'weight', coProducts: [] });
    expect((await as(f.staff, (db) => P.listBoms(db, f.a.id))).find((x: { id: string }) => x.id === id)).toMatchObject({ coCount: 2 });
  });
  it('is refused when the sharing basis is incomplete or the grades do not fit', async () => {
    await expect(formula({ costSplit: 'value', mainUnitPrice: '3.00', coProducts: [{ itemId: g30100 }] })).rejects.toMatchObject({ key: 'err.bomSplitPrices' });
    await expect(formula({ costSplit: 'percent', mainSharePct: '50', coProducts: [{ itemId: g30100, sharePct: '30' }] })).rejects.toMatchObject({ key: 'err.bomSplitTotal' });
    await expect(formula({ costSplit: 'percent', coProducts: [{ itemId: g30100, sharePct: '30' }] })).rejects.toMatchObject({ key: 'err.bomSplitShares' });
    await expect(formula({ costSplit: 'nonsense' })).rejects.toMatchObject({ key: 'err.bomSplit' });
    await expect(formula({ coProducts: [{ itemId: g3060 }] })).rejects.toMatchObject({ key: 'err.bomGradeSelf' });
    await expect(formula({ coProducts: [{ itemId: g80 }, { itemId: g80 }] })).rejects.toMatchObject({ key: 'err.bomGradeDuplicate' });
    await expect(formula({ coProducts: [{ itemId: raw }] })).rejects.toMatchObject({ key: 'err.bomGradeMaterial' });
    await expect(formula({ coProducts: [{ itemId: bag }] })).rejects.toMatchObject({ key: 'err.bomGradeUnit' });
  });
});

describe('completing a run that makes several grades', () => {
  it('shares the cost by weight: every grade is stocked at its share, the shares add up, and the books do not move', async () => {
    const o = await as(f.staff, async (db) => P.getOrder(db, await order(await formula())));
    expect(o.coProducts).toHaveLength(2);
    const before = await books1300();
    const r = await complete(o.id, { date: '2026-11-12', goodQty: '450', scrapQty: '50', lotNo: 'GL-1', coProducts: [{ id: grade(o, g30100).id, quantity: '350' }, { id: grade(o, g80).id, quantity: '150' }] });
    // 2,000 of feed, 950 kg good, 50 kg scrapped at the normal 5%: all the cost goes to the grades, by weight
    expect(r.finishedValue).toBe('2000.00'); expect(r.lossValue).toBe('0.00');
    expect(r.grades.map((g: { value: string }) => g.value)).toEqual(['947.37', '736.84', '315.79']);
    expect(r.grades.reduce((t: number, g: { value: string }) => t + Number(g.value), 0).toFixed(2)).toBe('2000.00');
    expect(await stock(g3060, store)).toMatchObject({ q: '450.000', v: '947.37' });
    expect(await stock(g30100, store)).toMatchObject({ q: '350.000', v: '736.84' });
    expect(await stock(g80, store)).toMatchObject({ q: '150.000', v: '315.79' });
    expect(await addsUp()).toEqual([]);
    expect(await books1300()).toBe(before);
    const done = await as(f.staff, (db) => P.getOrder(db, o.id));
    expect(done.mainValue).toBe('947.37'); expect(done.coProducts.map((k: { value: string }) => k.value)).toEqual(['736.84', '315.79']);
    expect(done.lots).toHaveLength(3); expect(done.lots.every((l: { lotNo: string }) => l.lotNo === 'GL-1')).toBe(true);
  });
  it('shares by selling value, and by a fixed percentage', async () => {
    const v = await as(f.staff, async (db) => P.getOrder(db, await order(await formula({ costSplit: 'value', mainUnitPrice: '3.00', coProducts: [{ itemId: g30100, unitPrice: '2.00' }, { itemId: g80, unitPrice: '5.00' }] }))));
    const rv = await complete(v.id, { date: '2026-11-13', goodQty: '450', scrapQty: '50', lotNo: 'GL-2', coProducts: [{ id: grade(v, g30100).id, quantity: '350' }, { id: grade(v, g80).id, quantity: '150' }] });
    // value weights 450 x 3 = 1,350, 350 x 2 = 700, 150 x 5 = 750 (2,800 in all)
    expect(rv.grades.map((g: { value: string }) => g.value)).toEqual(['964.29', '500.00', '535.71']);
    const p = await as(f.staff, async (db) => P.getOrder(db, await order(await formula({ costSplit: 'percent', mainSharePct: '50', coProducts: [{ itemId: g30100, sharePct: '30' }, { itemId: g80, sharePct: '20' }] }))));
    const rp = await complete(p.id, { date: '2026-11-14', goodQty: '450', scrapQty: '50', lotNo: 'GL-3', coProducts: [{ id: grade(p, g30100).id, quantity: '350' }, { id: grade(p, g80).id, quantity: '150' }] });
    expect(rp.grades.map((g: { value: string }) => g.value)).toEqual(['1000.00', '600.00', '400.00']);
    expect(await addsUp()).toEqual([]);
  });
  it('writes off only the abnormal waste, then shares what is left', async () => {
    const o = await as(f.staff, async (db) => P.getOrder(db, await order(await formula())));
    const before = Number(await books1300());
    // 120 kg scrapped against 5% of 1,000 = 50: 70 kg abnormal, 70 / 1,000 of the 2,000 cost = 140 written off; 1,860 shared
    const r = await complete(o.id, { date: '2026-11-15', goodQty: '430', scrapQty: '120', lotNo: 'GL-4', coProducts: [{ id: grade(o, g30100).id, quantity: '300' }, { id: grade(o, g80).id, quantity: '150' }] });
    expect(r).toMatchObject({ lossValue: '140.00', finishedValue: '1860.00' });
    expect(r.grades.reduce((t: number, g: { value: string }) => t + Number(g.value), 0).toFixed(2)).toBe('1860.00');
    expect(Number(await books1300())).toBeCloseTo(before - 140, 2);
    expect(await addsUp()).toEqual([]);
  });
  it('a grade that made nothing takes no share and gets no lot, and the main grade can make none', async () => {
    const o = await as(f.staff, async (db) => P.getOrder(db, await order(await formula())));
    // 950 kg good in the one grade and 50 kg scrapped account for the whole 1,000 kg feed, so that grade carries all 2,000 of the cost
    const r = await complete(o.id, { date: '2026-11-16', goodQty: '0', scrapQty: '50', lotNo: 'GL-5', coProducts: [{ id: grade(o, g30100).id, quantity: '950' }, { id: grade(o, g80).id, quantity: '0' }] });
    expect(r.grades[0]).toMatchObject({ qty: '0.000', value: '0.00' });
    const done = await as(f.staff, (db) => P.getOrder(db, o.id));
    expect(done.coProducts.map((k: { value: string | null }) => k.value)).toEqual(['2000.00', null]);
    expect(done.lots.map((l: { itemId: string }) => l.itemId)).toEqual([g30100]);
    expect(await addsUp()).toEqual([]);
  });
  it('a plain formula is unchanged: one grade takes the whole cost', async () => {
    const plain = await as(f.staff, (db) => P.saveBom(db, f.a.id, { name: 'Plain 2', itemId: g3060, batchQty: '100', lines: [{ itemId: raw, quantity: '100' }] }));
    const o = await as(f.staff, async (db) => P.getOrder(db, await order(plain, '100')));
    const r = await complete(o.id, { date: '2026-11-17', goodQty: '100', scrapQty: '0' });
    expect(r.grades).toHaveLength(1); expect(r.grades[0]).toMatchObject({ value: '200.00', unitCost: '2.00' }); expect(r.unitCost).toBe('2.00');
  });
  it('an order keeps its own copy of the grades: editing the formula afterwards changes nothing', async () => {
    const bomId = await formula();
    const o = await as(f.staff, async (db) => P.getOrder(db, await order(bomId)));
    await as(f.staff, (db) => P.saveBom(db, f.a.id, { name: 'Garnet run copy', itemId: g3060, batchQty: '1000', lines: [{ itemId: raw, quantity: '1000' }], coProducts: [] }, bomId));
    expect((await as(f.staff, (db) => P.getOrder(db, o.id))).coProducts).toHaveLength(2);
  });
  it('the shares of the database and of the rule are the same', async () => {
    const g = [{ key: 'm', qty: '450' }, { key: 'a', qty: '350' }, { key: 'b', qty: '150' }];
    expect(splitJointCost('2000.00', 'weight', g).map((x) => x.value)).toEqual(['947.37', '736.84', '315.79']);
    expect(splitJointCost('1860.00', 'weight', [{ key: 'm', qty: '430' }, { key: 'a', qty: '300' }, { key: 'b', qty: '150' }]).reduce((t, x) => t + Number(x.value), 0).toFixed(2)).toBe('1860.00');
  });
});
