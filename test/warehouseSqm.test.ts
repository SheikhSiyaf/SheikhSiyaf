// Warehouse space (db/migrations/0159): a warehouse has a total and a usable area in square metres, an item says how much floor
// it takes per unit, and the occupancy follows the stock: occupied, free, percentage full, unmeasured items, and the cost basis
// of the occupied space. Nothing here posts to the ledger.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as I from '../src/books/inventoryService.js';
import * as D from '../src/books/stockDepthService.js';
import * as S from '../src/books/documentsService.js';

let f: Fixture, pallet: string, drum: string, loose: string, supplier: string, main: string, annex: string;
beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1200', 'Input VAT', 'asset'], ['1300', 'Inventory', 'asset'], ['2000', 'Payables', 'liability'], ['2050', 'GRNI', 'liability'], ['3000', 'Owner', 'equity']])
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [f.a.id, code, name, type]);
  pallet = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'PAL-1', name: 'Pallet of tiles', unit: 'pallet', sqmPerUnit: '1.2' }));
  drum = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'DR-1', name: 'Oil drum', unit: 'drum', sqmPerUnit: '0.45' }));
  loose = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'LS-1', name: 'Loose fittings', unit: 'pcs' }));   // no space given
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Najd Wholesale' }));
  main = (await as(f.staff, (db) => D.listWarehouses(db, f.a.id))).find((w) => w.isDefault)!.id;
  annex = await as(f.staff, (db) => D.saveWarehouse(db, f.a.id, { name: 'Annex' }));
});
const receive = (itemId: string, qty: string, cost: string, warehouseId: string) =>
  as(f.a.clientAccountant, async (db) => { const id = await I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-11-03', contactId: supplier, warehouseId, lines: [{ itemId, quantity: qty, unitCost: cost }] }); await I.postNote(db, id); return id; });
const row = async (id: string) => (await as(f.staff, (db) => D.listWarehouses(db, f.a.id))).find((w) => w.id === id)!;

describe('warehouse area and item space', () => {
  it('a new warehouse has no area, and nothing is occupied', async () => {
    const w = await row(annex);
    expect(w.areaSqm).toBeNull();
    expect(w.usableAreaSqm).toBeNull();
    expect(w.occupiedSqm).toBe('0.00');
    expect(w.freeSqm).toBeNull();
    expect(w.fullPercent).toBeNull();
  });
  it('the area is saved, and editing the name later keeps it', async () => {
    await as(f.staff, (db) => D.saveWarehouse(db, f.a.id, { name: 'Annex', areaSqm: '500', usableAreaSqm: '420.5' }, annex));
    let w = await row(annex);
    expect(w.areaSqm).toBe('500.00');
    expect(w.usableAreaSqm).toBe('420.50');
    await as(f.staff, (db) => D.saveWarehouse(db, f.a.id, { name: 'Annex store', status: 'active' }, annex));   // a rename that does not mention the area
    w = await row(annex);
    expect(w.name).toBe('Annex store');
    expect(w.areaSqm).toBe('500.00');
    await as(f.staff, (db) => D.saveWarehouse(db, f.a.id, { name: 'Annex', areaSqm: null, usableAreaSqm: null }, annex));
    expect((await row(annex)).areaSqm).toBeNull();                                                         // null clears it
    await as(f.staff, (db) => D.saveWarehouse(db, f.a.id, { name: 'Annex', areaSqm: '500', usableAreaSqm: '420.5' }, annex));
  });
  it('refuses a negative, non-numeric or over-precise area, and a usable area larger than the total', async () => {
    const bad = (a: string | null, u: string | null) => as(f.staff, (db) => D.saveWarehouse(db, f.a.id, { name: 'Annex', areaSqm: a, usableAreaSqm: u }, annex));
    await expect(bad('-5', null)).rejects.toMatchObject({ key: 'err.whArea' });
    await expect(bad('abc', null)).rejects.toMatchObject({ key: 'err.whArea' });
    await expect(bad('10.123', null)).rejects.toMatchObject({ key: 'err.whArea' });
    await expect(bad('100', '150')).rejects.toMatchObject({ key: 'err.whUsableArea' });
    await expect(bad(null, '50')).rejects.toMatchObject({ key: 'err.whUsableArea' });                    // a usable area needs a total
    expect((await row(annex)).areaSqm).toBe('500.00');                                                     // nothing changed
  });
  it('an item takes its space per unit, refuses a negative one, and can be cleared', async () => {
    const get = async (id: string) => (await owner.query(`SELECT sqm_per_unit::text AS s FROM items WHERE id = $1`, [id])).rows[0].s;
    expect(await get(pallet)).toBe('1.2000');
    expect(await get(loose)).toBeNull();
    await expect(as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'NEG', name: 'Bad', sqmPerUnit: '-1' }))).rejects.toMatchObject({ key: 'err.itemSqm' });
    await expect(as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'NEG', name: 'Bad', sqmPerUnit: '1.23456' }))).rejects.toMatchObject({ key: 'err.itemSqm' });
    await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'DR-1', name: 'Oil drum', unit: 'drum', sqmPerUnit: '' }, drum));
    expect(await get(drum)).toBeNull();
    await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'DR-1', name: 'Oil drum', unit: 'drum', sqmPerUnit: '0.45' }, drum));
    expect(await get(drum)).toBe('0.4500');
  });
});

describe('occupancy follows the stock', () => {
  it('occupied space is quantity times the space per unit, free and percentage use the usable area', async () => {
    await receive(pallet, '100', '80.00', annex);     // 100 x 1.2 = 120.00 sqm
    await receive(drum, '40', '25.00', annex);        // 40 x 0.45 = 18.00 sqm
    await receive(loose, '300', '2.00', annex);       // no space given: counted as unmeasured
    const w = await row(annex);
    expect(w.occupiedSqm).toBe('138.00');
    expect(w.freeSqm).toBe('282.50');                  // 420.50 usable - 138.00
    expect(w.fullPercent).toBe('32.8');                // 138 / 420.5
    expect(w.measuredItems).toBe(2);
    expect(w.unmeasuredItems).toBe(1);
  });
  it('without a usable area the total area is the base', async () => {
    await as(f.staff, (db) => D.saveWarehouse(db, f.a.id, { name: 'Annex', areaSqm: '500', usableAreaSqm: null }, annex));
    const w = await row(annex);
    expect(w.freeSqm).toBe('362.00');
    expect(w.fullPercent).toBe('27.6');
    await as(f.staff, (db) => D.saveWarehouse(db, f.a.id, { name: 'Annex', areaSqm: '500', usableAreaSqm: '420.5' }, annex));
  });
  it('the cost basis of the occupied space is the value of the measured stock divided by the occupied sqm', async () => {
    const w = await row(annex);
    // measured value: 100 x 80.00 + 40 x 25.00 = 9000.00; per occupied sqm: 9000 / 138 = 65.22
    expect(w.measuredValue).toBe('9000.00');
    expect(w.costPerSqm).toBe('65.22');
  });
  it('a warehouse with stock but no area shows the occupied space and no percentage', async () => {
    await receive(pallet, '10', '80.00', main);
    const w = await row(main);
    expect(w.occupiedSqm).toBe('12.00');
    expect(w.freeSqm).toBeNull();
    expect(w.fullPercent).toBeNull();
  });
  it('more stock than space shows over 100 per cent, not an error', async () => {
    const tiny = await as(f.staff, (db) => D.saveWarehouse(db, f.a.id, { name: 'Tiny', areaSqm: '10' }));
    await receive(pallet, '10', '80.00', tiny);       // 12 sqm in 10
    const w = await row(tiny);
    expect(w.fullPercent).toBe('120.0');
    expect(w.freeSqm).toBe('-2.00');
  });
  it('a delivery frees the space again', async () => {
    const before = (await row(annex)).occupiedSqm;
    await as(f.a.clientAccountant, async (db) => {
      const c = await S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Tiles' });
      const id = await I.saveNoteDraft(db, f.a.id, { type: 'gdn', date: '2026-11-04', contactId: c, warehouseId: annex, lines: [{ itemId: pallet, quantity: '25' }] });
      await I.postNote(db, id);
    });
    const after = (await row(annex)).occupiedSqm;
    expect(before).toBe('138.00');
    expect(after).toBe('108.00');                      // 25 pallets x 1.2 left
  });
});

describe('the occupancy report', () => {
  it('lists each item in the warehouse with its quantity, space, value and value per sqm', async () => {
    const rep = await as(f.staff, (db) => D.warehouseOccupancy(db, f.a.id, annex));
    const by = Object.fromEntries(rep.items.map((r: { sku: string }) => [r.sku, r]));
    expect(by['PAL-1']).toMatchObject({ qty: '75.000', sqmPerUnit: '1.2000', occupiedSqm: '90.00', value: '6000.00', valuePerSqm: '66.67', measured: true });
    expect(by['DR-1']).toMatchObject({ occupiedSqm: '18.00', measured: true });
    expect(by['LS-1']).toMatchObject({ occupiedSqm: null, measured: false });
    expect(rep.totalOccupiedSqm).toBe('108.00');
    expect(rep.unmeasuredItems).toBe(1);
  });
  it('without a warehouse it covers every warehouse of the company', async () => {
    const rep = await as(f.staff, (db) => D.warehouseOccupancy(db, f.a.id, undefined));
    expect(rep.warehouses.length).toBeGreaterThanOrEqual(3);
    expect(rep.warehouses.every((w: { id: string }) => typeof w.id === 'string')).toBe(true);
  });
  it('another company cannot see these warehouses', async () => {
    const other = await as(f.partner, (db) => D.listWarehouses(db, f.b.id));
    expect(other.some((w: { id: string }) => w.id === annex)).toBe(false);
    await expect(as(f.partner, (db) => D.warehouseOccupancy(db, f.b.id, annex))).rejects.toMatchObject({ status: 404 });
  });
  it('nothing in the books moved: inventory still equals the warehouses', async () => {
    const diff = (await owner.query(
      `SELECT i.sku FROM items i WHERE i.company_id = $1 AND i.qty_on_hand <> coalesce((SELECT sum(s.qty_on_hand) FROM item_stock s WHERE s.item_id = i.id), 0)`, [f.a.id])).rows;
    expect(diff).toEqual([]);
  });
});
