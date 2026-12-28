// The Retail storekeeper (db/migrations/0180): a counter-only title that runs the warehouse desk and sells goods over the counter to a walk-in customer: the sale makes the goods
// delivered note, the simplified tax invoice and the payment in one step, and the receipt of it is printed on 80 mm paper. The receipt has its own route under the counter, because a
// counter-only title cannot open /api/documents/:id/pdf; it reads only a document a counter sale made, only in the company of the person asking.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { PDFDocument } from 'pdf-lib';
import { app as appPool, owner, seed, as, type Fixture } from './helpers.js';
import { buildServer } from '../src/api/server.js';
import { hashPassword } from '../src/auth/password.js';
import * as I from '../src/books/inventoryService.js';
import * as S from '../src/books/documentsService.js';
import * as K from '../src/books/counterService.js';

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
const width = async (res: { rawPayload: Buffer }) => (await PDFDocument.load(res.rawPayload)).getPage(0).getSize().width;
const qty = async (id: string) => (await owner.query('SELECT qty_on_hand::text AS q FROM items WHERE id = $1', [id])).rows[0].q;
async function person(who: string, title: string): Promise<void> {
  const hash = await hashPassword('pw-123456');
  const role = (await owner.query(`SELECT id FROM client_roles WHERE firm_id = $1 AND name = $2`, [firm, title])).rows[0].id;
  emails[who] = `${who}.${Date.now()}@example.com`;
  const id = (await owner.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', $2, $3, $4) RETURNING id`, [firm, who, emails[who], hash])).rows[0].id;
  await owner.query(`INSERT INTO memberships (user_id, company_id, role, client_role_id) VALUES ($1, $2, 'client_accountant', $3)`, [id, f.a.id, role]);
}

beforeAll(async () => {
  f = await seed();
  firm = (await owner.query('SELECT firm_id FROM companies WHERE id = $1', [f.a.id])).rows[0].firm_id;
  await owner.query(`UPDATE accounts SET is_bank = true WHERE id = $1`, [f.a.cash]);
  for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['1300', 'Inventory', 'asset'], ['2000', 'Payables', 'liability'], ['2050', 'Goods received not yet billed', 'liability']])
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [f.a.id, code, name, type]);
  await owner.query(`UPDATE companies SET modules = ARRAY['Inventory', 'Retail'] WHERE id = $1`, [f.a.id]);
  tea = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'TEA-1', name: 'Karak tea 500 g', unit: 'pack', salePrice: '20.00' }));
  await as(f.staff, async (db) => {
    const id = await I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-03-01', lines: [{ itemId: tea, quantity: '50', unitCost: '12.00' }] });
    await I.postNote(db, id);
  });
  await person('shop', 'Retail storekeeper');
  await person('keeper', 'Storekeeper');
  await person('till', 'Retail cashier');
  const hash = await hashPassword('pw-123456');
  emails.outsider = (await owner.query('UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING email', [hash, f.b.clientAccountant])).rows[0].email;
  server = buildServer({ pool: appPool, sessionSecret: 'test-secret' });
});
afterAll(async () => { await server.close(); });

const co = () => `/api/companies/${f.a.id}`;
const sale = async (who = 'shop', payload: object = {}) => {
  const res = await post(who, `${co()}/counter/sale`, { date: '2026-03-05', paidToAccountId: f.a.cash, method: 'cash', lines: [{ itemId: tea, quantity: '2', unitPrice: '20.00' }], ...payload });
  return res;
};

describe('the Retail storekeeper title', () => {
  it('is a standard title: Inventory, Retail and Sales, counter only, the amounts on, nothing else', async () => {
    const r = (await owner.query(`SELECT permissions, limits, requires_module, can_approve, pos_mode FROM client_roles WHERE firm_id = $1 AND name = 'Retail storekeeper'`, [firm])).rows[0];
    expect(r.pos_mode).toBe(true);
    expect(r.requires_module).toBe('Retail');
    expect(r.can_approve).toBe(false);
    expect(r.limits?.hideAmounts ?? []).toEqual([]);                                   // a sale needs the prices
    expect(r.permissions.Inventory).toBe('edit');
    expect(r.permissions.Retail).toBe('edit');
    expect(r.permissions.Sales).toBe('edit');
    for (const m of ['Purchases', 'Expenses', 'Bank', 'Journal', 'Ledger', 'Reports', 'Ownership', 'OwnerReports', 'HRM']) expect(r.permissions[m], m).toBe('none');
  });
});

describe('a counter sale with no named customer', () => {
  it('is made to the walk-in customer, paid now, and is a simplified tax invoice', async () => {
    const before = await qty(tea);
    const r = await as(f.staff, (db) => K.counterSale(db, f.a.id, { date: '2026-03-05', paidToAccountId: f.a.cash, method: 'cash', lines: [{ itemId: tea, quantity: '3', unitPrice: '20.00' }] }));
    expect(r.invoice.total).toBe('69.00');                                              // 3 x 20.00 + 15% VAT
    expect(Number(await qty(tea))).toBe(Number(before) - 3);
    const d = (await owner.query(`SELECT c.name, d.status::text AS status FROM documents d JOIN contacts c ON c.id = d.contact_id WHERE d.id = $1`, [r.invoice.id])).rows[0];
    expect(d.name).toBe('Walk-in customer');
    expect(d.status).not.toBe('draft');
    expect(r.paymentId).not.toBeNull();
    const again = await as(f.staff, (db) => K.counterSale(db, f.a.id, { date: '2026-03-05', paidToAccountId: f.a.cash, method: 'cash', lines: [{ itemId: tea, quantity: '1', unitPrice: '20.00' }] }));
    const walkIns = (await owner.query(`SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND name = 'Walk-in customer'`, [f.a.id])).rows[0].n;
    expect(walkIns).toBe(1);                                                            // the same walk-in customer every time
    expect(again.invoice.id).not.toBe(r.invoice.id);
  });
  it('still needs a named customer when it is not paid now', async () => {
    await expect(as(f.staff, (db) => K.counterSale(db, f.a.id, { date: '2026-03-05', lines: [{ itemId: tea, quantity: '1', unitPrice: '20.00' }] }))).rejects.toThrow(/customer/i);
  });
});

describe('the receipt of a counter sale', () => {
  it('is the sale\'s tax invoice on 80 mm paper, read by the Retail storekeeper who cannot open the document itself', async () => {
    const res0 = await sale();
    expect(res0.statusCode, res0.body).toBe(200);
    const made = res0.json() as { invoice: { id: string; number: string } };
    const res = await get('shop', `${co()}/counter/sales/${made.invoice.id}/receipt`);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
    expect(await width(res)).toBeCloseTo(226.77, 1);                                    // 80 mm
    expect(res.headers['content-disposition']).toContain(made.invoice.number);
  });
  it('does not read a document that is not a counter sale, even in the same company', async () => {
    const other = await as(f.staff, async (db) => {
      const c = await S.saveContact(db, f.a.id, { isCustomer: true, name: 'Office customer' });
      const id = await S.saveDraft(db, f.a.id, { type: 'invoice', contactId: c, issueDate: '2026-03-05', dueDate: '2026-03-05', lines: [{ description: 'Consulting', quantity: '1', unitPrice: '100.00', accountId: f.a.sales, vatCode: 'standard' }] } as never);
      await S.issueDocument(db, id);
      return id;
    });
    expect((await get('shop', `${co()}/counter/sales/${other}/receipt`)).statusCode).toBe(404);
    expect((await get('shop', `${co()}/counter/sales/00000000-0000-0000-0000-000000000000/receipt`)).statusCode).toBe(404);
    expect((await get('shop', `${co()}/counter/sales/not-an-id/receipt`)).statusCode).toBe(404);
  });
  it('is closed to a person of another company, and to a Storekeeper who has no Sales', async () => {
    const made = (await sale()).json() as { invoice: { id: string } };
    expect((await get('outsider', `${co()}/counter/sales/${made.invoice.id}/receipt`)).statusCode).toBe(404);
    expect((await get('keeper', `${co()}/counter/sales/${made.invoice.id}/receipt`)).statusCode).toBe(403);
  });
});

describe('today\'s counter sales', () => {
  it('lists the counter sales of the day for reprinting, to the Retail storekeeper only', async () => {
    const made = (await sale('shop', { date: '2026-03-06' })).json() as { invoice: { id: string; number: string } };
    const res = await get('shop', `${co()}/counter/sales?from=2026-03-06&to=2026-03-06`);
    expect(res.statusCode, res.body).toBe(200);
    const rows = (res.json() as { sales: { invoiceId: string; number: string; grossTotal: string; paid: boolean }[] }).sales;
    expect(rows.map((x) => x.invoiceId)).toContain(made.invoice.id);
    const mine = rows.find((x) => x.invoiceId === made.invoice.id)!;
    expect(mine.number).toBe(made.invoice.number);
    expect(mine.grossTotal).toBe('46.00');                                              // 2 x 20.00 + 15% VAT
    expect(mine.paid).toBe(true);
    expect((await get('keeper', `${co()}/counter/sales?from=2026-03-06&to=2026-03-06`)).statusCode).toBe(403);
    expect((await get('outsider', `${co()}/counter/sales?from=2026-03-06&to=2026-03-06`)).statusCode).toBe(404);
  });
});

// Retail is its own module (db/migrations/0190): the Retail cashier works the till and nothing of the warehouse.
describe('the Retail cashier title (Retail and Sales, no warehouse)', () => {
  it('is a standard counter title that needs the Retail module and has no Inventory, purchases or reports', async () => {
    const r = (await owner.query(`SELECT permissions, limits, requires_module, pos_mode FROM client_roles WHERE firm_id = $1 AND name = 'Retail cashier'`, [firm])).rows[0];
    expect(r.pos_mode).toBe(true);
    expect(r.requires_module).toBe('Retail');
    expect(r.limits?.hideAmounts ?? []).toEqual([]);                                    // a sale needs the prices
    expect(r.permissions.Retail).toBe('edit');
    expect(r.permissions.Sales).toBe('edit');
    for (const m of ['Inventory', 'Purchases', 'Expenses', 'Bank', 'Journal', 'Ledger', 'Reports', 'Ownership', 'OwnerReports', 'HRM']) expect(r.permissions[m], m).toBe('none');
  });
  it('reads the item list, makes a counter sale, lists the counter sales and prints a receipt', async () => {
    expect((await get('till', `${co()}/items`)).statusCode).toBe(200);
    const res = await sale('till');
    expect(res.statusCode, res.body).toBe(200);
    const made = res.json() as { invoice: { id: string } };
    expect((await get('till', `${co()}/counter/sales?from=2026-03-05&to=2026-03-05`)).statusCode).toBe(200);
    expect((await get('till', `${co()}/counter/sales/${made.invoice.id}/receipt`)).statusCode).toBe(200);
  });
  it('cannot open the warehouse: stock notes, stock value, goods received at the counter, transfers or counts', async () => {
    for (const url of [`${co()}/stock-notes`, `${co()}/stock-value`, `${co()}/warehouses`, `${co()}/stock-transfers`, `${co()}/stock-counts`, `${co()}/price-lists`])
      expect((await get('till', url)).statusCode, url).toBe(403);
    expect((await post('till', `${co()}/counter/receive`, { lines: [] })).statusCode).toBe(403);
  });
  it('the Retail storekeeper still reads the warehouse, and a Storekeeper (no Retail) cannot use the till', async () => {
    expect((await get('shop', `${co()}/stock-value`)).statusCode).toBe(200);
    expect((await post('keeper', `${co()}/counter/sale`, { date: '2026-03-05', paidToAccountId: f.a.cash, method: 'cash', lines: [{ itemId: tea, quantity: '1', unitPrice: '20.00' }] })).statusCode).toBe(403);
  });
});
