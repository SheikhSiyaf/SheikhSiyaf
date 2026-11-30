// The PDF layout engine (src/pdf/engine.ts): Arabic and English text, mixed numbers, wrapping, table pagination, page labels, embedded fonts.
import { describe, it, expect } from 'vitest';
import { PDFDocument, decodePDFRawStream } from 'pdf-lib';
import { PdfDoc, visualRuns, pageLabel } from '../src/pdf/engine.js';

async function pageTexts(bytes: Uint8Array): Promise<string[]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, isEvalSupported: false }).promise;
  const out: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const tc = await (await doc.getPage(i)).getTextContent();
    out.push(tc.items.map((it: any) => it.str).join(' ').replace(/\s+/g, ' ').trim());
  }
  return out;
}
const mk = async (lang: 'en' | 'ar' = 'en') => { const d = await PdfDoc.create({ title: 'Test', lang }); await d.preload(); return d; };

describe('runs', () => {
  it('draws Arabic in the Arabic font and numbers and Latin in Inter', () => {
    const runs = visualRuns('فاتورة 1,234.50 INV-1', 'rtl');
    expect(runs.some((r) => r.script === 'arabic' && r.text.includes('فاتورة'))).toBe(true);
    expect(runs.some((r) => r.script === 'latin' && r.text.includes('1,234.50'))).toBe(true);
    expect(runs.some((r) => r.script === 'latin' && r.text.includes('INV-1'))).toBe(true);
  });
  it('puts an English reference at the left of an Arabic sentence read from the right', () => {
    const runs = visualRuns('رقم INV-7', 'rtl');
    expect(runs[0]!.text).toBe('INV-7');   // visual order, left to right: the number is on the left
  });
  it('an English line is a single run in order', () => { expect(visualRuns('Tax invoice', 'ltr').map((r) => r.text).join('')).toBe('Tax invoice'); });
});

describe('text', () => {
  it('wraps to the box width and never draws past it', async () => {
    const d = await mk();
    const lines = d.wrap('Professional services for the month of November including consulting and review', 150, 10);
    expect(lines.length).toBeGreaterThan(2);
    for (const l of lines) expect(d.measure(l, 10)).toBeLessThanOrEqual(150.01);
    expect(lines.join(' ')).toBe('Professional services for the month of November including consulting and review');
  });
  it('cuts one very long word instead of overflowing', async () => {
    const d = await mk();
    const iban = 'SA0380000000608010167519SA0380000000608010167519';
    const lines = d.wrap(iban, 100, 10);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.join('')).toBe(iban);
  });
  it('tags every Arabic run with its real text (/ActualText) so copy and search give Arabic, not shaped glyphs', async () => {
    const d = await mk('ar');
    d.text('فاتورة ضريبية رقم 1,234.50', { x: 40, y: 40, w: 400, size: 14, dir: 'rtl' });
    d.text('Tax invoice', { x: 40, y: 80, w: 400, size: 14 });
    const bytes = await d.save();
    // the tagged text, read back from the page's content stream
    const re = await PDFDocument.load(bytes);
    const node = re.getPages()[0]!.node;
    const refs = node.Contents() as any;
    const streams = (refs.asArray ? refs.asArray() : [refs]).map((r: any) => re.context.lookup(r));
    const content = streams.map((st: any) => Buffer.from(decodePDFRawStream(st).decode()).toString('latin1')).join('\n');
    const utf16 = (t: string) => 'FEFF' + [...t].map((c) => c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')).join('');
    expect(content).toContain(utf16('فاتورة ضريبية رقم '));
    expect(content).toContain('/ActualText');
    // numbers and English come out as plain text in any extractor
    const texts = await pageTexts(bytes);
    expect(texts[0]).toContain('1,234.50');
    expect(texts[0]).toContain('Tax invoice');
  });
  it('embeds only the fonts it uses, as subsets', async () => {
    const d = await mk();
    d.text('Hello', { x: 40, y: 40, w: 200, size: 12 });
    const bytes = await d.save();
    expect(bytes.length).toBeLessThan(200_000);
  });
});

describe('pages', () => {
  it('flows a long table over pages, repeats the header, never splits a row', async () => {
    const d = await mk();
    d.onNewPage = (doc) => { doc.y = doc.margin.top + 20; };
    d.y = 60;
    const rows = Array.from({ length: 80 }, (_, i) => [String(i + 1), `Item number ${i + 1} with a description that is long enough to wrap onto a second line for some of the rows`, '1,000.00']);
    d.table({ x: 40, w: 515, dir: 'ltr', cols: [{ frac: 1, head: 'No' }, { frac: 6, head: 'Description' }, { frac: 2, head: 'Amount', align: 'end' }], rows });
    expect(d.pageCount).toBeGreaterThan(1);
    const texts = await pageTexts(await d.save());
    for (const t of texts) expect(t).toContain('Description');          // header repeated
    const all = texts.join(' ');
    for (let i = 1; i <= 80; i++) expect(all).toContain(`Item number ${i} with`);   // nothing lost
    // a row is on one page only: each description appears exactly once
    for (let i = 1; i <= 80; i++) expect(all.split(`Item number ${i} with`).length - 1).toBe(1);
  });
  it('page labels in both languages', () => {
    expect(pageLabel('en', 2, 3)).toBe('Page 2 of 3');
    expect(pageLabel('ar', 2, 3)).toBe('صفحة 2 من 3');
  });
  it('writes the page count on every page after the total is known', async () => {
    const d = await mk();
    d.newPage(); d.newPage();
    d.eachPage((p, i, n) => d.line(pageLabel('en', i + 1, n), { x: 40, y: 800, w: 515, size: 8, align: 'center' }, p));
    const texts = await pageTexts(await d.save());
    expect(texts).toHaveLength(3);
    texts.forEach((t, i) => expect(t).toContain(`Page ${i + 1} of 3`));
  });
  it('sets the document language and title', async () => {
    const d = await mk('ar');
    const re = await PDFDocument.load(await d.save());
    expect(re.getTitle()).toBe('Test');
    expect(re.catalog.get((await import('pdf-lib')).PDFName.of('Lang'))?.toString()).toContain('ar');
  });
});
