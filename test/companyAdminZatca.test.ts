// The Administrator of a company that runs its own books can connect the company to ZATCA (db/migrations/0148): the
// national address, connecting with the one-time password, renewing, and the numbers of e-invoices. The books stay out
// of reach, and no other Administrator (another customer, or an accounting firm's) can do it.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { app as appPool, as, owner, seed, saCr, saVat, type Fixture } from './helpers.js';
import { buildServer } from '../src/api/server.js';
import { hashPassword } from '../src/auth/password.js';
import { hashInviteToken } from '../src/api/auth.js';
import * as E from '../src/books/einvoiceService.js';
import * as X from '../src/einvoice/zatca/xml.js';
import type { Fetch } from '../src/einvoice/zatca/api.js';

let f: Fixture;
let server: FastifyInstance;
let tenant: string, companyId: string, hamad: string, hamadId: string, ownerCookie: string, firmAdmin: string;
const PW = 'pw-123456';
let caDir: string, issued: string;

function issueFor(csrBase64: string): string {
  const csr = path.join(caDir, 'r.pem'), out = path.join(caDir, 'i.pem');
  writeFileSync(csr, Buffer.from(csrBase64, 'base64').toString('utf8'));
  execFileSync('openssl', ['x509', '-req', '-in', csr, '-CA', path.join(caDir, 'c.pem'), '-CAkey', path.join(caDir, 'k.pem'), '-CAcreateserial', '-days', '30', '-out', out], { stdio: 'pipe' });
  return Buffer.from(readFileSync(out, 'utf8').replace(/-----[^-]+-----|\s/g, '')).toString('base64');
}
const reply = (status: number, body: unknown) => ({ status, text: async () => JSON.stringify(body) });
const fakeZatca: Fetch = async (url, init) => {
  const body = init.body ? JSON.parse(init.body) : {};
  const p = new URL(url).pathname.replace('/e-invoicing/developer-portal', '');
  if (p === '/compliance') {
    if (init.headers.OTP !== '123345') return reply(400, { errors: ['Invalid-OTP'] });
    issued = issueFor(body.csr);
    return reply(200, { requestID: 1234567890, binarySecurityToken: issued, secret: 'compliance-secret' });
  }
  if (p === '/production/csids' && init.method === 'PATCH') {
    if (init.headers.OTP !== '123345') return reply(400, { errors: ['Invalid-OTP'] });
    return reply(200, { requestID: 30369, binarySecurityToken: issueFor(body.csr), secret: 'renewed-secret' });
  }
  if (p === '/production/csids') return reply(200, { requestID: 30368, binarySecurityToken: issued, secret: 'production-secret' });
  const xml = Buffer.from(body.invoice, 'base64').toString('utf8');
  if (X.invoiceHash(xml).base64 !== body.invoiceHash) return reply(400, { validationResults: { status: 'ERROR', errorMessages: [{ code: 'invalid-invoice-hash', message: 'hash mismatch' }] } });
  return reply(200, { validationResults: { status: 'PASS', warningMessages: [], errorMessages: [] }, reportingStatus: 'REPORTED' });
};

async function signInAs(email: string) {
  const r = await server.inject({ method: 'POST', url: '/api/login', payload: { email, password: PW } });
  expect(r.statusCode, r.body).toBe(200);
  return String(r.headers['set-cookie']).split(';')[0]!;
}
const call = (cookie: string, method: 'GET' | 'POST', url: string, payload?: object) => server.inject({ method, url, headers: { cookie }, payload });

beforeAll(async () => {
  f = await seed();
  const dir = caDir = mkdtempSync(path.join(tmpdir(), 'csid-'));
  execFileSync('openssl', ['ecparam', '-name', 'secp256k1', '-genkey', '-noout', '-out', path.join(dir, 'k.pem')]);
  execFileSync('openssl', ['req', '-new', '-x509', '-key', path.join(dir, 'k.pem'), '-subj', '/DC=local/DC=gov/DC=extgazt/CN=TSZEINVOICE-SubCA-1', '-days', '30', '-out', path.join(dir, 'c.pem')]);
  E.configureEInvoicing({ encryptionKey: 'test-key', fetch: fakeZatca, now: () => new Date('2026-11-03T11:40:40Z') });
  server = buildServer({ pool: appPool, sessionSecret: 'zatca-admin-secret' });
  const hash = await hashPassword(PW);
  for (const [k, id] of Object.entries({ owner: f.platformOwner, firmAdmin: f.admin })) {
    const e = (await owner.query('UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING email', [hash, id])).rows[0].email;
    if (k === 'owner') ownerCookie = await signInAs(e); else firmAdmin = await signInAs(e);
  }
  const r = await call(ownerCookie, 'POST', '/api/owner/tenants', { name: 'Desert Rose Trading', kind: 'company', adminName: 'Hamad', adminEmail: `hamad.${Date.now()}@example.com` });
  expect(r.statusCode, r.body).toBe(200);
  tenant = r.json().id;
  await owner.query('UPDATE users SET password_hash = $2 WHERE invite_token_hash = $1', [hashInviteToken(r.json().invite.token), hash]);
  const c = await server.inject({ method: 'POST', url: '/api/admin/companies', headers: { cookie: ownerCookie, 'x-acting-tenant': tenant }, payload: {
    company: { name: 'Desert Rose Trading', country: 'SA', industry: 'trading', crNumber: saCr(), legalForm: 'LLC', vatStatus: 'registered', vatNumber: saVat(), address: 'Olaya', city: 'Riyadh' },
    firstUser: { name: 'Ali Accountant', email: `ali.${Date.now()}@example.com` } } });
  expect(c.statusCode, c.body).toBe(200);
  companyId = c.json().id;
  hamadId = (await owner.query(`SELECT id FROM users WHERE firm_id = $1 AND kind = 'admin'`, [tenant])).rows[0].id;
  hamad = await signInAs(r.json().invite.email);
});
afterAll(async () => { await server.close(); });

describe("A company's own Administrator and ZATCA", () => {
  it('sees the e-invoicing overview of its own company: no device yet, and numbers only', async () => {
    const r = await call(hamad, 'GET', `/api/companies/${companyId}/einvoicing`);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ country: 'SA', vatStatus: 'registered', devices: [], counts: {} });
  });

  it('saves the national address, connects with the one-time password, and the device becomes active', async () => {
    const s = await call(hamad, 'POST', `/api/companies/${companyId}/einvoicing/settings`, { street: 'Olaya Street', buildingNumber: '1234', district: 'Al Olaya', postalCode: '12345' });
    expect(s.statusCode, s.body).toBe(200);
    const bad = await call(hamad, 'POST', `/api/companies/${companyId}/einvoicing/devices`, { environment: 'sandbox', otp: '000000', invoiceTypes: '1100' });
    expect(bad.statusCode).toBe(400);
    const d = await call(hamad, 'POST', `/api/companies/${companyId}/einvoicing/devices`, { environment: 'sandbox', otp: '123345', invoiceTypes: '1100', name: 'EGS-HQ', branch: 'Riyadh' });
    expect(d.statusCode, d.body).toBe(200);
    const fin = await call(hamad, 'POST', `/api/einvoicing/devices/${d.json().id}/finish`, {});
    expect(fin.statusCode, fin.body).toBe(200);
    const o = (await call(hamad, 'GET', `/api/companies/${companyId}/einvoicing`)).json();
    expect(o.devices).toHaveLength(1);
    expect(o.devices[0]).toMatchObject({ status: 'active', environment: 'sandbox', name: 'EGS-HQ' });
    expect(o.settings).toMatchObject({ enabled: true, street: 'Olaya Street' });
    expect(JSON.stringify(o)).not.toMatch(/private_key|secret/i);
  });

  it('renews the certificate with a new one-time password', async () => {
    const dev = (await call(hamad, 'GET', `/api/companies/${companyId}/einvoicing`)).json().devices[0];
    expect((await call(hamad, 'POST', `/api/einvoicing/devices/${dev.id}/renew`, { otp: '111111' })).statusCode).toBe(400);
    const r = await call(hamad, 'POST', `/api/einvoicing/devices/${dev.id}/renew`, { otp: '123345' });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ resigned: 0 });
  });

  it('still cannot read the books: no e-invoices, no documents', async () => {
    const n = await as(hamadId, async (db) => ({
      docs: (await db.query('SELECT count(*)::int AS n FROM documents')).rows[0].n,
      inv: (await db.query('SELECT count(*)::int AS n FROM einvoices')).rows[0].n,
      acc: (await db.query('SELECT count(*)::int AS n FROM accounts')).rows[0].n,
    }));
    expect(n).toEqual({ docs: 0, inv: 0, acc: 0 });
    expect((await call(hamad, 'GET', `/api/companies/${companyId}/einvoices`)).json()).toEqual([]);
  });

  it('cannot reach another customer\'s company', async () => {
    expect((await call(hamad, 'GET', `/api/companies/${f.a.id}/einvoicing`)).statusCode).toBe(404);
    expect((await call(hamad, 'POST', `/api/companies/${f.a.id}/einvoicing/settings`, { street: 'x' })).statusCode).toBe(404);
    expect((await call(hamad, 'POST', `/api/companies/${f.a.id}/einvoicing/devices`, { environment: 'sandbox', otp: '123345' })).statusCode).toBe(404);
  });
});

describe("An accounting firm's Administrator", () => {
  it('cannot connect or renew ZATCA for the firm\'s clients: that stays with the books team', async () => {
    expect((await call(firmAdmin, 'POST', `/api/companies/${f.a.id}/einvoicing/devices`, { environment: 'sandbox', otp: '123345' })).statusCode).toBe(404);
    expect((await call(firmAdmin, 'GET', `/api/companies/${f.a.id}/einvoicing`)).statusCode).toBe(404);
    expect((await call(firmAdmin, 'GET', `/api/companies/${companyId}/einvoicing`)).statusCode).toBe(404);
  });
});
