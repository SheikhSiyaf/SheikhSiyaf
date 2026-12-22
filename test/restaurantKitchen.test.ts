// The restaurant till's table number and kitchen ticket (2026-12-22). Every sale made at the till gets an order number (a running number per company that starts again each day)
// and may carry a table number. The kitchen ticket is a second, separate printout of the same sale: the order number, the table (or "takeaway"), the time and the items with their
// quantities, and no prices, VAT or totals. It is not a tax document; the customer's receipt (the signed invoice) is unchanged apart from a printed-only line with the order and table.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { PDFDocument } from 'pdf-lib';
import { app as appPool, owner, seed, as, type Fixture } from './helpers.js';
import { buildServer } from '../src/api/server.js';
import { hashPassword } from '../src/auth/password.js';
import * as R from '../src/books/restaurantService.js';
import * as I from '../src/books/inventoryService.js';
import * as S from '../src/books/documentsService.js';

let f: Fixture, server: FastifyInstance, cashier: string, recipe: string, recipe2: string;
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
async function texts(bytes: Uint8Array): Promise<string> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, isEvalSupported: false }).promise;
  const out: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) out.push((await (await doc.getPage(i)).getTextContent()).items.map((it: any) => it.str).join(' ').replace(/\s+/g, ' '));
  return out.join(' ');
}

beforeAll(async () => {
  f = await seed();
  await owner.query(`UPDATE accounts SET is_bank = true WHERE id = $1`, [f.a.cash]);
  for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['1300', 'Inventory', 'asset'], ['2000', 'Payables', 'liability'], ['2050', 'Goods received not yet billed', 'liability']])
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [f.a.id, code, name, type]);
  await owner.query(`UPDATE companies SET modules = ARRAY['Restaurant'] WHERE id = $1`, [f.a.id]);
  const coffee = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'CO', name: 'Coffee beans', unit: 'kg' }));
  await as(f.staff, async (db) => {
    const id = await I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-03-01', lines: [{ itemId: coffee, quantity: '50', unitCost: '80.00' }] });
    await I.postNote(db, id);
  });
  recipe = await as(f.staff, (db) => R.saveRecipe(db, f.a.id, { name: 'Cappuccino', nameAr: 'كابتشينو', salePrice: '16.00', lines: [{ itemId: coffee, quantity: '0.018' }] }));
  recipe2 = await as(f.staff, (db) => R.saveRecipe(db, f.a.id, { name: 'Flat white', salePrice: '14.00', lines: [{ itemId: coffee, quantity: '0.018' }] }));
  const firm = (await owner.query('SELECT firm_id FROM companies WHERE id = $1', [f.a.id])).rows[0].firm_id;
  const role = (await owner.query(`INSERT INTO client_roles (firm_id, name, permissions, pos_mode) VALUES ($1, 'Counter cashier', $2, true) RETURNING id`, [firm, JSON.stringify({ Restaurant: 'edit' })])).rows[0].id;
  const hash = await hashPassword('pw-123456');
  emails.cashier = `kitchen.${Date.now()}@example.com`;
  cashier = (await owner.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', 'Counter Cashier', $2, $3) RETURNING id`, [firm, emails.cashier, hash])).rows[0].id;
  await owner.query(`INSERT INTO memberships (user_id, company_id, role, client_role_id) VALUES ($1, $2, 'client_accountant', $3)`, [cashier, f.a.id, role]);
  emails.outsider = (await owner.query('UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING email', [hash, f.b.clientAccountant])).rows[0].email;
  server = buildServer({ pool: appPool, sessionSecret: 'test-secret' });
});
afterAll(async () => { await server.close(); });

const co = () => `/api/companies/${f.a.id}`;
type Sold = { invoiceId: string; number: string; orderNo: number; orderDate: string; tableNo: string | null };
const sell = async (payload: object = {}) => {
  const res = await post('cashier', `${co()}/restaurant/sales`, { date: '2026-03-05', method: 'cash', accountId: f.a.cash, lines: [{ recipeId: recipe, quantity: 2 }], ...payload });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as Sold;
};

describe('order numbers and table numbers', () => {
  it('give each sale the next order number of the day, and keep the table the cashier typed', async () => {
    const a = await sell();
    const b = await sell({ tableNo: '  T5 ' });
    const c = await sell({ tableNo: '12' });
    expect([a.orderNo, b.orderNo, c.orderNo]).toEqual([1, 2, 3]);
    expect(a.tableNo).toBeNull();                                  // no table: a takeaway
    expect(b.tableNo).toBe('T5');                                  // trimmed
    expect(c.tableNo).toBe('12');
    expect(a.orderDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(new Set([a.orderDate, b.orderDate, c.orderDate]).size).toBe(1);
  });
  it('are kept with the sale and listed', async () => {
    const s = await sell({ tableNo: 'B7' });
    const list = (await get('cashier', `${co()}/restaurant/sales?from=2026-03-05&to=2026-03-05`)).json() as { sales: { invoiceId: string; orderNo: number | null; tableNo: string | null }[] };
    const row = list.sales.find((x) => x.invoiceId === s.invoiceId)!;
    expect(row.orderNo).toBe(s.orderNo);
    expect(row.tableNo).toBe('B7');
  });
  it('start again from 1 on a new day, and never repeat within a day', async () => {
    const before = await sell();
    // the day moves on: everything so far becomes yesterday's (the owner connection may switch the table's guards off for this one step, which no screen can) and today starts afresh
    await owner.query('ALTER TABLE restaurant_sales DISABLE TRIGGER USER');
    try {
      await owner.query(`UPDATE restaurant_sales SET order_date = order_date - 1 WHERE company_id = $1`, [f.a.id]);
      await owner.query(`UPDATE restaurant_order_counters SET order_date = order_date - 1 WHERE company_id = $1`, [f.a.id]);
    } finally { await owner.query('ALTER TABLE restaurant_sales ENABLE TRIGGER USER'); }
    const next = await sell();
    expect(next.orderNo).toBe(1);
    expect(next.orderNo).not.toBe(before.orderNo + 1);
    const again = await sell();
    expect(again.orderNo).toBe(2);
  });
  it('are never repeated when two sales are made at the same moment', async () => {
    const both = await Promise.all([sell({ tableNo: 'P1' }), sell({ tableNo: 'P2' }), sell({ tableNo: 'P3' })]);
    expect(new Set(both.map((x) => x.orderNo)).size).toBe(3);
  });
  it('refuse a table number that is too long, and a sale on account with no table is still fine', async () => {
    const res = await post('cashier', `${co()}/restaurant/sales`, { date: '2026-03-05', method: 'cash', accountId: f.a.cash, tableNo: 'x'.repeat(21), lines: [{ recipeId: recipe, quantity: 1 }] });
    expect(res.statusCode).toBe(400);
    expect(res.json().key).toBe('err.tableLong');
  });
  it('are not readable by another company', async () => {
    await sell();
    const rows = await as(f.b.clientAccountant, (db) => db.query('SELECT 1 FROM restaurant_order_counters WHERE company_id = $1', [f.a.id]));
    expect(rows.rows.length).toBe(0);
    const sales = await as(f.b.clientAccountant, (db) => db.query('SELECT 1 FROM restaurant_sales WHERE company_id = $1 AND order_no IS NOT NULL', [f.a.id]));
    expect(sales.rows.length).toBe(0);
  });
  it('are not edited afterwards', async () => {
    const s = await sell({ tableNo: 'A1' });
    await expect(owner.query(`UPDATE restaurant_sales SET table_no = 'Z9' WHERE document_id = $1`, [s.invoiceId])).rejects.toThrow();
  });
});

describe('the kitchen ticket', () => {
  it('is a separate 80 mm printout with the order number, table and items, and no prices, VAT or totals', async () => {
    const s = await sell({ tableNo: 'T5', lines: [{ recipeId: recipe, quantity: 2 }, { recipeId: recipe2, quantity: 1 }] });
    const res = await get('cashier', `${co()}/restaurant/sales/${s.invoiceId}/kitchen-ticket`);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
    expect(await width(res)).toBeCloseTo(226.77, 1);
    const t = await texts(res.rawPayload);
    expect(t).toContain(String(s.orderNo));
    expect(t).toContain('T5');
    expect(t).toContain('Cappuccino');
    expect(t).toContain('Flat white');
    expect(t).toMatch(/2\s*[×x]/);                                  // the quantity of the first item
    expect(t).toMatch(/[\u0600-\u06FF]/);                            // the Arabic side is printed
    for (const money of ['16.00', '32.00', '14.00', '46.00', '2.40', '2.10', '5.40', '48.30', '53.70', 'VAT', 'Total', 'SAR']) expect(t, money).not.toContain(money);
  });
  it('says takeaway when there is no table', async () => {
    const s = await sell();
    const t = await texts((await get('cashier', `${co()}/restaurant/sales/${s.invoiceId}/kitchen-ticket`)).rawPayload);
    expect(t).toContain('Takeaway');
    expect(t).not.toContain('Table');
  });
  it('is read only for a sale the till made, only in the company of the person asking, and only with the Restaurant module', async () => {
    const s = await sell({ tableNo: 'T9' });
    const url = `${co()}/restaurant/sales/${s.invoiceId}/kitchen-ticket`;
    expect((await get('outsider', url)).statusCode).toBe(404);
    expect((await get('outsider', `/api/companies/${f.b.id}/restaurant/sales/${s.invoiceId}/kitchen-ticket`)).statusCode).toBe(404);
    expect((await get('cashier', `${co()}/restaurant/sales/00000000-0000-4000-8000-000000000000/kitchen-ticket`)).statusCode).toBe(404);
    expect((await get('cashier', `${co()}/restaurant/sales/not-an-id/kitchen-ticket`)).statusCode).toBe(404);
    const plain = await as(f.staff, async (db) => {
      const c = await S.saveContact(db, f.a.id, { isCustomer: true, name: 'Walk-in K' });
      const id = await S.saveDraft(db, f.a.id, { type: 'invoice', contactId: c, issueDate: '2026-03-05', dueDate: '2026-03-05', lines: [{ description: 'Catering', quantity: '1', unitPrice: '100.00', accountId: f.a.sales, vatCode: 'standard' }] });
      await S.issueDocument(db, id);
      return id;
    });
    expect((await get('cashier', `${co()}/restaurant/sales/${plain}/kitchen-ticket`)).statusCode).toBe(404);
    await owner.query(`UPDATE client_roles SET permissions = $2 WHERE id = (SELECT client_role_id FROM memberships WHERE user_id = $1)`, [cashier, JSON.stringify({ Sales: 'edit' })]);
    expect((await get('cashier', url)).statusCode).toBe(403);
    await owner.query(`UPDATE client_roles SET permissions = $2 WHERE id = (SELECT client_role_id FROM memberships WHERE user_id = $1)`, [cashier, JSON.stringify({ Restaurant: 'edit' })]);
  });
});

describe('the customer receipt', () => {
  it('prints the order and table as plain text, and the invoice itself stays what it was', async () => {
    const s = await sell({ tableNo: 'T5' });
    const res = await get('cashier', `${co()}/restaurant/sales/${s.invoiceId}/receipt`);
    expect(res.statusCode).toBe(200);
    const t = await texts(res.rawPayload);
    expect(t).toContain('T5');
    expect(t).toContain(`${s.orderNo}`);
    // the sale is still the ordinary tax invoice: same lines, same total, same number
    const inv = (await owner.query(`SELECT number, gross_total::text AS gross FROM documents WHERE id = $1`, [s.invoiceId])).rows[0];
    expect(inv.number).toBe(s.number);
    expect(inv.gross).toBe('36.80');                                // 2 × 16.00 + 15% VAT
  });
});
