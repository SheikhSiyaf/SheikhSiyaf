// Oman e-invoicing (Fawtara, PINT OM): the invoice data the adapter works from, and the 20-character transaction type (BTOM-001).
import type { Baisa } from './baisa.js';

export type OmanVatCategory = 'S' | 'Z' | 'E' | 'O';
export type OmanDocType = 'invoice' | 'credit_note';

export interface OmanParty {
  name: string; vatNumber?: string | null; crNumber?: string | null;
  /** Peppol participant id (scheme and value), for the endpoint of a registered party. */
  peppolId?: { scheme: string; value: string } | null;
  /** The seller's own UUID (BTOM-004), version 4 or 5. */
  uuid?: string | null;
  street?: string | null; city?: string | null; postalCode?: string | null; country: string; email?: string | null;
}
export interface OmanLine {
  no: number; description: string;
  quantity: string; /** UN/ECE Recommendation 20 unit code. */ unit: string;
  unitPrice: string; /** The whole discount taken off this line, three decimals. */ discount?: Baisa;
  vatCategory: OmanVatCategory; /** Percent; 5 for category S, 0 otherwise. */ vatRate: string;
}
/** The transaction subtypes, in the order of the bitmap's positions 3 to 15. Positions 1 and 2 (full / simplified) are 'kind'. */
export const SUBTYPES = ['selfBilled', 'thirdParty', 'summary', 'continuousSupply', 'export', 'deemedSupply', 'importReverseCharge',
  'profitMargin', 'profitMarginSelfInvoice', 'eCommerce', 'importOfGoods', 'specialZone', 'prepayment'] as const;
export type Subtype = typeof SUBTYPES[number];
export interface TransactionType { kind: 'full' | 'simplified'; subtypes?: Subtype[] }

export interface OmanInvoiceData {
  number: string; uuid: string; type: OmanDocType;
  issueDate: string; issueTime: string; dueDate?: string | null;
  /** The invoice period, required for summary and continuous-supply invoices. */
  period?: { start: string; end: string } | null;
  currency: string; /** Units of OMR per one unit of the invoice currency; only when the currency is not OMR. */ exchangeRate?: string | null;
  seller: OmanParty; buyer: OmanParty | null;
  lines: OmanLine[];
  transaction: TransactionType;
  /** UN/ECE 4461: 10 cash, 30 credit transfer, 42 bank account, 48 card, 1 not defined. */ paymentMeans: string;
  /** A credit note names the invoice it corrects. */
  original?: { number: string; issueDate: string; uuid: string } | null;
  reason?: string | null;
  /** The amount already paid (IBT-113), three decimals. */ prepaid?: Baisa;
  exemptionReasons?: Partial<Record<'Z' | 'E' | 'O', { code?: string; text: string }>>;
  note?: string | null;
}

/** The 20-character bitmap (BTOM-001): position 1 full invoice, 2 simplified, 3 to 15 the subtypes, 16 to 20 reserved (0). */
export function transactionBitmap(t: TransactionType): string {
  const bits = new Array<string>(20).fill('0');
  bits[t.kind === 'full' ? 0 : 1] = '1';
  for (const s of t.subtypes ?? []) bits[2 + SUBTYPES.indexOf(s)] = '1';
  return bits.join('');
}
export function parseTransactionBitmap(b: string): TransactionType | null {
  if (!/^[01]{20}$/.test(b) || !b.includes('1')) return null;
  if ((b[0] === '1') === (b[1] === '1')) return null; // exactly one of full / simplified
  const subtypes = SUBTYPES.filter((_, i) => b[2 + i] === '1');
  return { kind: b[0] === '1' ? 'full' : 'simplified', subtypes };
}
/** The combinations the specification does not allow (section 1.6.2). */
export const FORBIDDEN_PAIRS: [Subtype, Subtype][] = [
  ['selfBilled', 'thirdParty'], ['selfBilled', 'export'], ['summary', 'continuousSupply'], ['export', 'importReverseCharge'], ['importOfGoods', 'eCommerce'],
];
