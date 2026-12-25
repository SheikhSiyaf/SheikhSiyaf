// Pay VAT: the settlement of a return period is recorded in the books by the software, not typed as a journal. Output VAT and Input VAT are cleared for the
// period, the difference goes to the bank, one settlement per period, and a mistaken one can be reversed.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import { postEntry } from '../src/ledger/ledger.js';
import { reverseFromJournal } from '../src/books/ledgerService.js';
import * as R from '../src/books/reportsService.js';
import { settleVat, settlementLines } from '../src/books/vatSettlement.js';

let f: Fixture;
let inputVat: string, outputVat: string, bank: string, cash: string, expense: string, revenue: string, notBank: string;
const acct = async (id: string, code: string, name: string, type: string, isBank = false) =>
  (await owner.query(`INSERT INTO accounts (company_id, code, name, type, is_bank) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (company_id, code) DO UPDATE SET is_bank = EXCLUDED.is_bank RETURNING id`, [id, code, name, type, isBank])).rows[0].id as string;
const Q1 = { from: '2026-01-01', to: '2026-03-31' }, Q2 = { from: '2026-04-01', to: '2026-06-30' };
type L = { accountId: string; debit?: string; credit?: string; vatNet?: string };
const post = (lines: L[], date: string) => as(f.staff, (db) => postEntry(db, { companyId: f.a.id, entryDate: date, memo: 'By hand', sourceType: 'manual', lines }));
const ret = (p: { from: string; to: string }) => as(f.staff, (db) => R.vatReturn(db, f.a.id, p.from, p.to));
const bal = async (accountId: string) => Number((await owner.query(`SELECT coalesce(sum(debit - credit), 0)::numeric(18,2)::text AS v FROM journal_lines WHERE account_id = $1`, [accountId])).rows[0].v);
const settle = (p: { from: string; to: string }, extra: object = {}) => as(f.staff, (db) => settleVat(db, f.a.id, { ...p, date: '2026-04-20', accountId: bank, ...extra }));

beforeAll(async () => {
  f = await seed();
  inputVat = await acct(f.a.id, '1200', 'Input VAT', 'asset');
  outputVat = await acct(f.a.id, '2100', 'Output VAT', 'liability');
  bank = await acct(f.a.id, '1010', 'Bank', 'asset', true);
  cash = await acct(f.a.id, '1020', 'Cash', 'asset', true);
  notBank = await acct(f.a.id, '1900', 'Prepayments', 'asset');
  expense = await acct(f.a.id, '5400', 'Office costs', 'expense');
  revenue = await acct(f.a.id, '4000', 'Sales', 'income');
});

describe('The entry for a settlement', () => {
  const a = { output: 'O', input: 'I' };
  it('VAT payable: debit Output VAT, credit Input VAT, credit the bank with the difference', () => {
    expect(settlementLines(15000n, 5000n, a, 'B')).toEqual([{ accountId: 'O', debit: '150.00' }, { accountId: 'I', credit: '50.00' }, { accountId: 'B', credit: '100.00' }]);
  });
  it('VAT refundable: the bank is debited', () => {
    expect(settlementLines(3000n, 8000n, a, 'B')).toEqual([{ accountId: 'O', debit: '30.00' }, { accountId: 'I', credit: '80.00' }, { accountId: 'B', debit: '50.00' }]);
  });
  it('output and input equal: only the two VAT accounts, no bank line', () => {
    expect(settlementLines(5000n, 5000n, a, null)).toEqual([{ accountId: 'O', debit: '50.00' }, { accountId: 'I', credit: '50.00' }]);
  });
  it('a negative balance on a VAT account is cleared on the other side', () => {
    expect(settlementLines(-1000n, 2000n, a, 'B')).toEqual([{ accountId: 'O', credit: '10.00' }, { accountId: 'I', credit: '20.00' }, { accountId: 'B', debit: '30.00' }]);
  });
});

describe('Pay VAT', () => {
  it('has nothing to settle in a period with no VAT', async () => {
    await expect(settle(Q1)).rejects.toThrow(/nothing to settle/);
  });
  it('records the settlement: both VAT accounts cleared, the net paid from the bank, and the return still agrees with the books', async () => {
    await post([{ accountId: bank, debit: '1150.00' }, { accountId: revenue, credit: '1000.00' }, { accountId: outputVat, credit: '150.00', vatNet: '1000.00' }], '2026-02-10');
    await post([{ accountId: expense, debit: '400.00' }, { accountId: inputVat, debit: '60.00', vatNet: '400.00' }, { accountId: bank, credit: '460.00' }], '2026-02-12');
    const bankBefore = await bal(bank);
    const r = await settle(Q1);
    expect(r).toMatchObject({ output: '150.00', input: '60.00', net: '90.00' });
    expect(await bal(outputVat)).toBe(0);
    expect(await bal(inputVat)).toBe(0);
    expect(bankBefore - (await bal(bank))).toBe(90);
    const entry = (await owner.query(`SELECT source_type, memo, entry_date::text AS d FROM journal_entries WHERE id = $1`, [r.id])).rows[0];
    expect(entry).toEqual({ source_type: 'vat_settlement', memo: 'VAT settlement 2026-01-01 to 2026-03-31', d: '2026-04-20' });
    const after = await ret(Q1);
    expect(after.agreesWithBooks).toBe(true);
    expect(after.settled).toMatchObject({ id: r.id, date: '2026-04-20' });
    // dated in the next period, the settlement does not disturb that period's return either
    expect((await ret(Q2)).agreesWithBooks).toBe(true);
    expect((await ret(Q2)).unplaced).toEqual([]);
  });
  it('is recorded once for a period; reversing it from the Journal allows it again', async () => {
    await expect(settle(Q1)).rejects.toThrow(/already settled/);
    const first = (await ret(Q1)).settled!;
    await as(f.partner, (db) => reverseFromJournal(db, first.id, '2026-04-20'));
    expect((await ret(Q1)).settled).toBeNull();
    expect(await bal(outputVat)).toBe(-150);
    const again = await settle(Q1, { accountId: cash });
    expect(again.net).toBe('90.00');
    expect(await bal(outputVat)).toBe(0);
  });
  it('a refund: when Input VAT is more than Output VAT the bank is debited', async () => {
    await post([{ accountId: expense, debit: '1000.00' }, { accountId: inputVat, debit: '150.00', vatNet: '1000.00' }, { accountId: bank, credit: '1150.00' }], '2026-05-05');
    await post([{ accountId: bank, debit: '57.50' }, { accountId: revenue, credit: '50.00' }, { accountId: outputVat, credit: '7.50', vatNet: '50.00' }], '2026-05-06');
    const bankBefore = await bal(bank);
    const r = await settle(Q2);
    expect(r).toMatchObject({ output: '7.50', input: '150.00', net: '-142.50' });
    expect((await bal(bank)) - bankBefore).toBe(142.5);
  });
  it('refuses an account that is not a bank or cash account, an account of another company, a missing account, and a bad period', async () => {
    const p = { from: '2026-07-01', to: '2026-09-30' };
    await post([{ accountId: bank, debit: '115.00' }, { accountId: revenue, credit: '100.00' }, { accountId: outputVat, credit: '15.00', vatNet: '100.00' }], '2026-07-05');
    await expect(settle(p, { accountId: notBank })).rejects.toThrow(/bank or cash account/);
    await expect(settle(p, { accountId: f.b.cash })).rejects.toThrow(/bank or cash account/);
    await expect(settle(p, { accountId: undefined })).rejects.toThrow(/Choose the bank or cash account/);
    await expect(settle({ from: '2026-09-30', to: '2026-07-01' })).rejects.toThrow(/return period/);
    await expect(settle({ from: '2025-01-01', to: '2026-12-31' })).rejects.toThrow(/at most a year/);
  });
  it('without VAT accounts in the chart it says so', async () => {
    await expect(as(f.staff, (db) => settleVat(db, f.b.id, { ...Q1, date: '2026-04-20' }))).rejects.toThrow(/no Output VAT or Input VAT account/);
  });
});
