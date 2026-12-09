// A vacation is asked for by HR, approved for posting by the finance step, then approved by the owner step, and only then posted (0140).
// Also: a job title that needs a module (Salesman needs CRM) has no access once the module is off.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as H from '../src/books/hrmService.js';
import * as S from '../src/books/documentsService.js';
import { cleanLimits } from '../src/books/roleLimits.js';

let f: Fixture;
let sami: string, hr: string, own: string;
const balance = async (c: string) =>
  (await owner.query(`SELECT coalesce(sum(l.debit - l.credit), 0)::numeric(18,2)::text AS v FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.company_id = $1 AND a.code = $2`, [f.a.id, c])).rows[0].v as string;
const giveTitle = (user: string, title: string) => owner.query(
  `UPDATE memberships SET client_role_id = (SELECT id FROM client_roles WHERE firm_id = $3 AND name = $1 AND default_for IS NULL) WHERE user_id = $2 AND company_id = $4`, [title, user, f.firmId, f.a.id]);
const input = () => ({ contactId: sami, startDate: '2025-05-04', endDate: '2025-05-18', ticketCost: '0', bankAccountId: f.a.cash, ticketDate: '2025-05-01' });
const requests = async (user: string) => (await as(user, (db) => H.listVacationRequests(db, f.a.id))).requests as unknown as { id: string; status: string; canDecide: boolean; canCancel: boolean; vacationId: string | null }[];
const decide = (user: string, id: string, action: string, reason?: string) => as(user, (db) => H.decideVacationRequest(db, id, action, reason));
const vacations = async () => (await owner.query('SELECT count(*)::int AS n FROM employee_vacations WHERE company_id = $1', [f.a.id])).rows[0].n as number;

beforeAll(async () => {
  f = await seed();
  await owner.query(`UPDATE accounts SET is_bank = true WHERE id = $1`, [f.a.cash]);
  for (const [c, name, type, cc] of [['1150', 'Employee loans and advances', 'asset', false], ['2210', 'Salaries payable', 'liability', false], ['2220', 'Social insurance payable', 'liability', false],
    ['2230', 'End of service provision', 'liability', false], ['5200', 'Salaries', 'expense', true], ['5210', 'Social insurance', 'expense', false], ['5220', 'End of service benefits', 'expense', false]] as const)
    await owner.query(`INSERT INTO accounts (company_id, code, name, type, cost_centre_required) VALUES ($1,$2,$3,$4,$5)`, [f.a.id, c, name, type, cc]);
  await owner.query('SELECT add_hr_provision_accounts($1)', [f.a.id]);
  sami = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name: 'Sami Al Otaibi', employeeNo: 'E-301', jobTitle: 'Technician', defaultCostCentreId: f.a.headOffice }));
  await as(f.staff, (db) => H.saveProfile(db, sami, { nationality: 'SA', joinDate: '2024-01-01', basic: '9000.00', housing: '2250.00', transport: '750.00', insuranceRegistered: '2020-01-01', idNumber: '1000000301', leaveCycleMonths: 18, leaveCycleDays: 45 }));
  // an HR person asks, the client accountant is the finance step, another client user is the owner step (job titles belong to client users)
  for (const [name, kind] of [['Hana HR', 'hr'], ['Omar Owner', 'own']] as const) {
    const id = (await owner.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', $2, $3, 'x') RETURNING id`, [f.firmId, name, `${kind}.${Math.random().toString(36).slice(2)}@example.com`])).rows[0].id as string;
    await owner.query(`INSERT INTO memberships (user_id, company_id, role) VALUES ($1, $2, 'client_accountant')`, [id, f.a.id]);
    if (kind === 'hr') hr = id; else own = id;
  }
  await giveTitle(hr, 'HR');
  await giveTitle(f.a.clientAccountant, 'Finance');
  await giveTitle(own, 'Owner');
});

describe('the job titles', () => {
  it('Finance is the finance step and Owner is the owner step; HR is neither', async () => {
    const step = async (u: string) => (await as(u, (db) => H.vacationAccess(db, f.a.id))).step;
    expect(await step(f.a.clientAccountant)).toBe('finance');
    expect(await step(own)).toBe('owner');
    expect(await step(hr)).toBeNull();
    expect(await step(f.staff)).toBeNull();
  });
  it('the approval step is kept as a role limit, and nothing else', () => {
    expect(cleanLimits({ vacationApproval: 'owner' })).toEqual({ vacationApproval: 'owner' });
    expect(cleanLimits({ vacationApproval: 'finance' })).toEqual({ vacationApproval: 'finance' });
    expect(cleanLimits({ vacationApproval: 'anyone' })).toEqual({});
  });
});

describe('a vacation needs finance and then the owner', () => {
  it('asking posts nothing and changes no leave', async () => {
    const before = { ...await Promise.all(['2240', '5225'].map(balance)) };
    const id = await as(hr, (db) => H.requestVacation(db, f.a.id, input()));
    expect(await vacations()).toBe(0);
    expect(await balance('2240')).toBe(before[0]);
    expect((await owner.query(`SELECT count(*)::int AS n FROM leave_requests WHERE contact_id = $1`, [sami])).rows[0].n).toBe(0);
    const mine = (await requests(hr)).find((r) => r.id === id)!;
    expect(mine.status).toBe('requested');
    expect(mine.canDecide).toBe(false);   // the one who asked cannot decide
    expect(mine.canCancel).toBe(true);
  });

  it('the owner cannot approve before finance has, and finance cannot approve the vacation itself', async () => {
    const id = (await requests(hr))[0]!.id;
    await expect(decide(own, id, 'approve')).rejects.toThrow();             // owner first: refused (it is not at the owner step)
    expect((await requests(own))[0]!.canDecide).toBe(false);
    expect((await requests(f.a.clientAccountant))[0]!.canDecide).toBe(true);
  });

  it('the person who asked cannot approve their own request, nor can an HR person or a reviewer', async () => {
    const id = (await requests(hr))[0]!.id;
    await expect(decide(hr, id, 'approve')).rejects.toThrow();
    await expect(decide(f.reviewer, id, 'approve')).rejects.toThrow();
    await expect(decide(f.staff, id, 'approve')).rejects.toThrow();
  });

  it('finance approves it for posting: still nothing is posted', async () => {
    const id = (await requests(hr))[0]!.id;
    await decide(f.a.clientAccountant, id, 'approve');
    expect((await requests(hr))[0]!.status).toBe('finance_approved');
    expect(await vacations()).toBe(0);
    expect((await requests(f.a.clientAccountant))[0]!.canDecide).toBe(false);     // finance's step is done
    expect((await requests(own))[0]!.canDecide).toBe(true);
  });

  it('finance cannot also give the owner approval', async () => {
    const id = (await requests(hr))[0]!.id;
    await expect(decide(f.a.clientAccountant, id, 'approve')).rejects.toThrow();
    expect(await vacations()).toBe(0);
  });

  it('the owner approves the vacation: the leave is approved and the vacation pay is posted', async () => {
    const id = (await requests(hr))[0]!.id;
    await decide(own, id, 'approve');
    const r = (await requests(own))[0]!;
    expect(r.status).toBe('approved');
    expect(r.vacationId).not.toBeNull();
    expect(await vacations()).toBe(1);
    expect((await owner.query(`SELECT status FROM leave_requests WHERE contact_id = $1`, [sami])).rows[0].status).toBe('approved');
    expect(await balance('5225')).toBe('6000.00');            // 15 days x 400, no provision yet
  });

  it('a closed request cannot be decided again', async () => {
    const id = (await requests(hr))[0]!.id;
    await expect(decide(own, id, 'approve')).rejects.toThrow(/closed/i);
    await expect(decide(hr, id, 'cancel')).rejects.toThrow(/closed/i);
  });
});

describe('nobody approves their own request', () => {
  it('a finance person who asks for a vacation cannot approve it for posting', async () => {
    const id = await as(f.a.clientAccountant, (db) => H.requestVacation(db, f.a.id, { ...input(), startDate: '2026-03-01', endDate: '2026-03-05' }));
    await expect(decide(f.a.clientAccountant, id, 'approve')).rejects.toThrow(/own request/i);
    await decide(hr, id, 'cancel').catch(() => {});                                   // not theirs: refused
    await decide(f.a.clientAccountant, id, 'cancel');
  });
});

describe('rejecting and cancelling', () => {
  it('a rejection needs a reason and posts nothing', async () => {
    const id = await as(hr, (db) => H.requestVacation(db, f.a.id, { ...input(), startDate: '2025-09-01', endDate: '2025-09-10' }));
    await expect(decide(f.a.clientAccountant, id, 'reject')).rejects.toThrow(/why/i);
    await decide(f.a.clientAccountant, id, 'reject', 'Busy month');
    const r = (await requests(hr)).find((x) => x.id === id)!;
    expect(r.status).toBe('rejected');
    expect(await vacations()).toBe(1);
  });
  it('the owner can reject after finance approved, and the asker can cancel only their own open request', async () => {
    const id = await as(hr, (db) => H.requestVacation(db, f.a.id, { ...input(), startDate: '2025-10-01', endDate: '2025-10-05' }));
    await decide(f.a.clientAccountant, id, 'approve');
    await decide(own, id, 'reject', 'Not now');
    expect((await requests(hr)).find((x) => x.id === id)!.status).toBe('rejected');
    const id2 = await as(hr, (db) => H.requestVacation(db, f.a.id, { ...input(), startDate: '2025-11-01', endDate: '2025-11-05' }));
    await expect(decide(f.a.clientAccountant, id2, 'cancel')).rejects.toThrow();   // not their request
    await decide(hr, id2, 'cancel');
    expect((await requests(hr)).find((x) => x.id === id2)!.status).toBe('cancelled');
    expect(await vacations()).toBe(1);
  });
  it('two open requests for the same days are refused', async () => {
    await as(hr, (db) => H.requestVacation(db, f.a.id, { ...input(), startDate: '2025-12-01', endDate: '2025-12-10' }));
    await expect(as(hr, (db) => H.requestVacation(db, f.a.id, { ...input(), startDate: '2025-12-05', endDate: '2025-12-15' }))).rejects.toThrow(/already/i);
  });
});

describe('the same person cannot be both approvers', () => {
  it('a person who holds the finance step cannot also give the owner approval for a request they approved', async () => {
    // make the client accountant's title the owner step as well: the database still refuses, because they approved it for posting
    const id = await as(hr, (db) => H.requestVacation(db, f.a.id, { ...input(), startDate: '2026-01-04', endDate: '2026-01-08' }));
    await decide(f.a.clientAccountant, id, 'approve');
    await owner.query(`UPDATE client_roles SET limits = limits || '{"vacationApproval":"owner"}'::jsonb WHERE firm_id = $1 AND name = 'Finance'`, [f.firmId]);
    await expect(decide(f.a.clientAccountant, id, 'approve')).rejects.toThrow();
    expect((await requests(hr)).find((x) => x.id === id)!.status).toBe('finance_approved');
    await owner.query(`UPDATE client_roles SET limits = limits || '{"vacationApproval":"finance"}'::jsonb WHERE firm_id = $1 AND name = 'Finance'`, [f.firmId]);
  });
  it('the database refuses a write that skips a step', async () => {
    const id = (await owner.query(`SELECT id FROM vacation_requests WHERE status = 'requested' LIMIT 1`)).rows[0]?.id as string | undefined;
    if (id) await expect(owner.query(`UPDATE vacation_requests SET status = 'approved' WHERE id = $1`, [id])).rejects.toThrow();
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
