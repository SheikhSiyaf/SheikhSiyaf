// Logistics, step L2 (db/migrations/0150_logistics_vehicle_costs.sql): every vehicle has its own cost centre, a vehicle cost is entered once and is posted as
// an ordinary expense on that cost centre, and the fleet's expiry dates show in the calendar. The company here has ONLY the Logistics module (no HRM, CRM,
// Assets or Inventory): the cost must work like that, and nothing here links a vehicle to a fixed asset.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { app as appPool, as, owner, seed, addPeriod, type Fixture } from './helpers.js';
import { buildServer } from '../src/api/server.js';
import { hashPassword } from '../src/auth/password.js';
import * as S from '../src/books/documentsService.js';
import * as E from '../src/books/expensesService.js';
import * as L from '../src/books/logisticsService.js';
import * as Setup from '../src/books/setupService.js';
import * as C from '../src/books/compliance.js';

let f: Fixture, server: FastifyInstance;
let bank: string, supplier: string, customer: string, v1: string, v2: string, driver: string;
const staff = <T>(fn: (db: Parameters<Parameters<typeof as>[1]>[0]) => Promise<T>) => as(f.staff, fn);
const cost = (over: Partial<L.CostInput> = {}) => staff(async (db) => L.recordVehicleCost(db, f.a.id, await L.uid(db), {
  vehicleId: v1, kind: 'fuel', costDate: '2026-12-01', amount: '200.00', vatCode: 'standard', payee: 'Aramco station', paidFromAccountId: bank, ...over }));
const lines = async (costId: string) => (await owner.query(
  `SELECT a.code, l.debit::text AS debit, l.credit::text AS credit, l.cost_centre_id AS cc
   FROM logistics_vehicle_costs c JOIN documents d ON d.id = c.document_id JOIN journal_lines l ON l.entry_id = d.journal_entry_id JOIN accounts a ON a.id = l.account_id
   WHERE c.id = $1 ORDER BY a.code`, [costId])).rows as { code: string; debit: string; credit: string; cc: string | null }[];
const vehicleCc = async (id: string) => (await owner.query('SELECT cost_centre_id FROM logistics_vehicles WHERE id = $1', [id])).rows[0].cost_centre_id as string;
const emails: Record<string, string> = {};

beforeAll(async () => {
  f = await seed();
  await owner.query(`UPDATE companies SET industry = 'logistics', modules = ARRAY['Logistics'] WHERE id = $1`, [f.a.id]);   // Logistics alone
  await owner.query(`UPDATE accounts SET is_bank = true WHERE id = $1`, [f.a.cash]);
  bank = f.a.cash;
  for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability']]) {
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4)`, [f.a.id, code, name, type]);
  }
  supplier = await staff((db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Gulf Tyres Co' }));
  customer = await staff((db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Najd Steel Trading' }));
  const hash = await hashPassword('pw-123456');
  for (const [k, id] of Object.entries({ admin: f.admin, clientA: f.a.clientAccountant })) emails[k] = (await owner.query('UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING email', [hash, id])).rows[0].email;
  server = buildServer({ pool: appPool, sessionSecret: 'test-secret' });
});
afterAll(async () => { await server.close(); });

describe('each vehicle has its own cost centre', () => {
  it('saving a vehicle creates a cost centre of its own, named after it, and renaming the vehicle renames it', async () => {
    v1 = await staff(async (db) => L.saveVehicle(db, f.a.id, await L.uid(db), { plateNo: 'TRK 100', name: 'Truck 1', vehicleType: 'truck', registrationExpiry: '2026-12-20', insuranceExpiry: '2027-02-10' }));
    v2 = await staff(async (db) => L.saveVehicle(db, f.a.id, await L.uid(db), { plateNo: 'TRK 200', vehicleType: 'truck', inspectionExpiry: '2027-01-15' }));
    const other = (await owner.query(`INSERT INTO cost_centres (company_id, kind, name) VALUES ($1, 'branch', 'Other branch') RETURNING id`, [f.b.id])).rows[0].id;
    const v3 = await staff(async (db) => L.saveVehicle(db, f.a.id, await L.uid(db), { plateNo: 'TRK 300', costCentreId: other } as L.VehicleInput));
    expect(await vehicleCc(v3)).not.toBe(other);                                                // a cost centre typed into the form is ignored: the system makes the vehicle's own
    const cc1 = await vehicleCc(v1), cc2 = await vehicleCc(v2);
    expect(cc1).toBeTruthy(); expect(cc2).toBeTruthy(); expect(cc1).not.toBe(cc2);
    const row = (await owner.query('SELECT kind::text AS kind, name, status FROM cost_centres WHERE id = $1', [cc1])).rows[0];
    expect(row.kind).toBe('vehicle'); expect(row.name).toContain('TRK 100'); expect(row.status).toBe('active');
    await staff(async (db) => L.saveVehicle(db, f.a.id, await L.uid(db), { plateNo: 'TRK 101', name: 'Truck 1', vehicleType: 'truck', registrationExpiry: '2026-12-20', insuranceExpiry: '2027-02-10' }, v1));
    expect(await vehicleCc(v1)).toBe(cc1);                                                      // the same cost centre, with the new plate in its name
    expect((await owner.query('SELECT name FROM cost_centres WHERE id = $1', [cc1])).rows[0].name).toContain('TRK 101');
    await staff(async (db) => L.saveVehicle(db, f.a.id, await L.uid(db), { plateNo: 'TRK 100', name: 'Truck 1', vehicleType: 'truck', registrationExpiry: '2026-12-20', insuranceExpiry: '2027-02-10' }, v1));
  });
  it('a vehicle that already had a cost centre keeps it, and one that had none gets one the first time a cost is recorded', async () => {
    const legacy = await staff(async (db) => L.saveVehicle(db, f.a.id, await L.uid(db), { plateNo: 'OLD 1', vehicleType: 'van' }));
    await owner.query('UPDATE logistics_vehicles SET cost_centre_id = $2 WHERE id = $1', [legacy, f.a.branch1]);
    await staff(async (db) => L.saveVehicle(db, f.a.id, await L.uid(db), { plateNo: 'OLD 1', vehicleType: 'van' }, legacy));
    expect(await vehicleCc(legacy)).toBe(f.a.branch1);                                          // one the company chose is never replaced
    await owner.query('UPDATE logistics_vehicles SET cost_centre_id = NULL WHERE id = $1', [v2]);
    const id = await cost({ vehicleId: v2, kind: 'tolls', amount: '20.00' });
    const cc = await vehicleCc(v2);
    expect(cc).toBeTruthy();
    expect((await lines(id)).find((l) => l.code === '5330')!.cc).toBe(cc);
  });
  it('Setup cannot turn a vehicle cost centre into a branch or a department, or make it a parent', async () => {
    const cc = await vehicleCc(v1);
    await expect(staff((db) => Setup.saveCostCentre(db, f.a.id, { name: 'Hijack', kind: 'branch' }, cc))).rejects.toThrow(/Not found/);
    await expect(staff((db) => Setup.saveCostCentre(db, f.a.id, { name: 'Child', kind: 'branch', parentId: cc }))).rejects.toThrow(/parent/);
    expect((await staff((db) => Setup.costCentres(db, f.a.id))).find((r) => r.id === cc)!.kind).toBe('vehicle');
  });
});

describe('a vehicle cost is posted as an ordinary expense on the vehicle\'s cost centre', () => {
  it('fuel with VAT: bank pays 230.00, input VAT 30.00, fuel 200.00 on the cost centre; the cost row keeps litres and odometer', async () => {
    const id = await cost({ litres: '80', odometerKm: '123456', reference: 'RCPT-77' });
    const l = await lines(id);
    expect(l.map((x) => [x.code, x.debit, x.credit])).toEqual([['1000', '0.00', '230.00'], ['1200', '30.00', '0.00'], ['5310', '200.00', '0.00']]);
    expect(l.find((x) => x.code === '5310')!.cc).toBe(await vehicleCc(v1));
    const d = (await owner.query(
      `SELECT d.type::text AS type, d.status::text AS status, d.net_total::text AS net, d.vat_total::text AS vat, d.gross_total::text AS gross, d.payee, d.reference
       FROM logistics_vehicle_costs c JOIN documents d ON d.id = c.document_id WHERE c.id = $1`, [id])).rows[0];
    expect(d).toEqual({ type: 'expense', status: 'issued', net: '200.00', vat: '30.00', gross: '230.00', payee: 'Aramco station', reference: 'RCPT-77' });
    expect((await owner.query('SELECT kind, litres::text AS litres, odometer_km::text AS km FROM logistics_vehicle_costs WHERE id = $1', [id])).rows[0]).toEqual({ kind: 'fuel', litres: '80.00', km: '123456.0' });
  });
  it('maintenance, tolls and driver allowance go to their own accounts; an allowance with no VAT posts no VAT; a supplier can be named instead of a payee', async () => {
    const m = await cost({ kind: 'maintenance', amount: '1000.00', payee: null, supplierId: supplier });
    expect((await lines(m)).map((x) => [x.code, x.debit, x.credit])).toEqual([['1000', '0.00', '1150.00'], ['1200', '150.00', '0.00'], ['5320', '1000.00', '0.00']]);
    const t = await cost({ kind: 'tolls', amount: '35.00' });
    expect((await lines(t)).some((x) => x.code === '5330' && x.debit === '35.00')).toBe(true);
    const a = await cost({ kind: 'allowance', amount: '100.00', vatCode: 'out_of_scope' });
    expect((await lines(a)).map((x) => [x.code, x.debit, x.credit])).toEqual([['1000', '0.00', '100.00'], ['5340', '100.00', '0.00']]);
  });
  it('"other" needs an expense account of this company; any other kind ignores a chosen account', async () => {
    await expect(cost({ kind: 'other', accountId: null })).rejects.toThrow(/account/i);
    await expect(cost({ kind: 'other', accountId: f.a.sales })).rejects.toThrow(/expense account/i);
    const o = await cost({ kind: 'other', amount: '10.00', accountId: f.a.rent });
    expect((await lines(o)).some((x) => x.code === '5000' && x.debit === '10.00')).toBe(true);
    const fuel = await cost({ amount: '10.00', accountId: f.a.rent });
    expect((await lines(fuel)).some((x) => x.code === '5310')).toBe(true);
  });
  it('refuses a bad amount, date, vehicle, kind, bank account, or a missing payee, in plain words, and leaves nothing behind', async () => {
    const before = async () => ({
      costs: (await owner.query('SELECT count(*)::int AS n FROM logistics_vehicle_costs WHERE company_id = $1', [f.a.id])).rows[0].n,
      docs: (await owner.query(`SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND type = 'expense'`, [f.a.id])).rows[0].n });
    const b = await before();
    await expect(cost({ amount: '0' })).rejects.toThrow(/amount/i);
    await expect(cost({ amount: '-5.00' })).rejects.toThrow(/amount/i);
    await expect(cost({ amount: 'abc' })).rejects.toThrow(/amount/i);
    await expect(cost({ costDate: '2026-13-45' })).rejects.toThrow(/date/i);
    await expect(cost({ costDate: '' })).rejects.toThrow(/date/i);
    await expect(cost({ kind: 'nonsense' })).rejects.toThrow(/Choose/i);
    await expect(cost({ vehicleId: '00000000-0000-4000-8000-000000000000' })).rejects.toThrow(/Not found|Choose/i);
    await expect(cost({ vehicleId: undefined })).rejects.toThrow(/Choose/i);
    await expect(cost({ paidFromAccountId: f.a.sales })).rejects.toThrow(/bank or cash/i);
    await expect(cost({ payee: null, supplierId: null })).rejects.toThrow(/who was paid/i);
    await expect(cost({ litres: '-1' })).rejects.toThrow(/number/i);
    await expect(cost({ odometerKm: 'x' })).rejects.toThrow(/number/i);
    expect(await before()).toEqual(b);                                                           // every refusal rolled back completely
  });
  it('a locked month refuses the cost and leaves no expense and no cost row behind', async () => {
    await addPeriod(f.a.id, '2026-01-01', '2026-01-31', true);
    const b = (await owner.query(`SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND type = 'expense'`, [f.a.id])).rows[0].n;
    await expect(cost({ costDate: '2026-01-10' })).rejects.toThrow(/period is locked/);
    expect((await owner.query(`SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND type = 'expense'`, [f.a.id])).rows[0].n).toBe(b);
  });
  it('a cost can be tied to a job of this company, not to one of another company', async () => {
    const job = await staff(async (db) => L.saveJob(db, f.a.id, await L.uid(db), { customerId: customer, deliveryText: 'Dammam' }));
    const id = await cost({ jobId: job, amount: '50.00' });
    expect((await owner.query('SELECT job_id FROM logistics_vehicle_costs WHERE id = $1', [id])).rows[0].job_id).toBe(job);
    await owner.query(`UPDATE companies SET modules = ARRAY['Logistics'] WHERE id = $1`, [f.b.id]);
    const bCustomer = await as(f.partner, (db) => S.saveContact(db, f.b.id, { isCustomer: true, name: 'Other firm customer' }));
    const bJob = await as(f.partner, async (db) => L.saveJob(db, f.b.id, await L.uid(db), { customerId: bCustomer, deliveryText: 'Abu Dhabi' }));
    await owner.query(`UPDATE companies SET modules = '{}' WHERE id = $1`, [f.b.id]);
    await expect(cost({ jobId: bJob })).rejects.toThrow(/Choose a job/i);
  });
  it('is refused for a company without Logistics, and a vehicle of another company is not found', async () => {
    await expect(as(f.partner, async (db) => L.recordVehicleCost(db, f.b.id, await L.uid(db), { vehicleId: v1, kind: 'fuel', costDate: '2026-12-01', amount: '10', payee: 'x', paidFromAccountId: f.b.cash }))).rejects.toThrow(/does not use Logistics/);
    await owner.query(`UPDATE companies SET modules = ARRAY['Logistics'] WHERE id = $1`, [f.b.id]);
    await expect(as(f.partner, async (db) => L.recordVehicleCost(db, f.b.id, await L.uid(db), { vehicleId: v1, kind: 'fuel', costDate: '2026-12-01', amount: '10', payee: 'x', paidFromAccountId: f.b.cash }))).rejects.toThrow(/Not found|Choose/i);
    await owner.query(`UPDATE companies SET modules = '{}' WHERE id = $1`, [f.b.id]);
  });
});

describe('the list of costs', () => {
  it('shows each cost with its vehicle, kind, payee and amounts; filters by vehicle and by dates; a voided expense shows as voided', async () => {
    const all = await staff((db) => L.listVehicleCosts(db, f.a.id));
    expect(all.length).toBeGreaterThan(5);
    const fuel = all.find((r) => r.reference === 'RCPT-77')!;
    expect(fuel).toMatchObject({ plateNo: 'TRK 100', kind: 'fuel', status: 'issued', payeeName: 'Aramco station', netAmount: '200.00', vatAmount: '30.00', totalAmount: '230.00', costDate: '2026-12-01', litres: '80.00' });
    expect(all.every((r) => r.plateNo)).toBe(true);
    const only2 = await staff((db) => L.listVehicleCosts(db, f.a.id, { vehicleId: v2 }));
    expect(only2.length).toBeGreaterThan(0); expect(only2.every((r) => r.plateNo === 'TRK 200')).toBe(true);
    const none = await staff((db) => L.listVehicleCosts(db, f.a.id, { from: '2030-01-01' }));
    expect(none).toEqual([]);
    const maint = all.find((r) => r.kind === 'maintenance')!;
    expect(maint.payeeName).toBe('Gulf Tyres Co');
    await staff((db) => E.voidExpense(db, maint.documentId, '2026-12-01'));
    expect((await staff((db) => L.listVehicleCosts(db, f.a.id))).find((r) => r.id === maint.id)!.status).toBe('voided');
  });
  it('a cost row can never be changed or deleted, and must carry an expense of its own company', async () => {
    const any = (await owner.query('SELECT id FROM logistics_vehicle_costs WHERE company_id = $1 LIMIT 1', [f.a.id])).rows[0].id as string;
    await expect(owner.query(`UPDATE logistics_vehicle_costs SET notes = 'x' WHERE id = $1`, [any])).rejects.toThrow(/cannot be changed/);
    await expect(owner.query('DELETE FROM logistics_vehicle_costs WHERE id = $1', [any])).rejects.toThrow(/cannot be changed/);
    const invoice = await staff((db) => S.saveDraft(db, f.a.id, { type: 'invoice', contactId: customer, issueDate: '2026-12-01', lines: [{ description: 'x', quantity: '1', unitPrice: '1', accountId: f.a.sales, vatCode: 'standard' }] }));
    await expect(owner.query(`INSERT INTO logistics_vehicle_costs (company_id, vehicle_id, kind, cost_date, document_id) VALUES ($1, $2, 'fuel', '2026-12-01', $3)`, [f.a.id, v1, invoice])).rejects.toThrow(/expense/);
    await owner.query(`UPDATE accounts SET is_bank = true WHERE id = $1`, [f.b.cash]);
    const foreign = await as(f.partner, (db) => S.saveDraft(db, f.b.id, { type: 'expense', payee: 'X', paidFromAccountId: f.b.cash, issueDate: '2026-12-01', lines: [{ description: 'x', quantity: '1', unitPrice: '1', accountId: f.b.rent, vatCode: 'standard' }] }));
    await expect(owner.query(`INSERT INTO logistics_vehicle_costs (company_id, vehicle_id, kind, cost_date, document_id) VALUES ($1, $2, 'fuel', '2026-12-01', $3)`, [f.a.id, v1, foreign])).rejects.toThrow(/expense/);
  });
});

describe('the fleet in the calendar', () => {
  it('the pure rule: a vehicle or driver date inside the window is a deadline of its own kind, keyed by what it is, whom it is for, and the date', () => {
    const sa: C.ComplianceCompany = { country: 'SA', vatStatus: 'registered', vatRegistrationDate: null, fyEndMonth: 12, fyEndDay: 31, crExpiry: null, modules: ['Logistics'] };
    const l = C.deadlinesBetween(sa, C.defaultSettings(sa), '2026-12-01', '2026-12-31', {
      fleet: [{ id: 'v1', kind: 'registration', label: 'TRK 100', expiry: '2026-12-20' }, { id: 'v2', kind: 'insurance', label: 'TRK 200', expiry: '2027-02-01' }] });
    expect(l.filter((d) => d.kind === 'fleet_expiry')).toEqual([{ key: 'fleet:registration:v1:2026-12-20', kind: 'fleet_expiry', due: '2026-12-20', ref: 'v1', docKind: 'registration', label: 'TRK 100' }]);
    expect(C.DEADLINE_KINDS).toContain('fleet_expiry');
  });
});

describe('over the API: job titles', () => {
  const signIn = async (who: string) => String((await server.inject({ method: 'POST', url: '/api/login', payload: { email: emails[who], password: 'pw-123456' } })).headers['set-cookie']).split(';')[0]!;
  const get = (cookie: string, url: string) => server.inject({ method: 'GET', url, headers: { cookie } });
  const post = (cookie: string, url: string, payload: object) => server.inject({ method: 'POST', url, headers: { cookie }, payload });
  const giveRole = async (admin: string, body: object) => {
    const id = (await post(admin, '/api/admin/roles', body)).json().id as string;
    await post(admin, `/api/admin/companies/${f.a.id}/users/${f.a.clientAccountant}/role`, { clientRoleId: id });
  };
  const body = (over: object = {}) => ({ vehicleId: v1, kind: 'fuel', costDate: '2026-12-03', amount: '100.00', vatCode: 'standard', payee: 'Station', paidFromAccountId: bank, ...over });
  const costsUrl = () => `/api/companies/${f.a.id}/logistics/vehicle-costs`;
  const calUrl = () => `/api/companies/${f.a.id}/calendar?from=2026-12-01&to=2027-06-30`;

  it('Operations (Logistics only, amounts hidden) records a cost and sees the total of each cost, but no other figure and no combined total', async () => {
    const admin = await signIn('admin');
    await giveRole(admin, { name: 'Dispatcher', permissions: { Logistics: 'edit' }, limits: { hideAmounts: ['Logistics'] } });
    const ops = await signIn('clientA');
    const made = await post(ops, costsUrl(), body());
    expect(made.statusCode).toBe(200);                                                           // no Expenses access needed
    const list = await get(ops, costsUrl());
    expect(list.statusCode).toBe(200);
    const mine = list.json().find((x: { id: string }) => x.id === made.json().id);
    expect(mine.totalAmount).toBe('115.00');                                                     // the total of the cost just entered
    expect(list.json().every((r: { netAmount: unknown; vatAmount: unknown }) => r.netAmount === null && r.vatAmount === null)).toBe(true);
    expect(Object.keys(list.json()).every((k) => /^\d+$/.test(k))).toBe(true);                   // a plain list of costs: no summary, no combined total
    const rates = await get(ops, `/api/companies/${f.a.id}/logistics/rates`);
    expect(JSON.stringify(rates.json())).not.toMatch(/"(amount|rate|price|total)[A-Za-z]*":"[0-9]/i);   // the money in the rest of Logistics stays hidden
    expect((await get(ops, `/api/companies/${f.a.id}/expenses`)).statusCode).not.toBe(200);       // and the Expenses screens stay closed
  });
  it('a title with Logistics and Expenses edit records a cost and sees the amounts; one limited to other document types cannot', async () => {
    const admin = await signIn('admin');
    await giveRole(admin, { name: 'Fleet accountant', permissions: { Logistics: 'edit', Expenses: 'edit' } });
    const acc = await signIn('clientA');
    const r = await post(acc, costsUrl(), body());
    expect(r.statusCode).toBe(200);
    expect(r.json().id).toBeTruthy();
    const list = await get(acc, costsUrl());
    expect(list.json().find((x: { id: string }) => x.id === r.json().id).totalAmount).toBe('115.00');
    await giveRole(admin, { name: 'Invoices only', permissions: { Logistics: 'edit', Expenses: 'edit' }, limits: { docTypes: ['invoice'] } });
    const lim = await signIn('clientA');
    expect((await post(lim, costsUrl(), body())).statusCode).toBe(403);
  });
  it('a title with Expenses but no Logistics, and a view-only Logistics title, cannot record or reach what they should not', async () => {
    const admin = await signIn('admin');
    await giveRole(admin, { name: 'Expenses only', permissions: { Expenses: 'edit' } });
    const e = await signIn('clientA');
    expect((await get(e, costsUrl())).statusCode).toBe(403);
    expect((await post(e, costsUrl(), body())).statusCode).toBe(403);
    await giveRole(admin, { name: 'Fleet looker', permissions: { Logistics: 'view', Expenses: 'edit' } });
    const v = await signIn('clientA');
    expect((await get(v, costsUrl())).statusCode).toBe(200);
    expect((await post(v, costsUrl(), body())).statusCode).toBe(403);
  });
  it('the fleet dates reach people who may see Logistics, and the Administrator can hide them from a title', async () => {
    driver = await staff(async (db) => L.saveDriver(db, f.a.id, await L.uid(db), { name: 'Salem Al-Harbi', licenceNo: 'L-2001', licenceExpiry: '2027-03-01' }));
    await staff(async (db) => L.saveVehicle(db, f.a.id, await L.uid(db), { plateNo: 'SOLD 9', vehicleType: 'truck', status: 'sold', registrationExpiry: '2026-12-22' }));
    const fleetKeys = (r: { json: () => { kind: string; key: string }[] }) => r.json().filter((i) => i.kind === 'fleet_expiry').map((i) => i.key.replace(/:[0-9a-f-]{36}:/, ':id:')).sort();
    const admin = await signIn('admin');
    await giveRole(admin, { name: 'Dispatcher 2', permissions: { Logistics: 'edit' }, limits: { hideAmounts: ['Logistics'] } });
    const ops = await signIn('clientA');
    expect(fleetKeys(await get(ops, calUrl()))).toEqual(['fleet:inspection:id:2027-01-15', 'fleet:insurance:id:2027-02-10', 'fleet:licence:id:2027-03-01', 'fleet:registration:id:2026-12-20']);   // none for the sold vehicle
    await giveRole(admin, { name: 'Sales only', permissions: { Sales: 'edit' } });
    const sales = await signIn('clientA');
    expect(fleetKeys(await get(sales, calUrl()))).toEqual([]);
    await giveRole(admin, { name: 'Dispatcher hidden', permissions: { Logistics: 'edit' }, limits: { hideDeadlines: ['fleet_expiry'] } });
    const hidden = await signIn('clientA');
    expect(fleetKeys(await get(hidden, calUrl()))).toEqual([]);
  });
  it('a company without Logistics has no fleet dates in its calendar', async () => {
    await owner.query(`UPDATE companies SET modules = '{}' WHERE id = $1`, [f.a.id]);
    const rows = await staff((db) => import('../src/books/calendarService.js').then((K) => K.calendar(db, f.a.id, '2026-12-10', { from: '2026-12-01', to: '2027-06-30' })));
    expect(rows.filter((i) => i.kind === 'fleet_expiry')).toEqual([]);
    await owner.query(`UPDATE companies SET modules = ARRAY['Logistics'] WHERE id = $1`, [f.a.id]);
  });
});
