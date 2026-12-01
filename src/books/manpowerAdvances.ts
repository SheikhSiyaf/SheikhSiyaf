// Manpower rental, step M4 (db/migrations/0101): advance salary. Request, approval by someone with the approval right (never the person who asked),
// payment by bank or cash, recovery by the HRM payroll run and at the final settlement. Separate from, and beside, the employee loans.
//   payment:  Dr 1155 Employee salary advances / Cr the bank or cash account
//   recovery: Dr 2210 Salaries payable (the net pay is lower) / Cr 1155, written by the payroll posting
import { randomUUID } from 'node:crypto';
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { postEntry } from '../ledger/ledger.js';
import { fromMinor, toMinor, type Minor } from '../money.js';
import * as R from '../manpower/rules.js';
import { rules } from './manpowerService.js';
import { nextNumber } from './documentsService.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
const notFound = (): never => { throw new HttpError(404, 'Not found.', 'err.notFound'); };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const today = () => new Date().toISOString().slice(0, 10);
const monthOf = (d: string) => `${d.slice(0, 7)}-01`;
const amountOf = (v: unknown): Minor => {
  const s = String(v ?? '').replace(/,/g, '').trim();
  try { const m = toMinor(s); if (m > 0n) return m; } catch { /* below */ }
  return bad('Enter the amount as an amount above 0.', 'err.mpAmount');
};
const uid = async (db: Db) => (await db.query('SELECT app_user_id() AS id')).rows[0].id as string;

async function wageOf(db: Db, contactId: string): Promise<Minor> {
  const p = (await db.query(`SELECT basic::text, housing::text, transport::text, other_allowance::text AS other FROM employee_profiles WHERE contact_id = $1`, [contactId])).rows[0];
  if (!p) bad('The worker must be an employee in HRM first.', 'err.mpWorker');
  return toMinor(p.basic) + toMinor(p.housing) + toMinor(p.transport) + toMinor(p.other);
}
/** What is still owed on an advance: paid, less what payroll and the final settlement took back. */
export async function balanceOf(db: Db, advanceId: string): Promise<Minor> {
  const r = (await db.query(`SELECT a.amount::text AS amount, a.status, coalesce((SELECT sum(x.amount) FROM manpower_advance_recoveries x WHERE x.advance_id = a.id), 0)::text AS got FROM manpower_advances a WHERE a.id = $1`, [advanceId])).rows[0] ?? notFound();
  return ['paid', 'cleared'].includes(r.status) ? toMinor(r.amount) - toMinor(r.got) : 0n;
}
/** All that a worker still owes on paid advances. */
export async function openBalance(db: Db, contactId: string): Promise<Minor> {
  const r = (await db.query(`SELECT coalesce(sum(a.amount), 0)::text AS paid FROM manpower_advances a WHERE a.contact_id = $1 AND a.status = 'paid'`, [contactId])).rows[0];
  const got = (await db.query(`SELECT coalesce(sum(x.amount), 0)::text AS got FROM manpower_advance_recoveries x JOIN manpower_advances a ON a.id = x.advance_id WHERE a.contact_id = $1 AND a.status = 'paid'`, [contactId])).rows[0];
  return toMinor(r.paid) - toMinor(got.got);
}
/** Advances waiting for a decision or for payment also count as owed for the "one at a time" rule. */
async function pendingAmount(db: Db, contactId: string): Promise<Minor> {
  return toMinor((await db.query(`SELECT coalesce(sum(amount), 0)::text AS v FROM manpower_advances WHERE contact_id = $1 AND status IN ('requested', 'approved')`, [contactId])).rows[0].v);
}

// ------------------------------------------------------------------ the list and the ledger
interface Plan { kind: 'fixed' | 'percent'; value: string }
const planOf = (p: Plan): R.RecoveryPlan => (p.kind === 'fixed' ? { kind: 'fixed', value: toMinor(p.value) } : { kind: 'percent', value: Number(p.value) });
/** The months still to come, as the plan and the monthly cap would take them (on the worker's wage as a guide for the net pay). */
function schedule(balance: Minor, plan: Plan, wage: Minor, capPct: number, from: string): { month: string; amount: string }[] {
  const out: { month: string; amount: string }[] = [];
  let bal = balance, mo = from.slice(0, 7);
  for (let n = 0; bal > 0n && n < 60; n++) {
    const take = R.recoveryFor(bal, wage, planOf(plan), capPct);
    if (take <= 0n) break;
    out.push({ month: mo, amount: fromMinor(take) }); bal -= take;
    const y = +mo.slice(0, 4), m = +mo.slice(5); mo = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  }
  return out;
}
export async function list(db: Db, companyId: string) {
  const rs = await rules(db, companyId);
  const rows = (await db.query(`SELECT a.id, a.number, a.contact_id AS "workerId", w.name AS worker, to_char(a.requested_on, 'YYYY-MM-DD') AS "requestedOn", a.amount::text AS amount, a.reason, a.status, person_name(a.decided_by) AS "approvedBy",
      to_char(a.paid_on, 'YYYY-MM-DD') AS "paidOn", a.plan_kind AS "planKind", a.plan_value::text AS "planValue", a.override_reason AS "overrideReason", a.consent_name AS "consentName", to_char(a.consent_on, 'YYYY-MM-DD') AS "consentOn",
      a.rejection_reason AS "rejectionReason", (f.advance_id IS NOT NULL) AS "hasFile", f.file_name AS "fileName",
      coalesce((SELECT sum(x.amount) FROM manpower_advance_recoveries x WHERE x.advance_id = a.id), 0)::text AS recovered,
      p.basic + p.housing + p.transport + p.other_allowance AS wage
    FROM manpower_advances a JOIN contacts w ON w.id = a.contact_id JOIN employee_profiles p ON p.contact_id = a.contact_id LEFT JOIN manpower_advance_files f ON f.advance_id = a.id
    WHERE a.company_id = $1 ORDER BY a.requested_on DESC, a.number DESC`, [companyId])).rows;
  return rows.map((r) => {
    const wage = toMinor(String(r.wage)), recovered = toMinor(r.recovered), paid = ['paid', 'cleared'].includes(r.status), balance = paid ? toMinor(r.amount) - recovered : 0n;
    const plan: Plan = { kind: r.planKind, value: r.planValue };
    return { id: r.id, number: r.number, workerId: r.workerId, worker: r.worker, requestedOn: r.requestedOn, amount: r.amount, reason: r.reason, status: r.status, approvedBy: r.approvedBy, paidOn: r.paidOn, method: null,
      plan: { kind: r.planKind, value: r.planValue }, recovered: fromMinor(recovered), balance: fromMinor(balance), wage: fromMinor(wage), maxAllowed: fromMinor(R.maxAdvance(wage, rs.advanceMaxPct)),
      consent: { name: r.consentName, on: r.consentOn }, overrideReason: r.overrideReason, rejectionReason: r.rejectionReason, hasFile: r.hasFile, fileName: r.fileName,
      schedule: r.status === 'paid' ? schedule(balance, plan, wage, rs.advanceRecoveryCapPct, today()) : [] };
  });
}
/** The balance owed by each worker: advanced, recovered, still owed. */
export async function ledger(db: Db, companyId: string) {
  return (await db.query(`SELECT w.id AS "workerId", w.name AS worker, coalesce(sum(a.amount) FILTER (WHERE a.status IN ('paid', 'cleared')), 0)::text AS advanced,
      coalesce(sum(x.got), 0)::text AS recovered, (coalesce(sum(a.amount) FILTER (WHERE a.status IN ('paid', 'cleared')), 0) - coalesce(sum(x.got), 0))::text AS balance
    FROM manpower_advances a JOIN contacts w ON w.id = a.contact_id
    LEFT JOIN LATERAL (SELECT sum(r.amount) AS got FROM manpower_advance_recoveries r WHERE r.advance_id = a.id) x ON true
    WHERE a.company_id = $1 AND a.status IN ('paid', 'cleared') GROUP BY w.id, w.name ORDER BY w.name`, [companyId])).rows;
}

// ------------------------------------------------------------------ the steps
export interface RequestInput { workerId?: string; amount?: string; reason?: string; planKind?: string; planValue?: string; consentName?: string; consentOn?: string; overrideReason?: string }
export async function request(db: Db, companyId: string, x: RequestInput): Promise<string> {
  if (!x.workerId) bad('Choose the worker.', 'err.mpWorker');
  const wage = await wageOf(db, x.workerId!), amount = amountOf(x.amount), rs = await rules(db, companyId);
  const kind = x.planKind === 'percent' ? 'percent' : 'fixed';
  const value = kind === 'percent' ? Number(x.planValue) : amountOf(x.planValue || x.amount);
  if (kind === 'percent' && !(Number(x.planValue) > 0 && Number(x.planValue) <= 100)) bad('The recovery is a percentage from 1 to 100.', 'err.mpNumber');
  if (kind === 'fixed' && (value as Minor) > amount) bad('The monthly recovery cannot be more than the advance.', 'err.mpInstalment');
  const consentName = String(x.consentName ?? '').trim();
  if (!consentName) bad('Enter the name of the worker who signed the request.', 'err.mpConsent');
  const consentOn = DATE.test(String(x.consentOn ?? '')) ? String(x.consentOn) : today();
  const open = (await openBalance(db, x.workerId!)) + (await pendingAmount(db, x.workerId!));
  const ok = R.advanceAllowed({ amount, wage, openBalance: open, maxPct: rs.advanceMaxPct, overrideReason: x.overrideReason });
  if (!ok.ok) bad(ok.why === 'above_max' ? `An advance cannot be more than ${rs.advanceMaxPct}% of the monthly wage (${fromMinor(R.maxAdvance(wage, rs.advanceMaxPct))}).`
    : 'This worker still owes an earlier advance. Give a reason to allow another.', ok.why === 'above_max' ? 'err.mpAdvMax' : 'err.mpAdvOpen');
  const number = await nextNumber(db, companyId, 'mp_advance', 'ADV-');
  return (await db.query(`INSERT INTO manpower_advances (company_id, contact_id, number, requested_on, amount, reason, plan_kind, plan_value, override_reason, consent_name, consent_on, requested_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, app_user_id()) RETURNING id`, [companyId, x.workerId, number, today(), fromMinor(amount), String(x.reason ?? '').slice(0, 300) || null, kind,
    kind === 'percent' ? String(value) : fromMinor(value as Minor), String(x.overrideReason ?? '').trim() || null, consentName, consentOn])).rows[0].id;
}
/** The signed request: a PDF, PNG or JPEG up to 2 MB, judged by its first bytes. */
export async function attachFile(db: Db, id: string, f: { fileName?: string; data?: string }) {
  const a = (await db.query('SELECT company_id, status FROM manpower_advances WHERE id = $1', [id])).rows[0] ?? notFound();
  if (['rejected', 'cancelled'].includes(a.status)) bad('This advance is closed.', 'err.invalid');
  const bytes = Buffer.from(String(f.data ?? ''), 'base64');
  const pdf = bytes.subarray(0, 5).toString('latin1') === '%PDF-', png = bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), jpg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (!bytes.length || bytes.length > 2_000_000 || !(pdf || png || jpg)) bad('The signed request must be a PDF, PNG or JPEG file under 2 MB.', 'err.mpFile');
  await db.query(`INSERT INTO manpower_advance_files (advance_id, company_id, file_name, content_type, bytes, uploaded_by) VALUES ($1,$2,$3,$4,$5, app_user_id())
    ON CONFLICT (advance_id) DO UPDATE SET file_name = EXCLUDED.file_name, content_type = EXCLUDED.content_type, bytes = EXCLUDED.bytes, uploaded_by = EXCLUDED.uploaded_by, uploaded_at = now()`,
    [id, a.company_id, String(f.fileName ?? 'signed-request').replace(/[^\w.\- ]/g, '_').slice(0, 80), pdf ? 'application/pdf' : png ? 'image/png' : 'image/jpeg', bytes]);
}
export async function getFile(db: Db, id: string) {
  return (await db.query('SELECT file_name AS "fileName", content_type AS "contentType", bytes FROM manpower_advance_files WHERE advance_id = $1', [id])).rows[0] ?? notFound();
}
async function decide(db: Db, id: string, to: 'approved' | 'rejected', reason?: string) {
  const a = (await db.query('SELECT status, requested_by FROM manpower_advances WHERE id = $1 FOR UPDATE', [id])).rows[0] ?? notFound();
  if (a.status !== 'requested') bad('This advance has already been decided.', 'err.invalid');
  if (a.requested_by === await uid(db)) bad('You cannot decide your own request: someone else with the approval right does.', 'err.mpSelfApprove');
  if (to === 'rejected' && !String(reason ?? '').trim()) bad('Say why the request is rejected.', 'err.mpRejectReason');
  await db.query(`UPDATE manpower_advances SET status = $2, decided_by = app_user_id(), decided_at = now(), rejection_reason = $3 WHERE id = $1`, [id, to, to === 'rejected' ? String(reason).trim().slice(0, 300) : null]);
}
export const approve = (db: Db, id: string) => decide(db, id, 'approved');
export const reject = (db: Db, id: string, reason?: string) => decide(db, id, 'rejected', reason);
export async function cancel(db: Db, id: string) {
  const r = await db.query(`UPDATE manpower_advances SET status = 'cancelled' WHERE id = $1 AND status IN ('requested', 'approved') RETURNING id`, [id]);
  if (!r.rows[0]) bad('Only an advance that is not yet paid can be cancelled.', 'err.invalid');
}
/** Pays an approved advance: Dr 1155 Employee salary advances, Cr the bank or cash account. The signed request must be attached first. */
export async function pay(db: Db, id: string, x: { method?: string; bankAccountId?: string; date?: string } = {}): Promise<string> {
  const a = (await db.query(`SELECT a.*, w.name AS worker, a.amount::text AS amount_t FROM manpower_advances a JOIN contacts w ON w.id = a.contact_id WHERE a.id = $1 FOR UPDATE OF a`, [id])).rows[0] ?? notFound();
  if (a.status !== 'approved') bad('Approve the advance first.', 'err.invalid');
  if (!(await db.query('SELECT 1 FROM manpower_advance_files WHERE advance_id = $1', [id])).rows[0]) bad('Attach the signed request before paying.', 'err.mpNoFile');
  const date = DATE.test(String(x.date ?? '')) ? String(x.date) : today();
  const code = x.method === 'cash' ? '1010' : '1000';
  const bank = x.bankAccountId
    ? (await db.query('SELECT id FROM accounts WHERE id = $1 AND company_id = $2 AND is_bank', [x.bankAccountId, a.company_id])).rows[0]?.id
    : (await db.query('SELECT id FROM accounts WHERE company_id = $1 AND code = $2 AND is_bank', [a.company_id, code])).rows[0]?.id
      ?? (await db.query('SELECT id FROM accounts WHERE company_id = $1 AND is_bank ORDER BY code LIMIT 1', [a.company_id])).rows[0]?.id;
  if (!bank) bad('Choose the bank or cash account the money is paid from.', 'err.bankAccount');
  const advances = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '1155'`, [a.company_id])).rows[0]?.id ?? bad("This client's chart of accounts has no account 1155.", 'err.chart');
  const entry = await postEntry(db, { companyId: a.company_id, entryDate: date, memo: `${a.number} · ${a.worker}`, sourceType: 'manpower_advance', sourceId: id,
    lines: [{ accountId: advances, debit: a.amount_t }, { accountId: bank, credit: a.amount_t }] });
  await db.query(`UPDATE manpower_advances SET status = 'paid', paid_on = $2, paid_from = $3, payment_entry_id = $4 WHERE id = $1`, [id, date, bank, entry]);
  return entry;
}

// ------------------------------------------------------------------ payroll and the final settlement
/** What the payroll takes back this month, oldest advance first: each by its plan, never more than its balance, and in all never more than the monthly cap of the net pay. */
export async function dueForPayroll(db: Db, contactId: string, periodEnd: string, netBefore: Minor, capPct: number): Promise<{ total: Minor; parts: { id: string; amount: Minor }[] }> {
  const parts: { id: string; amount: Minor }[] = [];
  if (netBefore <= 0n) return { total: 0n, parts };
  let room = R.recoveryFor(netBefore, netBefore, { kind: 'percent', value: capPct }, 100), total = 0n;      // the cap, in money
  for (const a of (await db.query(`SELECT id, amount::text, plan_kind, plan_value::text FROM manpower_advances WHERE contact_id = $1 AND status = 'paid' AND paid_on <= $2::date ORDER BY paid_on, number`, [contactId, periodEnd])).rows) {
    const bal = await balanceOf(db, a.id);
    if (bal <= 0n || room <= 0n) continue;
    const take = R.recoveryFor(bal, netBefore, planOf({ kind: a.plan_kind, value: a.plan_value }), 100);
    const part = take < room ? take : room;
    if (part > 0n) { parts.push({ id: a.id, amount: part }); total += part; room -= part; }
  }
  return { total, parts };
}
/** After a payroll is posted: write down what each advance gave back, and close the ones that are clear. */
export async function recordRecoveries(db: Db, runId: string, companyId: string, periodEnd: string) {
  for (const l of (await db.query(`SELECT contact_id, net::text AS net, advance::text AS advance FROM payroll_lines WHERE run_id = $1 AND advance > 0`, [runId])).rows) {
    const rs = await rules(db, companyId);
    const due = await dueForPayroll(db, l.contact_id, periodEnd, toMinor(l.net) + toMinor(l.advance), rs.advanceRecoveryCapPct);
    if (due.total !== toMinor(l.advance)) bad('The advance recovery changed while the payroll was being posted. Prepare the payroll again.', 'err.mpAdvChanged');
    for (const p of due.parts) {
      await db.query(`INSERT INTO manpower_advance_recoveries (company_id, advance_id, run_id, month, amount) VALUES ($1,$2,$3,$4::date,$5)`, [companyId, p.id, runId, monthOf(periodEnd), fromMinor(p.amount)]);
      if ((await balanceOf(db, p.id)) === 0n) await db.query(`UPDATE manpower_advances SET status = 'cleared' WHERE id = $1`, [p.id]);
    }
  }
}
/** At the final settlement: the balance still owed, what the settlement can take (never more than is due), and whether that passes the deduction warning. */
export async function forSettlement(db: Db, companyId: string, contactId: string, available: Minor) {
  const rs = await rules(db, companyId), owed = await openBalance(db, contactId);
  const take = owed > 0n ? (owed < available ? owed : available > 0n ? available : 0n) : 0n;
  const chk = R.deductionCheck(take, available > 0n ? available : 0n, rs.deductionWarnPct);
  return { owed, take, left: owed - take, pct: chk.pct, warn: take > 0n && chk.warn, limit: rs.deductionWarnPct };
}
export async function recordSettlement(db: Db, companyId: string, contactId: string, settlementId: string, date: string, amount: Minor) {
  let left = amount;
  for (const a of (await db.query(`SELECT id FROM manpower_advances WHERE contact_id = $1 AND status = 'paid' ORDER BY paid_on, number`, [contactId])).rows) {
    const bal = await balanceOf(db, a.id);
    if (bal <= 0n || left <= 0n) continue;
    const part = bal < left ? bal : left;
    await db.query(`INSERT INTO manpower_advance_recoveries (company_id, advance_id, settlement_id, month, amount) VALUES ($1,$2,$3,$4::date,$5)`, [companyId, a.id, settlementId, monthOf(date), fromMinor(part)]);
    if ((await balanceOf(db, a.id)) === 0n) await db.query(`UPDATE manpower_advances SET status = 'cleared' WHERE id = $1`, [a.id]);
    left -= part;
  }
}
/** The balance a payslip shows: what the worker still owes after this payroll. */
export async function balanceAfter(db: Db, contactId: string, runStatus: string, thisAdvance: Minor): Promise<Minor> {
  return (await openBalance(db, contactId)) - (runStatus === 'draft' ? thisAdvance : 0n);
}
void randomUUID;
