// Past documents from the old books (migration 0120): two years of invoices, credit notes, bills, expenses and the payments that settled them.
// They are real postings on their own dates, with their own numbers, and are never sent to e-invoicing.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as I from '../src/books/importService.js';
import * as G from '../src/books/goLiveService.js';
import { configureDateRules } from '../src/books/dateRules.js';

let f: Fixture;
const H = { inv: 'history-invoices', bill: 'history-bills', exp: 'history-expenses', pay: 'history-payments' } as const;
const INV = ['Customer', 'Type', 'Invoice number', 'Issue date', 'Due date', 'Amount before VAT', 'VAT', 'Revenue account code', 'Original invoice number'];
const BILL = ['Supplier', 'Type', 'Bill number', 'Issue date', 'Due date', 'Amount before VAT', 'VAT', 'Expense account code', 'Original bill number'];
const EXP = ['Paid to', 'Expense number', 'Date', 'Amount before VAT', 'VAT', 'Expense account code', 'Paid from (bank or cash account code)'];
const PAY = ['Receipt or payment', 'Customer or supplier', 'Receipt or payment number', 'Date', 'Amount', 'Bank or cash account code', 'Invoice or bill number it settles', 'Method'];
const preview = (kind: string, rows: string[][]) => as(f.staff, (db) => I.preview(db, f.a.id, kind as never, rows));
const run = (kind: string, rows: string[][]) => as(f.staff, (db) => I.run(db, f.a.id, kind as never, rows));
const entryOf = async (kind: string, number: string) => (await owner.query(
  `SELECT a.code, l.debit::text, l.credit::text FROM documents d JOIN journal_lines l ON l.entry_id = d.journal_entry_id JOIN accounts a ON a.id = l.account_id
   WHERE d.company_id = $1 AND d.type = $2 AND d.number = $3 ORDER BY a.code`, [f.a.id, kind, number])).rows;
const docRow = async (kind: string, number: string) => (await owner.query(
  `SELECT id, status, issue_date::text AS d, due_date::text AS due, is_history, gross_total::text AS gross, document_amount_due(id)::text AS due_now
   FROM documents WHERE company_id = $1 AND type = $2 AND number = $3`, [f.a.id, kind, number])).rows[0];

beforeAll(async () => {
  f = await seed();
  await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, '1100', 'Receivables', 'asset'), ($1, '1200', 'Input VAT', 'asset'), ($1, '2000', 'Payables', 'liability'), ($1, '3000', 'Opening balances', 'equity')`, [f.a.id]);
  await owner.query('UPDATE accounts SET is_bank = true WHERE id = $1', [f.a.cash]);
  await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Steel', country: 'SA' }));
  await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Najd Wholesale' }));
});

describe('History import needs an open migration', () => {
  it('is refused before the migration has started', async () => {
    const p = await preview(H.inv, [INV, ['Gulf Steel', 'invoice', 'OLD-1', '2025-03-01', '2025-03-31', '1000.00', '150.00', '4000', '']]);
    expect(p.rows[0]!.problems).toContain('imp.p.notMigrating');
    await expect(run(H.inv, [INV, ['Gulf Steel', 'invoice', 'OLD-1', '2025-03-01', '', '1000.00', '150.00', '4000', '']])).rejects.toThrow();
  });
  it('starts', async () => { await as(f.staff, (db) => G.start(db, f.a.id, { goLiveDate: '2026-02-01' })); });
});

describe('Past invoices and credit notes', () => {
  it('keeps number and date, posts revenue and VAT, and never creates an e-invoice (even with the real date rules on)', async () => {
    configureDateRules({ allowHistorical: false });
    try {
      const r = await run(H.inv, [INV,
        ['Gulf Steel', 'invoice', 'OLD-1', '2025-03-01', '2025-03-31', '1000.00', '150.00', '4000', ''],
        ['Gulf Steel', 'invoice', 'OLD-2', '2025-04-01', '', '2000.00', '300.00', '4000', '']]);
      expect(r.imported).toBe(2);
    } finally { configureDateRules({ allowHistorical: process.env.NUSUH_HISTORICAL_DATES === 'on' }); }
    const d = await docRow('invoice', 'OLD-1');
    expect(d).toMatchObject({ status: 'issued', d: '2025-03-01', due: '2025-03-31', is_history: true, gross: '1150.00', due_now: '1150.00' });
    expect(await entryOf('invoice', 'OLD-1')).toEqual([
      { code: '1100', debit: '1150.00', credit: '0.00' }, { code: '2100', debit: '0.00', credit: '150.00' }, { code: '4000', debit: '0.00', credit: '1000.00' }]);
    expect((await owner.query('SELECT count(*)::int AS n FROM einvoices WHERE document_id = $1', [d.id])).rows[0].n).toBe(0);
    await expect(as(f.staff, (db) => db.query(
      `INSERT INTO einvoices (company_id, document_id, scheme, kind, uuid, xml, status) VALUES ($1, $2, 'zatca', 'standard', gen_random_uuid(), '<x/>', 'ready')`, [f.a.id, d.id]))).rejects.toThrow(/history/i);
  });
  it('a credit note reduces the original and posts the other way', async () => {
    await run(H.inv, [INV, ['Gulf Steel', 'credit note', 'CN-1', '2025-04-20', '', '200.00', '30.00', '4000', 'OLD-1']]);
    expect(await entryOf('credit_note', 'CN-1')).toEqual([
      { code: '1100', debit: '0.00', credit: '230.00' }, { code: '2100', debit: '30.00', credit: '0.00' }, { code: '4000', debit: '200.00', credit: '0.00' }]);
    expect((await docRow('invoice', 'OLD-1')).due_now).toBe('920.00');
  });
  it('flags the rows that cannot be brought in, in plain keys', async () => {
    const p = await preview(H.inv, [INV,
      ['Gulf Steel', 'invoice', 'OLD-1', '2025-03-01', '', '1000.00', '150.00', '4000', ''],          // already there
      ['Gulf Steel', 'invoice', 'NEW-1', '2026-02-01', '', '100.00', '15.00', '4000', ''],            // on the go-live date
      ['Nobody', 'invoice', 'NEW-2', '2025-05-01', '', '100.00', '15.00', '4000', ''],                // unknown customer
      ['Gulf Steel', 'invoice', 'NEW-3', '2025-05-01', '', '100.00', '15.00', '5000', ''],            // an expense account
      ['Gulf Steel', 'credit note', 'CN-9', '2025-05-01', '', '100.00', '15.00', '4000', 'MISSING'],  // original not in books
      ['Gulf Steel', 'invoice', 'NEW-5', '2025-05-01', '', '100.00', '99.00', '4000', ''],            // VAT far from 15%
      ['Gulf Steel', 'invoice', 'NEW-6', '2025-05-01', '', '100.00', '15.00', '4000', ''],
      ['Gulf Steel', 'invoice', 'NEW-6', '2025-05-02', '', '100.00', '15.00', '4000', '']]);          // repeated
    const s = p.rows.map((r) => `${r.status}:${r.problems.join(',')}`);
    expect(s[0]).toBe('exists:');
    expect(s[1]).toContain('imp.p.afterGoLive');
    expect(s[2]).toContain('imp.p.noContact');
    expect(s[3]).toContain('imp.p.wrongAccountType');
    expect(s[4]).toContain('imp.p.noOriginal');
    expect(s[6]).toBe('new:');
    expect(s[7]).toContain('imp.p.repeated');
    // A VAT figure the rate cannot explain is refused by the service itself, not silently kept.
    await expect(run(H.inv, [INV, ['Gulf Steel', 'invoice', 'NEW-5', '2025-05-01', '', '100.00', '99.00', '4000', '']])).rejects.toThrow(/VAT/);
  });
  it('accepts the halala the old system rounded differently, without the new-document rounding rule', async () => {
    // 3 lines worth of rounding: 10.10 at 15% is 1.515; the old system declared 1.51.
    await run(H.inv, [INV, ['Gulf Steel', 'invoice', 'OLD-ROUND', '2025-05-01', '', '10.10', '1.51', '4000', '']]);
    expect((await docRow('invoice', 'OLD-ROUND')).gross).toBe('11.61');
  });
  it('a history document stays one', async () => {
    const d = await docRow('invoice', 'OLD-1');
    await expect(owner.query('UPDATE documents SET is_history = false WHERE id = $1', [d.id])).rejects.toThrow();
  });
});

describe('Past bills, credits and expenses', () => {
  it('a bill posts expense and input VAT against payables; a supplier credit reverses it', async () => {
    await run(H.bill, [BILL, ['Najd Wholesale', 'bill', 'SUP-1', '2025-05-10', '2025-06-09', '500.00', '75.00', '5000', '']]);
    expect(await entryOf('bill', 'SUP-1')).toEqual([
      { code: '1200', debit: '75.00', credit: '0.00' }, { code: '2000', debit: '0.00', credit: '575.00' }, { code: '5000', debit: '500.00', credit: '0.00' }]);
    await run(H.bill, [BILL, ['Najd Wholesale', 'credit', 'SC-1', '2025-05-20', '', '100.00', '15.00', '5000', 'SUP-1']]);
    expect((await docRow('bill', 'SUP-1')).due_now).toBe('460.00');
  });
  it('an expense is paid out of the bank account on its own date', async () => {
    await run(H.exp, [EXP, ['Riyadh Electricity', 'EXP-1', '2025-06-10', '1000.00', '150.00', '5000', '1000']]);
    expect(await entryOf('expense', 'EXP-1')).toEqual([
      { code: '1000', debit: '0.00', credit: '1150.00' }, { code: '1200', debit: '150.00', credit: '0.00' }, { code: '5000', debit: '1000.00', credit: '0.00' }]);
    expect((await docRow('expense', 'EXP-1')).d).toBe('2025-06-10');
  });
  it('an expense must say which bank account paid it', async () => {
    const p = await preview(H.exp, [EXP, ['Someone', 'EXP-2', '2025-06-11', '10.00', '0', '5000', '5000']]);
    expect(p.rows[0]!.problems).toContain('imp.p.wrongAccountType');
  });
});

describe('Past payments', () => {
  it('a receipt settles the invoice it names, on its own date', async () => {
    await run(H.pay, [PAY, ['receipt', 'Gulf Steel', 'RCT-1', '2025-04-15', '1150.00', '1000', 'OLD-2', 'bank transfer']]);
    expect((await docRow('invoice', 'OLD-2')).due_now).toBe('1150.00');
    const p = (await owner.query(`SELECT payment_date::text AS d, reference FROM payments WHERE company_id = $1 AND reference = 'Imported · RCT-1'`, [f.a.id])).rows[0];
    expect(p).toMatchObject({ d: '2025-04-15' });
  });
  it('a payment to a supplier settles the bill', async () => {
    await run(H.pay, [PAY, ['payment', 'Najd Wholesale', 'PAY-1', '2025-06-01', '460.00', '1000', 'SUP-1', 'cheque']]);
    expect((await docRow('bill', 'SUP-1')).due_now).toBe('0.00');
  });
  it('refuses more than is due, an unknown invoice, and a repeat of the same receipt', async () => {
    const p = await preview(H.pay, [PAY,
      ['receipt', 'Gulf Steel', 'RCT-2', '2025-05-15', '9999.00', '1000', 'OLD-2', ''],
      ['receipt', 'Gulf Steel', 'RCT-3', '2025-05-15', '10.00', '1000', 'NOPE', ''],
      ['receipt', 'Gulf Steel', 'RCT-1', '2025-04-15', '1150.00', '1000', 'OLD-2', '']]);
    expect(p.rows[0]!.problems).toContain('imp.p.overSettles');
    expect(p.rows[1]!.problems).toContain('imp.p.noDocument');
    expect(p.rows[2]!.status).toBe('exists');
  });
  it('a receipt on or after go-live is not history', async () => {
    const p = await preview(H.pay, [PAY, ['receipt', 'Gulf Steel', 'RCT-4', '2026-02-01', '10.00', '1000', 'OLD-2', '']]);
    expect(p.rows[0]!.problems).toContain('imp.p.afterGoLive');
  });
});

describe('The old closing trial balance', () => {
  const TB = ['Account code', 'Account name (for reference)', 'Debit', 'Credit'];
  it('lists the accounts where the books differ from it, and blocks the report until they agree', async () => {
    await run('reference-tb', [TB, ['1000', 'Cash', '1.00', '0'], ['4000', 'Sales', '0', '1.00']]);
    const r = await as(f.staff, (db) => G.report(db, f.a.id));
    expect(r.reference.provided).toBe(true);
    expect(r.reference.differences.map((d) => d.code)).toContain('4000');
    expect(r.problems).toContain('golive.p.reference');
    expect(r.ok).toBe(false);
  });
  it('is replaced as a whole, and matches when it equals the ledger', async () => {
    const tb = (await owner.query(`SELECT a.code, sum(l.debit - l.credit)::text AS net FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id JOIN accounts a ON a.id = l.account_id
      WHERE e.company_id = $1 AND e.entry_date < '2026-02-01' GROUP BY a.code HAVING sum(l.debit - l.credit) <> 0`, [f.a.id])).rows;
    const rows = tb.map((x) => (Number(x.net) > 0 ? [x.code, '', x.net, '0'] : [x.code, '', '0', String(-Number(x.net))]));
    await run('reference-tb', [TB, ...rows]);
    const r = await as(f.staff, (db) => G.report(db, f.a.id));
    expect(r.reference).toEqual({ provided: true, differences: [] });
    expect(r.problems).not.toContain('golive.p.reference');
  });
  it('cannot be changed once the migration is no longer open', async () => {
    await owner.query(`UPDATE go_live SET status = 'submitted' WHERE company_id = $1`, [f.a.id]);
    try { await expect(run('reference-tb', [TB, ['1000', '', '1', '0']])).rejects.toThrow(); }
    finally { await owner.query(`UPDATE go_live SET status = 'migrating' WHERE company_id = $1`, [f.a.id]); }
  });
});

describe('The books stay in agreement', () => {
  it('the ledger balances and receivables and payables agree with the customer and supplier ledgers', async () => {
    const r = await as(f.staff, (db) => G.report(db, f.a.id));
    expect(r.trial.balanced).toBe(true);
    expect(r.receivables.agrees).toBe(true);
    expect(r.payables.agrees).toBe(true);
  });
  afterAll(() => configureDateRules({ allowHistorical: process.env.NUSUH_HISTORICAL_DATES === 'on' }));
});

describe('Past journals', () => {
  const J = ['Journal number', 'Date', 'Account code', 'Debit', 'Credit', 'Description'];
  it('posts each journal whole, on its own date, and keeps the books balanced', async () => {
    const r = await run('history-journals', [J,
      ['JV-1', '2025-09-30', '5000', '12000.00', '', 'September payroll'], ['JV-1', '2025-09-30', '1000', '', '12000.00', 'September payroll']]);
    expect(r.imported).toBe(1);
    const e = (await owner.query(`SELECT entry_date::text AS d, memo, id FROM journal_entries WHERE company_id = $1 AND memo LIKE 'JV-1 · %'`, [f.a.id])).rows[0];
    expect(e).toMatchObject({ d: '2025-09-30', memo: 'JV-1 · September payroll' });
  });
  it('refuses unbalanced journals, receivables and payables, a date on or after go-live, and a repeat', async () => {
    const p = await preview('history-journals', [J,
      ['JV-2', '2025-10-31', '5000', '10.00', '', ''], ['JV-2', '2025-10-31', '1000', '', '9.00', ''],
      ['JV-3', '2025-10-31', '1100', '10.00', '', ''], ['JV-3', '2025-10-31', '4000', '', '10.00', ''],
      ['JV-4', '2026-02-01', '5000', '10.00', '', ''], ['JV-4', '2026-02-01', '1000', '', '10.00', ''],
      ['JV-1', '2025-09-30', '5000', '12000.00', '', ''], ['JV-1', '2025-09-30', '1000', '', '12000.00', ''],
      ['JV-5', '2025-10-31', '5000', '10.00', '', '']]);
    const s = p.rows.map((x) => `${x.status}:${x.problems.join(',')}`);
    expect(s[0]).toContain('imp.p.groupUnbalanced');
    expect(s[2]).toContain('imp.p.controlAccount');
    expect(s[4]).toContain('imp.p.afterGoLive');
    expect(s[6]).toBe('exists:');
    expect(s[8]).toContain('imp.p.groupOneLine');
    await expect(run('history-journals', [J, ['JV-2', '2025-10-31', '5000', '10.00', '', ''], ['JV-2', '2025-10-31', '1000', '', '9.00', '']])).rejects.toThrow();
  });
});

describe('Past bank statement lines', () => {
  const B = ['Bank or cash account code', 'Date', 'Description', 'Reference', 'Amount (money in positive, out negative)', 'Balance after'];
  it('are stored for reference as already reconciled, and posts nothing', async () => {
    const before = (await owner.query('SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1', [f.a.id])).rows[0].n;
    const r = await run('history-bank', [B, ['1000', '2025-09-12', 'Transfer in', 'F1', '1150.00', '1150.00'], ['1000', '2025-09-13', 'Payment out', '', '-460.00', '690.00']]);
    expect(r.imported).toBe(2);
    expect((await owner.query('SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1', [f.a.id])).rows[0].n).toBe(before);
    expect((await owner.query(`SELECT status, count(*)::int AS n FROM bank_statement_lines WHERE company_id = $1 GROUP BY status`, [f.a.id])).rows).toEqual([{ status: 'ignored', n: 2 }]);
  });
  it('a repeat is skipped, and a bad account or a date after go-live is refused', async () => {
    const again = await run('history-bank', [B, ['1000', '2025-09-12', 'Transfer in', 'F1', '1150.00', '1150.00'], ['1000', '2025-09-14', 'Another', '', '5.00', '695.00']]);
    expect(again).toMatchObject({ imported: 1, skipped: 1 });
    const p = await preview('history-bank', [B, ['5000', '2025-09-12', 'x', '', '1.00', ''], ['1000', '2026-03-01', 'x', '', '1.00', '']]);
    expect(p.rows[0]!.problems).toContain('imp.p.noBankAccount');
    expect(p.rows[1]!.problems).toContain('imp.p.afterGoLive');
    // the company has one bank account, so that is the account the first row means; a date after go-live has no guess
    expect(p.rows[0]!.fixes).toEqual({ bankCode: '1000' });
    expect(p.rows[1]!.fixes).toBeUndefined();
  });
  it('the Migration Report compares the last statement balance with the bank account in the books', async () => {
    const r = await as(f.staff, (db) => G.report(db, f.a.id));
    expect(r.banks.map((b) => b.code)).toContain('1000');
    expect(r.problems).toContain('golive.p.bank');
  });
});

describe('The PDF of an old-books document', () => {
  it('prints no QR code and carries no e-invoice XML, because it was never reported to ZATCA', async () => {
    const { taxDocumentPdf } = await import('../src/books/documentPdf.js');
    const d = await docRow('invoice', 'OLD-1');
    const pdf = await as(f.staff, (db) => taxDocumentPdf(db, d.id));
    expect(pdf).toMatchObject({ qrTags: 0, xmlAttached: false });
    expect(pdf.bytes.length).toBeGreaterThan(1000);
  });
});

describe('Open documents brought in as balances', () => {
  const OPEN = ['Customer', 'Number', 'Issue date', 'Amount'];
  it('a document dated before go-live is a balance; one dated on or after go-live is a new sale and is refused with the reason', async () => {
    const p = await preview('open-invoices', [OPEN,
      ['Gulf Steel', 'OB-OLD', '2026-01-31', '115.00'],
      ['Gulf Steel', 'OB-NEW', '2026-02-01', '115.00']]);
    expect(p.rows[0]!.problems).not.toContain('imp.p.openAfterGoLive');
    expect(p.rows[1]!.problems).toContain('imp.p.openAfterGoLive');
    expect(p.rows[1]!.status).toBe('error');
    const bills = await preview('open-bills', [['Supplier', 'Number', 'Issue date', 'Amount'], ['Najd Wholesale', 'OB-B', '2026-03-15', '50.00']]);
    expect(bills.rows[0]!.problems).toContain('imp.p.openAfterGoLive');
  });
});
