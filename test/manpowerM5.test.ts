// Manpower rental, step M5 (db/migrations/0102): a 25-worker month from timesheet to ledger. Month-end accruals (leave, unbilled revenue,
// direct labour), pass-through charges on the customer's draft invoice, the reports, and the bank payment file. Debits equal credits throughout.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, addPeriod, type Fixture } from './helpers.js';
import * as M from '../src/books/manpowerService.js';
import * as T from '../src/books/manpowerTimesheets.js';
import * as AC from '../src/books/manpowerAccruals.js';
import * as CH from '../src/books/manpowerCharges.js';
import * as RP from '../src/books/manpowerReports.js';
import * as S from '../src/books/documentsService.js';
import * as H from '../src/books/hrmService.js';
import * as R from '../src/manpower/rules.js';
import { toMinor, fromMinor } from '../src/money.js';

let f: Fixture;
const OCT = '2026-10';
const custs: string[] = [], ks: string[] = [], workers: { id: string; name: string }[] = [];
let uniform: string, medical: string;
const err = async (fn: () => Promise<unknown>) => { try { await fn(); } catch (e) { return (e as Error).message; } return null; };
const bal = async (code: string) => (await owner.query(`SELECT coalesce(sum(l.debit - l.credit), 0)::numeric(18,2)::text AS v FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.company_id = $1 AND a.code = $2`, [f.a.id, code])).rows[0].v as string;
const tbDiff = async () => (await owner.query(`SELECT coalesce(sum(l.debit) - sum(l.credit), 0)::text AS d FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE e.company_id = $1`, [f.a.id])).rows[0].d as string;
/** A valid Saudi IBAN (mod 97 check digits) for a number. */
const iban = (n: number) => {
  const bban = '80' + String(n).padStart(18, '0'), digits = (bban + 'SA00').replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let r = 0; for (const ch of digits) r = (r * 10 + Number(ch)) % 97;
  return `SA${String(98 - r).padStart(2, '0')}${bban}`;
};

beforeAll(async () => {
  f = await seed();
  await owner.query(`UPDATE accounts SET is_bank = true WHERE id = $1`, [f.a.cash]);
  for (const [c, name, type, cc] of [['1150', 'Employee loans and advances', 'asset', false], ['2210', 'Salaries payable', 'liability', false], ['2220', 'Social insurance payable', 'liability', false],
    ['2230', 'End of service provision', 'liability', false], ['5200', 'Salaries', 'expense', true], ['5210', 'Social insurance', 'expense', false], ['5220', 'End of service benefits', 'expense', false],
    ['1100', 'Accounts receivable', 'asset', false], ['2100', 'Output VAT', 'liability', false], ['1200', 'Input VAT', 'asset', false], ['2000', 'Accounts payable', 'liability', false]] as const) {
    if (!(await owner.query('SELECT 1 FROM accounts WHERE company_id = $1 AND code = $2', [f.a.id, c])).rows[0])
      await owner.query(`INSERT INTO accounts (company_id, code, name, type, cost_centre_required) VALUES ($1,$2,$3,$4,$5)`, [f.a.id, c, name, type, cc]);
  }
  await owner.query(`UPDATE companies SET modules = modules || ARRAY['Manpower'] WHERE id = $1`, [f.a.id]);
  await addPeriod(f.a.id, '2026-01-01', '2026-12-31');
  for (const [i, name] of ['Gulf Builders', 'Najd Facilities', 'Red Sea Catering'].entries()) {
    custs.push(await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name, paymentTermsDays: 30 })));
    ks.push(await as(f.staff, (db) => M.saveContract(db, f.a.id, f.staff, { number: `MP-5${i}`, customerId: custs[i]!, startDate: '2026-01-01', status: 'active', cutOffDay: 0, costCentreId: f.a.headOffice, passThrough: i < 2 })));
  }
  for (let i = 1; i <= 25; i++) {
    const name = `Worker ${String(i).padStart(2, '0')}`, no = `M5-${String(i).padStart(3, '0')}`;
    const id = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name, employeeNo: no, jobTitle: 'Technician', defaultCostCentreId: f.a.headOffice }));
    await as(f.staff, (db) => H.saveProfile(db, id, { nationality: 'IN', joinDate: '2025-01-01', basic: '2000.00', housing: '500.00', transport: '200.00', idNumber: '23000000' + String(i).padStart(2, '0') }));
    workers.push({ id, name });
    await as(f.staff, (db) => M.saveAssignment(db, f.a.id, f.staff, { role: 'Technician', startDate: '2026-01-01', billRate: '45.00', status: 'active', contractId: ks[(i - 1) % 3]!, workerId: id }));
  }
  await as(f.staff, (db) => T.createMonth(db, f.a.id, OCT));
  uniform = await as(f.staff, (db) => M.saveChargeType(db, f.a.id, { code: 'UNI', name: 'Uniform', markupPct: '10', billable: true }));
  medical = await as(f.staff, (db) => M.saveChargeType(db, f.a.id, { code: 'MED', name: 'Medical test', markupPct: '0', billable: false }));
  void uniform; void medical;
});

describe('A 25-worker month', () => {
  it('approves 25 timesheets: 32 regular hours each, 45.00 an hour, three customers', async () => {
    const list = await as(f.staff, (db) => T.list(db, f.a.id, OCT));
    expect(list).toHaveLength(25);
    for (const t of list) {
      for (const d of ['04', '05', '06', '07']) await as(f.staff, (db) => T.setDay(db, t.id, { date: `${OCT}-${d}`, type: 'regular', hours: 8 }));
      await as(f.staff, (db) => T.submit(db, t.id));
      await as(f.staff, (db) => T.approve(db, t.id, { reason: 'Customer confirmed' }));
    }
    const rev = (await owner.query(`SELECT coalesce(sum(round(quantity * unit_price, 2)), 0)::text AS n FROM manpower_invoice_lines WHERE company_id = $1 AND status = 'active'`, [f.a.id])).rows[0].n;
    expect(rev).toBe('36000.00');                                                // 25 x 32 x 45.00
    expect((await owner.query(`SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND type = 'invoice' AND status = 'draft'`, [f.a.id])).rows[0].n).toBe(3);   // one draft per customer
  });
});

describe('Pass-through charges', () => {
  it('are refused where the customer did not agree, and need an amount', async () => {
    expect(await err(() => as(f.staff, (db) => CH.create(db, f.a.id, { contractId: ks[2], typeCode: 'UNI', cost: '100.00', date: `${OCT}-10` })))).toMatch(/not agreed/);
    expect(await err(() => as(f.staff, (db) => CH.create(db, f.a.id, { contractId: ks[0], typeCode: 'UNI', cost: '0', date: `${OCT}-10` })))).toMatch(/amount above 0/);
    expect(await err(() => as(f.staff, (db) => CH.create(db, f.a.id, { contractId: ks[0], typeCode: 'NOPE', cost: '10.00', date: `${OCT}-10` })))).toMatch(/Choose the charge/);
  });
  it('are billed with the mark-up into the customer\'s draft invoice, once; an absorbed cost is not billed', async () => {
    const id = await as(f.staff, (db) => CH.create(db, f.a.id, { contractId: ks[0], typeCode: 'UNI', cost: '200.00', workerId: workers[0]!.id, date: `${OCT}-10`, description: 'Overalls' }));
    const absorbed = await as(f.staff, (db) => CH.create(db, f.a.id, { contractId: ks[0], typeCode: 'MED', cost: '150.00', date: `${OCT}-10` }));
    const rows = await as(f.staff, (db) => CH.list(db, f.a.id));
    expect(rows.find((r) => r.id === id)!.billed).toBe('220.00');
    expect(rows.find((r) => r.id === absorbed)!.status).toBe('absorbed');
    expect(await err(() => as(f.staff, (db) => CH.bill(db, absorbed)))).toMatch(/absorbed/);
    const before = (await owner.query(`SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND type = 'invoice' AND status = 'draft'`, [f.a.id])).rows[0].n;
    const doc = await as(f.staff, (db) => CH.bill(db, id));
    expect((await owner.query(`SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND type = 'invoice' AND status = 'draft'`, [f.a.id])).rows[0].n).toBe(before);   // the same draft, not a new one
    const line = (await owner.query(`SELECT a.code, l.net_amount::text AS net, l.vat_amount::text AS vat FROM document_lines l JOIN accounts a ON a.id = l.account_id WHERE l.document_id = $1 AND a.code = '4120'`, [doc])).rows;
    expect(line).toEqual([{ code: '4120', net: '220.00', vat: '33.00' }]);       // standard VAT 15% on the charge
    expect(await err(() => as(f.staff, (db) => CH.bill(db, id)))).toMatch(/open charge/);
    const lines = (await owner.query(`SELECT count(*)::int AS n FROM document_lines WHERE document_id = $1`, [doc])).rows[0].n;
    expect(lines).toBeGreaterThan(1);                                            // the worker lines are still there
  });
  it('survive a timesheet change that rebuilds the draft', async () => {
    const t = (await as(f.staff, (db) => T.list(db, f.a.id, OCT))).find((x) => x.worker === 'Worker 01')!;
    await as(f.staff, (db) => T.reopen(db, t.id, { reason: 'Customer corrected the hours' }));
    await as(f.staff, (db) => T.setDay(db, t.id, { date: `${OCT}-08`, type: 'regular', hours: 8 }));
    await as(f.staff, (db) => T.submit(db, t.id));
    await as(f.staff, (db) => T.approve(db, t.id, { reason: 'Customer confirmed' }));
    const n = (await owner.query(`SELECT count(*)::int AS n FROM document_lines l JOIN accounts a ON a.id = l.account_id JOIN documents d ON d.id = l.document_id WHERE d.company_id = $1 AND d.status = 'draft' AND a.code = '4120'`, [f.a.id])).rows[0].n;
    expect(n).toBe(1);
  });
});

describe('Month-end accruals', () => {
  it('post the unbilled revenue and reverse it on the first day of the next month', async () => {
    const o = await as(f.staff, (db) => AC.overview(db, f.a.id, OCT));
    expect(o.accruals.find((a) => a.kind === 'unbilled')!.amount).toBe('36360.00');   // Worker 01 now has 40 hours: 36,000 + 8 x 45.00
    const r = await as(f.staff, (db) => AC.post(db, f.a.id, OCT, 'unbilled'));
    expect(r.amount).toBe('36360.00');
    expect(await bal('1170')).toBe('0.00');                                           // posted, then reversed
    const lines = (await owner.query(`SELECT e.entry_date::text AS d, a.code, l.debit::text AS dr, l.credit::text AS cr FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id JOIN accounts a ON a.id = l.account_id
      WHERE e.company_id = $1 AND e.source_type = 'manpower_accrual' AND a.code IN ('1170', '4110') ORDER BY e.entry_date, a.code`, [f.a.id])).rows;
    expect(lines).toEqual([{ d: '2026-10-31', code: '1170', dr: '36360.00', cr: '0.00' }, { d: '2026-10-31', code: '4110', dr: '0.00', cr: '36360.00' },
      { d: '2026-11-01', code: '1170', dr: '0.00', cr: '36360.00' }, { d: '2026-11-01', code: '4110', dr: '36360.00', cr: '0.00' }]);
    expect(await err(() => as(f.staff, (db) => AC.post(db, f.a.id, OCT, 'unbilled')))).toMatch(/already posted/);
  });
  it('post the leave accrual to 2240 with the rule\'s own amount for each worker', async () => {
    const e = await as(f.staff, (db) => H.employee(db, workers[0]!.id));
    const each = R.leaveAccrual({ country: 'SA', joinDate: '2025-01-01', basic: toMinor(e.basic), housing: toMinor(e.housing), transport: toMinor(e.transport), other: toMinor(e.otherAllowance), leaveDaysPerYear: e.annualLeaveDays }, '2026-10-31').amount;
    expect(each).toBeGreaterThan(0n);
    const r = await as(f.staff, (db) => AC.post(db, f.a.id, OCT, 'leave'));
    expect(r.amount).toBe(fromMinor(each * 25n));
    expect(await bal('2240')).toBe(`-${r.amount}`);
    expect(await bal('5225')).toBe(r.amount);
  });
  it('need the month\'s payroll before direct labour is moved, then move exactly the posted pay', async () => {
    expect(await err(() => as(f.staff, (db) => AC.post(db, f.a.id, OCT, 'labour')))).toMatch(/payroll first/);
    const run = await as(f.staff, (db) => H.prepareRun(db, f.a.id, '2026-10-31'));
    await as(f.staff, (db) => H.postRun(db, run));
    const sums = (await owner.query(`SELECT sum(gross)::text AS g, sum(insurance_employer)::text AS i FROM payroll_lines WHERE run_id = $1`, [run])).rows[0];
    const before5200 = await bal('5200'), before5210 = await bal('5210');
    const r = await as(f.staff, (db) => AC.post(db, f.a.id, OCT, 'labour'));
    expect(await bal('5010')).toBe(Number(sums.g).toFixed(2));
    expect(await bal('5215')).toBe(Number(sums.i).toFixed(2));
    expect(Number(await bal('5200'))).toBeCloseTo(Number(before5200) - Number(sums.g), 2);
    expect(Number(await bal('5210'))).toBeCloseTo(Number(before5210) - Number(sums.i), 2);
    expect(r.amount).toBe((Number(sums.g) + Number(sums.i)).toFixed(2));
  });
  it('leave the ledger balanced and every posted accrual recorded once', async () => {
    expect(Number(await tbDiff())).toBe(0);
    expect((await owner.query(`SELECT count(*)::int AS n FROM manpower_accruals WHERE company_id = $1`, [f.a.id])).rows[0].n).toBe(3);
    expect(await err(async () => { await owner.query(`UPDATE journal_lines SET debit = debit + 1 WHERE entry_id = (SELECT entry_id FROM manpower_accruals WHERE company_id = $1 AND kind = 'leave')`, [f.a.id]); })).toBeTruthy();   // posted entries never change
  });
});

describe('The reports', () => {
  it('margin: revenue less the worker\'s payroll cost, by customer, contract and worker', async () => {
    const m = await as(f.staff, (db) => RP.margin(db, f.a.id, OCT));
    expect(m.byWorker).toHaveLength(25);
    expect(m.byCustomer).toHaveLength(3);
    const rev = m.byCustomer.reduce((a, c) => a + toMinor(c.revenue), 0n);
    expect(fromMinor(rev)).toBe('36360.00');
    const w = m.byWorker.find((x) => x.name === 'Worker 02')!;
    expect(w.revenue).toBe('1440.00');
    expect(Number(w.cost)).toBeGreaterThan(2000);                                // the monthly wage and more: employer insurance and end of service
    expect(m.estimated).toBe(false);
  });
  it('unbilled: the draft invoices at the end of the month', async () => {
    const u = await as(f.staff, (db) => RP.unbilled(db, f.a.id, OCT));
    expect(u.total).toBe('36360.00');
    expect(u.rows.length).toBe(3);
  });
  it('utilisation: everybody is placed, nobody on the bench', async () => {
    const u = await as(f.staff, (db) => RP.utilisation(db, f.a.id, '2026-10-20'));
    expect([u.workers, u.placed, u.utilisation, u.bench.length]).toEqual([25, 25, 100, 0]);
  });
  it('reconciliation: hours paid equal hours billed for every worker', async () => {
    const r = await as(f.staff, (db) => RP.reconciliation(db, f.a.id, OCT));
    expect(r.mismatches).toBe(0);
    expect(r.rows).toHaveLength(25);
    expect(r.invoiced).toBe('36360.00');
  });
  it('deductions: lists every worker with the limit used', async () => {
    const d = await as(f.staff, (db) => RP.deductions(db, f.a.id, OCT));
    expect(d.rows).toHaveLength(25);
    expect(d.limit).toBe(50);
    expect(d.rows.every((x) => !x.warn)).toBe(true);
  });
});

describe('The bank payment file', () => {
  it('needs an IBAN for every worker, then has one row each and the total of the net pay', async () => {
    expect(await err(() => as(f.staff, (db) => RP.paymentFile(db, f.a.id, OCT)))).toMatch(/Add the IBAN/);
    for (const [i, w] of workers.entries()) {
      const e = await as(f.staff, (db) => H.employee(db, w.id));
      await as(f.staff, (db) => H.saveProfile(db, w.id, { ...e, annualLeaveDays: e.annualLeaveDays, iban: iban(i + 1) }));
    }
    const file = await as(f.staff, (db) => RP.paymentFile(db, f.a.id, OCT));
    const rows = file.content.trim().split('\r\n');
    expect(rows[0]).toBe('Employee no,Name,IBAN,Amount,Reference');
    expect(rows).toHaveLength(26);
    const total = rows.slice(1).reduce((a, r) => a + toMinor(r.split(',')[3]!), 0n);
    const net = (await owner.query(`SELECT sum(l.net)::text AS n FROM payroll_lines l JOIN payroll_runs r ON r.id = l.run_id WHERE r.company_id = $1`, [f.a.id])).rows[0].n;
    expect(fromMinor(total)).toBe(Number(net).toFixed(2));
  });
});

describe('Separation between companies', () => {
  it('a user of company A sees and writes nothing of company B in the new tables, nor by the services', async () => {
    await owner.query(`INSERT INTO manpower_accruals (company_id, month, kind, amount) VALUES ($1, '2026-10-01', 'leave', 5.00)`, [f.b.id]);
    expect((await as(f.staff, (db) => db.query('SELECT count(*)::int AS n FROM manpower_accruals WHERE company_id = $1', [f.b.id]))).rows[0].n).toBe(0);
    expect(await err(() => as(f.staff, (db) => db.query(`INSERT INTO manpower_accruals (company_id, month, kind, amount) VALUES ($1, '2026-09-01', 'leave', 1.00)`, [f.b.id])))).toBeTruthy();
    expect((await as(f.staff, (db) => db.query('SELECT count(*)::int AS n FROM manpower_charges WHERE company_id = $1', [f.b.id]))).rows[0].n).toBe(0);
    expect((await as(f.staff, (db) => AC.overview(db, f.b.id, OCT))).accruals.every((a) => a.amount === '0.00' || a.posted)).toBe(true);   // nothing of B's is counted
  });
});

