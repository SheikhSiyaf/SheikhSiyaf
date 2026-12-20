// Leases and financed purchases (db/migrations/0178). The schedule rules are in financing.ts; this is the database side: saving a draft, starting it
// (one entry: the asset and the liability, and anything paid at the start), paying each instalment (principal against the liability, interest to
// "Bank interest and finance costs"), and showing where it stands. Every function runs inside withUser(); the migration checks every rule again.
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { postEntry } from '../ledger/ledger.js';
import { fromMinor, toMinor, type Minor } from '../money.js';
import { companyToday } from './dateRules.js';
import { nextNumber } from './documentsService.js';
import { saveAsset } from './assetsService.js';
import { buildSchedule, checkRows, FinancingError, FREQUENCIES, FREQ_MONTHS, parseRatePct, periodCount, problemError, type Frequency, type Instalment, type Timing } from './financing.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
const notFound = (): never => { throw new HttpError(404, 'Not found.', 'err.notFound'); };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ENTRY_PAID = `(i.entry_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reverses_entry_id = i.entry_id))`;

/** Runs a rule and turns its refusal into the API's own. */
function rule<T>(fn: () => T): T {
  try { return fn(); } catch (e) { if (e instanceof FinancingError) throw new HttpError(400, e.message, e.key); throw e; }
}

export interface FinancingInput {
  kind?: string; name?: string; nameAr?: string; contactId?: string | null; startDate?: string; termMonths?: number | string; frequency?: string; timing?: string;
  annualRatePct?: string | number; amountFinanced?: string | null; payment?: string | null; paidAtStart?: string | null;
  assetAccountId?: string | null; liabilityAccountId?: string | null; interestAccountId?: string | null; bankAccountId?: string | null; costCentreId?: string | null;
  registerAsset?: boolean; usefulLifeMonths?: number | string | null; residualValue?: string | null; notes?: string;
  /** A schedule a person has edited (the bank's own figures): the instalment and its interest, each with its due date. Needs `amountFinanced`. */
  instalments?: { no?: number; dueDate: string; payment: string; interest: string }[] | null;
}

const money = (v: unknown, what: string, key: string, { required = false }: { required?: boolean } = {}): Minor | null => {
  const s = String(v ?? '').replace(/,/g, '').trim();
  if (!s) return required ? bad(`Enter ${what}.`, key) : null;
  try { return toMinor(s); } catch { return bad('Amounts have at most 2 decimals.', 'err.amountFormat'); }
};

async function accountByName(db: Db, companyId: string, name: string, type: string): Promise<string> {
  const { rows } = await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND name = $2 AND type = $3 ORDER BY code LIMIT 1`, [companyId, name, type]);
  return rows[0]?.id ?? bad(`This client's chart of accounts has no "${name}" account. Add it under Accounts first.`, 'err.chart');
}

interface Resolved {
  kind: 'lease' | 'purchase'; name: string; nameAr: string | null; contactId: string | null; startDate: string; termMonths: number; frequency: Frequency; timing: Timing;
  annualRatePct: string; financed: Minor; payment: Minor; paidAtStart: Minor; assetAccountId: string; liabilityAccountId: string; interestAccountId: string;
  bankAccountId: string | null; costCentreId: string | null; registerAsset: boolean; usefulLifeMonths: number | null; residualValue: Minor; notes: string | null; rows: Instalment[];
}

async function resolve(db: Db, companyId: string, x: FinancingInput): Promise<Resolved> {
  const kind = x.kind === 'lease' || x.kind === 'purchase' ? x.kind : bad('Choose whether this is a lease or a purchase on instalments.', 'err.financingKind');
  const name = String(x.name ?? '').trim();
  if (!name) bad('Enter what is being financed.', 'err.financingName');
  const startDate = String(x.startDate ?? '');
  if (!DATE.test(startDate) || Number.isNaN(Date.parse(startDate))) bad('Enter the start date.', 'err.date');
  const termMonths = Number(x.termMonths);
  const frequency = (FREQUENCIES.includes(x.frequency as Frequency) ? x.frequency : 'monthly') as Frequency;
  const timing: Timing = x.timing === 'advance' ? 'advance' : 'arrears';
  const annualRatePct = String(x.annualRatePct ?? '0').trim() || '0';
  rule(() => { parseRatePct(annualRatePct); periodCount(termMonths, frequency); });
  const fin = money(x.amountFinanced, 'the amount financed', 'err.financingAmount'), pay = money(x.payment, 'the instalment', 'err.financingPayment');
  let financed: Minor, payment: Minor, rows: Instalment[];
  if (x.instalments && x.instalments.length) {
    if (fin === null) bad('Enter the amount financed.', 'err.financingAmount');
    financed = fin!;
    if (financed <= 0n) bad('Enter the amount financed.', 'err.financingAmount');
    const given = x.instalments.map((r, i) => ({
      no: i + 1, dueDate: String(r.dueDate ?? ''),
      payment: money(r.payment, 'every instalment', 'err.financing.payment', { required: true })!, interest: money(r.interest, 'the interest of every instalment', 'err.financing.interest', { required: true })!,
    }));
    if (given.length !== periodCount(termMonths, frequency)) bad(`The schedule needs ${periodCount(termMonths, frequency)} instalments for this term.`, 'err.financingCount');
    const checked = checkRows(financed, given);
    if (checked.problem) throw rule(() => { throw problemError(checked.problem!); });
    rows = checked.rows; payment = rows[0]!.payment;
  } else {
    const s = rule(() => buildSchedule({ amountFinanced: fin, payment: pay, annualRatePct, termMonths, frequency, timing, startDate }));
    financed = s.financed; payment = s.payment; rows = s.rows;
  }
  const paidAtStart = money(x.paidAtStart, 'the amount paid at the start', 'err.financingPaid') ?? 0n;
  if (paidAtStart < 0n) bad('The amount paid at the start cannot be negative.', 'err.financingPaid');
  const residualValue = money(x.residualValue, 'the value at the end of its life', 'err.assetResidual') ?? 0n;

  const assetAccountId = x.assetAccountId || (kind === 'lease' ? await accountByName(db, companyId, 'Right-of-use assets', 'asset') : bad('Choose the asset account the asset is booked to (for example 1510 Vehicles).', 'err.assetAccount'));
  const liabilityAccountId = x.liabilityAccountId || await accountByName(db, companyId, kind === 'lease' ? 'Lease liabilities' : 'Financing liabilities', 'liability');
  const interestAccountId = x.interestAccountId || await accountByName(db, companyId, 'Bank interest and finance costs', 'expense');
  const registerAsset = x.registerAsset === true;
  if (registerAsset) {
    const mods = (await db.query('SELECT modules FROM companies WHERE id = $1', [companyId])).rows[0]?.modules as string[] | undefined;
    if (!mods?.includes('Assets')) bad('This company does not use the Assets module, so the asset cannot be added to the asset register.', 'err.financingAssets');
  }
  let usefulLifeMonths: number | null = x.usefulLifeMonths === null || x.usefulLifeMonths === undefined || String(x.usefulLifeMonths).trim() === '' ? null : Number(x.usefulLifeMonths);
  if (registerAsset) {
    if (usefulLifeMonths === null) usefulLifeMonths = kind === 'lease' ? termMonths : bad('Enter the useful life in months (1 to 1200).', 'err.assetLife');
    if (!Number.isInteger(usefulLifeMonths) || usefulLifeMonths! < 1 || usefulLifeMonths! > 1200) bad('Enter the useful life in months (1 to 1200).', 'err.assetLife');
    if (residualValue < 0n || residualValue >= financed + paidAtStart) bad('The value at the end of its life must be less than the cost.', 'err.assetResidual');
  }
  return {
    kind, name, nameAr: String(x.nameAr ?? '').trim() || null, contactId: x.contactId || null, startDate, termMonths, frequency, timing, annualRatePct,
    financed, payment, paidAtStart, assetAccountId, liabilityAccountId, interestAccountId, bankAccountId: x.bankAccountId || null, costCentreId: x.costCentreId || null,
    registerAsset, usefulLifeMonths, residualValue, notes: String(x.notes ?? '').trim() || null, rows,
  };
}

const fmtRow = (r: Instalment) => ({ no: r.no, dueDate: r.dueDate, payment: fromMinor(r.payment), interest: fromMinor(r.interest), principal: fromMinor(r.principal), balance: fromMinor(r.balance) });
const totals = (rows: Instalment[]) => ({
  payments: fromMinor(rows.reduce((s, r) => s + r.payment, 0n)), interest: fromMinor(rows.reduce((s, r) => s + r.interest, 0n)), principal: fromMinor(rows.reduce((s, r) => s + r.principal, 0n)),
});

/** The schedule a financing would have, without saving anything: what the form shows and a person can then edit. */
export async function preview(db: Db, companyId: string, x: FinancingInput) {
  const r = await resolve(db, companyId, x);
  return { financed: fromMinor(r.financed), payment: fromMinor(r.payment), paidAtStart: fromMinor(r.paidAtStart), assetCost: fromMinor(r.financed + r.paidAtStart), rows: r.rows.map(fmtRow), totals: totals(r.rows) };
}

async function writeRows(db: Db, companyId: string, financingId: string, rows: Instalment[]) {
  for (const r of rows) {
    await db.query(
      `INSERT INTO financing_instalments (company_id, financing_id, no, due_date, payment, interest, principal, balance) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [companyId, financingId, r.no, r.dueDate, fromMinor(r.payment), fromMinor(r.interest), fromMinor(r.principal), fromMinor(r.balance)]);
  }
}

export async function create(db: Db, companyId: string, x: FinancingInput): Promise<string> {
  const r = await resolve(db, companyId, x);
  const number = await nextNumber(db, companyId, 'financing', 'FIN-');
  const id = (await db.query(
    `INSERT INTO financings (company_id, number, kind, name, name_ar, contact_id, start_date, term_months, frequency, timing, annual_rate_pct, financed, paid_at_start,
       asset_account_id, liability_account_id, interest_account_id, bank_account_id, cost_centre_id, register_asset, useful_life_months, residual_value, notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) RETURNING id`,
    [companyId, number, r.kind, r.name, r.nameAr, r.contactId, r.startDate, r.termMonths, r.frequency, r.timing, r.annualRatePct, fromMinor(r.financed), fromMinor(r.paidAtStart),
      r.assetAccountId, r.liabilityAccountId, r.interestAccountId, r.bankAccountId, r.costCentreId, r.registerAsset, r.usefulLifeMonths, fromMinor(r.residualValue), r.notes])).rows[0].id as string;
  await writeRows(db, companyId, id, r.rows);
  return id;
}

async function load(db: Db, companyId: string, id: string, lock = false) {
  const f = (await db.query(`SELECT *, start_date::text AS start_text FROM financings WHERE id = $1 AND company_id = $2 ${lock ? 'FOR UPDATE' : ''}`, [id, companyId])).rows[0];
  return f ?? notFound();
}

/** Replaces a draft: its details and its schedule. A financing that has started is never edited. */
export async function update(db: Db, companyId: string, id: string, x: FinancingInput): Promise<string> {
  const f = await load(db, companyId, id, true);
  if (f.status !== 'draft') bad('A financing that has started cannot be changed. Reverse its entries in the Journal if it was a mistake.', 'err.financingStarted');
  const r = await resolve(db, companyId, x);
  await db.query('DELETE FROM financing_instalments WHERE financing_id = $1', [id]);
  await db.query(
    `UPDATE financings SET kind=$2, name=$3, name_ar=$4, contact_id=$5, start_date=$6, term_months=$7, frequency=$8, timing=$9, annual_rate_pct=$10, financed=$11, paid_at_start=$12,
       asset_account_id=$13, liability_account_id=$14, interest_account_id=$15, bank_account_id=$16, cost_centre_id=$17, register_asset=$18, useful_life_months=$19, residual_value=$20, notes=$21
     WHERE id = $1`,
    [id, r.kind, r.name, r.nameAr, r.contactId, r.startDate, r.termMonths, r.frequency, r.timing, r.annualRatePct, fromMinor(r.financed), fromMinor(r.paidAtStart),
      r.assetAccountId, r.liabilityAccountId, r.interestAccountId, r.bankAccountId, r.costCentreId, r.registerAsset, r.usefulLifeMonths, fromMinor(r.residualValue), r.notes]);
  await writeRows(db, companyId, id, r.rows);
  return id;
}

export async function remove(db: Db, companyId: string, id: string): Promise<void> {
  const f = await load(db, companyId, id, true);
  if (f.status !== 'draft') bad('A financing that has started is never deleted.', 'err.financingStarted');
  await db.query('DELETE FROM financing_instalments WHERE financing_id = $1', [id]);
  await db.query('DELETE FROM financings WHERE id = $1', [id]);
}

async function bankOf(db: Db, companyId: string, requested: string | null | undefined, fallback: string | null): Promise<string> {
  const id = requested || fallback;
  if (!id) return bad('Choose the bank or cash account the payment comes from.', 'err.financingBank');
  if (!(await db.query('SELECT 1 FROM accounts WHERE id = $1 AND company_id = $2 AND is_bank', [id, companyId])).rows[0]) bad('Choose one of the company\'s bank or cash accounts.', 'err.financingBank');
  return id;
}

/**
 * Starts a draft: one entry dated the start date. Dr the asset (what is financed plus anything paid at the start) / Cr the liability (what is financed)
 * and Cr the bank (what is paid at the start). If asked, the asset is added to the asset register so the usual month-end depreciation looks after it.
 */
export async function start(db: Db, companyId: string, id: string, x: { bankAccountId?: string | null } = {}): Promise<{ entryId: string; assetId: string | null }> {
  const f = await load(db, companyId, id, true);
  if (f.status !== 'draft') bad('This financing has already started.', 'err.financingStarted');
  const financed = toMinor(f.financed), paid = toMinor(f.paid_at_start), cost = financed + paid;
  const bank = paid > 0n ? await bankOf(db, companyId, x.bankAccountId, f.bank_account_id) : (x.bankAccountId || f.bank_account_id || null);
  const entryId = await postEntry(db, {
    companyId, entryDate: f.start_text, memo: `${f.number} · ${f.name} · ${f.kind === 'lease' ? 'lease starts' : 'financed purchase'}`, sourceType: 'financing_start', sourceId: id,
    lines: [
      { accountId: f.asset_account_id, costCentreId: f.cost_centre_id, debit: fromMinor(cost) },
      { accountId: f.liability_account_id, costCentreId: f.cost_centre_id, credit: fromMinor(financed) },
      ...(paid > 0n ? [{ accountId: bank!, costCentreId: f.cost_centre_id, credit: fromMinor(paid) }] : []),
    ],
  });
  let assetId: string | null = null;
  if (f.register_asset) {
    assetId = await saveAsset(db, companyId, {
      name: f.name, nameAr: f.name_ar ?? undefined, assetAccountId: f.asset_account_id, costCentreId: f.cost_centre_id, contactId: f.contact_id, purchaseDate: f.start_text,
      cost: fromMinor(cost), residualValue: f.residual_value, usefulLifeMonths: f.useful_life_months, reference: f.number, notes: `Financing ${f.number}`,
    });
  }
  await db.query(`UPDATE financings SET status = 'active', start_entry_id = $2, fixed_asset_id = $3, bank_account_id = coalesce($4::uuid, bank_account_id) WHERE id = $1`, [id, entryId, assetId, bank]);
  return { entryId, assetId };
}

/**
 * Pays an instalment: Dr the liability (the principal) and Dr the interest account (the interest) / Cr the bank (the instalment). Instalments are paid in
 * order. One whose entry was reversed in the Journal is due again and is paid again here.
 */
export async function payInstalment(db: Db, companyId: string, id: string, no: number, x: { date?: string; bankAccountId?: string | null } = {}): Promise<{ entryId: string }> {
  const f = await load(db, companyId, id, true);
  if (f.status !== 'active') bad('Start the financing first.', 'err.financingNotStarted');
  const i = (await db.query(
    `SELECT i.*, i.due_date::text AS due_text, ${ENTRY_PAID} AS paid FROM financing_instalments i WHERE i.financing_id = $1 AND i.no = $2 FOR UPDATE`, [id, no])).rows[0] ?? notFound();
  if (i.paid) bad('This instalment is already paid.', 'err.financingPaidAlready');
  const earlier = (await db.query(
    `SELECT i.no FROM financing_instalments i WHERE i.financing_id = $1 AND i.no < $2 AND NOT ${ENTRY_PAID} ORDER BY i.no LIMIT 1`, [id, no])).rows[0];
  if (earlier) bad(`Pay instalment ${earlier.no} first.`, 'err.financingOrder');
  const date = x.date ? String(x.date) : i.due_text;
  if (!DATE.test(date) || Number.isNaN(Date.parse(date))) bad('Enter the payment date.', 'err.date');
  if (date < f.start_text) bad('The payment cannot be dated before the financing started.', 'err.financingDate');
  const bank = await bankOf(db, companyId, x.bankAccountId, f.bank_account_id);
  const principal = toMinor(i.principal), interest = toMinor(i.interest), payment = toMinor(i.payment);
  const entryId = await postEntry(db, {
    companyId, entryDate: date, memo: `${f.number} · ${f.name} · instalment ${no} of ${(await db.query('SELECT count(*)::int AS n FROM financing_instalments WHERE financing_id = $1', [id])).rows[0].n}`,
    sourceType: 'financing_payment', sourceId: i.id,
    lines: [
      ...(principal > 0n ? [{ accountId: f.liability_account_id, debit: fromMinor(principal) }] : []),
      ...(interest > 0n ? [{ accountId: f.interest_account_id, costCentreId: f.cost_centre_id, debit: fromMinor(interest) }] : []),
      { accountId: bank, credit: fromMinor(payment) },
    ],
  });
  await db.query('UPDATE financing_instalments SET entry_id = $2, paid_on = $3 WHERE id = $1', [i.id, entryId, date]);
  return { entryId };
}

const LIST_COLS = `f.id, f.number, f.kind, f.name, f.name_ar AS "nameAr", f.status, f.start_date::text AS "startDate", f.term_months AS "termMonths", f.frequency, f.annual_rate_pct::text AS "annualRatePct",
  f.financed::text, f.paid_at_start::text AS "paidAtStart", c.name AS supplier`;

export async function list(db: Db, companyId: string, today: string) {
  const rows = (await db.query(
    `SELECT ${LIST_COLS},
            coalesce(sum(i.principal) FILTER (WHERE ${ENTRY_PAID}), 0)::text AS "principalPaid",
            count(i.id)::int AS instalments, count(i.id) FILTER (WHERE ${ENTRY_PAID})::int AS paid,
            count(i.id) FILTER (WHERE NOT ${ENTRY_PAID} AND i.due_date <= $2::date AND f.status = 'active')::int AS due,
            min(i.due_date) FILTER (WHERE NOT ${ENTRY_PAID})::text AS "nextDue"
     FROM financings f LEFT JOIN contacts c ON c.id = f.contact_id LEFT JOIN financing_instalments i ON i.financing_id = f.id
     WHERE f.company_id = $1 GROUP BY f.id, c.name ORDER BY f.status, f.start_date DESC, f.number DESC`, [companyId, today])).rows;
  return rows.map((r) => ({ ...r, outstanding: r.status === 'active' ? fromMinor(toMinor(r.financed) - toMinor(r.principalPaid)) : r.financed }));
}

export interface InstalmentRow {
  id: string; no: number; dueDate: string; payment: string; interest: string; principal: string; balance: string;
  paid: boolean; paidOn: string | null; [extra: string]: unknown;
}

export async function get(db: Db, companyId: string, id: string, today: string) {
  const f = (await db.query(
    `SELECT f.id, f.number, f.kind, f.name, f.name_ar AS "nameAr", f.contact_id AS "contactId", c.name AS supplier, f.status, f.start_date::text AS "startDate", f.term_months AS "termMonths",
            f.frequency, f.timing, f.annual_rate_pct::text AS "annualRatePct", f.financed::text, f.paid_at_start::text AS "paidAtStart", f.asset_account_id AS "assetAccountId",
            aa.code || ' ' || aa.name AS "assetAccount", f.liability_account_id AS "liabilityAccountId", la.code || ' ' || la.name AS "liabilityAccount",
            f.interest_account_id AS "interestAccountId", ia.code || ' ' || ia.name AS "interestAccount", f.bank_account_id AS "bankAccountId", f.cost_centre_id AS "costCentreId",
            f.register_asset AS "registerAsset", f.useful_life_months AS "usefulLifeMonths", f.residual_value::text AS "residualValue", f.notes,
            f.start_entry_id AS "startEntryId", f.fixed_asset_id AS "fixedAssetId", fa.number AS "assetNumber"
     FROM financings f JOIN accounts aa ON aa.id = f.asset_account_id JOIN accounts la ON la.id = f.liability_account_id JOIN accounts ia ON ia.id = f.interest_account_id
     LEFT JOIN contacts c ON c.id = f.contact_id LEFT JOIN fixed_assets fa ON fa.id = f.fixed_asset_id
     WHERE f.id = $1 AND f.company_id = $2`, [id, companyId])).rows[0] ?? notFound();
  const rows = (await db.query(
    `SELECT i.id, i.no, i.due_date::text AS "dueDate", i.payment::text, i.interest::text, i.principal::text, i.balance::text, ${ENTRY_PAID} AS paid, i.paid_on::text AS "paidOn", i.entry_id AS "entryId"
     FROM financing_instalments i WHERE i.financing_id = $1 ORDER BY i.no`, [id])).rows as InstalmentRow[];
  const state = (r: { paid: boolean; dueDate: string }) => (r.paid ? 'paid' : f.status === 'active' && r.dueDate <= today ? 'due' : 'upcoming');
  const principalPaid = rows.filter((r) => r.paid).reduce((s, r) => s + toMinor(r.principal), 0n);
  const outstanding = f.status === 'active' ? toMinor(f.financed) - principalPaid : toMinor(f.financed);
  // The liability account as this financing left it (its start entry and its payments, and the reversals of either), against what the schedule says is owed.
  let ledger: string | null = null, agrees: boolean | null = null;
  if (f.status === 'active') {
    const v = (await db.query(
      `WITH own AS (SELECT e.id FROM journal_entries e WHERE e.company_id = $1 AND ((e.source_type = 'financing_start' AND e.source_id = $2)
                      OR (e.source_type = 'financing_payment' AND e.source_id IN (SELECT id FROM financing_instalments WHERE financing_id = $2)))),
            all_e AS (SELECT id FROM own UNION SELECT r.id FROM journal_entries r WHERE r.reverses_entry_id IN (SELECT id FROM own))
       SELECT coalesce(sum(l.credit - l.debit), 0)::numeric(18,2)::text AS v FROM journal_lines l WHERE l.entry_id IN (SELECT id FROM all_e) AND l.account_id = $3`,
      [companyId, id, f.liabilityAccountId])).rows[0].v as string;
    ledger = v; agrees = toMinor(v) === outstanding;
  }
  const interestToCome = rows.filter((r) => !r.paid).reduce((s, r) => s + toMinor(r.interest), 0n);
  return {
    ...f, instalments: rows.map((r) => ({ ...r, state: state(r) })), outstanding: fromMinor(outstanding), interestToCome: fromMinor(interestToCome), assetCost: fromMinor(toMinor(f.financed) + toMinor(f.paidAtStart)),
    ledgerLiability: ledger, agrees, periodMonths: FREQ_MONTHS[f.frequency as Frequency],
  };
}

export const todayOf = (db: Db, companyId: string) => companyToday(db, companyId);
