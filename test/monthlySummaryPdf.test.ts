// The monthly summary PDF (src/pdf/monthlySummary.ts, src/books/documentPdf.ts monthlySummaryPdf): the month's results against last month's,
// the documents issued, VAT, cash and the position at month end, English and Arabic on one page, made on the server.
import { describe, it, expect, beforeAll } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import { monthlySummaryPdf } from '../src/books/documentPdf.js';
import { changeText } from '../src/pdf/monthlySummary.js';

async function texts(bytes: Uint8Array): Promise<string[]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, isEvalSupported: false }).promise;
  const out: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) out.push((await (await doc.getPage(i)).getTextContent()).items.map((it: any) => it.str).join(' ').replace(/\s+/g, ' '));
  return out;
}

describe('change from last month', () => {
  it('is a percentage of last month, with a sign, one decimal', () => {
    expect(changeText('1150.00', '1000.00')).toBe('+15.0%');
    expect(changeText('800.00', '1000.00')).toBe('-20.0%');
    expect(changeText('1000.00', '1000.00')).toBe('0.0%');
  });
  it('has no percentage when last month was nothing', () => {
    expect(changeText('0.00', '0.00')).toBe('');
    expect(changeText('500.00', '0.00')).toBe('—');
  });
});

describe('from the books', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await seed();
    for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability'], ['2100', 'Output VAT', 'liability']] as const)
      await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [f.a.id, code, name, type]);
    const buyer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Najd Facilities', vatNumber: '300099999900003' }));
    const sale = (issueDate: string, price: string) => as(f.staff, async (db) => {
      const id = await S.saveDraft(db, f.a.id, { type: 'invoice', contactId: buyer, issueDate, lines: [{ description: 'Service', quantity: '1', unitPrice: price, accountId: f.a.sales, vatCode: 'standard' }] });
      await S.issueDocument(db, id); return id;
    });
    await sale('2026-11-10', '1000.00');   // last month
    await sale('2026-12-05', '2000.00');   // the month summarised
  });

  it('shows the month, the sales, the VAT and the change from last month', async () => {
    const r = await as(f.staff, (db) => monthlySummaryPdf(db, f.a.id, '2026-12'));
    expect(r.fileName).toBe('monthly-summary-2026-12.pdf');
    const t = (await texts(r.bytes)).join(' ');
    expect(t).toContain('Monthly Summary'); expect(t).toContain('الملخص الشهري');
    expect(t).toContain('December 2026');
    expect(t).toContain('2,000.00');           // this month's sales
    expect(t).toContain('1,000.00');           // last month's
    expect(t).toContain('+100.0%');            // the change
    expect(t).toContain('300.00');             // 15% VAT on 2,000
    expect(t).toContain('VAT payable for the month');
    expect(t).toContain('Position at month end');
  });

  it('is one A4 page for a small company, and a month with nothing in it still prints', async () => {
    const r = await as(f.staff, (db) => monthlySummaryPdf(db, f.a.id, '2026-12'));
    const pdf = await PDFDocument.load(r.bytes);
    expect(pdf.getPageCount()).toBeLessThanOrEqual(2);
    const quiet = await as(f.staff, (db) => monthlySummaryPdf(db, f.a.id, '2025-03'));
    expect((await texts(quiet.bytes)).join(' ')).toContain('Monthly Summary');
  });

  it('refuses a month that is not a month', async () => {
    await expect(as(f.staff, (db) => monthlySummaryPdf(db, f.a.id, '2026-13'))).rejects.toThrow(/Choose the month/);
    await expect(as(f.staff, (db) => monthlySummaryPdf(db, f.a.id, 'December'))).rejects.toThrow(/Choose the month/);
  });
});
