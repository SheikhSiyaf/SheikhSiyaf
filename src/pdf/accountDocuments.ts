// PDF phase D: the payment receipt (or payment voucher) and the statement of account, on the phase B engine, English and Arabic on one page.
// Pure functions of their input; src/books/documentPdf.ts gathers the data.
import { PdfDoc, pageLabel } from './engine.js';
import { amountInWords } from './words.js';
import { money, clean } from './taxDocument.js';
import { toCents } from '../einvoice/invoiceData.js';

const GREY = '#5b6470', RULE = '#d9dde2', RED = '#b42318';
type Pair = readonly [string, string];
export const AL = {
  receipt: ['Payment Receipt', 'سند قبض'] as Pair, voucher: ['Payment Voucher', 'سند صرف'] as Pair, refundIn: ['Refund Voucher', 'سند رد مبلغ'] as Pair, refundOut: ['Refund Receipt', 'إيصال استرداد'] as Pair,
  statement: ['Statement of Account', 'كشف حساب'] as Pair,
  number: ['Number', 'الرقم'] as Pair, date: ['Date', 'التاريخ'] as Pair, method: ['Payment method', 'طريقة الدفع'] as Pair, ref: ['Reference', 'المرجع'] as Pair, account: ['Account', 'الحساب'] as Pair,
  receivedFrom: ['Received from', 'استلمنا من'] as Pair, paidTo: ['Paid to', 'دفعنا إلى'] as Pair, amount: ['Amount', 'المبلغ'] as Pair, words: ['Amount in words', 'المبلغ كتابةً'] as Pair,
  applied: ['Applied to', 'مسدد على'] as Pair, docNo: ['Document no.', 'رقم المستند'] as Pair, docDate: ['Date', 'التاريخ'] as Pair, docTotal: ['Document total', 'إجمالي المستند'] as Pair, appliedAmt: ['Applied', 'المسدد'] as Pair,
  unallocated: ['Not applied to a document', 'غير مسدد على مستند'] as Pair, voided: ['VOIDED', 'ملغى'] as Pair, signed: ['Received by', 'المستلم'] as Pair, signature: ['Signature', 'التوقيع'] as Pair,
  period: ['Period', 'الفترة'] as Pair, customer: ['Customer', 'العميل'] as Pair, opening: ['Opening balance', 'الرصيد الافتتاحي'] as Pair, closing: ['Balance due', 'الرصيد المستحق'] as Pair,
  debits: ['Total charged', 'إجمالي المدين'] as Pair, credits: ['Total received', 'إجمالي الدائن'] as Pair, desc: ['Description', 'البيان'] as Pair, debit: ['Debit', 'مدين'] as Pair, credit: ['Credit', 'دائن'] as Pair, balance: ['Balance', 'الرصيد'] as Pair,
  openInv: ['Open invoices', 'الفواتير المفتوحة'] as Pair, due: ['Due date', 'تاريخ الاستحقاق'] as Pair, amtDue: ['Amount due', 'المبلغ المستحق'] as Pair, overdue: ['Days overdue', 'أيام التأخير'] as Pair,
  aging: ['Age of what is due', 'أعمار الذمم'] as Pair, current: ['Not yet due', 'غير مستحق'] as Pair, d30: ['1–30 days', '1–30 يوماً'] as Pair, d60: ['31–60 days', '31–60 يوماً'] as Pair, d90: ['61–90 days', '61–90 يوماً'] as Pair, d90p: ['Over 90 days', 'أكثر من 90 يوماً'] as Pair,
  vat: ['VAT no.', 'الرقم الضريبي'] as Pair, notes: ['Notes', 'ملاحظات'] as Pair, madeWith: ['Created with Nusuh Books', 'أُنشئ بواسطة نصوح بوكس'] as Pair, none: ['Nothing is due.', 'لا يوجد مبلغ مستحق.'] as Pair,
  methods: { bank_transfer: ['Bank transfer', 'تحويل بنكي'], cash: ['Cash', 'نقداً'], card: ['Card', 'بطاقة'], cheque: ['Cheque', 'شيك'], other: ['Other', 'أخرى'] } as Record<string, Pair>,
};

interface Brand { sellerName: string; sellerNameAr: string | null; vatNumber: string | null; accent: string; logo: { bytes: Uint8Array; kind: 'png' | 'jpg' } | null; showMadeWith: boolean; notesEn: string | null; notesAr: string | null }

async function masthead(doc: PdfDoc, b: Brand, title: Pair): Promise<void> {
  const X = doc.margin.left, W = doc.contentW, half = (W - 12) / 2, top = doc.y;
  let logoH = 0;
  if (b.logo) {
    const img = await doc.pdf[b.logo.kind === 'png' ? 'embedPng' : 'embedJpg'](b.logo.bytes);
    const s = Math.min(150 / img.width, 56 / img.height, 1); logoH = img.height * s;
    await doc.image(b.logo.bytes, b.logo.kind, X, top, img.width * s, logoH);
  }
  const ny = top + (logoH ? logoH + 4 : 0);
  const h1 = doc.text(b.sellerName, { x: X, y: ny, w: half, size: 12, weight: 700, color: b.accent });
  const h2 = b.sellerNameAr ? doc.text(b.sellerNameAr, { x: X, y: ny + h1, w: half, size: 11, weight: 600, dir: 'rtl', align: 'end', color: b.accent }) : 0;
  const t1 = doc.text(title[0], { x: X + half + 12, y: top, w: half, size: 17, weight: 700, align: 'end' });
  const t2 = doc.text(title[1], { x: X + half + 12, y: top + t1, w: half, size: 17, weight: 700, dir: 'rtl', align: 'start' });
  doc.y = top + Math.max((logoH ? logoH + 4 : 0) + h1 + h2, t1 + t2) + 12;
  doc.hline(X, X + W, doc.y - 4, { color: b.accent, width: 1.5 });
}
function footer(doc: PdfDoc, b: Brand) {
  const X = doc.margin.left, W = doc.contentW;
  doc.eachPage((page, n, total) => {
    const fy = doc.size.h - 30;
    doc.hline(X, X + W, fy - 6, { color: RULE }, page);
    doc.line(`${b.sellerName}${b.vatNumber ? ` · ${AL.vat[0]} ${b.vatNumber}` : ''}`, { x: X, y: fy, w: W / 2, size: 7.5, color: GREY }, page);
    doc.line(`${pageLabel('en', n + 1, total)} · ${pageLabel('ar', n + 1, total)}`, { x: X + W / 2, y: fy, w: W / 2, size: 7.5, color: GREY, align: 'end' }, page);
    if (b.showMadeWith) doc.line(`${AL.madeWith[0]} · ${AL.madeWith[1]}`, { x: X, y: fy + 11, w: W, size: 7, color: GREY, align: 'center' }, page);
  });
}
function kv(doc: PdfDoc, lab: Pair, value: string) {
  const X = doc.margin.left, W = doc.contentW;
  doc.ensure(16);
  doc.line(lab[0], { x: X, y: doc.y, w: 150, size: 9, color: GREY });
  doc.line(value, { x: X + 150, y: doc.y, w: W - 300, size: 9.5, weight: 600, align: 'center' });
  doc.line(lab[1], { x: X + W - 150, y: doc.y, w: 150, size: 9, color: GREY, dir: 'rtl', align: 'start' });
  doc.y += 14;
}
function noteBlock(doc: PdfDoc, b: Brand) {
  if (!b.notesEn && !b.notesAr) return;
  const X = doc.margin.left, W = doc.contentW, col = (W - 16) / 2;
  const h = Math.max(b.notesEn ? doc.textHeight(b.notesEn, { w: col, size: 8.5 }) : 0, b.notesAr ? doc.textHeight(b.notesAr, { w: col, size: 9, dir: 'rtl' }) : 0);
  doc.y += 8; doc.ensure(h + 4);
  if (b.notesEn) doc.text(b.notesEn, { x: X, y: doc.y, w: col, size: 8.5, color: GREY });
  if (b.notesAr) doc.text(b.notesAr, { x: X + col + 16, y: doc.y, w: col, size: 9, dir: 'rtl', align: 'start', color: GREY });
  doc.y += h;
}

// ------------------------------------------------------------------ the receipt
export interface ReceiptInput extends Brand {
  number: string; date: string; direction: 'received' | 'made'; isRefund: boolean; voided: boolean;
  amount: string; currency: string; method: string; reference: string | null; accountName: string | null;
  party: { name: string; nameAr: string | null; vatNumber: string | null };
  allocations: { number: string; issueDate: string; total: string; applied: string }[]; unallocated: string;
}
export async function renderReceipt(i: ReceiptInput): Promise<Uint8Array> {
  const customerSide = i.direction === 'received' && !i.isRefund;
  const title = i.isRefund ? (i.direction === 'received' ? AL.refundIn : AL.refundOut) : (i.direction === 'received' ? AL.receipt : AL.voucher);
  const doc = await PdfDoc.create({ title: `${title[0]} ${i.number}`, author: i.sellerName, subject: title[0], lang: 'en' });
  await doc.preload();
  const X = doc.margin.left, W = doc.contentW;
  doc.onNewPage = (d) => { d.y = d.margin.top; };
  await masthead(doc, i, title);
  kv(doc, AL.number, i.number); kv(doc, AL.date, i.date);
  const m = AL.methods[i.method] ?? AL.methods.other!;
  kv(doc, AL.method, `${m[0]} / ${m[1]}`);
  if (i.reference) kv(doc, AL.ref, i.reference);
  if (i.accountName) kv(doc, AL.account, i.accountName);
  doc.y += 8;
  // who
  const who = customerSide ? AL.receivedFrom : AL.paidTo;
  const wh = 16 + doc.textHeight(i.party.name, { w: W - 16, size: 10.5, weight: 600 }) + (i.party.nameAr ? doc.textHeight(i.party.nameAr, { w: W - 16, size: 10.5, weight: 600, dir: 'rtl' }) : 0) + (i.party.vatNumber ? 14 : 0) + 14;
  doc.ensure(wh + 10);
  doc.rect(X, doc.y, W, wh, { stroke: RULE });
  let y = doc.y + 8;
  doc.line(`${who[0]} / ${who[1]}`, { x: X + 8, y, w: W - 16, size: 8.5, weight: 600, color: i.accent }); y += 14;
  y += doc.text(i.party.name, { x: X + 8, y, w: W - 16, size: 10.5, weight: 600 });
  if (i.party.nameAr) y += doc.text(i.party.nameAr, { x: X + 8, y, w: W - 16, size: 10.5, weight: 600, dir: 'rtl', align: 'start' });
  if (i.party.vatNumber) doc.line(`${AL.vat[0]} / ${AL.vat[1]}: ${i.party.vatNumber}`, { x: X + 8, y, w: W - 16, size: 9, color: GREY });
  doc.y += wh + 12;
  // the amount
  doc.ensure(70);
  doc.rect(X, doc.y, W, 54, { fill: i.accent });
  doc.line(AL.amount[0], { x: X + 12, y: doc.y + 8, w: 120, size: 9, color: '#ffffff' });
  doc.line(AL.amount[1], { x: X + 12, y: doc.y + 24, w: 45, size: 9, color: '#ffffff', dir: 'rtl', align: 'end' });
  doc.line(`${money(i.amount)} ${i.currency}`, { x: X + 200, y: doc.y + 16, w: W - 212, size: 17, weight: 700, color: '#ffffff', align: 'end' });
  doc.y += 62;
  if (i.currency === 'SAR') {
    const cents = toCents(i.amount);
    if (cents > 0n) {
      doc.line(`${AL.words[0]} / ${AL.words[1]}`, { x: X, y: doc.y, w: W, size: 8.5, weight: 600, color: i.accent }); doc.y += 13;
      doc.y += doc.text(amountInWords(cents, 'en'), { x: X, y: doc.y, w: W, size: 9 });
      doc.y += doc.text(amountInWords(cents, 'ar'), { x: X, y: doc.y, w: W, size: 9.5, dir: 'rtl', align: 'start' }) + 6;
    }
  }
  if (i.allocations.length) {
    doc.y += 4;
    doc.line(`${AL.applied[0]} / ${AL.applied[1]}`, { x: X, y: doc.y, w: W, size: 8.5, weight: 600, color: i.accent }); doc.y += 14;
    const hd = (a: Pair) => `${a[0]}\n${a[1]}`;
    doc.table({ x: X, w: W, dir: 'ltr', size: 8.5, headFill: i.accent, headColor: '#ffffff', zebra: '#f7f8fa',
      cols: [{ frac: 2, head: hd(AL.docNo) }, { frac: 1.5, head: hd(AL.docDate) }, { frac: 2, head: hd(AL.docTotal), align: 'end' }, { frac: 2, head: hd(AL.appliedAmt), align: 'end' }],
      rows: i.allocations.map((a) => [a.number, a.issueDate, money(a.total), money(a.applied)]) });
  }
  if (toCents(i.unallocated) > 0n) { doc.y += 6; doc.y += doc.text(`${AL.unallocated[0]} / ${AL.unallocated[1]}: ${money(i.unallocated)} ${i.currency}`, { x: X, y: doc.y, w: W, size: 9, color: GREY }); }
  // signature lines
  doc.y += 26; doc.ensure(50);
  const sw = (W - 40) / 2;
  doc.hline(X, X + sw, doc.y + 24, { color: '#999999' }); doc.hline(X + sw + 40, X + W, doc.y + 24, { color: '#999999' });
  doc.line(`${AL.signed[0]} / ${AL.signed[1]}`, { x: X, y: doc.y + 27, w: sw, size: 8, color: GREY });
  doc.line(`${AL.signature[0]} / ${AL.signature[1]}`, { x: X + sw + 40, y: doc.y + 27, w: sw, size: 8, color: GREY });
  doc.y += 50;
  noteBlock(doc, i);
  footer(doc, i);
  if (i.voided) doc.eachPage((page) => {
    doc.rect(X + W - 150, 128, 150, 30, { stroke: RED, lineWidth: 2 }, page);
    doc.line(`${AL.voided[0]} · ${AL.voided[1]}`, { x: X + W - 150, y: 135, w: 150, size: 11, weight: 700, color: RED, align: 'center' }, page);
  });
  return doc.save();
}

// ------------------------------------------------------------------ the statement
export interface StatementInput extends Brand {
  currency: string; from: string; to: string; printedOn: string;
  party?: 'customer' | 'supplier';   // a supplier's statement says what we owe them and lists open bills
  customer: { name: string; nameAr: string | null; vatNumber: string | null };
  opening: string; closing: string;
  rows: { date: string; number: string | null; memo: string | null; debit: string; credit: string; balance: string }[];
  open: { number: string; dueDate: string | null; amountDue: string; daysOverdue: number }[];
  aging: Record<string, string>;
}
export async function renderStatement(i: StatementInput): Promise<Uint8Array> {
  const doc = await PdfDoc.create({ title: `${AL.statement[0]} ${i.to}`, author: i.sellerName, subject: AL.statement[0], lang: 'en' });
  await doc.preload();
  const X = doc.margin.left, W = doc.contentW;
  doc.onNewPage = (d) => { d.y = d.margin.top; };
  await masthead(doc, i, AL.statement);
  kv(doc, AL.period, `${i.from} to ${i.to}`); kv(doc, AL.date, i.printedOn);
  doc.y += 6;
  // the customer
  const ch = 16 + doc.textHeight(i.customer.name, { w: W - 16, size: 10.5, weight: 600 }) + (i.customer.nameAr ? doc.textHeight(i.customer.nameAr, { w: W - 16, size: 10.5, weight: 600, dir: 'rtl' }) : 0) + (i.customer.vatNumber ? 14 : 0) + 10;
  doc.rect(X, doc.y, W, ch, { stroke: RULE });
  let y = doc.y + 8;
  const sup = i.party === 'supplier';
  const who: Pair = sup ? ['Supplier', 'المورد'] : AL.customer;
  const closeLab: Pair = sup ? ['Balance we owe', 'الرصيد المستحق للمورد'] : AL.closing;
  const openLab: Pair = sup ? ['Open bills', 'فواتير الشراء المفتوحة'] : AL.openInv;
  doc.line(`${who[0]} / ${who[1]}`, { x: X + 8, y, w: W - 16, size: 8.5, weight: 600, color: i.accent }); y += 14;
  y += doc.text(i.customer.name, { x: X + 8, y, w: W - 16, size: 10.5, weight: 600 });
  if (i.customer.nameAr) y += doc.text(i.customer.nameAr, { x: X + 8, y, w: W - 16, size: 10.5, weight: 600, dir: 'rtl', align: 'start' });
  if (i.customer.vatNumber) doc.line(`${AL.vat[0]} / ${AL.vat[1]}: ${i.customer.vatNumber}`, { x: X + 8, y, w: W - 16, size: 9, color: GREY });
  doc.y += ch + 12;
  // four figures
  const tot = (k: 'debit' | 'credit') => i.rows.reduce((a, r) => a + toCents(r[k]), 0n);
  const cents = (c: bigint) => `${c < 0n ? '-' : ''}${(c < 0n ? -c : c) / 100n}.${String((c < 0n ? -c : c) % 100n).padStart(2, '0')}`;
  const cells: [Pair, string, boolean][] = [[AL.opening, i.opening, false], [AL.debits, cents(tot('debit')), false], [AL.credits, cents(tot('credit')), false], [closeLab, i.closing, true]];
  const cw = (W - 3 * 8) / 4;
  doc.ensure(52);
  cells.forEach(([lab, v, strong], n) => {
    const x = X + n * (cw + 8);
    doc.rect(x, doc.y, cw, 46, strong ? { fill: i.accent } : { stroke: RULE });
    const color = strong ? '#ffffff' : '#1a1a1a';
    doc.line(lab[0], { x: x + 6, y: doc.y + 4, w: cw - 12, size: 7.5, color: strong ? '#ffffff' : GREY });
    doc.line(lab[1], { x: x + 6, y: doc.y + 15, w: cw - 12, size: 7.5, color: strong ? '#ffffff' : GREY, dir: 'rtl', align: 'start' });
    doc.line(`${money(v)}`, { x: x + 6, y: doc.y + 27, w: cw - 12, size: 11, weight: 700, color, align: 'end' });
  });
  doc.y += 56;
  // movements
  const hd = (a: Pair) => `${a[0]}\n${a[1]}`;
  if (i.rows.length) doc.table({ x: X, w: W, dir: 'ltr', size: 8, headFill: i.accent, headColor: '#ffffff', zebra: '#f7f8fa',
    cols: [{ frac: 1.4, head: hd(AL.docDate) }, { frac: 1.6, head: hd(AL.docNo) }, { frac: 3.4, head: hd(AL.desc) }, { frac: 1.5, head: hd(AL.debit), align: 'end' }, { frac: 1.5, head: hd(AL.credit), align: 'end' }, { frac: 1.7, head: hd(AL.balance), align: 'end' }],
    rows: i.rows.map((r) => [r.date, r.number ?? '', clean(r.memo ?? ''), toCents(r.debit) ? money(r.debit) : '', toCents(r.credit) ? money(r.credit) : '', money(r.balance)]) });
  // what is open and how old
  doc.y += 14; doc.ensure(60);
  doc.line(`${openLab[0]} / ${openLab[1]}`, { x: X, y: doc.y, w: W, size: 9.5, weight: 700, color: i.accent }); doc.y += 16;
  if (!i.open.length) doc.y += doc.text(`${AL.none[0]} / ${AL.none[1]}`, { x: X, y: doc.y, w: W, size: 9, color: GREY });
  else {
    doc.table({ x: X, w: W, dir: 'ltr', size: 8.5, headFill: i.accent, headColor: '#ffffff', zebra: '#f7f8fa',
      cols: [{ frac: 2, head: hd(AL.docNo) }, { frac: 2, head: hd(AL.due) }, { frac: 2, head: hd(AL.amtDue), align: 'end' }, { frac: 1.5, head: hd(AL.overdue), align: 'end' }],
      rows: i.open.map((o) => [o.number, o.dueDate ?? '', money(o.amountDue), o.daysOverdue ? String(o.daysOverdue) : '']) });
    doc.y += 12; doc.ensure(52);
    doc.line(`${AL.aging[0]} / ${AL.aging[1]}`, { x: X, y: doc.y, w: W, size: 8.5, weight: 600, color: i.accent }); doc.y += 14;
    const buckets: [Pair, string][] = [[AL.current, 'current'], [AL.d30, '1-30'], [AL.d60, '31-60'], [AL.d90, '61-90'], [AL.d90p, '90+']];
    const bw = (W - 4 * 6) / 5;
    buckets.forEach(([lab, k], n) => {
      const x = X + n * (bw + 6);
      doc.rect(x, doc.y, bw, 40, { stroke: RULE });
      doc.line(lab[0], { x: x + 5, y: doc.y + 3, w: bw - 10, size: 7, color: GREY });
      doc.line(lab[1], { x: x + 5, y: doc.y + 13, w: bw - 10, size: 7, color: GREY, dir: 'rtl', align: 'start' });
      doc.line(money(i.aging[k] ?? '0.00'), { x: x + 5, y: doc.y + 24, w: bw - 10, size: 9, weight: 700, align: 'end' });
    });
    doc.y += 48;
  }
  noteBlock(doc, i);
  footer(doc, i);
  return doc.save();
}
