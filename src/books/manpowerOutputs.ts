// Manpower rental, step M3 (db/migrations/0100): what an approved timesheet creates, once, and how it is taken back.
//   payroll: an input the HRM payroll run picks up (overtime hours and unpaid days); after a payroll was posted, an adjustment for the next run;
//   invoice: lines inside one draft invoice per customer and billing period (an ordinary draft in Sales); after it was posted, a draft credit note.
// The pay and the bill both come from the rules in src/manpower/rules.ts and the payroll engine; nothing is typed in by hand.
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { divRoundHalfUp, fromMinor, toMinor, type Minor } from '../money.js';
import * as R from '../manpower/rules.js';
import * as Pay from './payroll.js';
import { rules } from './manpowerService.js';
import { prepareRun } from './hrmService.js';
import { deleteDraft, issueDocument, saveDraft } from './documentsService.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
const today = () => new Date().toISOString().slice(0, 10);

interface Sheet { id: string; companyId: string; month: string; workerId: string; role: string; billRate: string; billPer: 'hour' | 'day' | 'month'; contractId: string; contractNumber: string; reference: string | null;
  customerId: string; cutOff: number; otMult: number; restMult: number; holMult: number; minHours: string; vatCode: string; costCentreId: string | null; terms: number; worker: string }
async function sheetOf(db: Db, id: string): Promise<{ s: Sheet; rows: R.DayRow[] }> {
  const s = (await db.query(`SELECT t.id, t.company_id AS "companyId", to_char(t.month, 'YYYY-MM') AS month, a.worker_id AS "workerId", a.role, a.bill_rate::text AS "billRate", a.bill_per AS "billPer", k.id AS "contractId",
      k.number AS "contractNumber", k.reference, k.customer_id AS "customerId", k.cut_off_day AS "cutOff", k.ot_mult AS "otMult", k.rest_day_mult AS "restMult", k.holiday_mult AS "holMult",
      k.min_guaranteed_hours::text AS "minHours", k.vat_code AS "vatCode", k.cost_centre_id AS "costCentreId", k.payment_terms_days AS terms, w.name AS worker
    FROM manpower_timesheets t JOIN manpower_assignments a ON a.id = t.assignment_id JOIN manpower_contracts k ON k.id = a.contract_id JOIN contacts w ON w.id = a.worker_id WHERE t.id = $1`, [id])).rows[0] as Sheet | undefined;
  if (!s) throw new HttpError(404, 'Not found.', 'err.notFound');
  const rows = (await db.query(`SELECT to_char(work_date, 'YYYY-MM-DD') AS date, day_type AS type, hours::text AS hours FROM manpower_timesheet_days WHERE timesheet_id = $1 ORDER BY work_date`, [id])).rows
    .map((r) => ({ date: r.date, type: r.type, hours: Math.round(Number(r.hours) * 100) }) as R.DayRow);
  return { s, rows };
}
const account = async (db: Db, companyId: string, code: string) => (await db.query('SELECT id FROM accounts WHERE company_id = $1 AND code = $2', [companyId, code])).rows[0]?.id as string | undefined
  ?? bad(`This client's chart of accounts has no account ${code}.`, 'err.chart');
const monthEndOf = (m: string) => R.monthEnd(`${m}-01`);

export interface Outputs { payroll: 'refreshed' | 'next_run' | 'adjustment' | 'removed' | 'adjusted_back' | 'none'; invoices: { documentId: string | null; customer: string; from: string; to: string; posted?: string }[];
  credits: { documentId: string; from: string; to: string }[]; autoPost: { documentId: string; ok: boolean; message?: string }[] }

// ------------------------------------------------------------------ pay
/** What the payroll engine pays for these extra hours, less the unpaid days: the amount an adjustment carries. */
async function payAmount(db: Db, companyId: string, contactId: string, extraHours: number, unpaidDays: number): Promise<Minor> {
  const p = (await db.query(`SELECT basic::text, housing::text, transport::text, other_allowance::text AS other FROM employee_profiles WHERE contact_id = $1`, [contactId])).rows[0];
  if (!p) return 0n;
  const country = (await db.query('SELECT country FROM companies WHERE id = $1', [companyId])).rows[0].country as Pay.Country;
  const pay: Pay.PayStructure = { basic: toMinor(p.basic), housing: toMinor(p.housing), transport: toMinor(p.transport), other: toMinor(p.other) };
  return Pay.overtimePay(country, pay, Math.round(extraHours * 100)) - divRoundHalfUp(Pay.monthlyWage(pay) * BigInt(unpaidDays), 30n);
}
async function runOf(db: Db, companyId: string, month: string) {
  return (await db.query('SELECT id, status FROM payroll_runs WHERE company_id = $1 AND period_end = $2::date', [companyId, monthEndOf(month)])).rows[0] as { id: string; status: string } | undefined;
}
async function addAdjustment(db: Db, s: { companyId: string; id: string; workerId: string; month: string }, amount: Minor, note: string) {
  if (amount === 0n) return;
  await db.query(`INSERT INTO manpower_payroll_adjustments (company_id, contact_id, timesheet_id, month, amount, note) VALUES ($1,$2,$3,$4::date,$5,$6)`, [s.companyId, s.workerId, s.id, `${s.month}-01`, fromMinor(amount), note]);
}

// ------------------------------------------------------------------ the invoice
const LABEL: Record<string, string> = { regular: 'Regular hours | ساعات عادية', overtime: 'Overtime | ساعات إضافية', restDay: 'Rest-day work | عمل في يوم الراحة', holiday: 'Public-holiday work | عمل في عطلة رسمية',
  minimum: 'Minimum guaranteed hours | الحد الأدنى المضمون من الساعات' };
async function rateOn(db: Db, contractId: string, role: string, day: string, fallback: { rate: string; per: 'hour' | 'day' | 'month' }) {
  const r = (await db.query(`SELECT rate::text, per FROM manpower_rates WHERE contract_id = $1 AND lower(role) = lower($2) AND effective_from <= $3 AND (effective_to IS NULL OR effective_to >= $3)`, [contractId, role, day])).rows[0];
  return r ? { rate: r.rate as string, per: r.per as 'hour' | 'day' | 'month' } : fallback;
}
/** Brings one customer's draft invoice for a billing period up to date from the live manpower lines; creates it, or deletes it when nothing is left. */
async function rebuildDraft(db: Db, companyId: string, customerId: string, from: string, to: string): Promise<string | null> {
  const mine = (await db.query(`SELECT l.id, l.description, l.quantity::text AS q, l.unit_price::text AS p, l.document_id, k.vat_code AS "vatCode", k.cost_centre_id AS "costCentreId", k.number AS contract, k.payment_terms_days AS terms
    FROM manpower_invoice_lines l JOIN manpower_contracts k ON k.id = l.contract_id LEFT JOIN documents d ON d.id = l.document_id
    WHERE l.company_id = $1 AND l.customer_id = $2 AND l.period_from = $3 AND l.status = 'active' AND (l.document_id IS NULL OR d.status = 'draft') ORDER BY k.number, l.seq`, [companyId, customerId, from])).rows;
  const docId = (await db.query(`SELECT document_id FROM (
      SELECT l.document_id FROM manpower_invoice_lines l JOIN documents d ON d.id = l.document_id WHERE l.company_id = $1 AND l.customer_id = $2 AND l.period_from = $3 AND d.status = 'draft' AND l.document_id IS NOT NULL
      UNION ALL SELECT x.document_id FROM manpower_charges x JOIN documents d ON d.id = x.document_id WHERE x.company_id = $1 AND x.customer_id = $2 AND x.charge_date BETWEEN $3 AND $4 AND d.status = 'draft' AND x.status = 'billed') q LIMIT 1`,
    [companyId, customerId, from, to])).rows[0]?.document_id as string | undefined;
  // lines somebody added by hand to the draft stay: only the manpower ones are rebuilt
  let manual: { description: string; quantity: string; unitPrice: string; accountId: string; costCentreId: string | null; vatCode: string }[] = [];
  if (docId) {
    const known = new Set((await db.query('SELECT description FROM manpower_invoice_lines WHERE document_id = $1', [docId])).rows.map((r) => r.description as string));
    manual = (await db.query(`SELECT description, quantity::text AS quantity, unit_price::text AS "unitPrice", account_id AS "accountId", cost_centre_id AS "costCentreId", vat_code AS "vatCode" FROM document_lines WHERE document_id = $1 ORDER BY line_no`, [docId])).rows
      .filter((l) => !known.has(l.description));
  }
  if (!mine.length && !manual.length) { if (docId) await deleteDraft(db, docId); return null; }
  const revenue = await account(db, companyId, '4110');
  const lines = [...mine.map((l) => ({ description: l.description as string, quantity: l.q as string, unitPrice: l.p as string, accountId: revenue, costCentreId: l.costCentreId as string | null, vatCode: l.vatCode as 'standard' })), ...manual as never[]];
  const contracts = [...new Set(mine.map((l) => l.contract as string))];
  const terms = Math.max(0, ...mine.map((l) => Number(l.terms)));
  const issue = today();
  const id = await saveDraft(db, companyId, { type: 'invoice', contactId: customerId, issueDate: issue, dueDate: R.addDays(issue, terms || 30), reference: `${from} → ${to}`,
    notes: `Supply period ${from} to ${to}. Contract${contracts.length > 1 ? 's' : ''}: ${contracts.join(', ')}.`, lines: lines as never }, docId);
  await db.query(`UPDATE manpower_invoice_lines SET document_id = $2 WHERE company_id = $1 AND customer_id = $3 AND period_from = $4 AND status = 'active' AND (document_id IS NULL OR document_id = $2)`, [companyId, id, customerId, from]);
  return id;
}
async function autoPost(db: Db, ids: string[], out: Outputs) {
  for (const id of ids) {
    await db.query('SAVEPOINT mp_autopost');
    try { await issueDocument(db, id); await db.query('RELEASE SAVEPOINT mp_autopost'); out.autoPost.push({ documentId: id, ok: true }); }
    catch (e) { await db.query('ROLLBACK TO SAVEPOINT mp_autopost'); out.autoPost.push({ documentId: id, ok: false, message: (e as Error).message }); }   // it stays a draft; the approval stands
  }
}

// ------------------------------------------------------------------ approved: create both, once
export async function createOutputs(db: Db, tsId: string): Promise<Outputs> {
  const { s, rows } = await sheetOf(db, tsId), rs = await rules(db, s.companyId);
  const out: Outputs = { payroll: 'none', invoices: [], credits: [], autoPost: [] };
  const perDay = R.perDayBuckets(rows, rs), total = R.sumBuckets(perDay.map((d) => d.b));
  // ---- payroll
  const extra = (total.overtime + total.restDay + total.holiday) / 100, unpaid = Math.round(R.unpaidDays(total, rs));
  const run = await runOf(db, s.companyId, s.month);
  const late = !!run && run.status !== 'draft';
  await db.query(`INSERT INTO manpower_payroll_inputs (timesheet_id, company_id, contact_id, month, regular_hours, extra_hours, unpaid_days, sick_hours, status, late)
    VALUES ($1,$2,$3,$4::date,$5,$6,$7,$8,'active',$9)
    ON CONFLICT (timesheet_id) DO UPDATE SET regular_hours = EXCLUDED.regular_hours, extra_hours = EXCLUDED.extra_hours, unpaid_days = EXCLUDED.unpaid_days, sick_hours = EXCLUDED.sick_hours,
      status = 'active', withdrawn_at = NULL, late = EXCLUDED.late`, [tsId, s.companyId, s.workerId, `${s.month}-01`, (total.regular / 100).toFixed(2), extra.toFixed(2), unpaid, (total.sick / 100).toFixed(2), late]);
  if (late) { await addAdjustment(db, s, await payAmount(db, s.companyId, s.workerId, extra, unpaid), `Approved after the ${s.month} payroll was posted: ${s.worker}`); out.payroll = 'adjustment'; }
  else if (run) { await prepareRun(db, s.companyId, monthEndOf(s.month)); out.payroll = 'refreshed'; }
  else out.payroll = 'next_run';
  // ---- invoice lines, one billing period at a time
  const groups = R.splitByPeriods(rows, s.cutOff), biggest = [...groups].sort((a, b) => b.rows.length - a.rows.length)[0]?.billFrom;
  const touched = new Map<string, { from: string; to: string }>();
  for (const g of groups) {
    const dates = new Set(g.rows.map((r) => r.date));
    const b = R.sumBuckets(perDay.filter((d) => dates.has(d.date)).map((d) => d.b));
    const rt = await rateOn(db, s.contractId, s.role, g.billTo, { rate: s.billRate, per: s.billPer });
    const terms: R.BillTerms = { billRate: toMinor(rt.rate), per: rt.per, otMult: s.otMult, restDayMult: s.restMult, holidayMult: s.holMult, minGuaranteedHours: g.billFrom === biggest ? Math.round(Number(s.minHours) * 100) : 0 };
    for (const l of R.billLines(b, terms, rs)) {
      const description = `${s.worker} · ${s.role} · ${LABEL[l.key]} · ${s.contractNumber} (${g.billFrom} → ${g.billTo})`;
      await db.query(`INSERT INTO manpower_invoice_lines (company_id, timesheet_id, customer_id, contract_id, period_from, period_to, line_kind, description, quantity, unit_price)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (timesheet_id, period_from, line_kind) WHERE status = 'active' DO NOTHING`,
        [s.companyId, tsId, s.customerId, s.contractId, g.billFrom, g.billTo, l.key, description, (l.hours / 100).toFixed(3), fromMinor(l.rate)]);
    }
    touched.set(g.billFrom, { from: g.billFrom, to: g.billTo });
  }
  const docs: string[] = [];
  for (const t of touched.values()) {
    const id = await rebuildDraft(db, s.companyId, s.customerId, t.from, t.to);
    const cust = (await db.query('SELECT name FROM contacts WHERE id = $1', [s.customerId])).rows[0].name as string;
    out.invoices.push({ documentId: id, customer: cust, from: t.from, to: t.to });
    if (id) docs.push(id);
  }
  if (rs.autoPostInvoice) await autoPost(db, docs, out);
  return out;
}

// ------------------------------------------------------------------ re-opened: take both back
export async function removeOutputs(db: Db, tsId: string): Promise<Outputs> {
  const { s } = await sheetOf(db, tsId);
  const out: Outputs = { payroll: 'none', invoices: [], credits: [], autoPost: [] };
  // ---- invoice lines: out of a draft; for a posted invoice a draft credit note with just these lines
  const lines = (await db.query(`SELECT l.id, l.description, l.quantity::text AS q, l.unit_price::text AS p, l.document_id, l.period_from::text AS "from", l.period_to::text AS "to", d.status AS "docStatus", d.number,
      k.vat_code AS "vatCode", k.cost_centre_id AS "costCentreId" FROM manpower_invoice_lines l JOIN manpower_contracts k ON k.id = l.contract_id LEFT JOIN documents d ON d.id = l.document_id
    WHERE l.timesheet_id = $1 AND l.status = 'active' ORDER BY l.period_from, l.created_at`, [tsId])).rows;
  const redo = new Set<string>(), posted = new Map<string, typeof lines>();
  for (const l of lines) {
    if (l.document_id && l.docStatus !== 'draft') { posted.set(l.document_id, [...(posted.get(l.document_id) ?? []), l]); continue; }
    await db.query(`UPDATE manpower_invoice_lines SET status = 'removed' WHERE id = $1`, [l.id]);
    redo.add(l.from + '|' + l.to);
  }
  for (const key of redo) { const [from, to] = key.split('|') as [string, string]; await rebuildDraft(db, s.companyId, s.customerId, from, to); out.invoices.push({ documentId: null, customer: '', from, to }); }
  for (const [docId, ls] of posted) {
    const revenue = await account(db, s.companyId, '4110');
    const credit = await saveDraft(db, s.companyId, { type: 'credit_note', contactId: s.customerId, issueDate: today(), dueDate: null, reference: ls[0]!.number, originalId: docId,
      lines: ls.map((l) => ({ description: l.description, quantity: l.q, unitPrice: l.p, accountId: revenue, costCentreId: l.costCentreId, vatCode: l.vatCode })) as never });
    await db.query(`UPDATE manpower_invoice_lines SET status = 'credited', credit_document_id = $2 WHERE id = ANY($1)`, [ls.map((l) => l.id), credit]);
    out.credits.push({ documentId: credit, from: ls[0]!.from, to: ls[0]!.to });
  }
  // ---- payroll input
  const inp = (await db.query(`SELECT extra_hours::float8 AS extra, unpaid_days AS unpaid, late FROM manpower_payroll_inputs WHERE timesheet_id = $1 AND status = 'active'`, [tsId])).rows[0];
  if (inp) {
    await db.query(`UPDATE manpower_payroll_inputs SET status = 'withdrawn', withdrawn_at = now() WHERE timesheet_id = $1`, [tsId]);
    const run = await runOf(db, s.companyId, s.month);
    if (inp.late) {
      const open = await db.query(`DELETE FROM manpower_payroll_adjustments WHERE timesheet_id = $1 AND applied_run_id IS NULL RETURNING id`, [tsId]);
      if (!open.rowCount) { await addAdjustment(db, s, -(await payAmount(db, s.companyId, s.workerId, inp.extra, inp.unpaid)), `Hours of ${s.worker} withdrawn after they were paid (${s.month})`); out.payroll = 'adjusted_back'; }
      else out.payroll = 'removed';
    } else if (run && run.status !== 'draft') { await addAdjustment(db, s, -(await payAmount(db, s.companyId, s.workerId, inp.extra, inp.unpaid)), `Hours of ${s.worker} withdrawn after the ${s.month} payroll was posted`); out.payroll = 'adjusted_back'; }
    else if (run) { await prepareRun(db, s.companyId, monthEndOf(s.month)); out.payroll = 'removed'; }
    else out.payroll = 'removed';
  }
  return out;
}

// ------------------------------------------------------------------ what exists, for the screen
export async function listOutputs(db: Db, companyId: string, month: string) {
  const payroll = (await db.query(`SELECT i.timesheet_id AS "tsId", w.name AS worker, cu.name AS customer, a.role, i.status, i.late, i.regular_hours::text AS regular, i.extra_hours::text AS extra, i.unpaid_days AS "unpaidDays",
      i.sick_hours::text AS sick, r.id AS "runId", r.status AS "runStatus" FROM manpower_payroll_inputs i JOIN manpower_timesheets t ON t.id = i.timesheet_id JOIN manpower_assignments a ON a.id = t.assignment_id
      JOIN manpower_contracts k ON k.id = a.contract_id JOIN contacts cu ON cu.id = k.customer_id JOIN contacts w ON w.id = i.contact_id
      LEFT JOIN payroll_runs r ON r.company_id = i.company_id AND r.period_end = (date_trunc('month', i.month) + interval '1 month - 1 day')::date
    WHERE i.company_id = $1 AND i.month = $2::date ORDER BY w.name`, [companyId, `${month}-01`])).rows;
  const adjustments = (await db.query(`SELECT a.id, w.name AS worker, a.amount::text AS amount, a.note, a.applied_run_id IS NOT NULL AS applied FROM manpower_payroll_adjustments a JOIN contacts w ON w.id = a.contact_id
    WHERE a.company_id = $1 AND a.month = $2::date ORDER BY a.created_at`, [companyId, `${month}-01`])).rows;
  const invoices = (await db.query(`SELECT d.id AS "documentId", d.number, d.status, cu.name AS customer, to_char(min(l.period_from), 'YYYY-MM-DD') AS "from", to_char(max(l.period_to), 'YYYY-MM-DD') AS "to",
      count(*) FILTER (WHERE l.status = 'active')::int AS lines, d.net_total::text AS net, d.vat_total::text AS vat, d.gross_total::text AS gross
    FROM manpower_invoice_lines l JOIN documents d ON d.id = l.document_id JOIN contacts cu ON cu.id = l.customer_id JOIN manpower_timesheets t ON t.id = l.timesheet_id
    WHERE l.company_id = $1 AND t.month = $2::date AND l.status IN ('active', 'credited') GROUP BY d.id, d.number, d.status, cu.name, d.net_total, d.vat_total, d.gross_total ORDER BY cu.name, min(l.period_from)`, [companyId, `${month}-01`])).rows;
  const credits = (await db.query(`SELECT DISTINCT d.id AS "documentId", d.number, d.status, d.gross_total::text AS gross, cu.name AS customer FROM manpower_invoice_lines l JOIN documents d ON d.id = l.credit_document_id JOIN contacts cu ON cu.id = l.customer_id
    JOIN manpower_timesheets t ON t.id = l.timesheet_id WHERE l.company_id = $1 AND t.month = $2::date`, [companyId, `${month}-01`])).rows;
  return { month, payroll, adjustments, invoices, credits };
}
