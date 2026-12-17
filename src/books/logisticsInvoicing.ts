// Logistics, steps L3 and L4 (db/migrations/0157): bill delivered jobs, link outside suppliers' bills to a job, and the trip profit.
// A job is billed as an ordinary DRAFT sales invoice (the accountant issues it as always); the supplier bills and vehicle costs are the existing documents.
// Nothing here posts to the ledger by itself, and nothing here reads Human resources, CRM, Assets or Inventory.
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { fromMinor, toMinor } from '../money.js';
import { saveDraft } from './documentsService.js';
import { requireModule } from './logisticsService.js';
import { jobAmount, isMissing, type Basis } from '../logistics/pricing.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
const notFound = (): never => { throw new HttpError(404, 'Not found.', 'err.notFound'); };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_JOBS = 50;

interface Line { description: string; descriptionAr: string; quantity: '1'; unitPrice: string; accountId: string; costCentreId: string | null; vatCode: string }
interface JobRow {
  id: string; number: string; customerId: string; status: string; documentId: string | null; rateId: string | null; agreedAmount: string | null;
  weightKg: string | null; quantity: string | null; distanceKm: string | null; waitingHours: string; extraStops: number; customerReference: string | null;
  fromName: string | null; fromNameAr: string | null; toName: string | null; toNameAr: string | null; costCentreId: string | null;
  basis: string | null; unitPrice: string | null; waitingHourRate: string | null; extraStopRate: string | null; fuelSurchargeRatePct: string | null; vatCode: string | null; international: boolean; transportDocNo: string | null; customerName: string; completedAt: string | null;
}
const JOB_SQL = `SELECT j.id, j.number, j.customer_id AS "customerId", j.status, j.document_id AS "documentId", j.rate_id AS "rateId", j.agreed_amount::text AS "agreedAmount",
    j.weight_kg::text AS "weightKg", j.quantity::text AS quantity, j.distance_km::text AS "distanceKm", j.waiting_hours::text AS "waitingHours", j.extra_stops AS "extraStops",
    j.customer_reference AS "customerReference", coalesce(pl.name, j.pickup_text) AS "fromName", pl.name_ar AS "fromNameAr", coalesce(dl.name, j.delivery_text) AS "toName", dl.name_ar AS "toNameAr",
    v.cost_centre_id AS "costCentreId", r.basis, r.unit_price::text AS "unitPrice", r.waiting_hour_rate::text AS "waitingHourRate", r.extra_stop_rate::text AS "extraStopRate",
    r.fuel_surcharge_rate_pct::text AS "fuelSurchargeRatePct", r.vat_code AS "vatCode", j.international, j.transport_doc_no AS "transportDocNo", cu.name AS "customerName", j.completed_at AS "completedAt"
  FROM logistics_jobs j JOIN contacts cu ON cu.id = j.customer_id LEFT JOIN logistics_locations pl ON pl.id = j.pickup_location_id LEFT JOIN logistics_locations dl ON dl.id = j.delivery_location_id
  LEFT JOIN logistics_vehicles v ON v.id = j.vehicle_id LEFT JOIN logistics_rates r ON r.id = j.rate_id`;

/** What a job is billed as, before VAT: the agreed amount when the job has one, otherwise the price list; or what is still missing. */
function billOf(j: JobRow): { lines: { en: string; ar: string; amount: string }[]; total: string; vatCode: string } | { missing: string } {
  const route = `${j.fromName ?? '—'} → ${j.toName ?? '—'}`, routeAr = `${j.fromNameAr ?? j.fromName ?? '—'} ← ${j.toNameAr ?? j.toName ?? '—'}`;
  const vatCode = j.international ? 'zero' : (j.vatCode ?? 'standard');   // international transport: zero-rated, on the accountant's choice (the job is marked so)
  if (j.agreedAmount !== null && j.agreedAmount !== '') {
    return { lines: [{ en: `Transport ${j.number}: ${route} (agreed price)`, ar: `نقل ${j.number}: ${routeAr} (سعر متفق عليه)`, amount: j.agreedAmount }], total: j.agreedAmount, vatCode };
  }
  if (!j.rateId || !j.basis) return { missing: 'price' };
  const p = jobAmount({ basis: j.basis as Basis, unitPrice: j.unitPrice!, waitingHourRate: j.waitingHourRate!, extraStopRate: j.extraStopRate!, fuelSurchargeRatePct: j.fuelSurchargeRatePct! }, j);
  if (isMissing(p)) return { missing: p.missing };
  const lines = [{ en: `Transport ${j.number}: ${route}`, ar: `نقل ${j.number}: ${routeAr}`, amount: p.base }];
  if (toMinor(p.waiting) > 0n) lines.push({ en: `Waiting time (${Number(j.waitingHours)} h) – ${j.number}`, ar: `وقت الانتظار (${Number(j.waitingHours)} ساعة) – ${j.number}`, amount: p.waiting });
  if (toMinor(p.extraStops) > 0n) lines.push({ en: `Extra stops (${j.extraStops}) – ${j.number}`, ar: `محطات إضافية (${j.extraStops}) – ${j.number}`, amount: p.extraStops });
  if (toMinor(p.surcharge) > 0n) lines.push({ en: `Fuel surcharge (${Number(j.fuelSurchargeRatePct)}%) – ${j.number}`, ar: `رسوم وقود (${Number(j.fuelSurchargeRatePct)}%) – ${j.number}`, amount: p.surcharge });
  return { lines, total: p.total, vatCode };
}

/** Delivered jobs that have no invoice yet, oldest first, with what each comes to (amount fields are named so a role with amounts hidden gets them empty). */
export async function readyToInvoice(db: Db, companyId: string) {
  await requireModule(db, companyId);
  const rows = (await db.query(`${JOB_SQL} WHERE j.company_id = $1 AND j.status = 'delivered' AND j.document_id IS NULL ORDER BY j.completed_at, j.number LIMIT 500`, [companyId])).rows as JobRow[];
  return rows.map((j) => {
    const b = billOf(j);
    return { id: j.id, number: j.number, customerId: j.customerId, customerName: j.customerName, route: `${j.fromName ?? '—'} → ${j.toName ?? '—'}`, completedAt: j.completedAt,
      customerReference: j.customerReference, international: j.international, source: j.agreedAmount ? 'agreed' : j.rateId ? 'rate' : null, missing: 'missing' in b ? b.missing : null, netAmount: 'missing' in b ? null : b.total };
  });
}

/** Makes ONE draft sales invoice for the chosen delivered jobs of one customer, one line per part (the trip, waiting, extra stops, fuel surcharge), and marks the jobs invoiced.
 *  All or nothing: a job that is not delivered, is already invoiced, belongs to another customer or has no price stops the whole thing. */
export async function createInvoiceFromJobs(db: Db, companyId: string, jobIds: unknown): Promise<{ documentId: string; jobs: number; netAmount: string }> {
  await requireModule(db, companyId);
  const ids = Array.isArray(jobIds) ? [...new Set(jobIds.map(String))] : [];
  if (!ids.length) bad('Choose at least one job.', 'err.lgChooseJobs');
  if (ids.length > MAX_JOBS || ids.some((i) => !UUID.test(i))) bad(`Choose up to ${MAX_JOBS} jobs.`, 'err.lgChooseJobs');
  const rows = (await db.query(`${JOB_SQL} WHERE j.company_id = $1 AND j.id = ANY($2::uuid[]) ORDER BY j.completed_at, j.number FOR UPDATE OF j`, [companyId, ids])).rows as JobRow[];
  if (rows.length !== ids.length) notFound();
  const notReady = rows.filter((j) => j.status !== 'delivered' || j.documentId);
  if (notReady.length) bad(`Only delivered jobs that are not invoiced yet can be billed: ${notReady.map((j) => j.number).join(', ')}.`, 'err.lgJobsNotReady');
  if (new Set(rows.map((j) => j.customerId)).size > 1) bad('Bill one customer at a time. Choose jobs of the same customer.', 'err.lgOneCustomer');
  // International transport is zero-rated with its own reason on the invoice, so it is billed apart from domestic jobs, and only with the transport document recorded.
  const intl = rows.filter((j) => j.international);
  if (intl.length && intl.length !== rows.length) bad('International and domestic jobs are billed on separate invoices. Choose one kind.', 'err.lgIntlMixed');
  const noEvidence = intl.filter((j) => !j.transportDocNo?.trim());
  if (noEvidence.length) bad(`Enter the transport document number (bill of lading, waybill or similar) on: ${noEvidence.map((j) => j.number).join(', ')}.`, 'err.lgIntlEvidence');
  const bills = rows.map((j) => ({ j, b: billOf(j) }));
  const unpriced = bills.filter((x) => 'missing' in x.b);
  if (unpriced.length) bad(`These jobs have no price yet: ${unpriced.map((x) => x.j.number).join(', ')}. Choose a price list (and fill in the weight, distance or quantity it needs) or enter an agreed amount.`, 'err.lgJobNoPrice');
  const revenue = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '4130'`, [companyId])).rows[0]?.id as string | undefined
    ?? bad('The account 4130 Freight revenue is missing from the chart of accounts.', 'err.lgNoAccount');
  const customer = (await db.query(`SELECT payment_terms_days AS terms, (SELECT (now() AT TIME ZONE c.timezone)::date::text FROM companies c WHERE c.id = $2) AS day FROM contacts WHERE id = $1`, [rows[0]!.customerId, companyId])).rows[0] ?? notFound();
  const day = customer.day as string;
  const due = (await db.query(`SELECT ($1::date + $2::int)::text AS d`, [day, Number(customer.terms) > 0 ? Number(customer.terms) : 30])).rows[0].d as string;
  const lines: Line[] = [];
  for (const { j, b } of bills) {
    if ('missing' in b) continue;
    for (const l of b.lines) lines.push({ description: l.en, descriptionAr: l.ar, quantity: '1', unitPrice: l.amount, accountId: revenue, costCentreId: j.costCentreId, vatCode: b.vatCode });
  }
  const numbers = rows.map((j) => j.number);
  const refs = [...new Set(rows.map((j) => j.customerReference).filter(Boolean))] as string[];
  const documentId = await saveDraft(db, companyId, { type: 'invoice', contactId: rows[0]!.customerId, issueDate: day, dueDate: due, reference: (refs.length ? refs.join(', ') : numbers.join(', ')).slice(0, 100),
    notes: `Jobs: ${numbers.join(', ')}`, lines: lines as never });
  if (intl.length) await db.query(`UPDATE documents SET zero_reason_code = 'VATEX-SA-34-1', zero_reason = 'The international transport of Goods' WHERE id = $1 AND status = 'draft'`, [documentId]);
  let net = 0n;
  for (const { j, b } of bills) {
    if ('missing' in b) continue;
    net += toMinor(b.total);
    await db.query(`UPDATE logistics_jobs SET status = 'invoiced', document_id = $2, invoiced_amount = $3 WHERE id = $1`, [j.id, documentId, b.total]);
  }
  return { documentId, jobs: rows.length, netAmount: fromMinor(net) };
}

// ------------------------------------------------------------------ outside suppliers' bills on a job
/** Issued purchase bills not yet linked to any job, newest first: what can be linked to a job. */
export async function linkableBills(db: Db, companyId: string) {
  await requireModule(db, companyId);
  return (await db.query(
    `SELECT d.id, d.number, d.issue_date::text AS "issueDate", c.name AS "supplierName", d.reference, d.net_total::text AS "netAmount", d.gross_total::text AS "totalAmount"
     FROM documents d LEFT JOIN contacts c ON c.id = d.contact_id
     WHERE d.company_id = $1 AND d.type = 'bill' AND d.status = 'issued' AND NOT EXISTS (SELECT 1 FROM logistics_job_bills b WHERE b.document_id = d.id)
     ORDER BY d.issue_date DESC, d.number DESC LIMIT 300`, [companyId])).rows;
}
export async function jobBills(db: Db, jobId: string) {
  const j = (await db.query(`SELECT company_id AS "companyId" FROM logistics_jobs WHERE id = $1`, [jobId])).rows[0] ?? notFound();
  await requireModule(db, j.companyId);
  return (await db.query(
    `SELECT b.id, b.document_id AS "documentId", d.number, d.issue_date::text AS "issueDate", c.name AS "supplierName", d.net_total::text AS "netAmount", d.gross_total::text AS "totalAmount"
     FROM logistics_job_bills b JOIN documents d ON d.id = b.document_id LEFT JOIN contacts c ON c.id = d.contact_id WHERE b.job_id = $1 ORDER BY d.issue_date, d.number`, [jobId])).rows;
}
export async function linkBill(db: Db, jobId: string, userId: string, documentId: unknown): Promise<string> {
  const j = (await db.query(`SELECT company_id AS "companyId" FROM logistics_jobs WHERE id = $1`, [jobId])).rows[0] ?? notFound();
  await requireModule(db, j.companyId);
  if (typeof documentId !== 'string' || !UUID.test(documentId)) bad('Choose the supplier bill.', 'err.lgChoose');
  try {
    return (await db.query(`INSERT INTO logistics_job_bills (company_id, job_id, document_id, created_by) VALUES ($1,$2,$3,$4) RETURNING id`, [j.companyId, jobId, documentId, userId])).rows[0].id;
  } catch (e) {
    const code = (e as { code?: string })?.code;
    if (code === '23505') return bad('That bill is already linked to a job.', 'err.lgBillLinked');
    if (code === '23514') return bad('Only an issued purchase bill of this company can be linked to a job.', 'err.lgBillOnly');
    throw e;
  }
}
export async function unlinkBill(db: Db, linkId: string): Promise<void> {
  const r = (await db.query(`SELECT company_id AS "companyId" FROM logistics_job_bills WHERE id = $1`, [linkId])).rows[0] ?? notFound();
  await requireModule(db, r.companyId);
  await db.query(`DELETE FROM logistics_job_bills WHERE id = $1`, [linkId]);
}

// ------------------------------------------------------------------ trip profit
export interface ProfitFilter { from?: string; to?: string }
/** For every job whose invoice has been issued (in the dates asked): what it was billed, what it cost (the vehicle costs entered on it and the supplier bills linked to it), and what is left.
 *  A job's cost counts only issued expenses and bills; a voided one does not. Driver pay is in payroll and is not counted here. */
export async function tripProfit(db: Db, companyId: string, q: ProfitFilter = {}) {
  await requireModule(db, companyId);
  const from = q.from && DATE.test(q.from) ? q.from : null, to = q.to && DATE.test(q.to) ? q.to : null;
  const rows = (await db.query(
    `SELECT j.id, j.number, cu.name AS "customerName", v.plate_no AS "plateNo", j.vehicle_id AS "vehicleId", d.number AS "invoiceNumber", d.issue_date::text AS "invoiceDate", j.invoiced_amount::text AS revenue,
       coalesce((SELECT sum(x.net_total) FROM logistics_vehicle_costs c JOIN documents x ON x.id = c.document_id WHERE c.job_id = j.id AND x.status = 'issued'), 0)::text AS "vehicleCost",
       coalesce((SELECT sum(x.net_total) FROM logistics_job_bills b JOIN documents x ON x.id = b.document_id WHERE b.job_id = j.id AND x.status = 'issued'), 0)::text AS "supplierCost"
     FROM logistics_jobs j JOIN documents d ON d.id = j.document_id JOIN contacts cu ON cu.id = j.customer_id LEFT JOIN logistics_vehicles v ON v.id = j.vehicle_id
     WHERE j.company_id = $1 AND j.status = 'invoiced' AND d.status = 'issued' AND ($2::date IS NULL OR d.issue_date >= $2) AND ($3::date IS NULL OR d.issue_date <= $3)
     ORDER BY d.issue_date DESC, j.number DESC LIMIT 1000`, [companyId, from, to])).rows as
    { id: string; number: string; customerName: string; plateNo: string | null; vehicleId: string | null; invoiceNumber: string; invoiceDate: string; revenue: string; vehicleCost: string; supplierCost: string }[];
  const out = rows.map((r) => ({ ...r, profit: fromMinor(toMinor(r.revenue) - toMinor(r.vehicleCost) - toMinor(r.supplierCost)) }));
  const sum = (pick: (r: (typeof out)[number]) => string) => fromMinor(out.reduce((s, r) => s + toMinor(pick(r)), 0n));
  // Jobs on the road or delivered but not yet invoiced, with the cost already booked on them (issued vehicle costs and linked supplier bills, up to the end date
  // when one is given). They have no revenue yet, so they are NOT in the rows, the totals or the vehicle lines above: they are the cost waiting for its invoice.
  const open = (await db.query(
    `SELECT j.id, j.number, cu.name AS "customerName", v.plate_no AS "plateNo", j.status::text AS status, j.completed_at::date::text AS "deliveredOn", c.vc::numeric(18,2)::text AS "vehicleCost", c.sc::numeric(18,2)::text AS "supplierCost"
     FROM logistics_jobs j JOIN contacts cu ON cu.id = j.customer_id LEFT JOIN logistics_vehicles v ON v.id = j.vehicle_id
     CROSS JOIN LATERAL (SELECT
       coalesce((SELECT sum(x.net_total) FROM logistics_vehicle_costs k JOIN documents x ON x.id = k.document_id WHERE k.job_id = j.id AND x.status = 'issued' AND ($2::date IS NULL OR x.issue_date <= $2)), 0) AS vc,
       coalesce((SELECT sum(x.net_total) FROM logistics_job_bills b JOIN documents x ON x.id = b.document_id WHERE b.job_id = j.id AND x.status = 'issued' AND ($2::date IS NULL OR x.issue_date <= $2)), 0) AS sc) c
     WHERE j.company_id = $1 AND j.status IN ('in_transit', 'delivered') AND c.vc + c.sc > 0
     ORDER BY j.completed_at DESC NULLS FIRST, j.number DESC LIMIT 1000`, [companyId, to])).rows as
    { id: string; number: string; customerName: string; plateNo: string | null; status: string; deliveredOn: string | null; vehicleCost: string; supplierCost: string }[];
  const unbilledRows = open.map((r) => ({ ...r, cost: fromMinor(toMinor(r.vehicleCost) + toMinor(r.supplierCost)) }));
  const unbilledSum = (pick: (r: (typeof unbilledRows)[number]) => string) => fromMinor(unbilledRows.reduce((s, r) => s + toMinor(pick(r)), 0n));
  const byVehicle = new Map<string, { vehicleId: string | null; plateNo: string | null; jobs: number; revenue: bigint; vehicleCost: bigint; supplierCost: bigint }>();
  for (const r of out) {
    const k = r.vehicleId ?? 'none';
    const a = byVehicle.get(k) ?? { vehicleId: r.vehicleId, plateNo: r.plateNo, jobs: 0, revenue: 0n, vehicleCost: 0n, supplierCost: 0n };
    a.jobs += 1; a.revenue += toMinor(r.revenue); a.vehicleCost += toMinor(r.vehicleCost); a.supplierCost += toMinor(r.supplierCost);
    byVehicle.set(k, a);
  }
  return {
    from, to, rows: out,
    byVehicle: [...byVehicle.values()].map((a) => ({ vehicleId: a.vehicleId, plateNo: a.plateNo, jobs: a.jobs, revenue: fromMinor(a.revenue), vehicleCost: fromMinor(a.vehicleCost), supplierCost: fromMinor(a.supplierCost),
      profit: fromMinor(a.revenue - a.vehicleCost - a.supplierCost) })),
    totals: { jobs: out.length, revenue: sum((r) => r.revenue), vehicleCost: sum((r) => r.vehicleCost), supplierCost: sum((r) => r.supplierCost), profit: sum((r) => r.profit) },
    unbilled: { rows: unbilledRows, totals: { jobs: unbilledRows.length, vehicleCost: unbilledSum((r) => r.vehicleCost), supplierCost: unbilledSum((r) => r.supplierCost), cost: unbilledSum((r) => r.cost) } },
  };
}

