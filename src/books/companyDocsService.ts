// Company settings for documents (db/migrations/0097): branding and address parts, the logo, the defaults per document type, and the bank details.
// Only the company administrator changes any of it; the database enforces that too (row-level security). The logo is checked by its first bytes,
// resized by the server and kept privately: nothing the visitor sends is stored as it came.
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';

/** The company's own administrator: a person who manages its users, or its separate Administrator login (0172). */
export async function requireAdmin(db: Db, companyId: string): Promise<void> {
  if (!(await db.query('SELECT (app_is_company_admin($1) OR app_company_admin($1)) AS ok', [companyId])).rows[0]?.ok) throw new HttpError(403, 'Only an administrator can change this.', 'err.roomAdminOnly');
}
import * as R from './companyDocsRules.js';
import { OPTIONAL_MODULES, ROLE_MODULES } from './modules.js';
import { VAT_CODES } from './documents.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
const txt = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

// ------------------------------------------------------------------ branding and address parts
export interface BrandingInput { accentColor?: string; showMadeWith?: boolean; buildingNumber?: string | null; street?: string | null; district?: string | null;
  postalCode?: string | null; additionalNumber?: string | null }
export async function getBranding(db: Db, companyId: string) {
  const b = (await db.query(`SELECT accent_color AS "accentColor", show_made_with AS "showMadeWith", building_number AS "buildingNumber", street, district, postal_code AS "postalCode",
      additional_number AS "additionalNumber" FROM company_branding WHERE company_id = $1`, [companyId])).rows[0]
    ?? { accentColor: R.DEFAULT_ACCENT, showMadeWith: true, buildingNumber: null, street: null, district: null, postalCode: null, additionalNumber: null };
  const logo = (await db.query(`SELECT content_type AS "contentType", width, height, size_bytes AS size, updated_at AS "updatedAt", sha256 FROM company_logos WHERE company_id = $1`, [companyId])).rows[0] ?? null;
  const country = (await db.query('SELECT country FROM companies WHERE id = $1', [companyId])).rows[0]?.country as string | undefined;
  return { ...b, logo, country: country ?? null };
}
export async function saveBranding(db: Db, companyId: string, x: BrandingInput): Promise<void> {
  await requireAdmin(db, companyId);
  const cur = await getBranding(db, companyId);
  const accent = x.accentColor === undefined ? cur.accentColor : R.isHexColour(x.accentColor) ? R.normaliseColour(x.accentColor) : bad('Enter the accent colour as six hexadecimal digits, for example #0F766E.', 'err.docAccent');
  if (!R.accentReadable(accent)) bad('That colour is too light for white text on the document headings. Choose a darker one.', 'err.docAccentLight');
  const part = (k: keyof BrandingInput, max: number) => (x[k] === undefined ? (cur as unknown as Record<string, string | null>)[k as string] ?? null : txt(x[k], max));
  const building = part('buildingNumber', 20), postal = part('postalCode', 20), add = part('additionalNumber', 20);
  if (cur.country === 'SA') {
    if (building && !R.isSaBuilding(building)) bad('A Saudi building number is four digits.', 'err.docBuilding');
    if (postal && !R.isSaPostal(postal)) bad('A Saudi postal code is five digits.', 'err.docPostal');
    if (add && !R.isSaBuilding(add)) bad('The additional number is four digits.', 'err.docAdditional');
  }
  await db.query(`INSERT INTO company_branding (company_id, accent_color, show_made_with, building_number, street, district, postal_code, additional_number, updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now())
    ON CONFLICT (company_id) DO UPDATE SET accent_color = $2, show_made_with = $3, building_number = $4, street = $5, district = $6, postal_code = $7, additional_number = $8, updated_at = now()`,
    [companyId, accent, x.showMadeWith === undefined ? cur.showMadeWith : x.showMadeWith === true, building, part('street', 120), part('district', 120), postal, add]);
}

// ------------------------------------------------------------------ the logo
/** Reads a picture sent as base64 (the logo or the stamp): it must really be a PNG, a JPEG or an SVG (its first bytes decide), up to 2 MB as sent. An SVG is made safe and
 *  drawn to a PNG (the SVG itself is never stored). The server strips every piece of metadata and resizes it to at most 600 px wide: a PNG stays a PNG with its
 *  transparency; a JPEG stays a JPEG. Returns what is to be stored. */
async function readPicture(f: { data?: unknown }, what: 'logo' | 'stamp'): Promise<{ data: Buffer; width: number; height: number; contentType: string; sha: string }> {
  const raw = typeof f.data === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(f.data) ? Buffer.from(f.data, 'base64') : null;
  const label = what === 'stamp' ? 'stamp' : 'logo', key = what === 'stamp' ? 'stamp' : 'logo';
  if (!raw || !raw.length) bad(`The ${label} could not be read. Choose a PNG, JPG or SVG file.`, `err.${key}Read`);
  if (raw!.length > R.LOGO_MAX_BYTES) bad(`The ${label} is larger than 2 MB. Choose a smaller PNG, JPG or SVG file.`, `err.${key}Size`);
  let kind = R.logoKind(raw!);
  const svg = !kind && R.isSvg(raw!);
  if (!kind && !svg) bad(`The ${label} must be a PNG, JPG or SVG file.`, `err.${key}Type`);
  if (svg) kind = 'png';                                                  // an SVG is cleaned, drawn to a PNG here, and only the PNG is kept
  let out: { data: Buffer; info: sharp.OutputInfo };
  try {
    const source = svg ? Buffer.from(R.cleanSvg(raw!.toString('utf8'))) : raw!;
    const img = sharp(source, { ...(svg ? { density: 288 } : {}), limitInputPixels: 40_000_000, failOn: 'error' }).rotate();   // upright by the camera's note; then the metadata is dropped on output
    const resized = img.resize({ width: R.LOGO_MAX_WIDTH, height: 4000, fit: 'inside', withoutEnlargement: true });
    out = await (kind === 'png' ? resized.png({ compressionLevel: 9 }) : resized.jpeg({ quality: 88, mozjpeg: true })).toBuffer({ resolveWithObject: true });
  } catch { return bad(`This file is not a valid PNG, JPG or SVG picture.`, `err.${key}Type`); }
  return { data: out.data, width: out.info.width, height: out.info.height, contentType: kind === 'png' ? 'image/png' : 'image/jpeg', sha: createHash('sha256').update(out.data).digest('hex') };
}

/** Saves or replaces the logo (see readPicture for what is accepted and stored). */
export async function saveLogo(db: Db, companyId: string, f: { fileName?: unknown; data?: unknown }): Promise<{ width: number; height: number; contentType: string }> {
  await requireAdmin(db, companyId);
  const p = await readPicture(f, 'logo');
  await db.query(`INSERT INTO company_logos (company_id, content_type, width, height, size_bytes, sha256, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5,$6, app_user_id(), now())
    ON CONFLICT (company_id) DO UPDATE SET content_type = $2, width = $3, height = $4, size_bytes = $5, sha256 = $6, updated_by = app_user_id(), updated_at = now()`,
    [companyId, p.contentType, p.width, p.height, p.data.length, p.sha]);
  await db.query(`INSERT INTO company_logo_files (company_id, data) VALUES ($1, $2) ON CONFLICT (company_id) DO UPDATE SET data = $2`, [companyId, p.data]);
  return { width: p.width, height: p.height, contentType: p.contentType };
}
export async function removeLogo(db: Db, companyId: string): Promise<void> {
  await requireAdmin(db, companyId);
  await db.query('DELETE FROM company_logo_files WHERE company_id = $1', [companyId]);
  await db.query('DELETE FROM company_logos WHERE company_id = $1', [companyId]);
}
/** The logo's bytes, for a signed-in person of the company (or the PDF code); null when there is none. Never public. */
export async function getLogo(db: Db, companyId: string): Promise<{ contentType: string; data: Buffer; sha256: string } | null> {
  const r = (await db.query(`SELECT l.content_type AS "contentType", f.data, l.sha256 FROM company_logos l JOIN company_logo_files f ON f.company_id = l.company_id WHERE l.company_id = $1`, [companyId])).rows[0];
  return r ?? null;
}

// ------------------------------------------------------------------ the company's stamp (db/migrations/0148)
export const STAMP_SIZES = ['small', 'medium', 'large'] as const;
export type StampSize = (typeof STAMP_SIZES)[number];
/** The stamp's details for the settings screen; null when there is none. The bytes are served by getStamp. */
export async function getStampDetails(db: Db, companyId: string) {
  return (await db.query(`SELECT content_type AS "contentType", width, height, size_bytes AS size, print_size AS "printSize", updated_at AS "updatedAt", sha256 FROM company_stamps WHERE company_id = $1`, [companyId])).rows[0] ?? null;
}
/** Saves or replaces the stamp (the same file checks as the logo). The size is kept when a stamp is replaced. */
export async function saveStamp(db: Db, companyId: string, f: { fileName?: unknown; data?: unknown }): Promise<{ width: number; height: number; contentType: string }> {
  await requireAdmin(db, companyId);
  const p = await readPicture(f, 'stamp');
  await db.query(`INSERT INTO company_stamps (company_id, content_type, width, height, size_bytes, sha256, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5,$6, app_user_id(), now())
    ON CONFLICT (company_id) DO UPDATE SET content_type = $2, width = $3, height = $4, size_bytes = $5, sha256 = $6, updated_by = app_user_id(), updated_at = now()`,
    [companyId, p.contentType, p.width, p.height, p.data.length, p.sha]);
  await db.query(`INSERT INTO company_stamp_files (company_id, data) VALUES ($1, $2) ON CONFLICT (company_id) DO UPDATE SET data = $2`, [companyId, p.data]);
  return { width: p.width, height: p.height, contentType: p.contentType };
}
export async function saveStampSize(db: Db, companyId: string, size: unknown): Promise<void> {
  await requireAdmin(db, companyId);
  if (!(STAMP_SIZES as readonly string[]).includes(String(size))) bad('Choose small, medium or large.', 'err.stampPrintSize');
  const r = await db.query(`UPDATE company_stamps SET print_size = $2, updated_by = app_user_id(), updated_at = now() WHERE company_id = $1`, [companyId, String(size)]);
  if (!r.rowCount) bad('Upload the stamp first.', 'err.stampFirst');
}
/** Removing the stamp also switches it off for every document type, so nothing is left pointing at a stamp that is gone. */
export async function removeStamp(db: Db, companyId: string): Promise<void> {
  await requireAdmin(db, companyId);
  await db.query('UPDATE company_document_settings SET print_stamp = false WHERE company_id = $1 AND print_stamp', [companyId]);
  await db.query('DELETE FROM company_stamp_files WHERE company_id = $1', [companyId]);
  await db.query('DELETE FROM company_stamps WHERE company_id = $1', [companyId]);
}
/** The stamp's bytes and print size, for a signed-in person of the company (the PDF code runs as the person who asks for the document); null when there is none. */
export async function getStamp(db: Db, companyId: string): Promise<{ contentType: string; data: Buffer; sha256: string; printSize: StampSize } | null> {
  const r = (await db.query(`SELECT s.content_type AS "contentType", f.data, s.sha256, s.print_size AS "printSize" FROM company_stamps s JOIN company_stamp_files f ON f.company_id = s.company_id WHERE s.company_id = $1`, [companyId])).rows[0];
  return r ?? null;
}

// ------------------------------------------------------------------ defaults per document type
export interface DocSettingInput { paymentTermsDays?: number | string | null; notesEn?: string | null; notesAr?: string | null; paper?: string;
  defaultAccountId?: string | null; defaultCostCentreId?: string | null; defaultVatCode?: string | null }
export async function getDocSettings(db: Db, companyId: string) {
  const rows = (await db.query(`SELECT doc_type AS "docType", payment_terms_days AS "paymentTermsDays", notes_en AS "notesEn", notes_ar AS "notesAr", paper, default_account_id AS "defaultAccountId", default_cost_centre_id AS "defaultCostCentreId", default_vat_code AS "defaultVatCode", print_stamp AS "printStamp" FROM company_document_settings WHERE company_id = $1`, [companyId])).rows;
  const co = (await db.query('SELECT payment_terms_days AS terms FROM companies WHERE id = $1', [companyId])).rows[0];
  return { companyTerms: co?.terms ?? 30, types: R.DOC_TYPES.map((t) => ({ docType: t, papers: R.papersFor(t), paymentTermsDays: null as number | null, notesEn: null as string | null, notesAr: null as string | null, paper: 'a4', defaultAccountId: null as string | null, defaultCostCentreId: null as string | null, defaultVatCode: null as string | null, printStamp: false, ...(rows.find((r) => r.docType === t) ?? {}), stampAllowed: R.stampAllowed(t) })).map((x) => (x.stampAllowed ? x : { ...x, printStamp: false })) };
}
export async function saveDocSetting(db: Db, companyId: string, docType: string, x: DocSettingInput): Promise<void> {
  await requireAdmin(db, companyId);
  if (!R.isDocType(docType)) bad('Choose a document type.', 'err.docType');
  const t = docType as R.DocType;
  const paper = x.paper === undefined ? 'a4' : String(x.paper);
  if (!R.papersFor(t).includes(paper as R.Paper)) bad('Only the simplified tax invoice can be an 80 mm receipt; every other document is A4.', 'err.docPaper');
  let days: number | null = null;
  if (x.paymentTermsDays !== undefined && x.paymentTermsDays !== null && String(x.paymentTermsDays).trim() !== '') {
    days = Number(x.paymentTermsDays);
    if (!Number.isInteger(days) || days < 0 || days > 365) bad('Payment terms are a whole number of days from 0 to 365.', 'err.docTerms');
  }
  const cur = (await getDocSettings(db, companyId)).types.find((r) => r.docType === t)!;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const pickId = (v: unknown, keep: string | null): string | null => (v === undefined ? keep : v === null || v === '' ? null : typeof v === 'string' && uuid.test(v) ? v : bad('Choose from the list.', 'err.invalid'));
  const account = pickId(x.defaultAccountId, cur.defaultAccountId), cc = pickId(x.defaultCostCentreId, cur.defaultCostCentreId);
  const vat = x.defaultVatCode === undefined ? cur.defaultVatCode : x.defaultVatCode === null || x.defaultVatCode === '' ? null : (VAT_CODES as string[]).includes(String(x.defaultVatCode)) ? String(x.defaultVatCode) : bad('Choose the VAT treatment from the list.', 'err.invalid');
  await db.query(`INSERT INTO company_document_settings (company_id, doc_type, payment_terms_days, notes_en, notes_ar, paper, default_account_id, default_cost_centre_id, default_vat_code, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now())
    ON CONFLICT (company_id, doc_type) DO UPDATE SET payment_terms_days = $3, notes_en = $4, notes_ar = $5, paper = $6, default_account_id = $7, default_cost_centre_id = $8, default_vat_code = $9, updated_at = now()`,
    [companyId, t, days, txt(x.notesEn, 2000), txt(x.notesAr, 2000), paper, account, cc, vat]);
}

/** Switches the stamp on or off for one document type. Only this one column is written, so the notes, terms and paper of the type stay as they are. */
export async function saveDocStamp(db: Db, companyId: string, docType: string, on: unknown): Promise<void> {
  await requireAdmin(db, companyId);
  if (!R.isDocType(docType)) bad('Choose a document type.', 'err.docType');
  if (typeof on !== 'boolean') bad('Choose on or off.', 'err.invalid');
  if (on && !R.stampAllowed(docType as R.DocType)) bad('The stamp cannot be printed on tax documents.', 'err.stampTaxDoc');
  if (on && !(await getStampDetails(db, companyId))) bad('Upload the stamp first.', 'err.stampFirst');
  await db.query(`INSERT INTO company_document_settings (company_id, doc_type, print_stamp, updated_at) VALUES ($1, $2, $3, now())
    ON CONFLICT (company_id, doc_type) DO UPDATE SET print_stamp = $3, updated_at = now()`, [companyId, docType, on]);
}

// ------------------------------------------------------------------ the company's own bank details
export interface BankInput { bankName?: string | null; accountName?: string | null; iban?: string | null; swift?: string | null; showOnDocuments?: boolean }
export async function getBank(db: Db, companyId: string) {
  return (await db.query(`SELECT bank_name AS "bankName", account_name AS "accountName", iban, swift, show_on_documents AS "showOnDocuments" FROM company_bank_details WHERE company_id = $1`, [companyId])).rows[0]
    ?? { bankName: null, accountName: null, iban: null, swift: null, showOnDocuments: true };
}
export async function saveBank(db: Db, companyId: string, x: BankInput): Promise<void> {
  await requireAdmin(db, companyId);
  const country = (await db.query('SELECT country FROM companies WHERE id = $1', [companyId])).rows[0]?.country as string | undefined;
  const iban = typeof x.iban === 'string' && x.iban.trim() ? R.normaliseIban(x.iban) : null;
  if (iban && country === 'SA' && !R.isValidSaIban(iban)) bad('Check the IBAN: a Saudi IBAN starts with SA and has 24 characters.', 'err.docIban');
  if (iban && !/^[A-Z0-9]{15,34}$/.test(iban)) bad('Check the IBAN.', 'err.docIban');
  const swift = typeof x.swift === 'string' && x.swift.trim() ? x.swift.replace(/\s+/g, '').toUpperCase() : null;
  if (swift && !/^[A-Z0-9]{8}([A-Z0-9]{3})?$/.test(swift)) bad('A SWIFT code has 8 or 11 letters and digits.', 'err.docSwift');
  await db.query(`INSERT INTO company_bank_details (company_id, bank_name, account_name, iban, swift, show_on_documents, updated_at) VALUES ($1,$2,$3,$4,$5,$6, now())
    ON CONFLICT (company_id) DO UPDATE SET bank_name = $2, account_name = $3, iban = $4, swift = $5, show_on_documents = $6, updated_at = now()`,
    [companyId, txt(x.bankName, 120), txt(x.accountName, 160), iban, swift, x.showOnDocuments !== false]);
}

/** Everything the settings screen shows, in one answer. */
export async function getAll(db: Db, companyId: string) {
  if (!(await db.query('SELECT 1 FROM companies WHERE id = $1', [companyId])).rows[0]) throw new HttpError(404, 'Not found.', 'err.notFound');   // not a company of this person
  return { branding: await getBranding(db, companyId), stamp: await getStampDetails(db, companyId), documents: await getDocSettings(db, companyId), bank: await getBank(db, companyId), menu: await getMenu(db, companyId),
    canEdit: (await db.query('SELECT (app_is_company_admin($1) OR app_company_admin($1)) AS ok', [companyId])).rows[0]?.ok === true };
}

/** The branding of a company the person belongs to (for the top of the app): 404 for anyone else. */
export async function getBrandingChecked(db: Db, companyId: string) {
  if (!(await db.query('SELECT 1 FROM companies WHERE id = $1', [companyId])).rows[0]) throw new HttpError(404, 'Not found.', 'err.notFound');
  return getBranding(db, companyId);
}

// ------------------------------------------------------------------ the company's menu: modules left out (db/migrations/0114)
/** Modules the administrator can leave out of the menu: every module of a job title (Home and Settings are not among them). */
export const HIDEABLE_MODULES: readonly string[] = ROLE_MODULES.filter((m) => m !== 'OwnerReports');
/** What the menu card lists: the core modules always, and an optional module (Logistics, Rentals, Rooms...) only when this company has switched it on.
 *  A module hidden earlier stays in `hiddenModules` untouched, so nothing is lost if the module is switched on again. */
export async function getMenu(db: Db, companyId: string): Promise<{ hiddenModules: string[]; hideable: readonly string[] }> {
  const r = (await db.query('SELECT hidden_modules AS h FROM company_menu WHERE company_id = $1', [companyId])).rows[0];
  const on = new Set<string>(((await db.query('SELECT modules FROM companies WHERE id = $1', [companyId])).rows[0]?.modules as string[] | undefined) ?? []);
  const hideable = HIDEABLE_MODULES.filter((m) => !(OPTIONAL_MODULES as readonly string[]).includes(m) || on.has(m));
  return { hiddenModules: (r?.h as string[] | undefined) ?? [], hideable };
}
export async function saveMenu(db: Db, companyId: string, x: { hiddenModules?: unknown }): Promise<void> {
  await requireAdmin(db, companyId);
  const list = Array.isArray(x.hiddenModules) ? x.hiddenModules : bad('Choose from the list.', 'err.invalid');
  const clean = [...new Set((list as unknown[]).map(String))];
  if (clean.some((m) => !HIDEABLE_MODULES.includes(m))) bad('Choose from the list.', 'err.invalid');
  await db.query(`INSERT INTO company_menu (company_id, hidden_modules, updated_at) VALUES ($1,$2, now())
    ON CONFLICT (company_id) DO UPDATE SET hidden_modules = $2, updated_at = now()`, [companyId, clean]);
}
