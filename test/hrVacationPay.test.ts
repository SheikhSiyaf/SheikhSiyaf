// HR: a vacation booked before it starts, the family on the air ticket (added at entry, edited later), and the payslip's vacation days (0139).
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as H from '../src/books/hrmService.js';
import * as S from '../src/books/documentsService.js';

let f: Fixture;
let sami: string, huda: string;
const balance = async (c: string) =>
  (await owner.query(`SELECT coalesce(sum(l.debit - l.credit), 0)::numeric(18,2)::text AS v FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.company_id = $1 AND a.code = $2`, [f.a.id, c])).rows[0].v as string;
const lineOf = async (runId: string, contact: string) => (await as(f.staff, (db) => H.getRun(db, runId))).lines.find((l: { contactId: string }) => l.contactId === contact);
const month = async (periodEnd: string) => {
  const id = await as(f.staff, (db) => H.prepareRun(db, f.a.id, periodEnd));
  await as(f.staff, (db) => H.postRun(db, id));
  return id;
};
const profile = (extra: Record<string, unknown>) => ({ nationality: 'SA', joinDate: '2024-01-01', basic: '9000.00', housing: '2250.00', transport: '750.00', insuranceRegistered: '2020-01-01', ...extra });

beforeAll(async () => {
  f = await seed();
  await owner.query(`UPDATE accounts SET is_bank = true WHERE id = $1`, [f.a.cash]);
  for (const [c, name, type, cc] of [['1150', 'Employee loans and advances', 'asset', false], ['2210', 'Salaries payable', 'liability', false], ['2220', 'Social insurance payable', 'liability', false],
    ['2230', 'End of service provision', 'liability', false], ['5200', 'Salaries', 'expense', true], ['5210', 'Social insurance', 'expense', false], ['5220', 'End of service benefits', 'expense', false]] as const)
    await owner.query(`INSERT INTO accounts (company_id, code, name, type, cost_centre_required) VALUES ($1,$2,$3,$4,$5)`, [f.a.id, c, name, type, cc]);
  await owner.query('SELECT add_hr_provision_accounts($1)', [f.a.id]);
  sami = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name: 'Sami Al Otaibi', employeeNo: 'E-201', jobTitle: 'Technician', defaultCostCentreId: f.a.headOffice }));
  huda = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name: 'Huda Al Zahrani', employeeNo: 'E-202', jobTitle: 'Nurse', defaultCostCentreId: f.a.headOffice }));
  await as(f.staff, (db) => H.saveProfile(db, sami, profile({ idNumber: '1000000001', leaveCycleMonths: 18, leaveCycleDays: 45 })));
});

describe('a vacation recorded before it starts', () => {
  it('pays out of the provision now; the provision follows the days still to come, so it does not grow back', async () => {
    await month('2025-03-31');                                                          // 15 months: 37.5 days x 400 = 15,000 set aside
    expect(await balance('2240')).toBe('-15000.00');
    await as(f.staff, (db) => H.recordVacation(db, f.a.id, { contactId: sami, startDate: '2025-05-04', endDate: '2025-05-18', ticketCost: '0', bankAccountId: f.a.cash, ticketDate: '2025-04-02' }));
    expect(await balance('2240')).toBe('-9000.00');                                     // 15 days x 400 paid
    const run = await month('2025-04-30');
    const l = await lineOf(run, sami);
    expect(l).toMatchObject({ vacationDays: 0, leaveAccrual: '1000.00' });              // 40 days earned - 15 still to come = 25 days = 10,000 owed, 9,000 held
    expect(await balance('2240')).toBe('-10000.00');
  });
  it('a vacation starting inside the month: the salary for those days is taken off and only that month', async () => {
    const run = await month('2025-05-31');
    expect(await lineOf(run, sami)).toMatchObject({ vacationDays: 15, absence: '6000.00', leaveAccrual: '1000.00' });
    const june = await as(f.staff, (db) => H.prepareRun(db, f.a.id, '2025-06-30'));
    expect(await lineOf(june, sami)).toMatchObject({ vacationDays: 0, absence: '0.00' });      // the salary starts again on the return day
  });
  it('a vacation for a person with no contract terms is all expense (nothing was set aside)', async () => {
    const lee = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name: 'Lee Plain', employeeNo: 'E-203', jobTitle: 'Clerk', defaultCostCentreId: f.a.headOffice }));
    await as(f.staff, (db) => H.saveProfile(db, lee, profile({ idNumber: '1000000003', basic: '3000.00', housing: '0', transport: '0' })));
    const before = await balance('5225');
    await as(f.staff, (db) => H.recordVacation(db, f.a.id, { contactId: lee, startDate: '2025-08-01', endDate: '2025-08-10', ticketCost: '0', bankAccountId: f.a.cash, ticketDate: '2025-07-20' }));
    expect(await balance('5225')).toBe((Number(before) + 1000).toFixed(2));              // 10 days x (3,000 / 30)
  });
});

describe('family on the air ticket', () => {
  it('is entered with the employee; the provision uses the total, and it is edited later', async () => {
    await as(f.staff, (db) => H.saveProfile(db, huda, profile({ idNumber: '1000000002', ticketCycleMonths: 18, ticketAmount: '3000.00', ticketFamily: true,
      family: [{ name: 'Khalid', relation: 'spouse', ticketAmount: '2000.00' }, { name: 'Noor', relation: 'child', ticketAmount: '1000.00' }] })));
    const e = await as(f.staff, (db) => H.employee(db, huda));
    expect(e).toMatchObject({ ticketFamily: true, familyTickets: '3000.00' });
    expect(e.family.map((m: { name: string }) => m.name)).toEqual(['Khalid', 'Noor']);
    const b = (await as(f.staff, (db) => H.leaveBalances(db, f.a.id, '2025-06-30'))).find((r) => r.contactId === huda)!;
    expect(b.ticketAmount).toBe('6000.00');                                             // 3,000 for the employee + 3,000 for the family
    // later: the child is removed and the spouse's ticket changes
    await as(f.staff, (db) => H.saveProfile(db, huda, profile({ idNumber: '1000000002', ticketCycleMonths: 18, ticketAmount: '3000.00', ticketFamily: true, family: [{ name: 'Khalid', relation: 'spouse', ticketAmount: '2500.00' }] })));
    expect((await as(f.staff, (db) => H.employee(db, huda))).familyTickets).toBe('2500.00');
    // unticking the box removes the family from the provision
    await as(f.staff, (db) => H.saveProfile(db, huda, profile({ idNumber: '1000000002', ticketCycleMonths: 18, ticketAmount: '3000.00', ticketFamily: false })));
    expect(await as(f.staff, (db) => H.employee(db, huda))).toMatchObject({ ticketFamily: false, familyTickets: '0.00', family: [] });
  });
  it('the ticket provision counts the family: a full cycle of 6,000 (employee 3,000 and family 3,000)', async () => {
    await as(f.staff, (db) => H.saveProfile(db, huda, profile({ idNumber: '1000000002', ticketCycleMonths: 18, ticketAmount: '3000.00', ticketFamily: true,
      family: [{ name: 'Khalid', relation: 'spouse', ticketAmount: '2000.00' }, { name: 'Noor', relation: 'child', ticketAmount: '1000.00' }] })));
    const run = await as(f.staff, (db) => H.prepareRun(db, f.a.id, '2025-06-30'));
    expect((await lineOf(run, huda)).ticketAccrual).toBe('6000.00');
  });
  it('a family member needs a name and a relationship; other companies and view-only users cannot read or change them', async () => {
    const base = profile({ idNumber: '1000000002', ticketCycleMonths: 18, ticketAmount: '3000.00', ticketFamily: true });
    await expect(as(f.staff, (db) => H.saveProfile(db, huda, { ...base, family: [{ name: ' ', relation: 'child', ticketAmount: '1' }] }))).rejects.toThrow(/name of each family member/);
    await expect(as(f.staff, (db) => H.saveProfile(db, huda, { ...base, family: [{ name: 'X', relation: 'cousin', ticketAmount: '1' }] }))).rejects.toThrow(/related/);
    await expect(as(f.a.clientViewer, (db) => H.saveProfile(db, huda, { ...base, family: [] }))).rejects.toThrow();
    const rows = (await as(f.b.clientAccountant, (db) => db.query('SELECT 1 FROM employee_family_tickets WHERE contact_id = $1', [huda]))).rows;
    expect(rows).toHaveLength(0);
  });
  it('the family list is audited', async () => {
    const n = (await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE table_name = 'employee_family_tickets'`)).rows[0].n;
    expect(n).toBeGreaterThan(0);
  });
});
