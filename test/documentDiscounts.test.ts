// Discounts on sales and purchase documents: per line (percent or amount) and on the whole document.
// The discount reduces the net, so VAT is charged on what is left, the ledger posts the discounted figures and the
// document totals still equal the sum of the lines (check_document_complete).
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import { priceLine, applyDocumentDiscount, roundVatByCategory, documentTotals } from '../src/books/documents.js';
import * as X from '../src/einvoice/zatca/ubl.js';

let f: Fixture;
let customer: string, supplier: string;

beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability']] as const) {
    const found = await owner.query('SELECT id FROM accounts WHERE company_id = $1 AND code = $2', [f.a.id, code]);
    if (!found.rows[0]) await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4)`, [f.a.id, code, name, type]);
  }
  customer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Steel', country: 'SA', vatNumber: '300000000000003', paymentTermsDays: 30 }));
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Riyadh Wholesale' }));
});

const line = (over: Record<string, unknown> = {}) =>
  ({ description: 'Steel beams', quantity: '2', unitPrice: '1000.00', accountId: f.a.sales, vatCode: 'standard' as const, ...over });
const save = (lines: ReturnType<typeof line>[], extra: Record<string, unknown> = {}, type = 'invoice') =>
  as(f.staff, (db) => S.saveDraft(db, f.a.id, { type: type as 'invoice', contactId: type === 'bill' ? supplier : customer, issueDate: '2026-03-10', dueDate: '2026-04-09', lines, ...extra }));
const issue = (id: string) => as(f.staff, (db) => S.issueDocument(db, id));
const doc = (id: string) => as(f.partner, (db) => S.getDocument(db, id));

describe('Discount maths (pure)', () => {
  it('a percentage or an amount comes off the line before VAT', () => {
    const p = priceLine(line({ discountPct: '10' }), '15.00');
    expect([p.net, p.vat, p.lineDiscount]).toEqual([180000n, 27000n, 20000n]);   // 2 x 1000 less 10% = 1800.00, VAT 270.00
    const a = priceLine(line({ discountAmount: '250.00' }), '15.00');
    expect([a.net, a.vat]).toEqual([175000n, 26250n]);
  });
  it('refuses both a percentage and an amount, a negative one, and one larger than the line', () => {
    expect(() => priceLine(line({ discountPct: '10', discountAmount: '5' }), '15.00')).toThrow();
    expect(() => priceLine(line({ discountPct: '-1' }), '15.00')).toThrow();
    expect(() => priceLine(line({ discountPct: '100.01' }), '15.00')).toThrow();
    expect(() => priceLine(line({ discountAmount: '2000.01' }), '15.00')).toThrow();
  });
  it('a document discount is shared over the lines by size, the shares add up exactly, VAT follows', () => {
    const lines = [priceLine(line({ quantity: '1', unitPrice: '100.00' }), '15.00'), priceLine(line({ quantity: '1', unitPrice: '100.00' }), '15.00'), priceLine(line({ quantity: '1', unitPrice: '100.00' }), '15.00')];
    const out = roundVatByCategory(applyDocumentDiscount(lines, { amount: '10.00' }, '15.00'));
    expect(out.map((l) => l.docDiscount).reduce((s, v) => s + v, 0n)).toBe(1000n);
    expect(out.map((l) => l.docDiscount).sort()).toEqual([333n, 333n, 334n]);
    const t = documentTotals(out);
    expect([t.net, t.vat, t.gross]).toEqual([29000n, 4350n, 33350n]);
  });
  it('a document discount larger than the document is refused', () => {
    const lines = [priceLine(line({ quantity: '1', unitPrice: '100.00' }), '15.00')];
    expect(() => applyDocumentDiscount(lines, { amount: '100.01' }, '15.00')).toThrow();
    expect(() => applyDocumentDiscount(lines, { pct: '101' }, '15.00')).toThrow();
  });
});

describe('Saving and posting', () => {
  it('a line discount is stored, shown again, and the invoice posts the discounted figures', async () => {
    const id = await save([line({ discountPct: '10' })]);
    await issue(id);
    const d = await doc(id);
    expect([d.netTotal, d.vatTotal, d.grossTotal]).toEqual(['1800.00', '270.00', '2070.00']);
    expect(d.lines[0]).toMatchObject({ unitPrice: '1000.00', discountPct: '10.0000', discountAmount: '200.00', net: '1800.00' });
    const je = (await owner.query(`SELECT l.debit::text, l.credit::text FROM journal_lines l JOIN documents d ON d.journal_entry_id = l.entry_id WHERE d.id = $1`, [id])).rows;
    const dr = je.reduce((s, r) => s + Number(r.debit), 0), cr = je.reduce((s, r) => s + Number(r.credit), 0);
    expect(dr).toBe(2070); expect(cr).toBe(2070);
  });
  it('a document discount is stored on the document and the lines add up to the totals', async () => {
    const id = await save([line({ quantity: '1', unitPrice: '100.00' }), line({ quantity: '1', unitPrice: '200.00' })], { discountPct: '5' });
    const d = await doc(id);
    expect([d.netTotal, d.vatTotal, d.grossTotal]).toEqual(['285.00', '42.75', '327.75']);
    expect(d.discountPct).toBe('5.0000'); expect(d.discountAmount).toBe('15.00');
    await issue(id);
  });
  it('a bill takes discounts too', async () => {
    const id = await save([line({ accountId: f.a.rent, discountAmount: '100' })], {}, 'bill');
    await as(f.staff, (db) => S.issueDocument(db, id));
    expect((await doc(id)).netTotal).toBe('1900.00');
  });
  it('the database refuses a line whose net ignores its discount', async () => {
    const id = await save([line()]);
    await expect(owner.query(`UPDATE document_lines SET discount_amount = 100 WHERE document_id = $1`, [id])).rejects.toThrow();
  });
  it('a discount cannot be entered on a document in another currency', async () => {
    await expect(save([line({ discountPct: '5' })], { currency: 'USD', fxRate: '3.75' })).rejects.toThrow();
  });
});

describe('Copies keep the discount', () => {
  it('a credit note made from a discounted invoice credits the same amount', async () => {
    const id = await save([line({ discountPct: '10' })], { discountAmount: '90.00' });
    await issue(id);
    const orig = await doc(id);
    const cn = await as(f.staff, (db) => S.createCredit(db, id));
    const c = await doc(cn);
    expect([c.netTotal, c.vatTotal, c.grossTotal]).toEqual([orig.netTotal, orig.vatTotal, orig.grossTotal]);
  });
  it('a quotation turned into an invoice keeps its discounts', async () => {
    const q = await save([line({ discountPct: '20' })], {}, 'quotation');
    await as(f.staff, (db) => S.setQuotationStatus(db, q, 'sent'));
    const inv = await as(f.staff, (db) => S.convertQuotation(db, q));
    expect((await doc(inv)).netTotal).toBe('1600.00');
  });
});

describe('ZATCA XML', () => {
  const base = {
    number: 'INV-0001', uuid: '3cf5ee18-ee25-44ea-a444-2c37ba7f28be', type: 'invoice' as const, issueDate: '2026-11-03', issueTime: '14:40:40', supplyDate: '2026-11-03',
    currency: 'SAR', seller: { name: 'Seller', vatNumber: '399999999900003', country: 'SA' }, buyer: null, paymentMeans: '10',
    netTotal: '1800.00', vatTotal: '270.00', grossTotal: '2070.00',
    exemption: { zero: { code: 'VATEX-SA-32', text: 'x' }, exempt: { code: 'VATEX-SA-29', text: 'x' }, out_of_scope: { code: 'VATEX-SA-OOS', text: 'x' } },
  };
  const line = { no: 1, description: 'Steel', quantity: '2.000', unitPrice: '1000.00', net: '1800.00', vat: '270.00', vatCode: 'standard', vatRate: '15.00' };
  const xml = (l: object) => X.invoiceXml({ ...base, lines: [l] } as never, { icv: 1, pih: X.FIRST_PIH });
  it('a discounted line carries an AllowanceCharge before its tax total, and the net is the discounted one', () => {
    const x = xml({ ...line, discount: '200.00' });
    expect(x).toContain('<cac:AllowanceCharge><cbc:ChargeIndicator>false</cbc:ChargeIndicator>');
    expect(x).toMatch(/<cbc:Amount currencyID="SAR">200\.00<\/cbc:Amount>/);
    expect(x.indexOf('<cac:AllowanceCharge>')).toBeLessThan(x.indexOf('<cac:InvoiceLine>') + x.slice(x.indexOf('<cac:InvoiceLine>')).indexOf('<cac:TaxTotal>'));
    expect(x).toContain('>1800.00<');
  });
  it('a line with no discount produces exactly the XML it always did', () => {
    expect(xml(line)).not.toContain('AllowanceCharge');
    expect(xml({ ...line, discount: '0.00' })).toBe(xml(line));
  });
});
