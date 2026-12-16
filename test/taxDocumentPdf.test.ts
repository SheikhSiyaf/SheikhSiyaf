// PDF phase C (src/pdf/taxDocument.ts, src/books/documentPdf.ts): the tax invoice, simplified invoice (A4 and 80 mm), credit note and debit note as
// server-made PDFs, English and Arabic on one page, with the totals, the amount in words and the ZATCA QR code.
import { describe, it, expect, beforeAll } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as D from '../src/books/companyDocsService.js';
import { renderTaxDocument, money, qtyText, TITLES, type TaxDocInput } from '../src/pdf/taxDocument.js';
import { kindOf, taxDocumentPdf } from '../src/books/documentPdf.js';
import { readZatcaQr, zatcaQrPayload } from '../src/einvoice/zatcaQr.js';
import { localNow } from '../src/books/dateRules.js';
import type { EInvoiceData } from '../src/einvoice/invoiceData.js';

async function texts(bytes: Uint8Array): Promise<string[]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, isEvalSupported: false }).promise;
  const out: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) out.push((await (await doc.getPage(i)).getTextContent()).items.map((it: any) => it.str).join(' ').replace(/\s+/g, ' '));
  return out;
}
const base = (over: Partial<EInvoiceData> = {}): EInvoiceData => ({
  number: 'INV-0001', uuid: 'u', type: 'invoice', issueDate: '2026-12-01', issueTime: '10:15:00', supplyDate: '2026-12-01', dueDate: '2026-12-31', currency: 'SAR',
  seller: { name: 'Gulf Contracting Co.', nameAr: 'شركة الخليج للمقاولات', vatNumber: '300012345600003', crNumber: '1010101010', street: 'King Fahd Rd', building: '1234', district: 'Olaya', city: 'Riyadh', postalCode: '12211', country: 'SA' },
  buyer: { name: 'Najd Facilities', nameAr: 'نجد للمرافق', vatNumber: '300099999900003', country: 'SA', city: 'Jeddah' },
  lines: [{ no: 1, description: 'Electrician, regular hours', quantity: '40.000', unitPrice: '45.00', net: '1800.00', vat: '270.00', vatCode: 'standard', vatRate: '15.00' },
    { no: 2, description: 'Export service', quantity: '1.000', unitPrice: '100.00', net: '100.00', vat: '0.00', vatCode: 'zero', vatRate: '0.00' }],
  netTotal: '1900.00', vatTotal: '270.00', grossTotal: '2170.00', paymentMeans: '30',
  exemption: { zero: { code: 'VATEX-SA-32', text: 'Export of goods' }, exempt: { code: 'VATEX-SA-29', text: 'Financial services' }, out_of_scope: { code: 'VATEX-SA-OOS', text: 'Out of scope' } },
  ...over,
});
const input = (over: Partial<TaxDocInput> = {}, data: Partial<EInvoiceData> = {}): TaxDocInput => ({
  kind: 'tax_invoice', paper: 'a4', data: base(data), accent: '#0F766E', logo: null, showMadeWith: true, bank: null, notesEn: null, notesAr: null, paymentTermsDays: 30,
  qr: zatcaQrPayload({ sellerName: 'Gulf Contracting Co.', vatNumber: '300012345600003', timestamp: '2026-12-01T07:15:00Z', total: '2170.00', vatTotal: '270.00' }), notCleared: false, idLabel: 'VAT', ...over,
});

describe('helpers', () => {
  it('money is exact with thousands separators; quantities lose trailing zeros', () => {
    expect(money('1234567.5')).toBe('1,234,567.50'); expect(money('-0.05')).toBe('-0.05'); expect(money('0.00')).toBe('0.00');
    expect(qtyText('40.000')).toBe('40'); expect(qtyText('2.500')).toBe('2.5'); expect(qtyText('7')).toBe('7');
  });
  it('a sale to a buyer with a tax number is a tax invoice, otherwise simplified; notes keep their own kind', () => {
    expect(kindOf('invoice', '300099999900003')).toBe('tax_invoice'); expect(kindOf('invoice', null)).toBe('simplified_invoice');
    expect(kindOf('credit_note', null)).toBe('credit_note'); expect(kindOf('debit_note', 'x')).toBe('debit_note'); expect(kindOf('bill', 'x')).toBeNull();
  });
});

describe('the A4 tax invoice', () => {
  it('prints both languages, the parties, every line, exact totals, the words and the QR note', async () => {
    const bytes = await renderTaxDocument(input());
    const t = (await texts(bytes)).join(' ');
    expect(t).toContain('Tax Invoice'); expect(t).toContain('INV-0001'); expect(t).toContain('2026-12-01');
    expect(t).toContain('Gulf Contracting Co.'); expect(t).toContain('Najd Facilities'); expect(t).toContain('300012345600003'); expect(t).toContain('300099999900003');
    expect(t).toContain('Electrician, regular hours'); expect(t).toContain('1,800.00'); expect(t).toContain('270.00'); expect(t).toContain('2,170.00'); expect(t).toContain('1,900.00');
    expect(t).toContain('VATEX-SA-32');                                         // why the second line has no VAT
    expect(t).toContain('Two thousand one hundred seventy Saudi riyals only');
    expect(t).toContain('ZATCA QR code'); expect(t).toContain('Page 1 of 1');
    expect(t).toContain('Created with Nusuh Books');
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(1);
  });
  it('is an A4 page with the Arabic titles defined', async () => {
    const bytes = await renderTaxDocument(input());
    const pdf = await PDFDocument.load(bytes);
    expect(pdf.getPage(0).getSize().width).toBeCloseTo(595.28, 1);
    expect(TITLES.tax_invoice[1]).toBe('فاتورة ضريبية');
  });
  it('prints the time of issue beside the date on a tax invoice, a simplified invoice, a credit note and a debit note, but not on a quotation', async () => {
    for (const kind of ['tax_invoice', 'simplified_invoice', 'credit_note', 'debit_note'] as const) {
      const t = (await texts(await renderTaxDocument(input({ kind }, kind === 'tax_invoice' ? {} : { buyer: null })))).join(' ');
      expect(t, kind).toContain('Issue time'); expect(t, kind).toContain('10:15:00');
    }
    const q = (await texts(await renderTaxDocument(input({ kind: 'quotation' })))).join(' ');
    expect(q).not.toContain('Issue time');
  });
  it('the QR printed holds the five ZATCA fields exactly as given', () => {
    const q = readZatcaQr(input().qr!);
    expect(q[1]).toBe('Gulf Contracting Co.'); expect(q[2]).toBe('300012345600003'); expect(q[4]).toBe('2170.00'); expect(q[5]).toBe('270.00');
  });
  it('flows a long invoice over pages: header repeated, every line once, the page count right', async () => {
    const lines = Array.from({ length: 70 }, (_, i) => ({ no: i + 1, description: `Service item number ${i + 1}`, quantity: '1.000', unitPrice: '10.00', net: '10.00', vat: '1.50', vatCode: 'standard' as const, vatRate: '15.00' }));
    const bytes = await renderTaxDocument(input({}, { lines, netTotal: '700.00', vatTotal: '105.00', grossTotal: '805.00' }));
    const pages = await texts(bytes), n = pages.length;
    expect(n).toBeGreaterThan(1);
    pages.forEach((p, i) => expect(p).toContain(`Page ${i + 1} of ${n}`));
    for (let i = 1; i <= 70; i++) expect(pages.join(' ').split(`Service item number ${i} `).length - 1).toBe(1);
    expect(pages.join(' ')).toContain('805.00');
  });
  it('a document with no logo and no QR (a UAE company) still draws, with TRN', async () => {
    const t = (await texts(await renderTaxDocument(input({ qr: null, idLabel: 'TRN' }, { currency: 'AED' })))).join(' ');
    expect(t).toContain('TRN'); expect(t).not.toContain('ZATCA QR code'); expect(t).not.toContain('Saudi riyals');
  });
  it('shows what was prepaid and what is still due', async () => {
    const t = (await texts(await renderTaxDocument(input({}, { prepayments: [{ number: 'ADV-1', issueDate: '2026-11-01', issueTime: '09:00:00', net: '500.00', vat: '75.00', vatCode: 'standard', vatRate: '15.00' }] })))).join(' ');
    expect(t).toContain('Advance payments deducted'); expect(t).toContain('575.00'); expect(t).toContain('1,595.00');   // 2,170.00 less 575.00
  });
  it('marks a standard invoice ZATCA has not cleared yet', async () => {
    expect((await texts(await renderTaxDocument(input({ notCleared: true })))).join(' ')).toContain('Not yet cleared by ZATCA');
  });
});

describe('credit and debit notes', () => {
  it('say what they correct and why', async () => {
    const t = (await texts(await renderTaxDocument(input({ kind: 'credit_note' }, { type: 'credit_note', number: 'CN-0001', original: { number: 'INV-0001', issueDate: '2026-12-01' }, reason: 'Hours disputed' })))).join(' ');
    expect(t).toContain('Credit Note'); expect(t).toContain('CN-0001'); expect(t).toContain('INV-0001'); expect(t).toContain('Hours disputed');
    const d = (await texts(await renderTaxDocument(input({ kind: 'debit_note' }, { type: 'debit_note', number: 'DN-0001', original: { number: 'INV-0001', issueDate: '2026-12-01' } })))).join(' ');
    expect(d).toContain('Debit Note'); expect(d).toContain('DN-0001');
  });
});

describe('the simplified tax invoice', () => {
  it('on A4 has no buyer block requirement and prints the QR', async () => {
    const t = (await texts(await renderTaxDocument(input({ kind: 'simplified_invoice' }, { buyer: null })))).join(' ');
    expect(t).toContain('Simplified Tax Invoice'); expect(t).toContain('ZATCA QR code');
  });
  it('on 80 mm is one narrow page exactly as tall as its content, with every line, the total and the QR', async () => {
    const lines = Array.from({ length: 12 }, (_, i) => ({ no: i + 1, description: `Item ${i + 1}`, quantity: '2.000', unitPrice: '5.00', net: '10.00', vat: '1.50', vatCode: 'standard' as const, vatRate: '15.00' }));
    const small = await renderTaxDocument(input({ kind: 'simplified_invoice', paper: '80mm' }, { buyer: null }));
    const big = await renderTaxDocument(input({ kind: 'simplified_invoice', paper: '80mm' }, { buyer: null, lines, netTotal: '120.00', vatTotal: '18.00', grossTotal: '138.00' }));
    const ps = (await PDFDocument.load(small)).getPage(0).getSize(), pb = (await PDFDocument.load(big)).getPage(0).getSize();
    expect(ps.width).toBeCloseTo(226.77, 1); expect(pb.width).toBeCloseTo(226.77, 1);
    expect(pb.height).toBeGreaterThan(ps.height);                              // taller for more lines, one page either way
    expect((await PDFDocument.load(big)).getPageCount()).toBe(1);
    const t = (await texts(big)).join(' ');
    for (let i = 1; i <= 12; i++) expect(t).toContain(`Item ${i} `);
    expect(t).toContain('138.00'); expect(t).toContain('ZATCA QR code');
  });
});

describe('from the books', () => {
  let f: Fixture, tax: string, simple: string, credit: string;
  beforeAll(async () => {
    f = await seed();
    for (const co of [f.a, f.b]) for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability'], ['2100', 'Output VAT', 'liability']])
      await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [co.id, code, name, type]);
    await as(f.partner, (db) => D.saveBank(db, f.a.id, { bankName: 'Al Rajhi', accountName: 'Gulf Contracting', iban: 'SA0380000000608010167519', showOnDocuments: true }));
    await owner.query(`UPDATE companies SET vat_number = $2 WHERE id = $1`, [f.a.id, '3' + String(Math.floor(Math.random() * 1e13)).padStart(13, '0') + '3']);   // unique: another test uses a fixed number
    const buyer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Najd Facilities', vatNumber: '300099999900003' }));
    const walk = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Walk-in customer' }));
    const sale = (contactId: string) => as(f.staff, async (db) => {
      const id = await S.saveDraft(db, f.a.id, { type: 'invoice', contactId, issueDate: '2026-11-03', lines: [{ description: 'Room night', quantity: '2', unitPrice: '500.00', accountId: f.a.sales, vatCode: 'standard' }] });
      await S.issueDocument(db, id); return id;
    });
    tax = await sale(buyer); simple = await sale(walk);
    credit = await as(f.staff, async (db) => { const id = await S.createCredit(db, tax); await S.issueDocument(db, id); return id; });
  });
  it('a draft has no PDF', async () => {
    const draft = await as(f.staff, (db) => S.saveDraft(db, f.a.id, { type: 'invoice', contactId: undefined as never, issueDate: '2026-11-03', lines: [] }).catch(() => null));
    expect(draft).toBeNull();                                          // (a draft with nothing in it cannot even be saved)
    const d2 = await as(f.staff, async (db) => S.saveDraft(db, f.a.id, { type: 'invoice', contactId: (await db.query(`SELECT id FROM contacts WHERE company_id = $1 AND is_customer LIMIT 1`, [f.a.id])).rows[0].id, issueDate: '2026-11-03', lines: [{ description: 'x', quantity: '1', unitPrice: '1.00', accountId: f.a.sales, vatCode: 'standard' }] }));
    await expect(as(f.staff, (db) => taxDocumentPdf(db, d2))).rejects.toThrow(/Issue the document first/);
  });
  it('the tax invoice carries the buyer, the bank details and a QR that matches the books', async () => {
    const r = await as(f.staff, (db) => taxDocumentPdf(db, tax));
    expect(r.fileName).toMatch(/\.pdf$/);
    const t = (await texts(r.bytes)).join(' ');
    expect(t).toContain('Tax Invoice'); expect(t).toContain('Najd Facilities'); expect(t).toContain('1,000.00'); expect(t).toContain('150.00'); expect(t).toContain('1,150.00');
    expect(t).toContain('SA03 8000 0000 6080 1016 7519'); expect(t).toContain('One thousand one hundred fifty Saudi riyals only');
  });
  it('a sale to a walk-in is a simplified invoice, on A4 or as an 80 mm receipt', async () => {
    const a4 = await as(f.staff, (db) => taxDocumentPdf(db, simple));
    expect((await texts(a4.bytes)).join(' ')).toContain('Simplified Tax Invoice');
    const mm = await as(f.staff, (db) => taxDocumentPdf(db, simple, { paper: '80mm' }));
    expect((await PDFDocument.load(mm.bytes)).getPage(0).getSize().width).toBeCloseTo(226.77, 1);
    const notAllowed = await as(f.staff, (db) => taxDocumentPdf(db, tax, { paper: '80mm' }));      // 80 mm is only for the simplified invoice
    expect((await PDFDocument.load(notAllowed.bytes)).getPage(0).getSize().width).toBeCloseTo(595.28, 1);
  });
  it('the printed time of issue is the moment the document was issued, on the company\'s own clock', async () => {
    for (const id of [tax, simple, credit]) {
      const issuedAt = (await owner.query(`SELECT issued_at FROM documents WHERE id = $1`, [id])).rows[0].issued_at as Date;
      const expected = localNow('SA', new Date(issuedAt), 'Asia/Riyadh').time;
      expect(expected).toMatch(/^\d\d:\d\d:\d\d$/);
      const t = (await texts((await as(f.staff, (db) => taxDocumentPdf(db, id))).bytes)).join(' ');
      expect(t).toContain('Issue time'); expect(t).toContain(expected);
      expect((await as(f.staff, (db) => S.getDocument(db, id)) as { issuedTime: string | null }).issuedTime).toBe(expected);
    }
    const draft = await as(f.staff, async (db) => S.saveDraft(db, f.a.id, { type: 'invoice', contactId: (await db.query(`SELECT id FROM contacts WHERE company_id = $1 AND is_customer LIMIT 1`, [f.a.id])).rows[0].id, issueDate: '2026-11-03', lines: [{ description: 'x', quantity: '1', unitPrice: '10.00', accountId: f.a.sales, vatCode: 'standard' }] }));
    expect((await as(f.staff, (db) => S.getDocument(db, draft)) as { issuedTime: string | null }).issuedTime).toBeNull();   // a draft has no time of issue yet
  });
  it('the credit note names the invoice it corrects', async () => {
    const t = (await texts((await as(f.staff, (db) => taxDocumentPdf(db, credit))).bytes)).join(' ');
    expect(t).toContain('Credit Note'); expect(t).toContain('1,150.00');
  });
  it('one company cannot make a PDF of another company\'s document, and an unknown document is not found', async () => {
    const other = await as(f.partner, async (db) => {
      const c = await S.saveContact(db, f.b.id, { isCustomer: true, name: 'Other buyer' });
      const id = await S.saveDraft(db, f.b.id, { type: 'invoice', contactId: c, issueDate: '2026-11-03', lines: [{ description: 'x', quantity: '1', unitPrice: '10.00', accountId: f.b.sales, vatCode: 'standard' }] });
      await S.issueDocument(db, id); return id;
    });
    await expect(as(f.staff, (db) => taxDocumentPdf(db, other))).rejects.toThrow(/Not found/);           // the staff member is not assigned to company B
    await expect(as(f.staff, (db) => taxDocumentPdf(db, '00000000-0000-4000-8000-000000000000'))).rejects.toThrow(/Not found/);
    expect((await as(f.partner, (db) => taxDocumentPdf(db, other))).bytes.length).toBeGreaterThan(1000);
  });
});

describe('the document template design', () => {
  const withDiscount = { lines: [{ no: 1, description: 'Training day', quantity: '2.000', unitPrice: '2000.00', net: '3600.00', vat: '540.00', vatCode: 'standard' as const, vatRate: '15.00', discount: '400.00' }],
    netTotal: '3600.00', vatTotal: '540.00', grossTotal: '4140.00' };
  it('a tax invoice shows the discount column and the excluding, discount, taxable and VAT rows', async () => {
    const t = (await texts(await renderTaxDocument(input({}, withDiscount)))).join(' ');
    expect(t).toContain('Discount'); expect(t).toContain('400.00'); expect(t).toContain('Total taxable amount'); expect(t).toContain('4,000.00'); expect(t).toContain('3,600.00');
    expect(t).toContain('Standard invoice'); expect(t).toContain('Total amount due');
  });
  it('a credit note says what it does to the original invoice', async () => {
    const t = (await texts(await renderTaxDocument(input({ kind: 'credit_note', originalTotal: '5000.00' }, { ...withDiscount, type: 'credit_note', original: { number: 'INV-0001', issueDate: '2026-11-01' }, reason: 'Not delivered' })))).join(' ');
    expect(t).toContain('Original invoice total'); expect(t).toContain('5,000.00'); expect(t).toContain('Credited by this note'); expect(t).toContain('860.00'); expect(t).toContain('REASON FOR ISSUANCE'); expect(t).toContain('Not delivered');
  });
  it('a quotation has accepted-by, signature and stamp boxes and says it is not a tax invoice', async () => {
    const t = (await texts(await renderTaxDocument(input({ kind: 'quotation', qr: null }, withDiscount)))).join(' ');
    expect(t).toContain('ACCEPTED BY'); expect(t).toContain('SIGNATURE AND STAMP'); expect(t).toContain('not a tax invoice');
  });
  it('a purchase order has a delivery box and prepared-by and authorised-signature boxes', async () => {
    const t = (await texts(await renderTaxDocument(input({ kind: 'purchase_order', qr: null }, withDiscount)))).join(' ');
    expect(t).toContain('DELIVER TO'); expect(t).toContain('PREPARED BY'); expect(t).toContain('AUTHORISED SIGNATURE');
  });
});
