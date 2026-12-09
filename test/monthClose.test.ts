// Month-end closing (db/migrations/0143_month_closing.sql, src/books/monthCloseService.ts): the accountant answers the month-end
// questions and closes the month; the month is then locked for anything dated in it, but invoices and credit notes are dated the day
// they are issued, so those still go through; reopening needs a reason and is kept; a sign-off or a closed year keeps its own lock.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, sale, addPeriod, type Fixture } from './helpers.js';
import { postEntry } from '../src/ledger/ledger.js';
import * as M from '../src/books/monthCloseService.js';
import * as S from '../src/books/documentsService.js';

let f: Fixture;
let customer: string, supplier: string, oldInvoice: string;
const MAY = '2024-05-31', JUNE = '2024-06-30', JULY = '2024-07-31';
const today = () => new Date().toISOString().slice(0, 10);
const thisMonthEnd = () => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10); };
const lockedAt = async (start: string) => (await owner.query('SELECT locked_at FROM periods WHERE company_id = $1 AND start_date = $2', [f.a.id, start])).rows[0]?.locked_at ?? null;
/** Yes to every question the month has. */
const allYes = async (who: string, month: string) => (await as(who, (db) => M.overview(db, f.a.id, month))).questions.map((q) => ({ key: q.key, answer: 'yes' }));
const closing = async (month: string) => (await owner.query('SELECT * FROM month_closings WHERE company_id = $1 AND period_end = $2 ORDER BY closed_at', [f.a.id, month])).rows;

beforeAll(async () => {
  f = await seed();
  for (const [s, e] of [['2024-05-01', MAY], ['2024-06-01', JUNE], ['2024-07-01', JULY]] as const) await addPeriod(f.a.id, s, e);
  for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability']] as const)
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) SELECT $1,$2,$3,$4 WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE company_id = $1 AND code = $2)`, [f.a.id, code, name, type]);
  await owner.query('UPDATE accounts SET is_bank = true WHERE id = $1', [f.a.cash]);
  customer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Steel' }));
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Riyadh Wholesale' }));
  // An invoice from May, issued before the month is closed.
  oldInvoice = await as(f.staff, async (db) => {
    const id = await S.saveDraft(db, f.a.id, { type: 'invoice', contactId: customer, issueDate: '2024-05-10', dueDate: '2024-06-10',
      lines: [{ description: 'Steel', quantity: '1', unitPrice: '1000.00', accountId: f.a.sales, vatCode: 'standard' }] });
    await S.issueDocument(db, id);
    return id;
  });
});

describe('The questions', () => {
  it('lists what the company has to confirm, with what the system found', async () => {
    const o = await as(f.staff, (db) => M.overview(db, f.a.id, MAY));
    const keys = o.questions.map((q) => q.key);
    expect(keys).toEqual(expect.arrayContaining(['bank_reconciled', 'drafts_cleared', 'vat_reviewed']));
    expect(o).toMatchObject({ ended: true, locked: false, canClose: true, closing: null });
    expect(o.questions.find((q) => q.key === 'bank_reconciled')!.found).toBe(true);   // no unmatched bank line
  });
  it('a viewer sees them but cannot close', async () => {
    expect((await as(f.a.clientViewer, (db) => M.overview(db, f.a.id, MAY))).canClose).toBe(false);
    await expect(as(f.a.clientViewer, async (db) => M.closeMonth(db, f.a.id, MAY, await allYes(f.staff, MAY)))).rejects.toThrow(/accountant/i);
    expect(await closing(MAY)).toHaveLength(0);
  });
});

describe('Closing a month', () => {
  it('only after it has ended', async () => {
    await expect(as(f.staff, async (db) => M.closeMonth(db, f.a.id, thisMonthEnd(), await allYes(f.staff, thisMonthEnd())))).rejects.toThrow(/ended/i);
  });
  it('every question must be answered, and a "No" says why', async () => {
    await expect(as(f.staff, (db) => M.closeMonth(db, f.a.id, MAY, []))).rejects.toThrow(/Answer every question/);
    const yes = await allYes(f.staff, MAY);
    await expect(as(f.staff, (db) => M.closeMonth(db, f.a.id, MAY, [{ ...yes[0]!, answer: 'maybe' }, ...yes.slice(1)]))).rejects.toThrow(/Answer every question/);
    await expect(as(f.staff, (db) => M.closeMonth(db, f.a.id, MAY, [{ ...yes[0]!, answer: 'no' }, ...yes.slice(1)]))).rejects.toThrow(/Say why/);
    expect(await closing(MAY)).toHaveLength(0);
    expect(await lockedAt('2024-05-01')).toBeNull();
  });
  it('the accountant closes it: the answers are kept with who and when, and the month is locked', async () => {
    const yes = await allYes(f.a.clientAccountant, MAY);
    const id = await as(f.a.clientAccountant, (db) => M.closeMonth(db, f.a.id, MAY, yes, 'Reviewed with the owner.'));
    const rows = await closing(MAY);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id, note: 'Reviewed with the owner.', closed_by: f.a.clientAccountant, reopened_at: null });
    expect(rows[0].answers.map((a: { key: string }) => a.key)).toEqual(yes.map((a) => a.key));
    expect(await lockedAt('2024-05-01')).not.toBeNull();
    const o = await as(f.staff, (db) => M.overview(db, f.a.id, MAY));
    expect(o).toMatchObject({ locked: true, closing: { id } });
  });
  it('a second closing of the same month is refused', async () => {
    await expect(as(f.staff, async (db) => M.closeMonth(db, f.a.id, MAY, await allYes(f.staff, MAY)))).rejects.toThrow(/already closed/i);
  });
});

describe('A closed month', () => {
  it('refuses a posting, a bill and an expense dated in it, for every accounting role', async () => {
    for (const who of [f.partner, f.staff, f.a.clientAccountant]) {
      await expect(as(who, (db) => postEntry(db, sale(f.a, '2024-05-15', '10.00')))).rejects.toThrow(/This period is locked/);
    }
    await expect(as(f.staff, async (db) => {
      const id = await S.saveDraft(db, f.a.id, { type: 'bill', contactId: supplier, issueDate: '2024-05-20', dueDate: '2024-06-20', reference: 'S-1',
        lines: [{ description: 'Goods', quantity: '1', unitPrice: '50.00', accountId: f.a.rent, vatCode: 'standard' }] });
      await S.issueDocument(db, id);
    })).rejects.toThrow(/locked/i);
    await expect(as(f.staff, async (db) => {
      const id = await S.saveDraft(db, f.a.id, { type: 'expense', payee: 'Taxi', issueDate: '2024-05-21', paidFromAccountId: f.a.cash,
        lines: [{ description: 'Taxi', quantity: '1', unitPrice: '20.00', accountId: f.a.rent, vatCode: 'standard' }] });
      await S.issueDocument(db, id);
    })).rejects.toThrow(/locked/i);
  });
  it('the next month is still open', async () => {
    await as(f.staff, (db) => postEntry(db, sale(f.a, '2024-06-15', '10.00')));
  });
  it('a credit note can still be issued for an invoice of the closed month: it is dated today, in the open month', async () => {
    const cn = await as(f.staff, async (db) => {
      const id = await S.saveDraft(db, f.a.id, { type: 'credit_note', contactId: customer, issueDate: today(), originalId: oldInvoice,
        lines: [{ description: 'Steel returned', quantity: '1', unitPrice: '100.00', accountId: f.a.sales, vatCode: 'standard' }] });
      await S.issueDocument(db, id);
      return id;
    });
    const r = (await owner.query(`SELECT status, issue_date::text AS d FROM documents WHERE id = $1`, [cn])).rows[0];
    expect(r.status).toBe('issued');
    expect(r.d).toBe(today());
  });
});

describe('Reopening', () => {
  it('needs a reason; it is kept with who did it; the month takes postings again and can be closed again', async () => {
    const [row] = await closing(MAY);
    await expect(as(f.staff, (db) => M.reopenMonth(db, row.id, ''))).rejects.toThrow(/Say why/);
    expect(await lockedAt('2024-05-01')).not.toBeNull();
    await as(f.staff, (db) => M.reopenMonth(db, row.id, 'A late supplier bill.'));
    const after = (await closing(MAY))[0];
    expect(after).toMatchObject({ reopened_by: f.staff, reopen_reason: 'A late supplier bill.' });
    expect(after.reopened_at).not.toBeNull();
    expect(await lockedAt('2024-05-01')).toBeNull();
    await as(f.staff, (db) => postEntry(db, sale(f.a, '2024-05-16', '10.00')));
    await expect(as(f.staff, (db) => M.reopenMonth(db, row.id, 'again'))).rejects.toThrow(/already open/i);
    await as(f.staff, async (db) => M.closeMonth(db, f.a.id, MAY, await allYes(f.staff, MAY)));
    expect((await closing(MAY))).toHaveLength(2);
    expect(await lockedAt('2024-05-01')).not.toBeNull();
    const o = await as(f.staff, (db) => M.overview(db, f.a.id, MAY));
    expect(o.history).toHaveLength(2);
  });
  it('a standing sign-off keeps the month locked even after the closing is reopened', async () => {
    await as(f.staff, async (db) => M.closeMonth(db, f.a.id, JULY, await allYes(f.staff, JULY)));
    await as(f.reviewer, (db) => db.query('INSERT INTO review_signoffs (company_id, period_end, signed_by) VALUES ($1, $2, app_user_id())', [f.a.id, JULY]));
    const [row] = await closing(JULY);
    await as(f.staff, (db) => M.reopenMonth(db, row.id, 'Trying'));
    expect(await lockedAt('2024-07-01')).not.toBeNull();
    await expect(as(f.staff, (db) => postEntry(db, sale(f.a, '2024-07-10', '10.00')))).rejects.toThrow(/locked/i);
  });
});

describe('Other companies', () => {
  it('a user of another company cannot see, close or reopen this company\'s months', async () => {
    await expect(as(f.b.clientAccountant, (db) => M.overview(db, f.a.id, JUNE))).rejects.toThrow(/Not found/);
    await expect(as(f.b.clientAccountant, (db) => M.closeMonth(db, f.a.id, JUNE, []))).rejects.toThrow(/Not found/);
    const [row] = await closing(MAY);
    await expect(as(f.b.clientAccountant, (db) => M.reopenMonth(db, row.id, 'No'))).rejects.toThrow();
    expect(await closing(JUNE)).toHaveLength(0);
  });
});
