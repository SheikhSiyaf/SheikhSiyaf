// Manpower rental, step M5 (db/migrations/0102): the month-end accruals. Each kind is posted once per month; posted entries are never edited.
//   leave:    Dr 5225 Leave accrual expense / Cr 2240 Leave provision
//   unbilled: Dr 1170 Unbilled revenue / Cr 4110 Manpower rental revenue, reversed on the first day of the next month
//   labour:   Dr 5010 Direct labour cost / Cr 5200 Salaries, and Dr 5215 / Cr 5210 for the employer's insurance, from the posted payroll
// (The end-of-service accrual is already posted by the HRM payroll run, so it is not posted a second time here.)
import { randomUUID } from 'node:crypto';
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { postEntry, type LineInput } from '../ledger/ledger.js';
import { fromMinor, toMinor, type Minor } from '../money.js';
import * as R from '../manpower/rules.js';
import { employee } from './hrmService.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
export const KINDS = ['leave', 'unbilled', 'labour'] as const;
export type Kind = (typeof KINDS)[number];
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const monthEnd = (m: string) => R.monthEnd(`${m}-01`);
const code = async (db: Db, companyId: string, c: string) =>
  (await db.query('SELECT id FROM accounts WHERE company_id = $1 AND code = $2', [companyId, c])).rows[0]?.id as string ?? bad(`This client's chart of accounts has no account ${c}.`, 'err.chart');

/** The workers who were on an assignment at any time in the month (once each), with the cost centre of their contract. */
async function placed(db: Db, companyId: string, month: string) {
  return (await db.query(`SELECT DISTINCT ON (a.worker_id) a.worker_id AS "workerId", k.cost_centre_id AS "costCentreId"
    FROM manpower_assignments a JOIN manpower_contracts k ON k.id = a.contract_id
    WHERE a.company_id = $1 AND a.status IN ('active', 'ended') AND a.start_date <= $3::date AND (a.end_date IS NULL OR a.end_date >= $2::date)
    ORDER BY a.worker_id, a.start_date DESC`, [companyId, `${month}-01`, monthEnd(month)])).rows as { workerId: string; costCentreId: string | null }[];
}

interface Plan { amount: Minor; lines: LineInput[]; reverse: boolean; note: string }
async function planLeave(db: Db, companyId: string, month: string, strict: boolean): Promise<Plan> {
  const acc = (c: string) => strict ? code(db, companyId, c) : Promise.resolve('');
  const lines: LineInput[] = [], expense = await acc('5225'), provision = await acc('2240');
  let total = 0n;
  for (const p of await placed(db, companyId, month)) {
    const e = await employee(db, p.workerId);
    if (!e.joinDate) continue;
    if (e.leaveCycleMonths != null) continue;    // a contract with leave terms: the payroll run books this person's leave provision (0138), so it is not accrued twice
    const amount = R.leaveAccrual({ country: 'SA', joinDate: e.joinDate, basic: toMinor(e.basic), housing: toMinor(e.housing), transport: toMinor(e.transport), other: toMinor(e.otherAllowance), leaveDaysPerYear: e.annualLeaveDays }, monthEnd(month)).amount;
    if (amount <= 0n) continue;
    const cc = p.costCentreId ?? e.costCentreId ?? (strict ? bad(`Give ${e.name} a cost centre (on the contract or the employee) before posting.`, 'err.costCentre') : null);
    lines.push({ accountId: expense, costCentreId: cc, debit: fromMinor(amount) });
    total += amount;
  }
  if (total > 0n) lines.push({ accountId: provision, credit: fromMinor(total) });
  return { amount: total, lines, reverse: false, note: 'Leave accrual' };
}
async function planUnbilled(db: Db, companyId: string, month: string, strict: boolean): Promise<Plan> {
  const acc = (c: string) => strict ? code(db, companyId, c) : Promise.resolve('');
  const r = (await db.query(`SELECT coalesce(sum(round(l.quantity * l.unit_price, 2)), 0)::text AS net
    FROM manpower_invoice_lines l JOIN manpower_timesheets t ON t.id = l.timesheet_id LEFT JOIN documents d ON d.id = l.document_id
    WHERE l.company_id = $1 AND t.month = $2::date AND l.status = 'active' AND (d.id IS NULL OR d.status = 'draft')`, [companyId, `${month}-01`])).rows[0];
  const amount = toMinor(r.net);
  const lines: LineInput[] = amount > 0n ? [{ accountId: await acc('1170'), debit: fromMinor(amount) }, { accountId: await acc('4110'), credit: fromMinor(amount) }] : [];
  return { amount, lines, reverse: true, note: 'Unbilled revenue' };
}
async function planLabour(db: Db, companyId: string, month: string, strict: boolean): Promise<Plan & { posted: boolean }> {
  const acc = (c: string) => strict ? code(db, companyId, c) : Promise.resolve('');
  const run = (await db.query(`SELECT id, status FROM payroll_runs WHERE company_id = $1 AND period_end = $2::date`, [companyId, monthEnd(month)])).rows[0];
  if (!run || run.status === 'draft') return { amount: 0n, lines: [], reverse: false, note: 'Direct labour cost', posted: false };
  const ids = (await placed(db, companyId, month)).map((p) => p.workerId);
  const rows = (await db.query(`SELECT cost_centre_id AS cc, sum(gross)::text AS gross, sum(insurance_employer)::text AS ins FROM payroll_lines WHERE run_id = $1 AND contact_id = ANY ($2::uuid[]) GROUP BY cost_centre_id`, [run.id, ids])).rows;
  const [d5010, c5200, d5215, c5210] = [await acc('5010'), await acc('5200'), await acc('5215'), await acc('5210')];
  const lines: LineInput[] = []; let total = 0n;
  for (const r of rows) {
    const g = toMinor(r.gross), i = toMinor(r.ins);
    if (g > 0n) { lines.push({ accountId: d5010, costCentreId: r.cc, debit: fromMinor(g) }, { accountId: c5200, costCentreId: r.cc, credit: fromMinor(g) }); total += g; }
    if (i > 0n) { lines.push({ accountId: d5215, costCentreId: r.cc, debit: fromMinor(i) }, { accountId: c5210, costCentreId: r.cc, credit: fromMinor(i) }); total += i; }
  }
  return { amount: total, lines, reverse: false, note: 'Direct labour cost', posted: true };
}
const plan = (db: Db, companyId: string, month: string, kind: Kind, strict = true): Promise<Plan & { posted?: boolean }> =>
  kind === 'leave' ? planLeave(db, companyId, month, strict) : kind === 'unbilled' ? planUnbilled(db, companyId, month, strict) : planLabour(db, companyId, month, strict);

/** What each accrual would post for the month, and what has been posted. */
export async function overview(db: Db, companyId: string, month: string) {
  if (!MONTH.test(month)) bad('Choose the month.', 'err.month');
  const done = (await db.query(`SELECT kind, amount::text AS amount, entry_id AS "entryId", reversal_entry_id AS "reversalEntryId" FROM manpower_accruals WHERE company_id = $1 AND month = $2::date`, [companyId, `${month}-01`])).rows;
  const out = [];
  for (const kind of KINDS) {
    const d = done.find((x) => x.kind === kind), p = await plan(db, companyId, month, kind, false);   // only the amounts: the accounts are looked up when posting
    out.push({ kind, posted: !!d, amount: d ? d.amount : fromMinor(p.amount), entryId: d?.entryId ?? null, reversalEntryId: d?.reversalEntryId ?? null, reverses: p.reverse, ready: kind !== 'labour' || !!(p as { posted?: boolean }).posted });
  }
  return { month, accruals: out };
}

/** Posts one accrual for a month, once. */
export async function post(db: Db, companyId: string, month: string, kind: string): Promise<{ entryId: string | null; amount: string }> {
  if (!MONTH.test(month)) bad('Choose the month.', 'err.month');
  if (!(KINDS as readonly string[]).includes(kind)) bad('Choose the accrual.', 'err.invalid');
  const k = kind as Kind, first = `${month}-01`;
  await db.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`manpower-accrual:${companyId}:${month}`]);   // two posts at once wait for each other
  if ((await db.query('SELECT 1 FROM manpower_accruals WHERE company_id = $1 AND month = $2::date AND kind = $3', [companyId, first, k])).rows[0]) bad('This accrual is already posted for the month.', 'err.mpAccrualDone');
  const p = await plan(db, companyId, month, k);
  if (k === 'labour' && !(p as { posted?: boolean }).posted) bad('Post the month\'s payroll first: the direct labour cost comes from it.', 'err.mpNoPayroll');
  let entryId: string | null = null, reversalId: string | null = null;
  if (p.amount > 0n) {
    entryId = await postEntry(db, { companyId, entryDate: monthEnd(month), memo: `${p.note} ${month}`, sourceType: 'manpower_accrual', sourceId: randomUUID(), lines: p.lines });
    if (p.reverse) {
      const back = p.lines.map((l) => ({ ...l, debit: l.credit, credit: l.debit }));
      reversalId = await postEntry(db, { companyId, entryDate: R.addDays(monthEnd(month), 1), memo: `${p.note} ${month} (reversal)`, sourceType: 'manpower_accrual', sourceId: randomUUID(), lines: back });
    }
  }
  await db.query(`INSERT INTO manpower_accruals (company_id, month, kind, amount, entry_id, reversal_entry_id, created_by) VALUES ($1,$2::date,$3,$4,$5,$6, app_user_id())`,
    [companyId, first, k, fromMinor(p.amount), entryId, reversalId]);
  return { entryId, amount: fromMinor(p.amount) };
}
