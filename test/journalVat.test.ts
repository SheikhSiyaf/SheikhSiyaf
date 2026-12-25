// A hand-made journal entry can carry VAT, like a Tally voucher: a line on Output VAT or Input VAT names the taxable amount it is
// the VAT of, and the VAT return counts it (db/migrations/0181). Without the amount the line is still accepted, as before.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import { postEntry, reverseEntry } from '../src/ledger/ledger.js';
import * as R from '../src/books/reportsService.js';

let f: Fixture;
let inputVat: string, outputVat: string, bank: string, expense: string, revenue: string;
const acct = async (id: string, code: string, name: string, type: string) =>
  (await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4) ON CONFLICT (company_id, code) DO UPDATE SET name = accounts.name RETURNING id`, [id, code, name, type])).rows[0].id as string;
const FROM = '2026-06-01', TO = '2026-06-30', DAY = '2026-06-10';
type L = { accountId: string; debit?: string; credit?: string; vatNet?: string };
const post = (lines: L[], date = DAY, sourceType = 'manual') =>
  as(f.staff, (db) => postEntry(db, { companyId: f.a.id, entryDate: date, memo: 'By hand', sourceType, lines }));
const ret = () => as(f.staff, (db) => R.vatReturn(db, f.a.id, FROM, TO));

beforeAll(async () => {
  f = await seed();
  inputVat = await acct(f.a.id, '1200', 'Input VAT', 'asset');
  outputVat = await acct(f.a.id, '2100', 'Output VAT', 'liability');
  bank = await acct(f.a.id, '1010', 'Bank', 'asset');
  expense = await acct(f.a.id, '5400', 'Office costs', 'expense');
  revenue = await acct(f.a.id, '4000', 'Sales', 'income');
});

describe('VAT posted by hand in the Journal', () => {
  it('input VAT on a cost booked by hand is in the return, and the return still agrees with the books', async () => {
    const before = await ret();
    await post([{ accountId: expense, debit: '1000.00' }, { accountId: inputVat, debit: '150.00', vatNet: '1000.00' }, { accountId: bank, credit: '1150.00' }]);
    const r = await ret();
    expect(Number(r.purchases.standard.net) - Number(before.purchases.standard.net)).toBe(1000);
    expect(Number(r.purchases.standard.vat) - Number(before.purchases.standard.vat)).toBe(150);
    expect(r.agreesWithBooks).toBe(true);
  });
  it('output VAT by hand adds to sales; a debit on Output VAT is an adjustment that takes from it', async () => {
    const before = await ret();
    await post([{ accountId: bank, debit: '1150.00' }, { accountId: revenue, credit: '1000.00' }, { accountId: outputVat, credit: '150.00', vatNet: '1000.00' }]);
    await post([{ accountId: revenue, debit: '200.00' }, { accountId: outputVat, debit: '30.00', vatNet: '200.00' }, { accountId: bank, credit: '230.00' }]);
    const r = await ret();
    expect(Number(r.sales.standard.net) - Number(before.sales.standard.net)).toBe(800);
    expect(Number(r.sales.standard.vat) - Number(before.sales.standard.vat)).toBe(120);
    expect(Number(r.sales.standard.adjust) - Number(before.sales.standard.adjust)).toBe(-200);
    expect(r.agreesWithBooks).toBe(true);
  });
  it('a line on a VAT account without the taxable amount is still accepted, and the return says the books hold VAT it does not explain', async () => {
    await post([{ accountId: expense, debit: '100.00' }, { accountId: inputVat, debit: '15.00' }, { accountId: bank, credit: '115.00' }]);
    const r = await ret();
    expect(r.agreesWithBooks).toBe(false);
    // the return names the entry behind the difference, so nobody has to hunt for it
    expect(r.unplaced).toEqual(expect.arrayContaining([expect.objectContaining({ account: '1200', vat: '15.00', memo: 'By hand', date: DAY })]));
    // a line that names its taxable amount is not listed
    expect(r.unplaced.every((x) => x.vat !== '150.00' && x.vat !== '30.00')).toBe(true);
  });
  it('an entry that was reversed is not listed, and a payment of VAT (a debit on Output VAT with no taxable amount) is', async () => {
    const stray = await post([{ accountId: expense, debit: '10.00' }, { accountId: inputVat, debit: '1.50' }, { accountId: bank, credit: '11.50' }]);
    expect((await ret()).unplaced.some((x) => x.vat === '1.50')).toBe(true);
    await as(f.partner, (db) => reverseEntry(db, stray, DAY, 'removed'));
    expect((await ret()).unplaced.some((x) => x.vat === '1.50')).toBe(false);
    await post([{ accountId: outputVat, debit: '500.00' }, { accountId: bank, credit: '500.00' }]);
    expect((await ret()).unplaced).toEqual(expect.arrayContaining([expect.objectContaining({ account: '2100', vat: '-500.00' })]));
  });
  it('a reversal takes the VAT out of the return again', async () => {
    const before = await ret();
    const id = await post([{ accountId: expense, debit: '400.00' }, { accountId: inputVat, debit: '60.00', vatNet: '400.00' }, { accountId: bank, credit: '460.00' }]);
    expect(Number((await ret()).purchases.standard.vat) - Number(before.purchases.standard.vat)).toBe(60);
    await as(f.staff, (db) => reverseEntry(db, id, DAY));
    const after = await ret();
    expect(after.purchases.standard.vat).toBe(before.purchases.standard.vat);
    expect(after.purchases.standard.net).toBe(before.purchases.standard.net);
  });
  it('the taxable amount belongs only on Output VAT or Input VAT, and only on a hand-made entry', async () => {
    await expect(post([{ accountId: expense, debit: '10.00', vatNet: '10.00' }, { accountId: bank, credit: '10.00' }])).rejects.toThrow(/Output VAT or Input VAT/);
    await expect(post([{ accountId: inputVat, debit: '15.00', vatNet: '100.00' }, { accountId: bank, credit: '15.00' }], DAY, 'bill')).rejects.toThrow(/made by hand/);
    await expect(post([{ accountId: inputVat, debit: '15.00', vatNet: '0.00' }, { accountId: bank, credit: '15.00' }])).rejects.toThrow();
  });
  it('a period outside the return dates is not counted', async () => {
    const before = await ret();
    await post([{ accountId: expense, debit: '500.00' }, { accountId: inputVat, debit: '75.00', vatNet: '500.00' }, { accountId: bank, credit: '575.00' }], '2026-07-05');
    expect((await ret()).purchases.standard.vat).toBe(before.purchases.standard.vat);
  });
});
