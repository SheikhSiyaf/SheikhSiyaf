// Gate pass (db/migrations/0167_gate_pass.sql): security registers a truck, a delivery note picks it, the truck is Ready once every delivery note for it
// is issued, and only the gate (Security or the Administrator) approves the exit. A truck is inside once at a time; one company never sees another's trucks.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as I from '../src/books/inventoryService.js';
import * as S from '../src/books/documentsService.js';
import * as G from '../src/books/gateService.js';
import { editNote } from '../src/books/editPosted.js';
import { cleanLimits, pagesHiddenBy } from '../src/books/roleLimits.js';

let f: Fixture;
let steel: string, customer: string, supplier: string, security: string, operations: string, accountantWithTitle: string;

const truck = { truckNumber: 'ABC 1234', truckType: 'Flatbed', driverName: 'Imran Khan', driverIdNumber: '2412345678', driverPhone: '0501234567', transporter: 'Najd Transport' };
const gdnDraft = (gateVisitId?: string | null) => as(f.a.clientAccountant, (db) => I.saveNoteDraft(db, f.a.id, { type: 'gdn', date: '2026-03-10', contactId: customer, gateVisitId, lines: [{ itemId: steel, quantity: '1' }] }));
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
  // the standard job titles, then one user with the Security title, one with Operations, one with a title that has Inventory but no gate
  const firm = f.firmId;
  await owner.query('SELECT add_default_client_roles($1)', [firm]);
  const role = async (name: string) => (await owner.query(`SELECT id FROM client_roles WHERE firm_id = $1 AND name = $2`, [firm, name])).rows[0]?.id as string;
  const user = async (name: string, roleName: string) => {
    const u = (await owner.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', $2, $3, 'x') RETURNING id`, [firm, name, `${name.replace(/\s/g, '.')}.${Date.now()}@example.com`])).rows[0].id as string;
    await owner.query(`INSERT INTO memberships (user_id, company_id, role, client_role_id) VALUES ($1, $2, 'client_accountant', $3)`, [u, f.a.id, await role(roleName)]);
    return u;
  };
  security = await user('Gate Security', 'Security');
  operations = await user('Ops Person', 'Operations');
  accountantWithTitle = await user('Finance Person', 'Finance');
});

describe('the Security title', () => {
  it('is a standard title: gate only, no amounts in Inventory, and it needs the Inventory module', async () => {
    const r = (await owner.query(`SELECT permissions, limits, requires_module, can_approve FROM client_roles WHERE firm_id = $1 AND name = 'Security'`, [f.firmId])).rows[0];
    expect(r.limits).toMatchObject({ gateOnly: true, hideAmounts: ['Inventory'] });
    expect(r.requires_module).toBe('Inventory');
    expect(r.permissions.Inventory).toBe('edit');
    expect(Object.entries(r.permissions).filter(([k, v]) => k !== 'Inventory' && v !== 'none')).toEqual([]);
    expect(r.can_approve).toBe(false);
  });
  it('gateOnly survives cleaning, and hides every Inventory page except the gate pass', () => {
    expect(cleanLimits({ gateOnly: true, junk: 1 })).toEqual({ gateOnly: true });
    expect(cleanLimits({ gateOnly: 'yes' })).toEqual({});
    const hidden = pagesHiddenBy({ gateOnly: true });
    expect(hidden).toContain('Inventory/items');
    expect(hidden).toContain('Inventory/gdn');
    expect(hidden).not.toContain('Inventory/gate-pass');
  });
});

describe('registering a truck', () => {
  it('Security registers it with the driver and the truck details; it gets GP-0001 and is inside', async () => {
    const id = await gate((db) => G.registerVisit(db, f.a.id, truck));
    const v = await gate((db) => G.getVisit(db, id));
    expect(v).toMatchObject({ number: 'GP-0001', status: 'inside', truckNumber: 'ABC 1234', driverIdNumber: '2412345678', notesIssued: 0, notesDraft: 0, ready: false });
    expect(v.enteredByName).toBe('Gate Security');
    await gate((db) => G.cancelVisit(db, id, 'test setup'));
  });
  it('needs the truck number, the driver and the driver\'s ID', async () => {
    await expect(gate((db) => G.registerVisit(db, f.a.id, { ...truck, truckNumber: ' ' }))).rejects.toMatchObject({ key: 'err.gateTruck' });
    await expect(gate((db) => G.registerVisit(db, f.a.id, { ...truck, driverName: '' }))).rejects.toMatchObject({ key: 'err.gateDriver' });
    await expect(gate((db) => G.registerVisit(db, f.a.id, { ...truck, driverIdNumber: '' }))).rejects.toMatchObject({ key: 'err.gateDriverId' });
  });
  it('a truck is inside once at a time (spelling and case do not matter), and can come again after it has left', async () => {
    const id = await gate((db) => G.registerVisit(db, f.a.id, { ...truck, truckNumber: 'XYZ 999' }));
    await expect(gate((db) => G.registerVisit(db, f.a.id, { ...truck, truckNumber: ' xyz 999 ' }))).rejects.toMatchObject({ key: 'err.gateAlreadyInside' });
    await expect(gate((db) => db.query(`INSERT INTO gate_visits (company_id, number, truck_number, driver_name, driver_id_number, entered_by) VALUES ($1, 'GP-X', 'xyz 999', 'A', '1', $2)`, [f.a.id, security]))).rejects.toThrow(/gate_visits_one_inside/);
    await gate((db) => G.cancelVisit(db, id, 'wrong gate'));
    await gate((db) => G.registerVisit(db, f.a.id, { ...truck, truckNumber: 'XYZ 999' }));
  });
  it('only the gate registers: a person with the Operations or Finance title is refused', async () => {
    await expect(as(operations, (db) => G.registerVisit(db, f.a.id, { ...truck, truckNumber: 'OPS 1' }))).rejects.toThrow(/Only the gate/);
    await expect(as(accountantWithTitle, (db) => G.registerVisit(db, f.a.id, { ...truck, truckNumber: 'FIN 1' }))).rejects.toThrow(/Only the gate/);
  });
  it('the Administrator and the firm\'s own staff may run the gate too', async () => {
    const id = await as(f.staff, (db) => G.registerVisit(db, f.a.id, { ...truck, truckNumber: 'STF 1' }));
    await as(f.staff, (db) => G.cancelVisit(db, id, 'test'));
  });
  it('the details can be corrected while the truck is inside', async () => {
    const id = await gate((db) => G.registerVisit(db, f.a.id, { ...truck, truckNumber: 'FIX 1', driverName: 'Wrong Name' }));
    await gate((db) => G.updateVisit(db, id, { ...truck, truckNumber: 'FIX 1', driverName: 'Right Name' }));
    expect((await gate((db) => G.getVisit(db, id))).driverName).toBe('Right Name');
    await gate((db) => G.cancelVisit(db, id, 'test'));
  });
});

describe('a delivery note picks the truck, and the truck is Ready when every note is issued', () => {
  let visit: string, note: string;
  it('the trucks inside are offered to the delivery note', async () => {
    visit = await gate((db) => G.registerVisit(db, f.a.id, { ...truck, truckNumber: 'GDN 555' }));
    const offered = await as(operations, (db) => G.insideTrucks(db, f.a.id));
    expect(offered.map((x) => x.truckNumber)).toContain('GDN 555');
    expect(offered.find((x) => x.truckNumber === 'GDN 555')).toMatchObject({ driverName: 'Imran Khan', driverIdNumber: '2412345678' });
  });
  it('a delivery note with the truck: the truck shows as inside, not ready (a draft note)', async () => {
    note = await gdnDraft(visit);
    const v = await gate((db) => G.getVisit(db, visit));
    expect(v).toMatchObject({ status: 'inside', notesDraft: 1, notesIssued: 0, ready: false });
    expect((await as(f.a.clientAccountant, (db) => I.getNote(db, note)))).toMatchObject({ gateVisitId: visit, gateTruck: 'GDN 555', gateDriver: 'Imran Khan' });
  });
  it('exit cannot be approved before the note is issued', async () => {
    await expect(gate((db) => G.approveExit(db, visit))).rejects.toMatchObject({ key: 'err.gateNotReady' });
    await expect(owner.query(`UPDATE gate_visits SET status = 'left' WHERE id = $1`, [visit])).rejects.toThrow(/Only the gate|not ready/);   // not even straight in the database
  });
  it('once the note is issued the truck is Ready', async () => {
    await post(note);
    expect(await gate((db) => G.getVisit(db, visit))).toMatchObject({ notesDraft: 0, notesIssued: 1, ready: true });
  });
  it('a second, unissued delivery note makes it not ready again', async () => {
    const second = await gdnDraft(visit);
    expect((await gate((db) => G.getVisit(db, visit))).ready).toBe(false);
    await post(second);
    expect((await gate((db) => G.getVisit(db, visit))).ready).toBe(true);
  });
  it('Operations cannot approve the exit; Security can, and it records who and when', async () => {
    await expect(as(operations, (db) => G.approveExit(db, visit))).rejects.toThrow(/Only the gate/);
    await gate((db) => G.approveExit(db, visit));
    const v = await gate((db) => G.getVisit(db, visit));
    expect(v).toMatchObject({ status: 'left', releasedByName: 'Gate Security', ready: false });
    expect(v.leftAt).toBeTruthy();
  });
  it('a truck that has left is final: no change, no cancel, no new delivery note for it', async () => {
    await expect(gate((db) => G.updateVisit(db, visit, { ...truck, driverName: 'Someone Else' }))).rejects.toMatchObject({ key: 'err.gateClosed' });
    await expect(gate((db) => G.cancelVisit(db, visit, 'oops'))).rejects.toMatchObject({ key: 'err.gateClosed' });
    await expect(gdnDraft(visit)).rejects.toThrow(/not inside the gate/);
    await expect(owner.query(`UPDATE gate_visits SET driver_name = 'X' WHERE id = $1`, [visit])).rejects.toThrow(/cannot be changed|Only the gate/);
  });
  it('a posted delivery note keeps its truck when it is edited in place after the truck has left (0192)', async () => {
    const before = (await owner.query(`SELECT number, vehicle_number AS v, driver_name AS d FROM stock_notes WHERE id = $1`, [note])).rows[0];
    await as(f.a.clientAccountant, (db) => editNote(db, note, { type: 'gdn', date: '2026-03-10', contactId: customer, gateVisitId: visit, reference: 'Corrected', lines: [{ itemId: steel, quantity: '1' }] }));
    const after = (await owner.query(`SELECT number, status, reference, gate_visit_id AS g, vehicle_number AS v, driver_name AS d FROM stock_notes WHERE id = $1`, [note])).rows[0];
    expect(after).toMatchObject({ number: before.number, status: 'posted', reference: 'Corrected', g: visit, v: before.v, d: before.d });
    // the truck itself is still final
    await expect(gdnDraft(visit)).rejects.toThrow(/not inside the gate/);
  });
  it('the same truck can come back as a new visit with the next number', async () => {
    const again = await gate((db) => G.registerVisit(db, f.a.id, { ...truck, truckNumber: 'GDN 555' }));
    expect((await gate((db) => G.getVisit(db, again))).number).toMatch(/^GP-\d{4}$/);
    await gate((db) => G.cancelVisit(db, again, 'test'));
  });
});

describe('cancelling, and what a delivery note may carry', () => {
  it('cancelling needs a reason, frees the draft notes, and is refused once a note was issued', async () => {
    const v = await gate((db) => G.registerVisit(db, f.a.id, { ...truck, truckNumber: 'CAN 1' }));
    const draft = await gdnDraft(v);
    await expect(gate((db) => G.cancelVisit(db, v, ' '))).rejects.toMatchObject({ key: 'err.gateReason' });
    await gate((db) => G.cancelVisit(db, v, 'Wrong gate'));
    expect(await gate((db) => G.getVisit(db, v))).toMatchObject({ status: 'cancelled', cancelReason: 'Wrong gate' });
    expect((await as(f.a.clientAccountant, (db) => I.getNote(db, draft))).gateVisitId).toBeNull();     // the draft is free again
    const v2 = await gate((db) => G.registerVisit(db, f.a.id, { ...truck, truckNumber: 'CAN 2' }));
    await post(await gdnDraft(v2));
    await expect(gate((db) => G.cancelVisit(db, v2, 'too late'))).rejects.toMatchObject({ key: 'err.gateHasNote' });
    await gate((db) => G.approveExit(db, v2));
  });
  it('a goods-received note carries the truck too, and a missing truck on an old note is left alone', async () => {
    const v = await gate((db) => G.registerVisit(db, f.a.id, { ...truck, truckNumber: 'GRN 1' }));
    const grn = await as(f.a.clientAccountant, (db) => I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-03-12', contactId: supplier, gateVisitId: v, lines: [{ itemId: steel, quantity: '1', unitCost: '400.00' }] }));
    expect((await as(f.a.clientAccountant, (db) => I.getNote(db, grn))).gateVisitId).toBe(v);
    const d = await gdnDraft(v);
    await as(f.a.clientAccountant, (db) => I.saveNoteDraft(db, f.a.id, { type: 'gdn', date: '2026-03-11', contactId: customer, lines: [{ itemId: steel, quantity: '2' }] }, d));   // the form left the truck out
    expect((await as(f.a.clientAccountant, (db) => I.getNote(db, d))).gateVisitId).toBe(v);
    await expect(gdnDraft('not-a-truck')).rejects.toMatchObject({ key: 'err.format' });
    await gate((db) => G.cancelVisit(db, v, 'test'));
  });
  it('a note cannot be linked to a truck of another company', async () => {
    const bTruck = await as(f.partner, (db) => G.registerVisit(db, f.b.id, { ...truck, truckNumber: 'BBB 1' }));
    await expect(gdnDraft(bTruck)).rejects.toThrow();
  });
});

describe('separation and audit', () => {
  it('another company sees none of these trucks', async () => {
    expect((await as(f.partner, (db) => G.listVisits(db, f.b.id))).map((v) => v.truckNumber)).toEqual(['BBB 1']);   // only its own
    expect((await as(f.b.clientAccountant, (db) => db.query('SELECT 1 FROM gate_visits WHERE company_id = $1', [f.a.id]))).rows).toEqual([]);
    await expect(as(f.b.clientAccountant, (db) => G.registerVisit(db, f.a.id, { ...truck, truckNumber: 'SNEAK 1' }))).rejects.toThrow();
  });
  it('the list filters by status and by a search; the audit log records the visits', async () => {
    const inside = await gate((db) => G.listVisits(db, f.a.id, 'inside'));
    expect(inside.every((v) => v.status === 'inside')).toBe(true);
    const left = await gate((db) => G.listVisits(db, f.a.id, 'left', 'GDN'));
    expect(left.map((v) => v.truckNumber)).toEqual(['GDN 555']);
    expect(left[0].noteList.length).toBe(2);
    const n = (await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE company_id = $1 AND table_name = 'gate_visits'`, [f.a.id])).rows[0].n;
    expect(n).toBeGreaterThan(5);
  });
});
