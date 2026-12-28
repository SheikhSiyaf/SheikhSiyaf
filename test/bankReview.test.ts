// The guided statement review: what is suggested (with the facts behind it), confirming it in one go, and what is left to ask about.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as B from '../src/books/bankService.js';
import * as S from '../src/books/documentsService.js';
import { postEntry } from '../src/ledger/ledger.js';

let f: Fixture;
let bank: string;   // bank_accounts.id of 1000
let inputVat: string, customer: string, supplier: string, fuel: string;

beforeAll(async () => {
  f = await seed();
  await owner.query(`UPDATE accounts SET is_bank = true WHERE id = $1`, [f.a.cash]);
  for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability'],
    ['3000', 'Owner', 'equity'], ['5400', 'Fuel', 'expense']]) {
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4)`, [f.a.id, code, name, type]);
  }
  const acct = async (code: string) => (await owner.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = $2`, [f.a.id, code])).rows[0].id;
  inputVat = await acct('1200'); fuel = await acct('5400');
  bank = (await owner.query(`SELECT id FROM bank_accounts WHERE account_id = $1`, [f.a.cash])).rows[0].id;
  customer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Steel' }));
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Najd Wholesale' }));
});

const line = (date: string, description: string, amount: string) => ({ date, description, reference: null, amount, balance: null });
const invoice = (amount: string, date: string) => as(f.staff, async (db) => {
  const d = await S.saveDraft(db, f.a.id, { type: 'invoice', contactId: customer, issueDate: date, dueDate: date,
    lines: [{ description: 'Steel', quantity: '1', unitPrice: amount, accountId: f.a.sales, vatCode: 'standard' }] });
  await S.issueDocument(db, d); return d;
});

describe('Statement review', () => {
  it('lists what is suggested with the facts behind it, and what has to be asked', async () => {
    // Already in the books: a customer payment of 575.00 on 2 April; the statement shows it a day later under a different text.
    const paidInv = await invoice('500.00', '2026-04-01');
    await as(f.staff, (db) => S.recordPayment(db, f.a.id, { direction: 'received', contactId: customer, date: '2026-04-02', amount: '575.00',
      accountId: f.a.cash, allocations: [{ documentId: paidInv, amount: '575.00' }] }));
    // Not in the books: a transfer for exactly an open invoice, with the customer's name in the text.
    await invoice('1000.00', '2026-04-05');
    await as(f.staff, (db) => B.importStatement(db, bank, { lines: [line('2026-04-03', 'CHEQUE DEPOSIT 4471', '575.00'),
      line('2026-04-10', 'TRF FROM GULF STEEL', '1150.00'), line('2026-04-11', 'UNKNOWN DEPOSIT 99', '320.00')] }));
    const r = await as(f.staff, (db) => B.reviewStatement(db, bank));
    expect(r.total).toBe(3);
    const cheque = r.suggested.find((x) => x.description === 'CHEQUE DEPOSIT 4471')!;
    expect(cheque.suggestion.kind).toBe('match');
    expect(cheque.evidence).toEqual({ sameAmount: true, daysApart: 1, sameName: false });
    const pay = r.suggested.find((x) => x.description === 'TRF FROM GULF STEEL')!;
    expect(pay.suggestion.kind).toBe('pay');
    expect(pay.evidence).toMatchObject({ sameAmount: true, sameName: true });
    expect(r.toAsk.map((x) => x.description)).toEqual(['UNKNOWN DEPOSIT 99']);
  });

  it('confirms the clear ones together and leaves the line nobody could name open', async () => {
    const res = await as(f.staff, (db) => B.acceptSuggestions(db, bank, {}));
    expect(res.done).toEqual({ match: 1, pay: 1, rule: 0 });
    expect(res.failed).toEqual([]);
    const all = await as(f.staff, (db) => B.statementLines(db, bank, { status: 'all' }));
    expect(all.find((x) => x.description === 'CHEQUE DEPOSIT 4471')!.status).toBe('matched');
    expect(all.find((x) => x.description === 'TRF FROM GULF STEEL')!.status).toBe('matched');
    expect(all.find((x) => x.description === 'UNKNOWN DEPOSIT 99')!.status).toBe('open');
    // Nothing is left to confirm; the open line is still the one to ask about.
    const r = await as(f.staff, (db) => B.reviewStatement(db, bank));
    expect(r.suggested).toEqual([]);
    expect(r.toAsk).toHaveLength(1);
  });

  it('confirms only the lines asked for', async () => {
    await invoice('200.00', '2026-05-01'); await invoice('300.00', '2026-05-01');
    await as(f.staff, (db) => B.importStatement(db, bank, { lines: [line('2026-05-02', 'TRF FROM GULF STEEL A', '230.00'), line('2026-05-03', 'TRF FROM GULF STEEL B', '345.00')] }));
    const r = await as(f.staff, (db) => B.reviewStatement(db, bank));
    const a = r.suggested.find((x) => x.description === 'TRF FROM GULF STEEL A')!;
    const res = await as(f.staff, (db) => B.acceptSuggestions(db, bank, { lineIds: [a.id] }));
    expect(res.done.pay).toBe(1);
    const all = await as(f.staff, (db) => B.statementLines(db, bank, { status: 'all' }));
    expect(all.find((x) => x.description === 'TRF FROM GULF STEEL A')!.status).toBe('matched');
    expect(all.find((x) => x.description === 'TRF FROM GULF STEEL B')!.status).toBe('open');
  });

  it('one line that cannot be saved is reported and does not stop the others', async () => {
    // Two lines that would both settle the same invoice: the first is recorded, the second is reported.
    await invoice('400.00', '2026-06-01');
    await as(f.staff, (db) => B.importStatement(db, bank, { lines: [line('2026-06-02', 'TRF FROM GULF STEEL ONE', '460.00'), line('2026-06-03', 'TRF FROM GULF STEEL TWO', '460.00')] }));
    const r = await as(f.staff, (db) => B.reviewStatement(db, bank));
    const both = r.suggested.filter((x) => /ONE|TWO/.test(x.description));
    expect(both).toHaveLength(2);
    const res = await as(f.staff, (db) => B.acceptSuggestions(db, bank, { lineIds: both.map((x) => x.id) }));
    expect(res.done.pay).toBe(1);
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0]).toMatchObject({ key: 'err.reviewDocTaken' });
  });

  it('a view-only user confirms nothing, and a malformed list is refused', async () => {
    await as(f.staff, (db) => B.importStatement(db, bank, { lines: [line('2026-07-02', 'CHEQUE DEPOSIT 5512', '88.00')] }));
    const res = await as(f.a.clientViewer, (db) => B.acceptSuggestions(db, bank, {}));
    expect(res.done).toEqual({ match: 0, pay: 0, rule: 0 });
    await expect(as(f.staff, (db) => B.acceptSuggestions(db, bank, { lineIds: 'all' }))).rejects.toThrow(/not in the right format/);
  });
});
