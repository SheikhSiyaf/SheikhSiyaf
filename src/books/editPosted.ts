// Edit a posted record (phase 1: manual journal entries, expenses, supplier bills, bank bookings).
// Posted ledger entries are never changed. "Edit" reverses the original entry and posts the corrected one in the same database transaction and links the two.
// A manual journal entry is replaced by a new entry; an expense or supplier bill is edited in place and keeps its number, with the earlier version kept as history (0186). The reversal is dated the day of the
// original when that month is open and today when it is closed, so a closed month never changes. Everything is in the audit log.
import type { Db } from '../db/session.js';
import { checkEntry, postEntry, reverseEntry, type EntryInput } from '../ledger/ledger.js';
import { HttpError } from '../api/errors.js';
import * as S from './documentsService.js';
import * as I from './inventoryService.js';
import { bookLine, type BookInput } from './bankService.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
const notFound = (): never => { throw new HttpError(404, 'Not found.', 'err.notFound'); };
const today = () => new Date().toISOString().slice(0, 10);

/** The day a correction reverses the original on: the original's own day while that month is open, otherwise today. */
export async function reversalDay(db: Db, companyId: string, entryDate: string): Promise<string> {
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
  if (d.type === 'bill' || d.type === 'supplier_credit') {
    if ((await db.query(`SELECT 1 FROM payment_allocations a JOIN payments p ON p.id = a.payment_id WHERE a.document_id = $1 AND p.voided_at IS NULL`, [d.id])).rowCount) {
      return d.type === 'bill'
        ? { message: 'This bill has a payment. Void the payment first, then edit the bill.', key: 'err.editHasPayment' }
        : { message: 'A refund is recorded against this supplier credit. Void the refund first, then edit the credit.', key: 'err.editHasRefund' };
    }
  }
  if (d.type === 'bill' && (await db.query(`SELECT 1 FROM documents x WHERE x.original_id = $1 AND x.status = 'issued'`, [d.id])).rowCount) {
    return { message: 'This bill has a credit or debit note. Edit it only after those are gone, or make a new credit note.', key: 'err.editHasNotes' };
  }
  if ((await db.query(`SELECT 1 FROM prepaid_schedule WHERE document_id = $1`, [d.id])).rowCount) {
    return { message: 'This cost is spread over months. Void it and record it again to change it.', key: 'err.editSpread' };
  }
  return null;
}

/** Reverses a recorded expense or bill's entry and reopens the document inside this transaction, keeping its number (migration 0186). The earlier version is stored as history by the database. */
async function reopen(db: Db, d: { id: string; company_id: string; journal_entry_id: string; entry_date: string; number: string | null }): Promise<{ number: string; oldEntryId: string }> {
  const rev = await reverseEntry(db, d.journal_entry_id, await reversalDay(db, d.company_id, d.entry_date), `Edited ${d.number ?? ''}`.trim());
  const number = (await db.query('SELECT begin_document_edit($1, $2) AS n', [d.id, rev])).rows[0].n as string;
  return { number, oldEntryId: d.journal_entry_id };
}

/** Edits a sent quotation or purchase order in place (0191). Nothing is posted for either, so nothing moves in the books: the version being replaced is stored
 *  as history, the details are saved again, and the number and status stay as they were. One transaction: if anything is refused, nothing has changed. */
async function editUnposted(db: Db, d: { id: string; company_id: string; type: string; status: string }, input: S.DocumentInput): Promise<{ id: string }> {
  if (d.status === 'draft') bad('Only sent documents are edited this way. Edit the draft directly.', 'err.editNotIssued');
  if (d.type === 'quotation' && d.status === 'invoiced') bad('This quotation has been turned into an invoice, so it is no longer changed.', 'err.editQuoteInvoiced');
  if (d.type === 'purchase_order' && (d.status === 'billed' || d.status === 'cancelled')) bad('This purchase order has been billed or cancelled, so it is no longer changed.', 'err.editPoClosed');
  await db.query('SELECT begin_unposted_edit($1)', [d.id]);
  await S.saveDraft(db, d.company_id, { ...input, type: d.type as S.DocumentInput['type'], originalId: null }, d.id);
  await db.query('SELECT finish_unposted_edit($1)', [d.id]);
  return { id: d.id };
}

/** Edits a recorded expense, supplier bill or supplier credit in place: it keeps its number and its id. The entry it posted is reversed and the corrected entry replaces it, and the version
 *  it had is kept as read-only history (document_versions). All of it happens in one transaction: if anything is refused, nothing has changed. */
export async function correctDocument(db: Db, id: string, input: S.DocumentInput): Promise<{ id: string }> {
  const { rows } = await db.query(
    `SELECT d.id, d.company_id, d.type, d.status, d.number, d.journal_entry_id, e.entry_date::text AS entry_date
       FROM documents d LEFT JOIN journal_entries e ON e.id = d.journal_entry_id WHERE d.id = $1 FOR UPDATE OF d`, [id]);
  const d = rows[0] ?? notFound();
  if (d.type === 'quotation' || d.type === 'purchase_order') return editUnposted(db, d, input);
  if (d.type !== 'expense' && d.type !== 'bill' && d.type !== 'supplier_credit') bad('Tax invoices, credit notes and debit notes are never changed, because they are reported to the tax authority. Use a credit note to correct one.', 'err.editType');
  if (d.status === 'voided') bad('This one has already been replaced.', 'err.editAlreadyReplaced');
  if (d.status !== 'issued') bad('Only recorded documents are edited this way. Edit the draft directly.', 'err.editNotIssued');
  const stop = await blocker(db, d);
  if (stop) throw new HttpError(400, stop.message, stop.key);
  // Bank statement lines matched to the original's bank entry move over to the corrected one when it still fits, otherwise they go back to unmatched.
  const matched = (await db.query(
    `SELECT l.id, l.amount::text AS amount, l.bank_account_id, (l.booked_entry_id = $1) AS booked
       FROM bank_statement_lines l JOIN journal_lines jl ON jl.id = l.journal_line_id WHERE jl.entry_id = $1`, [d.journal_entry_id])).rows;
  const { number, oldEntryId } = await reopen(db, d);
  await S.saveDraft(db, d.company_id, { ...input, type: d.type, originalId: null }, id);
  await S.issueDocument(db, id, { number, replacesEntryId: oldEntryId });
  const entryId = (await db.query('SELECT journal_entry_id FROM documents WHERE id = $1', [id])).rows[0].journal_entry_id as string;
  for (const l of matched) {
    const amount = String(l.amount).replace('-', '');
    const side = String(l.amount).startsWith('-') ? 'credit' : 'debit';
    const target = (await db.query(
      `SELECT jl.id FROM journal_lines jl JOIN bank_accounts b ON b.account_id = jl.account_id
        WHERE jl.entry_id = $1 AND b.id = $2 AND jl.${side} = $3 LIMIT 1`, [entryId, l.bank_account_id, amount])).rows[0];
    if (target) await db.query('UPDATE bank_statement_lines SET journal_line_id = $2, booked_entry_id = CASE WHEN $3::boolean THEN $4::uuid ELSE booked_entry_id END WHERE id = $1', [l.id, target.id, l.booked, entryId]);
    else await db.query(`UPDATE bank_statement_lines SET status = 'open' WHERE id = $1`, [l.id]);
  }
  return { id };
}

// ------------------------------------------------------------------ goods received and goods delivered notes
/** Edits a posted goods received (GRN) or goods delivered (GDN) note in place (0192). It keeps its number and its id: the stock it moved is taken back exactly as it was posted,
 *  its entry on 1300 Inventory is reversed, and the corrected note is posted again under the same number with an entry that replaces the reversed one. The version it had is kept as
 *  read-only history. One transaction: if anything is refused (a closed month, a receipt already partly delivered, not enough stock for the new delivery), nothing has changed. */
export async function editNote(db: Db, id: string, input: I.NoteInput): Promise<{ id: string }> {
  const { rows } = await db.query(
    `SELECT n.id, n.company_id, n.type, n.status, n.adjustment, n.number, n.journal_entry_id, n.warehouse_id, n.note_date::text AS note_date
       FROM stock_notes n WHERE n.id = $1 FOR UPDATE`, [id]);
  const n = rows[0] ?? notFound();
  if (n.status !== 'posted') bad('Only a posted goods note is edited this way. Edit the draft directly.', 'err.editNotIssued');
  if (n.adjustment) bad('A stock adjustment is made by posting a stock count, so it is not edited here.', 'err.noteAdjustment');
  if ((await db.query(
    `SELECT 1 FROM counter_links WHERE stock_note_id = $1 UNION ALL SELECT 1 FROM restaurant_sales WHERE stock_note_id = $1`, [id])).rowCount) {
    bad('This note was made together with a sale or a bill, so it is not edited on its own.', 'err.noteLinked');
  }
  if (n.type === 'grn') {
    // Goods already delivered or used cannot be taken back: say which item, in plain words, before anything is touched.
    const used = (await db.query(
      `SELECT i.name, i.sku FROM stock_note_lines l JOIN items i ON i.id = l.item_id
         LEFT JOIN item_stock s ON s.item_id = l.item_id AND s.warehouse_id = $2
        WHERE l.note_id = $1 AND (coalesce(s.qty_on_hand, 0) < l.quantity OR coalesce(s.value_on_hand, 0) < l.value OR i.qty_on_hand < l.quantity OR i.value_on_hand < l.value
              OR (coalesce(s.qty_on_hand, 0) = l.quantity AND coalesce(s.value_on_hand, 0) <> l.value))
        ORDER BY l.line_no LIMIT 1`, [id, n.warehouse_id])).rows[0];
    if (used) bad(`Part of what this note received of ${used.name} (${used.sku}) has already been delivered or used, so it cannot be taken back. Edit the later notes first, or record a new note.`, 'err.noteReceiptUsed');
  }
  const reversal = n.journal_entry_id
    ? await reverseEntry(db, n.journal_entry_id, await reversalDay(db, n.company_id, n.note_date), `Edited ${n.number}`)
    : null;
  await db.query('SELECT begin_note_edit($1, $2)', [id, reversal]);
  await I.saveNoteDraft(db, n.company_id, { ...input, type: n.type }, id);
  await I.postNote(db, id, { number: n.number, replacesEntryId: n.journal_entry_id });
  return { id };
}

// ------------------------------------------------------------------ payments received and made (0193)
/** Edits a posted payment in place: its entry is reversed (on the original day while that month is open, otherwise today), the old row is replaced, and the corrected payment is recorded again
 *  under the same number with an entry that replaces the reversed one. One transaction: if anything is refused, nothing has changed. The row's id is new (a payment row is never changed); the
 *  earlier version stays as History. Refunds, advance receipts, payments made together with a sale or under an approval, and claims are not edited this way. */
export async function correctPayment(db: Db, id: string, input: S.PaymentInput): Promise<{ id: string }> {
  const { rows } = await db.query(
    `SELECT p.id, p.company_id, p.direction, p.number, p.is_refund, p.is_advance, p.journal_entry_id, p.payment_date::text AS date, p.voided_at, p.approval_request_id
       FROM payments p WHERE p.id = $1 FOR UPDATE`, [id]);
  const p = rows[0] ?? notFound();
  if (p.voided_at) bad('This payment has been voided or replaced, so it is not edited.', 'err.editAlreadyReversed');
  if (p.is_refund) bad('A refund is not edited this way. Void it and record it again.', 'err.paymentRefund');
  if (p.is_advance) bad('An advance receipt is not edited this way.', 'err.paymentAdvance');
  if (p.approval_request_id || (await db.query(
    `SELECT 1 FROM restaurant_sales WHERE payment_id = $1 UNION ALL SELECT 1 FROM counter_links WHERE payment_id = $1
     UNION ALL SELECT 1 FROM online_payments WHERE payment_id = $1 UNION ALL SELECT 1 FROM booking_deposits WHERE payment_id = $1`, [id])).rowCount) {
    bad('This payment was made together with a sale or under an approval, so it is not edited on its own.', 'err.paymentLinked');
  }
  if ((await db.query(`SELECT 1 FROM payment_allocations a JOIN documents d ON d.id = a.document_id WHERE a.payment_id = $1 AND d.type = 'claim'`, [id])).rowCount) {
    bad('A payment of a claim is not edited this way.', 'err.paymentLinked');
  }
  // A line of a bank statement matched to this payment's entry would be left pointing at a reversed entry: unmatch it first.
  if ((await db.query(
    `SELECT 1 FROM bank_statement_lines s JOIN journal_lines jl ON jl.id = s.journal_line_id WHERE jl.entry_id = $1 AND s.status = 'matched'`, [p.journal_entry_id])).rowCount) {
    bad('This payment is matched to a line of a bank statement. Unmatch the line on the Bank screen first, then edit the payment.', 'err.paymentBankMatched');
  }
  const reversal = await reverseEntry(db, p.journal_entry_id, await reversalDay(db, p.company_id, p.date), `Edited ${p.number}`);
  const number = (await db.query('SELECT begin_payment_edit($1, $2) AS number', [id, reversal])).rows[0].number as string;
  const newId = await S.recordPayment(db, p.company_id, { ...input, direction: p.direction, refund: false, advance: false, approvalRequestId: undefined },
    { number, replacesPaymentId: id, replacesEntryId: p.journal_entry_id });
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
    // An expense that is booked again as an expense is edited in place: same number. Booked as anything else, the expense is voided and the line is booked as a plain entry.
    const target = (await db.query(`SELECT type FROM accounts WHERE id = $1 AND company_id = $2`, [b.accountId, line.company_id])).rows[0];
    const money = (await db.query(`SELECT amount::text AS a FROM bank_statement_lines WHERE id = $1`, [lineId])).rows[0].a as string;
    if (old.doc_status === 'issued' && target?.type === 'expense' && money.startsWith('-')) {
      const { number, oldEntryId } = await reopen(db, { id: old.doc_id, company_id: line.company_id, journal_entry_id: old.id, entry_date: old.date, number: old.doc_number });
      return bookLine(db, lineId, { ...b, remember: null, inPlace: { docId: old.doc_id, number, replacesEntryId: oldEntryId } });
    }
    await voidForReplacement(db, { id: old.doc_id, company_id: line.company_id, journal_entry_id: old.id, entry_date: old.date, number: old.doc_number });
  } else {
    await reverseEntry(db, old.id, await reversalDay(db, line.company_id, old.date), 'Edited bank booking');
  }
  return bookLine(db, lineId, { ...b, remember: null, replacesEntryId: old.id, replacesDocumentId: old.doc_id ?? null });
}
