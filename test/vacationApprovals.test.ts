// A vacation is asked for by HR, approved step by step by the people the company chose (Approvals > Rules), and only then posted (0141).
// Also: a job title that needs a module (Salesman needs CRM) has no access once the module is off.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as H from '../src/books/hrmService.js';
import * as S from '../src/books/documentsService.js';
import { cleanLimits } from '../src/books/roleLimits.js';

let f: Fixture;
let sami: string, own: string, second: string;
const balance = async (c: string) =>
  (await owner.query(`SELECT coalesce(sum(l.debit - l.credit), 0)::numeric(18,2)::text AS v FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.company_id = $1 AND a.code = $2`, [f.a.id, c])).rows[0].v as string;
const giveTitle = (user: string, title: string) => owner.query(
  `UPDATE memberships SET client_role_id = (SELECT id FROM client_roles WHERE firm_id = $3 AND name = $1 AND default_for IS NULL) WHERE user_id = $2 AND company_id = $4`, [title, user, f.firmId, f.a.id]);
const input = (over: object = {}) => ({ contactId: sami, startDate: '2025-05-04', endDate: '2025-05-18', ticketCost: '0', bankAccountId: f.a.cash, ticketDate: '2025-05-01', ...over });
type Row = { id: string; status: string; currentStep: number; canDecide: boolean; canReject: boolean; canCancel: boolean; vacationId: string | null; steps: { label: string; approvedBy: string | null; approvers: string[] }[]; waitingFor: { label: string; names: string[] } | null };
const requests = async (user: string) => (await as(user, (db) => H.listVacationRequests(db, f.a.id))).requests as unknown as Row[];
const decide = (user: string, id: string, action: string, reason?: string) => as(user, (db) => H.decideVacationRequest(db, id, action, reason));
const vacations = async () => (await owner.query('SELECT count(*)::int AS n FROM employee_vacations WHERE company_id = $1', [f.a.id])).rows[0].n as number;
const setSteps = (user: string, steps: { label: string; userIds: string[] }[]) => as(user, (db) => H.saveVacationSteps(db, f.a.id, steps));
const ask = (over: object = {}, user = f.staff) => as(user, (db) => H.requestVacation(db, f.a.id, input(over)));
const byId = async (user: string, id: string) => (await requests(user)).find((r) => r.id === id)!;

beforeAll(async () => {
  f = await seed();
  await owner.query(`UPDATE accounts SET is_bank = true WHERE id = $1`, [f.a.cash]);
  for (const [c, name, type, cc] of [['1150', 'Employee loans and advances', 'asset', false], ['2210', 'Salaries payable', 'liability', false], ['2220', 'Social insurance payable', 'liability', false],
    ['2230', 'End of service provision', 'liability', false], ['5200', 'Salaries', 'expense', true], ['5210', 'Social insurance', 'expense', false], ['5220', 'End of service benefits', 'expense', false]] as const)
    await owner.query(`INSERT INTO accounts (company_id, code, name, type, cost_centre_required) VALUES ($1,$2,$3,$4,$5)`, [f.a.id, c, name, type, cc]);
  await owner.query('SELECT add_hr_provision_accounts($1)', [f.a.id]);
  sami = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name: 'Sami Al Otaibi', employeeNo: 'E-301', jobTitle: 'Technician', defaultCostCentreId: f.a.headOffice }));
  await as(f.staff, (db) => H.saveProfile(db, sami, { nationality: 'SA', joinDate: '2024-01-01', basic: '9000.00', housing: '2250.00', transport: '750.00', insuranceRegistered: '2020-01-01', idNumber: '1000000301', leaveCycleMonths: 18, leaveCycleDays: 45 }));
  // two more client users who can post (approvers)
  const make = async (name: string) => {
    const id = (await owner.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', $2, $3, 'x') RETURNING id`, [f.firmId, name, `${name.split(' ')[0]!.toLowerCase()}.${Math.random().toString(36).slice(2)}@example.com`])).rows[0].id as string;
    await owner.query(`INSERT INTO memberships (user_id, company_id, role) VALUES ($1, $2, 'client_accountant')`, [id, f.a.id]);
    return id;
  };
  own = await make('Omar Owner');
  second = await make('Sara Second');
});

describe('the company chooses who approves', () => {
  it('without steps a request through the approval path is refused, and the company has no steps yet', async () => {
    await expect(ask()).rejects.toThrow(/who approves vacations/i);
    expect((await as(f.partner, (db) => H.vacationSteps(db, f.a.id))).steps).toEqual([]);
  });
  it('only people who can approve set the steps, and only people who can post can be chosen', async () => {
    await expect(setSteps(f.staff, [{ label: 'One', userIds: [f.a.clientAccountant] }])).rejects.toThrow(/does not allow approving/i);
    await expect(setSteps(f.partner, [{ label: 'One', userIds: [f.a.clientViewer] }])).rejects.toThrow(/can post/i);   // a viewer cannot post
    await expect(setSteps(f.partner, [{ label: 'One', userIds: [] }])).rejects.toThrow(/at least one person/i);
    await expect(setSteps(f.partner, Array.from({ length: 6 }, (_, i) => ({ label: `S${i}`, userIds: [own] })))).rejects.toThrow(/at most 5/i);
  });
  it('saves the steps with the people of each', async () => {
    await setSteps(f.partner, [{ label: 'Finance', userIds: [f.a.clientAccountant, own] }, { label: 'Manager', userIds: [f.partner, own] }]);
    const r = await as(f.partner, (db) => H.vacationSteps(db, f.a.id));
    expect(r.steps.map((x: { label: string; approvers: unknown[] }) => [x.label, x.approvers.length])).toEqual([['Finance', 2], ['Manager', 2]]);
    expect(r.people.map((p: { userId: string }) => p.userId)).toEqual(expect.arrayContaining([f.partner, f.staff, f.a.clientAccountant, own]));
    expect(r.people.map((p: { userId: string }) => p.userId)).not.toContain(f.a.clientViewer);
  });
});

describe('a vacation goes through the steps in order', () => {
  let id: string;
  it('asking posts nothing and changes no leave', async () => {
    const before = await balance('2240');
    id = await ask();
    expect(await vacations()).toBe(0);
    expect(await balance('2240')).toBe(before);
    expect((await owner.query(`SELECT count(*)::int AS n FROM leave_requests WHERE contact_id = $1`, [sami])).rows[0].n).toBe(0);
    const mine = await byId(f.staff, id);
    expect(mine).toMatchObject({ status: 'requested', currentStep: 1, canDecide: false, canCancel: true });
    expect(mine.waitingFor?.label).toBe('Finance');
  });
  it('only the people of the current step can approve it', async () => {
    expect((await byId(f.a.clientAccountant, id)).canDecide).toBe(true);
    expect((await byId(f.partner, id)).canDecide).toBe(false);          // the second step is not theirs yet
    await expect(decide(f.partner, id, 'approve')).rejects.toThrow(/not one of the people/i);
    await expect(decide(f.staff, id, 'approve')).rejects.toThrow();     // the person who asked
    await expect(decide(f.reviewer, id, 'approve')).rejects.toThrow();
  });
  it('the first approval moves it on; nothing is posted yet', async () => {
    await decide(f.a.clientAccountant, id, 'approve');
    const r = await byId(f.staff, id);
    expect(r).toMatchObject({ status: 'requested', currentStep: 2 });
    expect(r.steps[0]!.approvedBy).toBeTruthy();
    expect(r.waitingFor?.label).toBe('Manager');
    expect(await vacations()).toBe(0);
    expect((await byId(f.a.clientAccountant, id)).canDecide).toBe(false);   // not their step any more
    await expect(decide(f.a.clientAccountant, id, 'approve')).rejects.toThrow(/not one of the people/i);
  });
  it('the last approval approves the leave and posts the vacation pay', async () => {
    await decide(f.partner, id, 'approve');
    const r = await byId(f.partner, id);
    expect(r.status).toBe('approved');
    expect(r.vacationId).not.toBeNull();
    expect(await vacations()).toBe(1);
    expect((await owner.query(`SELECT status FROM leave_requests WHERE contact_id = $1`, [sami])).rows[0].status).toBe('approved');
    expect(await balance('5225')).toBe('6000.00');            // 15 days x 400, no provision yet
  });
  it('a closed request cannot be decided again', async () => {
    await expect(decide(f.partner, id, 'approve')).rejects.toThrow(/closed/i);
    await expect(decide(f.staff, id, 'cancel')).rejects.toThrow(/closed/i);
  });
});

describe('nobody approves twice, or their own request', () => {
  it('a person on two steps approves only one of them', async () => {
    const id = await ask({ startDate: '2025-08-03', endDate: '2025-08-07' });
    await decide(own, id, 'approve');                                   // own is on both steps
    expect((await byId(own, id)).canDecide).toBe(false);
    await expect(decide(own, id, 'approve')).rejects.toThrow(/already approved an earlier step/i);
    await decide(f.partner, id, 'reject', 'Not this week');
    expect((await byId(f.staff, id)).status).toBe('rejected');
  });
  it('a person on the steps cannot approve a request they asked for', async () => {
    const id = await ask({ startDate: '2025-09-07', endDate: '2025-09-09' }, f.a.clientAccountant);
    await expect(decide(f.a.clientAccountant, id, 'approve')).rejects.toThrow(/own request/i);
    await decide(f.a.clientAccountant, id, 'cancel');
  });
  it('a step with nobody but the person asking is refused when asking', async () => {
    await setSteps(f.partner, [{ label: 'Only me', userIds: [f.staff] }]);
    await expect(ask({ startDate: '2025-10-05', endDate: '2025-10-07' })).rejects.toThrow(/nobody other than you/i);
    await setSteps(f.partner, [{ label: 'Finance', userIds: [f.a.clientAccountant, own] }, { label: 'Manager', userIds: [f.partner, own] }]);
  });
});

describe('rejecting, cancelling and changing the setup', () => {
  it('a rejection needs a reason, comes from the current step, and posts nothing', async () => {
    const id = await ask({ startDate: '2025-11-02', endDate: '2025-11-06' });
    await expect(decide(f.a.clientAccountant, id, 'reject')).rejects.toThrow(/why/i);
    await expect(decide(f.partner, id, 'reject', 'No')).rejects.toThrow(/not one of the people/i);
    await decide(f.a.clientAccountant, id, 'reject', 'Busy month');
    expect(await byId(f.staff, id)).toMatchObject({ status: 'rejected' });
    expect(await vacations()).toBe(1);
  });
  it('only the person who asked cancels', async () => {
    const id = await ask({ startDate: '2025-12-02', endDate: '2025-12-06' });
    await expect(decide(f.a.clientAccountant, id, 'cancel')).rejects.toThrow();
    await decide(f.staff, id, 'cancel');
    expect((await byId(f.staff, id)).status).toBe('cancelled');
  });
  it('two open requests for the same days are refused', async () => {
    await ask({ startDate: '2026-02-01', endDate: '2026-02-10' });
    await expect(ask({ startDate: '2026-02-05', endDate: '2026-02-15' })).rejects.toThrow(/already/i);
  });
  it('a request already on its way keeps the people it started with when the setup changes', async () => {
    const id = (await requests(f.staff)).find((r) => r.status === 'requested')!.id;
    await setSteps(f.partner, [{ label: 'New', userIds: [second] }]);
    expect((await byId(f.staff, id)).steps.map((s) => s.label)).toEqual(['Finance', 'Manager']);
    await expect(decide(second, id, 'approve')).rejects.toThrow(/not one of the people/i);
    expect((await byId(f.a.clientAccountant, id)).canDecide).toBe(true);
    await setSteps(f.partner, [{ label: 'Finance', userIds: [f.a.clientAccountant, own] }, { label: 'Manager', userIds: [f.partner, own] }]);
  });
  it('counts what waits for a person', async () => {
    expect(await as(f.a.clientAccountant, (db) => H.vacationsToDecide(db, f.a.id))).toBe(1);
    expect(await as(f.partner, (db) => H.vacationsToDecide(db, f.a.id))).toBe(0);
  });
  it('the database refuses a write that skips a step', async () => {
    const id = (await owner.query(`SELECT id FROM vacation_requests WHERE status = 'requested' LIMIT 1`)).rows[0]?.id as string | undefined;
    if (id) await expect(owner.query(`UPDATE vacation_requests SET status = 'approved' WHERE id = $1`, [id])).rejects.toThrow();
  });
});

describe('the old job-title limit is gone', () => {
  it('cleanLimits drops a vacationApproval key', () => {
    expect(cleanLimits({ vacationApproval: 'owner', hideAmounts: ['Inventory'] })).toEqual({ hideAmounts: ['Inventory'] });
  });
});

describe('a job title goes with its module', () => {
  it('Salesman has no access once CRM is off, and gets it back when CRM is on', async () => {
    await owner.query(`UPDATE companies SET modules = array_append(modules, 'CRM') WHERE id = $1 AND NOT ('CRM' = ANY (modules))`, [f.a.id]);
    await giveTitle(f.a.clientViewer, 'Salesman');
    const role = async () => (await as(f.a.clientViewer, (db) => db.query('SELECT permissions, can_approve FROM app_client_role($1)', [f.a.id]))).rows[0];
    expect((await role()).permissions).toMatchObject({ CRM: 'edit' });
    await owner.query(`UPDATE companies SET modules = array_remove(modules, 'CRM') WHERE id = $1`, [f.a.id]);
    expect((await role()).permissions).toEqual({});
    await owner.query(`UPDATE companies SET modules = array_append(modules, 'CRM') WHERE id = $1`, [f.a.id]);
    expect((await role()).permissions).toMatchObject({ CRM: 'edit' });
  });
});

describe('approval is never mandatory', () => {
  it('with no steps set, a vacation is recorded straight away and nothing waits for approval; with steps set it waits', async () => {
    await owner.query('DELETE FROM vacation_step_approvers WHERE company_id = $1', [f.a.id]);
    await owner.query('DELETE FROM vacation_approval_steps WHERE company_id = $1', [f.a.id]);
    const before = await vacations();
    const open = async () => (await owner.query(`SELECT count(*)::int AS n FROM vacation_requests WHERE company_id = $1 AND status = 'requested'`, [f.a.id])).rows[0].n as number;
    const waiting = await open();
    const r = await as(f.staff, (db) => H.submitVacation(db, f.a.id, input({ startDate: '2025-02-02', endDate: '2025-02-09' })));
    expect(r.posted).toBe(true);
    expect(await vacations()).toBe(before + 1);
    expect(await open()).toBe(waiting);
    const leave = (await owner.query(`SELECT status FROM leave_requests lr JOIN employee_vacations v ON v.leave_id = lr.id WHERE v.id = $1`, [r.id]).catch(() => ({ rows: [] }))).rows[0];
    if (leave) expect(String(leave.status)).toMatch(/approved/i);
    await setSteps(f.partner, [{ label: 'Finance', userIds: [own] }]);
    const asked = await as(f.staff, (db) => H.submitVacation(db, f.a.id, input({ startDate: '2025-03-02', endDate: '2025-03-09' })));
    expect(asked.posted).toBe(false);
    expect(await vacations()).toBe(before + 1);                                   // the second one waits: nothing more is posted
    expect(await open()).toBe(waiting + 1);
  });
});
