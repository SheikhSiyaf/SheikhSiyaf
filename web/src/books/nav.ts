import { OPTIONAL_MODULES, accessTo } from '../../../src/books/modules.ts';
// The client workspace menu: each module and its sub-pages, in order.
// `built: false` pages show what comes next in the build order (CLAUDE.md).
/** `menu: false` pages are not in the sidebar; they stay reachable (More links, search, addresses). `needs` is a role module the page also requires. */
/** `cap` is the small heading above a run of pages in the sidebar menu (the first page of each run carries it). */
/** `quiet` pages are reachable by address and from links inside the software but are listed nowhere (not in the sidebar, the More links or search). */
export interface SubPage { key: string; built: boolean; menu: boolean; needs?: string; cap?: string; quiet?: boolean }
export interface Module { key: string; subs: SubPage[] }

const DEMO = import.meta.env.VITE_DEMO === '1';
const s = (key: string, built = true, needs?: string): SubPage => ({ key, built, menu: true, needs });
const h = (key: string, built = true): SubPage => ({ key, built, menu: false });
const q = (key: string): SubPage => ({ key, built: true, menu: false, quiet: true });
const own = (key: string): SubPage => s(key, true, 'OwnerReports');
const cap = (c: string, p: SubPage): SubPage => ({ ...p, cap: c });

export const NAV: Module[] = [
  { key: 'Home', subs: [] },
  { key: 'Portal', subs: [s('overview'), s('requests'), s('documents'), s('monthly-reports')] },
  { key: 'Calendar', subs: [s('upcoming'), h('calendar-settings')] },
  { key: 'Approvals', subs: [s('waiting'), s('approval-history'), h('approval-rules')] },
  { key: 'Sales', subs: [s('overview'), s('customers'), s('quotations'), s('invoices'), q('recurring-invoices'), q('commissions'), ...(DEMO ? [] : [q('write-offs')]), s('credit-notes'), s('debit-notes'), s('payments-received'), q('online-payments')] },
  { key: 'Purchases', subs: [s('overview'), s('suppliers'), s('purchase-orders'), s('bills'), s('supplier-credits'), s('payments-made'), ...(DEMO ? [] : [s('financing')])] },
  { key: 'Expenses', subs: [s('overview'), s('expenses'), ...(DEMO ? [] : [s('petty-cash')]), h('recurring'), h('categories'), s('claims'), h('approvals')] },
  { key: 'Bank', subs: [s('accounts'), s('import'), s('reconcile'), h('review'), h('rules')] },
  // Warehouses, transfers, counts and price lists need the live database; the browser demo keeps the simple stock pages.
  { key: 'Inventory', subs: [s('items'), h('warehouse-desk'), s('grn'), s('gdn'), ...(DEMO ? [] : [s('gate-pass'), s('stock-transfers'), s('stock-counts'), h('warehouses'), h('price-lists')]), s('stock-value')] },
  // Retail is the shop counter; the warehouse behind it (items, goods received and delivered, transfers, counts, stock value) is Inventory.
  { key: 'Retail', subs: [s('till'), s('counter-sales')] },
  { key: 'Restaurant', subs: [s('food-sales'), s('menu'), s('materials'), h('pos-import'), h('stock-desk'), h('materials-in'), h('wastage'), s('material-value')] },
  { key: 'Assets', subs: [s('register'), s('depreciation')] },
  { key: 'Rooms', subs: [s('front-desk'), s('room-calendar'), s('bookings'), s('room-contracts'), h('room-setup')] },
  { key: 'Rentals', subs: [s('rental-board'), s('rental-contracts'), h('equipment')] },
  // The demo shows the whole module; the live software shows what is built so far (the rest is added step by step).
  { key: 'Manpower', subs: DEMO
    ? [s('mp-overview'), cap('mp-setup', s('mp-contracts')), s('mp-assignments'), cap('mp-month', s('mp-timesheets')), s('mp-monthend'),
      cap('mp-money', s('mp-advances')), s('mp-charges'), h('mp-approvals'), h('mp-reminders'), h('mp-rules'), q('mp-outputs'), q('mp-reports')]
    : [cap('mp-setup', s('mp-contracts')), s('mp-assignments'), cap('mp-month', s('mp-timesheets')), s('mp-monthend'), cap('mp-money', s('mp-advances')), s('mp-charges'),
      h('mp-approvals'), h('mp-reminders'), h('mp-rules'), q('mp-outputs'), q('mp-reports')] },
  { key: 'Logistics', subs: [s('lg-jobs'), s('lg-invoice', true, 'Sales'), s('lg-storage', true, 'Sales'), s('lg-fleet'), s('lg-places'), s('lg-rates'), s('lg-costs'), s('lg-profit', true, 'Reports')] },
  { key: 'Production', subs: [s('pr-orders'), s('pr-formulas'), s('pr-lots'), s('pr-waste'), s('pr-plan'), s('pr-calendar'), s('pr-summary')] },
  { key: 'Projects', subs: [s('projects'), s('project-report')] },
  { key: 'HRM', subs: [s('overview'), s('employees'), s('attendance'), s('leave'), s('payroll'), h('loans'), h('end-of-service'), h('hr-documents'), ...(DEMO ? [] : [s('joiners'), h('staff-costs'), h('saudization')])] },
  { key: 'CRM', subs: [s('pipeline'), s('leads'), h('activities'), h('campaigns')] },
  { key: 'Journal', subs: [s('entries'), q('new'), q('reverse-many'), s('close-month'), h('periods'), h('year-end')] },
  { key: 'Ledger', subs: [s('chart-of-accounts'), h('cost-centres-setup'), s('general-ledger'), h('cost-centre-ledger'), s('customer-ledger'), s('supplier-ledger'), h('employee-ledger'), h('currencies'), h('fx-revaluation'), s('import-data'), DEMO ? h('go-live') : s('go-live')] },
  { key: 'Ownership', subs: [s('owners'), s('owner-movements'), s('equity-statement')] },
  { key: 'Reports', subs: [own('owner-summary'), own('profit-and-loss'), own('balance-sheet'), own('cash-flow'), h('cash-forecast'), h('budgets'), s('trial-balance'), h('cost-centres'), h('expenses-by-category'),
    h('expenses-by-payee'), s('aged-receivables'), s('aged-payables'), h('customer-statements'), h('supplier-statements'), { ...h('manpower-reports'), needs: 'Manpower' }, h('vat-summary'), s('vat-return'), h('tax-summary')] },
  { key: 'Review', subs: [s('overview'), s('checks'), s('queries'), s('checklist'), s('sign-off')] },
  { key: 'Settings', subs: [s('company-settings'), s('audit-log'), s('zatca-integration'), q('zatca-monitor'), h('email-log')] },
];

/** Menu sections: what you do today, money in and out, operations, people, and the books. */
export const GROUPS: [string, string[]][] = [
  ['today', ['Home', 'Portal', 'Calendar', 'Approvals']],
  ['money', ['Sales', 'Purchases', 'Expenses', 'Bank']],
  ['operations', ['Inventory', 'Retail', 'Restaurant', 'Rooms', 'Assets', 'Rentals', 'Manpower', 'Logistics', 'Production', 'Projects']],
  ['people', ['HRM', 'CRM']],
  ['books', ['Journal', 'Ledger', 'Ownership', 'Reports', 'Review', 'Settings']],
];
export const groupOf = (key: string) => GROUPS.find(([, ks]) => ks.includes(key))?.[0] ?? 'books';
/** The pages of a module this job title may open (pages that need a module the title lacks are left out). */
/** `hidden` lists pages ("Module/page") the server leaves out for this company: unfinished features, a migration that is finished. */
export const subsFor = (m: Module, permissions?: Record<string, string> | null, hidden: readonly string[] = []) =>
  m.subs.filter((x) => (!x.needs || accessTo(permissions, x.needs) !== 'none') && !hidden.includes(`${m.key}/${x.key}`));
/** The pages shown in the sidebar, and the rest (shown as "More" links inside the module). */
export const menuSubs = (m: Module, permissions?: Record<string, string> | null, hidden: readonly string[] = []) => subsFor(m, permissions, hidden).filter((x) => x.menu);
export const moreSubs = (m: Module, permissions?: Record<string, string> | null, hidden: readonly string[] = []) => subsFor(m, permissions, hidden).filter((x) => !x.menu && !x.quiet);
export const moduleOf = (key: string) => NAV.find((m) => m.key === key) ?? NAV[0]!;
/** The menu for one client: core modules always, optional ones only when turned on for that client.
 *  Review, Portal and Calendar are open to everyone on the client (they are not part of client roles). */
export const navFor = (modules: string[] | undefined, permissions?: Record<string, string> | null, hide: string[] = []) =>
  NAV.filter((m) => (!(OPTIONAL_MODULES as readonly string[]).includes(m.key) || (modules ?? []).includes(m.key)) && accessTo(permissions, m.key) !== 'none' && !hide.includes(m.key));
/** Modules not shown for this customer: a company that keeps its own books has no accounting firm to talk to in the portal. */
export const hiddenFor = (tenantKind?: string | null) => (tenantKind === 'company' ? ['Portal', 'Review'] : []);
export const isModuleBuilt = (m: Module) => m.subs.length === 0 || m.subs.some((x) => x.built);

/** Document type behind each list page. */
export const DOC_PAGES: Record<string, 'quotation' | 'invoice' | 'credit_note' | 'debit_note' | 'bill' | 'supplier_credit' | 'expense' | 'claim' | 'purchase_order'> = {
  quotations: 'quotation', invoices: 'invoice', 'credit-notes': 'credit_note', 'debit-notes': 'debit_note', 'purchase-orders': 'purchase_order', bills: 'bill', 'supplier-credits': 'supplier_credit', expenses: 'expense', claims: 'claim',
};
export const pageForType = (t: string) => Object.entries(DOC_PAGES).find(([, v]) => v === t)?.[0] ?? 'invoices';
export const moduleForType = (t: string) => (t === 'expense' || t === 'claim' ? 'Expenses' : ['bill', 'supplier_credit', 'purchase_order'].includes(t) ? 'Purchases' : 'Sales');
