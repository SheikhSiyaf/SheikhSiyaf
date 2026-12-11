// The import flow through the HTTP API, attacked: no session, wrong role, another company's id, hostile and oversized input,
// the same file sent twice at once, and values written to look like code. Nothing may change that should not, and nothing may answer with a server error.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { app as appPool, owner, seed, type Fixture } from './helpers.js';
import { runRowLimit } from '../src/books/importRules.js';
import { buildServer } from '../src/api/server.js';
import { hashPassword } from '../src/auth/password.js';

let f: Fixture; let server: FastifyInstance;
const emails: Record<string, string> = {};
beforeAll(async () => {
  f = await seed();
  const hash = await hashPassword('pw-123456');
  for (const [k, id] of Object.entries({ clientA: f.a.clientAccountant, viewerA: f.a.clientViewer, clientB: f.b.clientAccountant })) {
    emails[k] = (await owner.query('UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING email', [hash, id])).rows[0].email;
  }
  server = buildServer({ pool: appPool, sessionSecret: 'test-secret' });
});
afterAll(async () => { await server.close(); });

async function signIn(who: string): Promise<string> {
  const res = await server.inject({ method: 'POST', url: '/api/login', payload: { email: emails[who], password: 'pw-123456' } });
  expect(res.statusCode).toBe(200);
  return String(res.headers['set-cookie']).split(';')[0]!;
}
const call = (cookie: string | undefined, company: string, kind: string, action: string, payload: unknown) => server.inject({
  method: 'POST', url: `/api/companies/${company}/import/${kind}/${action}`, headers: cookie ? { cookie } : {}, payload: payload as object });
const n = async (sql: string, args: unknown[]) => (await owner.query(sql, args)).rows[0].n as number;
const names = (prefix: string, count: number) => [['Name *', 'City'], ...Array.from({ length: count }, (_, i) => [`${prefix} ${i}`, 'Riyadh'])];

describe('who may import', () => {
  it('no session: every step is refused', async () => {
    for (const a of ['preview', 'run', 'health']) expect((await call(undefined, f.a.id, 'customers', a, { rows: names('NoSess', 1) })).statusCode).toBe(401);
    expect(await n(`SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND name LIKE 'NoSess%'`, [f.a.id])).toBe(0);
  });
  it('a view-only person can neither import nor change anything', async () => {
    const c = await signIn('viewerA');
    const r = await call(c, f.a.id, 'customers', 'run', { rows: names('Viewer', 2) });
    expect(r.statusCode).toBeGreaterThanOrEqual(400); expect(r.statusCode).toBeLessThan(500);
    expect(await n(`SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND name LIKE 'Viewer%'`, [f.a.id])).toBe(0);
  });
  it("another company's id is not found, for every step, and nothing is written there", async () => {
    const c = await signIn('clientA');
    for (const a of ['preview', 'run', 'health']) {
      const r = await call(c, f.b.id, 'customers', a, { rows: names('Crossed', 1) });
      expect([403, 404]).toContain(r.statusCode);
    }
    expect(await n(`SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND name LIKE 'Crossed%'`, [f.b.id])).toBe(0);
  });
  it('the health check shows only the asking company', async () => {
    await owner.query(`INSERT INTO contacts (company_id, is_customer, name, country, vat_number, status) VALUES ($1, true, 'BSecretTwinOne', 'SA', '311111111100003', 'active'), ($1, true, 'BSecretTwinTwo', 'SA', '311111111100003', 'active')`, [f.b.id]);
    const r = await call(await signIn('clientA'), f.a.id, 'customers', 'health', {});
    expect(r.statusCode).toBe(200);
    expect(r.body).not.toContain('BSecret');
  });
});

describe('hostile and oversized input never causes a server error', () => {
  it.each([
    ['rows missing', {}], ['rows a string', { rows: 'x' }], ['rows an object', { rows: { a: 1 } }], ['a row that is not a list', { rows: ['x'] }],
    ['nested objects', { rows: [[{ a: 1 }], [{ b: 2 }]] }], ['null cells', { rows: [['Name *'], [null]] }], ['numbers as cells', { rows: [['Name *'], [12345]] }],
    ['empty rows', { rows: [] }], ['a header only', { rows: [['Name *']] }],
  ])('%s', async (_label, payload) => {
    const c = await signIn('clientA');
    for (const a of ['preview', 'run']) expect((await call(c, f.a.id, 'customers', a, payload)).statusCode, `${_label} ${a}`).toBeLessThan(500);
  });
  it('an unknown or malformed kind is a clean error', async () => {
    const c = await signIn('clientA');
    for (const k of ['nothing', 'customers%27--', '..%2F..%2Fetc', 'CUSTOMERS']) expect((await call(c, f.a.id, k, 'preview', { rows: names('K', 1) })).statusCode, k).toBeLessThan(500);
  });
  it('too many rows is refused, and a huge cell does not crash anything', async () => {
    const c = await signIn('clientA');
    const many = await call(c, f.a.id, 'customers', 'preview', { rows: names('Many', 5100) });
    expect(many.statusCode).toBe(400);
    const huge = await call(c, f.a.id, 'customers', 'preview', { rows: [['Name *', 'City'], ['H'.repeat(200_000), 'x']] });
    expect(huge.statusCode).toBeLessThan(500);
    if (huge.statusCode === 200) expect(huge.json().rows[0].status).toBe('error');
    const run = await call(c, f.a.id, 'customers', 'run', { rows: [['Name *', 'City'], ['H'.repeat(200_000), 'x']] });
    expect(run.statusCode).toBeLessThan(500);
    expect(await n(`SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND name LIKE 'HHHHH%'`, [f.a.id])).toBe(0);
  });
  it('a body over the limit is refused, not processed', async () => {
    const c = await signIn('clientA');
    const r = await call(c, f.a.id, 'customers', 'preview', { rows: [['Name *'], ['x'.repeat(9 * 1024 * 1024)]] });
    expect(r.statusCode).toBe(413);
  });
  it('values that look like SQL or markup are stored as plain text and break nothing', async () => {
    const c = await signIn('clientA');
    const evil = [`Robert'); DROP TABLE contacts;--`, '<script>alert(1)</script>', '=HYPERLINK("http://evil.example","x")', '__proto__', '${7*7}'];
    const r = await call(c, f.a.id, 'customers', 'run', { rows: [['Name *', 'City'], ...evil.map((e) => [e, 'Riyadh'])] });
    expect(r.statusCode).toBe(200);
    const got = (await owner.query(`SELECT name FROM contacts WHERE company_id = $1 AND name = ANY($2)`, [f.a.id, evil])).rows.map((x) => x.name).sort();
    expect(got).toEqual([...evil].sort());
    expect(await n(`SELECT count(*)::int AS n FROM contacts WHERE company_id = $1`, [f.a.id])).toBeGreaterThan(0);
  });
});

describe('the same file sent twice at once', () => {
  it('adds each customer exactly once', async () => {
    const c = await signIn('clientA');
    const rows = names('Race', 25);
    const res = await Promise.all([1, 2, 3, 4].map(() => call(c, f.a.id, 'customers', 'run', { rows })));
    for (const r of res) expect(r.statusCode, r.body).toBeLessThan(500);
    expect(await n(`SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND name LIKE 'Race %' AND is_customer`, [f.a.id])).toBe(25);
  });
  it('adds an item or an account once, too', async () => {
    const c = await signIn('clientA');
    const rows = [['Code *', 'Name *'], ['RACE-1', 'Race item']];
    const res = await Promise.all([1, 2, 3].map(() => call(c, f.a.id, 'items', 'run', { rows })));
    for (const r of res) expect(r.statusCode, r.body).toBeLessThan(500);
    expect(await n(`SELECT count(*)::int AS n FROM items WHERE company_id = $1 AND sku = 'RACE-1'`, [f.a.id])).toBe(1);
  });
});

describe('the largest allowed file', () => {
  it('5,000 customers import correctly in parts, in a reasonable time, and a second go adds nothing; all of them in one request is refused', async () => {
    const c = await signIn('clientA');
    const rows = names('Big', 5000);
    // One request with the whole file is what ended in a 502 page on a slow database: the server now refuses it and says why.
    const whole = await call(c, f.a.id, 'customers', 'run', { rows });
    expect(whole.statusCode).toBe(400);
    expect(whole.json().key).toBe('err.importRunTooMany');
    expect(await n(`SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND name LIKE 'Big %'`, [f.a.id])).toBe(0);
    // The screen sends it in parts of the limit; each part is a short request of its own.
    const head = rows.slice(0, 1), data = rows.slice(1), part = runRowLimit('customers')!;
    let imported = 0;
    const t0 = Date.now();
    for (let i = 0; i < data.length; i += part) {
      const r = await call(c, f.a.id, 'customers', 'run', { rows: [...head, ...data.slice(i, i + part)] });
      expect(r.statusCode, r.body.slice(0, 200)).toBe(200);
      imported += r.json().imported;
    }
    const secs = (Date.now() - t0) / 1000;
    expect(imported).toBe(5000);
    expect(secs, `took ${secs}s`).toBeLessThan(90);
    expect(await n(`SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND name LIKE 'Big %'`, [f.a.id])).toBe(5000);
    const again = await call(c, f.a.id, 'customers', 'preview', { rows });
    expect(again.json().counts).toEqual({ new: 0, exists: 5000, error: 0 });
  }, 180_000);
});
