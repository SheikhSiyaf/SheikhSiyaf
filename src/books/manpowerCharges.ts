// Manpower rental, step M5 (db/migrations/0102): pass-through charges. Only on a contract whose customer agreed. A billable charge, with the
// type's mark-up, becomes a line (account 4120 Recharge income, the contract's VAT code) in the customer's draft invoice for that billing period;
// an absorbed one stays a cost and is not billed.
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { divRoundHalfUp, fromMinor, toMinor } from '../money.js';
import * as R from '../manpower/rules.js';
import { saveDraft } from './documentsService.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
const notFound = (): never => { throw new HttpError(404, 'Not found.', 'err.notFound'); };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const today = () => new Date().toISOString().slice(0, 10);

export interface ChargeInput { contractId?: string; typeCode?: string; typeId?: string; workerId?: string | null; date?: string; month?: string; description?: string; cost?: string }

export async function list(db: Db, companyId: string) {
  return (await db.query(`SELECT c.id, k.number AS "contractNumber", cu.name AS customer, t.name AS type, t.name_ar AS "typeAr", c.description, w.name AS worker, c.cost::text AS cost,
      c.markup_pct::text AS "markupPct", c.billed_amount::text AS billed, (c.status = 'absorbed') AS absorbed, c.status, to_char(c.charge_date, 'YYYY-MM') AS month, to_char(c.charge_date, 'YYYY-MM-DD') AS date,
      CASE WHEN c.status = 'billed' THEN 'billed' WHEN c.status = 'absorbed' THEN 'absorbed' WHEN c.status = 'cancelled' THEN 'cancelled' ELSE 'open' END AS why, d.status AS "invoiceStatus"
    FROM manpower_charges c JOIN manpower_contracts k ON k.id = c.contract_id JOIN contacts cu ON cu.id = c.customer_id JOIN manpower_charge_types t ON t.id = c.charge_type_id
    LEFT JOIN contacts w ON w.id = c.worker_id LEFT JOIN documents d ON d.id = c.document_id
    WHERE c.company_id = $1 ORDER BY c.charge_date DESC, c.seq DESC`, [companyId])).rows;
}

export async function create(db: Db, companyId: string, x: ChargeInput): Promise<string> {
  const k = (await db.query(`SELECT id, customer_id, pass_through FROM manpower_contracts WHERE id = $1 AND company_id = $2`, [x.contractId ?? null, companyId])).rows[0];
  if (!k) bad('Choose the contract.', 'err.mpContract');
  if (!k.pass_through) bad('This customer has not agreed to pass-through charges on this contract. Switch it on in the contract first.', 'err.mpPassThrough');
  const ty = (await db.query(`SELECT id, markup_pct::text AS markup, billable FROM manpower_charge_types WHERE company_id = $1 AND status = 'active' AND (id::text = $2 OR code = $3)`,
    [companyId, x.typeId ?? '', x.typeCode ?? '\u0000'])).rows[0];
  if (!ty) bad('Choose the charge.', 'err.mpCode');
  let cost = 0n;
  try { cost = toMinor(String(x.cost ?? '').replace(/,/g, '').trim()); } catch { /* below */ }
  if (cost <= 0n) bad('Enter the cost as an amount above 0.', 'err.mpAmount');
  const date = DATE.test(String(x.date ?? '')) ? String(x.date) : /^\d{4}-\d{2}$/.test(String(x.month ?? '')) ? `${x.month}-01` : today();
  if (x.workerId && !(await db.query('SELECT 1 FROM contacts WHERE id = $1 AND company_id = $2', [x.workerId, companyId])).rows[0]) bad('Choose the worker.', 'err.mpWorker');
  const billed = ty.billable ? cost + divRoundHalfUp(cost * BigInt(Math.round(Number(ty.markup) * 100)), 10000n) : 0n;
  return (await db.query(`INSERT INTO manpower_charges (company_id, contract_id, customer_id, worker_id, charge_type_id, charge_date, description, cost, markup_pct, billable, billed_amount, status, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, app_user_id()) RETURNING id`,
    [companyId, k.id, k.customer_id, x.workerId || null, ty.id, date, String(x.description ?? '').trim().slice(0, 200) || null, fromMinor(cost), ty.markup, ty.billable, fromMinor(billed), ty.billable ? 'open' : 'absorbed'])).rows[0].id;
}

export async function cancel(db: Db, id: string) {
  const r = await db.query(`UPDATE manpower_charges SET status = 'cancelled' WHERE id = $1 AND status IN ('open', 'absorbed') RETURNING id`, [id]);
  if (!r.rows[0]) bad('Only a charge that is not on an invoice can be cancelled. Take its line out of the draft invoice first.', 'err.invalid');
}

/** Puts an open charge on the customer's draft invoice for its billing period (making the draft when there is none). */
export async function bill(db: Db, id: string): Promise<string> {
  const c = (await db.query(`SELECT c.*, c.billed_amount::text AS billed_t, t.name AS type_name, w.name AS worker, k.cut_off_day, k.vat_code, k.cost_centre_id, k.number AS contract, k.payment_terms_days AS terms
    FROM manpower_charges c JOIN manpower_charge_types t ON t.id = c.charge_type_id JOIN manpower_contracts k ON k.id = c.contract_id LEFT JOIN contacts w ON w.id = c.worker_id
    WHERE c.id = $1 FOR UPDATE OF c`, [id])).rows[0] ?? notFound();
  if (c.status !== 'open') bad(c.status === 'absorbed' ? 'This charge is absorbed: it is not billed to the customer.' : 'Only an open charge can be put on an invoice.', 'err.invalid');
  const date = String(c.charge_date instanceof Date ? c.charge_date.toISOString().slice(0, 10) : c.charge_date);
  const per = R.billingPeriod(date, Number(c.cut_off_day));
  const revenue = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '4120'`, [c.company_id])).rows[0]?.id as string ?? bad("This client's chart of accounts has no account 4120.", 'err.chart');
  const line = { description: `${c.type_name}${c.worker ? ` · ${c.worker}` : ''}${c.description ? `: ${c.description}` : ''} · ${c.contract}`, quantity: '1', unitPrice: c.billed_t, accountId: revenue, costCentreId: c.cost_centre_id as string | null, vatCode: c.vat_code as string };
  // the customer's draft invoice for this period: from the timesheet lines or from an earlier charge
  const docId = (await db.query(`SELECT document_id FROM (
      SELECT l.document_id FROM manpower_invoice_lines l JOIN documents d ON d.id = l.document_id WHERE l.company_id = $1 AND l.customer_id = $2 AND l.period_from = $3 AND d.status = 'draft' AND l.status = 'active'
      UNION ALL SELECT x.document_id FROM manpower_charges x JOIN documents d ON d.id = x.document_id WHERE x.company_id = $1 AND x.customer_id = $2 AND x.charge_date BETWEEN $3 AND $4 AND d.status = 'draft' AND x.status = 'billed') q LIMIT 1`,
    [c.company_id, c.customer_id, per.from, per.to])).rows[0]?.document_id as string | undefined;
  let existing: typeof line[] = [], issue = today(), due: string | null = null, ref: string | null = `${per.from} → ${per.to}`, notes: string | null = null;
  if (docId) {
    const h = (await db.query(`SELECT issue_date::text AS issue, due_date::text AS due, reference, notes FROM documents WHERE id = $1`, [docId])).rows[0];
    issue = h.issue; due = h.due; ref = h.reference; notes = h.notes;
    existing = (await db.query(`SELECT description, quantity::text AS quantity, unit_price::text AS "unitPrice", account_id AS "accountId", cost_centre_id AS "costCentreId", vat_code AS "vatCode" FROM document_lines WHERE document_id = $1 ORDER BY line_no`, [docId])).rows;
  } else { due = R.addDays(issue, Number(c.terms) || 30); notes = `Supply period ${per.from} to ${per.to}. Contract: ${c.contract}.`; }
  const saved = await saveDraft(db, c.company_id, { type: 'invoice', contactId: c.customer_id, issueDate: issue, dueDate: due, reference: ref, notes, lines: [...existing, line] as never }, docId);
  await db.query(`UPDATE manpower_charges SET status = 'billed', document_id = $2 WHERE id = $1`, [id, saved]);
  return saved;
}
