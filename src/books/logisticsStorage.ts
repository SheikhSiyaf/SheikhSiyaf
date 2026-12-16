// Logistics step L5: storage billing for warehousing (3PL) customers. A contract says who stores how many square metres at what monthly rate; the months that
// are due are listed, and the accountant picks them to make ONE draft sales invoice (issued as always). Standalone: no Inventory, HRM, CRM or Assets needed.
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { fromMinor, toMinor } from '../money.js';
import { saveDraft } from './documentsService.js';
import { requireModule } from './logisticsService.js';
import { duePeriods, isDate, periodAmount } from '../logistics/storage.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
const notFound = (): never => { throw new HttpError(404, 'Not found.', 'err.notFound'); };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const txt = (v: unknown, max = 200): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const VAT = ['standard', 'zero', 'exempt', 'out_of_scope'] as const;
const MAX_ROWS = 60;

export interface ContractInput { customerId?: string; name?: string; nameAr?: string | null; sqm?: string | number; ratePerSqm?: string | number; vatCode?: string; startDate?: string; endDate?: string | null; status?: string; notes?: string | null }
const COLS = `c.id, c.customer_id AS "customerId", cu.name AS "customerName", c.name, c.name_ar AS "nameAr", c.sqm::text AS sqm, c.rate_per_sqm::text AS "ratePerSqm", c.vat_code AS "vatCode",
  c.start_date::text AS "startDate", c.end_date::text AS "endDate", c.status, c.notes,
  (SELECT count(*) FROM logistics_storage_bills b WHERE b.contract_id = c.id)::int AS "monthsBilled", (SELECT max(b.period_end)::text FROM logistics_storage_bills b WHERE b.contract_id = c.id) AS "billedTo"`;

function amount(v: unknown, what: string, allowZero: boolean): string {
  const s = String(v ?? '').replace(/,/g, '').trim();
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(s)) bad(`Enter the ${what} (up to 2 decimals).`, 'err.lgNumber');
  if (!allowZero && Number(s) <= 0) bad(`The ${what} must be more than 0.`, 'err.lgNumber');
  return s;
}

export async function listContracts(db: Db, companyId: string) {
  await requireModule(db, companyId);
  return (await db.query(`SELECT ${COLS} FROM logistics_storage_contracts c JOIN contacts cu ON cu.id = c.customer_id WHERE c.company_id = $1 ORDER BY (c.status = 'active') DESC, cu.name, c.start_date DESC`, [companyId])).rows;
}

export async function saveContract(db: Db, companyId: string, userId: string, i: ContractInput, id?: string): Promise<string> {
  await requireModule(db, companyId);
  const customerId = i.customerId && UUID.test(i.customerId) ? i.customerId : bad('Choose the customer.', 'err.lgRequired');
  const name = txt(i.name) ?? bad('Enter what is stored (for example the bay or the area).', 'err.lgRequired');
  const sqm = amount(i.sqm, 'area in square metres', false), rate = amount(i.ratePerSqm, 'monthly rate per square metre', true);
  const vat = (VAT as readonly string[]).includes(String(i.vatCode ?? 'standard')) ? String(i.vatCode ?? 'standard') : bad('Choose the VAT treatment.', 'err.lgChoose');
  if (!isDate(i.startDate)) bad('Enter the start date.', 'err.date');
  const end = i.endDate ? (isDate(i.endDate) ? i.endDate : bad('Enter the end date.', 'err.date')) : null;
  if (end && end < i.startDate!) bad('The end date cannot be before the start date.', 'err.lgStorageDates');
  const status = end ? 'ended' : i.status === 'ended' ? 'ended' : 'active';
  try {
    if (!id) {
      return (await db.query(`INSERT INTO logistics_storage_contracts (company_id, customer_id, name, name_ar, sqm, rate_per_sqm, vat_code, start_date, end_date, status, notes, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`, [companyId, customerId, name, txt(i.nameAr), sqm, rate, vat, i.startDate, end, status, txt(i.notes, 1000), userId])).rows[0].id;
    }
    const cur = (await db.query(`SELECT customer_id, sqm::text, rate_per_sqm::text AS rate, vat_code, start_date::text AS start, (SELECT count(*) FROM logistics_storage_bills b WHERE b.contract_id = $1)::int AS billed
      FROM logistics_storage_contracts WHERE id = $1 AND company_id = $2`, [id, companyId])).rows[0] ?? notFound();
    // once a month has been billed the area, the rate, the customer and the start do not change: end the contract and start a new one for a new area or rate
    if (cur.billed > 0 && (cur.customer_id !== customerId || Number(cur.sqm) !== Number(sqm) || Number(cur.rate) !== Number(rate) || cur.vat_code !== vat || cur.start !== i.startDate)) {
      bad('Months of this contract are already billed, so the customer, area, rate, VAT and start date cannot change. End this contract and start a new one.', 'err.lgStorageBilled');
    }
    const r = await db.query(`UPDATE logistics_storage_contracts SET customer_id = $3, name = $4, name_ar = $5, sqm = $6, rate_per_sqm = $7, vat_code = $8, start_date = $9, end_date = $10, status = $11, notes = $12
      WHERE id = $1 AND company_id = $2 RETURNING id`, [id, companyId, customerId, name, txt(i.nameAr), sqm, rate, vat, i.startDate, end, status, txt(i.notes, 1000)]);
    return r.rows[0]?.id ?? notFound();
  } catch (e) {
    if ((e as { code?: string })?.code === '23514') return bad('Choose a customer of this company and check the dates.', 'err.lgChoose');
    throw e;
  }
}

interface Due { contractId: string; customerId: string; customerName: string; name: string; nameAr: string | null; sqm: string; ratePerSqm: string; vatCode: string; periodStart: string; periodEnd: string; days: number; monthDays: number; amount: string }
/** Every month (or part-month) that can be billed as of a day and has not been billed yet. */
export async function storageDue(db: Db, companyId: string, asOf: string): Promise<Due[]> {
  await requireModule(db, companyId);
  if (!isDate(asOf)) bad('Enter the date.', 'err.date');
  const contracts = (await db.query(`SELECT c.id, c.customer_id AS "customerId", cu.name AS "customerName", c.name, c.name_ar AS "nameAr", c.sqm::text AS sqm, c.rate_per_sqm::text AS "ratePerSqm", c.vat_code AS "vatCode",
      c.start_date::text AS "startDate", c.end_date::text AS "endDate" FROM logistics_storage_contracts c JOIN contacts cu ON cu.id = c.customer_id WHERE c.company_id = $1 ORDER BY cu.name, c.start_date`, [companyId])).rows;
  const billed = new Set((await db.query(`SELECT contract_id || ':' || period_start::text AS k FROM logistics_storage_bills WHERE company_id = $1`, [companyId])).rows.map((r) => r.k as string));
  const out: Due[] = [];
  for (const c of contracts) {
    for (const p of duePeriods(c.startDate, c.endDate, asOf)) {
      if (billed.has(`${c.id}:${p.start}`)) continue;
      out.push({ contractId: c.id, customerId: c.customerId, customerName: c.customerName, name: c.name, nameAr: c.nameAr, sqm: c.sqm, ratePerSqm: c.ratePerSqm, vatCode: c.vatCode, periodStart: p.start, periodEnd: p.end, days: p.days, monthDays: p.monthDays, amount: periodAmount(c.sqm, c.ratePerSqm, p.days, p.monthDays) });
    }
  }
  return out;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTHS_AR = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];

/** One draft sales invoice for the chosen months of ONE customer, one line per month, and the months are marked billed. All or nothing; the server works the amounts out again. */
export async function createStorageInvoice(db: Db, companyId: string, userId: string, items: unknown, asOf: string): Promise<{ documentId: string; months: number; netAmount: string }> {
  await requireModule(db, companyId);
  const picked = (Array.isArray(items) ? items : []) as { contractId?: unknown; periodStart?: unknown }[];
  if (!picked.length) bad('Choose at least one month.', 'err.lgChooseJobs');
  if (picked.length > MAX_ROWS) bad(`Choose up to ${MAX_ROWS} months.`, 'err.lgChooseJobs');
  const due = await storageDue(db, companyId, asOf);
  const chosen: Due[] = [];
  for (const p of picked) {
    const row = due.find((d) => d.contractId === p.contractId && d.periodStart === p.periodStart);
    if (!row) bad('One of the months is not due or has been billed already. Refresh the list.', 'err.lgStorageNotDue');
    if (chosen.includes(row!)) continue;
    chosen.push(row!);
  }
  if (new Set(chosen.map((d) => d.customerId)).size > 1) bad('Bill one customer at a time. Choose months of the same customer.', 'err.lgOneCustomer');
  const revenue = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '4140'`, [companyId])).rows[0]?.id as string | undefined
    ?? bad('The account 4140 Storage revenue is missing from the chart of accounts.', 'err.lgNoAccount');
  const customer = (await db.query(`SELECT payment_terms_days AS terms, (SELECT (now() AT TIME ZONE c.timezone)::date::text FROM companies c WHERE c.id = $2) AS day FROM contacts WHERE id = $1`, [chosen[0]!.customerId, companyId])).rows[0] ?? notFound();
  const due30 = (await db.query(`SELECT ($1::date + $2::int)::text AS d`, [customer.day, Number(customer.terms) > 0 ? Number(customer.terms) : 30])).rows[0].d as string;
  const lines = chosen.map((d) => {
    const m = Number(d.periodStart.slice(5, 7)) - 1, y = d.periodStart.slice(0, 4);
    const part = d.days === d.monthDays ? '' : ` (${d.days}/${d.monthDays} days)`;
    const partAr = d.days === d.monthDays ? '' : ` (${d.days}/${d.monthDays} يوماً)`;
    return { description: `Storage ${d.name}: ${Number(d.sqm)} sqm × ${d.ratePerSqm} per sqm, ${MONTHS[m]} ${y}${part}`, descriptionAr: `تخزين ${d.nameAr ?? d.name}: ${Number(d.sqm)} م² × ${d.ratePerSqm} للمتر، ${MONTHS_AR[m]} ${y}${partAr}`,
      quantity: '1' as const, unitPrice: d.amount, accountId: revenue, costCentreId: null, vatCode: d.vatCode };
  });
  const documentId = await saveDraft(db, companyId, { type: 'invoice', contactId: chosen[0]!.customerId, issueDate: customer.day as string, dueDate: due30, reference: `Storage ${chosen[0]!.periodStart.slice(0, 7)}`.slice(0, 100),
    notes: `Storage contracts: ${[...new Set(chosen.map((d) => d.name))].join(', ')}`.slice(0, 300), lines: lines as never });
  let net = 0n;
  for (const d of chosen) {
    net += toMinor(d.amount);
    await db.query(`INSERT INTO logistics_storage_bills (company_id, contract_id, period_start, period_end, days, sqm, rate_per_sqm, amount, document_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [companyId, d.contractId, d.periodStart, d.periodEnd, d.days, d.sqm, d.ratePerSqm, d.amount, documentId, userId]);
  }
  return { documentId, months: chosen.length, netAmount: fromMinor(net) };
}
