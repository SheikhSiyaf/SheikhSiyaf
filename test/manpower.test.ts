// Manpower rental, step M1 (db/migrations/0098, src/books/manpowerService.ts): the module and its accounts, rules with their sources, contracts and
// rate cards, assignments (overlap, Ajeer), charge types, pay kept apart, company separation, reminders.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as M from '../src/books/manpowerService.js';
import * as S from '../src/books/documentsService.js';
import * as H from '../src/books/hrmService.js';
import { RULE_DEFAULTS } from '../src/manpower/rules.js';
import { OPTIONAL_MODULES, SELLABLE_MODULES } from '../src/books/modules.js';

let f: Fixture;
let customer: string, w1: string, w2: string, w3: string, contract: string;
const MP_CODES = ['1155', '1160', '1170', '2240', '4110', '4120', '5010', '5215', '5225'];
const codes = async (companyId: string) => (await owner.query('SELECT code FROM accounts WHERE company_id = $1 AND code = ANY($2)', [companyId, MP_CODES])).rows.map((r) => r.code as string).sort();
const worker = async (name: string, no: string) => {
  const id = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name, employeeNo: no, jobTitle: 'Operator', defaultCostCentreId: f.a.headOffice }));
  await as(f.staff, (db) => H.saveProfile(db, id, { nationality: 'IN', joinDate: '2025-01-01', basic: '2000.00', housing: '500.00', idNumber: '2300000000' + no.slice(-1) }));
  return id;
};

beforeAll(async () => {
  f = await seed();
  customer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Builders', paymentTermsDays: 30 }));
  w1 = await worker('Ravi Kumar', 'M-001'); w2 = await worker('Imran Khan', 'M-002'); w3 = await worker('Joseph Santos', 'M-003');
});

describe('The module and its accounts', () => {
  it('a company without Manpower has none of its accounts (no 4110)', async () => {
    expect(await codes(f.a.id)).toEqual([]);
    expect(await codes(f.b.id)).toEqual([]);
  });
  it('switching Manpower on adds exactly those accounts, bilingual, with a cost centre required on the cost accounts; switching off removes nothing', async () => {
    await owner.query(`UPDATE companies SET modules = modules || ARRAY['Manpower'] WHERE id = $1`, [f.a.id]);
    expect(await codes(f.a.id)).toEqual([...MP_CODES].sort());
    expect(await codes(f.b.id)).toEqual([]);   // another company is untouched
    const rows = (await owner.query(`SELECT code, name_ar, type::text AS type, cost_centre_required AS cc FROM accounts WHERE company_id = $1 AND code = ANY($2) ORDER BY code`, [f.a.id, MP_CODES])).rows;
    expect(rows.every((r) => r.name_ar)).toBe(true);
    expect(rows.find((r) => r.code === '4110')).toMatchObject({ type: 'income', cc: false });
    expect(rows.find((r) => r.code === '5010')).toMatchObject({ type: 'expense', cc: true });
    expect(rows.find((r) => r.code === '1155')).toMatchObject({ type: 'asset' });
    await owner.query(`UPDATE companies SET modules = array_remove(modules, 'Manpower') WHERE id = $1`, [f.a.id]);
    expect((await codes(f.a.id)).length).toBe(9);
    await owner.query(`UPDATE companies SET modules = modules || ARRAY['Manpower'] WHERE id = $1`, [f.a.id]);
    expect((await codes(f.a.id)).length).toBe(9);   // switching on again adds nothing twice
  });
  it('Manpower is a known module in roles, and an unknown one is still refused', async () => {
    await expect(owner.query(`UPDATE companies SET modules = ARRAY['Nonsense'] WHERE id = $1`, [f.b.id])).rejects.toThrow();
    const role = (await owner.query(`SELECT permissions FROM client_roles WHERE firm_id = $1 AND name = 'Client accountant' LIMIT 1`, [f.firmId])).rows[0];
    if (role) expect(role.permissions.Manpower).toBe('edit');
  });
});

describe('For sale', () => {
  it('is a module the buy panel and the website order offer like the others', () => {
    expect(OPTIONAL_MODULES).toContain('Manpower');
    expect(SELLABLE_MODULES).toContain('Manpower');
    expect(SELLABLE_MODULES).toEqual(OPTIONAL_MODULES.filter((m) => m !== 'Retail'));   // Retail is switched on by the owner until it is priced
  });
});

describe('Rules', () => {
  it('start from the defaults, each with its source, last-reviewed date and status', async () => {
    const v = await as(f.staff, (db) => M.rulesView(db, f.a.id));
    const ot = v.find((r) => r.key === 'overtimePct')!;
    expect(ot).toMatchObject({ value: 150, default: 150, changed: false });
    expect(ot.source).toMatch(/art\. 107/); expect(ot.reviewed).toMatch(/^\d{4}/); expect(['confirmed', 'to_confirm']).toContain(ot.status);
    expect(v.find((r) => r.key === 'deductionWarnPct')!.status).toBe('to_confirm');
  });
  it('a company changes a rule for itself only; a changed rule is "to confirm" until somebody confirms it', async () => {
    await as(f.staff, (db) => M.saveRules(db, f.a.id, f.staff, { values: { overtimePct: 175, alertDays: '45, 30, 7', autoPostInvoice: true } }));
    const r = await as(f.staff, (db) => M.rules(db, f.a.id));
    expect(r.overtimePct).toBe(175); expect(r.alertDays).toEqual([45, 30, 7]); expect(r.autoPostInvoice).toBe(true); expect(r.dayHours).toBe(RULE_DEFAULTS.dayHours);
    expect((await as(f.staff, (db) => M.rules(db, f.b.id))).overtimePct).toBe(150);
    await as(f.staff, (db) => M.saveRules(db, f.a.id, f.staff, { reviews: { overtimePct: 'confirmed' } }));
    expect((await as(f.staff, (db) => M.rulesView(db, f.a.id))).find((x) => x.key === 'overtimePct')).toMatchObject({ value: 175, status: 'confirmed', changed: true });
    await as(f.staff, (db) => M.saveRules(db, f.a.id, f.staff, { values: { overtimePct: 150, alertDays: '30,15,7', autoPostInvoice: false } }));
  });
  it('refuses nonsense', async () => {
    await expect(as(f.staff, (db) => M.saveRules(db, f.a.id, f.staff, { values: { nope: 1 } }))).rejects.toThrow(/Unknown rule/);
    await expect(as(f.staff, (db) => M.saveRules(db, f.a.id, f.staff, { values: { dayHours: 'abc' } }))).rejects.toThrow(/whole number/);
    await expect(as(f.staff, (db) => M.saveRules(db, f.a.id, f.staff, { values: { ramadanDayHours: 900 } }))).rejects.toThrow(/Ramadan hours/);
  });
});

describe('Contracts and rate cards', () => {
  it('a contract needs a customer of this company; the number is unique', async () => {
    contract = await as(f.staff, (db) => M.saveContract(db, f.a.id, f.staff, { number: 'MP-001', customerId: customer, startDate: '2026-01-01', cutOffDay: 25, status: 'active', passThrough: true }));
    const k = await as(f.staff, (db) => M.getContract(db, contract));
    expect(k).toMatchObject({ number: 'MP-001', cutOffDay: 25, otMult: 150, vatCode: 'standard', passThrough: true, customerName: 'Gulf Builders' });
    await expect(as(f.staff, (db) => M.saveContract(db, f.a.id, f.staff, { number: 'MP-001', customerId: customer, startDate: '2026-01-01' }))).rejects.toThrow(/Another contract/);
    await expect(as(f.staff, (db) => M.saveContract(db, f.a.id, f.staff, { number: 'MP-002', customerId: w1, startDate: '2026-01-01' }))).rejects.toThrow(/customers/);
    await expect(as(f.staff, (db) => M.saveContract(db, f.a.id, f.staff, { number: 'MP-003', customerId: customer, startDate: '2026-02-01', endDate: '2026-01-01' }))).rejects.toThrow(/ends before/);
  });
  it('rates change with effective dates; two rates for one role never overlap', async () => {
    const r1 = await as(f.staff, (db) => M.addRate(db, contract, { role: 'Electrician', per: 'hour', rate: '45.00', effectiveFrom: '2026-01-01' }));
    await expect(as(f.staff, (db) => M.addRate(db, contract, { role: 'electrician', per: 'hour', rate: '50.00', effectiveFrom: '2026-06-01' }))).rejects.toThrow(/already has a rate/);
    await as(f.staff, (db) => M.endRate(db, r1, '2026-05-31'));
    await as(f.staff, (db) => M.addRate(db, contract, { role: 'Electrician', per: 'hour', rate: '50.00', effectiveFrom: '2026-06-01' }));
    expect(await as(f.staff, (db) => M.rateOn(db, contract, 'electrician', '2026-03-10'))).toEqual({ per: 'hour', rate: '45.00' });
    expect(await as(f.staff, (db) => M.rateOn(db, contract, 'electrician', '2026-08-10'))).toEqual({ per: 'hour', rate: '50.00' });
    expect(await as(f.staff, (db) => M.rateOn(db, contract, 'plumber', '2026-08-10'))).toBeNull();
  });
});

describe('Assignments', () => {
  const base = () => ({ contractId: contract, role: 'Electrician', startDate: '2026-02-01', billRate: '45.00', status: 'active' });
  it('the worker must be an HRM employee; the dates must make sense', async () => {
    await expect(as(f.staff, (db) => M.saveAssignment(db, f.a.id, f.staff, { ...base(), workerId: customer }))).rejects.toThrow(/employee in HRM/);
    await expect(as(f.staff, (db) => M.saveAssignment(db, f.a.id, f.staff, { ...base(), workerId: w1, endDate: '2026-01-01' }))).rejects.toThrow(/ends before/);
  });
  it('one worker cannot hold two active assignments in the same dates unless overlap is allowed', async () => {
    const a1 = await as(f.staff, (db) => M.saveAssignment(db, f.a.id, f.staff, { ...base(), workerId: w1, endDate: '2026-06-30' }));
    await expect(as(f.staff, (db) => M.saveAssignment(db, f.a.id, f.staff, { ...base(), workerId: w1, startDate: '2026-06-15' }))).rejects.toThrow(/already has an assignment/);
    await as(f.staff, (db) => M.saveAssignment(db, f.a.id, f.staff, { ...base(), workerId: w1, startDate: '2026-07-01' }));   // after it ends: fine
    await as(f.staff, (db) => M.saveAssignment(db, f.a.id, f.staff, { ...base(), workerId: w1, startDate: '2026-06-15', endDate: '2026-06-20', allowOverlap: true }));
    expect((await as(f.staff, (db) => M.getAssignment(db, a1))).customerName).toBe('Gulf Builders');
  });
  it('an assignment through Ajeer needs its number and end date, and cannot be active with an expired permit', async () => {
    await expect(as(f.staff, (db) => M.saveAssignment(db, f.a.id, f.staff, { ...base(), workerId: w2, viaAjeer: true }))).rejects.toThrow(/Ajeer number/);
    await expect(as(f.staff, (db) => M.saveAssignment(db, f.a.id, f.staff, { ...base(), workerId: w2, viaAjeer: true, ajeerNo: 'AJ-1', ajeerFrom: '2025-01-01', ajeerTo: '2025-12-31' }))).rejects.toThrow(/permit has expired/);
    const ok = await as(f.staff, (db) => M.saveAssignment(db, f.a.id, f.staff, { ...base(), workerId: w2, viaAjeer: true, ajeerNo: 'AJ-2', ajeerFrom: '2026-01-01', ajeerTo: '2099-12-31', ajeerStatus: 'active' }));
    expect(await as(f.staff, (db) => M.getAssignment(db, ok))).toMatchObject({ viaAjeer: true, ajeerNo: 'AJ-2' });
    await as(f.staff, (db) => M.saveAssignment(db, f.a.id, f.staff, { ...base(), workerId: w3, viaAjeer: true, ajeerNo: 'AJ-3', ajeerTo: '2025-12-31', status: 'planned' }));   // planned is allowed
  });
  it('a mid-month replacement ends the first assignment the day before and links the new one to it', async () => {
    const w4 = await worker('Old Plumber', 'M-004'), w5 = await worker('New Plumber', 'M-005');
    const a = await as(f.staff, (db) => M.saveAssignment(db, f.a.id, f.staff, { ...base(), workerId: w4, role: 'Plumber', startDate: '2026-09-01', billRate: '40.00' }));
    const n = await as(f.staff, (db) => M.replaceWorker(db, a, f.staff, { newWorkerId: w5, from: '2026-09-16' }));
    expect(await as(f.staff, (db) => M.getAssignment(db, a))).toMatchObject({ endDate: '2026-09-15', status: 'ended' });
    expect(await as(f.staff, (db) => M.getAssignment(db, n))).toMatchObject({ startDate: '2026-09-16', replacesId: a, workerId: w5, billRate: '40.00' });
  });
});

describe('Pay is kept apart', () => {
  it('pay on an assignment is its own record, off the assignment, and can be removed', async () => {
    const a = (await as(f.staff, (db) => M.listAssignments(db, f.a.id, { workerId: w1 })))[0]!;
    expect(a).not.toHaveProperty('payRate');
    await as(f.staff, (db) => M.saveAssignmentPay(db, a.id, { payRate: '22.50', payPer: 'hour' }));
    expect(await as(f.staff, (db) => M.getAssignmentPay(db, a.id))).toEqual({ payRate: '22.50', payPer: 'hour' });
    await as(f.staff, (db) => M.saveAssignmentPay(db, a.id, { payRate: null }));
    expect(await as(f.staff, (db) => M.getAssignmentPay(db, a.id))).toBeNull();
  });
});

describe('Pass-through charge types', () => {
  it('are optional: billable with a mark-up, or absorbed', async () => {
    await as(f.staff, (db) => M.saveChargeType(db, f.a.id, { code: 'UNIF', name: 'Uniform', nameAr: 'زي موحد', markupPct: 10, billable: true }));
    await as(f.staff, (db) => M.saveChargeType(db, f.a.id, { code: 'TRAIN', name: 'Training', billable: false }));
    const l = await as(f.staff, (db) => M.listChargeTypes(db, f.a.id));
    expect(l.find((x) => x.code === 'UNIF')).toMatchObject({ markupPct: '10.00', billable: true });
    expect(l.find((x) => x.code === 'TRAIN')).toMatchObject({ billable: false });
    await expect(as(f.staff, (db) => M.saveChargeType(db, f.a.id, { code: 'UNIF', name: 'Again' }))).rejects.toThrow(/Another charge/);
  });
});

describe('Company separation and roles', () => {
  it('another company sees none of it, and cannot write into this one', async () => {
    expect(await as(f.partner, (db) => M.listContracts(db, f.b.id))).toEqual([]);
    expect(await as(f.partner, (db) => M.listAssignments(db, f.b.id))).toEqual([]);
    expect(await as(f.partner, (db) => M.listChargeTypes(db, f.b.id))).toEqual([]);
    await expect(as(f.partner, (db) => M.saveContract(db, f.b.id, f.partner, { number: 'X-1', customerId: customer, startDate: '2026-01-01' }))).rejects.toThrow();
  });
  it('a read-only user cannot write; the audit log records changes', async () => {
    await expect(as(f.a.clientViewer, (db) => M.saveChargeType(db, f.a.id, { code: 'NOPE', name: 'No' }))).rejects.toThrow();
    const n = (await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE company_id = $1 AND table_name IN ('manpower_contracts', 'manpower_assignments', 'manpower_settings')`, [f.a.id])).rows[0].n;
    expect(n).toBeGreaterThan(5);
  });
});

describe('Reminders', () => {
  it('lists expiring worker documents, Ajeer permits, contract and assignment ends, with the tier', async () => {
    await owner.query(`INSERT INTO employee_documents (company_id, contact_id, kind, number, expiry_date) VALUES ($1,$2,'iqama','2300000001','2026-11-20'), ($1,$2,'passport','P1','2027-06-01')`, [f.a.id, w1]);
    await as(f.staff, (db) => M.saveContract(db, f.a.id, f.staff, { number: 'MP-END', customerId: customer, startDate: '2026-01-01', endDate: '2026-11-12', status: 'active' }));
    const list = await as(f.staff, (db) => M.alerts(db, f.a.id, '2026-11-10'));
    expect(list.find((x) => x.kind === 'iqama')).toMatchObject({ tier: 15 });
    expect(list.find((x) => x.kind === 'passport')).toBeUndefined();
    expect(list.find((x) => x.kind === 'contract_end')).toMatchObject({ subject: 'MP-END', tier: 7 });
  });
});
