// Waste at the restaurant counter (2026-12-23): materials that go to waste are a goods-out note with a reason, charged to their own expense account, 5370 Food waste, instead of
// cost of sales. The account is added to a company's chart while it has the Restaurant module. The reason is saved on the note (spoiled, spilled, remade, staff meal, other) and a
// posted note can never change it. An ordinary goods-out note (a delivery) is untouched: it still goes to cost of sales.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { app as appPool, owner, seed, as, type Fixture } from './helpers.js';
import { buildServer } from '../src/api/server.js';
import { hashPassword } from '../src/auth/password.js';
import * as I from '../src/books/inventoryService.js';

let f: Fixture, server: FastifyInstance, flour: string, milk: string;
const cookies: Record<string, string> = {};
const emails: Record<string, string> = {};
async function signIn(who: string): Promise<string> {
  if (cookies[who]) return cookies[who]!;
  const res = await server.inject({ method: 'POST', url: '/api/login', payload: { email: emails[who], password: 'pw-123456' } });
  expect(res.statusCode).toBe(200);
  return (cookies[who] = String(res.headers['set-cookie']).split(';')[0]!);
}
const post = async (who: string, url: string, payload: object) => server.inject({ method: 'POST', url, headers: { cookie: await signIn(who) }, payload });
const get = async (who: string, url: string) => server.inject({ method: 'GET', url, headers: { cookie: await signIn(who) } });
async function cashier(name: string, permissions: object): Promise<void> {
  const firm = (await owner.query('SELECT firm_id FROM companies WHERE id = $1', [f.a.id])).rows[0].firm_id;
  const role = (await owner.query(`INSERT INTO client_roles (firm_id, name, permissions, pos_mode) VALUES ($1, $2, $3, true) RETURNING id`, [firm, name, JSON.stringify(permissions)])).rows[0].id;
  emails[name] = `${name.replace(/\W+/g, '.').toLowerCase()}.${Date.now()}@example.com`;
  const uid = (await owner.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', $2, $3, $4) RETURNING id`, [firm, name, emails[name], await hashPassword('pw-123456')])).rows[0].id;
  await owner.query(`INSERT INTO memberships (user_id, company_id, role, client_role_id) VALUES ($1, $2, 'client_accountant', $3)`, [uid, f.a.id, role]);
}
const co = () => `/api/companies/${f.a.id}`;
const stock = async (id: string) => (await owner.query('SELECT qty_on_hand::text AS q, value_on_hand::text AS v FROM items WHERE id = $1', [id])).rows[0] as { q: string; v: string };
const bal = async (code: string) => (await owner.query(`SELECT coalesce(sum(jl.debit - jl.credit), 0)::text AS b FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id WHERE a.company_id = $1 AND a.code = $2`, [f.a.id, code])).rows[0].b as string;
const waste = (who: string, payload: object = {}) => post(who, `${co()}/stock-notes/quick`, {
  type: 'gdn', date: '2026-03-05', wasteReason: 'spoiled', lines: [{ itemId: flour, quantity: '2' }], ...payload });

beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1300', 'Inventory', 'asset'], ['5000', 'Cost of sales', 'expense'], ['2050', 'Goods received not yet billed', 'liability']])
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [f.a.id, code, name, type]);
  await owner.query(`UPDATE companies SET modules = ARRAY['Restaurant'] WHERE id = $1`, [f.a.id]);   // the account arrives with the module
  flour = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'FL', name: 'Flour', unit: 'kg' }));
  milk = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'MK', name: 'Milk', unit: 'l' }));
  await as(f.staff, (db) => I.quickNote(db, f.a.id, { type: 'grn', date: '2026-03-01', lines: [{ itemId: flour, quantity: '10', unitCost: '3.00' }, { itemId: milk, quantity: '10', unitCost: '4.50' }] }));
  await cashier('Waste cashier', { Restaurant: 'edit' });
  await cashier('Waste viewer', { Restaurant: 'view' });
  emails.outsider = (await owner.query('UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING email', [await hashPassword('pw-123456'), f.b.clientAccountant])).rows[0].email;
  server = buildServer({ pool: appPool, sessionSecret: 'test-secret' });
});
afterAll(async () => { await server.close(); });

describe('waste at the restaurant counter', () => {
  it('adds 5370 Food waste to a restaurant\'s chart as a cost of sales expense, and to no other company', async () => {
    const a = (await owner.query(`SELECT type, pnl_group AS g, name, name_ar AS "nameAr" FROM accounts WHERE company_id = $1 AND code = '5370'`, [f.a.id])).rows[0];
    expect(a).toMatchObject({ type: 'expense', g: 'cost_of_sales', name: 'Food waste' });
    expect(a.nameAr).toBeTruthy();
    expect((await owner.query(`SELECT 1 FROM accounts WHERE company_id = $1 AND code = '5370'`, [f.b.id])).rows.length).toBe(0);
  });
  it('takes the stock out at average cost, charges Food waste, not cost of sales, and saves the reason', async () => {
    const res = await waste('Waste cashier', { wasteReason: 'spilled' });
    expect(res.statusCode, res.body).toBe(200);
    const out = res.json() as { id: string; number: string; totalValue: string };
    expect(out.totalValue).toBe('6.00');                                  // 2 kg at the average of 3.00
    expect(await stock(flour)).toEqual({ q: '8.000', v: '24.00' });
    expect(await bal('5370')).toBe('6.00');
    expect(await bal('5000')).toBe('0');                                   // never cost of sales
    expect(await bal('1300')).toBe(await (async () => (await owner.query(`SELECT (sum(value_on_hand))::text AS v FROM items WHERE company_id = $1`, [f.a.id])).rows[0].v)());
    const note = (await owner.query('SELECT type, status, waste_reason AS r FROM stock_notes WHERE id = $1', [out.id])).rows[0];
    expect(note).toMatchObject({ type: 'gdn', status: 'posted', r: 'spilled' });
  });
  it('shows the reason and the Food waste account on the note and in the notes list', async () => {
    const list = (await get('Waste cashier', `${co()}/stock-notes?type=gdn`)).json() as { number: string; wasteReason: string | null; otherAccountCode: string }[];
    expect(list.some((n) => n.wasteReason === 'spilled' && n.otherAccountCode === '5370')).toBe(true);
  });
  it('needs a reason from the list, and a waste note has no customer', async () => {
    const none = await waste('Waste cashier', { wasteReason: '  ' });          // blank: an ordinary goods-out note, to cost of sales, not waste
    expect(none.statusCode, none.body).toBe(200);
    const bad = await waste('Waste cashier', { wasteReason: 'because' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().key).toBe('err.wasteReason');
    const customer = await as(f.staff, (db) => db.query(`INSERT INTO contacts (company_id, name, is_customer) VALUES ($1, 'A customer', true) RETURNING id`, [f.a.id]).then((r) => r.rows[0].id as string));
    const withCustomer = await waste('Waste cashier', { contactId: customer });
    expect(withCustomer.statusCode).toBe(400);
    expect(withCustomer.json().key).toBe('err.wasteCustomer');
  });
  it('is only for goods out, and is refused when the stock is not there', async () => {
    const asIn = await post('Waste cashier', `${co()}/stock-notes/quick`, { type: 'grn', date: '2026-03-05', wasteReason: 'spoiled', lines: [{ itemId: flour, quantity: '1', unitCost: '3.00' }] });
    expect(asIn.statusCode).toBe(400);
    expect(asIn.json().key).toBe('err.wasteType');
    const tooMuch = await waste('Waste cashier', { lines: [{ itemId: flour, quantity: '500' }] });
    expect(tooMuch.statusCode).toBe(400);
    expect(tooMuch.json().key).toBe('err.notEnoughStock');
  });
  it('leaves an ordinary delivery alone: it still goes to cost of sales', async () => {
    const before = await bal('5000');
    const res = await post('Waste cashier', `${co()}/stock-notes/quick`, { type: 'gdn', date: '2026-03-05', lines: [{ itemId: milk, quantity: '1' }] });
    expect(res.statusCode, res.body).toBe(200);
    expect(Number(await bal('5000')) - Number(before)).toBe(4.5);
    expect((await owner.query('SELECT waste_reason FROM stock_notes WHERE id = $1', [res.json().id])).rows[0].waste_reason).toBeNull();
  });
  it('is refused to a title that may only view, and unseen by another company', async () => {
    expect((await waste('Waste viewer')).statusCode).toBe(403);
    expect((await waste('outsider')).statusCode).toBe(404);
  });
  it('cannot be changed once posted, and the database refuses a waste note to any other account', async () => {
    const res = await waste('Waste cashier');
    const id = res.json().id as string;
    await expect(owner.query(`UPDATE stock_notes SET waste_reason = 'other' WHERE id = $1`, [id])).rejects.toThrow(/never changed/i);
    // a hand-made draft that says waste but charges cost of sales is refused
    const cos = (await owner.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '5000'`, [f.a.id])).rows[0].id;
    const wh = (await owner.query(`SELECT default_warehouse($1) AS id`, [f.a.id])).rows[0].id;
    await expect(owner.query(`INSERT INTO stock_notes (company_id, type, note_date, other_account_id, warehouse_id, waste_reason) VALUES ($1, 'gdn', '2026-03-05', $2, $3, 'spoiled')`, [f.a.id, cos, wh])).rejects.toThrow(/waste/i);
    // and a goods-received note cannot carry a reason
    const grni = (await owner.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '2050'`, [f.a.id])).rows[0].id;
    await expect(owner.query(`INSERT INTO stock_notes (company_id, type, note_date, other_account_id, warehouse_id, waste_reason) VALUES ($1, 'grn', '2026-03-05', $2, $3, 'spoiled')`, [f.a.id, grni, wh])).rejects.toThrow();
  });
  it('is logged: who recorded the waste is in the audit log', async () => {
    const res = await waste('Waste cashier');
    const rows = (await owner.query(`SELECT user_id, detail::text AS d FROM audit_log WHERE table_name = 'stock_notes' AND row_id = $1`, [res.json().id])).rows;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.user_id)).toBe(true);                         // every row says who
    expect(rows.some((r) => String(r.d).includes('spoiled'))).toBe(true);   // and the reason is in what was written
  });
});
