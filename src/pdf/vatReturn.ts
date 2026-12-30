// The VAT return worksheet as a PDF: sales and purchases by VAT treatment, the VAT for the period, and how it compares with the books.
// A worksheet to file from, not the filed return itself. Pure function of its input; src/books/documentPdf.ts (vatReturnPdf) gathers the figures.
import { PdfDoc } from './engine.js';
import { banner, cardRow, factsGrid, figureBoxes, footer, header, notice, shade, topStrip, GREY, type Pair } from './design.js';
import { money, clean } from './taxDocument.js';
import { withTaxName } from './taxName.js';

const hd = (a: Pair) => `${a[0]}\n${a[1]}`;
export const VL = {
  title: ['VAT Return', 'إقرار ضريبة القيمة المضافة'] as Pair, worksheetWord: ['Worksheet', 'ورقة عمل'] as Pair, period: ['Period', 'الفترة'] as Pair, currency: ['Currency', 'العملة'] as Pair, printed: ['Printed on', 'تاريخ الطباعة'] as Pair,
  outVat: ['VAT on sales', 'ضريبة المبيعات'] as Pair, inVat: ['VAT on purchases', 'ضريبة المشتريات'] as Pair, netVat: ['Net VAT for the period', 'صافي الضريبة عن الفترة'] as Pair,
  sales: ['Sales', 'المبيعات'] as Pair, purchases: ['Purchases', 'المشتريات'] as Pair, kind: ['Treatment', 'المعالجة'] as Pair, taxable: ['Amount', 'المبلغ'] as Pair, adjust: ['of which adjustments', 'منها تعديلات'] as Pair, vat: ['VAT', 'الضريبة'] as Pair,
  standard: ['Standard rated', 'خاضعة للنسبة الأساسية'] as Pair, zero: ['Zero rated', 'نسبة صفرية'] as Pair, exempt: ['Exempt', 'معفاة'] as Pair, oos: ['Outside the scope', 'خارج النطاق'] as Pair, total: ['Total', 'الإجمالي'] as Pair,
  books: ['Compared with the books', 'المقارنة مع الدفاتر'] as Pair, item: ['Item', 'البند'] as Pair, worksheet: ['Worksheet', 'ورقة العمل'] as Pair, ledger: ['Books', 'الدفاتر'] as Pair,
  agrees: ['The worksheet agrees with the VAT accounts in the books.', 'ورقة العمل تطابق حسابات الضريبة في الدفاتر.'] as Pair,
  differs: ['The worksheet differs from the VAT accounts. Review the entries below before filing.', 'ورقة العمل تختلف عن حسابات الضريبة. راجع القيود أدناه قبل التقديم.'] as Pair,
  unplaced: ['Journal VAT with no taxable amount', 'ضريبة في القيود بدون مبلغ خاضع'] as Pair, date: ['Date', 'التاريخ'] as Pair, memo: ['Memo', 'البيان'] as Pair, account: ['Account', 'الحساب'] as Pair,
  note: ['A worksheet drawn from the books, to file from. It is not the filed return.', 'ورقة عمل مستخرجة من الدفاتر للتقديم منها، وليست الإقرار المُقدَّم.'] as Pair, madeWith: ['Created with Nusuh Books', 'أُنشئ بواسطة نصوح بوكس'] as Pair,
  payable: ['VAT payable', 'ضريبة مستحقة'] as Pair, refundable: ['VAT refundable', 'ضريبة مستردة'] as Pair,
};

type Row = { net: string; vat: string; adjust: string };
export interface VatReturnInput {
  taxName?: string; sellerName: string; sellerNameAr: string | null; vatNumber: string | null; accent: string;
  logo: { bytes: Uint8Array; kind: 'png' | 'jpg' } | null; showMadeWith: boolean;
  currency: string; from: string; to: string; printedOn: string;
  sales: Record<'standard' | 'zero' | 'exempt' | 'out_of_scope', Row>; purchases: Record<'standard' | 'zero' | 'exempt' | 'out_of_scope', Row>;
  outputVat: string; inputVat: string; netVat: string;
  books: { outputVat: string; inputVat: string; netVat: string }; agrees: boolean;
  unplaced: { date: string; memo: string; account: string; vat: string }[];
}

const toC = (v: string) => BigInt(v.replace('.', '').replace(/^-?/, (m) => m)) ;
const sumRows = (r: Record<string, Row>, k: keyof Row) => Object.values(r).reduce((t, x) => t + toC(x[k]), 0n);
const cents = (c: bigint) => `${c < 0n ? '-' : ''}${(c < 0n ? -c : c) / 100n}.${String((c < 0n ? -c : c) % 100n).padStart(2, '0')}`;

export async function renderVatReturn(i: VatReturnInput): Promise<Uint8Array> {
  const T = withTaxName(VL.title, i.taxName);
  const doc = await PdfDoc.create({ title: `${T[0]} ${i.from} to ${i.to}`, author: i.sellerName, subject: `${T[0]} worksheet`, lang: 'en' });
  await doc.preload();
  const X = doc.margin.left, W = doc.contentW;
  doc.onNewPage = (d) => { d.y = d.margin.top; };
  const tax = (p: Pair) => withTaxName(p, i.taxName);
  topStrip(doc, i.accent);
  await header(doc, { nameEn: i.sellerName, nameAr: i.sellerNameAr, logo: i.logo, accent: i.accent });
  banner(doc, { accent: i.accent, title: T, sub: [`${VL.worksheetWord[0]} · ${i.from} to ${i.to}`, `${VL.worksheetWord[1]} · ${i.from} إلى ${i.to}`] });
  factsGrid(doc, [{ label: VL.period, value: `${i.from} to ${i.to}` }, { label: VL.currency, value: i.currency }, { label: VL.printed, value: i.printedOn }]);
  const net = toC(i.netVat), refund = net < 0n;
  figureBoxes(doc, [{ label: tax(VL.outVat), value: money(i.outputVat) }, { label: tax(VL.inVat), value: money(i.inputVat) },
    { label: refund ? tax(VL.refundable) : tax(VL.payable), value: money(refund ? cents(-net) : i.netVat), dark: true }], i.accent);
  const head = shade(i.accent, 0.75);
  const section = (a: Pair) => { doc.y += 4; doc.ensure(80); doc.line(`${a[0]} · ${a[1]}`, { x: X, y: doc.y, w: W, size: 9.5, weight: 700, color: shade(i.accent, 0.85) }); doc.y += 16; };
  const kinds: [Pair, 'standard' | 'zero' | 'exempt' | 'out_of_scope'][] = [[VL.standard, 'standard'], [VL.zero, 'zero'], [VL.exempt, 'exempt'], [VL.oos, 'out_of_scope']];
  const side = (title: Pair, r: VatReturnInput['sales']) => {
    section(title);
    doc.table({ x: X, w: W, dir: 'ltr', size: 8.5, headFill: head, headColor: '#ffffff', zebra: '#f7f8fa',
      cols: [{ frac: 3.4, head: hd(VL.kind) }, { frac: 2, head: hd(VL.taxable), align: 'end' }, { frac: 2, head: hd(VL.adjust), align: 'end' }, { frac: 1.8, head: hd(tax(VL.vat)), align: 'end' }],
      rows: [...kinds.map(([lab, k]) => [`${lab[0]}  ·  ${lab[1]}`, money(r[k].net), money(r[k].adjust), money(r[k].vat)]),
        [`${VL.total[0]}  ·  ${VL.total[1]}`, money(cents(sumRows(r, 'net'))), money(cents(sumRows(r, 'adjust'))), money(cents(sumRows(r, 'vat')))]],
      rowWeight: (_row, k) => (k === kinds.length ? 700 : 400) });
  };
  side(VL.sales, i.sales); side(VL.purchases, i.purchases);

  section(VL.books);
  doc.table({ x: X, w: W, dir: 'ltr', size: 8.5, headFill: head, headColor: '#ffffff', zebra: '#f7f8fa',
    cols: [{ frac: 4, head: hd(VL.item) }, { frac: 2, head: hd(VL.worksheet), align: 'end' }, { frac: 2, head: hd(VL.ledger), align: 'end' }],
    rows: [[`${tax(VL.outVat)[0]}  ·  ${tax(VL.outVat)[1]}`, money(i.outputVat), money(i.books.outputVat)], [`${tax(VL.inVat)[0]}  ·  ${tax(VL.inVat)[1]}`, money(i.inputVat), money(i.books.inputVat)],
      [`${VL.netVat[0]}  ·  ${VL.netVat[1]}`, money(i.netVat), money(i.books.netVat)]] });
  doc.y += 8;
  notice(doc, { en: i.agrees ? VL.agrees[0] : VL.differs[0], ar: i.agrees ? VL.agrees[1] : VL.differs[1], accent: i.accent, ...(i.agrees ? {} : { fill: '#fdf3e0', titleColor: '#8a5a00' }) });
  if (i.unplaced.length) {
    section(VL.unplaced);
    doc.table({ x: X, w: W, dir: 'ltr', size: 8.5, headFill: head, headColor: '#ffffff', zebra: '#f7f8fa',
      cols: [{ frac: 1.6, head: hd(VL.date) }, { frac: 4, head: hd(VL.memo) }, { frac: 1.4, head: hd(VL.account) }, { frac: 1.8, head: hd(tax(VL.vat)), align: 'end' }],
      rows: i.unplaced.map((u) => [u.date, clean(u.memo), u.account, money(u.vat)]) });
  }
  doc.y += 10; doc.ensure(24);
  doc.text(`${VL.note[0]}  ${VL.note[1]}`, { x: X, y: doc.y, w: W, size: 7.5, color: GREY });
  void cardRow;
  footer(doc, { left: `${i.sellerName}${i.vatNumber ? ` · ${tax(['VAT no.', 'الرقم الضريبي'])[0]} ${i.vatNumber}` : ''}`, madeWith: i.showMadeWith ? VL.madeWith : null });
  return doc.save();
}
