// A NUL character (0x00) cannot be stored in PostgreSQL text. It used to reach the database and come back as an unhandled error (HTTP 500) on
// sign-in, password reset, new contacts and support messages, for anyone, signed in or not. Now it is refused at the door with a plain 400.
import { describe, it, expect, beforeAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { app as appPool, owner, seed, type Fixture } from './helpers.js';
import { buildServer } from '../src/api/server.js';
import { hashPassword } from '../src/auth/password.js';

let f: Fixture;
let server: FastifyInstance;
let email = '';
let n = 0;
const ip = () => `10.88.${Math.floor(++n / 250)}.${n % 250 + 1}`;
const NUL = 'abc\u0000def';

beforeAll(async () => {
  f = await seed();
  email = (await owner.query('UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING email', [await hashPassword('pw-123456-right'), f.a.clientAccountant])).rows[0].email;
  server = buildServer({ pool: appPool, sessionSecret: 'nul-test-secret' });
});

describe('NUL characters in what people send', () => {
  it('sign-in and password reset answer 400, never 500, with or without a NUL', async () => {
    const a = await server.inject({ method: 'POST', url: '/api/login', payload: { email: NUL + '@x.com', password: NUL }, remoteAddress: ip() });
    const b = await server.inject({ method: 'POST', url: '/api/password-reset', payload: { email: NUL + '@x.com' }, remoteAddress: ip() });
    expect([a.statusCode, b.statusCode]).toEqual([400, 400]);
    expect(a.json().key).toBe('err.badText');
  });

  it('a signed-in person gets 400 for a NUL in a name, a nested value, a list item or the address', async () => {
    const login = await server.inject({ method: 'POST', url: '/api/login', payload: { email, password: 'pw-123456-right' }, remoteAddress: ip() });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const post = (url: string, payload: object) => server.inject({ method: 'POST', url, headers: { cookie }, payload, remoteAddress: ip() });
    expect((await post(`/api/companies/${f.a.id}/contacts`, { name: NUL, isCustomer: true })).statusCode).toBe(400);
    expect((await post(`/api/companies/${f.a.id}/contacts`, { name: 'ok', isCustomer: true, extra: { deep: [{ x: NUL }] } })).statusCode).toBe(400);
    expect((await post('/api/support/threads', { subject: NUL, body: 'hello' })).statusCode).toBe(400);
    expect((await server.inject({ method: 'GET', url: `/api/companies/${f.a.id}/entries?q=${encodeURIComponent(NUL)}`, headers: { cookie }, remoteAddress: ip() })).statusCode).toBe(400);
  });

  it('ordinary text, Arabic text, emoji and a tab or new line are not touched', async () => {
    const login = await server.inject({ method: 'POST', url: '/api/login', payload: { email, password: 'pw-123456-right' }, remoteAddress: ip() });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    for (const name of ['Al Noor Trading', 'شركة النور للتجارة', 'Café 😀', 'line one\nline two\tTabbed']) {
      const r = await server.inject({ method: 'POST', url: `/api/companies/${f.a.id}/contacts`, headers: { cookie }, payload: { name, isCustomer: true }, remoteAddress: ip() });
      expect(r.statusCode, name).toBeLessThan(400);
    }
  });
});
