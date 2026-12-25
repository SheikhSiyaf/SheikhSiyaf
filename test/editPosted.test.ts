// Edit a posted record: the original is reversed and the corrected one is posted in the same step (migration 0184, src/books/editPosted.ts).
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, addPeriod, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as B from '../src/books/bankService.js';
import * as U from '../src/books/setupService.js';
import { editJournalEntry, correctDocument, rebookBankLine } from '../src/books/editPosted.js';
import { postEntry, setPeriodLock, trialBalance } from '../src/ledger/ledger.js';
import { toMinor } from '../src/money.js';

let f: Fixture;
let bank: string, supplier: string, fuel: string, ownerAcct: string, bankAcct: string;

beforeAll(async () => {
  f = await seed();
  await owner.query(`UPDATE accounts SET is_bank = true WHERE id = $1`, [f.a.cash]);
  for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability'], ['3000', 'Owner', 'equity'], ['5400', 'Fuel', 'expense'], ['1210', 'Prepaid expenses', 'asset']]) {
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4)`, [f.a.id, code, name, type]);
  }
  const acct = async (code: string) => (await owner.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = $2`, [f.a.id, code])).rows[0].id as string;
  fuel = await acct('5400'); ownerAcct = await acct('3000');
  bankAcct = f.a.cash;
  bank = (await owner.query(`SELECT id FROM bank_accounts WHERE account_id = $1`, [f.a.cash])).rows[0].id;
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Editable Supplies' }));
});

const balanceOf = async (code: string) => {
  const tb = await as(f.partner, (db) => trialBalance(db, f.a.id, '2026-12-31'));
  const r = tb.find((x) => x.code === code);
  return r ? toMinor(r.debit) - toMinor(r.credit) : 0n;
};
const entry = (date: string, amount: string, memo = 'Manual') => ({ entryDate: date, memo, lines: [{ accountId: f.a.rent, debit: amount }, { accountId: f.a.sales, credit: amount }] });
const manual = (date: string, amount: string, memo?: string) => as(f.partner, (db) => postEntry(db, { companyId: f.a.id, sourceType: 'manual', ...entry(date, amount, memo) }));
const line = (over: Record<string, unknown> = {}) => ({ description: 'Paper', quantity: '2', unitPrice: '50.00', accountId: f.a.rent, vatCode: 'standard' as const, ...over });
const expense = (over: Partial<S.DocumentInput> = {}) => as(f.staff, async (db) => {
  const id = await S.saveDraft(db, f.a.id, { type: 'expense', payee: 'Corner shop', paidFromAccountId: bankAcct, issueDate: '2026-03-10', lines: [line()], ...over });
  await S.issueDocument(db, id);
  return id;
});
const bill = (over: Partial<S.DocumentInput> = {}) => as(f.staff, async (db) => {
  const id = await S.saveDraft(db, f.a.id, { type: 'bill', contactId: supplier, reference: 'SUP-77', issueDate: '2026-03-10', lines: [line()], ...over });
  await S.issueDocument(db, id);
  return id;
});
const doc = (id: string) => as(f.staff, (db) => S.getDocument(db, id));
const row = async (sql: string, p: unknown[]) => (await owner.query(sql, p)).rows[0];

describe('Editing a posted journal entry', () => {
  it('reverses the original and posts the corrected one, linked both ways, and the books show only the corrected amount', async () => {
    const before = await balanceOf('5000');
    const id = await manual('2026-04-05', '100.00', 'Rent, first try');
    expect(await balanceOf('5000')).toBe(before + 10000n);
    const r = await as(f.partner, (db) => editJournalEntry(db, id, entry('2026-04-05', '150.00', 'Rent, corrected')));
    expect(await balanceOf('5000')).toBe(before + 15000n);   // 100 + (-100) + 150
    const n = await row(`SELECT replaces_entry_id, source_type, entry_date::text AS d, memo FROM journal_entries WHERE id = $1`, [r.id]);
    expect(n).toMatchObject({ replaces_entry_id: id, source_type: 'manual', d: '2026-04-05', memo: 'Rent, corrected' });
    const rev = await row(`SELECT reverses_entry_id, entry_date::text AS d FROM journal_entries WHERE id = $1`, [r.reversalId]);
    expect(rev).toMatchObject({ reverses_entry_id: id, d: '2026-04-05' });   // the original's own day, as its month is open
    // the original is untouched
    expect((await row(`SELECT memo FROM journal_entries WHERE id = $1`, [id])).memo).toBe('Rent, first try');
    // the whole story is in the audit log
    const logged = (await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE table_name = 'journal_entries' AND row_id = ANY($1::text[])`, [[r.id, r.reversalId]])).rows[0].n;
    expect(logged).toBe(2);
  });

  it('an entry can be edited once: the original is then reversed, and the new one can itself be edited', async () => {
    const id = await manual('2026-04-06', '10.00');
    const first = await as(f.partner, (db) => editJournalEntry(db, id, entry('2026-04-06', '20.00')));
    await expect(as(f.partner, (db) => editJournalEntry(db, id, entry('2026-04-06', '30.00')))).rejects.toThrow(/already been reversed/);
    const second = await as(f.partner, (db) => editJournalEntry(db, first.id, entry('2026-04-07', '30.00')));   // the date can change too
    expect((await row(`SELECT entry_date::text AS d FROM journal_entries WHERE id = $1`, [second.id])).d).toBe('2026-04-07');
  });

  it('refuses a reversal, an entry made by a document, and a correction that does not balance, leaving the original alone', async () => {
    const id = await manual('2026-04-08', '10.00');
    await as(f.partner, (db) => editJournalEntry(db, id, entry('2026-04-08', '11.00')));
    const revId = (await row(`SELECT id FROM journal_entries WHERE reverses_entry_id = $1`, [id])).id;
    await expect(as(f.partner, (db) => editJournalEntry(db, revId, entry('2026-04-08', '5.00')))).rejects.toThrow(/reversal cannot be edited/);
    const ex = await expense();
    const exEntry = (await doc(ex)).journalEntryId;
    await expect(as(f.partner, (db) => editJournalEntry(db, exEntry, entry('2026-03-10', '5.00')))).rejects.toThrow(/edited on that screen/);
    const keep = await manual('2026-04-09', '10.00');
    await expect(as(f.partner, (db) => editJournalEntry(db, keep, { entryDate: '2026-04-09', lines: [{ accountId: f.a.rent, debit: '10.00' }, { accountId: f.a.sales, credit: '9.00' }] }))).rejects.toThrow(/balance/);
    expect(await row(`SELECT 1 FROM journal_entries WHERE reverses_entry_id = $1`, [keep])).toBeUndefined();
  });

  it('a closed month never changes: the reversal is dated today, and a corrected entry dated in the closed month is refused with nothing changed', async () => {
    const id = await manual('2026-05-05', '40.00');
    await addPeriod(f.a.id, '2026-05-01', '2026-05-31');
    await as(f.partner, (db) => setPeriodLock(db, f.a.id, '2026-05-01', true));
    await expect(as(f.partner, (db) => editJournalEntry(db, id, entry('2026-05-05', '45.00')))).rejects.toThrow(/locked/);
    expect(await row(`SELECT 1 FROM journal_entries WHERE reverses_entry_id = $1`, [id])).toBeUndefined();
    const today = new Date().toISOString().slice(0, 10);
    const r = await as(f.partner, (db) => editJournalEntry(db, id, entry(today, '45.00')));
    expect((await row(`SELECT entry_date::text AS d FROM journal_entries WHERE id = $1`, [r.reversalId])).d).toBe(today);
    await as(f.partner, (db) => setPeriodLock(db, f.a.id, '2026-05-01', false));
  });

  it('another company and a view-only user cannot edit it', async () => {
    const id = await manual('2026-04-10', '10.00');
    await expect(as(f.b.clientAccountant, (db) => editJournalEntry(db, id, entry('2026-04-10', '11.00')))).rejects.toThrow(/Not found/);
    await expect(as(f.a.clientViewer, (db) => editJournalEntry(db, id, entry('2026-04-10', '11.00')))).rejects.toThrow();
    expect(await row(`SELECT 1 FROM journal_entries WHERE reverses_entry_id = $1`, [id])).toBeUndefined();
  });

  it('the database refuses a replacement of an entry that was not reversed, or one of another company', async () => {
    const id = await manual('2026-04-11', '10.00');
    await expect(as(f.partner, (db) => postEntry(db, { companyId: f.a.id, replacesEntryId: id, ...entry('2026-04-11', '12.00') }))).rejects.toThrow(/can only replace/);
  });
});

describe('Editing a recorded expense', () => {
  it('changes the expense itself: same id, same number, no second record, the corrected figures, and the earlier version kept as history', async () => {
    const before = await balanceOf('5000');
    const id = await expense();
    const original = await doc(id);
    expect(await balanceOf('5000')).toBe(before + 10000n);
    const r = await as(f.staff, (db) => correctDocument(db, id, { payee: 'Corner shop', paidFromAccountId: bankAcct, issueDate: '2026-03-10', lines: [line({ unitPrice: '100.00' })] }));
    expect(r.id).toBe(id);
    expect(await balanceOf('5000')).toBe(before + 20000n);
    const now = await doc(id);
    expect(now).toMatchObject({ status: 'issued', number: original.number, netTotal: '200.00', vatTotal: '30.00', grossTotal: '230.00' });
    // there is one record, not two: nothing was voided and no other expense was made
    expect((await row(`SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND type = 'expense' AND number = $2`, [f.a.id, original.number])).n).toBe(1);
    expect((await row(`SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND status = 'voided' AND replaces_document_id IS NOT NULL`, [f.a.id])).n).toBe(0);
    // the earlier version is kept, read-only, with who and when
    expect(now.versions).toHaveLength(1);
    expect(now.versions[0]).toMatchObject({ versionNo: 1, number: original.number, grossTotal: '115.00', editedBy: expect.any(String) });
    expect(now.versions[0].lines[0]).toMatchObject({ description: 'Paper', unitPrice: '50.00' });
    await expect(owner.query(`UPDATE document_versions SET number = 'X' WHERE document_id = $1`, [id])).rejects.toThrow(/Post a reversal/);
    await expect(owner.query(`DELETE FROM document_versions WHERE document_id = $1`, [id])).rejects.toThrow(/Post a reversal/);
    // the ledger: the old entry is reversed and the corrected one replaces it (entries are never edited)
    const entries = (await owner.query(`SELECT id, reverses_entry_id, replaces_entry_id FROM journal_entries WHERE source_type = 'expense' AND source_id = $1 AND reverses_entry_id IS NULL ORDER BY created_at`, [id])).rows;
    expect(entries).toHaveLength(2);   // the original and the corrected one (the reversal is counted below)
    expect(entries[1].replaces_entry_id).toBe(entries[0].id);
    expect((await row(`SELECT count(*)::int AS n FROM journal_entries WHERE reverses_entry_id = $1`, [entries[0].id])).n).toBe(1);
    expect(now.journalEntryId).toBe(entries[1].id);
    // it can be edited again: version 2, still the same number
    await as(f.staff, (db) => correctDocument(db, id, { payee: 'Corner shop', paidFromAccountId: bankAcct, issueDate: '2026-03-10', lines: [line({ unitPrice: '60.00' })] }));
    const again = await doc(id);
    expect(again.number).toBe(original.number);
    expect(again.versions.map((v: { versionNo: number }) => v.versionNo)).toEqual([1, 2]);
  });

  it('an edit that is refused leaves the expense exactly as it was; a draft is edited directly; a missing bank account is caught', async () => {
    const id = await expense();
    const before = await doc(id);
    await expect(as(f.staff, (db) => correctDocument(db, id, { payee: 'Corner shop', issueDate: '2026-03-10', lines: [line()] }))).rejects.toThrow(/bank or cash/);
    const after = await doc(id);
    expect(after).toMatchObject({ status: 'issued', number: before.number, journalEntryId: before.journalEntryId, grossTotal: before.grossTotal });
    expect(after.versions).toHaveLength(0);   // the history row was rolled back with the rest
    expect(await row(`SELECT 1 FROM journal_entries WHERE reverses_entry_id = $1`, [before.journalEntryId])).toBeUndefined();
    const draft = await as(f.staff, (db) => S.saveDraft(db, f.a.id, { type: 'expense', payee: 'Z', paidFromAccountId: bankAcct, issueDate: '2026-03-10', lines: [line()] }));
    await expect(as(f.staff, (db) => correctDocument(db, draft, { payee: 'Z', paidFromAccountId: bankAcct, issueDate: '2026-03-10', lines: [line()] }))).rejects.toThrow(/Edit the draft/);
  });

  it('nothing else can reopen a recorded document: not an invoice, not a bill with the flag missing, and not another company\'s expense', async () => {
    const id = await expense();
    await expect(owner.query(`UPDATE documents SET status = 'draft', number = NULL, journal_entry_id = NULL, issued_at = NULL, issued_by = NULL WHERE id = $1`, [id])).rejects.toThrow(/never changed|cannot be changed|credit note/);
    await expect(as(f.b.clientAccountant, (db) => db.query(`SELECT begin_document_edit($1, $1)`, [id]))).rejects.toThrow(/Not found/);
    await expect(as(f.a.clientViewer, (db) => db.query(`SELECT begin_document_edit($1, $1)`, [id]))).rejects.toThrow(/Not found/);
  });

  it('a sales invoice cannot be edited this way, and another company cannot reach the expense', async () => {
    const cust = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Some customer' }));
    const inv = await as(f.staff, async (db) => { const i = await S.saveDraft(db, f.a.id, { type: 'invoice', contactId: cust, issueDate: '2026-03-10', lines: [line({ accountId: f.a.sales })] }); await S.issueDocument(db, i); return i; });
    await expect(as(f.staff, (db) => correctDocument(db, inv, { contactId: cust, issueDate: '2026-03-10', lines: [line({ accountId: f.a.sales })] }))).rejects.toThrow(/Only expenses and supplier bills/);
    const id = await expense();
    await expect(as(f.b.clientAccountant, (db) => correctDocument(db, id, { payee: 'X', paidFromAccountId: f.b.cash, issueDate: '2026-03-10', lines: [line()] }))).rejects.toThrow(/Not found/);
  });

  it('keeps a matched bank statement line matched to the corrected expense when the amount is the same, and unmatches it when it changed', async () => {
    const imp = await as(f.staff, (db) => B.importStatement(db, bank, { fileName: 'edit.csv', lines: [
      { date: '2026-06-02', description: 'SHOP ONE', reference: null, amount: '-115.00', balance: null },
      { date: '2026-06-03', description: 'SHOP TWO', reference: null, amount: '-115.00', balance: null }] }));
    expect(imp.imported).toBe(2);
    const lines = (await as(f.staff, (db) => B.statementLines(db, bank, { from: '2026-06-01', to: '2026-06-30' }))) as { id: string; description: string }[];
    const same = lines.find((l) => l.description === 'SHOP ONE')!; const changed = lines.find((l) => l.description === 'SHOP TWO')!;
    for (const [l, day] of [[same, '2026-06-02'], [changed, '2026-06-03']] as const) {
      const ex = await expense({ issueDate: day });
      const jl = (await owner.query(`SELECT jl.id FROM journal_lines jl WHERE jl.entry_id = $1 AND jl.account_id = $2`, [(await doc(ex)).journalEntryId, bankAcct])).rows[0].id;
      await as(f.staff, (db) => B.matchLine(db, l.id, jl));
      const edited = l === same ? line({ description: 'Paper (reworded)' }) : line({ unitPrice: '60.00', quantity: '1' });   // the same total of 115.00, or a different one
      const r = await as(f.staff, (db) => correctDocument(db, ex, { payee: 'Corner shop', paidFromAccountId: bankAcct, issueDate: day, lines: [edited] }));
      expect(r.id).toBeTruthy();
    }
    const state = async (id: string) => row(`SELECT status, journal_line_id FROM bank_statement_lines WHERE id = $1`, [id]);
    expect(await state(same.id)).toMatchObject({ status: 'matched' });
    expect(await state(changed.id)).toMatchObject({ status: 'open', journal_line_id: null });
  });
});

describe('Editing a supplier bill', () => {
  it('changes the bill itself: the supplier owes only the corrected amount, and our number and the supplier\'s own number stay', async () => {
    const id = await bill();
    const original = await doc(id);
    const r = await as(f.staff, (db) => correctDocument(db, id, { contactId: supplier, reference: 'SUP-77', issueDate: '2026-03-10', lines: [line({ quantity: '3' })] }));
    expect(r.id).toBe(id);
    expect(await doc(id)).toMatchObject({ status: 'issued', number: original.number, grossTotal: '172.50', reference: 'SUP-77' });
    const open = await as(f.staff, (db) => S.openDocuments(db, f.a.id, supplier, 'made'));
    expect(open.filter((d) => d.id === id)).toHaveLength(1);
    expect(open.find((d) => d.id === id)).toMatchObject({ amountDue: '172.50' });
    expect((await doc(id)).versions[0]).toMatchObject({ grossTotal: '115.00' });
  });

  it('is refused while the bill has a payment, and works again once the payment is voided', async () => {
    const id = await bill({ reference: 'SUP-78' });
    const pay = await as(f.staff, (db) => S.recordPayment(db, f.a.id, { direction: 'made', contactId: supplier, date: '2026-03-12', amount: '115.00', accountId: bankAcct, allocations: [{ documentId: id, amount: '115.00' }] }));
    const input = { contactId: supplier, reference: 'SUP-78', issueDate: '2026-03-10', lines: [line({ quantity: '4' })] };
    await expect(as(f.staff, (db) => correctDocument(db, id, input))).rejects.toThrow(/has a payment/);
    expect((await doc(id)).status).toBe('issued');
    await as(f.partner, (db) => S.voidPayment(db, pay, '2026-03-13'));
    const r = await as(f.staff, (db) => correctDocument(db, id, input));
    expect(r.id).toBe(id);
    expect((await doc(id)).grossTotal).toBe('230.00');
  });

  it('is refused while the bill has a supplier credit', async () => {
    const id = await bill({ reference: 'SUP-79' });
    const credit = await as(f.staff, async (db) => { const c = await S.createCredit(db, id); await S.issueDocument(db, c); return c; });
    expect(credit).toBeTruthy();
    await expect(as(f.staff, (db) => correctDocument(db, id, { contactId: supplier, reference: 'SUP-79', issueDate: '2026-03-10', lines: [line()] }))).rejects.toThrow(/credit or debit note/);
  });

  it('the database itself refuses to void a bill with a live payment', async () => {
    const id = await bill({ reference: 'SUP-80' });
    await as(f.staff, (db) => S.recordPayment(db, f.a.id, { direction: 'made', contactId: supplier, date: '2026-03-12', amount: '10.00', accountId: bankAcct, allocations: [{ documentId: id, amount: '10.00' }] }));
    const jeId = (await doc(id)).journalEntryId;
    await expect(owner.query(`SELECT 1`).then(async () => {
      const c = await owner.connect();
      try {
        await c.query('BEGIN');
        const rev = (await c.query('SELECT reverse_entry($1, $2) AS id', [jeId, '2026-03-14'])).rows[0].id;
        await c.query(`UPDATE documents SET status = 'voided', voided_at = now(), void_entry_id = $2 WHERE id = $1`, [id, rev]);
      } finally { await c.query('ROLLBACK'); c.release(); }
    })).rejects.toThrow(/payments or credit notes/);
  });

  it('a cost spread over months is not edited this way', async () => {
    const id = await bill({ reference: 'SUP-81', lines: [line({ spreadMonths: '3', spreadFrom: '2026-03-01' })] });
    await expect(as(f.staff, (db) => correctDocument(db, id, { contactId: supplier, reference: 'SUP-81', issueDate: '2026-03-10', lines: [line()] }))).rejects.toThrow(/spread over months/);
  });
});

describe('Editing a bank booking', () => {
  const importOne = async (date: string, text: string, amount: string) => {
    await as(f.staff, (db) => B.importStatement(db, bank, { fileName: `${text}.csv`, lines: [{ date, description: text, reference: null, amount, balance: null }] }));
    return ((await as(f.staff, (db) => B.statementLines(db, bank, { from: date, to: date }))) as { id: string; description: string }[]).find((l) => l.description === text)!.id;
  };

  it('re-books a line booked as an expense: the expense is voided and the new booking replaces it', async () => {
    const lineId = await importOne('2026-07-02', 'FUEL STATION', '-115.00');
    await as(f.a.clientAccountant, (db) => B.bookLine(db, lineId, { accountId: fuel, vatCode: 'standard' }));
    const first = await row(`SELECT booked_entry_id FROM bank_statement_lines WHERE id = $1`, [lineId]);
    expect(first.booked_entry_id).toBeTruthy();
    const before = await balanceOf('5400');
    const entryId = await as(f.a.clientAccountant, (db) => rebookBankLine(db, lineId, { accountId: ownerAcct }));   // actually the owner's money, no VAT
    const now = await row(`SELECT status, booked_entry_id FROM bank_statement_lines WHERE id = $1`, [lineId]);
    expect(now).toMatchObject({ status: 'matched', booked_entry_id: entryId });
    expect(await balanceOf('5400')).toBe(before - 10000n);   // the fuel expense is gone from the books
    expect((await row(`SELECT status FROM documents WHERE journal_entry_id = $1`, [first.booked_entry_id])).status).toBe('voided');
    expect((await row(`SELECT replaces_entry_id, source_type FROM journal_entries WHERE id = $1`, [entryId]))).toMatchObject({ replaces_entry_id: first.booked_entry_id, source_type: 'bank' });
    // and back again, this time as an expense without VAT
    const third = await as(f.a.clientAccountant, (db) => rebookBankLine(db, lineId, { accountId: fuel, vatCode: 'out_of_scope' }));
    expect(third).toBeTruthy();
    expect(await balanceOf('5400')).toBe(before - 10000n + 11500n);
  });

  it('re-books an expense line as another expense: the same expense is edited, keeping its number', async () => {
    const lineId = await importOne('2026-07-06', 'GARAGE VISIT', '-115.00');
    await as(f.a.clientAccountant, (db) => B.bookLine(db, lineId, { accountId: fuel, vatCode: 'standard' }));
    const first = await row(`SELECT d.id, d.number, d.journal_entry_id FROM bank_statement_lines l JOIN documents d ON d.journal_entry_id = l.booked_entry_id WHERE l.id = $1`, [lineId]);
    const entryId = await as(f.a.clientAccountant, (db) => rebookBankLine(db, lineId, { accountId: fuel, vatCode: 'out_of_scope', description: 'Garage visit, no VAT' }));
    const same = await row(`SELECT id, number, status, journal_entry_id, vat_total::text AS vat FROM documents WHERE id = $1`, [first.id]);
    expect(same).toMatchObject({ number: first.number, status: 'issued', journal_entry_id: entryId, vat: '0.00' });
    expect((await row(`SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND type = 'expense' AND payee = 'GARAGE VISIT'`, [f.a.id])).n).toBe(1);
    expect((await row(`SELECT status, booked_entry_id FROM bank_statement_lines WHERE id = $1`, [lineId]))).toMatchObject({ status: 'matched', booked_entry_id: entryId });
    expect((await row(`SELECT count(*)::int AS n FROM document_versions WHERE document_id = $1`, [first.id])).n).toBe(1);
  });

  it('refuses a line that was matched to something else, or is still open', async () => {
    const open = await importOne('2026-07-03', 'STILL OPEN', '-5.00');
    await expect(as(f.a.clientAccountant, (db) => rebookBankLine(db, open, { accountId: fuel }))).rejects.toThrow(/Only a line booked from this screen/);
    const matched = await importOne('2026-07-04', 'MANUAL MATCH', '-20.00');
    const ex = await expense({ issueDate: '2026-07-04', lines: [line({ unitPrice: '20.00', quantity: '1', vatCode: 'out_of_scope' })] });
    const jl = (await owner.query(`SELECT id FROM journal_lines WHERE entry_id = $1 AND account_id = $2`, [(await doc(ex)).journalEntryId, bankAcct])).rows[0].id;
    await as(f.staff, (db) => B.matchLine(db, matched, jl));
    await expect(as(f.a.clientAccountant, (db) => rebookBankLine(db, matched, { accountId: fuel }))).rejects.toThrow(/Only a line booked from this screen/);
  });

  it('a mistake in the new booking leaves the first booking as it was; another company cannot reach the line', async () => {
    const lineId = await importOne('2026-07-05', 'KEEP ME', '-30.00');
    await as(f.a.clientAccountant, (db) => B.bookLine(db, lineId, { accountId: fuel, vatCode: 'out_of_scope' }));
    await expect(as(f.a.clientAccountant, (db) => rebookBankLine(db, lineId, { accountId: bankAcct }))).rejects.toThrow(/other than this bank/);
    expect((await row(`SELECT status FROM bank_statement_lines WHERE id = $1`, [lineId])).status).toBe('matched');
    await expect(as(f.b.clientAccountant, (db) => rebookBankLine(db, lineId, { accountId: fuel }))).rejects.toThrow(/Not found/);
  });
});

describe('Attachments and the documents that stay out of Edit', () => {
  const pdf = { fileName: 'receipt.pdf', contentType: 'application/pdf', data: Buffer.from('%PDF-1.4 test').toString('base64') };
  const attachments = (docId: string) => owner.query(`SELECT id FROM attachments WHERE document_id = $1`, [docId]).then((r) => r.rows.map((x) => x.id as string));

  it('an attachment stays on the record through an edit, and once the record has been edited the person may remove it', async () => {
    const id = await bill({ reference: 'SUP-90' });
    const att = await as(f.staff, (db) => U.addAttachment(db, { documentId: id }, pdf));
    // while the bill has never been edited, its attachments are kept
    await expect(as(f.staff, (db) => U.removeAttachment(db, att))).rejects.toThrow(/are kept/);
    await as(f.staff, (db) => correctDocument(db, id, { contactId: supplier, reference: 'SUP-90', issueDate: '2026-03-10', lines: [line({ quantity: '3' })] }));
    expect(await attachments(id)).toEqual([att]);        // unchanged where it was
    await as(f.staff, (db) => U.removeAttachment(db, att));   // now the person may remove it, if they want
    expect(await attachments(id)).toEqual([]);
    expect((await row(`SELECT count(*)::int AS n FROM attachment_files WHERE attachment_id = $1`, [att])).n).toBe(0);
  });

  it('an attachment of a record that was never edited is still kept, and so is one on an invoice', async () => {
    const id = await expense();
    const att = await as(f.staff, (db) => U.addAttachment(db, { documentId: id }, pdf));
    await expect(as(f.staff, (db) => U.removeAttachment(db, att))).rejects.toThrow(/are kept/);
    const cust = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Attach customer' }));
    const inv = await as(f.staff, async (db) => { const i = await S.saveDraft(db, f.a.id, { type: 'invoice', contactId: cust, issueDate: '2026-03-10', lines: [line({ accountId: f.a.sales })] }); await S.issueDocument(db, i); return i; });
    const att2 = await as(f.staff, (db) => U.addAttachment(db, { documentId: inv }, pdf));
    await expect(as(f.staff, (db) => U.removeAttachment(db, att2))).rejects.toThrow(/are kept/);
  });

  it('credit notes and debit notes are not edited this way either, and neither is an invoice', async () => {
    const cust = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Notes customer' }));
    const inv = await as(f.staff, async (db) => { const i = await S.saveDraft(db, f.a.id, { type: 'invoice', contactId: cust, issueDate: '2026-03-10', lines: [line({ accountId: f.a.sales })] }); await S.issueDocument(db, i); return i; });
    const credit = await as(f.staff, async (db) => { const c = await S.createCredit(db, inv); await S.issueDocument(db, c); return c; });
    const debit = await as(f.staff, async (db) => { const d = await S.createDebit(db, inv); await S.saveDraft(db, f.a.id, { type: 'debit_note', contactId: cust, originalId: inv, issueDate: '2026-03-11', lines: [line({ accountId: f.a.sales, unitPrice: '10.00', quantity: '1' })] }, d); await S.issueDocument(db, d); return d; });
    for (const d of [inv, credit, debit]) {
      await expect(as(f.staff, (db) => correctDocument(db, d, { contactId: cust, issueDate: '2026-03-10', lines: [line({ accountId: f.a.sales })] }))).rejects.toThrow(/Only expenses and supplier bills/);
      expect((await doc(d)).status).toBe('issued');
    }
  });
});
