// Migration and go-live: a guided move from the old books, a Migration Report that proves the opening figures agree, a sign-off by a
// second person, and the lock on every period before the go-live date.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, sale, type Fixture } from './helpers.js';
import * as G from '../src/books/goLiveService.js';
import * as E from '../src/books/einvoiceService.js';
import * as A from '../src/books/assetsService.js';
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
    expect(s.steps.map((x) => x.key)).toEqual(['plan', 'old_reports', 'users', 'company', 'chart', 'bank', 'contacts', 'items', 'opening', 'open_documents', 'vat_opening', 'assets', 'report', 'client_check', 'submit', 'signoff', 'zatca']);
    // Grouped in the order the work happens, each item says who does it and whether the books prove it or a person ticks it.
    expect([...new Set(s.steps.map((x) => x.phase))]).toEqual(['prepare', 'setup', 'import', 'verify', 'signoff', 'golive']);
    expect(s.steps.find((x) => x.key === 'plan')).toMatchObject({ done: true, kind: 'auto' });
    expect(s.steps.find((x) => x.key === 'old_reports')).toMatchObject({ done: false, kind: 'manual', who: 'accountant' });
    expect(s.steps.find((x) => x.key === 'items')).toMatchObject({ optional: true });
    expect(s.progress).toMatchObject({ done: expect.any(Number), total: 16 });   // the optional item is not counted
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
    // the report names the entry behind the difference, and its amount is exactly the difference
    expect(r.receivables.unassigned).toEqual({ count: 1, amount: '7.00', entries: [{ entryId: stray, date: '2026-01-10', memo: 'Stray', sourceType: null, amount: '7.00' }] });
    expect(r.payables.unassigned).toBeUndefined();
    expect(r.ok).toBe(false);
    await expect(as(f.staff, (db) => G.submit(db, f.a.id))).rejects.toThrow(/not ready/);
    await as(f.partner, (db) => reverseEntry(db, stray, '2026-01-10', 'Stray removed'));
    expect((await as(f.staff, (db) => G.report(db, f.a.id))).ok).toBe(true);
  });
});

describe('The Migration Report names what is behind a payables difference', () => {
  it('a payable with no supplier behind it is listed with its amount, and a reversed one is not listed', async () => {
    const pay = (await owner.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '2000'`, [f.a.id])).rows[0].id;
    const stray = await as(f.staff, (db) => postEntry(db, { companyId: f.a.id, entryDate: '2026-01-12', memo: 'Stray payable', lines: [
      { accountId: f.a.sales, debit: '5.00' }, { accountId: pay, credit: '5.00' }] }));
    let r = await as(f.staff, (db) => G.report(db, f.a.id));
    expect(r.payables.agrees).toBe(false);
    expect(r.payables.unassigned).toMatchObject({ count: 1, amount: '5.00', entries: [{ entryId: stray, memo: 'Stray payable', amount: '5.00' }] });
    await as(f.partner, (db) => reverseEntry(db, stray, '2026-01-12', 'Stray payable removed'));
    r = await as(f.staff, (db) => G.report(db, f.a.id));
    expect(r.payables.agrees).toBe(true);
    expect(r.payables.unassigned).toBeUndefined();
  });
});

describe('The fixed asset register in the migration (one accumulated depreciation figure per asset)', () => {
  const FA_ACCOUNTS = `INSERT INTO accounts (company_id, code, name, type) VALUES ($1, '1500', 'Equipment', 'asset'), ($1, '1510', 'Vehicles', 'asset'), ($1, '1590', 'Accumulated depreciation', 'asset'), ($1, '5050', 'Depreciation expense', 'expense') ON CONFLICT DO NOTHING`;
  it('asset rows are checked on their own and against the books before anything is imported', async () => {
    await owner.query(FA_ACCOUNTS, [f.a.id]);
    const head = ['Asset name', 'Asset account code', 'Purchase date', 'Cost', 'Value at end of life', 'Useful life (months)', 'Accumulated depreciation to the day before go-live'];
    const p = await as(f.staff, (db) => Imp.preview(db, f.a.id, 'assets', [head,
      ['Van', '1510', '2024-03-15', '60000', '5000', '60', '27500'],
      ['Too much', '1500', '2024-03-15', '1000', '0', '12', '1500'],        // more than the cost
      ['No life', '1500', '2024-03-15', '1000', '0', '', '0'],
      ['Wrong account', '5050', '2024-03-15', '1000', '0', '12', '0'],       // an expense account
      ['Not there', '1999', '2024-03-15', '1000', '0', '12', '0']]));
    expect(p.rows.map((x) => x.status)).toEqual(['new', 'error', 'error', 'error', 'error']);
    expect(p.rows[1]!.problems).toContain('imp.p.accumulated');
    expect(p.rows[2]!.problems).toContain('imp.p.life');
    expect(p.rows[3]!.problems).toContain('imp.p.notAssetAccount');
    expect(p.rows[4]!.problems).toContain('imp.p.noAccount');
  });

  it('imports each asset with its own date and accumulated figure, once; running it again adds nothing; the first month of depreciation after go-live is one month', async () => {
    const head = ['Asset name', 'Asset account code', 'Purchase date', 'Cost', 'Value at end of life', 'Useful life (months)', 'Accumulated depreciation to the day before go-live'];
    const rows = [head, ['Delivery van', '1510', '2024-03-15', '60000', '5000', '60', '27500'], ['Laptop', '1500', '2025-01-10', '3000', '0', '36', '1000']];
    const r = await as(f.staff, (db) => Imp.run(db, f.a.id, 'assets', rows));
    expect(r.imported).toBe(2);
    const list = (await owner.query(`SELECT name, purchase_date::text AS d, cost::text AS cost, opening_depreciation::text AS od FROM fixed_assets WHERE company_id = $1 ORDER BY name`, [f.a.id])).rows;
    expect(list).toEqual([{ name: 'Delivery van', d: '2024-03-15', cost: '60000.00', od: '27500.00' }, { name: 'Laptop', d: '2025-01-10', cost: '3000.00', od: '1000.00' }]);
    await expect(as(f.staff, (db) => Imp.run(db, f.a.id, 'assets', rows))).rejects.toThrow(/nothing new/i);
    // After go-live depreciation carries on from the old figures, never negative. By the end of 2026-02: the van is 24 of 60 months in, so straight line says
    // 22,000.00 but 27,500.00 is already booked (nothing more is due until the line catches up); the laptop is 14 of 36 months in: 1,166.67 less 1,000.00 = 166.67.
    const due = await as(f.staff, (db) => A.previewRun(db, f.a.id, '2026-02-28'));
    expect(due.lines.map((l) => [l.name, l.amount])).toEqual([['Laptop', '166.67']]);
  });

  const acc = async (code: string) => (await owner.query('SELECT id FROM accounts WHERE company_id = $1 AND code = $2', [f.a.id, code])).rows[0].id as string;

  it('the Migration Report compares the register with the books: cost against the asset accounts, accumulated depreciation against 1590', async () => {
    const rep = async () => as(f.staff, (db) => G.report(db, f.a.id));
    let r = await rep();
    expect(r.assets).toMatchObject({ count: 2, cost: { register: '63000.00', ledger: '0.00', agrees: false }, depreciation: { register: '28500.00', ledger: '0.00', agrees: false } });
    expect(r.problems).toEqual(expect.arrayContaining(['golive.p.assetsCost', 'golive.p.assetsDep']));
    // the books agree once the opening entry carries the same cost and accumulated depreciation (dated before go-live)
    const [veh, eqp, dep, eq] = [await acc('1510'), await acc('1500'), await acc('1590'), await acc('3000')];
    await as(f.staff, (db) => postEntry(db, { companyId: f.a.id, entryDate: '2025-12-31', memo: 'Opening fixed assets', lines: [
      { accountId: veh, debit: '60000.00' }, { accountId: eqp, debit: '3000.00' }, { accountId: dep, credit: '28500.00' }, { accountId: eq, credit: '34500.00' }] }));
    r = await rep();
    expect(r.assets).toMatchObject({ cost: { agrees: true }, depreciation: { agrees: true } });
    expect(r.problems).not.toContain('golive.p.assetsCost');
    expect(r.problems).not.toContain('golive.p.assetsDep');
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

describe('ZATCA is part of the onboarding order (data first, then ZATCA, then the final report)', () => {
  it('where Production is available, a Saudi VAT-registered company cannot pass the Migration Report without an active Production device; elsewhere the report is as before', async () => {
    const co = (await owner.query(`SELECT country, vat_status::text AS vs FROM companies WHERE id = $1`, [f.a.id])).rows[0];
    expect(co).toMatchObject({ country: 'SA', vs: 'registered' });
    // (this company's migration already exists from the tests above; the report is worked out from the books and the devices at any time)
    // host switch off (a demo or test site): ZATCA is not asked for
    let r = await as(f.partner, (db) => G.report(db, f.a.id));
    expect(r.zatca).toEqual({ required: false, connected: false });
    expect(r.problems).not.toContain('golive.p.zatca');
    E.configureEInvoicing({ allowProduction: true });
    try {
      r = await as(f.partner, (db) => G.report(db, f.a.id));
      expect(r.zatca).toEqual({ required: true, connected: false });
      expect(r.problems).toContain('golive.p.zatca');
      await owner.query(`INSERT INTO einvoice_devices (company_id, environment, name, serial, branch, status, private_key_enc, csr, created_by)
        VALUES ($1, 'production', 'EGS-Test', 'serial-1', 'Main', 'compliance', 'x', 'x', $2)`, [f.a.id, f.partner]);   // a new device always starts as 'compliance'
      await owner.query(`UPDATE einvoice_devices SET status = 'active', production_token = 't', production_secret_enc = 's' WHERE company_id = $1 AND name = 'EGS-Test'`, [f.a.id]);
      r = await as(f.partner, (db) => G.report(db, f.a.id));
      expect(r.zatca).toEqual({ required: true, connected: true });
      expect(r.problems).not.toContain('golive.p.zatca');
    } finally {
      E.configureEInvoicing({ allowProduction: false });
      await owner.query(`DELETE FROM einvoice_devices WHERE company_id = $1`, [f.a.id]).catch(() => undefined);
    }
  });
});
