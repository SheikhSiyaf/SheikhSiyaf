// PDF phase C: the tax documents as PDF files, made on the server. Gathers what the books already hold (the e-invoice data, the company's logo,
// colour, bank details and notes from phase A, the QR the e-invoice carries) and hands it to the renderer (src/pdf/taxDocument.ts).
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { zatcaQrPayload, zatcaTimestamp } from '../einvoice/zatcaQr.js';
import { invoiceData, forDocument } from './einvoiceService.js';
import * as D from './companyDocsService.js';
import * as R from './companyDocsRules.js';
import { renderTaxDocument, type TaxKind } from '../pdf/taxDocument.js';

const bad = (m: string, k?: string): never => { throw new HttpError(400, m, k); };

/** The kind of tax document a posted document is: a sale to a buyer with a tax number is a (standard) tax invoice, otherwise it is simplified. */
export function kindOf(type: string, buyerVatNumber: string | null | undefined): TaxKind | null {
  if (type === 'credit_note') return 'credit_note';
  if (type === 'debit_note') return 'debit_note';
  if (type === 'invoice') return buyerVatNumber ? 'tax_invoice' : 'simplified_invoice';
  return null;
}

export async function taxDocumentPdf(db: Db, documentId: string, opts: { paper?: string } = {}): Promise<{ fileName: string; bytes: Uint8Array }> {
  const d = (await db.query(`SELECT d.id, d.type, d.status, d.number, d.issued_at, d.company_id FROM documents d WHERE d.id = $1`, [documentId])).rows[0];
  if (!d) throw new HttpError(404, 'Not found.', 'err.notFound');
  if (d.status === 'draft' || !d.number) bad('Issue the document first: the PDF carries its number and QR code.', 'err.pdfDraft');
  const { data, country } = await invoiceData(db, documentId, documentId);
  const kind = kindOf(d.type, data.buyer?.vatNumber);
  if (!kind) bad('This kind of document has no tax PDF.', 'err.pdfType');
  const companyId = d.company_id as string;
  const [branding, settings, bank, logo] = await Promise.all([D.getBranding(db, companyId), D.getDocSettings(db, companyId), D.getBank(db, companyId), D.getLogo(db, companyId)]);
  const setting = settings.types.find((t) => t.docType === kind)!;
  const paper = (R.papersFor(kind as R.DocType) as string[]).includes(String(opts.paper)) ? String(opts.paper) as R.Paper : (setting.paper as R.Paper);
  // the QR: ZATCA's (cleared) code or the stamped one when the e-invoice has one, else the phase 1 code. Only Saudi companies print one.
  let qr: string | null = null, notCleared = false;
  if (country === 'SA') {
    const e = (await forDocument(db, documentId))[0];
    notCleared = Boolean(e?.notCleared);
    qr = e?.printQr
      ?? (data.seller.vatNumber ? zatcaQrPayload({ sellerName: data.seller.name, vatNumber: data.seller.vatNumber, timestamp: zatcaTimestamp(d.issued_at ? new Date(d.issued_at).toISOString() : null, data.issueDate), total: data.grossTotal, vatTotal: data.vatTotal }) : null);
  }
  const lk = logo ? R.logoKind(logo.data) : null;
  const bytes = await renderTaxDocument({
    kind: kind!, paper, data, accent: branding.accentColor, showMadeWith: branding.showMadeWith,
    logo: logo && lk ? { bytes: new Uint8Array(logo.data), kind: lk === 'png' ? 'png' : 'jpg' } : null,
    bank: bank.showOnDocuments ? { bankName: bank.bankName, accountName: bank.accountName, iban: bank.iban ? R.formatIban(bank.iban) : null, swift: bank.swift } : null,
    notesEn: setting.notesEn, notesAr: setting.notesAr, paymentTermsDays: setting.paymentTermsDays ?? (kind === 'tax_invoice' ? settings.companyTerms : null),
    qr, notCleared, idLabel: country === 'AE' ? 'TRN' : 'VAT',
  });
  return { fileName: `${String(d.number).replace(/[^\w.-]/g, '_')}.pdf`, bytes };
}
