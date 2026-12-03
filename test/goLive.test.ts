// Migration and go-live: a guided move from the old books, a Migration Report that proves the opening figures agree, a sign-off by a
// second person, and the lock on every period before the go-live date.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, sale, type Fixture } from './helpers.js';
import * as G from '../src/books/goLiveService.js';
import * as Imp from '../src/books/importService.js';
import { postEntry, reverseEntry } from '../src/ledger/ledger.js';

let f: Fixture;
const GO_LIVE = '2026-02-01';
beforeAll(async () => {
  f = await seed();
  await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, '1100', 'Receivables', 'asset'), ($1, '1200', 'Input VAT', 'asset'), ($1, '2000', 'Payables', 'liability'), ($1, '3000', 'Owner''s equity', 'equity') ON CONFLICT DO NOTHING`, [f.a.id]);
});
const row = async () => (await owner.query('SELECT * FROM go_live WHERE company_id = $1', [f.a.id])).rows[0];

describe('Starting the migration', () => {
  it('nothing is live and no migration exists until someone starts one', async () => {
    expect((await as(f.staff, (db) => G.status(db, f.a.id))).state).toBe('not_started');
    expect(await row()).toBeUndefined();
  });
  it('the go-live date must be the first of a month; a viewer cannot start', async () => {
    await expect(as(f.staff, (db) => G.start(db, f.a.id, { goLiveDate: '2026-02-15' }))).rejects.toThrow(/first day of a month/);
    await expect(as(f.a.clientViewer, (db) => G.start(db, f.a.id, { goLiveDate: GO_LIVE }))).rejects.toThrow();
    await as(f.staff, (db) => G.start(db, f.a.id, { goLiveDate: GO_LIVE, targetDate: '2026-01-20' }));
    const s = await as(f.staff, (db) => G.status(db, f.a.id));
    expect(s).toMatchObject({ state: 'migrating', goLiveDate: GO_LIVE, targetDate: '2026-01-20' });
    expect(s.steps.map((x) => x.key)).toEqual(['plan', 'old_reports', 'users', 'company', 'chart', 'bank', 'contacts', 'items', 'opening', 'open_documents', 'vat_opening', 'report', 'client_check', 'submit', 'signoff', 'zatca']);
    // Grouped in the order the work happens, each item says who does it and whether the books prove it or a person ticks it.
    expect([...new Set(s.steps.map((x) => x.phase))]).toEqual(['prepare', 'setup', 'import', 'verify', 'signoff', 'golive']);
    expect(s.steps.find((x) => x.key === 'plan')).toMatchObject({ done: true, kind: 'auto' });
    expect(s.steps.find((x) => x.key === 'old_reports')).toMatchObject({ done: false, kind: 'manual', who: 'accountant' });
    expect(s.steps.find((x) => x.key === 'items')).toMatchObject({ optional: true });
    expect(s.progress).toMatchObject({ done: expect.any(Number), total: 15 });   // the optional item is not counted
    expect(s.complete).toBe(false);
  });
});

describe('Items a person ticks', () => {
  const step = async (key: string) => (await as(f.staff, (db) => G.status(db, f.a.id))).steps.find((x) => x.key === key)!;
  it('a person ticks and unticks a manual item; it records when, and it is in the audit log', async () => {
    await as(f.staff, (db) => G.tick(db, f.a.id, 'old_reports', true));
    expect(await step('old_reports')).toMatchObject({ done: true, kind: 'manual' });
    expect((await step('old_reports')).doneAt).toBeTruthy();
    await as(f.staff, (db) => G.tick(db, f.a.id, 'old_reports', false));
    expect((await step('old_reports')).done).toBe(false);
    const n = (await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE company_id = $1 AND table_name = 'go_live_ticks'`, [f.a.id])).rows[0].n;
    expect(n).toBeGreaterThanOrEqual(2);
  });
  it('only a manual item can be ticked: not an automatic one, not an unknown one; a viewer cannot tick', async () => {
    await expect(as(f.staff, (db) => G.tick(db, f.a.id, 'chart', true))).rejects.toThrow(/proved by the books|automatic/i);
    await expect(as(f.staff, (db) => G.tick(db, f.a.id, 'nonsense', true))).rejects.toThrow();
    await expect(as(f.a.clientViewer, (db) => G.tick(db, f.a.id, 'users', true))).rejects.toThrow();
  });
  it('ticks cannot be made before the migration has started, and another company never sees them', async () => {
    await expect(as(f.partner, (db) => G.tick(db, f.b.id, 'users', true))).rejects.toThrow(/start the migration/i);
    await as(f.staff, (db) => G.tick(db, f.a.id, 'users', true));
    expect((await as(f.staff, (db) => db.query('SELECT 1 FROM go_live_ticks WHERE company_id = $1', [f.b.id]))).rows).toHaveLength(0);
  });
  it('the submit item follows the real state, and the list is complete only when every required item is done', async () => {
    expect((await step('submit')).done).toBe(false);
    const s = await as(f.staff, (db) => G.status(db, f.a.id));
    expect(s.complete).toBe(false);
    expect(s.progress.done).toBeLessThan(s.progress.total);
  });
});

describe('The Migration Report', () => {
  it('without opening balances it is not ready, and a submit is refused', async () => {
    const r = await as(f.staff, (db) => G.report(db, f.a.id));
    expect(r.ok).toBe(false);
    expect(r.problems).toContain('golive.p.noOpening');
    await expect(as(f.staff, (db) => G.submit(db, f.a.id))).rejects.toThrow(/not ready/);
  });

  it('with opening balances, customers, suppliers and the open invoices and bills, the report agrees and shows what was brought in', async () => {
    const tb = [['Account code', 'Debit', 'Credit'], ['1000', '50000', ''], ['3000', '', '50000']];
    await as(f.staff, (db) => Imp.run(db, f.a.id, 'opening', tb, { date: '2026-01-01' }));
    await as(f.staff, (db) => Imp.run(db, f.a.id, 'customers', [['Name'], ['Gulf Steel']]));
    await as(f.staff, (db) => Imp.run(db, f.a.id, 'suppliers', [['Name'], ['Najran Supply']]));
    await as(f.staff, (db) => Imp.run(db, f.a.id, 'open-invoices', [['Customer', 'Invoice number', 'Issue date', 'Due date', 'Amount still owed'], ['Gulf Steel', 'OLD-1', '2025-12-15', '2026-01-15', '20000.00']], { date: '2026-01-01' }));
    await as(f.staff, (db) => Imp.run(db, f.a.id, 'open-bills', [['Supplier', 'Bill number', 'Issue date', 'Due date', 'Amount still owed'], ['Najran Supply', 'SUP-1', '2025-12-20', '2026-01-20', '5000.00']], { date: '2026-01-01' }));
    const r = await as(f.staff, (db) => G.report(db, f.a.id));
    expect(r.trial).toMatchObject({ debit: '70000.00', credit: '70000.00', balanced: true });   // net per account
    expect(r.receivables).toMatchObject({ ledger: '20000.00', customers: '20000.00', agrees: true });
    expect(r.payables).toMatchObject({ ledger: '5000.00', suppliers: '5000.00', agrees: true });
    expect(r.counts).toMatchObject({ customers: 1, suppliers: 1, openInvoices: 1, openBills: 1 });
    expect(r.problems).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it('a receivable with no customer behind it is flagged until it is reversed: the ledger and the customers must agree', async () => {
    const recv = (await owner.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '1100'`, [f.a.id])).rows[0].id;
    const stray = await as(f.staff, (db) => postEntry(db, { companyId: f.a.id, entryDate: '2026-01-10', memo: 'Stray', lines: [
      { accountId: recv, debit: '7.00' }, { accountId: f.a.sales, credit: '7.00' }] }));
    const r = await as(f.staff, (db) => G.report(db, f.a.id));
    expect(r.receivables).toMatchObject({ ledger: '20007.00', customers: '20000.00', agrees: false });
    expect(r.problems).toContain('golive.p.receivables');
    expect(r.ok).toBe(false);
    await expect(as(f.staff, (db) => G.submit(db, f.a.id))).rejects.toThrow(/not ready/);
    await as(f.partner, (db) => reverseEntry(db, stray, '2026-01-10', 'Stray removed'));
    expect((await as(f.staff, (db) => G.report(db, f.a.id))).ok).toBe(true);
  });
});

describe('Sign-off and going live', () => {
  it('submitting needs a ready report; the person who submitted cannot also sign off', async () => {
    await as(f.staff, (db) => G.submit(db, f.a.id));
    expect((await as(f.staff, (db) => G.status(db, f.a.id))).state).toBe('submitted');
    await expect(as(f.staff, (db) => G.approve(db, f.a.id))).rejects.toThrow();          // staff cannot sign off at all
    expect((await row()).status).toBe('submitted');
  });

  it('a partner who also submitted cannot approve their own migration', async () => {
    await as(f.partner, (db) => G.returnForFixes(db, f.a.id, 'Please re-check'));
    expect((await as(f.partner, (db) => G.status(db, f.a.id))).state).toBe('migrating');
    await as(f.partner, (db) => G.submit(db, f.a.id));
    await expect(as(f.partner, (db) => G.approve(db, f.a.id))).rejects.toThrow(/someone else/i);
    expect((await row()).status).toBe('submitted');
  });

  it('the reviewer signs off: the company is live and every period before the go-live date is locked', async () => {
    await as(f.reviewer, (db) => G.approve(db, f.a.id));
    expect((await row())).toMatchObject({ status: 'live' });
    expect((await as(f.staff, (db) => G.status(db, f.a.id))).state).toBe('live');
    const live = await as(f.staff, (db) => G.status(db, f.a.id));
    expect(live.steps.find((x) => x.key === 'submit')!.done).toBe(true);
    expect(live.steps.find((x) => x.key === 'signoff')!.done).toBe(true);
    expect(live.steps.find((x) => x.key === 'zatca')!.done).toBe(false);   // no device connected in this test
    await expect(as(f.staff, (db) => postEntry(db, sale(f.a, '2025-06-15', '1.00')))).rejects.toThrow(/period is locked/);
    await expect(as(f.partner, (db) => postEntry(db, sale(f.a, '2026-01-31', '1.00')))).rejects.toThrow(/period is locked/);
    await expect(as(f.staff, (db) => postEntry(db, sale(f.a, GO_LIVE, '1.00')))).resolves.toBeDefined();   // the go-live day itself is open
  });

  it('it is in the audit log, and a company cannot be sent through again once live', async () => {
    const n = (await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE company_id = $1 AND table_name = 'go_live'`, [f.a.id])).rows[0].n;
    expect(n).toBeGreaterThanOrEqual(4);
    await expect(as(f.staff, (db) => G.start(db, f.a.id, { goLiveDate: '2026-03-01' }))).rejects.toThrow(/already live/);
  });

  it('another company is not affected and cannot see this one\'s migration', async () => {
    expect((await as(f.partner, (db) => G.status(db, f.b.id))).state).toBe('not_started');
    expect((await owner.query('SELECT count(*)::int AS n FROM periods WHERE company_id = $1 AND locked_at IS NOT NULL', [f.b.id])).rows[0].n).toBe(0);
    expect((await as(f.staff, (db) => db.query('SELECT 1 FROM go_live WHERE company_id = $1', [f.b.id]))).rows).toHaveLength(0);
  });
});
