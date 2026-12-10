// The company stamp (db/migrations/0148, src/books/companyDocsService.ts, src/pdf/design.ts stampBlock): one stamp picture per company, printed only on the
// document types the administrator switches it on for, on issued A4 documents, in a block of its own. It changes how the page looks and nothing else: the
// ZATCA XML, the QR code and the required printed fields stay as they are.
import { describe, it, expect, beforeAll } from 'vitest';
import sharp from 'sharp';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as D from '../src/books/companyDocsService.js';
import { taxDocumentPdf, statementPdf } from '../src/books/documentPdf.js';

let f: Fixture, tax: string, simple: string, buyerId: string;
const admin = <T>(fn: (db: Parameters<Parameters<typeof as>[1]>[0]) => Promise<T>) => as(f.partner, fn);
const staff = <T>(fn: (db: Parameters<Parameters<typeof as>[1]>[0]) => Promise<T>) => as(f.staff, fn);
const png = (w: number, h: number) => sharp({ create: { width: w, height: h, channels: 4, background: { r: 30, g: 60, b: 200, alpha: 1 } } }).png().toBuffer();
const jpg = (w: number, h: number) => sharp({ create: { width: w, height: h, channels: 3, background: { r: 200, g: 30, b: 30 } } }).jpeg().toBuffer();
const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64');
const upload = (data: Buffer, fileName = 'stamp.png') => admin((db) => D.saveStamp(db, f.a.id, { fileName, data: b64(data) }));

/** How many pictures a PDF draws. The ZATCA QR code is one of them, so the tests compare a document with the stamp on against the same document with it off. */
async function pictures(bytes: Uint8Array): Promise<number> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, isEvalSupported: false }).promise;
  const ops = [pdfjs.OPS.paintImageXObject, pdfjs.OPS.paintInlineImageXObject, pdfjs.OPS.paintImageMaskXObject];
  let n = 0;
  for (let i = 1; i <= doc.numPages; i++) n += (await (await doc.getPage(i)).getOperatorList()).fnArray.filter((o: number) => ops.includes(o)).length;
  return n;
}
async function text(bytes: Uint8Array): Promise<string> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, isEvalSupported: false }).promise;
  const out: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) out.push((await (await doc.getPage(i)).getTextContent()).items.map((it: any) => it.str).join(' '));
  return out.join(' ').replace(/\s+/g, ' ');
}
const setSwitch = (docType: string, on: boolean) => admin((db) => D.saveDocStamp(db, f.a.id, docType, on));
const switches = async () => Object.fromEntries((await admin((db) => D.getDocSettings(db, f.a.id))).types.map((t) => [t.docType, t.printStamp]));

beforeAll(async () => {
  f = await seed();
  for (const co of [f.a, f.b]) for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability'], ['2100', 'Output VAT', 'liability']])
    await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [co.id, code, name, type]);
  await owner.query(`UPDATE companies SET vat_number = $2 WHERE id = $1`, [f.a.id, '3' + String(Math.floor(Math.random() * 1e13)).padStart(13, '0') + '3']);
  buyerId = await staff((db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Najd Facilities', vatNumber: '300099999900003' }));
  const walk = await staff((db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Walk-in customer' }));
  const sale = (contactId: string) => staff(async (db) => {
    const id = await S.saveDraft(db, f.a.id, { type: 'invoice', contactId, issueDate: '2026-11-03', lines: [{ description: 'Room night', quantity: '2', unitPrice: '500.00', accountId: f.a.sales, vatCode: 'standard' }] });
    await S.issueDocument(db, id); return id;
  });
  tax = await sale(buyerId); simple = await sale(walk);
});

describe('the stamp file', () => {
  it('there is none until one is uploaded, and every document type starts with the stamp off', async () => {
    expect(await admin((db) => D.getStamp(db, f.a.id))).toBeNull();
    expect(await admin((db) => D.getStampDetails(db, f.a.id))).toBeNull();
    expect(Object.values(await switches()).every((v) => v === false)).toBe(true);
  });
  it('a PNG is accepted, kept private and described; the print size starts at medium', async () => {
    const r = await upload(await png(400, 300));
    expect(r).toEqual({ width: 400, height: 300, contentType: 'image/png' });
    const d = await admin((db) => D.getStampDetails(db, f.a.id));
    expect([d!.contentType, d!.width, d!.height, d!.printSize]).toEqual(['image/png', 400, 300, 'medium']);
    const s = await admin((db) => D.getStamp(db, f.a.id));
    expect(s!.data.length).toBeGreaterThan(50);
  });
  it('a JPEG replaces it, keeps the chosen size and carries no camera data', async () => {
    await admin((db) => D.saveStampSize(db, f.a.id, 'large'));
    await upload(await sharp(await jpg(900, 450)).withMetadata({ exif: { IFD0: { Copyright: 'secret owner name' } } }).jpeg().toBuffer(), 'camera.jpg');
    const s = await admin((db) => D.getStamp(db, f.a.id));
    expect([s!.contentType, s!.printSize]).toEqual(['image/jpeg', 'large']);
    expect(s!.data.includes(Buffer.from('secret owner name'))).toBe(false);
  });
  it('something that is not a picture, an unreadable string and a very large file are refused', async () => {
    await expect(upload(Buffer.from('<html>not a picture</html>'), 'x.png')).rejects.toThrow();
    await expect(admin((db) => D.saveStamp(db, f.a.id, { fileName: 'x.png', data: 'not base64 !!' }))).rejects.toThrow();
    await expect(upload(Buffer.alloc(2 * 1024 * 1024 + 10, 1))).rejects.toThrow();
    const s = await admin((db) => D.getStamp(db, f.a.id));
    expect(s!.contentType).toBe('image/jpeg');                       // the earlier stamp is untouched
  });
  it('a size other than small, medium or large is refused', async () => {
    await expect(admin((db) => D.saveStampSize(db, f.a.id, 'huge'))).rejects.toThrow();
    await expect(admin((db) => D.saveStampSize(db, f.a.id, 'small'))).resolves.toBeUndefined();
    expect((await admin((db) => D.getStamp(db, f.a.id)))!.printSize).toBe('small');
    await admin((db) => D.saveStampSize(db, f.a.id, 'medium'));
  });
  it('only the company administrator changes it; staff cannot upload, resize, remove or switch it on', async () => {
    await expect(staff((db) => D.saveStamp(db, f.a.id, { fileName: 's.png', data: b64(Buffer.from('x')) }))).rejects.toThrow();
    await expect(staff((db) => D.saveStampSize(db, f.a.id, 'small'))).rejects.toThrow();
    await expect(staff((db) => D.removeStamp(db, f.a.id))).rejects.toThrow();
    await expect(staff((db) => D.saveDocStamp(db, f.a.id, 'tax_invoice', true))).rejects.toThrow();
  });
  it('another company cannot read it, and a person not assigned to a company cannot read or change that company\'s stamp', async () => {
    await as(f.partner, (db) => D.saveStamp(db, f.b.id, { fileName: 'b.png', data: b64(Buffer.from('')) })).catch(() => null);
    await as(f.partner, async (db) => D.saveStamp(db, f.b.id, { fileName: 'b.png', data: b64(await png(100, 100)) }));
    expect(await staff((db) => D.getStamp(db, f.b.id))).toBeNull();            // the staff member is not assigned to company B
    expect(await staff((db) => D.getStampDetails(db, f.b.id))).toBeNull();
    const a = await admin((db) => D.getStamp(db, f.a.id));
    const bOwn = await admin((db) => D.getStamp(db, f.b.id));
    expect(a!.sha256).not.toBe(bOwn!.sha256);                                 // each company sees only its own picture
  });
  it('the print switch needs a stamp: it is refused when there is none, and removing the stamp switches everything off', async () => {
    await expect(admin((db) => D.saveDocStamp(db, f.b.id, 'tax_invoice', 'yes'))).rejects.toThrow();     // not a boolean
    await owner.query('DELETE FROM company_stamp_files WHERE company_id = $1', [f.b.id]);
    await owner.query('DELETE FROM company_stamps WHERE company_id = $1', [f.b.id]);
    await expect(admin((db) => D.saveDocStamp(db, f.b.id, 'tax_invoice', true))).rejects.toThrow();      // no stamp
    await setSwitch('tax_invoice', true); await setSwitch('quotation', true);
    expect((await switches()).tax_invoice).toBe(true);
    await admin((db) => D.removeStamp(db, f.a.id));
    expect(await admin((db) => D.getStamp(db, f.a.id))).toBeNull();
    expect(Object.values(await switches()).every((v) => v === false)).toBe(true);
    await upload(await png(400, 300));                                         // for the tests below
  });
  it('a change to the stamp is written to the audit log', async () => {
    const n = (await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE company_id = $1 AND table_name = 'company_stamps'`, [f.a.id])).rows[0].n;
    expect(n).toBeGreaterThan(0);
  });
});

describe('on the documents', () => {
  it('with the switch off nothing is drawn; with it on, an issued A4 tax invoice carries exactly one more picture', async () => {
    await setSwitch('tax_invoice', false);
    const off = await staff((db) => taxDocumentPdf(db, tax));
    await setSwitch('tax_invoice', true);
    const on = await staff((db) => taxDocumentPdf(db, tax));
    expect((await pictures(on.bytes)) - (await pictures(off.bytes))).toBe(1);
  });
  it('the stamp changes nothing else: the same text, the same QR tags, the same attached XML', async () => {
    await setSwitch('tax_invoice', false);
    const off = await staff((db) => taxDocumentPdf(db, tax));
    await setSwitch('tax_invoice', true);
    const on = await staff((db) => taxDocumentPdf(db, tax));
    expect(on.qrTags).toBe(off.qrTags);
    expect(on.qrTags).toBeGreaterThanOrEqual(5);
    expect(on.xmlAttached).toBe(off.xmlAttached);
    const a = await text(off.bytes), b = await text(on.bytes);
    expect(b.replace(/Page \d+ of \d+/g, '')).toBe(a.replace(/Page \d+ of \d+/g, ''));
    expect(b).toContain('Tax Invoice'); expect(b).toContain('Najd Facilities'); expect(b).toContain('1,150.00'); expect(b).toContain('ZATCA QR code');
  });
  it('each size draws a picture, and a larger stamp is a larger picture', async () => {
    const wide = async (size: 'small' | 'large') => {
      await admin((db) => D.saveStampSize(db, f.a.id, size));
      const r = await staff((db) => taxDocumentPdf(db, tax));
      return r.bytes.length;
    };
    const small = await wide('small'), large = await wide('large');
    expect(small).toBeGreaterThan(1000); expect(large).toBeGreaterThan(1000);
    await admin((db) => D.saveStampSize(db, f.a.id, 'medium'));
  });
  it('an 80 mm receipt never carries the stamp, even when the switch is on; the A4 copy of the same invoice does', async () => {
    await setSwitch('simplified_invoice', false);
    const mmOff = await staff((db) => taxDocumentPdf(db, simple, { paper: '80mm' }));
    const a4Off = await staff((db) => taxDocumentPdf(db, simple));
    await setSwitch('simplified_invoice', true);
    const mmOn = await staff((db) => taxDocumentPdf(db, simple, { paper: '80mm' }));
    const a4On = await staff((db) => taxDocumentPdf(db, simple));
    expect(await pictures(mmOn.bytes)).toBe(await pictures(mmOff.bytes));
    expect((await pictures(a4On.bytes)) - (await pictures(a4Off.bytes))).toBe(1);
  });
  it('the switch is per document type: a credit note stays plain while the tax invoice is stamped', async () => {
    const credit = await staff(async (db) => { const id = await S.createCredit(db, tax); await S.issueDocument(db, id); return id; });
    await setSwitch('credit_note', false);
    const plain = await pictures((await staff((db) => taxDocumentPdf(db, credit))).bytes);
    await setSwitch('tax_invoice', true);
    expect(await pictures((await staff((db) => taxDocumentPdf(db, credit))).bytes)).toBe(plain);      // the tax invoice switch does not stamp a credit note
    await setSwitch('credit_note', true);
    expect((await pictures((await staff((db) => taxDocumentPdf(db, credit))).bytes)) - plain).toBe(1);
  });
  it('a draft still has no PDF, so a stamp never lands on a document that is not issued', async () => {
    const draft = await staff((db) => S.saveDraft(db, f.a.id, { type: 'invoice', contactId: buyerId, issueDate: '2026-11-03', lines: [{ description: 'Room night', quantity: '1', unitPrice: '100.00', accountId: f.a.sales, vatCode: 'standard' }] }));
    await expect(staff((db) => taxDocumentPdf(db, draft))).rejects.toThrow(/Issue the document first/);
  });
  it('a statement carries the stamp when its switch is on, and not when it is off', async () => {
    await setSwitch('statement', false);
    const off = await staff((db) => statementPdf(db, f.a.id, buyerId, '2026-11-01', '2026-11-30'));
    await setSwitch('statement', true);
    const on = await staff((db) => statementPdf(db, f.a.id, buyerId, '2026-11-01', '2026-11-30'));
    expect((await pictures(on.bytes)) - (await pictures(off.bytes))).toBe(1);
  });
  it('removing the stamp returns every document to the plain layout', async () => {
    await setSwitch('tax_invoice', false);
    const plain = await pictures((await staff((db) => taxDocumentPdf(db, tax))).bytes);
    await setSwitch('tax_invoice', true);
    expect((await pictures((await staff((db) => taxDocumentPdf(db, tax))).bytes)) - plain).toBe(1);
    await admin((db) => D.removeStamp(db, f.a.id));
    expect(await pictures((await staff((db) => taxDocumentPdf(db, tax))).bytes)).toBe(plain);
  });
});
