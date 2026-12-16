// Roles, step R4: the administrator names WHO decides each kind of approval (0169). Naming nobody is exactly as before; naming people narrows who decides; the narrowing is enforced in
// the database (not only by the screens); it never lets a person approve who could not approve before; and it never leaves a request with nobody able to decide it.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as A from '../src/books/approvalsService.js';

let f: Fixture;
let supplier: string, financeA: string, financeB: string, role: string;

const mkApprover = async (name: string, firm: string, companyId: string) => {
  const id = (await owner.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', $2, $3, 'x') RETURNING id`, [firm, name, `${name.replace(/\W/g, '').toLowerCase()}.${Date.now()}@example.com`])).rows[0].id;
  await owner.query(`INSERT INTO memberships (user_id, company_id, role, client_role_id) VALUES ($1, $2, 'client_viewer', $3)`, [id, companyId, role]);
  return id as string;
};
const bill = (amount: string) => as(f.a.clientAccountant, (db) => S.saveDraft(db, f.a.id, { type: 'bill', contactId: supplier, issueDate: '2026-11-01', dueDate: '2026-11-30',
  lines: [{ description: 'Steel', quantity: '1', unitPrice: amount, accountId: f.a.rent, vatCode: 'standard' }] }));
const newRequest = async (amount = '500.00') => { const d = await bill(amount); return as(f.a.clientAccountant, (db) => A.requestDocument(db, d, 'R4 test')); };
const name = (kind: 'bill' | 'payment' | 'credit_note', ids: string[]) => as(f.reviewer, (db) => A.saveRule(db, f.a.id, { kind, threshold: '0', active: false, approverIds: ids }));
const named = async (kind: string) => (await owner.query(`SELECT user_id FROM approval_rule_approvers WHERE company_id = $1 AND kind = $2`, [f.a.id, kind])).rows.map((r) => r.user_id as string);

beforeAll(async () => {
  f = await seed();
  for (const [c, n, t] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability']] as const) {
    await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [f.a.id, c, n, t]);
  }
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Najd Wholesale' }));
  const firm = (await owner.query('SELECT firm_id FROM companies WHERE id = $1', [f.a.id])).rows[0].firm_id;
  role = (await owner.query(`INSERT INTO client_roles (firm_id, name, permissions, can_approve) VALUES ($1, $2, $3, true) RETURNING id`, [firm, `R4 approver ${Date.now()}`, JSON.stringify({ Purchases: 'view' })])).rows[0].id;
  financeA = await mkApprover('Finance A', firm, f.a.id);
  financeB = await mkApprover('Finance B', firm, f.a.id);
});

describe('nobody named: exactly as before', () => {
  it('any person who may approve decides, and the rules answer lists the people who could be chosen', async () => {
    const r = await as(f.reviewer, (db) => A.rules(db, f.a.id));
    expect(r.rules.every((x) => (x as { approvers: unknown[] }).approvers.length === 0)).toBe(true);
    const ids = (r.candidates as { userId: string }[]).map((c) => c.userId);
    expect(ids).toEqual(expect.arrayContaining([financeA, financeB]));
    expect(ids).not.toContain(f.a.clientViewer);   // a title without "may approve" cannot be chosen
    const req = await newRequest();
    await as(financeA, (db) => A.decide(db, req, 'approved'));
    const req2 = await newRequest();
    await as(f.reviewer, (db) => A.decide(db, req2, 'approved'));
  });
});

describe('people named for a kind', () => {
  it('only they decide it; the others are refused with a clear message, by the service and by the database', async () => {
    await name('bill', [financeA]);
    expect(await named('bill')).toEqual([financeA]);
    const req = await newRequest();
    await expect(as(f.reviewer, (db) => A.decide(db, req, 'approved'))).rejects.toThrow(/not one of the people chosen/);
    await expect(as(financeB, (db) => A.decide(db, req, 'approved'))).rejects.toThrow(/not one of the people chosen/);
    // the database refuses it too, whatever the route does
    await expect(as(f.reviewer, (db) => db.query(`UPDATE approval_requests SET status = 'approved' WHERE id = $1`, [req]))).rejects.toThrow(/not one of the people chosen/);
    expect((await owner.query('SELECT status FROM approval_requests WHERE id = $1', [req])).rows[0].status).toBe('pending');
    await as(financeA, (db) => A.decide(db, req, 'approved'));
    expect((await owner.query('SELECT status FROM approval_requests WHERE id = $1', [req])).rows[0].status).toBe('approved');
  });
  it('the lists agree: who can decide, and what is waiting for each person', async () => {
    await name('bill', [financeA]);
    const req = await newRequest();
    const mine = (await as(financeA, (db) => A.list(db, f.a.id, 'pending'))).find((x) => x.id === req);
    const theirs = (await as(f.reviewer, (db) => A.list(db, f.a.id, 'pending'))).find((x) => x.id === req);
    expect(mine?.canDecide).toBe(true);
    expect(theirs?.canDecide).toBe(false);
    const wa = await as(financeA, (db) => A.waiting(db, f.a.id)); const wr = await as(f.reviewer, (db) => A.waiting(db, f.a.id));
    expect(wa.toDecide).toBeGreaterThan(wr.toDecide);
  });
  it('naming people for one kind does not change the others', async () => {
    await name('bill', [financeA]);
    expect(await named('payment')).toEqual([]);
    expect(await named('credit_note')).toEqual([]);
  });
  it('naming nobody again puts the kind back to "anyone who may approve"', async () => {
    await name('bill', [financeA]);
    await name('bill', []);
    expect(await named('bill')).toEqual([]);
    const req = await newRequest();
    await as(f.reviewer, (db) => A.decide(db, req, 'approved'));
  });
});

describe('it can only narrow, never widen', () => {
  it('a person whose title may not approve cannot be named, by the service or directly in the database', async () => {
    await expect(name('bill', [f.a.clientViewer])).rejects.toThrow(/Only people whose title may approve/);
    await expect(name('bill', [f.staff])).rejects.toThrow(/Only people whose title may approve/);
    await expect(name('bill', ['not-an-id' as string])).rejects.toThrow();
    await expect(as(f.reviewer, (db) => db.query(`INSERT INTO approval_rule_approvers (company_id, kind, user_id) VALUES ($1, 'bill', $2)`, [f.a.id, f.a.clientViewer]))).rejects.toThrow(/may approve/);
  });
  it('only people who may approve change the list; a person from another company cannot be named', async () => {
    await expect(as(f.a.clientViewer, (db) => A.saveRule(db, f.a.id, { kind: 'bill', threshold: '0', approverIds: [financeA] }))).rejects.toThrow();
    const otherFirm = (await owner.query('SELECT firm_id FROM companies WHERE id = $1', [f.b.id])).rows[0].firm_id;
    const outsider = (await owner.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', 'Outsider', $2, 'x') RETURNING id`, [otherFirm, `out.${Date.now()}@example.com`])).rows[0].id;
    await expect(name('bill', [outsider])).rejects.toThrow(/Only people whose title may approve/);
  });
  it('another company never sees the list', async () => {
    await name('bill', [financeA]);
    const rows = await as(f.b.clientAccountant, (db) => db.query(`SELECT 1 FROM approval_rule_approvers WHERE company_id = $1`, [f.a.id]));
    expect(rows.rowCount).toBe(0);
  });
});

describe('a request is never stuck with nobody able to decide it', () => {
  it('when none of the named people can approve any more, anyone who may approve decides until the list is changed', async () => {
    const firm = (await owner.query('SELECT firm_id FROM companies WHERE id = $1', [f.a.id])).rows[0].firm_id;
    const soloRole = (await owner.query(`INSERT INTO client_roles (firm_id, name, permissions, can_approve) VALUES ($1, $2, $3, true) RETURNING id`, [firm, `R4 solo ${Date.now()}`, JSON.stringify({ Purchases: 'view' })])).rows[0].id;
    const solo = (await owner.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', 'Solo', $2, 'x') RETURNING id`, [firm, `solo.${Date.now()}@example.com`])).rows[0].id;
    await owner.query(`INSERT INTO memberships (user_id, company_id, role, client_role_id) VALUES ($1, $2, 'client_viewer', $3)`, [solo, f.a.id, soloRole]);
    await name('bill', [solo]);
    const req = await newRequest();
    await expect(as(f.reviewer, (db) => A.decide(db, req, 'approved'))).rejects.toThrow(/not one of the people chosen/);
    await owner.query('UPDATE client_roles SET can_approve = false WHERE id = $1', [soloRole]);   // the only named person loses the right to approve
    const shown = await as(f.reviewer, (db) => A.rules(db, f.a.id));
    expect((shown.rules.find((r) => r.kind === 'bill') as { approvers: { canNow: boolean }[] }).approvers[0]!.canNow).toBe(false);
    await as(f.reviewer, (db) => A.decide(db, req, 'approved'));
    expect((await owner.query('SELECT status FROM approval_requests WHERE id = $1', [req])).rows[0].status).toBe('approved');
    await name('bill', []);
  });
});

describe('the changes are in the audit log', () => {
  it('who was named and by whom', async () => {
    await name('bill', [financeB]);
    const rows = (await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE table_name = 'approval_rule_approvers' AND company_id = $1`, [f.a.id])).rows[0].n;
    expect(rows).toBeGreaterThan(0);
    await name('bill', []);
  });
});
