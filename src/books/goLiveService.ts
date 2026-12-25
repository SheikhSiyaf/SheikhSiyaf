// Migration and go-live (db/migrations/0106_go_live.sql). The steps come from what is true in the books right now, the Migration Report
// proves the opening figures (the trial balance balances, the receivables and payables accounts agree with the customers and suppliers),
// a second person signs off, and the company goes live: every period before the go-live date is locked. All amounts are exact (src/money.ts).
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { fromMinor, toMinor } from '../money.js';
import { trialBalance } from '../ledger/ledger.js';
import { contactBalances } from './ledgerService.js';
import { SYSTEM_ACCOUNTS } from './chartTemplate.js';
import { productionAllowed } from './einvoiceService.js';

const bad = (message: string, key: string, details?: string[]): never => { throw new HttpError(400, message, key, details); };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const day = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : d ? String(d).slice(0, 10) : null);
const before = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);

export type State = 'not_started' | 'migrating' | 'submitted' | 'live';
export type Phase = 'prepare' | 'setup' | 'import' | 'verify' | 'signoff' | 'golive';
export interface Step {
  key: string; phase: Phase;
  /** auto: the books prove it. manual: a person ticks it. */
  kind: 'auto' | 'manual'; who: 'accountant' | 'client' | 'reviewer'; optional?: boolean;
  done: boolean; doneAt?: string | null;
  /** An import step the person can mark "nothing to import" (the company has no such data). `skipped` is true when they did. */
  canSkip?: boolean; skipped?: boolean;
  /** where in the books the step is done */ where: [string, string] | null;
}
/** Entries that post to Receivables or Payables without a customer or supplier: the usual reason the account and the people's balances differ. */
export interface Unassigned { count: number; amount: string; entries: { entryId: string; date: string; memo: string; sourceType: string | null; amount: string }[] }
export interface Report {
  date: string;                               // the go-live date; the figures are as at the day before
  asOf: string;
  trial: { debit: string; credit: string; balanced: boolean; accounts: number };
  /** When the control account and the people's balances differ, `unassigned` names the entries behind the difference: lines on the account that carry no customer or supplier. */
  receivables: { ledger: string; customers: string; agrees: boolean; unassigned?: Unassigned };
  payables: { ledger: string; suppliers: string; agrees: boolean; unassigned?: Unassigned };
  /** The fixed asset register must agree with the books: cost against the asset accounts, accumulated depreciation against account 1590. */
  assets: { count: number; cost: { register: string; ledger: string; agrees: boolean }; depreciation: { register: string; ledger: string; agrees: boolean } };
  /** Saudi VAT-registered companies must have a ZATCA Production device before sign-off, wherever Production is available on this site. */
  zatca: { required: boolean; connected: boolean };
  /** The old system's closing trial balance, when one was brought in: the accounts where the books differ from it. */
  /** Bank accounts whose last statement balance at the day before go-live differs from the books. */
  banks: { code: string; name: string; statement: string; ledger: string }[];
  reference: { provided: boolean; differences: { code: string; name: string; ledger: string; reference: string }[] };
  counts: { accounts: number; customers: number; suppliers: number; items: number; openInvoices: number; openBills: number; openingEntries: number };
  problems: string[];
  ok: boolean;
}

async function row(db: Db, companyId: string) {
  return (await db.query('SELECT * FROM go_live WHERE company_id = $1', [companyId])).rows[0] ?? null;
}

/** The onboarding order is: migrate the data, connect ZATCA Production, then the final Migration Report and sign-off. Where Production is available on
 *  this site, a Saudi VAT-registered company is not ready to go live without an active Production device. */
async function zatcaState(db: Db, companyId: string): Promise<{ required: boolean; connected: boolean }> {
  const c = (await db.query(`SELECT country, vat_status::text AS vs FROM companies WHERE id = $1`, [companyId])).rows[0];
  const connected = (await db.query(`SELECT 1 FROM einvoice_devices WHERE company_id = $1 AND environment = 'production' AND status = 'active' LIMIT 1`, [companyId])).rows.length > 0;
  return { required: Boolean(productionAllowed() && c?.country === 'SA' && c?.vs === 'registered'), connected };
}

/** The lines on a control account (Receivables 1100, Payables 2000) that belong to no customer or supplier: not named on the line, and not from a document or payment that has one.
 *  Their total is exactly the difference between the account and the sum of the people's balances. Amounts are in the account's own direction (receivables: debit less credit). */
export async function unassignedLines(db: Db, companyId: string, code: string, asOf: string, credit: boolean): Promise<Unassigned> {
  const rows = (await db.query(
    `SELECT e.id AS "entryId", e.entry_date::text AS date, coalesce(e.memo, '') AS memo, e.source_type AS "sourceType",
            (${credit ? '-' : ''}sum(l.debit - l.credit))::numeric(18,2)::text AS amount
     FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id JOIN accounts a ON a.id = l.account_id AND a.code = $3
     WHERE e.company_id = $1 AND e.entry_date <= $2 AND l.contact_id IS NULL
       AND NOT coalesce(e.source_id IN (SELECT id FROM documents WHERE contact_id IS NOT NULL) OR e.source_id IN (SELECT id FROM payments WHERE contact_id IS NOT NULL), false)
       AND e.reverses_entry_id IS NULL AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reverses_entry_id = e.id)   -- a reversed entry and its reversal cancel: nothing to fix
     GROUP BY e.id HAVING sum(l.debit - l.credit) <> 0 ORDER BY e.entry_date, e.id`, [companyId, asOf, code])).rows;
  return { count: rows.length, amount: fromMinor(rows.reduce((a, x) => a + toMinor(x.amount), 0n)), entries: rows.slice(0, 10) };
}

export async function report(db: Db, companyId: string): Promise<Report> {
  const g = await row(db, companyId) ?? bad('Start the migration first.', 'err.goLiveNotStarted');
  const date = day(g.go_live_date)!, asOf = before(date);
  const tb = await trialBalance(db, companyId, asOf);
  let debit = 0n, credit = 0n;
  for (const r of tb) { debit += toMinor(String(r.debit)); credit += toMinor(String(r.credit)); }
  const net = (code: string) => tb.filter((r) => r.code === code).reduce((a, r) => a + toMinor(String(r.debit)) - toMinor(String(r.credit)), 0n);
  const sum = (rows: { balance: string }[]) => rows.reduce((a, r) => a + toMinor(r.balance), 0n);
  const customers = sum(await contactBalances(db, companyId, 'customer', asOf));
  const suppliers = sum(await contactBalances(db, companyId, 'supplier', asOf));
  const recv = net(SYSTEM_ACCOUNTS.receivables), pay = -net(SYSTEM_ACCOUNTS.payables);
  const n = async (sql: string) => Number((await db.query(sql, sql.includes('$2') ? [companyId, asOf] : [companyId])).rows[0].n);
  const counts = {
    accounts: await n('SELECT count(*)::int AS n FROM accounts WHERE company_id = $1'),
    customers: await n('SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND is_customer'),
    suppliers: await n('SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND is_supplier'),
    items: await n('SELECT count(*)::int AS n FROM items WHERE company_id = $1'),
    openInvoices: await n(`SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND is_opening AND type = 'invoice'`),
    openBills: await n(`SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND is_opening AND type = 'bill'`),
    openingEntries: await n('SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1 AND entry_date <= $2'),
  };
  const r: Report = {
    date, asOf,
    trial: { debit: fromMinor(debit), credit: fromMinor(credit), balanced: debit === credit, accounts: tb.length },
    receivables: { ledger: fromMinor(recv), customers: fromMinor(customers), agrees: recv === customers },
    payables: { ledger: fromMinor(pay), suppliers: fromMinor(suppliers), agrees: pay === suppliers },
    counts, zatca: await zatcaState(db, companyId), problems: [], ok: false, reference: { provided: false, differences: [] }, banks: [],
    assets: { count: 0, cost: { register: '0.00', ledger: '0.00', agrees: true }, depreciation: { register: '0.00', ledger: '0.00', agrees: true } },
  };
  {
    // The register (each asset's cost and its one accumulated figure) against the ledger at the day before go-live.
    const reg = (await db.query(
      `SELECT count(*)::int AS n, coalesce(sum(f.cost), 0)::text AS cost,
              coalesce(sum(f.opening_depreciation + coalesce((SELECT sum(l.amount) FROM depreciation_lines l JOIN depreciation_runs r ON r.id = l.run_id WHERE l.asset_id = f.id AND r.period_end <= $2), 0)), 0)::text AS acc,
              coalesce(array_agg(DISTINCT a.code), '{}') AS codes
       FROM fixed_assets f JOIN accounts a ON a.id = f.asset_account_id WHERE f.company_id = $1 AND f.status = 'active' AND f.purchase_date <= $2`, [companyId, asOf])).rows[0];
    // Cost in the books: every fixed asset account of the standard chart (1500 to 1589) and any other account the register uses.
    const codes = new Set<string>(reg.codes as string[]);
    const ledgerCost = tb.filter((x) => (String(x.code) >= SYSTEM_ACCOUNTS.equipment && String(x.code) < SYSTEM_ACCOUNTS.accumulatedDepreciation) || codes.has(String(x.code)))
      .reduce((a, x) => a + toMinor(String(x.debit)) - toMinor(String(x.credit)), 0n);
    const ledgerAcc = -net(SYSTEM_ACCOUNTS.accumulatedDepreciation);
    const rc = toMinor(reg.cost), ra = toMinor(reg.acc);
    r.assets = { count: reg.n, cost: { register: fromMinor(rc), ledger: fromMinor(ledgerCost), agrees: rc === ledgerCost }, depreciation: { register: fromMinor(ra), ledger: fromMinor(ledgerAcc), agrees: ra === ledgerAcc } };
  }
  {
    // The old closing trial balance against ours, account by account, in net terms (debit less credit).
    const ref = (await db.query('SELECT code, (debit - credit)::numeric(18,2)::text AS net FROM go_live_reference WHERE company_id = $1', [companyId])).rows;
    if (ref.length) {
      const names = new Map((await db.query('SELECT code, name FROM accounts WHERE company_id = $1', [companyId])).rows.map((x) => [x.code as string, x.name as string]));
      const mine = new Map<string, bigint>();
      for (const x of tb) mine.set(String(x.code), (mine.get(String(x.code)) ?? 0n) + toMinor(String(x.debit)) - toMinor(String(x.credit)));
      const theirs = new Map(ref.map((x) => [x.code as string, toMinor(x.net)]));
      const diffs: Report['reference']['differences'] = [];
      for (const code of [...new Set([...mine.keys(), ...theirs.keys()])].sort()) {
        const a = mine.get(code) ?? 0n, b = theirs.get(code) ?? 0n;
        if (a !== b) diffs.push({ code, name: names.get(code) ?? '', ledger: fromMinor(a), reference: fromMinor(b) });
      }
      r.reference = { provided: true, differences: diffs };
    }
  }
  {
    // The bank statement history: the balance on the bank's last line up to the day before go-live against the bank account in the books.
    const last = (await db.query(
      `SELECT DISTINCT ON (s.bank_account_id) a.code, a.name, s.balance::numeric(18,2)::text AS bal
       FROM bank_statement_lines s JOIN bank_accounts b ON b.id = s.bank_account_id JOIN accounts a ON a.id = b.account_id
       WHERE s.company_id = $1 AND s.txn_date <= $2 AND s.balance IS NOT NULL
       ORDER BY s.bank_account_id, s.txn_date DESC, s.created_at DESC, s.id DESC`, [companyId, asOf])).rows;
    for (const x of last) {
      const l = net(x.code), st = toMinor(x.bal);
      if (l !== st) r.banks.push({ code: x.code, name: x.name, statement: fromMinor(st), ledger: fromMinor(l) });
    }
  }
  if (!r.receivables.agrees) r.receivables.unassigned = await unassignedLines(db, companyId, SYSTEM_ACCOUNTS.receivables, asOf, false);
  if (!r.payables.agrees) r.payables.unassigned = await unassignedLines(db, companyId, SYSTEM_ACCOUNTS.payables, asOf, true);
  if (r.banks.length) r.problems.push('golive.p.bank');
  if (r.reference.differences.length) r.problems.push('golive.p.reference');
  const noOpening = (await db.query(`SELECT done FROM go_live_ticks WHERE company_id = $1 AND key = 'no_opening'`, [companyId])).rows[0]?.done === true;
  if (counts.openingEntries === 0 && !noOpening) r.problems.push('golive.p.noOpening');
  if (!r.trial.balanced) r.problems.push('golive.p.unbalanced');
  if (!r.receivables.agrees) r.problems.push('golive.p.receivables');
  if (!r.payables.agrees) r.problems.push('golive.p.payables');
  if (!r.assets.cost.agrees) r.problems.push('golive.p.assetsCost');
  if (!r.assets.depreciation.agrees) r.problems.push('golive.p.assetsDep');
  if (r.zatca.required && !r.zatca.connected) r.problems.push('golive.p.zatca');
  r.ok = r.problems.length === 0;
  return r;
}

export async function status(db: Db, companyId: string) {
  const g = await row(db, companyId);
  const facts = (await db.query(
    `SELECT co.address <> 'To be completed in company settings' AS company, co.country,
        (SELECT count(*) FROM accounts WHERE company_id = $1)::int AS accounts,
        EXISTS (SELECT 1 FROM contacts WHERE company_id = $1 AND (is_customer OR is_supplier)) AS contacts,
        EXISTS (SELECT 1 FROM journal_entries WHERE company_id = $1) AS opening,
        EXISTS (SELECT 1 FROM documents WHERE company_id = $1 AND is_opening) AS docs,
        EXISTS (SELECT 1 FROM einvoice_devices d WHERE d.company_id = $1 AND d.status = 'active') AS zatca
     FROM companies co WHERE co.id = $1`, [companyId])).rows[0];
  const ticks = new Map((await db.query('SELECT key, done, done_at AS "doneAt" FROM go_live_ticks WHERE company_id = $1', [companyId])).rows.map((r) => [r.key as string, r]));
  const rep = g && g.status !== 'live' ? await report(db, companyId) : (g?.report as Report | null) ?? null;
  const live = g?.status === 'live', submitted = g?.status === 'submitted' || live;
  const auto = (key: string, phase: Phase, done: boolean, where: [string, string] | null, who: Step['who'] = 'accountant'): Step => ({ key, phase, kind: 'auto', who, done, where });
  const manual = (key: string, phase: Phase, where: [string, string] | null, who: Step['who'] = 'accountant', optional = false): Step => {
    const t = ticks.get(key);
    return { key, phase, kind: 'manual', who, optional: optional || undefined, done: Boolean(t?.done), doneAt: t?.done ? t.doneAt : null, where };
  };
  // An import step the company has nothing for: the person says so, and the step counts as done (the Migration Report still checks the figures).
  const importStep = (key: 'contacts' | 'opening' | 'open_documents', have: boolean): Step => {
    const t = ticks.get(`no_${key}`), skipped = !have && Boolean(t?.done);
    return { ...auto(key, 'import', have || skipped, ['Ledger', 'import-data']), canSkip: true, skipped, doneAt: skipped ? t!.doneAt : null };
  };
  const steps: Step[] = [
    auto('plan', 'prepare', Boolean(g), null),
    manual('old_reports', 'prepare', null),
    manual('users', 'prepare', null),
    auto('company', 'prepare', Boolean(facts.company), ['Settings', 'company']),
    auto('chart', 'setup', facts.accounts > 0, ['Ledger', 'chart-of-accounts']),
    manual('bank', 'setup', ['Bank', 'accounts']),
    importStep('contacts', Boolean(facts.contacts)),
    manual('items', 'import', ['Ledger', 'import-data'], 'accountant', true),
    importStep('opening', Boolean(facts.opening)),
    importStep('open_documents', Boolean(facts.docs)),
    manual('vat_opening', 'import', null),
    auto('assets', 'import', Boolean(rep?.assets ? rep.assets.cost.agrees && rep.assets.depreciation.agrees : live || submitted), ['Ledger', 'import-data']),
    auto('report', 'verify', Boolean(rep?.ok) || submitted, null),
    manual('client_check', 'verify', null, 'client'),
    auto('submit', 'signoff', submitted, null),
    auto('signoff', 'signoff', live, null, 'reviewer'),
  ];
  if (facts.country === 'SA') steps.push(auto('zatca', 'golive', Boolean(facts.zatca), ['Settings', 'zatca-integration']));
  const required = steps.filter((x) => !x.optional);
  const progress = { done: required.filter((x) => x.done).length, total: required.length };
  const target = day(g?.target_date);
  const daysLeft = target && !live ? Math.ceil((Date.parse(`${target}T00:00:00Z`) - Date.now()) / 86400000) : null;
  return {
    state: (g?.status ?? 'not_started') as State, goLiveDate: day(g?.go_live_date), targetDate: target, daysLeft,
    startedAt: g?.started_at ?? null, submittedAt: g?.submitted_at ?? null, signedAt: g?.signed_at ?? null, returnedNote: g?.returned_note ?? null,
    submittedBy: g?.submitted_by ?? null, steps, progress, complete: progress.done === progress.total, report: rep,
  };
}

/** Tick or untick an item that only a person can vouch for. */
export async function tick(db: Db, companyId: string, key: string, done: boolean) {
  try { await db.query('SELECT go_live_tick($1, $2, $3)', [companyId, key, done]); }
  catch (e) { throw friendly(e); }
}

export async function start(db: Db, companyId: string, b: { goLiveDate?: string; targetDate?: string | null }) {
  const d = b.goLiveDate ?? '';
  if (!DATE.test(d) || Number.isNaN(Date.parse(d))) bad('Choose the go-live date.', 'err.date');
  if (!d.endsWith('-01')) bad('The go-live date must be the first day of a month.', 'err.goLiveDate');
  if (b.targetDate && (!DATE.test(b.targetDate) || Number.isNaN(Date.parse(b.targetDate)))) bad('Choose the target date.', 'err.date');
  try { await db.query('SELECT go_live_start($1, $2, $3)', [companyId, d, b.targetDate || null]); }
  catch (e) { throw friendly(e); }
}

export async function submit(db: Db, companyId: string) {
  const r = await report(db, companyId);
  if (!r.ok) bad('The Migration Report is not ready: fix what it lists first.', 'err.goLiveNotReady', r.problems);
  try { await db.query('SELECT go_live_submit($1, $2)', [companyId, JSON.stringify(r)]); }
  catch (e) { throw friendly(e); }
}

export async function returnForFixes(db: Db, companyId: string, note: string) {
  try { await db.query('SELECT go_live_return($1, $2)', [companyId, note]); }
  catch (e) { throw friendly(e); }
}

/** The report is worked out again at sign-off, so what is signed is what the books say now. */
export async function approve(db: Db, companyId: string) {
  const r = await report(db, companyId);
  if (!r.ok) bad('The Migration Report is no longer ready: the books changed. Send it back to be fixed.', 'err.goLiveNotReady', r.problems);
  try { await db.query('SELECT go_live_approve($1, $2)', [companyId, JSON.stringify(r)]); }
  catch (e) { throw friendly(e); }
}

/** The database's plain-language refusals, passed on with a key the screen can translate. */
function friendly(e: unknown): unknown {
  const m = String((e as Error)?.message ?? '');
  if (/Start the migration first/.test(m)) return new HttpError(400, m, 'err.goLiveNotStarted');
  if (/proved by the books/.test(m)) return new HttpError(400, m, 'err.goLiveAutoItem');
  if (/cannot change the checklist/.test(m)) return new HttpError(403, m, 'err.goLiveRole');
  if (/already live/.test(m)) return new HttpError(400, m, 'err.goLiveLive');
  if (/Someone else/.test(m)) return new HttpError(403, m, 'err.goLiveSelf');
  if (/Only a partner|cannot (start|submit)/.test(m)) return new HttpError(403, m, 'err.goLiveRole');
  if (/crosses the go-live date/.test(m)) return new HttpError(400, m, 'err.goLivePeriod');
  if (/not waiting|not in progress|Send it back|Say what/.test(m)) return new HttpError(400, m, 'err.goLiveState');
  return e;
}
