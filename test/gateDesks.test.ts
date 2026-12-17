// Gate desks, step 1 (db/migrations/0173_gate_desks.sql): any goods note (received or delivered) can carry the truck that is inside; the truck is
// Ready when it has at least one note and every note on it is issued; a truck with no goods leaves only with a stated reason; and the Storekeeper
// is a standard counter-only title. Everything else about the gate (who runs it, a truck inside once, company separation) is in gatePass.test.ts.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as I from '../src/books/inventoryService.js';
import * as S from '../src/books/documentsService.js';
import * as G from '../src/books/gateService.js';

let f: Fixture;
let steel: string, customer: string, supplier: string, security: string, storekeeper: string;

const truck = (n: string) => ({ truckNumber: n, truckType: 'Flatbed', driverName: 'Imran Khan', driverIdNumber: '2412345678', driverPhone: '0501234567', transporter: 'Najd Transport' });
const grnDraft = (gateVisitId?: string | null) => as(f.a.clientAccountant, (db) => I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-03-10', contactId: supplier, gateVisitId, lines: [{ itemId: steel, quantity: '5', unitCost: '400.00' }] }));
const gdnDraft = (gateVisitId?: string | null) => as(f.a.clientAccountant, (db) => I.saveNoteDraft(db, f.a.id, { type: 'gdn', date: '2026-03-10', contactId: customer, gateVisitId, lines: [{ itemId: steel, quantity: '2' }] }));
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
  const firm = f.firmId;
  await owner.query('SELECT add_default_client_roles($1)', [firm]);
  const role = async (name: string) => (await owner.query(`SELECT id FROM client_roles WHERE firm_id = $1 AND name = $2`, [firm, name])).rows[0]?.id as string;
  const user = async (name: string, roleName: string) => {
    const u = (await owner.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', $2, $3, 'x') RETURNING id`, [firm, name, `${name.replace(/\s/g, '.')}.${Date.now()}@example.com`])).rows[0].id as string;
    await owner.query(`INSERT INTO memberships (user_id, company_id, role, client_role_id) VALUES ($1, $2, 'client_accountant', $3)`, [u, f.a.id, await role(roleName)]);
    return u;
  };
  security = await user('Gate Security', 'Security');
  storekeeper = await user('Store Keeper', 'Storekeeper');
});

describe('the Storekeeper title', () => {
  it('is a standard title: counter only, Inventory only, no amounts, and it needs the Inventory module', async () => {
    const r = (await owner.query(`SELECT permissions, limits, requires_module, can_approve, pos_mode FROM client_roles WHERE firm_id = $1 AND name = 'Storekeeper'`, [f.firmId])).rows[0];
    expect(r.pos_mode).toBe(true);
    expect(r.requires_module).toBe('Inventory');
    expect(r.permissions.Inventory).toBe('edit');
    expect(Object.entries(r.permissions).filter(([k, v]) => k !== 'Inventory' && v !== 'none')).toEqual([]);
    expect(r.limits).toMatchObject({ hideAmounts: ['Inventory'] });
    expect(r.can_approve).toBe(false);
  });
  it('turning the counter off is the Administrator\'s choice and adding the standard titles again does not turn it back on', async () => {
    await owner.query(`UPDATE client_roles SET pos_mode = false WHERE firm_id = $1 AND name = 'Storekeeper'`, [f.firmId]);
    await owner.query('SELECT add_default_client_roles($1)', [f.firmId]);
    expect((await owner.query(`SELECT pos_mode FROM client_roles WHERE firm_id = $1 AND name = 'Storekeeper'`, [f.firmId])).rows[0].pos_mode).toBe(false);
    await owner.query(`UPDATE client_roles SET pos_mode = true WHERE firm_id = $1 AND name = 'Storekeeper'`, [f.firmId]);
  });
  it('a storekeeper can pick the trucks inside but cannot register one or approve an exit', async () => {
    const id = await gate((db) => G.registerVisit(db, f.a.id, truck('SK 1')));
    expect((await as(storekeeper, (db) => G.insideTrucks(db, f.a.id))).map((x) => x.truckNumber)).toContain('SK 1');
    await expect(as(storekeeper, (db) => G.registerVisit(db, f.a.id, truck('SK 2')))).rejects.toThrow(/Only the gate/);
    await expect(as(storekeeper, (db) => G.approveExit(db, id, 'x'))).rejects.toThrow(/Only the gate/);
    await gate((db) => G.cancelVisit(db, id, 'test setup'));
  });
});

describe('goods coming in: a goods-received note carries the truck', () => {
  let visit: string, note: string;
  it('a goods-received note can pick a truck that is inside, and the truck shows on the note', async () => {
    visit = await gate((db) => G.registerVisit(db, f.a.id, truck('IN 100')));
    note = await grnDraft(visit);
    expect(await as(f.a.clientAccountant, (db) => I.getNote(db, note))).toMatchObject({ type: 'grn', gateVisitId: visit, gateTruck: 'IN 100', gateDriver: 'Imran Khan' });
    expect(await gate((db) => G.getVisit(db, visit))).toMatchObject({ notesDraft: 1, notesIssued: 0, ready: false });
  });
  it('the truck is not ready while the note is a draft, and Ready once it is issued', async () => {
    await expect(gate((db) => G.approveExit(db, visit))).rejects.toMatchObject({ key: 'err.gateNotReady' });
    await post(note);
    expect(await gate((db) => G.getVisit(db, visit))).toMatchObject({ notesDraft: 0, notesIssued: 1, ready: true });
  });
  it('Security approves the exit; who and when are recorded and no reason is needed', async () => {
    await gate((db) => G.approveExit(db, visit));
    const v = await gate((db) => G.getVisit(db, visit));
    expect(v).toMatchObject({ status: 'left', releasedByName: 'Gate Security', releaseReason: null });
    expect(v.leftAt).toBeTruthy();
  });
  it('a truck that has left cannot be picked again', async () => {
    await expect(grnDraft(visit)).rejects.toThrow(/not inside the gate/);
  });
  it('a goods-received note with a truck keeps it when the draft is edited and the request leaves it out', async () => {
    const v2 = await gate((db) => G.registerVisit(db, f.a.id, truck('IN 101')));
    const n2 = await grnDraft(v2);
    await as(f.a.clientAccountant, (db) => I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-03-11', contactId: supplier, lines: [{ itemId: steel, quantity: '6', unitCost: '400.00' }] }, n2));
    expect((await as(f.a.clientAccountant, (db) => I.getNote(db, n2))).gateVisitId).toBe(v2);
    await as(f.a.clientAccountant, (db) => I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-03-11', contactId: supplier, gateVisitId: null, lines: [{ itemId: steel, quantity: '6', unitCost: '400.00' }] }, n2));
    expect((await as(f.a.clientAccountant, (db) => I.getNote(db, n2))).gateVisitId).toBeNull();
    await gate((db) => G.cancelVisit(db, v2, 'test setup'));
  });
});

describe('one truck, goods in and goods out', () => {
  it('the truck is Ready only when every note on it, received and delivered, is issued', async () => {
    const visit = await gate((db) => G.registerVisit(db, f.a.id, truck('MIX 1')));
    const inNote = await grnDraft(visit), outNote = await gdnDraft(visit);
    await post(inNote);
    expect(await gate((db) => G.getVisit(db, visit))).toMatchObject({ notesIssued: 1, notesDraft: 1, ready: false });
    await expect(gate((db) => G.approveExit(db, visit))).rejects.toMatchObject({ key: 'err.gateNotReady' });
    await post(outNote);
    expect(await gate((db) => G.getVisit(db, visit))).toMatchObject({ notesIssued: 2, notesDraft: 0, ready: true });
    await gate((db) => G.approveExit(db, visit));
  });
  it('a delivery note still works as before', async () => {
    const visit = await gate((db) => G.registerVisit(db, f.a.id, truck('OUT 1')));
    await post(await gdnDraft(visit));
    await gate((db) => G.approveExit(db, visit));
    expect((await gate((db) => G.getVisit(db, visit))).status).toBe('left');
  });
});

describe('a truck with no goods', () => {
  it('cannot leave without a reason, and leaves with one that is recorded', async () => {
    const visit = await gate((db) => G.registerVisit(db, f.a.id, truck('EMPTY 1')));
    await expect(gate((db) => G.approveExit(db, visit))).rejects.toMatchObject({ key: 'err.gateNotReady' });
    await expect(gate((db) => G.approveExit(db, visit, '   '))).rejects.toMatchObject({ key: 'err.gateNotReady' });
    await gate((db) => G.approveExit(db, visit, 'Empty truck: came for a pickup that was cancelled'));
    expect(await gate((db) => G.getVisit(db, visit))).toMatchObject({ status: 'left', releaseReason: 'Empty truck: came for a pickup that was cancelled', releasedByName: 'Gate Security' });
  });
  it('a reason does not let a truck with an unfinished note leave', async () => {
    const visit = await gate((db) => G.registerVisit(db, f.a.id, truck('DRAFT 1')));
    const n = await grnDraft(visit);
    await expect(gate((db) => G.approveExit(db, visit, 'in a hurry'))).rejects.toMatchObject({ key: 'err.gateNotReady' });
    await expect(owner.query(`UPDATE gate_visits SET status = 'left', release_reason = 'in a hurry' WHERE id = $1`, [visit])).rejects.toThrow(/not ready|Only the gate/);   // not even straight in the database
    await post(n);
    await gate((db) => G.approveExit(db, visit));
  });
  it('a reason cannot be written while the truck is still inside', async () => {
    const visit = await gate((db) => G.registerVisit(db, f.a.id, truck('EMPTY 2')));
    await expect(gate((db) => db.query(`UPDATE gate_visits SET release_reason = 'early' WHERE id = $1`, [visit]))).rejects.toThrow();
    await gate((db) => G.cancelVisit(db, visit, 'test setup'));
  });
  it('a truck that has left cannot be changed, its reason included', async () => {
    const visit = await gate((db) => G.registerVisit(db, f.a.id, truck('EMPTY 3')));
    await gate((db) => G.approveExit(db, visit, 'No goods this time'));
    await expect(gate((db) => db.query(`UPDATE gate_visits SET release_reason = 'changed' WHERE id = $1`, [visit]))).rejects.toThrow(/cannot be changed/);
  });
});

describe('another company', () => {
  it('cannot pick this company\'s truck on its own goods note', async () => {
    const visit = await gate((db) => G.registerVisit(db, f.a.id, truck('SEP 1')));
    await expect(as(f.b.clientAccountant, (db) => I.saveNoteDraft(db, f.b.id, { type: 'grn', date: '2026-03-10', gateVisitId: visit, lines: [] }))).rejects.toThrow();
    await gate((db) => G.cancelVisit(db, visit, 'test setup'));
  });
});
