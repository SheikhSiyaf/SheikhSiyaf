// Shared types and small pieces for the Sales and Purchases screens.
import type { CompanyBooks } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { navigate } from '../router.ts';

export type DocType = 'quotation' | 'invoice' | 'credit_note' | 'debit_note' | 'bill' | 'supplier_credit' | 'expense' | 'claim' | 'purchase_order';
export type Side = 'sales' | 'purchases';
export type Direction = 'received' | 'made';

export interface Contact {
  id: string; isCustomer: boolean; isSupplier: boolean; name: string; nameAr: string | null; vatNumber: string | null; crNumber: string | null;
  email: string | null; phone: string | null; address: string | null; city: string | null; country: string | null; currency?: string | null;
  buildingNumber?: string | null; district?: string | null; postalCode?: string | null;
  paymentTermsDays: number | null; status: string; balanceDue?: string | null; overdue?: string | null; isEmployee?: boolean;
  salesmanId?: string | null; salesmanName?: string | null; salesmanNameAr?: string | null;
}
export interface DocRow {
  id: string; type: DocType; status: string; state: string; number: string | null; einvoiceFlag?: 'not_cleared' | 'rejected' | null; contactId: string; contactName: string; contactNameAr: string | null;
  issueDate: string; supplyDate?: string | null; supplyFrom?: string | null; supplyTo?: string | null; dueDate: string | null; reference: string | null; notes: string | null; originalId: string | null; journalEntryId: string | null;
  netTotal: string; vatTotal: string; grossTotal: string; amountDue: string;
  salesmanName?: string | null;
  discountPct?: string | null; discountAmount?: string | null;
  /** Written in another currency (0058): the code, the rate, and the totals as written. The totals above are always
   *  in the company's own currency, which is what the ledger and every report hold. */
  currency?: string | null; fxRate?: string | null; fxNetTotal?: string | null; fxVatTotal?: string | null;
  fxGrossTotal?: string | null; fxAmountDue?: string | null;
  payee?: string | null; paidFromAccountId?: string | null; paidFromName?: string | null; paidFromNameAr?: string | null; recurringId?: string | null; voidedAt?: string | null;
}
export interface DocLine {
  id: string; lineNo: number; description: string; descriptionAr?: string | null; unit?: string | null; quantity: string; unitPrice: string; accountId: string; accountCode: string; accountName: string;
  accountNameAr: string | null; costCentreId: string | null; costCentre: string | null; costCentreAr: string | null; vatCode: string; vatRate: string; net: string; vat: string;
  /** The price and amounts as written, when the document is in another currency (0058). */
  fxUnitPrice?: string | null; fxNet?: string | null; fxVat?: string | null;
  /** Discounts (0125): the line's own (a percentage when one was typed, and its amount) and its share of the document discount. */
  discountPct?: string | null; discountAmount?: string | null; docDiscount?: string | null;
  /** Spread over months (0177): how many, and the first month (the first of it). */
  spreadMonths?: string | null; spreadFrom?: string | null;
}
export interface DocDetail extends DocRow {
  /** Edited records (0184): the document this one replaces, and the one that replaced it. */
  replaces?: { id: string; number: string | null } | null; replacedBy?: { id: string; number: string | null } | null;
  /** Edited in place (0186): what this record said before each edit, read-only. */
  versions?: { versionNo: number; number: string; editedAt: string; editedBy: string | null; issueDate: string; payee: string | null; reference: string | null; netTotal: string; vatTotal: string; grossTotal: string; lines: { description: string; quantity: string; unitPrice: string; net: string; vat: string }[] }[];
  lines: DocLine[];
  /** Brought in as an opening balance (posted to 3000, no sales and no VAT): it can be posted as a sale or purchase (0197). */
  isOpening?: boolean;
  /** The time of issue on the company's clock (HH:MM:SS); null on a draft. ZATCA stamps it beside the date. */
  issuedTime?: string | null;
  /** An advance-payment invoice (ZATCA 386), and the advances deducted on a final invoice (0046). */
  dateRules?: { issueDateBySystem: boolean; today: string; late?: { late: boolean; supplyMonthEnd: string | null; days: number } };
  isAdvance?: boolean; advances?: { advanceId: string; number: string; issueDate: string; total: string }[];
  /** Advance receipts applied to this invoice (0164): plain advances of a company that issues no VAT advance invoice. */
  advanceReceipts?: { paymentId: string; number: string; date: string; total: string }[];
  payments: { id: string; number: string; date: string; amount: string; fxAmount?: string | null; currency?: string | null; method: string; voidedAt: string | null }[];
  related: { id: string; type: DocType; status: string; number: string | null; issueDate: string; grossTotal: string }[];
  /** The goods note made with it at the warehouse counter. */
  counter?: { id: string; type: 'grn' | 'gdn'; number: string } | null;
  contact: Contact | null;
  seller: { name: string; nameAr: string | null; vatNumber: string | null; crNumber: string; address: string; city: string; country: string; currency: string };
}
export interface PaymentRow {
  id: string; direction: Direction; number: string; contactId: string; contactName: string; date: string; amount: string; accountId: string;
  accountName: string; accountNameAr: string | null; method: string; reference: string | null; voidedAt: string | null; unallocated: string;
  /** Made in another currency (0058): amount above is always what reached the bank, in the company's currency. */
  currency?: string | null; fxRate?: string | null; fxAmount?: string | null; isRefund?: boolean;
  /** What the bank charged on this payment (0163), booked as an expense with it. */
  bankCharge?: string; bankChargeAccountId?: string | null;
  /** Money received before any invoice (0164), and how much of it has been applied to invoices. */
  isAdvance?: boolean; advanceApplied?: string;
}

export const sideOf = (t: DocType): Side => (t === 'quotation' || t === 'invoice' || t === 'credit_note' || t === 'debit_note' ? 'sales' : 'purchases');
export const moduleOfSide = (s: Side) => (s === 'sales' ? 'Sales' : 'Purchases');

/** Navigates inside a client's books: /c/<company>/<module>/<sub>/<item>/<extra> */
export function useGo(companyId: string) {
  // An empty slot before a later one becomes "-" so positions stay fixed (…/invoices/-/overdue = list, filtered).
  return (module: string, sub?: string, item?: string, extra?: string, extra2?: string) => {
    const parts = [module, sub, item, extra, extra2];
    let last = parts.length - 1;
    while (last >= 0 && (parts[last] === undefined || parts[last] === '')) last--;
    navigate(`/c/${companyId}/${parts.slice(0, last + 1).map((x) => (x === undefined || x === '' ? '-' : x)).join('/')}`);
  };
}

const STATE_CLASS: Record<string, string> = {
  draft: '', sent: '', accepted: 'good', declined: 'bad', invoiced: 'good', issued: 'good',
  paid: 'good', partly_paid: 'warn', unpaid: 'warn', overdue: 'bad', credit: 'good', voided: 'bad', recorded: 'good',
  submitted: 'warn', approved: 'good', rejected: 'bad', reimbursed: 'good',
};

export function StateBadge({ state }: { state: string }) {
  const { t } = useI18n();
  return <span className={`badge ${STATE_CLASS[state] ?? ''}`}>{t(`state.${state}` as Key)}</span>;
}

export const bankAccounts = (b: CompanyBooks) => b.accounts.filter((a) => a.isBank);
export const lineAccounts = (b: CompanyBooks, side: Side) =>
  b.accounts.filter((a) => (side === 'sales' ? a.type === 'income'
    // Purchases: expenses, fixed assets, and 2050 for goods already received on a GRN. Stock (1300) only moves through GRNs and GDNs.
    : (a.type === 'expense' || a.code === '2050' || (a.type === 'asset' && !a.isBank && !['1100', '1200', '1300', '1590'].includes(a.code)))));
