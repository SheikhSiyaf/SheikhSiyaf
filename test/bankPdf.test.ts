// Reading a bank statement PDF with no AI (src/bank/pdfStatement.ts): the table is rebuilt from where the text sits on the page, then it goes through
// the ordinary statement reading (src/bank/statement.ts). The PDFs here are made by the tests, in the shapes online-banking statements come in: right- or
// left-aligned amounts, debit and credit apart or one signed amount, a header wrapped over two lines, a description on two lines, several pages with the header
// repeated. They are NOT real bank files: how a real Al Rajhi, SNB or SAB statement reads has to be tried on real statements.
import { describe, it, expect } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { readPdfStatementRows, PdfStatementError, MAX_PDF_BYTES, MAX_PDF_PAGES, type PdfJsLike } from '../src/bank/pdfStatement.js';
import { detectLayout, readStatement, findAccountInFile } from '../src/bank/statement.js';
import { PdfDoc } from '../src/pdf/engine.js';

const pdfjs = (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as PdfJsLike;

interface Col { header: string; header2?: string; x: number; align: 'left' | 'right' }
interface Spec { top?: string[]; cols: Col[]; rows: string[][]; perPage?: number; repeatHeader?: boolean; footer?: boolean; after?: string[] }
const SIZE = 9;
async function makePdf(o: Spec): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  let page = doc.addPage([595, 842]);
  let y = 60, n = 1;
  const draw = (s: string, c: Col, yy: number) => page.drawText(s, { x: c.align === 'right' ? c.x - font.widthOfTextAtSize(s, SIZE) : c.x, y: 842 - yy, size: SIZE, font });
  const header = () => {
    for (const c of o.cols) { draw(c.header, c, y); if (c.header2) draw(c.header2, c, y + 11); }
    y += o.cols.some((c) => c.header2) ? 32 : 20;
  };
  const foot = () => { if (o.footer) page.drawText(`Page ${n}`, { x: 280, y: 30, size: 8, font }); };
  for (const t of o.top ?? []) { page.drawText(t, { x: 40, y: 842 - y, size: 10, font }); y += 14; }
  if (o.top) y += 12;
  header();
  let onPage = 0;
  for (const row of o.rows) {
    if (o.perPage && onPage === o.perPage) {
      foot(); page = doc.addPage([595, 842]); n++; y = 60; onPage = 0;
      if (o.repeatHeader !== false) header();
    }
    const lines = Math.max(...row.map((c) => c.split('\n').length));
    row.forEach((cell, i) => cell.split('\n').forEach((s, k) => { if (s) draw(s, o.cols[i]!, y + k * 11); }));
    y += lines * 11 + 8; onPage++;
  }
  for (const t of o.after ?? []) { y += 45; page.drawText(t, { x: 40, y: 842 - y, size: 8, font }); }
  foot();
  return doc.save();
}

const std = (over: Partial<Spec> = {}): Spec => ({
  top: ['Account Statement', 'Test Trading Co', 'IBAN SA0380000000608010167519', 'Period 01/12/2026 to 31/12/2026'],
  cols: [
    { header: 'Date', x: 40, align: 'left' }, { header: 'Description', x: 110, align: 'left' },
    { header: 'Debit', x: 380, align: 'right' }, { header: 'Credit', x: 455, align: 'right' }, { header: 'Balance', x: 545, align: 'right' },
  ],
  rows: [
    ['', 'Opening balance', '', '', '10,000.00'],
    ['05/12/2026', 'Transfer Al Noor Trading INV-0042', '', '11,500.00', '21,500.00'],
    ['06/12/2026', 'STC monthly bill', '345.00', '', '21,155.00'],
    ['08/12/2026', 'Office rent December', '10,000.00', '', '11,155.00'],
    ['09/12/2026', 'Mobile top-up', '50.00', '', '11,105.00'],
  ],
  ...over,
});
const read = async (bytes: Uint8Array) => {
  const rows = await readPdfStatementRows(pdfjs, bytes);
  const layout = detectLayout(rows);
  return { rows, layout, ...(layout ? readStatement(rows, layout) : { lines: [], leftOut: -1 }) };
};
const brief = (r: { lines: { date: string; description: string; amount: string; balance: string | null }[] }) => r.lines.map((l) => [l.date, l.description, l.amount, l.balance]);

const FOUR = [
  ['2026-12-05', 'Transfer Al Noor Trading INV-0042', '11500.00', '21500.00'],
  ['2026-12-06', 'STC monthly bill', '-345.00', '21155.00'],
  ['2026-12-08', 'Office rent December', '-10000.00', '11155.00'],
  ['2026-12-09', 'Mobile top-up', '-50.00', '11105.00'],
];

describe('A statement with debit, credit and balance columns', () => {
  it('reads every transaction with its date, description, signed amount and balance, and leaves out the opening balance line', async () => {
    const r = await read(await makePdf(std()));
    expect(brief(r)).toEqual(FOUR);
    expect(r.leftOut).toBe(1);                      // the opening balance line has no date
  });

  it('finds the bank account from the IBAN printed above the table', async () => {
    const r = await read(await makePdf(std()));
    expect(findAccountInFile(r.rows, [{ id: 'a', iban: 'SA0380000000608010167519', accountNumber: null }, { id: 'b', iban: 'SA0310000000000000000001', accountNumber: null }])).toBe('a');
  });

  it('reads amounts that are left-aligned under their headers the same way', async () => {
    const r = await read(await makePdf(std({ cols: [
      { header: 'Date', x: 40, align: 'left' }, { header: 'Description', x: 110, align: 'left' },
      { header: 'Debit', x: 330, align: 'left' }, { header: 'Credit', x: 400, align: 'left' }, { header: 'Balance', x: 480, align: 'left' }] })));
    expect(brief(r)).toEqual(FOUR);
  });

  it('reads a credit column that comes before the debit column', async () => {
    const r = await read(await makePdf(std({
      cols: [{ header: 'Date', x: 40, align: 'left' }, { header: 'Description', x: 110, align: 'left' },
        { header: 'Credit', x: 380, align: 'right' }, { header: 'Debit', x: 455, align: 'right' }, { header: 'Balance', x: 545, align: 'right' }],
      rows: [['05/12/2026', 'Transfer in', '11,500.00', '', '21,500.00'], ['06/12/2026', 'Bill out', '', '345.00', '21,155.00']] })));
    expect(brief(r)).toEqual([['2026-12-05', 'Transfer in', '11500.00', '21500.00'], ['2026-12-06', 'Bill out', '-345.00', '21155.00']]);
  });

  it('reads a header that is wrapped over two lines', async () => {
    const r = await read(await makePdf(std({ cols: [
      { header: 'Transaction', header2: 'Date', x: 40, align: 'left' }, { header: 'Description', x: 110, align: 'left' },
      { header: 'Debit', header2: 'Amount', x: 380, align: 'right' }, { header: 'Credit', header2: 'Amount', x: 455, align: 'right' },
      { header: 'Running', header2: 'Balance', x: 545, align: 'right' }] })));
    expect(brief(r)).toEqual(FOUR);
  });
});

describe('A statement with one signed amount column', () => {
  it('reads CR and DR after the amount, and day-first dates written with a month name', async () => {
    const r = await read(await makePdf(std({
      cols: [{ header: 'Date', x: 40, align: 'left' }, { header: 'Narration', x: 130, align: 'left' }, { header: 'Amount', x: 420, align: 'right' }, { header: 'Balance', x: 545, align: 'right' }],
      rows: [['05 Dec 2026', 'Customer transfer', '11,500.00 CR', '21,500.00'], ['06 Dec 2026', 'Supplier payment', '345.00 DR', '21,155.00']] })));
    expect(brief(r)).toEqual([['2026-12-05', 'Customer transfer', '11500.00', '21500.00'], ['2026-12-06', 'Supplier payment', '-345.00', '21155.00']]);
  });
});

describe('Longer statements', () => {
  it('joins a description that runs onto a second line, and does not join text far below the last line', async () => {
    const r = await read(await makePdf(std({
      rows: [['05/12/2026', 'Salary transfer\nMarch payroll batch', '9,000.00', '', '1,000.00'], ['06/12/2026', 'Bill', '100.00', '', '900.00']],
      after: ['This statement is computer generated'] })));
    expect(brief(r)).toEqual([['2026-12-05', 'Salary transfer March payroll batch', '-9000.00', '1000.00'], ['2026-12-06', 'Bill', '-100.00', '900.00']]);
  });

  it('reads several pages with the header repeated, once each, with the page footers left out', async () => {
    const rows = Array.from({ length: 9 }, (_, i) => [`${String(i + 1).padStart(2, '0')}/12/2026`, `Payment number ${i + 1}`, `${(i + 1) * 10}.00`, '', `${1000 - (i + 1) * 10}.00`]);
    const r = await read(await makePdf(std({ rows, perPage: 4, footer: true })));
    expect(r.lines).toHaveLength(9);
    expect(r.lines.map((l) => l.description)).toEqual(rows.map((x) => x[1]));
    expect(r.lines[8]).toMatchObject({ date: '2026-12-09', amount: '-90.00', balance: '910.00' });
    expect(r.rows.filter((x) => x.some((c) => c === 'Balance')).length).toBe(1);
  });

  it('reads a later page that does not repeat the header, using the first page\'s columns', async () => {
    const rows = Array.from({ length: 6 }, (_, i) => [`0${i + 1}/12/2026`, `Item ${i + 1}`, '', `${i + 1}.50`, `${100 + i}.50`]);
    const r = await read(await makePdf(std({ rows, perPage: 3, repeatHeader: false })));
    expect(r.lines).toHaveLength(6);
    expect(r.lines[5]).toMatchObject({ description: 'Item 6', amount: '6.50' });
  });

  it('keeps an amount that is part of a description in the description', async () => {
    const r = await read(await makePdf(std({ rows: [['05/12/2026', 'Card fee 5.00 SAR charged for December', '5.00', '', '995.00']] })));
    expect(brief(r)).toEqual([['2026-12-05', 'Card fee 5.00 SAR charged for December', '-5.00', '995.00']]);
  });

  it('reads a long statement (1,500 lines over many pages) in a few seconds', async () => {
    const rows = Array.from({ length: 1500 }, (_, i) => [`${String((i % 28) + 1).padStart(2, '0')}/12/2026`, `Payment ${i + 1}`, `${(i + 1).toFixed(2)}`, '', `${(100000 - i).toFixed(2)}`]);
    const bytes = await makePdf(std({ rows, perPage: 30, footer: true }));
    const t0 = Date.now();
    const r = await read(bytes);
    expect(r.lines).toHaveLength(1500);
    expect(r.lines[1499]).toMatchObject({ description: 'Payment 1500', amount: '-1500.00' });
    expect(Date.now() - t0).toBeLessThan(8000);
  });

  it('does not turn a totals line into a transaction', async () => {
    const r = await read(await makePdf(std({ rows: [...std().rows, ['', 'Total', '10,395.00', '11,500.00', '']] })));
    expect(brief(r)).toEqual(FOUR);
  });
});

describe('Files it cannot read, and how it says so', () => {
  const code = async (p: Promise<unknown>) => (await p.then(() => null, (e) => e)) as PdfStatementError;

  it('refuses a PDF with no text in it (a scan or a picture)', async () => {
    const doc = await PDFDocument.create(); doc.addPage([595, 842]);
    const e = await code(readPdfStatementRows(pdfjs, await doc.save()));
    expect(e).toBeInstanceOf(PdfStatementError);
    expect(e.code).toBe('noText');
  });

  it('refuses a PDF that has text but no statement table (a letter)', async () => {
    const doc = await PDFDocument.create(); const f = await doc.embedFont(StandardFonts.Helvetica);
    const p = doc.addPage([595, 842]);
    ['Dear customer,', 'Your card has been renewed.', 'Regards, the bank'].forEach((t, i) => p.drawText(t, { x: 40, y: 780 - i * 16, size: 10, font: f }));
    expect((await code(readPdfStatementRows(pdfjs, await doc.save()))).code).toBe('noTable');
  });

  it('refuses a file that is too big, and one with too many pages, before reading it', async () => {
    expect((await code(readPdfStatementRows(pdfjs, new Uint8Array(MAX_PDF_BYTES + 1)))).code).toBe('tooBig');
    const doc = await PDFDocument.create(); const f = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 0; i < MAX_PDF_PAGES + 1; i++) doc.addPage([200, 200]).drawText('x', { x: 10, y: 100, size: 8, font: f });
    expect((await code(readPdfStatementRows(pdfjs, await doc.save()))).code).toBe('tooBig');
  });

  it('says a file that is not a PDF cannot be read, and a password-protected one needs its password', async () => {
    expect((await code(readPdfStatementRows(pdfjs, new TextEncoder().encode('this is not a pdf')))).code).toBe('unreadable');
    const locked = { Util: pdfjs.Util, getDocument: () => ({ promise: Promise.reject(Object.assign(new Error('No password given'), { name: 'PasswordException' })) }) } as unknown as PdfJsLike;
    expect((await code(readPdfStatementRows(locked, new Uint8Array(10)))).code).toBe('password');
  });
});

describe('An Arabic statement', () => {
  it('reads Arabic headers and descriptions, with the date column on the right', async () => {
    const doc = await PdfDoc.create({ title: 'كشف حساب', lang: 'ar' });
    await doc.preload();
    const put = (s: string, x: number, w: number, y: number, o: { dir?: 'ltr' | 'rtl'; align?: 'start' | 'end' } = {}) =>
      doc.line(s, { x, y, w, size: 9, dir: o.dir ?? 'rtl', align: o.align ?? 'start' });
    const row = (y: number, date: string, desc: string, debit: string, credit: string, bal: string) => {
      put(date, 470, 85, y, { dir: 'ltr', align: 'start' }); put(desc, 250, 210, y);
      if (debit) put(debit, 170, 70, y, { dir: 'ltr', align: 'end' }); if (credit) put(credit, 95, 70, y, { dir: 'ltr', align: 'end' });
      put(bal, 30, 65, y, { dir: 'ltr', align: 'end' });
    };
    put('كشف حساب', 400, 155, 60); put('IBAN SA0380000000608010167519', 300, 255, 78, { dir: 'ltr', align: 'end' });
    row(110, 'التاريخ', 'البيان', 'مدين', 'دائن', 'الرصيد');
    row(130, '05/12/2026', 'تحويل من شركة النور', '', '11,500.00', '21,500.00');
    row(150, '06/12/2026', 'فاتورة الاتصالات', '345.00', '', '21,155.00');
    const r = await read(await doc.pdf.save());
    expect(r.layout).not.toBeNull();
    expect(r.lines.map((l) => [l.date, l.amount, l.balance])).toEqual([['2026-12-05', '11500.00', '21500.00'], ['2026-12-06', '-345.00', '21155.00']]);
    expect(r.lines.every((l) => /[\u0600-\u06FF]/.test(l.description))).toBe(true);   // Arabic comes through; letters can come out in a different order (see the note above)
  });
});
