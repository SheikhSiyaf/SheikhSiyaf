// Roles, step R1: named rights inside a job title (books/rights.ts). A title that has none taken away behaves exactly as before; a right that is taken away is refused by
// the server (not just hidden); module access stays the ceiling; and the model the screen uses to explain a title agrees with what the server decides.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { app as appPool, owner, seed, as, type Fixture } from './helpers.js';
import { buildServer } from '../src/api/server.js';
import { hashPassword } from '../src/auth/password.js';
import * as S from '../src/books/documentsService.js';
import { cleanLimits, mayOpenReport, pagesHiddenBy, REPORT_PAGES } from '../src/books/roleLimits.js';
import { RIGHTS, RIGHT_KEYS, cleanRights, docRight, rightStates, rightWarnings } from '../src/books/rights.js';

let f: Fixture, server: FastifyInstance;
const emails: Record<string, string> = {};
let customer: string, supplier: string, invoice: string, quotation: string, creditNote: string, bill: string, paymentId: string, entryId: string, bankAccountId: string, stockNoteId: string, payrollRunId: string;

const cookies: Record<string, string> = {};   // one sign-in per person: the title is read from the database on every request, so a cookie stays valid after the title changes (and the login throttle is not hit)
async function signIn(who: string): Promise<string> {
  if (cookies[who]) return cookies[who]!;
  const res = await server.inject({ method: 'POST', url: '/api/login', payload: { email: emails[who], password: 'pw-123456' } });
  expect(res.statusCode).toBe(200);
  return (cookies[who] = String(res.headers['set-cookie']).split(';')[0]!);
}
const send = (cookie: string, method: 'GET' | 'POST', url: string, payload?: object) => server.inject({ method, url, headers: { cookie }, payload });

/** One request per right that is refused for lack of the right and, when allowed, does nothing harmful (it fails validation or hits something already done). */
const co = () => `/api/companies/${f.a.id}`;
const PROBES: Record<string, () => { url: string; payload?: object; method?: 'GET' | 'POST' }> = {
  'quotation.make': () => ({ url: `${co()}/documents`, payload: { type: 'quotation' } }),
  'quotation.issue': () => ({ url: `/api/documents/${quotation}/quotation-status`, payload: { status: 'sent' } }),   // a quotation is issued by being sent
  'invoice.make': () => ({ url: `${co()}/documents`, payload: { type: 'invoice' } }),
  'invoice.issue': () => ({ url: `/api/documents/${invoice}/issue`, payload: {} }),
  'note.make': () => ({ url: `${co()}/documents`, payload: { type: 'credit_note' } }),
  'note.issue': () => ({ url: `/api/documents/${creditNote}/issue`, payload: {} }),
  'customer.create': () => ({ url: `${co()}/contacts`, payload: { isCustomer: true } }),
  'customer.edit': () => ({ url: `/api/contacts/${customer}`, payload: { isCustomer: true } }),
  'payment.receive': () => ({ url: `${co()}/payments`, payload: { direction: 'received' } }),
  'payment.void': () => ({ url: `/api/payments/${paymentId}/void`, payload: {} }),
  'writeoff.make': () => ({ url: `${co()}/write-offs`, payload: {} }),
  'purchase.make': () => ({ url: `${co()}/documents`, payload: { type: 'bill' } }),
  'purchase.issue': () => ({ url: `/api/documents/${bill}/issue`, payload: {} }),
  'supplier.create': () => ({ url: `${co()}/contacts`, payload: { isSupplier: true } }),
  'supplier.edit': () => ({ url: `/api/contacts/${supplier}`, payload: { isSupplier: true } }),
  'payment.make': () => ({ url: `${co()}/payments`, payload: { direction: 'made' } }),
  'financing.make': () => ({ url: `${co()}/financings`, payload: {} }),
  'discount.give': () => ({ url: `${co()}/documents`, payload: { type: 'quotation', discountPct: '10' } }),   // a discounted quotation needs the discount right AND quotation.make (see NEEDS)
  'expense.record': () => ({ url: `${co()}/documents`, payload: { type: 'expense' } }),
  'bank.reconcile': () => ({ url: `/api/bank-accounts/${bankAccountId}/apply-rules`, payload: {} }),
  'stock.post': () => ({ url: `/api/stock-notes/${stockNoteId}/post`, payload: {} }),
  'payroll.post': () => ({ url: `/api/payroll/${payrollRunId}/post`, payload: {} }),
  'payroll.pay': () => ({ url: `/api/payroll/${payrollRunId}/pay`, payload: {} }),
  'data.export': () => ({ url: `${co()}/export`, method: 'GET' }),
  'journal.post': () => ({ url: `${co()}/entries`, payload: {} }),
  'journal.reverse': () => ({ url: `/api/entries/${entryId}/reverse`, payload: {} }),
};
/** Probes that only reach their right when another right is also held (a discounted quotation is also a quotation being prepared). */
const NEEDS: Record<string, string[]> = { 'discount.give': ['quotation.make'] };
const ALL_EDIT = { Sales: 'edit', Purchases: 'edit', Expenses: 'edit', Journal: 'edit', Restaurant: 'edit', Bank: 'edit', Inventory: 'edit', HRM: 'edit', Ledger: 'edit', Reports: 'edit' };

/** A title with the given module access and limits, given to the company's client accountant; returns the signed-in cookie. */
let n = 0;
async function asTitle(permissions: Record<string, string>, limits: object = {}): Promise<string> {
  const admin = await signIn('admin');
  const res = await send(admin, 'POST', '/api/admin/roles', { name: `Rights test ${++n}`, permissions, limits });
  expect(res.statusCode).toBe(200);
  const give = await send(admin, 'POST', `/api/admin/companies/${f.a.id}/users/${f.a.clientAccountant}/role`, { clientRoleId: res.json().id });
  expect(give.statusCode).toBe(200);
  return signIn('clientA');
}
const refused = async (cookie: string, key: string) => {
  const p = PROBES[key]!();
  return send(cookie, p.method ?? 'POST', p.url, p.payload);
};

beforeAll(async () => {
  f = await seed();
  await owner.query(`UPDATE accounts SET is_bank = true WHERE id = $1`, [f.a.cash]);
  for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability']]) {
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [f.a.id, code, name, type]);
  }
  customer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Steel', country: 'SA', vatNumber: '300000000000003', paymentTermsDays: 30 }));
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Riyadh Wholesale' }));
  const line = { description: 'Steel beams', quantity: '2', unitPrice: '1000.00', accountId: f.a.sales, vatCode: 'standard' as const };
  const make = (type: 'invoice' | 'quotation' | 'bill', contactId: string) => as(f.staff, async (db) => {
    const id = await S.saveDraft(db, f.a.id, { type, contactId, issueDate: '2026-03-10', dueDate: '2026-04-09', lines: [type === 'bill' ? { ...line, accountId: f.a.rent } : line] } as never);
    if (type !== 'quotation') await S.issueDocument(db, id);
    return id;
  });
  invoice = await make('invoice', customer); quotation = await make('quotation', customer); bill = await make('bill', supplier);
  creditNote = await as(f.staff, async (db) => { const id = await S.createCredit(db, invoice); await S.issueDocument(db, id); return id; });
  paymentId = await as(f.staff, async (db) => {
    const id = await S.recordPayment(db, f.a.id, { direction: 'received', contactId: customer, date: '2026-03-20', amount: '100.00', accountId: f.a.cash, allocations: [] } as never);
    await S.voidPayment(db, id, '2026-03-21');
    return id;
  });
  entryId = (await owner.query(`SELECT id FROM journal_entries WHERE company_id = $1 LIMIT 1`, [f.a.id])).rows[0].id;
  // Rows for the probes of R3: a bank account, a draft stock note and a draft payroll run (the permission rules look the company up from the row).
  bankAccountId = (await owner.query(`SELECT id FROM bank_accounts WHERE company_id = $1 LIMIT 1`, [f.a.id])).rows[0]?.id
    ?? (await owner.query(`INSERT INTO bank_accounts (company_id, account_id, kind, bank_name) VALUES ($1, $2, 'bank', 'Test bank') RETURNING id`, [f.a.id, f.a.cash])).rows[0].id;
  const wh = (await owner.query(`INSERT INTO warehouses (company_id, name, is_default) VALUES ($1, 'Probe warehouse', false) RETURNING id`, [f.a.id])).rows[0].id;
  stockNoteId = (await owner.query(`INSERT INTO stock_notes (company_id, type, note_date, other_account_id, created_by, warehouse_id) VALUES ($1, 'grn', '2026-03-01', (SELECT id FROM accounts WHERE company_id = $1 AND code = '2000'), $2, $3) RETURNING id`, [f.a.id, f.staff, wh])).rows[0].id;
  payrollRunId = (await owner.query(`INSERT INTO payroll_runs (company_id, period_end, created_by) VALUES ($1, '2026-03-31', $2) RETURNING id`, [f.a.id, f.staff])).rows[0].id;
  const hash = await hashPassword('pw-123456');
  for (const [k, id] of Object.entries({ admin: f.admin, clientA: f.a.clientAccountant })) emails[k] = (await owner.query('UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING email', [hash, id])).rows[0].email;
  server = buildServer({ pool: appPool, sessionSecret: 'test-secret' });
});
afterAll(async () => { await server.close(); });

describe('the rights catalogue', () => {
  it('keeps only known rights that are taken away, and nothing else', () => {
    expect(cleanRights({ 'invoice.issue': false, 'nope.issue': false, 'invoice.make': true, 'quotation.make': 'x' })).toEqual({ 'invoice.issue': false });
    expect(cleanRights(null)).toBeUndefined();
    expect(cleanRights([])).toBeUndefined();
    expect(cleanLimits({ rights: { 'customer.create': false, junk: false }, docTypes: ['quotation'] })).toEqual({ rights: { 'customer.create': false }, docTypes: ['quotation'] });
    expect(cleanLimits({ rights: { 'customer.create': true } })).toEqual({});
  });
  it('every right has a probe, so a new right cannot be added without a test that it is enforced', () => {
    expect(Object.keys(PROBES).sort()).toEqual([...RIGHT_KEYS].sort());
    expect(new Set(RIGHT_KEYS).size).toBe(RIGHTS.length);
  });
  it('maps document types to the right of each step', () => {
    expect(docRight('quotation', 'issue')).toBe('quotation.issue');
    expect(docRight('debit_note', 'make')).toBe('note.make');
    expect(docRight('supplier_credit', 'issue')).toBe('purchase.issue');
    expect(docRight('expense', 'issue')).toBe('expense.record');
    expect(docRight('expense', 'make')).toBe('expense.record');
    expect(docRight('claim', 'issue')).toBeNull();
  });
});

describe('a title with no right taken away behaves as before', () => {
  it('every action is open to a title with Edit on the modules and nothing denied', async () => {
    const c = await asTitle(ALL_EDIT);
    for (const k of RIGHT_KEYS) expect((await refused(c, k)).statusCode, k).not.toBe(403);
  });
});

describe('taking one right away', () => {
  for (const k of RIGHT_KEYS) {
    it(`${k}: refused by the server for that title, and nothing else is affected`, async () => {
      const c = await asTitle(ALL_EDIT, { rights: { [k]: false } });
      const r = await refused(c, k);
      expect(r.statusCode).toBe(403);
      expect(r.json().key).toBe('err.roleNoRight');
      for (const other of RIGHT_KEYS.filter((x) => x !== k && !NEEDS[x]?.includes(k))) expect((await refused(c, other)).statusCode, `${k} denied, ${other}`).not.toBe(403);
    });
  }
  it('issuing many documents at once is refused when one of them needs a right the title lacks', async () => {
    const c = await asTitle(ALL_EDIT, { rights: { 'invoice.issue': false } });
    const r = await send(c, 'POST', `${co()}/bulk/issue`, { ids: [invoice] });
    expect(r.statusCode).toBe(403);
    expect(r.json().key).toBe('err.roleNoRight');
  });
  it('reversing many journal entries at once needs the same right as reversing one, and the module', async () => {
    const lacking = await asTitle(ALL_EDIT, { rights: { 'journal.reverse': false } });
    const r = await send(lacking, 'POST', `${co()}/entries/reverse-many`, { ids: [entryId], date: '2026-12-11', reason: 'Right taken away' });
    expect(r.statusCode).toBe(403);
    expect(r.json().key).toBe('err.roleNoRight');
    const viewOnly = await asTitle({ Journal: 'view' });
    const v = await send(viewOnly, 'POST', `${co()}/entries/reverse-many`, { ids: [entryId], date: '2026-12-11', reason: 'View only' });
    expect(v.statusCode).toBe(403);
    expect(v.json().key).toBe('err.roleNoAccess');
    // With the right it reaches the check, which refuses nothing here (the probe entry may be an invoice's, and then the answer is the entry-level refusal, not a 403).
    const allowed = await asTitle(ALL_EDIT);
    const ok = await send(allowed, 'POST', `${co()}/entries/reverse-many`, { ids: [entryId], date: '2026-12-11', reason: 'Allowed', check: true });
    expect(ok.statusCode).toBe(200);
    expect(Array.isArray(ok.json().problems)).toBe(true);
    // The list of what can be reversed is a Journal page: a title with no Journal access does not see it.
    const none = await asTitle({ Sales: 'edit' });
    expect((await send(none, 'GET', `${co()}/entries/reversible`)).statusCode).toBe(403);
  });
  it('a right never grants what the module does not: view-only Sales still cannot make an invoice, with nothing denied', async () => {
    const c = await asTitle({ Sales: 'view' });
    const r = await refused(c, 'invoice.make');
    expect(r.statusCode).toBe(403);
    expect(r.json().key).toBe('err.roleNoAccess');
  });
});

describe('the explanation the screen shows agrees with the server', () => {
  const cases: { name: string; permissions: Record<string, string>; limits: Record<string, unknown> }[] = [
    { name: 'full edit', permissions: ALL_EDIT, limits: {} },
    { name: 'Sales view only', permissions: { Sales: 'view', Purchases: 'edit' }, limits: {} },
    { name: 'quotations only', permissions: { Sales: 'edit', Purchases: 'edit', Journal: 'view' }, limits: { docTypes: ['quotation'] } },
    { name: 'purchases and journal, some rights denied', permissions: { Purchases: 'edit', Journal: 'edit' }, limits: { rights: { 'purchase.issue': false, 'journal.reverse': false } } },
    { name: 'sales without invoices', permissions: { Sales: 'edit' }, limits: { docTypes: ['quotation', 'credit_note'], rights: { 'customer.edit': false } } },
  ];
  for (const t of cases) {
    it(`${t.name}: every right is allowed or refused as the model says`, async () => {
      const c = await asTitle(t.permissions, t.limits);
      const states = rightStates(t.permissions, cleanLimits(t.limits));
      for (const s of states) {
        if (s.key === 'payment.void') continue;   // it follows the payment's side (a customer's or a supplier's); the probe is a customer payment, so only the full-edit title is compared
        const r = await refused(c, s.key);
        expect(r.statusCode !== 403, `${t.name}: ${s.key} (model says ${s.allowed ? 'allowed' : 'refused'}, why ${s.why})`).toBe(s.allowed);
      }
    });
  }
  it('says what stops a right: the module or the document types', () => {
    const states = rightStates({ Sales: 'view' }, { docTypes: ['quotation'] });
    expect(states.find((s) => s.key === 'invoice.issue')).toMatchObject({ available: false, why: 'module' });
    const s2 = rightStates({ Sales: 'edit' }, { docTypes: ['quotation'] });
    expect(s2.find((s) => s.key === 'invoice.issue')).toMatchObject({ available: false, why: 'docType' });
    expect(s2.find((s) => s.key === 'quotation.issue')).toMatchObject({ available: true, denied: false, allowed: true });
  });
  it('warns about a title that approves nothing, issues without seeing amounts, or has a whole group taken away', () => {
    expect(rightWarnings({ Home: 'edit' }, {}, true)).toContain('approveNothing');
    expect(rightWarnings({ Sales: 'edit' }, { hideAmounts: ['Sales'] }, false)).toContain('issueHiddenAmounts');
    const all = Object.fromEntries(RIGHTS.filter((r) => r.group === 'Journal').map((r) => [r.key, false as const]));
    expect(rightWarnings({ Journal: 'edit' }, { rights: all }, false)).toContain('allDenied.Journal');
    expect(rightWarnings({ Sales: 'edit', Purchases: 'edit' }, {}, true)).toEqual([]);
  });
});

describe('no write route on documents, payments, contacts or journals is left without a decision', () => {
  /** Every POST route in these areas and the right it needs, or null when the module alone is enough. A new route fails this test until someone decides. */
  const DECIDED: Record<string, string | string[] | null> = {
    '/api/companies/:id/documents': 'make', '/api/documents/:id': 'make', '/api/documents/:id/delete': 'make', '/api/documents/:id/issue': 'issue', '/api/documents/:id/correct': 'issue', '/api/documents/:id/convert-opening': 'issue',
    '/api/documents/:id/quotation-status': 'issue when the status is sent, otherwise make', '/api/documents/:id/convert': 'invoice.make', '/api/documents/:id/convert-po': 'purchase.make',
    '/api/documents/:id/debit': 'note.make', '/api/documents/:id/credit': 'note.make',
    '/api/companies/:id/contacts': ['customer.create', 'supplier.create'], '/api/companies/:id/contacts/walk-in': 'customer.create',
    '/api/contacts/:id': ['customer.edit', 'supplier.edit'], '/api/contacts/:id/opening-balance': ['customer.edit', 'supplier.edit'],
    '/api/companies/:id/payments': ['payment.receive', 'payment.make'], '/api/payments/:id/void': 'payment.void', '/api/payments/:id/correct': ['payment.receive', 'payment.make'],
    '/api/companies/:id/entries': 'journal.post', '/api/entries/:id/reverse': 'journal.reverse', '/api/entries/:id/edit': ['journal.post', 'journal.reverse'], '/api/companies/:id/entries/reverse-many': 'journal.reverse',
  };
  it('lists the routes in the code and finds each one decided above', () => {
    const files = ['src/api/sales.ts', 'src/api/server.ts'].map((p) => readFileSync(p, 'utf8')).join('\n');
    const found = [...files.matchAll(/app\.post[\s\S]{0,260}?'(\/api\/[^']+)'/g)].map((m) => m[1]!)
      .filter((p) => /^\/api\/(documents|payments|contacts|entries)\b/.test(p) || /^\/api\/companies\/:id\/(documents|payments|contacts|entries)\b/.test(p));
    expect(found.length).toBeGreaterThan(10);
    const undecided = [...new Set(found)].filter((p) => !(p in DECIDED));
    expect(undecided, `decide the right for: ${undecided.join(', ')}`).toEqual([]);
  });
});

describe('R3: reports as an allow-list', () => {
  it('keeps the list as sent, an empty list on purpose, and nothing for a bad value', () => {
    expect(cleanLimits({ onlyReports: ['trial-balance', 'Bad Key!', 'trial-balance'] })).toEqual({ onlyReports: ['trial-balance'] });
    expect(cleanLimits({ onlyReports: [] })).toEqual({ onlyReports: [] });          // "no report at all" is not the same as "no limit"
    expect(cleanLimits({ onlyReports: 'trial-balance' })).toEqual({});
    expect(cleanLimits({ hideReports: ['budgets'] })).toEqual({ hideReports: ['budgets'] });
  });
  it('decides by the list when there is one, and by the hidden reports when there is not', () => {
    expect(mayOpenReport(null, 'budgets')).toBe(true);
    expect(mayOpenReport({ hideReports: ['budgets'] }, 'budgets')).toBe(false);
    expect(mayOpenReport({ hideReports: ['budgets'] }, 'cash-flow')).toBe(true);
    expect(mayOpenReport({ onlyReports: ['cash-flow'] }, 'cash-flow')).toBe(true);
    expect(mayOpenReport({ onlyReports: ['cash-flow'] }, 'budgets')).toBe(false);
    expect(mayOpenReport({ onlyReports: ['cash-flow'] }, 'a-report-added-next-year')).toBe(false);   // a new report stays closed until it is ticked
    expect(mayOpenReport({ onlyReports: [] }, 'cash-flow')).toBe(false);
    expect(mayOpenReport({ onlyReports: ['cash-flow'], hideReports: ['cash-flow'] }, 'cash-flow')).toBe(false);   // hidden wins
  });
  it('the menu hides every page that is not on the list', () => {
    const hidden = pagesHiddenBy({ onlyReports: ['cash-flow'] });
    expect(hidden).toContain('Reports/budgets');
    expect(hidden).not.toContain('Reports/cash-flow');
    expect(hidden.filter((h) => h.startsWith('Reports/')).length).toBe(REPORT_PAGES.length - 1);
    expect(pagesHiddenBy({ onlyReports: [] }).filter((h) => h.startsWith('Reports/')).length).toBe(REPORT_PAGES.length);
    expect(pagesHiddenBy({}).filter((h) => h.startsWith('Reports/'))).toEqual([]);
  });
  it('the list of report pages is the Reports menu, and every page has its name in both languages', () => {
    const nav = readFileSync('web/src/books/nav.ts', 'utf8');
    const block = nav.slice(nav.indexOf("key: 'Reports'"), nav.indexOf("key: 'Review'"));
    const inMenu = [...block.matchAll(/\b(?:own|h|s|q)\('([a-z-]+)'\)/g)].map((m) => m[1]!);
    expect([...inMenu].sort()).toEqual([...REPORT_PAGES].sort());
    const i18n = readFileSync('web/src/i18n.tsx', 'utf8');
    for (const k of REPORT_PAGES) expect([...i18n.matchAll(new RegExp(`'sub\\.${k}':`, 'g'))].length, `sub.${k} in English and Arabic`).toBe(2);
  });
  it('the server closes a report that is not on the list, one added later too, and opens one that is', async () => {
    const c = await asTitle({ ...ALL_EDIT, OwnerReports: 'edit' }, { onlyReports: ['trial-balance'] });
    const open = await send(c, 'GET', `${co()}/reports/trial-balance?asOf=2026-03-31`);
    expect(open.statusCode).toBe(200);
    for (const closed of ['profit-and-loss', 'balance-sheet', 'owner-summary', 'a-report-added-next-year']) {
      const r = await send(c, 'GET', `${co()}/reports/${closed}`);
      expect(r.statusCode, closed).toBe(403);
    }
  });
  it('an empty list closes every report, and a title with no list is not affected', async () => {
    const none = await asTitle({ ...ALL_EDIT, OwnerReports: 'edit' }, { onlyReports: [] });
    expect((await send(none, 'GET', `${co()}/reports/trial-balance?asOf=2026-03-31`)).statusCode).toBe(403);
    const all = await asTitle({ ...ALL_EDIT, OwnerReports: 'edit' }, {});
    expect((await send(all, 'GET', `${co()}/reports/trial-balance?asOf=2026-03-31`)).statusCode).toBe(200);
  });
});
