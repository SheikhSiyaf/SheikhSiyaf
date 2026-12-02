// Sub-accounts: an account can sit under a parent of the same type. The parent shows its own balance and the total with its sub-accounts;
// postings, the trial balance and posted entries are untouched (a parent can still be posted to). Rules are enforced in the database.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as U from '../src/books/setupService.js';
import * as L from '../src/books/ledgerService.js';
import { postEntry, trialBalance } from '../src/ledger/ledger.js';

let f: Fixture;
let bank: string, bankA: string, bankB: string, rent: string;
const acct = (code: string, name: string, type: string, parentId?: string | null) =>
  as(f.staff, (db) => U.saveAccount(db, f.a.id, { code, name, type, parentId }));
const row = async (id: string) => (await as(f.staff, (db) => U.chart(db, f.a.id))).find((r: { id: string }) => r.id === id)!;
const entry = (debit: string, credit: string, amount: string, date = '2026-03-05') => as(f.staff, (db) => postEntry(db, { companyId: f.a.id, entryDate: date, memo: 'x',
  lines: [{ accountId: debit, debit: amount }, { accountId: credit, credit: amount }] }));

beforeAll(async () => {
  f = await seed();
  bank = await acct('1900', 'Bank accounts', 'asset');
  bankA = await acct('1910', 'Bank A', 'asset', bank);
  bankB = await acct('1920', 'Bank B', 'asset', bank);
  rent = await acct('5900', 'Rent', 'expense');
});

describe('Sub-accounts in the chart', () => {
  it('each row says where it sits; a parent shows its own balance and the total with its sub-accounts, exactly', async () => {
    await entry(bankA, f.a.sales, '1000.10');
    await entry(bankB, f.a.sales, '250.05');
    await entry(bank, f.a.sales, '10.00');                      // a parent can still be posted to
    const [p, a, b] = [await row(bank), await row(bankA), await row(bankB)];
    expect(a).toMatchObject({ parentId: bank, level: 1, balance: '1000.10', total: '1000.10' });
    expect(b).toMatchObject({ parentId: bank, level: 1, balance: '250.05', total: '250.05' });
    expect(p).toMatchObject({ parentId: null, level: 0, balance: '10.00', total: '1260.15', children: 2 });
  });
  it('the trial balance is the same flat list as before: every account once, nothing counted twice', async () => {
    const tb = await as(f.staff, (db) => trialBalance(db, f.a.id, '2026-12-31'));
    const net = (id: string) => tb.filter((r) => r.accountId === id).reduce((s, r) => s + Number(r.debit) - Number(r.credit), 0);
    expect([net(bankA), net(bankB), net(bank)]).toEqual([1000.1, 250.05, 10]);
    expect(tb.reduce((s, r) => s + Number(r.debit), 0).toFixed(2)).toBe(tb.reduce((s, r) => s + Number(r.credit), 0).toFixed(2));
  });
  it('the ledger of a parent can include its sub-accounts, with their code and name on each line', async () => {
    const own = await as(f.staff, (db) => L.accountLedger(db, f.a.id, bank, '2026-01-01', '2026-12-31'));
    expect(own.rows).toHaveLength(1);
    const all = await as(f.staff, (db) => L.accountLedger(db, f.a.id, bank, '2026-01-01', '2026-12-31', true));
    expect(all.rows.map((r) => r.accountCode).sort()).toEqual(['1900', '1910', '1920']);
    expect(all.closing).toBe('1260.15');
  });
});

describe('Rules', () => {
  it('the parent must be in the same company and of the same type, not itself, and not make a loop', async () => {
    await expect(acct('1930', 'Wrong type', 'asset', rent)).rejects.toThrow(/same type/);
    await expect(as(f.staff, (db) => U.saveAccount(db, f.a.id, { code: '1900', name: 'Bank accounts', type: 'asset', parentId: bank }, bank))).rejects.toThrow(/itself/);
    await expect(as(f.staff, (db) => U.saveAccount(db, f.a.id, { code: '1900', name: 'Bank accounts', type: 'asset', parentId: bankA }, bank))).rejects.toThrow(/loop|inside/);
    const other = (await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, '1950', 'Other company', 'asset') RETURNING id`, [f.b.id])).rows[0].id;
    await expect(acct('1940', 'Cross company', 'asset', other)).rejects.toThrow(/same company|not found/i);
  });
  it('at most three levels', async () => {
    const l3 = await acct('1911', 'Bank A current', 'asset', bankA);
    expect(await row(l3)).toMatchObject({ level: 2 });
    await expect(acct('1912', 'Too deep', 'asset', l3)).rejects.toThrow(/three levels/);
  });
  it('the type of an account with sub-accounts cannot be changed, and the database refuses a bad parent even if the app did not', async () => {
    await expect(as(f.staff, (db) => U.saveAccount(db, f.a.id, { code: '1900', name: 'Bank accounts', type: 'liability' }, bank))).rejects.toThrow();
    await expect(owner.query(`UPDATE accounts SET parent_id = $1 WHERE id = $2`, [rent, bankB])).rejects.toThrow(/same type/);
  });
  it('a client viewer cannot change it; moving an account under another parent keeps every posted entry as it was', async () => {
    await expect(as(f.a.clientViewer, (db) => U.saveAccount(db, f.a.id, { code: '1920', name: 'Bank B', type: 'asset', parentId: null }, bankB))).rejects.toThrow();
    const before = (await owner.query('SELECT count(*)::int AS n, sum(debit)::text AS d FROM journal_lines WHERE account_id = $1', [bankB])).rows[0];
    await as(f.staff, (db) => U.saveAccount(db, f.a.id, { code: '1920', name: 'Bank B', type: 'asset', parentId: null }, bankB));
    expect((await row(bankB)).parentId).toBeNull();
    expect((await owner.query('SELECT count(*)::int AS n, sum(debit)::text AS d FROM journal_lines WHERE account_id = $1', [bankB])).rows[0]).toEqual(before);
    expect((await row(bank)).total).toBe('1010.10');
  });
  it('every change is in the audit log', async () => {
    const n = (await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE company_id = $1 AND table_name = 'accounts'`, [f.a.id])).rows[0].n;
    expect(n).toBeGreaterThan(4);
  });
});
