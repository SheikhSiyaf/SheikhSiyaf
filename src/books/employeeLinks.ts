// Employee self-service by private link (db/migrations/0113): an employee sends an expense claim and asks for annual leave on a
// page of their own, with no password. The secret in the address is the only credential; only its hash is stored. A wrong,
// unknown, stopped or expired secret looks the same. Staff make and stop the link, turn a sent claim into a draft claim (or
// decline it), and approve leave on the Leave page as always.
import { createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';
import type { Db } from '../db/session.js';
import { HttpError, toHttpError } from '../api/errors.js';
import { saveDraft } from './documentsService.js';
import { annualLeaveDays } from './payroll.js';
import { leaveBalanceFrom, type LeaveBasis } from './hrmService.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
const notFound = (): never => { throw new HttpError(404, 'Not found.', 'err.notFound'); };
const sha = (s: string) => createHash('sha256').update(s).digest('base64url');
const LINK_TOKEN = /^[\w-]{43}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const today = () => new Date().toISOString().slice(0, 10);
export const LINK_DAYS = 365;
const MAX_RECEIPT = 5 * 1024 * 1024;

// ------------------------------------------------------------------------------------------------ staff: the link

/** Makes the employee's link. Any earlier link of theirs stops. The secret is shown this once; only its hash is kept. */
export async function createLink(db: Db, contactId: string): Promise<{ token: string; path: string; expiresAt: string; days: number }> {
  const c = (await db.query<{ company_id: string }>('SELECT company_id FROM contacts WHERE id = $1 AND is_employee', [contactId]).catch(() => ({ rows: [] }))).rows[0];
  if (!c) return notFound();
  await db.query('UPDATE employee_links SET revoked_at = now() WHERE contact_id = $1 AND revoked_at IS NULL', [contactId]);
  const token = randomBytes(32).toString('base64url');
  const r = await db.query<{ expires_at: Date }>(
    `INSERT INTO employee_links (company_id, contact_id, token_hash, expires_at, created_by) VALUES ($1,$2,$3, now() + make_interval(days => $4), app_user_id()) RETURNING expires_at`,
    [c.company_id, contactId, sha(token), LINK_DAYS]);
  return { token, path: `/e/${token}`, expiresAt: r.rows[0]!.expires_at.toISOString(), days: LINK_DAYS };
}

/** Stops the employee's link. */
export async function revokeLink(db: Db, contactId: string): Promise<void> {
  const c = (await db.query('SELECT 1 FROM contacts WHERE id = $1 AND is_employee', [contactId]).catch(() => ({ rows: [] }))).rows[0];
  if (!c) return notFound();
  await db.query('UPDATE employee_links SET revoked_at = now() WHERE contact_id = $1 AND revoked_at IS NULL', [contactId]);
}

/** Which employees have a link that works, and when it was last opened. */
export async function listLinks(db: Db, companyId: string) {
  return (await db.query<{ contactId: string; createdAt: string; expiresAt: string; lastUsedAt: string | null }>(
    `SELECT contact_id AS "contactId", created_at AS "createdAt", expires_at AS "expiresAt", last_used_at AS "lastUsedAt"
     FROM employee_links WHERE company_id = $1 AND revoked_at IS NULL AND expires_at > now()`, [companyId])).rows;
}

// ------------------------------------------------------------------------------------------------ staff: claims sent by employees

export async function listSubmissions(db: Db, companyId: string, status = 'new') {
  const rows = (await db.query(
    `SELECT s.id, s.contact_id AS "contactId", c.name AS "employeeName", c.name_ar AS "employeeNameAr", s.submitted_at AS "submittedAt", s.status, s.note,
            s.document_id AS "documentId", s.decline_reason AS "declineReason",
            (SELECT coalesce(sum(l.amount), 0)::numeric(18,2)::text FROM employee_claim_lines l WHERE l.submission_id = s.id) AS total,
            (SELECT jsonb_build_object('id', r.id, 'fileName', r.file_name, 'contentType', r.content_type, 'size', r.size_bytes) FROM employee_claim_receipts r WHERE r.submission_id = s.id LIMIT 1) AS receipt,
            coalesce((SELECT jsonb_agg(jsonb_build_object('date', l.expense_date::text, 'reason', l.reason, 'accountId', l.account_id, 'account', a.code || ' ' || a.name, 'accountAr', a.name_ar,
                       'costCentre', k.name, 'costCentreAr', k.name_ar, 'amount', l.amount::text) ORDER BY l.line_no)
                      FROM employee_claim_lines l JOIN accounts a ON a.id = l.account_id LEFT JOIN cost_centres k ON k.id = l.cost_centre_id WHERE l.submission_id = s.id), '[]'::jsonb) AS lines
     FROM employee_claim_submissions s JOIN contacts c ON c.id = s.contact_id
     WHERE s.company_id = $1 AND ($2 = 'all' OR s.status = $2) ORDER BY s.submitted_at DESC LIMIT 200`, [companyId, status])).rows;
  return rows;
}

/** The receipt file of a sent claim, for staff to open. */
export async function receiptFile(db: Db, submissionId: string): Promise<{ fileName: string; contentType: string; bytes: Buffer }> {
  const r = (await db.query<{ file_name: string; content_type: string; data: Buffer }>(
    'SELECT file_name, content_type, data FROM employee_claim_receipts WHERE submission_id = $1 LIMIT 1', [submissionId]).catch(() => ({ rows: [] }))).rows[0];
  if (!r) return notFound();
  return { fileName: r.file_name, contentType: r.content_type, bytes: r.data };
}

/** Makes an ordinary draft claim from what the employee sent: same lines, no VAT yet (staff set it before sending the claim for approval), the receipt attached. */
export async function convertSubmission(db: Db, submissionId: string): Promise<string> {
  const s = (await db.query<{ id: string; company_id: string; contact_id: string; status: string; note: string | null; employee: string }>(
    `SELECT s.id, s.company_id, s.contact_id, s.status, s.note, c.name AS employee FROM employee_claim_submissions s JOIN contacts c ON c.id = s.contact_id WHERE s.id = $1 FOR UPDATE OF s`, [submissionId]).catch(() => ({ rows: [] }))).rows[0];
  if (!s) return notFound();
  if (s.status !== 'new') bad('This claim has already been dealt with.', 'err.claimDone');
  const lines = (await db.query<{ expense_date: string; reason: string; account_id: string; cost_centre_id: string | null; amount: string }>(
    'SELECT expense_date::text AS expense_date, reason, account_id, cost_centre_id, amount::text AS amount FROM employee_claim_lines WHERE submission_id = $1 ORDER BY line_no', [s.id])).rows;
  const id = await saveDraft(db, s.company_id, {
    type: 'claim', contactId: s.contact_id, issueDate: today(), reference: 'Sent by the employee', notes: s.note,
    lines: lines.map((l) => ({ description: `${l.expense_date} · ${l.reason}`, quantity: '1', unitPrice: l.amount, accountId: l.account_id, costCentreId: l.cost_centre_id, vatCode: 'out_of_scope' as const })),
  });
  const f = (await db.query<{ file_name: string; content_type: string; size_bytes: number; data: Buffer }>('SELECT file_name, content_type, size_bytes, data FROM employee_claim_receipts WHERE submission_id = $1 LIMIT 1', [s.id])).rows[0];
  if (f) {
    const a = (await db.query<{ id: string }>(`INSERT INTO attachments (company_id, document_id, file_name, content_type, size_bytes, uploaded_by) VALUES ($1,$2,$3,$4,$5, app_user_id()) RETURNING id`,
      [s.company_id, id, f.file_name, f.content_type, f.size_bytes])).rows[0]!.id;
    await db.query('INSERT INTO attachment_files (attachment_id, company_id, data) VALUES ($1, $2, $3)', [a, s.company_id, f.data]);
  }
  await db.query(`UPDATE employee_claim_submissions SET status = 'converted', document_id = $2 WHERE id = $1`, [s.id, id]);
  return id;
}

export async function declineSubmission(db: Db, submissionId: string, reason: unknown): Promise<void> {
  const why = String(reason ?? '').trim().slice(0, 500);
  if (!why) bad('Say why, so the employee knows.', 'err.declineWhy');
  const n = (await db.query(`UPDATE employee_claim_submissions SET status = 'declined', decline_reason = $2 WHERE id = $1 AND status = 'new'`, [submissionId, why]).catch(() => ({ rowCount: 0 }))).rowCount;
  if (!n) {
    const exists = (await db.query('SELECT 1 FROM employee_claim_submissions WHERE id = $1', [submissionId]).catch(() => ({ rows: [] }))).rows.length;
    if (!exists) return notFound();
    bad('This claim has already been dealt with.', 'err.claimDone');
  }
}

// ------------------------------------------------------------------------------------------------ public: the employee's page

const live = (token: unknown): string | null => (typeof token === 'string' && LINK_TOKEN.test(token) ? sha(token) : null);
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) { throw toHttpError(e); }
}

/** Public. What the employee sees: their own claims and leave, the balance, and the lists to choose from. Null when the link is not valid. */
interface LeaveBalanceView { perYear: number; earned: number; opening: number; taken: number; balance: number }
export async function peek(pool: pg.Pool, token: unknown): Promise<(Record<string, unknown> & { balance: LeaveBalanceView }) | null> {
  const h = live(token);
  if (!h) return null;
  const v = (await pool.query('SELECT employee_link_peek($1) AS v', [h])).rows[0]?.v as Record<string, unknown> | null;
  if (!v) return null;
  const p = v.profile as { joinDate: string; annualLeaveDays: number | null; openingLeaveDays: string; openingAsOf: string | null; leaveCycleMonths?: number | null; leaveCycleDays?: number | null };
  const basis: LeaveBasis = { joinDate: p.joinDate, leavingDate: null, annualLeaveDays: p.annualLeaveDays, openingLeaveDays: p.openingLeaveDays, openingAsOf: p.openingAsOf, country: String(v.country) as LeaveBasis['country'],
    leaveCycleMonths: p.leaveCycleMonths ?? null, leaveCycleDays: p.leaveCycleDays ?? null };
  const asOf = String(v.today);
  const bal = leaveBalanceFrom(basis, asOf, v.approvedAnnual as { start: string; end: string }[]);
  const { profile: _p, approvedAnnual: _a, country: _c, ...rest } = v;
  return { ...rest, balance: { ...bal, perYear: p.annualLeaveDays ?? annualLeaveDays(basis.country, p.joinDate, asOf) } };
}

export interface SendClaimInput { note?: unknown; lines?: unknown; receipt?: { fileName?: unknown; type?: unknown; data?: unknown } | null }
const SIGNATURES: Record<string, (b: Buffer) => boolean> = {
  'application/pdf': (b) => b.subarray(0, 5).toString('latin1') === '%PDF-',
  'image/png': (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/webp': (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
};
/** Public. Sends a claim. Returns its id, or null when the link is not valid. */
export async function sendClaim(pool: pg.Pool, token: unknown, x: SendClaimInput): Promise<string | null> {
  const h = live(token);
  if (!h) return null;
  let file: Buffer | null = null, type: string | null = null, name: string | null = null;
  if (x.receipt?.data) {
    type = String(x.receipt.type ?? ''); name = String(x.receipt.fileName ?? 'receipt').slice(0, 200);
    file = Buffer.from(String(x.receipt.data), 'base64');
    if (!file.length) bad('The file is empty.', 'err.attachmentEmpty');
    if (file.length > MAX_RECEIPT) bad('A receipt can be up to 5 MB.', 'err.receiptSize');
    if (!SIGNATURES[type] || !SIGNATURES[type]!(file)) bad('The receipt must be a PDF or a photo (PNG, JPG or WebP).', 'err.receiptType');
  }
  const lines = Array.isArray(x.lines) ? x.lines : [];
  if (!lines.length) bad('Add at least one expense to the claim.', 'err.claimLines');
  const id = await guarded(async () => (await pool.query('SELECT employee_link_send_claim($1,$2,$3::jsonb,$4,$5,$6) AS v',
    [h, String(x.note ?? ''), JSON.stringify(lines), name, type, file])).rows[0]?.v as string | null);
  return id;
}

/** Public. Asks for annual leave. Returns the request id, or null when the link is not valid. */
export async function requestLeave(pool: pg.Pool, token: unknown, x: { startDate?: unknown; endDate?: unknown; reason?: unknown }): Promise<string | null> {
  const h = live(token);
  if (!h) return null;
  for (const k of ['startDate', 'endDate'] as const) if (!DATE.test(String(x[k] ?? ''))) bad('Choose the first and the last day.', 'err.leaveDates');
  return guarded(async () => (await pool.query('SELECT employee_link_request_leave($1,$2::date,$3::date,$4) AS v', [h, String(x.startDate), String(x.endDate), String(x.reason ?? '')])).rows[0]?.v as string | null);
}

/** Public. Takes back a leave request nobody has decided. Null when the link is not valid; false when there is nothing to take back. */
export async function cancelLeave(pool: pg.Pool, token: unknown, id: unknown): Promise<boolean | null> {
  const h = live(token);
  if (!h || !/^[0-9a-f-]{36}$/i.test(String(id))) return h ? false : null;
  return (await pool.query('SELECT employee_link_cancel_leave($1,$2) AS v', [h, String(id)])).rows[0]?.v as boolean | null;
}
