// Production, step P5 (db/migrations/0165_production_planning.sql): planned dates, "can I make N?", the combined requirements list, the clash warning and the calendar.
// Nothing here moves stock or posts anything, and Production still depends only on Inventory.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as I from '../src/books/inventoryService.js';
import * as D from '../src/books/stockDepthService.js';
import * as P from '../src/books/productionService.js';
import { maxMakeable, requiredQty } from '../src/production/rules.js';

let f: Fixture, flour: string, sugar: string, cake: string, bread: string, main: string, other: string, bomCake: string, bomBread: string, bomFlourOnly: string;
const order = (b: string, planned: string, extra: Partial<P.OrderInput> = {}) => as(f.staff, (db) => P.saveOrder(db, f.a.id, { bomId: b, plannedQty: planned, orderDate: '2026-12-01', ...extra }));
const grn = (itemId: string, qty: string, warehouseId = main) => as(f.a.clientAccountant, async (db) => {
  const id = await I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-11-03', warehouseId, lines: [{ itemId, quantity: qty, unitCost: '2.00' }] });
  await I.postNote(db, id);
});

beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1300', 'Inventory', 'asset'], ['2050', 'GRNI', 'liability'], ['3000', 'Owner', 'equity'], ['5000', 'Cost of sales', 'expense'], ['5070', 'Stock adjustments', 'expense'], ['5360', 'Production wastage', 'expense']])
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [f.a.id, code, name, type]);
  await owner.query(`UPDATE companies SET modules = ARRAY['Inventory', 'Production'] WHERE id = $1`, [f.a.id]);
  const item = (sku: string, name: string, unit: string) => as(f.staff, (db) => I.saveItem(db, f.a.id, { sku, name, unit }));
  flour = await item('FL-1', 'Flour', 'kg'); sugar = await item('SG-1', 'Sugar', 'kg'); cake = await item('CK-1', 'Cake', 'box'); bread = await item('BR-1', 'Bread', 'loaf');
  main = (await as(f.staff, (db) => D.listWarehouses(db, f.a.id))).find((w) => w.isDefault)!.id;
  other = await as(f.staff, (db) => D.saveWarehouse(db, f.a.id, { name: 'Second store' }));
  await grn(flour, '100'); await grn(sugar, '30');
  bomCake = await as(f.staff, (db) => P.saveBom(db, f.a.id, { name: 'Cake', itemId: cake, batchQty: '10', lines: [{ itemId: flour, quantity: '6' }, { itemId: sugar, quantity: '2', wastagePct: '5' }] }));
  bomBread = await as(f.staff, (db) => P.saveBom(db, f.a.id, { name: 'Bread', itemId: bread, batchQty: '10', lines: [{ itemId: flour, quantity: '8' }] }));
  bomFlourOnly = bomBread;
});

describe('the most that can be made', () => {
  it('is the smallest of what each material allows, rounded down, with wastage counted', () => {
    // 100 kg flour at 6 per 10 units allows 166.666; 30 kg sugar at 2 per 10 units plus 5% wastage allows 142.857
    expect(maxMakeable([{ quantity: '6', wastagePct: '0', available: '100' }, { quantity: '2', wastagePct: '5', available: '30' }], '10')).toBe('142.857');
    expect(maxMakeable([{ quantity: '6', wastagePct: '0', available: '100' }], '10')).toBe('166.666');
  });
  it('is nothing when a material is missing, and a formula with no materials makes none', () => {
    expect(maxMakeable([{ quantity: '6', wastagePct: '0', available: '0' }], '10')).toBe('0.000');
    expect(maxMakeable([], '10')).toBe('0.000');
  });
  it('agrees with the requirement rule: what it says can be made really needs no more than the stock', () => {
    const q = maxMakeable([{ quantity: '2', wastagePct: '5', available: '30' }], '10');
    expect(Number(requiredQty('2', '5', q, '10'))).toBeLessThanOrEqual(30);
  });
});

describe('can I make this?', () => {
  it('lists each material with what is needed, what the warehouse holds and what is short', async () => {
    const r = await as(f.staff, (db) => P.availability(db, f.a.id, { bomId: bomCake, qty: '200' }));
    expect(r.canMake).toBe(false);
    expect(r.maxQty).toBe('142.857');
    expect(r.lines.map((l) => [l.itemName, l.needed, l.available, l.short])).toEqual([['Flour', '120.000', '100.000', '20.000'], ['Sugar', '42.000', '30.000', '12.000']]);
    const ok = await as(f.staff, (db) => P.availability(db, f.a.id, { bomId: bomCake, qty: '100' }));
    expect(ok.canMake).toBe(true);
    expect(ok.lines.map((l) => l.short)).toEqual(['0.000', '0.000']);
  });
  it('reads the chosen warehouse, and changes nothing', async () => {
    const before = (await owner.query(`SELECT coalesce(sum(qty_on_hand),0)::text AS n FROM item_stock WHERE company_id = $1`, [f.a.id])).rows[0].n;
    const r = await as(f.staff, (db) => P.availability(db, f.a.id, { bomId: bomCake, qty: '10', warehouseId: other }));
    expect(r.canMake).toBe(false);
    expect(r.lines.every((l) => l.available === '0.000')).toBe(true);
    expect((await owner.query(`SELECT coalesce(sum(qty_on_hand),0)::text AS n FROM item_stock WHERE company_id = $1`, [f.a.id])).rows[0].n).toBe(before);
  });
  it('refuses a quantity that is not a number above zero, and a formula of another company', async () => {
    await expect(as(f.staff, (db) => P.availability(db, f.a.id, { bomId: bomCake, qty: '0' }))).rejects.toMatchObject({ key: 'err.orderQty' });
    await expect(as(f.staff, (db) => P.availability(db, f.a.id, { bomId: bomCake, qty: 'abc' }))).rejects.toMatchObject({ key: 'err.orderQty' });
    await expect(as(f.b.clientAccountant, (db) => P.availability(db, f.b.id, { bomId: bomCake, qty: '1' }))).rejects.toBeTruthy();
  });
});

describe('planned dates', () => {
  it('are kept on a draft order, an end needs a start and cannot be before it, and a completed order keeps its own', async () => {
    const id = await order(bomCake, '10', { plannedStart: '2026-12-10', plannedEnd: '2026-12-12' });
    expect(await as(f.staff, (db) => P.getOrder(db, id))).toMatchObject({ plannedStart: '2026-12-10', plannedEnd: '2026-12-12' });
    await expect(order(bomCake, '10', { plannedEnd: '2026-12-12' })).rejects.toMatchObject({ key: 'err.orderPlanDates' });
    await expect(order(bomCake, '10', { plannedStart: '2026-12-12', plannedEnd: '2026-12-10' })).rejects.toMatchObject({ key: 'err.orderPlanDates' });
    await expect(order(bomCake, '10', { plannedStart: 'tomorrow' })).rejects.toMatchObject({ key: 'err.orderPlanDates' });
    const done = await as(f.a.clientAccountant, (db) => P.completeOrder(db, id, { date: '2026-12-11', goodQty: '10', scrapQty: '0' }));
    expect(done.finishedValue).toBe('16.20');                                                    // 6 kg of flour and 2.1 kg of sugar at 2.00
    await grn(flour, '6'); await grn(sugar, '2.1');                                              // put back what the run used, so the later tests see 100 and 30
    expect(await as(f.staff, (db) => P.getOrder(db, id))).toMatchObject({ plannedStart: '2026-12-10', plannedEnd: '2026-12-12' });
    await expect(owner.query(`UPDATE production_orders SET planned_start = '2027-01-01' WHERE id = $1`, [id])).rejects.toThrow(/final/);
  });
});

describe('the combined requirements list', () => {
  let a: string, b: string, c: string;
  beforeAll(async () => {
    await owner.query(`UPDATE production_orders SET status = 'cancelled' WHERE company_id = $1 AND status = 'draft'`, [f.a.id]);
    a = await order(bomCake, '100', { plannedStart: '2027-01-05', plannedEnd: '2027-01-06' });     // 60 flour, 21 sugar: fits alone
    b = await order(bomBread, '60', { plannedStart: '2027-01-06', plannedEnd: '2027-01-07' });      // 48 flour: fits alone, but with A needs 108 of 100
    c = await order(bomCake, '10', { plannedStart: '2027-02-10' });                                // 6 flour, 2.1 sugar
  });
  it('adds up each material over the orders, and says what is short', async () => {
    const r = await as(f.staff, (db) => P.requirements(db, f.a.id, { orderIds: [a, b] }));
    const flourRow = r.lines.find((l) => l.itemName === 'Flour')!;
    expect(flourRow).toMatchObject({ needed: '108.000', available: '100.000', short: '8.000' });
    expect(flourRow.orders.map((o) => o.number).sort()).toEqual([(await as(f.staff, (db) => P.getOrder(db, a))).number, (await as(f.staff, (db) => P.getOrder(db, b))).number].sort());
    expect(r.lines.find((l) => l.itemName === 'Sugar')).toMatchObject({ needed: '21.000', available: '30.000', short: '0.000' });
  });
  it('warns when orders that each fit together do not, and does not warn when one order alone is already short', async () => {
    const r = await as(f.staff, (db) => P.requirements(db, f.a.id, { orderIds: [a, b] }));
    expect(r.lines.find((l) => l.itemName === 'Flour')!.clash).toBe(true);
    expect(r.lines.find((l) => l.itemName === 'Sugar')!.clash).toBe(false);
    expect(r.clashes).toBe(1);
    const big = await order(bomCake, '200');                                                          // 120 flour, alone more than the 100 held
    const r2 = await as(f.staff, (db) => P.requirements(db, f.a.id, { orderIds: [big, c] }));
    expect(r2.lines.find((l) => l.itemName === 'Flour')).toMatchObject({ short: '26.000', clash: false });
    await owner.query(`UPDATE production_orders SET status = 'cancelled' WHERE id = $1`, [big]);
  });
  it('takes the draft orders planned in a date window when no orders are named, and leaves completed and cancelled orders out', async () => {
    const r = await as(f.staff, (db) => P.requirements(db, f.a.id, { from: '2027-01-01', to: '2027-01-31' }));
    expect(r.orders.length).toBe(2);
    expect(r.lines.find((l) => l.itemName === 'Flour')!.needed).toBe('108.000');
    const all = await as(f.staff, (db) => P.requirements(db, f.a.id, {}));
    expect(all.orders.length).toBe(3);
    await expect(as(f.staff, (db) => P.requirements(db, f.a.id, { orderIds: ['not-an-id'] }))).rejects.toBeTruthy();
  });
  it('shows no amounts, and is limited to the company', async () => {
    const r = await as(f.staff, (db) => P.requirements(db, f.a.id, {}));
    expect(JSON.stringify(r)).not.toMatch(/value|cost|amount/i);
    const mine = await as(f.b.clientAccountant, (db) => P.requirements(db, f.b.id, {})).catch(() => null);
    expect(mine === null || mine.orders.length === 0).toBe(true);
  });
});

describe('the calendar', () => {
  it('lists the planned draft orders of a month by day, with their dates and whether stock is short', async () => {
    const r = await as(f.staff, (db) => P.calendar(db, f.a.id, { month: '2027-01' }));
    expect(r.days.map((d) => d.date)).toEqual(['2027-01-05', '2027-01-06', '2027-01-07']);
    const day6 = r.days.find((d) => d.date === '2027-01-06')!;
    expect(day6.orders.length).toBe(2);                                                            // A runs 5-6 Jan, B runs 6-7 Jan
    expect(r.days.find((d) => d.date === '2027-01-05')!.orders[0]).toMatchObject({ itemName: 'Cake', plannedQty: '100.000' });
    const feb = await as(f.staff, (db) => P.calendar(db, f.a.id, { month: '2027-02' }));
    expect(feb.days.map((d) => d.date)).toEqual(['2027-02-10']);                                   // an order with a start and no end sits on its start day
  });
  it('flags a day on which two planned orders together need more of a material than is held', async () => {
    const r = await as(f.staff, (db) => P.calendar(db, f.a.id, { month: '2027-01' }));
    expect(r.days.find((d) => d.date === '2027-01-06')!.clash).toBe(true);
    expect(r.days.find((d) => d.date === '2027-01-05')!.clash).toBe(false);
    expect(r.days.find((d) => d.date === '2027-01-06')!.clashItems).toEqual(['Flour']);
  });
  it('refuses a month that is not YYYY-MM, and an order with no planned start is not on the calendar', async () => {
    await expect(as(f.staff, (db) => P.calendar(db, f.a.id, { month: '2027-13' }))).rejects.toMatchObject({ key: 'err.month' });
    await expect(as(f.staff, (db) => P.calendar(db, f.a.id, { month: 'January' }))).rejects.toMatchObject({ key: 'err.month' });
    const none = await order(bomCake, '1');
    const all = await as(f.staff, (db) => P.calendar(db, f.a.id, { month: '2026-12' }));
    expect(JSON.stringify(all)).not.toContain(none);
  });
  it('needs the Production module and only Inventory', async () => {
    await owner.query(`UPDATE companies SET modules = ARRAY['Inventory'] WHERE id = $1`, [f.a.id]);
    await expect(as(f.staff, (db) => P.calendar(db, f.a.id, { month: '2027-01' }))).rejects.toBeTruthy();
    await expect(as(f.staff, (db) => P.availability(db, f.a.id, { bomId: bomCake, qty: '1' }))).rejects.toBeTruthy();
    await owner.query(`UPDATE companies SET modules = ARRAY['Inventory', 'Production'] WHERE id = $1`, [f.a.id]);
  });
});
