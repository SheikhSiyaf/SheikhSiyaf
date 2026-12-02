// Manpower rental, step M2 (db/migrations/0099): monthly timesheets with a row for each day, the approval steps, the customer's no-login approval
// link, and the trail of every step. The shapes returned here are the same as those the browser demo uses, so one set of screens serves both.
// Nothing here posts anything: the payroll and invoice outputs come in step M3.
import { createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import * as R from '../manpower/rules.js';
import { rules } from './manpowerService.js';
import * as O from './manpowerOutputs.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
const notFound = (): never => { throw new HttpError(404, 'Not found.', 'err.notFound'); };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const month = (v: unknown): string => (MONTH.test(String(v ?? '')) ? String(v) : bad('Choose the month.', 'err.date'));
const date = (v: unknown, what = 'date'): string => (DATE.test(String(v ?? '')) ? String(v) : bad(`Enter the ${what}.`, 'err.date'));
const h100 = (v: unknown): number => Math.round(Number(v) * 100);
const sha = (s: string) => createHash('sha256').update(s).digest('base64url');
export const LINK_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const monthEndOf = (m: string) => R.monthEnd(`${m}-01`);
const actor = async (db: Db) => (await db.query(`SELECT app_user_id() AS id, coalesce((SELECT full_name FROM users WHERE id = app_user_id()), 'System') AS name`)).rows[0] as { id: string | null; name: string };
async function event(db: Db, companyId: string, tsId: string, action: string, note?: string | null) {
  const a = await actor(db);
  await db.query('INSERT INTO manpower_timesheet_events (company_id, timesheet_id, actor_id, actor_name, action, note) VALUES ($1,$2,$3,$4,$5,$6)', [companyId, tsId, a.id, a.name, action, note?.slice(0, 500) || null]);
}

interface Row { id: string; company_id: string; assignment_id: string; month: string; status: string; contract_id: string; worker_id: string; role: string; start_date: string; end_date: string | null;
  worker: string; customer: string; contract: string; cut_off: number }
const SELECT = `SELECT t.id, t.company_id, t.assignment_id, to_char(t.month, 'YYYY-MM') AS month, t.status, a.contract_id, a.worker_id, a.role, a.start_date::text AS start_date, a.end_date::text AS end_date,
  w.name AS worker, cu.name AS customer, k.number AS contract, k.cut_off_day AS cut_off
  FROM manpower_timesheets t JOIN manpower_assignments a ON a.id = t.assignment_id JOIN manpower_contracts k ON k.id = a.contract_id JOIN contacts cu ON cu.id = k.customer_id JOIN contacts w ON w.id = a.worker_id`;
async function daysOf(db: Db, ids: string[]): Promise<Map<string, (R.DayRow & { reason: string | null })[]>> {
  const m = new Map<string, (R.DayRow & { reason: string | null })[]>();
  if (!ids.length) return m;
  for (const r of (await db.query(`SELECT timesheet_id AS id, to_char(work_date, 'YYYY-MM-DD') AS date, day_type AS type, hours::text AS hours, reason FROM manpower_timesheet_days WHERE timesheet_id = ANY($1) ORDER BY work_date`, [ids])).rows)
    (m.get(r.id) ?? m.set(r.id, []).get(r.id)!).push({ date: r.date, type: r.type, hours: h100(r.hours), reason: r.reason });
  return m;
}
function summary(t: Row, rows: (R.DayRow & { reason: string | null })[], r: R.Rules) {
  const b = R.sumBuckets(R.perDayBuckets(rows, r).map((d) => d.b)), cl = R.classify(rows, r);
  const reasoned = new Set(rows.filter((x) => x.reason).map((x) => x.date));
  const open = cl.warnings.filter((w) => !(reasoned.has(w.date) || rows.some((x) => x.reason && R.weekStart(x.date) === w.date)));
  return { id: t.id, month: t.month, contractId: t.contract_id, workerId: t.worker_id, worker: t.worker, customer: t.customer, contract: t.contract, role: t.role, status: t.status, regular: b.regular, overtime: b.overtime, restDay: b.restDay,
    holiday: b.holiday, absent: b.absent + b.unpaidLeave, sick: b.sick, warnings: open.length, cutOff: t.cut_off, _warnings: cl.warnings, _open: open };
}
const strip = <T extends { _warnings?: unknown; _open?: unknown }>(x: T) => { const { _warnings, _open, ...rest } = x; void _warnings; void _open; return rest; };

// ------------------------------------------------------------------ the month's timesheets
/** Makes a draft timesheet for every assignment that runs in the month and has none yet. */
export async function createMonth(db: Db, companyId: string, m: string): Promise<number> {
  month(m);
  const mFirst = `${m}-01`, mEnd = monthEndOf(m);
  const r = await db.query(`INSERT INTO manpower_timesheets (company_id, assignment_id, month, created_by)
    SELECT a.company_id, a.id, $2::date, app_user_id() FROM manpower_assignments a JOIN manpower_contracts k ON k.id = a.contract_id
    WHERE a.company_id = $1 AND a.status IN ('planned', 'active', 'ended') AND a.start_date <= $3::date AND coalesce(a.end_date, 'infinity'::date) >= $2::date AND k.status IN ('active', 'ended')
    ON CONFLICT (assignment_id, month) DO NOTHING RETURNING id, company_id`, [companyId, mFirst, mEnd]);
  for (const x of r.rows) await event(db, x.company_id, x.id, 'created');
  return r.rowCount ?? 0;
}
export async function list(db: Db, companyId: string, m: string) {
  const rs = await rules(db, companyId);
  const rows = (await db.query(`${SELECT} WHERE t.company_id = $1 AND t.month = $2::date ORDER BY k.number, w.name`, [companyId, `${month(m)}-01`])).rows as Row[];
  const days = await daysOf(db, rows.map((x) => x.id));
  return rows.map((t) => strip(summary(t, days.get(t.id) ?? [], rs)));
}
export async function grid(db: Db, companyId: string, m: string) {
  const rs = await rules(db, companyId), mo = month(m);
  const rows = (await db.query(`${SELECT} WHERE t.company_id = $1 AND t.month = $2::date ORDER BY k.number, w.name`, [companyId, `${mo}-01`])).rows as Row[];
  const days = await daysOf(db, rows.map((x) => x.id));
  const dates: string[] = [];
  for (let d = `${mo}-01`; d <= monthEndOf(mo); d = R.addDays(d, 1)) dates.push(d);
  return { month: mo, days: dates, rows: rows.map((t) => ({ ...strip(summary(t, days.get(t.id) ?? [], rs)), cells: Object.fromEntries((days.get(t.id) ?? []).map((x) => [x.date, { type: x.type, hours: x.hours }])) })) };
}
export async function get(db: Db, id: string) {
  const t = (await db.query(`${SELECT} WHERE t.id = $1`, [id])).rows[0] as Row | undefined ?? notFound();
  const rs = await rules(db, t.company_id);
  const rows = (await daysOf(db, [id])).get(id) ?? [];
  const s = summary(t, rows, rs);
  const events = (await db.query(`SELECT to_char(at, 'YYYY-MM-DD HH24:MI') AS at, actor_name AS by, action, note FROM manpower_timesheet_events WHERE timesheet_id = $1 ORDER BY seq`, [id])).rows
    .map((e) => ({ ...e, text: e.note ? `${e.action}: ${e.note}` : e.action }));
  const last = (await db.query(`SELECT decision, signer_name AS by, to_char(decided_at, 'YYYY-MM-DD') AS on, has_stamp AS stamp, note FROM manpower_customer_decisions WHERE timesheet_id = $1 ORDER BY decided_at DESC LIMIT 1`, [id])).rows[0];
  const disputed = last?.decision === 'disputed' ? (await db.query(`SELECT to_char(d, 'YYYY-MM-DD') AS date FROM manpower_customer_decisions c, unnest(c.disputed_days) d WHERE c.timesheet_id = $1 ORDER BY d`, [id])).rows.map((x) => ({ date: x.date, note: last.note ?? '' })) : [];
  return { ...strip(s), rows: rows.map(({ date: d, type, hours }) => ({ date: d, type, hours })), reasons: Object.fromEntries(rows.filter((x) => x.reason).map((x) => [x.date, x.reason])), events, warnings: s._warnings, openWarnings: s.warnings,
    customerApproval: last?.decision === 'approved' ? { by: last.by, on: last.on, stamp: last.stamp } : null, disputed,
    billPeriods: R.splitByPeriods(rows, t.cut_off).map((g) => ({ payrollMonth: g.payrollMonth, from: g.billFrom, to: g.billTo, days: g.rows.length })), linkDays: rs.approvalLinkDays, invoice: [],
    companyId: t.company_id, assignmentStart: t.start_date, assignmentEnd: t.end_date };
}

// ------------------------------------------------------------------ the days
async function lockedFor(db: Db, id: string): Promise<{ t: Row; rs: R.Rules }> {
  const t = (await db.query(`${SELECT} WHERE t.id = $1 FOR UPDATE OF t`, [id])).rows[0] as Row | undefined ?? notFound();
  if (!['draft', 'disputed'].includes(t.status)) bad('This timesheet is submitted or approved: re-open it first.', 'err.mpLocked');
  return { t, rs: await rules(db, t.company_id) };
}
const TYPES = R.DAY_TYPES as string[];
/** Sets (or, with 0 hours, clears) one day. A day or week above the legal maximum needs a reason. */
export async function setDay(db: Db, id: string, x: { date?: string; type?: string; hours?: string | number; reason?: string | null }) {
  const { t } = await lockedFor(db, id);
  const d = date(x.date, 'day'), type = String(x.type ?? 'regular'), hours = Number(x.hours ?? 0);
  if (!TYPES.includes(type)) bad('Choose the type of day.', 'err.mpNumber');
  if (!(hours >= 0 && hours <= 24)) bad('Hours are from 0 to 24.', 'err.mpNumber');
  if (hours === 0) { await db.query('DELETE FROM manpower_timesheet_days WHERE timesheet_id = $1 AND work_date = $2', [id, d]); return; }
  const reason = String(x.reason ?? '').trim() || null;
  const rs = await rules(db, t.company_id), cur = (await daysOf(db, [id])).get(id) ?? [];
  const next = [...cur.filter((r) => r.date !== d), { date: d, type: type as R.DayType, hours: h100(hours), reason }];
  const warn = R.classify(next, rs).warnings.find((w) => w.date === d || w.date === R.weekStart(d));
  if (warn && !reason) bad('More hours than the legal maximum: say why.', 'err.mpReason');
  await db.query(`INSERT INTO manpower_timesheet_days (timesheet_id, company_id, work_date, day_type, hours, reason) VALUES ($1,$2,$3,$4,$5,$6)
    ON CONFLICT (timesheet_id, work_date) DO UPDATE SET day_type = EXCLUDED.day_type, hours = EXCLUDED.hours, reason = EXCLUDED.reason`, [id, t.company_id, d, type, hours.toFixed(2), reason]);
}
/** Fills a range of days with the same hours on the chosen weekdays (0 = Sunday ... 6 = Saturday; default Sunday to Thursday). */
export async function bulkFill(db: Db, id: string, x: { from?: string; to?: string; hours?: string | number; type?: string; weekdays?: number[]; reason?: string }): Promise<{ days: number }> {
  const { t } = await lockedFor(db, id);
  const from = date(x.from, 'first day'), to = date(x.to, 'last day'), hours = Number(x.hours ?? 8), type = String(x.type ?? 'regular');
  if (to < from) bad('The range ends before it starts.', 'err.date');
  if (!TYPES.includes(type) || !(hours > 0 && hours <= 24)) bad('Check the hours and the type.', 'err.mpNumber');
  const wd = new Set((Array.isArray(x.weekdays) && x.weekdays.length ? x.weekdays : [0, 1, 2, 3, 4]).map(Number));
  let n = 0;
  for (let d = from; d <= to; d = R.addDays(d, 1)) {
    if (!d.startsWith(t.month) || !wd.has(new Date(`${d}T00:00:00Z`).getUTCDay()) || d < t.start_date || (t.end_date && d > t.end_date)) continue;
    await db.query(`INSERT INTO manpower_timesheet_days (timesheet_id, company_id, work_date, day_type, hours, reason) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (timesheet_id, work_date) DO UPDATE SET day_type = EXCLUDED.day_type, hours = EXCLUDED.hours, reason = EXCLUDED.reason`, [id, t.company_id, d, type, hours.toFixed(2), String(x.reason ?? '').trim() || null]);
    n++;
  }
  await event(db, t.company_id, id, 'bulk_fill', `${n} days`);
  return { days: n };
}
export interface ImportRow { line: number; who: string; worker: string | null; date: string; type: string; hours: string; reason: string; error: string | null }
/** Reads the lines (employee number or name, date, type (optional), hours, reason (optional)) and checks each against the company's open timesheets. Writes nothing. */
async function planImport(db: Db, companyId: string, m: string, text: string) {
  const mo = month(m), rows: ImportRow[] = [], plan: { ts: string; date: string; type: string; hours: number; reason: string | null }[] = [];
  const emp = (await db.query(`SELECT c.id, c.name, c.employee_no FROM contacts c WHERE c.company_id = $1 AND c.is_employee`, [companyId])).rows as { id: string; name: string; employee_no: string }[];
  const tsOf = new Map<string, string>();
  for (const r of (await db.query(`SELECT t.id, a.worker_id FROM manpower_timesheets t JOIN manpower_assignments a ON a.id = t.assignment_id WHERE t.company_id = $1 AND t.month = $2::date AND t.status IN ('draft', 'disputed')`, [companyId, `${mo}-01`])).rows) tsOf.set(r.worker_id, r.id);
  const lines = String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  lines.forEach((line, i) => {
    const cells = line.split(',').map((c) => c.trim());
    if (i === 0 && /date/i.test(cells[1] ?? '') && !DATE.test(cells[1] ?? '')) return;   // a header row
    const [who, d, type, hours, reason] = cells.length >= 4 ? cells : [cells[0], cells[1], 'regular', cells[2], cells[3]];
    const row: ImportRow = { line: i + 1, who: who ?? '', worker: null, date: d ?? '', type: (type || 'regular').toLowerCase().replace(/[- ]/g, '_'), hours: hours ?? '', reason: reason ?? '', error: null };
    rows.push(row);
    const w = emp.find((e) => e.employee_no === who || e.name.toLowerCase() === (who ?? '').toLowerCase());
    if (!w) return void (row.error = `Unknown worker "${who}".`);
    row.worker = w.name;
    const ts = tsOf.get(w.id);
    if (!ts) return void (row.error = `${w.name} has no open timesheet for ${mo}.`);
    if (!DATE.test(d ?? '') || !d!.startsWith(mo)) return void (row.error = `The date must be in ${mo}.`);
    if (!TYPES.includes(row.type)) return void (row.error = `Unknown type "${type}".`);
    const hr = Number(hours);
    if (!(hr > 0 && hr <= 24)) return void (row.error = 'Hours are above 0 and at most 24.');
    plan.push({ ts, date: d!, type: row.type, hours: hr, reason: reason || null });
  });
  return { rows, plan, lines: lines.length };
}
/** What an import would do, line by line, with the matched worker and what is wrong. Nothing is written. */
export async function previewImport(db: Db, companyId: string, m: string, text: string): Promise<{ rows: ImportRow[]; ok: boolean }> {
  const { rows } = await planImport(db, companyId, m, text);
  return { rows, ok: rows.length > 0 && rows.every((r) => !r.error) };
}
/** CSV text: employee number or name, date, type (optional), hours, reason (optional). All or nothing: any bad line stops the whole import. */
export async function importCsv(db: Db, companyId: string, m: string, text: string): Promise<{ lines: number; errors: { line: number; message: string }[] }> {
  const { rows, plan, lines } = await planImport(db, companyId, m, text);
  const errors = rows.filter((r) => r.error).map((r) => ({ line: r.line, message: r.error! }));
  if (errors.length || !plan.length) return { lines, errors: plan.length ? errors : [...errors, ...(lines ? [] : [{ line: 0, message: 'The file is empty.' }])] };
  for (const p of plan) await setDayTrusted(db, p.ts, p);
  for (const id of new Set(plan.map((p) => p.ts))) await event(db, companyId, id, 'imported', `${plan.filter((p) => p.ts === id).length} days`);
  return { lines: plan.length, errors: [] };
}
async function setDayTrusted(db: Db, ts: string, p: { date: string; type: string; hours: number; reason: string | null }) {
  const t = (await db.query('SELECT company_id FROM manpower_timesheets WHERE id = $1', [ts])).rows[0];
  await db.query(`INSERT INTO manpower_timesheet_days (timesheet_id, company_id, work_date, day_type, hours, reason) VALUES ($1,$2,$3,$4,$5,$6)
    ON CONFLICT (timesheet_id, work_date) DO UPDATE SET day_type = EXCLUDED.day_type, hours = EXCLUDED.hours, reason = EXCLUDED.reason`, [ts, t.company_id, p.date, p.type, p.hours.toFixed(2), p.reason]);
}

// ------------------------------------------------------------------ the steps
async function step(db: Db, id: string, to: string, action: string, note?: string | null) {
  const t = (await db.query('SELECT company_id FROM manpower_timesheets WHERE id = $1', [id])).rows[0] ?? notFound();
  try { await db.query('UPDATE manpower_timesheets SET status = $2 WHERE id = $1', [id, to]); }
  catch (e) { const m = (e as { message?: string }).message ?? ''; if ((e as { code?: string }).code === 'P0001') bad(m, 'err.invalid'); throw e; }
  await event(db, t.company_id, id, action, note);
}
export async function submit(db: Db, id: string) {
  const d = await get(db, id);
  if (!['draft', 'disputed'].includes(d.status)) bad('Only a draft or disputed timesheet is submitted.', 'err.invalid');
  if (!d.rows.length) bad('There are no hours to submit.', 'err.invalid');
  if (d.openWarnings > 0) bad('Some days are above the legal maximum: add a reason to each first.', 'err.mpReason');
  await step(db, id, 'submitted', d.status === 'disputed' ? 'resubmitted' : 'submitted');
}
/** Staff record the customer's decision (a signed paper, a phone call or an e-mail). The customer's own link does the same without a login. */
export async function recordCustomer(db: Db, id: string, x: { decision?: string; name?: string; note?: string; days?: string[]; stamp?: { type?: string; data?: string } }) {
  const t = (await db.query('SELECT company_id, status FROM manpower_timesheets WHERE id = $1', [id])).rows[0] ?? notFound();
  if (t.status !== 'submitted') bad('Only a submitted timesheet takes the customer\'s decision.', 'err.invalid');
  const decision = x.decision === 'dispute' ? 'disputed' : 'approved', name = String(x.name ?? '').trim();
  if (!name || name.length > 80) bad('Enter the name of the person approving.', 'err.mpSigner');
  const days = (x.days ?? []).map((v) => date(v));
  if (decision === 'disputed' && !String(x.note ?? '').trim() && !days.length) bad('Say which days or why the hours are disputed.', 'err.mpDispute');
  const stamp = x.stamp?.data ? stampBytes(x.stamp) : null;
  const dec = (await db.query(`INSERT INTO manpower_customer_decisions (company_id, timesheet_id, decision, signer_name, recorded_by, note, disputed_days, has_stamp) VALUES ($1,$2,$3,$4,app_user_id(),$5,$6,$7) RETURNING id`,
    [t.company_id, id, decision, name, String(x.note ?? '').slice(0, 500) || null, days, !!stamp])).rows[0].id;
  if (stamp) await db.query('INSERT INTO manpower_decision_stamps (decision_id, company_id, content_type, bytes) VALUES ($1,$2,$3,$4)', [dec, t.company_id, stamp.type, stamp.bytes]);
  await step(db, id, decision === 'approved' ? 'customer_approved' : 'disputed', decision === 'approved' ? 'customer_approved' : 'customer_disputed', `${name} (recorded by staff)${x.note ? `: ${x.note}` : ''}`);
}
/** A stamp picture: PNG or JPEG only (judged by the first bytes, not the name), at most 200 KB. */
export function stampBytes(s: { type?: string; data?: string }): { type: string; bytes: Buffer } {
  const bytes = Buffer.from(String(s.data ?? ''), 'base64');
  const png = bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), jpg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (!bytes.length || bytes.length > 200_000 || !(png || jpg)) bad('The stamp must be a PNG or JPEG picture under 200 KB.', 'err.mpStamp');
  return { type: png ? 'image/png' : 'image/jpeg', bytes };
}
/** The internal approval. Normally after the customer's; without it only with a reason, which goes into the trail. */
export async function approve(db: Db, id: string, x: { reason?: string } = {}): Promise<O.Outputs> {
  const d = await get(db, id);
  if (d.status === 'submitted') {
    if (!String(x.reason ?? '').trim()) bad('The customer has not approved yet: give a reason to approve without them.', 'err.mpNoCustomer');
    await step(db, id, 'internally_approved', 'approved_without_customer', x.reason);
  } else {
    if (d.status !== 'customer_approved') bad('Only a timesheet the customer approved is approved here.', 'err.invalid');
    await step(db, id, 'internally_approved', 'approved');
  }
  return O.createOutputs(db, id);     // the pay and the bill, once (step M3)
}
export async function lock(db: Db, id: string) { await step(db, id, 'locked', 'locked'); }
/** Back to draft for correction. A locked timesheet does not reopen (a correction after payroll is a payroll adjustment and a credit note, step M3). */
export async function reopen(db: Db, id: string, x: { reason?: string } = {}): Promise<O.Outputs | null> {
  const d = await get(db, id);
  if (d.status === 'locked') bad('A locked timesheet is corrected through an adjustment, not re-opened.', 'err.mpLocked');
  if (d.status === 'draft') bad('This timesheet is already a draft.', 'err.invalid');
  if (!String(x.reason ?? '').trim() && ['internally_approved', 'customer_approved'].includes(d.status)) bad('Say why it is re-opened.', 'err.mpReopenReason');
  await step(db, id, 'draft', d.status === 'submitted' ? 'withdrawn' : 'reopened', x.reason);
  return d.status === 'internally_approved' ? O.removeOutputs(db, id) : null;     // what approval created is reversed or flagged (step M3)
}

// ------------------------------------------------------------------ the customer's link
export async function createApprovalLink(db: Db, contractId: string, m: string): Promise<{ token: string; path: string; expiresAt: string; days: number }> {
  const k = (await db.query('SELECT company_id FROM manpower_contracts WHERE id = $1', [contractId])).rows[0] ?? notFound();
  const rs = await rules(db, k.company_id), token = randomBytes(32).toString('base64url');
  const r = await db.query(`INSERT INTO manpower_approval_links (company_id, contract_id, month, token_hash, expires_at, created_by) VALUES ($1,$2,$3,$4, now() + make_interval(days => $5), app_user_id()) RETURNING expires_at`,
    [k.company_id, contractId, `${month(m)}-01`, sha(token), rs.approvalLinkDays]);
  return { token, path: `/approve/${token}`, expiresAt: r.rows[0].expires_at.toISOString(), days: rs.approvalLinkDays };
}
/** Public (no login). What the customer sees: this contract's timesheets for the month, hours only. A wrong, unknown or expired token looks the same. */
export async function peekLink(pool: pg.Pool, token: unknown) {
  if (typeof token !== 'string' || !LINK_TOKEN.test(token)) return null;
  const r = await pool.query('SELECT manpower_link_peek($1) AS v', [sha(token)]);
  return r.rows[0]?.v ?? null;
}
export async function decideLink(pool: pg.Pool, token: unknown, x: { ids?: unknown; decision?: unknown; name?: unknown; note?: unknown; days?: unknown; stamp?: { type?: string; data?: string } }): Promise<number> {
  if (typeof token !== 'string' || !LINK_TOKEN.test(token)) return -1;
  const ids = (Array.isArray(x.ids) ? x.ids : []).map(String).filter((v) => /^[0-9a-f-]{36}$/i.test(v)).slice(0, 200);
  if (!ids.length) bad('Choose the timesheets.', 'err.invalid');
  const days = (Array.isArray(x.days) ? x.days : []).map(String).filter((v) => DATE.test(v)).slice(0, 62);
  const stamp = x.stamp?.data ? stampBytes(x.stamp) : null;
  try {
    const r = await pool.query('SELECT manpower_link_decide($1,$2,$3,$4,$5,$6,$7,$8) AS n', [sha(token), ids, x.decision === 'dispute' ? 'disputed' : 'approved', String(x.name ?? ''), String(x.note ?? ''), days, stamp?.type ?? null, stamp?.bytes ?? null]);
    return r.rows[0].n as number;
  } catch (e) {
    const err = e as { code?: string; message?: string };
    if (err.code === 'P0001') { if (/not valid any more/.test(err.message ?? '')) return -1; bad(err.message ?? 'Check what you entered.', 'err.invalid'); }
    throw e;
  }
}
