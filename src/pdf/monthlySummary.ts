// The monthly summary: one PDF per month with the results, the activity, VAT, cash and the position at month end, English and Arabic on one page.
// A pure function of its input; src/books/documentPdf.ts (monthlySummaryPdf) gathers the figures from the books.
import { PdfDoc } from './engine.js';
import { banner, factsGrid, figureBoxes, footer, header, shade, topStrip, GREY, type Pair } from './design.js';
import { money, clean } from './taxDocument.js';
import { withTaxName } from './taxName.js';
import { toCents } from '../einvoice/invoiceData.js';

export const ML = {
  title: ['Monthly Summary', 'الملخص الشهري'] as Pair,
  period: ['Month', 'الشهر'] as Pair, currency: ['Currency', 'العملة'] as Pair, printed: ['Printed on', 'تاريخ الطباعة'] as Pair,
  revenue: ['Sales', 'المبيعات'] as Pair, netProfit: ['Net profit', 'صافي الربح'] as Pair, cash: ['Cash and bank', 'النقد والبنوك'] as Pair, vatDue: ['VAT owed at month end', 'الضريبة المستحقة في نهاية الشهر'] as Pair,
  results: ['Results of the month', 'نتائج الشهر'] as Pair, item: ['Item', 'البند'] as Pair, thisMonth: ['This month', 'هذا الشهر'] as Pair, lastMonth: ['Last month', 'الشهر الماضي'] as Pair, change: ['Change', 'التغير'] as Pair,
  sales: ['Sales', 'المبيعات'] as Pair, cost: ['Cost of sales', 'تكلفة المبيعات'] as Pair, gross: ['Gross profit', 'مجمل الربح'] as Pair, opex: ['Operating expenses', 'المصروفات التشغيلية'] as Pair,
  other: ['Other income', 'إيرادات أخرى'] as Pair, net: ['Net profit', 'صافي الربح'] as Pair,
  activity: ['Documents issued in the month', 'المستندات الصادرة خلال الشهر'] as Pair, kind: ['Document', 'المستند'] as Pair, count: ['Count', 'العدد'] as Pair, netAmt: ['Before VAT', 'قبل الضريبة'] as Pair, vatAmt: ['VAT', 'الضريبة'] as Pair,
  invoices: ['Sales invoices', 'فواتير المبيعات'] as Pair, credits: ['Credit notes', 'إشعارات دائنة'] as Pair, bills: ['Supplier bills', 'فواتير الموردين'] as Pair, supplierCredits: ['Supplier credits', 'إشعارات دائنة من الموردين'] as Pair,
  expenses: ['Expenses and claims', 'المصروفات والمطالبات'] as Pair,
  vat: ['VAT for the month', 'ضريبة الشهر'] as Pair, outVat: ['VAT on sales', 'ضريبة المبيعات'] as Pair, inVat: ['VAT on purchases', 'ضريبة المشتريات'] as Pair, netVat: ['VAT payable for the month', 'صافي الضريبة المستحقة عن الشهر'] as Pair,
  cashTitle: ['Cash movement', 'حركة النقد'] as Pair, opening: ['Opening balance', 'الرصيد الافتتاحي'] as Pair, operating: ['Operating', 'التشغيلية'] as Pair, investing: ['Investing', 'الاستثمارية'] as Pair,
  financing: ['Financing', 'التمويلية'] as Pair, closing: ['Closing balance', 'الرصيد الختامي'] as Pair,
  position: ['Position at month end', 'المركز المالي في نهاية الشهر'] as Pair, receivables: ['Receivables', 'الذمم المدينة'] as Pair, overdue: ['of which overdue', 'منها متأخرة'] as Pair,
  payables: ['Payables', 'الذمم الدائنة'] as Pair, inventory: ['Inventory', 'المخزون'] as Pair,
  topExp: ['Largest expenses this year', 'أكبر المصروفات هذا العام'] as Pair, topCust: ['Largest customers this year', 'أكبر العملاء هذا العام'] as Pair, amount: ['Amount', 'المبلغ'] as Pair, name: ['Name', 'الاسم'] as Pair,
  madeWith: ['Created with Nusuh Books', 'أُنشئ بواسطة نصوح بوكس'] as Pair, from: ['From the books at the time of printing. Amounts are in the company currency.', 'من الدفاتر وقت الطباعة. المبالغ بعملة الشركة.'] as Pair,
};

interface Amounts { revenue: string; costOfSales: string; grossProfit: string; indirect: string; otherIncome: string; netProfit: string }
export interface MonthlySummaryInput {
  taxName?: string; sellerName: string; sellerNameAr: string | null; vatNumber: string | null; accent: string;
  logo: { bytes: Uint8Array; kind: 'png' | 'jpg' } | null; showMadeWith: boolean;
  currency: string; month: string; monthLabel: [string, string]; from: string; to: string; printedOn: string;
  results: Amounts; last: Amounts;
  activity: { invoices: Act; credits: Act; bills: Act; supplierCredits: Act; expenses: Act };
  vat: { output: string; input: string; net: string };
  cash: { opening: string; operating: string; investing: string; financing: string; closing: string };
  position: { cash: string; receivables: string; overdue: string; payables: string; inventory: string; vatDue: string };
  topExpenses: { name: string; nameAr: string | null; amount: string }[];
  topCustomers: { name: string; nameAr: string | null; amount: string }[];
}
export interface Act { count: number; net: string; vat: string }

/** The change from last month as a percentage of last month, one decimal; empty when last month was nothing. */
export function changeText(now: string, before: string): string {
  const a = toCents(now), b = toCents(before);
  if (b === 0n) return a === 0n ? '' : '—';
  const tenths = ((a - b) * 1000n) / (b < 0n ? -b : b);
  const n = Number(tenths) / 10;
  return `${n > 0 ? '+' : ''}${n.toFixed(1)}%`;
}

export async function renderMonthlySummary(i: MonthlySummaryInput): Promise<Uint8Array> {
  const doc = await PdfDoc.create({ title: `${ML.title[0]} ${i.month}`, author: i.sellerName, subject: ML.title[0], lang: 'en' });
  await doc.preload();
  const X = doc.margin.left, W = doc.contentW;
  doc.onNewPage = (d) => { d.y = d.margin.top; };
  topStrip(doc, i.accent);
  await header(doc, { nameEn: i.sellerName, nameAr: i.sellerNameAr, logo: i.logo, accent: i.accent });
  banner(doc, { accent: i.accent, title: ML.title, sub: [i.monthLabel[0], i.monthLabel[1]] });
  factsGrid(doc, [{ label: ML.period, value: `${i.from} to ${i.to}` }, { label: ML.currency, value: i.currency }, { label: ML.printed, value: i.printedOn }]);
  figureBoxes(doc, [
    { label: ML.revenue, value: money(i.results.revenue) },
    { label: ML.netProfit, value: money(i.results.netProfit) },
    { label: ML.cash, value: money(i.position.cash) },
    { label: ML.vatDue, value: money(i.position.vatDue), dark: true },
  ], i.accent);
  const head = shade(i.accent, 0.75);
  const hd = (a: Pair) => `${a[0]}\n${a[1]}`;
  const section = (a: Pair) => { doc.y += 6; doc.ensure(70); doc.line(`${a[0]} · ${a[1]}`, { x: X, y: doc.y, w: W, size: 9.5, weight: 700, color: shade(i.accent, 0.85) }); doc.y += 16; };
  const tableBase = { x: X, w: W, dir: 'ltr' as const, size: 8.5, headFill: head, headColor: '#ffffff', zebra: '#f7f8fa' };

  section(ML.results);
  const r = (label: Pair, k: keyof Amounts) => [`${label[0]}  ·  ${label[1]}`, money(i.results[k]), money(i.last[k]), changeText(i.results[k], i.last[k])];
  doc.table({ ...tableBase, cols: [{ frac: 4, head: hd(ML.item) }, { frac: 1.8, head: hd(ML.thisMonth), align: 'end' }, { frac: 1.8, head: hd(ML.lastMonth), align: 'end' }, { frac: 1.2, head: hd(ML.change), align: 'end' }],
    rows: [r(ML.sales, 'revenue'), r(ML.cost, 'costOfSales'), r(ML.gross, 'grossProfit'), r(ML.opex, 'indirect'), r(ML.other, 'otherIncome'), r(ML.net, 'netProfit')] });

  section(ML.activity);
  const a = (label: Pair, x: Act) => [`${label[0]}  ·  ${label[1]}`, String(x.count), money(x.net), money(x.vat)];
  doc.table({ ...tableBase, cols: [{ frac: 4, head: hd(ML.kind) }, { frac: 1, head: hd(ML.count), align: 'end' }, { frac: 2, head: hd(ML.netAmt), align: 'end' }, { frac: 2, head: hd(ML.vatAmt), align: 'end' }],
    rows: [a(ML.invoices, i.activity.invoices), a(ML.credits, i.activity.credits), a(ML.bills, i.activity.bills), a(ML.supplierCredits, i.activity.supplierCredits), a(ML.expenses, i.activity.expenses)] });

  const pair = (rows: [Pair, string][], title: Pair) => {
    section(title);
    doc.table({ ...tableBase, cols: [{ frac: 5, head: hd(ML.item) }, { frac: 2, head: `${i.currency}`, align: 'end' }], rows: rows.map(([l, v]) => [`${l[0]}  ·  ${l[1]}`, money(v)]) });
  };
  pair([[ML.outVat, i.vat.output], [ML.inVat, i.vat.input], [ML.netVat, i.vat.net]], ML.vat);
  pair([[ML.opening, i.cash.opening], [ML.operating, i.cash.operating], [ML.investing, i.cash.investing], [ML.financing, i.cash.financing], [ML.closing, i.cash.closing]], ML.cashTitle);
  pair([[ML.cash, i.position.cash], [ML.receivables, i.position.receivables], [ML.overdue, i.position.overdue], [ML.payables, i.position.payables], [ML.inventory, i.position.inventory]], ML.position);

  const list = (title: Pair, rows: { name: string; nameAr: string | null; amount: string }[]) => {
    if (!rows.length) return;
    section(title);
    doc.table({ ...tableBase, cols: [{ frac: 5, head: hd(ML.name) }, { frac: 2, head: hd(ML.amount), align: 'end' }], rows: rows.map((x) => [clean(x.nameAr && x.nameAr !== x.name ? `${x.name}  ·  ${x.nameAr}` : x.name), money(x.amount)]) });
  };
  list(ML.topExp, i.topExpenses);
  list(ML.topCust, i.topCustomers);

  doc.y += 10; doc.ensure(24);
  doc.text(`${ML.from[0]}  ${ML.from[1]}`, { x: X, y: doc.y, w: W, size: 7.5, color: GREY });
  footer(doc, { left: `${i.sellerName}${i.vatNumber ? ` · ${withTaxName(['VAT no.', 'الرقم الضريبي'], i.taxName)[0]} ${i.vatNumber}` : ''}`, madeWith: i.showMadeWith ? ML.madeWith : null });
  return doc.save();
}
