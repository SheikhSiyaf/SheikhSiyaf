// The stock count sheet as a PDF. Blank (items, unit and an empty box to write the count in) to take to the shelves, or complete (system quantity, counted
// quantity, the difference and its estimated value). Pure function of its input; src/books/documentPdf.ts (stockCountPdf) gathers the count.
import { PdfDoc } from './engine.js';
import { banner, factsGrid, footer, header, notice, shade, signatureBoxes, topStrip, type Pair } from './design.js';
import { money, clean, qtyText } from './taxDocument.js';

const hd = (a: Pair) => `${a[0]}\n${a[1]}`;
export const CL = {
  title: ['Stock Count Sheet', 'كشف جرد المخزون'] as Pair, number: ['Count no.', 'رقم الجرد'] as Pair, date: ['Date', 'التاريخ'] as Pair, warehouse: ['Warehouse', 'المستودع'] as Pair, status: ['Status', 'الحالة'] as Pair,
  currency: ['Currency', 'العملة'] as Pair, item: ['Item', 'الصنف'] as Pair, sku: ['SKU', 'الرمز'] as Pair, unit: ['Unit', 'الوحدة'] as Pair, system: ['System qty', 'كمية النظام'] as Pair,
  counted: ['Counted', 'المعدود'] as Pair, diff: ['Difference', 'الفرق'] as Pair, value: ['Est. value', 'القيمة التقديرية'] as Pair, note: ['Notes', 'ملاحظات'] as Pair,
  draft: ['Draft', 'مسودة'] as Pair, posted: ['Posted', 'مرحَّل'] as Pair, blankNote: ['Count each item and write the quantity in the Counted column.', 'عُدّ كل صنف واكتب الكمية في عمود المعدود.'] as Pair,
  countedBy: ['Counted by', 'أجرى الجرد'] as Pair, checkedBy: ['Checked by', 'راجعه'] as Pair, approvedBy: ['Approved by', 'اعتمده'] as Pair,
  totalDiff: ['Items with a difference', 'أصناف بها فرق'] as Pair, madeWith: ['Created with Nusuh Books', 'أُنشئ بواسطة نصوح بوكس'] as Pair, none: ['No items on this count.', 'لا توجد أصناف في هذا الجرد.'] as Pair,
};

export interface StockCountInput {
  sellerName: string; sellerNameAr: string | null; vatNumber: string | null; accent: string; logo: { bytes: Uint8Array; kind: 'png' | 'jpg' } | null; showMadeWith: boolean; currency: string;
  number: string | null; date: string; status: 'draft' | 'posted'; warehouse: string; blank: boolean;
  lines: { sku: string; name: string; nameAr: string | null; unit: string; systemQty: string; countedQty: string; difference: string; estimate: string | null }[];
}

export async function renderStockCount(i: StockCountInput): Promise<Uint8Array> {
  const doc = await PdfDoc.create({ title: `${CL.title[0]} ${i.number ?? ''} ${i.warehouse}`.trim(), author: i.sellerName, subject: CL.title[0], lang: 'en' });
  await doc.preload();
  const X = doc.margin.left, W = doc.contentW;
  doc.onNewPage = (d) => { d.y = d.margin.top; };
  topStrip(doc, i.accent);
  await header(doc, { nameEn: i.sellerName, nameAr: i.sellerNameAr, logo: i.logo, accent: i.accent });
  banner(doc, { accent: i.accent, title: CL.title, sub: [`${i.warehouse}  ·  ${i.date}`, `${i.warehouse}  ·  ${i.date}`] });
  factsGrid(doc, [{ label: CL.number, value: i.number ?? '—' }, { label: CL.date, value: i.date }, { label: CL.warehouse, value: i.warehouse }, { label: CL.status, value: `${(i.status === 'posted' ? CL.posted : CL.draft)[0]} · ${(i.status === 'posted' ? CL.posted : CL.draft)[1]}` }]);
  const head = shade(i.accent, 0.75);
  const nz = (q: string) => Number(q) !== 0;
  if (i.blank) {
    notice(doc, { en: CL.blankNote[0], ar: CL.blankNote[1], accent: i.accent });
    doc.table({ x: X, w: W, dir: 'ltr', size: 9, headFill: head, headColor: '#ffffff', zebra: '#f7f8fa', pad: 10,
      cols: [{ frac: 1.8, head: hd(CL.sku) }, { frac: 4.2, head: hd(CL.item) }, { frac: 1.2, head: hd(CL.unit) }, { frac: 1.8, head: hd(CL.counted) }, { frac: 2, head: hd(CL.note) }],
      rows: i.lines.map((l) => [l.sku, clean(l.name), l.unit, '', '']) });
  } else {
    doc.table({ x: X, w: W, dir: 'ltr', size: 8.5, headFill: head, headColor: '#ffffff', zebra: '#f7f8fa',
      cols: [{ frac: 1.6, head: hd(CL.sku) }, { frac: 3.6, head: hd(CL.item) }, { frac: 1, head: hd(CL.unit) }, { frac: 1.5, head: hd(CL.system), align: 'end' }, { frac: 1.5, head: hd(CL.counted), align: 'end' },
        { frac: 1.4, head: hd(CL.diff), align: 'end' }, { frac: 1.6, head: hd(CL.value), align: 'end' }],
      rows: i.lines.map((l) => [l.sku, clean(l.name), l.unit, qtyText(l.systemQty), qtyText(l.countedQty), qtyText(l.difference), l.estimate ? money(l.estimate) : '']) });
    doc.y += 8;
    const n = i.lines.filter((l) => nz(l.difference)).length;
    doc.text(`${CL.totalDiff[0]}: ${n}   ·   ${CL.totalDiff[1]}: ${n}`, { x: X, y: doc.y, w: W, size: 9, color: '#33404d' });
    doc.y += 16;
  }
  if (!i.lines.length) { doc.y += 8; doc.text(`${CL.none[0]}  ${CL.none[1]}`, { x: X, y: doc.y, w: W, size: 9, color: '#5b6470' }); doc.y += 18; }
  doc.ensure(90); doc.y += 12;
  signatureBoxes(doc, [CL.countedBy, CL.checkedBy, CL.approvedBy], i.accent);
  footer(doc, { left: `${i.sellerName} · ${i.warehouse} · ${i.number ?? i.date}`, madeWith: i.showMadeWith ? CL.madeWith : null });
  return doc.save();
}
