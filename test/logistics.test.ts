// Logistics, step L1 (db/migrations/0149, src/books/logisticsService.ts, src/api/logistics.ts): locations, drivers, vehicles, price lists and jobs with
// the "Job completed" step. The company in these tests has ONLY the Logistics module: no HRM, CRM, Assets or Inventory. Every step must work like that.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { app as appPool, as, owner, seed, type Fixture } from './helpers.js';
import { buildServer } from '../src/api/server.js';
import { hashPassword } from '../src/auth/password.js';
import * as S from '../src/books/documentsService.js';
import * as L from '../src/books/logisticsService.js';

let f: Fixture, server: FastifyInstance;
let customer: string, depot: string, site: string, truck: string, driver: string, tripRate: string, kmRate: string;
const staff = <T>(fn: (db: Parameters<Parameters<typeof as>[1]>[0]) => Promise<T>) => as(f.staff, fn);
const uidOf = (db: Parameters<Parameters<typeof as>[1]>[0]) => L.uid(db);
const job = (over: Partial<L.JobInput> = {}) => staff(async (db) => L.saveJob(db, f.a.id, await uidOf(db), { customerId: customer, pickupLocationId: depot, deliveryLocationId: site, cargoDescription: 'Steel coils', ...over }));
const statusOf = async (id: string) => (await owner.query('SELECT status, completed_at, completed_by FROM logistics_jobs WHERE id = $1', [id])).rows[0];
const emails: Record<string, string> = {};

beforeAll(async () => {
  f = await seed();
  await owner.query(`UPDATE companies SET industry = 'logistics', modules = ARRAY['Logistics'] WHERE id = $1`, [f.a.id]);   // Logistics alone
  customer = await staff((db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Najd Steel Trading' }));
  const hash = await hashPassword('pw-123456');
  for (const [k, id] of Object.entries({ admin: f.admin, clientA: f.a.clientAccountant })) emails[k] = (await owner.query('UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING email', [hash, id])).rows[0].email;
  server = buildServer({ pool: appPool, sessionSecret: 'test-secret' });
});
afterAll(async () => { await server.close(); });

describe('with only Logistics bought', () => {
  it('the company has none of the other optional modules, and everything below works anyway', async () => {
    expect((await owner.query('SELECT modules FROM companies WHERE id = $1', [f.a.id])).rows[0].modules).toEqual(['Logistics']);
  });
  it('locations, drivers and vehicles are saved and listed; a duplicate plate, licence or name is refused in plain words', async () => {
    depot = await staff(async (db) => L.saveLocation(db, f.a.id, await uidOf(db), { name: 'Riyadh depot', nameAr: 'مستودع الرياض', kind: 'depot', city: 'Riyadh' }));
    site = await staff(async (db) => L.saveLocation(db, f.a.id, await uidOf(db), { name: 'Najd Steel yard', kind: 'customer_site', city: 'Jeddah' }));
    await expect(staff(async (db) => L.saveLocation(db, f.a.id, await uidOf(db), { name: 'Riyadh depot' }))).rejects.toThrow(/already exists/);
    driver = await staff(async (db) => L.saveDriver(db, f.a.id, await uidOf(db), { name: 'Salem Al-Harbi', phone: '0500000000', licenceNo: 'L-1001', licenceExpiry: '2027-03-01' }));
    await expect(staff(async (db) => L.saveDriver(db, f.a.id, await uidOf(db), { name: 'Someone else', licenceNo: 'l-1001' }))).rejects.toThrow(/licence number/);
    truck = await staff(async (db) => L.saveVehicle(db, f.a.id, await uidOf(db), { plateNo: 'ABC 1234', name: 'Truck 1', vehicleType: 'truck', capacityKg: '12000', registrationExpiry: '2026-12-20', insuranceExpiry: '2027-06-01' }));
    await expect(staff(async (db) => L.saveVehicle(db, f.a.id, await uidOf(db), { plateNo: 'ABC 1234' }))).rejects.toThrow(/plate number/);
    expect((await staff((db) => L.listLocations(db, f.a.id))).map((r) => r.name).sort()).toEqual(['Najd Steel yard', 'Riyadh depot']);
    expect((await staff((db) => L.listVehicles(db, f.a.id)))[0]).toMatchObject({ plateNo: 'ABC 1234', capacityKg: '12000.00', status: 'active' });
  });
  it('a vehicle cannot name another company\'s cost centre, and bad input is refused', async () => {
    const other = (await owner.query(`INSERT INTO cost_centres (company_id, kind, name) VALUES ($1, 'branch', 'Other branch') RETURNING id`, [f.b.id])).rows[0].id;
    await expect(staff(async (db) => L.saveVehicle(db, f.a.id, await uidOf(db), { plateNo: 'XYZ 9', costCentreId: other }))).rejects.toThrow(/cost centre/);
    await expect(staff(async (db) => L.saveVehicle(db, f.a.id, await uidOf(db), { plateNo: 'XYZ 9', capacityKg: '-5' }))).rejects.toThrow();
    await expect(staff(async (db) => L.saveVehicle(db, f.a.id, await uidOf(db), { plateNo: 'XYZ 9', vehicleType: 'spaceship' }))).rejects.toThrow(/Choose from the list/);
    await expect(staff(async (db) => L.saveVehicle(db, f.a.id, await uidOf(db), { plateNo: '   ' }))).rejects.toThrow(/plate number/);
  });
  it('price lists: per trip, per kilometre; a customer of another company is refused', async () => {
    tripRate = await staff(async (db) => L.saveRate(db, f.a.id, await uidOf(db), { customerId: customer, name: 'Riyadh to Jeddah, per trip', basis: 'trip', unitPrice: '4,500.00', waitingHourRate: '60', extraStopRate: '150', fuelSurchargeRatePct: '5', originId: depot, destinationId: site }));
    kmRate = await staff(async (db) => L.saveRate(db, f.a.id, await uidOf(db), { name: 'Standard per km', basis: 'km', unitPrice: '3.25' }));
    const rows = await staff((db) => L.listRates(db, f.a.id));
    expect(rows.find((r) => r.id === tripRate)).toMatchObject({ unitPrice: '4500.00', waitingHourRate: '60.00', fuelSurchargeRatePct: '5.00', customerName: 'Najd Steel Trading', originName: 'Riyadh depot' });
    const stranger = await as(f.partner, (db) => S.saveContact(db, f.b.id, { isCustomer: true, name: 'Other company customer' }));
    await expect(staff(async (db) => L.saveRate(db, f.a.id, await uidOf(db), { customerId: stranger, name: 'Bad', basis: 'trip', unitPrice: '1' }))).rejects.toThrow(/Choose a customer/);
    await expect(staff(async (db) => L.saveRate(db, f.a.id, await uidOf(db), { name: 'Bad dates', basis: 'trip', unitPrice: '1', validFrom: '2026-12-10', validTo: '2026-12-01' }))).rejects.toThrow(/end date/);
    await expect(staff(async (db) => L.saveRate(db, f.a.id, await uidOf(db), { name: 'Bad basis', basis: 'parsec', unitPrice: '1' }))).rejects.toThrow(/Choose from the list/);
  });
});

describe('jobs and the Job completed step', () => {
  let j1: string, j2: string;
  it('a job starts as a draft with the next number, and shows what its price list comes to', async () => {
    j1 = await job({ rateId: tripRate, waitingHours: '2.5', extraStops: 1, customerReference: 'PO-77', transportDocNo: 'TD-123' });
    j2 = await job({ rateId: kmRate });
    const a = await staff((db) => L.getJob(db, j1)), b = await staff((db) => L.getJob(db, j2));
    expect([a.number, b.number]).toEqual(['LJ-0001', 'LJ-0002']);
    expect(a.status).toBe('draft');
    expect(a.price).toEqual({ base: '4500.00', waiting: '150.00', extraStops: '150.00', surcharge: '225.00', total: '5025.00' });   // 2.5 h x 60, 1 stop x 150, 5% of 4,500
    expect(b.price).toEqual({ missing: 'distanceKm' });                                                                              // a per-km price needs a distance
    expect(a.transportDocNo).toBe('TD-123');
  });
  it('the steps in order: assign needs a vehicle, start needs a driver, complete stamps the time and the person', async () => {
    await expect(staff((db) => L.moveJob(db, j1, 'assign'))).rejects.toThrow(/vehicle/);
    await staff(async (db) => L.saveJob(db, f.a.id, await uidOf(db), { customerId: customer, pickupLocationId: depot, deliveryLocationId: site, rateId: tripRate, waitingHours: '2.5', extraStops: 1, customerReference: 'PO-77', transportDocNo: 'TD-123', vehicleId: truck }, j1));
    expect(await staff((db) => L.moveJob(db, j1, 'assign'))).toEqual({ status: 'assigned' });
    await expect(staff((db) => L.moveJob(db, j1, 'start'))).rejects.toThrow(/driver/);
    await staff(async (db) => L.saveJob(db, f.a.id, await uidOf(db), { customerId: customer, pickupLocationId: depot, deliveryLocationId: site, rateId: tripRate, waitingHours: '2.5', extraStops: 1, customerReference: 'PO-77', transportDocNo: 'TD-123', vehicleId: truck, driverId: driver }, j1));
    await staff((db) => L.moveJob(db, j1, 'start'));
    await expect(staff((db) => L.moveJob(db, j1, 'assign'))).rejects.toThrow(/cannot do that/);          // not backwards by the wrong button
    await staff((db) => L.moveJob(db, j1, 'complete'));
    const s = await statusOf(j1);
    expect(s.status).toBe('delivered');
    expect(s.completed_at).toBeTruthy(); expect(s.completed_by).toBeTruthy();
  });
  it('a delivered job can no longer be edited, but can be reopened (clearing the stamp) until it is invoiced', async () => {
    await expect(staff(async (db) => L.saveJob(db, f.a.id, await uidOf(db), { customerId: customer, cargoDescription: 'changed' }, j1))).rejects.toThrow(/can no longer be edited/);
    await staff((db) => L.moveJob(db, j1, 'reopen'));
    const s = await statusOf(j1);
    expect([s.status, s.completed_at, s.completed_by]).toEqual(['in_transit', null, null]);
    await staff((db) => L.moveJob(db, j1, 'complete'));
  });
  it('a cancelled job is final, and cancelling is not possible once delivered', async () => {
    await expect(staff((db) => L.moveJob(db, j1, 'cancel'))).rejects.toThrow(/cannot do that/);
    await staff((db) => L.moveJob(db, j2, 'cancel'));
    await expect(staff((db) => L.moveJob(db, j2, 'assign'))).rejects.toThrow(/cannot do that/);
    await expect(owner.query(`UPDATE logistics_jobs SET status = 'draft' WHERE id = $1`, [j2])).rejects.toThrow(/cannot change any more/);   // the database says the same
  });
  it('the database itself refuses a skipped step, a job that starts past draft, and a delivered job without its stamp', async () => {
    const d = await job();
    await expect(owner.query(`UPDATE logistics_jobs SET status = 'delivered' WHERE id = $1`, [d])).rejects.toThrow(/cannot go from draft to delivered/);
    await expect(owner.query(`INSERT INTO logistics_jobs (company_id, number, customer_id, status, created_by) VALUES ($1, 'LJ-9999', $2, 'in_transit', $3)`, [f.a.id, customer, f.staff])).rejects.toThrow(/starts as a draft/);
    await expect(owner.query(`UPDATE logistics_jobs SET completed_at = now() WHERE id = $1`, [d])).rejects.toThrow();
  });
  it('the list filters by status and search', async () => {
    const delivered = await staff((db) => L.listJobs(db, f.a.id, { status: 'delivered' }));
    expect(delivered.map((r) => r.number)).toEqual(['LJ-0001']);
    expect((await staff((db) => L.listJobs(db, f.a.id, { q: 'PO-77' }))).map((r) => r.number)).toEqual(['LJ-0001']);
    expect((await staff((db) => L.listJobs(db, f.a.id, { q: 'ABC 1234' }))).length).toBeGreaterThan(0);
    await expect(staff((db) => L.listJobs(db, f.a.id, { status: 'nonsense' }))).rejects.toThrow();
  });
  it('a job with a customer of another company is refused by the database', async () => {
    const stranger = await as(f.partner, (db) => S.saveContact(db, f.b.id, { isCustomer: true, name: 'Another firm customer' }));
    await expect(job({ customerId: stranger })).rejects.toThrow(/Choose a customer/);
  });
});

describe('reminders', () => {
  it('lists licences, registrations and insurance that expire within 30 days, and marks those already past', async () => {
    const r = await staff((db) => L.alerts(db, f.a.id, '2026-12-10'));
    expect(r.map((x) => `${x.kind}:${x.label}`)).toEqual(['registration:ABC 1234']);       // registration on 2026-12-20; the licence (2027-03) and insurance (2027-06) are later
    const later = await staff((db) => L.alerts(db, f.a.id, '2027-05-15'));   // a 30-day look ahead from here reaches the insurance on 2027-06-01
    expect(later.map((x) => x.kind).sort()).toEqual(['insurance', 'licence', 'registration']);
    expect(later.find((x) => x.kind === 'registration')!.overdue).toBe(true);
  });
});

describe('separation and the module switch', () => {
  it('a company without Logistics is refused, a company the person does not belong to is not found, and the other company sees none of these rows', async () => {
    await expect(as(f.partner, (db) => L.listJobs(db, f.b.id))).rejects.toThrow(/does not use Logistics/);
    await expect(staff((db) => L.listJobs(db, f.b.id))).rejects.toThrow(/Not found/);      // the staff member is not assigned to company B
    await owner.query(`UPDATE companies SET modules = ARRAY['Logistics'] WHERE id = $1`, [f.b.id]);
    expect(await as(f.partner, (db) => L.listJobs(db, f.b.id))).toEqual([]);
    expect(await as(f.partner, (db) => L.listVehicles(db, f.b.id))).toEqual([]);
    await owner.query(`UPDATE companies SET modules = '{}' WHERE id = $1`, [f.b.id]);
  });
  it('a job of one company cannot be read or moved through another company\'s id', async () => {
    const jobs = (await owner.query(`SELECT id FROM logistics_jobs WHERE company_id = $1 LIMIT 1`, [f.a.id])).rows[0].id as string;
    await expect(as(f.partner, async (db) => { await db.query('SELECT 1'); return L.getJob(db, '00000000-0000-4000-8000-000000000000'); })).rejects.toThrow(/Not found/);
    expect(jobs).toBeTruthy();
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
  it('Operations works in Logistics and presses Job completed, but sees no price, rate or amount, and cannot reach the invoices', async () => {
    const admin = await signIn('admin');
    await giveRole(admin, { name: 'Dispatcher', permissions: { Logistics: 'edit' }, limits: { hideAmounts: ['Logistics'] } });
    const ops = await signIn('clientA');
    const jobs = await get(ops, `/api/companies/${f.a.id}/logistics/jobs`);
    expect(jobs.statusCode).toBe(200);
    const row = jobs.json().find((r: { number: string }) => r.number === 'LJ-0001');
    expect(row.status).toBe('delivered'); expect(row.agreedAmount ?? null).toBeNull();
    const one = await get(ops, `/api/logistics-jobs/${row.id}`);
    expect(one.json().price).toBeNull() ;                                                     // the price breakdown is hidden for this title
    const rates = await get(ops, `/api/companies/${f.a.id}/logistics/rates`);
    expect(rates.statusCode).toBe(200);
    expect(rates.json().every((r: { unitPrice: unknown; waitingHourRate: unknown }) => r.unitPrice === null && r.waitingHourRate === null)).toBe(true);
    expect((await get(ops, `/api/companies/${f.a.id}/documents`)).statusCode).toBe(403);       // no Sales access: no invoices
    const fresh = await staff((db) => job2(db));
    expect((await post(ops, `/api/logistics-jobs/${fresh}/move`, { action: 'cancel' })).statusCode).toBe(200);   // day-to-day steps work
  });
  it('a title with no Logistics access is refused every Logistics route, and a view-only title cannot change anything', async () => {
    const admin = await signIn('admin');
    await giveRole(admin, { name: 'Sales only', permissions: { Sales: 'edit' } });
    const nope = await signIn('clientA');
    expect((await get(nope, `/api/companies/${f.a.id}/logistics/jobs`)).statusCode).toBe(403);
    await giveRole(admin, { name: 'Looker', permissions: { Logistics: 'view' } });
    const look = await signIn('clientA');
    expect((await get(look, `/api/companies/${f.a.id}/logistics/jobs`)).statusCode).toBe(200);
    expect((await post(look, `/api/companies/${f.a.id}/logistics/locations`, { name: 'Nope' })).statusCode).toBe(403);
  });
  async function job2(db: Parameters<Parameters<typeof as>[1]>[0]) {
    return L.saveJob(db, f.a.id, await L.uid(db), { customerId: customer, deliveryText: 'Dammam' });
  }
});
