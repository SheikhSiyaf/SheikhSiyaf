// A supplier's statement of account (src/books/toolsService.ts statement, documentPdf.ts statementPdf): what we owe them, movement by movement,
// the open bills and how late they are, as a PDF that goes with the email. The customer statement keeps working the same.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as T from '../src/books/toolsService.js';
import { statementPdf } from '../src/books/documentPdf.js';

let f: Fixture;
let supplier: string, customer: string, billId: string;
const staff = <T>(fn: (db: Parameters<Parameters<typeof as>[1]>[0]) => Promise<T>) => as(f.staff, fn);

beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability']]) {
    if (!(await owner.query('SELECT 1 FROM accounts WHERE company_id = $1 AND code = $2', [f.a.id, code])).rows[0]) await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4)', [f.a.id, code, name, type]);
  }
  await owner.query('UPDATE accounts SET is_bank = true WHERE id = $1', [f.a.cash]);
  supplier = await staff((db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Riyadh Steel Supply', nameAr: 'الرياض للحديد', email: 'ar@riyadhsteel.example', vatNumber: '300000000000003' }));
  customer = await staff((db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Statement Customer' }));
  billId = await staff(async (db) => {
    const id = await S.saveDraft(db, f.a.id, { type: 'bill', contactId: supplier, issueDate: '2026-05-01', dueDate: '2026-05-15', lines: [{ description: 'Steel plate', quantity: '1', unitPrice: '1000.00', accountId: f.a.rent, vatCode: 'standard' as const }] });
    await S.issueDocument(db, id); return id;
  });
  await staff((db) => S.recordPayment(db, f.a.id, { direction: 'made', contactId: supplier, date: '2026-05-20', amount: '400.00', accountId: f.a.cash, allocations: [{ documentId: billId, amount: '400.00' }] }));
});

describe('a supplier statement', () => {
  it('shows what we owe, with the bill and the payment, the open bill and how late it is', async () => {
    const s = await staff((db) => T.statement(db, f.a.id, supplier, '2026-01-01', '2026-06-30'));
    expect(s.party).toBe('supplier');
    expect(s.ledger.rows.map((r) => r.date)).toEqual(['2026-05-01', '2026-05-20']);
    expect(s.ledger.closing).toBe('750.00');   // 1,150.00 with VAT, less the 400.00 paid
    expect(s.open).toHaveLength(1);
    expect(s.open[0]).toMatchObject({ id: billId, amountDue: '750.00', daysOverdue: 46, bucket: '31-60' });
    expect(s.aging['31-60']).toBe('750.00');
  });
  it('the opening balance carries what was owed before the period', async () => {
    const s = await staff((db) => T.statement(db, f.a.id, supplier, '2026-05-10', '2026-06-30'));
    expect(s.ledger.opening).toBe('1150.00');
    expect(s.ledger.closing).toBe('750.00');
  });
  it('another supplier or a customer never appears in it', async () => {
    const other = await staff((db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Other Supplier' }));
    const s = await staff((db) => T.statement(db, f.a.id, other, '2026-01-01', '2026-06-30'));
    expect(s.ledger.rows).toEqual([]); expect(s.open).toEqual([]); expect(s.ledger.closing).toBe('0.00');
  });
  it('is a PDF made on the server and goes with the email, with the CSV copy, worded for a supplier', async () => {
    const pdf = await staff((db) => statementPdf(db, f.a.id, supplier, '2026-01-01', '2026-06-30'));
    expect(Buffer.from(pdf.bytes).subarray(0, 5).toString()).toBe('%PDF-');
    const id = await staff((db) => T.emailStatement(db, f.a.id, supplier, { from: '2026-01-01', to: '2026-06-30', pdf }));
    const e = (await owner.query(`SELECT to_email, attachments, subject, body_html FROM email_outbox WHERE id = $1`, [id])).rows[0];
    expect(e.to_email).toBe('ar@riyadhsteel.example');
    expect(e.attachments.map((a: { contentType: string }) => a.contentType)).toEqual(['application/pdf', 'text/csv']);
    expect(e.body_html).toContain('Balance we owe you');
    expect(e.body_html).not.toContain('Balance due:');
  });
  it('asks for the supplier\'s email when there is none', async () => {
    const none = await staff((db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'No Mail Supplier' }));
    await expect(staff((db) => T.emailStatement(db, f.a.id, none, { from: '2026-01-01', to: '2026-06-30' }))).rejects.toThrow(/supplier's email/);
  });
  it('a customer statement is unchanged: party customer, open invoices', async () => {
    const s = await staff((db) => T.statement(db, f.a.id, customer, '2026-01-01', '2026-06-30'));
    expect(s.party).toBe('customer'); expect(s.ledger.closing).toBe('0.00');
  });
  it('another company cannot read this supplier\'s statement', async () => {
    await expect(as(f.b.clientAccountant, (db) => T.statement(db, f.b.id, supplier, '2026-01-01', '2026-06-30'))).rejects.toThrow();
  });
});
