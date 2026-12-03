// Extra fields on documents (db/migrations/0116): the company's own labelled fields (PO number, project, contract) that a draft carries and the PDF prints.
// Printed only: the ZATCA XML, the QR code and every amount never read them. Only the administrator defines fields; a field is archived, never deleted.
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { requireAdmin } from './roomContractService.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
export const FIELD_DOC_TYPES = ['invoice', 'quotation', 'credit_note', 'debit_note', 'purchase_order'] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export interface DocField { id: string; label: string; labelAr: string | null; docTypes: string[]; status: 'active' | 'archived' }

export async function listFields(db: Db, companyId: string, withArchived = false): Promise<DocField[]> {
  if (!(await db.query('SELECT 1 FROM companies WHERE id = $1', [companyId])).rows[0]) throw new HttpError(404, 'Not found.', 'err.notFound');
  return (await db.query(`SELECT id, label, label_ar AS "labelAr", doc_types AS "docTypes", status FROM company_document_fields
    WHERE company_id = $1 AND ($2 OR status = 'active') ORDER BY created_at, id`, [companyId, withArchived])).rows;
}

export interface FieldInput { id?: unknown; label?: unknown; labelAr?: unknown; docTypes?: unknown; archived?: unknown }
export async function saveField(db: Db, companyId: string, x: FieldInput): Promise<string> {
  await requireAdmin(db, companyId);
  const label = typeof x.label === 'string' ? x.label.trim().slice(0, 60) : '';
  if (!label) bad('Give the field a name.', 'err.fieldName');
  const labelAr = typeof x.labelAr === 'string' && x.labelAr.trim() ? x.labelAr.trim().slice(0, 60) : null;
  const types = Array.isArray(x.docTypes) ? [...new Set(x.docTypes.map(String))] : [];
  if (!types.length || types.some((t) => !(FIELD_DOC_TYPES as readonly string[]).includes(t))) bad('Choose the documents the field belongs on.', 'err.fieldTypes');
  const status = x.archived === true ? 'archived' : 'active';
  if (x.id !== undefined && x.id !== null && x.id !== '') {
    if (typeof x.id !== 'string' || !UUID.test(x.id)) bad('Choose from the list.', 'err.invalid');
    const { rowCount } = await db.query('UPDATE company_document_fields SET label = $3, label_ar = $4, doc_types = $5, status = $6 WHERE id = $1 AND company_id = $2', [x.id, companyId, label, labelAr, types, status]);
    if (!rowCount) throw new HttpError(404, 'Not found.', 'err.notFound');
    return x.id as string;
  }
  return (await db.query('INSERT INTO company_document_fields (company_id, label, label_ar, doc_types, status) VALUES ($1,$2,$3,$4,$5) RETURNING id', [companyId, label, labelAr, types, status])).rows[0].id;
}

/** The fields that apply to a document and what it holds now. */
export async function documentFields(db: Db, documentId: string): Promise<{ fields: DocField[]; values: Record<string, string>; editable: boolean }> {
  const d = (await db.query('SELECT company_id, type, status, custom_values FROM documents WHERE id = $1', [documentId])).rows[0];
  if (!d) throw new HttpError(404, 'Not found.', 'err.notFound');
  const all = await listFields(db, d.company_id, true);
  const values = d.custom_values as Record<string, string>;
  // a field that was archived after it was filled in still shows its value on that document
  const fields = all.filter((f) => f.docTypes.includes(d.type) && (f.status === 'active' || values[f.id] !== undefined));
  return { fields, values, editable: d.status === 'draft' };
}

/** Saves what a draft's fields hold. An empty text clears a field. Only drafts (the database refuses the rest). */
export async function setCustomValues(db: Db, documentId: string, input: unknown): Promise<void> {
  const d = (await db.query('SELECT company_id, type, status FROM documents WHERE id = $1', [documentId])).rows[0];
  if (!d) throw new HttpError(404, 'Not found.', 'err.notFound');
  if (d.status !== 'draft') bad('A posted document is never changed.', 'err.docPosted');
  if (!input || typeof input !== 'object' || Array.isArray(input)) bad('Choose from the list.', 'err.invalid');
  const allowed = new Set((await listFields(db, d.company_id)).filter((f) => f.docTypes.includes(d.type)).map((f) => f.id));
  const next: Record<string, string> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (!allowed.has(k)) bad('That field is not used on this document.', 'err.invalid');
    const t = typeof v === 'string' ? v.trim() : '';
    if (t.length > 200) bad('A field holds up to 200 characters.', 'err.fieldLong');
    if (t) next[k] = t;
  }
  const { rowCount } = await db.query('UPDATE documents SET custom_values = $2 WHERE id = $1', [documentId, JSON.stringify(next)]);
  if (!rowCount) throw new HttpError(403, 'Your job title cannot change this document.', 'err.roleNoAccess');   // row-level security hid it from this person's edit rights
}
