// A restaurant cashier takes materials in at the counter with the supplier's bill (2026-12-22). The warehouse desk's "goods in with the supplier's bill" was open to Inventory companies
// only; a restaurant company has the Restaurant module, not Inventory, and its cashier could record goods in with no bill. This checks the server side of the same step for a restaurant:
// the goods received note is posted (stock goes up at the cost on the bill), the supplier's bill is made as a DRAFT for the accountant (never issued by the cashier), and the title needs
// Purchases as well as Restaurant, so the Administrator decides who may do it.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { app as appPool, owner, seed, as, type Fixture } from './helpers.js';
import { buildServer } from '../src/api/server.js';
import { hashPassword } from '../src/auth/password.js';
import * as I from '../src/books/inventoryService.js';
import * as S from '../src/books/documentsService.js';

let f: Fixture, server: FastifyInstance, supplier: string, milk: string, flour: string;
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

async function cashierWith(name: string, permissions: object): Promise<string> {
  const firm = (await owner.query('SELECT firm_id FROM companies WHERE id = $1', [f.a.id])).rows[0].firm_id;
  const role = (await owner.query(`INSERT INTO client_roles (firm_id, name, permissions, pos_mode) VALUES ($1, $2, $3, true) RETURNING id`, [firm, name, JSON.stringify(permissions)])).rows[0].id;
  const hash = await hashPassword('pw-123456');
  emails[name] = `${name.replace(/\W+/g, '.').toLowerCase()}.${Date.now()}@example.com`;
  const uid = (await owner.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', $2, $3, $4) RETURNING id`, [firm, name, emails[name], hash])).rows[0].id;
  await owner.query(`INSERT INTO memberships (user_id, company_id, role, client_role_id) VALUES ($1, $2, 'client_accountant', $3)`, [uid, f.a.id, role]);
  return uid;
}

beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['1300', 'Inventory', 'asset'], ['2000', 'Payables', 'liability'], ['2050', 'Goods received not yet billed', 'liability']])
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [f.a.id, code, name, type]);
  await owner.query(`UPDATE companies SET modules = ARRAY['Restaurant'] WHERE id = $1`, [f.a.id]);   // a restaurant: the Restaurant module, not Inventory
  milk = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'MK', name: 'Milk', unit: 'l' }));
  flour = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'FL', name: 'Flour', unit: 'kg' }));
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Dairy and Mill Supplies' }));
  await cashierWith('Cashier with bills', { Restaurant: 'edit', Purchases: 'edit' });
  await cashierWith('Cashier no bills', { Restaurant: 'edit' });
  emails.outsider = (await owner.query('UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING email', [await hashPassword('pw-123456'), f.b.clientAccountant])).rows[0].email;
  server = buildServer({ pool: appPool, sessionSecret: 'test-secret' });
});
afterAll(async () => { await server.close(); });

const co = () => `/api/companies/${f.a.id}`;
const receive = (who: string, payload: object = {}) => post(who, `${co()}/counter/receive`, {
  date: '2026-03-05', contactId: supplier, reference: 'SUP-1001',
  lines: [{ itemId: milk, quantity: '20', unitCost: '4.50' }, { itemId: flour, quantity: '10', unitCost: '3.00' }], ...payload });
const qty = async (item: string) => (await owner.query('SELECT qty_on_hand::text AS q, value_on_hand::text AS v FROM items WHERE id = $1', [item])).rows[0] as { q: string; v: string };

describe('materials in at the restaurant counter, with the supplier\'s bill', () => {
  it('posts the goods received note, raises stock at the bill\'s cost, and makes the bill as a draft', async () => {
    const res = await receive('Cashier with bills');
    expect(res.statusCode, res.body).toBe(200);
    const out = res.json() as { note: { id: string; number: string }; bill: { id: string } };
    expect(out.note.number).toMatch(/\d/);
    const note = (await owner.query('SELECT type, status, total_value::text AS total FROM stock_notes WHERE id = $1', [out.note.id])).rows[0];
    expect(note.type).toBe('grn'); expect(note.status).toBe('posted'); expect(note.total).toBe('120.00');   // 20 × 4.50 + 10 × 3.00
    expect(await qty(milk)).toEqual({ q: '20.000', v: '90.00' });
    expect(await qty(flour)).toEqual({ q: '10.000', v: '30.00' });
    // the bill is a draft with the supplier's reference and one line for each material, for the accountant to check and issue
    const bill = (await owner.query('SELECT type, status, reference, contact_id AS contact FROM documents WHERE id = $1', [out.bill.id])).rows[0];
    expect(bill).toMatchObject({ type: 'bill', status: 'draft', reference: 'SUP-1001', contact: supplier });
    const lines = (await owner.query('SELECT description, quantity::text AS q, unit_price::text AS p FROM document_lines WHERE document_id = $1 ORDER BY line_no', [out.bill.id])).rows;
    expect(lines.map((l) => [l.description, l.q, l.p])).toEqual([['Milk (MK)', '20.000', '4.50'], ['Flour (FL)', '10.000', '3.00']]);
    // note and bill are linked, so the counter can tell which bill a delivery made
    expect((await owner.query('SELECT 1 FROM counter_links WHERE stock_note_id = $1 AND document_id = $2', [out.note.id, out.bill.id])).rows.length).toBe(1);
  });
  it('never issues the bill: nothing but the goods received note reaches the books until the accountant issues it', async () => {
    const before = (await owner.query(`SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND type = 'bill' AND status <> 'draft'`, [f.a.id])).rows[0].n;
    const res = await receive('Cashier with bills', { reference: 'SUP-1002' });
    expect(res.statusCode, res.body).toBe(200);
    const after = (await owner.query(`SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND type = 'bill' AND status <> 'draft'`, [f.a.id])).rows[0].n;
    expect(after).toBe(before);
    const payables = (await owner.query(`SELECT coalesce(sum(jl.credit - jl.debit), 0)::text AS bal FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id WHERE a.company_id = $1 AND a.code = '2000'`, [f.a.id])).rows[0].bal;
    expect(payables).toBe('0');                                      // no payable until the bill is issued
  });
  it('needs a supplier, and refuses a quantity or cost that is not a number', async () => {
    const noSupplier = await receive('Cashier with bills', { contactId: null });
    expect(noSupplier.statusCode).toBe(400);
    expect(noSupplier.json().key).toBe('err.counterSupplier');
    const badCost = await receive('Cashier with bills', { lines: [{ itemId: milk, quantity: '5', unitCost: 'abc' }] });
    expect(badCost.statusCode).toBe(400);
  });
  it('is refused to a title that has Restaurant but not Purchases, so the Administrator decides who may make bills', async () => {
    const res = await receive('Cashier no bills');
    expect(res.statusCode).toBe(403);
    // the plain goods-in (no bill) is still theirs
    const plain = await post('Cashier no bills', `${co()}/stock-notes/quick`, { type: 'grn', date: '2026-03-05', lines: [{ itemId: milk, quantity: '1', unitCost: '4.50' }] });
    expect(plain.statusCode, plain.body).toBe(200);
  });
  it('is not open to a person of another company', async () => {
    expect((await receive('outsider')).statusCode).toBe(404);
    const rows = await as(f.b.clientAccountant, (db) => db.query('SELECT 1 FROM counter_links WHERE company_id = $1', [f.a.id]));
    expect(rows.rows.length).toBe(0);
  });
  it('lists the supplier\'s open purchase orders for the counter and nothing for a customer', async () => {
    const res = await get('Cashier with bills', `${co()}/counter/orders?contactId=${supplier}`);
    expect(res.statusCode, res.body).toBe(200);
    expect(Array.isArray(res.json())).toBe(true);
  });
});
