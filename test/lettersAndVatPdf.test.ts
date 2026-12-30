// The payment reminder letter (src/pdf/letters.ts) and the VAT return worksheet (src/pdf/vatReturn.ts) as server-made PDFs, English and Arabic on one page.
import { describe, it, expect, beforeAll } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as B from '../src/books/bankService.js';
import { reminderLetterPdf, vatReturnPdf, bankReconciliationPdf } from '../src/books/documentPdf.js';

async function texts(bytes: Uint8Array): Promise<string[]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, isEvalSupported: false }).promise;
  const out: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) out.push((await (await doc.getPage(i)).getTextContent()).items.map((it: any) => it.str).join(' ').replace(/\s+/g, ' '));
  return out;
}

let f: Fixture, late: string, current: string, supplier: string;

beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability'], ['2100', 'Output VAT', 'liability']] as const)
    await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [f.a.id, code, name, type]);
  late = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Najd Facilities', vatNumber: '300099999900003' }));
  current = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Paid Up Trading' }));
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Najd Wholesale' }));
  const sale = (contactId: string, issueDate: string, dueDate: string, price: string) => as(f.staff, async (db) => {
    const id = await S.saveDraft(db, f.a.id, { type: 'invoice', contactId, issueDate, dueDate, lines: [{ description: 'Service', quantity: '1', unitPrice: price, accountId: f.a.sales, vatCode: 'standard' }] });
    await S.issueDocument(db, id); return id;
  });
  await sale(late, '2026-09-01', '2026-10-01', '1000.00');
  await sale(late, '2026-10-05', '2026-11-04', '2000.00');
  await sale(current, '2026-12-20', '2027-01-19', '500.00');
});

describe('payment reminder letter', () => {
  it('lists the overdue invoices, oldest first, with the total overdue', async () => {
    const r = await as(f.staff, (db) => reminderLetterPdf(db, f.a.id, late, '2026-12-01'));
    expect(r.fileName).toBe('payment-reminder-Najd_Facilities-2026-12-01.pdf');
    const t = (await texts(r.bytes)).join(' ');
    expect(t).toContain('Payment Reminder'); expect(t).toMatch(/[\u0600-\u06FF]{3,}/); expect(t).toContain('Najd Facilities');
    expect(t).toContain('1,150.00'); expect(t).toContain('2,300.00'); expect(t).toContain('3,450.00'); expect(t).toContain('Total overdue');
    expect(t.indexOf('1,150.00')).toBeLessThan(t.indexOf('2,300.00'));    // the older invoice is first
    expect((await PDFDocument.load(r.bytes)).getPageCount()).toBe(1);
  });
  it('a customer with nothing overdue has no letter', async () => {
    await expect(as(f.staff, (db) => reminderLetterPdf(db, f.a.id, current, '2026-12-01'))).rejects.toThrow(/Nothing is overdue/);
  });
  it('a supplier has no payment reminder', async () => {
    await expect(as(f.staff, (db) => reminderLetterPdf(db, f.a.id, supplier, '2026-12-01'))).rejects.toThrow(/for a customer/);
  });
});

describe('VAT return worksheet', () => {
  it('shows the VAT of the period by treatment and the comparison with the books', async () => {
    const r = await as(f.staff, (db) => vatReturnPdf(db, f.a.id, '2026-07-01', '2026-12-31'));
    expect(r.fileName).toBe('vat-return-2026-07-01-to-2026-12-31.pdf');
    const t = (await texts(r.bytes)).join(' ');
    expect(t).toContain('VAT Return'); expect(t).toContain('Worksheet'); expect(t).toMatch(/[\u0600-\u06FF]{3,}/); expect(t).toContain('Standard rated'); expect(t).toContain('Compared with the books');
    expect(t).toContain('3,500.00');          // the standard-rated sales: 1,000 + 2,000 + 500
    expect(t).toContain('525.00');            // 15% of 3,500
  });
  it('refuses dates that are not a period', async () => {
    await expect(as(f.staff, (db) => vatReturnPdf(db, f.a.id, '2026-12-31', '2026-01-01'))).rejects.toThrow(/Choose the dates/);
  });
});

describe('bank reconciliation statement', () => {
  it('sets the books against the statement, listing what is on only one side', async () => {
    await owner.query(`UPDATE accounts SET is_bank = true WHERE id = $1`, [f.a.cash]);
    const bank = (await owner.query(`SELECT id FROM bank_accounts WHERE account_id = $1`, [f.a.cash])).rows[0].id as string;
    await as(f.staff, (db) => B.importStatement(db, bank, { fileName: 'dec.csv', lines: [
      { date: '2026-12-10', description: 'Transfer from Najd Facilities', reference: null, amount: '1150.00', balance: '1150.00' },
      { date: '2026-12-12', description: 'Bank charges', reference: null, amount: '-25.00', balance: '1125.00' }] }));
    const r = await as(f.staff, (db) => bankReconciliationPdf(db, bank));
    expect(r.fileName).toBe('bank-reconciliation-' + r.fileName.split('bank-reconciliation-')[1]);
    expect(r.fileName).toContain('2026-12-12');
    const t = (await texts(r.bytes)).join(' ');
    expect(t).toContain('Bank Reconciliation Statement'); expect(t).toMatch(/[\u0600-\u06FF]{3,}/); expect(t).toContain('Balance per bank statement');
    expect(t).toContain('1,125.00'); expect(t).toContain('Bank charges'); expect(t).toContain('Transfer from Najd Facilities'); expect(t).toContain('Difference');
  });
  it('an account with no statement has no reconciliation', async () => {
    const other = await as(f.staff, (db) => B.saveBankAccount(db, f.a.id, { kind: 'bank', name: 'Savings', bankName: 'Test Bank' }));
    await expect(as(f.staff, (db) => bankReconciliationPdf(db, other))).rejects.toThrow(/Import a bank statement first/);
  });
});
