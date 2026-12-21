// Approvals: rules per company (bills, supplier payments, customer credit notes at or above an amount), requests,
// decisions, and carrying out an approved payment. Runs inside withUser(); 0026_approvals_forecast.sql enforces it.
import type { Db } from '../db/session.js';
import { HttpError, listOf } from '../api/errors.js';
import { toMinor, fromMinor } from '../money.js';
import { recordPayment, type PaymentInput } from './documentsService.js';
import { vacationsToDecide } from './hrmService.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
const notFound = (): never => { throw new HttpError(404, 'Not found.', 'err.notFound'); };
const text = (v: unknown, max = 500) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
export const KINDS = ['bill', 'payment', 'credit_note'] as const;
export type Kind = (typeof KINDS)[number];

// ------------------------------------------------------------------ rules
export async function rules(db: Db, companyId: string) {
  const rows = (await db.query(`SELECT kind, threshold::text, active, person_name(updated_by) AS "updatedBy", updated_at AS "updatedAt" FROM approval_rules WHERE company_id = $1`, [companyId])).rows;
  const canEdit = (await db.query('SELECT app_can_approve($1) AS a', [companyId])).rows[0].a as boolean;
  // R4: the people the administrator chose to decide each kind (none = anyone whose title may approve, as before).
  const named = (await db.query(`SELECT kind, user_id AS "userId", name, can_now AS "canNow" FROM approval_named($1) ORDER BY name`, [companyId])).rows;
  const candidates = (await db.query('SELECT user_id AS "userId", name, title FROM approval_candidates($1) ORDER BY name', [companyId])).rows;
  return { canEdit, candidates, rules: KINDS.map((k) => ({ ...(rows.find((r) => r.kind === k) ?? { kind: k, threshold: '0.00', active: false, updatedBy: null, updatedAt: null }), approvers: named.filter((n) => n.kind === k).map(({ userId, name, canNow }) => ({ userId, name, canNow })) })) };
}
export async function saveRule(db: Db, companyId: string, b: { kind?: string; threshold?: string; active?: boolean; approverIds?: unknown }): Promise<void> {
  const kind = KINDS.find((k) => k === b.kind) ?? bad('Choose what needs approval.', 'err.format');
  let threshold: bigint;
  try { threshold = toMinor(String(b.threshold ?? '0').replace(/,/g, '') || '0'); } catch { return bad('Enter the amount from which approval is needed.', 'err.amount'); }
  if (threshold < 0n) bad('Enter the amount from which approval is needed.', 'err.amount');
  await db.query(
    `INSERT INTO approval_rules (company_id, kind, threshold, active) VALUES ($1, $2, $3, $4)
     ON CONFLICT (company_id, kind) DO UPDATE SET threshold = $3, active = $4`, [companyId, kind, fromMinor(threshold), b.active !== false]);
  // The people who decide it: sent as a list = replaces the list (an empty list = back to "anyone who may approve"); not sent = left as it is.
  if (b.approverIds !== undefined) {
    if (!Array.isArray(b.approverIds)) bad('Choose the people who decide this.', 'err.format');
    const ids = [...new Set((b.approverIds as unknown[]).filter((x): x is string => typeof x === 'string' && /^[0-9a-f-]{36}$/i.test(x)))];
    if (ids.length !== (b.approverIds as unknown[]).length) bad('Choose the people who decide this.', 'err.format');
    const ok = (await db.query('SELECT user_id::text AS id FROM approval_candidates($1) WHERE user_id = ANY ($2::uuid[])', [companyId, ids])).rows.map((r) => r.id as string);
    if (ok.length !== ids.length) bad('Only people whose title may approve can be chosen.', 'err.approverNotAllowed');
    await db.query('DELETE FROM approval_rule_approvers WHERE company_id = $1 AND kind = $2 AND NOT (user_id = ANY ($3::uuid[]))', [companyId, kind, ids]);
    for (const id of ids) await db.query('INSERT INTO approval_rule_approvers (company_id, kind, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [companyId, kind, id]);
  }
}
export async function needed(db: Db, companyId: string, kind: string, amount: string): Promise<boolean> {
  if (!KINDS.includes(kind as Kind)) return false;
  return (await db.query('SELECT approval_needed($1, $2, $3::numeric) AS n', [companyId, kind, amount])).rows[0].n;
}

// ------------------------------------------------------------------ requests
export async function requestDocument(db: Db, documentId: string, note?: string): Promise<string> {
  const d = (await db.query('SELECT company_id, type, contact_id FROM documents WHERE id = $1', [documentId])).rows[0] ?? notFound();
  if (!['bill', 'credit_note'].includes(d.type)) bad('Only bills and credit notes are sent for approval.', 'err.format');
  if (!(await db.query(`SELECT 1 FROM document_lines WHERE document_id = $1`, [documentId])).rows[0]) bad('Add at least one line.', 'err.noLines');
  if ((await db.query(`SELECT 1 FROM approval_requests WHERE document_id = $1 AND status IN ('pending', 'approved')`, [documentId])).rows[0]) bad('This is already waiting for approval.', 'err.waitingApproval');
  // What would stop it being issued once approved is caught now, so nobody approves something that cannot be issued.
  if ((await db.query(`SELECT 1 FROM document_lines l JOIN accounts a ON a.id = l.account_id WHERE l.document_id = $1 AND a.cost_centre_required AND l.cost_centre_id IS NULL`, [documentId])).rows[0]) {
    bad('A cost centre is required for one of the accounts used.', 'err.costCentreRequired');
  }
  if ((await db.query(`SELECT 1 FROM documents d JOIN periods p ON p.company_id = d.company_id AND d.issue_date BETWEEN p.start_date AND p.end_date WHERE d.id = $1 AND p.locked_at IS NOT NULL`, [documentId])).rows[0]) {
    bad('This period is locked.', 'err.periodLocked');
  }
  return (await db.query(
    `INSERT INTO approval_requests (company_id, kind, document_id, contact_id, amount, note, requested_by) VALUES ($1, $2, $3, $4, 1, $5, app_user_id()) RETURNING id`,
    [d.company_id, d.type, documentId, d.contact_id, text(note)])).rows[0].id;
}
/** A supplier payment to be approved before it is made: what will be recorded is kept with the request. */
export async function requestPayment(db: Db, companyId: string, p: PaymentInput & { note?: string }): Promise<string> {
  if (!p.contactId) bad('Choose the supplier.', 'err.contact');
  if (!p.accountId) bad('Choose the bank or cash account.', 'err.bankAccount');
  let amount: bigint;
  try { amount = toMinor(String(p.amount ?? '').replace(/,/g, '')); } catch { return bad('Enter the amount.', 'err.amount'); }
  if (amount <= 0n) bad('Enter the amount.', 'err.amount');
  const payment = { direction: 'made', contactId: p.contactId, date: p.date, amount: fromMinor(amount), accountId: p.accountId, method: p.method, reference: p.reference,
    // The bank's fee (0163) is part of what was approved: kept so it is booked when the payment is made.
    ...(String(p.bankCharge ?? '').trim() !== '' ? { bankCharge: p.bankCharge, bankChargeAccountId: p.bankChargeAccountId, bankChargeCostCentreId: p.bankChargeCostCentreId } : {}),
    allocations: listOf<{ amount?: string }>(p.allocations, 'allocations').filter((a) => a.amount && String(a.amount).trim() !== '' && String(a.amount).trim() !== '0') };
  return (await db.query(
    `INSERT INTO approval_requests (company_id, kind, payment, contact_id, amount, note, requested_by) VALUES ($1, 'payment', $2, $3, $4, $5, app_user_id()) RETURNING id`,
    [companyId, JSON.stringify(payment), p.contactId, fromMinor(amount), text(p.note)])).rows[0].id;
}
async function request(db: Db, id: string) {
  return (await db.query('SELECT * FROM approval_requests WHERE id = $1', [id])).rows[0] ?? notFound();
}
export async function decide(db: Db, id: string, decision: string, reason?: string): Promise<void> {
  if (decision !== 'approved' && decision !== 'rejected') bad('Approve or reject.', 'err.format');
  const r = await request(db, id);
  if (r.status !== 'pending') bad('This is no longer waiting for approval.', 'err.approvalClosed');
  if (decision === 'rejected' && !text(reason)) bad('Give a reason for rejecting.', 'err.rejectReason');
  // With an approval hierarchy the person above the requester decides; without one, whoever may approve (and is chosen) does, as before.
  const can = (await db.query('SELECT approval_governed($1, $3) AS g, app_may_decide_for($1, $2, $3) AS m, app_can_approve($1) AS a, app_may_decide($1, $2) AS d', [r.company_id, r.kind, r.requested_by])).rows[0];
  if (can.g) {
    if (!can.m) throw new HttpError(403, 'Only the person above the one who sent this decides it.', 'err.notYourApproval');
  } else {
    if (!can.a) throw new HttpError(403, 'Your role does not allow approving.', 'err.roleNoApprove');
    if (!can.d) throw new HttpError(403, 'You are not one of the people chosen to decide this kind of approval.', 'err.notChosenApprover');
  }
  await db.query('UPDATE approval_requests SET status = $2, reason = $3 WHERE id = $1', [id, decision, text(reason)]);
}
export async function withdraw(db: Db, id: string): Promise<void> {
  const r = await request(db, id);
  if (!['pending', 'approved'].includes(r.status)) bad('This is no longer open.', 'err.approvalClosed');
  const u = await db.query(`UPDATE approval_requests SET status = 'withdrawn' WHERE id = $1`, [id]);
  if (!u.rowCount) throw new HttpError(403, 'Only the person who sent it, or an approver, withdraws it.', 'err.forbidden');
}
/** Records an approved supplier payment exactly as it was approved (the date can be today's). */
export async function payApproved(db: Db, id: string, date?: string): Promise<string> {
  const r = await request(db, id);
  if (r.kind !== 'payment') bad('Only payments are recorded from here.', 'err.format');
  if (r.status !== 'approved') bad('This payment is not approved.', 'err.approvalNotApproved');
  const p = r.payment as PaymentInput;
  return recordPayment(db, r.company_id, { ...p, date: date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : p.date, approvalRequestId: id });
}

// ------------------------------------------------------------------ lists
const COLS = `r.id, r.kind, r.status, r.amount::text, r.note, r.reason, r.document_id AS "documentId", d.number AS "docNumber", d.type AS "docType", d.issue_date::text AS "docDate",
  r.payment, r.payment_id AS "paymentId", p.number AS "paymentNumber", c.name AS contact, c.name_ar AS "contactAr",
  person_name(r.requested_by) AS "requestedBy", r.requested_at AS "requestedAt", person_name(r.decided_by) AS "decidedBy", r.decided_at AS "decidedAt", r.done_at AS "doneAt",
  r.requested_by = app_user_id() AS mine, (r.requested_by <> app_user_id() AND app_may_decide_for(r.company_id, r.kind, r.requested_by)) AS "canDecide",
  r.auto_approved AS auto, (SELECT m.name FROM approval_manager(r.company_id, r.requested_by) m LIMIT 1) AS "sentTo"`;
const FROM = `FROM approval_requests r JOIN contacts c ON c.id = r.contact_id LEFT JOIN documents d ON d.id = r.document_id LEFT JOIN payments p ON p.id = r.payment_id`;
export async function list(db: Db, companyId: string, status?: string) {
  const open = status === 'open';
  return (await db.query(`SELECT ${COLS} ${FROM} WHERE r.company_id = $1 AND ($2::text IS NULL OR ($3 AND r.status IN ('pending', 'approved')) OR r.status = $2)
    ORDER BY CASE r.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, r.requested_at DESC LIMIT 300`, [companyId, status ?? null, open])).rows;
}
export async function forDocument(db: Db, documentId: string) {
  return (await db.query(`SELECT ${COLS} ${FROM} WHERE r.document_id = $1 ORDER BY r.requested_at DESC LIMIT 1`, [documentId])).rows[0] ?? null;
}
/** What waits for this person: requests they can decide, and employee claims (their own approval flow). */
export async function waiting(db: Db, companyId: string) {
  const canApprove = (await db.query('SELECT app_can_approve($1) AS a', [companyId])).rows[0].a as boolean;
  const requests = (await db.query(`SELECT count(*)::int AS n FROM approval_requests WHERE company_id = $1 AND status = 'pending' AND requested_by <> app_user_id() AND app_may_decide_for(company_id, kind, requested_by)`, [companyId])).rows[0].n;
  const claims = (await db.query(`SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND type = 'claim' AND status = 'submitted' AND submitted_by IS DISTINCT FROM app_user_id()`, [companyId])).rows[0].n;
  const approved = (await db.query(`SELECT count(*)::int AS n FROM approval_requests WHERE company_id = $1 AND status = 'approved'`, [companyId])).rows[0].n;
  const corrections = (await db.query(`SELECT count(*)::int AS n FROM hr_attendance_corrections WHERE company_id = $1 AND status = 'requested' AND created_by <> app_user_id()`, [companyId])).rows[0].n;
  const vacations = await vacationsToDecide(db, companyId);
  return { canApprove: canApprove || requests > 0, toDecide: requests + vacations, vacations, claims, approvedToAction: approved, corrections: canApprove ? corrections : 0 };
}

// ------------------------------------------------------------------ the approval hierarchy
/** Where the signed-in person's own requests go: to the person above them, or nowhere (approved at once) at the top of the line.
 *  Says nothing about anyone else, so the line itself stays the Administrator's. */
export async function route(db: Db, companyId: string) {
  const x = (await db.query(
    `SELECT approval_hierarchy_on($1) AS "on", approval_governed($1, app_user_id()) AS placed, approval_is_top($1, app_user_id()) AS top,
            approval_is_client_member($1, app_user_id()) AS "isClient", (SELECT m.name FROM approval_manager($1, app_user_id()) m LIMIT 1) AS "managerName"`, [companyId])).rows[0];
  return { hierarchy: x.on as boolean, placed: x.placed as boolean, top: x.top as boolean, managerName: (x.managerName ?? null) as string | null,
           // a person of the company the line does not include yet cannot send anything for approval
           blocked: Boolean(x.on && x.isClient && !x.placed) };
}
/** Administrator: the people of a company with a client title, and who each reports to. */
export async function hierarchy(db: Db, companyId: string) {
  const rows = (await db.query(
    `SELECT user_id AS "userId", name, email, title, can_approve AS "canApprove", placed, reports_to AS "reportsTo" FROM admin_approval_hierarchy($1)`, [companyId])).rows;
  return { on: rows.some((r) => r.placed), people: rows };
}
export async function saveHierarchy(db: Db, companyId: string, rows: unknown): Promise<void> {
  if (!Array.isArray(rows)) bad('Choose who reports to whom.', 'err.format');
  const clean = (rows as { userId?: unknown; reportsTo?: unknown }[]).map((r) => ({
    userId: typeof r?.userId === 'string' && /^[0-9a-f-]{36}$/i.test(r.userId) ? r.userId : bad('Choose who reports to whom.', 'err.format'),
    reportsTo: r?.reportsTo == null || r.reportsTo === '' ? null : typeof r.reportsTo === 'string' && /^[0-9a-f-]{36}$/i.test(r.reportsTo) ? r.reportsTo : bad('Choose who reports to whom.', 'err.format') }));
  try { await db.query('SELECT admin_save_approval_hierarchy($1, $2::jsonb)', [companyId, JSON.stringify(clean)]); }
  catch (e) {
    const m = (e as { message?: string }).message ?? '';
    const known: Record<string, string> = { 'Each person is placed once.': 'err.hierarchyDuplicate', 'Only users of this company can be placed in the line.': 'err.hierarchyMember',
      'Nobody reports to themselves.': 'err.hierarchySelf', 'Whoever someone reports to must be in the line too.': 'err.hierarchyBossMissing',
      'Somebody must be at the top of the line.': 'err.hierarchyNoTop', 'The line loops: someone would be above themselves.': 'err.hierarchyLoop' };
    if (known[m]) throw new HttpError(400, m, known[m]);
    throw e;
  }
}
