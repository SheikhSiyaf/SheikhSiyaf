// Pay VAT: records in the books what is paid to (or received back from) the tax authority for a return period, so nobody types the entry by hand.
// It clears Output VAT (2100) and Input VAT (1200) for the period and moves the difference to a bank or cash account:
//   net payable   Dr Output VAT, Cr Input VAT, Cr bank        net refundable   Dr Output VAT, Cr Input VAT, Dr bank
// It records the payment in the books only; nothing is sent to ZATCA. One settlement per period (a second is refused until the first is reversed).
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { fromMinor, toMinor } from '../money.js';
import { postEntry, type LineInput } from '../ledger/ledger.js';
import { SYSTEM_ACCOUNTS } from './chartTemplate.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const SETTLEMENT_SOURCE = 'vat_settlement';
export const settlementMemo = (from: string, to: string) => `VAT settlement ${from} to ${to}`;

/** The VAT of the period in the books, the same figures the return shows next to the worksheet, leaving out earlier settlements. */
export async function periodVat(db: Db, companyId: string, from: string, to: string): Promise<{ output: bigint; input: bigint }> {
  const sum = async (code: string, credit: boolean) => toMinor((await db.query(
    `SELECT coalesce(sum(${credit ? 'l.credit - l.debit' : 'l.debit - l.credit'}), 0)::numeric(18,2)::text AS v
     FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id JOIN accounts a ON a.id = l.account_id
     WHERE a.company_id = $1 AND a.code = $2 AND e.entry_date BETWEEN $3 AND $4 AND e.source_type IS DISTINCT FROM '${SETTLEMENT_SOURCE}'`, [companyId, code, from, to])).rows[0].v);
  return { output: await sum(SYSTEM_ACCOUNTS.outputVat, true), input: await sum(SYSTEM_ACCOUNTS.inputVat, false) };
}

/** The settlement already recorded for this period and not reversed, if any. */
export async function settlementOf(db: Db, companyId: string, from: string, to: string): Promise<{ id: string; date: string } | null> {
  const r = (await db.query(
    `SELECT e.id, e.entry_date::text AS date FROM journal_entries e
     WHERE e.company_id = $1 AND e.source_type = '${SETTLEMENT_SOURCE}' AND e.memo = $2 AND e.reverses_entry_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reverses_entry_id = e.id) ORDER BY e.entry_date DESC LIMIT 1`, [companyId, settlementMemo(from, to)])).rows[0];
  return r ? { id: r.id as string, date: r.date as string } : null;
}

export interface SettleInput { from?: string; to?: string; date?: string; accountId?: string }

/** The entry's lines for the period's VAT: what to clear on each VAT account and where the difference goes. Pure. */
export function settlementLines(output: bigint, input: bigint, vatAccounts: { output: string; input: string }, bankId: string | null): LineInput[] {
  const lines: LineInput[] = [];
  if (output > 0n) lines.push({ accountId: vatAccounts.output, debit: fromMinor(output) });
  else if (output < 0n) lines.push({ accountId: vatAccounts.output, credit: fromMinor(-output) });
  if (input > 0n) lines.push({ accountId: vatAccounts.input, credit: fromMinor(input) });
  else if (input < 0n) lines.push({ accountId: vatAccounts.input, debit: fromMinor(-input) });
  const net = output - input;
  if (net !== 0n && bankId) lines.push(net > 0n ? { accountId: bankId, credit: fromMinor(net) } : { accountId: bankId, debit: fromMinor(-net) });
  return lines;
}

export async function settleVat(db: Db, companyId: string, i: SettleInput): Promise<{ id: string; output: string; input: string; net: string }> {
  const from = i.from ?? '', to = i.to ?? '', date = i.date ?? '';
  if (!DATE.test(from) || !DATE.test(to) || from > to) bad('Choose the return period: a start date and an end date after it.', 'err.vatPeriod');
  if (!DATE.test(date)) bad('Enter the date of the payment.', 'err.vatDate');
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > 366) bad('A VAT return period is at most a year.', 'err.vatPeriodLong');
  if (await settlementOf(db, companyId, from, to)) bad('The VAT for this period is already settled. Reverse that entry first if it was a mistake.', 'err.vatSettled');
  const codes = (await db.query(`SELECT id, code FROM accounts WHERE company_id = $1 AND code IN ($2, $3)`, [companyId, SYSTEM_ACCOUNTS.outputVat, SYSTEM_ACCOUNTS.inputVat])).rows as { id: string; code: string }[];
  const out = codes.find((c) => c.code === SYSTEM_ACCOUNTS.outputVat), inn = codes.find((c) => c.code === SYSTEM_ACCOUNTS.inputVat);
  if (!out || !inn) bad("This company's chart of accounts has no Output VAT or Input VAT account.", 'err.chart');
  const { output, input } = await periodVat(db, companyId, from, to);
  if (output === 0n && input === 0n) bad('There is no VAT in the books for this period, so there is nothing to settle.', 'err.vatNothing');
  const net = output - input;
  let bankId: string | null = null;
  if (net !== 0n) {
    if (!i.accountId) bad('Choose the bank or cash account the VAT was paid from.', 'err.vatAccount');
    bankId = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND id = $2 AND is_bank AND type = 'asset'`, [companyId, i.accountId])).rows[0]?.id ?? bad('Choose a bank or cash account of this company.', 'err.vatAccount');
  }
  const id = await postEntry(db, { companyId, entryDate: date, memo: settlementMemo(from, to), sourceType: SETTLEMENT_SOURCE, lines: settlementLines(output, input, { output: out!.id, input: inn!.id }, bankId) });
  return { id, output: fromMinor(output), input: fromMinor(input), net: fromMinor(net) };
}
