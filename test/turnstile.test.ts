// Cloudflare Turnstile on the sign-up: off unless both keys are set; on, a missing or refused token creates nothing, and Cloudflare being unreachable fails closed.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { app as appPool, owner } from './helpers.js';
import { buildServer } from '../src/api/server.js';
import { turnstileConfig, VERIFY_URL, type TurnstileConfig } from '../src/auth/turnstile.js';

const PEPPER = 'p'.repeat(40);
let n = 0;
const uniq = () => `${Date.now().toString(36)}${(n++).toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
let ipn = 10;
const nextIp = () => `10.88.${(ipn >> 8) & 255}.${ipn++ & 255}`;
const calls: { url: string; secret: string | null; response: string | null; remoteip: string | null }[] = [];
let reply: unknown = { success: true };
const fakeFetch: NonNullable<TurnstileConfig['fetch']> = async (url, init) => {
  calls.push({ url, secret: init.body.get('secret'), response: init.body.get('response'), remoteip: init.body.get('remoteip') });
  if (reply instanceof Error) throw reply;
  return { json: async () => reply };
};
const form = () => { const s = uniq(); return { fullName: 'Test Person', email: `t.${s}@throwaway-test.example.com`, password: 'Correct-Horse-9', companyName: `Turnstile Co ${s}`, country: 'SA', crNumber: String(Math.floor(1e9 + Math.random() * 9e9)), city: 'Riyadh', acceptTerms: true, website: '', lang: 'en' }; };

describe('Turnstile on sign-up', () => {
  let on: FastifyInstance; let plain: FastifyInstance;
  beforeAll(() => {
    on = buildServer({ pool: appPool, sessionSecret: 'ts-secret', trustProxy: 1, publicUrl: 'https://app.example', signup: { enabled: true, pepper: PEPPER }, turnstile: { siteKey: 'pub-key', secret: 'sec-key', fetch: fakeFetch } });
    plain = buildServer({ pool: appPool, sessionSecret: 'ts-secret-2', trustProxy: 1, publicUrl: 'https://app.example', signup: { enabled: true, pepper: PEPPER } });
  });
  afterAll(async () => { await on?.close(); await plain?.close(); });
  const post = (srv: FastifyInstance, body: Record<string, unknown>) => srv.inject({ method: 'POST', url: '/api/signup', payload: body as never, headers: { 'x-forwarded-for': nextIp() } });
  const pending = async (email: string) => Number((await owner.query(`SELECT count(*) AS n FROM email_outbox WHERE to_email = $1 AND kind = 'signup'`, [email])).rows[0].n);

  it('is off without both keys: no widget key is offered and sign-up works as before', async () => {
    expect(turnstileConfig({})).toBeUndefined();
    expect(turnstileConfig({ TURNSTILE_SITE_KEY: 'a' })).toBeUndefined();
    expect(turnstileConfig({ TURNSTILE_SITE_KEY: 'a', TURNSTILE_SECRET_KEY: 'b' })).toEqual({ siteKey: 'a', secret: 'b' });
    expect((await plain.inject({ method: 'GET', url: '/api/signup/config' })).json().turnstileSiteKey).toBeUndefined();
    const f = form();
    expect((await post(plain, f)).statusCode).toBe(200);
    expect(await pending(f.email)).toBe(1);
  });

  it('hands out only the public site key', async () => {
    const r = (await on.inject({ method: 'GET', url: '/api/signup/config' })).json();
    expect(r.turnstileSiteKey).toBe('pub-key');
    expect(JSON.stringify(r)).not.toContain('sec-key');
  });

  it('refuses a sign-up with no token or a refused token, and nothing is created or e-mailed', async () => {
    calls.length = 0; reply = { success: true };
    const a = form();
    const none = await post(on, a);
    expect(none.statusCode).toBe(403); expect(none.json().key).toBe('err.captcha'); expect(calls.length).toBe(0);
    reply = { success: false, 'error-codes': ['invalid-input-response'] };
    const b = form();
    const bad = await post(on, { ...b, turnstileToken: 'nope' });
    expect(bad.statusCode).toBe(403); expect(bad.json().key).toBe('err.captcha');
    expect(await pending(a.email)).toBe(0); expect(await pending(b.email)).toBe(0);
  });

  it('accepts a token Cloudflare approves, and asks Cloudflare with the secret, the token and the visitor address', async () => {
    calls.length = 0; reply = { success: true };
    const f = form();
    const r = await post(on, { ...f, turnstileToken: 'good-token' });
    expect(r.statusCode).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: VERIFY_URL, secret: 'sec-key', response: 'good-token' });
    expect(calls[0]!.remoteip).toMatch(/^10\.88\./);
    expect(await pending(f.email)).toBe(1);
  });

  it('fails closed when Cloudflare cannot be reached, and refuses oversized tokens without asking', async () => {
    calls.length = 0; reply = new Error('down');
    const down = await post(on, { ...form(), turnstileToken: 'x' });
    expect(down.statusCode).toBe(503); expect(down.json().key).toBe('err.captchaDown');
    calls.length = 0; reply = { success: true };
    expect((await post(on, { ...form(), turnstileToken: 'x'.repeat(2200) })).statusCode).toBe(403);
    expect(calls.length).toBe(0);
  });

  it('only allows Cloudflare in the page policy when the check is on', async () => {
    const csp = String((await on.inject({ method: 'GET', url: '/' })).headers['content-security-policy']);
    expect(csp).toContain('script-src \'self\' https://challenges.cloudflare.com');
    expect(csp).toContain('frame-src \'self\' blob: https://challenges.cloudflare.com');
    expect(String((await plain.inject({ method: 'GET', url: '/' })).headers['content-security-policy'])).not.toContain('cloudflare');
  });
});
