// Spreading a cost over months (db/migrations/0177). A bill, expense or supplier-credit line can be spread over 2 to 60 months: on issue the net goes
// to Prepaid expenses except the share of the bill's own month (and any earlier month), which is expensed at once; each later month is released at
// month end, one journal entry for all the shares of that month. The VAT is read from the bill itself and never moves.
import { randomUUID } from 'node:crypto';
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { postEntry } from '../ledger/ledger.js';
import { fromMinor, toMinor, type Minor } from '../money.js';
import { companyToday } from './dateRules.js';
import type { PricedLine } from './documents.js';
import { monthEndOf, planSpread, spreadFromMonth, SPREAD_MAX_MONTHS, SPREAD_MIN_MONTHS, type SpreadShare } from './prepaid.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
const SPREAD_TYPES = ['bill', 'supplier_credit', 'expense'];
const firstOf = (date: string) => `${date.slice(0, 7)}-01`;

/** The company's Prepaid expenses account, if its chart has one. */
export async function prepaidAccountId(db: Db, companyId: string): Promise<string | undefined> {
  return (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND name = 'Prepaid expenses' AND type = 'asset' ORDER BY code LIMIT 1`, [companyId])).rows[0]?.id;
}

/**
 * Checks the "spread over months" choice on each line of a draft and writes it in one form (a whole number of months, the first of the first month).
 * A line with neither field is left alone; with only one of them it is refused.
 */
export async function normaliseSpread(db: Db, lines: PricedLine[], type: string | undefined): Promise<PricedLine[]> {
  const asked = lines.some((l) => l.spreadMonths !== undefined && l.spreadMonths !== null && String(l.spreadMonths).trim() !== ''
    || l.spreadFrom !== undefined && l.spreadFrom !== null && String(l.spreadFrom).trim() !== '');
  if (!asked) return lines.map((l) => ({ ...l, spreadMonths: null, spreadFrom: null }));
  if (!type || !SPREAD_TYPES.includes(type)) bad('Only a bill, an expense or a supplier credit can be spread over months.', 'err.spreadDoc');
  const accounts = new Map((await db.query('SELECT id, type FROM accounts WHERE id = ANY($1::uuid[])', [lines.map((l) => l.accountId)])).rows.map((r) => [r.id, r.type]));
  return lines.map((l, i) => {
    const m = String(l.spreadMonths ?? '').trim(), f = String(l.spreadFrom ?? '').trim();
    if (!m && !f) return { ...l, spreadMonths: null, spreadFrom: null };
    if (!m) return bad(`Line ${i + 1}: enter the number of months to spread over.`, 'err.spreadMonths');
    if (!f) return bad(`Line ${i + 1}: choose the first month of the spread.`, 'err.spreadFrom');
    const n = /^\d{1,3}$/.test(m) ? Number(m) : NaN;
    if (!Number.isInteger(n) || n < SPREAD_MIN_MONTHS || n > SPREAD_MAX_MONTHS) bad(`Line ${i + 1}: spread over between ${SPREAD_MIN_MONTHS} and ${SPREAD_MAX_MONTHS} whole months.`, 'err.spreadMonths');
    let from: string;
    try { from = spreadFromMonth(f); } catch { return bad(`Line ${i + 1}: choose the first month of the spread.`, 'err.spreadFrom'); }
    if (accounts.get(l.accountId) !== 'expense') bad(`Line ${i + 1}: only a line on an expense account can be spread over months.`, 'err.spreadExpense');
    return { ...l, spreadMonths: String(n), spreadFrom: from };
  });
}

export interface LinePlan { rows: SpreadShare[]; immediate: Minor }

/** For each spread line (by position), its shares and what is expensed when the document is issued on `issueDate`. */
export function planDocument(lines: PricedLine[], issueDate: string): Map<number, LinePlan> {
  const out = new Map<number, LinePlan>();
  lines.forEach((l, i) => {
    if (!l.spreadMonths || !l.spreadFrom || l.net <= 0n) return;
    out.set(i, planSpread(l.net, Number(l.spreadMonths), firstOf(l.spreadFrom), firstOf(issueDate)));
  });
  return out;
}

/** Writes the schedule of a document that has just been issued: the shares up to its own month are expensed in its entry, the rest wait. */
export async function recordSchedule(db: Db, args: { companyId: string; documentId: string; entryId: string; type: string; issueDate: string; lines: PricedLine[]; plans: Map<number, LinePlan>; prepaidAccountId: string }): Promise<void> {
  if (!args.plans.size) return;
  const ids = new Map((await db.query('SELECT id, line_no AS n FROM document_lines WHERE document_id = $1', [args.documentId])).rows.map((r) => [Number(r.n), r.id as string]));
  const sign = args.type === 'supplier_credit' ? -1n : 1n;
  const own = firstOf(args.issueDate);
  for (const [i, plan] of args.plans) {
    const l = args.lines[i]!;
    for (const share of plan.rows) {
      if (share.amount === 0n) continue;         // a tiny line spread thin: a share of less than a halala is not stored
      const released = share.month <= own;
      await db.query(
        `INSERT INTO prepaid_schedule (company_id, document_id, document_line_id, month, amount, expense_account_id, prepaid_account_id, cost_centre_id, released_at, released_entry_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${released ? 'now()' : 'NULL'}, $9)`,
        [args.companyId, args.documentId, ids.get(i + 1), share.month, fromMinor(sign * share.amount), l.accountId, args.prepaidAccountId, l.costCentreId || null, released ? args.entryId : null]);
    }
  }
}

/** True when the company has ever spread a cost (the month-end question is asked only then). */
export async function hasSchedule(db: Db, companyId: string): Promise<boolean> {
  return (await db.query('SELECT EXISTS (SELECT 1 FROM prepaid_schedule WHERE company_id = $1) AS v', [companyId])).rows[0].v as boolean;
}

/** True when every share up to the month's end has been released. */
export async function allReleasedThrough(db: Db, companyId: string, periodEnd: string): Promise<boolean> {
  return (await db.query('SELECT NOT EXISTS (SELECT 1 FROM prepaid_schedule WHERE company_id = $1 AND released_at IS NULL AND month <= $2::date) AS v', [companyId, periodEnd])).rows[0].v as boolean;
}

/** What is waiting to be released, what is already released, and whether the schedule and the Prepaid expenses account agree. */
export async function overview(db: Db, companyId: string) {
  const pending = (await db.query(
    `SELECT s.id, s.document_id AS "documentId", d.number, d.type, coalesce(c.name, d.payee) AS supplier, l.description, s.month::text AS month, s.amount::text AS amount,
            ea.code AS "accountCode", ea.name AS "accountName", cc.name AS "costCentre"
     FROM prepaid_schedule s JOIN documents d ON d.id = s.document_id JOIN document_lines l ON l.id = s.document_line_id
     JOIN accounts ea ON ea.id = s.expense_account_id LEFT JOIN contacts c ON c.id = d.contact_id LEFT JOIN cost_centres cc ON cc.id = s.cost_centre_id
     WHERE s.company_id = $1 AND s.released_at IS NULL ORDER BY s.month, d.number, l.line_no`, [companyId])).rows;
  const register = (await db.query(
    `SELECT d.id AS "documentId", d.number, d.type, d.issue_date::text AS "issueDate", coalesce(c.name, d.payee) AS supplier, l.description, l.spread_months AS months, l.spread_from::text AS "from",
            sum(s.amount)::text AS total, coalesce(sum(s.amount) FILTER (WHERE s.released_at IS NOT NULL), 0)::text AS released,
            coalesce(sum(s.amount) FILTER (WHERE s.released_at IS NULL), 0)::text AS remaining
     FROM prepaid_schedule s JOIN documents d ON d.id = s.document_id JOIN document_lines l ON l.id = s.document_line_id LEFT JOIN contacts c ON c.id = d.contact_id
     WHERE s.company_id = $1 GROUP BY d.id, d.number, d.type, d.issue_date, c.name, d.payee, l.id, l.description, l.spread_months, l.spread_from
     HAVING coalesce(sum(s.amount) FILTER (WHERE s.released_at IS NULL), 0) <> 0 ORDER BY d.issue_date DESC, d.number DESC LIMIT 200`, [companyId])).rows;
  const remaining = pending.reduce((t, r) => t + toMinor(r.amount), 0n);
  const ledger = toMinor((await db.query(
    `SELECT coalesce(sum(l.debit - l.credit), 0)::numeric(18,2)::text AS v FROM journal_lines l JOIN accounts a ON a.id = l.account_id
     WHERE a.company_id = $1 AND a.name = 'Prepaid expenses' AND a.type = 'asset'`, [companyId])).rows[0].v);
  return { pending, register, remaining: fromMinor(remaining), ledgerBalance: fromMinor(ledger), agrees: remaining === ledger };
}

/**
 * Releases every share up to the end of the month: one entry dated the month's last day, Dr the expense account / Cr Prepaid expenses for each
 * account and cost centre (the other way round for a supplier credit's shares). Running it again does nothing; an earlier month that was missed is
 * released with this one.
 */
export async function release(db: Db, companyId: string, periodEnd: string): Promise<{ released: string; entryId: string | null; shares: number }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(periodEnd ?? '')) || monthEndOf(firstOf(periodEnd)) !== periodEnd) bad('Choose the end of a month.', 'err.prepaidMonth');
  const today = await companyToday(db, companyId);
  if (periodEnd > monthEndOf(firstOf(today))) bad('A future month cannot be released.', 'err.prepaidFuture');
  const rows = (await db.query(
    `SELECT id, amount::text AS amount, expense_account_id AS "expenseId", prepaid_account_id AS "prepaidId", cost_centre_id AS "costCentreId"
     FROM prepaid_schedule WHERE company_id = $1 AND released_at IS NULL AND month <= $2::date ORDER BY month, id FOR UPDATE`, [companyId, periodEnd])).rows;
  if (!rows.length) return { released: '0.00', entryId: null, shares: 0 };
  const groups = new Map<string, { expenseId: string; prepaidId: string; costCentreId: string | null; amount: Minor }>();
  for (const r of rows) {
    const k = `${r.expenseId}|${r.prepaidId}|${r.costCentreId ?? ''}`;
    const g = groups.get(k) ?? { expenseId: r.expenseId, prepaidId: r.prepaidId, costCentreId: r.costCentreId, amount: 0n };
    g.amount += toMinor(r.amount); groups.set(k, g);
  }
  const lines = [...groups.values()].filter((g) => g.amount !== 0n).flatMap((g) => {
    const a = g.amount < 0n ? -g.amount : g.amount, dr = g.amount > 0n;
    return [
      { accountId: g.expenseId, costCentreId: g.costCentreId, ...(dr ? { debit: fromMinor(a) } : { credit: fromMinor(a) }) },
      { accountId: g.prepaidId, costCentreId: g.costCentreId, ...(dr ? { credit: fromMinor(a) } : { debit: fromMinor(a) }) },
    ];
  });
  const entryId = lines.length ? await postEntry(db, { companyId, entryDate: periodEnd, memo: `Prepaid expenses released · ${periodEnd.slice(0, 7)}`, sourceType: 'prepaid_release', sourceId: randomUUID(), lines }) : null;
  await db.query(`UPDATE prepaid_schedule SET released_at = now(), released_by = app_user_id(), released_entry_id = $2 WHERE id = ANY($1::uuid[])`, [rows.map((r) => r.id), entryId]);
  return { released: fromMinor(rows.reduce((t, r) => t + toMinor(r.amount), 0n)), entryId, shares: rows.length };
}

/** The months a line is spread over, for showing on a bill: [{ month, amount, released }]. */
export async function scheduleOfDocument(db: Db, documentId: string) {
  return (await db.query(
    `SELECT s.document_line_id AS "lineId", s.month::text AS month, s.amount::text AS amount, (s.released_at IS NOT NULL) AS released
     FROM prepaid_schedule s WHERE s.document_id = $1 ORDER BY s.month`, [documentId])).rows;
}

