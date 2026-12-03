// Migration and go-live (db/migrations/0106_go_live.sql). The steps come from what is true in the books right now, the Migration Report
// proves the opening figures (the trial balance balances, the receivables and payables accounts agree with the customers and suppliers),
// a second person signs off, and the company goes live: every period before the go-live date is locked. All amounts are exact (src/money.ts).
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { fromMinor, toMinor } from '../money.js';
import { trialBalance } from '../ledger/ledger.js';
import { contactBalances } from './ledgerService.js';
import { SYSTEM_ACCOUNTS } from './chartTemplate.js';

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
  /** where in the books the step is done */ where: [string, string] | null;
}
export interface Report {
  date: string;                               // the go-live date; the figures are as at the day before
  asOf: string;
  trial: { debit: string; credit: string; balanced: boolean; accounts: number };
  receivables: { ledger: string; customers: string; agrees: boolean };
  payables: { ledger: string; suppliers: string; agrees: boolean };
  counts: { accounts: number; customers: number; suppliers: number; items: number; openInvoices: number; openBills: number; openingEntries: number };
  problems: string[];
  ok: boolean;
}

async function row(db: Db, companyId: string) {
  return (await db.query('SELECT * FROM go_live WHERE company_id = $1', [companyId])).rows[0] ?? null;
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
    counts, problems: [], ok: false,
  };
  if (counts.openingEntries === 0) r.problems.push('golive.p.noOpening');
  if (!r.trial.balanced) r.problems.push('golive.p.unbalanced');
  if (!r.receivables.agrees) r.problems.push('golive.p.receivables');
  if (!r.payables.agrees) r.problems.push('golive.p.payables');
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
  const steps: Step[] = [
    auto('plan', 'prepare', Boolean(g), null),
    manual('old_reports', 'prepare', null),
    manual('users', 'prepare', null),
    auto('company', 'prepare', Boolean(facts.company), ['Settings', 'company']),
    auto('chart', 'setup', facts.accounts > 0, ['Ledger', 'chart-of-accounts']),
    manual('bank', 'setup', ['Bank', 'accounts']),
    auto('contacts', 'import', Boolean(facts.contacts), ['Ledger', 'import-data']),
    manual('items', 'import', ['Ledger', 'import-data'], 'accountant', true),
    auto('opening', 'import', Boolean(facts.opening), ['Ledger', 'import-data']),
    auto('open_documents', 'import', Boolean(facts.docs), ['Ledger', 'import-data']),
    manual('vat_opening', 'import', null),
    auto('report', 'verify', Boolean(rep?.ok) || submitted, null),
    manual('client_check', 'verify', null, 'client'),
    auto('submit', 'signoff', submitted, null),
    auto('signoff', 'signoff', live, null, 'reviewer'),
  ];
  if (facts.country === 'SA') steps.push(auto('zatca', 'golive', Boolean(facts.zatca), ['Sales', 'e-invoicing']));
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
