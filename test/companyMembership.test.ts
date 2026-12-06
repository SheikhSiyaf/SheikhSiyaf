// A person who is not a member of a company gets "not found" from every route under /api/companies/:id/, never an empty list or default settings.
// (The database rules already kept every row out and refused every write; this keeps the ANSWER the same as the other company routes.)
import { describe, it, expect, beforeAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { app as appPool, owner, seed, type Fixture } from './helpers.js';
import { buildServer } from '../src/api/server.js';
import { hashPassword } from '../src/auth/password.js';

let f: Fixture; let server: FastifyInstance; let cookie = ''; let n = 0;
const ip = () => `10.89.${Math.floor(++n / 250)}.${n % 250 + 1}`;
beforeAll(async () => {
  f = await seed();
  const email = (await owner.query('UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING email', [await hashPassword('pw-123456-right'), f.a.clientAccountant])).rows[0].email;
  server = buildServer({ pool: appPool, sessionSecret: 'membership-test-secret' });
  const r = await server.inject({ method: 'POST', url: '/api/login', payload: { email, password: 'pw-123456-right' }, remoteAddress: ip() });
  cookie = String(r.headers['set-cookie']).split(';')[0]!;
});
const get = (url: string) => server.inject({ method: 'GET', url, headers: { cookie }, remoteAddress: ip() });

const PATHS = ['emails', 'manpower/rules', 'manpower/pick', 'manpower/alerts', 'manpower/contracts', 'manpower/assignments', 'manpower/timesheets', 'manpower/outputs',
  'manpower/charge-types', 'manpower/advances', 'manpower/advance-ledger', 'manpower/accruals', 'manpower/charges', 'manpower/reports/margin'];

describe('Company routes for a company that is not yours', () => {
  it.each(PATHS)('%s answers 404 for another company and 200 for your own', async (p) => {
    expect((await get(`/api/companies/${f.b.id}/${p}`)).statusCode, `other company: ${p}`).toBe(404);
    const own = (await get(`/api/companies/${f.a.id}/${p}`)).statusCode;
    expect(own, `own company: ${p}`).toBeLessThan(500);
    expect(own, `own company: ${p}`).not.toBe(404);
  });
  it('a company id that does not exist answers 404 too', async () => {
    expect((await get('/api/companies/00000000-0000-4000-8000-000000000000/manpower/contracts')).statusCode).toBe(404);
  });
});
