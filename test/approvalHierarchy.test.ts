// The approval hierarchy (0179): a request goes to the person above the requester; the top of the line is approved automatically;
// nobody lower decides; only the Administrator sets or even reads the line; a company without one works as before.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, sale, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as A from '../src/books/approvalsService.js';

let f: Fixture;
let supplier: string, customer: string, firm: string;
let top: string, boss: string, clerk: string, peer: string, late: string;
const names: Record<string, string> = {};

async function person(name: string, role: string) {
  const id = (await owner.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', $2, $3, 'x') RETURNING id`,
    [firm, name, `${name.replace(/\W/g, '').toLowerCase()}.${Date.now()}.${Math.floor(Math.random() * 1e6)}@example.com`])).rows[0].id as string;
  await owner.query(`INSERT INTO memberships (user_id, company_id, role, client_role_id) VALUES ($1, $2, 'client_viewer', $3)`, [id, f.a.id, role]);
  names[id] = name;
  return id;
}
const bill = (who: string, amount = '500.00') => as(who, (db) => S.saveDraft(db, f.a.id, { type: 'bill', contactId: supplier, issueDate: '2026-11-01', dueDate: '2026-11-30',
  lines: [{ description: 'Steel', quantity: '1', unitPrice: amount, accountId: f.a.rent, vatCode: 'standard' }] }));
const ask = async (who: string, amount = '500.00') => { const d = await bill(who, amount); return { d, id: await as(who, (db) => A.requestDocument(db, d, 'hierarchy test')) }; };
const row = async (id: string) => (await owner.query('SELECT status, auto_approved, decided_by FROM approval_requests WHERE id = $1', [id])).rows[0];
const line = (rows: [string, string | null][]) => rows.map(([userId, reportsTo]) => ({ userId, reportsTo }));
const save = (rows: unknown, who = f.admin) => as(who, (db) => A.saveHierarchy(db, f.a.id, rows));

beforeAll(async () => {
  f = await seed();
  for (const [c, n, t] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability']] as const) {
    await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [f.a.id, c, n, t]);
  }
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Najd Wholesale' }));
  customer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Steel' }));
  firm = (await owner.query('SELECT firm_id FROM companies WHERE id = $1', [f.a.id])).rows[0].firm_id;
  const perms = JSON.stringify({ Purchases: 'edit', Sales: 'edit', Reports: 'view' });
  const manager = (await owner.query(`INSERT INTO client_roles (firm_id, name, permissions, can_approve) VALUES ($1, 'H manager', $2, true) RETURNING id`, [firm, perms])).rows[0].id;
  const accountant = (await owner.query(`INSERT INTO client_roles (firm_id, name, permissions, can_approve) VALUES ($1, 'H accountant', $2, false) RETURNING id`, [firm, perms])).rows[0].id;
  top = await person('General Manager', manager);
  boss = await person('Finance Manager', manager);
  clerk = await person('Accountant One', accountant);
  peer = await person('Accountant Two', accountant);
  await as(f.reviewer, (db) => A.saveRule(db, f.a.id, { kind: 'bill', threshold: '0', active: true }));
  await as(f.reviewer, (db) => A.saveRule(db, f.a.id, { kind: 'credit_note', threshold: '0', active: true }));
});

describe('Without a hierarchy', () => {
  it('works as before: pending, decided by someone who may approve, never the sender', async () => {
    expect((await as(clerk, (db) => A.route(db, f.a.id))).hierarchy).toBe(false);
    const r = await ask(clerk);
    expect((await row(r.id)).status).toBe('pending');
    await expect(as(clerk, (db) => A.decide(db, r.id, 'approved'))).rejects.toThrow();
    await as(boss, (db) => A.decide(db, r.id, 'approved'));
    expect((await row(r.id)).status).toBe('approved');
  });
});

describe('Setting the line is the Administrator\'s alone', () => {
  it('rejects bad lines: a loop, a missing superior, nobody at the top, a stranger, a person twice', async () => {
    await expect(save(line([[top, boss], [boss, top]]))).rejects.toThrow(/top|loop/i);
    await expect(save(line([[top, null], [boss, top], [clerk, peer]]))).rejects.toThrow(/in the line/i);
    await expect(save(line([[top, boss], [boss, clerk], [clerk, top]]))).rejects.toThrow(/top|loop/i);
    await expect(save(line([[top, null], [top, null]]))).rejects.toThrow(/once/i);
    await expect(save(line([[top, null], [f.partner, top]]))).rejects.toThrow(/users of this company/i);
    await expect(save(line([[top, null], [boss, boss]]))).rejects.toThrow(/themselves/i);
    expect((await as(f.admin, (db) => A.hierarchy(db, f.a.id))).on).toBe(false);
  });
  it('only the Administrator saves or reads it; the line is not visible to anyone else', async () => {
    for (const who of [clerk, boss, top, f.partner, f.reviewer]) {
      await expect(save(line([[top, null]]), who)).rejects.toThrow();
      await expect(as(who, (db) => A.hierarchy(db, f.a.id))).rejects.toThrow();
    }
    await save(line([[top, null], [boss, top], [clerk, boss], [peer, boss]]));
    const seen = async (who: string) => (await as(who, (db) => db.query('SELECT * FROM approval_hierarchy'))).rows.length;
    expect(await seen(f.admin)).toBe(4);
    for (const who of [clerk, boss, top, f.reviewer]) expect(await seen(who)).toBe(0);
    const h = await as(f.admin, (db) => A.hierarchy(db, f.a.id));
    expect(h.on).toBe(true);
    expect(h.people.find((p) => p.userId === clerk)?.reportsTo).toBe(boss);
  });
});

describe('The line at work', () => {
  it('shows each person only where their own requests go', async () => {
    expect(await as(clerk, (db) => A.route(db, f.a.id))).toMatchObject({ hierarchy: true, placed: true, top: false, managerName: 'Finance Manager', blocked: false });
    expect(await as(boss, (db) => A.route(db, f.a.id))).toMatchObject({ top: false, managerName: 'General Manager' });
    expect(await as(top, (db) => A.route(db, f.a.id))).toMatchObject({ top: true, managerName: null });
  });
  it('an accountant\'s request goes to the person above, and only people above decide it', async () => {
    const r = await ask(clerk);
    expect((await row(r.id)).status).toBe('pending');
    const listed = (await as(clerk, (db) => A.list(db, f.a.id, 'pending'))).find((x) => x.id === r.id);
    expect(listed).toMatchObject({ sentTo: 'Finance Manager', auto: false, canDecide: false });
    expect((await as(boss, (db) => A.list(db, f.a.id, 'pending'))).find((x) => x.id === r.id)?.canDecide).toBe(true);
    expect((await as(peer, (db) => A.list(db, f.a.id, 'pending'))).find((x) => x.id === r.id)?.canDecide).toBe(false);
    await expect(as(clerk, (db) => A.decide(db, r.id, 'approved'))).rejects.toThrow();
    await expect(as(peer, (db) => A.decide(db, r.id, 'approved'))).rejects.toThrow(/person above/);
    await as(boss, (db) => A.decide(db, r.id, 'approved'));
    expect((await row(r.id)).decided_by).toBe(boss);
    await as(clerk, (db) => S.issueDocument(db, r.d));
  });
  it('anyone higher in the line can also decide', async () => {
    const r = await ask(clerk);
    await as(top, (db) => A.decide(db, r.id, 'rejected', 'Not now'));
    expect((await row(r.id)).status).toBe('rejected');
  });
  it('a manager\'s request goes to the person above them, never to those below', async () => {
    const r = await ask(boss);
    expect((await row(r.id)).status).toBe('pending');
    await expect(as(clerk, (db) => A.decide(db, r.id, 'approved'))).rejects.toThrow();
    await expect(as(peer, (db) => A.decide(db, r.id, 'approved'))).rejects.toThrow();
    await expect(as(boss, (db) => A.decide(db, r.id, 'approved'))).rejects.toThrow();
    await as(top, (db) => A.decide(db, r.id, 'approved'));
    expect((await row(r.id)).status).toBe('approved');
  });
  it('the top of the line is approved automatically, bills and credit notes alike, and can then issue', async () => {
    const r = await ask(top);
    expect(await row(r.id)).toMatchObject({ status: 'approved', auto_approved: true, decided_by: top });
    await as(top, (db) => S.issueDocument(db, r.d));
    const inv = await as(f.staff, (db) => S.saveDraft(db, f.a.id, { type: 'invoice', contactId: customer, issueDate: '2026-11-01', dueDate: '2026-11-30',
      lines: [{ description: 'Steel', quantity: '1', unitPrice: '1000.00', accountId: f.a.sales, vatCode: 'standard' }] }));
    await as(f.staff, (db) => S.issueDocument(db, inv));
    const cn = await as(top, (db) => S.saveDraft(db, f.a.id, { type: 'credit_note', contactId: customer, issueDate: '2026-11-02', originalId: inv,
      lines: [{ description: 'Returned goods', quantity: '1', unitPrice: '200.00', accountId: f.a.sales, vatCode: 'standard' }] }));
    const id = await as(top, (db) => A.requestDocument(db, cn, 'credit'));
    expect(await row(id)).toMatchObject({ status: 'approved', auto_approved: true });
    expect((await as(top, (db) => A.forDocument(db, cn)))).toMatchObject({ auto: true, status: 'approved' });
    await as(top, (db) => S.issueDocument(db, cn));
  });
  it('a person of the company the line does not include cannot send anything for approval', async () => {
    late = await person('New Joiner', (await owner.query(`SELECT id FROM client_roles WHERE firm_id = $1 AND name = 'H accountant'`, [firm])).rows[0].id);
    expect(await as(late, (db) => A.route(db, f.a.id))).toMatchObject({ placed: false, blocked: true });
    const d = await bill(late);
    await expect(as(late, (db) => A.requestDocument(db, d))).rejects.toThrow(/approval line/i);
  });
  it('switching the line off brings back the named approvers', async () => {
    await save([]);
    expect((await as(clerk, (db) => A.route(db, f.a.id))).hierarchy).toBe(false);
    const r = await ask(top);
    expect((await row(r.id)).status).toBe('pending');
  });
});
