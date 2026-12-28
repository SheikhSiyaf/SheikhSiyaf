// Multi-country, step M5: documents for a company outside Saudi Arabia. The printed labels use the company's own tax name ("GST no.", "Total GST") instead of VAT,
// names and descriptions are never touched, there is no ZATCA code, and nothing changes for a Saudi company.
import { describe, it, expect, beforeAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { owner, seed, as, type Fixture } from './helpers.js';
import { companyValues, companyCurrency } from '../src/api/admin.js';
import * as S from '../src/books/documentsService.js';
import { renderTaxDocument, type TaxDocInput } from '../src/pdf/taxDocument.js';
import { renderReceipt, renderStatement, type ReceiptInput, type StatementInput } from '../src/pdf/accountDocuments.js';
import { retax, withTaxName } from '../src/pdf/taxName.js';
import { taxDocumentPdf } from '../src/books/documentPdf.js';
import type { EInvoiceData } from '../src/einvoice/invoiceData.js';

async function texts(bytes: Uint8Array): Promise<string> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, isEvalSupported: false }).promise;
  const out: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) out.push((await (await doc.getPage(i)).getTextContent()).items.map((it: any) => it.str).join(' ').replace(/\s+/g, ' '));
  return out.join(' ');
}

describe('the tax name in a label', () => {
  it('replaces the word VAT, whole word only, in English and the Arabic phrase for value added tax', () => {
    expect(retax('Total VAT', 'GST')).toBe('Total GST');
    expect(retax('VAT no.', 'Sales tax')).toBe('Sales tax no.');
    expect(retax('Total (excl. VAT)', 'GST')).toBe('Total (excl. GST)');
    expect(retax('VATEX-SA-32', 'GST')).toBe('VATEX-SA-32');                       // part of a code, not the word
    expect(retax('إجمالي ضريبة القيمة المضافة', 'GST')).toBe('إجمالي الضريبة');
    expect(retax('الرقم الضريبي', 'GST')).toBe('الرقم الضريبي');                    // already generic
  });
  it('leaves VAT (or a blank name) exactly as it is', () => {
    for (const n of ['VAT', '', undefined, null]) expect(retax('Total VAT', n as never)).toBe('Total VAT');
  });
  it('maps whole label tables: pairs, nested objects and functions that build a pair', () => {
    const t = { a: ['Total VAT', 'إجمالي ضريبة القيمة المضافة'], f: (c: string): [string, string] => [`VAT in ${c}`, 'x'], n: { b: ['VAT %', 'نسبة'] } } as const;
    const g = withTaxName(t, 'GST');
    expect(g.a).toEqual(['Total GST', 'إجمالي الضريبة']);
    expect(g.f('AED')).toEqual(['GST in AED', 'x']);
    expect(g.n.b).toEqual(['GST %', 'نسبة']);
    expect(withTaxName(t, 'VAT')).toBe(t);
    expect(t.a[0]).toBe('Total VAT');                                               // the original table is never changed
  });
});

const base = (over: Partial<EInvoiceData> = {}): EInvoiceData => ({
  number: 'INV-0001', uuid: 'u', type: 'invoice', issueDate: '2026-12-01', issueTime: '10:15:00', supplyDate: '2026-12-01', dueDate: '2026-12-31', currency: 'AED',
  seller: { name: 'Gulf Trading LLC', nameAr: null, vatNumber: '100200300400003', crNumber: 'DED-1', street: 'Sheikh Zayed Rd', building: '1', district: 'Downtown', city: 'Dubai', postalCode: '00000', country: 'AE' } as never,
  buyer: { name: 'VAT Experts Consulting', nameAr: null, vatNumber: '100999999900003', country: 'AE', city: 'Dubai' },
  lines: [{ no: 1, description: 'VAT filing help', quantity: '2.000', unitPrice: '500.00', net: '1000.00', vat: '50.00', vatCode: 'standard', vatRate: '5.00' }],
  netTotal: '1000.00', vatTotal: '50.00', grossTotal: '1050.00', paymentMeans: '30',
  exemption: { zero: { code: 'VATEX-SA-32', text: 'Export' }, exempt: { code: 'VATEX-SA-29', text: 'Exempt' }, out_of_scope: { code: 'VATEX-SA-OOS', text: 'Out' } },
  ...over,
});
const input = (over: Partial<TaxDocInput> = {}): TaxDocInput => ({ kind: 'tax_invoice', paper: 'a4', data: base(), accent: '#0F766E', logo: null, showMadeWith: true, bank: null,
  notesEn: null, notesAr: null, paymentTermsDays: 30, qr: null, notCleared: false, idLabel: 'VAT', taxName: 'GST', ...over });

describe('a tax document printed for a company outside Saudi Arabia', () => {
  it('uses the company\'s own tax name in every label, and keeps names and descriptions as typed', async () => {
    const t = await texts(await renderTaxDocument(input()));
    for (const s of ['GST no.', 'Total GST', 'Total (excl. GST)', 'GST %', 'due (incl. GST)']) expect(t, s).toContain(s);
    expect(t).not.toContain('VAT no.'); expect(t).not.toContain('Total VAT'); expect(t).not.toContain('(excl. VAT)');
    expect(t).toContain('VAT Experts Consulting');                                  // a customer's name is data, not a label
    expect(t).toContain('VAT filing help');                                         // so is a line description
    expect(t).toContain('1,050.00');
  });
  it('has no ZATCA QR code, no Saudi riyal words and no "VAT" on the 80 mm receipt either', async () => {
    const t = await texts(await renderTaxDocument(input()));
    expect(t).not.toContain('ZATCA'); expect(t).not.toContain('Saudi riyals');
    const r = await texts(await renderTaxDocument(input({ kind: 'simplified_invoice', paper: '80mm' })));
    expect(r).toContain('GST'); expect(r).not.toContain('Total VAT'); expect(r).not.toContain('ZATCA QR');
  });
  it('an Omani rial invoice writes the amount in words in rials and baisa, and an AED one writes none', async () => {
    const omr = await texts(await renderTaxDocument(input({ data: base({ currency: 'OMR', netTotal: '1000.00', vatTotal: '50.00', grossTotal: '1050.00' }) })));
    expect(omr).toContain('One thousand fifty Omani rials only');
    expect(omr).not.toContain('Saudi riyals');
    expect(await texts(await renderTaxDocument(input()))).not.toContain('only');          // AED: no words, as before
  });
  it('prints exactly as before when the company calls it VAT (or no name is given)', async () => {
    const a = await texts(await renderTaxDocument(input({ taxName: 'VAT' })));
    const b = await texts(await renderTaxDocument(input({ taxName: undefined })));
    expect(a).toBe(b);
    expect(a).toContain('VAT no.'); expect(a).toContain('Total VAT');
  });
});

describe('receipts and statements', () => {
  const brand = { sellerName: 'Gulf Trading LLC', sellerNameAr: null, vatNumber: '100200300400003', accent: '#0F766E', logo: null, showMadeWith: true, notesEn: null, notesAr: null, taxName: 'GST' };
  it('a receipt and a statement use the tax name in the seller\'s tax number label', async () => {
    const rc: ReceiptInput = { ...brand, number: 'RCT-1', date: '2026-12-02', direction: 'received', isRefund: false, voided: false, amount: '100.00', currency: 'AED', method: 'bank_transfer',
      reference: null, accountName: 'Main bank', party: { name: 'Buyer', nameAr: null, vatNumber: '100999999900003' }, allocations: [], unallocated: '100.00' };
    const t = await texts(await renderReceipt(rc));
    expect(t).toContain('GST no.'); expect(t).not.toContain('VAT no.');
    const st: StatementInput = { ...brand, currency: 'AED', from: '2026-11-01', to: '2026-12-01', printedOn: '2026-12-01', customer: { name: 'Buyer', nameAr: null, vatNumber: '100999999900003' },
      opening: '0.00', closing: '0.00', rows: [], open: [], aging: { current: '0.00', '1-30': '0.00', '31-60': '0.00', '61-90': '0.00', '90+': '0.00' } };
    const s = await texts(await renderStatement(st));
    expect(s).toContain('GST no.'); expect(s).not.toContain('VAT no.');
  });
});

describe('a real document of a company outside Saudi Arabia', () => {
  let f: Fixture, co: string, sales: string;
  const reg = () => `T${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  beforeAll(async () => {
    f = await seed();
    const input = { name: `Doc ${reg()}`, legalForm: 'LLC', address: 'Street 1', city: 'Dubai', crNumber: reg(), industry: 'trading', vatStatus: 'registered', vatNumber: reg(), vatRate: '5', timezone: 'Asia/Dubai', currency: 'AED', taxName: 'GST' };
    const v = companyValues(input, 'AE') as Record<string, unknown>;
    const c = await owner.connect();
    try {
      await c.query('BEGIN');
      const cols = Object.keys(v);
      co = (await c.query(`INSERT INTO companies (firm_id, country, currency, ${cols.join(', ')}) VALUES ($1, $2, $3, ${cols.map((_, i) => `$${i + 4}`).join(', ')}) RETURNING id`,
        [f.firmId, 'AE', companyCurrency(input, 'AE'), ...Object.values(v)])).rows[0].id as string;
      const u = (await c.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', 'Client user', $2, 'x') RETURNING id`, [f.firmId, `u-${randomUUID()}@example.com`])).rows[0].id;
      await c.query(`INSERT INTO memberships (user_id, company_id, role) VALUES ($1, $2, 'client_accountant')`, [u, co]);
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
    for (const [code, name, type] of [['1000', 'Cash in bank', 'asset'], ['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability'], ['2100', 'Output VAT', 'liability'], ['4000', 'Sales', 'income']])
      await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4)`, [co, code, name, type]);
    sales = (await owner.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '4000'`, [co])).rows[0].id as string;
    for (const [u, role] of [[f.staff, 'staff_accountant'], [f.partner, 'partner']]) await owner.query(`INSERT INTO memberships (user_id, company_id, role) VALUES ($1, $2, $3)`, [u, co, role]);
  });
  it('the invoice PDF carries the tax name, no QR and no ZATCA file; its credit note shows the balance in the company currency', async () => {
    const customer = await as(f.staff, (db) => S.saveContact(db, co, { isCustomer: true, name: 'Dubai Buyer', country: 'AE', vatNumber: '100999999900003' }));
    const inv = await as(f.staff, async (db) => {
      const d = await S.saveDraft(db, co, { type: 'invoice', contactId: customer, issueDate: '2026-03-10', lines: [{ description: 'Goods', quantity: '1', unitPrice: '1000.00', accountId: sales, vatCode: 'standard' }] });
      await S.issueDocument(db, d);
      return d;
    });
    const pdf = await as(f.staff, (db) => taxDocumentPdf(db, inv));
    const t = await texts(pdf.bytes);
    expect(t).toContain('GST no.'); expect(t).toContain('Total GST'); expect(t).not.toContain('Total VAT');
    expect(pdf.qrTags).toBe(0); expect(pdf.xmlAttached).toBe(false);
    expect(t).not.toContain('ZATCA');
    const cn = await as(f.staff, async (db) => {
      const d = await S.saveDraft(db, co, { type: 'credit_note', contactId: customer, originalId: inv, issueDate: '2026-03-12', lines: [{ description: 'Goods returned', quantity: '1', unitPrice: '200.00', accountId: sales, vatCode: 'standard' }] } as never);
      await S.issueDocument(db, d);
      return d;
    });
    const c = await texts((await as(f.staff, (db) => taxDocumentPdf(db, cn))).bytes);
    expect(c).toContain('Invoice balance after credit');                            // the company's own currency, not only the riyal
    expect(c).toContain('1,050.00');                                                // the original invoice total
    expect(c).toContain('GST');
  });
});
