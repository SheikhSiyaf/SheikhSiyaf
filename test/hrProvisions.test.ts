// HR: contract leave and air-ticket terms, the leave and ticket provisions payroll books (never on the payslip), vacations, and the settlement release (0138).
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as H from '../src/books/hrmService.js';
import * as S from '../src/books/documentsService.js';
import * as LT from '../src/books/leaveTerms.js';
import { toMinor, fromMinor } from '../src/money.js';

let f: Fixture;
let ali: string, plain: string, firstLeave: string;
const balance = async (c: string) =>
  (await owner.query(`SELECT coalesce(sum(l.debit - l.credit), 0)::numeric(18,2)::text AS v FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.company_id = $1 AND a.code = $2`, [f.a.id, c])).rows[0].v as string;
const lineOf = async (runId: string, contact: string) => (await as(f.staff, (db) => H.getRun(db, runId))).lines.find((l: { contactId: string }) => l.contactId === contact);
const month = async (periodEnd: string) => {
  const id = await as(f.staff, (db) => H.prepareRun(db, f.a.id, periodEnd));
  await as(f.staff, (db) => H.postRun(db, id));
  return id;
};

beforeAll(async () => {
  f = await seed();
  await owner.query(`UPDATE accounts SET is_bank = true WHERE id = $1`, [f.a.cash]);
  for (const [c, name, type, cc] of [['1150', 'Employee loans and advances', 'asset', false], ['2210', 'Salaries payable', 'liability', false], ['2220', 'Social insurance payable', 'liability', false],
    ['2230', 'End of service provision', 'liability', false], ['5200', 'Salaries', 'expense', true], ['5210', 'Social insurance', 'expense', false], ['5220', 'End of service benefits', 'expense', false]] as const)
    await owner.query(`INSERT INTO accounts (company_id, code, name, type, cost_centre_required) VALUES ($1,$2,$3,$4,$5)`, [f.a.id, c, name, type, cc]);
  await owner.query('SELECT add_hr_provision_accounts($1)', [f.a.id]);
  ali = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name: 'Ali Al Qahtani', employeeNo: 'E-101', jobTitle: 'Driver', defaultCostCentreId: f.a.headOffice }));
  plain = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name: 'Omar Plain', employeeNo: 'E-102', jobTitle: 'Clerk', defaultCostCentreId: f.a.headOffice }));
  await as(f.staff, (db) => H.saveProfile(db, ali, { nationality: 'SA', joinDate: '2024-01-01', basic: '9000.00', housing: '2250.00', transport: '750.00', insuranceRegistered: '2020-01-01', idNumber: '1012345678',
    leaveCycleMonths: 18, leaveCycleDays: 45, ticketCycleMonths: 18, ticketAmount: '3000.00' }));
  await as(f.staff, (db) => H.saveProfile(db, plain, { nationality: 'SA', joinDate: '2024-01-01', basic: '5000.00', insuranceRegistered: '2020-01-01', idNumber: '1087654321' }));
});

describe('contract terms are checked against the law', () => {
  const base = { nationality: 'SA', joinDate: '2024-01-01', basic: '9000.00', idNumber: '1012345678' };
  it('45 days every 18 months is kept; less than the law, half-given terms and a ticket with no cycle are refused', async () => {
    const e = await as(f.staff, (db) => H.employee(db, ali));
    expect(e).toMatchObject({ leaveCycleMonths: 18, leaveCycleDays: 45, ticketCycleMonths: 18, ticketAmount: '3000.00' });
    await expect(as(f.staff, (db) => H.saveProfile(db, ali, { ...base, leaveCycleMonths: 18, leaveCycleDays: 30 }))).rejects.toThrow(/cannot give less than the law/);
    await expect(as(f.staff, (db) => H.saveProfile(db, ali, { ...base, leaveCycleMonths: 18 }))).rejects.toThrow(/both/);
    await expect(as(f.staff, (db) => H.saveProfile(db, ali, { ...base, ticketAmount: '1000.00' }))).rejects.toThrow(/air ticket is due/);
  });
  it('the database refuses terms below the law even if the API is bypassed', async () => {
    await expect(owner.query(`UPDATE employee_profiles SET leave_cycle_months = 18, leave_cycle_days = 30 WHERE contact_id = $1`, [ali])).rejects.toThrow(/employee_profiles_leave_terms/);
    await expect(owner.query(`UPDATE employee_profiles SET leave_cycle_months = 18, leave_cycle_days = NULL WHERE contact_id = $1`, [ali])).rejects.toThrow(/employee_profiles_leave_terms/);
  });
  it('HR shows when the next vacation is due: a cycle after joining', async () => {
    const b = (await as(f.staff, (db) => H.leaveBalances(db, f.a.id, '2025-03-31'))).find((r) => r.contactId === ali)!;
    expect(b).toMatchObject({ nextDue: '2025-07-01', leaveCycleMonths: 18, leaveCycleDays: 45, lastEnd: null });
    expect(b.dueInDays).toBe(92);
    const none = (await as(f.staff, (db) => H.leaveBalances(db, f.a.id, '2025-03-31'))).find((r) => r.contactId === plain)!;
    expect(none.nextDue).toBeNull();
  });
});

describe('payroll books the provisions and keeps them off the pay', () => {
  it('month 15: leave 37.5 days of a 12,000 wage and 15/18 of the ticket, as one balanced entry', async () => {
    const run = await month('2025-03-31');
    const l = await lineOf(run, ali);
    expect(l).toMatchObject({ leaveAccrual: '15000.00', ticketAccrual: '2500.00' });
    expect(await balance('2240')).toBe('-15000.00'); expect(await balance('5225')).toBe('15000.00');
    expect(await balance('2245')).toBe('-2500.00');  expect(await balance('5226')).toBe('2500.00');
    // not part of the pay: net is gross less the usual deductions only
    const m = (k: string) => toMinor(l[k]);
    expect(m('net')).toBe(m('gross') - m('absence') - m('sick') - m('insuranceEmployee') - m('loan') - m('advance') - m('otherDeductions'));
  });
  it('a person with no contract terms has no provision', async () => {
    const run = (await owner.query(`SELECT id FROM payroll_runs WHERE company_id = $1 AND period_end = '2025-03-31'`, [f.a.id])).rows[0].id;
    expect(await lineOf(run, plain)).toMatchObject({ leaveAccrual: '0.00', ticketAccrual: '0.00' });
  });
  it('the next month books only the difference', async () => {
    const run = await month('2025-04-30');
    expect(await lineOf(run, ali)).toMatchObject({ leaveAccrual: '1000.00', ticketAccrual: '166.67' });
    expect(await balance('2240')).toBe('-16000.00'); expect(await balance('2245')).toBe('-2666.67');
  });
  it('the payslip never prints the employer insurance or a provision', () => {
    const src = readFileSync(new URL('../web/src/print/Pdf.tsx', import.meta.url), 'utf8');
    const slip = src.slice(src.indexOf('export function PayslipPdf'));
    expect(slip.slice(0, slip.indexOf('\nexport function', 10) > 0 ? slip.indexOf('\nexport function', 10) : undefined)).not.toMatch(/insuranceEmployer|employerInsurance|leaveAccrual|ticketAccrual/);
  });
});

describe('vacation: leave, ticket from the provision, the next date', () => {
  it('a ticket needs a bank account; overlapping leave is refused', async () => {
    await expect(as(f.staff, (db) => H.recordVacation(db, f.a.id, { contactId: ali, startDate: '2025-05-04', endDate: '2025-05-18', ticketCost: '2800.00' }))).rejects.toThrow(/bank or cash/);
    expect(await as(f.staff, (db) => H.listLeave(db, f.a.id)).then((r) => r.filter((x) => x.contactId === ali))).toHaveLength(0);   // nothing was left half done
  });
  it('records the vacation: 6,000 vacation pay and 2,800 ticket are paid, from the provisions first', async () => {
    const id = await as(f.staff, (db) => H.recordVacation(db, f.a.id, { contactId: ali, startDate: '2025-05-04', endDate: '2025-05-18', ticketCost: '2800.00', bankAccountId: f.a.cash, ticketDate: '2025-05-02' }));
    const v = (await as(f.staff, (db) => H.listVacations(db, f.a.id))).find((x) => x.id === id)!;
    expect(v).toMatchObject({ days: 15, vacationPay: '6000.00', payFromProvision: '6000.00', ticketCost: '2800.00', ticketFromProvision: '2666.67' });   // 15 days x (12,000 / 30)
    expect(await balance('2240')).toBe('-10000.00');                         // 16,000 set aside, 6,000 paid out of it
    expect(await balance('2245')).toBe('0.00');
    expect(await balance('5226')).toBe('2800.00');
    expect(await balance('1000')).toBe('-8800.00');                          // the bank paid the vacation pay and the ticket
    const leave = (await as(f.staff, (db) => H.listLeave(db, f.a.id))).find((x) => x.contactId === ali)!;
    firstLeave = leave.id;
    expect(leave).toMatchObject({ kind: 'annual', status: 'approved', days: 15 });
    await expect(as(f.staff, (db) => H.recordVacation(db, f.a.id, { contactId: ali, startDate: '2025-05-10', endDate: '2025-05-12', ticketCost: '0' }))).rejects.toThrow(/already has leave/);
  });
  it('the next vacation is a cycle after the return; the leave cannot be cancelled once its ticket is posted; the record never changes', async () => {
    const b = (await as(f.staff, (db) => H.leaveBalances(db, f.a.id, '2025-06-30'))).find((r) => r.contactId === ali)!;
    expect(b).toMatchObject({ lastStart: '2025-05-04', lastEnd: '2025-05-18', nextDue: '2026-11-19', taken: 15 });
    await expect(as(f.staff, (db) => H.decideLeave(db, firstLeave, 'cancelled'))).rejects.toThrow(/recorded vacation/);
    await expect(owner.query(`UPDATE employee_vacations SET ticket_cost = 1 WHERE contact_id = $1`, [ali])).rejects.toThrow(/never changed/);
    await expect(owner.query(`DELETE FROM employee_vacations WHERE contact_id = $1`, [ali])).rejects.toThrow(/never changed/);
  });
  it('the month of the vacation: the vacation days come off the salary, the leave provision goes on at its normal rate, and the ticket restarts from the vacation date', async () => {
    const run = await month('2025-05-31');
    const l = await lineOf(run, ali);
    expect(l).toMatchObject({ vacationDays: 15, absence: '6000.00' });          // paid at the start, so not paid again in the salary: 12,000 x 15 / 30
    expect(l.leaveAccrual).toBe('1000.00');                                // 45 days / 18 months = 2.5 days a month x 400; held 10,000 -> 11,000 = 27.5 days
    expect(l.ticketAccrual).toBe(fromMinor(LT.ticketTarget(300000n, 18, '2025-05-04', '2025-05-31')));
    expect(await balance('2240')).toBe('-11000.00');
  });
});

describe('final settlement releases what is left of the provisions', () => {
  it('leave pay is charged to salaries, the held provisions come back to their expense accounts', async () => {
    const ticketHeld = toMinor((await owner.query(`SELECT coalesce(sum(ticket_accrual), 0)::text AS v FROM payroll_lines WHERE contact_id = $1`, [ali])).rows[0].v) - 266667n;
    expect(ticketHeld).toBeGreaterThan(0n);
    await as(f.staff, (db) => H.settle(db, ali, { leavingDate: '2025-06-30', reason: 'resignation' }));
    expect(await balance('2240')).toBe('0.00');
    expect(await balance('2245')).toBe('0.00');
    expect(await balance('5225')).toBe('6000.00');    // 17,000 set aside over the months, 11,000 released: what stays is the 15 vacation days actually paid (15 x 400)
  });
});
