// The invoice data layout shared by every country's e-invoicing adapter (CLAUDE.md: same layout for all
// countries; each country's e-invoicing is a separate adapter). Amounts are decimal strings with 2 places.

export type VatCode = 'standard' | 'zero' | 'exempt' | 'out_of_scope';
export interface EParty {
  name: string; nameAr?: string | null;
  vatNumber?: string | null; crNumber?: string | null;
  street?: string | null; building?: string | null; district?: string | null; city?: string | null; postalCode?: string | null; country: string;
  email?: string | null;
}
export interface ELine { no: number; description: string; /** Arabic description and unit of measure: printed on the PDF only, never in the XML (0128). */ descriptionAr?: string; unit?: string; quantity: string; unitPrice: string; net: string; vat: string; vatCode: VatCode; vatRate: string;
  /** The whole discount taken off this line (its own plus its share of the document discount), written as an allowance; absent or 0 when there is none. */
  discount?: string }
export interface EInvoiceData {
  number: string;
  uuid: string;
  type: 'invoice' | 'credit_note' | 'debit_note';
  issueDate: string;
  /** Local time of issue, HH:mm:ss. */
  issueTime: string;
  /** When the goods or services were supplied (the issue date when not known). */
  supplyDate: string;
  /** The end of the supply period, when the supply lasted a period (the start is supplyDate). Printed on the PDF; not in the XML yet. */
  supplyEnd?: string | null;
  dueDate?: string | null;
  currency: string;
  /** ZATCA: VAT is always accounted for in SAR (BR-KSA-EN16931-02). When the invoice itself is written in another
   *  currency, the VAT total in SAR has to be given as well (EN16931 BT-111). Empty for an invoice already in the
   *  accounting currency, where the two are the same number. */
  vatTotalInTaxCurrency?: string | null;
  seller: EParty;
  buyer: EParty | null;
  lines: ELine[];
  netTotal: string; vatTotal: string; grossTotal: string;
  /** Credit and debit notes: the invoice they correct, and why. */
  original?: { number: string; issueDate: string } | null;
  reason?: string | null;
  /** UN/ECE 4461: 10 cash, 30 credit transfer, 42 bank account, 48 card, 1 not defined. */
  paymentMeans: string;
  /** An advance-payment invoice (ZATCA type 386). */
  advance?: boolean;
  /** Advances deducted on this final invoice (ZATCA KSA-26 to KSA-34): each advance invoice's number, date and time,
   *  and the net and VAT taken off. Their sum is the prepaid amount (BT-113). */
  prepayments?: { number: string; issueDate: string; issueTime: string; net: string; vat: string; vatCode: VatCode; vatRate: string }[];
  /** Why a line has no VAT (ZATCA exemption reason codes VATEX-SA-...). */
  exemption: Record<Exclude<VatCode, 'standard'>, { code: string; text: string }>;
}

/** Adds decimal strings with 2 places exactly (no floating point). */
export function addMoney(...v: string[]): string {
  return fromCents(v.reduce((t, x) => t + toCents(x), 0n));
}
export function toCents(v: string): bigint {
  const m = /^(-)?(\d+)(?:\.(\d{1,2}))?$/.exec(v.trim());
  if (!m) throw new Error(`Not an amount: ${v}`);
  const c = BigInt(m[2]!) * 100n + BigInt((m[3] ?? '').padEnd(2, '0') || '0');
  return m[1] ? -c : c;
}
export function fromCents(c: bigint): string {
  const neg = c < 0n; const a = neg ? -c : c;
  return `${neg ? '-' : ''}${a / 100n}.${String(a % 100n).padStart(2, '0')}`;
}
