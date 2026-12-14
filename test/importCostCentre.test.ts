// Imports and cost centres: everything an import posts to income or expense lands on Head office unless a cost centre is
// chosen for the run or named on the row; and a past invoice or bill can arrive already paid (a "Paid on" date and the
// bank or cash account), so the old books' cleared documents need no second file.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as I from '../src/books/importService.js';
import * as G from '../src/books/goLiveService.js';

let f: Fixture;
let head: string, branch: string, otherCo: string;
const INV = ['Customer', 'Type', 'Invoice number', 'Issue date', 'Due date', 'Amount before VAT', 'VAT', 'Revenue account code', 'Original invoice number', 'Cost centre', 'Paid on (leave empty if unpaid)', 'Paid into (bank or cash account code)'];
const BILL = ['Supplier', 'Type', 'Bill number', 'Issue date', 'Due date', 'Amount before VAT', 'VAT', 'Expense account code', 'Original bill number', 'Cost centre', 'Paid on (leave empty if unpaid)', 'Paid from (bank or cash account code)'];
const JRN = ['Journal number', 'Date', 'Account code', 'Debit', 'Credit', 'Description', 'Cost centre'];
const preview = (kind: string, rows: string[][], o: Record<string, unknown> = {}) => as(f.staff, (db) => I.preview(db, f.a.id, kind as never, rows, o));
const run = (kind: string, rows: string[][], o: Record<string, unknown> = {}) => as(f.staff, (db) => I.run(db, f.a.id, kind as never, rows, o));
const tagOf = async (kind: string, number: string, code: string) => (await owner.query(
  `SELECT l.cost_centre_id AS cc FROM documents d JOIN journal_lines l ON l.entry_id = d.journal_entry_id JOIN accounts a ON a.id = l.account_id
   WHERE d.company_id = $1 AND d.type = $2 AND d.number = $3 AND a.code = $4`, [f.a.id, kind, number, code])).rows[0]?.cc as string | null;
const docRow = async (kind: string, number: string) => (await owner.query(
  `SELECT id, document_amount_due(id)::text AS due FROM documents WHERE company_id = $1 AND type = $2 AND number = $3`, [f.a.id, kind, number])).rows[0];

beforeAll(async () => {
  f = await seed();
  await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, '1100', 'Receivables', 'asset'), ($1, '1200', 'Input VAT', 'asset'), ($1, '2000', 'Payables', 'liability'), ($1, '3000', 'Opening balances', 'equity') ON CONFLICT DO NOTHING`, [f.a.id]);
  await owner.query('UPDATE accounts SET is_bank = true WHERE id = $1', [f.a.cash]);
  await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Steel', country: 'SA' }));
  await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Najd Wholesale' }));
  head = (await owner.query(`SELECT id FROM cost_centres WHERE company_id = $1 AND name = 'Head office'`, [f.a.id])).rows[0]?.id
    ?? (await owner.query(`INSERT INTO cost_centres (company_id, kind, name) VALUES ($1, 'branch', 'Head office') RETURNING id`, [f.a.id])).rows[0].id;
  branch = (await owner.query(`INSERT INTO cost_centres (company_id, kind, name) VALUES ($1, 'branch', 'Jeddah branch') RETURNING id`, [f.a.id])).rows[0].id;
  otherCo = (await owner.query(`INSERT INTO cost_centres (company_id, kind, name) VALUES ($1, 'branch', 'Other company branch') RETURNING id`, [f.b.id])).rows[0].id;
  await as(f.staff, (db) => G.start(db, f.a.id, { goLiveDate: '2026-02-01' }));
});

describe('Cost centre on past documents', () => {
  it('with nothing chosen, income lands on Head office', async () => {
    await run('history-invoices', [INV, ['Gulf Steel', 'invoice', 'CC-1', '2025-03-01', '', '1000.00', '150.00', '4000', '', '', '', '']]);
    expect(await tagOf('invoice', 'CC-1', '4000')).toBe(head);
    // balance-sheet lines are not tagged, as with a normal invoice
    expect(await tagOf('invoice', 'CC-1', '1100')).toBeNull();
  });
  it('a cost centre chosen for the run is used', async () => {
    await run('history-invoices', [INV, ['Gulf Steel', 'invoice', 'CC-2', '2025-03-02', '', '500.00', '75.00', '4000', '', '', '', '']], { costCentreId: branch });
    expect(await tagOf('invoice', 'CC-2', '4000')).toBe(branch);
  });
  it('a cost centre named on the row beats the one chosen for the run', async () => {
    await run('history-invoices', [INV, ['Gulf Steel', 'invoice', 'CC-3', '2025-03-03', '', '500.00', '75.00', '4000', '', 'Jeddah branch', '', '']], { costCentreId: head });
    expect(await tagOf('invoice', 'CC-3', '4000')).toBe(branch);
  });
  it('an unknown name on a row is a problem for that row; the others still import', async () => {
    const p = await preview('history-invoices', [INV, ['Gulf Steel', 'invoice', 'CC-4', '2025-03-04', '', '100.00', '15.00', '4000', '', 'Mars base', '', '']]);
    expect(p.rows[0]!.problems).toContain('imp.p.costCentreUnknown');
  });
  it("another company's cost centre is refused, whether chosen for the run or named", async () => {
    await expect(run('history-invoices', [INV, ['Gulf Steel', 'invoice', 'CC-5', '2025-03-05', '', '100.00', '15.00', '4000', '', '', '', '']], { costCentreId: otherCo })).rejects.toMatchObject({ key: 'err.importCostCentre' });
    const p = await preview('history-invoices', [INV, ['Gulf Steel', 'invoice', 'CC-6', '2025-03-06', '', '100.00', '15.00', '4000', '', 'Other company branch', '', '']]);
    expect(p.rows[0]!.problems).toContain('imp.p.costCentreUnknown');
  });
  it('bills tag the expense line the same way', async () => {
    await run('history-bills', [BILL, ['Najd Wholesale', 'bill', 'B-1', '2025-03-01', '', '400.00', '60.00', '5000', '', '', '', '']], { costCentreId: branch });
    expect(await tagOf('bill', 'B-1', '5000')).toBe(branch);
  });
});

describe('Past journals and opening balances take a cost centre too', () => {
  it('income and expense lines are tagged (Head office by default), balance-sheet lines are not', async () => {
    await run('history-journals', [JRN,
      ['JV-1', '2025-05-31', '5000', '300.00', '', 'Rent', ''],
      ['JV-1', '2025-05-31', '1000', '', '300.00', 'Rent', '']]);
    const rows = (await owner.query(
      `SELECT a.code, l.cost_centre_id AS cc FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id JOIN accounts a ON a.id = l.account_id
       WHERE e.company_id = $1 AND e.memo LIKE 'JV-1%' ORDER BY a.code`, [f.a.id])).rows;
    expect(rows).toEqual([{ code: '1000', cc: null }, { code: '5000', cc: head }]);
  });
  it('a row can name its own cost centre', async () => {
    await run('history-journals', [JRN,
      ['JV-2', '2025-06-30', '5000', '120.00', '', 'Rent', 'Jeddah branch'],
      ['JV-2', '2025-06-30', '1000', '', '120.00', 'Rent', '']]);
    const r = (await owner.query(
      `SELECT l.cost_centre_id AS cc FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id JOIN accounts a ON a.id = l.account_id
       WHERE e.company_id = $1 AND e.memo LIKE 'JV-2%' AND a.code = '5000'`, [f.a.id])).rows[0];
    expect(r.cc).toBe(branch);
  });
});

describe('Past invoices and bills that arrive already paid', () => {
  it('a Paid on date and a bank account import the invoice and its payment: nothing is left due', async () => {
    await run('history-invoices', [INV, ['Gulf Steel', 'invoice', 'PD-1', '2025-04-01', '2025-04-30', '1000.00', '150.00', '4000', '', '', '2025-04-20', '1000']]);
    expect((await docRow('invoice', 'PD-1')).due).toBe('0.00');
    const pay = (await owner.query(`SELECT amount::text AS a, reference FROM payments WHERE company_id = $1 AND reference LIKE 'Imported · paid · PD-1'`, [f.a.id])).rows;
    expect(pay).toEqual([{ a: '1150.00', reference: 'Imported · paid · PD-1' }]);
    const bank = (await owner.query(`SELECT sum(l.debit - l.credit)::text AS n FROM payments p JOIN journal_lines l ON l.entry_id = p.journal_entry_id JOIN accounts a ON a.id = l.account_id WHERE p.company_id = $1 AND p.reference = 'Imported · paid · PD-1' AND a.code = '1000'`, [f.a.id])).rows[0].n;
    expect(bank).toBe('1150.00');
  });
  it('an invoice with no Paid on date stays open', async () => {
    await run('history-invoices', [INV, ['Gulf Steel', 'invoice', 'PD-2', '2025-04-02', '', '200.00', '30.00', '4000', '', '', '', '']]);
    expect((await docRow('invoice', 'PD-2')).due).toBe('230.00');
  });
  it('a paid bill is settled the same way, paying out of the bank', async () => {
    await run('history-bills', [BILL, ['Najd Wholesale', 'bill', 'PB-1', '2025-04-01', '', '400.00', '60.00', '5000', '', '', '2025-04-15', '1000']]);
    expect((await docRow('bill', 'PB-1')).due).toBe('0.00');
  });
  it('the row is refused when the paid details do not make sense', async () => {
    const bad = (row: string[]) => preview('history-invoices', [INV, row]).then((p) => p.rows[0]!.problems);
    expect(await bad(['Gulf Steel', 'invoice', 'PX-1', '2025-04-01', '', '100.00', '15.00', '4000', '', '', '2025-04-20', ''])).toContain('imp.p.paidAccount');
    expect(await bad(['Gulf Steel', 'invoice', 'PX-2', '2025-04-01', '', '100.00', '15.00', '4000', '', '', '', '1000'])).toContain('imp.p.paidDate');
    expect(await bad(['Gulf Steel', 'invoice', 'PX-3', '2025-04-10', '', '100.00', '15.00', '4000', '', '', '2025-04-01', '1000'])).toContain('imp.p.paidDate');
    expect(await bad(['Gulf Steel', 'invoice', 'PX-4', '2025-04-01', '', '100.00', '15.00', '4000', '', '', '2026-03-01', '1000'])).toContain('imp.p.afterGoLive');
    expect(await bad(['Gulf Steel', 'invoice', 'PX-5', '2025-04-01', '', '100.00', '15.00', '4000', '', '', '2025-04-20', '4000'])).toContain('imp.p.wrongAccountType');
    expect(await bad(['Gulf Steel', 'credit note', 'PX-6', '2025-04-01', '', '100.00', '15.00', '4000', 'PD-2', '', '2025-04-20', '1000'])).toContain('imp.p.paidCredit');
  });
  it('the whole file is imported again: rows already in the books are skipped and nothing is paid twice', async () => {
    const r = await run('history-invoices', [INV, ['Gulf Steel', 'invoice', 'PD-3', '2025-04-03', '', '100.00', '15.00', '4000', '', '', '2025-04-25', '1000']]);
    expect(r.imported).toBe(1);
    await expect(run('history-invoices', [INV, ['Gulf Steel', 'invoice', 'PD-3', '2025-04-03', '', '100.00', '15.00', '4000', '', '', '2025-04-25', '1000']])).rejects.toMatchObject({ key: 'err.importNothing' });
    expect((await owner.query(`SELECT count(*)::int AS n FROM payments WHERE company_id = $1 AND reference = 'Imported · paid · PD-3'`, [f.a.id])).rows[0].n).toBe(1);
  });
});

describe('Opening balances on an account that needs a cost centre', () => {
  it('are accepted now and carry Head office (or the run\'s choice), instead of being refused', async () => {
    await owner.query(`UPDATE accounts SET cost_centre_required = true WHERE id = $1`, [f.a.cash]);
    const OPEN = ['Account code', 'Account name (for reference)', 'Debit', 'Credit', 'Cost centre'];
    const rows = [OPEN, ['1000', 'Cash', '5000.00', '', ''], ['3000', 'Owner equity', '', '5000.00', '']];
    const p = await preview('opening', rows, { date: '2026-01-31' });
    expect(p.rows.flatMap((r) => r.problems)).not.toContain('imp.p.costCentre');
    await run('opening', rows, { date: '2026-01-31', costCentreId: branch });
    const lines = (await owner.query(
      `SELECT a.code, l.cost_centre_id AS cc FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id JOIN accounts a ON a.id = l.account_id
       WHERE e.company_id = $1 AND e.memo = 'Opening balances (imported)' ORDER BY a.code`, [f.a.id])).rows;
    expect(lines).toEqual([{ code: '1000', cc: branch }, { code: '3000', cc: null }]);
    await owner.query(`UPDATE accounts SET cost_centre_required = false WHERE id = $1`, [f.a.cash]);
  });
});
