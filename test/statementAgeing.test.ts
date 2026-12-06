// Statement of account: the ageing can be shown three ways (standard, 1-60 together, and long-term to 365+ days).
import { describe, it, expect, beforeAll } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as T from '../src/books/toolsService.js';
import { statementPdf } from '../src/books/documentPdf.js';

let f: Fixture, supplier: string;
const staff = <T>(fn: (db: Parameters<Parameters<typeof as>[1]>[0]) => Promise<T>) => as(f.staff, fn);

beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability']]) {
    if (!(await owner.query('SELECT 1 FROM accounts WHERE company_id = $1 AND code = $2', [f.a.id, code])).rows[0]) await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4)', [f.a.id, code, name, type]);
  }
  supplier = await staff((db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Old Supplier' }));
  await staff(async (db) => {
    const id = await S.saveDraft(db, f.a.id, { type: 'bill', contactId: supplier, issueDate: '2026-05-01', dueDate: '2026-05-15', lines: [{ description: 'Steel', quantity: '1', unitPrice: '1000.00', accountId: f.a.rent, vatCode: 'standard' }] });
    await S.issueDocument(db, id);
  });
});

const at = (to: string, view?: string) => staff((db) => T.statement(db, f.a.id, supplier, '2026-01-01', to, view));

describe('statement ageing views', () => {
  it('standard is the usual five columns', async () => {
    const s = await at('2026-06-30');
    expect(s.agingKeys).toEqual(['current', '1-30', '31-60', '61-90', '90+']);
    expect(s.aging['31-60']).toBe('1150.00');
  });
  it('an unknown view is the standard one', async () => {
    expect((await at('2026-06-30', 'nonsense')).agingKeys).toEqual(['current', '1-30', '31-60', '61-90', '90+']);
  });
  it('the 1-60 view puts 1-30 and 31-60 together', async () => {
    const s = await at('2026-06-30', 'wide');
    expect(s.agingKeys).toEqual(['current', '1-60', '61-90', '90+']);
    expect(s.aging['1-60']).toBe('1150.00');
  });
  it('the long-term view splits what is over 90 days up to 365 and beyond', async () => {
    expect((await at('2026-12-15', 'long')).aging['181-365']).toBe('1150.00');     // 214 days late
    const old = await at('2027-06-30', 'long');                                     // 411 days late
    expect(old.agingKeys).toEqual(['current', '1-30', '31-60', '61-90', '91-180', '181-365', '365+']);
    expect(old.aging['365+']).toBe('1150.00'); expect(old.aging['91-180']).toBe('0.00');
    expect((await at('2026-08-20', 'long'))['aging']['91-180']).toBe('1150.00');   // 97 days late
  });
  it('every view adds up to the same total', async () => {
    for (const v of ['standard', 'wide', 'long']) {
      const s = await at('2027-06-30', v);
      expect(Object.values(s.aging).reduce((t, x) => t + Number(x), 0)).toBeCloseTo(1150, 2);
    }
  });
  it('the PDF carries the chosen view', async () => {
    const bytes = (await staff((db) => statementPdf(db, f.a.id, supplier, '2026-01-01', '2027-06-30', 'long'))).bytes;
    expect((await PDFDocument.load(bytes)).getPageCount()).toBeGreaterThan(0);
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, isEvalSupported: false }).promise;
    const text = (await (await doc.getPage(1)).getTextContent()).items.map((i: any) => i.str).join(' ');
    expect(text).toContain('Over 365 days'); expect(text).toContain('181–365 days');
  });
});
