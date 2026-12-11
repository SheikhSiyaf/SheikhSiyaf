// Finer role limits (0136): hidden amounts, allowed document types, hidden reports, role-based deadlines, private calendar entries,
// roles that need a module, and the preset roles (Operations, HR, Salesman, Commercial, Finance).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { app as appPool, owner, seed, as, type Fixture } from './helpers.js';
import { buildServer } from '../src/api/server.js';
import { hashPassword } from '../src/auth/password.js';
import * as K from '../src/books/calendarService.js';
import { cleanLimits, maskMoney, isMoneyKey } from '../src/books/roleLimits.js';

let f: Fixture;
let server: FastifyInstance;
const emails: Record<string, string> = {};

beforeAll(async () => {
  f = await seed();
  const hash = await hashPassword('pw-123456');
  for (const [k, id] of Object.entries({ admin: f.admin, clientA: f.a.clientAccountant, viewerA: f.a.clientViewer })) {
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
const get = (cookie: string, url: string) => server.inject({ method: 'GET', url, headers: { cookie } });
const post = (cookie: string, url: string, payload: object) => server.inject({ method: 'POST', url, headers: { cookie }, payload });
const makeRole = async (admin: string, body: object) => (await post(admin, '/api/admin/roles', body)).json().id as string;
const giveRole = (admin: string, roleId: string) => post(admin, `/api/admin/companies/${f.a.id}/users/${f.a.clientAccountant}/role`, { clientRoleId: roleId });

describe('limit helpers', () => {
  it('keeps only known values', () => {
    expect(cleanLimits({ hideAmounts: ['Inventory', 'Nope', 7], docTypes: ['quotation', 'rubbish'], hideReports: ['trial-balance', 'Bad Name!'], hideDeadlines: ['social_insurance', 'custom'], extra: 1 }))
      .toEqual({ hideAmounts: ['Inventory'], docTypes: ['quotation'], hideReports: ['trial-balance'], hideDeadlines: ['social_insurance'] });
    expect(cleanLimits(null)).toEqual({});
    expect(cleanLimits({ hideAmounts: 'Inventory' })).toEqual({});
  });
  it('empties money fields and leaves quantities, names and dates', () => {
    const row = { name: 'Bolt', qtyOnHand: '40.000', salePrice: '12.50', valueOnHand: '500.00', unit_cost: '9.00', grossTotal: '100.00', dueDate: '2026-12-01', status: 'active', lines: [{ unitPrice: '3.00', quantity: '2' }] };
    expect(maskMoney(row)).toEqual({ name: 'Bolt', qtyOnHand: '40.000', salePrice: null, valueOnHand: null, unit_cost: null, grossTotal: null, dueDate: '2026-12-01', status: 'active', lines: [{ unitPrice: null, quantity: '2' }] });
    expect(isMoneyKey('quantity')).toBe(false);
    expect(isMoneyKey('vatAmount')).toBe(true);
  });
});

describe('Preset roles', () => {
  it('the firm has Operations, HR, Salesman, Commercial and Finance with the agreed limits', async () => {
    const a = await signIn('admin');
    const roles = (await get(a, '/api/admin/roles')).json() as { name: string; permissions: Record<string, string>; limits: Record<string, string[]>; requiresModule: string | null; canApprove: boolean }[];
    const by = (n: string) => roles.find((r) => r.name === n)!;
    expect(by('Operations').permissions).toMatchObject({ Inventory: 'edit', Sales: 'none', Purchases: 'none', Reports: 'none', Ledger: 'none', Journal: 'none', Bank: 'none' });
    expect(by('Operations').limits.hideAmounts).toEqual(expect.arrayContaining(['Inventory', 'Restaurant']));
    expect(by('HR').permissions).toMatchObject({ HRM: 'edit', Sales: 'none', Reports: 'none' });
    expect(by('HR').requiresModule).toBe('HRM');
    expect(by('Salesman').requiresModule).toBe('CRM');
    expect(by('Salesman').limits.docTypes).toEqual(['quotation']);
    expect(by('Commercial').permissions.Sales).toBe('edit');
    expect(by('Commercial').limits.docTypes).not.toContain('invoice');
    expect(by('Commercial').limits.docTypes).toContain('quotation');
    expect(by('Finance').permissions).toMatchObject({ Reports: 'edit', OwnerReports: 'none', Sales: 'edit', Bank: 'edit', CRM: 'view' });
    expect(by('Client accountant').permissions.Reports).toBe('none');
  });
});

describe('Allowed document types (Commercial prepares quotations, cannot issue invoices)', () => {
  it('refuses every invoice route and allows quotations and bills', async () => {
    const a = await signIn('admin');
    const role = await makeRole(a, { name: 'Quote maker', permissions: { Sales: 'edit', Purchases: 'edit' }, limits: { docTypes: ['quotation', 'bill'] } });
    expect((await giveRole(a, role)).statusCode).toBe(200);
    const c = await signIn('clientA');
    const docs = `/api/companies/${f.a.id}/documents`;
    expect((await get(c, `${docs}?type=invoice`)).statusCode).toBe(403);
    expect((await get(c, `${docs}?type=credit_note`)).statusCode).toBe(403);
    expect((await get(c, docs)).statusCode).toBe(403);                         // a list with no type named is not a way round
    expect((await get(c, `${docs}?type=quotation`)).statusCode).toBe(200);
    expect((await get(c, `${docs}?type=bill`)).statusCode).toBe(200);
    expect((await post(c, docs, { type: 'invoice', contactId: f.a.id, issueDate: '2026-03-10', lines: [] })).statusCode).toBe(403);
    expect((await post(c, docs, { type: 'quotation', contactId: f.a.id, issueDate: '2026-03-10', lines: [] })).statusCode).not.toBe(403);
    // payments received are invoice work
    expect((await post(c, `/api/companies/${f.a.id}/payments`, { direction: 'received', contactId: f.a.id, date: '2026-03-10', amount: '10.00', accountId: f.a.cash })).statusCode).toBe(403);
    // an existing invoice cannot be opened or issued by id either
    const inv = (await owner.query(`SELECT id FROM documents WHERE company_id = $1 AND type = 'invoice' LIMIT 1`, [f.a.id])).rows[0];
    if (inv) {
      expect((await get(c, `/api/documents/${inv.id}`)).statusCode).toBe(403);
      expect((await post(c, `/api/documents/${inv.id}/issue`, {})).statusCode).toBe(403);
    }
    // the search box does not return invoices either
    expect((await get(c, `/api/companies/${f.a.id}/search?q=INV`)).json().documents.filter((d: { type: string }) => d.type === 'invoice')).toEqual([]);
  });
  it('the built-in B2C customer needs the same right as adding a customer', async () => {
    const a = await signIn('admin');
    const url = `/api/companies/${f.a.id}/contacts/walk-in`;
    const buyer = await makeRole(a, { name: 'Buyer only', permissions: { Purchases: 'edit' } });
    expect((await giveRole(a, buyer)).statusCode).toBe(200);
    expect((await post(await signIn('clientA'), url, {})).statusCode).toBe(403);
    const seller = await makeRole(a, { name: 'Seller', permissions: { Sales: 'edit' } });
    expect((await giveRole(a, seller)).statusCode).toBe(200);
    const c = await signIn('clientA');
    const one = await post(c, url, {});
    expect(one.statusCode).toBe(200);
    expect((await post(c, url, {})).json().id).toBe(one.json().id);          // the same person every time
    expect((await post(await signIn('viewerA'), url, {})).statusCode).toBe(403);
  });
  it('a role with no document limit still works as before', async () => {
    const a = await signIn('admin');
    const role = await makeRole(a, { name: 'All sales', permissions: { Sales: 'edit' } });
    await giveRole(a, role);
    const c = await signIn('clientA');
    expect((await get(c, `/api/companies/${f.a.id}/documents?type=invoice`)).statusCode).toBe(200);
  });
});

describe('Hidden amounts (Operations sees stock, never prices or values)', () => {
  it('removes money fields from what the server sends and keeps quantities', async () => {
    await owner.query(`INSERT INTO items (company_id, sku, name, sale_price, qty_on_hand, value_on_hand, created_by) VALUES ($1, 'BOLT', 'Bolt', 12.50, 40, 500, $2) ON CONFLICT DO NOTHING`, [f.a.id, f.staff]);
    const a = await signIn('admin');
    const ops = await makeRole(a, { name: 'Ops test', permissions: { Inventory: 'edit' }, limits: { hideAmounts: ['Inventory'] } });
    await giveRole(a, ops);
    const c = await signIn('clientA');
    const res = await get(c, `/api/companies/${f.a.id}/items`);
    expect(res.statusCode).toBe(200);
    const bolt = (res.json() as Record<string, unknown>[]).find((i) => i.sku === 'BOLT')!;
    expect(bolt.name).toBe('Bolt');
    expect(bolt.qtyOnHand).not.toBeNull();   // quantities stay
    expect(bolt.salePrice).toBeNull();
    expect(bolt.valueOnHand).toBeNull();
    // the same role without the limit sees the numbers
    const open = await makeRole(a, { name: 'Stock open', permissions: { Inventory: 'edit' } });
    await giveRole(a, open);
    const c2 = await signIn('clientA');
    const bolt2 = ((await get(c2, `/api/companies/${f.a.id}/items`)).json() as Record<string, unknown>[]).find((i) => i.sku === 'BOLT')!;
    expect(Number(bolt2.salePrice)).toBe(12.5);
  });
  it('has no Home figure cards and no reports, invoices or ledger', async () => {
    const a = await signIn('admin');
    const ops = (await get(a, '/api/admin/roles')).json().find((r: { name: string }) => r.name === 'Operations').id as string;
    await giveRole(a, ops);
    const c = await signIn('clientA');
    const defs = (await get(c, `/api/companies/${f.a.id}/dashboard`)).json() as { catalog: { key: string }[] };
    const keys = defs.catalog.map((w) => w.key);
    for (const k of ['cash', 'receivables', 'payables', 'net_profit', 'vat_due', 'overdue_invoices', 'bills_due', 'stock_value', 'books_status']) expect(keys).not.toContain(k);
    for (const url of ['reports/trial-balance', 'reports/profit-and-loss', 'summary', 'ledger', 'documents?type=invoice', 'documents?type=bill', 'payments?direction=received']) {
      expect((await get(c, `/api/companies/${f.a.id}/${url}`)).statusCode, url).toBe(403);
    }
  });
});

describe('Hidden reports', () => {
  it('a role with Reports can be kept out of single reports', async () => {
    const a = await signIn('admin');
    const role = await makeRole(a, { name: 'Some reports', permissions: { Reports: 'view' }, limits: { hideReports: ['trial-balance'] } });
    await giveRole(a, role);
    const c = await signIn('clientA');
    expect((await get(c, `/api/companies/${f.a.id}/reports/trial-balance?asOf=2026-03-31`)).statusCode).toBe(403);
    expect((await get(c, `/api/companies/${f.a.id}/reports/aged-receivables?asOf=2026-03-31`)).statusCode).not.toBe(403);
  });
});

describe('Calendar: deadlines follow the role, own entries are private', () => {
  const TODAY = '2026-11-01';
  it('Operations does not see VAT, zakat or GOSI deadlines; HR sees GOSI but not VAT', async () => {
    await owner.query(`UPDATE companies SET modules = ARRAY['Inventory', 'HRM', 'CRM'] WHERE id = $1`, [f.a.id]);
    const a = await signIn('admin');
    const roles = (await get(a, '/api/admin/roles')).json() as { id: string; name: string }[];
    const id = (n: string) => roles.find((r) => r.name === n)!.id;
    await giveRole(a, id('Operations'));
    let c = await signIn('clientA');
    const kinds = async () => [...new Set(((await get(c, `/api/companies/${f.a.id}/calendar?from=2026-01-01&to=2027-12-31`)).json() as { kind: string }[]).map((d) => d.kind))];
    const ops = await kinds();
    for (const k of ['vat_return', 'social_insurance', 'zakat', 'cr_renewal', 'document_expiry']) expect(ops, k).not.toContain(k);
    await giveRole(a, id('HR'));
    c = await signIn('clientA');
    const hr = await kinds();
    expect(hr).toContain('social_insurance');
    expect(hr).not.toContain('vat_return');
    // the Administrator can hide a kind from a role that would otherwise see it
    const custom = await makeRole(a, { name: 'HR no GOSI', permissions: { HRM: 'edit' }, limits: { hideDeadlines: ['social_insurance'] } });
    await giveRole(a, custom);
    c = await signIn('clientA');
    expect(await kinds()).not.toContain('social_insurance');
    // and a role with the books sees VAT
    const finRes = await get(a, '/api/admin/roles'); if (finRes.statusCode !== 200) throw new Error(finRes.statusCode + ' ' + finRes.body);
    const fin = finRes.json().find((r: { name: string }) => r.name === 'Finance').id as string;
    await giveRole(a, fin);
    c = await signIn('clientA');
    expect(await kinds()).toContain('vat_return');
    // marking a hidden deadline done by its key is refused too
    await giveRole(a, id('Operations'));
    const key = (await as(f.staff, (db) => K.calendar(db, f.a.id, '2026-11-01', { from: '2026-01-01', to: '2027-12-31' }))).find((d) => d.kind === 'social_insurance')?.key;
    expect(key).toBeTruthy();
    if (key) expect((await post(await signIn('clientA'), `/api/companies/${f.a.id}/calendar/done`, { key })).statusCode).toBe(400);
    void TODAY;
  });
  it('an entry a person adds is private until they share it', async () => {
    const mine = await as(f.a.clientAccountant, (db) => K.saveCustom(db, f.a.id, { title: 'Steel delivery next week', firstDue: '2026-11-09' }));
    const shared = await as(f.a.clientAccountant, (db) => K.saveCustom(db, f.a.id, { title: 'Stock count Thursday', firstDue: '2026-11-12', audience: 'everyone' }));
    const titles = async (who: string) => (await as(who, (db) => K.listCustom(db, f.a.id))).map((c) => c.title);
    expect(await titles(f.a.clientAccountant)).toEqual(expect.arrayContaining(['Steel delivery next week', 'Stock count Thursday']));
    const other = await titles(f.a.clientViewer);
    expect(other).toContain('Stock count Thursday');
    expect(other).not.toContain('Steel delivery next week');
    // nobody else can edit it, even knowing its id
    await expect(as(f.a.clientViewer, (db) => K.saveCustom(db, f.a.id, { title: 'Hijack', firstDue: '2026-11-09' }, mine))).rejects.toThrow();
    // calendar for the owner of the entry shows it; the firm's staff do not see a private one
    const cal = async (who: string) => (await as(who, (db) => K.calendar(db, f.a.id, '2026-11-01', { from: '2026-11-01', to: '2026-11-30' }))).filter((d) => d.kind === 'custom').map((d) => d.label);
    expect(await cal(f.a.clientAccountant)).toContain('Steel delivery next week');
    expect(await cal(f.staff)).not.toContain('Steel delivery next week');
    expect(await cal(f.staff)).toContain('Stock count Thursday');
    void shared;
  });
});

describe('Roles that need a module', () => {
  it('Salesman cannot be given to a person of a company without CRM, and can with it', async () => {
    const a = await signIn('admin');
    const salesman = ((await get(a, '/api/admin/roles')).json() as { id: string; name: string }[]).find((r) => r.name === 'Salesman')!.id;
    await owner.query(`UPDATE companies SET modules = ARRAY['Inventory'] WHERE id = $1`, [f.a.id]);
    const no = await giveRole(a, salesman);
    expect(no.statusCode).toBe(400);
    expect(no.json().key).toBe('err.roleNeedsModule');
    await owner.query(`UPDATE companies SET modules = ARRAY['Inventory', 'CRM'] WHERE id = $1`, [f.a.id]);
    expect((await giveRole(a, salesman)).statusCode).toBe(200);
  });
});
