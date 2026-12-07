// Unfinished features are hidden from clients and refused at the address; the Migration and go-live screen goes away once a company is
// live and (Saudi companies) connected to ZATCA.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { app as appPool, owner, seed, type Fixture } from './helpers.js';
import { hashPassword } from '../src/auth/password.js';
import { buildServer } from '../src/api/server.js';
import { configureFeatures, goLiveFinished } from '../src/books/hiddenFeatures.js';
import { as } from './helpers.js';

let f: Fixture, server: FastifyInstance, cookie: string;
const U = '00000000-0000-4000-8000-000000000001';
const get = (url: string) => server.inject({ method: 'GET', url, headers: { cookie } });
const post = (url: string, payload: object = {}) => server.inject({ method: 'POST', url, headers: { cookie }, payload });

beforeAll(async () => {
  f = await seed();
  const { rows } = await owner.query('UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING email', [await hashPassword('pw-123456'), f.a.clientAccountant]);
  server = buildServer({ pool: appPool, sessionSecret: 'hide-secret', publicUrl: 'https://books.example' });
  const res = await server.inject({ method: 'POST', url: '/api/login', payload: { email: rows[0].email, password: 'pw-123456' } });
  cookie = String(res.headers['set-cookie']).split(';')[0]!;
});
afterAll(async () => { configureFeatures({ showUnfinished: true }); await server.close(); });

describe('Unfinished features', () => {
  it('are refused at the address while hidden, and the company\'s menu leaves the online payments page out', async () => {
    configureFeatures({ showUnfinished: false });
    for (const [m, url] of [['GET', `/api/bank-accounts/${U}/feed`], ['POST', `/api/bank-accounts/${U}/feed`], ['POST', `/api/bank-accounts/${U}/feed/sync`],
      ['POST', `/api/bank-accounts/${U}/feed/disconnect`], ['POST', `/api/bank-accounts/${U}/feed/reconnect`],
      ['GET', `/api/companies/${f.a.id}/online-payments`], ['POST', `/api/companies/${f.a.id}/online-payments`], ['POST', '/api/public/documents/abc/pay']] as const) {
      const r = m === 'GET' ? await get(url) : await post(url);
      expect([m, url, r.statusCode, r.json().key]).toEqual([m, url, 404, 'err.featureOff']);
    }
    const books = (await get(`/api/companies/${f.a.id}`)).json();
    expect(books.hiddenPages).toContain('Sales/online-payments');
    expect(books.unfinishedShown).toBe(false);
  });

  it('come back with one switch, and nothing else changes', async () => {
    configureFeatures({ showUnfinished: true });
    expect((await get(`/api/companies/${f.a.id}/online-payments`)).statusCode).toBe(200);
    expect((await get(`/api/bank-accounts/${U}/feed`)).json().key).not.toBe('err.featureOff');
    const books = (await get(`/api/companies/${f.a.id}`)).json();
    expect(books.hiddenPages).not.toContain('Sales/online-payments');
    expect(books.unfinishedShown).toBe(true);
  });
});

describe('The Migration and go-live screen goes away when the move is finished', () => {
  const live = (co: string) => owner.query(`INSERT INTO go_live (company_id, status, go_live_date) VALUES ($1, 'live', '2026-01-01') ON CONFLICT (company_id) DO UPDATE SET status = 'live'`, [co]);
  const connect = async (co: string) => { await owner.query(
    `INSERT INTO einvoice_devices (company_id, environment, name, serial, branch, invoice_types, private_key_enc, csr, compliance_request_id, compliance_token, compliance_secret_enc, cert_valid_to, status, created_by)
     VALUES ($1, 'sandbox', 'EGS-1', gen_random_uuid()::text, 'HQ', '1100', 'x', 'x', '1', 'x', 'x', now() + interval '30 days', 'compliance', $2)`, [co, f.staff]);
    await owner.query(`UPDATE einvoice_devices SET status = 'active', production_token = 'x', production_secret_enc = 'x' WHERE company_id = $1`, [co]); };
  const hidden = async (co: string, who = f.staff) => (await as(who, (db) => goLiveFinished(db, co)));

  it('stays while the move is not signed off, and while a Saudi company is live but not yet connected to ZATCA', async () => {
    expect(await hidden(f.a.id)).toBe(false);
    expect((await get(`/api/companies/${f.a.id}`)).json().hiddenPages).not.toContain('Ledger/go-live');
    await live(f.a.id);
    expect(await hidden(f.a.id)).toBe(false);
  });

  it('goes once the Saudi company is live and a ZATCA device is connected', async () => {
    await connect(f.a.id);
    expect(await hidden(f.a.id)).toBe(true);
    expect((await get(`/api/companies/${f.a.id}`)).json().hiddenPages).toContain('Ledger/go-live');
  });

  it('Manpower reports under Reports are listed only for a company that has the Manpower module on', async () => {
    const before = (await owner.query(`SELECT modules FROM companies WHERE id = $1`, [f.a.id])).rows[0].modules as string[];
    await owner.query(`UPDATE companies SET modules = array_remove(modules, 'Manpower') WHERE id = $1`, [f.a.id]);
    expect((await get(`/api/companies/${f.a.id}`)).json().hiddenPages).toContain('Reports/manpower-reports');
    await owner.query(`UPDATE companies SET modules = array_append(array_remove(modules, 'Manpower'), 'Manpower') WHERE id = $1`, [f.a.id]);
    expect((await get(`/api/companies/${f.a.id}`)).json().hiddenPages).not.toContain('Reports/manpower-reports');
    await owner.query(`UPDATE companies SET modules = $2 WHERE id = $1`, [f.a.id, before]);
  });

});
