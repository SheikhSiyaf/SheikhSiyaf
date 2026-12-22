// The kitchen ticket (restaurant till, 2026-12-22): a second 80 mm printout of a sale, for the kitchen. The order number is the biggest thing on it, then the table (or
// "Takeaway"), the time, and each item with its quantity. No prices, VAT or totals (the kitchen has no use for them), and it says it is not a tax invoice: the customer's
// receipt is the tax invoice. Pure function of its input; src/books/documentPdf.ts gathers the data.
import { PdfDoc, type Weight } from './engine.js';
import { GREY, RULE } from './design.js';

type Pair = readonly [string, string];
export interface KitchenTicketInput {
  companyName: string; companyNameAr: string | null; accent: string;
  orderNo: number; tableNo: string | null; orderDate: string; time: string; invoiceNumber: string;
  items: { quantity: string; name: string; nameAr: string | null }[];
}
const T = {
  title: ['KITCHEN ORDER', 'طلب المطبخ'] as Pair,
  order: ['Order', 'طلب'] as Pair,
  table: ['Table', 'طاولة'] as Pair,
  takeaway: ['Takeaway', 'سفري'] as Pair,
  invoice: ['Invoice', 'الفاتورة'] as Pair,
  note: ['Kitchen copy · not a tax invoice', 'نسخة المطبخ · ليست فاتورة ضريبية'] as Pair,
};
const clean = (t: string) => t.replace(/\s+/g, ' ').trim();

export async function renderKitchenTicket(i: KitchenTicketInput): Promise<Uint8Array> {
  // draw once on a tall page to measure, then again on a page exactly as tall as the content (the roll is cut to the order)
  const first = await draw(i, 3000);
  return (await draw(i, Math.ceil(first.used + 14))).bytes;
}

async function draw(i: KitchenTicketInput, height: number): Promise<{ bytes: Uint8Array; used: number }> {
  const w80 = 226.77;
  const doc = await PdfDoc.create({ title: `${T.title[0]} ${i.orderNo}`, author: i.companyName, subject: T.title[0], lang: 'en', size: { w: w80, h: height }, margin: { top: 10, bottom: 10, left: 10, right: 10 } });
  await doc.preload();
  const X = doc.margin.left, W = doc.contentW;
  const center = (t: string, size: number, weight: Weight = 400, dir: 'ltr' | 'rtl' = 'ltr', color?: string) => { doc.y += doc.text(t, { x: X, y: doc.y, w: W, size, weight, dir, align: 'center', color }) + 1; };

  center(clean(i.companyName), 8, 600, 'ltr', GREY);
  if (i.companyNameAr) center(clean(i.companyNameAr), 8, 600, 'rtl', GREY);
  doc.y += 3; doc.hline(X, X + W, doc.y, { color: RULE }); doc.y += 5;
  center(T.title[0], 10, 700, 'ltr', i.accent); center(T.title[1], 10, 700, 'rtl', i.accent);
  doc.y += 2;
  // the order number: what the kitchen calls out
  center(`${T.order[0]} / ${T.order[1]}`, 8, 500, 'ltr', GREY);
  center(`#${i.orderNo}`, 40, 700);
  doc.y += 2;
  if (i.tableNo) { center(`${T.table[0]} ${clean(i.tableNo)}`, 17, 700); center(`${T.table[1]} ${clean(i.tableNo)}`, 14, 700, 'rtl'); }
  else { center(T.takeaway[0], 17, 700); center(T.takeaway[1], 14, 700, 'rtl'); }
  doc.y += 2;
  center(`${i.orderDate}  ${i.time}`, 8.5, 500, 'ltr', GREY);
  doc.y += 3; doc.hline(X, X + W, doc.y, { color: RULE, width: 1 }); doc.y += 6;

  // the items: quantity first and big, then the name
  for (const l of i.items) {
    const qw = 38;
    doc.line(`${clean(l.quantity)} ×`, { x: X, y: doc.y, w: qw, size: 15, weight: 700 });
    const h = doc.text(clean(l.name), { x: X + qw, y: doc.y + 1, w: W - qw, size: 12.5, weight: 700 });
    let used = Math.max(h + 1, 18);
    if (l.nameAr) { const ha = doc.text(clean(l.nameAr), { x: X + qw, y: doc.y + used, w: W - qw, size: 11, weight: 600, dir: 'rtl', align: 'start', color: GREY }); used += ha + 1; }
    doc.y += used + 4;
  }
  doc.hline(X, X + W, doc.y, { color: RULE }); doc.y += 5;
  center(`${T.invoice[0]} ${i.invoiceNumber}`, 7, 400, 'ltr', GREY);
  center(T.note[0], 6.5, 400, 'ltr', GREY); center(T.note[1], 7, 400, 'rtl', GREY);
  return { bytes: await doc.save(), used: doc.y };
}
