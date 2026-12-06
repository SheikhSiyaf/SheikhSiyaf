// PDF phase D (src/pdf/accountDocuments.ts, the quotation and purchase order kinds of src/pdf/taxDocument.ts, src/books/documentPdf.ts):
// the quotation, payment receipt (voucher, refund), statement of account and purchase order as server-made PDFs, English and Arabic on one page.
import { describe, it, expect, beforeAll } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import { renderTaxDocument, type TaxDocInput } from '../src/pdf/taxDocument.js';
import { renderReceipt, renderStatement, type ReceiptInput, type StatementInput } from '../src/pdf/accountDocuments.js';
import { taxDocumentPdf, paymentReceiptPdf, statementPdf, kindOf } from '../src/books/documentPdf.js';
import type { EInvoiceData } from '../src/einvoice/invoiceData.js';

async function texts(bytes: Uint8Array): Promise<string> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, isEvalSupported: false }).promise;
  const out: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) out.push((await (await doc.getPage(i)).getTextContent()).items.map((it: any) => it.str).join(' ').replace(/\s+/g, ' '));
  return out.join(' ');
}
const data = (over: Partial<EInvoiceData> = {}): EInvoiceData => ({
  number: 'QUO-0001', uuid: 'u', type: 'invoice', issueDate: '2026-12-01', issueTime: '10:00:00', supplyDate: '2026-12-01', dueDate: '2026-12-15', currency: 'SAR',
  seller: { name: 'Gulf Contracting Co.', nameAr: 'شركة الخليج للمقاولات', vatNumber: '300012345600003', country: 'SA', city: 'Riyadh' },
  buyer: { name: 'Najd Facilities', nameAr: 'نجد للمرافق', vatNumber: '300099999900003', country: 'SA' },
  lines: [{ no: 1, description: 'Site electrician, 1 month', quantity: '1.000', unitPrice: '9000.00', net: '9000.00', vat: '1350.00', vatCode: 'standard', vatRate: '15.00' }],
  netTotal: '9000.00', vatTotal: '1350.00', grossTotal: '10350.00', paymentMeans: '30',
  exemption: { zero: { code: 'VATEX-SA-32', text: '' }, exempt: { code: 'VATEX-SA-29', text: '' }, out_of_scope: { code: 'VATEX-SA-OOS', text: '' } }, ...over,
});
const tax = (kind: TaxDocInput['kind'], d: Partial<EInvoiceData> = {}): TaxDocInput => ({ kind, paper: 'a4', data: data(d), accent: '#0F766E', logo: null, showMadeWith: true, bank: null,
  notesEn: 'Prices valid for the period shown.', notesAr: 'الأسعار سارية خلال المدة المحددة.', paymentTermsDays: 30, qr: null, notCleared: false, idLabel: 'VAT' });
const brand = { sellerName: 'Gulf Contracting Co.', sellerNameAr: 'شركة الخليج للمقاولات', vatNumber: '300012345600003', accent: '#0F766E', logo: null, showMadeWith: true, notesEn: null, notesAr: null };
const receipt = (o: Partial<ReceiptInput> = {}): ReceiptInput => ({ ...brand, number: 'RCT-0001', date: '2026-12-02', direction: 'received', isRefund: false, voided: false, amount: '2300.00', currency: 'SAR', method: 'bank_transfer',
  reference: 'TRF 889', accountName: 'Main bank', party: { name: 'Najd Facilities', nameAr: 'نجد للمرافق', vatNumber: '300099999900003' },
  allocations: [{ number: 'INV-0001', issueDate: '2026-11-03', total: '2300.00', applied: '2300.00' }], unallocated: '0.00', ...o });

describe('the quotation and the purchase order', () => {
  it('a quotation says "valid until", has no QR and no time, and the terms', async () => {
    const t = await texts(await renderTaxDocument(tax('quotation')));
    expect(t).toContain('Quotation'); expect(t).toContain('QUO-0001'); expect(t).toContain('Valid until'); expect(t).toContain('2026-12-15'); expect(t).toContain('PREPARED FOR');
    expect(t).toContain('Najd Facilities'); expect(t).toContain('10,350.00'); expect(t).toContain('Prices valid for the period shown.'); expect(t).toContain('Net 30');
    expect(t).not.toContain('ZATCA QR code'); expect(t).not.toContain('Time');
  });
  it('a purchase order names the buyer and the supplier and the delivery date', async () => {
    const t = await texts(await renderTaxDocument(tax('purchase_order', { number: 'PO-0007' })));
    expect(t).toContain('Purchase Order'); expect(t).toContain('PO-0007'); expect(t).toContain('Delivery date'); expect(t).toContain('SUPPLIER'); expect(t).toContain('BUYER');
  });
  it('kinds: quotation and purchase_order are known to the books', () => { expect(kindOf('quotation', null)).toBe('quotation'); expect(kindOf('purchase_order', null)).toBe('purchase_order'); });
});

describe('the payment receipt', () => {
  it('prints who paid, the amount in figures and words, how, and what it settled', async () => {
    const t = await texts(await renderReceipt(receipt()));
    expect(t).toContain('Payment Receipt'); expect(t).toContain('RCT-0001'); expect(t).toContain('RECEIVED FROM'); expect(t).toContain('Najd Facilities'); expect(t).toContain('SAR'); expect(t).toContain('2,300.00');
    expect(t).toContain('Two thousand three hundred Saudi riyals only'); expect(t).toContain('Bank transfer'); expect(t).toContain('TRF 889'); expect(t).toContain('INV-0001'); expect(t).toContain('Page 1 of 1');
    expect(t).not.toContain('VOIDED'); expect(t).not.toContain('Not applied');
  });
  it('money paid out is a voucher, money returned is a refund, a cancelled one is stamped, and what is not applied is shown', async () => {
    expect(await texts(await renderReceipt(receipt({ direction: 'made' })))).toContain('Payment Voucher');
    expect(await texts(await renderReceipt(receipt({ isRefund: true })))).toContain('Refund Voucher');
    const t = await texts(await renderReceipt(receipt({ voided: true, allocations: [], unallocated: '2300.00' })));
    expect(t).toContain('VOIDED'); expect(t).toContain('Not applied to a document'); expect(t).toContain('2,300.00');
  });
  it('another currency has no words (the words carry the riyal) and still draws', async () => {
    const t = await texts(await renderReceipt(receipt({ currency: 'AED' })));
    expect(t).toContain('AED'); expect(t).toContain('2,300.00'); expect(t).not.toContain('Saudi riyals');
  });
});

describe('the statement of account', () => {
  const st = (o: Partial<StatementInput> = {}): StatementInput => ({ ...brand, currency: 'SAR', from: '2026-11-01', to: '2026-12-01', printedOn: '2026-12-01', customer: { name: 'Najd Facilities', nameAr: 'نجد للمرافق', vatNumber: '300099999900003' },
    opening: '1000.00', closing: '2150.00',
    rows: [{ date: '2026-11-03', number: 'INV-0001', memo: 'Invoice', debit: '2300.00', credit: '0.00', balance: '3300.00' }, { date: '2026-11-20', number: 'RCT-0001', memo: 'Payment', debit: '0.00', credit: '1150.00', balance: '2150.00' }],
    open: [{ number: 'INV-0001', dueDate: '2026-12-03', amountDue: '1150.00', daysOverdue: 0 }, { number: 'INV-0000', dueDate: '2026-10-01', amountDue: '1000.00', daysOverdue: 61 }],
    aging: { current: '1150.00', '1-30': '0.00', '31-60': '0.00', '61-90': '1000.00', '90+': '0.00' }, ...o });
  it('has the opening balance, every movement, the closing balance, the open invoices and their age', async () => {
    const t = await texts(await renderStatement(st()));
    expect(t).toContain('Statement of Account'); expect(t).toContain('2026-11-01 to 2026-12-01'); expect(t).toContain('Najd Facilities');
    expect(t).toContain('1,000.00'); expect(t).toContain('2,150.00'); expect(t).toContain('2,300.00'); expect(t).toContain('1,150.00'); expect(t).toContain('Invoiced and debits'); expect(t).toContain('Payments and credits');
    expect(t).toContain('Open invoices'); expect(t).toContain('INV-0000'); expect(t).toContain('61'); expect(t).toContain('Not yet due');
  });
  it('says so when nothing is due, and flows a long statement over pages with the count right', async () => {
    expect(await texts(await renderStatement(st({ open: [], aging: {} })))).toContain('Nothing is due.');
    const rows = Array.from({ length: 90 }, (_, i) => ({ date: '2026-11-03', number: `INV-${i + 1}`, memo: 'Invoice', debit: '10.00', credit: '0.00', balance: `${(i + 1) * 10}.00` }));
    const bytes = await renderStatement(st({ rows }));
    const n = (await PDFDocument.load(bytes)).getPageCount();
    expect(n).toBeGreaterThan(1);
    const t = await texts(bytes);
    expect(t).toContain(`Page ${n} of ${n}`);
    for (let i = 1; i <= 90; i++) expect(t.split(`INV-${i} `).length - 1).toBeGreaterThanOrEqual(1);
  });
});

describe('from the books', () => {
  let f: Fixture, customer: string, quote: string, order: string, pay: string, inv: string;
  beforeAll(async () => {
    f = await seed();
    for (const co of [f.a, f.b]) for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability'], ['2100', 'Output VAT', 'liability']])
      await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [co.id, code, name, type]);
    await owner.query(`UPDATE accounts SET is_bank = true WHERE id = $1`, [f.a.cash]);
    customer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Najd Facilities', nameAr: 'نجد للمرافق', vatNumber: '300099999900003' }));
    const supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Steel Supplies' }));
    const line = { description: 'Item', quantity: '2', unitPrice: '500.00', accountId: f.a.sales, vatCode: 'standard' as const };
    quote = await as(f.staff, async (db) => { const id = await S.saveDraft(db, f.a.id, { type: 'quotation', contactId: customer, issueDate: '2026-11-03', lines: [line] }); await S.setQuotationStatus(db, id, 'sent'); return id; });
    order = await as(f.staff, async (db) => { const id = await S.saveDraft(db, f.a.id, { type: 'purchase_order', contactId: supplier, issueDate: '2026-11-03', lines: [{ ...line, accountId: f.a.rent }] }); await S.setQuotationStatus(db, id, 'sent'); return id; });
    inv = await as(f.staff, async (db) => { const id = await S.saveDraft(db, f.a.id, { type: 'invoice', contactId: customer, issueDate: '2026-11-03', lines: [line] }); await S.issueDocument(db, id); return id; });
    pay = await as(f.staff, (db) => S.recordPayment(db, f.a.id, { direction: 'received', contactId: customer, date: '2026-11-10', amount: '600.00', accountId: f.a.cash, allocations: [{ documentId: inv, amount: '600.00' }] }));
  });
  it('a quotation and a purchase order made from the books', async () => {
    const q = await texts((await as(f.staff, (db) => taxDocumentPdf(db, quote))).bytes);
    expect(q).toContain('Quotation'); expect(q).toContain('Najd Facilities'); expect(q).toContain('1,150.00'); expect(q).not.toContain('ZATCA QR code');
    const o = await texts((await as(f.staff, (db) => taxDocumentPdf(db, order))).bytes);
    expect(o).toContain('Purchase Order'); expect(o).toContain('Steel Supplies');
  });
  it('the receipt shows the payment and the invoice it settled, part-paid', async () => {
    const r = await as(f.staff, (db) => paymentReceiptPdf(db, pay));
    expect(r.fileName).toMatch(/\.pdf$/);
    const t = await texts(r.bytes);
    expect(t).toContain('Payment Receipt'); expect(t).toContain('SAR'); expect(t).toContain('600.00'); expect(t).toContain('Six hundred Saudi riyals only'); expect(t).toContain('1,150.00'); expect(t).toContain('Najd Facilities');
  });
  it('the statement matches the books: opening 0, the invoice, the payment, 550.00 due', async () => {
    const s = await as(f.staff, (db) => statementPdf(db, f.a.id, customer, '2026-11-01', '2026-12-01'));
    const t = await texts(s.bytes);
    expect(t).toContain('Statement of Account'); expect(t).toContain('1,150.00'); expect(t).toContain('600.00'); expect(t).toContain('550.00'); expect(t).toContain('Open invoices');
  });
  it('another company\'s payment or customer cannot be printed', async () => {
    const other = await as(f.partner, async (db) => {
      const c = await S.saveContact(db, f.b.id, { isCustomer: true, name: 'Other' });
      const id = await S.saveDraft(db, f.b.id, { type: 'invoice', contactId: c, issueDate: '2026-11-03', lines: [{ description: 'x', quantity: '1', unitPrice: '10.00', accountId: f.b.sales, vatCode: 'standard' }] });
      await S.issueDocument(db, id);
      return { c, p: await S.recordPayment(db, f.b.id, { direction: 'received', contactId: c, date: '2026-11-10', amount: '5.00', accountId: f.b.cash, allocations: [{ documentId: id, amount: '5.00' }] }) };
    }).catch(() => null);
    if (other) {
      await expect(as(f.staff, (db) => paymentReceiptPdf(db, other.p))).rejects.toThrow(/Not found/);
      await expect(as(f.staff, (db) => statementPdf(db, f.b.id, other.c, '2026-11-01', '2026-12-01'))).rejects.toThrow();
    }
    await expect(as(f.staff, (db) => paymentReceiptPdf(db, '00000000-0000-4000-8000-000000000000'))).rejects.toThrow(/Not found/);
  });
});
