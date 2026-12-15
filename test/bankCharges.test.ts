// Bank charges on a payment: the bank's fee is booked as an expense in the SAME entry as the payment.
//   Paid to a supplier:    Dr payables (the payment)  Dr bank charges (the fee)  Cr bank (payment + fee)
//   Received from a customer: Dr bank (receipt - fee)  Dr bank charges (the fee)  Cr receivables (the receipt)
// The fee never changes what is settled on the invoice or bill, carries no VAT here (a fee with recoverable VAT goes
// through an expense bill), can carry a cost centre, and is undone with the payment when the payment is voided.
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import { withBankCharge } from '../src/books/documents.js';
import { trialBalance } from '../src/ledger/ledger.js';
import { CHART_TEMPLATE as CHART } from '../src/books/chartTemplate.js';
import { isMoneyKey } from '../src/books/roleLimits.js';

// The columns are already there (the test database ran the whole file); the account part is what is run again.
const MIGRATION = readFileSync(new URL('../db/migrations/0163_bank_charges.sql', import.meta.url), 'utf8').split('INSERT INTO accounts')[1]!.replace(/^/, 'INSERT INTO accounts');
let f: Fixture, customer: string, supplier: string, bank: string, charges: string;

const lines = async (entryId: string) => (await owner.query(
  `SELECT a.code, l.debit::text AS debit, l.credit::text AS credit, l.cost_centre_id AS cc FROM journal_lines l JOIN accounts a ON a.id = l.account_id
   WHERE l.entry_id = $1 ORDER BY a.code`, [entryId])).rows as { code: string; debit: string; credit: string; cc: string | null }[];
const payRow = async (id: string) => (await owner.query(
  `SELECT journal_entry_id, amount::text AS amount, bank_charge::text AS charge, bank_charge_account_id AS acct FROM payments WHERE id = $1`, [id])).rows[0];
const row = (ls: { code: string; debit: string; credit: string }[], code: string) => ls.find((l) => l.code === code);
const balance = async (code: string) => {
  const rows = await as(f.partner, (db) => trialBalance(db, f.a.id, '2026-12-31'));
  const r = rows.find((x) => x.code === code);
  return r ? (Math.round(Number(r.debit) * 100) - Math.round(Number(r.credit) * 100)) / 100 : 0;
};
const issued = (type: 'invoice' | 'bill', amount: string) => as(f.staff, async (db) => {
  const id = await S.saveDraft(db, f.a.id, { type, contactId: type === 'invoice' ? customer : supplier, issueDate: '2026-05-02', dueDate: '2026-06-02',
    lines: [{ description: 'Goods', quantity: '1', unitPrice: amount, accountId: type === 'invoice' ? f.a.sales : f.a.rent, vatCode: 'zero' as const }] });
  await S.issueDocument(db, id);
  return id;
});
const pay = (over: Partial<S.PaymentInput>) => as(f.staff, (db) => S.recordPayment(db, f.a.id, { date: '2026-05-10', accountId: bank, ...over } as S.PaymentInput));

beforeAll(async () => {
  f = await seed();
  bank = f.a.cash;
  await owner.query('UPDATE accounts SET is_bank = true WHERE id = $1', [bank]);
  for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability'], ['5440', 'Bank charges', 'expense']]) {
    await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [f.a.id, code, name, type]);
  }
  charges = (await owner.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '5440'`, [f.a.id])).rows[0].id;
  customer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Najd Facilities' }));
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Steel Supplies' }));
});

describe('the posting', () => {
  const sys = { receivables: 'R', payables: 'P', claimsPayable: 'C' } as never;
  const base = (d: 'made' | 'received') => [
    ...(d === 'made' ? [{ accountId: 'P', debit: '100.00' }, { accountId: 'B', credit: '100.00' }] : [{ accountId: 'B', debit: '100.00' }, { accountId: 'R', credit: '100.00' }])];
  const sum = (ls: { debit?: string; credit?: string }[]) => ({
    dr: ls.reduce((s, l) => s + Math.round(Number(l.debit ?? 0) * 100), 0), cr: ls.reduce((s, l) => s + Math.round(Number(l.credit ?? 0) * 100), 0) });

  it('a payment made: the bank gives up the payment AND the fee, the fee is an expense', () => {
    const out = withBankCharge(base('made'), 'made', 'B', 250n, 'X', null);
    expect(out).toEqual([{ accountId: 'P', debit: '100.00' }, { accountId: 'B', credit: '102.50' }, { accountId: 'X', costCentreId: null, debit: '2.50' }]);
    expect(sum(out).dr).toBe(sum(out).cr);
  });
  it('a payment received: the bank gets the receipt less the fee, the fee is an expense', () => {
    const out = withBankCharge(base('received'), 'received', 'B', 250n, 'X', 'CC1');
    expect(out).toEqual([{ accountId: 'B', debit: '97.50' }, { accountId: 'R', credit: '100.00' }, { accountId: 'X', costCentreId: 'CC1', debit: '2.50' }]);
    expect(sum(out).dr).toBe(sum(out).cr);
  });
  it('no fee changes nothing, and a fee that would leave nothing in the bank is refused', () => {
    expect(withBankCharge(base('made'), 'made', 'B', 0n, 'X', null)).toEqual(base('made'));
    expect(() => withBankCharge(base('received'), 'received', 'B', 10000n, 'X', null)).toThrow(/less than/);
    void sys;
  });
});

describe('a payment made with a bank charge', () => {
  it('posts the fee to Bank charges in the same entry, settles only the bill, and the books balance', async () => {
    const bill = await issued('bill', '1000.00');
    const before = { bank: await balance('1000'), fee: await balance('5440') };
    const id = await pay({ direction: 'made', contactId: supplier, amount: '1000.00', bankCharge: '5.75', bankChargeAccountId: charges, allocations: [{ documentId: bill, amount: '1000.00' }] });
    const p = await payRow(id);
    expect(p).toMatchObject({ amount: '1000.00', charge: '5.75', acct: charges });
    const ls = await lines(p.journal_entry_id);
    expect(row(ls, '2000')).toMatchObject({ debit: '1000.00', credit: '0.00' });
    expect(row(ls, '1000')).toMatchObject({ debit: '0.00', credit: '1005.75' });
    expect(row(ls, '5440')).toMatchObject({ debit: '5.75', credit: '0.00' });
    expect(await balance('1000')).toBe(before.bank - 1005.75);
    expect(await balance('5440')).toBe(before.fee + 5.75);
    expect((await owner.query('SELECT document_amount_due($1)::text AS d', [bill])).rows[0].d).toBe('0.00');   // the bill is paid in full by the 1,000.00
  });

  it('uses the company\'s "Bank charges" account when none is chosen', async () => {
    const id = await pay({ direction: 'made', contactId: supplier, amount: '200.00', bankCharge: '1.00' });
    expect((await payRow(id)).acct).toBe(charges);
  });

  it('a charge of 0 or an empty charge posts exactly as before', async () => {
    const a = await pay({ direction: 'made', contactId: supplier, amount: '50.00', bankCharge: '0.00' });
    const b = await pay({ direction: 'made', contactId: supplier, amount: '50.00', bankCharge: '' });
    for (const id of [a, b]) {
      const p = await payRow(id);
      expect(p).toMatchObject({ charge: '0.00', acct: null });
      expect((await lines(p.journal_entry_id)).map((l) => l.code)).toEqual(['1000', '2000']);
    }
  });

  it('voiding the payment undoes the fee with it', async () => {
    const feeBefore = await balance('5440'), bankBefore = await balance('1000');
    const id = await pay({ direction: 'made', contactId: supplier, amount: '300.00', bankCharge: '3.00' });
    expect(await balance('5440')).toBe(feeBefore + 3);
    await as(f.staff, (db) => S.voidPayment(db, id, '2026-05-12'));
    expect(await balance('5440')).toBe(feeBefore);
    expect(await balance('1000')).toBe(bankBefore);
  });
});

describe('a payment received with a bank charge', () => {
  it('the bank gets the receipt less the fee and the invoice is settled by the full receipt', async () => {
    const inv = await issued('invoice', '500.00');
    const id = await pay({ direction: 'received', contactId: customer, amount: '500.00', bankCharge: '2.50', bankChargeAccountId: charges, allocations: [{ documentId: inv, amount: '500.00' }] });
    const ls = await lines((await payRow(id)).journal_entry_id);
    expect(row(ls, '1000')).toMatchObject({ debit: '497.50' });
    expect(row(ls, '1100')).toMatchObject({ credit: '500.00' });
    expect(row(ls, '5440')).toMatchObject({ debit: '2.50' });
    expect((await owner.query('SELECT document_amount_due($1)::text AS d', [inv])).rows[0].d).toBe('0.00');
  });
  it('a fee as large as the receipt is refused', async () => {
    await expect(pay({ direction: 'received', contactId: customer, amount: '10.00', bankCharge: '10.00' })).rejects.toMatchObject({ key: 'err.bankChargeTooHigh' });
  });
});

describe('what is refused', () => {
  const made = (over: Partial<S.PaymentInput>) => pay({ direction: 'made', contactId: supplier, amount: '100.00', ...over });
  it('a negative or badly written fee', async () => {
    await expect(made({ bankCharge: '-1.00' })).rejects.toMatchObject({ key: 'err.bankCharge' });
    await expect(made({ bankCharge: 'abc' })).rejects.toMatchObject({ key: 'err.bankCharge' });
    await expect(made({ bankCharge: '1.234' })).rejects.toMatchObject({ key: 'err.bankCharge' });
  });
  it('an account that is not an expense, or is another company\'s', async () => {
    await expect(made({ bankCharge: '1.00', bankChargeAccountId: f.a.sales })).rejects.toMatchObject({ key: 'err.bankChargeAccount' });
    await expect(made({ bankCharge: '1.00', bankChargeAccountId: f.b.rent })).rejects.toMatchObject({ key: 'err.bankChargeAccount' });
  });
  it('a fee with no Bank charges account to put it on', async () => {
    await owner.query(`UPDATE accounts SET name = 'Bank fees (old)' WHERE id = $1`, [charges]);
    try { await expect(made({ bankCharge: '1.00' })).rejects.toMatchObject({ key: 'err.bankChargeAccount' }); }
    finally { await owner.query(`UPDATE accounts SET name = 'Bank charges' WHERE id = $1`, [charges]); }
  });
  it('a fee dated in a locked period, like the payment itself', async () => {
    await owner.query(`INSERT INTO periods (company_id, start_date, end_date, locked_at) VALUES ($1, '2025-01-01', '2025-01-31', now()) ON CONFLICT DO NOTHING`, [f.a.id]);
    await expect(made({ bankCharge: '1.00', date: '2025-01-15' })).rejects.toThrow();
  });
});

describe('cost centres', () => {
  it('an account that needs a cost centre refuses a fee without one, and keeps the one it is given', async () => {
    await expect(pay({ direction: 'made', contactId: supplier, amount: '100.00', bankCharge: '1.00', bankChargeAccountId: f.a.branchCosts })).rejects.toThrow(/cost centre/i);
    const id = await pay({ direction: 'made', contactId: supplier, amount: '100.00', bankCharge: '1.00', bankChargeAccountId: f.a.branchCosts, bankChargeCostCentreId: f.a.branch1 });
    const ls = await lines((await payRow(id)).journal_entry_id);
    expect(row(ls, '5100')).toMatchObject({ debit: '1.00', cc: f.a.branch1 });
  });
  it('a cost centre of another company is refused', async () => {
    await expect(pay({ direction: 'made', contactId: supplier, amount: '100.00', bankCharge: '1.00', bankChargeCostCentreId: f.b.headOffice })).rejects.toThrow();
  });
});

describe('a payment in another currency', () => {
  it('the fee is in the company currency and is added to what leaves the bank', async () => {
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1,'4951','Realised exchange gains and losses','income') ON CONFLICT DO NOTHING`, [f.a.id]);
    const bill = await as(f.staff, async (db) => {
      const id = await S.saveDraft(db, f.a.id, { type: 'bill', contactId: supplier, issueDate: '2026-05-02', dueDate: '2026-06-02', currency: 'USD', fxRate: '3.75',
        lines: [{ description: 'Parts', quantity: '1', unitPrice: '100.00', accountId: f.a.rent, vatCode: 'zero' as const }] });
      await S.issueDocument(db, id);
      return id;
    });
    const id = await pay({ direction: 'made', contactId: supplier, amount: '100.00', currency: 'USD', fxRate: '3.75', bankCharge: '4.00', allocations: [{ documentId: bill, amount: '100.00' }] });
    const ls = await lines((await payRow(id)).journal_entry_id);
    expect(row(ls, '2000')).toMatchObject({ debit: '375.00' });
    expect(row(ls, '1000')).toMatchObject({ credit: '379.00' });
    expect(row(ls, '5440')).toMatchObject({ debit: '4.00' });
  });
});

describe('separation and controls', () => {
  it('another company cannot read the payment', async () => {
    const id = await pay({ direction: 'made', contactId: supplier, amount: '10.00', bankCharge: '0.50' });
    await expect(as(f.b.clientAccountant, (db) => S.getPayment(db, id))).rejects.toThrow();
  });
  it('the fee is shown on the payment, and is written to the audit log with the payment', async () => {
    const id = await pay({ direction: 'made', contactId: supplier, amount: '10.00', bankCharge: '0.50' });
    const got = await as(f.staff, (db) => S.getPayment(db, id));
    expect(got).toMatchObject({ bankCharge: '0.50', bankChargeAccountId: charges });
    const log = await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE table_name = 'payments' AND row_id = $1`, [id]);
    expect(log.rows[0].n).toBeGreaterThan(0);
  });
  it('a payment is never edited to add a fee afterwards', async () => {
    const id = await pay({ direction: 'made', contactId: supplier, amount: '10.00' });
    await expect(owner.query('UPDATE payments SET bank_charge = 5 WHERE id = $1', [id])).rejects.toThrow(/never changed/);
  });
  it('the fee is hidden from roles that may not see amounts', () => {
    expect(isMoneyKey('bankCharge')).toBe(true);
  });
});

describe('the chart and the migration', () => {
  it('the standard chart for new companies has a Bank charges expense account, and no code is used twice', () => {
    expect(CHART.find((a) => a.name === 'Bank charges')).toMatchObject({ type: 'expense', code: '5440' });
    expect(new Set(CHART.map((a) => a.code)).size).toBe(CHART.length);
  });
  it('the migration gives an existing company the account once, on the first free code, and posts nothing', async () => {
    const co = f.b.id;
    const entriesBefore = Number((await owner.query('SELECT count(*) AS n FROM journal_entries WHERE company_id = $1', [co])).rows[0].n);
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, '5440', 'Something else', 'expense') ON CONFLICT DO NOTHING`, [co]);
    await owner.query(MIGRATION);
    const got = (await owner.query(`SELECT code, type FROM accounts WHERE company_id = $1 AND name = 'Bank charges'`, [co])).rows;
    expect(got).toEqual([{ code: '5441', type: 'expense' }]);
    await owner.query(MIGRATION);
    expect((await owner.query(`SELECT count(*)::int AS n FROM accounts WHERE company_id = $1 AND name = 'Bank charges'`, [co])).rows[0].n).toBe(1);
    expect(Number((await owner.query('SELECT count(*) AS n FROM journal_entries WHERE company_id = $1', [co])).rows[0].n)).toBe(entriesBefore);
  });
});
