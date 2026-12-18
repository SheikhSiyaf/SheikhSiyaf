// The Journal's "Reverse several": undo many entries that were typed by hand (for example a month's sales typed as journals) in one go.
//
// It is the single reversal done again and again, with the same rules: each reversal is its own posted entry that mirrors the original, nothing is
// deleted or edited, a locked month refuses it, an entry that a document or payment made cannot be reversed from the Journal, and every reversal is
// audit-logged (the audit log already records the reversal rows). What it adds is the CHECK: every entry of a part is looked at before any is
// reversed, so a part either reverses completely or not at all, and the person sees what is wrong with which entry first.
//
// A big selection is sent in parts of at most MAX_PART entries, one request each, so no request runs long (a long request ends in a 502 page).
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { reverseEntry } from '../ledger/ledger.js';
import { companyToday } from './dateRules.js';

export const MAX_PART = 50;
/** The most entries the screen lists at once; more than this and it says so, and the person narrows the dates. */
export const MAX_LISTED = 500;
/** Opening balances (the imported ones, the set-up wizard's, the asset register's) are never offered here: one tick on "select all" must not be able to wipe them. They are undone from the import history, or reversed one by one in Entries. */
const OPENING_PREFIX = 'opening balance';
const isOpening = (memo: unknown) => String(memo ?? '').trim().toLowerCase().startsWith(OPENING_PREFIX);
const bad = (message: string, key?: string, details?: string[]): never => { throw new HttpError(400, message, key, details); };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const realDate = (d: string) => DATE.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;

export interface Candidate { id: string; date: string; memo: string | null; createdBy: string | null; amount: string; locked: boolean }
export interface Problem { id: string; key: string }

/** The entries that can be reversed from the Journal: typed by hand (or without a source), not themselves a reversal, not already reversed, not the opening balances. */
export async function reversibleEntries(db: Db, companyId: string, f: { from?: string; to?: string; q?: string }, limit = MAX_LISTED): Promise<{ entries: Candidate[]; more: boolean }> {
  const from = f.from?.trim() || null, to = f.to?.trim() || null, q = (f.q ?? '').trim().slice(0, 100);
  for (const d of [from, to]) if (d && !realDate(d)) bad('Enter the date.', 'err.date');
  const cap = Math.max(1, Math.min(limit, MAX_LISTED));
  const { rows } = await db.query(
    `SELECT e.id, e.entry_date::text AS date, e.memo, person_name(e.created_by) AS "createdBy",
            coalesce((SELECT sum(l.debit) FROM journal_lines l WHERE l.entry_id = e.id), 0)::numeric(18,2)::text AS amount,
            EXISTS (SELECT 1 FROM periods p WHERE p.company_id = e.company_id AND e.entry_date BETWEEN p.start_date AND p.end_date AND p.locked_at IS NOT NULL) AS locked
     FROM journal_entries e
     WHERE e.company_id = $1 AND (e.source_type IS NULL OR e.source_type = 'manual') AND e.reverses_entry_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reverses_entry_id = e.id)
       AND lower(btrim(coalesce(e.memo, ''))) NOT LIKE $5 || '%'
       AND ($2::date IS NULL OR e.entry_date >= $2::date) AND ($3::date IS NULL OR e.entry_date <= $3::date)
       AND ($4 = '' OR position(lower($4) in lower(coalesce(e.memo, ''))) > 0)
     ORDER BY e.entry_date, e.created_at
     LIMIT $6`, [companyId, from, to, q, OPENING_PREFIX, cap + 1]);
  return { entries: rows.slice(0, cap) as Candidate[], more: rows.length > cap };
}

export interface ReverseManyInput { ids?: unknown; date?: unknown; sameDate?: unknown; reason?: unknown; check?: unknown }
/** `ok` and `problems` answer a check; `reversed` and `ids` (the new entries) answer a run. A run that finds a problem does not return: it refuses. */
export interface ReverseManyResult { ok: boolean; problems: Problem[]; reversed: number; ids: string[] }

/**
 * Looks at every entry first. With `check` it only answers `{ ok, problems }`; without it, any problem refuses the whole part (nothing reversed) and otherwise
 * each entry is reversed, on `date` or, with `sameDate`, on its own date.
 */
export async function reverseMany(db: Db, companyId: string, input: ReverseManyInput): Promise<ReverseManyResult> {
  const raw = Array.isArray(input.ids) ? input.ids : [];
  if (raw.length < 1 || raw.length > MAX_PART) bad(`Send between 1 and ${MAX_PART} entries at a time.`, 'err.reverseManyCount', [String(MAX_PART)]);
  if (raw.some((x) => typeof x !== 'string' || !UUID.test(x))) bad('Some values are not in the right format.', 'err.format');
  const ids = [...new Set((raw as string[]).map((x) => x.toLowerCase()))];
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!reason || reason.length > 200) bad('Say why, in up to 200 characters.', 'err.reverseManyReason');
  const sameDate = input.sameDate === true || input.sameDate === 'true';
  const todayIs = await companyToday(db, companyId);
  let one = '';
  if (!sameDate) {
    one = String(input.date ?? '').trim();
    if (!realDate(one)) bad('Enter the date.', 'err.date');
    if (one > todayIs) bad('A reversal cannot be dated in the future.', 'err.reverseManyFuture');
  }
  // Two people reversing at once must not both pass the check for the same entry.
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`reverse-many:${companyId}`]);
  const found = new Map((await db.query(
    `SELECT e.id, e.entry_date::text AS date, e.memo, e.source_type AS "sourceType", e.reverses_entry_id IS NOT NULL AS "isReversal",
            EXISTS (SELECT 1 FROM journal_entries r WHERE r.reverses_entry_id = e.id) AS reversed
     FROM journal_entries e WHERE e.company_id = $1 AND e.id = ANY($2::uuid[])`, [companyId, ids])).rows.map((r) => [String(r.id), r]));
  const lockedDay = new Map<string, boolean>();
  const isLocked = async (d: string) => {
    if (!lockedDay.has(d)) lockedDay.set(d, (await db.query(`SELECT 1 FROM periods WHERE company_id = $1 AND $2::date BETWEEN start_date AND end_date AND locked_at IS NOT NULL`, [companyId, d])).rows.length > 0);
    return lockedDay.get(d)!;
  };
  const problems: Problem[] = [];
  const todo: { id: string; date: string; memo: string | null }[] = [];
  for (const id of ids) {
    const e = found.get(id);
    const day = e ? (sameDate ? String(e.date) : one) : '';
    const key = !e ? 'err.notFound'
      : e.isReversal ? 'err.reverseManyIsReversal'
      : e.reversed ? 'err.reverseManyAlready'
      : e.sourceType && e.sourceType !== 'manual' ? 'err.reverseSystemEntry'
      : isOpening(e.memo) ? 'err.reverseManyOpening'
      : day < String(e.date) ? 'err.reverseManyBefore'
      : day > todayIs ? 'err.reverseManyFuture'
      : await isLocked(day) ? 'err.reverseManyLocked'
      : null;
    if (key) problems.push({ id, key }); else todo.push({ id, date: day, memo: e!.memo as string | null });
  }
  if (input.check === true) return { ok: problems.length === 0, problems, reversed: 0, ids: [] };
  if (problems.length) bad('Some entries cannot be reversed, so none of this part was.', 'err.reverseManyProblems', problems.map((p) => `${p.id}|${p.key}`));
  const made: string[] = [];
  for (const t of todo) made.push(await reverseEntry(db, t.id, t.date, `Reversal of ${t.memo ?? t.id} · ${reason}`.slice(0, 500)));
  return { ok: true, problems: [], reversed: made.length, ids: made };
}
