// Month-end closing (db/migrations/0143_month_closing.sql). The accountant answers the month-end questions, the system
// shows what it found for each, and closing the month locks it: nothing can post with a date inside it. The checks
// themselves are the review checklist's (reviewService.ts), so there is one definition of "payroll posted" and so on.
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { companyToday } from './dateRules.js';
import { checklist, checkMonth, monthStartOf } from './reviewService.js';

const bad = (message: string, key?: string, details?: string[]): never => { throw new HttpError(400, message, key, details); };
const t = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** The questions the accountant answers before closing. A question only applies when the company uses the module. */
export const CLOSE_QUESTIONS = ['payroll_posted', 'depreciation_run', 'prepaid_released', 'bank_reconciled', 'drafts_cleared', 'vat_reviewed', 'stock_counted'] as const;
export type CloseQuestion = (typeof CLOSE_QUESTIONS)[number];
export interface CloseAnswer { key: string; answer: 'yes' | 'no' | 'na'; note?: string | null; found?: boolean | null }

export interface MonthClosing { id: string; answers: CloseAnswer[]; note: string | null; closedBy: string | null; closedAt: string; reopenedBy: string | null; reopenedAt: string | null; reopenReason: string | null }
export interface MonthOverview {
  periodEnd: string; ended: boolean; locked: boolean; canClose: boolean; yearClosed: boolean; signedOff: boolean;
  questions: { key: CloseQuestion; found: boolean | null; ticked: boolean }[]; closing: MonthClosing | null; history: MonthClosing[];
}

/** The month, its questions with what the system found, the standing closing (if any) and every earlier closing of it. */
export async function overview(db: Db, companyId: string, periodEnd: string, at?: Date): Promise<MonthOverview> {   // `at` is only for tests (the clock)
  checkMonth(periodEnd);
  const cl = await checklist(db, companyId, periodEnd);
  const questions: MonthOverview['questions'] = cl.items.filter((i) => (CLOSE_QUESTIONS as readonly string[]).includes(i.item))
    .map((i) => ({ key: i.item as CloseQuestion, found: i.auto, ticked: i.ticked }));
  questions.sort((a, b) => CLOSE_QUESTIONS.indexOf(a.key) - CLOSE_QUESTIONS.indexOf(b.key));
  const history: MonthClosing[] = (await db.query(
    `SELECT m.id, m.answers, m.note, person_name(m.closed_by) AS "closedBy", m.closed_at AS "closedAt",
            person_name(m.reopened_by) AS "reopenedBy", m.reopened_at AS "reopenedAt", m.reopen_reason AS "reopenReason"
     FROM month_closings m WHERE m.company_id = $1 AND m.period_end = $2 ORDER BY m.closed_at DESC`, [companyId, periodEnd])).rows;
  const state = (await db.query(
    `SELECT EXISTS (SELECT 1 FROM periods p WHERE p.company_id = $1 AND p.locked_at IS NOT NULL AND daterange(p.start_date, p.end_date, '[]') && daterange($2::date, $3::date, '[]')) AS locked,
            app_has_role($1, month_close_roles()) AS "canClose", year_is_closed($1, $3::date) AS "yearClosed",
            period_signed_off($1, $2::date, $3::date) AS "signedOff"`, [companyId, monthStartOf(periodEnd), periodEnd])).rows[0];
  const ended = (await companyToday(db, companyId, at)) > periodEnd;       // by the company's own clock
  return { periodEnd, ended, ...state, questions, closing: history.find((h) => !h.reopenedAt) ?? null, history };
}

/** Closes the month with the answers. Every question that applies must be answered; a "No" says why it is closed anyway. */
export async function closeMonth(db: Db, companyId: string, periodEnd: string, answers: unknown, note?: unknown): Promise<string> {
  const ov = await overview(db, companyId, periodEnd);
  if (!ov.canClose) throw new HttpError(403, 'Only the accountant can close a month.', 'err.closeRole');
  if (!ov.ended) bad('A month can be closed only after it has ended.', 'err.monthNotEnded');
  if (ov.yearClosed) bad('This month is in a closed year.', 'err.monthYearClosed');
  if (ov.closing) bad('This month is already closed.', 'err.monthClosed');
  const list = Array.isArray(answers) ? (answers as Record<string, unknown>[]) : [];
  const byKey = new Map(list.map((a) => [String(a?.key ?? ''), a]));
  const clean: CloseAnswer[] = ov.questions.map((q) => {
    const a = byKey.get(q.key);
    const answer = a?.answer;
    if (answer !== 'yes' && answer !== 'no' && answer !== 'na') return bad('Answer every question before closing the month.', 'err.closeAnswers', [q.key]);
    const why = t(a?.note);
    if (answer === 'no' && !why) return bad('Say why the month is closed with this still open.', 'err.closeWhy', [q.key]);
    // What the system found is recorded with the answer, so the record shows when someone answered Yes against it.
    return { key: q.key, answer, ...(why ? { note: why } : {}), found: q.found };
  });
  if (!clean.length) bad('There is nothing to answer for this month.', 'err.closeAnswers');
  return (await db.query('SELECT close_month($1, $2, $3::jsonb, $4) AS id', [companyId, periodEnd, JSON.stringify(clean), t(note)])).rows[0].id;
}

export async function reopenMonth(db: Db, closingId: string, reason: unknown): Promise<void> {
  const why = t(reason) ?? bad('Say why the month is reopened.', 'err.reopenMonthReason');
  await db.query('SELECT reopen_month($1, $2)', [closingId, why]);
}

/** Months with a closing record, newest first, for the list on the screen. */
export async function closedMonths(db: Db, companyId: string) {
  return (await db.query(
    `SELECT m.id, m.period_end::text AS "periodEnd", person_name(m.closed_by) AS "closedBy", m.closed_at AS "closedAt",
            (m.reopened_at IS NOT NULL) AS reopened
     FROM month_closings m WHERE m.company_id = $1 ORDER BY m.period_end DESC, m.closed_at DESC LIMIT 36`, [companyId])).rows;
}
