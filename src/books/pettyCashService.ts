// Petty cash (imprest funds) in Expenses: funds, top-up and replenishment, cash counts, the petty cash book and the check a voucher passes.
// Runs inside withUser(); db/migrations/0196_petty_cash.sql applies on top (only the Administrator creates or changes a fund; movements are never changed).
// A voucher is the ordinary expense document paid from the fund's cash account, so nothing about VAT, numbering or the ledger is different here.
import type { Db } from '../db/session.js';
import { postEntry } from '../ledger/ledger.js';
import { fromMinor, toMinor } from '../money.js';
import { HttpError } from '../api/errors.js';
import { saveBankAccount } from './bankService.js';
import { requireAdmin } from './companyDocsService.js';
import { countDifference, denominationsTotal, replenishAmount } from './pettyCashRules.js';
import { me, balanceOf } from './pettyCashGuard.js';
export { guardVoucher } from './pettyCashGuard.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
const notFound = (): never => { throw new HttpError(404, 'Not found.', 'err.notFound'); };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const txt = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const money = (v: unknown, msg: string): bigint => {
  let m: bigint;
  try { m = toMinor(String(v ?? '').replace(/,/g, '')); } catch { return bad(msg, 'err.amount'); }
  return m;
};

const FUND_COLS = `f.id, f.company_id AS "companyId", f.bank_account_id AS "bankAccountId", ba.account_id AS "accountId", a.code AS "accountCode",
  f.name, f.name_ar AS "nameAr", f.custodian_id AS "custodianId", person_name(f.custodian_id) AS "custodianName",
  f.float_amount::text AS "floatAmount", f.voucher_limit::text AS "voucherLimit", f.receipt_above::text AS "receiptAbove", f.status, f.created_at AS "createdAt"`;
const FUND_FROM = `FROM petty_cash_funds f JOIN bank_accounts ba ON ba.id = f.bank_account_id JOIN accounts a ON a.id = ba.account_id`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function withFigures(db: Db, f: Record<string, any>): Promise<Record<string, any>> {
  const balance = await balanceOf(db, f.accountId);
  const float = toMinor(f.floatAmount);
  const last = (await db.query(
    `SELECT entry_date::text AS date, amount::text AS difference FROM petty_cash_entries WHERE fund_id = $1 AND kind = 'count' ORDER BY entry_date DESC, created_at DESC LIMIT 1`, [f.id])).rows[0] ?? null;
  const lastTop = (await db.query(
    `SELECT entry_date::text AS date FROM petty_cash_entries WHERE fund_id = $1 AND kind IN ('fund', 'replenish') ORDER BY entry_date DESC, created_at DESC LIMIT 1`, [f.id])).rows[0]?.date ?? null;
  return { ...f, balance: fromMinor(balance), spent: fromMinor(float > balance ? float - balance : 0n), toReplenish: fromMinor(replenishAmount(float, balance)), lastCount: last, lastTopUp: lastTop };
}

async function loadFund(db: Db, fundId: string) {
  const f = (await db.query(`SELECT ${FUND_COLS} ${FUND_FROM} WHERE f.id = $1`, [fundId])).rows[0] ?? notFound();
  const who = await me(db, f.companyId);
  if (!who.seesAll && f.custodianId !== who.id) notFound();   // a custodian sees only their own fund
  return { f, who };
}

// ------------------------------------------------------------------ funds
export async function listFunds(db: Db, companyId: string) {
  const who = await me(db, companyId);
  const rows = (await db.query(
    `SELECT ${FUND_COLS} ${FUND_FROM} WHERE f.company_id = $1 AND ($2 OR f.custodian_id = $3) ORDER BY f.status, f.name`, [companyId, who.seesAll, who.id])).rows;
  const funds = [] as unknown[];
  for (const f of rows) funds.push(await withFigures(db, f));
  const people = who.admin ? (await db.query('SELECT user_id AS "userId", name FROM petty_cash_people($1)', [companyId])).rows : [];
  const sources = who.seesAll ? (await db.query(
    `SELECT ba.id, ba.account_id AS "accountId", a.name, a.name_ar AS "nameAr", ba.kind FROM bank_accounts ba JOIN accounts a ON a.id = ba.account_id
     WHERE ba.company_id = $1 AND ba.status = 'active' AND NOT EXISTS (SELECT 1 FROM petty_cash_funds p WHERE p.bank_account_id = ba.id) ORDER BY a.code`, [companyId])).rows : [];
  return { funds, people, sources, canManage: who.admin, canTopUp: who.seesAll };
}

export async function getFund(db: Db, fundId: string) {
  const { f, who } = await loadFund(db, fundId);
  const fund = await withFigures(db, f);
  const entries = (await db.query(
    `SELECT e.id, e.kind, e.entry_date::text AS date, e.amount::text AS amount, e.counted::text AS counted, e.book_balance::text AS "bookBalance", e.denominations, e.note,
            e.journal_entry_id AS "journalEntryId", person_name(e.created_by) AS "by", fa.name AS "fromName"
     FROM petty_cash_entries e LEFT JOIN accounts fa ON fa.id = e.from_account_id WHERE e.fund_id = $1 ORDER BY e.entry_date DESC, e.created_at DESC LIMIT 100`, [fundId])).rows;
  return { fund, entries, canManage: who.admin, canTopUp: who.seesAll, isCustodian: f.custodianId === who.id };
}

export interface FundInput {
  name?: string; nameAr?: string | null; custodianId?: string; floatAmount?: string; voucherLimit?: string; receiptAbove?: string | null; status?: string;
  /** Create only: the bank account that pays in the first float, and the date. Without it the fund starts empty. */
  fundFromAccountId?: string; date?: string;
}

function amounts(b: FundInput, cur?: { floatAmount: string; voucherLimit: string; receiptAbove: string | null }) {
  const float = money(b.floatAmount ?? cur?.floatAmount, 'Enter the float: the cash the fund is topped up to.');
  const limit = money(b.voucherLimit ?? cur?.voucherLimit, 'Enter the largest amount for one voucher.');
  if (float <= 0n) bad('Enter the float: the cash the fund is topped up to.', 'err.pettyFloat');
  if (limit <= 0n || limit > float) bad('The limit for one voucher must be more than zero and not more than the float.', 'err.pettyLimit');
  const receiptRaw = b.receiptAbove === undefined ? cur?.receiptAbove : b.receiptAbove;
  const receipt = receiptRaw === null || receiptRaw === undefined || String(receiptRaw).trim() === '' ? null : money(receiptRaw, 'Enter the amount above which a receipt is required.');
  if (receipt !== null && receipt < 0n) bad('Enter the amount above which a receipt is required.', 'err.amount');
  return { float, limit, receipt };
}

export async function createFund(db: Db, companyId: string, b: FundInput): Promise<string> {
  await requireAdmin(db, companyId);
  const name = txt(b.name, 120) ?? bad('Give the fund a name, for example "Petty cash – Riyadh branch".', 'err.name');
  const a = amounts(b);
  const custodian = typeof b.custodianId === 'string' && /^[0-9a-f-]{36}$/i.test(b.custodianId) ? b.custodianId : bad('Choose the custodian.', 'err.pettyCustodian');
  if (!(await db.query('SELECT 1 FROM petty_cash_people($1) WHERE user_id = $2', [companyId, custodian])).rows[0]) bad('The custodian must be a user of this company.', 'err.pettyCustodian');
  if (b.fundFromAccountId && !DATE.test(b.date ?? '')) bad('Enter the date the first float is paid in.', 'err.date');
  // Its own cash account in the chart (1020 and up), named for the fund.
  const bankAccountId = await saveBankAccount(db, companyId, { kind: 'cash', name, nameAr: txt(b.nameAr, 120) ?? undefined });
  const id = (await db.query(
    `INSERT INTO petty_cash_funds (company_id, bank_account_id, name, name_ar, custodian_id, float_amount, voucher_limit, receipt_above)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [companyId, bankAccountId, name, txt(b.nameAr, 120), custodian, fromMinor(a.float), fromMinor(a.limit), a.receipt === null ? null : fromMinor(a.receipt)])).rows[0].id as string;
  if (b.fundFromAccountId) await move(db, id, 'fund', { fromAccountId: b.fundFromAccountId, date: b.date!, amount: fromMinor(a.float) });
  return id;
}

export async function saveFund(db: Db, fundId: string, b: FundInput): Promise<void> {
  const { f } = await loadFund(db, fundId);
  await requireAdmin(db, f.companyId);
  const a = amounts(b, f);
  const custodian = typeof b.custodianId === 'string' && /^[0-9a-f-]{36}$/i.test(b.custodianId) ? b.custodianId : f.custodianId;
  if (custodian !== f.custodianId && !(await db.query('SELECT 1 FROM petty_cash_people($1) WHERE user_id = $2', [f.companyId, custodian])).rows[0]) bad('The custodian must be a user of this company.', 'err.pettyCustodian');
  const name = b.name === undefined ? f.name : txt(b.name, 120) ?? bad('Give the fund a name, for example "Petty cash – Riyadh branch".', 'err.name');
  const nameAr = b.nameAr === undefined ? f.nameAr : txt(b.nameAr, 120);
  const status = b.status === 'closed' ? 'closed' : 'active';
  try {
    await db.query(
      `UPDATE petty_cash_funds SET name = $2, name_ar = $3, custodian_id = $4, float_amount = $5, voucher_limit = $6, receipt_above = $7, status = $8 WHERE id = $1`,
      [fundId, name, nameAr, custodian, fromMinor(a.float), fromMinor(a.limit), a.receipt === null ? null : fromMinor(a.receipt), status]);
  } catch (e) {
    if (/zero balance/.test(String((e as Error).message))) bad('Only a fund with a zero balance in the books can be closed. Pay the cash back to the bank first.', 'err.pettyNotZero');
    throw e;
  }
  await db.query('UPDATE accounts SET name = $2, name_ar = $3 WHERE id = $1', [f.accountId, name, nameAr]);
}

// ------------------------------------------------------------------ money in
export interface MoveInput { fromAccountId?: string; date?: string; amount?: string; note?: string }

/** Pays cash into the fund from a bank account. 'fund' is any top-up; 'replenish' pays in what was spent, which brings the balance back to the float. */
export async function move(db: Db, fundId: string, kind: 'fund' | 'replenish', b: MoveInput): Promise<string> {
  const { f, who } = await loadFund(db, fundId);
  if (!who.seesAll) bad('Only an administrator, an approver or the accountant tops up a fund.', 'err.pettyNoTopUp');
  if (f.status !== 'active') bad('This petty cash fund is closed.', 'err.pettyClosed');
  if (!DATE.test(b.date ?? '')) bad('Enter the date.', 'err.date');
  const from = (await db.query(
    `SELECT a.id, a.name FROM bank_accounts ba JOIN accounts a ON a.id = ba.account_id
     WHERE a.id = $1 AND ba.company_id = $2 AND ba.status = 'active' AND ba.id <> $3
       AND NOT EXISTS (SELECT 1 FROM petty_cash_funds p WHERE p.bank_account_id = ba.id)`, [b.fromAccountId ?? null, f.companyId, f.bankAccountId])).rows[0]
    ?? bad('Choose the bank account the cash comes from.', 'err.pettySource');
  const balance = await balanceOf(db, f.accountId);
  const float = toMinor(f.floatAmount);
  const due = replenishAmount(float, balance);
  let amount: bigint;
  if (kind === 'replenish') {
    amount = b.amount === undefined || b.amount === '' ? due : money(b.amount, 'Enter the amount.');
    if (due === 0n) bad('The fund is already at its float. There is nothing to replenish.', 'err.pettyAtFloat');
    if (amount > due) bad('A replenishment cannot take the fund above its float.', 'err.pettyAboveFloat');
  } else {
    amount = money(b.amount, 'Enter the amount.');
  }
  if (amount <= 0n) bad('Enter the amount.', 'err.amount');
  const label = f.name as string;
  const entryId = await postEntry(db, {
    companyId: f.companyId, entryDate: b.date!, sourceType: 'petty_cash', sourceId: fundId,
    memo: kind === 'replenish' ? `Petty cash replenishment: ${label}` : `Petty cash top-up: ${label}`,
    lines: [{ accountId: f.accountId, debit: fromMinor(amount) }, { accountId: from.id, credit: fromMinor(amount) }],
  });
  return (await db.query(
    `INSERT INTO petty_cash_entries (company_id, fund_id, kind, entry_date, amount, from_account_id, note, journal_entry_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [f.companyId, fundId, kind, b.date, fromMinor(amount), from.id, txt(b.note, 500), entryId])).rows[0].id;
}

// ------------------------------------------------------------------ cash count
export interface CountInput { date?: string; counted?: string; denominations?: unknown; note?: string }

/** The custodian (or an approver) counts the cash. The difference from the books is posted to 5075 Cash over and short; a count with no difference posts nothing. */
export async function countCash(db: Db, fundId: string, b: CountInput): Promise<{ id: string; difference: string }> {
  const { f, who } = await loadFund(db, fundId);
  if (f.custodianId !== who.id && !who.seesAll) bad('Only the custodian or an approver counts the cash.', 'err.pettyNoCount');
  if (f.status !== 'active') bad('This petty cash fund is closed.', 'err.pettyClosed');
  if (!DATE.test(b.date ?? '')) bad('Enter the date of the count.', 'err.date');
  let counted: bigint;
  let denominations: unknown = null;
  if (b.denominations !== undefined && b.denominations !== null) {
    try { const d = denominationsTotal(b.denominations); counted = d.total; denominations = d.rows; } catch (e) { return bad((e as Error).message, 'err.pettyCount'); }
  } else {
    counted = money(b.counted, 'Enter the cash counted.');
    if (counted < 0n) bad('Enter the cash counted.', 'err.amount');
  }
  const book = await balanceOf(db, f.accountId, b.date);
  const diff = countDifference(counted, book);
  let entryId: string | null = null;
  if (diff !== 0n) {
    await db.query('SELECT add_petty_cash_accounts($1)', [f.companyId]);
    const overShort = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '5075'`, [f.companyId])).rows[0]?.id as string | undefined
      ?? bad(`This client's chart of accounts has no account 5075 Cash over and short.`, 'err.chart');
    const abs = diff < 0n ? -diff : diff;
    entryId = await postEntry(db, {
      companyId: f.companyId, entryDate: b.date!, sourceType: 'petty_cash', sourceId: fundId,
      memo: diff < 0n ? `Petty cash count, short: ${f.name}` : `Petty cash count, over: ${f.name}`,
      lines: diff < 0n
        ? [{ accountId: overShort, debit: fromMinor(abs) }, { accountId: f.accountId, credit: fromMinor(abs) }]
        : [{ accountId: f.accountId, debit: fromMinor(abs) }, { accountId: overShort, credit: fromMinor(abs) }],
    });
  }
  const id = (await db.query(
    `INSERT INTO petty_cash_entries (company_id, fund_id, kind, entry_date, amount, counted, book_balance, denominations, note, journal_entry_id)
     VALUES ($1, $2, 'count', $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [f.companyId, fundId, b.date, fromMinor(diff), fromMinor(counted), fromMinor(book), denominations === null ? null : JSON.stringify(denominations), txt(b.note, 500), entryId])).rows[0].id as string;
  return { id, difference: fromMinor(diff) };
}

// ------------------------------------------------------------------ the petty cash book
export async function book(db: Db, fundId: string, from: string, to: string) {
  const { f } = await loadFund(db, fundId);
  if (!DATE.test(from) || !DATE.test(to) || from > to) bad('Choose the period.', 'err.period');
  const opening = (await db.query(
    `SELECT coalesce(sum(l.debit - l.credit), 0)::text AS b FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE l.account_id = $1 AND e.entry_date < $2`, [f.accountId, from])).rows[0].b as string;
  const openingText = fromMinor(toMinor(opening));
  const lines = (await db.query(
    `SELECT e.id AS "entryId", e.entry_date::text AS date, coalesce(e.memo, '') AS memo, e.source_type AS "sourceType", l.debit::text AS debit, l.credit::text AS credit,
            d.id AS "documentId", d.number, coalesce(c.name, d.payee) AS payee
     FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
     LEFT JOIN documents d ON d.journal_entry_id = e.id LEFT JOIN contacts c ON c.id = d.contact_id
     WHERE l.account_id = $1 AND e.entry_date BETWEEN $2 AND $3 ORDER BY e.entry_date, e.created_at, l.id`, [f.accountId, from, to])).rows;
  let run = toMinor(opening); let receipts = 0n; let payments = 0n;
  const rows = lines.map((l) => {
    const dr = toMinor(l.debit); const cr = toMinor(l.credit);
    receipts += dr; payments += cr; run += dr - cr;
    return { ...l, balance: fromMinor(run) };
  });
  return { fund: await withFigures(db, f), from, to, opening: openingText, receipts: fromMinor(receipts), payments: fromMinor(payments), closing: fromMinor(run), lines: rows };
}
