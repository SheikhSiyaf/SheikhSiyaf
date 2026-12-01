// PDF phase E (src/pdf/pdfa.ts, src/books/documentPdf.ts): every server-made PDF is a PDF/A-3b file; an e-invoiced tax document carries the
// invoice's XML inside it and prints the QR the e-invoice carries (nine tags for a simplified invoice). The structure the standard asks for is
// checked here; a full validator (veraPDF) is a separate check, run by hand.
import { describe, it, expect, beforeAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument, PDFName, PDFDict, PDFArray, PDFStream, PDFRawStream, PDFHexString, PDFString, decodePDFRawStream } from 'pdf-lib';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as E from '../src/books/einvoiceService.js';
import { toPdfA3, srgbIccProfile, xmpPacket } from '../src/pdf/pdfa.js';
import { PdfDoc } from '../src/pdf/engine.js';
import { taxDocumentPdf } from '../src/books/documentPdf.js';
import { readQr } from '../src/einvoice/zatca/xml.js';
import type { Fetch } from '../src/einvoice/zatca/api.js';

const when = new Date('2026-12-01T10:15:00Z');
async function sample(): Promise<Uint8Array> {
  const d = await PdfDoc.create({ title: 'Sample', lang: 'en' }); await d.preload();
  d.text('Tax Invoice فاتورة ضريبية 1,150.00', { x: 40, y: 60, w: 400, size: 12 });
  return d.save();
}
const dictOf = (pdf: PDFDocument, k: string) => pdf.catalog.lookup(PDFName.of(k));
const streamText = (s: unknown) => Buffer.from(s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : (s as PDFStream).getContents()).toString('utf8');

describe('the sRGB profile', () => {
  const p = Buffer.from(srgbIccProfile(when));
  it('is a well-formed ICC display profile for RGB', () => {
    expect(p.readUInt32BE(0)).toBe(p.length); expect(p.toString('ascii', 36, 40)).toBe('acsp'); expect(p.toString('ascii', 12, 16)).toBe('mntr'); expect(p.toString('ascii', 16, 20)).toBe('RGB ');
    expect(p.toString('ascii', 20, 24)).toBe('XYZ '); expect(p.readUInt32BE(8) >>> 24).toBe(2);
    const n = p.readUInt32BE(128); expect(n).toBe(9);
    const sigs: string[] = [];
    for (let i = 0; i < n; i++) { const o = 132 + i * 12, off = p.readUInt32BE(o + 4), size = p.readUInt32BE(o + 8); sigs.push(p.toString('ascii', o, o + 4)); expect(off % 4).toBe(0); expect(off + size).toBeLessThanOrEqual(p.length); }
    expect(sigs).toEqual(expect.arrayContaining(['desc', 'wtpt', 'cprt', 'rXYZ', 'gXYZ', 'bXYZ', 'rTRC', 'gTRC', 'bTRC']));
  });
  it('has the sRGB tone curve (dark end linear, 50% grey at about 21% light, white at 1)', () => {
    let off = 0; for (let i = 0; i < 9; i++) { const o = 132 + i * 12; if (p.toString('ascii', o, o + 4) === 'rTRC') off = p.readUInt32BE(o + 4); }
    const n = p.readUInt32BE(off + 8), at = (i: number) => p.readUInt16BE(off + 12 + i * 2) / 65535;
    expect(n).toBe(256); expect(at(0)).toBe(0); expect(at(255)).toBe(1); expect(at(128)).toBeCloseTo(0.2158, 2);
  });
});

describe('the PDF/A-3b conversion', () => {
  const opts = { title: 'Tax Invoice INV-1', author: 'Gulf Co.', subject: 'Tax Invoice', lang: 'en' as const, created: when };
  it('says PDF/A-3, level B, in the XMP, and the XMP agrees with the Info dictionary', async () => {
    const pdf = await PDFDocument.load(await toPdfA3(await sample(), opts), { updateMetadata: false });
    const xmp = streamText(dictOf(pdf, 'Metadata'));
    expect(xmp).toContain('<pdfaid:part>3</pdfaid:part>'); expect(xmp).toContain('<pdfaid:conformance>B</pdfaid:conformance>');
    expect(xmp).toContain('Tax Invoice INV-1'); expect(xmp).toContain('<xmp:CreateDate>2026-12-01T10:15:00Z</xmp:CreateDate>');
    expect(pdf.getTitle()).toBe('Tax Invoice INV-1'); expect(pdf.getAuthor()).toBe('Gulf Co.'); expect(pdf.getProducer()).toBe('Nusuh Books');
    expect(pdf.getCreationDate()?.toISOString()).toBe(when.toISOString()); expect(pdf.getModificationDate()?.toISOString()).toBe(when.toISOString());
    expect(xmpPacket(opts)).toMatch(/^<\?xpacket begin=/);
  });
  it('has an output intent with the sRGB profile, a file identifier, and every font embedded', async () => {
    const pdf = await PDFDocument.load(await toPdfA3(await sample(), opts), { updateMetadata: false });
    const intents = dictOf(pdf, 'OutputIntents') as PDFArray;
    const oi = pdf.context.lookup(intents.get(0), PDFDict);
    expect(oi.get(PDFName.of('S'))?.toString()).toBe('/GTS_PDFA1');
    const prof = pdf.context.lookup(oi.get(PDFName.of('DestOutputProfile'))) as PDFStream;
    expect(prof.dict.get(PDFName.of('N'))?.toString()).toBe('3');
    expect(Buffer.from(decodePDFRawStream(prof as unknown as PDFRawStream).decode()).toString('ascii', 36, 40)).toBe('acsp');
    expect(pdf.context.trailerInfo.ID).toBeTruthy();
    let fonts = 0, embedded = 0;
    for (const [, obj] of pdf.context.enumerateIndirectObjects()) {
      if (obj instanceof PDFDict && obj.get(PDFName.of('Type'))?.toString() === '/FontDescriptor') { fonts++; if (obj.has(PDFName.of('FontFile2')) || obj.has(PDFName.of('FontFile3')) || obj.has(PDFName.of('FontFile'))) embedded++; }
    }
    expect(fonts).toBeGreaterThan(0); expect(embedded).toBe(fonts);
    expect(Buffer.from(await toPdfA3(await sample(), opts)).toString('latin1')).not.toContain('/Encrypt');
  });
  it('attaches the e-invoice XML as an alternative representation, byte for byte', async () => {
    const xml = '<?xml version="1.0"?><Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"><ID>INV-1</ID><Note>فاتورة</Note></Invoice>';
    const pdf = await PDFDocument.load(await toPdfA3(await sample(), { ...opts, attachment: { fileName: 'INV-1.xml', content: xml, description: 'ZATCA e-invoice' } }), { updateMetadata: false });
    const af = dictOf(pdf, 'AF') as PDFArray; expect(af.size()).toBe(1);
    const spec = pdf.context.lookup(af.get(0), PDFDict);
    expect(spec.get(PDFName.of('AFRelationship'))?.toString()).toBe('/Alternative');
    expect((spec.get(PDFName.of('F')) as PDFString).decodeText()).toBe('INV-1.xml');
    const ef = pdf.context.lookup(pdf.context.lookup(spec.get(PDFName.of('EF')), PDFDict).get(PDFName.of('F'))) as PDFStream;
    expect(ef.dict.get(PDFName.of('Subtype'))?.toString()).toBe('/text#2Fxml');
    expect(streamText(ef)).toBe(xml);
    const params = pdf.context.lookup(ef.dict.get(PDFName.of('Params')), PDFDict);
    expect(params.get(PDFName.of('Size'))?.toString()).toBe(String(Buffer.byteLength(xml)));
    expect(params.has(PDFName.of('ModDate'))).toBe(true);
    const names = pdf.context.lookup(dictOf(pdf, 'Names'), PDFDict);
    expect(pdf.context.lookup(names.get(PDFName.of('EmbeddedFiles')), PDFDict).has(PDFName.of('Names'))).toBe(true);
    void PDFHexString;
  });
  it('has no attachment when there is no XML, and the page content is untouched', async () => {
    const base = await sample();
    const out = await PDFDocument.load(await toPdfA3(base, opts), { updateMetadata: false });
    expect(dictOf(out, 'AF')).toBeUndefined();
    expect(out.getPageCount()).toBe(1);
  });
});

// ---- a real stamped e-invoice (ZATCA is a stand-in: no call leaves this machine)
describe('an e-invoiced tax document', () => {
  let f: Fixture, caDir: string, issued: string;
  const reply = (status: number, body: unknown) => ({ status, text: async () => JSON.stringify(body) });
  const fake: Fetch = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : {};
    const p = new URL(url).pathname.replace('/e-invoicing/developer-portal', '');
    if (p === '/compliance') {
      const csr = path.join(caDir, 'r.pem'), out = path.join(caDir, 'i.pem');
      writeFileSync(csr, Buffer.from(body.csr, 'base64').toString('utf8'));
      execFileSync('openssl', ['x509', '-req', '-in', csr, '-CA', path.join(caDir, 'c.pem'), '-CAkey', path.join(caDir, 'k.pem'), '-CAcreateserial', '-days', '30', '-out', out], { stdio: 'pipe' });
      issued = Buffer.from(readFileSync(out, 'utf8').replace(/-----[^-]+-----|\s/g, '')).toString('base64');
      return reply(200, { requestID: 1, binarySecurityToken: issued, secret: 's' });
    }
    if (p === '/production/csids') return reply(200, { requestID: 2, binarySecurityToken: issued, secret: 'p' });
    if (p === '/compliance/invoices') return reply(200, { validationResults: { status: 'PASS', warningMessages: [], errorMessages: [] }, reportingStatus: 'REPORTED' });
    return reply(200, { validationResults: { status: 'PASS', warningMessages: [], errorMessages: [] }, reportingStatus: 'REPORTED' });
  };
  let walk: string, buyer: string, simple: string, standard: string;
  beforeAll(async () => {
    f = await seed();
    caDir = mkdtempSync(path.join(tmpdir(), 'pdfa-'));
    execFileSync('openssl', ['ecparam', '-name', 'secp256k1', '-genkey', '-noout', '-out', path.join(caDir, 'k.pem')]);
    execFileSync('openssl', ['req', '-new', '-x509', '-key', path.join(caDir, 'k.pem'), '-subj', '/DC=local/DC=gov/DC=extgazt/CN=TSZEINVOICE-SubCA-1', '-days', '30', '-out', path.join(caDir, 'c.pem')]);
    E.configureEInvoicing({ encryptionKey: 'test-key', fetch: fake });
    for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability']]) await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [f.a.id, code, name, type]);
    await as(f.staff, (db) => E.saveSettings(db, f.a.id, { street: 'Olaya Street', buildingNumber: '1234', district: 'Al Olaya', postalCode: '12345' }));
    const dev = await as(f.staff, (db) => E.onboard(db, f.a.id, { environment: 'sandbox', otp: '123345' }));
    await as(f.staff, (db) => E.finishOnboarding(db, dev));
    walk = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Walk-in guest' }));
    buyer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Najd Facilities', vatNumber: '300099999900003', address: 'Prince Sultan St', buildingNumber: '8888', district: 'Rawdah', city: 'Jeddah', postalCode: '23434' } as never));
    const sale = (c: string) => as(f.staff, async (db) => { const id = await S.saveDraft(db, f.a.id, { type: 'invoice', contactId: c, issueDate: '2026-11-03', lines: [{ description: 'Room night', quantity: '1', unitPrice: '777.00', accountId: f.a.sales, vatCode: 'standard' }] }); await S.issueDocument(db, id); return id; });
    simple = await sale(walk); standard = await sale(buyer);
  });
  it('a simplified invoice prints the nine-tag QR and carries its XML inside the PDF', async () => {
    const e = (await owner.query(`SELECT xml, qr FROM einvoices WHERE document_id = $1`, [simple])).rows[0];
    expect(Object.keys(readQr(e.qr))).toHaveLength(9);
    const r = await as(f.staff, (db) => taxDocumentPdf(db, simple));
    expect(r.qrTags).toBe(9); expect(r.xmlAttached).toBe(true);
    const pdf = await PDFDocument.load(r.bytes, { updateMetadata: false });
    const spec = pdf.context.lookup((dictOf(pdf, 'AF') as PDFArray).get(0), PDFDict);
    const ef = pdf.context.lookup(pdf.context.lookup(spec.get(PDFName.of('EF')), PDFDict).get(PDFName.of('F'))) as PDFStream;
    expect(streamText(ef)).toBe(e.xml);
    expect(streamText(dictOf(pdf, 'Metadata'))).toContain('<pdfaid:part>3</pdfaid:part>');
  });
  it('a standard invoice carries its XML too, with the stamped QR until ZATCA clears it', async () => {
    const r = await as(f.staff, (db) => taxDocumentPdf(db, standard));
    expect(r.xmlAttached).toBe(true); expect(r.qrTags).toBeGreaterThanOrEqual(8);
  });
  it('a company with no e-invoice device still gets a PDF/A-3 file with the five-tag code and no attachment', async () => {
    const g = await seed();
    for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability']]) await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [g.a.id, code, name, type]);
    const c = await as(g.staff, (db) => S.saveContact(db, g.a.id, { isCustomer: true, name: 'Walk-in guest' }));
    const id = await as(g.staff, async (db) => { const d = await S.saveDraft(db, g.a.id, { type: 'invoice', contactId: c, issueDate: '2026-11-03', lines: [{ description: 'x', quantity: '1', unitPrice: '10.00', accountId: g.a.sales, vatCode: 'standard' }] }); await S.issueDocument(db, d); return d; });
    const r = await as(g.staff, (db) => taxDocumentPdf(db, id));
    expect(r.xmlAttached).toBe(false); expect(r.qrTags).toBe(5);
    expect(streamText(dictOf(await PDFDocument.load(r.bytes, { updateMetadata: false }), 'Metadata'))).toContain('<pdfaid:conformance>B</pdfaid:conformance>');
  });
});
