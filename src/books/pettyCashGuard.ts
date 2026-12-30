// Petty cash: who is asking, the balance of a fund's cash account, and the check a voucher passes when an expense is issued.
// Kept apart from the service so documentsService can call the check without importing the bank service (which imports documentsService).
import type { Db } from '../db/session.js';
import { toMinor } from '../money.js';
import { HttpError } from '../api/errors.js';
import { voucherProblem } from './pettyCashRules.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };

/** Who is asking: the person, whether they are the company Administrator or an approver, and whether they may see every fund (firm staff do). */
export async function me(db: Db, companyId: string) {
  const r = (await db.query(
    `SELECT app_user_id() AS id, (app_is_company_admin($1) OR app_company_admin($1)) AS admin, app_can_approve($1) AS approver,
            EXISTS (SELECT 1 FROM memberships WHERE user_id = app_user_id() AND company_id = $1 AND role IN ('partner', 'reviewer', 'staff_accountant')) AS firm`, [companyId])).rows[0];
  return { id: r.id as string | null, admin: !!r.admin, approver: !!r.approver || !!r.admin, seesAll: !!(r.admin || r.approver || r.firm) };
}

/** The balance of the fund's cash account in the books, up to a date (all dates when none). */
export async function balanceOf(db: Db, accountId: string, upTo?: string): Promise<bigint> {
  const r = await db.query(
    `SELECT coalesce(sum(l.debit - l.credit), 0)::text AS b FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
     WHERE l.account_id = $1 AND ($2::date IS NULL OR e.entry_date <= $2::date)`, [accountId, upTo ?? null]);
  return toMinor(r.rows[0].b);
}

// ------------------------------------------------------------------ the check a voucher passes (called when an expense is issued)
/** An expense paid from a petty cash account must follow the fund's rules. Any other expense is left alone. */
export async function guardVoucher(db: Db, d: { id: string; company_id: string; paid_from_account_id: string; gross_total: string }): Promise<void> {
  const f = (await db.query(
    `SELECT f.id, f.status, f.custodian_id AS "custodianId", f.voucher_limit::text AS "voucherLimit", f.receipt_above::text AS "receiptAbove"
     FROM petty_cash_funds f JOIN bank_accounts ba ON ba.id = f.bank_account_id WHERE ba.account_id = $1 AND f.company_id = $2`, [d.paid_from_account_id, d.company_id])).rows[0];
  if (!f) return;
  const who = await me(db, d.company_id);
  const hasReceipt = !!(await db.query('SELECT 1 FROM attachments WHERE document_id = $1 LIMIT 1', [d.id])).rows[0];
  const problem = voucherProblem({
    amount: toMinor(d.gross_total), balance: await balanceOf(db, d.paid_from_account_id), voucherLimit: toMinor(f.voucherLimit),
    receiptAbove: f.receiptAbove === null ? null : toMinor(f.receiptAbove), hasReceipt, fundClosed: f.status !== 'active',
    isCustodian: f.custodianId === who.id, isApprover: who.approver,
  });
  if (problem) bad(problem.message, problem.key);
}
