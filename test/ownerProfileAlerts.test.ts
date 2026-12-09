// Owner Settings: Profile, Password, Notifications and Change history (db/migrations/0135, src/api/owner.ts, src/jobs/ownerAlerts.ts).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { app as appPool, owner, seed, type Fixture } from './helpers.js';
import { buildServer } from '../src/api/server.js';
import { hashPassword } from '../src/auth/password.js';
import { alertsNow, sendOwnerAlerts } from '../src/jobs/ownerAlerts.js';
import type * as OD from '../src/books/ownerDashboard.js';

const PW = 'pw-123456789';
let f: Fixture;
let server: FastifyInstance;
let ownerId = '', email = '';

beforeAll(async () => {
  f = await seed();
  ownerId = f.platformOwner;
  email = (await owner.query('UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING email', [await hashPassword(PW), ownerId])).rows[0].email;
  server = buildServer({ pool: appPool, sessionSecret: 'test-secret', publicUrl: 'https://books.example.com' });
});
afterAll(async () => { await server?.close(); });

async function signIn(e: string, pw = PW): Promise<string> {
  const res = await server.inject({ method: 'POST', url: '/api/login', payload: { email: e, password: pw } });
  expect(res.statusCode, res.body).toBe(200);
  return String(res.headers['set-cookie']).split(';')[0]!;
}
const call = (cookie: string, method: 'GET' | 'PUT' | 'POST', url: string, payload?: object) => server.inject({ method, url, headers: { cookie }, payload });

describe('Owner profile, notifications, history and password', () => {
  it('changes the display name, rejects a bad one, and refuses everyone but the owner', async () => {
    const c = await signIn(email);
    expect((await call(c, 'PUT', '/api/owner/settings/profile', { name: 'A' })).statusCode).toBe(400);
    const r = await call(c, 'PUT', '/api/owner/settings/profile', { name: '  Sara Al-Qahtani  ' });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().name).toBe('Sara Al-Qahtani');
    const clientEmail = (await owner.query('SELECT email FROM users WHERE id = $1', [f.a.clientAccountant])).rows[0].email;
    await owner.query('UPDATE users SET password_hash = $1 WHERE id = $2', [await hashPassword(PW), f.a.clientAccountant]);
    const cc = await signIn(clientEmail);
    expect((await call(cc, 'PUT', '/api/owner/settings/profile', { name: 'Someone Else' })).statusCode).toBeGreaterThanOrEqual(400);
    expect((await call(cc, 'GET', '/api/owner/change-history')).statusCode).toBeGreaterThanOrEqual(400);
  });

  it('keeps the notification choices per owner, with sensible defaults', async () => {
    const c = await signIn(email);
    const first = (await call(c, 'GET', '/api/owner/settings')).json().notifications as { key: string; enabled: boolean }[];
    expect(first.map((x) => x.key)).toEqual(['payment_waiting', 'support_waiting', 'trial_ending', 'zatca_error', 'health_bad']);
    expect(first.find((x) => x.key === 'trial_ending')!.enabled).toBe(false);
    expect(first.find((x) => x.key === 'support_waiting')!.enabled).toBe(true);
    expect((await call(c, 'PUT', '/api/owner/settings/notifications', { key: 'nope', enabled: true })).statusCode).toBe(400);
    const r = await call(c, 'PUT', '/api/owner/settings/notifications', { key: 'trial_ending', enabled: true });
    expect(r.statusCode, r.body).toBe(200);
    expect((r.json().notifications as { key: string; enabled: boolean }[]).find((x) => x.key === 'trial_ending')!.enabled).toBe(true);
    await call(c, 'PUT', '/api/owner/settings/notifications', { key: 'trial_ending', enabled: false });
  });

  it('lists price, bank and ZATCA changes in one history', async () => {
    const c = await signIn(email);
    const r = await call(c, 'GET', '/api/owner/change-history');
    expect(r.statusCode, r.body).toBe(200);
    expect(Array.isArray(r.json().rows)).toBe(true);
    const plan = (await owner.query('SELECT id FROM plans LIMIT 1')).rows[0]?.id;
    if (plan) {
      await owner.query(`INSERT INTO plan_price_changes (plan_id, changed_by, reason, before, after, customers_affected) VALUES ($1, $2, 'Annual price review', '{"annualCore":"1650.00"}', '{"annualCore":"1800.00"}', 0)`, [plan, ownerId]);
      const rows = (await call(c, 'GET', '/api/owner/change-history')).json().rows as { setting: string; reason: string | null; detail: { after: Record<string, string> } }[];
      expect(rows.find((x) => x.setting === 'prices' && x.reason === 'Annual price review')?.detail.after.annualCore).toBe('1800.00');
    }
  });

  it('builds alert lines only for what is true now', () => {
    const o = { trials: { ordersWaiting: 2, endingIn7: 0 }, support: { open: 1, unread: 3 } } as unknown as OD.Overview;
    const h = { einvoicing: { rejected: 0 } } as unknown as OD.HealthFacts;
    const lines = alertsNow(o, h, [{ key: 'db', level: 'bad', value: null }, { key: 'x', level: 'ok', value: null }]);
    expect(lines.map((l) => l.key)).toEqual(['payment_waiting', 'support_waiting', 'health_bad']);
  });

  it('emails an owner an alert at most once a day, only for what they switched on', async () => {
    const c = await signIn(email);
    await call(c, 'PUT', '/api/owner/settings/notifications', { key: 'support_waiting', enabled: false });
    await call(c, 'PUT', '/api/owner/settings/notifications', { key: 'payment_waiting', enabled: false });
    await call(c, 'PUT', '/api/owner/settings/notifications', { key: 'zatca_error', enabled: false });
    await call(c, 'PUT', '/api/owner/settings/notifications', { key: 'trial_ending', enabled: false });
    await call(c, 'PUT', '/api/owner/settings/notifications', { key: 'health_bad', enabled: true });
    const count = async () => Number((await owner.query(`SELECT count(*) n FROM email_outbox WHERE lower(to_email) = lower($1) AND subject LIKE 'Nusuh Books: needs your attention%'`, [email])).rows[0].n);
    const before = await count();
    await sendOwnerAlerts(appPool);
    const afterFirst = await count();
    await sendOwnerAlerts(appPool);
    expect(await count(), 'no second email within a day').toBe(afterFirst);
    expect(afterFirst - before).toBeLessThanOrEqual(1);
  });

  it('changes the password only with the current one, ends other sign-ins and keeps this one', async () => {
    const other = await signIn(email);
    const c = await signIn(email);
    const next = 'a-brand-new-pass-1';
    expect((await call(c, 'POST', '/api/me/password', { current: 'wrong-password-1', next })).statusCode).toBe(401);
    expect((await call(c, 'POST', '/api/me/password', { current: PW, next: 'short' })).statusCode).toBe(400);
    expect((await call(c, 'POST', '/api/me/password', { current: PW, next: PW })).statusCode).toBe(400);
    const r = await call(c, 'POST', '/api/me/password', { current: PW, next });
    expect(r.statusCode, r.body).toBe(200);
    const fresh = String(r.headers['set-cookie']).split(';')[0]!;
    expect((await call(fresh, 'GET', '/api/owner/settings')).statusCode).toBe(200);
    expect((await call(other, 'GET', '/api/owner/settings')).statusCode, 'the other sign-in ended').toBeGreaterThanOrEqual(400);
    expect((await server.inject({ method: 'POST', url: '/api/login', payload: { email, password: PW } })).statusCode).toBe(401);
    await signIn(email, next);
    await owner.query('UPDATE users SET password_hash = $1 WHERE id = $2', [await hashPassword(PW), ownerId]);
  });
});
