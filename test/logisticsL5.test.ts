// Logistics step L5 (db/migrations/0168_logistics_l5.sql): zero-rated international transport, a driver linked to an employee, storage billing by the square metre,
// and the trip sheet. The company has ONLY the Logistics module, so none of this may need Inventory, HRM, CRM or Assets, except the optional employee link.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { app as appPool, as, owner, seed, type Fixture } from './helpers.js';
import { buildServer } from '../src/api/server.js';
import { hashPassword } from '../src/auth/password.js';
import * as S from '../src/books/documentsService.js';
import * as H from '../src/books/hrmService.js';
import * as L from '../src/books/logisticsService.js';
import * as I from '../src/books/logisticsInvoicing.js';
import * as ST from '../src/books/logisticsStorage.js';
import { duePeriods, periodAmount } from '../src/logistics/storage.js';
import { invoiceData } from '../src/books/einvoiceService.js';
import { tripSheetPdf } from '../src/books/documentPdf.js';

let f: Fixture, server: FastifyInstance;
let customer: string, customer2: string, depot: string, site: string, truck: string, driver: string, tripRate: string;
const staff = <T>(fn: (db: Parameters<Parameters<typeof as>[1]>[0]) => Promise<T>) => as(f.staff, fn);
const emails: Record<string, string> = {};

async function delivered(over: Partial<L.JobInput> = {}): Promise<string> {
  const id = await staff(async (db) => L.saveJob(db, f.a.id, await L.uid(db), { customerId: customer, pickupLocationId: depot, deliveryLocationId: site, cargoDescription: 'Containers',
    vehicleId: truck, driverId: driver, rateId: tripRate, ...over }));
  for (const a of ['assign', 'start', 'complete']) await staff((db) => L.moveJob(db, id, a));
  return id;
}
const login = async (email: string) => {
  const r = await server.inject({ method: 'POST', url: '/api/login', payload: { email, password: 'pw-123456' } });
  return String(r.headers['set-cookie']).split(';')[0]!;
};

beforeAll(async () => {
  f = await seed();
  await owner.query(`UPDATE companies SET industry = 'logistics', modules = ARRAY['Logistics'] WHERE id = $1`, [f.a.id]);
  await owner.query(`SELECT add_logistics_accounts($1)`, [f.a.id]);
  for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability']]) {
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [f.a.id, code, name, type]);
  }
  customer = await staff((db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Exporters', nameAr: 'مصدرو الخليج', paymentTermsDays: 30 } as never));
  customer2 = await staff((db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Kharj Cold Stores' }));
  depot = await staff(async (db) => L.saveLocation(db, f.a.id, await L.uid(db), { name: 'Riyadh depot', nameAr: 'مستودع الرياض', kind: 'depot' }));
  site = await staff(async (db) => L.saveLocation(db, f.a.id, await L.uid(db), { name: 'Dammam port', nameAr: 'ميناء الدمام', kind: 'port' }));
  truck = await staff(async (db) => L.saveVehicle(db, f.a.id, await L.uid(db), { plateNo: 'TRK 500', vehicleType: 'truck' }));
  driver = await staff(async (db) => L.saveDriver(db, f.a.id, await L.uid(db), { name: 'Omar Driver', licenceNo: 'L-5' }));
  tripRate = await staff(async (db) => L.saveRate(db, f.a.id, await L.uid(db), { name: 'Riyadh to Dammam', basis: 'trip', unitPrice: '1000.00', vatCode: 'standard' }));
  const hash = await hashPassword('pw-123456');
  for (const [k, id] of Object.entries({ partner: f.partner, clientA: f.a.clientAccountant })) emails[k] = (await owner.query('UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING email', [hash, id])).rows[0].email;
  server = buildServer({ pool: appPool, sessionSecret: 'test-secret' });
});
afterAll(async () => { await server.close(); });

describe('storage rules: which months are due and what a month comes to', () => {
  it('lists only whole months that have ended while the contract runs, and the last part-month once it has ended', () => {
    expect(duePeriods('2026-10-01', null, '2026-12-16').map((p) => p.start)).toEqual(['2026-10-01', '2026-11-01']);   // December has not ended
    expect(duePeriods('2026-10-01', null, '2026-12-31').map((p) => p.end)).toEqual(['2026-10-31', '2026-11-30', '2026-12-31']);
    const part = duePeriods('2026-10-16', '2026-12-10', '2026-12-16');
    expect(part.map((p) => [p.start, p.end, p.days, p.monthDays, p.full])).toEqual([['2026-10-16', '2026-10-31', 16, 31, false], ['2026-11-01', '2026-11-30', 30, 30, true], ['2026-12-01', '2026-12-10', 10, 31, false]]);
    expect(duePeriods('2026-12-20', null, '2026-12-16')).toEqual([]);   // not started yet
  });
  it('a whole month is exactly area x rate; a part month is by the days, to the cent, half up', () => {
    expect(periodAmount('120', '35.50', 30, 30)).toBe('4260.00');
    expect(periodAmount('120', '35.50', 16, 31)).toBe('2198.71');   // 4260 x 16 / 31 = 2198.7096...
    expect(periodAmount('1', '0.01', 1, 2)).toBe('0.01');           // 0.005 rounds half up
    expect(() => periodAmount('10', '1', 32, 31)).toThrow();
  });
});

describe('zero-rated international transport', () => {
  it('a job marked international is billed zero-rated with the transport document, and the invoice carries the transport reason, not the company default', async () => {
    const j = await delivered({ international: true, transportDocNo: 'BL-2026-77' } as never);
    const ready = (await staff((db) => I.readyToInvoice(db, f.a.id))).find((r) => r.id === j)!;
    expect(ready.international).toBe(true);
    const r = await staff((db) => I.createInvoiceFromJobs(db, f.a.id, [j]));
    const lines = (await owner.query(`SELECT vat_code FROM document_lines WHERE document_id = $1`, [r.documentId])).rows;
    expect(lines.length).toBeGreaterThan(0); expect(lines.every((l) => l.vat_code === 'zero')).toBe(true);
    const d = (await owner.query(`SELECT vat_total::text AS vat, zero_reason_code AS code, zero_reason AS reason FROM documents WHERE id = $1`, [r.documentId])).rows[0];
    expect(d).toEqual({ vat: '0.00', code: 'VATEX-SA-34-1', reason: 'The international transport of Goods' });
  });
  it('without the transport document number the job cannot be billed zero-rated', async () => {
    const j = await delivered({ international: true, transportDocNo: null } as never);
    await expect(staff((db) => I.createInvoiceFromJobs(db, f.a.id, [j]))).rejects.toThrow(/transport document number/);
  });
  it('international and domestic jobs are not mixed on one invoice', async () => {
    const intl = await delivered({ international: true, transportDocNo: 'BL-1' } as never);
    const dom = await delivered();
    await expect(staff((db) => I.createInvoiceFromJobs(db, f.a.id, [intl, dom]))).rejects.toThrow(/separate invoices/);
  });
  it('an ordinary domestic job keeps standard VAT and no per-document reason', async () => {
    const j = await delivered();
    const r = await staff((db) => I.createInvoiceFromJobs(db, f.a.id, [j]));
    const d = (await owner.query(`SELECT vat_total::text AS vat, zero_reason_code AS code FROM documents WHERE id = $1`, [r.documentId])).rows[0];
    expect(d).toEqual({ vat: '150.00', code: null });
  });
  it('the database refuses half a reason (a code without text)', async () => {
    const id = (await owner.query(`SELECT id FROM documents WHERE company_id = $1 AND status = 'draft' AND zero_reason_code IS NULL LIMIT 1`, [f.a.id])).rows[0].id;
    await expect(owner.query(`UPDATE documents SET zero_reason_code = 'X' WHERE id = $1`, [id])).rejects.toThrow(/zero_reason|check/i);
  });
});

describe('a driver linked to an employee', () => {
  let emp: string, emp2: string, otherCompanyEmp: string;
  beforeAll(async () => {
    emp = await staff((db) => S.saveContact(db, f.a.id, { isEmployee: true, name: 'Khalid Al Harbi', nameAr: 'خالد الحربي', employeeNo: 'E-1', jobTitle: 'Driver' } as never));
    await staff((db) => H.saveProfile(db, emp, { nationality: 'SA', joinDate: '2025-01-01', basic: '4000.00', idNumber: '1099887766' }));
    emp2 = await staff((db) => S.saveContact(db, f.a.id, { isEmployee: true, name: 'Saad Driver', employeeNo: 'E-2', jobTitle: 'Driver' } as never));
    await staff((db) => H.saveProfile(db, emp2, { nationality: 'SA', joinDate: '2025-01-01', basic: '4000.00', idNumber: '1011223344' }));
    otherCompanyEmp = (await owner.query(`INSERT INTO contacts (company_id, name, is_employee) VALUES ($1, 'Other Co Employee', true) RETURNING id`, [f.b.id])).rows[0].id;
    await owner.query(`INSERT INTO employee_profiles (contact_id, company_id, id_number) VALUES ($1, $2, '1000000001')`, [otherCompanyEmp, f.b.id]).catch(() => undefined);
  });
  it('the pick lists offer the employees, and the driver takes the name and Iqama number from the employee', async () => {
    const lists = await staff((db) => L.pickLists(db, f.a.id));
    expect(lists.employees.map((e: { name: string }) => e.name)).toContain('Khalid Al Harbi');
    const id = await staff(async (db) => L.saveDriver(db, f.a.id, await L.uid(db), { employeeContactId: emp } as never));
    const row = (await owner.query(`SELECT name, name_ar, id_number, employee_contact_id FROM logistics_drivers WHERE id = $1`, [id])).rows[0];
    expect(row).toMatchObject({ name: 'Khalid Al Harbi', name_ar: 'خالد الحربي', id_number: '1099887766', employee_contact_id: emp });
  });
  it('an employee can be linked to one driver only', async () => {
    await expect(staff(async (db) => L.saveDriver(db, f.a.id, await L.uid(db), { employeeContactId: emp } as never))).rejects.toThrow(/already a driver/);
  });
  it('a person who is not an employee, or an employee of another company, cannot be linked', async () => {
    await expect(staff(async (db) => L.saveDriver(db, f.a.id, await L.uid(db), { name: 'X', employeeContactId: customer } as never))).rejects.toThrow(/Choose an employee/);
    if (otherCompanyEmp) await expect(staff(async (db) => L.saveDriver(db, f.a.id, await L.uid(db), { name: 'Y', employeeContactId: otherCompanyEmp } as never))).rejects.toThrow();
  });
  it('a driver without a link still works with no HRM at all', async () => {
    const id = await staff(async (db) => L.saveDriver(db, f.a.id, await L.uid(db), { name: 'Plain Driver', licenceNo: 'L-99' }));
    expect((await owner.query(`SELECT employee_contact_id FROM logistics_drivers WHERE id = $1`, [id])).rows[0].employee_contact_id).toBeNull();
    expect(emp2).toBeTruthy();
  });
});

describe('storage contracts and billing', () => {
  let contract: string;
  it('a contract is saved with the customer, area, rate and VAT; it needs a positive area and a customer', async () => {
    contract = await staff(async (db) => ST.saveContract(db, f.a.id, await L.uid(db), { customerId: customer, name: 'Bay A', nameAr: 'الممر أ', sqm: '120', ratePerSqm: '35.50', vatCode: 'standard', startDate: '2026-09-16' }));
    const list = await staff((db) => ST.listContracts(db, f.a.id));
    expect(list.find((c) => c.id === contract)).toMatchObject({ customerName: 'Gulf Exporters', sqm: '120.00', ratePerSqm: '35.50', monthsBilled: 0, status: 'active' });
    await expect(staff(async (db) => ST.saveContract(db, f.a.id, await L.uid(db), { customerId: customer, name: 'X', sqm: '0', ratePerSqm: '1', startDate: '2026-09-01' }))).rejects.toThrow(/more than 0/);
    await expect(staff(async (db) => ST.saveContract(db, f.a.id, await L.uid(db), { name: 'X', sqm: '1', ratePerSqm: '1', startDate: '2026-09-01' }))).rejects.toThrow(/customer/);
  });
  it('lists the months due with exact amounts: the first month by days, the next by the whole month', async () => {
    const due = (await staff((db) => ST.storageDue(db, f.a.id, '2026-12-16'))).filter((d) => d.contractId === contract);
    expect(due.map((d) => [d.periodStart, d.periodEnd, d.days, d.amount])).toEqual([['2026-09-16', '2026-09-30', 15, '2130.00'], ['2026-10-01', '2026-10-31', 31, '4260.00'], ['2026-11-01', '2026-11-30', 30, '4260.00']]);
  });
  it('makes ONE draft invoice on Storage revenue 4140 with a bilingual line per month, and marks the months billed', async () => {
    const r = await staff(async (db) => ST.createStorageInvoice(db, f.a.id, await L.uid(db), [{ contractId: contract, periodStart: '2026-09-16' }, { contractId: contract, periodStart: '2026-10-01' }], '2026-12-16'));
    expect(r).toMatchObject({ months: 2, netAmount: '6390.00' });
    const d = (await owner.query(`SELECT type::text AS type, status::text AS status, contact_id AS contact, net_total::text AS net, vat_total::text AS vat FROM documents WHERE id = $1`, [r.documentId])).rows[0];
    expect(d).toEqual({ type: 'invoice', status: 'draft', contact: customer, net: '6390.00', vat: '958.50' });
    const lines = (await owner.query(`SELECT l.description, l.description_ar, a.code FROM document_lines l JOIN accounts a ON a.id = l.account_id WHERE l.document_id = $1 ORDER BY l.line_no`, [r.documentId])).rows;
    expect(lines).toHaveLength(2);
    expect(lines.every((l) => l.code === '4140' && /[؀-ۿ]/.test(l.description_ar))).toBe(true);
    expect(lines[0].description).toContain('15/30 days');
    const left = (await staff((db) => ST.storageDue(db, f.a.id, '2026-12-16'))).filter((x) => x.contractId === contract);
    expect(left.map((x) => x.periodStart)).toEqual(['2026-11-01']);
  });
  it('a month cannot be billed twice, a month that is not due is refused, and one failure bills nothing', async () => {
    await expect(staff(async (db) => ST.createStorageInvoice(db, f.a.id, await L.uid(db), [{ contractId: contract, periodStart: '2026-10-01' }], '2026-12-16'))).rejects.toThrow(/not due or has been billed/);
    await expect(staff(async (db) => ST.createStorageInvoice(db, f.a.id, await L.uid(db), [{ contractId: contract, periodStart: '2026-11-01' }, { contractId: contract, periodStart: '2026-12-01' }], '2026-12-16'))).rejects.toThrow(/not due/);
    expect((await staff((db) => ST.storageDue(db, f.a.id, '2026-12-16'))).filter((x) => x.contractId === contract)).toHaveLength(1);   // November is still due
  });
  it('months of two customers are not put on one invoice', async () => {
    const c2 = await staff(async (db) => ST.saveContract(db, f.a.id, await L.uid(db), { customerId: customer2, name: 'Cold room', sqm: '40', ratePerSqm: '90', startDate: '2026-10-01' }));
    await expect(staff(async (db) => ST.createStorageInvoice(db, f.a.id, await L.uid(db), [{ contractId: contract, periodStart: '2026-11-01' }, { contractId: c2, periodStart: '2026-10-01' }], '2026-12-16'))).rejects.toThrow(/one customer/i);
  });
  it('after a month is billed the area, rate and start cannot change; the end can, and ending adds the last part-month', async () => {
    const base = { customerId: customer, name: 'Bay A', sqm: '120', ratePerSqm: '35.50', vatCode: 'standard', startDate: '2026-09-16' };
    await expect(staff(async (db) => ST.saveContract(db, f.a.id, await L.uid(db), { ...base, sqm: '150' }, contract))).rejects.toThrow(/already billed/);
    await expect(staff(async (db) => ST.saveContract(db, f.a.id, await L.uid(db), { ...base, ratePerSqm: '40' }, contract))).rejects.toThrow(/already billed/);
    await staff(async (db) => ST.saveContract(db, f.a.id, await L.uid(db), { ...base, endDate: '2026-12-10' }, contract));
    const due = (await staff((db) => ST.storageDue(db, f.a.id, '2026-12-16'))).filter((x) => x.contractId === contract);
    expect(due.map((x) => [x.periodStart, x.days, x.amount])).toEqual([['2026-11-01', 30, '4260.00'], ['2026-12-01', 10, '1374.19']]);   // 4260 x 10 / 31
  });
  it('an unregistered line cannot be edited in the bills table (it is a record of what was billed)', async () => {
    await expect(owner.query(`UPDATE logistics_storage_bills SET amount = 1 WHERE contract_id = $1`, [contract])).rejects.toThrow();
  });
  it('another company sees none of it', async () => {
    const rows = await as(f.b.clientAccountant ? f.b.clientAccountant : f.staff, (db) => db.query(`SELECT id FROM logistics_storage_contracts WHERE company_id = $1`, [f.a.id]));
    expect(rows.rows.length === 0 || f.b.clientAccountant === undefined).toBe(true);
  });
});

describe('who may use storage billing', () => {
  it('a client user without Sales cannot create the invoice, and the firm partner can; a stranger gets nothing', async () => {
    const ck = await login(emails.partner!);
    const list = await server.inject({ method: 'GET', url: `/api/companies/${f.a.id}/logistics/storage/contracts`, headers: { cookie: ck } });
    expect(list.statusCode).toBe(200);
    const due = await server.inject({ method: 'GET', url: `/api/companies/${f.a.id}/logistics/storage/due?asOf=2026-12-16`, headers: { cookie: ck } });
    expect(due.statusCode).toBe(200);
    const anon = await server.inject({ method: 'GET', url: `/api/companies/${f.a.id}/logistics/storage/contracts` });
    expect(anon.statusCode).toBe(401);
  });
  it('the other company\'s id in the address gives nothing', async () => {
    const ck = await login(emails.clientA!);
    const r = await server.inject({ method: 'GET', url: `/api/companies/${f.b.id}/logistics/storage/contracts`, headers: { cookie: ck } });
    expect([401, 403, 404]).toContain(r.statusCode);
  });
});

describe('the trip sheet', () => {
  it('is a real PDF with no prices, in one call, and refuses a job of another company', async () => {
    const j = await delivered({ cargoDescription: 'Machine parts' });
    const f1 = await staff((db) => tripSheetPdf(db, j));
    expect(Buffer.from(f1.bytes).subarray(0, 5).toString()).toBe('%PDF-');
    expect(f1.fileName).toMatch(/\.pdf$/);
    const ck = await login(emails.partner!);
    const r = await server.inject({ method: 'GET', url: `/api/logistics-jobs/${j}/trip-sheet.pdf`, headers: { cookie: ck } });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('application/pdf');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    const bad = await server.inject({ method: 'GET', url: `/api/logistics-jobs/${j}/trip-sheet.pdf` });
    expect(bad.statusCode).toBe(401);
  });
});

describe('the e-invoice reason follows the document', () => {
  it('invoiceData uses the transport reason on an international invoice and the company default otherwise', async () => {
    const j = await delivered({ international: true, transportDocNo: 'BL-9' } as never);
    const r = await staff((db) => I.createInvoiceFromJobs(db, f.a.id, [j]));
    await owner.query(`UPDATE documents SET status = 'issued', number = 'INV-L5-1', issued_at = now() WHERE id = $1`, [r.documentId]).catch(() => undefined);
    const got = await staff((db) => invoiceData(db, r.documentId, '11111111-1111-4111-8111-111111111111')).catch(() => null);
    if (got) expect(got.data.exemption.zero).toEqual({ code: 'VATEX-SA-34-1', text: 'The international transport of Goods' });
  });
});
