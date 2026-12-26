// Oman e-invoicing: amounts in Omani rial at three decimals (1 baisa = 0.001 OMR), as exact bigint baisa. No floats.
// PINT OM (section 4.3.1): line amounts to three decimals, document-level amounts to two. This file is pure and does not
// touch the ledger, which still stores two decimals; the adapter works from the three-decimal figures it is given.
export type Baisa = bigint;

const DEC = /^(-)?(\d+)(?:\.(\d{1,3}))?$/;
export function toBaisa(v: string): Baisa {
  const m = DEC.exec(String(v).trim());
  if (!m) throw new Error(`Not an amount with at most 3 decimals: "${v}"`);
  const b = BigInt(m[2]!) * 1000n + BigInt((m[3] ?? '').padEnd(3, '0') || '0');
  return m[1] ? -b : b;
}
/** Three decimals ("12.500") or, for document-level amounts, two ("12.50"; only valid when the value is a whole number of fils-of-ten). */
export function fromBaisa(b: Baisa, decimals: 2 | 3 = 3): string {
  const neg = b < 0n; const a = neg ? -b : b;
  const s = `${a / 1000n}.${String(a % 1000n).padStart(3, '0')}`;
  return `${neg ? '-' : ''}${decimals === 3 ? s : s.slice(0, -1)}`;
}
/** Divide and round half away from zero. */
export function divRound(n: bigint, d: bigint): bigint {
  if (d <= 0n) throw new Error('Divisor must be positive');
  const neg = n < 0n; const a = neg ? -n : n;
  const q = (a * 2n + d) / (2n * d);
  return neg ? -q : q;
}
/** To two decimals (a multiple of 10 baisa), half away from zero. */
export const round2 = (b: Baisa): Baisa => divRound(b, 10n) * 10n;

const RATE = /^(\d+)(?:\.(\d{1,2}))?$/;
/** A percentage in hundredths of a percent: "5" and "5.00" are both 500. */
export function rateHundredths(rate: string): bigint {
  const m = RATE.exec(String(rate).trim());
  if (!m) throw new Error(`Not a rate: "${rate}"`);
  return BigInt(m[1]!) * 100n + BigInt((m[2] ?? '').padEnd(2, '0') || '0');
}
/** VAT on a net amount at a rate, to three decimals (BTOM-016): round3(net x rate / 100). */
export const vatOn = (net: Baisa, rate: string): Baisa => divRound(net * rateHundredths(rate), 10000n);
/** Net quantity x unit price to three decimals. Quantity and price may have any number of decimals in PINT (no limit on either). */
export function lineNet(quantity: string, unitPrice: string, discount: Baisa = 0n): Baisa {
  const q = decimalParts(quantity), p = decimalParts(unitPrice);
  const gross = divRound(q.int * p.int * 1000n, 10n ** BigInt(q.scale + p.scale));
  return gross - discount;
}
function decimalParts(v: string): { int: bigint; scale: number } {
  const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(String(v).trim());
  if (!m) throw new Error(`Not a number: "${v}"`);
  const frac = m[3] ?? '';
  const i = BigInt(m[2]! + frac);
  return { int: m[1] ? -i : i, scale: frac.length };
}
