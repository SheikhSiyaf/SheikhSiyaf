// Manpower rental, step M1 (db/migrations/0098): the rules (settings with their sources), contracts with rate cards, assignments, charge types and the
// expiry reminders. Workers are HRM employees and customers are existing contacts. Pay on an assignment lives in its own table and is read and
// written only through the pay functions, which the API gates by HRM access.
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { fromMinor, toMinor } from '../money.js';
import { RULE_DEFAULTS, RULE_META, expiryTier, type Rules } from '../manpower/rules.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
const notFound = (): never => { throw new HttpError(404, 'Not found.', 'err.notFound'); };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const today = () => new Date().toISOString().slice(0, 10);
const txt = (v: unknown, max = 200) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const date = (v: unknown, what = 'date'): string => (DATE.test(String(v ?? '')) ? String(v) : bad(`Enter the ${what}.`, 'err.date'));
const optDate = (v: unknown): string | null => (v === undefined || v === null || v === '' ? null : date(v));
const amount = (v: unknown, what: string): string => {
  const s = String(v ?? '').replace(/,/g, '').trim();
  try { if (s && toMinor(s) > 0n) return fromMinor(toMinor(s)); } catch { /* below */ }
  return bad(`Enter the ${what} as an amount above 0.`, 'err.mpAmount');
};
const int = (v: unknown, lo: number, hi: number, what: string, dflt: number): number => {
  if (v === undefined || v === null || v === '') return dflt;
  const n = Number(v);
  return Number.isInteger(n) && n >= lo && n <= hi ? n : bad(`${what} is a whole number from ${lo} to ${hi}.`, 'err.mpNumber');
};

/** The signed-in user (for created_by and review stamps). */
export const uid = async (db: Db): Promise<string> => (await db.query('SELECT app_user_id() AS id')).rows[0].id ?? bad('Sign in first.', 'err.auth');

// ------------------------------------------------------------------ rules
const KIND: Record<keyof Rules, 'int' | 'bool' | 'days' | 'ramadan' | 'proration'> = {
  dayHours: 'int', weekHours: 'int', ramadanDayHours: 'int', ramadanWeekHours: 'int', ramadan: 'ramadan', overtimePct: 'int', restDayPct: 'int', holidayPct: 'int',
  hoursPerMonth: 'int', prorationDays: 'proration', deductionWarnPct: 'int', advanceMaxPct: 'int', advanceRecoveryCapPct: 'int', eosFirstYearsPct: 'int',
  eosFirstYears: 'int', eosAfterPct: 'int', alertDays: 'days', approvalLinkDays: 'int', autoPostInvoice: 'bool', maxDayHours: 'int', maxWeekHours: 'int',
};
function cleanRule(key: keyof Rules, v: unknown): unknown {
  switch (KIND[key]) {
    case 'bool': return v === true || v === 'true';
    case 'int': { const n = Number(v); return Number.isInteger(n) && n >= 0 && n <= 1_000_000 ? n : bad('Enter a whole number.', 'err.mpNumber'); }
    case 'proration': return v === 'calendar' ? 'calendar' : 'thirty';
    case 'days': {
      const a = Array.isArray(v) ? v : String(v ?? '').split(',');
      const out = a.map((x) => Number(String(x).trim())).filter((n) => Number.isInteger(n) && n > 0 && n <= 365);
      return out.length ? [...new Set(out)].sort((x, y) => y - x) : bad('Enter the reminder days, such as 30, 15, 7.', 'err.mpNumber');
    }
    case 'ramadan': {
      const a = Array.isArray(v) ? v : bad('Enter the dates of Ramadan.', 'err.date');
      return (a as { from?: unknown; to?: unknown }[]).map((r) => { const from = date(r.from), to = date(r.to); if (to < from) bad('Ramadan ends before it starts.', 'err.date'); return { from, to }; });
    }
  }
}
/** The company's rules: the defaults with the company's own changes over them. */
export async function rules(db: Db, companyId: string): Promise<Rules> {
  const row = (await db.query('SELECT rules FROM manpower_settings WHERE company_id = $1', [companyId])).rows[0];
  return { ...RULE_DEFAULTS, ...(row?.rules ?? {}) } as Rules;
}
/** Every rule with its value, its default, where the default came from, when it was last reviewed and whether it is confirmed. */
export async function rulesView(db: Db, companyId: string) {
  const row = (await db.query('SELECT rules, reviews FROM manpower_settings WHERE company_id = $1', [companyId])).rows[0] ?? { rules: {}, reviews: {} };
  return RULE_META.map((m) => {
    const rev = row.reviews[m.key] as { reviewed?: string; status?: string } | undefined;
    return { key: m.key, value: row.rules[m.key] ?? RULE_DEFAULTS[m.key], default: RULE_DEFAULTS[m.key], changed: m.key in row.rules, source: m.source,
      reviewed: rev?.reviewed ?? m.reviewed, status: (rev?.status as string) ?? m.status, note: m.note ?? null };
  });
}
/** Saves changed values, and/or marks a rule as reviewed today (confirmed or still to be confirmed). */
export async function saveRules(db: Db, companyId: string, userId: string, x: { values?: Record<string, unknown>; reviews?: Record<string, 'confirmed' | 'to_confirm'> }) {
  const cur = (await db.query('SELECT rules, reviews FROM manpower_settings WHERE company_id = $1', [companyId])).rows[0] ?? { rules: {}, reviews: {} };
  const next = { ...cur.rules }, rev = { ...cur.reviews };
  for (const [k, v] of Object.entries(x.values ?? {})) {
    if (!(k in KIND)) bad('Unknown rule.', 'err.mpRule');
    next[k] = cleanRule(k as keyof Rules, v);
    rev[k] = { reviewed: today(), status: 'to_confirm', by: userId };   // a changed rule is not "confirmed" until somebody says so
  }
  for (const [k, st] of Object.entries(x.reviews ?? {})) {
    if (!(k in KIND)) bad('Unknown rule.', 'err.mpRule');
    rev[k] = { reviewed: today(), status: st === 'confirmed' ? 'confirmed' : 'to_confirm', by: userId };
  }
  if ((next.ramadanDayHours ?? RULE_DEFAULTS.ramadanDayHours) > (next.dayHours ?? RULE_DEFAULTS.dayHours)) bad('Ramadan hours cannot be longer than normal hours.', 'err.mpNumber');
  await db.query(`INSERT INTO manpower_settings (company_id, rules, reviews, updated_by, updated_at) VALUES ($1, $2, $3, $4, now())
    ON CONFLICT (company_id) DO UPDATE SET rules = EXCLUDED.rules, reviews = EXCLUDED.reviews, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [companyId, JSON.stringify(next), JSON.stringify(rev), userId]);
}

/** The people who can be placed (HRM employees still working) and the customers to place them with: names only, no pay. */
export async function pickLists(db: Db, companyId: string) {
  const workers = (await db.query(`SELECT c.id, c.name, c.name_ar AS "nameAr" FROM contacts c JOIN employee_profiles p ON p.contact_id = c.id
    WHERE c.company_id = $1 AND c.status = 'active' AND (p.leaving_date IS NULL OR p.leaving_date >= current_date) ORDER BY c.name`, [companyId])).rows;
  const customers = (await db.query(`SELECT id, name, name_ar AS "nameAr" FROM contacts WHERE company_id = $1 AND is_customer AND status = 'active' ORDER BY name`, [companyId])).rows;
  const costCentres = (await db.query(`SELECT id, name FROM cost_centres WHERE company_id = $1 ORDER BY name`, [companyId])).rows;
  return { workers, customers, costCentres };
}

// ------------------------------------------------------------------ contracts and their rate cards
export interface ContractInput { number?: string; customerId?: string; reference?: string | null; startDate?: string; endDate?: string | null; billingCycle?: string;
  cutOffDay?: number | string; paymentTermsDays?: number | string; otMult?: number | string; restDayMult?: number | string; holidayMult?: number | string;
  minGuaranteedHours?: string | number; retentionPct?: string | number; vatCode?: string; costCentreId?: string | null; passThrough?: boolean; status?: string; notes?: string | null }
const CONTRACT_COLS = `k.id, k.number, k.customer_id AS "customerId", c.name AS "customerName", c.name_ar AS "customerNameAr", k.reference, k.start_date::text AS "startDate",
  k.end_date::text AS "endDate", k.billing_cycle AS "billingCycle", k.cut_off_day AS "cutOffDay", k.payment_terms_days AS "paymentTermsDays", k.ot_mult AS "otMult",
  k.rest_day_mult AS "restDayMult", k.holiday_mult AS "holidayMult", k.min_guaranteed_hours::text AS "minGuaranteedHours", k.retention_pct::text AS "retentionPct",
  k.vat_code AS "vatCode", k.cost_centre_id AS "costCentreId", k.pass_through AS "passThrough", k.status, k.notes, k.company_id AS "companyId"`;
export async function listContracts(db: Db, companyId: string) {
  return (await db.query(`SELECT ${CONTRACT_COLS}, (SELECT count(*) FROM manpower_assignments a WHERE a.contract_id = k.id AND a.status = 'active')::int AS "activeAssignments"
    FROM manpower_contracts k JOIN contacts c ON c.id = k.customer_id WHERE k.company_id = $1 ORDER BY k.start_date DESC, k.number`, [companyId])).rows;
}
export async function getContract(db: Db, id: string) {
  const k = (await db.query(`SELECT ${CONTRACT_COLS} FROM manpower_contracts k JOIN contacts c ON c.id = k.customer_id WHERE k.id = $1`, [id])).rows[0] ?? notFound();
  const rates = (await db.query(`SELECT id, role, per, rate::text AS rate, effective_from::text AS "effectiveFrom", effective_to::text AS "effectiveTo"
    FROM manpower_rates WHERE contract_id = $1 ORDER BY role, effective_from`, [id])).rows;
  return { ...k, rates };
}
export async function saveContract(db: Db, companyId: string, userId: string, c: ContractInput, id?: string): Promise<string> {
  const number = txt(c.number, 40) ?? bad('Give the contract a number.', 'err.mpNumberReq');
  if (!c.customerId) bad('Choose the customer.', 'err.contact');
  const start = date(c.startDate, 'start date'), end = optDate(c.endDate);
  if (end && end < start) bad('The contract ends before it starts.', 'err.date');
  const cycle = c.billingCycle === 'weekly' ? 'weekly' : 'monthly';
  const vat = ['standard', 'zero', 'exempt', 'out_of_scope'].includes(String(c.vatCode)) ? String(c.vatCode) : 'standard';
  const min = Number(c.minGuaranteedHours ?? 0), ret = Number(c.retentionPct ?? 0);
  if (!(min >= 0) || !(ret >= 0 && ret <= 100)) bad('Check the minimum hours and the retention percentage.', 'err.mpNumber');
  const vals = [number, c.customerId, txt(c.reference, 80), start, end, cycle, int(c.cutOffDay, 0, 31, 'The cut-off day', 0), int(c.paymentTermsDays, 0, 365, 'Payment terms', 30),
    int(c.otMult, 100, 500, 'The overtime multiplier', 150), int(c.restDayMult, 100, 500, 'The rest-day multiplier', 150), int(c.holidayMult, 100, 500, 'The holiday multiplier', 150),
    min.toFixed(2), ret.toFixed(2), vat, c.costCentreId || null, c.passThrough === true, ['draft', 'active', 'ended', 'cancelled'].includes(String(c.status)) ? String(c.status) : 'draft', txt(c.notes, 1000)];
  try {
    if (id) {
      const r = await db.query(`UPDATE manpower_contracts SET number=$2, customer_id=$3, reference=$4, start_date=$5, end_date=$6, billing_cycle=$7, cut_off_day=$8, payment_terms_days=$9,
        ot_mult=$10, rest_day_mult=$11, holiday_mult=$12, min_guaranteed_hours=$13, retention_pct=$14, vat_code=$15, cost_centre_id=$16, pass_through=$17, status=$18, notes=$19
        WHERE id = $1 RETURNING id`, [id, ...vals]);
      return r.rows[0]?.id ?? notFound();
    }
    return (await db.query(`INSERT INTO manpower_contracts (company_id, number, customer_id, reference, start_date, end_date, billing_cycle, cut_off_day, payment_terms_days, ot_mult,
      rest_day_mult, holiday_mult, min_guaranteed_hours, retention_pct, vat_code, cost_centre_id, pass_through, status, notes, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING id`, [companyId, ...vals, userId])).rows[0].id;
  } catch (e) {
    if ((e as { code?: string }).code === '23505') bad('Another contract has this number.', 'err.mpNumberTaken');
    throw e;
  }
}
export async function addRate(db: Db, contractId: string, x: { role?: string; per?: string; rate?: string; effectiveFrom?: string; effectiveTo?: string | null }): Promise<string> {
  const k = (await db.query('SELECT company_id FROM manpower_contracts WHERE id = $1', [contractId])).rows[0] ?? notFound();
  const per = ['hour', 'day', 'month'].includes(String(x.per)) ? String(x.per) : bad('Choose hour, day or month.', 'err.mpPer');
  return (await db.query(`INSERT INTO manpower_rates (company_id, contract_id, role, per, rate, effective_from, effective_to) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [k.company_id, contractId, txt(x.role, 80) ?? bad('Enter the role.', 'err.mpRole'), per, amount(x.rate, 'rate'), date(x.effectiveFrom, 'start date'), optDate(x.effectiveTo)])).rows[0].id;
}
export async function endRate(db: Db, rateId: string, on: string) {
  const r = await db.query('UPDATE manpower_rates SET effective_to = $2 WHERE id = $1 AND effective_from <= $2 RETURNING id', [rateId, date(on)]);
  if (!r.rows[0]) bad('Check the date.', 'err.date');
}
/** The rate for a role on a day (rates change with effective dates). */
export async function rateOn(db: Db, contractId: string, role: string, day: string) {
  return (await db.query(`SELECT per, rate::text AS rate FROM manpower_rates WHERE contract_id = $1 AND lower(role) = lower($2) AND effective_from <= $3
    AND (effective_to IS NULL OR effective_to >= $3)`, [contractId, role, day])).rows[0] ?? null;
}

// ------------------------------------------------------------------ assignments
export interface AssignmentInput { contractId?: string; workerId?: string; role?: string; site?: string | null; startDate?: string; endDate?: string | null;
  billRate?: string; billPer?: string; shiftPattern?: string | null; status?: string; replacesId?: string | null; allowOverlap?: boolean;
  viaAjeer?: boolean; ajeerNo?: string | null; ajeerFrom?: string | null; ajeerTo?: string | null; ajeerStatus?: string | null }
const ASSIGN_COLS = `a.id, a.contract_id AS "contractId", k.number AS "contractNumber", k.customer_id AS "customerId", cu.name AS "customerName", a.worker_id AS "workerId",
  w.name AS "workerName", w.name_ar AS "workerNameAr", a.role, a.site, a.start_date::text AS "startDate", a.end_date::text AS "endDate", a.bill_rate::text AS "billRate",
  a.bill_per AS "billPer", a.shift_pattern AS "shiftPattern", a.status, a.replaces_id AS "replacesId", a.allow_overlap AS "allowOverlap", a.via_ajeer AS "viaAjeer",
  a.ajeer_no AS "ajeerNo", a.ajeer_from::text AS "ajeerFrom", a.ajeer_to::text AS "ajeerTo", a.ajeer_status AS "ajeerStatus", a.company_id AS "companyId"`;
const ASSIGN_FROM = `FROM manpower_assignments a JOIN manpower_contracts k ON k.id = a.contract_id JOIN contacts cu ON cu.id = k.customer_id JOIN contacts w ON w.id = a.worker_id`;
export async function listAssignments(db: Db, companyId: string, q: { contractId?: string; workerId?: string; status?: string } = {}) {
  return (await db.query(`SELECT ${ASSIGN_COLS} ${ASSIGN_FROM} WHERE a.company_id = $1 AND ($2::uuid IS NULL OR a.contract_id = $2) AND ($3::uuid IS NULL OR a.worker_id = $3)
    AND ($4::text IS NULL OR a.status = $4) ORDER BY a.start_date DESC, w.name`, [companyId, q.contractId || null, q.workerId || null, q.status || null])).rows;
}
export async function getAssignment(db: Db, id: string) {
  return (await db.query(`SELECT ${ASSIGN_COLS} ${ASSIGN_FROM} WHERE a.id = $1`, [id])).rows[0] ?? notFound();
}
export async function saveAssignment(db: Db, companyId: string, userId: string, x: AssignmentInput, id?: string): Promise<string> {
  if (!x.contractId) bad('Choose the contract.', 'err.mpContract');
  if (!x.workerId) bad('Choose the worker.', 'err.mpWorker');
  const start = date(x.startDate, 'start date'), end = optDate(x.endDate);
  if (end && end < start) bad('The assignment ends before it starts.', 'err.date');
  const via = x.viaAjeer === true;
  const ajeerTo = optDate(x.ajeerTo);
  if (via && (!txt(x.ajeerNo, 60) || !ajeerTo)) bad('Enter the Ajeer number and the date the permit ends.', 'err.mpAjeer');
  const status = ['planned', 'active', 'ended', 'cancelled'].includes(String(x.status)) ? String(x.status) : 'planned';
  const vals = [x.contractId, x.workerId, txt(x.role, 80) ?? bad('Enter the role.', 'err.mpRole'), txt(x.site, 120), start, end, amount(x.billRate, 'bill rate'),
    ['hour', 'day', 'month'].includes(String(x.billPer)) ? String(x.billPer) : 'hour', txt(x.shiftPattern, 80), status, x.replacesId || null, x.allowOverlap === true,
    via, via ? txt(x.ajeerNo, 60) : null, via ? optDate(x.ajeerFrom) : null, via ? ajeerTo : null, via ? (['requested', 'active', 'expired', 'cancelled'].includes(String(x.ajeerStatus)) ? String(x.ajeerStatus) : 'requested') : null];
  if (id) {
    const r = await db.query(`UPDATE manpower_assignments SET contract_id=$2, worker_id=$3, role=$4, site=$5, start_date=$6, end_date=$7, bill_rate=$8, bill_per=$9, shift_pattern=$10,
      status=$11, replaces_id=$12, allow_overlap=$13, via_ajeer=$14, ajeer_no=$15, ajeer_from=$16, ajeer_to=$17, ajeer_status=$18 WHERE id = $1 RETURNING id`, [id, ...vals]);
    return r.rows[0]?.id ?? notFound();
  }
  return (await db.query(`INSERT INTO manpower_assignments (company_id, contract_id, worker_id, role, site, start_date, end_date, bill_rate, bill_per, shift_pattern, status,
    replaces_id, allow_overlap, via_ajeer, ajeer_no, ajeer_from, ajeer_to, ajeer_status, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id`,
    [companyId, ...vals, userId])).rows[0].id;
}
/** A mid-month replacement: the old assignment ends the day before, the new one starts the replacement day, linked to it. */
export async function replaceWorker(db: Db, assignmentId: string, userId: string, x: { newWorkerId?: string; from?: string }): Promise<string> {
  const a = await getAssignment(db, assignmentId);
  const from = date(x.from, 'replacement date');
  if (from <= a.startDate) bad('The replacement must start after the assignment starts.', 'err.date');
  const dayBefore = new Date(Date.parse(from + 'T00:00:00Z') - 86_400_000).toISOString().slice(0, 10);
  await db.query(`UPDATE manpower_assignments SET end_date = $2, status = 'ended' WHERE id = $1`, [assignmentId, dayBefore]);
  return saveAssignment(db, a.companyId, userId, { contractId: a.contractId, workerId: x.newWorkerId, role: a.role, site: a.site, startDate: from, endDate: a.endDate,
    billRate: a.billRate, billPer: a.billPer, shiftPattern: a.shiftPattern, status: 'active', replacesId: a.id });
}
// pay on an assignment: HR only (the API gates these two functions by HRM access)
export async function getAssignmentPay(db: Db, id: string) {
  return (await db.query(`SELECT pay_rate::text AS "payRate", pay_per AS "payPer" FROM manpower_assignment_pay WHERE assignment_id = $1`, [id])).rows[0] ?? null;
}
export async function saveAssignmentPay(db: Db, id: string, x: { payRate?: string | null; payPer?: string }) {
  const a = (await db.query('SELECT company_id FROM manpower_assignments WHERE id = $1', [id])).rows[0] ?? notFound();
  if (x.payRate === null || x.payRate === '') { await db.query('DELETE FROM manpower_assignment_pay WHERE assignment_id = $1', [id]); return; }
  await db.query(`INSERT INTO manpower_assignment_pay (assignment_id, company_id, pay_rate, pay_per) VALUES ($1,$2,$3,$4)
    ON CONFLICT (assignment_id) DO UPDATE SET pay_rate = EXCLUDED.pay_rate, pay_per = EXCLUDED.pay_per, updated_at = now()`,
    [id, a.company_id, amount(x.payRate, 'pay rate'), ['hour', 'day', 'month'].includes(String(x.payPer)) ? String(x.payPer) : 'hour']);
}

// ------------------------------------------------------------------ charge types
export interface ChargeTypeInput { code?: string; name?: string; nameAr?: string | null; markupPct?: string | number; billable?: boolean; status?: string }
export async function listChargeTypes(db: Db, companyId: string) {
  return (await db.query(`SELECT id, code, name, name_ar AS "nameAr", markup_pct::text AS "markupPct", billable, status FROM manpower_charge_types WHERE company_id = $1 ORDER BY status, code`, [companyId])).rows;
}
export async function saveChargeType(db: Db, companyId: string, x: ChargeTypeInput, id?: string): Promise<string> {
  const code = txt(x.code, 30) ?? bad('Give the charge a short code.', 'err.mpCode'), name = txt(x.name) ?? bad('Enter the name.', 'err.mpName');
  const mk = Number(x.markupPct ?? 0);
  if (!(mk >= 0 && mk <= 1000)) bad('The mark-up is a percentage.', 'err.mpNumber');
  const vals = [code, name, txt(x.nameAr), mk.toFixed(2), x.billable !== false, x.status === 'retired' ? 'retired' : 'active'];
  try {
    if (id) { const r = await db.query(`UPDATE manpower_charge_types SET code=$2, name=$3, name_ar=$4, markup_pct=$5, billable=$6, status=$7 WHERE id=$1 RETURNING id`, [id, ...vals]); return r.rows[0]?.id ?? notFound(); }
    return (await db.query(`INSERT INTO manpower_charge_types (company_id, code, name, name_ar, markup_pct, billable, status) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [companyId, ...vals])).rows[0].id;
  } catch (e) { if ((e as { code?: string }).code === '23505') bad('Another charge has this code.', 'err.mpCodeTaken'); throw e; }
}

// ------------------------------------------------------------------ reminders: documents, Ajeer permits, contract and assignment ends
export interface Alert { kind: string; label: string; subjectId: string; subject: string; on: string; tier: number | 'expired' }
export async function alerts(db: Db, companyId: string, day = today()): Promise<Alert[]> {
  const r = await rules(db, companyId);
  const horizon = Math.max(...r.alertDays);
  const out: Alert[] = [];
  const push = (kind: string, label: string, subjectId: string, subject: string, on: string | null) => {
    if (!on) return;
    const tier = expiryTier(on, day, r.alertDays);
    if (tier !== null) out.push({ kind, label, subjectId, subject, on, tier });
  };
  const limit = new Date(Date.parse(day + 'T00:00:00Z') + horizon * 86_400_000).toISOString().slice(0, 10);
  // documents of the workers placed (HRM documents: iqama, passport, work permit, medical insurance, contract)
  for (const d of (await db.query(`SELECT d.id, d.kind, d.expiry_date::text AS "on", w.name FROM employee_documents d JOIN contacts w ON w.id = d.contact_id
      WHERE d.company_id = $1 AND d.expiry_date IS NOT NULL AND d.expiry_date <= $2 AND d.kind IN ('iqama', 'passport', 'work_permit', 'medical_insurance', 'contract', 'visa')
      AND EXISTS (SELECT 1 FROM manpower_assignments a WHERE a.worker_id = d.contact_id AND a.status IN ('planned', 'active'))`, [companyId, limit])).rows) push(d.kind, d.kind, d.id, d.name, d.on);
  for (const a of (await db.query(`SELECT a.id, a.ajeer_to::text AS "on", w.name, a.ajeer_no FROM manpower_assignments a JOIN contacts w ON w.id = a.worker_id
      WHERE a.company_id = $1 AND a.via_ajeer AND a.status IN ('planned', 'active') AND a.ajeer_to <= $2`, [companyId, limit])).rows) push('ajeer', 'ajeer', a.id, `${a.name} (${a.ajeer_no})`, a.on);
  for (const k of (await db.query(`SELECT k.id, k.end_date::text AS "on", k.number FROM manpower_contracts k WHERE k.company_id = $1 AND k.status = 'active' AND k.end_date <= $2`, [companyId, limit])).rows) push('contract_end', 'contract_end', k.id, k.number, k.on);
  for (const a of (await db.query(`SELECT a.id, a.end_date::text AS "on", w.name FROM manpower_assignments a JOIN contacts w ON w.id = a.worker_id
      WHERE a.company_id = $1 AND a.status = 'active' AND a.end_date <= $2`, [companyId, limit])).rows) push('assignment_end', 'assignment_end', a.id, a.name, a.on);
  return out.sort((x, y) => x.on.localeCompare(y.on));
}
