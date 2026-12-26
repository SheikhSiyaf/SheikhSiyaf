// Oman e-invoicing (Fawtara): the PINT OM UBL 2.1 invoice or credit note (Peppol "urn:peppol:pint:billing-1@om-1").
// Written from the OpenPeppol "PINT Oman" billing specification v1.1.3. Three placements are NOT stated in the text of that page
// and are taken from how the other PINT country specifications do it; they are collected under BINDINGS so one edit moves them
// once a provider's test system has confirmed them: where the transaction type goes, where the exchange rate goes, and the
// seller's Peppol endpoint scheme.
import { el, esc, text } from '../zatca/ubl.js';
import { calculate, normRate, toOmr, type OmanTotals } from './calc.js';
import { fromBaisa } from './baisa.js';
import { transactionBitmap, type OmanInvoiceData, type OmanParty } from './types.js';

export const CUSTOMIZATION_ID = 'urn:peppol:pint:billing-1@om-1';
export const PROFILE_ID = 'urn:peppol:bis:billing';
export const TYPE_CODE = { invoice: '380', credit_note: '381' } as const;
/** UNVERIFIED placements, see the note at the top of the file. */
export const BINDINGS = { transactionType: 'cbc:ProfileExecutionID', exchangeRate: 'cac:TaxExchangeRate/cbc:CalculationRate', sellerUuid: 'cbc:AdditionalAccountID' } as const;

const NS_INVOICE = { xmlns: 'urn:oasis:names:specification:ubl:schema:xsd:Invoice-2' };
const NS_CREDIT = { xmlns: 'urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2' };
const NS_COMMON = { 'xmlns:cac': 'urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2', 'xmlns:cbc': 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2' };
const amt = (cur: string) => ({ currencyID: cur });
const dp = (b: bigint, n: 2 | 3) => fromBaisa(b, n);

function party(p: OmanParty, withUuid: boolean): string {
  return el('cac:Party', null,
    p.peppolId && el('cbc:EndpointID', { schemeID: p.peppolId.scheme }, text(p.peppolId.value)),
    p.crNumber && el('cac:PartyIdentification', null, el('cbc:ID', { schemeID: 'CRN' }, text(p.crNumber))),
    (p.street || p.city || p.country) && el('cac:PostalAddress', null,
      p.street && el('cbc:StreetName', null, text(p.street)), p.city && el('cbc:CityName', null, text(p.city)),
      p.postalCode && el('cbc:PostalZone', null, text(p.postalCode)),
      el('cac:Country', null, el('cbc:IdentificationCode', null, text(p.country || 'OM')))),
    p.vatNumber && el('cac:PartyTaxScheme', null, el('cbc:CompanyID', null, text(p.vatNumber)), el('cac:TaxScheme', null, el('cbc:ID', null, 'VAT'))),
    el('cac:PartyLegalEntity', null, el('cbc:RegistrationName', null, text(p.name))),
    p.email && el('cac:Contact', null, el('cbc:ElectronicMail', null, text(p.email))));
}
function taxCategory(cat: string, rate: string, tag: 'cac:TaxCategory' | 'cac:ClassifiedTaxCategory', reason?: { code?: string; text: string }): string {
  return el(tag, null, el('cbc:ID', null, cat), el('cbc:Percent', null, rate),
    tag === 'cac:TaxCategory' && cat !== 'S' && reason?.code && el('cbc:TaxExemptionReasonCode', null, text(reason.code)),
    tag === 'cac:TaxCategory' && cat !== 'S' && reason && el('cbc:TaxExemptionReason', null, text(reason.text)),
    el('cac:TaxScheme', null, el('cbc:ID', null, 'VAT')));
}

/** The PINT OM invoice or credit note as XML (unsigned: Oman's Peppol route carries no invoice signature of ours). */
export function omanInvoiceXml(d: OmanInvoiceData, totals: OmanTotals = calculate(d)): string {
  const credit = d.type === 'credit_note';
  const cur = d.currency;
  const foreign = cur !== 'OMR';
  const lineTag = credit ? 'cac:CreditNoteLine' : 'cac:InvoiceLine';
  const qtyTag = credit ? 'cbc:CreditedQuantity' : 'cbc:InvoicedQuantity';
  const reasonFor = (c: 'Z' | 'E' | 'O') => d.exemptionReasons?.[c];
  const body = [
    el('cbc:CustomizationID', null, CUSTOMIZATION_ID),
    el('cbc:ProfileID', null, PROFILE_ID),
    el(BINDINGS.transactionType, null, transactionBitmap(d.transaction)),
    el('cbc:ID', null, text(d.number)),
    el('cbc:UUID', null, d.uuid),
    el('cbc:IssueDate', null, d.issueDate),
    el('cbc:IssueTime', null, d.issueTime),
    !credit && d.dueDate && el('cbc:DueDate', null, d.dueDate),
    credit ? el('cbc:CreditNoteTypeCode', null, TYPE_CODE.credit_note) : el('cbc:InvoiceTypeCode', null, TYPE_CODE.invoice),
    d.note && el('cbc:Note', null, text(d.note)),
    el('cbc:DocumentCurrencyCode', null, cur),
    foreign && el('cbc:TaxCurrencyCode', null, 'OMR'),
    d.period && el('cac:InvoicePeriod', null, el('cbc:StartDate', null, d.period.start), el('cbc:EndDate', null, d.period.end)),
    d.original && el('cac:BillingReference', null, el('cac:InvoiceDocumentReference', null,
      el('cbc:ID', null, text(d.original.number)), el('cbc:UUID', null, d.original.uuid), el('cbc:IssueDate', null, d.original.issueDate))),
    el('cac:AccountingSupplierParty', null, d.seller.uuid && el(BINDINGS.sellerUuid, null, d.seller.uuid), party(d.seller, true)),
    el('cac:AccountingCustomerParty', null, d.buyer ? party(d.buyer, false) : ''),
    el('cac:PaymentMeans', null, el('cbc:PaymentMeansCode', null, text(d.paymentMeans)), d.reason && el('cbc:InstructionNote', null, text(d.reason))),
    foreign && d.exchangeRate && el('cac:TaxExchangeRate', null, el('cbc:SourceCurrencyCode', null, cur), el('cbc:TargetCurrencyCode', null, 'OMR'),
      el('cbc:CalculationRate', null, d.exchangeRate)),
    foreign && d.exchangeRate && el('cac:TaxTotal', null, el('cbc:TaxAmount', amt('OMR'), dp(toOmr(totals.vatTotal, d.exchangeRate), 2))),
    el('cac:TaxTotal', null, el('cbc:TaxAmount', amt(cur), dp(totals.vatTotal, 2)),
      ...totals.categories.map((c) => el('cac:TaxSubtotal', null,
        el('cbc:TaxableAmount', amt(cur), dp(c.taxable, 2)), el('cbc:TaxAmount', amt(cur), dp(c.vat, 2)),
        taxCategory(c.category, c.rate === '0.00' ? '0' : normRate(c.rate), 'cac:TaxCategory', c.category === 'S' ? undefined : reasonFor(c.category))))),
    el('cac:LegalMonetaryTotal', null,
      el('cbc:LineExtensionAmount', amt(cur), dp(totals.lineNetSum, 3)),
      el('cbc:TaxExclusiveAmount', amt(cur), dp(totals.netTotal, 2)),
      el('cbc:TaxInclusiveAmount', amt(cur), dp(totals.grossTotal, 2)),
      totals.prepaid > 0n && el('cbc:PrepaidAmount', amt(cur), dp(totals.prepaid, 2)),
      el('cbc:PayableAmount', amt(cur), dp(totals.payable, 2))),
    ...d.lines.map((l, i) => {
      const c = totals.lines[i]!;
      return el(lineTag, null,
        el('cbc:ID', null, String(l.no)),
        el(qtyTag, { unitCode: l.unit }, l.quantity),
        el('cbc:LineExtensionAmount', amt(cur), dp(c.net, 3)),
        (l.discount ?? 0n) > 0n && el('cac:AllowanceCharge', null, el('cbc:ChargeIndicator', null, 'false'), el('cbc:AllowanceChargeReason', null, 'Discount'), el('cbc:Amount', amt(cur), dp(l.discount!, 3))),
        el('cac:TaxTotal', null, el('cbc:TaxAmount', amt(cur), dp(c.vat, 3)), el('cbc:RoundingAmount', amt(cur), dp(c.total, 3))),
        el('cac:Item', null, el('cbc:Name', null, text(l.description)), taxCategory(l.vatCategory, l.vatCategory === 'S' ? normRate(l.vatRate) : '0', 'cac:ClassifiedTaxCategory')),
        el('cac:Price', null, el('cbc:PriceAmount', amt(cur), l.unitPrice)));
    }),
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>\n${el(credit ? 'CreditNote' : 'Invoice', { ...(credit ? NS_CREDIT : NS_INVOICE), ...NS_COMMON }, ...body)}`;
}
export { esc };
