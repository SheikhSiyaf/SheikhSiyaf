// PDF phase D: the payment receipt (or payment voucher) and the statement of account, on the phase B engine, English and Arabic on one page.
// Pure functions of their input; src/books/documentPdf.ts gathers the data.
import { PdfDoc } from './engine.js';
import { banner, cardRow, factsGrid, figureBoxes, footer, header, partyRow, shade, signatureBoxes, stampBlock, tint, topStrip, totalBar, GREY as G2, RULE as R2, type PartyBox, type StampImage } from './design.js';
import { amountInWords, amountInWordsOmr } from './words.js';
import { money, clean } from './taxDocument.js';
import { withTaxName } from './taxName.js';
import { toCents } from '../einvoice/invoiceData.js';

const GREY = G2, RULE = R2, RED = '#b42318';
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

interface Brand { taxName?: string; sellerName: string; sellerNameAr: string | null; vatNumber: string | null; accent: string; logo: { bytes: Uint8Array; kind: 'png' | 'jpg' } | null; showMadeWith: boolean; notesEn: string | null; notesAr: string | null; stamp?: StampImage | null }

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
  topStrip(doc, i.accent);
  await header(doc, { nameEn: i.sellerName, nameAr: i.sellerNameAr, logo: i.logo, accent: i.accent });
  banner(doc, { accent: i.accent, title, sub: customerSide ? ['Acknowledgement of payment · not a tax invoice', 'إقرار باستلام دفعة · وليس فاتورة ضريبية'] : ['Record of a payment made · not a tax invoice', 'سجل دفعة مدفوعة · وليس فاتورة ضريبية'] });
  const m = AL.methods[i.method] ?? AL.methods.other!;
  const facts: { label: Pair; value: string }[] = [{ label: AL.number, value: i.number }, { label: AL.date, value: i.date }, { label: AL.method, value: `${m[0]} · ${m[1]}` }];
  if (i.reference) facts.push({ label: AL.ref, value: i.reference });
  facts.push({ label: ['Currency', 'العملة'], value: i.currency });
  if (i.accountName) facts.push({ label: AL.account, value: i.accountName });
  factsGrid(doc, facts);
  const ours: PartyBox = { title: customerSide ? ['Received by', 'المستلم'] : ['Paid by', 'الدافع'], name: i.sellerName, nameAr: i.sellerNameAr, address: null, ids: i.vatNumber ? [{ label: withTaxName(AL.vat, i.taxName), value: i.vatNumber }] : [] };
  const theirs: PartyBox = { title: customerSide ? AL.receivedFrom : AL.paidTo, name: i.party.name, nameAr: i.party.nameAr, address: null, ids: i.party.vatNumber ? [{ label: withTaxName(AL.vat, i.taxName), value: i.party.vatNumber }] : [] };
  partyRow(doc, ours, theirs, i.accent);
  // the amount, with the words beside it
  doc.ensure(70);
  const ay = doc.y;
  doc.rect(X, ay, W, 62, { fill: shade(i.accent, 0.5), radius: 10 });
  doc.line(customerSide ? 'Amount received' : 'Amount paid', { x: X + 16, y: ay + 8, w: W / 2 - 30, size: 8.5, color: '#cfe6e1' });
  doc.line(customerSide ? 'المبلغ المستلم' : 'المبلغ المدفوع', { x: X + 16, y: ay + 8, w: W / 2 - 30, size: 8.5, color: '#cfe6e1', dir: 'rtl', align: 'end' });
  doc.line(i.currency, { x: X + 16, y: ay + 30, w: 40, size: 10, weight: 600, color: '#cfe6e1' });
  doc.line(money(i.amount), { x: X + 52, y: ay + 22, w: 190, size: 24, weight: 700, color: '#ffffff' });
  if ((i.currency === 'SAR' || i.currency === 'OMR') && toCents(i.amount) > 0n) {
    const c = toCents(i.amount);
    const words = (lang: 'en' | 'ar') => (i.currency === 'OMR' ? amountInWordsOmr(i.amount, lang) : amountInWords(c, lang));
    doc.text(words('en'), { x: X + W / 2 + 20, y: ay + 12, w: W / 2 - 36, size: 8.5, color: '#ffffff', align: 'end', maxLines: 2 });
    doc.text(words('ar'), { x: X + W / 2 + 20, y: ay + 36, w: W / 2 - 36, size: 9, color: '#ffffff', dir: 'rtl', align: 'start', maxLines: 2 });
  }
  doc.y = ay + 72;
  if (i.allocations.length) {
    doc.line(`${AL.applied[0]} · ${AL.applied[1]}`, { x: X, y: doc.y, w: W, size: 8, color: GREY }); doc.y += 14;
    const hd = (a: Pair) => `${a[0]}\n${a[1]}`;
    doc.table({ x: X, w: W, dir: 'ltr', size: 8.5, headFill: shade(i.accent, 0.75), headColor: '#ffffff', zebra: '#f7f8fa',
      cols: [{ frac: 2, head: hd(AL.docNo) }, { frac: 1.5, head: hd(AL.docDate) }, { frac: 2, head: hd(AL.docTotal), align: 'end' }, { frac: 2, head: hd(AL.appliedAmt), align: 'end' }],
      rows: i.allocations.map((a) => [a.number, a.issueDate, money(a.total), money(a.applied)]) });
    doc.y += 8;
  }
  if (toCents(i.unallocated) > 0n) {
    doc.ensure(50);
    totalBar(doc, X + W - 250, 250, i.accent, AL.unallocated, i.currency, money(i.unallocated));
    doc.y += 4;
  }
  cardRow(doc, [{ title: ['Notes and terms', 'الملاحظات والشروط'], en: i.notesEn ?? 'This receipt confirms payment only. Tax invoices, credit notes and debit notes are issued as separate documents.', ar: i.notesAr ?? 'يؤكد هذا السند استلام الدفعة فقط. تصدر الفواتير الضريبية وإشعارات الدائن والمدين كمستندات منفصلة.' }], i.accent);
  signatureBoxes(doc, customerSide ? [['Received by (signature and stamp)', 'المستلم (التوقيع والختم)'], ['Paid by (name and signature)', 'الدافع (الاسم والتوقيع)']] : [['Paid by (signature and stamp)', 'الدافع (التوقيع والختم)'], ['Received by (name and signature)', 'المستلم (الاسم والتوقيع)']], i.accent);
  if (i.stamp) await stampBlock(doc, i.stamp);
  footer(doc, { left: `${i.sellerName}${i.vatNumber ? ` · ${withTaxName(AL.vat, i.taxName)[0]} ${i.vatNumber}` : ''}`, madeWith: i.showMadeWith ? AL.madeWith : null });
  if (i.voided) doc.eachPage((page) => {
    doc.rect(X + W - 150, 128, 150, 30, { stroke: RED, lineWidth: 2 }, page);
    doc.line(`${AL.voided[0]} · ${AL.voided[1]}`, { x: X + W - 150, y: 135, w: 150, size: 11, weight: 700, color: RED, align: 'center' }, page);
  });
  return doc.save();
}

// ------------------------------------------------------------------ the statement
/** The label of each ageing column, English and Arabic. */
const AGE_LABEL: Record<string, Pair> = {
  current: ['Not yet due', 'غير مستحق'], '1-30': ['1–30 days', '1–30 يوماً'], '31-60': ['31–60 days', '31–60 يوماً'], '61-90': ['61–90 days', '61–90 يوماً'], '90+': ['Over 90 days', 'أكثر من 90 يوماً'],
  '1-60': ['1–60 days', '1–60 يوماً'], '91-180': ['91–180 days', '91–180 يوماً'], '181-365': ['181–365 days', '181–365 يوماً'], '365+': ['Over 365 days', 'أكثر من 365 يوماً'],
};
export interface StatementInput extends Brand {
  currency: string; from: string; to: string; printedOn: string;
  party?: 'customer' | 'supplier';   // a supplier's statement says what we owe them and lists open bills
  customer: { name: string; nameAr: string | null; vatNumber: string | null };
  opening: string; closing: string;
  rows: { date: string; number: string | null; memo: string | null; debit: string; credit: string; balance: string }[];
  open: { number: string; dueDate: string | null; amountDue: string; daysOverdue: number }[];
  aging: Record<string, string>;
  /** The ageing columns in order (a view of the statement); the usual five when absent. */
  agingKeys?: string[];
}
export async function renderStatement(i: StatementInput): Promise<Uint8Array> {
  const doc = await PdfDoc.create({ title: `${AL.statement[0]} ${i.to}`, author: i.sellerName, subject: AL.statement[0], lang: 'en' });
  await doc.preload();
  const X = doc.margin.left, W = doc.contentW;
  doc.onNewPage = (d) => { d.y = d.margin.top; };
  const sup = i.party === 'supplier';
  topStrip(doc, i.accent);
  await header(doc, { nameEn: i.sellerName, nameAr: i.sellerNameAr, logo: i.logo, accent: i.accent });
  banner(doc, { accent: i.accent, title: AL.statement, sub: [`${i.from} to ${i.to}`, 'كشف بحركة الحساب خلال الفترة'] });
  factsGrid(doc, [{ label: ['Statement date', 'تاريخ الكشف'], value: i.printedOn }, { label: AL.period, value: `${i.from} to ${i.to}` }, { label: ['Currency', 'العملة'], value: i.currency }]);
  const ours: PartyBox = { title: ['From', 'من'], name: i.sellerName, nameAr: i.sellerNameAr, address: null, ids: i.vatNumber ? [{ label: withTaxName(AL.vat, i.taxName), value: i.vatNumber }] : [] };
  const theirs: PartyBox = { title: sup ? ['Supplier', 'المورد'] : AL.customer, name: i.customer.name, nameAr: i.customer.nameAr, address: null, ids: i.customer.vatNumber ? [{ label: withTaxName(AL.vat, i.taxName), value: i.customer.vatNumber }] : [] };
  partyRow(doc, ours, theirs, i.accent);
  const closeLab: Pair = sup ? ['Balance we owe', 'الرصيد المستحق للمورد'] : ['Closing balance', 'الرصيد الختامي'];
  const openLab: Pair = sup ? ['Open bills', 'فواتير الشراء المفتوحة'] : AL.openInv;
  const tot = (k: 'debit' | 'credit') => i.rows.reduce((a, r) => a + toCents(r[k]), 0n);
  const cents = (c: bigint) => `${c < 0n ? '-' : ''}${(c < 0n ? -c : c) / 100n}.${String((c < 0n ? -c : c) % 100n).padStart(2, '0')}`;
  figureBoxes(doc, [
    { label: AL.opening, value: money(i.opening) },
    { label: sup ? ['Bills and debits', 'فواتير ومدين'] : ['Invoiced and debits', 'فواتير ومدين'], value: money(cents(tot('debit'))) },
    { label: sup ? ['Payments and credits', 'دفعات ودائن'] : ['Payments and credits', 'دفعات ودائن'], value: money(cents(tot('credit'))) },
    { label: closeLab, value: money(i.closing), dark: true },
  ], i.accent);
  const hd = (a: Pair) => `${a[0]}\n${a[1]}`;
  const head = shade(i.accent, 0.75);
  if (i.rows.length) doc.table({ x: X, w: W, dir: 'ltr', size: 8, headFill: head, headColor: '#ffffff', zebra: '#f7f8fa',
    cols: [{ frac: 1.4, head: hd(AL.docDate) }, { frac: 1.6, head: hd(AL.docNo) }, { frac: 3.4, head: hd(AL.desc) }, { frac: 1.5, head: hd(AL.debit), align: 'end' }, { frac: 1.5, head: hd(AL.credit), align: 'end' }, { frac: 1.7, head: hd(AL.balance), align: 'end' }],
    rows: i.rows.map((r) => [r.date, r.number ?? '', clean(r.memo ?? ''), toCents(r.debit) ? money(r.debit) : '', toCents(r.credit) ? money(r.credit) : '', money(r.balance)]) });
  doc.y += 14; doc.ensure(60);
  doc.line(`${openLab[0]} · ${openLab[1]}`, { x: X, y: doc.y, w: W, size: 9.5, weight: 700, color: shade(i.accent, 0.85) }); doc.y += 16;
  if (!i.open.length) doc.y += doc.text(`${AL.none[0]} / ${AL.none[1]}`, { x: X, y: doc.y, w: W, size: 9, color: GREY });
  else {
    doc.table({ x: X, w: W, dir: 'ltr', size: 8.5, headFill: head, headColor: '#ffffff', zebra: '#f7f8fa',
      cols: [{ frac: 2, head: hd(AL.docNo) }, { frac: 2, head: hd(AL.due) }, { frac: 2, head: hd(AL.amtDue), align: 'end' }, { frac: 1.5, head: hd(AL.overdue), align: 'end' }],
      rows: i.open.map((o) => [o.number, o.dueDate ?? '', money(o.amountDue), o.daysOverdue ? String(o.daysOverdue) : '']) });
    doc.y += 12; doc.ensure(58);
    const keys = i.agingKeys ?? ['current', '1-30', '31-60', '61-90', '90+'];
    const buckets: [Pair, string][] = keys.map((k) => [AGE_LABEL[k] ?? [k, k], k]);
    const n = buckets.length + 1, small = n > 6, bw = (W - (n - 1) * 6) / n, y = doc.y, ls = small ? 6.5 : 7;
    buckets.forEach(([lab, k], idx) => {
      const x = X + idx * (bw + 6);
      doc.rect(x, y, bw, 48, { stroke: RULE, radius: 6 });
      doc.line(lab[0], { x: x + 5, y: y + 5, w: bw - 10, size: ls, color: GREY });
      doc.line(lab[1], { x: x + 5, y: y + 16, w: bw - 10, size: ls, color: GREY, dir: 'rtl', align: 'start' });
      doc.line(money(i.aging[k] ?? '0.00'), { x: x + 5, y: y + 29, w: bw - 10, size: small ? 8.5 : 9.5, weight: 700 });
    });
    const dx = X + buckets.length * (bw + 6);
    doc.rect(dx, y, bw, 48, { fill: tint(i.accent, 0.16), radius: 6 });
    doc.line('Total due', { x: dx + 5, y: y + 5, w: bw - 10, size: ls, color: GREY });
    doc.line('إجمالي المستحق', { x: dx + 5, y: y + 16, w: bw - 10, size: ls, color: GREY, dir: 'rtl', align: 'start' });
    doc.line(money(i.closing), { x: dx + 5, y: y + 29, w: bw - 10, size: small ? 8.5 : 9.5, weight: 700 });
    doc.y = y + 56;
  }
  cardRow(doc, [{ title: ['Notes and terms', 'الملاحظات والشروط'], en: i.notesEn, ar: i.notesAr }], i.accent);
  if (i.stamp) await stampBlock(doc, i.stamp);
  footer(doc, { left: `${i.sellerName}${i.vatNumber ? ` · ${withTaxName(AL.vat, i.taxName)[0]} ${i.vatNumber}` : ''}`, madeWith: i.showMadeWith ? AL.madeWith : null });
  return doc.save();
}
