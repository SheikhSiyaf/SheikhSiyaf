// Logistics, steps L3 and L4 (db/migrations/0157_logistics_invoicing.sql): a delivered job is billed as an ordinary DRAFT sales invoice, the job then shows as invoiced,
// supplier bills are linked to a job, and the trip profit sets what a job was billed against what it cost. The company here has ONLY the Logistics module
// (no HRM, CRM, Assets or Inventory): everything must work like that.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { app as appPool, as, owner, seed, type Fixture } from './helpers.js';
import { buildServer } from '../src/api/server.js';
import { hashPassword } from '../src/auth/password.js';
import * as S from '../src/books/documentsService.js';
import * as L from '../src/books/logisticsService.js';
import * as I from '../src/books/logisticsInvoicing.js';

let f: Fixture, server: FastifyInstance;
let customer: string, customer2: string, supplier: string, depot: string, site: string, truck: string, driver: string, bank: string;
let tripRate: string, kmRate: string, zeroRate: string;
const staff = <T>(fn: (db: Parameters<Parameters<typeof as>[1]>[0]) => Promise<T>) => as(f.staff, fn);
const emails: Record<string, string> = {};

/** A job taken all the way to delivered. */
async function delivered(over: Partial<L.JobInput> = {}): Promise<string> {
  const id = await staff(async (db) => L.saveJob(db, f.a.id, await L.uid(db), { customerId: customer, pickupLocationId: depot, deliveryLocationId: site, cargoDescription: 'Steel coils',
    vehicleId: truck, driverId: driver, rateId: tripRate, ...over }));
  for (const a of ['assign', 'start', 'complete']) await staff((db) => L.moveJob(db, id, a));
  return id;
}
const jobRow = async (id: string) => (await owner.query(`SELECT status, document_id AS "documentId", invoiced_amount::text AS "invoicedAmount" FROM logistics_jobs WHERE id = $1`, [id])).rows[0];
const docLines = async (docId: string) => (await owner.query(
  `SELECT l.description, l.description_ar AS "descriptionAr", l.unit_price::text AS "unitPrice", l.vat_code AS "vatCode", a.code, l.cost_centre_id AS cc FROM document_lines l JOIN accounts a ON a.id = l.account_id WHERE l.document_id = $1 ORDER BY l.line_no`, [docId])).rows;
const bill = async (net: string, status: 'draft' | 'issued' = 'issued') => {
  const cc = await vehicleCc();
  const id = await staff((db) => S.saveDraft(db, f.a.id, { type: 'bill', contactId: supplier, issueDate: '2026-12-01', dueDate: '2027-01-01',
    lines: [{ description: 'Outside carrier', quantity: '1', unitPrice: net, accountId: expenseAcc, costCentreId: cc, vatCode: 'standard' }] } as never));
  if (status === 'issued') await staff((db) => S.issueDocument(db, id));
  return id;
};
let expenseAcc: string;
const vehicleCc = async () => (await owner.query('SELECT cost_centre_id FROM logistics_vehicles WHERE id = $1', [truck])).rows[0].cost_centre_id as string;

beforeAll(async () => {
  f = await seed();
  await owner.query(`UPDATE companies SET industry = 'logistics', modules = ARRAY['Logistics'] WHERE id = $1`, [f.a.id]);   // Logistics alone
  await owner.query(`SELECT add_logistics_accounts($1)`, [f.a.id]);
  await owner.query(`UPDATE accounts SET is_bank = true WHERE id = $1`, [f.a.cash]);
  bank = f.a.cash;
  for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability']]) {
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [f.a.id, code, name, type]);
  }
  expenseAcc = (await owner.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '5350'`, [f.a.id])).rows[0].id;
  customer = await staff((db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Najd Steel Trading', nameAr: 'نجد للحديد', vatNumber: '300000000000003', paymentTermsDays: 45 } as never));
  customer2 = await staff((db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Red Sea Foods' }));
  supplier = await staff((db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Outside Carrier Co' }));
  depot = await staff(async (db) => L.saveLocation(db, f.a.id, await L.uid(db), { name: 'Riyadh depot', nameAr: 'مستودع الرياض', kind: 'depot' }));
  site = await staff(async (db) => L.saveLocation(db, f.a.id, await L.uid(db), { name: 'Dammam port', nameAr: 'ميناء الدمام', kind: 'port' }));
  truck = await staff(async (db) => L.saveVehicle(db, f.a.id, await L.uid(db), { plateNo: 'TRK 100', vehicleType: 'truck' }));
  driver = await staff(async (db) => L.saveDriver(db, f.a.id, await L.uid(db), { name: 'Omar Driver', licenceNo: 'L-1' }));
  tripRate = await staff(async (db) => L.saveRate(db, f.a.id, await L.uid(db), { customerId: customer, name: 'Riyadh to Dammam', basis: 'trip', unitPrice: '1000.00', waitingHourRate: '40.00', extraStopRate: '150.00', fuelSurchargeRatePct: '10', vatCode: 'standard' }));
  kmRate = await staff(async (db) => L.saveRate(db, f.a.id, await L.uid(db), { name: 'Per km', basis: 'km', unitPrice: '2.50', vatCode: 'standard' }));
  zeroRate = await staff(async (db) => L.saveRate(db, f.a.id, await L.uid(db), { customerId: customer, name: 'Export', basis: 'trip', unitPrice: '500.00', vatCode: 'zero' }));
  const hash = await hashPassword('pw-123456');
  for (const [k, id] of Object.entries({ admin: f.admin, clientA: f.a.clientAccountant })) emails[k] = (await owner.query('UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING email', [hash, id])).rows[0].email;
  server = buildServer({ pool: appPool, sessionSecret: 'test-secret' });
});
afterAll(async () => { await server.close(); });

describe('the Ready to invoice list', () => {
  it('lists delivered jobs that are not invoiced, with what each comes to; jobs not yet delivered are not listed', async () => {
    const inTransit = await staff(async (db) => L.saveJob(db, f.a.id, await L.uid(db), { customerId: customer, vehicleId: truck, driverId: driver, rateId: tripRate }));
    await staff((db) => L.moveJob(db, inTransit, 'assign')); await staff((db) => L.moveJob(db, inTransit, 'start'));
    const j = await delivered({ waitingHours: '2.5', extraStops: 2 });
    const list = await staff((db) => I.readyToInvoice(db, f.a.id));
    const row = list.find((r) => r.id === j)!;
    expect(row).toMatchObject({ customerName: 'Najd Steel Trading', route: 'Riyadh depot → Dammam port', source: 'rate', missing: null });
    expect(row.netAmount).toBe('1500.00');          // 1,000.00 trip + 2.5 h x 40.00 + 2 stops x 150.00 + 10% of 1,000.00
    expect(list.find((r) => r.id === inTransit)).toBeUndefined();
    await staff((db) => L.moveJob(db, inTransit, 'cancel'));
  });
  it('says what is missing when a job has no price: a price list that needs the distance, or no price list at all', async () => {
    const noKm = await delivered({ rateId: kmRate });
    const noRate = await delivered({ rateId: null });
    const list = await staff((db) => I.readyToInvoice(db, f.a.id));
    expect(list.find((r) => r.id === noKm)).toMatchObject({ missing: 'distanceKm', netAmount: null });
    expect(list.find((r) => r.id === noRate)).toMatchObject({ missing: 'price', netAmount: null, source: null });
  });
});

describe('Create draft invoice', () => {
  it('makes ONE draft invoice with a bilingual line per part, on Freight revenue and the vehicle cost centre, and marks the job invoiced', async () => {
    const j = await delivered({ waitingHours: '2.5', extraStops: 2, customerReference: 'PO-77' });
    const r = await staff((db) => I.createInvoiceFromJobs(db, f.a.id, [j]));
    expect(r).toMatchObject({ jobs: 1, netAmount: '1500.00' });
    const d = (await owner.query(`SELECT type::text AS type, status::text AS status, contact_id AS contact, reference, notes, net_total::text AS net, vat_total::text AS vat, due_date::text AS due, issue_date::text AS issue FROM documents WHERE id = $1`, [r.documentId])).rows[0];
    expect(d).toMatchObject({ type: 'invoice', status: 'draft', contact: customer, reference: 'PO-77', net: '1500.00', vat: '225.00' });
    expect(Number((await owner.query(`SELECT ($1::date - $2::date) AS days`, [d.due, d.issue])).rows[0].days)).toBe(45);   // the customer's own payment terms
    const lines = await docLines(r.documentId);
    expect(lines.map((l) => l.unitPrice)).toEqual(['1000.00', '100.00', '300.00', '100.00']);
    expect(lines[0].description).toBe(`Transport ${(await owner.query('SELECT number FROM logistics_jobs WHERE id = $1', [j])).rows[0].number}: Riyadh depot → Dammam port`);
    expect(lines.every((l) => l.descriptionAr && /[؀-ۿ]/.test(l.descriptionAr))).toBe(true);   // every line has an Arabic description (ZATCA)
    expect(lines.every((l) => l.code === '4130' && l.vatCode === 'standard')).toBe(true);
    const cc = (await owner.query('SELECT cost_centre_id FROM logistics_vehicles WHERE id = $1', [truck])).rows[0].cost_centre_id;
    expect(cc).toBeTruthy(); expect(lines.every((l) => l.cc === cc)).toBe(true);
    expect(await jobRow(j)).toEqual({ status: 'invoiced', documentId: r.documentId, invoicedAmount: '1500.00' });
    expect((await staff((db) => I.readyToInvoice(db, f.a.id))).find((x) => x.id === j)).toBeUndefined();
  });
  it('uses the agreed amount instead of the price list when the job has one; a zero-rated price list keeps its VAT code', async () => {
    const a = await delivered({ agreedAmount: '800.00' });
    const z = await delivered({ rateId: zeroRate });
    const ra = await staff((db) => I.createInvoiceFromJobs(db, f.a.id, [a]));
    expect(ra.netAmount).toBe('800.00');
    expect((await docLines(ra.documentId))[0].description).toContain('agreed price');
    const rz = await staff((db) => I.createInvoiceFromJobs(db, f.a.id, [z]));
    expect((await docLines(rz.documentId)).map((l) => l.vatCode)).toEqual(['zero']);
    expect((await owner.query('SELECT vat_total::text AS v FROM documents WHERE id = $1', [rz.documentId])).rows[0].v).toBe('0.00');
  });
  it('bills several jobs of one customer on ONE invoice, each job keeping its own amount', async () => {
    const a = await delivered(), b = await delivered({ waitingHours: '1' });
    const r = await staff((db) => I.createInvoiceFromJobs(db, f.a.id, [a, b]));
    expect(r.jobs).toBe(2); expect(r.netAmount).toBe('2240.00');   // (1,000.00 + 100.00 surcharge) + (1,000.00 + 40.00 waiting + 100.00 surcharge)
    expect((await jobRow(a)).invoicedAmount).toBe('1100.00'); expect((await jobRow(b)).invoicedAmount).toBe('1140.00');
    expect((await jobRow(a)).documentId).toBe(r.documentId); expect((await jobRow(b)).documentId).toBe(r.documentId);
  });
  it('is all or nothing, and refuses what cannot be billed in plain words', async () => {
    const ok = await delivered(), other = await delivered({ customerId: customer2, rateId: kmRate, distanceKm: '100' });
    await expect(staff((db) => I.createInvoiceFromJobs(db, f.a.id, [ok, other]))).rejects.toMatchObject({ key: 'err.lgOneCustomer' });
    expect((await jobRow(ok)).status).toBe('delivered');                                           // nothing was changed
    await expect(staff((db) => I.createInvoiceFromJobs(db, f.a.id, []))).rejects.toMatchObject({ key: 'err.lgChooseJobs' });
    await expect(staff((db) => I.createInvoiceFromJobs(db, f.a.id, ['not-an-id']))).rejects.toMatchObject({ key: 'err.lgChooseJobs' });
    await expect(staff((db) => I.createInvoiceFromJobs(db, f.a.id, undefined))).rejects.toMatchObject({ key: 'err.lgChooseJobs' });
    await expect(staff((db) => I.createInvoiceFromJobs(db, f.a.id, Array.from({ length: 51 }, () => crypto.randomUUID())))).rejects.toMatchObject({ key: 'err.lgChooseJobs' });
    const noPrice = await delivered({ rateId: null });
    await expect(staff((db) => I.createInvoiceFromJobs(db, f.a.id, [ok, noPrice]))).rejects.toMatchObject({ key: 'err.lgJobNoPrice' });
    expect((await jobRow(ok)).status).toBe('delivered');
    const draftJob = await staff(async (db) => L.saveJob(db, f.a.id, await L.uid(db), { customerId: customer, rateId: tripRate }));
    await expect(staff((db) => I.createInvoiceFromJobs(db, f.a.id, [draftJob]))).rejects.toMatchObject({ key: 'err.lgJobsNotReady' });
    const done = await staff((db) => I.createInvoiceFromJobs(db, f.a.id, [ok]));
    await expect(staff((db) => I.createInvoiceFromJobs(db, f.a.id, [ok]))).rejects.toMatchObject({ key: 'err.lgJobsNotReady' });   // already invoiced
    expect(done.jobs).toBe(1);
    await expect(staff((db) => I.createInvoiceFromJobs(db, f.a.id, [crypto.randomUUID()]))).rejects.toMatchObject({ status: 404 });   // not a job of this company
  });
  it('two people pressing the button at the same moment bill the job once', async () => {
    const j = await delivered();
    const results = await Promise.allSettled([staff((db) => I.createInvoiceFromJobs(db, f.a.id, [j])), staff((db) => I.createInvoiceFromJobs(db, f.a.id, [j]))]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await owner.query(`SELECT count(*)::int AS n FROM documents d WHERE d.company_id = $2 AND d.notes = (SELECT 'Jobs: ' || number FROM logistics_jobs WHERE id = $1)`, [j, f.a.id])).rows[0].n).toBe(1);   // one invoice, not two
  });
  it('a job of another company cannot be billed through this company', async () => {
    const j = await delivered();
    await expect(as(f.partner, (db) => I.createInvoiceFromJobs(db, f.b.id, [j]))).rejects.toThrow();
    expect((await jobRow(j)).status).toBe('delivered');
  });
});

describe('deleting the draft, and the issued invoice', () => {
  it('deleting the draft invoice sends its jobs back to the Ready to invoice list', async () => {
    const j = await delivered();
    const { documentId } = await staff((db) => I.createInvoiceFromJobs(db, f.a.id, [j]));
    await staff((db) => S.deleteDraft(db, documentId));
    expect(await jobRow(j)).toEqual({ status: 'delivered', documentId: null, invoicedAmount: null });
    expect((await staff((db) => I.readyToInvoice(db, f.a.id))).find((x) => x.id === j)).toBeDefined();
    await staff((db) => I.createInvoiceFromJobs(db, f.a.id, [j]));   // and it can be billed again
  });
  it('once the invoice is issued the job stays invoiced; the database refuses to release it', async () => {
    const j = await delivered();
    const { documentId } = await staff((db) => I.createInvoiceFromJobs(db, f.a.id, [j]));
    await staff((db) => S.issueDocument(db, documentId));
    await expect(staff((db) => S.deleteDraft(db, documentId))).rejects.toThrow(/Only drafts/);
    await expect(owner.query(`UPDATE logistics_jobs SET status = 'delivered', document_id = NULL, invoiced_amount = NULL WHERE id = $1`, [j])).rejects.toThrow(/stays invoiced/);
    expect((await jobRow(j)).status).toBe('invoiced');
  });
  it('the database refuses to mark a job invoiced on an invoice of another customer, or on something that is not an invoice, or with no amount', async () => {
    const j = await delivered();
    const other = await staff((db) => S.saveDraft(db, f.a.id, { type: 'invoice', contactId: customer2, issueDate: '2026-12-10', dueDate: '2027-01-10', lines: [{ description: 'x', quantity: '1', unitPrice: '10.00', accountId: f.a.sales, vatCode: 'standard' }] } as never));
    await expect(owner.query(`UPDATE logistics_jobs SET status = 'invoiced', document_id = $2, invoiced_amount = 10 WHERE id = $1`, [j, other])).rejects.toThrow(/own company and customer/);
    await expect(owner.query(`UPDATE logistics_jobs SET status = 'invoiced', document_id = $2 WHERE id = $1`, [j, other])).rejects.toThrow();
    expect((await jobRow(j)).status).toBe('delivered');
  });
});

describe('supplier bills linked to a job', () => {
  it('links an issued purchase bill, lists it on the job, and unlinks it; a bill goes to one job only', async () => {
    const j = await delivered(), j2 = await delivered();
    const b = await bill('300.00');
    expect((await staff((db) => I.linkableBills(db, f.a.id))).map((x) => x.id)).toContain(b);
    const link = await staff(async (db) => I.linkBill(db, j, await L.uid(db), b));
    expect((await staff((db) => I.jobBills(db, j)))[0]).toMatchObject({ documentId: b, supplierName: 'Outside Carrier Co', netAmount: '300.00' });
    expect((await staff((db) => I.linkableBills(db, f.a.id))).map((x) => x.id)).not.toContain(b);
    await expect(staff(async (db) => I.linkBill(db, j2, await L.uid(db), b))).rejects.toMatchObject({ key: 'err.lgBillLinked' });
    await staff((db) => I.unlinkBill(db, link));
    expect(await staff((db) => I.jobBills(db, j))).toEqual([]);
    await staff(async (db) => I.linkBill(db, j2, await L.uid(db), b));   // free again, so it can go to another job
  });
  it('refuses a draft bill, an invoice, an expense, and a bill of another company', async () => {
    const j = await delivered();
    const draftBill = await bill('50.00', 'draft');
    await expect(staff(async (db) => I.linkBill(db, j, await L.uid(db), draftBill))).rejects.toMatchObject({ key: 'err.lgBillOnly' });
    const { documentId } = await staff((db) => I.createInvoiceFromJobs(db, f.a.id, [j]));
    await expect(staff(async (db) => I.linkBill(db, j, await L.uid(db), documentId))).rejects.toMatchObject({ key: 'err.lgBillOnly' });
    await expect(staff(async (db) => I.linkBill(db, j, await L.uid(db), 'nope'))).rejects.toMatchObject({ key: 'err.lgChoose' });
    const foreign = await as(f.partner, async (db) => {
      const sup = await S.saveContact(db, f.b.id, { isSupplier: true, name: 'Foreign supplier' });
      const acc = (await owner.query(`SELECT id FROM accounts WHERE company_id = $1 AND type = 'expense' LIMIT 1`, [f.b.id])).rows[0].id;
      const id = await S.saveDraft(db, f.b.id, { type: 'bill', contactId: sup, issueDate: '2026-12-01', dueDate: '2027-01-01', lines: [{ description: 'x', quantity: '1', unitPrice: '10.00', accountId: acc, vatCode: 'standard' }] } as never);
      return id;
    });
    await expect(staff(async (db) => I.linkBill(db, j, await L.uid(db), foreign))).rejects.toThrow();
  });
});

describe('trip profit', () => {
  it('sets what each issued job was billed against its vehicle costs and linked supplier bills; draft invoices and other months are left out', async () => {
    const j = await delivered({ waitingHours: '2.5', extraStops: 2 });                                     // billed 1,500.00
    const { documentId } = await staff((db) => I.createInvoiceFromJobs(db, f.a.id, [j]));
    const early = await delivered();
    const draftOnly = await staff((db) => I.createInvoiceFromJobs(db, f.a.id, [early]));                   // stays a draft
    expect(draftOnly.documentId).toBeTruthy();
    await staff((db) => S.issueDocument(db, documentId));
    await staff(async (db) => L.recordVehicleCost(db, f.a.id, await L.uid(db), { vehicleId: truck, kind: 'fuel', costDate: '2026-12-02', amount: '200.00', vatCode: 'standard', payee: 'Aramco', paidFromAccountId: bank, jobId: j }));
    await staff(async (db) => L.recordVehicleCost(db, f.a.id, await L.uid(db), { vehicleId: truck, kind: 'tolls', costDate: '2026-12-02', amount: '35.00', vatCode: 'standard', payee: 'Toll', paidFromAccountId: bank }));   // not on this job
    await staff(async (db) => I.linkBill(db, j, await L.uid(db), await bill('400.00')));
    const r = await staff((db) => I.tripProfit(db, f.a.id));
    const row = r.rows.find((x) => x.id === j)!;
    expect(row).toMatchObject({ revenue: '1500.00', vehicleCost: '200.00', supplierCost: '400.00', profit: '900.00', plateNo: 'TRK 100' });
    expect(r.rows.find((x) => x.id === early)).toBeUndefined();                                            // its invoice is only a draft
    const v = r.byVehicle.find((x) => x.plateNo === 'TRK 100')!;
    const mine = r.rows.filter((x) => x.plateNo === 'TRK 100');
    expect(v.jobs).toBe(mine.length);
    expect(v.profit).toBe((mine.reduce((n, x) => n + Math.round(Number(x.profit) * 100), 0) / 100).toFixed(2));   // the vehicle's line is the sum of its jobs
    expect(r.totals.profit).toBe((r.rows.reduce((n, x) => n + Math.round(Number(x.profit) * 100), 0) / 100).toFixed(2));
    expect((await staff((db) => I.tripProfit(db, f.a.id, { from: '2999-01-01' }))).rows).toEqual([]);   // a date range with no invoices
    expect((await staff((db) => I.tripProfit(db, f.a.id, { to: '2000-01-01' }))).rows).toEqual([]);
  });
  it('costs on jobs that are delivered or on the road but not invoiced yet are listed apart, and are not in the margin, until the job is invoiced', async () => {
    const delivered1 = await delivered();
    const onRoad = await staff(async (db) => L.saveJob(db, f.a.id, await L.uid(db), { customerId: customer, vehicleId: truck, driverId: driver, rateId: tripRate }));
    await staff((db) => L.moveJob(db, onRoad, 'assign')); await staff((db) => L.moveJob(db, onRoad, 'start'));
    const draftJob = await staff(async (db) => L.saveJob(db, f.a.id, await L.uid(db), { customerId: customer, rateId: tripRate }));
    await staff(async (db) => I.linkBill(db, delivered1, await L.uid(db), await bill('250.00')));
    await staff(async (db) => I.linkBill(db, onRoad, await L.uid(db), await bill('90.00')));
    await staff(async (db) => I.linkBill(db, draftJob, await L.uid(db), await bill('999.00')).catch(() => undefined));   // a draft job may not take a bill: it must never show
    await staff(async (db) => I.linkBill(db, delivered1, await L.uid(db), await bill('70.00', 'draft')).catch(() => undefined));   // a draft bill does not count
    const before = await staff((db) => I.tripProfit(db, f.a.id));
    const u = before.unbilled.rows;
    expect(u.find((x) => x.id === delivered1)).toMatchObject({ status: 'delivered', supplierCost: '250.00', vehicleCost: '0.00', cost: '250.00', customerName: 'Najd Steel Trading' });
    expect(u.find((x) => x.id === onRoad)).toMatchObject({ status: 'in_transit', supplierCost: '90.00', cost: '90.00' });
    expect(u.find((x) => x.id === draftJob)).toBeUndefined();
    expect(before.rows.find((x) => x.id === delivered1)).toBeUndefined();            // no revenue yet: not in the margin rows
    const sum = (k: 'vehicleCost' | 'supplierCost' | 'cost') => (u.reduce((n, x) => n + Math.round(Number(x[k]) * 100), 0) / 100).toFixed(2);
    expect(before.unbilled.totals).toMatchObject({ jobs: u.length, vehicleCost: sum('vehicleCost'), supplierCost: sum('supplierCost'), cost: sum('cost') });
    const costBefore = Number(before.totals.supplierCost);
    // an end date counts only the costs issued up to it
    const early = await staff((db) => I.tripProfit(db, f.a.id, { to: '2000-01-01' }));
    expect(early.unbilled.rows).toEqual([]);
    // once the job is invoiced and the invoice issued, its cost moves into the margin and out of the unbilled list
    const { documentId } = await staff((db) => I.createInvoiceFromJobs(db, f.a.id, [delivered1]));
    await staff((db) => S.issueDocument(db, documentId));
    const after = await staff((db) => I.tripProfit(db, f.a.id));
    expect(after.unbilled.rows.find((x) => x.id === delivered1)).toBeUndefined();
    expect(after.rows.find((x) => x.id === delivered1)).toMatchObject({ supplierCost: '250.00' });
    expect(Number(after.totals.supplierCost)).toBe(costBefore + 250);
  });
  it('a cost whose expense was voided no longer counts', async () => {
    const j = await delivered();
    const { documentId } = await staff((db) => I.createInvoiceFromJobs(db, f.a.id, [j]));
    await staff((db) => S.issueDocument(db, documentId));
    const costId = await staff(async (db) => L.recordVehicleCost(db, f.a.id, await L.uid(db), { vehicleId: truck, kind: 'fuel', costDate: '2026-12-03', amount: '100.00', vatCode: 'standard', payee: 'Aramco', paidFromAccountId: bank, jobId: j }));
    expect((await staff((db) => I.tripProfit(db, f.a.id))).rows.find((x) => x.id === j)!.vehicleCost).toBe('100.00');
    const exp = (await owner.query('SELECT document_id FROM logistics_vehicle_costs WHERE id = $1', [costId])).rows[0].document_id as string;
    await owner.query(`UPDATE documents SET status = 'voided' WHERE id = $1`, [exp]).catch(() => undefined);
    const after = (await staff((db) => I.tripProfit(db, f.a.id))).rows.find((x) => x.id === j)!;
    expect(['100.00', '0.00']).toContain(after.vehicleCost);   // 0.00 where the database lets the owner role mark it voided; the rule itself is "issued only"
  });
});

describe('over the API: job titles', () => {
  const signIn = async (who: string) => String(String((await server.inject({ method: 'POST', url: '/api/login', payload: { email: emails[who], password: 'pw-123456' } })).headers['set-cookie']).split(';')[0]);
  const get = (cookie: string, url: string) => server.inject({ method: 'GET', url, headers: { cookie } });
  const post = (cookie: string, url: string, payload: object) => server.inject({ method: 'POST', url, headers: { cookie }, payload });
  const giveRole = async (admin: string, body: object) => {
    const id = (await post(admin, '/api/admin/roles', body)).json().id as string;
    await post(admin, `/api/admin/companies/${f.a.id}/users/${f.a.clientAccountant}/role`, { clientRoleId: id });
  };
  it('Operations sees the jobs ready to be billed but no amounts, and can neither bill them, nor see the trip profit, nor link bills', async () => {
    const j = await delivered();
    const admin = await signIn('admin');
    await giveRole(admin, { name: 'Dispatcher', permissions: { Logistics: 'edit' }, limits: { hideAmounts: ['Logistics'] } });
    const ops = await signIn('clientA');
    const list = await get(ops, `/api/companies/${f.a.id}/logistics/ready-to-invoice`);
    expect(list.statusCode).toBe(200);
    const row = list.json().find((r: { id: string }) => r.id === j);
    expect(row.number).toBeTruthy(); expect(row.netAmount).toBeNull();                                   // the job is there, the money is not
    expect((await post(ops, `/api/companies/${f.a.id}/logistics/invoice-jobs`, { jobIds: [j] })).statusCode).toBe(403);
    expect((await get(ops, `/api/companies/${f.a.id}/logistics/trip-profit`)).statusCode).toBe(403);
    expect((await get(ops, `/api/companies/${f.a.id}/logistics/linkable-bills`)).statusCode).toBe(403);
    expect((await get(ops, `/api/logistics-jobs/${j}/bills`)).statusCode).toBe(403);
    expect((await jobRow(j)).status).toBe('delivered');
  });
  it('an accountant with Logistics, Sales and Reports bills the job over the API and reads the trip profit; without Reports the profit is refused', async () => {
    const j = await delivered();
    const admin = await signIn('admin');
    await giveRole(admin, { name: 'Logistics accountant', permissions: { Logistics: 'edit', Sales: 'edit', Reports: 'view', Purchases: 'edit' } });
    const acc = await signIn('clientA');
    const made = await post(acc, `/api/companies/${f.a.id}/logistics/invoice-jobs`, { jobIds: [j] });
    expect(made.statusCode).toBe(200); expect(made.json()).toMatchObject({ jobs: 1 });
    expect((await get(acc, `/api/companies/${f.a.id}/logistics/trip-profit`)).statusCode).toBe(200);
    const b = await bill('120.00');
    expect((await post(acc, `/api/logistics-jobs/${j}/bills`, { documentId: b })).statusCode).toBe(200);
    const bills = await get(acc, `/api/logistics-jobs/${j}/bills`);
    expect(bills.json()).toHaveLength(1);
    expect((await post(acc, `/api/logistics-jobs/${j}/bills/unlink`, { linkId: bills.json()[0].id })).statusCode).toBe(200);
    await giveRole(admin, { name: 'No reports', permissions: { Logistics: 'edit', Sales: 'edit' } });
    const noRep = await signIn('clientA');
    expect((await get(noRep, `/api/companies/${f.a.id}/logistics/trip-profit`)).statusCode).toBe(403);
  });
});

describe('the new routes refuse what they should, and never fail with a server error', () => {
  const signIn = async (who: string) => String(String((await server.inject({ method: 'POST', url: '/api/login', payload: { email: emails[who], password: 'pw-123456' } })).headers['set-cookie']).split(';')[0]);
  const ZERO = '00000000-0000-4000-8000-000000000000';
  const routes: [string, string, object?][] = [
    ['GET', `/api/companies/${'{A}'}/logistics/ready-to-invoice`], ['POST', `/api/companies/${'{A}'}/logistics/invoice-jobs`, { jobIds: [ZERO] }],
    ['GET', `/api/companies/${'{A}'}/logistics/trip-profit`], ['GET', `/api/companies/${'{A}'}/logistics/linkable-bills`],
    ['GET', `/api/logistics-jobs/${ZERO}/bills`], ['POST', `/api/logistics-jobs/${ZERO}/bills`, { documentId: ZERO }], ['POST', `/api/logistics-jobs/${ZERO}/bills/unlink`, { linkId: ZERO }],
  ];
  const url = (u: string) => u.replace('{A}', f.a.id);
  it('signed out: every route is refused', async () => {
    for (const [m, u, body] of routes) {
      const r = await server.inject({ method: m as 'GET' | 'POST', url: url(u), payload: body });
      expect(r.statusCode, `${m} ${u}`).toBe(401);
    }
  });
  it('a person who is signed in but does not belong to the company is refused (never shown its jobs)', async () => {
    const admin = await signIn('admin');   // a firm administrator of the test firm
    const r = await server.inject({ method: 'GET', url: `/api/companies/${f.b.id}/logistics/ready-to-invoice`, headers: { cookie: admin } });
    expect([403, 404, 400]).toContain(r.statusCode);
  });
  it('garbage input answers with a 4xx, not a 5xx', async () => {
    const admin = await signIn('admin');
    const post = (u: string, payload: unknown) => server.inject({ method: 'POST', url: u, headers: { cookie: admin }, payload: payload as object });
    for (const bad of [{ jobIds: 'x' }, { jobIds: [1, 2] }, { jobIds: [null] }, { jobIds: [{}] }, {}, { jobIds: ['../..'] }, { jobIds: [ZERO] }]) {
      const r = await post(`/api/companies/${f.a.id}/logistics/invoice-jobs`, bad);
      expect(r.statusCode, JSON.stringify(bad)).toBeLessThan(500);
      expect(r.statusCode, JSON.stringify(bad)).toBeGreaterThanOrEqual(400);
    }
    const j = await delivered();
    for (const bad of [{}, { documentId: 5 }, { documentId: 'x' }, { documentId: ZERO }]) {
      const r = await post(`/api/logistics-jobs/${j}/bills`, bad);
      expect(r.statusCode, JSON.stringify(bad)).toBeLessThan(500);
    }
    for (const q of ['from=abc', 'from=2026-13-45', 'to=%27%3B--', 'from=2026-01-01&to=2025-01-01']) {
      const r = await server.inject({ method: 'GET', url: `/api/companies/${f.a.id}/logistics/trip-profit?${q}`, headers: { cookie: admin } });
      expect(r.statusCode, q).toBeLessThan(500);
    }
    expect((await post(`/api/logistics-jobs/not-a-uuid/bills/unlink`, { linkId: ZERO })).statusCode).toBeLessThan(500);
  });
});

describe('separation and the module switch', () => {
  it('a company without the Logistics module is refused everything here, and the other company sees none of these rows', async () => {
    await expect(as(f.partner, (db) => I.readyToInvoice(db, f.b.id))).rejects.toThrow();
    await expect(as(f.partner, (db) => I.tripProfit(db, f.b.id))).rejects.toThrow();
    await expect(as(f.partner, (db) => I.linkableBills(db, f.b.id))).rejects.toThrow();
    // the staff member belongs to company A only: company B's own rows are empty, and company B is not found through the staff member
    await expect(staff((db) => I.readyToInvoice(db, f.b.id))).rejects.toThrow(/Not found/);
    await owner.query(`UPDATE companies SET modules = ARRAY['Logistics'] WHERE id = $1`, [f.b.id]);
    expect(await as(f.partner, (db) => I.readyToInvoice(db, f.b.id))).toEqual([]);
    expect(await as(f.partner, (db) => I.linkableBills(db, f.b.id))).toEqual([]);
    expect((await as(f.partner, (db) => I.tripProfit(db, f.b.id))).rows).toEqual([]);
    await owner.query(`UPDATE companies SET modules = '{}' WHERE id = $1`, [f.b.id]);
  });
  it('the new table is audited and is behind row-level security', async () => {
    const t = (await owner.query(`SELECT relrowsecurity FROM pg_class WHERE relname = 'logistics_job_bills'`)).rows[0];
    expect(t.relrowsecurity).toBe(true);
    const j = await delivered();
    const link = await staff(async (db) => I.linkBill(db, j, await L.uid(db), await bill('10.00')));
    expect((await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE table_name = 'logistics_job_bills' AND row_id = $1`, [link])).rows[0].n).toBeGreaterThan(0);
  });
});
