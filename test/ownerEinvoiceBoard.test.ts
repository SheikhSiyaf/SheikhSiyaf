// The owner's ZATCA board and connecting a device for a customer (db/migrations/0166, src/books/ownerEinvoiceService.ts).
// ZATCA is a stand-in here (the same openssl CA as the sender test); nothing is sent anywhere.
import { describe, it, expect, beforeAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { app, as, owner, seed, type Fixture } from './helpers.js';
import { withSystem } from '../src/db/session.js';
import * as E from '../src/books/einvoiceService.js';
import * as O from '../src/books/ownerEinvoiceService.js';
import type { Fetch } from '../src/einvoice/zatca/api.js';

let f: Fixture, caDir: string, issued: string;
const reply = (status: number, body: unknown) => ({ status, text: async () => JSON.stringify(body) });
function issueFor(csrBase64: string): string {
  const csr = path.join(caDir, 'r.pem'), out = path.join(caDir, 'i.pem');
  writeFileSync(csr, Buffer.from(csrBase64, 'base64').toString('utf8'));
  execFileSync('openssl', ['x509', '-req', '-in', csr, '-CA', path.join(caDir, 'c.pem'), '-CAkey', path.join(caDir, 'k.pem'), '-CAcreateserial', '-days', '30', '-out', out], { stdio: 'pipe' });
  return Buffer.from(readFileSync(out, 'utf8').replace(/-----[^-]+-----|\s/g, '')).toString('base64');
}
const seen: string[] = [];
const fakeZatca: Fetch = async (url, init) => {
  const body = init.body ? JSON.parse(init.body) : {};
  const p = new URL(url).pathname.replace('/e-invoicing/developer-portal', '');
  seen.push(p);
  if (p === '/compliance') {
    if ((init.headers as Record<string, string>)?.OTP === '000000') return reply(400, { message: 'invalid OTP' });
    issued = issueFor(body.csr); return reply(200, { requestID: 1, binarySecurityToken: issued, secret: 's' });
  }
  if (p === '/production/csids') return reply(200, { requestID: 2, binarySecurityToken: issued, secret: 'p' });
  if (p === '/compliance/invoices') return reply(200, { validationResults: { status: 'PASS', warningMessages: [], errorMessages: [] }, reportingStatus: 'REPORTED' });
  return reply(404, {});
};
const ownerId = () => f.platformOwner;
const board = () => as(f.platformOwner, (db) => O.board(db));
const rowOf = async (companyId: string) => (await board()).find((r) => r.companyId === companyId)!;
const grant = (hours?: number) => as(f.staff, (db) => O.grantSupport(db, f.a.id, hours));
const systemUser = async () => (await owner.query(`SELECT system_user_id() AS id`)).rows[0].id as string;

beforeAll(async () => {
  f = await seed();
  caDir = mkdtempSync(path.join(tmpdir(), 'board-'));
  execFileSync('openssl', ['ecparam', '-name', 'secp256k1', '-genkey', '-noout', '-out', path.join(caDir, 'k.pem')]);
  execFileSync('openssl', ['req', '-new', '-x509', '-key', path.join(caDir, 'k.pem'), '-subj', '/DC=local/DC=gov/DC=extgazt/CN=TSZEINVOICE-SubCA-1', '-days', '30', '-out', path.join(caDir, 'c.pem')]);
  E.configureEInvoicing({ encryptionKey: 'test-key', fetch: fakeZatca });
  await as(f.staff, (db) => E.saveSettings(db, f.a.id, { street: 'Olaya Street', buildingNumber: '1234', district: 'Al Olaya', postalCode: '12345' }));
});

describe('what needs the owner\'s attention', () => {
  const base = { enabled: true, deviceStatus: 'active', certDaysLeft: 200, rejected30d: 0, pending: 0, oldestPendingHours: null };
  it('is ordered: an expired certificate, failed checks, rejections, a long wait, a certificate ending soon, not connected, then fine', () => {
    expect(O.attentionOf(base)).toBe('ok');
    expect(O.attentionOf({ ...base, certDaysLeft: -1 })).toBe('cert_expired');
    expect(O.attentionOf({ ...base, deviceStatus: 'checks_failed', certDaysLeft: null })).toBe('checks_failed');
    expect(O.attentionOf({ ...base, rejected30d: 2 })).toBe('rejected');
    expect(O.attentionOf({ ...base, pending: 3, oldestPendingHours: 13 })).toBe('waiting');
    expect(O.attentionOf({ ...base, pending: 3, oldestPendingHours: 2 })).toBe('ok');           // a short wait is normal
    expect(O.attentionOf({ ...base, certDaysLeft: 12 })).toBe('cert_soon');
    expect(O.attentionOf({ ...base, deviceStatus: null, certDaysLeft: null, enabled: false })).toBe('not_connected');
    expect(O.attentionOf({ ...base, certDaysLeft: -1, rejected30d: 5 })).toBe('cert_expired');
  });
});

describe('the board', () => {
  it('is only for the platform owner', async () => {
    for (const who of [f.admin, f.partner, f.staff, f.a.clientAccountant]) await expect(as(who, (db) => O.board(db))).rejects.toThrow(/platform owner/);
  });
  it('lists the Saudi companies with where each stands, and a company with no device is "not connected"', async () => {
    const r = await rowOf(f.a.id);
    expect(r).toMatchObject({ enabled: false, environment: null, deviceStatus: null, accepted30d: 0, rejected30d: 0, pending: 0, attention: 'not_connected' });
  });
  it('shows no invoice numbers, customers or amounts', async () => {
    expect(Object.keys(await rowOf(f.a.id)).sort()).toEqual(['accepted30d', 'attention', 'certDaysLeft', 'certValidTo', 'company', 'companyId', 'deviceStatus', 'enabled', 'environment', 'firm', 'lastError', 'lastSubmittedAt',
      'oldestPendingHours', 'pending', 'rejected30d', 'supportUntil']);
  });
});

describe('the customer switches support connecting on and off', () => {
  it('only people who set up e-invoicing can, for 1 hour to 7 days', async () => {
    await expect(as(f.a.clientViewer, (db) => O.grantSupport(db, f.a.id, 24))).rejects.toBeTruthy();
    await expect(as(f.b.clientAccountant, (db) => O.grantSupport(db, f.a.id, 24))).rejects.toBeTruthy();
    for (const h of [0, 169, 1.5, 'x']) await expect(grant(h as number)).rejects.toMatchObject({ key: 'err.supportHours' });
    const g = await grant(24);
    expect(new Date(g.expiresAt).getTime() - Date.now()).toBeGreaterThan(23.9 * 3600_000);
    expect((await as(f.a.clientAccountant, (db) => O.supportStatus(db, f.a.id))).active).toMatchObject({ grantedBy: expect.any(String) });
    expect((await as(f.b.clientAccountant, (db) => O.supportStatus(db, f.a.id))).active).toBeNull();      // another company sees nothing
    expect((await rowOf(f.a.id)).supportUntil).toBeTruthy();
  });
  it('switching it off stops it at once, and a grant is never edited back on or deleted', async () => {
    expect(await as(f.staff, (db) => O.revokeSupport(db, f.a.id))).toEqual({ stopped: 1 });
    expect(await as(f.staff, (db) => O.revokeSupport(db, f.a.id))).toEqual({ stopped: 0 });
    expect((await rowOf(f.a.id)).supportUntil).toBeNull();
    await expect(owner.query(`UPDATE einvoice_support_grants SET revoked_at = NULL, revoked_by = NULL WHERE company_id = $1`, [f.a.id])).rejects.toThrow(/already switched off/);
    await expect(owner.query(`DELETE FROM einvoice_support_grants WHERE company_id = $1`, [f.a.id])).rejects.toThrow(/never deleted/);
    await expect(owner.query(`UPDATE einvoice_support_grants SET expires_at = expires_at + interval '1 day' WHERE company_id = $1`, [f.a.id])).rejects.toThrow();
    await expect(owner.query(`INSERT INTO einvoice_support_grants (company_id, granted_by, expires_at) VALUES ($1, $2, now() + interval '8 days')`, [f.a.id, f.staff])).rejects.toThrow(/expires_at|check/);
  });
});

describe('connecting for the customer', () => {
  it('is refused with no grant, and nothing is written', async () => {
    await expect(O.assistConnect(app, ownerId(), f.a.id, { environment: 'sandbox', otp: '123456' })).rejects.toMatchObject({ key: 'err.supportNeeded' });
    expect((await owner.query(`SELECT count(*)::int AS n FROM einvoice_devices WHERE company_id = $1`, [f.a.id])).rows[0].n).toBe(0);
    expect(seen).not.toContain('/compliance');                                                    // ZATCA was not even asked
  });
  it('a wrong code is refused with ZATCA\'s answer, and the attempt is in the customer\'s log', async () => {
    await grant(24);
    await expect(O.assistConnect(app, ownerId(), f.a.id, { environment: 'sandbox', otp: '000000' })).rejects.toMatchObject({ key: 'err.zatcaOtp' });
    const log = (await as(f.a.clientAccountant, (db) => O.supportStatus(db, f.a.id))).log;
    expect(log.map((l: { action: string; outcome: string; detail: string }) => [l.action, l.outcome, l.detail])).toEqual([['connect', 'failed', 'err.zatcaOtp']]);
    expect((await owner.query(`SELECT count(*)::int AS n FROM einvoice_devices WHERE company_id = $1`, [f.a.id])).rows[0].n).toBe(0);
  });
  it('with the customer\'s grant and their code the device is connected and made active, as the automatic sender, and the board follows', async () => {
    const { id } = await O.assistConnect(app, ownerId(), f.a.id, { environment: 'sandbox', otp: '123456' });
    const d = (await owner.query(`SELECT status, environment, created_by FROM einvoice_devices WHERE id = $1`, [id])).rows[0];
    expect(d).toMatchObject({ status: 'compliance', environment: 'sandbox', created_by: await systemUser() });
    const r = await O.assistFinish(app, ownerId(), f.a.id, id);
    expect(r.status).toBe('active');
    expect((await owner.query(`SELECT enabled FROM einvoice_settings WHERE company_id = $1`, [f.a.id])).rows[0].enabled).toBe(true);
    const log = (await as(f.a.clientAccountant, (db) => O.supportStatus(db, f.a.id))).log;
    expect(log.map((l: { action: string; outcome: string }) => [l.action, l.outcome])).toEqual([['finish', 'ok'], ['connect', 'ok'], ['connect', 'failed']]);
    expect((await owner.query(`SELECT performed_by FROM einvoice_assist_log WHERE company_id = $1 AND outcome = 'ok' LIMIT 1`, [f.a.id])).rows[0].performed_by).toBe(ownerId());
    expect(await rowOf(f.a.id)).toMatchObject({ enabled: true, environment: 'sandbox', deviceStatus: 'active', attention: 'cert_soon' });   // the stand-in CA gives a 30 day certificate
    expect((await rowOf(f.a.id)).certDaysLeft).toBeGreaterThan(20);
  });
  it('a device that is not this company\'s cannot be finished through another company', async () => {
    await expect(O.assistFinish(app, ownerId(), f.a.id, '00000000-0000-4000-8000-000000000000')).rejects.toMatchObject({ key: 'err.notFound' });
  });
  it('stops when the customer switches it off, and when the grant runs out', async () => {
    await as(f.staff, (db) => O.revokeSupport(db, f.a.id));
    await expect(O.assistConnect(app, ownerId(), f.a.id, { environment: 'sandbox', otp: '123456' })).rejects.toMatchObject({ key: 'err.supportNeeded' });
    await grant(1);
    await owner.query(`ALTER TABLE einvoice_support_grants DISABLE TRIGGER einvoice_support_grants_change`);
    await owner.query(`UPDATE einvoice_support_grants SET granted_at = now() - interval '3 hours', expires_at = now() - interval '2 hours' WHERE company_id = $1 AND revoked_at IS NULL`, [f.a.id]);
    await owner.query(`ALTER TABLE einvoice_support_grants ENABLE TRIGGER einvoice_support_grants_change`);
    await expect(O.assistConnect(app, ownerId(), f.a.id, { environment: 'sandbox', otp: '123456' })).rejects.toMatchObject({ key: 'err.supportNeeded' });
  });
});

describe('what the connecting session can reach', () => {
  it('sees nothing of the company without a grant, even when it asks', async () => {
    expect((await withSystem(app, f.a.id, 'einvoice_assist', (db) => db.query(`SELECT count(*)::int AS n FROM einvoice_devices`))).rows[0].n).toBe(0);
    expect((await withSystem(app, f.a.id, 'einvoice_assist', (db) => db.query(`SELECT count(*)::int AS n FROM accounts`))).rows[0].n).toBe(0);
  });
  it('with a grant it may write that company\'s device and settings and nothing else', async () => {
    await grant(1);
    await owner.query(`INSERT INTO contacts (company_id, name, is_customer) VALUES ($1, 'Some customer', true)`, [f.a.id]);
    const w = (sql: string, params: unknown[] = []) => withSystem(app, f.a.id, 'einvoice_assist', (db) => db.query(sql, params));
    await expect(w(`UPDATE contacts SET name = 'Changed' WHERE company_id = $1`, [f.a.id])).rejects.toThrow(/automatic sender only/);
    await expect(w(`UPDATE accounts SET name = 'Changed' WHERE company_id = $1`, [f.a.id])).rejects.toThrow(/automatic sender only/);
    await expect(w(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, '9999', 'X', 'expense')`, [f.a.id])).rejects.toThrow(/automatic sender only/);
    await expect(w(`UPDATE einvoice_settings SET street = 'New Street' WHERE company_id = $1`, [f.a.id])).resolves.toBeTruthy();       // its own settings: allowed
    await expect(w(`UPDATE einvoice_settings SET street = 'Other' WHERE company_id = $1`, [f.b.id])).resolves.toMatchObject({ rowCount: 0 });   // another company's: not even visible
    await expect(w(`INSERT INTO einvoice_devices (company_id, environment, name, serial, branch, private_key_enc, csr, created_by) VALUES ($1, 'sandbox', 'x', 'y', 'z', 'k', 'c', system_user_id())`, [f.b.id])).rejects.toBeTruthy();
    expect((await owner.query(`SELECT name FROM contacts WHERE company_id = $1 AND name = 'Some customer'`, [f.a.id])).rowCount).toBe(1);
  });
  it('the customer\'s own people cannot write the support log, and nobody changes or deletes it', async () => {
    await expect(as(f.a.clientAccountant, (db) => db.query(`INSERT INTO einvoice_assist_log (company_id, performed_by, action, outcome) VALUES ($1, $2, 'connect', 'ok')`, [f.a.id, f.a.clientAccountant]))).rejects.toBeTruthy();
    await expect(owner.query(`UPDATE einvoice_assist_log SET outcome = 'ok' WHERE company_id = $1`, [f.a.id])).rejects.toThrow(/never changed or deleted/);
    await expect(owner.query(`DELETE FROM einvoice_assist_log WHERE company_id = $1`, [f.a.id])).rejects.toThrow(/never changed or deleted/);
  });
});
