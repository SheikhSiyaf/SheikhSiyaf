// PDF phase C: the tax documents, drawn on the phase B engine, English and Arabic on one page (the usual Saudi layout):
// the tax invoice (standard), the simplified tax invoice (A4 or an 80 mm receipt), the credit note and the debit note.
// A pure function of its input: the service (src/books/documentPdf.ts) gathers the data, this draws it.
import QRCode from 'qrcode';
import { PdfDoc, pageLabel, type Weight } from './engine.js';
import { amountInWords } from './words.js';
import { addMoney, toCents, type EInvoiceData, type ELine, type VatCode } from '../einvoice/invoiceData.js';

export type TaxKind = 'tax_invoice' | 'simplified_invoice' | 'credit_note' | 'debit_note' | 'quotation' | 'purchase_order';
export interface TaxDocInput {
  kind: TaxKind; paper: 'a4' | '80mm';
  data: EInvoiceData;
  accent: string;                                   // a colour that carries white text
  logo: { bytes: Uint8Array; kind: 'png' | 'jpg' } | null;
  showMadeWith: boolean;
  bank: { bankName: string | null; accountName: string | null; iban: string | null; swift: string | null } | null;
  notesEn: string | null; notesAr: string | null; paymentTermsDays: number | null;
  qr: string | null;                                // the base64 QR text to print (none: no code)
  notCleared: boolean;                              // a standard invoice ZATCA has not cleared yet
  extraFields?: { label: string; labelAr: string | null; value: string }[];   // the company's own fields (db/migrations/0116): printed only, never in the XML or the QR
  idLabel: 'VAT' | 'TRN';                           // the tax number's name (always VAT in Saudi Arabia)
}

export const TITLES: Record<TaxKind, [string, string]> = {
  tax_invoice: ['Tax Invoice', 'فاتورة ضريبية'], simplified_invoice: ['Simplified Tax Invoice', 'فاتورة ضريبية مبسطة'],
  credit_note: ['Credit Note', 'إشعار دائن'], debit_note: ['Debit Note', 'إشعار مدين'],
  quotation: ['Quotation', 'عرض سعر'], purchase_order: ['Purchase Order', 'أمر شراء'],
};
/** Every label printed, English then Arabic. (Listed in docs/PDF_ARABIC_STRINGS.md for a native speaker.) */
export const L = {
  number: ['Document no.', 'رقم المستند'], issue: ['Issue date', 'تاريخ الإصدار'], time: ['Time', 'الوقت'], supply: ['Supply date', 'تاريخ التوريد'], due: ['Due date', 'تاريخ الاستحقاق'],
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
const taxIdLabel = (i: TaxDocInput) => (i.idLabel === 'TRN' ? L.trn : L.vat);

export async function renderTaxDocument(i: TaxDocInput): Promise<Uint8Array> {
  return i.paper === '80mm' ? receipt(i) : a4(i);
}

// ------------------------------------------------------------------ A4
async function a4(i: TaxDocInput): Promise<Uint8Array> {
  const d = i.data, [tEn, tAr] = TITLES[i.kind];
  const doc = await PdfDoc.create({ title: `${tEn} ${d.number}`, author: d.seller.name, subject: tEn, lang: 'en' });
  await doc.preload();
  const X = doc.margin.left, W = doc.contentW, half = (W - 12) / 2;
  const top = doc.y;
  let leftH = 0, logoH = 0;
  if (i.logo) {
    const png = await doc.pdf[i.logo.kind === 'png' ? 'embedPng' : 'embedJpg'](i.logo.bytes);
    const scale = Math.min(150 / png.width, 56 / png.height, 1), lw = png.width * scale;
    logoH = png.height * scale;
    await doc.image(i.logo.bytes, i.logo.kind, X, top, lw, logoH);
  }
  return body();

  async function body(): Promise<Uint8Array> {
    // company name beside/below the logo
    const nameY = top + (logoH ? logoH + 4 : 0);
    const nameH = doc.text(d.seller.name, { x: X, y: nameY, w: half, size: 12, weight: 700, color: i.accent });
    const nameArH = d.seller.nameAr ? doc.text(d.seller.nameAr, { x: X, y: nameY + nameH, w: half, size: 11, weight: 600, dir: 'rtl', align: 'end', color: i.accent }) : 0;
    leftH = logoH + (logoH ? 4 : 0) + nameH + nameArH;
    // title in both languages, right side
    const tx = X + half + 12;
    const t1 = doc.text(tEn, { x: tx, y: top, w: half, size: 17, weight: 700, align: 'end' });
    const t2 = doc.text(tAr, { x: tx, y: top + t1, w: half, size: 17, weight: 700, dir: 'rtl', align: 'start' });
    doc.y = top + Math.max(leftH, t1 + t2) + 12;
    doc.hline(X, X + W, doc.y - 4, { color: i.accent, width: 1.5 });

    // ---- the document facts: English label, value, Arabic label
    const facts: [readonly [string, string], string][] = [[L.number, d.number], [L.issue, d.issueDate]];
    if (i.kind !== 'quotation' && i.kind !== 'purchase_order') facts.push([L.time, d.issueTime]);
    if (i.kind === 'tax_invoice' || i.kind === 'simplified_invoice') facts.push([L.supply, d.supplyEnd && d.supplyEnd !== d.supplyDate ? `${d.supplyDate} → ${d.supplyEnd}` : d.supplyDate]);
    if (d.dueDate && (i.kind === 'tax_invoice' || i.kind === 'simplified_invoice')) facts.push([L.due, d.dueDate]);
    if (d.dueDate && i.kind === 'quotation') facts.push([L.validUntil, d.dueDate]);
    if (d.dueDate && i.kind === 'purchase_order') facts.push([L.delivery, d.dueDate]);
    if (d.original) facts.push([L.original, `${d.original.number} · ${d.original.issueDate}`]);
    if (i.paymentTermsDays != null && (i.kind === 'tax_invoice' || i.kind === 'quotation' || i.kind === 'purchase_order')) facts.push([L.terms, `${i.paymentTermsDays} ${L.days[0]}`]);
    for (const x of i.extraFields ?? []) facts.push([[clean(x.label), clean(x.labelAr ?? x.label)], clean(x.value).slice(0, 80)]);
    for (const [lab, val] of facts) {
      if (doc.ensure(16)) doc.y += 0;
      doc.line(lab[0], { x: X, y: doc.y, w: 150, size: 9, color: GREY });
      doc.line(val, { x: X + 150, y: doc.y, w: W - 300, size: 9.5, weight: 600, align: 'center' });
      doc.line(lab[1], { x: X + W - 150, y: doc.y, w: 150, size: 9, color: GREY, dir: 'rtl', align: 'start' });
      doc.y += 14;
    }
    if (d.reason) {
      const h = doc.text(`${L.reason[0]} / ${L.reason[1]}: ${d.reason}`, { x: X, y: doc.y, w: W, size: 9, color: GREY });
      doc.y += h;
    }
    doc.y += 8;

    // ---- seller and buyer
    const box = (title: readonly [string, string], p: EInvoiceData['seller'] | null, x: number, h: number, draw: boolean): number => {
      let y = doc.y + 8;
      const rows: { t: string; o: Partial<{ size: number; weight: Weight; dir: 'rtl' | 'ltr'; align: 'start' | 'end'; color: string }> }[] = [];
      rows.push({ t: `${title[0]} / ${title[1]}`, o: { size: 8.5, weight: 600, color: i.accent } });
      if (p) {
        rows.push({ t: p.name, o: { size: 10, weight: 600 } });
        if (p.nameAr) rows.push({ t: p.nameAr, o: { size: 10, weight: 600, dir: 'rtl', align: 'start' } });
        const idl = taxIdLabel(i);
        if (p.vatNumber) rows.push({ t: `${idl[0]} / ${idl[1]}: ${p.vatNumber}`, o: { size: 9 } });
        if (p.crNumber) rows.push({ t: `${L.cr[0]} / ${L.cr[1]}: ${p.crNumber}`, o: { size: 9 } });
        const addr = [[p.building, p.street].filter(Boolean).join(' '), p.district, [p.city, p.postalCode].filter(Boolean).join(' '), p.country].filter(Boolean).join(', ');
        if (addr) rows.push({ t: addr, o: { size: 9, color: GREY } });
      } else rows.push({ t: '—', o: { size: 9, color: GREY } });
      let used = 8;
      for (const r of rows) {
        const o = { x: x + 8, y, w: half - 16, size: r.o.size ?? 9, weight: r.o.weight, dir: r.o.dir, align: r.o.align, color: r.o.color };
        const hh = draw ? doc.text(r.t, o) : doc.textHeight(r.t, o);
        y += hh; used += hh;
      }
      void h;
      return used + 8;
    };
    const [labL, labR] = i.kind === 'quotation' ? [L.from, L.preparedFor] : i.kind === 'purchase_order' ? [L.poBuyer, L.supplier] : [L.seller, L.buyer];
    const hS = box(labL, d.seller, X, 0, false), hB = box(labR, d.buyer, X + half + 12, 0, false), bh = Math.max(hS, hB);
    doc.ensure(bh + 10);
    doc.rect(X, doc.y, half, bh, { stroke: RULE });
    doc.rect(X + half + 12, doc.y, half, bh, { stroke: RULE });
    box(labL, d.seller, X, bh, true); box(labR, d.buyer, X + half + 12, bh, true);
    doc.y += bh + 12;

    // ---- lines
    const hd = (a: readonly [string, string]) => `${a[0]}\n${a[1]}`;
    doc.onNewPage = (dd) => { dd.y = dd.margin.top; };
    // A Discount column appears only when some line has one, so an ordinary invoice looks exactly as it always did.
    const discOf = (l: (typeof d.lines)[number]) => l.discount ?? '0.00';
    const anyDisc = d.lines.some((l) => Number(discOf(l)) > 0);
    const dcol = anyDisc ? [{ frac: 1.3, head: hd(L.disc), align: 'end' as const }] : [];
    doc.table({
      x: X, w: W, dir: 'ltr', size: 8.5, headFill: i.accent, headColor: '#ffffff', zebra: '#f7f8fa',
      cols: [{ frac: 0.5, head: '#' }, { frac: 4, head: hd(L.desc) }, { frac: 1, head: hd(L.qty), align: 'end' }, { frac: 1.5, head: hd(L.price), align: 'end' }, ...dcol, { frac: 1.5, head: hd(L.net), align: 'end' },
        { frac: 1, head: hd(L.rate), align: 'end' }, { frac: 1.3, head: hd(L.vatAmt), align: 'end' }, { frac: 1.6, head: hd(L.total), align: 'end' }],
      rows: d.lines.map((l) => [String(l.no), clean(l.description), qtyText(l.quantity), money(l.unitPrice), ...(anyDisc ? [Number(discOf(l)) > 0 ? money(discOf(l)) : '-'] : []), money(l.net), rateText(l), money(l.vat), money(lineTotal(l))]),
    });
    doc.y += 10;

    // ---- QR on the left, totals on the right
    const tw = 250, tx0 = X + W - tw, qrSize = 92;
    doc.ensure(150);
    const rowTop = doc.y;
    if (i.qr) {
      const png = await QRCode.toBuffer(i.qr, { errorCorrectionLevel: 'M', margin: 1, width: 360 });
      await doc.image(png, 'png', X, rowTop, qrSize, qrSize);
      doc.line(`${L.qrNote[0]} / ${L.qrNote[1]}`, { x: X, y: rowTop + qrSize + 1, w: W - tw - 12, size: 7.5, color: GREY });
      if (i.notCleared) doc.line(`${L.notCleared[0]} / ${L.notCleared[1]}`, { x: X, y: rowTop + qrSize + 11, w: W - tw - 12, size: 7.5, weight: 700, color: '#b42318' });
    }
    const trow = (lab: readonly [string, string], v: string, strong = false) => {
      if (strong) doc.rect(tx0, doc.y, tw, 34, { fill: i.accent });
      const color = strong ? '#ffffff' : '#1a1a1a';
      doc.line(lab[0], { x: tx0 + 8, y: doc.y + 3, w: tw - 110, size: 9, weight: strong ? 700 : 500, color });
      doc.line(lab[1], { x: tx0 + 8, y: doc.y + 17, w: tw - 110, size: 8.5, dir: 'rtl', align: 'start', color: strong ? '#ffffff' : GREY });
      doc.line(`${money(v)} ${d.currency}`, { x: tx0 + tw - 110, y: doc.y + 9, w: 102, size: strong ? 11 : 10, weight: 700, align: 'end', color });
      doc.y += 34;
      if (!strong) doc.hline(tx0, tx0 + tw, doc.y, { color: RULE });
    };
    if (anyDisc) trow(L.totDisc, addMoney(...d.lines.map(discOf)));
    trow(L.totNet, d.netTotal); trow(L.totVat, d.vatTotal);
    let payable = d.grossTotal;
    if (d.prepayments?.length) {
      doc.ensure(100);
      const pre = addMoney(...d.prepayments.map((p) => addMoney(p.net, p.vat)));
      trow(L.totGross, d.grossTotal); trow(L.prepaid, pre);
      payable = addMoney(d.grossTotal, `-${pre}`);
      trow(['Amount due', 'المبلغ المستحق'], payable, true);
    } else trow(L.totGross, d.grossTotal, true);
    doc.y = Math.max(doc.y, rowTop + (i.qr ? qrSize + 22 : 0)) + 10;

    // ---- amount in words (Saudi riyals only: the words carry the currency)
    if (d.currency === 'SAR') {
      const cents = BigInt(toCents(payable).toString());
      if (cents >= 0n) {
        const en = amountInWords(cents, 'en'), ar = amountInWords(cents, 'ar');
        const h1 = doc.textHeight(en, { w: W, size: 9 }), h2 = doc.textHeight(ar, { w: W, size: 9.5, dir: 'rtl' });
        doc.ensure(h1 + h2 + 18);
        doc.line(`${L.words[0]} / ${L.words[1]}`, { x: X, y: doc.y, w: W, size: 8.5, weight: 600, color: i.accent });
        doc.y += 13;
        doc.y += doc.text(en, { x: X, y: doc.y, w: W, size: 9 });
        doc.y += doc.text(ar, { x: X, y: doc.y, w: W, size: 9.5, dir: 'rtl', align: 'start' }) + 6;
      }
    }

    // ---- why a line has no VAT
    for (const e of exemptions(d)) {
      const lab = e.kind === 'zero' ? L.zero : e.kind === 'exempt' ? L.exempt : L.oos;
      const t = `${lab[0]} / ${lab[1]}: ${e.code}${e.text ? ` — ${e.text}` : ''}`;
      doc.y += doc.text(t, { x: X, y: doc.y, w: W, size: 8.5, color: GREY }) + 2;
    }

    // ---- bank details (left) and notes (right)
    let bankText = '';
    if (i.bank && (i.bank.iban || i.bank.bankName)) {
      bankText = [i.bank.bankName, i.bank.accountName, i.bank.iban ? `${L.iban[0]} / ${L.iban[1]}: ${i.bank.iban}` : null, i.bank.swift ? `SWIFT: ${i.bank.swift}` : null].filter(Boolean).join('\n');
    }
    const col = (W - 16) / 2;
    const bankH = bankText ? doc.textHeight(bankText, { w: col, size: 8.5 }) + 13 : 0;
    const enH = i.notesEn ? doc.textHeight(i.notesEn, { w: col, size: 8.5 }) + 2 : 0, arH = i.notesAr ? doc.textHeight(i.notesAr, { w: col, size: 9, dir: 'rtl' }) + 2 : 0;
    const blockH = Math.max(bankH, enH + arH);
    if (blockH) {
      doc.y += 6; doc.ensure(blockH + 4);
      const by = doc.y;
      if (bankText) { doc.line(`${L.bank[0]} / ${L.bank[1]}`, { x: X, y: by, w: col, size: 8.5, weight: 600, color: i.accent }); doc.text(bankText, { x: X, y: by + 13, w: col, size: 8.5 }); }
      let ny = by;
      if (i.notesEn) ny += doc.text(i.notesEn, { x: X + col + 16, y: ny, w: col, size: 8.5, color: GREY }) + 2;
      if (i.notesAr) doc.text(i.notesAr, { x: X + col + 16, y: ny, w: col, size: 9, dir: 'rtl', align: 'start', color: GREY });
      doc.y = by + blockH;
    }

    // ---- footer on every page: seller and VAT number, the page count in both languages
    doc.eachPage((page, n, total) => {
      const fy = doc.size.h - 30;
      doc.hline(X, X + W, fy - 6, { color: RULE }, page);
      const left = `${d.seller.name}${d.seller.vatNumber ? ` · ${taxIdLabel(i)[0]} ${d.seller.vatNumber}` : ''}`;
      doc.line(left, { x: X, y: fy, w: W / 2, size: 7.5, color: GREY }, page);
      doc.line(`${pageLabel('en', n + 1, total)} · ${pageLabel('ar', n + 1, total)}`, { x: X + W / 2, y: fy, w: W / 2, size: 7.5, color: GREY, align: 'end' }, page);
      if (i.showMadeWith) doc.line(`${L.madeWith[0]} · ${L.madeWith[1]}`, { x: X, y: fy + 11, w: W, size: 7, color: GREY, align: 'center' }, page);
    });
    return doc.save();
  }
}

// ------------------------------------------------------------------ 80 mm receipt (the simplified tax invoice)
async function receipt(i: TaxDocInput): Promise<Uint8Array> {
  // draw once on a tall page to measure, then again on a page exactly as tall as the content
  const first = await drawReceipt(i, 3000);
  return (await drawReceipt(i, Math.ceil(first.used + 14))).bytes;
}
async function drawReceipt(i: TaxDocInput, height: number): Promise<{ bytes: Uint8Array; used: number }> {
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
  if (d.original) kv(L.original, d.original.number);
  if (d.buyer) { doc.y += 2; doc.y += doc.text(`${L.buyer[0]} / ${L.buyer[1]}: ${d.buyer.name}`, { x: X, y: doc.y, w: W, size: 8 }); }
  doc.y += 3; doc.hline(X, X + W, doc.y, { color: RULE }); doc.y += 4;
  for (const l of d.lines) {
    doc.y += doc.text(clean(l.description), { x: X, y: doc.y, w: W, size: 8.5, weight: 600 });
    doc.line(`${qtyText(l.quantity)} × ${money(l.unitPrice)}${l.discount && Number(l.discount) > 0 ? `  − ${money(l.discount)}` : ''}  (${rateText(l)})`, { x: X, y: doc.y, w: W * 0.65, size: 7.5, color: GREY });
    doc.line(money(lineTotal(l)), { x: X + W * 0.55, y: doc.y, w: W * 0.45, size: 8.5, weight: 700, align: 'end' });
    doc.y += 13;
  }
  doc.hline(X, X + W, doc.y, { color: RULE }); doc.y += 4;
  const tr = (lab: readonly [string, string], v: string, strong = false) => {
    doc.line(lab[0], { x: X, y: doc.y, w: W * 0.55, size: strong ? 8.5 : 7.5, weight: strong ? 700 : 400 });
    doc.line(`${money(v)} ${d.currency}`, { x: X + W * 0.45, y: doc.y, w: W * 0.55, size: strong ? 10 : 8, weight: 700, align: 'end' });
    doc.y += strong ? 12 : 10;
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
