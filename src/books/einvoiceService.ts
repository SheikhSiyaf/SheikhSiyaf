// E-invoicing in the books: per-company settings, ZATCA onboarding of a device (EGS unit), the e-invoice made
// when an invoice or credit note is issued, and sending it to ZATCA. Saudi companies only (ZATCA). It used to prepare
// their accredited service provider. Runs inside withUser(); 0025_einvoicing.sql guards the chain and the rules.
import { assertOutsideCalls } from '../outside.js';
import { zatcaAdvice } from '../einvoice/zatca/advice.js';
import { randomUUID } from 'node:crypto';
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { config } from '../config.js';
import { decryptSecret, encryptSecret } from '../auth/secretBox.js';
import type { EInvoiceData, EParty, VatCode } from '../einvoice/invoiceData.js';
import { fileNamePartsFromXml, zatcaFileName } from '../einvoice/zatca/fileName.js';
import * as Z from '../einvoice/zatca/crypto.js';
import * as X from '../einvoice/zatca/xml.js';
import { demoCertificate } from '../einvoice/zatca/demoCert.js';
import { ZatcaClient, type Fetch, type Result } from '../einvoice/zatca/api.js';
import { toMinor, fromMinor, divRoundHalfUp } from '../money.js';

const bad = (message: string, key?: string, details?: string[]): never => { throw new HttpError(400, message, key, details); };
const notFound = (): never => { throw new HttpError(404, 'Not found.', 'err.notFound'); };
const text = (v: unknown, max = 200) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

// ------------------------------------------------------------------ configuration
let encryptionKey = config.encryptionKey;   // never the session secret
let fetchFn: Fetch | undefined;
let clock = () => new Date();
/** Set by the server (encryption key) and by tests (a stand-in for ZATCA, a fixed clock). */
/** Connecting to ZATCA's PRODUCTION is off unless the host sets ZATCA_PRODUCTION=on, so a real connection is always a
 *  decision made in the hosting settings, never a slip on a test or demo site. */
let allowProduction = process.env.ZATCA_PRODUCTION === 'on';
import { CERT_WARN_DAYS } from './einvoiceAssess.js';
export { CERT_WARN_DAYS };
/** Read-only view of the production switch, for the monitor screen. */
export const productionAllowed = () => allowProduction;
export function configureEInvoicing(o: { encryptionKey?: string; fetch?: Fetch; now?: () => Date; allowProduction?: boolean }) {
  if (o.allowProduction !== undefined) allowProduction = o.allowProduction;
  if (o.encryptionKey) encryptionKey = o.encryptionKey;
  if (o.fetch) fetchFn = o.fetch;
  if (o.now) clock = o.now;
}
// OUTSIDE_CALLS=off: refused before any request to ZATCA, with a plain message.
const client = (env: Z.ZatcaEnv) => { assertOutsideCalls(); return new ZatcaClient(env, fetchFn); };
/** Local date and time for the company's country (Saudi Arabia, UTC+3). */
function localParts(at: Date, country: string) {
  const s = new Date(at.getTime() + 3 * 3600_000).toISOString();
  return { date: s.slice(0, 10), time: s.slice(11, 19) };
}

// ------------------------------------------------------------------ settings
export interface Settings { enabled: boolean; productionAllowed: boolean; street: string | null; buildingNumber: string | null; district: string | null; postalCode: string | null;
  zeroReasonCode: string; zeroReason: string; exemptReasonCode: string; exemptReason: string; oosReason: string }
const SETTINGS_COLS = `enabled, production_allowed AS "productionAllowed", street, building_number AS "buildingNumber", district, postal_code AS "postalCode", zero_reason_code AS "zeroReasonCode",
  zero_reason AS "zeroReason", exempt_reason_code AS "exemptReasonCode", exempt_reason AS "exemptReason", oos_reason AS "oosReason"`;
const DEFAULTS: Settings = { enabled: false, productionAllowed: false, street: null, buildingNumber: null, district: null, postalCode: null, zeroReasonCode: 'VATEX-SA-32', zeroReason: 'Export of goods',
  exemptReasonCode: 'VATEX-SA-29', exemptReason: 'Financial services mentioned in Article 29 of the VAT Regulations', oosReason: 'Not subject to VAT' };

export async function getSettings(db: Db, companyId: string): Promise<Settings> {
  return (await db.query(`SELECT ${SETTINGS_COLS} FROM einvoice_settings WHERE company_id = $1`, [companyId])).rows[0] ?? { ...DEFAULTS };
}
/** Production needs the host switch AND the platform owner's allowance for this company. */
export async function productionAllowedFor(db: Db, companyId: string): Promise<boolean> {
  return allowProduction && (await getSettings(db, companyId)).productionAllowed;
}
/** Platform owner only (the database refuses anyone else): allow or stop Production for one company. */
export async function setProductionAllowed(db: Db, companyId: string, allowed: boolean): Promise<void> {
  await db.query('SELECT set_einvoice_production_allowed($1, $2)', [companyId, allowed]);
}
/** Platform owner only: allow or stop Production for every Saudi company. Returns how many companies it covered. Talks to no one outside. */
export async function setProductionAllowedForAll(db: Db, allowed: boolean): Promise<number> {
  return (await db.query('SELECT set_einvoice_production_allowed_all($1) AS n', [allowed])).rows[0].n;
}
/** Counts for the owner's screen, and whether the host switch is on (the other gate). */
export async function productionOverview(db: Db): Promise<{ hostSwitch: boolean; companies: number; allowed: number }> {
  const r = (await db.query('SELECT companies, allowed FROM einvoice_production_counts()')).rows[0];
  return { hostSwitch: allowProduction, companies: r.companies, allowed: r.allowed };
}
export async function saveSettings(db: Db, companyId: string, b: Partial<Settings>): Promise<void> {
  const v = { ...(await getSettings(db, companyId)), ...b };
  const co = (await db.query('SELECT country FROM companies WHERE id = $1', [companyId])).rows[0] ?? notFound();
  const building = text(v.buildingNumber, 4), postal = text(v.postalCode, 5);
  if (co.country !== 'SA' && v.enabled) bad('ZATCA e-invoicing is for Saudi companies.', 'err.einvCountry');
  if (co.country === 'SA' && v.enabled) {
    const missing = [!text(v.street) && 'street', !building && 'buildingNumber', !text(v.district) && 'district', !postal && 'postalCode'].filter(Boolean) as string[];
    if (missing.length) bad('Enter the full national address: street, building number, district and postal code.', 'err.einvAddress', missing);
  }
  if (co.country === 'SA' && v.enabled && !(await db.query(`SELECT 1 FROM einvoice_devices WHERE company_id = $1 AND status = 'active'`, [companyId])).rows[0]) {
    bad('Connect a device to ZATCA first; e-invoicing turns on when it is connected.', 'err.einvNoDevice');
  }
  if (building && !/^\d{4}$/.test(building)) bad('The building number has 4 digits.', 'err.buildingNumber');
  if (postal && !/^\d{5}$/.test(postal)) bad('The postal code has 5 digits.', 'err.postalCode');
  await db.query(
    `INSERT INTO einvoice_settings (company_id, enabled, street, building_number, district, postal_code, zero_reason_code, zero_reason, exempt_reason_code, exempt_reason, oos_reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (company_id) DO UPDATE SET enabled = $2, street = $3, building_number = $4, district = $5, postal_code = $6, zero_reason_code = $7, zero_reason = $8,
       exempt_reason_code = $9, exempt_reason = $10, oos_reason = $11`,
    [companyId, Boolean(v.enabled), text(v.street), building, text(v.district), postal, text(v.zeroReasonCode, 20) ?? DEFAULTS.zeroReasonCode, text(v.zeroReason) ?? DEFAULTS.zeroReason,
     text(v.exemptReasonCode, 20) ?? DEFAULTS.exemptReasonCode, text(v.exemptReason) ?? DEFAULTS.exemptReason, text(v.oosReason) ?? DEFAULTS.oosReason]);
}

// ------------------------------------------------------------------ the invoice data from the books
async function company(db: Db, id: string) {
  return (await db.query(`SELECT id, name, name_ar AS "nameAr", country, currency, vat_number AS "vatNumber", vat_status AS "vatStatus", cr_number AS "crNumber",
    address, city, email, industry FROM companies WHERE id = $1`, [id])).rows[0] ?? notFound();
}
export async function invoiceData(db: Db, documentId: string, uuid: string): Promise<{ data: EInvoiceData; companyId: string; country: string }> {
  const d = (await db.query(
    `SELECT d.id, d.company_id, d.type, d.status, d.number, d.issue_date::text AS issue_date, d.due_date::text AS due_date, d.issued_at, d.notes,
            d.supply_date::text AS supply_date, d.supply_from::text AS supply_from, d.supply_to::text AS supply_to, d.net_total::text AS net, d.vat_total::text AS vat, d.gross_total::text AS gross, o.number AS orig_number, o.issue_date::text AS orig_date, d.is_advance,
            d.zero_reason_code AS zero_reason_code, d.zero_reason AS zero_reason_text, d.currency AS doc_currency, d.fx_net_total::text AS fx_net, d.fx_vat_total::text AS fx_vat, d.fx_gross_total::text AS fx_gross,
            c.name, c.name_ar, c.is_walk_in, c.vat_number, c.cr_number, c.address, c.city, c.country, c.email, c.building_number, c.district, c.postal_code,
            EXISTS (SELECT 1 FROM payment_allocations a WHERE a.document_id = d.id) AS paid
     FROM documents d LEFT JOIN contacts c ON c.id = d.contact_id LEFT JOIN documents o ON o.id = d.original_id WHERE d.id = $1`, [documentId])).rows[0] ?? notFound();
  const co = await company(db, d.company_id);
  const s = await getSettings(db, d.company_id);
  const lines = (await db.query(
    `SELECT line_no, description, description_ar, unit, quantity::text, unit_price::text, net_amount::text AS net, vat_amount::text AS vat, vat_code, vat_rate::text, (discount_amount + doc_discount)::text AS discount,
            fx_unit_price::text AS fx_unit_price, fx_net_amount::text AS fx_net, fx_vat_amount::text AS fx_vat
     FROM document_lines WHERE document_id = $1 ORDER BY line_no`, [documentId])).rows;
  const at = localParts(d.issued_at ? new Date(d.issued_at) : clock(), co.country);
  // Advances deducted (0046): each advance invoice's number, date and time as they are on its own e-invoice.
  const prepayments = (await db.query(`SELECT a.number, a.issue_date::text AS date, a.issued_at, x.net_amount::text AS net, x.vat_amount::text AS vat, x.vat_code, x.vat_rate::text AS rate
    FROM advance_deductions x JOIN documents a ON a.id = x.advance_id WHERE x.document_id = $1 ORDER BY a.issue_date, a.number`, [documentId])).rows
    .map((p) => ({ number: p.number, issueDate: p.date, issueTime: localParts(new Date(p.issued_at), co.country).time, net: p.net, vat: p.vat, vatCode: p.vat_code as VatCode, vatRate: p.rate }));
  const seller: EParty = { name: co.name, nameAr: co.nameAr, vatNumber: co.vatNumber, crNumber: co.crNumber, street: s.street ?? co.address, building: s.buildingNumber,
    district: s.district, city: co.city, postalCode: s.postalCode, country: co.country, email: co.email };
  const walkIn = !d.vat_number && (d.is_walk_in === true || /walk-?in/i.test(d.name ?? ''));
  const buyer: EParty | null = !d.name || walkIn ? null : { name: d.name, nameAr: d.name_ar, vatNumber: d.vat_number, crNumber: d.cr_number, street: d.address, building: d.building_number,
    district: d.district, city: d.city, postalCode: d.postal_code, country: d.country ?? co.country, email: d.email };
  const data: EInvoiceData = {
    number: d.number, uuid, type: d.type === 'credit_note' ? 'credit_note' : d.type === 'debit_note' ? 'debit_note' : 'invoice', issueDate: d.issue_date, issueTime: at.time, supplyDate: d.supply_from ?? d.supply_date ?? d.issue_date, supplyEnd: d.supply_to ?? null, dueDate: d.due_date,
    // An invoice written in another currency (0058) is REPORTED in that currency: the figures the customer reads are
    // the ones on the invoice. The VAT is still accounted for in SAR, so the company-currency VAT total goes
    // alongside it as BT-111. Nothing changes for an invoice in the company's own currency.
    currency: d.doc_currency ?? co.currency, vatTotalInTaxCurrency: d.doc_currency ? d.vat : null, seller, buyer,
    lines: lines.map((l) => ({ no: l.line_no, description: l.description, ...(l.description_ar ? { descriptionAr: l.description_ar as string } : {}), ...(l.unit ? { unit: l.unit as string } : {}), quantity: l.quantity,
      unitPrice: d.doc_currency ? l.fx_unit_price : l.unit_price, net: d.doc_currency ? l.fx_net : l.net,
      vat: d.doc_currency ? l.fx_vat : l.vat, vatCode: l.vat_code as VatCode, vatRate: l.vat_rate,
      ...(Number(l.discount) > 0 ? { discount: l.discount as string } : {}) })),
    netTotal: d.doc_currency ? d.fx_net : d.net, vatTotal: d.doc_currency ? d.fx_vat : d.vat,
    grossTotal: d.doc_currency ? d.fx_gross : d.gross, advance: Boolean(d.is_advance), prepayments,
    original: d.orig_number ? { number: d.orig_number, issueDate: d.orig_date } : null, reason: d.type === 'credit_note' ? (text(d.notes, 300) ?? 'Correction of the invoice') : d.type === 'debit_note' ? (text(d.notes, 300) ?? 'Additional charge on the invoice') : null,
    paymentMeans: d.paid ? '10' : '30',
    // a document may carry its own reason for zero rating (international transport, 0168); otherwise the company's default
    exemption: { zero: d.zero_reason_code ? { code: d.zero_reason_code, text: d.zero_reason_text } : { code: s.zeroReasonCode, text: s.zeroReason }, exempt: { code: s.exemptReasonCode, text: s.exemptReason }, out_of_scope: { code: 'VATEX-SA-OOS', text: s.oosReason } },
  };
  return { data, companyId: d.company_id, country: co.country };
}

/** What a standard (B2B) tax invoice to a Saudi buyer still needs. */
export function buyerAddressMissing(b: EParty | null): string[] {
  if (!b?.vatNumber || (b.country && b.country !== 'SA')) return [];
  return [!b.street && 'street', !b.building && 'buildingNumber', !b.district && 'district', !b.city && 'city', !b.postalCode && 'postalCode'].filter(Boolean) as string[];
}

// ------------------------------------------------------------------ devices and onboarding
/** ZATCA's own words, with the likely cause first when we can name one. */
const zatcaDetails = (err: string): string[] => [zatcaAdvice(err), err].filter(Boolean) as string[];
const secret = (v: string) => encryptSecret(encryptionKey, v);
const unbox = (v: string) => decryptSecret(encryptionKey, v);
export interface OnboardInput { environment?: string; otp?: string; name?: string; branch?: string; invoiceTypes?: string }

/** Step 1: a new key and CSR; ZATCA gives the compliance CSID for the one-time password from the Fatoora portal. */
export async function onboard(db: Db, companyId: string, b: OnboardInput): Promise<string> {
  const env = (['sandbox', 'simulation', 'production'] as const).find((e) => e === b.environment) ?? bad('Choose where to connect.', 'err.format');
  if (env === 'production' && !(await productionAllowedFor(db, companyId))) bad('Connecting to ZATCA Production is switched off on this site. Use Simulation to test.', 'err.einvProdOff');
  // The onboarding order: the data migration first, then ZATCA, then the final report and go-live. A company that has not started its migration
  // cannot open a Production connection (its opening figures and invoice numbers would not be settled yet).
  if (env === 'production') {
    const g = (await db.query('SELECT go_live_started($1) AS v', [companyId])).rows[0].v;
    if (!g) bad('Start the data migration first (Ledger > Migration and go-live). ZATCA Production is connected after the data is in and before the final Migration Report.', 'err.einvNeedMigration');
  }
  const otp = text(b.otp, 10) ?? bad('Enter the one-time password from the Fatoora portal.', 'err.einvOtp');
  if (!/^\d{6}$/.test(otp)) bad('The one-time password has 6 digits.', 'err.einvOtp');
  const co = await company(db, companyId);
  if (co.country !== 'SA') bad('ZATCA e-invoicing is for Saudi companies.', 'err.einvCountry');
  if (!co.vatNumber) bad('Enter the company\'s VAT number first.', 'err.vatNumber');
  const s = await getSettings(db, companyId);
  if (!s.street || !s.buildingNumber || !s.district || !s.postalCode) bad('Enter the full national address first.', 'err.einvAddress');
  const types = ['1100', '1000', '0100'].includes(String(b.invoiceTypes)) ? String(b.invoiceTypes) : '1100';
  const serial = randomUUID();
  const name = text(b.name, 60) ?? `EGS-${co.crNumber}`;
  const branch = text(b.branch, 60) ?? co.city;
  const { privatePem } = Z.newKey();
  const csr = Z.makeCsr(privatePem, { env, commonName: name, serialNumber: `1-NusuhBooks|2-1.0|3-${serial}`, organisation: co.name, organisationUnit: branch,
    vatNumber: co.vatNumber, invoiceTypes: types, address: `${s.buildingNumber} ${s.street}, ${s.district}, ${co.city} ${s.postalCode}`, industry: co.industry ?? 'Trading' });
  const r = await client(env).complianceCsid(csr.base64, otp);
  if ('error' in r) bad(r.error === 'unreachable' ? 'ZATCA could not be reached. Try again in a moment.' : 'ZATCA did not accept the request. Check the one-time password (it works once, for one hour).',
    r.error === 'unreachable' ? 'err.zatcaUnreachable' : 'err.zatcaOtp', zatcaDetails(r.error));
  const ok = r as { requestId: string; token: string; secret: string };
  return (await db.query(
    `INSERT INTO einvoice_devices (company_id, environment, name, serial, branch, invoice_types, private_key_enc, csr, compliance_request_id, compliance_token, compliance_secret_enc,
                                   cert_valid_to, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, app_user_id()) RETURNING id`,
    [companyId, env, name, serial, branch, types, secret(privatePem), csr.pem, ok.requestId, ok.token, secret(ok.secret), Z.certInfo(ok.token).validTo])).rows[0].id;
}

async function device(db: Db, id: string) {
  return (await db.query('SELECT * FROM einvoice_devices WHERE id = $1', [id])).rows[0] ?? notFound();
}

/** The sample invoices ZATCA checks before giving the production CSID: each type the device makes. */
function samples(co: { name: string; vatNumber: string; crNumber: string; city: string; currency: string }, s: Settings, types: string, at: { date: string; time: string }): EInvoiceData[] {
  const seller: EParty = { name: co.name, vatNumber: co.vatNumber, crNumber: co.crNumber, street: s.street, building: s.buildingNumber, district: s.district, city: co.city, postalCode: s.postalCode, country: 'SA' };
  const buyer: EParty = { name: 'Compliance check buyer', vatNumber: '399999999800003', street: 'King Fahd Road', building: '1234', district: 'Al Olaya', city: 'Riyadh', postalCode: '12345', country: 'SA' };
  const base = (n: number, b: EParty | null, type: EInvoiceData['type']): EInvoiceData => ({
    number: `CMP-${n}`, uuid: randomUUID(), type, issueDate: at.date, issueTime: at.time, supplyDate: at.date, currency: co.currency, seller, buyer: b,
    lines: [{ no: 1, description: 'Compliance check item', quantity: '1.000', unitPrice: '100.00', net: '100.00', vat: '15.00', vatCode: 'standard', vatRate: '15.00' }],
    netTotal: '100.00', vatTotal: '15.00', grossTotal: '115.00', original: type === 'invoice' ? null : { number: `CMP-${b ? 1 : 4}`, issueDate: at.date },
    reason: type === 'invoice' ? null : 'Compliance check', paymentMeans: '10',
    exemption: { zero: { code: s.zeroReasonCode, text: s.zeroReason }, exempt: { code: s.exemptReasonCode, text: s.exemptReason }, out_of_scope: { code: 'VATEX-SA-OOS', text: s.oosReason } },
  });
  const out: EInvoiceData[] = [];
  if (types[0] === '1') out.push(base(1, buyer, 'invoice'), base(2, buyer, 'credit_note'), base(3, buyer, 'debit_note'));
  if (types[1] === '1') out.push(base(4, null, 'invoice'), base(5, null, 'credit_note'), base(6, null, 'debit_note'));
  return out;
}

/** Step 2: the compliance checks, then the production CSID. The device is active when both pass. */
export async function finishOnboarding(db: Db, deviceId: string): Promise<{ status: string; checks: { type: string; outcome: string; warnings: string[]; errors: string[] }[]; zatcaError?: string; advice?: string }> {
  const dev = await device(db, deviceId);
  if (dev.status === 'active' || dev.status === 'retired') bad('This device is already set up.', 'err.einvDeviceDone');
  const co = await company(db, dev.company_id);
  const s = await getSettings(db, dev.company_id);
  const creds = { token: dev.compliance_token, secret: unbox(dev.compliance_secret_enc) };
  let checks = dev.checks as { type: string; outcome: string; warnings: string[]; errors: string[] }[];
  if (dev.status !== 'checks_passed') {
    const key = Z.keyFrom(unbox(dev.private_key_enc));
    const cert = Z.certInfo(dev.compliance_token);
    const at = localParts(clock(), 'SA');
    let pih = X.FIRST_PIH;
    checks = [];
    for (const [i, d] of samples(co, s, dev.invoice_types, at).entries()) {
      const st = X.stampInvoice(d, { icv: i + 1, pih }, key, cert, `${at.date}T${at.time}`);
      pih = st.hash;
      const r = await client(dev.environment).complianceCheck(creds, { invoiceHash: st.hash, uuid: d.uuid, xml: st.xml });
      checks.push({ type: `${st.kind}:${d.type}`, outcome: r.outcome, warnings: r.warnings, errors: r.errors });
      if (r.outcome === 'unreachable') break;
    }
    const passed = checks.length === samples(co, s, dev.invoice_types, at).length && checks.every((c) => c.outcome === 'accepted');
    await db.query(`UPDATE einvoice_devices SET checks = $2, status = $3 WHERE id = $1`, [deviceId, JSON.stringify(checks), passed ? 'checks_passed' : 'checks_failed']);
    if (!passed) return { status: 'checks_failed', checks };
  }
  const p = await client(dev.environment).productionCsid(creds, dev.compliance_request_id);
  if ('error' in p) return { status: 'checks_passed', checks, zatcaError: p.error, advice: zatcaAdvice(p.error) ?? undefined };   // ZATCA's own words, with the likely cause
  const prod = p as { token: string; secret: string };
  // Never switch a device on with a certificate that is not for its own key: every invoice would be rejected.
  // The check results are kept and returned, so the person still sees what ZATCA said about each sample invoice.
  // The one exception is ZATCA's developer-portal SANDBOX, which hands every device the same sample production certificate (it carries nobody's key): there
  // the compliance certificate, which does carry the device's key, stamps the invoices and the production login only sends them. Simulation and production
  // never do this; a certificate for another key is refused there.
  const devKey = Z.keyFrom(unbox(dev.private_key_enc));
  let stamp: string | null = null;
  if (!Z.certMatchesKey(Z.certInfo(prod.token), devKey)) {
    if (dev.environment !== 'sandbox' || !Z.certMatchesKey(Z.certInfo(dev.compliance_token), devKey)) return { status: 'cert_mismatch', checks };
    stamp = dev.compliance_token;
  }
  // Only one active device per company: the earlier one is retired.
  await db.query(`UPDATE einvoice_devices SET status = 'retired' WHERE company_id = $1 AND status = 'active'`, [dev.company_id]);
  await db.query(`UPDATE einvoice_devices SET status = 'active', production_token = $2, production_secret_enc = $3, cert_valid_to = $4, stamp_certificate = $5 WHERE id = $1`,
    [deviceId, prod.token, secret(prod.secret), Z.certInfo(prod.token).validTo, stamp]);
  await db.query(`UPDATE einvoice_settings SET enabled = true WHERE company_id = $1`, [dev.company_id]);   // from now on every invoice is e-invoiced
  return { status: 'active', checks };
}

/** Renews the active device's certificate: a new key and CSR, and ZATCA's new certificate for a one-time password.
 *  The device, its invoice counter and the hash of its last invoice stay as they are, so the chain is unbroken. */
export async function renew(db: Db, deviceId: string, b: { otp?: string }): Promise<{ certValidTo: string | null; resigned: number }> {
  const dev = (await db.query('SELECT * FROM einvoice_devices WHERE id = $1 FOR UPDATE', [deviceId])).rows[0] ?? notFound();
  if (dev.status !== 'active' || !dev.production_token || !dev.production_secret_enc) bad('Only a connected device can be renewed.', 'err.einvRenewState');
  if (dev.environment === 'production' && !(await productionAllowedFor(db, dev.company_id))) bad('Connecting to ZATCA Production is switched off on this site. Use Simulation to test.', 'err.einvProdOff');
  const otp = text(b.otp, 10) ?? bad('Enter the one-time password from the Fatoora portal.', 'err.einvOtp');
  if (!/^\d{6}$/.test(otp)) bad('The one-time password has 6 digits.', 'err.einvOtp');
  // Invoices signed with the old key must reach ZATCA before that key is replaced. The exception is when they
  // CANNOT reach it: once the certificate has run out, ZATCA refuses the login, so waiting for them would lock the
  // company out for good (0057). Those invoices are signed again with the new certificate below.
  const waiting = (await db.query('SELECT einvoice_device_waiting($1) AS n', [deviceId])).rows[0].n;
  const lockedOut = waiting > 0 && (await db.query('SELECT einvoice_device_locked_out($1) AS v', [deviceId])).rows[0].v === true;
  if (waiting && !lockedOut) bad('Send the e-invoices that are waiting before renewing the certificate.', 'err.einvRenewPending');
  // Signing the waiting invoices again needs the invoices themselves, which the company's Administrator cannot reach (0171).
  if (lockedOut && !(await db.query('SELECT $1::uuid = ANY (app_company_ids()) AS v', [dev.company_id])).rows[0].v)
    bad('Invoices are waiting that must be signed again with the new certificate. Ask the person who keeps the books to renew it.', 'err.einvRenewByBooks');
  const co = await company(db, dev.company_id);
  const s = await getSettings(db, dev.company_id);
  const { privatePem } = Z.newKey();
  const csr = Z.makeCsr(privatePem, { env: dev.environment, commonName: dev.name, serialNumber: `1-NusuhBooks|2-1.0|3-${dev.serial}`, organisation: co.name, organisationUnit: dev.branch,
    vatNumber: co.vatNumber, invoiceTypes: dev.invoice_types, address: `${s.buildingNumber} ${s.street}, ${s.district}, ${co.city} ${s.postalCode}`, industry: co.industry ?? 'Trading' });
  const r = await client(dev.environment).renewCsid({ token: dev.production_token, secret: unbox(dev.production_secret_enc) }, csr.base64, otp);
  if ('error' in r) bad(r.error === 'unreachable' ? 'ZATCA could not be reached. Try again in a moment.' : 'ZATCA did not accept the request. Check the one-time password (it works once, for one hour).',
    r.error === 'unreachable' ? 'err.zatcaUnreachable' : 'err.zatcaOtp', zatcaDetails(r.error));
  const ok = r as { token: string; secret: string };
  // The same rule as when connecting: never use a certificate that is not for this device's (new) key.
  if (!Z.certMatchesKey(Z.certInfo(ok.token), Z.keyFrom(privatePem)))
    bad('The certificate ZATCA sent does not belong to this device, so the old certificate was kept. Try again with a new one-time password.', 'err.einvCertMismatch');
  const validTo = Z.certInfo(ok.token).validTo;
  await db.query(`UPDATE einvoice_devices SET private_key_enc = $2, csr = $3, production_token = $4, production_secret_enc = $5, cert_valid_to = $6 WHERE id = $1`,
    [deviceId, secret(privatePem), csr.pem, ok.token, secret(ok.secret), validTo]);
  // Anything that was waiting was signed with the key just replaced, so it could never be sent. Sign it again with
  // the new certificate; the invoice itself does not change, so the chain stays exactly where it was.
  const resigned = lockedOut ? await resignPending(db, deviceId, privatePem, ok.token) : 0;
  return { certValidTo: validTo ? new Date(validTo).toISOString() : null, resigned };
}

/** Signs the e-invoices still waiting on a device with its renewed certificate (0057).
 *
 *  The invoice hash is taken over the invoice WITHOUT its signature and QR, so signing again leaves the hash, the
 *  counter and the previous-invoice hash untouched: only the signature, the certificate inside it and the QR
 *  change. That is checked here for every invoice, and the whole renewal fails rather than move the chain. */
async function resignPending(db: Db, deviceId: string, privatePem: string, token: string): Promise<number> {
  const waiting = (await db.query(
    `SELECT id, document_id, uuid, icv::int, pih, invoice_hash FROM einvoices
     WHERE device_id = $1 AND status = 'pending' AND scheme = 'zatca' ORDER BY icv`, [deviceId])).rows;
  const key = Z.keyFrom(privatePem);
  const cert = Z.certInfo(token);
  const at = localParts(clock(), 'SA');
  let n = 0;
  for (const e of waiting) {
    const { data } = await invoiceData(db, e.document_id, e.uuid);
    const st = X.stampInvoice(data, { icv: Number(e.icv), pih: e.pih }, key, cert, `${at.date}T${at.time}`);
    if (st.hash !== e.invoice_hash) {
      // Should be impossible: the hash does not cover the signature. If it ever happened, re-signing would move
      // the chain, so nothing is written and the renewal is refused instead.
      bad('The invoices waiting could not be signed again without changing them, so nothing was changed. Ask for support.', 'err.einvResign');
    }
    await db.query(`UPDATE einvoices SET xml = $2, qr = $3, resigned_at = now() WHERE id = $1`, [e.id, st.xml, st.qr]);
    n++;
  }
  return n;
}

export async function devices(db: Db, companyId: string) {
  return (await db.query(
    `SELECT id, environment, name, branch, invoice_types AS "invoiceTypes", status, checks, icv::int, cert_valid_to AS "certValidTo", created_at AS "createdAt", activated_at AS "activatedAt",
            person_name(created_by) AS "createdBy", renewed_at AS "renewedAt",
            CASE WHEN status = 'active' AND cert_valid_to IS NOT NULL THEN ceil(extract(epoch FROM cert_valid_to - now()) / 86400)::int END AS "certDaysLeft"
     FROM einvoice_devices WHERE company_id = $1 ORDER BY created_at DESC`, [companyId])).rows;
}

/** What issuing an invoice will do for this company, for the warning and the confirmation on the issue screen: nothing (off), go to a test
 *  environment (test) or be reported to ZATCA for real (live, an active Production device). */
export async function zatcaMode(db: Db, companyId: string): Promise<{ mode: 'off' | 'test' | 'live'; environment: 'sandbox' | 'simulation' | 'production' | null; sends: boolean }> {
  const r = (await db.query(
    `SELECT d.environment FROM einvoice_settings s JOIN einvoice_devices d ON d.company_id = s.company_id AND d.status = 'active'
     WHERE s.company_id = $1 AND s.enabled`, [companyId])).rows[0];
  if (!r) return { mode: 'off', environment: null, sends: false };
  return { mode: r.environment === 'production' ? 'live' : 'test', environment: r.environment, sends: r.environment !== 'simulation' };
}

// ------------------------------------------------------------------ the e-invoice for an issued document
/** Called when an invoice or credit note is issued: makes its e-invoice if the company e-invoices. */
export async function afterIssue(db: Db, documentId: string): Promise<string | null> {
  const doc = (await db.query(`SELECT d.company_id, d.type, c.country FROM documents d JOIN companies c ON c.id = d.company_id WHERE d.id = $1`, [documentId])).rows[0];
  if (!doc || !['invoice', 'credit_note', 'debit_note'].includes(doc.type)) return null;
  const s = await getSettings(db, doc.company_id);
  if (!s.enabled) return null;
  // While the company's device is in ZATCA's SIMULATION stage the company is rehearsing: its real invoices are not sent there (nothing a rehearsal sends may
  // be counted); the Administrator sends test invoices from Settings > ZATCA integration instead, and none of them is a document.
  const dev = (await db.query(`SELECT environment FROM einvoice_devices WHERE company_id = $1 AND status = 'active'`, [doc.company_id])).rows[0];
  if (dev?.environment === 'simulation') return null;
  return makeEInvoice(db, documentId);
}

export async function makeEInvoice(db: Db, documentId: string): Promise<string | null> {
  const uuid = randomUUID();
  const { data, companyId, country } = await invoiceData(db, documentId, uuid);
  if (country !== 'SA') return null;
  const dev = (await db.query(`SELECT * FROM einvoice_devices WHERE company_id = $1 AND status = 'active' FOR UPDATE`, [companyId])).rows[0];
  if (!dev) bad('E-invoicing is on, but no device is connected to ZATCA yet. Connect one in Sales > E-invoicing.', 'err.einvNoDevice');
  const missing = buyerAddressMissing(data.buyer);
  if (missing.length) bad('The customer\'s national address is needed for a tax invoice: building number, street, district, city and postal code.', 'err.buyerAddress', missing);
  const at = localParts(clock(), 'SA');
  const st = X.stampInvoice(data, { icv: Number(dev.icv) + 1, pih: dev.last_hash }, Z.keyFrom(unbox(dev.private_key_enc)), Z.certInfo(dev.stamp_certificate ?? dev.production_token), `${at.date}T${at.time}`);
  return (await db.query(
    `INSERT INTO einvoices (company_id, document_id, scheme, device_id, kind, uuid, icv, pih, invoice_hash, xml, qr, status, created_by)
     VALUES ($1, $2, 'zatca', $3, $4, $5, $6, $7, $8, $9, $10, 'pending', app_user_id()) RETURNING id`,
    [companyId, documentId, dev.id, st.kind, uuid, Number(dev.icv) + 1, dev.last_hash, st.hash, st.xml, st.qr])).rows[0].id;
}

/** Demo data only (src/db/seed.ts): a sandbox device labelled as not connected to ZATCA, with a self-signed demo
 *  certificate, so the demo shows e-invoices made by the real code. It never reaches ZATCA (no ZATCA token). */
export const DEMO_DEVICE_NAME = 'Demo device (not connected to ZATCA)';
export async function demoDevice(db: Db, companyId: string): Promise<string> {
  const co = await company(db, companyId);
  const s = await getSettings(db, companyId);
  const { privatePem } = Z.newKey();
  const serial = randomUUID();
  const csr = Z.makeCsr(privatePem, { env: 'sandbox', commonName: DEMO_DEVICE_NAME, serialNumber: `1-NusuhBooks|2-1.0|3-${serial}`, organisation: co.name, organisationUnit: co.city,
    vatNumber: co.vatNumber, invoiceTypes: '1100', address: `${s.buildingNumber} ${s.street}, ${s.district}, ${co.city} ${s.postalCode}`, industry: co.industry ?? 'Trading' });
  const cert = demoCertificate(privatePem, DEMO_DEVICE_NAME);
  const id = (await db.query(
    `INSERT INTO einvoice_devices (company_id, environment, name, serial, branch, invoice_types, private_key_enc, csr, cert_valid_to, created_by)
     VALUES ($1, 'sandbox', $2, $3, $4, '1100', $5, $6, $7, app_user_id()) RETURNING id`,
    [companyId, DEMO_DEVICE_NAME, serial, co.city, secret(privatePem), csr.pem, Z.certInfo(cert).validTo])).rows[0].id;
  await db.query(`UPDATE einvoice_devices SET status = 'active', production_token = $2, production_secret_enc = $3 WHERE id = $1`, [id, cert, secret('demo: not connected to ZATCA')]);
  return id;
}

/** Minutes before the next try after the 1st, 2nd, ... failed attempt to reach ZATCA; the last repeats. */
export const RETRY_MINUTES = [2, 5, 10, 15, 30];

/** Sends a pending ZATCA e-invoice: clearance (standard) or reporting (simplified). */
export async function submit(db: Db, id: string): Promise<{ status: string; warnings: string[]; errors: string[] }> {
  const e = (await db.query(`SELECT e.*, d.environment, d.production_token, d.production_secret_enc FROM einvoices e JOIN einvoice_devices d ON d.id = e.device_id WHERE e.id = $1 FOR UPDATE OF e`, [id])).rows[0] ?? notFound();
  if (e.status !== 'pending') return { status: e.status, warnings: e.warnings, errors: e.errors };
  const creds = { token: e.production_token, secret: unbox(e.production_secret_enc) };
  const c = client(e.environment);
  const sub = { invoiceHash: e.invoice_hash, uuid: e.uuid, xml: e.xml };
  let r: Result = e.kind === 'standard' ? await c.clearance(creds, sub) : await c.reporting(creds, sub);
  let reportedInstead = false;
  if (r.outcome === 'clearance_off') { r = await c.reporting(creds, sub); reportedInstead = true; }   // ZATCA: "Clearance switched off, submit via reporting"
  const status = r.outcome === 'accepted' ? (e.kind === 'standard' && !reportedInstead ? 'cleared' : 'reported') : r.outcome === 'rejected' ? 'rejected' : 'pending';
  // Still waiting (ZATCA not reached, or its login refused): the next try after 2, 5, 10, 15, then every 30 minutes.
  const wait = RETRY_MINUTES[e.attempts] ?? RETRY_MINUTES[RETRY_MINUTES.length - 1]!;
  await db.query(
    `UPDATE einvoices SET status = $2, cleared_xml = $3, warnings = $4, errors = $5, http_status = $6, attempts = attempts + 1, submitted_at = now(),
       last_attempt_at = now(), next_attempt_at = CASE WHEN $2 = 'pending' THEN now() + make_interval(mins => $7) END WHERE id = $1`,
    [id, status, r.clearedXml ?? null, JSON.stringify(r.warnings), JSON.stringify(r.errors), r.httpStatus, wait]);
  return { status, warnings: r.warnings, errors: r.errors };
}
export async function submitPending(db: Db, companyId: string, limit = 50) {
  const ids = (await db.query(`SELECT id FROM einvoices WHERE company_id = $1 AND scheme = 'zatca' AND status = 'pending' ORDER BY icv LIMIT $2`, [companyId, limit])).rows.map((r) => r.id as string);
  const out = [];
  for (const id of ids) out.push({ id, ...(await submit(db, id)) });
  return out;
}

/** A rejected invoice is corrected (for example the customer's address) and prepared again: a new e-invoice in the chain. */
export async function prepareAgain(db: Db, documentId: string): Promise<string | null> {
  const open = (await db.query(`SELECT status FROM einvoices WHERE document_id = $1 AND status <> 'rejected'`, [documentId])).rows[0];
  if (open) bad('This invoice already has an e-invoice that is not rejected.', 'err.einvExists');
  if (!(await db.query(`SELECT 1 FROM einvoices WHERE document_id = $1 AND status = 'rejected'`, [documentId])).rows[0]) bad('Only rejected e-invoices are prepared again.', 'err.einvNotRejected');
  return makeEInvoice(db, documentId);
}

// ------------------------------------------------------------------ lists
const ROW = `e.id, e.document_id AS "documentId", d.type AS "docType", d.number, d.issue_date::text AS "issueDate", d.gross_total::text AS total, c.name AS customer,
  e.scheme, e.kind, e.uuid, e.icv::int, e.status, e.warnings, e.errors, e.http_status AS "httpStatus", e.attempts, e.submitted_at AS "submittedAt", e.created_at AS "createdAt"`;
export async function list(db: Db, companyId: string, status?: string) {
  return (await db.query(`SELECT ${ROW} FROM einvoices e JOIN documents d ON d.id = e.document_id LEFT JOIN contacts c ON c.id = d.contact_id
    WHERE e.company_id = $1 AND ($2::text IS NULL OR e.status = $2) ORDER BY e.created_at DESC LIMIT 500`, [companyId, status ?? null])).rows;
}
export async function forDocument(db: Db, documentId: string) {
  const rows = (await db.query(`SELECT ${ROW}, e.qr, e.cleared_xml,
      EXISTS (SELECT 1 FROM email_outbox o WHERE o.document_id = e.document_id AND o.kind = 'document' AND o.created_at < e.submitted_at) AS sent_before FROM einvoices e JOIN documents d ON d.id = e.document_id LEFT JOIN contacts c ON c.id = d.contact_id
    WHERE e.document_id = $1 ORDER BY e.created_at DESC`, [documentId])).rows;
  // The QR printed on the invoice: ZATCA's (from the cleared XML) for standard invoices, our stamp's for simplified ones.
  // notCleared: a standard invoice ZATCA has not cleared yet (marked so wherever it is shown or printed).
  // sentBeforeClearance: emailed to the customer before ZATCA cleared it, so the cleared invoice should be sent.
  return rows.map(({ cleared_xml, qr, sent_before, ...r }) => ({ ...r, printQr: (cleared_xml && qrFromXml(cleared_xml)) || qr || null,
    notCleared: r.scheme === 'zatca' && r.kind === 'standard' && r.status === 'pending', sentBeforeClearance: r.status === 'cleared' && Boolean(sent_before) }));
}
/** Minutes ZATCA is tried before a standard invoice it has not cleared may be given to the buyer (ZATCA, Detailed
 *  Guidelines for E-Invoicing v2, May 2023, p.46: retry for about 5 minutes, then share the uncleared invoice and
 *  clear it once ZATCA answers). */
export const SHARE_AFTER_MINUTES = 5;
/** Refuses giving a standard invoice to the customer while ZATCA is still being tried, or when ZATCA rejected it. */
export async function assertShareable(db: Db, documentId: string): Promise<void> {
  const e = (await db.query(`SELECT kind, status, created_at > now() - make_interval(mins => $2) AS fresh FROM einvoices
    WHERE document_id = $1 AND scheme = 'zatca' ORDER BY created_at DESC LIMIT 1`, [documentId, SHARE_AFTER_MINUTES])).rows[0];
  if (!e || e.kind !== 'standard') return;
  if (e.status === 'rejected') bad('ZATCA rejected this invoice. Correct it and prepare the e-invoice again before giving it to the customer.', 'err.einvRejectedShare');
  if (e.status === 'pending' && e.fresh) bad(`ZATCA has not cleared it yet. Nusuh Books is trying again; send it in a few minutes.`, 'err.einvNotClearedYet');
}

/** The XML to download: the cleared one from ZATCA when there is one.
 *  A ZATCA file is named as their XML Implementation Standard v1.2 section 14 requires (seller VAT number, issue
 *  date and time, invoice number), read out of the invoice itself so the name always matches the file. */
export async function xmlOf(db: Db, id: string): Promise<{ fileName: string; xml: string }> {
  const r = (await db.query(`SELECT e.xml, e.cleared_xml, e.scheme, d.number FROM einvoices e JOIN documents d ON d.id = e.document_id WHERE e.id = $1`, [id])).rows[0] ?? notFound();
  const xml = r.cleared_xml ?? r.xml;
  const plain = `${String(r.number).replace(/[^\w-]+/g, '_')}}.xml`;
  if (r.scheme !== 'zatca') return { fileName: plain, xml };
  const parts = fileNamePartsFromXml(xml);
  return { fileName: parts ? zatcaFileName(parts) : plain, xml };
}
/** QR for the printed invoice: from the cleared XML (standard) or our own stamp (simplified). */
export function qrFromXml(xml: string): string | null {
  return /<cbc:ID>QR<\/cbc:ID>\s*<cac:Attachment>\s*<cbc:EmbeddedDocumentBinaryObject[^>]*>([^<]+)</.exec(xml)?.[1] ?? null;
}
export async function overview(db: Db, companyId: string) {
  const co = await company(db, companyId);
  const counts = (await db.query('SELECT status, n FROM einvoice_counts($1)', [companyId])).rows;   // numbers only: also for the company's Administrator (0171)
  return { country: co.country, vatStatus: co.vatStatus, settings: await getSettings(db, companyId), devices: await devices(db, companyId),
    counts: Object.fromEntries(counts.map((r) => [r.status, r.n])) as Record<string, number>, productionAllowed: await productionAllowedFor(db, companyId), certWarnDays: CERT_WARN_DAYS };
}

// ------------------------------------------------------------------ test invoices (the simulation rehearsal)
/** A TEST invoice is signed with the company's real seller details and sent to ZATCA's test stage, so the Administrator can see what ZATCA says about each kind
 *  of invoice. It is not a document: nothing is posted, numbered in the books, owed or reported. Only a private log row (what was sent, ZATCA's answer) is kept,
 *  on a chain of its own so the device's real counter is never moved. */
export interface TestInvoiceInput {
  kind?: string; type?: string; refersTo?: string; reason?: string;
  buyerName?: string; buyerVatNumber?: string; buyerStreet?: string; buyerBuilding?: string; buyerDistrict?: string; buyerCity?: string; buyerPostalCode?: string;
  lines?: { description?: string; quantity?: string; unitPrice?: string; vatCode?: string }[];
}
const TEST_VAT: Record<VatCode, string> = { standard: '15.00', zero: '0.00', exempt: '0.00', out_of_scope: '0.00' };
export interface TestRun { id: string; number: string; kind: string; docType: string; environment: string; outcome: string; httpStatus: number | null; warnings: string[]; errors: string[]; summary: string; createdAt: string; createdBy?: string | null }

export async function sendTestInvoice(db: Db, companyId: string, b: TestInvoiceInput): Promise<TestRun> {
  if (!(await db.query('SELECT app_is_company_admin($1) AS ok', [companyId])).rows[0]?.ok) throw new HttpError(403, 'Only the company Administrator can manage the ZATCA integration.', 'err.zatcaAdminOnly');
  const dev = (await db.query(`SELECT * FROM einvoice_devices WHERE company_id = $1 AND status = 'active' FOR UPDATE`, [companyId])).rows[0];
  if (!dev) bad('Connect a device to ZATCA\'s Simulation first (Settings > ZATCA integration).', 'err.einvTestNoDevice');
  if (dev.environment === 'production') bad('Test invoices are only for a device in Simulation. A Production device sends real invoices only.', 'err.einvTestProduction');
  const kind = b.kind === 'standard' || b.kind === 'simplified' ? b.kind : bad('Choose a business (B2B) or a consumer (B2C) invoice.', 'err.format');
  const type = (['invoice', 'credit_note', 'debit_note'] as const).find((t) => t === b.type) ?? bad('Choose an invoice, a credit note or a debit note.', 'err.format');
  if (kind === 'simplified' && dev.invoice_types[1] !== '1' || kind === 'standard' && dev.invoice_types[0] !== '1') bad('This device is not set up for that kind of invoice.', 'err.einvTestKind');
  const raw = Array.isArray(b.lines) ? b.lines : [];
  if (raw.length < 1 || raw.length > 20) bad('Add between 1 and 20 lines.', 'err.einvTestLines');
  const lines: EInvoiceData['lines'] = []; let net = 0n, vat = 0n;
  for (const [i, l] of raw.entries()) {
    const description = text(l.description, 200) ?? bad('Every line needs a description.', 'err.einvTestLines');
    if (!/^\d{1,7}(\.\d{1,3})?$/.test(String(l.quantity ?? '')) || Number(l.quantity) <= 0) bad('Every quantity is a number above zero, with up to 3 decimals.', 'err.einvTestLines');
    if (!/^\d{1,9}(\.\d{1,2})?$/.test(String(l.unitPrice ?? ''))) bad('Every price is a number with up to 2 decimals.', 'err.einvTestLines');
    const code = (['standard', 'zero', 'exempt', 'out_of_scope'] as const).find((c) => c === l.vatCode) ?? bad('Choose the VAT treatment of every line.', 'err.einvTestLines');
    const [qi, qf = ''] = String(l.quantity).split('.');
    const milli = BigInt(qi!) * 1000n + BigInt(qf.padEnd(3, '0'));
    const lineNet = divRoundHalfUp(milli * toMinor(String(l.unitPrice)), 1000n);
    const lineVat = divRoundHalfUp(lineNet * BigInt(Math.round(Number(TEST_VAT[code]) * 100)), 10000n);
    net += lineNet; vat += lineVat;
    lines.push({ no: i + 1, description, quantity: String(l.quantity), unitPrice: fromMinor(toMinor(String(l.unitPrice))), net: fromMinor(lineNet), vat: fromMinor(lineVat), vatCode: code, vatRate: TEST_VAT[code] });
  }
  const co = await company(db, companyId);
  if (co.country !== 'SA') bad('ZATCA e-invoicing is for Saudi companies.', 'err.einvCountry');
  const s = await getSettings(db, companyId);
  const buyer: EParty | null = kind === 'simplified' ? null : { name: text(b.buyerName, 100) ?? bad('Enter the buyer\'s name.', 'err.einvTestBuyer'),
    vatNumber: /^3\d{13}3$/.test(String(b.buyerVatNumber ?? '').trim()) ? String(b.buyerVatNumber).trim() : bad('The buyer\'s VAT number has 15 digits, starting and ending with 3.', 'err.einvTestBuyer'),
    street: text(b.buyerStreet, 100), building: text(b.buyerBuilding, 10), district: text(b.buyerDistrict, 100), city: text(b.buyerCity, 100), postalCode: text(b.buyerPostalCode, 10), country: 'SA' };
  const missing = buyerAddressMissing(buyer);
  if (missing.length) bad('The buyer\'s national address is needed on a business invoice: building number, street, district, city and postal code.', 'err.buyerAddress', missing);
  const refersTo = type === 'invoice' ? null : text(b.refersTo, 60) ?? bad('Enter the number of the invoice this note refers to.', 'err.einvTestRefers');
  const at = localParts(clock(), 'SA');
  const last = (await db.query(`SELECT icv, invoice_hash FROM einvoice_test_runs WHERE device_id = $1 ORDER BY icv DESC LIMIT 1`, [dev.id])).rows[0];
  const icv = last ? Number(last.icv) + 1 : 1;
  const number = `TEST-${icv}`;
  const data: EInvoiceData = {
    number, uuid: randomUUID(), type, issueDate: at.date, issueTime: at.time, supplyDate: at.date, currency: co.currency, seller: { name: co.name, nameAr: co.nameAr, vatNumber: co.vatNumber, crNumber: co.crNumber,
      street: s.street ?? co.address, building: s.buildingNumber, district: s.district, city: co.city, postalCode: s.postalCode, country: co.country, email: co.email }, buyer, lines,
    netTotal: fromMinor(net), vatTotal: fromMinor(vat), grossTotal: fromMinor(net + vat), original: refersTo ? { number: refersTo, issueDate: at.date } : null,
    reason: type === 'invoice' ? null : (text(b.reason, 300) ?? 'Test'), paymentMeans: '10',
    exemption: { zero: { code: s.zeroReasonCode, text: s.zeroReason }, exempt: { code: s.exemptReasonCode, text: s.exemptReason }, out_of_scope: { code: 'VATEX-SA-OOS', text: s.oosReason } },
  };
  const st = X.stampInvoice(data, { icv, pih: last ? last.invoice_hash : X.FIRST_PIH }, Z.keyFrom(unbox(dev.private_key_enc)), Z.certInfo(dev.stamp_certificate ?? dev.production_token), `${at.date}T${at.time}`);
  const creds = { token: dev.production_token, secret: unbox(dev.production_secret_enc) };
  const c = client(dev.environment);
  const sub = { invoiceHash: st.hash, uuid: data.uuid, xml: st.xml };
  let r: Result = st.kind === 'standard' ? await c.clearance(creds, sub) : await c.reporting(creds, sub);
  if (r.outcome === 'clearance_off') r = await c.reporting(creds, sub);
  const summary = `${type.replace('_', ' ')}, ${st.kind === 'standard' ? `to ${buyer!.name}` : 'to a consumer'}, ${lines.length} line${lines.length === 1 ? '' : 's'}, total ${data.grossTotal} ${co.currency}`;
  const row = (await db.query(
    `INSERT INTO einvoice_test_runs (company_id, device_id, environment, kind, doc_type, number, icv, invoice_hash, outcome, http_status, warnings, errors, summary)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id, created_at::text AS "createdAt"`,
    [companyId, dev.id, dev.environment, st.kind, type, number, icv, st.hash, r.outcome, r.httpStatus || null, JSON.stringify(r.warnings), JSON.stringify(r.errors), summary])).rows[0];
  return { id: row.id, number, kind: st.kind, docType: type, environment: dev.environment, outcome: r.outcome, httpStatus: r.httpStatus || null, warnings: r.warnings, errors: r.errors, summary, createdAt: row.createdAt };
}

export async function testRuns(db: Db, companyId: string): Promise<TestRun[]> {
  return (await db.query(
    `SELECT t.id, t.number, t.kind, t.doc_type AS "docType", t.environment, t.outcome, t.http_status AS "httpStatus", t.warnings, t.errors, t.summary, t.created_at::text AS "createdAt", person_name(t.created_by) AS "createdBy"
     FROM einvoice_test_runs t WHERE t.company_id = $1 ORDER BY t.created_at DESC LIMIT 100`, [companyId])).rows;
}
