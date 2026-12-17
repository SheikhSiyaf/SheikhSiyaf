// Bad debts, phase 1 (db/migrations/0175): writing off an amount a customer will not pay.
//
// A write-off posts Dr Bad debts / Cr Receivables, with the customer on the receivables line so the statement and balance carry it, and it
// lowers what each invoice it is allocated to still owes (document_amount_due), so the open list, the ageing and the ledger agree. The tax
// invoice itself is not touched: no credit note, nothing sent to ZATCA. The output VAT stays declared; the VAT inside each written-off amount
// is only RECORDED per invoice, for the VAT relief a later phase will handle once its conditions are confirmed.
//
// A posted write-off is never edited. A mistake is reversed; money that arrives later is a recovery (Dr bank / Cr Bad debts).
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { divRoundHalfUp, fromMinor, toMinor } from '../money.js';
import { postEntry, reverseEntry } from '../ledger/ledger.js';
import { nextNumber } from './documentsService.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
const notFound = (): never => { throw new HttpError(404, 'Not found.', 'err.notFound'); };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const today = () => new Date().toISOString().slice(0, 10);

export const WRITE_OFF_REASONS = ['insolvent', 'untraceable', 'disputed', 'settlement', 'uneconomic', 'legal', 'other'] as const;
export type WriteOffReason = typeof WRITE_OFF_REASONS[number];
const REASON_TEXT: Record<WriteOffReason, string> = {
  insolvent: 'customer insolvent', untraceable: 'customer cannot be traced', disputed: 'disputed and not recoverable', settlement: 'settlement below the invoice',
  uneconomic: 'too small to pursue', legal: 'legal action failed', other: 'other',
};

const amountOf = (v: unknown): bigint => {
  try { const m = toMinor(String(v ?? '').replace(/,/g, '').trim()); if (m > 0n) return m; } catch { /* below */ }
  return bad('Enter the amount in numbers, above 0, with at most 2 decimals.', 'err.amount');
};
/** Today in the company's own timezone: after 21:00 UTC it is already tomorrow in Riyadh, and an invoice issued "today" there must be writable-off today. */
const companyToday = async (db: Db, companyId: string): Promise<string> =>
  (await db.query(`SELECT (now() AT TIME ZONE coalesce(nullif(timezone, ''), 'Asia/Riyadh'))::date::text AS d FROM companies WHERE id = $1`, [companyId])).rows[0]?.d ?? today();
const dateOf = (v: unknown, todayIs: string): string => {
  const d = String(v ?? '').trim();
  if (!DATE.test(d) || Number.isNaN(Date.parse(`${d}T00:00:00Z`))) bad('Enter the date.', 'err.date');
  if (d > todayIs) bad('A write-off cannot be dated in the future.', 'err.writeOffFuture');
  return d;
};

export interface WriteOffInput {
  contactId: string;
  date: string;
  reason: string;
  note?: string;
  /** What to write off, spread over the customer's open invoices oldest-due first. Give this or allocations. */
  amount?: string;
  /** Or exactly which invoices, and how much of each. */
  allocations?: { documentId: string; amount: string }[];
  expenseAccountId?: string;
  costCentreId?: string | null;
}

interface OpenInvoice { id: string; number: string | null; issueDate: string; dueDate: string | null; grossTotal: string; vatTotal: string; amountDue: string; vatInDue: string }

/** The customer's invoices that can still be written off, oldest due first, with the VAT inside what is open. */
export async function openForWriteOff(db: Db, companyId: string, contactId: string): Promise<OpenInvoice[]> {
  const { rows } = await db.query(
    `SELECT d.id, d.number, d.issue_date::text AS "issueDate", d.due_date::text AS "dueDate", d.gross_total::text AS "grossTotal", d.vat_total::text AS "vatTotal",
            document_amount_due(d.id)::numeric(18,2)::text AS "amountDue",
            (d.vat_total - coalesce((SELECT sum(x.vat_amount) FROM write_off_allocations x JOIN write_offs o ON o.id = x.write_off_id
                                      WHERE x.document_id = d.id AND o.reversed_at IS NULL), 0))::numeric(18,2)::text AS "vatInDue"
     FROM documents d
     WHERE d.company_id = $1 AND d.contact_id = $2 AND d.type = 'invoice' AND d.status = 'issued' AND NOT d.is_advance AND d.currency IS NULL
       AND document_amount_due(d.id) > 0
     ORDER BY coalesce(d.due_date, d.issue_date), d.issue_date, d.id`, [companyId, contactId]);
  return rows;
}

/** The VAT inside a written-off amount of one invoice: the whole remaining VAT when the rest of the invoice goes, else pro rata (never more than is left). */
function vatShare(amount: bigint, due: bigint, grossTotal: bigint, vatTotal: bigint, vatTaken: bigint): bigint {
  const left = vatTotal - vatTaken;
  if (left <= 0n || grossTotal <= 0n) return 0n;
  if (amount >= due) return left;
  const share = divRoundHalfUp(amount * vatTotal, grossTotal);
  return share > left ? left : share;
}

export async function recordWriteOff(db: Db, companyId: string, x: WriteOffInput): Promise<string> {
  const date = dateOf(x.date, await companyToday(db, companyId));
  const reason = String(x.reason ?? '').trim() as WriteOffReason;
  if (!WRITE_OFF_REASONS.includes(reason)) bad('Choose the reason for the write-off.', 'err.writeOffReason');
  const note = String(x.note ?? '').trim();
  if (reason === 'other' && !note) bad('Add a note that explains the reason.', 'err.writeOffNote');
  if (!x.contactId) bad('Choose the customer.', 'err.contact');

  const cust = (await db.query('SELECT id, is_customer, is_employee FROM contacts WHERE id = $1 AND company_id = $2', [x.contactId, companyId])).rows[0];
  if (!cust || !cust.is_customer || cust.is_employee) bad('A write-off is made against a customer.', 'err.writeOffCustomer');

  // which invoices, and how much of each
  const open = await openForWriteOff(db, companyId, x.contactId);
  const byId = new Map(open.map((d) => [d.id, d]));
  let picks: { doc: OpenInvoice; amount: bigint }[] = [];
  if (x.allocations !== undefined && x.allocations !== null) {
    if (!Array.isArray(x.allocations) || x.allocations.length === 0) bad('Choose the invoices to write off.', 'err.writeOffNone');
    const seen = new Set<string>();
    for (const a of x.allocations) {
      const amount = amountOf(a?.amount);
      if (seen.has(a.documentId)) bad('An invoice is listed twice.', 'err.writeOffTwice');
      seen.add(a.documentId);
      let doc = byId.get(a.documentId);
      if (!doc) {
        // say why: someone else's, not an invoice, not issued, another currency, or already settled
        const d = (await db.query(`SELECT contact_id, type, status, currency, is_advance, document_amount_due(id)::text AS due FROM documents WHERE id = $1 AND company_id = $2`, [a.documentId, companyId])).rows[0];
        if (!d) notFound();
        if (d.contact_id !== x.contactId) bad("That invoice belongs to a different customer.", 'err.writeOffOtherCustomer');
        if (d.type !== 'invoice' || d.status !== 'issued' || d.is_advance) bad('Only an issued invoice to a customer can be written off.', 'err.writeOffNotInvoice');
        if (d.currency) bad("An invoice in another currency cannot be written off yet; only invoices in the company's own currency.", 'err.writeOffCurrency');
        bad('That invoice owes nothing, so there is nothing to write off.', 'err.writeOffNothingDue');
      }
      doc = doc!;
      if (amount > toMinor(doc.amountDue)) bad(`The invoice owes only ${doc.amountDue}, so more than that cannot be written off.`, 'err.writeOffTooMuch');
      picks.push({ doc, amount });
    }
  } else {
    let left = amountOf(x.amount);
    const owed = open.reduce((s, d) => s + toMinor(d.amountDue), 0n);
    if (left > owed) bad(`The customer owes only ${fromMinor(owed)} on open invoices, so more than that cannot be written off.`, 'err.writeOffTooMuch');
    for (const doc of open) {
      if (left <= 0n) break;
      const take = left < toMinor(doc.amountDue) ? left : toMinor(doc.amountDue);
      picks.push({ doc, amount: take }); left -= take;
    }
  }
  for (const p of picks) if (date < p.doc.issueDate) bad('A write-off cannot be dated before the invoice was issued.', 'err.writeOffBeforeIssue');
  picks = picks.filter((p) => p.amount > 0n);
  if (picks.length === 0) bad('Choose the invoices to write off.', 'err.writeOffNone');

  const total = picks.reduce((s, p) => s + p.amount, 0n);
  const vats = picks.map((p) => vatShare(p.amount, toMinor(p.doc.amountDue), toMinor(p.doc.grossTotal), toMinor(p.doc.vatTotal), toMinor(p.doc.vatTotal) - toMinor(p.doc.vatInDue)));
  const vatTotal = vats.reduce((s, v) => s + v, 0n);

  // where the loss goes: the account chosen, else the company's "Bad debts"
  let expense = x.expenseAccountId;
  if (expense) {
    const a = (await db.query('SELECT type FROM accounts WHERE id = $1 AND company_id = $2', [expense, companyId])).rows[0];
    if (!a || a.type !== 'expense') bad("Choose one of this company's expense accounts for the bad debt.", 'err.writeOffExpense');
  } else {
    expense = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND name = 'Bad debts' AND type = 'expense' ORDER BY code LIMIT 1`, [companyId])).rows[0]?.id;
    if (!expense) bad('The chart of accounts has no "Bad debts" account.', 'err.chart');
  }
  const recv = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '1100'`, [companyId])).rows[0]?.id;
  if (!recv) bad('The chart of accounts has no receivables account (1100).', 'err.chart');

  // and the cost centre: the one chosen, the one all the invoices' lines share, else Head office
  let cc: string | null = x.costCentreId || null;
  if (!cc) {
    const shared = (await db.query(
      `SELECT DISTINCT cost_centre_id FROM document_lines WHERE document_id = ANY ($1::uuid[])`, [picks.map((p) => p.doc.id)])).rows.map((r) => r.cost_centre_id as string | null);
    if (shared.length === 1 && shared[0]) cc = shared[0];
  }
  if (!cc) {
    cc = (await db.query(
      `SELECT id FROM cost_centres WHERE company_id = $1 ORDER BY (lower(name) = 'head office') DESC, (kind = 'branch' AND parent_id IS NULL) DESC, name, id LIMIT 1`, [companyId])).rows[0]?.id ?? null;
  }

  const id = (await db.query('SELECT gen_random_uuid() AS id')).rows[0].id as string;
  const number = await nextNumber(db, companyId, 'write_off', 'WO-');
  const entryId = await postEntry(db, { companyId, entryDate: date, sourceType: 'write_off', sourceId: id,
    memo: `Write-off ${number}: ${REASON_TEXT[reason]}`,
    lines: [{ accountId: expense!, costCentreId: cc, debit: fromMinor(total) }, { accountId: recv, costCentreId: cc, contactId: x.contactId, credit: fromMinor(total) }] });
  await db.query(
    `INSERT INTO write_offs (id, company_id, number, contact_id, write_off_date, reason, note, amount, vat_amount, expense_account_id, cost_centre_id, journal_entry_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [id, companyId, number, x.contactId, date, reason, note || null, fromMinor(total), fromMinor(vatTotal), expense, cc, entryId]);
  for (let i = 0; i < picks.length; i++) {
    await db.query(`INSERT INTO write_off_allocations (write_off_id, company_id, document_id, amount, vat_amount) VALUES ($1,$2,$3,$4,$5)`,
      [id, companyId, picks[i]!.doc.id, fromMinor(picks[i]!.amount), fromMinor(vats[i]!)]);
  }
  return id;
}

export async function getWriteOff(db: Db, id: string) {
  const w = (await db.query(
    `SELECT o.id, o.company_id AS "companyId", o.number, o.contact_id AS "contactId", c.name AS "contactName", c.name_ar AS "contactNameAr",
            o.write_off_date::text AS date, o.reason, o.note, o.amount::text AS amount, o.vat_amount::text AS "vatAmount",
            o.expense_account_id AS "expenseAccountId", o.cost_centre_id AS "costCentreId", o.journal_entry_id AS "journalEntryId",
            o.reverse_entry_id AS "reverseEntryId", o.reverse_reason AS "reverseReason", o.reversed_at AS "reversedAt",
            CASE WHEN o.reversed_at IS NULL THEN 'posted' ELSE 'reversed' END AS status,
            coalesce((SELECT sum(r.amount) FROM write_off_recoveries r WHERE r.write_off_id = o.id AND r.voided_at IS NULL), 0)::numeric(18,2)::text AS recovered
     FROM write_offs o JOIN contacts c ON c.id = o.contact_id WHERE o.id = $1`, [id])).rows[0] ?? notFound();
  const allocations = (await db.query(
    `SELECT a.document_id AS "documentId", d.number AS "documentNumber", a.amount::text AS amount, a.vat_amount::text AS "vatAmount"
     FROM write_off_allocations a JOIN documents d ON d.id = a.document_id WHERE a.write_off_id = $1 ORDER BY d.issue_date, d.number`, [id])).rows;
  const recoveries = (await db.query(
    `SELECT id, number, recovery_date::text AS date, amount::text AS amount, account_id AS "accountId", reference, (voided_at IS NOT NULL) AS voided
     FROM write_off_recoveries WHERE write_off_id = $1 ORDER BY created_at, number`, [id])).rows;
  return { ...w, allocations, recoveries };
}

export async function listWriteOffs(db: Db, companyId: string, q: { contactId?: string; status?: string }) {
  const { rows } = await db.query(
    `SELECT o.id, o.number, o.write_off_date::text AS date, o.contact_id AS "contactId", c.name AS "contactName", c.name_ar AS "contactNameAr", o.reason,
            o.amount::text AS amount, o.vat_amount::text AS "vatAmount",
            CASE WHEN o.reversed_at IS NULL THEN 'posted' ELSE 'reversed' END AS status,
            coalesce((SELECT sum(r.amount) FROM write_off_recoveries r WHERE r.write_off_id = o.id AND r.voided_at IS NULL), 0)::numeric(18,2)::text AS recovered
     FROM write_offs o JOIN contacts c ON c.id = o.contact_id
     WHERE o.company_id = $1 AND ($2::uuid IS NULL OR o.contact_id = $2)
       AND ($3::text IS NULL OR (o.reversed_at IS NULL) = ($3 = 'posted'))
     ORDER BY o.write_off_date DESC, o.number DESC`, [companyId, q.contactId || null, q.status === 'posted' || q.status === 'reversed' ? q.status : null]);
  return rows;
}

/** The write-offs an invoice has, newest first, for the invoice screen. */
export async function writeOffsOfDocument(db: Db, documentId: string) {
  const { rows } = await db.query(
    `SELECT o.id, o.number, a.amount::text AS amount, o.write_off_date::text AS date, o.reason, (o.reversed_at IS NOT NULL) AS reversed
     FROM write_off_allocations a JOIN write_offs o ON o.id = a.write_off_id WHERE a.document_id = $1 ORDER BY o.write_off_date DESC, o.number DESC`, [documentId]);
  return rows;
}

export async function reverseWriteOff(db: Db, id: string, date: string, reason: string): Promise<void> {
  const w = (await db.query('SELECT id, company_id, journal_entry_id, reversed_at, write_off_date::text AS d FROM write_offs WHERE id = $1 FOR UPDATE', [id])).rows[0] ?? notFound();
  if (w.reversed_at) bad('This write-off has already been reversed.', 'err.writeOffReversed');
  const why = String(reason ?? '').trim();
  if (!why) bad('Say why the write-off is reversed.', 'err.writeOffReverseWhy');
  const day = DATE.test(String(date ?? '')) ? String(date) : await companyToday(db, w.company_id);
  if (day < w.d) bad('The reversal cannot be dated before the write-off.', 'err.writeOffBeforeWriteOff');
  if ((await db.query('SELECT 1 FROM write_off_recoveries WHERE write_off_id = $1 AND voided_at IS NULL LIMIT 1', [id])).rows.length)
    bad('Void the money recovered against this write-off before reversing it.', 'err.writeOffRecovered');
  const rev = await reverseEntry(db, w.journal_entry_id, day, `Reversal of write-off: ${why}`);
  await db.query('UPDATE write_offs SET reversed_at = now(), reverse_entry_id = $2, reverse_reason = $3 WHERE id = $1', [id, rev, why]);
}

export interface RecoveryInput { date: string; amount: string; accountId: string; reference?: string }

/** Money that arrives later from a customer whose debt was written off: Dr bank or cash, Cr the write-off's bad debt account. */
export async function recordRecovery(db: Db, writeOffId: string, x: RecoveryInput): Promise<string> {
  const w = (await db.query(
    `SELECT id, company_id, number, reversed_at, expense_account_id, cost_centre_id, amount::text AS amount, write_off_date::text AS d,
            coalesce((SELECT sum(r.amount) FROM write_off_recoveries r WHERE r.write_off_id = o.id AND r.voided_at IS NULL), 0)::text AS recovered
     FROM write_offs o WHERE o.id = $1 FOR UPDATE`, [writeOffId])).rows[0] ?? notFound();
  if (w.reversed_at) bad('This write-off has been reversed, so nothing is recovered against it.', 'err.writeOffReversed');
  const day = dateOf(x.date, await companyToday(db, w.company_id));
  if (day < w.d) bad('A recovery cannot be dated before the write-off.', 'err.writeOffBeforeWriteOff');
  const amount = amountOf(x.amount);
  const left = toMinor(w.amount) - toMinor(w.recovered);
  if (amount > left) bad(`Only ${fromMinor(left)} of this write-off is left to recover, so ${fromMinor(amount)} is more than that.`, 'err.writeOffRecoverTooMuch');
  const acct = (await db.query('SELECT type FROM accounts WHERE id = $1 AND company_id = $2', [x.accountId, w.company_id])).rows[0];
  if (!acct || acct.type !== 'asset') bad('Choose the bank or cash account the money went into.', 'err.writeOffBank');
  const id = (await db.query('SELECT gen_random_uuid() AS id')).rows[0].id as string;
  const number = await nextNumber(db, w.company_id, 'write_off_recovery', 'WR-');
  const entryId = await postEntry(db, { companyId: w.company_id, entryDate: day, sourceType: 'write_off_recovery', sourceId: id,
    memo: `Recovery ${number} of write-off ${w.number}`,
    lines: [{ accountId: x.accountId, costCentreId: w.cost_centre_id, debit: fromMinor(amount) }, { accountId: w.expense_account_id, costCentreId: w.cost_centre_id, credit: fromMinor(amount) }] });
  await db.query(
    `INSERT INTO write_off_recoveries (id, company_id, write_off_id, number, recovery_date, amount, account_id, reference, journal_entry_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [id, w.company_id, writeOffId, number, day, fromMinor(amount), x.accountId, String(x.reference ?? '').trim() || null, entryId]);
  return id;
}

export async function voidRecovery(db: Db, recoveryId: string, date: string): Promise<void> {
  const r = (await db.query('SELECT id, company_id, journal_entry_id, voided_at, recovery_date::text AS d FROM write_off_recoveries WHERE id = $1 FOR UPDATE', [recoveryId])).rows[0] ?? notFound();
  if (r.voided_at) bad('This recovery has already been voided.', 'err.writeOffVoided');
  const day = DATE.test(String(date ?? '')) ? String(date) : await companyToday(db, r.company_id);
  if (day < r.d) bad('The void cannot be dated before the recovery.', 'err.writeOffBeforeWriteOff');
  const rev = await reverseEntry(db, r.journal_entry_id, day, 'Void of a recovery');
  await db.query('UPDATE write_off_recoveries SET voided_at = now(), void_entry_id = $2 WHERE id = $1', [recoveryId, rev]);
}
