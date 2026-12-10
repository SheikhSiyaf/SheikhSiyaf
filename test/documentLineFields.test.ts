// An Arabic description and a unit on each document line (db/migrations/0128): stored per line, shown again, carried to credit notes and
// copies, printed on the PDF (Arabic under the English text, Unit column only when a line has one) and never in the ZATCA XML.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import { taxDocumentPdf } from '../src/books/documentPdf.js';

async function texts(bytes: Uint8Array): Promise<string> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, isEvalSupported: false }).promise;
  const out: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) out.push((await (await doc.getPage(i)).getTextContent()).items.map((it: any) => it.str).join(' ').replace(/\s+/g, ' '));
  return out.join(' ');
}
let f: Fixture, customer: string;
beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability'], ['2100', 'Output VAT', 'liability']])
    await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [f.a.id, code, name, type]);
  customer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Najd Facilities', nameAr: 'نجد للمرافق', vatNumber: '300099999900003' }));
});
const ln = (over: Record<string, unknown> = {}) => ({ description: 'Steel beams', descriptionAr: 'عوارض فولاذية', unit: 'ton', quantity: '2', unitPrice: '1000.00', accountId: f.a.sales, vatCode: 'standard' as const, ...over });
const save = (lines: any[], type: 'invoice' | 'quotation' = 'invoice') => as(f.staff, (db) => S.saveDraft(db, f.a.id, { type, contactId: customer, issueDate: '2026-11-03', lines }));
const doc = (id: string) => as(f.partner, (db) => S.getDocument(db, id));

describe('stored per line', () => {
  it('the Arabic description and the unit are saved and read back; a blank unit is stored as nothing and a blank Arabic text gets a suggestion', async () => {
    const id = await save([ln(), ln({ descriptionAr: '  ', unit: '', description: 'Delivery' })]);
    const d = await doc(id);
    expect([d.lines[0].descriptionAr, d.lines[0].unit]).toEqual(['عوارض فولاذية', 'ton']);
    expect(d.lines[1].unit).toBeNull();                       // a blank unit is stored as nothing
    expect(d.lines[1].descriptionAr).toMatch(/[\u0600-\u06FF]/);   // a blank Arabic description gets the offline suggestion, which stays editable
  });
  it('a long unit or Arabic text is refused', async () => {
    await expect(save([ln({ unit: 'x'.repeat(21) })])).rejects.toThrow();
    await expect(save([ln({ descriptionAr: 'ع'.repeat(501) })])).rejects.toThrow();
  });
  it('a credit note copies them from the invoice', async () => {
    const id = await save([ln()]);
    await as(f.staff, (db) => S.issueDocument(db, id));
    const cn = await as(f.staff, (db) => S.createCredit(db, id));
    const d = await doc(cn);
    expect([d.lines[0].descriptionAr, d.lines[0].unit]).toEqual(['عوارض فولاذية', 'ton']);
  });
});

describe('on the PDF', () => {
  it('prints the Arabic line under the English one and a Unit column when a line has a unit', async () => {
    const id = await save([ln()]);
    await as(f.staff, (db) => S.issueDocument(db, id));
    const t = await texts((await as(f.partner, (db) => taxDocumentPdf(db, id))).bytes);
    expect(t).toContain('Steel beams');
    expect(t).toMatch(/ton/);
    expect(t).toMatch(/Unit (?!price)/);
    expect(t).toMatch(/عوارض/);
  });
  it('has no Unit column when no line has a unit', async () => {
    const id = await save([ln({ unit: null, descriptionAr: null })]);
    await as(f.staff, (db) => S.issueDocument(db, id));
    const t = await texts((await as(f.partner, (db) => taxDocumentPdf(db, id))).bytes);
    expect(t).not.toMatch(/Unit (?!price)/);
  });
});
