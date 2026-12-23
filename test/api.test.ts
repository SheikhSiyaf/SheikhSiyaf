// HTTP API: sign-in, sessions, and that every rule still holds through the API.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { app as appPool, owner, seed, sale, as, type Fixture } from './helpers.js';
import { buildServer } from '../src/api/server.js';
import { hashPassword } from '../src/auth/password.js';
import { postEntry } from '../src/ledger/ledger.js';
import { signSession } from '../src/auth/session.js';
import { saCr, saVat } from './helpers.js';

const SECRET = 'test-secret';
let f: Fixture;
let server: FastifyInstance;
const emails: Record<string, string> = {};

beforeAll(async () => {
  f = await seed();
  const hash = await hashPassword('pw-123456');
  for (const [k, id] of Object.entries({ owner: f.platformOwner, admin: f.admin, partner: f.partner, staff: f.staff, clientA: f.a.clientAccountant, viewerA: f.a.clientViewer })) {
    const { rows } = await owner.query('UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING email', [hash, id]);
    emails[k] = rows[0].email;
  }
  await as(f.partner, (db) => postEntry(db, sale(f.b, '2026-03-01', '500.00')));
  server = buildServer({ pool: appPool, sessionSecret: SECRET });
});
afterAll(async () => { await server.close(); });

async function signIn(who: string): Promise<string> {
  const res = await server.inject({ method: 'POST', url: '/api/login', payload: { email: emails[who], password: 'pw-123456' } });
  expect(res.statusCode).toBe(200);
  return String(res.headers['set-cookie']).split(';')[0]!;
}
const get = (cookie: string, url: string) => server.inject({ method: 'GET', url, headers: { cookie } });
const post = (cookie: string, url: string, payload: object) => server.inject({ method: 'POST', url, headers: { cookie }, payload });

describe('API', () => {
  it('rejects a wrong password, and requests without a session', async () => {
    const bad = await server.inject({ method: 'POST', url: '/api/login', payload: { email: emails.clientA, password: 'nope' } });
    expect(bad.statusCode).toBe(401);
    expect(bad.headers['set-cookie']).toBeUndefined();
    expect((await server.inject({ url: '/api/me' })).statusCode).toBe(401);
    expect((await get('nb_session=forged.9999999999.sig', '/api/me')).statusCode).toBe(401);
  });

  it('a tampered session token is rejected', async () => {
    const token = signSession(SECRET, f.a.clientAccountant, 1);
    const [, ver, exp, sig] = token.split('.');
    expect((await get(`nb_session=${f.partner}.${ver}.${exp}.${sig}`, '/api/me')).statusCode).toBe(401);
    expect((await get(`nb_session=${f.a.clientAccountant}.${exp}.${sig}`, '/api/me')).statusCode).toBe(401);   // the old 3-part form
  });

  it('a client user only sees their own company, even by asking for another one directly', async () => {
    const c = await signIn('clientA');
    const me = (await get(c, '/api/me')).json();
    expect(me.companies.map((x: { id: string }) => x.id)).toEqual([f.a.id]);
    expect((await get(c, `/api/companies/${f.b.id}`)).statusCode).toBe(404);
    expect((await get(c, `/api/companies/${f.b.id}/entries`)).statusCode).toBe(404);
    const tb = await get(c, `/api/companies/${f.b.id}/reports/trial-balance`);
    expect(tb.statusCode).toBe(404);
  });

  it('posts a balanced entry, and explains an unbalanced one in plain language', async () => {
    const c = await signIn('clientA');
    const ok = await post(c, `/api/companies/${f.a.id}/entries`, {
      entryDate: '2026-03-02', memo: 'API sale', lines: [{ accountId: f.a.cash, debit: '20.00' }, { accountId: f.a.sales, credit: '20.00' }] });
    expect(ok.statusCode).toBe(200);
    const bad = await post(c, `/api/companies/${f.a.id}/entries`, {
      entryDate: '2026-03-02', lines: [{ accountId: f.a.cash, debit: '20.00' }, { accountId: f.a.sales, credit: '19.00' }] });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/does not balance/);
    const cc = await post(c, `/api/companies/${f.a.id}/entries`, {
      entryDate: '2026-03-02', lines: [{ accountId: f.a.branchCosts, debit: '5.00' }, { accountId: f.a.cash, credit: '5.00' }] });
    expect(cc.json()).toMatchObject({ key: 'err.costCentreRequired' });
  });

  it('view-only users and other companies cannot post through the API', async () => {
    const v = await signIn('viewerA');
    const r = await post(v, `/api/companies/${f.a.id}/entries`, {
      entryDate: '2026-03-02', lines: [{ accountId: f.a.cash, debit: '1.00' }, { accountId: f.a.sales, credit: '1.00' }] });
    expect(r.statusCode).toBe(403);
    const s = await signIn('staff');
    const r2 = await post(s, `/api/companies/${f.b.id}/entries`, {
      entryDate: '2026-03-02', lines: [{ accountId: f.b.cash, debit: '1.00' }, { accountId: f.b.sales, credit: '1.00' }] });
    expect(r2.statusCode).toBe(403);
  });

  it('only the Administrator reaches the admin console, and never the books', async () => {
    const p = await signIn('partner');
    expect((await get(p, '/api/admin/companies')).statusCode).toBe(403);
    const a = await signIn('admin');
    const list = (await get(a, '/api/admin/companies')).json();
    expect(list.map((x: { id: string }) => x.id).sort()).toEqual([f.a.id, f.b.id].sort());
    expect((await get(a, `/api/companies/${f.a.id}/entries`)).statusCode).toBe(404);
  });

  it('registers a logistics, manufacturing or manpower client: the accounts its modules add when the client is created do not stop its chart being set up', async () => {
    const o = await signIn('owner');
    for (const [industry, moduleAccount] of [['logistics', '5310'], ['manufacturing', '5360'], ['manpower', null]] as const) {
      const res = await server.inject({ method: 'POST', url: '/api/admin/companies', headers: { cookie: o, 'x-acting-tenant': f.firmId }, payload: {
        company: { name: `API ${industry}`, country: 'SA', industry, crNumber: saCr(), legalForm: 'LLC', vatStatus: 'registered', vatNumber: saVat(), address: 'Street', city: 'Riyadh' },
        firstUser: { name: 'First User', email: `first.${industry}.${Date.now()}@example.com` }, staffIds: [f.partner] } });
      expect(`${industry} ${res.statusCode} ${res.statusCode === 200 ? '' : res.body}`.trim()).toBe(`${industry} 200`);
      const codes = (await owner.query('SELECT code FROM accounts WHERE company_id = $1', [res.json().id])).rows.map((r) => r.code as string);
      expect(codes.length, `${industry}: the standard chart is there`).toBeGreaterThan(30);
      expect(codes).toContain('1300');
      if (moduleAccount) expect(codes, `${industry}: so are the module's own accounts`).toContain(moduleAccount);
      expect(new Set(codes).size, 'no account twice').toBe(codes.length);
      expect((await owner.query('SELECT count(*)::int AS n FROM periods WHERE company_id = $1', [res.json().id])).rows[0].n).toBe(12);
    }
    // a client whose books are already set up is still refused
    const again = (await owner.query(`SELECT id FROM companies WHERE name = 'API logistics'`)).rows[0].id as string;
    await expect(as(f.admin, (db) => db.query('SELECT setup_company_books($1, $2::jsonb, 2026)', [again, JSON.stringify([{ code: '1000', name: 'Cash', nameAr: 'نقد', type: 'asset' }])]))).rejects.toThrow(/already set up/);
  });
  it('the Administrator registers a client with its first user, staff and books in one step', async () => {
    const a = await signIn('admin');
    const o = await signIn('owner');
    const res = await server.inject({ method: 'POST', url: '/api/admin/companies', headers: { cookie: o, 'x-acting-tenant': f.firmId }, payload: {
      company: { name: 'API Client', country: 'SA', industry: 'restaurant', crNumber: saCr(), legalForm: 'LLC', vatStatus: 'registered', vatNumber: saVat(), address: 'Street', city: 'Riyadh' },
      firstUser: { name: 'First User', email: `first.${Date.now()}@example.com` },
      staffIds: [f.partner],
    } });
    expect(res.statusCode).toBe(200);
    const id = res.json().id;
    const p = await signIn('partner');
    const books = (await get(p, `/api/companies/${id}`)).json();
    expect(books.role).toBe('partner');
    expect(books.accounts.length).toBeGreaterThan(5);
    expect(books.periods).toHaveLength(12);
    // A restaurant's chart also has 5370 Food waste, added when its books are set up (db/migrations/0183): the client is created with its modules before the chart, so it cannot be added earlier.
    expect(books.accounts.filter((x: { code: string }) => x.code === '5370')).toHaveLength(1);
    // A restaurant starts with the Restaurant module instead of Inventory.
    expect(books.company).toMatchObject({ industry: 'restaurant', modules: ['Restaurant', 'Assets', 'HRM', 'CRM'] });
    const noIndustry = await post(a, '/api/admin/companies', {
      company: { name: 'No industry', country: 'SA', crNumber: saCr(), legalForm: 'LLC', vatStatus: 'registered', vatNumber: saVat(), address: 'S', city: 'R' },
      firstUser: { name: 'Y', email: `y.${Date.now()}@example.com` } });
    expect(noIndustry.json()).toMatchObject({ key: 'err.industry' });
    // The Administrator can turn modules on and off.
    const edit = await post(a, `/api/admin/companies/${id}`, { company: { name: 'API Client', crNumber: books.company.crNumber, legalForm: 'LLC', vatStatus: 'registered',
      vatNumber: books.company.vatNumber, address: 'Street', city: 'Riyadh', industry: 'restaurant', modules: ['Restaurant', 'Inventory', 'Unknown'] } });
    expect(edit.statusCode).toBe(200);
    expect((await get(p, `/api/companies/${id}`)).json().company.modules).toEqual(['Inventory', 'Restaurant']);
    const bad = await server.inject({ method: 'POST', url: '/api/admin/companies', headers: { cookie: o, 'x-acting-tenant': f.firmId }, payload: {
      company: { name: 'Bad', country: 'SA', industry: 'trading', crNumber: '123', legalForm: 'LLC', vatStatus: 'registered', vatNumber: saVat(), address: 'S', city: 'R' },
      firstUser: { name: 'X', email: `x.${Date.now()}@example.com` } } });
    expect(bad.json()).toMatchObject({ key: 'err.saCr' });
  });

  it('only the partner locks periods through the API', async () => {
    await owner.query(`INSERT INTO periods (company_id, start_date, end_date) VALUES ($1, '2026-09-01', '2026-09-30')`, [f.a.id]);
    const c = await signIn('clientA');
    expect((await post(c, `/api/companies/${f.a.id}/periods/2026-09-01/lock`, { locked: true })).statusCode).toBe(403);
    const p = await signIn('partner');
    expect((await post(p, `/api/companies/${f.a.id}/periods/2026-09-01/lock`, { locked: true })).statusCode).toBe(200);
    const r = await post(c, `/api/companies/${f.a.id}/entries`, {
      entryDate: '2026-09-10', lines: [{ accountId: f.a.cash, debit: '1.00' }, { accountId: f.a.sales, credit: '1.00' }] });
    expect(r.json()).toMatchObject({ key: 'err.periodLocked' });
  });

  it('calendar and portal through the API: roles, files and separation', async () => {
    const c = await signIn('clientA'), v = await signIn('viewerA'), st = await signIn('staff');
    const books = (await get(v, `/api/companies/${f.a.id}`)).json();
    expect(books.portal).toEqual({ firm: false, calendarEdit: false, tenantKind: 'firm' });
    expect((await get(st, `/api/companies/${f.a.id}`)).json().portal).toMatchObject({ firm: true, calendarEdit: true });
    const cal = (await get(v, `/api/companies/${f.a.id}/calendar?from=2026-10-01&to=2026-10-31`)).json();
    expect(cal.map((d: { key: string }) => d.key)).toContain('vat:2026-09-30');
    expect((await post(v, `/api/companies/${f.a.id}/calendar/done`, { key: 'vat:2026-09-30' })).statusCode).toBe(403);
    expect((await post(c, `/api/companies/${f.a.id}/calendar/done`, { key: 'vat:2026-09-30', reference: 'R-1' })).statusCode).toBe(200);
    expect((await get(c, `/api/companies/${f.b.id}/calendar`)).statusCode).toBe(404);
    // The firm asks; the view-only client user sends a file; the firm sees it.
    expect((await post(c, `/api/companies/${f.a.id}/portal/requests`, { title: 'x' })).statusCode).toBe(403);
    const req = (await post(st, `/api/companies/${f.a.id}/portal/requests`, { title: 'October receipts', category: 'receipts' })).json().id;
    const up = (await post(v, `/api/companies/${f.a.id}/portal/uploads`, { requestId: req, note: 'Here' })).json().id;
    const file = await post(v, `/api/portal-uploads/${up}/attachments`, { fileName: 'r.png', contentType: 'image/png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64') });
    expect(file.statusCode).toBe(200);
    const list = (await get(st, `/api/companies/${f.a.id}/portal/uploads?status=new`)).json();
    expect(list[0]).toMatchObject({ id: up, requestTitle: 'October receipts', files: [{ fileName: 'r.png' }] });
    expect((await get(st, `/api/attachments/${list[0].files[0].id}`)).statusCode).toBe(200);
    expect((await post(v, `/api/portal/uploads/${up}/status`, { status: 'processed' })).statusCode).toBe(403);
    expect((await post(st, `/api/portal/uploads/${up}/status`, { status: 'processed' })).statusCode).toBe(200);
    expect((await get(st, `/api/portal/my-clients`)).json()).toEqual([{ companyId: f.a.id, newUploads: 0, openRequests: 0, answeredRequests: 1, unreadLetters: 0 }]);
  });

  it('e-invoicing through the API: the overview, settings by role, and XML download refused for others', async () => {
    const st = await signIn('staff'), v = await signIn('viewerA'), c = await signIn('clientA'), p = await signIn('partner');
    // The ZATCA integration is the company Administrator's: anyone else gets a plain refusal.
    for (const who of [v, st, c]) {
      const r = await get(who, `/api/companies/${f.a.id}/einvoicing`);
      expect(r.statusCode).toBe(403);
      expect(r.json()).toMatchObject({ key: 'err.zatcaAdminOnly' });
    }
    const o = (await get(p, `/api/companies/${f.a.id}/einvoicing`)).json();
    expect(o).toMatchObject({ country: 'SA', settings: { enabled: false }, devices: [] });
    expect((await post(v, `/api/companies/${f.a.id}/einvoicing/settings`, { street: 'X' })).statusCode).toBe(403);
    expect((await post(p, `/api/companies/${f.a.id}/einvoicing/settings`, { street: 'Olaya', buildingNumber: '1234', district: 'Olaya', postalCode: '12345' })).statusCode).toBe(200);
    expect((await post(p, `/api/companies/${f.a.id}/einvoicing/settings`, { enabled: true })).json()).toMatchObject({ key: 'err.einvNoDevice' });
    expect((await post(p, `/api/companies/${f.a.id}/einvoicing/devices`, { environment: 'sandbox', otp: '12' })).json()).toMatchObject({ key: 'err.einvOtp' });
    expect((await post(c, `/api/companies/${f.a.id}/einvoicing/devices`, { environment: 'sandbox', otp: '12' })).statusCode).toBe(403);
    // what the invoice screen asks stays open to the people who issue invoices
    expect((await get(st, `/api/companies/${f.a.id}/einvoicing/mode`)).statusCode).toBe(200);
    expect((await get(c, `/api/companies/${f.b.id}/einvoices`)).statusCode).toBe(404);
  });
});
