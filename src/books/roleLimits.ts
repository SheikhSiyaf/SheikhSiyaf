// Finer limits on a client role (client_roles.limits, 0136), on top of none / view / edit per module. The Administrator sets them; the server
// applies them to every answer so what a person may not see is never sent to their browser. Shared by the API and the web app.
import { ROLE_MODULES } from './modules.js';
import { cleanRights } from './rights.js';

export interface Limits {
  /** Modules in which prices, costs, totals and balances are hidden from the person. */
  hideAmounts?: string[];
  /** The only document types the person may see and make; absent = every type their modules cover. */
  docTypes?: string[];
  /** Report pages they may not open although they have the Reports module (the page's key, e.g. "trial-balance"). */
  hideReports?: string[];
  /** The ONLY report pages they may open (an allow-list, R3). Absent = every report except the ones in hideReports; present = a report that is not ticked stays closed, new reports included. */
  onlyReports?: string[];
  /** Calendar deadline kinds they do not see, on top of the ones their modules already hide. */
  hideDeadlines?: string[];
  /** Named actions taken away from the title (a deny list: { "invoice.issue": false }). Anything not listed is allowed as before. See rights.ts. */
  rights?: Record<string, false>;
  /** The gate-pass title (Security): the person reaches the gate pass page only and nothing else in Inventory or elsewhere. */
  gateOnly?: boolean;
}

/** Every report page (the keys of the Reports menu). A test checks this list against the menu, so a new report cannot be added without being listed here. */
export const REPORT_PAGES = ['owner-summary', 'profit-and-loss', 'balance-sheet', 'cash-flow', 'cash-forecast', 'budgets', 'trial-balance', 'cost-centres', 'expenses-by-category', 'expenses-by-payee',
  'aged-receivables', 'aged-payables', 'customer-statements', 'supplier-statements', 'manpower-reports', 'vat-summary', 'vat-return', 'tax-summary'] as const;
export const DOC_TYPES = ['quotation', 'invoice', 'credit_note', 'debit_note', 'bill', 'supplier_credit', 'purchase_order', 'expense', 'claim'] as const;
export const HIDEABLE_DEADLINES = ['vat_return', 'social_insurance', 'zakat', 'cr_renewal', 'document_expiry', 'fleet_expiry'] as const;
/** The module(s) a deadline belongs to: a role needs View on one of them to see it. Custom entries belong to their creator. */
export const DEADLINE_MODULES: Record<string, string[]> = {
  vat_return: ['Reports', 'Ledger', 'Journal'],
  zakat: ['Reports', 'Ledger', 'Journal'],
  cr_renewal: ['Reports', 'Ledger', 'Journal'],
  social_insurance: ['HRM'],
  document_expiry: ['HRM'],
  fleet_expiry: ['Logistics'],
};

const list = (v: unknown, ok: (s: string) => boolean, max: number): string[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  const out = [...new Set(v.filter((x): x is string => typeof x === 'string' && ok(x)))].slice(0, max);
  return out.length ? out : undefined;
};

/** Keeps only known values, so a bad request can never store junk. */
export function cleanLimits(raw: unknown): Limits {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const out: Limits = {};
  const hideAmounts = list(r.hideAmounts, (s) => (ROLE_MODULES as readonly string[]).includes(s), 30);
  const docTypes = list(r.docTypes, (s) => (DOC_TYPES as readonly string[]).includes(s), 20);
  const hideReports = list(r.hideReports, (s) => /^[a-z0-9-]{1,40}$/.test(s), 60);
  const onlyReportsRaw = Array.isArray(r.onlyReports);
  const onlyReports = list(r.onlyReports, (s) => /^[a-z0-9-]{1,40}$/.test(s), 60);
  const hideDeadlines = list(r.hideDeadlines, (s) => (HIDEABLE_DEADLINES as readonly string[]).includes(s), 10);
  if (hideAmounts) out.hideAmounts = hideAmounts;
  if (docTypes) out.docTypes = docTypes;
  if (hideReports) out.hideReports = hideReports;
  // An allow-list that is empty on purpose ("no report at all") is kept as [], so it is never mistaken for "no limit".
  if (onlyReports) out.onlyReports = onlyReports; else if (onlyReportsRaw) out.onlyReports = [];
  if (hideDeadlines) out.hideDeadlines = hideDeadlines;
  const rights = cleanRights(r.rights);
  if (rights) out.rights = rights;
  if (r.gateOnly === true) out.gateOnly = true;
  return out;
}

/** Document types the role may use; null = no limit. */
export const allowedDocTypes = (l: Limits | null | undefined): string[] | null => (l?.docTypes?.length ? l.docTypes : null);
export const mayUseDocType = (l: Limits | null | undefined, type: string | undefined): boolean => {
  const a = allowedDocTypes(l);
  return !a || (type !== undefined && a.includes(type));
};
/** Whether the role may invoice customers (issue invoices, take payments on them, bill rooms and rentals). */
export const mayInvoice = (l: Limits | null | undefined): boolean => mayUseDocType(l, 'invoice');

/** Amounts are hidden when every module through which the person reaches this data is one with hidden amounts. */
export function amountsHidden(l: Limits | null | undefined, reachedThrough: string[]): boolean {
  const h = l?.hideAmounts;
  return Boolean(h?.length && reachedThrough.length && reachedThrough.every((m) => h.includes(m)));
}

/** A field that holds money, a price or a rate (camelCase, snake_case or plain). Quantities, dates and statuses are not matched. */
const MONEY_KEY = /(^|[_-])(price|prices|cost|costs|total|totals|amount|amounts|balance|balances|gross|net|vat|tax|salary|salaries|wage|wages|discount|subtotal|margin|profit|revenue|payable|receivable|paid|debit|credit|value|worth|deposit|rent|rate|fee|fees|charge|charges|allowance|allowances|deduction|deductions|basic|threshold|owed|outstanding)($|[_-])/i;
const camelToSnake = (k: string) => k.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
export const isMoneyKey = (k: string): boolean => MONEY_KEY.test(camelToSnake(k));

/** Replaces every money field in a JSON answer with null (the screens show a dash for it). Quantities and everything else stay. `keep` names fields that stay visible (a route's own entry, never a sum). */
export function maskMoney<T>(v: T, keep?: readonly string[]): T {
  if (Array.isArray(v)) return v.map((x) => maskMoney(x, keep)) as unknown as T;
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = isMoneyKey(k) && !keep?.includes(k) ? null : maskMoney(x, keep);
    return out as T;
  }
  return v;
}

/** Pages ("Module/page", as the menu names them) a role's limits take away, sent with the company so the menu never shows them. */
const DOC_PAGES: [type: string, module: string, page: string][] = [
  ['quotation', 'Sales', 'quotations'], ['invoice', 'Sales', 'invoices'], ['credit_note', 'Sales', 'credit-notes'], ['debit_note', 'Sales', 'debit-notes'],
  ['purchase_order', 'Purchases', 'purchase-orders'], ['bill', 'Purchases', 'bills'], ['supplier_credit', 'Purchases', 'supplier-credits'],
  ['expense', 'Expenses', 'expenses'], ['claim', 'Expenses', 'claims'],
];
const INVOICING_PAGES = ['recurring-invoices', 'payments-received', 'commissions', 'online-payments'];
/** Every Inventory page except the gate pass: the gate-pass title sees none of them. */
const INVENTORY_PAGES = ['items', 'grn', 'gdn', 'stock-transfers', 'stock-counts', 'stock-value', 'warehouse-desk', 'warehouses', 'price-lists'];
export function pagesHiddenBy(l: Limits | null | undefined): string[] {
  if (!l) return [];
  const out: string[] = [];
  if (l.gateOnly) for (const p of INVENTORY_PAGES) out.push(`Inventory/${p}`);
  if (l.docTypes?.length) {
    for (const [type, mod, page] of DOC_PAGES) if (!l.docTypes.includes(type)) out.push(`${mod}/${page}`);
    if (!mayInvoice(l)) for (const p of INVOICING_PAGES) out.push(`Sales/${p}`);
  }
  for (const r of l.hideReports ?? []) out.push(`Reports/${r}`);
  if (l.onlyReports) for (const r of REPORT_PAGES) if (!l.onlyReports.includes(r)) out.push(`Reports/${r}`);
  return out;
}

/** Whether the title may open a report: closed when it is hidden by name, or when an allow-list exists and the report is not on it. */
export const mayOpenReport = (l: Limits | null | undefined, key: string): boolean => !l?.hideReports?.includes(key) && (!l?.onlyReports || l.onlyReports.includes(key));
