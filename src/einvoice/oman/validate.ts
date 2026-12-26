// Oman e-invoicing: our own checks of an invoice before it is sent, written from the OpenPeppol "PINT Oman" specification (v1.1.3,
// sections 1.5, 1.6, 3 and 4). It is NOT the Tax Authority's official Schematron, which I could not obtain, so a provider's own
// validation stays the final word; these catch the common mistakes early and say what to change (rule names follow the page).
import { calculate, normRate } from './calc.js';
import { isUuidV4or5, isUuidV5 } from './uuid.js';
import { FORBIDDEN_PAIRS, SUBTYPES, transactionBitmap, parseTransactionBitmap, type OmanInvoiceData, type Subtype } from './types.js';

export interface Finding { rule: string; severity: 'error' | 'warning'; where: string; message: string; fix: string }

/** Subtypes the builder writes correctly today. The rest need data this adapter does not carry yet (agent party, customs, export evidence). */
export const SUPPORTED_SUBTYPES: Subtype[] = ['summary', 'continuousSupply', 'deemedSupply', 'eCommerce', 'prepayment'];
const DATE = /^\d{4}-\d{2}-\d{2}$/, TIME = /^\d{2}:\d{2}:\d{2}$/;

export function checkOmanInvoice(d: OmanInvoiceData): Finding[] {
  const f: Finding[] = [];
  const err = (rule: string, where: string, message: string, fix: string) => f.push({ rule, severity: 'error', where, message, fix });
  const warn = (rule: string, where: string, message: string, fix: string) => f.push({ rule, severity: 'warning', where, message, fix });

  // header
  if (!d.number?.trim()) err('IBR-001', 'number', 'The invoice has no number.', 'Give the invoice a number before sending.');
  if (!isUuidV5(d.uuid ?? '')) err('IBR-002-OM', 'uuid', 'The invoice UUID is not a version 5 (name-based) UUID.', 'Generate it from the document with invoiceUuid(); never use a random one.');
  if (!DATE.test(d.issueDate ?? '')) err('IBR-003', 'issueDate', 'The issue date is not written YYYY-MM-DD.', 'Use the date format 2026-12-31.');
  if (!TIME.test(d.issueTime ?? '')) err('IBR-004', 'issueTime', 'The issue time is not written HH:mm:ss.', 'Use the time format 14:05:09.');
  if (d.seller.uuid && !isUuidV4or5(d.seller.uuid)) err('IBR-173-OM', 'seller.uuid', 'The seller UUID is not a version 4 or 5 UUID.', 'Make one with newSellerUuid() once and store it for the company.');
  if (!d.seller.uuid) warn('BTOM-004', 'seller.uuid', 'The company has no seller UUID yet.', 'Create the seller UUID in the company\'s Oman settings.');
  if (!d.seller.vatNumber) err('IBR-005', 'seller.vatNumber', 'The seller has no VAT registration number.', 'Enter the company\'s VAT number in its Oman settings.');
  if (d.seller.country !== 'OM') warn('IBR-006', 'seller.country', 'The seller\'s country is not Oman.', 'Check the company\'s address country.');

  // transaction type
  const bitmap = transactionBitmap(d.transaction);
  const parsed = parseTransactionBitmap(bitmap);
  if (!parsed) err('BTOM-001', 'transaction', 'The transaction type is not a valid 20-character bitmap.', 'Choose either a full or a simplified invoice.');
  const subs = d.transaction.subtypes ?? [];
  for (const s of subs) if (!SUPPORTED_SUBTYPES.includes(s)) err('BTOM-001', 'transaction', `The "${s}" transaction type is not supported by this adapter yet.`, 'Send this kind of invoice through your provider\'s own tools for now, or ask us to add it.');
  for (const [a, b] of FORBIDDEN_PAIRS) if (subs.includes(a) && subs.includes(b)) err('BTOM-001', 'transaction', `${a} and ${b} cannot be combined.`, `Remove ${a} or ${b}.`);
  for (const s of subs) if (!(SUBTYPES as readonly string[]).includes(s)) err('BTOM-001', 'transaction', `Unknown transaction type "${s}".`, 'Use one of the types in the specification.');

  // currency
  const foreign = d.currency !== 'OMR';
  if (foreign && !d.exchangeRate) err('IBR-CUR-1', 'exchangeRate', 'The invoice is not in OMR but has no exchange rate.', 'Enter the rate to OMR (up to 7 decimals).');
  if (foreign && d.exchangeRate && !/^\d+(\.\d{1,7})?$/.test(d.exchangeRate)) err('IBR-CUR-2', 'exchangeRate', 'The exchange rate has more than 7 decimals or is not a number.', 'Round the rate to 7 decimals.');
  if (!foreign && d.exchangeRate) err('IBR-CUR-3', 'exchangeRate', 'An OMR invoice must not carry an exchange rate.', 'Remove the exchange rate.');

  // parties
  if (!d.buyer && d.transaction.kind === 'full') err('IBR-007', 'buyer', 'The invoice has no customer.', 'Choose the customer, or issue a simplified invoice.');
  else if (d.buyer && d.transaction.kind === 'full' && !d.buyer.vatNumber && !d.buyer.crNumber) err('IBR-008', 'buyer', 'A full tax invoice needs the customer\'s VAT number or commercial registration number.', 'Add the customer\'s VAT number, or issue a simplified invoice.');

  // lines
  if (d.lines.length === 0) err('IBR-009', 'lines', 'The invoice has no lines.', 'Add at least one line.');
  d.lines.forEach((l, i) => {
    const w = `lines[${i}]`;
    if (!l.description?.trim()) err('IBR-010', w, `Line ${l.no} has no description.`, 'Describe the goods or service.');
    if (!/^\d+(\.\d+)?$/.test(l.quantity) || Number(l.quantity) <= 0) err('IBR-011', w, `Line ${l.no}: the quantity must be more than 0.`, 'Enter a positive quantity.');
    if (!/^\d+(\.\d+)?$/.test(l.unitPrice)) err('IBR-012', w, `Line ${l.no}: the price must be a number of 0 or more.`, 'Enter a price of 0 or more; use a credit note to reverse a sale.');
    if (!l.unit?.trim()) err('IBR-013', w, `Line ${l.no} has no unit of measure.`, 'Use the UN/ECE code, for example C62 for pieces or KGM for kilograms.');
    if (l.vatCategory === 'S' && normRate(l.vatRate || '0') !== '5.00') err('IBR-VAT-S', w, `Line ${l.no}: standard-rated VAT must be exactly 5%.`, 'Set the rate to 5, or choose zero-rated, exempt or outside scope.');
    if (l.vatCategory !== 'S' && Number(l.vatRate || 0) !== 0) err('IBR-VAT-0', w, `Line ${l.no}: this VAT category has no VAT.`, 'Set the rate to 0.');
  });
  let t;
  try { t = calculate(d); } catch (e) { err('IBR-CALC', 'lines', `The amounts cannot be worked out: ${(e as Error).message}`, 'Check the quantities and prices.'); return f; }
  t.lines.forEach((l, i) => { if (l.net < 0n) err('IBR-AMT-1', `lines[${i}]`, `Line ${d.lines[i]!.no}: the discount is larger than the line.`, 'Reduce the discount to the line amount or less.'); });
  if ((d.prepaid ?? 0n) % 10n !== 0n) err('IBR-AMT-2', 'prepaid', 'The amount already paid has more than 2 decimals.', 'Round it to 2 decimals.');
  if (t.payable < 0n) err('IBR-AMT-3', 'prepaid', 'The amount already paid is more than the invoice.', 'Lower the prepaid amount, or issue a credit note.');
  for (const c of t.categories) if (c.category !== 'S' && c.vat !== 0n) err('IBR-VAT-4', 'vat', `Category ${c.category} must have 0 VAT.`, 'Set the VAT to 0.');

  // conditional data by transaction type
  if (subs.includes('summary')) {
    if (!d.period) err('IBR-SUM-1', 'period', 'A summary invoice needs the invoice period.', 'Enter the start and end date.');
    else if (d.period.start.slice(0, 7) !== d.period.end.slice(0, 7)) err('IBR-SUM-2', 'period', 'A summary invoice period must stay within one calendar month.', 'Split it into one invoice per month.');
  }
  if (subs.includes('continuousSupply') && !d.period) err('IBR-CS-1', 'period', 'A continuous-supply invoice needs the invoice period.', 'Enter the start and end date.');
  if (subs.includes('prepayment') && (!(d.prepaid && d.prepaid > 0n) || !d.original)) err('IBR-PRE-1', 'prepaid', 'A prepayment invoice needs the prepaid amount and the reference invoice.', 'Enter the prepaid amount and name the advance invoice.');
  if (d.type === 'credit_note') {
    if (!d.original) err('IBR-CN-1', 'original', 'A credit note must name the invoice it corrects.', 'Choose the original invoice (number, date and UUID).');
    else if (!d.original.uuid) err('IBR-CN-2', 'original.uuid', 'The original invoice has no UUID.', 'Use the invoice\'s UUID; for an invoice issued before e-invoicing began, use the all-zero reference UUID.');
  }
  // zero/exempt/outside-scope reasons
  for (const c of t.categories) if (c.category !== 'S' && !d.exemptionReasons?.[c.category]) warn('IBR-VAT-R', 'vat', `No reason is given for the ${c.category} (zero-rated, exempt or outside-scope) lines.`, 'State why no VAT is charged.');
  return f;
}
export const hasErrors = (f: Finding[]): boolean => f.some((x) => x.severity === 'error');
