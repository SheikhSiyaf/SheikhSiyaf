// Edit a posted record (phase 1: manual journal entries, expenses, supplier bills, bank bookings).
// A posted record is never changed. "Edit" reverses the original and posts the corrected one in the same step (the same database
// transaction), then links the two: the old one reads "replaced by", the new one "replaces". The reversal is dated the day of the
// original when that month is open and today when it is closed, so a closed month never changes. Everything is in the audit log.
import type { Db } from '../db/session.js';
import { checkEntry, postEntry, reverseEntry, type EntryInput } from '../ledger/ledger.js';
import { HttpError } from '../api/errors.js';
import * as S from './documentsService.js';
import { bookLine, type BookInput } from './bankService.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
const notFound = (): never => { throw new HttpError(404, 'Not found.', 'err.notFound'); };
const today = () => new Date().toISOString().slice(0, 10);

/** The day a correction reverses the original on: the original's own day while that month is open, otherwise today. */
async function reversalDay(db: Db, companyId: string, entryDate: string): Promise<string> {
  const closed = (await db.query(
    `SELECT 1 FROM periods WHERE company_id = $1 AND $2::date BETWEEN start_date AND end_date AND locked_at IS NOT NULL`, [companyId, entryDate])).rowCount === 1;
  return closed ? today() : entryDate;
}

// ------------------------------------------------------------------ journal entries
export type EditEntryInput = Omit<EntryInput, 'companyId' | 'sourceType' | 'sourceId' | 'replacesEntryId'>;

/** Edits a hand-made journal entry: the original is reversed and the corrected entry is posted. Entries made by a document or payment are edited on their own screen. */
export async function editJournalEntry(db: Db, entryId: string, input: EditEntryInput): Promise<{ id: string; reversalId: string }> {
  const { rows } = await db.query(
    `SELECT e.company_id, e.entry_date::text AS date, e.memo, e.source_type, e.reverses_entry_id,
            (SELECT r.id FROM journal_entries r WHERE r.reverses_entry_id = e.id) AS reversed_by
       FROM journal_entries e WHERE e.id = $1`, [entryId]);
  const e = rows[0] ?? notFound();
  if (e.source_type && e.source_type !== 'manual') {
    throw new HttpError(409, 'This entry was made by a document, payment or bank booking, so it is edited on that screen.', 'err.editSystemEntry');
  }
  if (e.reverses_entry_id) bad('A reversal cannot be edited. Post a new entry instead.', 'err.editReversal');
  if (e.reversed_by) bad('This entry has already been reversed or replaced.', 'err.editAlreadyReversed');
  const entry: EntryInput = { ...input, companyId: e.company_id, sourceType: 'manual', replacesEntryId: entryId };
  let problems: string[];
  try { problems = checkEntry(entry); } catch { return bad('Amounts must be numbers with at most 2 decimals.', 'err.amountFormat'); }
  if (problems.length) throw new HttpError(400, problems[0]!, undefined, problems);
  const reversalId = await reverseEntry(db, entryId, await reversalDay(db, e.company_id, e.date), `Edited: reversal of ${e.memo ?? entryId}`);
  const id = await postEntry(db, entry);
  return { id, reversalId };
}

// ------------------------------------------------------------------ expenses and supplier bills
/** Reverses a recorded expense or bill and marks it voided (what a replaced document is). Returns the reversing entry. */
async function voidForReplacement(db: Db, d: { id: string; company_id: string; journal_entry_id: string; entry_date: string; number: string | null }): Promise<string> {
  const rev = await reverseEntry(db, d.journal_entry_id, await reversalDay(db, d.company_id, d.entry_date), `Edited ${d.number ?? ''}`.trim());
  await db.query(`UPDATE documents SET status = 'voided', voided_at = now(), void_entry_id = $2 WHERE id = $1`, [d.id, rev]);
  return rev;
}

/** Why a recorded expense or bill cannot be edited yet, in plain words (null when it can). */
async function blocker(db: Db, d: { id: string; type: string }): Promise<{ message: string; key: string } | null> {
  if (d.type === 'bill') {
    if ((await db.query(`SELECT 1 FROM payment_allocations a JOIN payments p ON p.id = a.payment_id WHERE a.document_id = $1 AND p.voided_at IS NULL`, [d.id])).rowCount) {
      return { message: 'This bill has a payment. Void the payment first, then edit the bill.', key: 'err.editHasPayment' };
    }
    if ((await db.query(`SELECT 1 FROM documents x WHERE x.original_id = $1 AND x.status = 'issued'`, [d.id])).rowCount) {
      return { message: 'This bill has a credit or debit note. Edit it only after those are gone, or make a new credit note.', key: 'err.editHasNotes' };
    }
  }
  if ((await db.query(`SELECT 1 FROM prepaid_schedule WHERE document_id = $1`, [d.id])).rowCount) {
    return { message: 'This cost is spread over months. Void it and record it again to change it.', key: 'err.editSpread' };
  }
  return null;
}

/** Edits a recorded expense or supplier bill: the original is voided (reversed) and the corrected one is recorded in its place. Returns the new document. */
export async function correctDocument(db: Db, id: string, input: S.DocumentInput): Promise<{ id: string }> {
  const { rows } = await db.query(
    `SELECT d.id, d.company_id, d.type, d.status, d.number, d.journal_entry_id, e.entry_date::text AS entry_date
       FROM documents d LEFT JOIN journal_entries e ON e.id = d.journal_entry_id WHERE d.id = $1 FOR UPDATE OF d`, [id]);
  const d = rows[0] ?? notFound();
  if (d.type !== 'expense' && d.type !== 'bill') bad('Only expenses and supplier bills can be edited here for now. Use a credit note for the rest.', 'err.editType');
  if (d.status === 'voided') bad('This one has already been replaced.', 'err.editAlreadyReplaced');
  if (d.status !== 'issued') bad('Only recorded documents are edited this way. Edit the draft directly.', 'err.editNotIssued');
  const stop = await blocker(db, d);
  if (stop) throw new HttpError(400, stop.message, stop.key);
  // Bank statement lines matched to the original's bank entry move over to the corrected one when it still fits, otherwise they go back to unmatched.
  const matched = (await db.query(
    `SELECT l.id, l.amount::text AS amount, l.bank_account_id, (l.booked_entry_id = $1) AS booked
       FROM bank_statement_lines l JOIN journal_lines jl ON jl.id = l.journal_line_id WHERE jl.entry_id = $1`, [d.journal_entry_id])).rows;
  await voidForReplacement(db, d);
  const newId = await S.saveDraft(db, d.company_id, { ...input, type: d.type, originalId: null });
  await db.query('UPDATE documents SET replaces_document_id = $2 WHERE id = $1', [newId, id]);
  await S.issueDocument(db, newId);
  const entryId = (await db.query('SELECT journal_entry_id FROM documents WHERE id = $1', [newId])).rows[0].journal_entry_id as string;
  for (const l of matched) {
    const amount = String(l.amount).replace('-', '');
    const side = String(l.amount).startsWith('-') ? 'credit' : 'debit';
    const target = (await db.query(
      `SELECT jl.id FROM journal_lines jl JOIN bank_accounts b ON b.account_id = jl.account_id
        WHERE jl.entry_id = $1 AND b.id = $2 AND jl.${side} = $3 LIMIT 1`, [entryId, l.bank_account_id, amount])).rows[0];
    if (target) await db.query('UPDATE bank_statement_lines SET journal_line_id = $2, booked_entry_id = CASE WHEN $3::boolean THEN $4::uuid ELSE booked_entry_id END WHERE id = $1', [l.id, target.id, l.booked, entryId]);
    else await db.query(`UPDATE bank_statement_lines SET status = 'open' WHERE id = $1`, [l.id]);
  }
  return { id: newId };
}

// ------------------------------------------------------------------ bank bookings
/** Changes how a statement line was booked from the Bank screen: the earlier booking is reversed (or its expense voided) and the line is booked again with the new details. */
export async function rebookBankLine(db: Db, lineId: string, b: BookInput): Promise<string> {
  const { rows } = await db.query(
    `SELECT id, company_id, status, booked_entry_id FROM bank_statement_lines WHERE id = $1 FOR UPDATE`, [lineId]);
  const line = rows[0] ?? notFound();
  if (line.status !== 'matched' || !line.booked_entry_id) {
    bad('Only a line booked from this screen can be changed here. For a payment, void the payment; for a line matched to a document, unmatch it first.', 'err.rebookNotBooked');
  }
  const old = (await db.query(
    `SELECT e.id, e.entry_date::text AS date, (SELECT r.id FROM journal_entries r WHERE r.reverses_entry_id = e.id) AS reversed_by,
            d.id AS doc_id, d.status AS doc_status, d.number AS doc_number
       FROM journal_entries e LEFT JOIN documents d ON d.journal_entry_id = e.id AND d.type = 'expense' WHERE e.id = $1`, [line.booked_entry_id])).rows[0] ?? notFound();
  if (old.reversed_by) bad('This booking has already been reversed.', 'err.editAlreadyReversed');
  await db.query(`UPDATE bank_statement_lines SET status = 'open' WHERE id = $1`, [lineId]);   // the match and the booking mark are cleared by the database
  if (old.doc_id) {
    await voidForReplacement(db, { id: old.doc_id, company_id: line.company_id, journal_entry_id: old.id, entry_date: old.date, number: old.doc_number });
  } else {
    await reverseEntry(db, old.id, await reversalDay(db, line.company_id, old.date), 'Edited bank booking');
  }
  return bookLine(db, lineId, { ...b, remember: null, replacesEntryId: old.id, replacesDocumentId: old.doc_id ?? null });
}
