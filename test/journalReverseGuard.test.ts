// The Journal's Reverse button must not undo an entry that an invoice, bill or payment made: the document would stay
// "issued" while the ledger no longer agrees with it (receivables went negative). Manual entries still reverse.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import { postEntry } from '../src/ledger/ledger.js';
import * as L from '../src/books/ledgerService.js';
import * as S from '../src/books/documentsService.js';
import * as R from '../src/books/reportsService.js';

let f: Fixture;
let ar: string, cash: string, eq: string;
const acct = async (id: string, code: string, name: string, type: string) =>
  (await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4) ON CONFLICT (company_id, code) DO UPDATE SET name = accounts.name RETURNING id`, [id, code, name, type])).rows[0].id as string;

beforeAll(async () => {
  f = await seed();
  ar = await acct(f.a.id, '1100', 'Receivables', 'asset');
  cash = await acct(f.a.id, '1000', 'Cash', 'asset');
  eq = await acct(f.a.id, '3000', 'Opening balances', 'equity');
  await acct(f.a.id, '2100', 'Output VAT', 'liability');
  await acct(f.a.id, '2000', 'Accounts payable', 'liability');
  await acct(f.a.id, '1200', 'Input VAT', 'asset');
  await acct(f.a.id, '4000', 'Sales', 'income');
});

const post = (date: string, memo: string, amount: string, debit: string, credit: string, sourceType?: string) =>
  as(f.staff, (db) => postEntry(db, {
    companyId: f.a.id, entryDate: date, memo, sourceType,
    lines: [{ accountId: debit, debit: amount }, { accountId: credit, credit: amount }],
  }));

describe('reversing from the Journal', () => {
  it('refuses an entry that a document made, with a message that names the right fix', async () => {
    const id = await post('2026-03-01', 'Invoice INV-1', '115.00', ar, eq, 'invoice');
    await expect(as(f.staff, (db) => L.reverseFromJournal(db, id, '2026-12-11'))).rejects.toMatchObject({ status: 409, key: 'err.reverseSystemEntry' });
    const back = await owner.query('SELECT 1 FROM journal_entries WHERE reverses_entry_id = $1', [id]);
    expect(back.rowCount).toBe(0);
  });

  it.each(['bill', 'payment', 'commission', 'payroll'])('refuses a %s entry too', async (kind) => {
    const id = await post('2026-03-02', `${kind} entry`, '10.00', cash, eq, kind);
    await expect(as(f.staff, (db) => L.reverseFromJournal(db, id, '2026-12-11'))).rejects.toMatchObject({ status: 409, key: 'err.reverseSystemEntry' });
  });

  it('still reverses a manual entry, and the books net to zero', async () => {
    const id = await as(f.staff, (db) => postEntry(db, {
      companyId: f.a.id, entryDate: '2026-03-03', memo: 'Typed by mistake',
      lines: [{ accountId: ar, debit: '50.00' }, { accountId: eq, credit: '50.00' }],
    }));
    const rev = await as(f.staff, (db) => L.reverseFromJournal(db, id, '2026-12-11'));
    expect(rev).toBeTruthy();
    const { rows } = await owner.query(`SELECT coalesce(sum(l.debit - l.credit), 0)::text AS n FROM journal_lines l WHERE l.entry_id IN ($1, $2) AND l.account_id = $3`, [id, rev, ar]);
    expect(rows[0].n).toBe('0.00');
  });

  it('a real invoice and its payment: the Journal cannot push receivables below zero', async () => {
    const cust = (await owner.query(`INSERT INTO contacts (company_id, name, is_customer) VALUES ($1, 'Guard Customer', true) RETURNING id`, [f.a.id])).rows[0].id as string;
    const before = (await as(f.staff, (db) => R.ownerSummary(db, f.a.id, '2026-12-31'))).position.receivables;
    const entryOf = async (docId: string) => (await owner.query('SELECT journal_entry_id AS id FROM documents WHERE id = $1', [docId])).rows[0].id as string;
    const docId = await as(f.staff, (db) => S.saveDraft(db, f.a.id, {
      type: 'invoice', contactId: cust, issueDate: '2026-11-20', dueDate: '2026-12-20',
      lines: [{ description: 'Service', quantity: '1', unitPrice: '100.00', accountId: f.a.sales, vatCode: 'standard' as const }],
    }));
    await as(f.staff, (db) => S.issueDocument(db, docId));
    const entry = await entryOf(docId);
    await expect(as(f.staff, (db) => L.reverseFromJournal(db, entry, '2026-12-11'))).rejects.toMatchObject({ key: 'err.reverseSystemEntry' });
    const after = (await as(f.staff, (db) => R.ownerSummary(db, f.a.id, '2026-12-31'))).position.receivables;
    expect(BigInt(String(after).replace('.', ''))).toBeGreaterThanOrEqual(BigInt(String(before).replace('.', '')));
  });
});
