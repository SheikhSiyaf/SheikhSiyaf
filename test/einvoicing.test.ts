// E-invoicing in the database: settings, ZATCA onboarding, the e-invoice made on issue, the hash chain, sending
// (cleared, reported, rejected, unreachable), roles and separation. ZATCA is a stand-in here (the
// real sandbox is reached from the server; see docs/DECISIONS.md).
import { describe, it, expect, beforeAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { as, owner, seed, type Fixture, type Company } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as E from '../src/books/einvoiceService.js';
import * as Adv from '../src/books/advanceService.js';
import * as X from '../src/einvoice/zatca/xml.js';
import * as Z from '../src/einvoice/zatca/crypto.js';
import { SecretUnreadable, decryptSecret, encryptSecret } from '../src/auth/secretBox.js';
import { toHttpError } from '../src/api/errors.js';
import { sendCertWarnings } from '../src/books/einvoiceSender.js';
import { notifications } from '../src/books/toolsService.js';
import type { Fetch } from '../src/einvoice/zatca/api.js';

let f: Fixture;
let token: string;
const calls: { url: string; headers: Record<string, string>; body: Record<string, string> }[] = [];
let mode: 'ok' | 'down' | 'otherKey' | 'expired' = 'ok';
let caDir: string, issued: string;
/** Like ZATCA: the certificate is issued for the key in the CSR (signed by the stand-in CA). */
function issueFor(csrBase64: string): string {
  const csr = path.join(caDir, 'r.pem'), out = path.join(caDir, 'i.pem');
  writeFileSync(csr, Buffer.from(csrBase64, 'base64').toString('utf8'));
  execFileSync('openssl', ['x509', '-req', '-in', csr, '-CA', path.join(caDir, 'c.pem'), '-CAkey', path.join(caDir, 'k.pem'), '-CAcreateserial', '-days', '30', '-out', out], { stdio: 'pipe' });
  return Buffer.from(readFileSync(out, 'utf8').replace(/-----[^-]+-----|\s/g, '')).toString('base64');
}
const reply = (status: number, body: unknown) => ({ status, text: async () => JSON.stringify(body) });
const fakeZatca: Fetch = async (url, init) => {
  const body = init.body ? JSON.parse(init.body) : {};
  calls.push({ url, headers: init.headers, body });
  if (mode === 'down') throw new Error('connect ETIMEDOUT');
  const p = new URL(url).pathname.replace('/e-invoicing/developer-portal', '').replace('/e-invoicing/simulation', '');
  if (p === '/compliance') {
    if (init.headers.OTP !== '123345') return reply(400, { errors: ['Invalid-OTP'] });
    issued = issueFor(body.csr);
    return reply(200, { requestID: 1234567890, binarySecurityToken: issued, secret: 'compliance-secret' });
  }
  // Renewal (PATCH): a new certificate for the new key in the CSR, for a one-time password.
  if (p === '/production/csids' && init.method === 'PATCH') {
    if (init.headers.OTP !== '123345') return reply(400, { errors: ['Invalid-OTP'] });
    if (!init.headers.Authorization) return reply(401, { errors: ['Unauthorized'] });
    return reply(200, { requestID: 30369, binarySecurityToken: mode === 'otherKey' ? token : issueFor(body.csr), secret: 'renewed-secret' });
  }
  // 'otherKey': a certificate for some other key (what ZATCA's sandbox hands out at this step).
  if (p === '/production/csids') return reply(200, { requestID: 30368, binarySecurityToken: mode === 'otherKey' ? token : issued, secret: 'production-secret' });
  // An expired certificate: ZATCA refuses the login on every invoice call (the renewal call itself still works).
  if (mode === 'expired') return reply(401, { errors: ['Certificate expired'] });
  const xml = Buffer.from(body.invoice, 'base64').toString('utf8');
  const hash = X.invoiceHash(xml).base64;
  if (hash !== body.invoiceHash) return reply(400, { validationResults: { status: 'ERROR', errorMessages: [{ code: 'invalid-invoice-hash', message: 'hash mismatch' }] } });
  if (xml.includes('Reject Me')) return reply(400, { validationResults: { status: 'ERROR', errorMessages: [{ code: 'BR-KSA-63', message: 'buyer address' }] }, clearanceStatus: 'NOT_CLEARED' });
  if (p === '/compliance/invoices') return reply(200, { validationResults: { status: 'PASS', warningMessages: [], errorMessages: [] }, reportingStatus: 'REPORTED' });
  if (p === '/invoices/clearance/single') return reply(200, { validationResults: { status: 'PASS', warningMessages: [], errorMessages: [] }, clearanceStatus: 'CLEARED', clearedInvoice: body.invoice });
  if (p === '/invoices/reporting/single') return reply(202, { validationResults: { status: 'WARNING', warningMessages: [{ code: 'BR-KSA-08', message: 'check' }], errorMessages: [] }, reportingStatus: 'REPORTED' });
  return reply(404, {});
};

async function acct(co: Company, code: string, name: string, type: string) {
  const r = await owner.query('SELECT id FROM accounts WHERE company_id = $1 AND code = $2', [co.id, code]);
  return r.rows[0]?.id ?? (await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) RETURNING id', [co.id, code, name, type])).rows[0].id;
}
const invoice = (co: Company, contactId: string, opts: { type?: 'invoice' | 'credit_note'; originalId?: string; amount?: string; notes?: string } = {}) => as(co === f.a ? f.staff : f.partner, async (db) => {
  const id = await S.saveDraft(db, co.id, { type: opts.type ?? 'invoice', contactId, issueDate: '2026-11-03', originalId: opts.originalId, notes: opts.notes,
    lines: [{ description: 'Steel beams', quantity: '1', unitPrice: opts.amount ?? '1000.00', accountId: co.sales, vatCode: 'standard' }] });
  await S.issueDocument(db, id);
  return id;
});
const einvoiceOf = async (docId: string) => (await owner.query(`SELECT * FROM einvoices WHERE document_id = $1 ORDER BY created_at DESC`, [docId])).rows[0];

let b2b: string, b2c: string, firstInvoice: string;
beforeAll(async () => {
  f = await seed();
  const dir = caDir = mkdtempSync(path.join(tmpdir(), 'csid-'));
  execFileSync('openssl', ['ecparam', '-name', 'secp256k1', '-genkey', '-noout', '-out', path.join(dir, 'k.pem')]);
  execFileSync('openssl', ['req', '-new', '-x509', '-key', path.join(dir, 'k.pem'), '-subj', '/DC=local/DC=gov/DC=extgazt/CN=TSZEINVOICE-SubCA-1', '-days', '30', '-out', path.join(dir, 'c.pem')]);
  token = Buffer.from(readFileSync(path.join(dir, 'c.pem'), 'utf8').replace(/-----[^-]+-----|\s/g, '')).toString('base64');
  E.configureEInvoicing({ encryptionKey: 'test-key', fetch: fakeZatca, now: () => new Date('2026-11-03T11:40:40Z') });
  for (const co of [f.a, f.b]) { await acct(co, '1100', 'Receivables', 'asset'); await acct(co, '1200', 'Input VAT', 'asset'); await acct(co, '2000', 'Payables', 'liability'); }
  b2b = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Steel', country: 'SA', vatNumber: '300075588700003' }));
  b2c = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Walk-in customer' }));
});

describe('Settings and onboarding', () => {
  it('e-invoicing cannot be turned on before a device is connected; the national address is checked', async () => {
    await expect(as(f.staff, (db) => E.saveSettings(db, f.a.id, { enabled: true, street: 'Olaya', buildingNumber: '1234', district: 'Al Olaya', postalCode: '12345' }))).rejects.toThrow(/Connect a device/);
    await expect(as(f.staff, (db) => E.saveSettings(db, f.a.id, { buildingNumber: '12' }))).rejects.toThrow(/4 digits/);
    await as(f.staff, (db) => E.saveSettings(db, f.a.id, { street: 'Olaya Street', buildingNumber: '1234', district: 'Al Olaya', postalCode: '12345' }));
    await expect(as(f.a.clientViewer, (db) => E.saveSettings(db, f.a.id, { district: 'X' }))).rejects.toThrow();
  });

  it('a production certificate for a different key is refused: the device is not switched on', async () => {
    const id = await as(f.staff, (db) => E.onboard(db, f.a.id, { environment: 'simulation', otp: '123345', name: 'EGS-Mismatch' }));
    mode = 'otherKey';
    try {
      const r = await as(f.staff, (db) => E.finishOnboarding(db, id));
      expect(r.status).toBe('cert_mismatch');
      expect(r.checks).toHaveLength(6);   // what ZATCA said about each sample invoice is kept and shown
    } finally { mode = 'ok'; }
    const d = (await owner.query('SELECT status, production_token FROM einvoice_devices WHERE id = $1', [id])).rows[0];
    expect(d.status).not.toBe('active');
    expect(d.production_token).toBeNull();
    expect((await as(f.staff, (db) => E.getSettings(db, f.a.id))).enabled).toBe(false);
  });

  it('a wrong one-time password is refused; the right one gives a device with an encrypted key', async () => {
    const refused: { message?: string; details?: string[] } = await as(f.staff, (db) => E.onboard(db, f.a.id, { environment: 'sandbox', otp: '111111' })).then(() => ({}), (e: unknown) => e as { message: string; details?: string[] });
    expect(refused.message).toMatch(/did not accept/);
    expect(refused.details?.[0]).toBe('einv.why.otp');            // the likely cause, in plain words on the screen
    expect(refused.details?.[1]).toMatch(/Invalid-OTP/);          // ZATCA's own text, kept as it is
    await expect(as(f.staff, (db) => E.onboard(db, f.a.id, { environment: 'sandbox', otp: '12' }))).rejects.toThrow(/6 digits/);
    const id = await as(f.staff, (db) => E.onboard(db, f.a.id, { environment: 'sandbox', otp: '123345', name: 'EGS-Riyadh-1', branch: 'Riyadh' }));
    const d = (await owner.query('SELECT * FROM einvoice_devices WHERE id = $1', [id])).rows[0];
    expect(d).toMatchObject({ status: 'compliance', compliance_request_id: '1234567890', icv: '0', last_hash: X.FIRST_PIH });
    expect(d.private_key_enc).toMatch(/^v1\./);
    expect(d.private_key_enc).not.toContain('PRIVATE KEY');
    expect(d.csr).toContain('BEGIN CERTIFICATE REQUEST');
    const r = await as(f.staff, (db) => E.finishOnboarding(db, id));
    expect(r.status).toBe('active');
    expect(r.checks.map((c) => c.type)).toEqual(['standard:invoice', 'standard:credit_note', 'standard:debit_note', 'simplified:invoice', 'simplified:credit_note', 'simplified:debit_note']);
    expect(r.checks.every((c) => c.outcome === 'accepted')).toBe(true);
    expect((await as(f.staff, (db) => E.getSettings(db, f.a.id))).enabled).toBe(true);
    expect(calls.filter((c) => c.url.endsWith('/compliance/invoices')).at(-1)!.headers.Authorization).toBe(`Basic ${Buffer.from(`${issued}:compliance-secret`).toString('base64')}`);
  });
});

describe('E-invoices from the books', () => {
  it('a tax invoice to a business needs the buyer\'s national address; without it nothing is issued', async () => {
    await expect(invoice(f.a, b2b)).rejects.toThrow(/national address/);
    expect((await owner.query(`SELECT count(*)::int AS n FROM documents WHERE contact_id = $1 AND status = 'issued'`, [b2b])).rows[0].n).toBe(0);
    await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Steel', country: 'SA', vatNumber: '300075588700003', address: 'King Fahd Road',
      buildingNumber: '1111', district: 'Al Olaya', city: 'Riyadh', postalCode: '12211' }, b2b));
  });

  it('issuing makes a standard e-invoice, first in the chain; sending it clears it', async () => {
    firstInvoice = await invoice(f.a, b2b);
    const e = await einvoiceOf(firstInvoice);
    expect(e).toMatchObject({ scheme: 'zatca', kind: 'standard', status: 'pending', icv: '1', pih: X.FIRST_PIH });
    expect(X.invoiceHash(e.xml).base64).toBe(e.invoice_hash);
    const r = await as(f.staff, (db) => E.submit(db, e.id));
    expect(r.status).toBe('cleared');
    expect((await einvoiceOf(firstInvoice))).toMatchObject({ status: 'cleared', attempts: 1, http_status: 200 });
    expect(calls.at(-1)!.headers['Clearance-Status']).toBe('1');
    expect(E.qrFromXml((await einvoiceOf(firstInvoice)).cleared_xml)).toBe(e.qr);
  });

  it('a sale to a consumer is simplified, chained to the one before, and reported (with warnings kept)', async () => {
    const id = await invoice(f.a, b2c, { amount: '200.00' });
    const e = await einvoiceOf(id);
    const first = await einvoiceOf(firstInvoice);
    expect(e).toMatchObject({ kind: 'simplified', icv: '2', pih: first.invoice_hash });
    expect(X.readQr(e.qr)[9]).toBeDefined();
    const r = await as(f.staff, (db) => E.submit(db, e.id));
    expect(r).toMatchObject({ status: 'reported', warnings: ['BR-KSA-08: check'] });
  });

  it('a credit note refers to its invoice and carries the reason', async () => {
    const id = await invoice(f.a, b2b, { type: 'credit_note', originalId: firstInvoice, amount: '100.00', notes: 'Two beams returned' });
    const e = await einvoiceOf(id);
    expect(e.xml).toContain('<cbc:InvoiceTypeCode name="0100000">381</cbc:InvoiceTypeCode>');
    expect(e.xml).toContain('<cbc:InstructionNote>Two beams returned</cbc:InstructionNote>');
    expect(e.xml).toMatch(/<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>[^<]+<\/cbc:ID>/);
  });

  it('when ZATCA cannot be reached the e-invoice stays pending and is sent later', async () => {
    mode = 'down';
    const id = await invoice(f.a, b2c, { amount: '50.00' });
    const e = await einvoiceOf(id);
    expect((await as(f.staff, (db) => E.submit(db, e.id))).status).toBe('pending');
    expect(await einvoiceOf(id)).toMatchObject({ status: 'pending', attempts: 1 });
    mode = 'ok';
    const sent = await as(f.staff, (db) => E.submitPending(db, f.a.id));
    // Everything still pending goes, in chain order: the credit note from before (cleared) and this sale (reported).
    expect(sent.map((x) => x.status)).toEqual(['cleared', 'reported']);
    expect(sent.at(-1)!.id).toBe(e.id);
    expect((await einvoiceOf(id)).status).toBe('reported');
  });

  it('a rejected invoice is kept as rejected; after the fix it is prepared again further down the chain', async () => {
    const bad = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Reject Me Co', country: 'SA', vatNumber: '300011122200003', address: 'X', buildingNumber: '2222',
      district: 'D', city: 'Jeddah', postalCode: '22222' }));
    const id = await invoice(f.a, bad);
    const e = await einvoiceOf(id);
    expect((await as(f.staff, (db) => E.submit(db, e.id))).status).toBe('rejected');
    await expect(as(f.staff, (db) => E.submit(db, e.id))).resolves.toMatchObject({ status: 'rejected', errors: ['BR-KSA-63: buyer address'] });
    await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Fixed Co', country: 'SA', vatNumber: '300011122200003', address: 'X', buildingNumber: '2222',
      district: 'D', city: 'Jeddah', postalCode: '22222' }, bad));
    const again = await as(f.staff, (db) => E.prepareAgain(db, id));
    const e2 = (await owner.query('SELECT * FROM einvoices WHERE id = $1', [again])).rows[0];
    expect(Number(e2.icv)).toBe(Number(e.icv) + 1);
    expect(e2.pih).toBe(e.invoice_hash);
    expect((await as(f.staff, (db) => E.submit(db, again!))).status).toBe('cleared');
    await expect(as(f.staff, (db) => E.prepareAgain(db, id))).rejects.toThrow(/not rejected/);
  });
});

describe('The chain and the record are protected', () => {
  it('no skipping or reusing a counter, no direct counter change, no edits after the answer, no deletes', async () => {
    const e = await einvoiceOf(firstInvoice);
    const dev = (await owner.query('SELECT id, icv FROM einvoice_devices WHERE company_id = $1 AND status = $2', [f.a.id, 'active'])).rows[0];
    const docId = await as(f.staff, async (db) => { const id = await S.saveDraft(db, f.a.id, { type: 'invoice', contactId: b2c, issueDate: '2026-11-03',
      lines: [{ description: 'x', quantity: '1', unitPrice: '1.00', accountId: f.a.sales, vatCode: 'standard' }] }); return id; });
    await expect(as(f.staff, (db) => db.query(`INSERT INTO einvoices (company_id, document_id, scheme, device_id, kind, uuid, icv, pih, invoice_hash, xml, status, created_by)
      VALUES ($1, $2, 'zatca', $3, 'simplified', gen_random_uuid(), 1, $4, 'x', '<x/>', 'pending', app_user_id())`, [f.a.id, firstInvoice, dev.id, X.FIRST_PIH]))).rejects.toThrow();
    await expect(as(f.staff, (db) => db.query(`INSERT INTO einvoices (company_id, document_id, scheme, device_id, kind, uuid, icv, pih, invoice_hash, xml, status, created_by)
      VALUES ($1, $2, 'zatca', $3, 'simplified', gen_random_uuid(), $4, 'wrong', 'x', '<x/>', 'pending', app_user_id())`, [f.a.id, docId, dev.id, Number(dev.icv) + 1]))).rejects.toThrow(/issued|chain/);
    await expect(as(f.staff, (db) => db.query('UPDATE einvoice_devices SET icv = 99 WHERE id = $1', [dev.id]))).rejects.toThrow(/counter/);
    await expect(owner.query(`UPDATE einvoices SET xml = '<changed/>' WHERE id = $1`, [e.id])).rejects.toThrow(/never changed/);
    await expect(owner.query(`UPDATE einvoices SET status = 'pending' WHERE id = $1`, [e.id])).rejects.toThrow(/final/);
    await expect(owner.query(`DELETE FROM einvoices WHERE id = $1`, [e.id])).rejects.toThrow();
    await expect(owner.query(`DELETE FROM einvoice_devices WHERE id = $1`, [dev.id])).rejects.toThrow();
  });

  it('view-only people cannot send or set up; other companies see nothing', async () => {
    const pending = await as(f.staff, async (db) => {
      const id = await S.saveDraft(db, f.a.id, { type: 'invoice', contactId: b2c, issueDate: '2026-11-03', lines: [{ description: 'y', quantity: '1', unitPrice: '5.00', accountId: f.a.sales, vatCode: 'standard' }] });
      await S.issueDocument(db, id); return id;
    });
    const e = await einvoiceOf(pending);
    await expect(as(f.a.clientViewer, (db) => E.submit(db, e.id))).rejects.toThrow();
    await expect(as(f.a.clientViewer, (db) => E.onboard(db, f.a.id, { environment: 'sandbox', otp: '123345' }))).rejects.toThrow();
    for (const t of ['einvoices', 'einvoice_devices', 'einvoice_settings']) expect((await as(f.b.clientAccountant, (db) => db.query(`SELECT * FROM ${t}`))).rows).toEqual([]);
    expect((await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE table_name = 'einvoices'`)).rows[0].n).toBeGreaterThan(0);
  });
});


describe('Advance payments on ZATCA e-invoices (0046)', () => {
  it('the advance is e-invoiced as 386; the final invoice carries the prepaid amount and the reference line; both go through', async () => {
    for (const [code, name] of [['2160', 'Customer advances']]) {
      if (!(await owner.query('SELECT 1 FROM accounts WHERE company_id = $1 AND code = $2', [f.a.id, code])).rows[0])
        await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, 'liability')`, [f.a.id, code, name]);
    }
    await owner.query('UPDATE accounts SET is_bank = true WHERE id = $1', [f.a.cash]);
    const adv = await as(f.staff, (db) => Adv.createAdvance(db, f.a.id, { contactId: b2c, amount: '575.00', date: '2026-11-03', payment: { accountId: f.a.cash } }));
    const ea = await einvoiceOf(adv);
    expect(ea.kind).toBe('simplified');
    expect(ea.xml).toContain('<cbc:InvoiceTypeCode name="0200000">386</cbc:InvoiceTypeCode>');
    expect((await as(f.staff, (db) => E.submit(db, ea.id))).status).toBe('reported');
    const fin = await as(f.staff, (db) => S.saveDraft(db, f.a.id, { type: 'invoice', contactId: b2c, issueDate: '2026-11-03',
      lines: [{ description: 'Room 101, 2 nights', quantity: '2', unitPrice: '500.00', accountId: f.a.sales, vatCode: 'standard' }] }));
    await as(f.staff, (db) => Adv.deduct(db, fin, adv));
    await as(f.staff, (db) => S.issueDocument(db, fin));
    const ef = await einvoiceOf(fin);
    expect(ef.xml).toContain('<cbc:PrepaidAmount currencyID="SAR">575.00</cbc:PrepaidAmount><cbc:PayableAmount currencyID="SAR">575.00</cbc:PayableAmount>');
    const num = (await owner.query('SELECT number FROM documents WHERE id = $1', [adv])).rows[0].number;
    expect(ef.xml).toContain(`<cac:DocumentReference><cbc:ID>${num}</cbc:ID><cbc:IssueDate>2026-11-03</cbc:IssueDate>`);
    expect(Number(ef.icv)).toBe(Number(ea.icv) + 1);
    expect(ef.pih).toBe(ea.invoice_hash);
    expect((await as(f.staff, (db) => E.submit(db, ef.id))).status).toBe('reported');
  });
});

describe('Demo sites', () => {
  it('OUTSIDE_CALLS=off: connecting a device is refused before anything is sent to ZATCA', async () => {
    process.env.OUTSIDE_CALLS = 'off';
    try {
      await expect(as(f.staff, (db) => E.onboard(db, f.a.id, { environment: 'simulation', otp: '123456' }))).rejects.toMatchObject({ status: 403, key: 'err.outsideOff' });
    } finally { delete process.env.OUTSIDE_CALLS; }
  });
});

describe('Renewing the certificate and the warning before it ends (0054)', () => {
  const active = async () => (await owner.query(`SELECT * FROM einvoice_devices WHERE company_id = $1 AND status = 'active'`, [f.a.id])).rows[0];

  it('Production cannot be connected unless the host switched it on', async () => {
    await expect(as(f.staff, (db) => E.onboard(db, f.a.id, { environment: 'production', otp: '123345' }))).rejects.toThrow(/Production is switched off/);
    expect((await as(f.staff, (db) => E.overview(db, f.a.id))).productionAllowed).toBe(false);
  });

  it('is refused while e-invoices signed with the old key are waiting, and with a wrong one-time password', async () => {
    const before = await active();
    await invoice(f.a, b2b);
    await expect(as(f.staff, (db) => E.renew(db, before.id, { otp: '123345' }))).rejects.toThrow(/waiting/);
    await as(f.staff, (db) => E.submitPending(db, f.a.id));   // everything left waiting by the tests above is sent
    expect((await owner.query(`SELECT count(*)::int AS n FROM einvoices WHERE device_id = $1 AND status = 'pending'`, [before.id])).rows[0].n).toBe(0);
    await expect(as(f.staff, (db) => E.renew(db, before.id, { otp: '111111' }))).rejects.toThrow(/did not accept/);
    await expect(as(f.a.clientViewer, (db) => E.renew(db, before.id, { otp: '123345' }))).rejects.toThrow();
    mode = 'otherKey';
    try { await expect(as(f.staff, (db) => E.renew(db, before.id, { otp: '123345' }))).rejects.toThrow(/old certificate was kept/); } finally { mode = 'ok'; }
    expect(await active()).toMatchObject({ private_key_enc: before.private_key_enc, production_token: before.production_token, renewed_at: null });
  });

  it('keeps the device and its chain: the next invoice follows the last one and is signed with the new key', async () => {
    const before = await active();
    const r = await as(f.staff, (db) => E.renew(db, before.id, { otp: '123345' }));
    const after = await active();
    expect(r.certValidTo).not.toBeNull();
    expect(after.id).toBe(before.id);
    expect([after.icv, after.last_hash, after.serial, after.environment]).toEqual([before.icv, before.last_hash, before.serial, before.environment]);
    expect(after.private_key_enc).not.toBe(before.private_key_enc);
    expect(after.production_token).not.toBe(before.production_token);
    expect(after.renewed_at).not.toBeNull();
    expect(Z.certMatchesKey(Z.certInfo(after.production_token), Z.keyFrom(decryptSecret('test-key', after.private_key_enc)))).toBe(true);
    const call = calls.filter((c) => c.url.endsWith('/production/csids')).at(-1)!;
    expect(call.headers.OTP).toBe('123345');
    const doc = await invoice(f.a, b2b);
    const e = await einvoiceOf(doc);
    expect(e).toMatchObject({ device_id: before.id, icv: String(Number(before.icv) + 1), pih: before.last_hash });
    expect((await as(f.staff, (db) => E.submit(db, e.id))).status).toBe('cleared');
  });

  it('the key never changes any other way, and people cannot mark a device as warned or renewed', async () => {
    const d = await active();
    await expect(as(f.staff, (db) => db.query(`UPDATE einvoice_devices SET private_key_enc = 'x' WHERE id = $1`, [d.id]))).rejects.toThrow(/keeps its key/);
    await expect(as(f.staff, (db) => db.query(`UPDATE einvoice_devices SET environment = 'production' WHERE id = $1`, [d.id]))).rejects.toThrow(/keeps its key/);
    await as(f.staff, (db) => db.query(`UPDATE einvoice_devices SET cert_warned_for = cert_valid_to, renewed_at = NULL WHERE id = $1`, [d.id]));
    expect(await active()).toMatchObject({ cert_warned_for: null });
    expect((await active()).renewed_at).not.toBeNull();
  });

  it('30 days before the end: a notice in the app and one email to the Administrators, once per certificate', async () => {
    const d = await active();
    const days = (await as(f.staff, (db) => E.devices(db, f.a.id))).find((x: { id: string }) => x.id === d.id).certDaysLeft;
    expect(days).toBeGreaterThan(0); expect(days).toBeLessThanOrEqual(30);
    const notes = await as(f.staff, (db) => notifications(db, f.a.id));
    expect(notes.find((n) => n.kind === 'einvoiceCert')).toMatchObject({ module: 'Settings', sub: 'zatca-integration', params: { days } });
    const only = (id: string) => id === f.a.id;
    const sent = await sendCertWarnings(owner, new Date(), 'https://books.example.com', only);
    expect(sent).toBeGreaterThan(0);
    const mail = (await owner.query(`SELECT subject, body_text FROM email_outbox WHERE company_id = $1 ORDER BY created_at DESC LIMIT 1`, [f.a.id])).rows[0];
    expect(mail.subject).toMatch(/Renew the ZATCA certificate/);
    expect(mail.body_text).toMatch(/Settings\/zatca-integration/);
    expect(await sendCertWarnings(owner, new Date(), 'https://books.example.com', only)).toBe(0);
    // After a renewal the new certificate is warned about afresh (a new expiry date).
    await as(f.staff, (db) => E.renew(db, d.id, { otp: '123345' }));
    expect((await active()).cert_warned_for).toBeNull();
  });

  // A certificate that runs out while e-invoices are still waiting used to lock the company out completely:
  // ZATCA refuses the login so the invoices can never be sent, and renewal refuses because invoices are waiting.
  // Nothing could be invoiced again, and there was no way out from inside the app.
  describe('A certificate that expires with e-invoices still waiting', () => {
    it('renews even though invoices are waiting, because those invoices can never be sent with the old key', async () => {
      const d = await active();
      const doc = await invoice(f.a, b2b);
      const e = await einvoiceOf(doc);
      mode = 'expired';
      try {
        const r = await as(f.staff, (db) => E.submit(db, e.id));
        expect(r.status).toBe('pending');          // ZATCA refuses the login; the invoice keeps waiting
        await owner.query(`UPDATE einvoice_devices SET cert_valid_to = now() - interval '1 day' WHERE id = $1`, [d.id]);
        mode = 'ok';                               // the renewal call itself still works: it uses the one-time password
        const out = await as(f.staff, (db) => E.renew(db, d.id, { otp: '123345' }));
        expect(out.certValidTo).not.toBeNull();
        expect(out.resigned).toBe(1);
      } finally { mode = 'ok'; }
    });

    it('re-signs the waiting invoice with the new certificate, leaving the chain exactly where it was', async () => {
      const d = await active();
      const before = (await owner.query(`SELECT * FROM einvoices WHERE device_id = $1 AND status = 'pending' ORDER BY icv`, [d.id])).rows[0];
      expect(before).toBeTruthy();
      // The invoice hash covers the invoice WITHOUT its signature and QR, so re-signing cannot move the chain.
      expect(before.invoice_hash).toBeTruthy();
      const certInXml = (xml: string) => /<ds:X509Certificate>([^<]+)</.exec(xml)![1]!;
      // The certificate carried in the signature must be the device's CURRENT one: the new key, after the renewal.
      expect(Z.certMatchesKey(Z.certInfo(Buffer.from(certInXml(before.xml)).toString('base64')), Z.keyFrom(decryptSecret('test-key', d.private_key_enc)))).toBe(true);
      expect(X.invoiceHash(before.xml).base64).toBe(before.invoice_hash);
      expect(before.resigned_at).not.toBeNull();
    });

    it('the re-signed invoice is then accepted, and the next invoice carries on from it', async () => {
      const d = await active();
      const waiting = (await owner.query(`SELECT * FROM einvoices WHERE device_id = $1 AND status = 'pending' ORDER BY icv`, [d.id])).rows[0];
      expect((await as(f.staff, (db) => E.submit(db, waiting.id))).status).toBe('cleared');
      const next = await einvoiceOf(await invoice(f.a, b2b));
      expect(next).toMatchObject({ device_id: d.id, icv: String(Number(waiting.icv) + 1), pih: waiting.invoice_hash });
      expect((await as(f.staff, (db) => E.submit(db, next.id))).status).toBe('cleared');
    });

    it('a healthy certificate still has to send what is waiting before it may be renewed', async () => {
      const d = await active();
      await invoice(f.a, b2b);                      // waiting, and the certificate is fine
      expect(Number((await owner.query('SELECT ceil(extract(epoch FROM cert_valid_to - now()) / 86400)::int AS n FROM einvoice_devices WHERE id = $1', [d.id])).rows[0].n)).toBeGreaterThan(0);
      await expect(as(f.staff, (db) => E.renew(db, d.id, { otp: '123345' }))).rejects.toThrow(/waiting/);
      await as(f.staff, (db) => E.submitPending(db, f.a.id));
    });

    it('an e-invoice the authority has answered for is never re-signed, and a re-sign can never change the invoice', async () => {
      const d = await active();
      const done = (await owner.query(`SELECT * FROM einvoices WHERE device_id = $1 AND status IN ('cleared', 'reported') ORDER BY icv DESC`, [d.id])).rows[0];
      await expect(as(f.staff, (db) => db.query(`UPDATE einvoices SET xml = xml || ' ' WHERE id = $1`, [done.id]))).rejects.toThrow(/never changed|final/);
      const doc = await invoice(f.a, b2b);
      const e = await einvoiceOf(doc);
      // Even while it waits, the invoice itself is fixed: only the signature may be redone, never the content.
      await expect(as(f.staff, (db) => db.query(`UPDATE einvoices SET xml = $2, invoice_hash = 'other' WHERE id = $1`, [e.id, e.xml]))).rejects.toThrow(/never changed/);
      await expect(as(f.staff, (db) => db.query(`UPDATE einvoices SET icv = icv + 1 WHERE id = $1`, [e.id]))).rejects.toThrow(/never changed/);
      await as(f.staff, (db) => E.submitPending(db, f.a.id));
    });
  });

  // A database restored onto a server set up with a different ENCRYPTION_KEY used to fail with an unexplained
  // error. The key is kept outside the backups on purpose, so an operator must be told exactly what is wrong.
  it('a secret that will not decrypt says the encryption key is the wrong one', () => {
    const boxed = encryptSecret('the-real-key', 'a device private key');
    expect(decryptSecret('the-real-key', boxed)).toBe('a device private key');
    expect(() => decryptSecret('a-different-key', boxed)).toThrow(SecretUnreadable);
    const asHttp = toHttpError(new SecretUnreadable());
    expect(asHttp.status).toBe(500);
    expect(asHttp.key).toBe('err.secretKey');
    expect(asHttp.message).toMatch(/different ENCRYPTION_KEY/);
  });
});

// Production is allowed per company: the host switch (ZATCA_PRODUCTION) AND the platform owner's allowance for that one company.
describe('Production is allowed per company', () => {
  const connect = (co: Company, who: string) => as(who, (db) => E.onboard(db, co.id, { environment: 'production', otp: '123345', name: 'EGS-Prod' }));
  const prodCalls = () => calls.filter((c) => /compliance/.test(c.url)).length;
  const allowedFor = (co: Company, who: string) => as(who, async (db) => (await E.overview(db, co.id)).productionAllowed);

  it('is off for every company by default, even with the host switch on, and nothing is sent to ZATCA', async () => {
    E.configureEInvoicing({ allowProduction: true });
    try {
      expect((await as(f.staff, (db) => E.getSettings(db, f.a.id))).productionAllowed).toBe(false);
      expect(await allowedFor(f.a, f.staff)).toBe(false);
      const before = prodCalls();
      await expect(connect(f.a, f.staff)).rejects.toThrow(/switched off/);
      expect(prodCalls()).toBe(before);
    } finally { E.configureEInvoicing({ allowProduction: false }); }
  });

  it('only the platform owner can allow it; a partner, staff and a client cannot', async () => {
    for (const who of [f.partner, f.staff, f.a.clientViewer]) await expect(as(who, (db) => E.setProductionAllowed(db, f.a.id, true))).rejects.toThrow();
    expect((await owner.query('SELECT production_allowed FROM einvoice_settings WHERE company_id = $1', [f.a.id])).rows[0]?.production_allowed ?? false).toBe(false);
    // saving the ordinary settings never changes it, whatever the request says
    await as(f.staff, (db) => E.saveSettings(db, f.a.id, { district: 'Al Olaya', productionAllowed: true } as never));
    expect((await owner.query('SELECT production_allowed FROM einvoice_settings WHERE company_id = $1', [f.a.id])).rows[0].production_allowed).toBe(false);
    // and a direct write from a company user is refused by the database
    await expect(as(f.staff, (db) => db.query('UPDATE einvoice_settings SET production_allowed = true WHERE company_id = $1', [f.a.id]))).rejects.toThrow(/platform owner/);
  });

  it('allowing it for one company does not allow it for another, and the host switch still has to be on', async () => {
    await as(f.platformOwner, (db) => E.setProductionAllowed(db, f.a.id, true));
    try {
      expect((await owner.query('SELECT production_allowed FROM einvoice_settings WHERE company_id = $1', [f.a.id])).rows[0].production_allowed).toBe(true);
      expect(await allowedFor(f.a, f.staff)).toBe(false);                    // host switch off: still refused
      await expect(connect(f.a, f.staff)).rejects.toThrow(/switched off/);
      E.configureEInvoicing({ allowProduction: true });
      expect(await allowedFor(f.a, f.staff)).toBe(true);
      expect(await allowedFor(f.b, f.partner)).toBe(false);                  // the other company stays off
      await expect(connect(f.b, f.partner)).rejects.toThrow();
      expect((await owner.query('SELECT 1 FROM einvoice_settings WHERE company_id = $1 AND production_allowed', [f.b.id])).rows).toHaveLength(0);
    } finally {
      E.configureEInvoicing({ allowProduction: false });
      await as(f.platformOwner, (db) => E.setProductionAllowed(db, f.a.id, false));
    }
    expect(await allowedFor(f.a, f.staff)).toBe(false);
  });

  it('the change is in the audit log', async () => {
    await as(f.platformOwner, (db) => E.setProductionAllowed(db, f.a.id, true));
    await as(f.platformOwner, (db) => E.setProductionAllowed(db, f.a.id, false));
    const n = (await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE company_id = $1 AND table_name = 'einvoice_settings'`, [f.a.id])).rows[0].n;
    expect(n).toBeGreaterThan(1);
  });
});

describe('ZATCA sandbox stamping and the simulation rehearsal (0170)', () => {
  const counts = async () => ({
    docs: (await owner.query('SELECT count(*)::int AS n FROM documents WHERE company_id = $1', [f.a.id])).rows[0].n,
    entries: (await owner.query('SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1', [f.a.id])).rows[0].n,
    einvoices: (await owner.query('SELECT count(*)::int AS n FROM einvoices WHERE company_id = $1', [f.a.id])).rows[0].n,
    deviceIcv: (await owner.query(`SELECT icv::int FROM einvoice_devices WHERE company_id = $1 AND status = 'active'`, [f.a.id])).rows[0].icv,
  });
  const line = { description: 'Test item', quantity: '2', unitPrice: '50.00', vatCode: 'standard' };
  const buyerB2b = { buyerName: 'Gulf Steel', buyerVatNumber: '300075588700003', buyerStreet: 'King Fahd Road', buyerBuilding: '1234', buyerDistrict: 'Al Olaya', buyerCity: 'Riyadh', buyerPostalCode: '12345' };
  const send = (who: string, body: E.TestInvoiceInput) => as(who, (db) => E.sendTestInvoice(db, f.a.id, body));

  it('in the sandbox, whose production certificate is for no key of ours, invoices are stamped with the compliance certificate and a B2C invoice is reported', async () => {
    const id = await as(f.staff, (db) => E.onboard(db, f.a.id, { environment: 'sandbox', otp: '123345', name: 'EGS-SandboxStamp' }));
    mode = 'otherKey';
    try { expect((await as(f.staff, (db) => E.finishOnboarding(db, id))).status).toBe('active'); } finally { mode = 'ok'; }
    const d = (await owner.query('SELECT stamp_certificate, compliance_token, production_token FROM einvoice_devices WHERE id = $1', [id])).rows[0];
    expect(d.stamp_certificate).toBe(d.compliance_token);
    expect(d.production_token).toBe(token);                                  // ZATCA's sample certificate, kept only to log in
    const doc = await invoice(f.a, b2c);
    const e = await einvoiceOf(doc);
    expect(e.kind).toBe('simplified');
    expect(X.readQr(e.qr)[8]).toEqual(Z.certInfo(d.stamp_certificate).publicKeyDer);   // the QR names the device's own key, so ZATCA can check it
    expect((await as(f.staff, (db) => E.submit(db, e.id))).status).toBe('reported');
  });

  it('simulation: a real invoice is issued in the books but never sent to ZATCA, and the company is told so', async () => {
    const id = await as(f.staff, (db) => E.onboard(db, f.a.id, { environment: 'simulation', otp: '123345', name: 'EGS-Rehearsal' }));
    expect((await as(f.staff, (db) => E.finishOnboarding(db, id))).status).toBe('active');
    expect(await as(f.staff, (db) => E.zatcaMode(db, f.a.id))).toEqual({ mode: 'test', environment: 'simulation', sends: false });
    const before = calls.length;
    const doc = await invoice(f.a, b2b);
    expect(await einvoiceOf(doc)).toBeUndefined();
    expect(calls.length).toBe(before);                                       // not a single call to ZATCA
    expect((await owner.query('SELECT status::text FROM documents WHERE id = $1', [doc])).rows[0].status).toBe('issued');
  });

  it('a test invoice goes to the simulation stage and leaves no trace in the books: no document, entry, e-invoice or counter', async () => {
    const before = await counts();
    const sent = calls.length;
    const c2 = await send(f.partner, { kind: 'simplified', type: 'invoice', lines: [line] });
    expect(c2).toMatchObject({ number: 'TEST-1', kind: 'simplified', environment: 'simulation', outcome: 'accepted' });
    expect(c2.summary).toContain('115.00');
    const b2bRun = await send(f.partner, { kind: 'standard', type: 'invoice', ...buyerB2b, lines: [line, { ...line, description: 'Export freight', vatCode: 'zero' }] });
    expect(b2bRun).toMatchObject({ number: 'TEST-2', kind: 'standard', outcome: 'accepted' });
    expect(b2bRun.summary).toContain('215.00');                              // 100 + 15 VAT, and 100 at zero
    const note = await send(f.partner, { kind: 'simplified', type: 'credit_note', refersTo: 'INV-1', reason: 'Returned goods', lines: [line] });
    expect(note).toMatchObject({ number: 'TEST-3', docType: 'credit_note', outcome: 'accepted' });
    const urls = calls.slice(sent).map((c) => new URL(c.url).pathname);
    expect(urls).toEqual(['/e-invoicing/simulation/invoices/reporting/single', '/e-invoicing/simulation/invoices/clearance/single', '/e-invoicing/simulation/invoices/reporting/single']);
    expect(await counts()).toEqual(before);                                  // nothing was saved or counted
    const log = await as(f.partner, (db) => E.testRuns(db, f.a.id));
    expect(log.map((r) => r.number)).toEqual(['TEST-3', 'TEST-2', 'TEST-1']);
    expect(log.every((r) => r.environment === 'simulation')).toBe(true);
  });

  it('what ZATCA rejects is shown and logged; a note needs the invoice it refers to; a business invoice needs a full buyer', async () => {
    const r = await send(f.partner, { kind: 'simplified', type: 'invoice', lines: [{ ...line, description: 'Reject Me' }] });
    expect(r.outcome).toBe('rejected');
    expect(r.errors.join(' ')).toContain('BR-KSA-63');
    await expect(send(f.partner, { kind: 'simplified', type: 'debit_note', lines: [line] })).rejects.toThrow(/invoice this note refers to/);
    await expect(send(f.partner, { kind: 'standard', type: 'invoice', buyerName: 'No VAT Co', buyerVatNumber: '12', lines: [line] })).rejects.toThrow(/15 digits/);
    await expect(send(f.partner, { kind: 'standard', type: 'invoice', ...buyerB2b, buyerPostalCode: '', lines: [line] })).rejects.toThrow(/national address/);
    await expect(send(f.partner, { kind: 'simplified', type: 'invoice', lines: [{ ...line, quantity: '0' }] })).rejects.toThrow(/quantity/);
    await expect(send(f.partner, { kind: 'simplified', type: 'invoice', lines: [] })).rejects.toThrow(/between 1 and 20 lines/);
  });

  it('only the company Administrator sends test invoices, and another company sees none of them', async () => {
    await expect(send(f.staff, { kind: 'simplified', type: 'invoice', lines: [line] })).rejects.toThrow(/Administrator/);
    expect(await as(f.partner, (db) => E.testRuns(db, f.b.id))).toEqual([]);
    await expect(as(f.a.clientViewer, (db) => db.query(`INSERT INTO einvoice_test_runs (company_id, device_id, environment, kind, doc_type, number, icv, invoice_hash, outcome, summary)
      SELECT company_id, id, environment, 'simplified', 'invoice', 'TEST-X', 99, 'x', 'accepted', 'x' FROM einvoice_devices WHERE company_id = $1 AND status = 'active'`, [f.a.id]))).rejects.toThrow();
    await expect(owner.query(`UPDATE einvoice_test_runs SET outcome = 'rejected' WHERE company_id = $1`, [f.a.id])).rejects.toThrow();   // a log row is never changed
  });
});
