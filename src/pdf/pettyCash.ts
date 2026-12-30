// The petty cash book as a PDF: the fund's cash account for a period (opening balance, what was paid in, each voucher, closing balance), with the custodian's
// and the reviewer's signatures. A pure function of its input; the figures come from the ledger (pettyCashService.book).
import { PdfDoc } from './engine.js';
import { banner, factsGrid, figureBoxes, footer, header, topStrip, shade, GREY, type Pair } from './design.js';
import { money, clean } from './taxDocument.js';

const hd = (a: Pair) => `${a[0]}\n${a[1]}`;
export const PC = {
  title: ['Petty Cash Book', 'دفتر المصروفات النثرية'] as Pair, fund: ['Fund', 'العهدة'] as Pair, custodian: ['Custodian', 'أمين العهدة'] as Pair,
  float: ['Float', 'مبلغ العهدة'] as Pair, limit: ['Limit per voucher', 'الحد الأقصى للسند'] as Pair, period: ['Period', 'الفترة'] as Pair, currency: ['Currency', 'العملة'] as Pair,
  opening: ['Opening balance', 'الرصيد الافتتاحي'] as Pair, receipts: ['Received', 'المقبوض'] as Pair, payments: ['Paid out', 'المصروف'] as Pair, closing: ['Closing balance', 'الرصيد الختامي'] as Pair,
  date: ['Date', 'التاريخ'] as Pair, ref: ['Voucher', 'السند'] as Pair, desc: ['Details', 'البيان'] as Pair, balance: ['Balance', 'الرصيد'] as Pair,
  none: ['No movements in this period.', 'لا توجد حركات في هذه الفترة.'] as Pair, madeWith: ['Created with Nusuh Books', 'أُنشئ بواسطة نصوح بوكس'] as Pair,
  preparedBy: ['Custodian', 'أمين العهدة'] as Pair, reviewedBy: ['Reviewed by', 'راجعه'] as Pair, openingRow: ['Opening balance', 'رصيد افتتاحي'] as Pair,
};

export interface PettyCashBookInput {
  sellerName: string; sellerNameAr: string | null; vatNumber: string | null; accent: string; logo: { bytes: Uint8Array; kind: 'png' | 'jpg' } | null; showMadeWith: boolean;
  currency: string; from: string; to: string;
  fund: { name: string; nameAr: string | null; custodian: string; floatAmount: string; voucherLimit: string };
  opening: string; receipts: string; payments: string; closing: string;
  lines: { date: string; ref: string; text: string; debit: string; credit: string; balance: string }[];
}

export async function renderPettyCashBook(i: PettyCashBookInput): Promise<Uint8Array> {
  const doc = await PdfDoc.create({ title: `${PC.title[0]} ${i.fund.name} ${i.from} ${i.to}`, author: i.sellerName, subject: PC.title[0], lang: 'en' });
  await doc.preload();
  const X = doc.margin.left, W = doc.contentW;
  doc.onNewPage = (d) => { d.y = d.margin.top; };
  topStrip(doc, i.accent);
  await header(doc, { nameEn: i.sellerName, nameAr: i.sellerNameAr, logo: i.logo, accent: i.accent });
  banner(doc, { accent: i.accent, title: PC.title, sub: [`${i.from} → ${i.to}`, `${i.from} ← ${i.to}`] });
  factsGrid(doc, [{ label: PC.fund, value: clean(i.fund.name) }, { label: PC.custodian, value: clean(i.fund.custodian) }, { label: PC.float, value: money(i.fund.floatAmount) },
    { label: PC.limit, value: money(i.fund.voucherLimit) }, { label: PC.period, value: `${i.from} → ${i.to}` }, { label: PC.currency, value: i.currency }]);
  figureBoxes(doc, [{ label: PC.opening, value: money(i.opening) }, { label: PC.receipts, value: money(i.receipts) }, { label: PC.payments, value: money(i.payments) },
    { label: PC.closing, value: money(i.closing), dark: true }], i.accent);
  const head = shade(i.accent, 0.75);
  if (!i.lines.length) {
    doc.text(`${PC.none[0]} · ${PC.none[1]}`, { x: X, y: doc.y, w: W, size: 9, color: GREY }); doc.y += 20;
  } else {
    const dash = (v: string) => (Number(v) === 0 ? '' : money(v));
    doc.table({ x: X, w: W, dir: 'ltr', size: 8.5, headFill: head, headColor: '#ffffff', zebra: '#f7f8fa',
      cols: [{ frac: 1.4, head: hd(PC.date) }, { frac: 1.5, head: hd(PC.ref) }, { frac: 4, head: hd(PC.desc) }, { frac: 1.6, head: hd(PC.receipts), align: 'end' },
        { frac: 1.6, head: hd(PC.payments), align: 'end' }, { frac: 1.7, head: hd(PC.balance), align: 'end' }],
      rows: [['', '', `${PC.openingRow[0]} · ${PC.openingRow[1]}`, '', '', money(i.opening)],
        ...i.lines.map((l) => [l.date, clean(l.ref), clean(l.text), dash(l.debit), dash(l.credit), money(l.balance)])],
      rowWeight: (_r, k) => (k === 0 ? 700 : 400) });
    doc.y += 8;
  }
  doc.ensure(60); doc.y += 14;
  const bw = (W - 20) / 2;
  for (const [k, lab] of [[0, PC.preparedBy], [1, PC.reviewedBy]] as const) {
    const bx = X + k * (bw + 20);
    doc.text(`${lab[0]} · ${lab[1]}`, { x: bx, y: doc.y, w: bw, size: 8, color: GREY });
    doc.hline(bx, doc.y + 30, bw, { color: '#9aa3ad' });
  }
  doc.y += 40;
  footer(doc, { left: `${i.sellerName}${i.vatNumber ? ` · VAT no. ${i.vatNumber}` : ''}`, madeWith: i.showMadeWith ? PC.madeWith : null });
  return doc.save();
}
