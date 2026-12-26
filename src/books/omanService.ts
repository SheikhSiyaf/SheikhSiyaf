// Oman e-invoicing (Fawtara) in the books: the company's Oman settings, checking an issued invoice, handing it to the provider, tracking
// what came back, retrying, and the pay-as-you-use count. Omani companies only; for any other company every call is refused.
//
// SAUDI AND ZATCA ARE NOT TOUCHED. This file reads a document only through the existing read-only invoiceData() of the ZATCA service, writes only
// to the new oman_* tables (0188), and is not called from issuing, from the ZATCA sender or from any job. Sending is an explicit call.
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { invoiceData } from './einvoiceService.js';
import type { EInvoiceData } from '../einvoice/invoiceData.js';
import { toBaisa } from '../einvoice/oman/baisa.js';
import { calculate } from '../einvoice/oman/calc.js';
import { invoiceUuid, newSellerUuid } from '../einvoice/oman/uuid.js';
import { LEGACY_REFERENCE_UUID } from '../einvoice/oman/uuid.js';
import { omanInvoiceXml } from '../einvoice/oman/ubl.js';
import { checkOmanInvoice, hasErrors, type Finding } from '../einvoice/oman/validate.js';
import { TestProvider, type OmanProvider, type ProviderMessage, type SubmitResult } from '../einvoice/oman/provider.js';
import type { OmanInvoiceData, OmanLine, OmanVatCategory } from '../einvoice/oman/types.js';

const bad = (message: string, key?: string, details?: string[]): never => { throw new HttpError(400, message, key, details); };
const forbidden = (message: string, key?: string): never => { throw new HttpError(403, message, key); };
const notFound = (): never => { throw new HttpError(404, 'Not found.', 'err.notFound'); };
const text = (v: unknown, max = 200) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

// ------------------------------------------------------------------ the provider (only the built-in test provider exists yet)
let provider: OmanProvider = new TestProvider();
/** Tests swap the provider (to make it refuse, or go unreachable). A real provider is one more class behind the same interface. */
export function setProvider(p: OmanProvider): void { provider = p; }
let clock = () => new Date();
export function setClock(f: () => Date): void { clock = f; }

// ------------------------------------------------------------------ time and money helpers
/** Oman is UTC+4 all year (no daylight saving). */
function muscat(at: Date) { const s = new Date(at.getTime() + 4 * 3600_000).toISOString(); return { date: s.slice(0, 10), time: s.slice(11, 19) }; }
/** The document's exchange rate (8 decimals in the books) written with at most 7 decimals, as PINT OM allows. */
function rate7(r: string): string {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(r.trim()); if (!m) return r;
  const frac = (m[2] ?? '').padEnd(8, '0');
  let n = BigInt(m[1]! + frac.slice(0, 7)); if (frac.charCodeAt(7) >= 53) n += 1n;   // round half up on the 8th decimal
  const s = n.toString().padStart(8, '0');
  return `${s.slice(0, -7)}.${s.slice(-7)}`;
}
const UNITS: Record<string, string> = { pcs: 'C62', pc: 'C62', piece: 'C62', pieces: 'C62', nos: 'C62', each: 'C62', unit: 'C62', units: 'C62', kg: 'KGM', g: 'GRM', ton: 'TNE', tonne: 'TNE',
  l: 'LTR', ltr: 'LTR', litre: 'LTR', liter: 'LTR', m: 'MTR', meter: 'MTR', metre: 'MTR', box: 'BX', hour: 'HUR', hr: 'HUR', hours: 'HUR', day: 'DAY', days: 'DAY', month: 'MON', months: 'MON' };
const unitCode = (u: string | undefined) => (u && /^[A-Z0-9]{2,3}$/.test(u) ? u : UNITS[(u ?? '').trim().toLowerCase()] ?? 'C62');
const CATEGORY: Record<string, OmanVatCategory> = { standard: 'S', zero: 'Z', exempt: 'E', out_of_scope: 'O' };
export const OMAN_REASONS = { Z: { text: 'Zero-rated supply' }, E: { text: 'Exempt supply' }, O: { text: 'Outside the scope of VAT' } } as const;

// ------------------------------------------------------------------ settings
export interface OmanSettings { isOman: boolean; enabled: boolean; sellerUuid: string | null; peppolScheme: string | null; peppolId: string | null; startDate: string | null;
  provider: 'test'; mode: 'test' | 'sandbox' | 'production'; hasVatNumber: boolean }
async function companyRow(db: Db, id: string) {
  return (await db.query(`SELECT id, name, country, currency, vat_number AS "vatNumber", cr_number AS "crNumber", address, city, email FROM companies WHERE id = $1`, [id])).rows[0] ?? notFound();
}
export async function getSettings(db: Db, companyId: string): Promise<OmanSettings> {
  const co = await companyRow(db, companyId);
  const s = (await db.query(`SELECT enabled, seller_uuid::text AS "sellerUuid", peppol_scheme AS "peppolScheme", peppol_id AS "peppolId", start_date::text AS "startDate", provider, mode
    FROM oman_einvoice_settings WHERE company_id = $1`, [companyId])).rows[0];
  return { isOman: co.country === 'OM', hasVatNumber: Boolean(co.vatNumber), enabled: false, sellerUuid: null, peppolScheme: null, peppolId: null, startDate: null, provider: 'test', mode: 'test', ...(s ?? {}) };
}
export interface SettingsInput { enabled?: unknown; peppolScheme?: unknown; peppolId?: unknown; startDate?: unknown; mode?: unknown }
/** The company's Administrator. Only the built-in test provider exists, so only test mode can be chosen until a real provider is connected. */
export async function saveSettings(db: Db, companyId: string, b: SettingsInput): Promise<OmanSettings> {
  const co = await companyRow(db, companyId);
  if (co.country !== 'OM') bad('Oman e-invoicing is only for companies in Oman.', 'err.omanCountry');
  const cur = await getSettings(db, companyId);
  const enabled = b.enabled === undefined ? cur.enabled : b.enabled === true;
  if (enabled && !co.vatNumber) bad('Enter the company\'s VAT number (Company tab) before switching Oman e-invoicing on.', 'err.omanVat');
  const mode = b.mode === undefined ? cur.mode : b.mode;
  if (mode !== 'test') bad('A real provider is not connected yet, so only test mode is available.', 'err.omanNoProvider');
  const scheme = b.peppolScheme === undefined ? cur.peppolScheme : text(b.peppolScheme, 20);
  const pid = b.peppolId === undefined ? cur.peppolId : text(b.peppolId, 60);
  if ((scheme === null) !== (pid === null)) bad('Give both the Peppol scheme and the Peppol id, or neither.', 'err.omanPeppol');
  if (scheme && !/^[0-9A-Za-z:]{1,20}$/.test(scheme)) bad('The Peppol scheme has letters, digits and colons only.', 'err.omanPeppol');
  if (pid && !/^[0-9A-Za-z._-]{1,60}$/.test(pid)) bad('The Peppol id has letters, digits, dots, dashes and underscores only.', 'err.omanPeppol');
  // A company that is switched on always has a start date (today in Muscat when none is given), so an invoice issued before go-live is never sent by mistake.
  const given = b.startDate === undefined ? cur.startDate : text(b.startDate, 10);
  const start = given ?? (enabled ? muscat(clock()).date : null);
  if (start && !/^\d{4}-\d{2}-\d{2}$/.test(start)) bad('The start date is written YYYY-MM-DD.', 'err.format');
  const uuid = cur.sellerUuid ?? newSellerUuid();
  await db.query(
    `INSERT INTO oman_einvoice_settings (company_id, enabled, seller_uuid, peppol_scheme, peppol_id, start_date, provider, mode) VALUES ($1,$2,$3,$4,$5,$6,'test','test')
     ON CONFLICT (company_id) DO UPDATE SET enabled = $2, seller_uuid = $3, peppol_scheme = $4, peppol_id = $5, start_date = $6, mode = 'test'`,
    [companyId, enabled, uuid, scheme, pid, start]);
  return getSettings(db, companyId);
}

// ------------------------------------------------------------------ the invoice data
/** The books' invoice (two decimals, written for ZATCA) as the Oman adapter's data. Pure: the ZATCA reasons and the ZATCA issue time are NOT used. */
export function toOmanData(src: EInvoiceData, ctx: { s: OmanSettings; issueTime: string; exchangeRate: string | null; originalUuid: string | null; sellerCountry: string; sellerCity: string | null; sellerEmail: string | null; sellerCr: string | null }): OmanInvoiceData {
  const walkIn = !src.buyer;
  const buyer = src.buyer ? { name: src.buyer.name, vatNumber: src.buyer.vatNumber ?? null, crNumber: src.buyer.crNumber ?? null, street: src.buyer.street ?? null, city: src.buyer.city ?? null,
    postalCode: src.buyer.postalCode ?? null, country: src.buyer.country || 'OM', email: src.buyer.email ?? null } : { name: 'Cash customer', country: 'OM' };
  const full = !walkIn && Boolean(buyer.vatNumber || buyer.crNumber);
  const lines: OmanLine[] = src.lines.map((l) => ({ no: l.no, description: l.description, quantity: l.quantity, unit: unitCode(l.unit), unitPrice: l.unitPrice,
    ...(l.discount && Number(l.discount) > 0 ? { discount: toBaisa(l.discount) } : {}), vatCategory: CATEGORY[l.vatCode] ?? 'S', vatRate: CATEGORY[l.vatCode] === 'S' ? l.vatRate : '0' }));
  const type = src.type === 'credit_note' ? 'credit_note' : 'invoice';
  return {
    number: src.number, type, uuid: invoiceUuid(src.seller.vatNumber ?? '', type, src.number, src.issueDate), issueDate: src.issueDate, issueTime: ctx.issueTime, dueDate: src.dueDate ?? null,
    currency: src.currency, exchangeRate: src.currency === 'OMR' ? null : ctx.exchangeRate,
    seller: { name: src.seller.name, vatNumber: src.seller.vatNumber ?? null, crNumber: ctx.sellerCr, uuid: ctx.s.sellerUuid, peppolId: ctx.s.peppolScheme && ctx.s.peppolId ? { scheme: ctx.s.peppolScheme, value: ctx.s.peppolId } : null,
      street: src.seller.street ?? null, city: ctx.sellerCity, country: ctx.sellerCountry, email: ctx.sellerEmail },
    buyer, lines, transaction: { kind: full ? 'full' : 'simplified' }, paymentMeans: src.paymentMeans,
    original: src.original ? { number: src.original.number, issueDate: src.original.issueDate, uuid: ctx.originalUuid ?? LEGACY_REFERENCE_UUID } : null,
    reason: type === 'credit_note' ? (src.reason ?? null) : null, exemptionReasons: { ...OMAN_REASONS },
  };
}

interface Prepared { data: OmanInvoiceData; xml: string; findings: Finding[]; documentId: string }
async function prepare(db: Db, companyId: string, documentId: string): Promise<Prepared> {
  const s = await getSettings(db, companyId);
  if (!s.isOman) bad('Oman e-invoicing is only for companies in Oman.', 'err.omanCountry');
  const d = (await db.query(`SELECT id, company_id, type, status, issued_at, fx_rate::text AS "fxRate", currency FROM documents WHERE id = $1`, [documentId])).rows[0] ?? notFound();
  if (d.company_id !== companyId) notFound();
  if (d.status !== 'issued' || !['invoice', 'credit_note'].includes(d.type)) bad('Only an issued invoice or credit note goes to Fawtara.', 'err.omanNotIssued');
  const co = await companyRow(db, companyId);
  const { data: src } = await invoiceData(db, documentId, '00000000-0000-4000-8000-000000000000');   // the uuid argument is not used: the Oman UUID is made in toOmanData
  const origUuid = src.original ? (await db.query(`SELECT uuid::text FROM oman_einvoices WHERE company_id = $1 AND number = $2 AND NOT is_test`, [companyId, src.original.number])).rows[0]?.uuid ?? null : null;
  const data = toOmanData(src, { s, issueTime: muscat(d.issued_at ? new Date(d.issued_at) : clock()).time, exchangeRate: d.fxRate ? rate7(d.fxRate) : null, originalUuid: origUuid,
    sellerCountry: co.country, sellerCity: co.city ?? null, sellerEmail: co.email ?? null, sellerCr: co.crNumber ?? null });
  const findings = checkOmanInvoice(data);
  // The books hold two decimals, Oman reports three on a line: the two totals must still agree, or the customer pays one figure and Fawtara holds another.
  const books = toBaisa(src.grossTotal), mine = calculate(data).grossTotal, diff = books > mine ? books - mine : mine - books;
  if (diff > 0n) findings.push({ rule: 'BOOKS-1', severity: diff > 50n ? 'error' : 'warning', where: 'totals',
    message: `The e-invoice total (${mine / 1000n}.${String(mine % 1000n).padStart(3, '0')}) differs from the invoice in the books (${src.grossTotal}).`,
    fix: 'Use quantities and prices that give a whole number of baisa, so the two totals agree.' });
  return { data, xml: hasErrors(findings) ? '' : omanInvoiceXml(data), findings, documentId };
}
/** What the checks say about one issued document, without sending anything. */
export async function check(db: Db, companyId: string, documentId: string): Promise<{ number: string; kind: string; findings: Finding[] }> {
  const p = await prepare(db, companyId, documentId);
  return { number: p.data.number, kind: p.data.transaction.kind, findings: p.findings };
}

// ------------------------------------------------------------------ sending
const backoffMinutes = (attempts: number) => Math.min(5 * 2 ** Math.max(0, attempts - 1), 360);
async function assertPosting(db: Db, companyId: string): Promise<void> {
  if (!(await db.query('SELECT app_has_role($1, posting_roles()) AS ok', [companyId])).rows[0]?.ok) forbidden('Only the books team sends e-invoices.', 'err.forbidden');
}
export interface OmanRow { id: string; documentId: string | null; isTest: boolean; number: string; uuid: string; docType: string; status: string; mode: string; attempts: number; nextAttemptAt: string | null;
  lastError: string | null; findings: Finding[]; messages: ProviderMessage[]; submittedAt: string | null; createdAt: string }
const COLS = `id, document_id AS "documentId", is_test AS "isTest", number, uuid::text, doc_type AS "docType", status, mode, attempts, next_attempt_at AS "nextAttemptAt", last_error AS "lastError",
  findings, messages, submitted_at AS "submittedAt", created_at AS "createdAt"`;

/** Hand the XML stored in a row to the provider and write down the answer. */
async function deliver(db: Db, companyId: string, rowId: string, number: string, uuid: string, type: 'invoice' | 'credit_note', xml: string): Promise<OmanRow> {
  let r: SubmitResult;
  try { r = await provider.submit({ companyId, number, uuid, type, xml }); } catch (e) { r = { outcome: 'unreachable', messages: [{ code: 'ERR', text: (e as Error).message.slice(0, 200), severity: 'error' }] }; }
  const attempts = (await db.query('SELECT attempts FROM oman_einvoices WHERE id = $1', [rowId])).rows[0].attempts + 1;
  const status = r.outcome === 'accepted' ? 'accepted' : r.outcome === 'rejected' ? 'rejected' : r.outcome === 'pending' ? 'pending' : 'unreachable';
  const err = status === 'accepted' ? null : r.messages.filter((m) => m.severity === 'error').map((m) => m.text).join(' ') || null;
  const next = status === 'unreachable' || status === 'pending' ? new Date(clock().getTime() + backoffMinutes(attempts) * 60_000).toISOString() : null;
  await db.query(`UPDATE oman_einvoices SET status = $2, attempts = $3, next_attempt_at = $4, last_error = $5, messages = $6::jsonb, provider_ref = coalesce($7, provider_ref),
      submitted_at = CASE WHEN $2 = 'accepted' THEN $8::timestamptz ELSE submitted_at END WHERE id = $1`,
    [rowId, status, attempts, next, err, JSON.stringify(r.messages), r.providerRef ?? null, clock().toISOString()]);
  return (await db.query(`SELECT ${COLS} FROM oman_einvoices WHERE id = $1`, [rowId])).rows[0];
}
async function requireOn(db: Db, companyId: string): Promise<OmanSettings> {
  const s = await getSettings(db, companyId);
  if (!s.isOman) bad('Oman e-invoicing is only for companies in Oman.', 'err.omanCountry');
  if (!s.enabled) bad('Oman e-invoicing is switched off for this company. The Administrator switches it on in the Oman tab.', 'err.omanOff');
  return s;
}

/** Check one issued document and send it. A document already accepted is not sent again. */
export async function submitDocument(db: Db, companyId: string, documentId: string): Promise<OmanRow> {
  await assertPosting(db, companyId);
  const s = await requireOn(db, companyId);
  const existing = (await db.query(`SELECT id, status FROM oman_einvoices WHERE document_id = $1 FOR UPDATE`, [documentId])).rows[0];
  if (existing?.status === 'accepted') return (await db.query(`SELECT ${COLS} FROM oman_einvoices WHERE id = $1`, [existing.id])).rows[0];
  const p = await prepare(db, companyId, documentId);
  if (s.startDate && p.data.issueDate < s.startDate) bad(`This invoice is dated before the Oman e-invoicing start date (${s.startDate}), so it is not sent.`, 'err.omanBeforeStart');
  if (hasErrors(p.findings)) {   // nothing leaves; the problems are written down so the books team can fix and send again
    const msg = p.findings.filter((f) => f.severity === 'error').map((f) => f.message).join(' ').slice(0, 500);
    if (existing) { await db.query(`UPDATE oman_einvoices SET status = 'rejected', findings = $2::jsonb, last_error = $3 WHERE id = $1`, [existing.id, JSON.stringify(p.findings), msg]); return (await db.query(`SELECT ${COLS} FROM oman_einvoices WHERE id = $1`, [existing.id])).rows[0]; }
    // no file can be built, so the row keeps a placeholder file of what was attempted
    const id = (await db.query(`INSERT INTO oman_einvoices (company_id, document_id, number, uuid, doc_type, status, provider, mode, findings, last_error, xml) VALUES ($1,$2,$3,$4,$5,'rejected',$6,$7,$8::jsonb,$9,'')
      RETURNING id`, [companyId, documentId, p.data.number, p.data.uuid, p.data.type, s.provider, s.mode, JSON.stringify(p.findings), msg])).rows[0].id;
    return (await db.query(`SELECT ${COLS} FROM oman_einvoices WHERE id = $1`, [id])).rows[0];
  }
  let id: string;
  if (existing) { id = existing.id; await db.query(`UPDATE oman_einvoices SET xml = $2, findings = $3::jsonb, status = 'pending', last_error = NULL WHERE id = $1`, [id, p.xml, JSON.stringify(p.findings)]); }
  else id = (await db.query(`INSERT INTO oman_einvoices (company_id, document_id, number, uuid, doc_type, provider, mode, findings, xml) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9) RETURNING id`,
    [companyId, documentId, p.data.number, p.data.uuid, p.data.type, s.provider, s.mode, JSON.stringify(p.findings), p.xml])).rows[0].id;
  return deliver(db, companyId, id, p.data.number, p.data.uuid, p.data.type, p.xml);
}

/** Issued invoices and credit notes of an Omani company, dated on or after the start date, that have no record yet: check and send each. */
export async function sendPending(db: Db, companyId: string): Promise<{ sent: number; accepted: number; problems: number }> {
  await assertPosting(db, companyId);
  const s = await requireOn(db, companyId);
  const docs = (await db.query(
    `SELECT d.id FROM documents d WHERE d.company_id = $1 AND d.status = 'issued' AND d.type IN ('invoice','credit_note') AND d.issue_date >= $2::date
       AND NOT EXISTS (SELECT 1 FROM oman_einvoices o WHERE o.document_id = d.id) ORDER BY d.issue_date, d.number LIMIT 200`, [companyId, s.startDate ?? muscat(clock()).date])).rows;
  let accepted = 0, problems = 0;
  for (const d of docs) { const r = await submitDocument(db, companyId, d.id); if (r.status === 'accepted') accepted++; else problems++; }
  return { sent: docs.length, accepted, problems };
}
/** Resend, from the file already stored, what is waiting or unreachable and due. */
export async function retryDue(db: Db, companyId: string): Promise<{ tried: number; accepted: number }> {
  await assertPosting(db, companyId);
  await requireOn(db, companyId);
  const rows = (await db.query(`SELECT id, number, uuid::text, doc_type, xml FROM oman_einvoices WHERE company_id = $1 AND NOT is_test AND status IN ('pending','unreachable') AND xml <> ''
    AND (next_attempt_at IS NULL OR next_attempt_at <= $2::timestamptz) ORDER BY created_at LIMIT 100`, [companyId, clock().toISOString()])).rows;
  let accepted = 0;
  for (const r of rows) { const o = await deliver(db, companyId, r.id, r.number, r.uuid, r.doc_type, r.xml); if (o.status === 'accepted') accepted++; }
  return { tried: rows.length, accepted };
}

// ------------------------------------------------------------------ the Administrator's test invoice (a private log; never a document)
export async function sendTest(db: Db, companyId: string): Promise<OmanRow> {
  const s = await requireOn(db, companyId);
  const co = await companyRow(db, companyId);
  const n = ((await db.query('SELECT count(*)::int AS n FROM oman_einvoices WHERE company_id = $1 AND is_test', [companyId])).rows[0].n as number) + 1;
  const now = muscat(clock());
  const number = `TEST-${String(n).padStart(4, '0')}`;
  const data: OmanInvoiceData = { number, type: 'invoice', uuid: invoiceUuid(co.vatNumber ?? '', 'invoice', number, now.date), issueDate: now.date, issueTime: now.time, currency: 'OMR',
    seller: { name: co.name, vatNumber: co.vatNumber, crNumber: co.crNumber, uuid: s.sellerUuid, peppolId: s.peppolScheme && s.peppolId ? { scheme: s.peppolScheme, value: s.peppolId } : null, city: co.city, country: 'OM', email: co.email },
    buyer: { name: 'Test customer', vatNumber: 'OM0000000', country: 'OM' },
    lines: [{ no: 1, description: 'Test item', quantity: '2', unit: 'C62', unitPrice: '1.250', vatCategory: 'S', vatRate: '5' }, { no: 2, description: 'Test service (zero-rated)', quantity: '1', unit: 'C62', unitPrice: '3.000', vatCategory: 'Z', vatRate: '0' }],
    transaction: { kind: 'full' }, paymentMeans: '30', exemptionReasons: { ...OMAN_REASONS } };
  const findings = checkOmanInvoice(data);
  if (hasErrors(findings)) bad(findings.filter((f) => f.severity === 'error').map((f) => `${f.message} ${f.fix}`).join(' '), 'err.omanTest');
  const xml = omanInvoiceXml(data);
  const id = (await db.query(`INSERT INTO oman_einvoices (company_id, number, uuid, doc_type, is_test, provider, mode, findings, xml) VALUES ($1,$2,$3,'invoice',true,$4,$5,$6::jsonb,$7) RETURNING id`,
    [companyId, number, data.uuid, s.provider, s.mode, JSON.stringify(findings), xml])).rows[0].id;
  return deliver(db, companyId, id, number, data.uuid, 'invoice', xml);
}

// ------------------------------------------------------------------ reading
/** The books team: the invoices and what became of each (never the file itself). */
export async function list(db: Db, companyId: string, status?: string): Promise<OmanRow[]> {
  await companyRow(db, companyId);
  return (await db.query(`SELECT ${COLS} FROM oman_einvoices WHERE company_id = $1 AND NOT is_test ${status ? 'AND status = $2' : ''} ORDER BY created_at DESC LIMIT 200`, status ? [companyId, status] : [companyId])).rows;
}
/** The Administrator: the settings, the NUMBERS (not the invoices), the pay-as-you-use count by month, and the latest test invoices. */
export async function overview(db: Db, companyId: string) {
  const settings = await getSettings(db, companyId);
  const counts = Object.fromEntries((await db.query('SELECT status, n FROM oman_counts($1)', [companyId])).rows.map((r) => [r.status, r.n]));
  const usage = (await db.query('SELECT month, mode, n FROM oman_usage($1)', [companyId])).rows as { month: string; mode: string; n: number }[];
  const tests = (await db.query(`SELECT ${COLS} FROM oman_einvoices WHERE company_id = $1 AND is_test ORDER BY created_at DESC LIMIT 10`, [companyId])).rows as OmanRow[];
  return { settings, counts: { pending: 0, accepted: 0, rejected: 0, unreachable: 0, ...counts } as Record<string, number>, usage, tests };
}
