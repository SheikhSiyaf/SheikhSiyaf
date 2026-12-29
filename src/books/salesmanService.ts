// A customer's salesman (db/migrations/0176).
//
// The salesman is chosen on the CUSTOMER, from the company's existing staff, never on the invoice. Every sales invoice, debit note and credit note
// is recorded under the customer's salesman at the moment it is made (document_salesmen); a credit note goes under the salesman of the invoice it
// credits. When the customer's salesman changes, the documents still owed (drafts, and issued ones with an amount due) move to the new salesman and
// the paid ones stay, and the change is kept with who made it and how many documents moved. Internal only: no PDF, ZATCA file or customer link reads it.
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { aged } from './documentsService.js';
import { fromMinor, toMinor } from '../money.js';

const bad = (message: string, key: string): never => { throw new HttpError(400, message, key); };

/** The documents that carry a salesman. */
export const SALESMAN_DOC_TYPES = ['invoice', 'debit_note', 'credit_note'];

/** Staff a salesman can be chosen from: the company's active employees, in name order. */
export async function listSalesmen(db: Db, companyId: string) {
  const { rows } = await db.query(
    `SELECT c.id, c.name, c.name_ar AS "nameAr", c.employee_no AS "employeeNo",
            (SELECT count(*)::int FROM contacts k WHERE k.salesman_id = c.id AND k.status = 'active') AS "customers"
     FROM contacts c WHERE c.company_id = $1 AND c.is_employee AND c.status = 'active' ORDER BY c.name`, [companyId]);
  return rows as { id: string; name: string; nameAr: string | null; employeeNo: string | null; customers: number }[];
}

/** Add a salesman without the HR module: a member of staff with a name, an Arabic name and a phone, nothing else.
 *  It is the same kind of contact the HR Employees page makes (is_employee), so if the company switches HRM on later the person simply appears
 *  there, ready for an HR profile. A person who is already staff (same name) is never added twice. */
export async function addSalesman(db: Db, companyId: string, x: { name?: unknown; nameAr?: unknown; phone?: unknown }) {
  const name = String(x.name ?? '').trim().replace(/\s+/g, ' ');
  if (!name || name.length > 120) bad('Enter the salesman\'s name.', 'err.salesmanName');
  const nameAr = String(x.nameAr ?? '').trim().replace(/\s+/g, ' ') || null;
  if (nameAr && nameAr.length > 120) bad('The Arabic name is too long.', 'err.salesmanName');
  const phone = String(x.phone ?? '').trim() || null;
  if (phone && !/^[0-9+()\-\s]{5,25}$/.test(phone)) bad('Enter a phone number, digits only.', 'err.salesmanPhone');
  const dup = await db.query(
    `SELECT 1 FROM contacts WHERE company_id = $1 AND is_employee AND status = 'active' AND (lower(name) = lower($2) OR ($3::text IS NOT NULL AND name_ar = $3)) LIMIT 1`, [companyId, name, nameAr]);
  if (dup.rowCount) bad('There is already a member of staff with this name.', 'err.salesmanExists');
  const { rows } = await db.query(
    `INSERT INTO contacts (company_id, is_customer, is_supplier, is_employee, name, name_ar, phone, job_title, status)
     VALUES ($1, false, false, true, $2, $3, $4, 'Salesman', 'active') RETURNING id, name, name_ar AS "nameAr"`, [companyId, name, nameAr, phone]);
  return rows[0] as { id: string; name: string; nameAr: string | null };
}

/** The salesman a new document of this customer goes under: the customer's own, and for a credit note the one of the invoice it credits. */
async function salesmanFor(db: Db, type: string, contactId: string | null, originalId: string | null | undefined): Promise<string | null> {
  if (type === 'credit_note' && originalId) {
    const o = await db.query('SELECT salesman_id AS s FROM document_salesmen WHERE document_id = $1', [originalId]);
    if (o.rows.length) return o.rows[0].s as string | null;
  }
  if (!contactId) return null;
  const { rows } = await db.query('SELECT salesman_id AS s FROM contacts WHERE id = $1 AND is_customer', [contactId]);
  return (rows[0]?.s as string | null | undefined) ?? null;
}

/** Records (or, for a draft that moved to another customer, corrects) the salesman of a sales document. Purchases and expenses carry none. */
export async function recordDocumentSalesman(db: Db, companyId: string, documentId: string, type: string, contactId: string | null): Promise<void> {
  if (!SALESMAN_DOC_TYPES.includes(type)) return;
  const originalId = (await db.query('SELECT original_id AS o FROM documents WHERE id = $1', [documentId])).rows[0]?.o as string | null | undefined;
  const salesmanId = await salesmanFor(db, type, contactId, originalId);
  await db.query(
    `INSERT INTO document_salesmen (document_id, company_id, salesman_id) VALUES ($1, $2, $3)
     ON CONFLICT (document_id) DO UPDATE SET salesman_id = EXCLUDED.salesman_id WHERE document_salesmen.salesman_id IS DISTINCT FROM EXCLUDED.salesman_id`,
    [documentId, companyId, salesmanId]);
}

/**
 * Sets a customer's salesman. Called by saveContact after the contact row is saved. A change moves what is still owed (drafts; issued invoices and
 * debit notes with an amount due; the credit notes of the invoices that move) and writes the record of the change. Leaving it as it was does nothing.
 */
export async function applySalesmanChange(db: Db, companyId: string, contactId: string, from: string | null, to: string | null): Promise<number> {
  if (from === to) return 0;
  const moved = await db.query(
    `WITH owed AS (
       SELECT d.id FROM documents d
       WHERE d.company_id = $1 AND d.contact_id = $2 AND d.type IN ('invoice', 'debit_note')
         AND (d.status = 'draft' OR (d.status = 'issued' AND document_amount_due(d.id) > 0))
     ), credits AS (
       SELECT c.id FROM documents c WHERE c.company_id = $1 AND c.contact_id = $2 AND c.type = 'credit_note'
         AND (c.original_id IN (SELECT id FROM owed) OR (c.original_id IS NULL AND c.status = 'draft'))
     ), upd AS (
       INSERT INTO document_salesmen (document_id, company_id, salesman_id)
       SELECT id, $1, $3 FROM (SELECT id FROM owed UNION SELECT id FROM credits) x
       ON CONFLICT (document_id) DO UPDATE SET salesman_id = EXCLUDED.salesman_id WHERE document_salesmen.salesman_id IS DISTINCT FROM EXCLUDED.salesman_id
       RETURNING document_id
     ) SELECT count(*)::int AS n FROM upd`, [companyId, contactId, to]);
  const n = moved.rows[0].n as number;
  await db.query(
    `INSERT INTO contact_salesman_changes (company_id, contact_id, from_salesman_id, to_salesman_id, moved_count) VALUES ($1, $2, $3, $4, $5)`,
    [companyId, contactId, from, to, n]);
  return n;
}

/** The record of a customer's salesman changes, newest first. */
export async function salesmanChanges(db: Db, companyId: string, contactId: string) {
  const { rows } = await db.query(
    `SELECT h.id, h.from_salesman_id AS "fromSalesmanId", h.to_salesman_id AS "toSalesmanId", f.name AS "fromName", f.name_ar AS "fromNameAr",
            t.name AS "toName", t.name_ar AS "toNameAr", h.moved_count AS "movedCount", h.changed_by AS "changedBy", person_name(h.changed_by) AS "changedByName",
            h.changed_at AS "changedAt"
     FROM contact_salesman_changes h LEFT JOIN contacts f ON f.id = h.from_salesman_id LEFT JOIN contacts t ON t.id = h.to_salesman_id
     WHERE h.company_id = $1 AND h.contact_id = $2 ORDER BY h.changed_at DESC, h.id`, [companyId, contactId]);
  return rows;
}

/** Whether a value asked for is one salesman, "none" (customers without one), or everyone (empty). */
export function salesmanFilter(v: string | undefined | null): string | null {
  if (!v) return null;
  if (v === 'none') return 'none';
  if (!/^[0-9a-f-]{36}$/i.test(v)) bad('Choose the salesman.', 'err.salesman');
  return v;
}

/** What each salesman's customers owe at a date, as ready-to-share groups: the salesman, his customers by age, and his total. "No salesman" is the last group. */
export async function receivablesBySalesman(db: Db, companyId: string, asOf: string) {
  const people = await db.query(
    `SELECT DISTINCT s.salesman_id AS id FROM document_salesmen s JOIN documents d ON d.id = s.document_id
     WHERE s.company_id = $1 AND d.status = 'issued' AND d.type IN ('invoice', 'debit_note') AND s.salesman_id IS NOT NULL`, [companyId]);
  const names = await db.query(`SELECT id, name, name_ar AS "nameAr" FROM contacts WHERE company_id = $1 AND is_employee`, [companyId]);
  const nameOf = new Map<string, { name: string; nameAr: string | null }>(names.rows.map((r: { id: string; name: string; nameAr: string | null }) => [r.id, r]));
  const groups: { salesmanId: string | null; name: string; nameAr: string | null; customers: Awaited<ReturnType<typeof aged>>['rows']; total: string }[] = [];
  const add = async (salesmanId: string | null, name: string, nameAr: string | null) => {
    const r = await aged(db, companyId, 'sales', asOf, { salesmanId: salesmanId ?? 'none' });
    if (!r.rows.length) return;
    groups.push({ salesmanId, name, nameAr, customers: r.rows, total: fromMinor(r.rows.reduce((s, x) => s + toMinor(x.total), 0n)) });
  };
  const ids = (people.rows as { id: string }[]).map((r) => r.id).sort((a, b) => (nameOf.get(a)?.name ?? '').localeCompare(nameOf.get(b)?.name ?? ''));
  for (const id of ids) await add(id, nameOf.get(id)?.name ?? '', nameOf.get(id)?.nameAr ?? null);
  await add(null, '', null);
  return { asOf, salesmen: groups };
}
