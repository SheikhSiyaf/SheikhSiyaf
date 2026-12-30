// The working documents as server-made PDFs (so they download on a phone): the supplier's bill, supplier credit, expense voucher and expense claim,
// the goods received and goods delivered notes, and the gate pass. English and Arabic on one page, on the same design as the tax documents.
// Pure functions of their input; src/books/documentPdf.ts gathers the data from the books.
import { PdfDoc } from './engine.js';
import { banner, cardRow, factsGrid, footer, header, partyRow, shade, signatureBoxes, stampBlock, topStrip, totalBar, totalRow, GREY, RULE, type Pair, type PartyBox, type StampImage } from './design.js';
import { money, qtyText, clean } from './taxDocument.js';
import { withTaxName } from './taxName.js';
import { toCents } from '../einvoice/invoiceData.js';

export interface WorkBrand {
  taxName?: string; sellerName: string; sellerNameAr: string | null; vatNumber: string | null; accent: string;
  logo: { bytes: Uint8Array; kind: 'png' | 'jpg' } | null; showMadeWith: boolean; notesEn: string | null; notesAr: string | null; stamp?: StampImage | null;
}

export const WL = {
  bill: ['Supplier Bill', 'فاتورة مورد'] as Pair, supplierCredit: ['Supplier Credit Note', 'إشعار دائن من المورد'] as Pair, expense: ['Expense Voucher', 'سند مصروف'] as Pair, claim: ['Expense Claim', 'مطالبة مصروفات'] as Pair,
  grn: ['Goods Received Note', 'إشعار استلام بضاعة'] as Pair, gdn: ['Goods Delivery Note', 'إشعار تسليم بضاعة'] as Pair, materialsIn: ['Materials Received', 'استلام مواد'] as Pair, waste: ['Waste Note', 'إشعار هالك'] as Pair,
  gate: ['Gate Pass', 'تصريح بوابة'] as Pair,
  ourNo: ['Our no.', 'رقمنا'] as Pair, theirNo: ['Supplier invoice no.', 'رقم فاتورة المورد'] as Pair, receiptNo: ['Receipt no.', 'رقم الإيصال'] as Pair, issue: ['Issue date', 'تاريخ الإصدار'] as Pair, due: ['Due date', 'تاريخ الاستحقاق'] as Pair,
  paidFrom: ['Paid from', 'مدفوع من'] as Pair, currency: ['Currency', 'العملة'] as Pair, draft: ['Draft', 'مسودة'] as Pair,
  supplier: ['Supplier', 'المورد'] as Pair, paidTo: ['Paid to', 'المدفوع إلى'] as Pair, employee: ['Employee', 'الموظف'] as Pair, buyer: ['Buyer', 'المشتري'] as Pair,
  vat: ['VAT no.', 'الرقم الضريبي'] as Pair, cr: ['CR no.', 'السجل التجاري'] as Pair,
  desc: ['Description', 'الوصف'] as Pair, account: ['Account', 'الحساب'] as Pair, qty: ['Qty', 'الكمية'] as Pair, price: ['Unit price', 'سعر الوحدة'] as Pair, disc: ['Discount', 'الخصم'] as Pair,
  net: ['Taxable', 'الخاضع'] as Pair, vatAmt: ['VAT', 'الضريبة'] as Pair, total: ['Total', 'الإجمالي'] as Pair,
  totNet: ['Total (excluding VAT)', 'الإجمالي (غير شامل الضريبة)'] as Pair, totDisc: ['Total discount', 'إجمالي الخصم'] as Pair, totVat: ['Total VAT', 'إجمالي الضريبة'] as Pair, totGross: ['Total (including VAT)', 'الإجمالي (شامل الضريبة)'] as Pair,
  amountDue: ['Amount due', 'المبلغ المستحق'] as Pair, notes: ['Notes', 'ملاحظات'] as Pair, madeWith: ['Created with Nusuh Books', 'أُنشئ بواسطة نصوح بوكس'] as Pair,
  preparedBy: ['Prepared by', 'أعدّه'] as Pair, submittedBy: ['Submitted by', 'قدّمه'] as Pair, approvedBy: ['Approved by', 'اعتمده'] as Pair, rejectedBy: ['Rejected by', 'رفضه'] as Pair, posted: ['Posted in the books', 'مُرحَّل في الدفاتر'] as Pair,
  noteNo: ['Note no.', 'رقم الإشعار'] as Pair, date: ['Date', 'التاريخ'] as Pair, reference: ['Reference', 'المرجع'] as Pair, warehouse: ['Warehouse', 'المستودع'] as Pair,
  receivedFrom: ['Received from', 'مستلم من'] as Pair, deliveredTo: ['Delivered to', 'مسلّم إلى'] as Pair, wasteReason: ['Reason', 'السبب'] as Pair,
  vehicle: ['Vehicle no.', 'رقم المركبة'] as Pair, driver: ['Driver', 'السائق'] as Pair, driverId: ['Driver ID', 'هوية السائق'] as Pair, gateNo: ['Gate pass no.', 'رقم التصريح'] as Pair,
  code: ['Code', 'الرمز'] as Pair, item: ['Item', 'الصنف'] as Pair, unit: ['Unit', 'الوحدة'] as Pair, unitCost: ['Unit cost', 'تكلفة الوحدة'] as Pair, value: ['Value', 'القيمة'] as Pair, totValue: ['Total value', 'إجمالي القيمة'] as Pair,
  deliveredBy: ['Delivered by', 'سلّمه'] as Pair, issuedBy: ['Issued by', 'صرفه'] as Pair, receivedBy: ['Received by', 'استلمه'] as Pair, checkedBy: ['Checked by', 'راجعه'] as Pair,
  truckDriver: ['Truck and driver', 'الشاحنة والسائق'] as Pair, truckType: ['Truck type', 'نوع الشاحنة'] as Pair, phone: ['Phone', 'الهاتف'] as Pair, transporter: ['Transporter', 'الناقل'] as Pair,
  status: ['Status', 'الحالة'] as Pair, arrived: ['Arrived', 'وقت الوصول'] as Pair, registeredBy: ['Registered by', 'سجّله'] as Pair, leftAt: ['Left at', 'وقت المغادرة'] as Pair,
  releasedBy: ['Released by', 'أفرج عنه'] as Pair, releaseReason: ['Release reason', 'سبب الإفراج'] as Pair, cancelReason: ['Cancel reason', 'سبب الإلغاء'] as Pair,
  inside: ['Inside', 'داخل المنشأة'] as Pair, left: ['Left', 'غادر'] as Pair, cancelled: ['Cancelled', 'ملغاة'] as Pair,
  goodsNotes: ['Goods notes on this visit', 'إشعارات البضاعة في هذه الزيارة'] as Pair, noteType: ['Type', 'النوع'] as Pair, none: ['No goods notes yet', 'لا توجد إشعارات بضاعة بعد'] as Pair,
  security: ['Security officer', 'ضابط الأمن'] as Pair, driverSign: ['Driver', 'السائق'] as Pair, storekeeper: ['Storekeeper', 'أمين المستودع'] as Pair,
};

const RTL = /[\u0590-\u08FF]/;
/** A line of text may carry Arabic; the table prints English and Arabic in one cell, one under the other. */
const both = (en: string, ar?: string | null) => clean(ar && ar !== en ? `${en}\n${ar}` : en);
const hd = (a: Pair) => `${a[0]}\n${a[1]}`;

// ------------------------------------------------------------------ purchase documents
export interface PurchaseDocInput extends WorkBrand {
  type: 'bill' | 'supplier_credit' | 'expense' | 'claim';
  status: string; number: string | null; reference: string | null; issueDate: string; dueDate: string | null; currency: string; paidFromName: string | null;
  party: { name: string; nameAr: string | null; vatNumber: string | null; crNumber: string | null; address: string | null };
  seller: { name: string; nameAr: string | null; vatNumber: string | null; crNumber: string | null; address: string | null };
  lines: { no: number; description: string; account: string; quantity: string; unitPrice: string; discount: string; net: string; vat: string; total: string }[];
  netTotal: string; vatTotal: string; grossTotal: string; amountDue: string | null; notes: string | null;
  submittedBy: string | null; decidedBy: string | null; posted: boolean;
}

export async function renderPurchaseDocument(i: PurchaseDocInput): Promise<Uint8Array> {
  const T: Record<PurchaseDocInput['type'], Pair> = { bill: WL.bill, supplier_credit: WL.supplierCredit, expense: WL.expense, claim: WL.claim };
  const title = T[i.type], num = i.number ?? WL.draft[0];
  const doc = await PdfDoc.create({ title: `${title[0]} ${num}`, author: i.sellerName, subject: title[0], lang: 'en' });
  await doc.preload();
  const X = doc.margin.left, W = doc.contentW;
  doc.onNewPage = (d) => { d.y = d.margin.top; };
  const vatLab = withTaxName(WL.vat, i.taxName), totVat = withTaxName(WL.totVat, i.taxName), vatAmt = withTaxName(WL.vatAmt, i.taxName);
  topStrip(doc, i.accent);
  await header(doc, { nameEn: i.sellerName, nameAr: i.sellerNameAr, logo: i.logo, accent: i.accent });
  banner(doc, { accent: i.accent, title, sub: [num, num], badge: i.status === 'draft' ? 'DRAFT' : i.type === 'supplier_credit' ? 'CREDIT' : undefined });
  const ref: Pair = i.type === 'claim' || i.type === 'expense' ? WL.receiptNo : WL.theirNo;
  const facts: { label: Pair; value: string }[] = [{ label: WL.ourNo, value: num }, { label: WL.issue, value: i.issueDate }];
  if (i.dueDate) facts.push({ label: WL.due, value: i.dueDate });
  if (i.reference) facts.push({ label: ref, value: clean(i.reference).slice(0, 60) });
  if (i.paidFromName) facts.push({ label: WL.paidFrom, value: clean(i.paidFromName).slice(0, 60) });
  facts.push({ label: WL.currency, value: i.currency });
  factsGrid(doc, facts);
  const box = (t: Pair, p: PurchaseDocInput['party']): PartyBox => {
    const ids: PartyBox['ids'] = [];
    if (p.vatNumber) ids.push({ label: vatLab, value: p.vatNumber });
    if (p.crNumber) ids.push({ label: WL.cr, value: p.crNumber });
    return { title: t, name: p.name, nameAr: p.nameAr, address: p.address, ids };
  };
  partyRow(doc, box(i.type === 'claim' ? WL.employee : i.type === 'expense' ? WL.paidTo : WL.supplier, i.party), box(WL.buyer, i.seller), i.accent);

  const anyDisc = i.lines.some((l) => toCents(l.discount) > 0n);
  const cols: { frac: number; head: string; align?: 'end' }[] = [{ frac: 0.5, head: '#\nم' }, { frac: 3.2, head: hd(WL.desc) }, { frac: 2.2, head: hd(WL.account) }, { frac: 1, head: hd(WL.qty), align: 'end' }, { frac: 1.5, head: hd(WL.price), align: 'end' }];
  if (anyDisc) cols.push({ frac: 1.3, head: hd(WL.disc), align: 'end' });
  cols.push({ frac: 1.5, head: hd(WL.net), align: 'end' }, { frac: 1.3, head: hd(vatAmt), align: 'end' }, { frac: 1.6, head: hd(WL.total), align: 'end' });
  doc.table({ x: X, w: W, dir: 'ltr', size: 8, headFill: shade(i.accent, 0.75), headColor: '#ffffff', zebra: '#f7f8fa', cols,
    rows: i.lines.map((l) => [String(l.no), clean(l.description), clean(l.account), qtyText(l.quantity), money(l.unitPrice), ...(anyDisc ? [money(l.discount)] : []), money(l.net), money(l.vat), money(l.total)]) });
  doc.y += 12;

  // notes on the left, totals on the right
  const tw = 250, tx = X + W - tw;
  doc.ensure(130);
  const top = doc.y;
  const totalDisc = i.lines.reduce((t, l) => t + toCents(l.discount), 0n);
  const cents = (c: bigint) => `${c < 0n ? '-' : ''}${(c < 0n ? -c : c) / 100n}.${String((c < 0n ? -c : c) % 100n).padStart(2, '0')}`;
  if (anyDisc) { totalRow(doc, tx, tw, WL.totNet, money(cents(toCents(i.netTotal) + totalDisc))); totalRow(doc, tx, tw, WL.totDisc, money(cents(totalDisc))); totalRow(doc, tx, tw, WL.net, money(i.netTotal)); }
  else totalRow(doc, tx, tw, WL.totNet, money(i.netTotal));
  totalRow(doc, tx, tw, totVat, money(i.vatTotal));
  totalRow(doc, tx, tw, WL.totGross, money(i.grossTotal));
  if (i.amountDue !== null && (i.type === 'bill' || i.type === 'claim') && i.status === 'issued') totalBar(doc, tx, tw, i.accent, WL.amountDue, i.currency, money(i.amountDue));
  const afterTotals = doc.y;
  if (i.notes) { doc.y = top; cardRow(doc, [{ title: WL.notes, en: clean(i.notes) }], i.accent); doc.y = Math.max(doc.y, afterTotals); } else doc.y = afterTotals;
  doc.y += 8;
  signatureBoxes(doc, [i.type === 'claim' ? WL.submittedBy : WL.preparedBy, i.status === 'rejected' ? WL.rejectedBy : WL.approvedBy, WL.posted].map((p) => p), i.accent);
  if (i.stamp && i.status === 'issued') await stampBlock(doc, i.stamp);
  footer(doc, { left: `${i.sellerName}${i.vatNumber ? ` · ${vatLab[0]} ${i.vatNumber}` : ''}`, madeWith: i.showMadeWith ? WL.madeWith : null });
  return doc.save();
}

// ------------------------------------------------------------------ goods notes
export interface StockNoteInput extends WorkBrand {
  type: 'grn' | 'gdn'; status: string; number: string | null; date: string; reference: string | null; notes: string | null; currency: string; restaurant: boolean;
  party: { name: string; nameAr: string | null } | null; account: string; warehouse: string | null; wasteReason: string | null;
  vehicleNumber: string | null; driverName: string | null; driverIdNumber: string | null; gateNumber: string | null; totalValue: string;
  lines: { sku: string; name: string; nameAr: string | null; unit: string; quantity: string; unitCost: string | null; value: string; costCentre: string | null }[];
}

export async function renderStockNote(i: StockNoteInput): Promise<Uint8Array> {
  const title = i.type === 'grn' ? (i.restaurant ? WL.materialsIn : WL.grn) : (i.restaurant && !i.party ? WL.waste : WL.gdn);
  const num = i.number ?? WL.draft[0];
  const doc = await PdfDoc.create({ title: `${title[0]} ${num}`, author: i.sellerName, subject: title[0], lang: 'en' });
  await doc.preload();
  const X = doc.margin.left, W = doc.contentW;
  doc.onNewPage = (d) => { d.y = d.margin.top; };
  topStrip(doc, i.accent);
  await header(doc, { nameEn: i.sellerName, nameAr: i.sellerNameAr, logo: i.logo, accent: i.accent });
  banner(doc, { accent: i.accent, title, sub: [num, num], badge: i.status === 'draft' ? 'DRAFT' : undefined });
  const facts: { label: Pair; value: string }[] = [{ label: WL.noteNo, value: num }, { label: WL.date, value: i.date }];
  if (i.reference) facts.push({ label: WL.reference, value: clean(i.reference).slice(0, 60) });
  if (i.warehouse) facts.push({ label: WL.warehouse, value: clean(i.warehouse).slice(0, 60) });
  facts.push({ label: WL.currency, value: i.currency });
  if (i.wasteReason) facts.push({ label: WL.wasteReason, value: clean(i.wasteReason) });
  if (i.vehicleNumber) facts.push({ label: WL.vehicle, value: i.vehicleNumber });
  if (i.driverName) facts.push({ label: WL.driver, value: clean(i.driverName).slice(0, 60) });
  if (i.driverIdNumber) facts.push({ label: WL.driverId, value: i.driverIdNumber });
  if (i.gateNumber) facts.push({ label: WL.gateNo, value: i.gateNumber });
  factsGrid(doc, facts);
  const ours: PartyBox = { title: WL.buyer, name: i.sellerName, nameAr: i.sellerNameAr, address: null, ids: i.vatNumber ? [{ label: withTaxName(WL.vat, i.taxName), value: i.vatNumber }] : [] };
  const other: PartyBox = { title: i.type === 'grn' ? WL.receivedFrom : WL.deliveredTo, name: i.party?.name ?? i.account, nameAr: i.party?.nameAr ?? null, address: i.party ? i.account : null, ids: [] };
  partyRow(doc, other, { ...ours, title: i.type === 'grn' ? ['Received at', 'مستلم في'] : ['Delivered from', 'مسلّم من'] }, i.accent);

  const posted = i.status === 'posted', cost = i.type === 'grn';
  const cols: { frac: number; head: string; align?: 'end' }[] = [{ frac: 0.5, head: '#\nم' }, { frac: 1.6, head: hd(WL.code) }, { frac: 3.6, head: hd(WL.item) }, { frac: 1, head: hd(WL.unit) }, { frac: 1.2, head: hd(WL.qty), align: 'end' }];
  if (cost) cols.push({ frac: 1.5, head: hd(WL.unitCost), align: 'end' });
  cols.push({ frac: 1.6, head: hd(WL.value), align: 'end' });
  doc.table({ x: X, w: W, dir: 'ltr', size: 8.5, headFill: shade(i.accent, 0.75), headColor: '#ffffff', zebra: '#f7f8fa', cols,
    rows: i.lines.map((l, n) => [String(n + 1), l.sku, both(l.name, l.nameAr) + (l.costCentre ? `\n${clean(l.costCentre)}` : ''), l.unit, qtyText(l.quantity), ...(cost ? [l.unitCost ? money(l.unitCost) : ''] : []), posted ? money(l.value) : '']) });
  doc.y += 12;
  if (posted) { doc.ensure(70); totalBar(doc, X + W - 250, 250, i.accent, WL.totValue, i.currency, money(i.totalValue)); }
  if (i.notes) cardRow(doc, [{ title: WL.notes, en: clean(i.notes) }], i.accent);
  doc.y += 6;
  signatureBoxes(doc, [i.type === 'grn' ? WL.deliveredBy : WL.issuedBy, WL.receivedBy, WL.checkedBy], i.accent);
  footer(doc, { left: `${i.sellerName}${i.vatNumber ? ` · ${withTaxName(WL.vat, i.taxName)[0]} ${i.vatNumber}` : ''}`, madeWith: i.showMadeWith ? WL.madeWith : null });
  return doc.save();
}

// ------------------------------------------------------------------ gate pass
export interface GatePassInput extends WorkBrand {
  number: string; truckNumber: string; truckType: string | null; driverName: string; driverIdNumber: string; driverPhone: string | null; transporter: string | null; notes: string | null;
  status: 'inside' | 'left' | 'cancelled'; enteredAt: string; leftAt: string | null; enteredByName: string | null; releasedByName: string | null; releaseReason: string | null; cancelReason: string | null;
  noteList: { number: string | null; status: string; type: string }[];
}

export async function renderGatePass(i: GatePassInput): Promise<Uint8Array> {
  const doc = await PdfDoc.create({ title: `${WL.gate[0]} ${i.number}`, author: i.sellerName, subject: WL.gate[0], lang: 'en' });
  await doc.preload();
  const X = doc.margin.left, W = doc.contentW;
  doc.onNewPage = (d) => { d.y = d.margin.top; };
  topStrip(doc, i.accent);
  await header(doc, { nameEn: i.sellerName, nameAr: i.sellerNameAr, logo: i.logo, accent: i.accent });
  banner(doc, { accent: i.accent, title: WL.gate, sub: [i.number, i.number] });
  const state = i.status === 'left' ? WL.left : i.status === 'cancelled' ? WL.cancelled : WL.inside;
  const facts: { label: Pair; value: string }[] = [{ label: WL.gateNo, value: i.number }, { label: WL.status, value: `${state[0]} · ${state[1]}` }, { label: WL.arrived, value: i.enteredAt }];
  if (i.enteredByName) facts.push({ label: WL.registeredBy, value: clean(i.enteredByName) });
  if (i.leftAt) facts.push({ label: WL.leftAt, value: i.leftAt });
  if (i.releasedByName) facts.push({ label: WL.releasedBy, value: clean(i.releasedByName) });
  if (i.releaseReason) facts.push({ label: WL.releaseReason, value: clean(i.releaseReason).slice(0, 80) });
  if (i.cancelReason) facts.push({ label: WL.cancelReason, value: clean(i.cancelReason).slice(0, 80) });
  factsGrid(doc, facts);
  const ids: PartyBox['ids'] = [{ label: WL.driver, value: clean(i.driverName) }, { label: WL.driverId, value: i.driverIdNumber }];
  if (i.driverPhone) ids.push({ label: WL.phone, value: i.driverPhone });
  if (i.truckType) ids.push({ label: WL.truckType, value: clean(i.truckType) });
  if (i.transporter) ids.push({ label: WL.transporter, value: clean(i.transporter) });
  partyRow(doc,
    { title: WL.truckDriver, name: i.truckNumber, nameAr: null, address: null, ids },
    { title: ['Company', 'الشركة'], name: i.sellerName, nameAr: i.sellerNameAr, address: null, ids: i.vatNumber ? [{ label: withTaxName(WL.vat, i.taxName), value: i.vatNumber }] : [] }, i.accent);
  doc.line(`${WL.goodsNotes[0]} · ${WL.goodsNotes[1]}`, { x: X, y: doc.y, w: W, size: 9.5, weight: 700, color: shade(i.accent, 0.85) }); doc.y += 16;
  if (!i.noteList.length) doc.y += doc.text(`${WL.none[0]} / ${WL.none[1]}`, { x: X, y: doc.y, w: W, size: 9, color: GREY });
  else doc.table({ x: X, w: W, dir: 'ltr', size: 8.5, headFill: shade(i.accent, 0.75), headColor: '#ffffff', zebra: '#f7f8fa',
    cols: [{ frac: 0.6, head: '#\nم' }, { frac: 3, head: hd(WL.noteType) }, { frac: 2.4, head: hd(WL.noteNo) }, { frac: 1.6, head: hd(WL.status) }],
    rows: i.noteList.map((n, k) => [String(k + 1), n.type === 'grn' ? `${WL.grn[0]} · ${WL.grn[1]}` : `${WL.gdn[0]} · ${WL.gdn[1]}`, n.number ?? WL.draft[0], n.status === 'posted' ? 'Posted · مُرحَّل' : `${WL.draft[0]} · ${WL.draft[1]}`]) });
  doc.y += 10;
  if (i.notes) cardRow(doc, [{ title: WL.notes, en: clean(i.notes) }], i.accent);
  doc.y += 6;
  signatureBoxes(doc, [WL.security, WL.driverSign, WL.storekeeper], i.accent);
  footer(doc, { left: `${i.sellerName}${i.vatNumber ? ` · ${withTaxName(WL.vat, i.taxName)[0]} ${i.vatNumber}` : ''}`, madeWith: i.showMadeWith ? WL.madeWith : null });
  return doc.save();
}

// ------------------------------------------------------------------ payslips
export interface PayslipInput extends WorkBrand {
  currency: string; periodEnd: string; monthLabel: Pair; paidOn: string | null;
  lines: { name: string; nameAr: string | null; employeeNo: string | null; jobTitle: string | null; idNumber: string | null; iban: string | null;
    basic: string; housing: string; transport: string; otherAllowance: string; overtime: string; overtimeHours: string; bonus: string; gross: string;
    absence: string; sick: string; insuranceEmployee: string; loan: string; advance: string; advanceBalance: string; otherDeductions: string; net: string;
    unpaidDays: number; absentDays: number; vacationDays: number; note: string | null }[];
}
const PS = {
  title: ['Payslip', 'قسيمة راتب'] as Pair, period: ['Pay period', 'فترة الراتب'] as Pair, paidOn: ['Paid on', 'تاريخ الدفع'] as Pair, daysOff: ['Unpaid days', 'أيام غير مدفوعة'] as Pair,
  otHours: ['Overtime hours', 'ساعات العمل الإضافي'] as Pair, advBal: ['Advance still owed', 'المتبقي من سلفة الراتب'] as Pair, empNo: ['Employee no.', 'الرقم الوظيفي'] as Pair,
  job: ['Job title', 'المسمى الوظيفي'] as Pair, idNo: ['ID / Iqama', 'الهوية / الإقامة'] as Pair, iban: ['IBAN', 'الآيبان'] as Pair, employee: ['Employee', 'الموظف'] as Pair,
  earnings: ['Earnings', 'الاستحقاقات'] as Pair, deductions: ['Deductions', 'الاستقطاعات'] as Pair, amount: ['Amount', 'المبلغ'] as Pair,
  basic: ['Basic salary', 'الراتب الأساسي'] as Pair, housing: ['Housing allowance', 'بدل السكن'] as Pair, transport: ['Transport allowance', 'بدل النقل'] as Pair, other: ['Other allowances', 'بدلات أخرى'] as Pair,
  overtime: ['Overtime', 'العمل الإضافي'] as Pair, bonus: ['Bonus', 'مكافأة'] as Pair, totEarn: ['Total earnings', 'إجمالي الاستحقاقات'] as Pair,
  absence: ['Unpaid leave and absence', 'إجازة بدون راتب وغياب'] as Pair, sick: ['Sick leave (part paid)', 'إجازة مرضية (مدفوعة جزئياً)'] as Pair, insurance: ['Social insurance', 'التأمينات الاجتماعية'] as Pair,
  loan: ['Loan repayment', 'قسط السلفة'] as Pair, advance: ['Salary advance recovery', 'استقطاع سلفة الراتب'] as Pair, otherDed: ['Other deductions', 'خصومات أخرى'] as Pair, totDed: ['Total deductions', 'إجمالي الاستقطاعات'] as Pair,
  net: ['Net pay', 'صافي الراتب'] as Pair, vacation: ['Days on vacation this month (vacation pay paid separately)', 'أيام الإجازة هذا الشهر (أجر الإجازة يُدفع بشكل منفصل)'] as Pair,
  empSign: ['Employee', 'الموظف'] as Pair,
};

/** One A4 page per person: earnings, deductions and net pay, English and Arabic. */
export async function renderPayslips(i: PayslipInput): Promise<Uint8Array> {
  const doc = await PdfDoc.create({ title: `${PS.title[0]} ${i.periodEnd.slice(0, 7)}`, author: i.sellerName, subject: PS.title[0], lang: 'en' });
  await doc.preload();
  const X = doc.margin.left, W = doc.contentW;
  doc.onNewPage = (d) => { d.y = d.margin.top; };
  const nz = (v: string | null | undefined) => !!v && toCents(v) !== 0n;
  const cents = (c: bigint) => `${c < 0n ? '-' : ''}${(c < 0n ? -c : c) / 100n}.${String((c < 0n ? -c : c) % 100n).padStart(2, '0')}`;
  for (let n = 0; n < i.lines.length; n++) {
    const l = i.lines[n]!;
    if (n > 0) doc.newPage(false);
    doc.y = doc.margin.top;
    await header(doc, { nameEn: i.sellerName, nameAr: i.sellerNameAr, logo: i.logo, accent: i.accent });
    banner(doc, { accent: i.accent, title: PS.title, sub: [i.monthLabel[0], i.monthLabel[1]] });
    const facts: { label: Pair; value: string }[] = [{ label: PS.period, value: `${i.monthLabel[0]}` }, { label: WL.currency, value: i.currency }];
    if (i.paidOn) facts.push({ label: PS.paidOn, value: i.paidOn });
    if (l.unpaidDays + l.absentDays) facts.push({ label: PS.daysOff, value: String(l.unpaidDays + l.absentDays) });
    if (nz(l.overtimeHours)) facts.push({ label: PS.otHours, value: l.overtimeHours });
    if (nz(l.advanceBalance)) facts.push({ label: PS.advBal, value: money(l.advanceBalance) });
    factsGrid(doc, facts);
    const ids: PartyBox['ids'] = [];
    if (l.employeeNo) ids.push({ label: PS.empNo, value: l.employeeNo });
    if (l.jobTitle) ids.push({ label: PS.job, value: clean(l.jobTitle) });
    if (l.idNumber) ids.push({ label: PS.idNo, value: l.idNumber });
    if (l.iban) ids.push({ label: PS.iban, value: l.iban });
    partyRow(doc, { title: PS.employee, name: l.name, nameAr: l.nameAr, address: null, ids },
      { title: ['Employer', 'صاحب العمل'], name: i.sellerName, nameAr: i.sellerNameAr, address: null, ids: i.vatNumber ? [{ label: withTaxName(WL.vat, i.taxName), value: i.vatNumber }] : [] }, i.accent);
    const earn: [Pair, string][] = [[PS.basic, l.basic], [PS.housing, l.housing], [PS.transport, l.transport], [PS.other, l.otherAllowance], [PS.overtime, l.overtime], [PS.bonus, l.bonus]];
    const ded: [Pair, string][] = [[PS.absence, l.absence], [PS.sick, l.sick], [PS.insurance, l.insuranceEmployee], [PS.loan, l.loan], [PS.advance, l.advance], [PS.otherDed, l.otherDeductions]];
    const dedTotal = cents(ded.reduce((t, [, v]) => t + toCents(v), 0n));
    const half = (W - 14) / 2, y0 = doc.y;
    const table = (x: number, head: Pair, rows: [Pair, string][], total: [Pair, string]) => {
      doc.y = y0;
      doc.table({ x, w: half, dir: 'ltr', size: 8.5, headFill: shade(i.accent, 0.75), headColor: '#ffffff', zebra: '#f7f8fa',
        cols: [{ frac: 3, head: hd(head) }, { frac: 1.5, head: hd(PS.amount), align: 'end' }],
        rows: [...rows.filter(([, v]) => nz(v)).map(([lab, v]) => [`${lab[0]}\n${lab[1]}`, money(v)]), [`${total[0][0]}\n${total[0][1]}`, money(total[1])]],
        rowWeight: (_r, k) => (k === rows.filter(([, v]) => nz(v)).length ? 700 : 400) });
      return doc.y;
    };
    const yL = table(X, PS.earnings, earn, [PS.totEarn, l.gross]);
    const yR = table(X + half + 14, PS.deductions, ded, [PS.totDed, dedTotal]);
    doc.y = Math.max(yL, yR) + 12;
    doc.ensure(60);
    totalBar(doc, X + W - 250, 250, i.accent, PS.net, i.currency, money(l.net));
    if (l.vacationDays) doc.y += doc.text(`${PS.vacation[0]}: ${l.vacationDays}`, { x: X, y: doc.y, w: W, size: 8.5, color: GREY }) + 6;
    if (l.note) cardRow(doc, [{ title: WL.notes, en: clean(l.note) }], i.accent);
    doc.y += 6;
    signatureBoxes(doc, [WL.preparedBy, WL.approvedBy, PS.empSign], i.accent);
  }
  // the strip and the footer draw on every page, so once, after the last page exists
  topStrip(doc, i.accent);
  footer(doc, { left: `${i.sellerName} · ${PS.title[0]} ${i.periodEnd.slice(0, 7)}`, madeWith: i.showMadeWith ? WL.madeWith : null });
  return doc.save();
}

void RTL; void RULE;
