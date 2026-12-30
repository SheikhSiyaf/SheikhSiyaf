// Access by client role. A client user given a role (Administrator > Roles and permissions) may only use the
// modules the role allows: "view" to read, "edit" to change. Each request below is matched to its module(s) and
// checked before it runs. Separation between companies stays in the database (row-level security); this decides
// which modules a person may use inside a company they belong to.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Db } from '../db/session.js';
import { HttpError } from './errors.js';
import { routePath, type Ctx } from './context.js';
import { accessTo, type AccessLevel } from '../books/modules.js';
import { amountsHidden, maskMoney, mayInvoice, mayOpenReport, mayUseDocType, type Limits } from '../books/roleLimits.js';
import { docRight, rightAllowed } from '../books/rights.js';

/** `docType`: the document type being read or made (a role may be limited to some types). `invoicing`: the action invoices customers, so a role
 *  that may not make invoices is refused. `docIds`: documents named in the request body, each checked against the role's types. */
type Need = { companyId: string; modules: string[]; approve?: boolean;
  /** Named rights the title must hold for this action (roles step R1, books/rights.ts). All of them are needed. */
  rights?: string[]; also?: string[]; keepKeys?: string[]; docType?: string; invoicing?: boolean; docIds?: unknown;
  /** The answer is open to the role, but leaves with its money fields emptied unless the role reaches (View) at least one of these modules. */
  maskUnless?: string[];
  /** Sales counts as a module the role reaches only when the role may make invoices (a role limited to quotations has no invoice-side figures). */
  salesAsInvoicing?: boolean;
  /** Issuing many documents at once: each document's type needs its own issue right. */
  bulkIssue?: boolean } | null;
type Rule = [method: 'GET' | 'POST' | '*', path: RegExp, resolve: (db: Db, m: RegExpMatchArray, req: FastifyRequest) => Promise<Need> | Need];

const UUID = '([0-9a-f-]{36})';
const docModules = (type: string) => (type === 'expense' || type === 'claim' ? ['Expenses']
  : ['bill', 'supplier_credit', 'purchase_order'].includes(type) ? ['Purchases'] : ['Sales']);
const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;
const query = (req: FastifyRequest) => (req.query ?? {}) as Record<string, string | undefined>;

async function docOwner(db: Db, id: string): Promise<Need> {
  const r = (await db.query('SELECT company_id, type FROM documents WHERE id = $1', [id])).rows[0];
  return r ? { companyId: r.company_id, modules: docModules(r.type), docType: r.type } : null;
}
async function companyOf(db: Db, table: string, id: string, modules: string[]): Promise<Need> {
  const r = (await db.query(`SELECT company_id FROM ${table} WHERE id = $1`, [id])).rows[0];
  return r ? { companyId: r.company_id, modules } : null;
}
/** The right a document action needs: preparing a draft, issuing (for a quotation or purchase order: sending), creating a credit or debit note from an invoice, turning a quotation into an invoice. Other actions (pdf, email, attachments) need none. */
function docActionRight(path: string, type: string | undefined, method: string, status?: unknown): string[] | undefined {
  if (method !== 'POST') return undefined;
  // A quotation or a purchase order is issued by being SENT (that is when it gets its number); the later statuses (accepted, declined, received, cancelled) are ordinary work on it.
  if (/^\/api\/documents\/[0-9a-f-]{36}\/quotation-status$/.test(path)) { const r = docRight(type, status === 'sent' ? 'issue' : 'make'); return r ? [r] : undefined; }
  if (/^\/api\/documents\/[0-9a-f-]{36}\/issue$/.test(path)) { const r = docRight(type, 'issue'); return r ? [r] : undefined; }
  if (/^\/api\/documents\/[0-9a-f-]{36}\/correct$/.test(path)) { const r = docRight(type, 'issue'); return r ? [r] : undefined; }   // editing a recorded document needs the right to record it
  if (/^\/api\/documents\/[0-9a-f-]{36}\/convert-opening$/.test(path)) { const r = docRight(type, 'issue'); return r ? [r] : undefined; }   // posting an imported balance as a sale or purchase needs the right to record it
  if (/^\/api\/documents\/[0-9a-f-]{36}\/(credit|debit)$/.test(path)) return ['note.make'];
  if (/^\/api\/documents\/[0-9a-f-]{36}\/convert$/.test(path)) return ['invoice.make'];
  if (/^\/api\/documents\/[0-9a-f-]{36}\/convert-po$/.test(path)) return ['purchase.make'];
  if (/^\/api\/documents\/[0-9a-f-]{36}(\/delete|\/quotation-status)?$/.test(path)) { const r = docRight(type, 'make'); return r ? [r] : undefined; }
  return undefined;
}
/** A document body that gives a discount (on the whole document or on a line): saving it needs the discount right. */
const nonZero = (v: unknown) => v !== undefined && v !== null && String(v).trim() !== '' && Number(String(v).replace(/[,%\s]/g, '')) !== 0;
function givesDiscount(b: Record<string, unknown>): boolean {
  if (nonZero(b.discountPct) || nonZero(b.discountAmount)) return true;
  return Array.isArray(b.lines) && b.lines.some((l) => l && typeof l === 'object' && (nonZero((l as Record<string, unknown>).discountPct) || nonZero((l as Record<string, unknown>).discountAmount) || nonZero((l as Record<string, unknown>).discount)));
}
const withDiscount = (r: string[] | undefined, req: FastifyRequest): string[] | undefined => (req.method === 'POST' && givesDiscount(body(req)) ? [...(r ?? []), 'discount.give'] : r);
/** Adds rights to a rule's answer for the writing calls only (reading is never limited by a right). */
const withRights = (resolve: (db: Db, m: RegExpMatchArray, req: FastifyRequest) => Promise<Need | null> | Need | null, pick: (path: string) => string[] | undefined) =>
  async (db: Db, m: RegExpMatchArray, req: FastifyRequest): Promise<Need | null> => {
    const n = await resolve(db, m, req);
    const r = req.method === 'POST' ? pick(routePath(req)) : undefined;
    return n && r ? { ...n, rights: [...(n.rights ?? []), ...r] } : n;
  };
const c = (modules: string[]) => (_db: Db, m: RegExpMatchArray): Need => ({ companyId: m[1]!, modules });
/** Like c(), for actions that invoice customers: a role limited to quotations is refused. */
const inv = (modules: string[]) => (_db: Db, m: RegExpMatchArray): Need => ({ companyId: m[1]!, modules, invoicing: true });

/** The module each kind of import belongs to (view to preview, view and enter to import). Bringing in what customers still owe is sales work; what is owed to suppliers is purchases work. */
const IMPORT_MODULES: Record<string, string[]> = { customers: ['Sales'], suppliers: ['Purchases'], items: ['Inventory', 'Restaurant'], accounts: ['Ledger'], opening: ['Journal'],
      // Bringing in what customers still owe is sales work; what is owed to suppliers is purchases work.
      'open-invoices': ['Sales'], 'open-bills': ['Purchases'], assets: ['Assets'], 'history-invoices': ['Sales'], 'history-bills': ['Purchases'], 'history-expenses': ['Purchases'], 'history-payments': ['Sales', 'Purchases'], 'history-journals': ['Journal'], 'history-bank': ['Bank'], 'reference-tb': ['Journal'] };
const FIGURES = ['Sales', 'Purchases', 'Ledger', 'Reports', 'Journal', 'Bank'];
const RULES: Rule[] = [
  // Money that is not in its own module (found by the role audit): the open documents of a contact, the figures on contact lists, approvals, the Review and the migration report.
  ['GET', new RegExp(`^/api/companies/${UUID}/open-documents$`), (_db, m, req) => query(req).direction === 'made'
    ? { companyId: m[1]!, modules: ['Purchases'], docType: 'bill' } : { companyId: m[1]!, modules: ['Sales'], docType: 'invoice' }],
  ['GET', new RegExp(`^/api/companies/${UUID}/approvals(/.*)?$`), (_db, m): Need => ({ companyId: m[1]!, modules: [], maskUnless: [...FIGURES, 'Expenses'], salesAsInvoicing: true })],
  ['GET', new RegExp(`^/api/companies/${UUID}/(review|go-live)(/.*)?$`), (_db, m): Need => ({ companyId: m[1]!, modules: ['Sales', 'Ledger', 'Reports', 'Journal', 'Bank', 'Expenses'], salesAsInvoicing: true })],
  // documents and their attachments
  ['*', new RegExp(`^/api/companies/${UUID}/documents$`), (_db, m, req) => {
    const type = req.method === 'GET' ? query(req).type : body(req).type;
    const r = req.method === 'POST' ? docRight(typeof type === 'string' ? type : undefined, 'make') : null;
    return { companyId: m[1]!, modules: docModules(String(type)), docType: typeof type === 'string' ? type : undefined, rights: withDiscount(r ? [r] : undefined, req) };
  }],
  // Opening invoices and bills posted as sales and purchases (0197): by the side named, with the right to record that kind of document.
  ['GET', new RegExp(`^/api/companies/${UUID}/opening-documents$`), (_db, m, req) => ({ companyId: m[1]!, modules: query(req).side === 'purchases' ? ['Purchases'] : ['Sales'] })],
  ['POST', new RegExp(`^/api/companies/${UUID}/convert-opening$`), (_db, m, req) => {
    const purchases = body(req).side === 'purchases';
    const r = docRight(purchases ? 'bill' : 'invoice', 'issue');
    return { companyId: m[1]!, modules: purchases ? ['Purchases'] : ['Sales'], docType: purchases ? 'bill' : 'invoice', rights: r ? [r] : undefined };
  }],
  ['POST', new RegExp(`^/api/documents/${UUID}/(approve|reject)$`), async (db, m) => { const n = await docOwner(db, m[1]!); return n && { ...n, approve: true }; }],
  ['*', new RegExp(`^/api/documents/${UUID}(/.*)?$`), async (db, m, req) => {
    const n = await docOwner(db, m[1]!);
    return n && { ...n, rights: withDiscount(docActionRight(routePath(req), n.docType, req.method, body(req).status), req) };
  }],
  ['*', new RegExp(`^/api/attachments/${UUID}(/.*)?$`), async (db, m) => {
    const r = (await db.query(`SELECT a.company_id, d.type, a.stock_note_id, a.employee_document_id, a.portal_upload_id, a.booking_id FROM attachments a LEFT JOIN documents d ON d.id = a.document_id WHERE a.id = $1`, [m[1]])).rows[0];
    if (r?.portal_upload_id) return null;   // portal files: open to everyone on the client (the database decides who sent them)
    return r ? { companyId: r.company_id, modules: r.booking_id ? ['Rooms'] : r.employee_document_id ? ['HRM'] : r.stock_note_id ? ['Inventory', 'Restaurant'] : docModules(r.type), docType: r.type ?? undefined } : null;
  }],
  // the statutory calendar's rules
  ['POST', new RegExp(`^/api/companies/${UUID}/calendar/settings$`), c(['Journal', 'Ledger', 'Reports', 'HRM'])],
  // customers, suppliers, employees (lists stay open to every member: they fill the pickers everywhere)
  ['POST', new RegExp(`^/api/companies/${UUID}/contacts$`), (_db, m, req) => {
    const b = body(req);
    return { companyId: m[1]!, modules: b.isEmployee ? ['HRM', 'Expenses'] : [...(b.isCustomer ? ['Sales', 'Restaurant'] : []), ...(b.isSupplier ? ['Purchases', 'Expenses'] : [])],
      rights: b.isEmployee ? undefined : [...(b.isCustomer ? ['customer.create'] : []), ...(b.isSupplier ? ['supplier.create'] : [])] };
  }],
  // A salesman is chosen on a customer, so adding one takes the right to change customers (no HR module needed).
  ['POST', new RegExp(`^/api/companies/${UUID}/salesmen$`), (_db, m): Need => ({ companyId: m[1]!, modules: ['Sales', 'Restaurant'], rights: ['customer.edit'] })],
  // The built-in B2C customer is a customer, so it takes the same right as adding one.
  ['POST', new RegExp(`^/api/companies/${UUID}/contacts/walk-in$`), (_db, m): Need => ({ companyId: m[1]!, modules: ['Sales', 'Restaurant'], rights: ['customer.create'] })],
  // An opening balance is posted work (it goes through the books), so it needs the same right as the person's own side: Sales for a customer, Purchases for a supplier.
  ['POST', new RegExp(`^/api/contacts/${UUID}/opening-balance$`), async (db, m) => {
    const r = (await db.query('SELECT company_id, is_customer, is_supplier FROM contacts WHERE id = $1 AND NOT is_employee', [m[1]])).rows[0];
    return r ? { companyId: r.company_id, modules: [...(r.is_customer ? ['Sales'] : []), ...(r.is_supplier ? ['Purchases'] : [])],
      rights: [...(r.is_customer ? ['customer.edit'] : []), ...(r.is_supplier ? ['supplier.edit'] : [])] } : null;
  }],
  ['POST', new RegExp(`^/api/contacts/${UUID}$`), async (db, m) => {
    const r = (await db.query('SELECT company_id, is_customer, is_supplier, is_employee FROM contacts WHERE id = $1', [m[1]])).rows[0];
    return r ? { companyId: r.company_id, modules: r.is_employee ? ['HRM', 'Expenses'] : [...(r.is_customer ? ['Sales'] : []), ...(r.is_supplier ? ['Purchases'] : [])],
      rights: r.is_employee ? undefined : [...(r.is_customer ? ['customer.edit'] : []), ...(r.is_supplier ? ['supplier.edit'] : [])] } : null;
  }],
  // payments. The rights follow the LEDGER SIDE, not the way the cash moves: refunding a customer is sales work, so
  // it needs Sales (and must NOT be opened up to someone with only Purchases, since it pays money out).
  ['*', new RegExp(`^/api/companies/${UUID}/payments$`), (_db, m, req) => {
    const get = req.method === 'GET';
    const dir = get ? query(req).direction : body(req).direction;
    // A list is asked for by its side's ordinary direction; only a POST can be a refund.
    const refund = !get && body(req).refund === true;
    const sales = (dir === 'received') !== refund;
    return { companyId: m[1]!, modules: sales ? ['Sales'] : ['Purchases', 'Expenses'], invoicing: sales, rights: get ? undefined : [sales ? 'payment.receive' : 'payment.make'] };
  }],
  ['*', new RegExp(`^/api/payments/${UUID}(/.*)?$`), async (db, m, req) => {
    const r = (await db.query('SELECT company_id, direction, is_refund FROM payments WHERE id = $1', [m[1]])).rows[0];
    if (!r) return null;
    const sales = (r.direction === 'received') !== r.is_refund;
    return { companyId: r.company_id, modules: sales ? ['Sales'] : ['Purchases', 'Expenses'], invoicing: sales, rights: req.method === 'POST' && /\/void$/.test(routePath(req)) ? ['payment.void'] : req.method === 'POST' && /\/correct$/.test(routePath(req)) ? [sales ? 'payment.receive' : 'payment.make'] : undefined };
  }],
  // advances from customers: taking one is sales work; taking one off a draft invoice follows the invoice (the documents rule)
  ['*', new RegExp(`^/api/companies/${UUID}/advances(/.*)?$`), (_db, m, req): Need => ({ companyId: m[1]!, modules: ['Sales'], invoicing: true, rights: req.method === 'POST' ? ['payment.receive'] : undefined })],
  // bad debts: writing off a customer's debt is sales work (it takes invoices off a customer's balance), so it follows Sales and invoicing, and the finer right "writeoff.make" for anything that changes the books
  ['*', new RegExp(`^/api/companies/${UUID}/write-offs(/.*)?$`), (_db, m, req): Need => ({ companyId: m[1]!, modules: ['Sales'], invoicing: true, rights: req.method === 'POST' ? ['writeoff.make'] : undefined })],
  ['*', new RegExp(`^/api/write-offs/${UUID}(/.*)?$`), async (db, m, req) => {
    const n = await companyOf(db, 'write_offs', m[1]!, ['Sales']);
    return n ? { ...n, invoicing: true, rights: req.method === 'POST' ? ['writeoff.make'] : undefined } : null;
  }],
  ['POST', new RegExp(`^/api/write-off-recoveries/${UUID}/void$`), async (db, m) => {
    const n = await companyOf(db, 'write_off_recoveries', m[1]!, ['Sales']);
    return n ? { ...n, invoicing: true, rights: ['writeoff.make'] } : null;
  }],
  ['GET', new RegExp(`^/api/companies/${UUID}/refundable$`), c(['Sales', 'Purchases', 'Expenses'])],
  ['GET', new RegExp(`^/api/companies/${UUID}/overview$`), (_db, m, req) => ({ companyId: m[1]!, modules: [query(req).side === 'purchases' ? 'Purchases' : 'Sales'], invoicing: query(req).side !== 'purchases' })],
  // expenses
  ['*', new RegExp(`^/api/companies/${UUID}/(recurring|expense-categories|expense-overview)(/.*)?$`), c(['Expenses'])],
  ['*', new RegExp(`^/api/recurring/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'recurring_expenses', m[1]!, ['Expenses'])],
  ['*', new RegExp(`^/api/companies/${UUID}/employee-claims$`), c(['Expenses'])],
  ['*', new RegExp(`^/api/employee-claims/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'employee_claim_submissions', m[1]!, ['Expenses'])],
  // journal, ledger, reports
  ['POST', new RegExp(`^/api/companies/${UUID}/entries/reverse-many$`), (_db, m): Need => ({ companyId: m[1]!, modules: ['Journal'], rights: ['journal.reverse'] })],
  ['POST', new RegExp(`^/api/companies/${UUID}/vat-settlements$`), (_db, m): Need => ({ companyId: m[1]!, modules: ['Journal'], rights: ['journal.post'] })],
  ['*', new RegExp(`^/api/companies/${UUID}/(entries|periods)(/.*)?$`), (_db, m, req): Need => ({ companyId: m[1]!, modules: ['Journal'], rights: req.method === 'POST' && /\/entries$/.test(routePath(req)) ? ['journal.post'] : undefined })],
  ['POST', new RegExp(`^/api/entries/${UUID}/edit$`), async (db, m) => { const n = await companyOf(db, 'journal_entries', m[1]!, ['Journal']); return n && { ...n, rights: ['journal.post', 'journal.reverse'] }; }],
  ['POST', new RegExp(`^/api/entries/${UUID}/reverse$`), async (db, m) => { const n = await companyOf(db, 'journal_entries', m[1]!, ['Journal']); return n && { ...n, rights: ['journal.reverse'] }; }],
  ['GET', new RegExp(`^/api/companies/${UUID}/ledger/cost-centre/.*$`), c(['Ledger', 'Projects'])],
  ['*', new RegExp(`^/api/companies/${UUID}/(ledger|chart|accounts|cost-centres)(/.*)?$`), c(['Ledger'])],
  ['POST', new RegExp(`^/api/accounts/${UUID}$`), (db, m) => companyOf(db, 'accounts', m[1]!, ['Ledger'])],
  ['POST', new RegExp(`^/api/cost-centres/${UUID}$`), (db, m) => companyOf(db, 'cost_centres', m[1]!, ['Ledger'])],
  // the owner reports (whole-company results) are a module of their own; the other reports stay with Reports
  ['GET', new RegExp(`^/api/companies/${UUID}/reports/(owner-summary|profit-and-loss|pnl-columns|balance-sheet|cash-flow|monthly-summary\\.pdf)$`), c(['OwnerReports'])],
  ['GET', new RegExp(`^/api/companies/${UUID}/reports/.*$`), c(['Reports'])],
  // The home page figures (cash, receivables, payables, profit, VAT) are a small report.
  ['GET', new RegExp(`^/api/companies/${UUID}/summary$`), c(['Reports', 'Ledger'])],
  ['*', new RegExp(`^/api/companies/${UUID}/forecast(/.*)?$`), c(['Reports'])],
  ['*', new RegExp(`^/api/forecast/items/${UUID}$`), (db, m) => companyOf(db, 'forecast_items', m[1]!, ['Reports'])],
  ['POST', new RegExp(`^/api/companies/${UUID}/approvals/payments$`), c(['Purchases', 'Expenses'])],
  // bank
  ['GET', new RegExp(`^/api/companies/${UUID}/bank-accounts$`), c(['Bank', 'Restaurant'])],
  ['*', new RegExp(`^/api/companies/${UUID}/(bank-accounts|bank-rules)(/.*)?$`), c(['Bank'])],
  ['*', new RegExp(`^/api/bank-accounts/${UUID}(/.*)?$`), withRights((db, m) => companyOf(db, 'bank_accounts', m[1]!, ['Bank']), (p) => (/\/(import|apply-rules|accept-suggestions)$/.test(p) ? ['bank.reconcile'] : undefined))],
  // Petty cash (0196): the funds of a company and one fund. Money paid in from a bank account also needs the Bank module.
  ['*', new RegExp(`^/api/companies/${UUID}/petty-cash$`), c(['Expenses'])],
  ['*', new RegExp(`^/api/petty-cash/${UUID}(/.*)?$`), async (db, m, req): Promise<Need | null> => { const n = await companyOf(db, 'petty_cash_funds', m[1]!, ['Expenses']); return n && req.method === 'POST' && /\/top-up$/.test(routePath(req)) ? { ...n, also: ['Bank'] } : n; }],
  ['*', new RegExp(`^/api/bank-lines/${UUID}(/.*)?$`), withRights((db, m) => companyOf(db, 'bank_statement_lines', m[1]!, ['Bank']), () => ['bank.reconcile'])],
  ['*', new RegExp(`^/api/bank-imports/${UUID}(/.*)?$`), withRights((db, m) => companyOf(db, 'bank_imports', m[1]!, ['Bank']), () => ['bank.reconcile'])],
  ['*', new RegExp(`^/api/bank-rules/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'bank_rules', m[1]!, ['Bank'])],
  // stock (inventory, or the restaurant's materials)
  // the counter's invoice needs Sales too, its supplier bill (and open purchase orders) Purchases
  // Retail is the shop counter (a till sale and today's counter sales); the warehouse desk (Inventory) and the restaurant make the same kind of sale
  ['POST', new RegExp(`^/api/companies/${UUID}/counter/sale$`), (_db, m) => ({ companyId: m[1]!, modules: ['Inventory', 'Restaurant', 'Retail'], also: ['Sales'] })],
  ['GET', new RegExp(`^/api/companies/${UUID}/counter/sales(/.*)?$`), (_db, m) => ({ companyId: m[1]!, modules: ['Inventory', 'Restaurant', 'Retail'], also: ['Sales'] })],
  ['*', new RegExp(`^/api/companies/${UUID}/counter/(receive|orders)$`), (_db, m) => ({ companyId: m[1]!, modules: ['Inventory', 'Restaurant'], also: ['Purchases'] })],
  ['*', new RegExp(`^/api/companies/${UUID}/gate-visits(/.*)?$`), c(['Inventory'])],
  ['*', new RegExp(`^/api/gate-visits/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'gate_visits', m[1]!, ['Inventory'])],
  // the till reads the item list (names, prices, what is on hand) and nothing else of the warehouse: notes and stock value stay with Inventory
  ['GET', new RegExp(`^/api/companies/${UUID}/items$`), c(['Inventory', 'Restaurant', 'Retail'])],
  ['*', new RegExp(`^/api/companies/${UUID}/(items|stock-notes|stock-value)(/.*)?$`), c(['Inventory', 'Restaurant'])],
  ['*', new RegExp(`^/api/companies/${UUID}/(items-priced|warehouses|warehouse-occupancy|stock-by-warehouse|stock-transfers|stock-counts|price-lists)(/.*)?$`), c(['Inventory'])],
  ['*', new RegExp(`^/api/warehouses/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'warehouses', m[1]!, ['Inventory'])],
  ['*', new RegExp(`^/api/stock-transfers/${UUID}(/.*)?$`), withRights((db, m) => companyOf(db, 'stock_transfers', m[1]!, ['Inventory']), (p) => (/\/post$/.test(p) ? ['stock.post'] : undefined))],
  ['*', new RegExp(`^/api/stock-counts/${UUID}(/.*)?$`), withRights((db, m) => companyOf(db, 'stock_counts', m[1]!, ['Inventory']), (p) => (/\/post$/.test(p) ? ['stock.post'] : undefined))],
  ['*', new RegExp(`^/api/price-lists/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'price_lists', m[1]!, ['Inventory'])],
  ['POST', new RegExp(`^/api/contacts/${UUID}/price-list$`), (db, m) => companyOf(db, 'contacts', m[1]!, ['Inventory'])],
  ['*', new RegExp(`^/api/items/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'items', m[1]!, ['Inventory', 'Restaurant'])],
  ['*', new RegExp(`^/api/stock-notes/${UUID}(/.*)?$`), withRights((db, m) => companyOf(db, 'stock_notes', m[1]!, ['Inventory', 'Restaurant']), (p) => (/\/(post|correct)$/.test(p) ? ['stock.post'] : undefined))],
  // restaurant
  ['*', new RegExp(`^/api/companies/${UUID}/(recipes|restaurant)(/.*)?$`), c(['Restaurant'])],
  ['*', new RegExp(`^/api/recipes/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'recipes', m[1]!, ['Restaurant'])],
  // Vacation requests: anyone with HRM view or an approval step lists them (the service checks which); the decision belongs to the person's step, which the database checks.
  ['GET', new RegExp(`^/api/companies/${UUID}/hr/vacation-requests$`), c([])],
  // HRM (salaries and personal details: HRM only)
  ['*', new RegExp(`^/api/companies/${UUID}/(hr|payroll)(/.*)?$`), c(['HRM'])],
  ['*', new RegExp(`^/api/employees/${UUID}/(hr|settlement|settlement-preview|salary-certificate\\.pdf|settlement-statement\\.pdf|link|link/revoke)$`), (db, m) => companyOf(db, 'contacts', m[1]!, ['HRM'])],
  ['POST', new RegExp(`^/api/leave/${UUID}/status$`), async (db, m, req) => {
    const n = await companyOf(db, 'leave_requests', m[1]!, ['HRM']);
    return n && { ...n, approve: body(req).status === 'approved' || body(req).status === 'rejected' };
  }],
  ['POST', new RegExp(`^/api/attendance-corrections/${UUID}/status$`), async (db, m, req) => {
    const n = await companyOf(db, 'hr_attendance_corrections', m[1]!, ['HRM']);
    return n && { ...n, approve: body(req).status === 'approved' || body(req).status === 'rejected' };
  }],
  ['GET', new RegExp(`^/api/companies/${UUID}/fx/(rate|rates)$`), c([])],   // rates are open to everyone in the company
  ['*', new RegExp(`^/api/companies/${UUID}/fx(/.*)?$`), c(['Ledger'])],
  ['*', new RegExp(`^/api/companies/${UUID}/year-end(/.*)?$`), c(['Journal'])],
  ['*', new RegExp(`^/api/companies/${UUID}/month-close$`), c(['Journal'])],
  // costs spread over months (0177): the list is month-end work in the Journal; releasing a month posts a journal entry
  ['*', new RegExp(`^/api/companies/${UUID}/financings(/.*)?$`), (_db, m, req): Need => ({ companyId: m[1]!, modules: ['Purchases'], rights: req.method === 'GET' ? undefined : ['financing.make'] })],
  ['*', new RegExp(`^/api/companies/${UUID}/prepaid(/.*)?$`), (_db, m, req): Need => ({ companyId: m[1]!, modules: ['Journal'], rights: req.method === 'POST' ? ['journal.post'] : undefined })],
  // Commissions on invoices are internal money: the same right as invoicing customers (a role limited to quotations is refused).
  ['GET', new RegExp(`^/api/companies/${UUID}/(commissions|commission-payees)$`), inv(['Sales'])],
  ['POST', new RegExp(`^/api/companies/${UUID}/commissions/catch-up$`), inv(['Sales'])],
  ['POST', new RegExp(`^/api/commissions/${UUID}/pay$`), async (db, m) => {
    const r = (await db.query('SELECT company_id FROM document_commissions WHERE id = $1', [m[1]])).rows[0];
    return r ? { companyId: r.company_id, modules: ['Sales'], invoicing: true } : null;
  }],
  ['POST', new RegExp(`^/api/month-closings/${UUID}/reopen$`), (db, m) => companyOf(db, 'month_closings', m[1]!, ['Journal'])],
  ['GET', new RegExp(`^/api/companies/${UUID}/emails$`), c(['Sales'])],
  ['*', new RegExp(`^/api/companies/${UUID}/online-payments$`), inv(['Sales'])],
  ['*', new RegExp(`^/api/companies/${UUID}/(recurring-invoices|reminders)(/.*)?$`), inv(['Sales'])],
  // a statement belongs to the module of the person it is about: customers to Sales, suppliers to Purchases
  ['*', new RegExp(`^/api/companies/${UUID}/statement(/.*)?$`), async (db, m, req) => {
    const id = String(query(req).contact ?? body(req).contactId ?? '');
    const r = /^[0-9a-f-]{36}$/.test(id) ? (await db.query('SELECT is_customer, is_supplier FROM contacts WHERE id = $1 AND company_id = $2', [id, m[1]!])).rows[0] : null;
    return { companyId: m[1]!, modules: r && !r.is_customer && r.is_supplier ? ['Purchases'] : ['Sales'] };
  }],
  ['*', new RegExp(`^/api/recurring-invoices/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'recurring_invoices', m[1]!, ['Sales'])],
  ['*', new RegExp(`^/api/companies/${UUID}/budgets$`), c(['Ledger', 'Reports'])],
  ['*', new RegExp(`^/api/budgets/${UUID}$`), (db, m) => companyOf(db, 'budgets', m[1]!, ['Ledger', 'Reports'])],
  ['POST', new RegExp(`^/api/companies/${UUID}/bulk/(issue|email)$`), (_db, m, req) => ({ companyId: m[1]!, modules: ['Sales', 'Purchases'], docIds: body(req).ids ?? body(req).documentIds, bulkIssue: m[2] === 'issue' })],
  ['POST', new RegExp(`^/api/companies/${UUID}/bulk/approve$`), async (_db, m) => ({ companyId: m[1]!, modules: ['Purchases', 'Expenses'], approve: true })],
  ['GET', new RegExp(`^/api/companies/${UUID}/export$`), (_db, m): Need => ({ companyId: m[1]!, modules: ['Ledger'], rights: ['data.export'] })],
  ['POST', new RegExp(`^/api/emails/${UUID}/retry$`), async (db, m) => companyOf(db, 'email_outbox', m[1]!, ['Sales'])],
  ['*', new RegExp(`^/api/fiscal-years/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'fiscal_years', m[1]!, ['Journal'])],
  ['*', new RegExp(`^/api/fx-revaluations/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'fx_revaluations', m[1]!, ['Ledger'])],
  ['*', new RegExp(`^/api/payroll/${UUID}(/.*)?$`), withRights((db, m) => companyOf(db, 'payroll_runs', m[1]!, ['HRM']), (p) => (/\/post$/.test(p) ? ['payroll.post'] : /\/pay$/.test(p) ? ['payroll.pay'] : undefined))],
  ['*', new RegExp(`^/api/payroll-lines/${UUID}$`), (db, m) => companyOf(db, 'payroll_lines', m[1]!, ['HRM'])],
  ['*', new RegExp(`^/api/hr-documents/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'employee_documents', m[1]!, ['HRM'])],
  // CRM (a quotation made from a deal also needs Sales)
  ['POST', new RegExp(`^/api/crm/deals/${UUID}/quotation$`), async (db, m) => { const n = await companyOf(db, 'crm_deals', m[1]!, ['CRM']); return n && { ...n, modules: ['CRM'], also: ['Sales'] }; }],
  ['*', new RegExp(`^/api/companies/${UUID}/crm(/.*)?$`), c(['CRM'])],
  ['*', new RegExp(`^/api/crm/leads/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'crm_leads', m[1]!, ['CRM'])],
  ['*', new RegExp(`^/api/crm/deals/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'crm_deals', m[1]!, ['CRM'])],
  ['*', new RegExp(`^/api/crm/activities/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'crm_activities', m[1]!, ['CRM'])],
  ['*', new RegExp(`^/api/crm/campaigns/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'crm_campaigns', m[1]!, ['CRM'])],
  // reading a PDF or picture into import rows: the same module as the kind being imported; the guided setup's accounts belong to the Ledger
  ['POST', new RegExp(`^/api/companies/${UUID}/import/extract$`), (_db, m, req) => ({ companyId: m[1]!,
    modules: ({ customers: ['Sales'], suppliers: ['Purchases'], items: ['Inventory', 'Restaurant'], accounts: ['Ledger'], opening: ['Journal'],
      'open-invoices': ['Sales'], 'open-bills': ['Purchases'], assets: ['Assets'], 'history-invoices': ['Sales'], 'history-bills': ['Purchases'], 'history-expenses': ['Purchases'], 'history-payments': ['Sales', 'Purchases'], 'history-journals': ['Journal'], 'history-bank': ['Bank'], 'reference-tb': ['Journal'] } as Record<string, string[]>)[String(body(req).kind)] ?? ['Ledger'] })],
  ['POST', new RegExp(`^/api/companies/${UUID}/setup/chart$`), c(['Ledger'])],
  // bulk import: each kind to its module (view to preview, view and enter to import)
  // The kind can carry a hyphen (open-invoices, open-bills), so the pattern must allow one: with [a-z]+ those two
  // matched no rule at all and fell through to the catch-all.
  ['POST', new RegExp(`^/api/companies/${UUID}/import/([a-z-]+)/(preview|run|health)$`), (_db, m) => ({ companyId: m[1]!,
    modules: IMPORT_MODULES[m[2]!] ?? ['Ledger'] })],
  // the import history (any module an import can feed) and taking one back (the module of its kind)
  ['GET', new RegExp(`^/api/companies/${UUID}/import-history$`), (_db, m): Need => ({ companyId: m[1]!, modules: [...new Set(Object.values(IMPORT_MODULES).flat())] })],
  ['POST', new RegExp(`^/api/import-runs/${UUID}/undo$`), async (db, m) => {
    const r = (await db.query('SELECT company_id, kind FROM import_runs WHERE id = $1', [m[1]])).rows[0];
    return r ? { companyId: r.company_id, modules: IMPORT_MODULES[r.kind as string] ?? ['Ledger'] } : null;
  }],
  // The audit log is read by the Administrator and the titles with Reports access, whatever modules the title has; the service decides.
  ['GET', new RegExp(`^/api/companies/${UUID}/audit-trail$`), c([])],
  // The ZATCA integration (Settings > ZATCA integration) is the company Administrator's, whatever modules the role has; the route itself checks the Administrator.
  // What an invoice screen asks (the mode) and each document's own e-invoice stay with Sales and Restaurant.
  ['*', new RegExp(`^/api/companies/${UUID}/(einvoicing(?!/mode$)(/.*)?|einvoices(/send-pending)?)$`), c([])],
  ['*', new RegExp(`^/api/einvoicing/devices/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'einvoice_devices', m[1]!, [])],
  // Oman e-invoicing (Fawtara): its setup, counts and test invoice are the company Administrator's, whatever modules the role has (the route itself checks the
  // Administrator); checking, sending and retrying an invoice stay with Sales and Restaurant, like a document's own e-invoice.
  ['*', new RegExp(`^/api/companies/${UUID}/oman(/settings|/test-invoice)?$`), c([])],
  ['*', new RegExp(`^/api/companies/${UUID}/oman/(invoices|check/[^/]+|send/[^/]+|send-pending|retry)$`), inv(['Sales', 'Restaurant'])],
  // HR rules (Oman): the Administrator's whatever modules the role has (the route checks the Administrator); the HR screens read them too.
  ['*', new RegExp(`^/api/companies/${UUID}/hr-rules$`), c([])],
  // e-invoicing on a document belongs to Sales
  ['*', new RegExp(`^/api/companies/${UUID}/(einvoicing|einvoices)(/.*)?$`), inv(['Sales', 'Restaurant'])],
  ['*', new RegExp(`^/api/einvoices/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'einvoices', m[1]!, ['Sales', 'Restaurant'])],
  // rooms (billing and checking out make a sales invoice, so they need Sales too)
  ['POST', new RegExp(`^/api/bookings/${UUID}/(bill|check-out|deposit/apply|advance)$`), async (db, m) => { const n = await companyOf(db, 'bookings', m[1]!, ['Rooms']); return n && { ...n, also: ['Sales'] }; }],
  ['*', new RegExp(`^/api/companies/${UUID}/(rooms|room-types|room-rates|room-settings|room-charges|bookings)(/.*)?$`), c(['Rooms'])],
  ['*', new RegExp(`^/api/room-charges/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'room_charge_lines', m[1]!, ['Rooms'])],
  ['POST', new RegExp(`^/api/booking-instalments/${UUID}/bill$`), async (db, m) => { const n = await companyOf(db, 'booking_instalments', m[1]!, ['Rooms']); return n && { ...n, also: ['Sales'] }; }],
  ['*', new RegExp(`^/api/room-types/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'room_types', m[1]!, ['Rooms'])],
  ['*', new RegExp(`^/api/room-rates/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'room_rates', m[1]!, ['Rooms'])],
  ['*', new RegExp(`^/api/rooms/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'rooms', m[1]!, ['Rooms'])],
  ['*', new RegExp(`^/api/bookings/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'bookings', m[1]!, ['Rooms'])],
  ['*', new RegExp(`^/api/booking-extras/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'booking_extras', m[1]!, ['Rooms'])],
  // ownership: shares, capital, drawings and dividends are sensitive, so they have a module of their own
  ['*', new RegExp(`^/api/companies/${UUID}/(ownership|owners)(/.*)?$`), c(['Ownership'])],
  ['*', new RegExp(`^/api/owners/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'owners', m[1]!, ['Ownership'])],
  ['*', new RegExp(`^/api/ownership-movements/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'owner_transactions', m[1]!, ['Ownership'])],
  // manpower rental (the pay on an assignment is HR data: it needs HRM access, not Manpower)
  ['*', new RegExp(`^/api/manpower-assignments/${UUID}/pay$`), (db, m) => companyOf(db, 'manpower_assignments', m[1]!, ['HRM'])],
  ['*', new RegExp(`^/api/companies/${UUID}/manpower/(reports/deductions|payment-file)$`), (_db, m) => ({ companyId: m[1]!, modules: ['Manpower'], also: ['HRM'] })],
  ['*', new RegExp(`^/api/companies/${UUID}/manpower/charges$`), (_db, m) => ({ companyId: m[1]!, modules: ['Manpower'], also: ['Sales'] })],
  ['POST', new RegExp(`^/api/manpower-charges/${UUID}/bill$`), async (db, m) => { const n = await companyOf(db, 'manpower_charges', m[1]!, ['Manpower']); return n && { ...n, also: ['Sales'] }; }],
  ['*', new RegExp(`^/api/manpower-charges/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'manpower_charges', m[1]!, ['Manpower'])],
  ['*', new RegExp(`^/api/companies/${UUID}/manpower/advance(s|-ledger)$`), (_db, m) => ({ companyId: m[1]!, modules: ['Manpower'], also: ['HRM'] })],
  ['POST', new RegExp(`^/api/manpower-advances/${UUID}/(approve|reject|pay)$`), async (db, m) => { const n = await companyOf(db, 'manpower_advances', m[1]!, ['Manpower']); return n && { ...n, also: ['HRM'], approve: true }; }],
  ['*', new RegExp(`^/api/manpower-advances/${UUID}(/.*)?$`), async (db, m) => { const n = await companyOf(db, 'manpower_advances', m[1]!, ['Manpower']); return n && { ...n, also: ['HRM'] }; }],
  ['*', new RegExp(`^/api/companies/${UUID}/manpower(/.*)?$`), c(['Manpower'])],
  ['*', new RegExp(`^/api/manpower-contracts/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'manpower_contracts', m[1]!, ['Manpower'])],
  ['*', new RegExp(`^/api/manpower-rates/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'manpower_rates', m[1]!, ['Manpower'])],
  ['POST', new RegExp(`^/api/manpower-timesheets/${UUID}/(customer|approve|lock|reopen)$`), async (db, m) => { const n = await companyOf(db, 'manpower_timesheets', m[1]!, ['Manpower']); return n && { ...n, approve: true }; }],
  ['*', new RegExp(`^/api/manpower-timesheets/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'manpower_timesheets', m[1]!, ['Manpower'])],
  ['*', new RegExp(`^/api/manpower-assignments/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'manpower_assignments', m[1]!, ['Manpower'])],
  // logistics (stands alone: only the Logistics module is asked for, never HRM, CRM, Assets or Inventory)
  // recording a vehicle cost posts an expense, so it needs the Expenses module too (and a role allowed to make expenses); reading the list needs Logistics only
  // Whoever works in Logistics records a vehicle cost (Operations too: it needs no Expenses access, and an Administrator limit on document types still applies) and sees
  // the total of each cost that was entered; where amounts are hidden, nothing else about the money is shown, and no combined figure is ever sent.
  ['POST', new RegExp(`^/api/companies/${UUID}/logistics/vehicle-costs$`), (_db, m) => ({ companyId: m[1]!, modules: ['Logistics'], docType: 'expense' })],
  ['GET', new RegExp(`^/api/companies/${UUID}/logistics/vehicle-costs$`), (_db, m) => ({ companyId: m[1]!, modules: ['Logistics'], keepKeys: ['totalAmount'] })],
  // billing a delivered job makes a sales invoice (so a role that can make invoices, with Sales); the trip profit is a figure (so Reports); linking a supplier's bill needs Purchases
  ['POST', new RegExp(`^/api/companies/${UUID}/logistics/invoice-jobs$`), (_db, m) => ({ companyId: m[1]!, modules: ['Logistics'], also: ['Sales'], docType: 'invoice' })],
  ['GET', new RegExp(`^/api/companies/${UUID}/logistics/trip-profit$`), (_db, m) => ({ companyId: m[1]!, modules: ['Logistics'], also: ['Reports'] })],
  ['GET', new RegExp(`^/api/companies/${UUID}/logistics/linkable-bills$`), (_db, m) => ({ companyId: m[1]!, modules: ['Logistics'], also: ['Purchases'] })],
  ['*', new RegExp(`^/api/logistics-jobs/${UUID}/bills(/.*)?$`), async (db, m) => { const n = await companyOf(db, 'logistics_jobs', m[1]!, ['Logistics']); return n && { ...n, also: ['Purchases'] }; }],
  // storage contracts hold rates and the months billed: they need Sales too (Operations has neither), and billing a month makes a sales invoice
  ['POST', new RegExp(`^/api/companies/${UUID}/logistics/storage/invoice$`), (_db, m) => ({ companyId: m[1]!, modules: ['Logistics'], also: ['Sales'], docType: 'invoice' })],
  ['*', new RegExp(`^/api/companies/${UUID}/logistics/storage(/.*)?$`), (_db, m) => ({ companyId: m[1]!, modules: ['Logistics'], also: ['Sales'] })],
  ['*', new RegExp(`^/api/companies/${UUID}/logistics(/.*)?$`), c(['Logistics'])],
  ['*', new RegExp(`^/api/logistics-jobs/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'logistics_jobs', m[1]!, ['Logistics'])],
  // production (needs Inventory to be switched on for the company, but a role asks only for Production: stock is read by the service, not by the menu)
  ['*', new RegExp(`^/api/companies/${UUID}/production(/.*)?$`), c(['Production'])],
  ['*', new RegExp(`^/api/boms/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'boms', m[1]!, ['Production'])],
  ['*', new RegExp(`^/api/production-orders/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'production_orders', m[1]!, ['Production'])],
  ['*', new RegExp(`^/api/manpower-charge-types/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'manpower_charge_types', m[1]!, ['Manpower'])],
  // rentals (billing makes a sales invoice, so it needs Sales too)
  ['POST', new RegExp(`^/api/rental-contracts/${UUID}/bill$`), async (db, m) => { const n = await companyOf(db, 'rental_contracts', m[1]!, ['Rentals']); return n && { ...n, also: ['Sales'] }; }],
  ['*', new RegExp(`^/api/companies/${UUID}/(rentals|rental-items|rental-contracts)(/.*)?$`), c(['Rentals'])],
  ['*', new RegExp(`^/api/rental-items/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'rental_items', m[1]!, ['Rentals'])],
  ['*', new RegExp(`^/api/rental-contracts/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'rental_contracts', m[1]!, ['Rentals'])],
  ['*', new RegExp(`^/api/rental-lines/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'rental_lines', m[1]!, ['Rentals'])],
  // assets and projects
  ['*', new RegExp(`^/api/companies/${UUID}/(assets|asset-summary|depreciation)(/.*)?$`), c(['Assets'])],
  ['*', new RegExp(`^/api/assets/${UUID}(/.*)?$`), (db, m) => companyOf(db, 'fixed_assets', m[1]!, ['Assets'])],
  ['*', new RegExp(`^/api/companies/${UUID}/projects$`), c(['Projects'])],
  ['*', new RegExp(`^/api/projects/${UUID}$`), (db, m) => companyOf(db, 'cost_centres', m[1]!, ['Projects'])],
];

/** True when a request is matched by a role rule (used by the audit test to list routes that no rule covers). */
export const hasRoleRule = (method: string, path: string): boolean => RULES.some(([m, re]) => (m === '*' || m === method) && re.test(path));

/** Which figures this person may see on a contact list: what customers owe (invoice side), what is owed to suppliers (purchase side), and the books (any figure).
 *  A person with no client role (the firm's own staff) sees all. */
export async function contactFigures(db: Db, companyId: string): Promise<{ customers: boolean; suppliers: boolean; employees: boolean }> {
  const r = (await db.query('SELECT permissions FROM app_client_role($1)', [companyId])).rows[0];
  if (!r) return { customers: true, suppliers: true, employees: true };
  const limits = ((await db.query('SELECT app_client_limits($1) AS l', [companyId])).rows[0]?.l ?? {}) as Limits;
  const has = (m: string) => rank[accessTo(r.permissions, m)] >= 1;
  const books = ['Ledger', 'Reports', 'Journal', 'Bank'].some(has);
  return { customers: books || (has('Sales') && mayInvoice(limits)), suppliers: books || has('Purchases'), employees: books || has('HRM') || has('Expenses') };
}

const rank: Record<AccessLevel, number> = { none: 0, view: 1, edit: 2 };

const masked = new WeakSet<FastifyRequest>();
const kept = new WeakMap<FastifyRequest, string[]>();   // money fields a route shows even when amounts are hidden (the entry's own amount, never a sum)

export function registerPermissionCheck(app: FastifyInstance, { as }: Ctx) {
  // The answer to a request marked above leaves the server with its money fields emptied.
  app.addHook('onSend', async (req, reply, payload) => {
    if (!masked.has(req) || typeof payload !== 'string' || reply.statusCode >= 400) return payload;
    if (!String(reply.getHeader('content-type') ?? '').includes('json')) return payload;
    try { return JSON.stringify(maskMoney(JSON.parse(payload), kept.get(req))); } catch { return payload; }
  });
  app.addHook('preHandler', async (req) => {
    const path = routePath(req);
    const rule = RULES.find(([method, re]) => (method === '*' || method === req.method) && re.test(path));
    if (!rule) return;
    if (!req.userId) return;   // signed out: the route answers "please sign in"
    await as(req, async (db) => {
      const need = await rule[2](db, path.match(rule[1])!, req);
      if (!need || (!need.modules.length && !need.maskUnless)) return;
      const r = (await db.query('SELECT permissions, can_approve FROM app_client_role($1)', [need.companyId])).rows[0];
      if (!r) return;   // no client role: full access for the person's role (the database still applies it)
      const wanted = req.method === 'GET' ? 'view' : 'edit';
      const limits = ((await db.query('SELECT app_client_limits($1) AS l', [need.companyId])).rows[0]?.l ?? {}) as Limits;
      // The gate-pass title reaches the gate pass routes and nothing else that a rule covers.
      if (limits.gateOnly && !/\/gate-visits(\/|$)/.test(path)) throw new HttpError(403, 'Your role does not allow this.', 'err.roleNoAccess');
      const level = (m: string): number => (m === 'Sales' && need.salesAsInvoicing && !mayInvoice(limits) ? 0 : rank[accessTo(r.permissions, m)]);
      if (need.maskUnless && !need.maskUnless.some((m) => level(m) >= 1)) masked.add(req);
      if (!need.modules.length) return;
      const best = Math.max(...need.modules.map(level));
      if (best < rank[wanted]) throw new HttpError(403, 'Your role does not allow this.', 'err.roleNoAccess');
      // Some actions touch a second module too (a deal's quotation is a Sales document): both are needed.
      if (need.also?.some((m) => rank[accessTo(r.permissions, m)] < rank[wanted])) throw new HttpError(403, 'Your role does not allow this.', 'err.roleNoAccess');
      if (need.approve && !r.can_approve) throw new HttpError(403, 'Your role does not allow approving claims.', 'err.roleNoApprove');
      // Finer limits the Administrator set on the role (client_roles.limits).
      const denied = () => new HttpError(403, 'Your role does not allow this.', 'err.roleNoAccess');
      if (need.docType !== undefined || need.modules.some((m) => m === 'Sales' || m === 'Purchases' || m === 'Expenses')) {
        if (need.docType !== undefined ? !mayUseDocType(limits, need.docType) : false) throw denied();
        if (need.docType === undefined && limits.docTypes && /\/documents$/.test(path)) throw denied();   // a list with no type named
      }
      if ((need.invoicing || need.also?.includes('Sales')) && !mayInvoice(limits)) throw denied();
      // Named rights the Administrator took away from this title (books/rights.ts). Module access above stays the ceiling.
      if (need.rights?.some((k) => !rightAllowed(limits, k))) throw new HttpError(403, 'Your title is not allowed to do this. Ask your administrator.', 'err.roleNoRight');
      if (need.docIds !== undefined) {
        const ids = Array.isArray(need.docIds) ? need.docIds.filter((x): x is string => typeof x === 'string' && /^[0-9a-f-]{36}$/i.test(x)) : [];
        if ((limits.docTypes || limits.rights) && ids.length) {
          const types = (await db.query('SELECT DISTINCT type::text AS t FROM documents WHERE id = ANY ($1::uuid[])', [ids])).rows as { t: string }[];
          if (limits.docTypes && types.some((x) => !mayUseDocType(limits, x.t))) throw denied();
          if (need.bulkIssue && types.some((x) => { const k = docRight(x.t, 'issue'); return k !== null && !rightAllowed(limits, k); })) throw new HttpError(403, 'Your title is not allowed to do this. Ask your administrator.', 'err.roleNoRight');
        }
      }
      const report = path.match(/\/reports\/([a-z0-9-]+)/)?.[1];
      if (report && !mayOpenReport(limits, report)) throw denied();
      // Amounts hidden for this role in the module(s) it reached this data through: the answer is sent with its money fields emptied.
      const reached = need.modules.filter((m) => rank[accessTo(r.permissions, m)] >= rank[wanted]);
      if (amountsHidden(limits, reached)) { masked.add(req); if (need.keepKeys) kept.set(req, need.keepKeys); }
    }).catch((e) => {
      if (e instanceof HttpError && (e.key === 'err.roleNoAccess' || e.key === 'err.roleNoApprove' || e.key === 'err.roleNoRight')) throw e;
      // Signed-out requests and bad ids are answered by the route itself.
    });
  });
}
