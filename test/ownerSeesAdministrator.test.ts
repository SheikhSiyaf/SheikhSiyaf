// The platform owner, with a customer open, sees that customer's Administrator among the users and can send a new sign-in link (a new
// password), reset two-step sign-in or remove them (never the last one). The Administrator themself, and everybody else, get no list.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { app as appPool, owner, seed, type Fixture } from './helpers.js';
import { buildServer } from '../src/api/server.js';
import { hashPassword } from '../src/auth/password.js';

let f: Fixture;
let server: FastifyInstance;
let tenant: string, ownerCookie: string, hamadCookie: string, hamadId: string, hamadEmail: string;
const PW = 'pw-123456';

async function signInAs(email: string) {
  const r = await server.inject({ method: 'POST', url: '/api/login', payload: { email, password: PW } });
  expect(r.statusCode, r.body).toBe(200);
  return String(r.headers['set-cookie']).split(';')[0]!;
}
const acting = (method: 'GET' | 'POST', url: string, payload?: object) => server.inject({ method, url, headers: { cookie: ownerCookie, 'x-acting-tenant': tenant }, payload });

beforeAll(async () => {
  f = await seed();
  server = buildServer({ pool: appPool, sessionSecret: 'owner-sees-admin-secret' });
  const hash = await hashPassword(PW);
  const e = (await owner.query('UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING email', [hash, f.platformOwner])).rows[0].email;
  ownerCookie = await signInAs(e);
  hamadEmail = `hamad.${Date.now()}@example.com`;
  const r = await server.inject({ method: 'POST', url: '/api/owner/tenants', headers: { cookie: ownerCookie }, payload: { name: 'Desert Rose Trading', kind: 'company', adminName: 'Hamad', adminEmail: hamadEmail } });
  expect(r.statusCode, r.body).toBe(200);
  tenant = r.json().id;
  hamadId = r.json().invite.userId;
  await owner.query('UPDATE users SET password_hash = $2 WHERE id = $1', [hamadId, hash]);
  hamadCookie = await signInAs(hamadEmail);
});
afterAll(async () => { await server.close(); });

describe("The owner sees a customer's Administrator", () => {
  it('lists the Administrator with name, e-mail and sign-in state, and only to the owner', async () => {
    const r = await acting('GET', '/api/admin/administrators');
    expect(r.statusCode, r.body).toBe(200);
    const rows = r.json() as { id: string; name: string; email: string; passwordSet: boolean; removed: boolean }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: hamadId, name: 'Hamad', email: hamadEmail, passwordSet: true, removed: false });
    const own = await server.inject({ method: 'GET', url: '/api/admin/administrators', headers: { cookie: hamadCookie } });
    expect(own.statusCode).toBe(200);
    expect(own.json()).toEqual([]);                                  // the Administrator is not shown their own row, nor anyone else
  });

  it('can send a new sign-in link to the Administrator, which sets a new password', async () => {
    const r = await acting('POST', `/api/admin/users/${hamadId}/invite`, {});
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().invite.email).toBe(hamadEmail);
    expect(String(r.json().invite.token).length).toBeGreaterThan(10);
  });

  it('cannot remove the only Administrator, can once there is another, and the removed one is locked out', async () => {
    const only = await acting('POST', `/api/admin/users/${hamadId}/remove`, { removed: true });
    expect(only.statusCode).toBeGreaterThanOrEqual(400);
    const add = await server.inject({ method: 'POST', url: `/api/owner/tenants/${tenant}/admins`, headers: { cookie: ownerCookie }, payload: { name: 'Second Admin', email: `second.${Date.now()}@example.com` } });
    expect(add.statusCode, add.body).toBe(200);
    const gone = await acting('POST', `/api/admin/users/${hamadId}/remove`, { removed: true });
    expect(gone.statusCode, gone.body).toBe(200);
    const rows = (await acting('GET', '/api/admin/administrators')).json() as { id: string; removed: boolean }[];
    expect(rows.find((x) => x.id === hamadId)?.removed).toBe(true);
    const login = await server.inject({ method: 'POST', url: '/api/login', payload: { email: hamadEmail, password: PW } });
    expect(login.statusCode).toBeGreaterThanOrEqual(400);
  });
});
