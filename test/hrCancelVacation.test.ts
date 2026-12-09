// HR: cancelling a recorded vacation (its entry is reversed, the record stays), and opening provisions for staff who worked before the books (0146).
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as H from '../src/books/hrmService.js';
import * as S from '../src/books/documentsService.js';

let f: Fixture;
let sami: string, old: string;
const balance = async (c: string) =>
  (await owner.query(`SELECT coalesce(sum(l.debit - l.credit), 0)::numeric(18,2)::text AS v FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.company_id = $1 AND a.code = $2`, [f.a.id, c])).rows[0].v as string;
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
  sami = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name: 'Sami Cancel', employeeNo: 'E-301', jobTitle: 'Technician', defaultCostCentreId: f.a.headOffice }));
  old = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name: 'Old Hand', employeeNo: 'E-302', jobTitle: 'Foreman', defaultCostCentreId: f.a.headOffice }));
  await as(f.staff, (db) => H.saveProfile(db, sami, profile({ idNumber: '1000000011', leaveCycleMonths: 18, leaveCycleDays: 45, ticketCycleMonths: 18, ticketAmount: '3000.00' })));
});

describe('cancelling a recorded vacation', () => {
  let vac: string, entry: string;
  it('records a vacation first: the provision pays the vacation pay', async () => {
    await month('2025-03-31');
    vac = await as(f.staff, (db) => H.recordVacation(db, f.a.id, { contactId: sami, startDate: '2025-05-04', endDate: '2025-05-18', ticketCost: '0', bankAccountId: f.a.cash, ticketDate: '2025-04-02' }));
    entry = (await owner.query(`SELECT entry_id FROM employee_vacations WHERE id = $1`, [vac])).rows[0].entry_id;
    expect(await balance('2240')).toBe('-9000.00');
  });
  it('cancelling needs a reason; it reverses the entry, cancels the leave, and the record stays', async () => {
    await expect(as(f.staff, (db) => H.cancelVacation(db, f.a.id, vac, { reason: '  ' }))).rejects.toThrow(/Say why/);
    await as(f.staff, (db) => H.cancelVacation(db, f.a.id, vac, { reason: 'Employee stayed at work', date: '2025-04-20' }));
    expect(await balance('2240')).toBe('-15000.00');                                       // the provision is back as it was
    expect((await owner.query(`SELECT count(*)::int AS n FROM journal_entries WHERE reverses_entry_id = $1`, [entry])).rows[0].n).toBe(1);
    expect((await owner.query(`SELECT l.status FROM leave_requests l JOIN employee_vacations v ON v.leave_id = l.id WHERE v.id = $1`, [vac])).rows[0].status).toBe('cancelled');
    expect((await owner.query(`SELECT reason FROM vacation_cancellations WHERE vacation_id = $1`, [vac])).rows[0].reason).toBe('Employee stayed at work');
    expect((await owner.query(`SELECT count(*)::int AS n FROM employee_vacations WHERE id = $1`, [vac])).rows[0].n).toBe(1);
  });
  it('the salary for those days is paid again: payroll no longer takes them off', async () => {
    const run = await month('2025-05-31');
    const line = (await as(f.staff, (db) => H.getRun(db, run))).lines.find((l: { contactId: string }) => l.contactId === sami);
    expect(line).toMatchObject({ vacationDays: 0 });
  });
  it('it cannot be cancelled twice, the record cannot be changed, and a viewer cannot cancel', async () => {
    await expect(as(f.staff, (db) => H.cancelVacation(db, f.a.id, vac, { reason: 'again' }))).rejects.toThrow(/already cancelled/);
    await expect(owner.query(`UPDATE employee_vacations SET days = days WHERE id = $1`, [vac])).rejects.toThrow();
    await expect(as(f.a.clientViewer, (db) => H.cancelVacation(db, f.a.id, vac, { reason: 'x' }))).rejects.toThrow();
  });
  it('a closed month refuses the reversal and the vacation stays recorded', async () => {
    const v2 = await as(f.staff, (db) => H.recordVacation(db, f.a.id, { contactId: sami, startDate: '2025-09-01', endDate: '2025-09-05', ticketCost: '0', bankAccountId: f.a.cash, ticketDate: '2025-08-20' }));
    await owner.query(`INSERT INTO periods (company_id, start_date, end_date, locked_at) VALUES ($1, '2025-12-01', '2025-12-31', now()) ON CONFLICT DO NOTHING`, [f.a.id]);
    await expect(as(f.staff, (db) => H.cancelVacation(db, f.a.id, v2, { reason: 'late', date: '2025-12-15' }))).rejects.toThrow();
    expect((await owner.query(`SELECT count(*)::int AS n FROM vacation_cancellations WHERE vacation_id = $1`, [v2])).rows[0].n).toBe(0);
  });
});

describe('opening provisions for staff who worked before the books', () => {
  it('the opening leave and ticket provisions are kept on the profile and count as held', async () => {
    await as(f.staff, (db) => H.saveProfile(db, old, profile({ idNumber: '1000000012', joinDate: '2019-01-01', leaveCycleMonths: 18, leaveCycleDays: 45, ticketCycleMonths: 18, ticketAmount: '3000.00',
      openingLeaveProvision: '12000.00', openingTicketProvision: '2500.00' })));
    const e = await as(f.staff, (db) => H.employee(db, old));
    expect(e).toMatchObject({ openingLeaveProvision: '12000.00', openingTicketProvision: '2500.00' });
  });
  it('a vacation takes its pay from the opening provision first, so less is expensed', async () => {
    const v = await as(f.staff, (db) => H.recordVacation(db, f.a.id, { contactId: old, startDate: '2026-01-04', endDate: '2026-01-18', ticketCost: '2000', bankAccountId: f.a.cash, ticketDate: '2026-01-02' }));
    const r = (await owner.query(`SELECT pay_from_provision::text AS p, ticket_from_provision::text AS t FROM employee_vacations WHERE id = $1`, [v])).rows[0];
    expect(r.t).toBe('2000.00');                              // the whole ticket came out of the 2,500 held
    expect(Number(r.p)).toBeGreaterThan(0);
  });
  it('a negative opening provision is refused', async () => {
    await expect(as(f.staff, (db) => H.saveProfile(db, old, profile({ idNumber: '1000000012', openingLeaveProvision: '-5' })))).rejects.toThrow();
  });
});
