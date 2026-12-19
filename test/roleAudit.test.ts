// Audit of the role limits: every GET route is asked as a person holding the preset Operations role, and the routes no role rule covers are
// pinned to a reviewed list (a new company route without a rule has to be looked at and added here on purpose).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { app as appPool, owner, seed, type Fixture } from './helpers.js';
import { buildServer } from '../src/api/server.js';
import { hashPassword } from '../src/auth/password.js';
import { isMoneyKey } from '../src/books/roleLimits.js';
import { hasRoleRule } from '../src/api/permissions.js';
import * as S from '../src/books/documentsService.js';
import { as } from './helpers.js';

let f: Fixture; let server: FastifyInstance; let email = '';
const FAKE = '00000000-0000-4000-8000-000000000001';

beforeAll(async () => {
  f = await seed();
  const hash = await hashPassword('pw-123456');
  email = (await owner.query('UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING email', [hash, f.a.clientAccountant])).rows[0].email;
  await owner.query(`INSERT INTO items (company_id, sku, name, sale_price, qty_on_hand, value_on_hand, created_by) VALUES ($1, 'BOLT', 'Bolt', 12.50, 40, 500, $2) ON CONFLICT DO NOTHING`, [f.a.id, f.staff]);
  server = buildServer({ pool: appPool, sessionSecret: 'test-secret' });
});
afterAll(async () => { await server.close(); });

const routes = (): string[] => {
  const out = new Set<string>();
  for (const file of readdirSync('src/api')) {
    if (!file.endsWith('.ts')) continue;
    for (const m of readFileSync(`src/api/${file}`, 'utf8').matchAll(/app\.get(?:<[^>]*>)?\(\s*'([^']+)'/g)) out.add(m[1]!);
  }
  return [...out].sort();
};
const fill = (p: string): string => p.replace(/:companyId|:cid/g, f.a.id).replace(/^(\/api\/companies\/):id/, `$1${f.a.id}`).replace(/:[A-Za-z]+/g, FAKE);

/** Non-empty money values anywhere in a JSON body. */
function moneyHits(v: unknown, path = '', out: string[] = []): string[] {
  if (Array.isArray(v)) v.slice(0, 20).forEach((x, i) => moneyHits(x, `${path}[${i}]`, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (isMoneyKey(k) && x !== null && x !== '' && x !== 0 && x !== '0.00' && typeof x !== 'boolean' && typeof x !== 'object') out.push(`${path}.${k}=${String(x).slice(0, 14)}`);
    else moneyHits(x, `${path}.${k}`, out);
  }
  return out;
}

async function asRole(name: string): Promise<string> {
  const admin = (await owner.query('UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING email', [await hashPassword('pw-123456'), f.admin])).rows[0].email;
  const sign = async (e: string) => String((await server.inject({ method: 'POST', url: '/api/login', payload: { email: e, password: 'pw-123456' } })).headers['set-cookie']).split(';')[0]!;
  const a = await sign(admin);
  const roles = (await server.inject({ method: 'GET', url: '/api/admin/roles', headers: { cookie: a } })).json() as { id: string; name: string }[];
  const role = roles.find((r) => r.name === name)!;
  const r = await server.inject({ method: 'POST', url: `/api/admin/companies/${f.a.id}/users/${f.a.clientAccountant}/role`, headers: { cookie: a }, payload: { clientRoleId: role.id } });
  expect(r.statusCode).toBeLessThan(300);
  return sign(email);
}


/** Routes that carry a number which is not a company figure: the VAT rate and number, setup progress, the product's own price list, the market exchange rates (open to everyone by rule). */
const NOT_FIGURES = [/^\/api\/companies\/:id$/, /\/calendar\/settings$/, /\/checklist$/, /\/print-header$/, /^\/api\/me$/, /^\/api\/owner\/plans$/, /^\/api\/public\/site-data$/, /\/fx\/rates?$/];
/** Company routes with no role rule, each looked at: they carry names, dates, counts or the person's own settings, never a figure. */
const REVIEWED_OPEN = ['/api/companies/:id', '/api/companies/:id/branding', '/api/companies/:id/calendar', '/api/companies/:id/calendar/custom', '/api/companies/:id/calendar/settings', '/api/companies/:id/checklist',
  '/api/companies/:id/checklist/setup', '/api/companies/:id/contacts', '/api/companies/:id/dashboard', '/api/companies/:id/dashboard/defaults', '/api/companies/:id/document-fields', '/api/companies/:id/document-settings',
  '/api/companies/:id/logo', '/api/companies/:id/stamp', '/api/companies/:id/notifications', '/api/companies/:id/portal/letters', '/api/companies/:id/portal/overview', '/api/companies/:id/portal/requests', '/api/companies/:id/portal/uploads',
  '/api/companies/:id/print-header', '/api/companies/:id/salesmen', '/api/companies/:id/search'];   // salesmen: the staff names a customer's salesman is chosen from (like the contacts list), with a count of customers, never a figure

describe('role audit', () => {
  it('no company route is left without a rule unless it was reviewed', () => {
    const open = routes().filter((r) => r.startsWith('/api/companies/:id') && !hasRoleRule('GET', fill(r)));
    expect(open.filter((r) => !REVIEWED_OPEN.includes(r))).toEqual([]);
  });

  it('Operations is handed no figure by any GET route', async () => {
    const cookie = await asRole('Operations');
    const bad: string[] = [];
    for (const r of routes()) {
      const res = await server.inject({ method: 'GET', url: fill(r), headers: { cookie } });
      if (res.statusCode !== 200 || NOT_FIGURES.some((x) => x.test(r))) continue;
      let body: unknown; try { body = res.json(); } catch { continue; }
      const hits = moneyHits(body);
      if (hits.length) bad.push(`${r} ${hits.slice(0, 3).join(' ')}`);
    }
    expect(bad).toEqual([]);
  });

  it('with real invoices in the books, Operations and Commercial are given the names and no customer figures', async () => {
    for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability'], ['2100', 'Output VAT', 'liability']])
      await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [f.a.id, code, name, type]);
    const cust = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Najd Facilities', vatNumber: '300099999900003' }));
    await as(f.staff, async (db) => { const d = await S.saveDraft(db, f.a.id, { type: 'invoice', contactId: cust, issueDate: '2026-11-03', lines: [{ description: 'Steel', quantity: '2', unitPrice: '1000.00', accountId: f.a.sales, vatCode: 'standard' }] }); await S.issueDocument(db, d); });
    for (const role of ['Operations', 'Commercial']) {
      const cookie = await asRole(role);
      const get = (u: string) => server.inject({ method: 'GET', url: u, headers: { cookie } });
      const C = `/api/companies/${f.a.id}`;
      expect((await get(`${C}/open-documents?contactId=${cust}&direction=received`)).statusCode, `${role}: open invoices`).toBe(403);
      const list = (await get(`${C}/contacts`)).json() as { name: string; balanceDue: string | null; overdue: string | null }[];
      const najd = list.find((x) => x.name === 'Najd Facilities')!;
      expect(najd, `${role}: the name stays for pickers`).toBeTruthy();
      expect([najd.balanceDue, najd.overdue], `${role}: what the customer owes`).toEqual([null, null]);
      expect((await get(`${C}/go-live`)).statusCode, `${role}: migration report`).toBe(403);
      expect((await get(`${C}/review/overview?month=2026-11-30`)).statusCode, `${role}: review`).toBe(403);
      const widgets = ((await get(`${C}/dashboard`)).json() as { layout: { widgets: { type: string }[] } }).layout.widgets.map((w) => w.type);
      for (const t of ['receivables', 'overdue_invoices', 'net_profit', 'income_expense', 'vat_due', 'cash']) expect(widgets, `${role}: ${t} card`).not.toContain(t);
    }
  });
});
