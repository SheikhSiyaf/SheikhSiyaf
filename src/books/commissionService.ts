// Internal commissions on sales invoices (db/migrations/0154).
//
// A commission is a private agreement with a member of staff or an outside agent (a supplier). It is set on a DRAFT sales invoice, one per invoice, a
// percentage of the invoice before tax or a fixed amount. It is booked when the invoice is ISSUED (owner's decision, 2026-12-10): Dr 5230 Commission expense /
// Cr 2260 Commissions payable, for an amount fixed at that moment. Paying the person is Dr 2260 / Cr bank. Nothing that happens to the invoice afterwards
// (a payment, a void, a credit note) changes it, and a commission never creates a credit note; a correction is a journal entry.
// Nothing here is read by the PDFs, the ZATCA XML or the customer's link: they are built from the documents tables only.
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { postEntry } from '../ledger/ledger.js';
import { toMinor, fromMinor, divRoundHalfUp } from '../money.js';
import { SYSTEM_ACCOUNTS } from './chartTemplate.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const bad = (message: string, key: string): never => { throw new HttpError(400, message, key); };
const notFound = (): never => { throw new HttpError(404, 'Not found.', 'err.notFound'); };
const RATE = /^\d{1,3}(\.\d{1,2})?$/;

export interface CommissionInput { payeeId?: string; basis?: string; rate?: string; amount?: string; note?: string }
export interface Commission {
  id: string; documentId: string; companyId: string; payeeId: string; payeeName: string; payeeNameAr: string | null; internal: boolean;
  basis: 'percent' | 'fixed'; rate: string | null; fixedAmount: string | null; note: string | null;
  status: 'pending' | 'earned' | 'paid' | 'cancelled';
  /** What it comes to: fixed at the moment it was earned, and until then worked out from the invoice as it stands. */
  amount: string;
  earnedOn: string | null; earnedEntryId: string | null; paidOn: string | null; paidEntryId: string | null;
}

/** Percentage of an amount (both in minor units), rounded half up to the smallest unit. The rate is in hundredths of a percent (5.25% = 525). */
export function percentOf(net: bigint, rateHundredths: bigint): bigint {
  return divRoundHalfUp(net * rateHundredths, 10000n);
}
function rateHundredths(rate: string): bigint {
  const [w, f = ''] = rate.split('.');
  return BigInt(w!) * 100n + BigInt((f + '00').slice(0, 2));
}

const COLS = `k.id, k.document_id AS "documentId", k.company_id AS "companyId", k.payee_id AS "payeeId", c.name AS "payeeName", c.name_ar AS "payeeNameAr", c.is_employee AS internal,
  k.basis, k.rate::text AS rate, k.fixed_amount::text AS "fixedAmount", k.note, k.status,
  coalesce(k.amount, CASE WHEN k.basis = 'fixed' THEN k.fixed_amount ELSE round(d.net_total * k.rate / 100, 2) END)::numeric(18,2)::text AS amount,
  k.earned_on::text AS "earnedOn", k.earned_entry_id AS "earnedEntryId", k.paid_on::text AS "paidOn", k.paid_entry_id AS "paidEntryId"`;
const FROM = 'FROM document_commissions k JOIN documents d ON d.id = k.document_id JOIN contacts c ON c.id = k.payee_id';

export async function getCommission(db: Db, documentId: string): Promise<Commission | null> {
  return (await db.query(`SELECT ${COLS} ${FROM} WHERE k.document_id = $1`, [documentId])).rows[0] ?? null;
}

/** Who can be given a commission: the company's staff (internal) and its suppliers (outside agents). */
export async function payees(db: Db, companyId: string): Promise<{ id: string; name: string; nameAr: string | null; internal: boolean }[]> {
  return (await db.query(
    `SELECT id, name, name_ar AS "nameAr", is_employee AS internal FROM contacts
     WHERE company_id = $1 AND (is_employee OR is_supplier) AND status = 'active' ORDER BY is_employee DESC, name`, [companyId])).rows;
}

async function draftInvoice(db: Db, documentId: string) {
  const d = (await db.query('SELECT id, company_id, type, status, net_total::text AS net FROM documents WHERE id = $1 FOR UPDATE', [documentId])).rows[0] ?? notFound();
  if (d.type !== 'invoice') bad('A commission can only be set on a sales invoice.', 'err.commissionInvoiceOnly');
  if (d.status !== 'draft') bad('A commission is set while the invoice is a draft. After it is issued it can no longer be changed.', 'err.commissionLocked');
  return d as { id: string; company_id: string; net: string };
}

export async function saveCommission(db: Db, documentId: string, input: CommissionInput): Promise<void> {
  const d = await draftInvoice(db, documentId);
  const basis = String(input.basis ?? '');
  if (basis !== 'percent' && basis !== 'fixed') bad('Choose a percentage or a fixed amount.', 'err.commissionBasis');
  const payeeId = String(input.payeeId ?? '');
  const payee = /^[0-9a-f-]{36}$/i.test(payeeId)
    ? (await db.query('SELECT company_id, is_employee, is_supplier FROM contacts WHERE id = $1', [payeeId])).rows[0] : undefined;
  if (!payee || payee.company_id !== d.company_id || !(payee.is_employee || payee.is_supplier)) {
    bad('Choose a member of staff or an agent (a supplier) to pay the commission to.', 'err.commissionPayee');
  }
  let rate: string | null = null;
  let fixed: string | null = null;
  if (basis === 'percent') {
    const r = String(input.rate ?? '').trim();
    if (!RATE.test(r) || rateHundredths(r) <= 0n || rateHundredths(r) > 10000n) bad('Enter a percentage above 0 and up to 100, with at most 2 decimals.', 'err.commissionRate');
    rate = fromMinor(rateHundredths(r));
  } else {
    let m: bigint;
    try { m = toMinor(String(input.amount ?? '').replace(/,/g, '').trim()); } catch { return bad('Amounts must be numbers with at most 2 decimals.', 'err.amountFormat'); }
    const net = toMinor(d.net);
    if (m <= 0n || (net > 0n && m > net)) bad('Enter an amount above 0 and not more than the invoice before tax.', 'err.commissionAmount');
    fixed = fromMinor(m);
  }
  const note = String(input.note ?? '').trim().slice(0, 300) || null;
  const found = (await db.query('SELECT id FROM document_commissions WHERE document_id = $1 FOR UPDATE', [documentId])).rows[0];
  if (found) {
    await db.query('UPDATE document_commissions SET payee_id = $2, basis = $3, rate = $4, fixed_amount = $5, note = $6 WHERE id = $1', [found.id, payeeId, basis, rate, fixed, note]);
  } else {
    await db.query(
      `INSERT INTO document_commissions (company_id, document_id, payee_id, basis, rate, fixed_amount, note, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7, app_user_id())`,
      [d.company_id, documentId, payeeId, basis, rate, fixed, note]);
  }
}

export async function removeCommission(db: Db, documentId: string): Promise<void> {
  await draftInvoice(db, documentId);
  await db.query(`DELETE FROM document_commissions WHERE document_id = $1 AND status = 'pending'`, [documentId]);
}

async function accountByCode(db: Db, companyId: string, code: string): Promise<string> {
  const r = (await db.query('SELECT id FROM accounts WHERE company_id = $1 AND code = $2', [companyId, code])).rows[0];
  return r?.id ?? bad(`This client's chart of accounts has no account ${code}.`, 'err.chart');
}

/** Called when an invoice is issued: a commission on it is booked at once as a cost and a debt (Dr 5230 Commission expense / Cr 2260 Commissions payable), exactly once.
 *  It does not wait for the customer to pay, and nothing that happens to the invoice afterwards (a payment, a void, a credit note) changes it: it is a private matter
 *  between the company and the person, and any correction is made by a journal. `date` is the invoice's issue date unless a later one is given (the catch-up below). */
export async function earnOnIssue(db: Db, documentId: string, date?: string): Promise<void> {
  const k = (await db.query(
    `SELECT k.id, k.company_id AS "companyId", k.basis, k.rate::text AS rate, k.fixed_amount::text AS fixed, d.net_total::text AS net, d.number, d.status, d.type::text AS type,
            d.issue_date::text AS "issueDate",
            (SELECT cost_centre_id FROM document_lines WHERE document_id = d.id AND cost_centre_id IS NOT NULL ORDER BY line_no LIMIT 1) AS "costCentreId"
     FROM document_commissions k JOIN documents d ON d.id = k.document_id WHERE k.document_id = $1 AND k.status = 'pending' FOR UPDATE OF k`, [documentId])).rows[0];
  if (!k || k.type !== 'invoice' || k.status !== 'issued') return;
  const amount = k.basis === 'fixed' ? toMinor(k.fixed) : percentOf(toMinor(k.net), rateHundredths(k.rate));
  if (amount <= 0n) {   // a percentage of a very small invoice can round to nothing: nothing is owed
    await db.query(`UPDATE document_commissions SET status = 'cancelled' WHERE id = $1`, [k.id]);
    return;
  }
  const entryDate = date && DATE.test(date) ? date : k.issueDate;
  const expense = await accountByCode(db, k.companyId, SYSTEM_ACCOUNTS.commissionExpense);
  const payable = await accountByCode(db, k.companyId, SYSTEM_ACCOUNTS.commissionsPayable);
  const entryId = await postEntry(db, {
    companyId: k.companyId, entryDate, memo: `Commission · ${k.number}`, sourceType: 'commission', sourceId: documentId,
    lines: [{ accountId: expense, costCentreId: k.costCentreId, debit: fromMinor(amount) }, { accountId: payable, credit: fromMinor(amount) }],
  });
  await db.query(`UPDATE document_commissions SET status = 'earned', amount = $2, earned_entry_id = $3, earned_on = $4 WHERE id = $1`, [k.id, fromMinor(amount), entryId, entryDate]);
}

/** Books, on the date given (today by default), every commission still waiting on an invoice that was issued before commissions were booked at issue. Returns how many. */
export async function earnOutstanding(db: Db, companyId: string, date?: string): Promise<number> {
  const day = date && DATE.test(date) ? date : (await db.query(`SELECT (now() AT TIME ZONE 'Asia/Riyadh')::date::text AS d`)).rows[0].d as string;
  const ids = (await db.query(`SELECT k.document_id AS id FROM document_commissions k JOIN documents d ON d.id = k.document_id
    WHERE k.company_id = $1 AND k.status = 'pending' AND d.status = 'issued' ORDER BY d.issue_date, d.number`, [companyId])).rows as { id: string }[];
  for (const r of ids) await earnOnIssue(db, r.id, day);
  return ids.length;
}

export interface PayInput { date?: string; accountId?: string }
/** Pays the person what was earned: Dr 2260 Commissions payable / Cr the bank or cash account. */
export async function payCommission(db: Db, id: string, p: PayInput): Promise<void> {
  const k = (await db.query(
    `SELECT k.id, k.company_id AS "companyId", k.status, k.amount::text AS amount, d.number, c.name AS "payeeName"
     FROM document_commissions k JOIN documents d ON d.id = k.document_id JOIN contacts c ON c.id = k.payee_id WHERE k.id = $1 FOR UPDATE OF k`, [id])).rows[0] ?? notFound();
  if (k.status !== 'earned') bad('Only a commission that has been earned and not yet paid can be paid.', 'err.commissionNotPayable');
  const date = p.date && DATE.test(p.date) ? p.date : bad('Enter the date.', 'err.date');
  const bank = /^[0-9a-f-]{36}$/i.test(String(p.accountId ?? ''))
    ? (await db.query('SELECT id FROM accounts WHERE id = $1 AND company_id = $2 AND is_bank', [p.accountId, k.companyId])).rows[0] : undefined;
  if (!bank) bad('Choose the bank or cash account the commission is paid from.', 'err.bankAccount');
  const payable = await accountByCode(db, k.companyId, SYSTEM_ACCOUNTS.commissionsPayable);
  const entryId = await postEntry(db, {
    companyId: k.companyId, entryDate: date, memo: `Commission paid · ${k.payeeName} · ${k.number}`, sourceType: 'commission_payment', sourceId: id,
    lines: [{ accountId: payable, debit: k.amount }, { accountId: bank.id, credit: k.amount }],
  });
  await db.query(`UPDATE document_commissions SET status = 'paid', paid_entry_id = $2, paid_on = $3 WHERE id = $1`, [id, entryId, date]);
}

export interface ListFilter { status?: string; payeeId?: string; from?: string; to?: string }
export interface CommissionRow extends Commission { documentNumber: string | null; documentDate: string | null; customerName: string | null }
/** The commissions of a company with the invoice and customer each belongs to, and the totals by status. */
export async function listCommissions(db: Db, companyId: string, f: ListFilter): Promise<{ rows: CommissionRow[]; totals: { pending: string; earned: string; paid: string } }> {
  const where: string[] = ['k.company_id = $1'];
  const args: unknown[] = [companyId];
  if (f.status && ['pending', 'earned', 'paid', 'cancelled'].includes(f.status)) { args.push(f.status); where.push(`k.status = $${args.length}`); }
  if (f.payeeId && /^[0-9a-f-]{36}$/i.test(f.payeeId)) { args.push(f.payeeId); where.push(`k.payee_id = $${args.length}`); }
  if (f.from && DATE.test(f.from)) { args.push(f.from); where.push(`d.issue_date >= $${args.length}`); }
  if (f.to && DATE.test(f.to)) { args.push(f.to); where.push(`d.issue_date <= $${args.length}`); }
  const rows = (await db.query(
    `SELECT ${COLS}, d.number AS "documentNumber", d.issue_date::text AS "documentDate", cu.name AS "customerName"
     ${FROM} JOIN contacts cu ON cu.id = d.contact_id WHERE ${where.join(' AND ')} ORDER BY d.issue_date DESC, d.created_at DESC LIMIT 1000`, args)).rows as CommissionRow[];
  const sum = (st: string) => fromMinor(rows.filter((r) => r.status === st).reduce((s, r) => s + toMinor(r.amount), 0n));
  return { rows, totals: { pending: sum('pending'), earned: sum('earned'), paid: sum('paid') } };
}
