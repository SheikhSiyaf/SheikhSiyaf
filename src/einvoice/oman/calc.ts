// Oman e-invoicing: the amounts of an invoice, worked out from its lines the way PINT OM section 4 sets them out.
//   line      net (three decimals) = quantity x price - discount; VAT = round3(net x rate); total = net + VAT        (BTOM-016, BTOM-017)
//   category  taxable (two decimals) = round2(sum of the line nets); VAT = round2(taxable x rate)                   (IBT-116, IBT-117)
//   document  net = sum of the category taxable amounts; VAT = sum of the category VAT; gross = net + VAT            (IBT-109, 110, 112)
import { divRound, lineNet, rateHundredths, round2, vatOn, type Baisa } from './baisa.js';
import type { OmanInvoiceData, OmanVatCategory } from './types.js';

export interface LineCalc { net: Baisa; vat: Baisa; total: Baisa }
export interface CategoryCalc { category: OmanVatCategory; rate: string; taxable: Baisa; vat: Baisa; lines: number }
export interface OmanTotals {
  lines: LineCalc[];
  categories: CategoryCalc[];
  /** IBT-106, the sum of the line nets, kept at three decimals. */ lineNetSum: Baisa;
  /** IBT-109 */ netTotal: Baisa; /** IBT-110 */ vatTotal: Baisa; /** IBT-112 */ grossTotal: Baisa;
  /** IBT-113, two decimals */ prepaid: Baisa; /** IBT-115 */ payable: Baisa;
}
/** The rate written the same way whatever the input: "5", "5.0" and "5.00" are one rate (no second VAT breakdown for them). */
export const normRate = (r: string): string => { const h = rateHundredths(r); return `${h / 100n}.${String(h % 100n).padStart(2, '0')}`; };

export function calculate(d: Pick<OmanInvoiceData, 'lines' | 'prepaid'>): OmanTotals {
  const lines: LineCalc[] = d.lines.map((l) => {
    const net = lineNet(l.quantity, l.unitPrice, l.discount ?? 0n);
    const vat = l.vatCategory === 'S' ? vatOn(net, l.vatRate) : 0n;
    return { net, vat, total: net + vat };
  });
  const groups = new Map<string, { category: OmanVatCategory; rate: string; net: Baisa; lines: number }>();
  d.lines.forEach((l, i) => {
    const rate = l.vatCategory === 'S' ? normRate(l.vatRate) : '0.00';
    const k = `${l.vatCategory}|${rate}`;
    const g = groups.get(k) ?? { category: l.vatCategory, rate, net: 0n, lines: 0 };
    g.net += lines[i]!.net; g.lines += 1; groups.set(k, g);
  });
  const categories: CategoryCalc[] = [...groups.values()].map((g) => {
    const taxable = round2(g.net);
    const vat = g.category === 'S' ? divRound(taxable * rateHundredths(g.rate), 100000n) * 10n : 0n;
    return { category: g.category, rate: g.rate, taxable, vat, lines: g.lines };
  });
  const lineNetSum = lines.reduce((t, l) => t + l.net, 0n);
  const netTotal = categories.reduce((t, c) => t + c.taxable, 0n);
  const vatTotal = categories.reduce((t, c) => t + c.vat, 0n);
  const grossTotal = netTotal + vatTotal;
  const prepaid = d.prepaid ?? 0n;
  return { lines, categories, lineNetSum, netTotal, vatTotal, grossTotal, prepaid, payable: grossTotal - prepaid };
}

/** An amount in another currency, in OMR at the given rate (up to seven decimals), to two decimals. */
export function toOmr(amount: Baisa, rate: string): Baisa {
  const m = /^(\d+)(?:\.(\d{1,7}))?$/.exec(rate.trim());
  if (!m) throw new Error(`Not an exchange rate: "${rate}"`);
  const frac = m[2] ?? '';
  const scaled = BigInt(m[1]! + frac);
  return divRound(amount * scaled, 10n ** BigInt(frac.length + 1)) * 10n; // baisa x rate -> 2 decimals (a multiple of 10 baisa)
}
