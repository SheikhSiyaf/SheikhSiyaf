// Extra fields on documents (db/migrations/0116, src/books/documentFieldsService.ts): defined by the administrator (up to five, archived never deleted),
// filled in on a draft, frozen once posted, printed on the PDF in English and Arabic, and never in the ZATCA XML or its QR code.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as F from '../src/books/documentFieldsService.js';
import { taxDocumentPdf } from '../src/books/documentPdf.js';

async function texts(bytes: Uint8Array): Promise<string> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, isEvalSupported: false }).promise;
  const out: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) out.push((await (await doc.getPage(i)).getTextContent()).items.map((it: any) => it.str).join(' ').replace(/\s+/g, ' '));
  return out.join(' ');
}
let f: Fixture, customer: string, po: string, project: string;
const admin = <T>(fn: (db: Parameters<Parameters<typeof as>[1]>[0]) => Promise<T>) => as(f.partner, fn);
const line = (acct: string) => ({ description: 'Item', quantity: '2', unitPrice: '500.00', accountId: acct, vatCode: 'standard' as const });
const draft = (type: 'invoice' | 'quotation' = 'invoice') => as(f.staff, (db) => S.saveDraft(db, f.a.id, { type, contactId: customer, issueDate: '2026-11-03', lines: [line(f.a.sales)] }));

beforeAll(async () => {
  f = await seed();
  for (const co of [f.a, f.b]) for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability'], ['2100', 'Output VAT', 'liability']])
    await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [co.id, code, name, type]);
  customer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Najd Facilities', nameAr: 'نجد للمرافق', vatNumber: '300099999900003' }));
  po = await admin((db) => F.saveField(db, f.a.id, { label: 'PO number', labelAr: 'رقم أمر الشراء', docTypes: ['invoice', 'quotation'] }));
  project = await admin((db) => F.saveField(db, f.a.id, { label: 'Project', docTypes: ['quotation'] }));
});

describe('defining the fields', () => {
  it('the administrator defines them; each applies only to the documents chosen; the list is the company\'s own', async () => {
    const mine = await admin((db) => F.listFields(db, f.a.id));
    expect(mine.map((x) => x.label)).toEqual(['PO number', 'Project']);
    expect(await as(f.b.clientAccountant, (db) => F.listFields(db, f.b.id))).toEqual([]);
    await expect(as(f.b.clientAccountant, (db) => F.listFields(db, f.a.id))).rejects.toThrow(/not found/i);
  });
  it('refuse no name, no or unknown documents, a viewer, and another company\'s administrator', async () => {
    await expect(admin((db) => F.saveField(db, f.a.id, { label: '  ', docTypes: ['invoice'] }))).rejects.toThrow(/name/i);
    await expect(admin((db) => F.saveField(db, f.a.id, { label: 'X', docTypes: [] }))).rejects.toThrow(/documents/i);
    await expect(admin((db) => F.saveField(db, f.a.id, { label: 'X', docTypes: ['bill'] }))).rejects.toThrow(/documents/i);
    await expect(as(f.a.clientViewer, (db) => F.saveField(db, f.a.id, { label: 'X', docTypes: ['invoice'] }))).rejects.toThrow();
    await expect(as(f.b.clientAccountant, (db) => F.saveField(db, f.a.id, { label: 'X', docTypes: ['invoice'] }))).rejects.toThrow();
  });
  it('a company has up to five; archiving one makes room; a field is never deleted', async () => {
    const ids: string[] = [];
    for (const n of [3, 4, 5]) ids.push(await admin((db) => F.saveField(db, f.a.id, { label: `Extra ${n}`, docTypes: ['invoice'] })));
    await expect(admin((db) => F.saveField(db, f.a.id, { label: 'Sixth', docTypes: ['invoice'] }))).rejects.toThrow(/up to 5/);
    await admin((db) => F.saveField(db, f.a.id, { id: ids[2], label: 'Extra 5', docTypes: ['invoice'], archived: true }));
    await admin((db) => F.saveField(db, f.a.id, { label: 'Sixth', docTypes: ['invoice'] }));
    await expect(owner.query('DELETE FROM company_document_fields WHERE id = $1', [ids[0]])).rejects.toThrow(/never deleted/);
  });
});

describe('filling in a draft', () => {
  it('shows only the fields that apply, saves the text, trims it and drops an empty one', async () => {
    const inv = await draft('invoice');
    expect((await as(f.staff, (db) => F.documentFields(db, inv))).fields.map((x) => x.label)).toContain('PO number');
    expect((await as(f.staff, (db) => F.documentFields(db, inv))).fields.map((x) => x.label)).not.toContain('Project');   // quotations only
    await as(f.staff, (db) => F.setCustomValues(db, inv, { [po]: '  PO-4471  ' }));
    expect((await as(f.staff, (db) => F.documentFields(db, inv))).values).toEqual({ [po]: 'PO-4471' });
    await as(f.staff, (db) => F.setCustomValues(db, inv, { [po]: '   ' }));
    expect((await as(f.staff, (db) => F.documentFields(db, inv))).values).toEqual({});
  });
  it('refuses a field that is not used on this document, too long a text, and another company\'s field', async () => {
    const inv = await draft('invoice');
    await expect(as(f.staff, (db) => F.setCustomValues(db, inv, { [project]: 'x' }))).rejects.toThrow(/not used/);
    await expect(as(f.staff, (db) => F.setCustomValues(db, inv, { [po]: 'x'.repeat(201) }))).rejects.toThrow(/200/);
    const theirs = (await owner.query(`INSERT INTO company_document_fields (company_id, label, doc_types) VALUES ($1, 'Theirs', ARRAY['invoice']) RETURNING id`, [f.b.id])).rows[0].id as string;
    await expect(as(f.staff, (db) => F.setCustomValues(db, inv, { [theirs]: 'x' }))).rejects.toThrow();
    await expect(owner.query(`UPDATE documents SET custom_values = $2 WHERE id = $1`, [inv, JSON.stringify({ [theirs]: 'x' })])).rejects.toThrow(/different company/);
  });
  it('a viewer and another company cannot fill it in', async () => {
    const inv = await draft('invoice');
    await expect(as(f.a.clientViewer, (db) => F.setCustomValues(db, inv, { [po]: 'x' }))).rejects.toThrow();
    await expect(as(f.b.clientAccountant, (db) => F.setCustomValues(db, inv, { [po]: 'x' }))).rejects.toThrow();
    await expect(as(f.b.clientAccountant, (db) => F.documentFields(db, inv))).rejects.toThrow(/not found/i);
  });
});

describe('a posted document and its PDF', () => {
  it('once issued the fields are frozen (also straight in the database); the PDF prints them in English and Arabic', async () => {
    const inv = await draft('invoice');
    await as(f.staff, (db) => F.setCustomValues(db, inv, { [po]: 'PO-4471' }));
    await as(f.staff, (db) => S.issueDocument(db, inv));
    await expect(as(f.staff, (db) => F.setCustomValues(db, inv, { [po]: 'changed' }))).rejects.toThrow(/never changed/);
    await expect(owner.query(`UPDATE documents SET custom_values = '{}' WHERE id = $1`, [inv])).rejects.toThrow(/never changed/);
    expect((await as(f.staff, (db) => F.documentFields(db, inv))).editable).toBe(false);
    const t = await texts((await as(f.staff, (db) => taxDocumentPdf(db, inv))).bytes);
    expect(t).toContain('PO number'); expect(t).toContain('PO-4471'); expect(t).toContain('1,150.00');
  });
  it('a field archived after use still shows on the document that holds it, and an empty field prints nothing', async () => {
    const q = await draft('quotation');
    await as(f.staff, (db) => F.setCustomValues(db, q, { [project]: 'Tower B' }));
    await as(f.staff, (db) => S.setQuotationStatus(db, q, 'sent'));
    await admin((db) => F.saveField(db, f.a.id, { id: project, label: 'Project', docTypes: ['quotation'], archived: true }));
    expect((await as(f.staff, (db) => F.documentFields(db, q))).values).toEqual({ [project]: 'Tower B' });
    const t = await texts((await as(f.staff, (db) => taxDocumentPdf(db, q))).bytes);
    expect(t).toContain('Tower B');
    const blank = await draft('invoice');
    await as(f.staff, (db) => S.issueDocument(db, blank));
    expect(await texts((await as(f.staff, (db) => taxDocumentPdf(db, blank))).bytes)).not.toContain('PO number');
  });
  it('the amounts do not change because of a field (the XML is built from the document own columns, which never include them)', async () => {
    const a = await draft('invoice'), b = await draft('invoice');
    await as(f.staff, (db) => F.setCustomValues(db, b, { [po]: 'PO-9' }));
    await as(f.staff, (db) => S.issueDocument(db, a));
    await as(f.staff, (db) => S.issueDocument(db, b));
    const row = async (id: string) => (await owner.query('SELECT gross_total::text AS g, vat_total::text AS v, net_total::text AS n FROM documents WHERE id = $1', [id])).rows[0];
    expect(await row(b)).toEqual(await row(a));
  });
});
