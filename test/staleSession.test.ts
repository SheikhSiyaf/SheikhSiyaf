// A sign-in cookie that no longer works (the person signed out somewhere else, changed the password, or the cookie is damaged) must never
// block the sign-in page itself. It used to: the free-trial gate ran for anyone holding a signed cookie and refused /api/login, the Google
// button's one-time value and the sign-up with "Please sign in.", so the page could not be used until the browser's site data was cleared
// (and a phone has no way to do that).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { app as appPool, owner, seed, type Fixture } from './helpers.js';
import { buildServer } from '../src/api/server.js';
import { hashPassword } from '../src/auth/password.js';

let server: FastifyInstance; let f: Fixture; let email: string; let stale: string;
const cleared = (res: { headers: Record<string, unknown> }) => /nb_session=;.*Max-Age=0/.test(String(res.headers['set-cookie'] ?? ''));

beforeAll(async () => {
  f = await seed();
  email = (await owner.query('UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING email', [await hashPassword('pw-123456'), f.a.clientAccountant])).rows[0].email;
  server = buildServer({ pool: appPool, sessionSecret: 'stale-secret', lockCacheMs: 0, google: { clientId: 'test-client.apps.googleusercontent.com' } });
  const login = await server.inject({ method: 'POST', url: '/api/login', payload: { email, password: 'pw-123456' } });
  expect(login.statusCode).toBe(200);
  stale = String(login.headers['set-cookie']).split(';')[0]!;
  expect((await server.inject({ method: 'GET', url: '/api/me', headers: { cookie: stale } })).statusCode).toBe(200);
  // Signing out ends every sign-in of this person: the cookie this browser still holds is now stale.
  expect((await server.inject({ method: 'POST', url: '/api/logout', headers: { cookie: stale } })).statusCode).toBeLessThan(400);
});
afterAll(async () => { await server.close(); });

describe('a stale sign-in cookie', () => {
  it('can still sign in with the password, and gets a fresh cookie', async () => {
    const res = await server.inject({ method: 'POST', url: '/api/login', headers: { cookie: stale }, payload: { email, password: 'pw-123456' } });
    expect(res.statusCode, res.body).toBe(200);
    const fresh = String(res.headers['set-cookie']).split(';')[0]!;
    expect((await server.inject({ method: 'GET', url: '/api/me', headers: { cookie: fresh } })).statusCode).toBe(200);
  });
  it('still gets the one-time value for the Google button', async () => {
    const res = await server.inject({ method: 'GET', url: '/api/google/nonce', headers: { cookie: stale } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().nonce).toBeTruthy();
  });
  it('can read the sign-in and sign-up settings', async () => {
    for (const url of ['/api/config', '/api/signup/config']) expect((await server.inject({ method: 'GET', url, headers: { cookie: stale } })).statusCode, url).toBe(200);
  });
  it('is thrown away by the server: a refused request clears it, so the next one starts clean', async () => {
    const me = await server.inject({ method: 'GET', url: '/api/me', headers: { cookie: stale } });
    expect(me.statusCode).toBe(401);
    expect(cleared(me)).toBe(true);
  });
  it('a damaged cookie is cleared as well', async () => {
    const res = await server.inject({ method: 'GET', url: '/api/config', headers: { cookie: 'nb_session=garbage.1.2.3' } });
    expect(res.statusCode).toBe(200);
    expect(cleared(res)).toBe(true);
  });
  it('a request with no cookie, or a good one, is not given a clearing cookie', async () => {
    expect(cleared(await server.inject({ method: 'GET', url: '/api/config' }))).toBe(false);
    const login = await server.inject({ method: 'POST', url: '/api/login', payload: { email, password: 'pw-123456' } });
    const good = String(login.headers['set-cookie']).split(';')[0]!;
    const me = await server.inject({ method: 'GET', url: '/api/me', headers: { cookie: good } });
    expect(me.statusCode).toBe(200);
    expect(cleared(me)).toBe(false);
  });
});
