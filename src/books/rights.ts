// Roles, step R1: named RIGHTS inside a job title, on top of none / view / edit per module and the finer limits (client_roles.limits, 0136).
// A right is one action: prepare or issue a quotation or an invoice, create or edit a customer, record a payment, post or reverse a journal.
// They are stored as a DENY list in limits.rights ({ "invoice.issue": false }), so a title that has none denied behaves exactly as it did before this step.
// The module access stays the ceiling: a right can only take an action away from a title that has Edit on the module, it never gives one.
// Shared by the API (which refuses the action) and the web app (which hides the button and shows the summary).
import { mayUseDocType, type Limits } from './roleLimits.js';

export const RIGHT_GROUPS = ['Sales', 'Purchases', 'Expenses', 'Bank', 'Inventory', 'HR', 'Journal', 'Reports'] as const;
export type RightGroup = (typeof RIGHT_GROUPS)[number];

export interface RightDef {
  key: string;
  group: RightGroup;
  /** The module(s) of which the title needs Edit (any one of them) for the right to mean anything. */
  modules: readonly string[];
  /** The document types of which the title must be allowed at least one (the document-type limit); none = the right is not about documents. */
  docTypes?: readonly string[];
}

export const RIGHTS: readonly RightDef[] = [
  { key: 'quotation.make', group: 'Sales', modules: ['Sales'], docTypes: ['quotation'] },
  { key: 'quotation.issue', group: 'Sales', modules: ['Sales'], docTypes: ['quotation'] },
  { key: 'invoice.make', group: 'Sales', modules: ['Sales'], docTypes: ['invoice'] },
  { key: 'invoice.issue', group: 'Sales', modules: ['Sales'], docTypes: ['invoice'] },
  { key: 'note.make', group: 'Sales', modules: ['Sales'], docTypes: ['credit_note', 'debit_note'] },
  { key: 'note.issue', group: 'Sales', modules: ['Sales'], docTypes: ['credit_note', 'debit_note'] },
  { key: 'customer.create', group: 'Sales', modules: ['Sales', 'Restaurant'] },
  { key: 'customer.edit', group: 'Sales', modules: ['Sales', 'Restaurant'] },
  { key: 'payment.receive', group: 'Sales', modules: ['Sales'], docTypes: ['invoice'] },
  { key: 'discount.give', group: 'Sales', modules: ['Sales'], docTypes: ['quotation', 'invoice'] },
  { key: 'payment.void', group: 'Sales', modules: ['Sales', 'Purchases', 'Expenses'] },
  { key: 'writeoff.make', group: 'Sales', modules: ['Sales'], docTypes: ['invoice'] },
  { key: 'purchase.make', group: 'Purchases', modules: ['Purchases'], docTypes: ['bill', 'supplier_credit', 'purchase_order'] },
  { key: 'purchase.issue', group: 'Purchases', modules: ['Purchases'], docTypes: ['bill', 'supplier_credit', 'purchase_order'] },
  { key: 'supplier.create', group: 'Purchases', modules: ['Purchases', 'Expenses'] },
  { key: 'supplier.edit', group: 'Purchases', modules: ['Purchases', 'Expenses'] },
  { key: 'payment.make', group: 'Purchases', modules: ['Purchases', 'Expenses'] },
  { key: 'financing.make', group: 'Purchases', modules: ['Purchases'] },
  { key: 'expense.record', group: 'Expenses', modules: ['Expenses'], docTypes: ['expense'] },
  { key: 'bank.reconcile', group: 'Bank', modules: ['Bank'] },
  { key: 'stock.post', group: 'Inventory', modules: ['Inventory', 'Restaurant'] },
  { key: 'payroll.post', group: 'HR', modules: ['HRM'] },
  { key: 'payroll.pay', group: 'HR', modules: ['HRM'] },
  { key: 'journal.post', group: 'Journal', modules: ['Journal'] },
  { key: 'journal.reverse', group: 'Journal', modules: ['Journal'] },
  { key: 'data.export', group: 'Reports', modules: ['Ledger'] },
];
export const RIGHT_KEYS: readonly string[] = RIGHTS.map((r) => r.key);
export const isRight = (k: string): boolean => RIGHT_KEYS.includes(k);

/** Whether the title may do an action as far as the DENY list goes (anything not denied is allowed). */
export const rightAllowed = (l: Limits | null | undefined, key: string): boolean => l?.rights?.[key] !== false;

/** Keeps only known rights that are denied, so a bad request can never store junk. */
export function cleanRights(raw: unknown): Record<string, false> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, false> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (v === false && isRight(k)) out[k] = false;
  return Object.keys(out).length ? out : undefined;
}

/** The right needed to ISSUE or to PREPARE a document of a type; null = the type is covered by its module alone (claims). */
export function docRight(type: string | undefined, step: 'make' | 'issue'): string | null {
  switch (type) {
    case 'quotation': return `quotation.${step}`;
    case 'invoice': return `invoice.${step}`;
    case 'credit_note': case 'debit_note': return `note.${step}`;
    case 'bill': case 'supplier_credit': case 'purchase_order': return `purchase.${step}`;
    case 'expense': return 'expense.record';   // an expense is recorded as paid: there is no separate prepare step
    default: return null;
  }
}

/** What a title can do, worked out from its module access and limits, the same way the server decides. `why` says what stops a right when it is not available. */
export interface RightState { key: string; available: boolean; denied: boolean; allowed: boolean; why: 'module' | 'docType' | null }
export function rightStates(permissions: Record<string, string> | null | undefined, limits: Limits | null | undefined): RightState[] {
  const level = (m: string) => (permissions ? permissions[m] : 'edit');
  return RIGHTS.map((d) => {
    const hasModule = d.modules.some((m) => level(m) === 'edit');
    const typeOk = !d.docTypes || d.docTypes.some((t) => mayUseDocType(limits, t));
    const denied = !rightAllowed(limits, d.key);
    const available = hasModule && typeOk;
    return { key: d.key, available, denied, allowed: available && !denied, why: !hasModule ? 'module' : !typeOk ? 'docType' : null };
  });
}

/** Things worth a second look when the title is saved. The screen shows them; none blocks saving. */
export function rightWarnings(permissions: Record<string, string>, limits: Limits | null | undefined, canApprove: boolean): string[] {
  const out: string[] = [];
  const states = rightStates(permissions, limits);
  const can = (k: string) => states.find((s) => s.key === k)!.allowed;
  const edits = (m: string) => permissions[m] === 'edit';
  if (canApprove && !['Purchases', 'Expenses', 'Sales'].some((m) => permissions[m] === 'edit' || permissions[m] === 'view')) out.push('approveNothing');
  if ((can('invoice.issue') || can('quotation.issue') || can('note.issue')) && limits?.hideAmounts?.includes('Sales')) out.push('issueHiddenAmounts');
  if ((can('purchase.issue') || can('payment.make')) && limits?.hideAmounts?.includes('Purchases')) out.push('purchaseHiddenAmounts');
  for (const g of RIGHT_GROUPS) {
    const defs = RIGHTS.filter((r) => r.group === g && r.modules.some(edits));
    if (defs.length && defs.every((r) => states.find((s) => s.key === r.key)!.denied)) out.push(`allDenied.${g}`);
  }
  return out;
}
