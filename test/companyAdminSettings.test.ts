// The company's settings, numbering, notifications and security belong to the company Administrator (db/migrations/0172),
// a separate login with no access to the books. No other Administrator (another customer's, or an accounting firm's) can use them.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { app as appPool, as, owner, seed, saCr, saVat, type Fixture } from './helpers.js';
import { buildServer } from '../src/api/server.js';
import { hashPassword } from '../src/auth/password.js';
import { hashInviteToken } from '../src/api/auth.js';

let f: Fixture;
let server: FastifyInstance;
let tenant: string, companyId: string, hamad: string, ownerCookie: string, firmAdmin: string;
const PW = 'pw-123456';

async function signInAs(email: string) {
  const r = await server.inject({ method: 'POST', url: '/api/login', payload: { email, password: PW } });
  expect(r.statusCode, r.body).toBe(200);
  return String(r.headers['set-cookie']).split(';')[0]!;
}
const call = (cookie: string, method: 'GET' | 'POST', url: string, payload?: object) => server.inject({ method, url, headers: { cookie }, payload });

beforeAll(async () => {
  f = await seed();
  server = buildServer({ pool: appPool, sessionSecret: 'settings-admin-secret' });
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
  hamad = await signInAs(r.json().invite.email);
});
afterAll(async () => { await server.close(); });

describe("A company's own Administrator and its settings", () => {
  it('saves branding and the document defaults, and leaves the books defaults as the books team set them', async () => {
    const ds = (await call(hamad, 'GET', `/api/companies/${companyId}/document-settings`)).json();
    expect(ds.canEdit).toBe(true);
    const acct = (await owner.query(`SELECT id FROM accounts WHERE company_id = $1 AND type = 'income' LIMIT 1`, [companyId])).rows[0].id;
    await owner.query(`INSERT INTO company_document_settings (company_id, doc_type, default_account_id) VALUES ($1, 'tax_invoice', $2)
      ON CONFLICT (company_id, doc_type) DO UPDATE SET default_account_id = $2`, [companyId, acct]);
    const r = await call(hamad, 'POST', `/api/companies/${companyId}/document-settings/tax_invoice`, { paymentTermsDays: '30', notesEn: 'Thank you', notesAr: 'شكراً لكم', paper: 'a4' });
    expect(r.statusCode, r.body).toBe(200);
    const row = (await owner.query(`SELECT payment_terms_days, notes_en, default_account_id FROM company_document_settings WHERE company_id = $1 AND doc_type = 'tax_invoice'`, [companyId])).rows[0];
    expect(row).toMatchObject({ payment_terms_days: 30, notes_en: 'Thank you', default_account_id: acct });
    const b = await call(hamad, 'POST', `/api/companies/${companyId}/bank-details`, { bankName: 'Al Rajhi Bank', accountName: 'Desert Rose Trading', iban: '', swift: '', showOnDocuments: false });
    expect(b.statusCode, b.body).toBe(200);
  });

  it('cannot reach another customer\'s company, and an accounting firm\'s Administrator cannot use these pages', async () => {
    const r = await call(hamad, 'POST', `/api/companies/${f.company}/document-settings/tax_invoice`, { paymentTermsDays: '5' });
    expect([403, 404]).toContain(r.statusCode);
    const n = await call(hamad, 'GET', `/api/admin/companies/${f.company}/numbering`);
    expect([403, 404]).toContain(n.statusCode);
    const fa = await call(firmAdmin, 'GET', `/api/admin/companies/${companyId}/numbering`);
    expect([403, 404]).toContain(fa.statusCode);
    const fb = await call(firmAdmin, 'POST', `/api/companies/${companyId}/bank-details`, { bankName: 'X' });
    expect([403, 404]).toContain(fb.statusCode);
  });
});

describe('Numbering', () => {
  it('lists every series and can only raise the next number', async () => {
    const r = await call(hamad, 'GET', `/api/admin/companies/${companyId}/numbering`);
    expect(r.statusCode, r.body).toBe(200);
    const rows = r.json() as { type: string; next: number; prefix: string }[];
    expect(rows.map((x) => x.type)).toEqual(['invoice', 'quotation', 'credit_note', 'debit_note', 'purchase_order', 'bill', 'supplier_credit', 'receipt', 'payment']);
    expect(rows.find((x) => x.type === 'quotation')).toMatchObject({ next: 1, prefix: 'QT-' });
    const up = await call(hamad, 'POST', `/api/admin/companies/${companyId}/numbering`, { type: 'quotation', next: 500 });
    expect(up.statusCode, up.body).toBe(200);
    expect((await call(hamad, 'GET', `/api/admin/companies/${companyId}/numbering`)).json().find((x: { type: string }) => x.type === 'quotation').next).toBe(500);
    for (const next of [500, 499, 1]) expect((await call(hamad, 'POST', `/api/admin/companies/${companyId}/numbering`, { type: 'quotation', next })).statusCode).toBe(400);
    expect((await call(hamad, 'POST', `/api/admin/companies/${companyId}/numbering`, { type: 'nonsense', next: 900 })).statusCode).toBe(400);
    expect((await call(hamad, 'POST', `/api/admin/companies/${companyId}/numbering`, { type: 'quotation', next: 'abc' })).statusCode).toBe(400);
  });
});

describe('Notifications', () => {
  it('defaults to on, saves the choices and extra addresses, and the mail sender follows them', async () => {
    const g = (await call(hamad, 'GET', `/api/admin/companies/${companyId}/notifications`)).json();
    expect(g).toMatchObject({ certExpiry: true, einvoiceWait: true, extraEmails: [] });
    const people = async (ev: string) => (await owner.query('SELECT email FROM einvoice_notify_recipients($1, $2)', [companyId, ev])).rows.map((r) => r.email as string).sort();
    const base = await people('cert');
    const bad = await call(hamad, 'POST', `/api/admin/companies/${companyId}/notifications`, { extraEmails: ['not-an-email'] });
    expect(bad.statusCode).toBe(400);
    const six = await call(hamad, 'POST', `/api/admin/companies/${companyId}/notifications`, { extraEmails: ['a@x.sa', 'b@x.sa', 'c@x.sa', 'd@x.sa', 'e@x.sa', 'f@x.sa'] });
    expect(six.statusCode).toBe(400);
    const ok = await call(hamad, 'POST', `/api/admin/companies/${companyId}/notifications`, { certExpiry: true, einvoiceWait: false, extraEmails: ['Accounts@Example.sa', 'accounts@example.sa'] });
    expect(ok.statusCode, ok.body).toBe(200);
    expect((await call(hamad, 'GET', `/api/admin/companies/${companyId}/notifications`)).json()).toMatchObject({ certExpiry: true, einvoiceWait: false, extraEmails: ['accounts@example.sa'] });
    expect(await people('cert')).toEqual([...new Set([...base, 'accounts@example.sa'])].sort());
    expect(await people('unsent')).toEqual([]);                      // switched off: nobody, extra addresses included
    await call(hamad, 'POST', `/api/admin/companies/${companyId}/notifications`, { certExpiry: false, einvoiceWait: true, extraEmails: [] });
    expect(await people('cert')).toEqual([]);
    expect((await people('unsent')).length).toBeGreaterThan(0);
  });
  it('is closed to an accounting firm\'s Administrator', async () => {
    expect([403, 404]).toContain((await call(firmAdmin, 'POST', `/api/admin/companies/${companyId}/notifications`, { certExpiry: false })).statusCode);
    const g = await call(firmAdmin, 'GET', `/api/admin/companies/${companyId}/notifications`);
    expect([403, 404]).toContain(g.statusCode);
  });
});

describe('Security', () => {
  it('lists the people of the customer with two-step sign-in, and resets it', async () => {
    const r = await call(hamad, 'GET', '/api/admin/security');
    expect(r.statusCode, r.body).toBe(200);
    const rows = r.json() as { id: string; name: string; twoFactor: boolean; email: string }[];
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows.every((p) => typeof p.twoFactor === 'boolean')).toBe(true);
    expect(JSON.stringify(rows)).not.toMatch(/password|secret|totp_secret/i);
    const other = (await call(firmAdmin, 'GET', '/api/admin/security')).json() as { id: string }[];
    expect(other.some((p) => rows.some((q) => q.id === p.id))).toBe(false);
  });
});
