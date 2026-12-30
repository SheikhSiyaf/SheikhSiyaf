// PDF phase C: the tax documents as PDF files, made on the server. Gathers what the books already hold (the e-invoice data, the company's logo,
// colour, bank details and notes from phase A, the QR the e-invoice carries) and hands it to the renderer (src/pdf/taxDocument.ts).
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { zatcaQrPayload, zatcaTimestamp, readZatcaQr } from '../einvoice/zatcaQr.js';
import { invoiceData, forDocument } from './einvoiceService.js';
import * as F from './documentFieldsService.js';
import * as D from './companyDocsService.js';
import * as R from './companyDocsRules.js';
import { toCents, fromCents } from '../einvoice/invoiceData.js';
import { renderTaxDocument, TITLES, type TaxKind } from '../pdf/taxDocument.js';
import type { StampImage } from '../pdf/design.js';
import { renderReceipt, renderStatement } from '../pdf/accountDocuments.js';
import { renderTripSheet } from '../pdf/tripSheet.js';
import { renderKitchenTicket } from '../pdf/kitchenTicket.js';
import { renderMonthlySummary, type Act } from '../pdf/monthlySummary.js';
import { renderPurchaseDocument, renderStockNote, renderGatePass, renderPayslips } from '../pdf/workDocuments.js';
import { getRun, employees, employee } from './hrmService.js';
import { renderReminderLetter } from '../pdf/letters.js';
import { renderVatReturn } from '../pdf/vatReturn.js';
import { renderBankReconciliation } from '../pdf/bankReconciliation.js';
import { renderPettyCashBook } from '../pdf/pettyCash.js';
import { book as pettyCashBook } from './pettyCashService.js';
import { reconciliation } from './bankService.js';
import { renderStockCount } from '../pdf/stockCount.js';
import { renderSalaryCertificate, renderSettlementStatement } from '../pdf/hrLetters.js';
import { getCount } from './stockDepthService.js';
import { getDocument } from './documentsService.js';
import { getNote } from './inventoryService.js';
import { getVisit } from './gateService.js';
import * as RP from './reportsService.js';
import { kitchenTicketData } from './restaurantService.js';
import { toPdfA3 } from '../pdf/pdfa.js';
import { getPayment } from './documentsService.js';
import { statement } from './toolsService.js';

const bad = (m: string, k?: string): never => { throw new HttpError(400, m, k); };

/** The kind of tax document a posted document is: a sale to a buyer with a tax number is a (standard) tax invoice, otherwise it is simplified. */
export function kindOf(type: string, buyerVatNumber: string | null | undefined): TaxKind | null {
  if (type === 'credit_note') return 'credit_note';
  if (type === 'debit_note') return 'debit_note';
  if (type === 'quotation') return 'quotation';
  if (type === 'purchase_order') return 'purchase_order';
  if (type === 'invoice') return buyerVatNumber ? 'tax_invoice' : 'simplified_invoice';
  return null;
}

export async function taxDocumentPdf(db: Db, documentId: string, opts: { paper?: string; topLines?: { label: readonly [string, string]; value: string }[] } = {}): Promise<{ fileName: string; bytes: Uint8Array; xmlAttached: boolean; qrTags: number }> {
  const d = (await db.query(`SELECT d.id, d.type, d.status, d.number, d.issued_at, d.company_id, (d.is_history OR d.is_opening) AS old_books, d.voided_at, c.tax_name, c.currency AS company_currency FROM documents d JOIN companies c ON c.id = d.company_id WHERE d.id = $1`, [documentId])).rows[0];
  if (!d) throw new HttpError(404, 'Not found.', 'err.notFound');
  if (d.status === 'draft' || !d.number) bad('Issue the document first: the PDF carries its number and QR code.', 'err.pdfDraft');
  const { data, country } = await invoiceData(db, documentId, documentId);
  const kind = kindOf(d.type, data.buyer?.vatNumber);
  if (!kind) bad('This kind of document has no tax PDF.', 'err.pdfType');
  const companyId = d.company_id as string;
  const [branding, settings, bank, logo] = await Promise.all([D.getBranding(db, companyId), D.getDocSettings(db, companyId), D.getBank(db, companyId), D.getLogo(db, companyId)]);
  const setting = settings.types.find((t) => t.docType === kind)!;   // quotation and purchase_order have their own defaults
  const paper = (R.papersFor(kind as R.DocType) as string[]).includes(String(opts.paper)) ? String(opts.paper) as R.Paper : (setting.paper as R.Paper);
  // the QR: ZATCA's (cleared) code or the stamped one when the e-invoice has one, else the phase 1 code. Only Saudi companies print one.
  let qr: string | null = null, notCleared = false;
  // A document brought in from the old books was never reported to ZATCA, so it prints no QR code (a code on it would claim a clearance it never had).
  if (country === 'SA' && kind !== 'quotation' && kind !== 'purchase_order' && !d.old_books) {
    const e = (await forDocument(db, documentId))[0];
    notCleared = Boolean(e?.notCleared);
    qr = e?.printQr
      ?? (data.seller.vatNumber ? zatcaQrPayload({ sellerName: data.seller.name, vatNumber: data.seller.vatNumber, timestamp: zatcaTimestamp(d.issued_at ? new Date(d.issued_at).toISOString() : null, data.issueDate), total: data.grossTotal, vatTotal: data.vatTotal }) : null);
  }
  // A credit or debit note says what it does to the invoice it corrects: the invoice's total, and what is left of it once
  // this note and the notes issued before it are counted (a credit takes away, a debit adds). Documents in the company's own currency only.
  let originalTotal: string | null = null, balanceAfter: string | null = null;
  if ((d.type === 'credit_note' || d.type === 'debit_note') && data.currency === d.company_currency) {
    const r = (await db.query(
      `SELECT o.gross_total::text AS total,
              (o.gross_total + coalesce((SELECT sum(CASE WHEN n.type = 'debit_note' THEN n.gross_total ELSE -n.gross_total END) FROM documents n
                 WHERE n.original_id = o.id AND n.type IN ('credit_note', 'debit_note') AND n.number IS NOT NULL AND n.voided_at IS NULL
                   AND coalesce(n.issued_at, n.created_at) <= coalesce(me.issued_at, me.created_at)), 0))::text AS balance
       FROM documents me JOIN documents o ON o.id = me.original_id WHERE me.id = $1`, [documentId])).rows[0];
    if (r) { originalTotal = r.total; balanceAfter = r.balance; }
  }
  const lk = logo ? R.logoKind(logo.data) : null;
  // the company's stamp: only when this document type has it switched on, on an A4 document that is issued and not voided
  const stamp = setting.printStamp && paper !== '80mm' && !d.voided_at ? await stampFor(db, companyId) : null;
  const bytes = await renderTaxDocument({
    kind: kind!, paper, data, accent: branding.accentColor, showMadeWith: branding.showMadeWith,
    logo: logo && lk ? { bytes: new Uint8Array(logo.data), kind: lk === 'png' ? 'png' : 'jpg' } : null, stamp,
    bank: bank.showOnDocuments ? { bankName: bank.bankName, accountName: bank.accountName, iban: bank.iban ? R.formatIban(bank.iban) : null, swift: bank.swift } : null,
    notesEn: setting.notesEn, notesAr: setting.notesAr, paymentTermsDays: setting.paymentTermsDays ?? (kind === 'tax_invoice' ? settings.companyTerms : null),
    qr, notCleared, idLabel: 'VAT', taxName: d.tax_name, originalTotal, balanceAfter,
    extraFields: await printedFields(db, documentId), topLines: opts.topLines,
  });
  const einv = country === 'SA' && kind !== 'quotation' && kind !== 'purchase_order'
    ? (await db.query(`SELECT cleared_xml, xml FROM einvoices WHERE document_id = $1 AND scheme = 'zatca' ORDER BY created_at DESC LIMIT 1`, [documentId])).rows[0] : null;
  const xmlText: string | null = einv?.cleared_xml ?? einv?.xml ?? null;
  const safe = String(d.number).replace(/[^\w.-]/g, '_');
  const title = `${TITLES[kind!][0]} ${d.number}`;
  const archived = await toPdfA3(bytes, { title, author: data.seller.name, subject: TITLES[kind!][0], lang: 'en', created: new Date(),
    attachment: xmlText ? { fileName: `${safe}.xml`, content: xmlText, description: 'ZATCA e-invoice (UBL 2.1 XML)' } : null });
  return { fileName: `${safe}.pdf`, bytes: archived, xmlAttached: Boolean(xmlText), qrTags: qr ? Object.keys(readZatcaQr(qr)).length : 0 };
}

/** What every document of a company shares: the name, tax number, logo, colour and notes. */
async function brand(db: Db, companyId: string, docType: R.DocType) {
  const co = (await db.query('SELECT name, name_ar AS "nameAr", vat_number AS "vatNumber", currency, tax_name AS "taxName" FROM companies WHERE id = $1', [companyId])).rows[0];
  if (!co) throw new HttpError(404, 'Not found.', 'err.notFound');
  const [branding, settings, logo] = await Promise.all([D.getBranding(db, companyId), D.getDocSettings(db, companyId), D.getLogo(db, companyId)]);
  const setting = settings.types.find((t) => t.docType === docType)!;
  const lk = logo ? R.logoKind(logo.data) : null;
  const stamp = setting.printStamp ? await stampFor(db, companyId) : null;
  return { currency: co.currency as string, brand: { taxName: co.taxName as string, sellerName: co.name as string, sellerNameAr: co.nameAr as string | null, vatNumber: co.vatNumber as string | null, accent: branding.accentColor, showMadeWith: branding.showMadeWith,
    logo: logo && lk ? { bytes: new Uint8Array(logo.data), kind: (lk === 'png' ? 'png' : 'jpg') as 'png' | 'jpg' } : null, notesEn: setting.notesEn, notesAr: setting.notesAr, stamp } };
}

/** The stamp image to print, or null when the company has none. */
async function stampFor(db: Db, companyId: string): Promise<StampImage | null> {
  const st = await D.getStamp(db, companyId);
  if (!st) return null;
  return { bytes: new Uint8Array(st.data), kind: st.contentType === 'image/png' ? 'png' : 'jpg', size: st.printSize };
}

/** A payment receipt (money in), payment voucher (money out) or refund voucher. */
export async function paymentReceiptPdf(db: Db, paymentId: string): Promise<{ fileName: string; bytes: Uint8Array }> {
  const p = await getPayment(db, paymentId);
  const { brand: b, currency } = await brand(db, p.companyId, 'payment_receipt');
  const c = (await db.query('SELECT name_ar AS "nameAr", vat_number AS "vatNumber" FROM contacts WHERE id = $1', [p.contactId])).rows[0] ?? {};
  const foreign = p.currency && p.currency !== currency;
  const allocated = (p.allocations as { amount: string; fxAmount: string | null }[]).reduce((t, a) => t + toCents(foreign ? (a.fxAmount ?? a.amount) : a.amount), 0n);
  const amount = foreign ? (p.fxAmount ?? p.amount) : p.amount;
  const bytes = await renderReceipt({ ...b, stamp: p.voidedAt ? null : b.stamp, number: p.number, date: p.date, direction: p.direction, isRefund: Boolean(p.isRefund), voided: Boolean(p.voidedAt), amount, currency: foreign ? p.currency : currency,
    method: p.method, reference: p.reference ?? null, accountName: p.accountName ?? null, party: { name: p.contactName, nameAr: c.nameAr ?? null, vatNumber: c.vatNumber ?? null },
    allocations: (p.allocations as { number: string; issueDate: string; grossTotal: string; fxGrossTotal: string | null; amount: string; fxAmount: string | null }[])
      .map((a) => ({ number: a.number, issueDate: a.issueDate, total: foreign ? (a.fxGrossTotal ?? a.grossTotal) : a.grossTotal, applied: foreign ? (a.fxAmount ?? a.amount) : a.amount })),
    unallocated: fromCents(toCents(amount) - allocated) });
  const archived = await toPdfA3(bytes, { title: `${p.number}`, author: b.sellerName, subject: 'Payment', lang: 'en', created: new Date() });
  return { fileName: `${String(p.number).replace(/[^\w.-]/g, '_')}.pdf`, bytes: archived };
}

/** A customer's or supplier's statement of account for a period. */
export async function statementPdf(db: Db, companyId: string, contactId: string, from: string, to: string, view?: string): Promise<{ fileName: string; bytes: Uint8Array }> {
  const s = await statement(db, companyId, contactId, from, to, view);
  const { brand: b, currency } = await brand(db, companyId, 'statement');
  const l = s.ledger as unknown as { opening: string; closing: string; rows: { date: string; number: string | null; memo: string | null; debit: string; credit: string; balance: string }[] };
  const bytes = await renderStatement({ ...b, currency, from, to, printedOn: new Date().toISOString().slice(0, 10), party: s.party, customer: { name: s.customer.name, nameAr: s.customer.nameAr ?? null, vatNumber: s.customer.vatNumber ?? null },
    opening: l.opening, closing: l.closing, rows: l.rows, open: s.open.map((o) => ({ number: o.number, dueDate: o.dueDate ?? null, amountDue: o.amountDue, daysOverdue: o.daysOverdue })), aging: s.aging as Record<string, string>, agingKeys: s.agingKeys });
  const archived = await toPdfA3(bytes, { title: `Statement of account ${to}`, author: b.sellerName, subject: 'Statement of account', lang: 'en', created: new Date() });
  return { fileName: `statement-${to}.pdf`, bytes: archived };
}

/** The company's own fields this document holds, for the details block (db/migrations/0116). Only fields with a value print. */
async function printedFields(db: Db, documentId: string) {
  const { fields, values } = await F.documentFields(db, documentId);
  return fields.filter((f) => values[f.id]).map((f) => ({ label: f.label, labelAr: f.labelAr, value: values[f.id]! }));
}

/** The kitchen ticket of a sale made at the restaurant till: order number, table, time and the items with quantities, no prices. Null when the document is not a till sale. */
export async function kitchenTicketPdf(db: Db, companyId: string, documentId: string): Promise<{ fileName: string; bytes: Uint8Array } | null> {
  const k = await kitchenTicketData(db, companyId, documentId);
  if (!k) return null;
  const { brand: b } = await brand(db, companyId, 'statement');
  const bytes = await renderKitchenTicket({ companyName: b.sellerName, companyNameAr: b.sellerNameAr, accent: b.accent, orderNo: k.orderNo, tableNo: k.tableNo, orderDate: k.orderDate, time: k.time,
    invoiceNumber: k.invoiceNumber, items: k.items });
  return { fileName: `kitchen-order-${k.orderNo}.pdf`, bytes };
}

/** The trip sheet of a Logistics job: what the driver carries and the receiver signs. No prices. */
export async function tripSheetPdf(db: Db, jobId: string): Promise<{ fileName: string; bytes: Uint8Array }> {
  const j = (await db.query(
    `SELECT j.company_id AS "companyId", j.number, j.customer_reference AS "customerReference", j.transport_doc_no AS "transportDocNo", j.international, j.cargo_description AS cargo,
            j.weight_kg::text AS "weightKg", j.quantity::text AS quantity, j.distance_km::text AS "distanceKm", j.extra_stops AS "extraStops", j.notes,
            to_char(j.pickup_at AT TIME ZONE co.timezone, 'YYYY-MM-DD"T"HH24:MI') AS "pickupAt", j.delivery_due::text AS "deliveryDue",
            coalesce(pl.name, j.pickup_text, '—') AS pickup, pl.name_ar AS "pickupAr", coalesce(dl.name, j.delivery_text, '—') AS delivery, dl.name_ar AS "deliveryAr",
            cu.name AS "customerName", cu.name_ar AS "customerNameAr", v.plate_no AS "plateNo", v.vehicle_type AS "vehicleType",
            dr.name AS "driverName", dr.id_number AS "driverId", dr.licence_no AS "driverLicence", dr.phone AS "driverPhone"
     FROM logistics_jobs j JOIN companies co ON co.id = j.company_id JOIN contacts cu ON cu.id = j.customer_id LEFT JOIN logistics_locations pl ON pl.id = j.pickup_location_id
       LEFT JOIN logistics_locations dl ON dl.id = j.delivery_location_id LEFT JOIN logistics_vehicles v ON v.id = j.vehicle_id LEFT JOIN logistics_drivers dr ON dr.id = j.driver_id
     WHERE j.id = $1`, [jobId])).rows[0];
  if (!j) throw new HttpError(404, 'Not found.', 'err.notFound');
  const { brand: b } = await brand(db, j.companyId, 'statement');
  const bytes = await renderTripSheet({ sellerName: b.sellerName, sellerNameAr: b.sellerNameAr, vatNumber: b.vatNumber, accent: b.accent, logo: b.logo, showMadeWith: b.showMadeWith,
    number: j.number, printedOn: new Date().toISOString().slice(0, 10), customer: { name: j.customerName, nameAr: j.customerNameAr }, customerReference: j.customerReference, transportDocNo: j.transportDocNo, international: j.international,
    pickup: j.pickup, pickupAr: j.pickupAr, delivery: j.delivery, deliveryAr: j.deliveryAr, pickupAt: j.pickupAt, deliveryDue: j.deliveryDue, cargo: j.cargo, weightKg: j.weightKg, quantity: j.quantity, distanceKm: j.distanceKm,
    extraStops: j.extraStops, vehicle: j.plateNo ? { plateNo: j.plateNo, type: j.vehicleType } : null,
    driver: j.driverName ? { name: j.driverName, idNumber: j.driverId, licenceNo: j.driverLicence, phone: j.driverPhone } : null, notes: j.notes });
  const archived = await toPdfA3(bytes, { title: `Trip sheet ${j.number}`, author: b.sellerName, subject: 'Trip sheet', lang: 'en', created: new Date() });
  return { fileName: `trip-sheet-${String(j.number).replace(/[^\w.-]/g, '_')}.pdf`, bytes: archived };
}

/** The monthly summary of a company: the month's results against last month's, the documents issued, VAT, cash and the position at month end. */
export async function monthlySummaryPdf(db: Db, companyId: string, month: string): Promise<{ fileName: string; bytes: Uint8Array }> {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) bad('Choose the month.', 'err.invalid');
  const y = Number(month.slice(0, 4)), m = Number(month.slice(5, 7));
  const day = (yy: number, mm: number, dd: number) => new Date(Date.UTC(yy, mm - 1, dd)).toISOString().slice(0, 10);
  const from = `${month}-01`, to = day(y, m + 1, 0), lastFrom = day(y, m - 1, 1), lastTo = day(y, m, 0);
  const [now, before, own, vat, cash] = await Promise.all([
    RP.profitAndLoss(db, companyId, from, to), RP.profitAndLoss(db, companyId, lastFrom, lastTo), RP.ownerSummary(db, companyId, to),
    RP.vatReturn(db, companyId, from, to), RP.cashFlow(db, companyId, from, to)]);
  const rows = (await db.query(
    `SELECT type, count(*)::int AS n, coalesce(sum(net_total), 0)::numeric(18,2)::text AS net, coalesce(sum(vat_total), 0)::numeric(18,2)::text AS vat
     FROM documents WHERE company_id = $1 AND status IN ('issued', 'invoiced') AND issue_date BETWEEN $2 AND $3
       AND type IN ('invoice', 'credit_note', 'bill', 'supplier_credit', 'expense', 'claim') GROUP BY type`, [companyId, from, to])).rows as { type: string; n: number; net: string; vat: string }[];
  const act = (...types: string[]): Act => {
    const hit = rows.filter((r) => types.includes(r.type));
    return { count: hit.reduce((t, r) => t + r.n, 0), net: fromCents(hit.reduce((t, r) => t + toCents(r.net), 0n)), vat: fromCents(hit.reduce((t, r) => t + toCents(r.vat), 0n)) };
  };
  const { brand: b, currency } = await brand(db, companyId, 'statement');
  const label = (locale: string) => new Date(`${from}T00:00:00Z`).toLocaleString(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const amounts = (p: typeof now) => ({ revenue: p.revenue, costOfSales: p.costOfSales, grossProfit: p.grossProfit, indirect: p.indirectExpenses, otherIncome: p.otherIncome, netProfit: p.netProfit });
  const out = vat.outputVat, inn = vat.inputVat;   // the worksheet's own totals: the VAT of the month's documents and Journal entries
  const bytes = await renderMonthlySummary({ taxName: b.taxName, sellerName: b.sellerName, sellerNameAr: b.sellerNameAr, vatNumber: b.vatNumber, accent: b.accent, logo: b.logo, showMadeWith: b.showMadeWith,
    currency, month, monthLabel: [label('en-GB'), label('ar-SA-u-ca-gregory-nu-latn')], from, to, printedOn: new Date().toISOString().slice(0, 10), results: amounts(now), last: amounts(before),
    activity: { invoices: act('invoice'), credits: act('credit_note'), bills: act('bill'), supplierCredits: act('supplier_credit'), expenses: act('expense', 'claim') },
    vat: { output: out, input: inn, net: fromCents(toCents(out) - toCents(inn)) },
    cash: { opening: cash.opening, operating: cash.totals.operating, investing: cash.totals.investing, financing: cash.totals.financing, closing: cash.closing },
    position: own.position, topExpenses: own.topExpenses.map((e) => ({ name: e.name, nameAr: e.nameAr, amount: e.amount })), topCustomers: own.topCustomers.map((c) => ({ name: c.name, nameAr: c.nameAr, amount: c.amount })) });
  const archived = await toPdfA3(bytes, { title: `Monthly summary ${month}`, author: b.sellerName, subject: 'Monthly summary', lang: 'en', created: new Date() });
  return { fileName: `monthly-summary-${month}.pdf`, bytes: archived };
}

const PURCHASE_TYPES = ['bill', 'supplier_credit', 'expense', 'claim'] as const;
const PDF_NAME = (s: string) => s.replace(/[^\w.-]/g, '_');
const addC = (a: string, b: string) => fromCents(toCents(a) + toCents(b));

/** A supplier's bill, supplier credit, expense voucher or expense claim as a PDF (a draft prints with a DRAFT badge). */
export async function purchaseDocumentPdf(db: Db, documentId: string): Promise<{ fileName: string; bytes: Uint8Array }> {
  const d = await getDocument(db, documentId) as any;
  if (!(PURCHASE_TYPES as readonly string[]).includes(d.type)) bad('This kind of document has its own PDF.', 'err.pdfType');
  const { brand: b, currency } = await brand(db, d.companyId, 'statement');
  const c = d.contact as { name: string; nameAr?: string | null; vatNumber?: string | null; crNumber?: string | null; address?: string | null; city?: string | null } | null;
  const s = d.seller as { name: string; nameAr: string | null; vatNumber: string | null; crNumber: string | null; address: string | null; city: string | null };
  const addr = (a?: string | null, city?: string | null) => [a, city].filter(Boolean).join(', ') || null;
  const bytes = await renderPurchaseDocument({ ...b, type: d.type, status: d.status, number: d.number, reference: d.reference ?? null, issueDate: d.issueDate, dueDate: d.dueDate ?? null, currency: s ? currency : currency,
    paidFromName: d.paidFromName ?? null,
    party: { name: c?.name ?? d.payee ?? d.contactName ?? '—', nameAr: c?.nameAr ?? null, vatNumber: c?.vatNumber ?? null, crNumber: c?.crNumber ?? null, address: addr(c?.address, c?.city) },
    seller: { name: s.name, nameAr: s.nameAr, vatNumber: s.vatNumber, crNumber: s.crNumber, address: addr(s.address, s.city) },
    lines: (d.lines as any[]).map((l) => { const disc = addC(l.discountAmount || '0.00', l.docDiscount || '0.00'); return { no: l.lineNo, description: l.description, account: `${l.accountCode} ${l.accountName}`, quantity: l.quantity, unitPrice: l.unitPrice,
      discount: disc, net: l.net, vat: l.vat, total: addC(l.net, l.vat) }; }),
    netTotal: d.netTotal, vatTotal: d.vatTotal, grossTotal: d.grossTotal, amountDue: d.amountDue ?? null, notes: d.notes ?? null,
    submittedBy: d.submittedByName ?? null, decidedBy: d.decidedByName ?? null, posted: Boolean(d.journalEntryId) });
  const archived = await toPdfA3(bytes, { title: `${d.type} ${d.number ?? 'draft'}`, author: b.sellerName, subject: d.type, lang: 'en', created: new Date() });
  return { fileName: `${PDF_NAME(`${d.type}-${d.number ?? 'draft'}`)}.pdf`, bytes: archived };
}

/** A goods received or goods delivered note as a PDF. `restaurant` names a restaurant's receipt "Materials Received" and a customer-less delivery "Waste Note". */
export async function stockNotePdf(db: Db, noteId: string, opts: { restaurant?: boolean } = {}): Promise<{ fileName: string; bytes: Uint8Array }> {
  const n = await getNote(db, noteId) as any;
  const { brand: b, currency } = await brand(db, n.companyId, 'statement');
  const bytes = await renderStockNote({ ...b, type: n.type, status: n.status, number: n.number, date: n.date, reference: n.reference ?? null, notes: n.notes ?? null, currency, restaurant: Boolean(opts.restaurant),
    party: n.contactName ? { name: n.contactName, nameAr: n.contactNameAr ?? null } : null, account: `${n.otherAccountCode} ${n.otherAccountName}`, warehouse: n.warehouseName ?? null, wasteReason: n.wasteReason ?? null,
    vehicleNumber: n.vehicleNumber ?? null, driverName: n.driverName ?? n.gateDriver ?? null, driverIdNumber: n.driverIdNumber ?? null, gateNumber: n.gateNumber ?? null, totalValue: n.totalValue,
    lines: (n.lines as any[]).map((l) => ({ sku: l.sku, name: l.name, nameAr: l.nameAr ?? null, unit: l.unit, quantity: l.quantity, unitCost: l.unitCost ?? null, value: l.value, costCentre: l.costCentre ?? null })) });
  const archived = await toPdfA3(bytes, { title: `Goods note ${n.number ?? 'draft'}`, author: b.sellerName, subject: 'Goods note', lang: 'en', created: new Date() });
  return { fileName: `${PDF_NAME(`${n.type}-${n.number ?? 'draft'}`)}.pdf`, bytes: archived };
}

/** The gate pass of one truck visit. */
export async function gatePassPdf(db: Db, visitId: string): Promise<{ fileName: string; bytes: Uint8Array }> {
  const v = await getVisit(db, visitId) as any;
  const { brand: b } = await brand(db, v.companyId, 'statement');
  const at = (x: unknown) => (x ? new Date(x as string).toISOString().slice(0, 16).replace('T', ' ') : null);
  const bytes = await renderGatePass({ ...b, number: v.number, truckNumber: v.truckNumber, truckType: v.truckType ?? null, driverName: v.driverName, driverIdNumber: v.driverIdNumber, driverPhone: v.driverPhone ?? null,
    transporter: v.transporter ?? null, notes: v.notes ?? null, status: v.status, enteredAt: at(v.enteredAt) ?? '', leftAt: at(v.leftAt), enteredByName: v.enteredByName ?? null, releasedByName: v.releasedByName ?? null,
    releaseReason: v.releaseReason ?? null, cancelReason: v.cancelReason ?? null, noteList: (v.noteList as any[]).map((x) => ({ number: x.number, status: x.status, type: x.type })) });
  const archived = await toPdfA3(bytes, { title: `Gate pass ${v.number}`, author: b.sellerName, subject: 'Gate pass', lang: 'en', created: new Date() });
  return { fileName: `gate-pass-${PDF_NAME(String(v.number))}.pdf`, bytes: archived };
}

/** The payslips of a payroll run, one page per person; `lineId` limits it to one person. */
export async function payslipsPdf(db: Db, runId: string, lineId?: string | null): Promise<{ fileName: string; bytes: Uint8Array }> {
  const run = await getRun(db, runId) as any;
  const staff = await employees(db, run.companyId);
  const picked = (run.lines as any[]).filter((l) => !lineId || l.id === lineId);
  if (!picked.length) throw new HttpError(404, 'Not found.', 'err.notFound');
  const { brand: b, currency } = await brand(db, run.companyId, 'statement');
  const month = new Date(`${run.periodEnd}T00:00:00Z`);
  const lab = (loc: string) => month.toLocaleString(loc, { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const bytes = await renderPayslips({ ...b, currency, periodEnd: run.periodEnd, monthLabel: [lab('en-GB'), lab('ar-SA-u-ca-gregory-nu-latn')], paidOn: run.paidOn ?? null,
    lines: picked.map((l) => { const e = staff.find((x) => x.id === l.contactId); return { name: l.name, nameAr: l.nameAr ?? null, employeeNo: l.employeeNo ?? null, jobTitle: l.jobTitle ?? null, idNumber: e?.idNumber ?? null, iban: e?.iban ?? null,
      basic: l.basic, housing: l.housing, transport: l.transport, otherAllowance: l.otherAllowance, overtime: l.overtime, overtimeHours: l.overtimeHours ?? '0', bonus: l.bonus, gross: l.gross,
      absence: l.absence, sick: l.sick, insuranceEmployee: l.insuranceEmployee, loan: l.loan, advance: l.advance ?? '0.00', advanceBalance: l.advanceBalance ?? '0.00', otherDeductions: l.otherDeductions, net: l.net,
      unpaidDays: l.unpaidDays ?? 0, absentDays: l.absentDays ?? 0, vacationDays: l.vacationDays ?? 0, note: l.note ?? null }; }) });
  return { fileName: `payslips-${run.periodEnd.slice(0, 7)}${lineId ? `-${PDF_NAME(String(picked[0].name))}` : ''}.pdf`, bytes };
}

/** A payment reminder to a customer: the invoices past their due date as at `asOf`, the total overdue and how to pay. Nothing overdue: no letter. */
export async function reminderLetterPdf(db: Db, companyId: string, contactId: string, asOf: string): Promise<{ fileName: string; bytes: Uint8Array }> {
  const st = await statement(db, companyId, contactId, `${asOf.slice(0, 4)}-01-01`, asOf);
  if (st.party !== 'customer') bad('A payment reminder is for a customer.', 'err.reminderCustomer');
  const items = st.open.filter((o) => o.daysOverdue > 0).sort((a, b) => b.daysOverdue - a.daysOverdue);
  if (!items.length) bad('Nothing is overdue for this customer.', 'err.noOverdue');
  const { brand: b, currency } = await brand(db, companyId, 'statement');
  const bank = await D.getBank(db, companyId);
  const total = fromCents(items.reduce((t, o) => t + toCents(o.amountDue), 0n));
  const bytes = await renderReminderLetter({ ...b, currency, asOf, printedOn: new Date().toISOString().slice(0, 10),
    customer: { name: st.customer.name, nameAr: st.customer.nameAr ?? null, vatNumber: st.customer.vatNumber ?? null },
    items: items.map((o) => ({ number: o.number, dueDate: o.dueDate ?? null, daysOverdue: o.daysOverdue, amountDue: o.amountDue })), total,
    bank: bank.showOnDocuments ? { bankName: bank.bankName, accountName: bank.accountName, iban: bank.iban, swift: bank.swift } : null });
  const archived = await toPdfA3(bytes, { title: `Payment reminder ${st.customer.name}`, author: b.sellerName, subject: 'Payment reminder', lang: 'en', created: new Date() });
  return { fileName: `payment-reminder-${PDF_NAME(st.customer.name)}-${asOf}.pdf`, bytes: archived };
}

/** The VAT return worksheet for a period as a PDF. */
export async function vatReturnPdf(db: Db, companyId: string, from: string, to: string): Promise<{ fileName: string; bytes: Uint8Array }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || to < from) bad('Choose the dates.', 'err.date');
  const v = await RP.vatReturn(db, companyId, from, to) as any;
  const { brand: b, currency } = await brand(db, companyId, 'statement');
  const bytes = await renderVatReturn({ ...b, currency, from, to, printedOn: new Date().toISOString().slice(0, 10), sales: v.sales, purchases: v.purchases,
    outputVat: v.outputVat, inputVat: v.inputVat, netVat: v.netVat, books: v.books, agrees: Boolean(v.agreesWithBooks),
    unplaced: (v.unplaced as any[]).map((u) => ({ date: u.date, memo: u.memo, account: u.account, vat: u.vat })) });
  const archived = await toPdfA3(bytes, { title: `VAT return worksheet ${from} to ${to}`, author: b.sellerName, subject: 'VAT return worksheet', lang: 'en', created: new Date() });
  return { fileName: `vat-return-${from}-to-${to}.pdf`, bytes: archived };
}

/** The bank reconciliation statement of a bank account, as at the date of its last imported statement line. */
export async function bankReconciliationPdf(db: Db, bankAccountId: string): Promise<{ fileName: string; bytes: Uint8Array }> {
  const r = await reconciliation(db, bankAccountId);
  const statementDate = r.statementDate ?? bad('Import a bank statement first.', 'err.noStatement');
  const { brand: b, currency } = await brand(db, r.account.companyId, 'statement');
  const bytes = await renderBankReconciliation({ ...b, currency, printedOn: new Date().toISOString().slice(0, 10),
    account: { name: r.account.name, nameAr: r.account.nameAr ?? null, bankName: r.account.bankName ?? null, iban: r.account.iban ?? null, code: r.account.code },
    statementDate, statementBalance: r.statementBalance, booksBalance: r.booksBalance ?? '0.00', adjustedBooks: r.adjustedBooks ?? null, difference: r.difference,
    inBooksOnly: r.inBooksOnly.map((x) => ({ date: x.date, memo: x.memo ?? null, amount: x.amount })),
    onStatementOnly: r.onStatementOnly.map((x: any) => ({ date: x.date, description: x.description ?? '', amount: x.amount })) });
  const archived = await toPdfA3(bytes, { title: `Bank reconciliation ${r.account.name} ${statementDate}`, author: b.sellerName, subject: 'Bank reconciliation statement', lang: 'en', created: new Date() });
  return { fileName: `bank-reconciliation-${PDF_NAME(r.account.name)}-${statementDate}.pdf`, bytes: archived };
}

/** A stock count as a PDF: `blank` prints the sheet to take to the shelves (no system quantities), otherwise the count with its differences. */
export async function stockCountPdf(db: Db, countId: string, opts: { blank?: boolean } = {}): Promise<{ fileName: string; bytes: Uint8Array }> {
  const c = await getCount(db, countId);
  const { brand: b, currency } = await brand(db, c.companyId, 'statement');
  const blank = Boolean(opts.blank);
  const bytes = await renderStockCount({ ...b, currency, number: c.number ?? null, date: c.date, status: c.status === 'posted' ? 'posted' : 'draft', warehouse: c.warehouseName, blank,
    lines: c.lines.map((l: any) => ({ sku: l.sku, name: l.name, nameAr: l.nameAr ?? null, unit: l.unit ?? '', systemQty: l.systemQty, countedQty: l.countedQty, difference: l.difference, estimate: l.estimate ?? null })) });
  const archived = await toPdfA3(bytes, { title: `Stock count ${c.number ?? c.date} ${c.warehouseName}`, author: b.sellerName, subject: 'Stock count sheet', lang: 'en', created: new Date() });
  return { fileName: `stock-count-${blank ? 'sheet-' : ''}${c.number ?? c.date}.pdf`, bytes: archived };
}

/** A salary certificate for one employee: their details and monthly pay from the HR record. `to` names who it is addressed to (a bank, an embassy). */
export async function salaryCertificatePdf(db: Db, contactId: string, to?: string): Promise<{ fileName: string; bytes: Uint8Array }> {
  const e = await employee(db, contactId);
  const joinDate = (e.hasProfile ? e.joinDate : null) ?? bad("Enter this person's HR details first.", 'err.noProfile');
  const { brand: b, currency } = await brand(db, e.companyId, 'statement');
  const total = fromCents(toCents(e.basic) + toCents(e.housing) + toCents(e.transport) + toCents(e.otherAllowance));
  const addressedTo = String(to ?? '').trim().slice(0, 80) || null;
  const bytes = await renderSalaryCertificate({ ...b, currency, issuedOn: new Date().toISOString().slice(0, 10), addressedTo,
    employee: { name: e.name, nameAr: e.nameAr ?? null, employeeNo: e.employeeNo ?? null, nationality: e.nationality ?? null, idNumber: e.idNumber ?? null, jobTitle: e.jobTitle ?? null, joinDate, leavingDate: e.leavingDate ?? null },
    pay: { basic: e.basic, housing: e.housing, transport: e.transport, other: e.otherAllowance, total } });
  const archived = await toPdfA3(bytes, { title: `Salary certificate ${e.name}`, author: b.sellerName, subject: 'Salary certificate', lang: 'en', created: new Date() });
  return { fileName: `salary-certificate-${PDF_NAME(e.name)}.pdf`, bytes: archived };
}

/** The final settlement of an employee who has left, as posted: leaving date, end-of-service benefit, leave pay, recoveries and the amount due. */
export async function settlementStatementPdf(db: Db, contactId: string): Promise<{ fileName: string; bytes: Uint8Array }> {
  const e = await employee(db, contactId);
  const s = (await db.query(`SELECT leaving_date::text AS "leavingDate", reason, service_days AS "serviceDays", eos_amount::text AS "eosAmount", leave_days::text AS "leaveDays", leave_pay::text AS "leavePay",
      loan_recovered::text AS "loanRecovered", advance_recovered::text AS "advanceRecovered", total_due::text AS "totalDue" FROM eos_settlements WHERE contact_id = $1 ORDER BY created_at DESC LIMIT 1`, [contactId])).rows[0];
  if (!s) bad("This person's final settlement has not been made yet.", 'err.notSettled');
  const { brand: b, currency } = await brand(db, e.companyId, 'statement');
  const bytes = await renderSettlementStatement({ ...b, currency, printedOn: new Date().toISOString().slice(0, 10),
    employee: { name: e.name, nameAr: e.nameAr ?? null, employeeNo: e.employeeNo ?? null, jobTitle: e.jobTitle ?? null, joinDate: e.joinDate ?? s.leavingDate }, ...s });
  const archived = await toPdfA3(bytes, { title: `End of service settlement ${e.name}`, author: b.sellerName, subject: 'End of service settlement', lang: 'en', created: new Date() });
  return { fileName: `end-of-service-settlement-${PDF_NAME(e.name)}.pdf`, bytes: archived };
}

/** The petty cash book of one fund for a period: opening balance, what was paid in, each voucher, closing balance. */
export async function pettyCashBookPdf(db: Db, fundId: string, from: string, to: string): Promise<{ fileName: string; bytes: Uint8Array }> {
  const r = await pettyCashBook(db, fundId, from, to);
  const f = r.fund as unknown as { companyId: string; name: string; nameAr: string | null; custodianName: string; floatAmount: string; voucherLimit: string };
  const { brand: b, currency } = await brand(db, f.companyId, 'statement');
  const bytes = await renderPettyCashBook({ ...b, currency, from, to,
    fund: { name: f.name, nameAr: f.nameAr, custodian: f.custodianName, floatAmount: f.floatAmount, voucherLimit: f.voucherLimit },
    opening: r.opening, receipts: r.receipts, payments: r.payments, closing: r.closing,
    lines: r.lines.map((l: any) => ({ date: l.date, ref: l.number ?? '', text: l.memo || l.payee || '', debit: l.debit, credit: l.credit, balance: l.balance })) });
  const archived = await toPdfA3(bytes, { title: `Petty cash book ${f.name} ${from} ${to}`, author: b.sellerName, subject: 'Petty cash book', lang: 'en', created: new Date() });
  return { fileName: `petty-cash-book-${PDF_NAME(f.name)}-${from}-${to}.pdf`, bytes: archived };
}
