// Company settings for documents (db/migrations/0097, src/books/companyDocsService.ts): the logo (PNG or JPG by first bytes, 2 MB, resized to 600 px wide,
// metadata stripped, transparency kept, private, audited), branding, defaults per document type, bank details. Only the company administrator writes;
// other companies and the platform owner read nothing.
import { describe, it, expect, beforeAll } from 'vitest';
import sharp from 'sharp';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as D from '../src/books/companyDocsService.js';

let f: Fixture;
const admin = <T>(fn: (db: Parameters<Parameters<typeof as>[1]>[0]) => Promise<T>) => as(f.partner, fn);
const staff = <T>(fn: (db: Parameters<Parameters<typeof as>[1]>[0]) => Promise<T>) => as(f.staff, fn);
const png = (w: number, h: number, alpha = 1) => sharp({ create: { width: w, height: h, channels: 4, background: { r: 15, g: 118, b: 110, alpha } } }).png().toBuffer();
const jpg = (w: number, h: number) => sharp({ create: { width: w, height: h, channels: 3, background: { r: 200, g: 30, b: 30 } } }).jpeg().toBuffer();
const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64');
const up = (data: Buffer, fileName = 'logo.png') => admin((db) => D.saveLogo(db, f.a.id, { fileName, data: b64(data) }));
const stored = async () => (await admin((db) => D.getLogo(db, f.a.id)))!;

beforeAll(async () => { f = await seed(); });

describe('the logo', () => {
  it('a large transparent PNG is resized to 600 px wide, stays a PNG and keeps its transparency', async () => {
    const r = await up(await png(1200, 400, 0.5));
    expect(r).toEqual({ width: 600, height: 200, contentType: 'image/png' });
    const l = await stored();
    const m = await sharp(l.data).metadata();
    expect([m.format, m.width, m.height, m.hasAlpha]).toEqual(['png', 600, 200, true]);
    const px = await sharp(l.data).raw().toBuffer();
    expect(px[3]).toBeLessThan(255);          // the alpha channel really is still transparent
  });
  it('a JPEG stays a JPEG, is resized, and carries no metadata', async () => {
    const withMeta = await sharp(await jpg(2000, 1000)).withMetadata({ exif: { IFD0: { Copyright: 'secret owner name' } } }).jpeg().toBuffer();
    expect((await sharp(withMeta).metadata()).exif).toBeDefined();
    await up(withMeta, 'camera.jpg');
    const l = await stored();
    const m = await sharp(l.data).metadata();
    expect([l.contentType, m.format, m.width, m.height]).toEqual(['image/jpeg', 'jpeg', 600, 300]);
    expect(m.exif).toBeUndefined();
    expect(l.data.includes(Buffer.from('secret owner name'))).toBe(false);
  });
  it('a small logo is not enlarged', async () => {
    await up(await png(120, 60));
    const m = await sharp((await stored()).data).metadata();
    expect([m.width, m.height]).toEqual([120, 60]);
  });
  it('the file is judged by its first bytes, never its name', async () => {
    await up(await png(80, 80), 'logo.svg');                                            // a PNG named .svg is accepted: it is a PNG
    await expect(up(Buffer.from('<html><script>alert(1)</script></html>'), 'logo.png')).rejects.toThrow(/PNG, JPG or SVG/);
    await expect(up(Buffer.from('GIF89a\x01\x00\x01\x00'), 'logo.png')).rejects.toThrow(/PNG, JPG or SVG/);
    await expect(up(Buffer.from('%PDF-1.4 ...'), 'logo.jpg')).rejects.toThrow(/PNG, JPG or SVG/);
    await expect(up(await sharp({ create: { width: 50, height: 50, channels: 3, background: '#fff' } }).webp().toBuffer(), 'logo.png')).rejects.toThrow(/PNG, JPG or SVG/);
  });
  it('an SVG is cleaned, drawn to a PNG on the server, and only the PNG is stored', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100" viewBox="0 0 200 100" onload="evil()"><script>alert(1)</script><rect width="200" height="100" fill="#0F766E"/><circle cx="100" cy="50" r="30" fill="#fff"/></svg>';
    const r = await up(Buffer.from(svg), 'logo.svg');
    expect(r.contentType).toBe('image/png');
    const l = await stored();
    expect(l.data.subarray(0, 4).toString('hex')).toBe('89504e47');
    expect(l.data.includes(Buffer.from('script'))).toBe(false);
    const m = await sharp(l.data).metadata();
    expect(m.format).toBe('png');
    expect(m.width! / m.height!).toBeCloseTo(2, 1);
    expect(m.width!).toBeLessThanOrEqual(600);
  });
  it('refuses a file over 2 MB, an empty file, text that is not base64, and a corrupt picture', async () => {
    const big = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(2 * 1024 * 1024)]);
    await expect(up(big)).rejects.toThrow(/larger than 2 MB/);
    await expect(admin((db) => D.saveLogo(db, f.a.id, { data: '' }))).rejects.toThrow(/could not be read/);
    await expect(admin((db) => D.saveLogo(db, f.a.id, { data: 'not base64!!' }))).rejects.toThrow(/could not be read/);
    await expect(admin((db) => D.saveLogo(db, f.a.id, { data: 12345 }))).rejects.toThrow(/could not be read/);
    await expect(up(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('this is not a real png body')]))).rejects.toThrow(/not a valid/);
  });
  it('refuses a picture with an enormous pixel count (a decompression bomb) before decoding it', async () => {
    const bomb = await sharp({ create: { width: 9000, height: 9000, channels: 3, background: '#000' } }).png({ compressionLevel: 9 }).toBuffer();
    expect(bomb.length).toBeLessThan(2 * 1024 * 1024);
    await expect(up(bomb)).rejects.toThrow(/not a valid/);
  });
  it('only the company administrator changes it: a staff accountant and a viewer are refused, and the database refuses them too', async () => {
    await expect(staff((db) => D.saveLogo(db, f.a.id, { data: b64(Buffer.from('x')) }))).rejects.toThrow(/administrator/);
    await expect(as(f.a.clientViewer, (db) => D.removeLogo(db, f.a.id))).rejects.toThrow(/administrator/);
    await expect(staff((db) => db.query(`INSERT INTO company_logos (company_id, content_type, width, height, size_bytes, sha256) VALUES ($1, 'image/png', 1, 1, 1, 'x')`, [f.a.id]))).rejects.toThrow();
    await expect(staff((db) => db.query('DELETE FROM company_logos WHERE company_id = $1', [f.a.id]))).resolves.toMatchObject({ rowCount: 0 });   // row-level security hides it: nothing is deleted
    expect(await stored()).toBeTruthy();
  });
  it('is private: members of the company read it; another company, a stranger and the platform owner read nothing', async () => {
    expect((await staff((db) => D.getLogo(db, f.a.id)))?.contentType).toBeTruthy();
    expect(await as(f.b.clientViewer, (db) => D.getLogo(db, f.a.id))).toBeNull();
    expect(await as(f.platformOwner, (db) => D.getLogo(db, f.a.id))).toBeNull();
    expect((await as(f.platformOwner, (db) => db.query('SELECT 1 FROM company_logo_files'))).rowCount).toBe(0);
    expect((await as(f.b.clientViewer, (db) => db.query('SELECT 1 FROM company_logos WHERE company_id = $1', [f.a.id]))).rowCount).toBe(0);
    await expect(as(f.b.clientViewer, (db) => D.getAll(db, f.a.id))).rejects.toThrow(/Not found/);
  });
  it('every upload, replace and removal is in the audit log, without the picture itself', async () => {
    const before = (await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE company_id = $1 AND table_name = 'company_logos'`, [f.a.id])).rows[0].n;
    await up(await png(300, 100));
    await up(await png(200, 100));          // a replacement
    await admin((db) => D.removeLogo(db, f.a.id));
    const rows = (await owner.query(`SELECT action, detail::text AS d FROM audit_log WHERE company_id = $1 AND table_name = 'company_logos' ORDER BY id DESC LIMIT 3`, [f.a.id])).rows;
    expect(rows.map((r) => r.action)).toEqual(['delete', 'update', 'update']);
    expect((await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE company_id = $1 AND table_name = 'company_logos'`, [f.a.id])).rows[0].n).toBe(before + 3);
    expect(rows.every((r) => r.d.length < 1500 && r.d.includes('sha256') && !/iVBOR|\\\\x89PNG/.test(r.d))).toBe(true);
    expect((await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE table_name = 'company_logo_files'`)).rows[0].n).toBe(0);   // the bytes are never audited
    expect(await admin((db) => D.getLogo(db, f.a.id))).toBeNull();
    expect((await admin((db) => D.getBranding(db, f.a.id))).logo).toBeNull();
  });
});

describe('branding and address parts', () => {
  it('has the default accent and the made-with line on until the administrator changes them', async () => {
    expect(await staff((db) => D.getBranding(db, f.a.id))).toMatchObject({ accentColor: '#0F766E', showMadeWith: true, buildingNumber: null });
  });
  it('the accent is #RRGGBB and must carry white text', async () => {
    await expect(admin((db) => D.saveBranding(db, f.a.id, { accentColor: 'teal' }))).rejects.toThrow(/six hexadecimal/);
    await expect(admin((db) => D.saveBranding(db, f.a.id, { accentColor: '#5EEAD4' }))).rejects.toThrow(/too light/);
    await admin((db) => D.saveBranding(db, f.a.id, { accentColor: '#1d4ed8', showMadeWith: false }));
    expect(await staff((db) => D.getBranding(db, f.a.id))).toMatchObject({ accentColor: '#1D4ED8', showMadeWith: false });
  });
  it('a Saudi address has a four-digit building number and a five-digit postal code', async () => {
    await expect(admin((db) => D.saveBranding(db, f.a.id, { buildingNumber: '82', postalCode: '12611' }))).rejects.toThrow(/four digits/);
    await expect(admin((db) => D.saveBranding(db, f.a.id, { buildingNumber: '8228', postalCode: '1261' }))).rejects.toThrow(/five digits/);
    await admin((db) => D.saveBranding(db, f.a.id, { buildingNumber: '8228', street: 'Olaya St.', district: 'Al Olaya', postalCode: '12611', additionalNumber: '1234' }));
    expect(await staff((db) => D.getBranding(db, f.a.id))).toMatchObject({ buildingNumber: '8228', street: 'Olaya St.', district: 'Al Olaya', postalCode: '12611', additionalNumber: '1234', accentColor: '#1D4ED8' });
  });
  it('only the administrator changes it', async () => {
    await expect(staff((db) => D.saveBranding(db, f.a.id, { showMadeWith: true }))).rejects.toThrow(/administrator/);
  });
});

describe('defaults per document type', () => {
  it('lists the eight documents, with the company payment terms as the starting point', async () => {
    const s = await staff((db) => D.getDocSettings(db, f.a.id));
    expect(s.types.map((t) => t.docType)).toEqual(['tax_invoice', 'quotation', 'simplified_invoice', 'credit_note', 'debit_note', 'payment_receipt', 'statement', 'purchase_order']);
    expect(s.types.find((t) => t.docType === 'simplified_invoice')!.papers).toEqual(['a4', '80mm']);
    expect(s.companyTerms).toBeGreaterThanOrEqual(0);
  });
  it('saves terms and notes in both languages; terms are 0 to 365 whole days; only the simplified invoice takes 80 mm', async () => {
    await admin((db) => D.saveDocSetting(db, f.a.id, 'tax_invoice', { paymentTermsDays: 15, notesEn: 'Please quote the invoice number.', notesAr: 'يرجى ذكر رقم الفاتورة.' }));
    await admin((db) => D.saveDocSetting(db, f.a.id, 'simplified_invoice', { paper: '80mm' }));
    const s = await staff((db) => D.getDocSettings(db, f.a.id));
    expect(s.types.find((t) => t.docType === 'tax_invoice')).toMatchObject({ paymentTermsDays: 15, notesEn: 'Please quote the invoice number.', notesAr: 'يرجى ذكر رقم الفاتورة.', paper: 'a4' });
    expect(s.types.find((t) => t.docType === 'simplified_invoice')!.paper).toBe('80mm');
    await expect(admin((db) => D.saveDocSetting(db, f.a.id, 'tax_invoice', { paper: '80mm' }))).rejects.toThrow(/80 mm/);
    await expect(admin((db) => D.saveDocSetting(db, f.a.id, 'tax_invoice', { paymentTermsDays: 400 }))).rejects.toThrow(/0 to 365/);
    await expect(admin((db) => D.saveDocSetting(db, f.a.id, 'tax_invoice', { paymentTermsDays: 1.5 }))).rejects.toThrow(/whole number/);
    await expect(admin((db) => D.saveDocSetting(db, f.a.id, 'payslip', {}))).rejects.toThrow(/document type/);
    await expect(staff((db) => D.saveDocSetting(db, f.a.id, 'quotation', { paymentTermsDays: 5 }))).rejects.toThrow(/administrator/);
    await expect(owner.query(`INSERT INTO company_document_settings (company_id, doc_type, paper) VALUES ($1, 'tax_invoice', '80mm') ON CONFLICT (company_id, doc_type) DO UPDATE SET paper = '80mm'`, [f.a.id])).rejects.toThrow();   // the database refuses it too
  });
});

describe('the company bank details', () => {
  it('a Saudi IBAN is checked (mod 97); spaces and case are tidied; SWIFT is 8 or 11 characters', async () => {
    await expect(admin((db) => D.saveBank(db, f.a.id, { iban: 'SA03 8000 0000 6080 1016 7518' }))).rejects.toThrow(/Check the IBAN/);
    await expect(admin((db) => D.saveBank(db, f.a.id, { iban: 'SA03 8000 0000 6080 1016 7519', swift: 'ABC' }))).rejects.toThrow(/SWIFT/);
    await admin((db) => D.saveBank(db, f.a.id, { bankName: 'Sample Bank', accountName: 'Al Noor Trading Est.', iban: 'sa03 8000 0000 6080 1016 7519', swift: 'sabbsar1', showOnDocuments: true }));
    expect(await staff((db) => D.getBank(db, f.a.id))).toEqual({ bankName: 'Sample Bank', accountName: 'Al Noor Trading Est.', iban: 'SA0380000000608010167519', swift: 'SABBSAR1', showOnDocuments: true });
  });
  it('only the administrator changes it, and another company never sees it', async () => {
    await expect(staff((db) => D.saveBank(db, f.a.id, { bankName: 'x' }))).rejects.toThrow(/administrator/);
    expect(await as(f.b.clientViewer, (db) => D.getBank(db, f.a.id))).toMatchObject({ bankName: null, iban: null });
  });
  it('the audit log records bank and settings changes', async () => {
    expect((await owner.query(`SELECT count(DISTINCT table_name)::int AS n FROM audit_log WHERE company_id = $1 AND table_name IN ('company_branding', 'company_document_settings', 'company_bank_details')`, [f.a.id])).rows[0].n).toBe(3);
  });
});
