// The receipt of a food sale at the restaurant counter: the simplified tax invoice the sale made, on 80 mm paper. A counter-only title has the Restaurant module and not
// Sales, so the receipt has its own route under the restaurant; it reads only a document a food sale made, only in the company of the person asking.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { PDFDocument } from 'pdf-lib';
import { app as appPool, owner, seed, as, type Fixture } from './helpers.js';
import { buildServer } from '../src/api/server.js';
import { hashPassword } from '../src/auth/password.js';
import * as R from '../src/books/restaurantService.js';
import * as I from '../src/books/inventoryService.js';
import * as S from '../src/books/documentsService.js';

let f: Fixture, server: FastifyInstance, cashier: string, outsider: string, recipe: string, other: { companyId: string };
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
const width = async (res: { rawPayload: Buffer }) => (await PDFDocument.load(res.rawPayload)).getPage(0).getSize().width;

beforeAll(async () => {
  f = await seed();
  await owner.query(`UPDATE accounts SET is_bank = true WHERE id = $1`, [f.a.cash]);
  for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['1300', 'Inventory', 'asset'], ['2000', 'Payables', 'liability'], ['2050', 'Goods received not yet billed', 'liability']])
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [f.a.id, code, name, type]);
  await owner.query(`UPDATE companies SET modules = ARRAY['Restaurant'] WHERE id = $1`, [f.a.id]);
  const coffee = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'CO', name: 'Coffee beans', unit: 'kg' }));
  await as(f.staff, async (db) => {
    const id = await I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-03-01', lines: [{ itemId: coffee, quantity: '5', unitCost: '80.00' }] });
    await I.postNote(db, id);
  });
  recipe = await as(f.staff, (db) => R.saveRecipe(db, f.a.id, { name: 'Cappuccino', salePrice: '16.00', lines: [{ itemId: coffee, quantity: '0.018' }] }));
  // a cashier whose title works the counter only (Restaurant, no Sales), and a person of another company
  const firm = (await owner.query('SELECT firm_id FROM companies WHERE id = $1', [f.a.id])).rows[0].firm_id;
  const role = (await owner.query(`INSERT INTO client_roles (firm_id, name, permissions, pos_mode) VALUES ($1, 'Counter cashier', $2, true) RETURNING id`, [firm, JSON.stringify({ Restaurant: 'edit' })])).rows[0].id;
  const hash = await hashPassword('pw-123456');
  emails.cashier = `cashier.${Date.now()}@example.com`;
  cashier = (await owner.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', 'Counter Cashier', $2, $3) RETURNING id`, [firm, emails.cashier, hash])).rows[0].id;
  await owner.query(`INSERT INTO memberships (user_id, company_id, role, client_role_id) VALUES ($1, $2, 'client_accountant', $3)`, [cashier, f.a.id, role]);
  emails.outsider = (await owner.query('UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING email', [hash, f.b.clientAccountant])).rows[0].email;
  outsider = f.b.clientAccountant; other = { companyId: f.b.id };
  server = buildServer({ pool: appPool, sessionSecret: 'test-secret' });
});
afterAll(async () => { await server.close(); });

const co = () => `/api/companies/${f.a.id}`;
const sell = async (payload: object = {}) => {
  const res = await post('cashier', `${co()}/restaurant/sales`, { date: '2026-03-05', method: 'cash', accountId: f.a.cash, lines: [{ recipeId: recipe, quantity: 2 }], ...payload });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as { invoiceId: string; number: string };
};

describe('the receipt of a food sale', () => {
  it('is the sale\'s tax invoice on 80 mm paper, read by a counter-only cashier who cannot open the document itself', async () => {
    const sale = await sell();
    const res = await get('cashier', `${co()}/restaurant/sales/${sale.invoiceId}/receipt`);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
    expect(await width(res)).toBeCloseTo(226.77, 1);                                       // 80 mm
    expect(res.headers['content-disposition']).toContain(sale.number);
    // the cashier has no Sales: the general PDF route stays closed to them
    expect((await get('cashier', `/api/documents/${sale.invoiceId}/pdf?paper=80mm`)).statusCode).toBe(403);
  });
  it('does not read a document that is not a food sale, even in the same company', async () => {
    const other = await as(f.staff, async (db) => {
      const c = await S.saveContact(db, f.a.id, { isCustomer: true, name: 'Walk-in A' });
      const id = await S.saveDraft(db, f.a.id, { type: 'invoice', contactId: c, issueDate: '2026-03-05', dueDate: '2026-03-05', lines: [{ description: 'Catering', quantity: '1', unitPrice: '100.00', accountId: f.a.sales, vatCode: 'standard' }] } as never);
      await S.issueDocument(db, id);
      return id;
    });
    expect((await get('cashier', `${co()}/restaurant/sales/${other}/receipt`)).statusCode).toBe(404);
    expect((await get('cashier', `${co()}/restaurant/sales/00000000-0000-4000-8000-000000000000/receipt`)).statusCode).toBe(404);
    expect((await get('cashier', `${co()}/restaurant/sales/not-an-id/receipt`)).statusCode).toBe(404);
  });
  it('is not shown to a person of another company, and is refused to a title without the Restaurant module', async () => {
    const sale = await sell();
    expect((await get('outsider', `${co()}/restaurant/sales/${sale.invoiceId}/receipt`)).statusCode).toBe(404);   // another company's sale is not even seen to exist
    expect((await get('outsider', `/api/companies/${other.companyId}/restaurant/sales/${sale.invoiceId}/receipt`)).statusCode).toBe(404);   // the sale is not in their company
    await owner.query(`UPDATE client_roles SET permissions = $2 WHERE id = (SELECT client_role_id FROM memberships WHERE user_id = $1)`, [cashier, JSON.stringify({ Sales: 'edit' })]);
    expect((await get('cashier', `${co()}/restaurant/sales/${sale.invoiceId}/receipt`)).statusCode).toBe(403);
    await owner.query(`UPDATE client_roles SET permissions = $2 WHERE id = (SELECT client_role_id FROM memberships WHERE user_id = $1)`, [cashier, JSON.stringify({ Restaurant: 'edit' })]);
  });
  it('is not made for a draft or before the sale exists', async () => {
    const res = await get('cashier', `${co()}/restaurant/sales/${(await owner.query(`SELECT gen_random_uuid() AS id`)).rows[0].id}/receipt`);
    expect(res.statusCode).toBe(404);
  });
});
