// Retail as its own module (db/migrations/0188): the shop's till, today's sales and receipts have their own place, apart from the warehouse desk. Retail sells from Inventory's items and stock,
// so it needs Inventory and nothing else (the database refuses a company that has Retail without Inventory); the Retail storekeeper title works in Retail and Sales only.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { app as appPool, owner, seed, as, type Fixture } from './helpers.js';
import { buildServer } from '../src/api/server.js';
import { hashPassword } from '../src/auth/password.js';
import * as I from '../src/books/inventoryService.js';
import { OPTIONAL_MODULES, ROLE_MODULES, DEFAULT_MODULES, cleanModules } from '../src/books/modules.js';

let f: Fixture, server: FastifyInstance, firm: string, tea: string;
const cookies: Record<string, string> = {};
const emails: Record<string, string> = {};
async function signIn(who: string): Promise<string> {
  if (cookies[who]) return cookies[who]!;
  const res = await server.inject({ method: 'POST', url: '/api/login', payload: { email: emails[who], password: 'pw-123456' } });
  expect(res.statusCode).toBe(200);
  return (cookies[who] = String(res.headers['set-cookie']).split(';')[0]!);
}
const get = async (who: string, url: string) => server.inject({ method: 'GET', url, headers: { cookie: await signIn(who) } });
const post = async (who: string, url: string, payload: object) => server.inject({ method: 'POST', url, headers: { cookie: await signIn(who) }, payload });
async function person(who: string, title: string): Promise<void> {
  const hash = await hashPassword('pw-123456');
  const role = (await owner.query(`SELECT id FROM client_roles WHERE firm_id = $1 AND name = $2`, [firm, title])).rows[0].id;
  emails[who] = `${who}.${Date.now()}@example.com`;
  const id = (await owner.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', $2, $3, $4) RETURNING id`, [firm, who, emails[who], hash])).rows[0].id;
  await owner.query(`INSERT INTO memberships (user_id, company_id, role, client_role_id) VALUES ($1, $2, 'client_accountant', $3)`, [id, f.a.id, role]);
}
const co = () => `/api/companies/${f.a.id}`;

beforeAll(async () => {
  f = await seed();
  firm = (await owner.query('SELECT firm_id FROM companies WHERE id = $1', [f.a.id])).rows[0].firm_id;
  await owner.query(`UPDATE accounts SET is_bank = true WHERE id = $1`, [f.a.cash]);
  for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['1300', 'Inventory', 'asset'], ['2000', 'Payables', 'liability'], ['2050', 'Goods received not yet billed', 'liability']])
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [f.a.id, code, name, type]);
  await owner.query(`UPDATE companies SET modules = ARRAY['Inventory', 'Retail'] WHERE id = $1`, [f.a.id]);
  tea = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'TEA-9', name: 'Karak tea 250 g', unit: 'pack', salePrice: '10.00', barcode: '6281000000014' }));
  await as(f.staff, async (db) => {
    const id = await I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-03-01', lines: [{ itemId: tea, quantity: '40', unitCost: '6.00' }] });
    await I.postNote(db, id);
  });
  await person('shop', 'Retail storekeeper');
  await person('keeper', 'Storekeeper');
  server = buildServer({ pool: appPool, sessionSecret: 'test-secret' });
});
afterAll(async () => { await server.close(); });

describe('the module list', () => {
  it('Retail is an optional module and a role module; choosing it brings Inventory; a retail company starts with it and no other kind does', () => {
    expect(OPTIONAL_MODULES).toContain('Retail');
    expect(ROLE_MODULES).toContain('Retail');
    expect(cleanModules(['Retail'])).toEqual(['Inventory', 'Retail']);
    expect(cleanModules(['Inventory'])).toEqual(['Inventory']);
    expect(DEFAULT_MODULES.retail).toEqual(expect.arrayContaining(['Inventory', 'Retail']));
    for (const k of ['trading', 'restaurant', 'hospitality', 'services', 'construction', 'manpower', 'logistics', 'manufacturing', 'other'] as const) expect(DEFAULT_MODULES[k], k).not.toContain('Retail');
  });
  it('the database refuses Retail without Inventory, and accepts both', async () => {
    await expect(owner.query(`UPDATE companies SET modules = ARRAY['Retail'] WHERE id = $1`, [f.a.id])).rejects.toThrow(/companies_retail_needs_inventory/);
    await expect(owner.query(`UPDATE companies SET modules = ARRAY['Restaurant', 'Retail'] WHERE id = $1`, [f.a.id])).rejects.toThrow(/companies_retail_needs_inventory/);
    await owner.query(`UPDATE companies SET modules = ARRAY['Inventory', 'Retail'] WHERE id = $1`, [f.a.id]);
    expect((await owner.query(`SELECT modules FROM companies WHERE id = $1`, [f.a.id])).rows[0].modules).toEqual(['Inventory', 'Retail']);
  });
});

describe('the Retail storekeeper title', () => {
  it('works in Retail and Sales only: counter only, the amounts on, no Inventory, offered only where Retail is on', async () => {
    const r = (await owner.query(`SELECT permissions, limits, requires_module, can_approve, pos_mode FROM client_roles WHERE firm_id = $1 AND name = 'Retail storekeeper'`, [firm])).rows[0];
    expect(r.pos_mode).toBe(true);
    expect(r.requires_module).toBe('Retail');
    expect(r.can_approve).toBe(false);
    expect(r.limits?.hideAmounts ?? []).toEqual([]);
    expect(r.permissions.Retail).toBe('edit');
    expect(r.permissions.Sales).toBe('edit');
    for (const m of ['Inventory', 'Restaurant', 'Purchases', 'Expenses', 'Bank', 'Journal', 'Ledger', 'Reports', 'Ownership', 'OwnerReports', 'HRM']) expect(r.permissions[m], m).toBe('none');
  });
  it('the standard accounting titles can see Retail, and the Storekeeper and Operations cannot work in it', async () => {
    const rows = (await owner.query(`SELECT name, permissions FROM client_roles WHERE firm_id = $1`, [firm])).rows as { name: string; permissions: Record<string, string> }[];
    const level = (n: string) => rows.find((x) => x.name === n)?.permissions.Retail;
    expect(level('Client accountant')).toBe('edit');
    expect(level('Owner')).toBe('view');
    expect(level('Finance')).toBe('view');
    expect(level('Storekeeper')).toBe('none');
    expect(level('Operations')).toBe('none');
  });
});

describe('what the Retail storekeeper reaches on the server', () => {
  it('sells, looks items up by name or barcode, lists the day\'s sales and reads the receipt', async () => {
    const items = await get('shop', `${co()}/items`);
    expect(items.statusCode, items.body).toBe(200);
    const byCode = await get('shop', `${co()}/items/by-code?code=6281000000014`);
    expect(byCode.statusCode, byCode.body).toBe(200);
    expect((byCode.json() as { item: { id: string } | null }).item?.id).toBe(tea);
    expect((await get('shop', `${co()}/bank-accounts`)).statusCode).toBe(200);
    const sold = await post('shop', `${co()}/counter/sale`, { date: '2026-03-05', paidToAccountId: f.a.cash, method: 'cash', lines: [{ itemId: tea, quantity: '2', unitPrice: '10.00' }] });
    expect(sold.statusCode, sold.body).toBe(200);
    const made = sold.json() as { invoice: { id: string; total: string } };
    expect(made.invoice.total).toBe('23.00');
    expect((await get('shop', `${co()}/counter/sales?from=2026-03-05&to=2026-03-05`)).statusCode).toBe(200);
    const receipt = await get('shop', `${co()}/counter/sales/${made.invoice.id}/receipt`);
    expect(receipt.statusCode, receipt.body).toBe(200);
    expect(receipt.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
  });
  it('cannot reach the warehouse: no new items, no stock notes, no goods in, no warehouses, no stock value', async () => {
    expect((await post('shop', `${co()}/items`, { sku: 'X-1', name: 'New thing', unit: 'each' })).statusCode).toBe(403);
    expect((await post('shop', `${co()}/stock-notes`, { type: 'grn', date: '2026-03-05', lines: [] })).statusCode).toBe(403);
    expect((await post('shop', `${co()}/stock-notes/quick`, { type: 'grn', date: '2026-03-05', lines: [] })).statusCode).toBe(403);
    expect((await post('shop', `${co()}/counter/receive`, { date: '2026-03-05', lines: [] })).statusCode).toBe(403);
    expect((await get('shop', `${co()}/warehouses`)).statusCode).toBe(403);
    expect((await get('shop', `${co()}/stock-value`)).statusCode).toBe(403);
  });
  it('the Storekeeper, who has Inventory but not Retail, keeps the warehouse and cannot sell over the Retail counter without Sales', async () => {
    expect((await get('keeper', `${co()}/warehouses`)).statusCode).toBe(200);
    expect((await get('keeper', `${co()}/counter/sales?from=2026-03-05&to=2026-03-05`)).statusCode).toBe(403);
  });
});
