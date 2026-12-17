// Gate desks, step 2 (db/migrations/0174_goods_note_driver.sql): every goods note (received or delivered) can carry the vehicle number, the driver's name
// and the driver's Iqama or ID number. A Security user registers them on the gate pass and the note picks them up from there; a company with no Security
// user types them on the note. All three or none. A posted note keeps what it had when it was issued, and posted notes are never changed.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as I from '../src/books/inventoryService.js';
import * as S from '../src/books/documentsService.js';
import * as G from '../src/books/gateService.js';
import * as K from '../src/books/counterService.js';

let f: Fixture;
let steel: string, customer: string, supplier: string, security: string;

const typed = { vehicleNumber: 'ABC 1234', driverName: 'Imran Khan', driverIdNumber: '2412345678' };
const truck = (n: string, name = 'Gate Driver', idn = '1099887766') => ({ truckNumber: n, truckType: 'Flatbed', driverName: name, driverIdNumber: idn });
const grn = (extra: Partial<I.NoteInput> = {}) => as(f.a.clientAccountant, (db) => I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-03-10', contactId: supplier, lines: [{ itemId: steel, quantity: '5', unitCost: '400.00' }], ...extra }));
const gdn = (extra: Partial<I.NoteInput> = {}) => as(f.a.clientAccountant, (db) => I.saveNoteDraft(db, f.a.id, { type: 'gdn', date: '2026-03-10', contactId: customer, lines: [{ itemId: steel, quantity: '2' }], ...extra }));
const get = (id: string) => as(f.a.clientAccountant, (db) => I.getNote(db, id));
const post = (id: string) => as(f.a.clientAccountant, (db) => I.postNote(db, id));
const gate = <T>(fn: (db: Parameters<typeof as>[1] extends (db: infer D) => unknown ? D : never) => Promise<T>) => as(security, fn as never) as Promise<T>;

beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1200', 'Input VAT', 'asset'], ['1300', 'Inventory', 'asset'], ['2000', 'Payables', 'liability'],
    ['2050', 'Goods received not yet billed', 'liability'], ['3000', 'Owner', 'equity'], ['1100', 'Receivables', 'asset']]) {
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4)`, [f.a.id, code, name, type]);
  }
  steel = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'ST-12', name: 'Steel beam 12m', unit: 'pcs', salePrice: '650.00' }));
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Najd Wholesale' }));
  customer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Steel' }));
  await as(f.a.clientAccountant, async (db) => { const id = await I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-03-01', contactId: supplier, lines: [{ itemId: steel, quantity: '50', unitCost: '400.00' }] }); await I.postNote(db, id); });
  await owner.query('SELECT add_default_client_roles($1)', [f.firmId]);
  const role = (await owner.query(`SELECT id FROM client_roles WHERE firm_id = $1 AND name = 'Security'`, [f.firmId])).rows[0].id as string;
  security = (await owner.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', 'Gate Security', $2, 'x') RETURNING id`, [f.firmId, `gate.${Date.now()}@example.com`])).rows[0].id as string;
  await owner.query(`INSERT INTO memberships (user_id, company_id, role, client_role_id) VALUES ($1, $2, 'client_accountant', $3)`, [security, f.a.id, role]);
});

describe('details typed on the note (a company with no Security user)', () => {
  it('a goods-received note and a delivery note keep the three details, before and after they are issued', async () => {
    for (const make of [grn, gdn]) {
      const id = await make(typed);
      expect(await get(id)).toMatchObject({ ...typed, gateVisitId: null });
      await post(id);
      expect(await get(id)).toMatchObject({ ...typed, status: 'posted' });
    }
  });
  it('a note with no details is fine: they are optional', async () => {
    const id = await gdn();
    expect(await get(id)).toMatchObject({ vehicleNumber: null, driverName: null, driverIdNumber: null });
    await post(id);
  });
  it('all three or none: two of the three is refused with a message that names the three', async () => {
    await expect(gdn({ vehicleNumber: 'ABC 1234', driverName: 'Imran Khan' })).rejects.toMatchObject({ key: 'err.noteTruckAll' });
    await expect(grn({ driverIdNumber: '2412345678' })).rejects.toMatchObject({ key: 'err.noteTruckAll' });
    await expect(grn({ vehicleNumber: '   ', driverName: '', driverIdNumber: ' ' })).resolves.toBeTruthy();   // blanks are the same as none
  });
  it('the details can be corrected on a draft and cleared, but not on an issued note', async () => {
    const id = await gdn(typed);
    await as(f.a.clientAccountant, (db) => I.saveNoteDraft(db, f.a.id, { type: 'gdn', date: '2026-03-10', contactId: customer, vehicleNumber: 'XYZ 999', driverName: 'Sami Ali', driverIdNumber: '2000000001', lines: [{ itemId: steel, quantity: '2' }] }, id));
    expect(await get(id)).toMatchObject({ vehicleNumber: 'XYZ 999', driverName: 'Sami Ali', driverIdNumber: '2000000001' });
    await as(f.a.clientAccountant, (db) => I.saveNoteDraft(db, f.a.id, { type: 'gdn', date: '2026-03-10', contactId: customer, vehicleNumber: '', driverName: '', driverIdNumber: '', lines: [{ itemId: steel, quantity: '2' }] }, id));
    expect(await get(id)).toMatchObject({ vehicleNumber: null, driverName: null, driverIdNumber: null });
    await post(id);
    await expect(owner.query(`UPDATE stock_notes SET driver_name = 'Someone Else' WHERE id = $1`, [id])).rejects.toThrow();   // issued notes are never changed, not even in the database
  });
  it('the left-out form fields keep what an existing draft had', async () => {
    const id = await gdn(typed);
    await as(f.a.clientAccountant, (db) => I.saveNoteDraft(db, f.a.id, { type: 'gdn', date: '2026-03-11', contactId: customer, lines: [{ itemId: steel, quantity: '3' }] }, id));
    expect(await get(id)).toMatchObject(typed);
  });
});

describe('details from the gate pass (a Security user registered the truck)', () => {
  it('picking the truck fills the three details from the gate pass, and what was typed is ignored', async () => {
    const visit = await gate((db) => G.registerVisit(db, f.a.id, truck('GATE 1', 'Gate Driver', '1099887766')));
    const id = await gdn({ gateVisitId: visit, vehicleNumber: 'TYPED 1', driverName: 'Typed Name', driverIdNumber: '999' });
    expect(await get(id)).toMatchObject({ gateVisitId: visit, vehicleNumber: 'GATE 1', driverName: 'Gate Driver', driverIdNumber: '1099887766' });
    await post(id);
    await gate((db) => G.approveExit(db, visit));
  });
  it('a correction at the gate before the note is issued reaches the note, and the issued note keeps the corrected details', async () => {
    const visit = await gate((db) => G.registerVisit(db, f.a.id, truck('GATE 2', 'Wrong Name', '1000000001')));
    const id = await grn({ gateVisitId: visit });
    expect((await get(id)).driverName).toBe('Wrong Name');
    await gate((db) => G.updateVisit(db, visit, truck('GATE 2', 'Right Name', '1000000002')));
    expect(await get(id)).toMatchObject({ driverName: 'Right Name', driverIdNumber: '1000000002' });
    await post(id);
    await gate((db) => G.approveExit(db, visit));
    expect(await get(id)).toMatchObject({ status: 'posted', vehicleNumber: 'GATE 2', driverName: 'Right Name', driverIdNumber: '1000000002' });
    expect((await owner.query(`SELECT driver_name FROM stock_notes WHERE id = $1`, [id])).rows[0].driver_name).toBe('Right Name');   // kept on the note itself
  });
  it('taking the truck off a draft leaves the details to be typed', async () => {
    const visit = await gate((db) => G.registerVisit(db, f.a.id, truck('GATE 3')));
    const id = await gdn({ gateVisitId: visit });
    await as(f.a.clientAccountant, (db) => I.saveNoteDraft(db, f.a.id, { type: 'gdn', date: '2026-03-10', contactId: customer, gateVisitId: null, ...typed, lines: [{ itemId: steel, quantity: '2' }] }, id));
    expect(await get(id)).toMatchObject({ gateVisitId: null, ...typed });
    await gate((db) => G.cancelVisit(db, visit, 'test setup'));
  });
});

describe('the warehouse desk\'s one-step notes and the counter\'s invoice and bill carry the details too', () => {
  it('goods out with the customer\'s invoice and goods in with the supplier\'s bill', async () => {
    const out = await as(f.a.clientAccountant, (db) => K.counterSale(db, f.a.id, { date: '2026-03-12', contactId: customer, lines: [{ itemId: steel, quantity: '1', unitPrice: '650.00' }], ...typed }));
    expect(await get(out.note.id)).toMatchObject({ status: 'posted', ...typed });
    const inn = await as(f.a.clientAccountant, (db) => K.counterReceive(db, f.a.id, { date: '2026-03-12', contactId: supplier, lines: [{ itemId: steel, quantity: '1', unitCost: '400.00' }], ...typed }));
    expect(await get(inn.note.id)).toMatchObject({ status: 'posted', ...typed });
  });
  it('the quick note (no invoice or bill) too', async () => {
    const q = await as(f.a.clientAccountant, (db) => I.quickNote(db, f.a.id, { type: 'gdn', date: '2026-03-12', contactId: customer, lines: [{ itemId: steel, quantity: '1' }], ...typed }));
    expect(await get(q.id)).toMatchObject({ status: 'posted', ...typed });
  });
});

describe('the gate pass lists its goods notes for printing', () => {
  it('the visit carries each note\'s type and number', async () => {
    const visit = await gate((db) => G.registerVisit(db, f.a.id, truck('PRINT 1')));
    const a = await gdn({ gateVisitId: visit }), b = await grn({ gateVisitId: visit });
    await post(a); await post(b);
    const v = await gate((db) => G.getVisit(db, visit));
    expect(v.noteList.map((n: { type: string; status: string }) => `${n.type}:${n.status}`).sort()).toEqual(['gdn:posted', 'grn:posted']);
    expect(v.noteList.every((n: { number: string | null }) => /^(GRN|GDN)-/.test(n.number ?? ''))).toBe(true);
    await gate((db) => G.approveExit(db, visit));
  });
});
