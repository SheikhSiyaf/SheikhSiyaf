// Manpower rental, step M5: the reports, and the bank payment file. Read-only; every number comes from approved timesheets, the invoice lines
// they made, and the HRM payroll. Same shapes as the browser demo so the same screens serve both.
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { divRoundHalfUp, fromMinor, toMinor, type Minor } from '../money.js';
import * as R from '../manpower/rules.js';
import * as Pay from './payroll.js';
import { rules } from './manpowerService.js';
import { employee } from './hrmService.js';

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const mo = (m: string): string => MONTH.test(m) ? m : (() => { throw new HttpError(400, 'Choose the month.', 'err.month'); })();
const first = (m: string) => `${m}-01`;
const hrs = (n: string | number) => Number(n).toFixed(2);
const pct = (num: Minor, den: Minor) => den > 0n ? Number(divRoundHalfUp(num * 10000n, den)) / 100 : 0;

/** Revenue by timesheet (the active invoice lines, net) and the HRM cost of the same worker that month. */
async function sheets(db: Db, companyId: string, month: string) {
  const rows = (await db.query(`SELECT t.id, t.status, w.id AS "workerId", w.name AS worker, cu.name AS customer, k.number AS contract,
      coalesce((SELECT sum(round(l.quantity * l.unit_price, 2)) FROM manpower_invoice_lines l WHERE l.timesheet_id = t.id AND l.status = 'active'), 0)::text AS revenue
    FROM manpower_timesheets t JOIN manpower_assignments a ON a.id = t.assignment_id JOIN contacts w ON w.id = a.worker_id JOIN manpower_contracts k ON k.id = a.contract_id JOIN contacts cu ON cu.id = k.customer_id
    WHERE t.company_id = $1 AND t.month = $2::date AND t.status IN ('customer_approved', 'internally_approved', 'locked') ORDER BY w.name, k.number`, [companyId, first(month)])).rows as
    { id: string; status: string; workerId: string; worker: string; customer: string; contract: string; revenue: string }[];
  return rows;
}
async function payrollOf(db: Db, companyId: string, month: string) {
  const r = (await db.query(`SELECT l.contact_id AS "workerId", l.gross::text AS gross, l.insurance_employer::text AS ins, l.eos_accrual::text AS eos, l.insurance_employee::text AS "insEmp", l.absence::text AS absence,
      l.sick::text AS sick, l.loan::text AS loan, l.advance::text AS advance, l.other_deductions::text AS other, l.net::text AS net, p.iban, c.name, c.employee_no AS "employeeNo", r.status
    FROM payroll_lines l JOIN payroll_runs r ON r.id = l.run_id JOIN contacts c ON c.id = l.contact_id LEFT JOIN employee_profiles p ON p.contact_id = l.contact_id
    WHERE r.company_id = $1 AND r.period_end = $2::date`, [companyId, R.monthEnd(first(month))])).rows;
  return r as { workerId: string; gross: string; ins: string; eos: string; insEmp: string; absence: string; sick: string; loan: string; advance: string; other: string; net: string; iban: string | null; name: string; employeeNo: string | null; status: string }[];
}

export async function margin(db: Db, companyId: string, month: string) {
  mo(month);
  const ts = await sheets(db, companyId, month), pr = await payrollOf(db, companyId, month);
  const rs = await rules(db, companyId);
  void rs;
  const rows: { worker: string; customer: string; contract: string; revenue: Minor; cost: Minor; estimated: boolean }[] = [];
  const byWorker = new Map<string, typeof ts>();
  for (const t of ts) byWorker.set(t.workerId, [...(byWorker.get(t.workerId) ?? []), t]);
  for (const [workerId, list] of byWorker) {
    const p = pr.find((x) => x.workerId === workerId);
    let cost: Minor, estimated = false;
    if (p) cost = toMinor(p.gross) + toMinor(p.ins) + toMinor(p.eos);
    else { const e = await employee(db, workerId); cost = toMinor(e.basic) + toMinor(e.housing) + toMinor(e.transport) + toMinor(e.otherAllowance); estimated = true; }   // no payroll yet: the monthly wage, marked as an estimate
    const total = list.reduce((a, t) => a + toMinor(t.revenue), 0n);
    let left = cost;
    list.forEach((t, i) => {
      const share = i === list.length - 1 ? left : (total > 0n ? divRoundHalfUp(cost * toMinor(t.revenue), total) : cost / BigInt(list.length));   // a worker on two contracts: the cost follows the revenue
      left -= share;
      rows.push({ worker: t.worker, customer: t.customer, contract: t.contract, revenue: toMinor(t.revenue), cost: share, estimated });
    });
  }
  const group = (key: 'worker' | 'customer' | 'contract') => {
    const m = new Map<string, { revenue: Minor; cost: Minor }>();
    for (const r of rows) { const x = m.get(r[key]) ?? { revenue: 0n, cost: 0n }; x.revenue += r.revenue; x.cost += r.cost; m.set(r[key], x); }
    return [...m.entries()].map(([name, x]) => ({ name, revenue: fromMinor(x.revenue), cost: fromMinor(x.cost), margin: fromMinor(x.revenue - x.cost), pct: pct(x.revenue - x.cost, x.revenue) })).sort((a, b) => a.name.localeCompare(b.name));
  };
  return { month, byWorker: group('worker'), byCustomer: group('customer'), byContract: group('contract'), estimated: rows.some((r) => r.estimated) };
}

export async function unbilled(db: Db, companyId: string, month: string) {
  mo(month);
  const rows = (await db.query(`SELECT cu.name AS customer, k.number AS contract, l.period_from::text AS "from", l.period_to::text AS "to", sum(l.quantity)::text AS hours, sum(round(l.quantity * l.unit_price, 2))::text AS net,
      l.customer_id::text || l.period_from::text || k.number AS key
    FROM manpower_invoice_lines l JOIN manpower_timesheets t ON t.id = l.timesheet_id JOIN manpower_contracts k ON k.id = l.contract_id JOIN contacts cu ON cu.id = l.customer_id LEFT JOIN documents d ON d.id = l.document_id
    WHERE l.company_id = $1 AND t.month = $2::date AND l.status = 'active' AND (d.id IS NULL OR d.status = 'draft')
    GROUP BY cu.name, k.number, l.period_from, l.period_to, l.customer_id ORDER BY cu.name, k.number, l.period_from`, [companyId, first(month)])).rows;
  const total = rows.reduce((a, r) => a + toMinor(r.net), 0n);
  return { month, rows: rows.map((r) => ({ ...r, hours: hrs(r.hours), net: r.net })), total: fromMinor(total), accrual: { debit: '1170 Unbilled revenue', credit: '4110 Manpower rental revenue', amount: fromMinor(total) } };
}

export async function utilisation(db: Db, companyId: string, today: string) {
  const all = (await db.query(`SELECT a.worker_id AS id, bool_or(a.status = 'active' AND a.start_date <= $2::date AND (a.end_date IS NULL OR a.end_date >= $2::date)) AS placed, max(a.end_date)::text AS last
    FROM manpower_assignments a WHERE a.company_id = $1 AND a.status IN ('active', 'ended') GROUP BY a.worker_id`, [companyId, today])).rows as { id: string; placed: boolean; last: string | null }[];
  const bench = [];
  for (const w of all.filter((x) => !x.placed)) {
    const e = await employee(db, w.id), pay = { basic: toMinor(e.basic), housing: toMinor(e.housing), transport: toMinor(e.transport), other: toMinor(e.otherAllowance) };
    const ins = Pay.socialInsurance({ country: e.country, national: e.national, registeredOn: e.insuranceRegistered, pay, asOf: today });
    bench.push({ worker: e.name, since: w.last ? R.addDays(w.last, 1) : null, monthlyCost: fromMinor(pay.basic + pay.housing + pay.transport + pay.other + ins.employer) });
  }
  const soon = R.addDays(today, 30);
  const ending = [
    ...(await db.query(`SELECT w.name AS worker, cu.name AS customer, a.end_date::text AS "on" FROM manpower_assignments a JOIN contacts w ON w.id = a.worker_id JOIN manpower_contracts k ON k.id = a.contract_id JOIN contacts cu ON cu.id = k.customer_id
      WHERE a.company_id = $1 AND a.status = 'active' AND a.end_date IS NOT NULL AND a.end_date <= $2::date ORDER BY a.end_date`, [companyId, soon])).rows,
    ...(await db.query(`SELECT k.number || ' (' || (SELECT count(*) FROM manpower_assignments a WHERE a.contract_id = k.id AND a.status = 'active') || ')' AS worker, cu.name AS customer, k.end_date::text AS "on"
      FROM manpower_contracts k JOIN contacts cu ON cu.id = k.customer_id WHERE k.company_id = $1 AND k.status = 'active' AND k.end_date IS NOT NULL AND k.end_date <= $2::date ORDER BY k.end_date`, [companyId, soon])).rows,
  ];
  const placed = all.filter((x) => x.placed).length;
  return { workers: all.length, placed, utilisation: all.length ? Math.round((placed / all.length) * 1000) / 10 : 0, bench, benchCost: fromMinor(bench.reduce((a, x) => a + toMinor(x.monthlyCost), 0n)), ending };
}

export async function reconciliation(db: Db, companyId: string, month: string) {
  mo(month);
  const rows = (await db.query(`SELECT w.name AS worker, cu.name AS customer, t.status,
      coalesce((SELECT regular_hours + extra_hours FROM manpower_payroll_inputs i WHERE i.timesheet_id = t.id AND i.status = 'active'), 0)::text AS paid,
      coalesce((SELECT sum(l.quantity) FROM manpower_invoice_lines l WHERE l.timesheet_id = t.id AND l.status = 'active' AND l.line_kind <> 'minimum'), 0)::text AS billed,
      coalesce((SELECT sum(d.hours) FROM manpower_timesheet_days d WHERE d.timesheet_id = t.id AND d.day_type IN ('regular', 'overtime', 'rest_day', 'holiday')), 0)::text AS worked
    FROM manpower_timesheets t JOIN manpower_assignments a ON a.id = t.assignment_id JOIN contacts w ON w.id = a.worker_id JOIN manpower_contracts k ON k.id = a.contract_id JOIN contacts cu ON cu.id = k.customer_id
    WHERE t.company_id = $1 AND t.month = $2::date ORDER BY w.name`, [companyId, first(month)])).rows;
  const out = rows.map((r) => {
    const diff = Number(r.paid) - Number(r.billed);
    return { worker: r.worker, customer: r.customer, status: r.status, worked: hrs(r.worked), paid: hrs(r.paid), billed: hrs(r.billed), difference: hrs(diff), flag: Math.abs(diff) < 0.005 ? 'ok' : diff > 0 ? 'paidNotBilled' : 'billedNotPaid', note: null as string | null };
  }).filter((r) => r.paid !== '0.00' || r.billed !== '0.00' || r.worked !== '0.00');
  const cost = (await payrollOf(db, companyId, month)).reduce((a, x) => a + toMinor(x.gross), 0n);
  const inv = (await db.query(`SELECT coalesce(sum(round(l.quantity * l.unit_price, 2)), 0)::text AS n FROM manpower_invoice_lines l JOIN manpower_timesheets t ON t.id = l.timesheet_id WHERE l.company_id = $1 AND t.month = $2::date AND l.status = 'active'`, [companyId, first(month)])).rows[0].n;
  return { month, rows: out, mismatches: out.filter((r) => r.flag !== 'ok').length, payrollCost: fromMinor(cost), invoiced: inv };
}

export async function deductions(db: Db, companyId: string, month: string) {
  mo(month);
  const rs = await rules(db, companyId);
  const ids = new Set((await sheets(db, companyId, month)).map((t) => t.workerId));
  const rows = (await payrollOf(db, companyId, month)).filter((p) => ids.has(p.workerId)).map((p) => {
    const total = toMinor(p.insEmp) + toMinor(p.absence) + toMinor(p.sick) + toMinor(p.loan) + toMinor(p.advance) + toMinor(p.other), chk = R.deductionCheck(total, toMinor(p.gross), rs.deductionWarnPct);
    return { worker: p.name, gross: p.gross, insurance: p.insEmp, absence: p.absence, advance: p.advance, total: fromMinor(total), pct: chk.pct, warn: chk.warn };
  }).sort((a, b) => b.pct - a.pct);
  return { month, limit: rs.deductionWarnPct, rows, note: 'review' };
}

/** The bank payment file for the month's payroll of the manpower workers: one row per worker, net pay. (The full salary file stays in HRM.) */
export async function paymentFile(db: Db, companyId: string, month: string): Promise<{ fileName: string; contentType: string; content: string }> {
  mo(month);
  const ids = new Set((await sheets(db, companyId, month)).map((t) => t.workerId));
  const rows = (await payrollOf(db, companyId, month)).filter((p) => ids.has(p.workerId));
  if (!rows.length) throw new HttpError(400, 'There is no payroll for these workers this month yet.', 'err.mpNoPayroll');
  const q = (v: string) => /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  const missing = rows.filter((p) => !p.iban).map((p) => p.name);
  if (missing.length) throw new HttpError(400, `Add the IBAN for: ${missing.join(', ')}.`, 'err.mpIban');
  const lines = ['Employee no,Name,IBAN,Amount,Reference', ...rows.map((p) => [p.employeeNo ?? '', p.name, p.iban!, p.net, `SAL-${month}`].map(q).join(','))];
  return { fileName: `manpower-payment-${month}.csv`, contentType: 'text/csv; charset=utf-8', content: lines.join('\r\n') + '\r\n' };
}
