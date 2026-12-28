// PDF phase C: the tax documents, drawn on the phase B engine, English and Arabic on one page (the usual Saudi layout):
// the tax invoice (standard), the simplified tax invoice (A4 or an 80 mm receipt), the credit note and the debit note.
// A pure function of its input: the service (src/books/documentPdf.ts) gathers the data, this draws it.
import QRCode from 'qrcode';
import { PdfDoc, pageLabel, type Weight } from './engine.js';
import { AMBER, TINT, banner, cardRow, notice, factsGrid, figureBoxes, footer, header, partyRow, shade, signatureBoxes, stampBlock, topStrip, totalBar, totalRow, type PartyBox, type Pair, type StampImage } from './design.js';
import { amountInWords, amountInWordsOmr } from './words.js';
import { withTaxName } from './taxName.js';
import { addMoney, toCents, type EInvoiceData, type ELine, type VatCode } from '../einvoice/invoiceData.js';

export type TaxKind = 'tax_invoice' | 'simplified_invoice' | 'credit_note' | 'debit_note' | 'quotation' | 'purchase_order';
export interface TaxDocInput {
  kind: TaxKind; paper: 'a4' | '80mm';
  data: EInvoiceData;
  accent: string;                                   // a colour that carries white text
  logo: { bytes: Uint8Array; kind: 'png' | 'jpg' } | null;
  stamp?: StampImage | null;                        // the company's stamp (A4 only, issued documents only; the caller decides)
  showMadeWith: boolean;
  bank: { bankName: string | null; accountName: string | null; iban: string | null; swift: string | null } | null;
  notesEn: string | null; notesAr: string | null; paymentTermsDays: number | null;
  qr: string | null;                                // the base64 QR text to print (none: no code)
  notCleared: boolean;                              // a standard invoice ZATCA has not cleared yet
  /** Lines printed under the time on the 80 mm receipt (the restaurant till's order and table); printed only, never in the XML or the QR. */
  topLines?: { label: Pair; value: string }[];
  extraFields?: { label: string; labelAr: string | null; value: string }[];   // the company's own fields (db/migrations/0116): printed only, never in the XML or the QR
  /** Credit and debit notes: the original invoice's total, and its balance once this note (and the ones before it) are counted. */
  originalTotal?: string | null; balanceAfter?: string | null;
  /** The company's own name for its tax (companies.tax_name): "GST" prints "GST no." and "Total GST". Absent or "VAT": exactly as before. */
  taxName?: string;
  idLabel: 'VAT' | 'TRN';                           // the tax number's name (always VAT in Saudi Arabia)
}

export const TITLES: Record<TaxKind, [string, string]> = {
  tax_invoice: ['Tax Invoice', 'فاتورة ضريبية'], simplified_invoice: ['Simplified Tax Invoice', 'فاتورة ضريبية مبسطة'],
  credit_note: ['Credit Note', 'إشعار دائن'], debit_note: ['Debit Note', 'إشعار مدين'],
  quotation: ['Quotation', 'عرض سعر'], purchase_order: ['Purchase Order', 'أمر شراء'],
};
/** Every label printed, English then Arabic. (Listed in docs/PDF_ARABIC_STRINGS.md for a native speaker.) */
export const L = {
  number: ['Document no.', 'رقم المستند'], issue: ['Issue date', 'تاريخ الإصدار'], time: ['Issue time', 'وقت الإصدار'], supply: ['Supply date', 'تاريخ التوريد'], due: ['Due date', 'تاريخ الاستحقاق'],
  original: ['Original invoice', 'الفاتورة الأصلية'], reason: ['Reason', 'السبب'], terms: ['Payment terms', 'شروط الدفع'], days: ['days', 'يوم'],
  seller: ['Seller', 'البائع'], buyer: ['Buyer', 'المشتري'], vat: ['VAT no.', 'الرقم الضريبي'], trn: ['TRN', 'رقم التسجيل الضريبي'], cr: ['CR no.', 'السجل التجاري'],
  desc: ['Description', 'الوصف'], qty: ['Qty', 'الكمية'], price: ['Unit price', 'سعر الوحدة'], net: ['Net', 'الصافي'], rate: ['VAT %', 'نسبة الضريبة'], vatAmt: ['VAT', 'الضريبة'], total: ['Total', 'الإجمالي'],
  disc: ['Discount', 'الخصم'], totDisc: ['Total discount', 'إجمالي الخصم'],
  totNet: ['Total (excluding VAT)', 'الإجمالي (غير شامل الضريبة)'], totVat: ['Total VAT', 'إجمالي الضريبة'], totGross: ['Total (including VAT)', 'الإجمالي (شامل الضريبة)'],
  prepaid: ['Advance payments deducted', 'الدفعات المقدمة المخصومة'], words: ['Amount in words', 'المبلغ كتابةً'], bank: ['Bank details', 'البيانات البنكية'], iban: ['IBAN', 'رقم الآيبان'],
  notes: ['Notes', 'ملاحظات'], madeWith: ['Created with Nusuh Books', 'أُنشئ بواسطة نصوح بوكس'], qrNote: ['ZATCA QR code', 'رمز هيئة الزكاة والضريبة والجمارك'],
  validUntil: ['Valid until', 'صالح حتى'], delivery: ['Delivery date', 'تاريخ التسليم'], from: ['From', 'من'], preparedFor: ['Prepared for', 'مقدم إلى'], poBuyer: ['Buyer (ordering)', 'المشتري (الطالب)'], supplier: ['Supplier', 'المورد'],
  notCleared: ['Not yet cleared by ZATCA', 'لم تعتمدها الهيئة بعد'], zero: ['Zero-rated', 'نسبة صفرية'], exempt: ['Exempt', 'معفاة'], oos: ['Outside the scope of VAT', 'خارج نطاق الضريبة'],
} as const;

/** 1234567.5 -> "1,234,567.50". Exact (no floating point). */
export function money(v: string): string {
  const c = toCents(v), neg = c < 0n, a = neg ? -c : c;
  return `${neg ? '-' : ''}${(a / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${String(a % 100n).padStart(2, '0')}`;
}
/** "40.000" -> "40", "2.500" -> "2.5". */
export const qtyText = (q: string) => (q.includes('.') ? q.replace(/0+$/, '').replace(/\.$/, '') : q);
/** Arrows and a few other signs the bundled fonts do not have are written in words. */
export const clean = (t: string) => t.replace(/\s*[→⟶➜]\s*/g, ' to ').replace(/\s*[←]\s*/g, ' from ').replace(/[\u200B\u200E\u200F]/g, '');
const lineTotal = (l: ELine) => addMoney(l.net, l.vat);
const rateText = (l: ELine) => `${qtyText(l.vatRate)}%`;
const GREY = '#5b6470', RULE = '#d9dde2';

function exemptions(d: EInvoiceData): { code: string; text: string; kind: VatCode }[] {
  const seen = new Set<string>(), out: { code: string; text: string; kind: VatCode }[] = [];
  for (const l of d.lines) {
    if (l.vatCode === 'standard') continue;
    const e = d.exemption[l.vatCode as Exclude<VatCode, 'standard'>];
    const key = `${l.vatCode}|${e.code}|${e.text}`;
    if (!seen.has(key)) { seen.add(key); out.push({ ...e, kind: l.vatCode }); }
  }
  return out;
}
const L_ = L;
const taxIdLabel = (i: TaxDocInput) => (i.idLabel === 'TRN' ? L.trn : withTaxName(L_, i.taxName).vat);

export async function renderTaxDocument(i: TaxDocInput): Promise<Uint8Array> {
  return i.paper === '80mm' ? receipt(i) : a4(i);
}

// ------------------------------------------------------------------ A4
const SUBTITLES: Record<TaxKind, readonly [string, string]> = {
  tax_invoice: ['Standard invoice · business to business', 'فاتورة قياسية · بين الشركات'],
  simplified_invoice: ['Invoice to a consumer · business to consumer', 'فاتورة للمستهلك'],
  credit_note: ['Tax credit note · reduces the original tax invoice', 'إشعار دائن ضريبي · يخفض قيمة الفاتورة الأصلية'],
  debit_note: ['Tax debit note · adds to the original tax invoice', 'إشعار مدين ضريبي · يزيد قيمة الفاتورة الأصلية'],
  quotation: ['Price offer · not a tax invoice', 'عرض أسعار وليس فاتورة ضريبية'],
  purchase_order: ['Order to supplier · not a tax invoice', 'أمر إلى المورد · وليس فاتورة ضريبية'],
};
const NUMBER_LABEL: Record<TaxKind, readonly [string, string]> = {
  tax_invoice: ['Invoice no.', 'رقم الفاتورة'], simplified_invoice: ['Invoice no.', 'رقم الفاتورة'], credit_note: ['Credit note no.', 'رقم الإشعار'],
  debit_note: ['Debit note no.', 'رقم الإشعار'], quotation: ['Quote no.', 'رقم العرض'], purchase_order: ['PO no.', 'رقم أمر الشراء'],
};
const BAR_LABEL_: Record<TaxKind, readonly [string, string]> = {
  tax_invoice: ['Total amount due (incl. VAT)', 'إجمالي المبلغ المستحق شامل الضريبة'], simplified_invoice: ['Total amount (incl. VAT)', 'إجمالي المبلغ شامل الضريبة'],
  credit_note: ['Total credited (incl. VAT)', 'إجمالي الإشعار شامل الضريبة'], debit_note: ['Total debited (incl. VAT)', 'إجمالي الإشعار شامل الضريبة'],
  quotation: ['Total quoted (incl. VAT)', 'إجمالي العرض شامل الضريبة'], purchase_order: ['Order total (incl. VAT)', 'إجمالي الطلب شامل الضريبة'],
};
const N_ = {
  excl: ['Total (excl. VAT)', 'الإجمالي غير شامل الضريبة'], discount: ['Discount', 'الخصم'], taxable: ['Total taxable amount', 'الإجمالي الخاضع للضريبة'],
  vat: ['Total VAT', 'إجمالي ضريبة القيمة المضافة'], taxableCol: ['Taxable', 'الخاضع'], vatPct: ['VAT %', 'الضريبة'], vatAmt: ['VAT amt', 'مبلغ الضريبة'], itemCol: ['Item', 'الصنف'], unitCol: ['Unit', 'الوحدة'],
  allIn: (cur: string): [string, string] => [`All amounts in ${cur === 'SAR' ? 'Saudi riyals (SAR)' : cur}`, cur === 'SAR' ? 'جميع المبالغ بالريال السعودي' : `جميع المبالغ بـ ${cur}`],
  bankCard: ['Bank transfer', 'التحويل البنكي'], notesCard: ['Notes and terms', 'الملاحظات والشروط'], termsCard: ['Terms', 'الشروط'], reasonCard: ['Reason for issuance', 'سبب الإصدار'],
  payTerms: ['Payment terms', 'شروط الدفع'], origDate: ['Original invoice date', 'تاريخ الفاتورة الأصلية'], origTotal: ['Original invoice total', 'إجمالي الفاتورة الأصلية'],
  creditedBy: ['Credited by this note', 'المخصوم بهذا الإشعار'], addedBy: ['Added by this note', 'المضاف بهذا الإشعار'],
  balCredit: ['Invoice balance after credit', 'رصيد الفاتورة بعد الخصم'], balDebit: ['Invoice balance after debit', 'رصيد الفاتورة بعد الإضافة'],
  acceptedBy: ['Accepted by (name)', 'اسم الموافق'], sigStamp: ['Signature and stamp', 'التوقيع والختم'], date: ['Date', 'التاريخ'],
  preparedBy: ['Prepared by', 'أعدّه'], authorised: ['Authorised signature', 'التوقيع المعتمد'], deliverTo: ['Deliver to', 'موقع التسليم'], buyerSide: ['Buyer', 'المشتري'], supplierSide: ['Supplier', 'المورد'],
  preparedByCard: ['Prepared by', 'مقدم من'], preparedForCard: ['Prepared for', 'مقدم إلى'],
  quoteNotice: ['This is a quotation, not a tax invoice. A tax invoice is issued when the goods or services are supplied.', 'هذا عرض سعر وليس فاتورة ضريبية. تصدر الفاتورة الضريبية عند التوريد.'],
} as const;

async function a4(i: TaxDocInput): Promise<Uint8Array> {
  const L = withTaxName(L_, i.taxName), N = withTaxName(N_, i.taxName), BAR_LABEL = withTaxName(BAR_LABEL_, i.taxName);   // the company's own tax name in every label
  const d = i.data, kind = i.kind, [tEn, tAr] = TITLES[kind];
  const doc = await PdfDoc.create({ title: `${tEn} ${d.number}`, author: d.seller.name, subject: tEn, lang: 'en' });
  await doc.preload();
  const X = doc.margin.left, W = doc.contentW;
  doc.onNewPage = (dd) => { dd.y = dd.margin.top; };
  topStrip(doc, i.accent);
  await header(doc, { nameEn: d.seller.name, nameAr: d.seller.nameAr ?? null, logo: i.logo, accent: i.accent });
  banner(doc, { accent: i.accent, title: [tEn, tAr], sub: SUBTITLES[kind], badge: kind === 'credit_note' ? 'CREDIT' : kind === 'debit_note' ? 'DEBIT' : undefined });

  // ---- the document's facts
  const note = kind === 'credit_note' || kind === 'debit_note';
  const facts: { label: Pair; value: string }[] = [{ label: NUMBER_LABEL[kind], value: d.number }, { label: L.issue, value: d.issueDate }];
  // ZATCA stamps the time of issue on every tax document (it is in the XML and the QR code), so the printed copy shows it beside the date.
  if (kind !== 'quotation' && kind !== 'purchase_order' && d.issueTime) facts.push({ label: L.time, value: d.issueTime });
  if (kind === 'tax_invoice' || kind === 'simplified_invoice' || note) facts.push({ label: L.supply, value: d.supplyEnd && d.supplyEnd !== d.supplyDate ? `${d.supplyDate} to ${d.supplyEnd}` : d.supplyDate });
  if (d.dueDate && kind === 'tax_invoice') facts.push({ label: L.due, value: d.dueDate });
  if (d.dueDate && kind === 'quotation') facts.push({ label: L.validUntil, value: d.dueDate });
  if (d.dueDate && kind === 'purchase_order') facts.push({ label: L.delivery, value: d.dueDate });
  if (d.original) { facts.push({ label: L.original, value: d.original.number }); facts.push({ label: N.origDate, value: d.original.issueDate }); }
  if (i.paymentTermsDays != null && (kind === 'tax_invoice' || kind === 'quotation' || kind === 'purchase_order'))
    facts.push({ label: N.payTerms, value: `Net ${i.paymentTermsDays} · ${i.paymentTermsDays} ${L.days[1]}` });
  if (kind === 'purchase_order') facts.push({ label: ['Currency', 'العملة'], value: d.currency });
  for (const x of i.extraFields ?? []) facts.push({ label: [clean(x.label), clean(x.labelAr ?? x.label)], value: clean(x.value).slice(0, 80) });
  factsGrid(doc, facts);

  // ---- the parties
  const idl = taxIdLabel(i);
  const box = (title: Pair, p: EInvoiceData['seller'] | null): PartyBox => {
    const ids: PartyBox['ids'] = [];
    if (p?.vatNumber) ids.push({ label: idl, value: p.vatNumber });
    if (p?.crNumber) ids.push({ label: L.cr, value: p.crNumber });
    const addr = p ? [[p.building, p.street].filter(Boolean).join(' '), p.district, [p.city, p.postalCode].filter(Boolean).join(' '), p.country].filter(Boolean).join(', ') : '';
    return { title, name: p?.name ?? '—', nameAr: p?.nameAr ?? null, address: addr || null, ids };
  };
  if (kind === 'purchase_order') partyRow(doc, box(N.supplierSide, d.buyer), box(N.buyerSide, d.seller), i.accent);
  else if (kind === 'quotation') partyRow(doc, box(N.preparedByCard, d.seller), box(N.preparedForCard, d.buyer), i.accent);
  else partyRow(doc, box(L.seller, d.seller), box(L.buyer, d.buyer), i.accent);
  if (kind === 'purchase_order') {
    const a = box(N.buyerSide, d.seller).address;
    cardRow(doc, [{ title: N.deliverTo, en: [d.seller.name, a].filter(Boolean).join(' · '), ar: d.seller.nameAr ?? null, fill: TINT }], i.accent);
  }
  if (note && d.reason) cardRow(doc, [{ title: N.reasonCard, en: d.reason, fill: AMBER, titleColor: '#8a5a00' }], i.accent);

  // ---- the lines
  const allIn = N.allIn(d.currency);
  doc.line(allIn[0], { x: X, y: doc.y, w: W / 2, size: 8, color: GREY });
  doc.line(allIn[1], { x: X + W / 2, y: doc.y, w: W / 2, size: 8, color: GREY, dir: 'rtl', align: 'start' });
  doc.y += 14;
  const hd = (a: readonly [string, string]) => `${a[0]}\n${a[1]}`;
  const discOf = (l: ELine) => l.discount ?? '0.00';
  const discTotal = addMoney(...d.lines.map(discOf));
  const anyDisc = Number(discTotal) > 0;
  const showDisc = kind === 'tax_invoice' || kind === 'credit_note' || kind === 'debit_note' || kind === 'quotation' || anyDisc;
  const money0 = (v: string) => money(v);
  const anyUnit = d.lines.some((l) => l.unit);
  const cols: { frac: number; head: string; align?: 'end' }[] = [{ frac: 0.5, head: '#\nم' }, { frac: 3.9, head: hd(kind === 'purchase_order' ? N.itemCol : L.desc) }, ...(anyUnit ? [{ frac: 1.2, head: hd(N.unitCol) }] : []), { frac: 1, head: hd(L.qty), align: 'end' as const }, { frac: 1.6, head: hd(L.price), align: 'end' }];
  if (showDisc) cols.push({ frac: 1.4, head: hd(N.discount), align: 'end' });
  cols.push({ frac: 1.6, head: hd(N.taxableCol), align: 'end' }, { frac: 1.4, head: hd(N.vatPct), align: 'end' }, { frac: 1.5, head: hd(N.vatAmt), align: 'end' }, { frac: 1.7, head: hd(kind === 'simplified_invoice' ? ['Total incl. VAT', 'الإجمالي'] : L.total), align: 'end' });
  doc.table({
    x: X, w: W, dir: 'ltr', size: 8.5, headFill: shade(i.accent, 0.75), headColor: '#ffffff', zebra: '#f7f8fa', cols,
    rows: d.lines.map((l) => [String(l.no), clean(l.descriptionAr ? `${l.description}\n${l.descriptionAr}` : l.description), ...(anyUnit ? [l.unit ?? ''] : []), qtyText(l.quantity), money0(l.unitPrice), ...(showDisc ? [money0(discOf(l))] : []), money0(l.net), rateText(l), money0(l.vat), money0(lineTotal(l))]),
  });
  doc.y += 12;

  // ---- amount in words and the QR on the left, the totals on the right
  const tw = 250, tx0 = X + W - tw, leftW = W - tw - 14, qrSize = 84;
  doc.ensure(150);
  const rowTop = doc.y;
  let wordsX = X, wordsW = leftW;
  if (i.qr) {
    const png = await QRCode.toBuffer(i.qr, { errorCorrectionLevel: 'M', margin: 1, width: 360 });
    doc.rect(X, rowTop, qrSize + 4, qrSize + 34, { stroke: RULE, radius: 8 });
    await doc.image(png, 'png', X + 2, rowTop + 4, qrSize, qrSize);
    doc.line(L.qrNote[0], { x: X, y: rowTop + qrSize + 8, w: qrSize + 4, size: 6.5, color: GREY, align: 'center' });
    doc.line(L.qrNote[1], { x: X, y: rowTop + qrSize + 19, w: qrSize + 4, size: 6.5, color: GREY, align: 'center', dir: 'rtl' });
    if (i.notCleared) doc.line(`${L.notCleared[0]} / ${L.notCleared[1]}`, { x: X, y: rowTop + qrSize + 38, w: leftW, size: 7.5, weight: 700, color: '#b42318' });
    wordsX = X + qrSize + 18; wordsW = leftW - qrSize - 18;
  }
  const trow = (lab: Pair, v: string) => totalRow(doc, tx0, tw, lab, money0(v));
  doc.y = rowTop;
  const netExcl = addMoney(d.netTotal, discTotal);
  if (showDisc) { trow(N.excl, netExcl); trow(N.discount, discTotal); trow(N.taxable, d.netTotal); } else trow(N.excl, d.netTotal);
  const rates = [...new Set(d.lines.filter((l) => l.vatCode === 'standard').map((l) => qtyText(l.vatRate)))];
  trow([`${N.vat[0]}${rates.length === 1 ? ` (${rates[0]}%)` : ''}`, N.vat[1]], d.vatTotal);
  let payable = d.grossTotal;
  if (d.prepayments?.length) {
    const pre = addMoney(...d.prepayments.map((p) => addMoney(p.net, p.vat)));
    trow(L.totGross, d.grossTotal); trow(L.prepaid, pre);
    payable = addMoney(d.grossTotal, `-${pre}`);
    totalBar(doc, tx0, tw, i.accent, ['Amount due', 'المبلغ المستحق'], d.currency, money0(payable));
  } else totalBar(doc, tx0, tw, i.accent, BAR_LABEL[kind], d.currency, money0(payable));
  const totalsBottom = doc.y;
  if (d.currency === 'SAR' || d.currency === 'OMR') {
    const cents = BigInt(toCents(payable).toString());
    if (cents >= 0n) {
      const en = d.currency === 'OMR' ? amountInWordsOmr(payable, 'en') : amountInWords(cents, 'en'), ar = d.currency === 'OMR' ? amountInWordsOmr(payable, 'ar') : amountInWords(cents, 'ar');
      let wy = rowTop + 4;
      doc.line(L.words[0], { x: wordsX, y: wy, w: wordsW, size: 8.5, weight: 700, color: shade(i.accent, 0.85) });
      doc.line(L.words[1], { x: wordsX, y: wy, w: wordsW, size: 8.5, weight: 700, color: shade(i.accent, 0.85), dir: 'rtl', align: 'start' });
      wy += 16;
      wy += doc.text(en, { x: wordsX, y: wy, w: wordsW, size: 9 }) + 4;
      doc.text(ar, { x: wordsX, y: wy, w: wordsW, size: 9.5, dir: 'rtl', align: 'start' });
    }
  }
  doc.y = Math.max(totalsBottom, rowTop + (i.qr ? qrSize + 36 : 0)) + 8;

  // ---- why a line has no VAT
  for (const e of exemptions(d)) {
    const lab = e.kind === 'zero' ? L.zero : e.kind === 'exempt' ? L.exempt : L.oos;
    doc.y += doc.text(`${lab[0]} / ${lab[1]}: ${e.code}${e.text ? ` — ${e.text}` : ''}`, { x: X, y: doc.y, w: W, size: 8.5, color: GREY }) + 2;
  }

  // ---- credit and debit notes: what it does to the original invoice
  if (note && i.originalTotal) {
    const credit = kind === 'credit_note';
    const gross = d.grossTotal;
    const bal = i.balanceAfter ?? addMoney(i.originalTotal, credit ? `-${gross}` : gross);
    figureBoxes(doc, [
      { label: N.origTotal, value: money0(i.originalTotal) },
      { label: credit ? N.creditedBy : N.addedBy, value: `${credit ? '− ' : '+ '}${money0(gross)}` },
      { label: credit ? N.balCredit : N.balDebit, value: money0(bal), dark: true },
    ], i.accent);
  }

  // ---- bank details and notes
  const bank = i.bank && (i.bank.iban || i.bank.bankName)
    ? [i.bank.bankName, i.bank.accountName, i.bank.iban ? `${L.iban[0]}: ${i.bank.iban}` : null, i.bank.swift ? `SWIFT: ${i.bank.swift}` : null].filter(Boolean).join('\n') : null;
  if (kind === 'quotation' || kind === 'purchase_order') {
    cardRow(doc, [{ title: N.termsCard, en: i.notesEn, ar: i.notesAr }, { title: N.bankCard, en: bank }], i.accent);
  } else {
    cardRow(doc, [{ title: N.bankCard, en: bank }, { title: N.notesCard, en: i.notesEn, ar: i.notesAr }], i.accent);
  }
  if (kind === 'quotation') {
    signatureBoxes(doc, [N.acceptedBy, N.sigStamp, N.date], i.accent);
    notice(doc, { en: N.quoteNotice[0], ar: N.quoteNotice[1], accent: i.accent });
  }
  if (kind === 'purchase_order') signatureBoxes(doc, [N.preparedBy, N.authorised, N.date], i.accent);

  if (i.stamp) await stampBlock(doc, i.stamp);
  footer(doc, { left: `${d.seller.name}${d.seller.vatNumber ? ` · ${taxIdLabel(i)[0]} ${d.seller.vatNumber}` : ''}`, madeWith: i.showMadeWith ? L.madeWith : null });
  return doc.save();
}

// ------------------------------------------------------------------ 80 mm receipt (the simplified tax invoice)
async function receipt(i: TaxDocInput): Promise<Uint8Array> {
  // draw once on a tall page to measure, then again on a page exactly as tall as the content
  const first = await drawReceipt(i, 3000);
  return (await drawReceipt(i, Math.ceil(first.used + 14))).bytes;
}
async function drawReceipt(i: TaxDocInput, height: number): Promise<{ bytes: Uint8Array; used: number }> {
  const L = withTaxName(L_, i.taxName), N = withTaxName(N_, i.taxName), BAR_LABEL = withTaxName(BAR_LABEL_, i.taxName);   // the company's own tax name in every label
  const d = i.data, [tEn, tAr] = TITLES[i.kind], w80 = 226.77;
  const doc = await PdfDoc.create({ title: `${tEn} ${d.number}`, author: d.seller.name, subject: tEn, lang: 'en', size: { w: w80, h: height }, margin: { top: 10, bottom: 10, left: 10, right: 10 } });
  await doc.preload();
  const X = doc.margin.left, W = doc.contentW;
  const center = (t: string, size: number, weight: Weight = 400, dir: 'ltr' | 'rtl' = 'ltr', color?: string) => { doc.y += doc.text(t, { x: X, y: doc.y, w: W, size, weight, dir, align: 'center', color }) + 1; };
  if (i.logo) {
    const png = await doc.pdf[i.logo.kind === 'png' ? 'embedPng' : 'embedJpg'](i.logo.bytes);
    const s = Math.min(W * 0.6 / png.width, 40 / png.height, 1), lw = png.width * s, lh = png.height * s;
    await doc.image(i.logo.bytes, i.logo.kind, X + (W - lw) / 2, doc.y, lw, lh); doc.y += lh + 4;
  }
  center(d.seller.name, 10, 700, 'ltr', i.accent);
  if (d.seller.nameAr) center(d.seller.nameAr, 10, 700, 'rtl', i.accent);
  if (d.seller.vatNumber) center(`${taxIdLabel(i)[0]} / ${taxIdLabel(i)[1]}: ${d.seller.vatNumber}`, 7.5);
  const addr = [d.seller.street, d.seller.district, d.seller.city].filter(Boolean).join(', ');
  if (addr) center(addr, 7, 400, 'ltr', GREY);
  doc.y += 3; doc.hline(X, X + W, doc.y, { color: RULE }); doc.y += 4;
  center(tEn, 10.5, 700); center(tAr, 10.5, 700, 'rtl');
  doc.y += 2;
  const kv = (lab: readonly [string, string], v: string) => {
    doc.line(lab[0], { x: X, y: doc.y, w: W * 0.4, size: 7.5, color: GREY });
    doc.line(v, { x: X + W * 0.3, y: doc.y, w: W * 0.4, size: 8, weight: 600, align: 'center' });
    doc.line(lab[1], { x: X + W * 0.6, y: doc.y, w: W * 0.4, size: 7.5, color: GREY, dir: 'rtl', align: 'start' });
    doc.y += 11;
  };
  kv(L.number, d.number); kv(L.issue, d.issueDate); kv(L.time, d.issueTime);
  for (const t of i.topLines ?? []) kv(t.label, t.value);
  if (d.original) kv(L.original, d.original.number);
  if (d.buyer) { doc.y += 2; doc.y += doc.text(`${L.buyer[0]} / ${L.buyer[1]}: ${d.buyer.name}`, { x: X, y: doc.y, w: W, size: 8 }); }
  doc.y += 3; doc.hline(X, X + W, doc.y, { color: RULE }); doc.y += 4;
  for (const l of d.lines) {
    doc.y += doc.text(clean(l.description), { x: X, y: doc.y, w: W, size: 8.5, weight: 600 });
    if (l.descriptionAr) doc.y += doc.text(clean(l.descriptionAr), { x: X, y: doc.y, w: W, size: 8, dir: 'rtl', align: 'end' });
    doc.line(`${qtyText(l.quantity)}${l.unit ? ` ${clean(l.unit)}` : ''} × ${money(l.unitPrice)}${l.discount && Number(l.discount) > 0 ? `  − ${money(l.discount)}` : ''}  (${rateText(l)})`, { x: X, y: doc.y, w: W * 0.65, size: 7.5, color: GREY });
    doc.line(money(lineTotal(l)), { x: X + W * 0.55, y: doc.y, w: W * 0.45, size: 8.5, weight: 700, align: 'end' });
    doc.y += 13;
  }
  doc.hline(X, X + W, doc.y, { color: RULE }); doc.y += 4;
  const tr = (lab: readonly [string, string], v: string, strong = false) => {
    if (strong) {
      // the amount to pay sits on a dark bar, as on the A4 documents
      doc.y += 3;
      doc.rect(X, doc.y, W, 30, { fill: shade(i.accent, 0.5), radius: 7 });
      doc.line(lab[0], { x: X + 8, y: doc.y + 3, w: W * 0.5, size: 8, weight: 700, color: '#ffffff' });
      doc.line(lab[1], { x: X + 8, y: doc.y + 15, w: W * 0.5, size: 7, color: '#cfe6e1', dir: 'rtl', align: 'start' });
      doc.line(`${d.currency} ${money(v)}`, { x: X + W * 0.4, y: doc.y + 7, w: W * 0.6 - 8, size: 11, weight: 700, color: '#ffffff', align: 'end' });
      doc.y += 36;
      return;
    }
    doc.line(lab[0], { x: X, y: doc.y, w: W * 0.55, size: 7.5, weight: 400 });
    doc.line(`${money(v)} ${d.currency}`, { x: X + W * 0.45, y: doc.y, w: W * 0.55, size: 8, weight: 700, align: 'end' });
    doc.y += 10;
    doc.line(lab[1], { x: X, y: doc.y, w: W * 0.55, size: 6.5, color: GREY });
    doc.y += 11;
  };
  tr(L.totNet, d.netTotal); tr(L.totVat, d.vatTotal); tr(L.totGross, d.grossTotal, true);
  for (const e of exemptions(d)) { const lab = e.kind === 'zero' ? L.zero : e.kind === 'exempt' ? L.exempt : L.oos; doc.y += doc.text(`${lab[0]} / ${lab[1]}: ${e.code}`, { x: X, y: doc.y, w: W, size: 6.5, color: GREY }); }
  if (i.qr) {
    const q = Math.min(W * 0.62, 120), png = await QRCode.toBuffer(i.qr, { errorCorrectionLevel: 'M', margin: 1, width: 360 });
    doc.y += 6; await doc.image(png, 'png', X + (W - q) / 2, doc.y, q, q); doc.y += q + 2;
    center(`${L.qrNote[0]} / ${L.qrNote[1]}`, 6.5, 400, 'ltr', GREY);
  }
  if (i.notesEn) center(i.notesEn, 7, 400, 'ltr', GREY);
  if (i.notesAr) center(i.notesAr, 7.5, 400, 'rtl', GREY);
  if (i.showMadeWith) center(`${L.madeWith[0]} · ${L.madeWith[1]}`, 6.5, 400, 'ltr', GREY);
  return { bytes: await doc.save(), used: doc.y };
}
