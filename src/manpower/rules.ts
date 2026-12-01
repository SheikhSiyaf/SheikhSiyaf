// Manpower rental rules, as pure functions (no database). Money is bigint minor units (src/money.ts); hours are whole hundredths (250 = 2.5 h).
// Every number a law or a contract can change is a SETTING (RULE_DEFAULTS below), editable per company, each with the source it came from and
// the date it was last reviewed. Nothing here is hard-coded into the calculations.
import { divRoundHalfUp, type Minor } from '../money.js';
import { endOfService, leaveEarnedHundredths } from '../books/payroll.js';

// ------------------------------------------------------------------ settings and their defaults
export interface Ramadan { from: string; to: string }
export interface Rules {
  dayHours: number;             // normal hours a day (hundredths)
  weekHours: number;            // normal hours a week (hundredths)
  ramadanDayHours: number;
  ramadanWeekHours: number;
  ramadan: Ramadan[];           // the dates of Ramadan (set each year by the moon sighting)
  overtimePct: number;          // overtime paid to the worker, % of the hourly wage (150 = 1.5x)
  restDayPct: number;           // work on the weekly rest day, % of the hourly wage
  holidayPct: number;           // work on a public holiday, % of the hourly wage
  hoursPerMonth: number;        // the monthly wage is divided by this to get the hourly wage (hundredths)
  prorationDays: 'calendar' | 'thirty';
  deductionWarnPct: number;     // warn when the month's deductions exceed this % of the wage
  advanceMaxPct: number;        // an advance may not exceed this % of the monthly wage
  advanceRecoveryCapPct: number; // recovery of an advance in a month may not exceed this % of net pay
  eosFirstYearsPct: number;     // end of service: % of a month's wage per year for the first `eosFirstYears` years
  eosFirstYears: number;
  eosAfterPct: number;          // and per year after
  alertDays: number[];          // reminders before a document or contract ends
  approvalLinkDays: number;     // how long a customer's approval link works
  autoPostInvoice: boolean;     // post the invoice at once on approval (off: it stays a draft)
  maxDayHours: number;          // above this many hours in a day (all types) a timesheet needs a reason
  maxWeekHours: number;
}
export type Confirmed = 'confirmed' | 'to_confirm';
export interface RuleMeta { key: keyof Rules; source: string; reviewed: string; status: Confirmed; note?: string }

export const RULE_DEFAULTS: Rules = {
  dayHours: 800, weekHours: 4800, ramadanDayHours: 600, ramadanWeekHours: 3600,
  ramadan: [{ from: '2026-02-18', to: '2026-03-19' }, { from: '2027-02-08', to: '2027-03-09' }],
  overtimePct: 150, restDayPct: 150, holidayPct: 150, hoursPerMonth: 24000, prorationDays: 'thirty',
  deductionWarnPct: 50, advanceMaxPct: 100, advanceRecoveryCapPct: 25,
  eosFirstYearsPct: 50, eosFirstYears: 5, eosAfterPct: 100,
  alertDays: [30, 15, 7], approvalLinkDays: 14, autoPostInvoice: false, maxDayHours: 1200, maxWeekHours: 6000,
};
const LL = 'Saudi Labour Law';
/** Where each default comes from. "to_confirm" = the owner must check it; the screen shows it next to the value. */
export const RULE_META: RuleMeta[] = [
  { key: 'dayHours', source: `${LL} art. 98 (8 hours a day), HRSD page on working conditions`, reviewed: '2026-12-01', status: 'confirmed' },
  { key: 'weekHours', source: `${LL} art. 98 (48 hours a week), HRSD page on working conditions`, reviewed: '2026-12-01', status: 'confirmed' },
  { key: 'ramadanDayHours', source: `${LL} art. 98: 6 hours a day in Ramadan for Muslims; the owner decided it applies to every worker`, reviewed: '2026-12-01', status: 'confirmed' },
  { key: 'ramadanWeekHours', source: `${LL} art. 98: 36 hours a week in Ramadan`, reviewed: '2026-12-01', status: 'confirmed' },
  { key: 'ramadan', source: 'Estimated dates; the real dates follow the moon sighting. Enter each year\'s dates', reviewed: '2026-12-01', status: 'to_confirm' },
  { key: 'overtimePct', source: `${LL} art. 107: the hourly wage plus 50% of the hourly BASIC wage (summaries; the payroll engine uses that exact formula). 150% of the hourly wage is the simple default for billing and for the hours split`, reviewed: '2026-12-01', status: 'to_confirm', note: 'Official text not read in full' },
  { key: 'restDayPct', source: 'Same as overtime; a compensatory day instead of pay is a separate choice', reviewed: '2026-12-01', status: 'to_confirm' },
  { key: 'holidayPct', source: `${LL} art. 107: work on holidays counts as overtime (summary)`, reviewed: '2026-12-01', status: 'to_confirm' },
  { key: 'hoursPerMonth', source: 'The payroll engine\'s own rule: a 30-day month of 8 hours = 240 hours', reviewed: '2026-12-01', status: 'confirmed' },
  { key: 'prorationDays', source: 'A choice: 30-day month or the calendar days of the month', reviewed: '2026-12-01', status: 'confirmed' },
  { key: 'deductionWarnPct', source: `${LL}: deductions may not exceed half the due wage unless the Labour Disputes authority allows more (HRSD worker guidance, read 2026-12-01). Article numbering differs between translations; the owner to confirm`, reviewed: '2026-12-01', status: 'to_confirm' },
  { key: 'advanceMaxPct', source: 'A company policy, not a law: no advance above this % of the monthly wage', reviewed: '2026-12-01', status: 'to_confirm' },
  { key: 'advanceRecoveryCapPct', source: 'A company policy; loan-style recovery limits need legal review', reviewed: '2026-12-01', status: 'to_confirm' },
  { key: 'eosFirstYearsPct', source: `${LL} art. 84: half a month's wage per year for the first five years (HRSD Labor Relations page, read 2026-12-01)`, reviewed: '2026-12-01', status: 'confirmed' },
  { key: 'eosFirstYears', source: `${LL} art. 84 (HRSD Labor Relations page, read 2026-12-01)`, reviewed: '2026-12-01', status: 'confirmed' },
  { key: 'eosAfterPct', source: `${LL} art. 84: a full month per year after the fifth (HRSD Labor Relations page, read 2026-12-01)`, reviewed: '2026-12-01', status: 'confirmed' },
  { key: 'alertDays', source: 'The owner\'s request: 30, 15 and 7 days before', reviewed: '2026-12-01', status: 'confirmed' },
  { key: 'approvalLinkDays', source: 'The owner\'s request: 14 days', reviewed: '2026-12-01', status: 'confirmed' },
  { key: 'maxDayHours', source: 'A safety limit chosen here, NOT taken from a law: above it a timesheet needs a reason. Check the legal daily maximum', reviewed: '2026-12-01', status: 'to_confirm' },
  { key: 'maxWeekHours', source: 'A safety limit chosen here, NOT taken from a law: check the legal weekly maximum', reviewed: '2026-12-01', status: 'to_confirm' },
  { key: 'autoPostInvoice', source: 'The owner\'s request: off by default', reviewed: '2026-12-01', status: 'confirmed' },
];

// ------------------------------------------------------------------ dates
const dayMs = 86_400_000;
const t = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const addDays = (d: string, n: number) => iso(t(d) + n * dayMs);
export const isRamadan = (d: string, r: Rules) => r.ramadan.some((x) => d >= x.from && d <= x.to);
/** The Monday of the week a date is in (the week used for the weekly hours limit). */
export const weekStart = (d: string) => { const wd = new Date(t(d)).getUTCDay(); return addDays(d, -((wd + 6) % 7)); };
export const monthEnd = (d: string) => iso(Date.UTC(+d.slice(0, 4), +d.slice(5, 7), 0));

// ------------------------------------------------------------------ one timesheet row and the hours buckets
export type DayType = 'regular' | 'overtime' | 'rest_day' | 'holiday' | 'sick' | 'paid_leave' | 'unpaid_leave' | 'absent';
export const DAY_TYPES: DayType[] = ['regular', 'overtime', 'rest_day', 'holiday', 'sick', 'paid_leave', 'unpaid_leave', 'absent'];
export interface DayRow { date: string; type: DayType; hours: number }   // hours in hundredths
export interface Buckets { regular: number; overtime: number; restDay: number; holiday: number; sick: number; paidLeave: number; unpaidLeave: number; absent: number }
const zero = (): Buckets => ({ regular: 0, overtime: 0, restDay: 0, holiday: 0, sick: 0, paidLeave: 0, unpaidLeave: 0, absent: 0 });

export interface Classified { buckets: Buckets; warnings: { date: string; message: string }[] }
/**
 * Sorts the rows into what is paid and billed. Regular hours above the day's normal hours, and above the week's, become overtime (Ramadan has its
 * own limits). A day or week above the company's maximum (settings maxDayHours and maxWeekHours) is flagged: it needs a reason.
 */
export function classify(rows: DayRow[], r: Rules, maxDay = r.maxDayHours, maxWeek = r.maxWeekHours): Classified {
  const b = zero(), warnings: Classified['warnings'] = [];
  const byWeek = new Map<string, { regularSoFar: number; total: number }>();
  const byDay = new Map<string, number>();
  for (const row of [...rows].sort((a, c) => a.date.localeCompare(c.date))) {
    byDay.set(row.date, (byDay.get(row.date) ?? 0) + (['sick', 'paid_leave', 'unpaid_leave', 'absent'].includes(row.type) ? 0 : row.hours));
    const ram = isRamadan(row.date, r);
    const dayLimit = ram ? r.ramadanDayHours : r.dayHours, weekLimit = ram ? r.ramadanWeekHours : r.weekHours;
    const wk = weekStart(row.date), w = byWeek.get(wk) ?? { regularSoFar: 0, total: 0 };
    byWeek.set(wk, w);
    switch (row.type) {
      case 'regular': {
        const dayRegular = Math.min(row.hours, dayLimit);
        const weekRoom = Math.max(weekLimit - w.regularSoFar, 0);
        const reg = Math.min(dayRegular, weekRoom);
        b.regular += reg; b.overtime += row.hours - reg; w.regularSoFar += reg; w.total += row.hours; break;
      }
      case 'overtime': b.overtime += row.hours; w.total += row.hours; break;
      case 'rest_day': b.restDay += row.hours; w.total += row.hours; break;
      case 'holiday': b.holiday += row.hours; w.total += row.hours; break;
      case 'sick': b.sick += row.hours; break;
      case 'paid_leave': b.paidLeave += row.hours; break;
      case 'unpaid_leave': b.unpaidLeave += row.hours; break;
      case 'absent': b.absent += row.hours; break;
    }
  }
  for (const [date, h] of byDay) if (h > maxDay) warnings.push({ date, message: 'More hours in a day than the legal maximum: a reason is needed.' });
  for (const [wk, w] of byWeek) if (w.total > maxWeek) warnings.push({ date: wk, message: 'More hours in a week than the legal maximum: a reason is needed.' });
  return { buckets: b, warnings };
}

/** The same split, day by day: what each day adds to regular, overtime and the rest (the weekly limit is counted as the days come). */
export function perDayBuckets(rows: DayRow[], r: Rules): { date: string; b: Buckets }[] {
  const sorted = [...rows].sort((a, c) => a.date.localeCompare(c.date)), out: { date: string; b: Buckets }[] = [];
  let prev = classify([], r).buckets;
  for (let i = 0; i < sorted.length; i++) {
    const cur = classify(sorted.slice(0, i + 1), r).buckets;
    out.push({ date: sorted[i]!.date, b: { regular: cur.regular - prev.regular, overtime: cur.overtime - prev.overtime, restDay: cur.restDay - prev.restDay, holiday: cur.holiday - prev.holiday, sick: cur.sick - prev.sick,
      paidLeave: cur.paidLeave - prev.paidLeave, unpaidLeave: cur.unpaidLeave - prev.unpaidLeave, absent: cur.absent - prev.absent } });
    prev = cur;
  }
  return out;
}
export const sumBuckets = (list: Buckets[]): Buckets => list.reduce((a, x) => ({ regular: a.regular + x.regular, overtime: a.overtime + x.overtime, restDay: a.restDay + x.restDay, holiday: a.holiday + x.holiday, sick: a.sick + x.sick,
  paidLeave: a.paidLeave + x.paidLeave, unpaidLeave: a.unpaidLeave + x.unpaidLeave, absent: a.absent + x.absent }), { regular: 0, overtime: 0, restDay: 0, holiday: 0, sick: 0, paidLeave: 0, unpaidLeave: 0, absent: 0 });

// ------------------------------------------------------------------ the customer's bill
export interface BillTerms { billRate: Minor; per: 'hour' | 'day' | 'month'; otMult: number; restDayMult: number; holidayMult: number; minGuaranteedHours: number }   // multipliers in %, minimum in hundredths
export interface BillLine { key: 'regular' | 'overtime' | 'restDay' | 'holiday' | 'minimum'; hours: number; rate: Minor; amount: Minor }
/** The hourly bill rate from a day or month rate (a day = `dayHours`, a month = `hoursPerMonth`). */
export function hourlyBill(terms: Pick<BillTerms, 'billRate' | 'per'>, r: Rules): Minor {
  if (terms.per === 'hour') return terms.billRate;
  return divRoundHalfUp(terms.billRate * 100n, BigInt(terms.per === 'day' ? r.dayHours : r.hoursPerMonth));
}
const amountOf = (hours: number, rate: Minor, pct: number): Minor => divRoundHalfUp(BigInt(hours) * rate * BigInt(pct), 100n * 100n);
/** Lines for the draft invoice. Paid leave is billed as regular hours only when the contract says so (the caller adds it to `billable`). */
export function billLines(b: Buckets, terms: BillTerms, r: Rules): BillLine[] {
  const rate = hourlyBill(terms, r), out: BillLine[] = [];
  const add = (key: BillLine['key'], hours: number, pct: number) => { if (hours > 0) out.push({ key, hours, rate: divRoundHalfUp(rate * BigInt(pct), 100n), amount: amountOf(hours, rate, pct) }); };
  add('regular', b.regular, 100); add('overtime', b.overtime, terms.otMult); add('restDay', b.restDay, terms.restDayMult); add('holiday', b.holiday, terms.holidayMult);
  // minimum guaranteed hours: billed even if fewer were worked (the shortfall, at the regular rate)
  const worked = b.regular;
  if (terms.minGuaranteedHours > 0 && worked < terms.minGuaranteedHours) add('minimum', terms.minGuaranteedHours - worked, 100);
  return out;
}
export const billTotal = (lines: BillLine[]): Minor => lines.reduce((s, l) => s + l.amount, 0n);

// ------------------------------------------------------------------ the worker's pay for the hours
export interface Pay { hourlyBasic: Minor; hourlyWage: Minor }
/** Hourly wage = monthly wage / hours in a month; the basic hourly wage likewise. */
export const hourlyPay = (basic: Minor, wage: Minor, r: Rules): Pay =>
  ({ hourlyBasic: divRoundHalfUp(basic * 100n, BigInt(r.hoursPerMonth)), hourlyWage: divRoundHalfUp(wage * 100n, BigInt(r.hoursPerMonth)) });
/** What the extra hours earn the worker: hours x hourly wage x the percentage. (Regular hours are inside the monthly wage.) */
export function extraPay(b: Buckets, p: Pay, r: Rules): { overtime: Minor; restDay: Minor; holiday: Minor; total: Minor } {
  const overtime = amountOf(b.overtime, p.hourlyWage, r.overtimePct), restDay = amountOf(b.restDay, p.hourlyWage, r.restDayPct), holiday = amountOf(b.holiday, p.hourlyWage, r.holidayPct);
  return { overtime, restDay, holiday, total: overtime + restDay + holiday };
}
/** Days off that reduce the monthly wage: unpaid leave and absence, in whole days (8 hours = a day). */
export const unpaidDays = (b: Buckets, r: Rules): number => Math.round((b.unpaidLeave + b.absent) / r.dayHours * 100) / 100;
/** A monthly amount for part of a month: 30-day or calendar-day proration. */
export function prorate(amount: Minor, daysIn: number, monthLastDay: number, method: Rules['prorationDays']): Minor {
  const base = method === 'thirty' ? 30 : monthLastDay;
  return divRoundHalfUp(amount * BigInt(Math.min(daysIn, base)), BigInt(base));
}

// ------------------------------------------------------------------ periods: the customer's cut-off versus the payroll month
/** The customer's billing period a date falls in, for a cut-off day (25 = the 26th of last month to the 25th). Cut-off 0 or >= 28 = calendar month. */
export function billingPeriod(date: string, cutOffDay: number): { from: string; to: string } {
  if (!cutOffDay || cutOffDay >= 28) return { from: date.slice(0, 8) + '01', to: monthEnd(date) };
  const day = +date.slice(8, 10);
  const y = +date.slice(0, 4), m = +date.slice(5, 7);
  const endY = day > cutOffDay ? (m === 12 ? y + 1 : y) : y, endM = day > cutOffDay ? (m === 12 ? 1 : m + 1) : m;
  const to = `${endY}-${String(endM).padStart(2, '0')}-${String(cutOffDay).padStart(2, '0')}`;
  const from = addDays(`${endM === 1 ? endY - 1 : endY}-${String(endM === 1 ? 12 : endM - 1).padStart(2, '0')}-${String(cutOffDay).padStart(2, '0')}`, 1);
  return { from, to };
}
/** Groups rows by (payroll month, customer period): hours are split at the boundary by date, never by estimate. */
export function splitByPeriods(rows: DayRow[], cutOffDay: number): { payrollMonth: string; billFrom: string; billTo: string; rows: DayRow[] }[] {
  const m = new Map<string, { payrollMonth: string; billFrom: string; billTo: string; rows: DayRow[] }>();
  for (const row of rows) {
    const bp = billingPeriod(row.date, cutOffDay), pm = row.date.slice(0, 7), key = `${pm}|${bp.from}`;
    const g = m.get(key) ?? { payrollMonth: pm, billFrom: bp.from, billTo: bp.to, rows: [] };
    g.rows.push(row); m.set(key, g);
  }
  return [...m.values()].sort((a, c) => (a.payrollMonth + a.billFrom).localeCompare(c.payrollMonth + c.billFrom));
}

// ------------------------------------------------------------------ accruals (liabilities) per worker, each month
export interface Worker { country: 'SA' | 'AE'; joinDate: string; basic: Minor; housing: Minor; transport: Minor; other: Minor; leaveDaysPerYear?: number | null }
/** The month's end-of-service accrual: the entitlement at this month end less the entitlement at the last. (Uses the payroll engine's own rule.) */
export function eosAccrual(w: Worker, monthEndDate: string): Minor {
  const pay = { basic: w.basic, housing: w.housing, transport: w.transport, other: w.other };
  const now = endOfService({ country: w.country, joinDate: w.joinDate, endDate: monthEndDate, pay, reason: 'termination' }, true).amount;
  const prev = addDays(monthEndDate.slice(0, 8) + '01', -1);
  const before = prev < w.joinDate ? 0n : endOfService({ country: w.country, joinDate: w.joinDate, endDate: prev, pay, reason: 'termination' }, true).amount;
  return now - before;
}
/** The month's annual-leave accrual in money: days earned in the month x the daily wage (wage / 30). */
export function leaveAccrual(w: Worker, monthEndDate: string): { hundredths: number; amount: Minor } {
  const now = leaveEarnedHundredths(w.country, w.joinDate, monthEndDate, w.leaveDaysPerYear);
  const prev = addDays(monthEndDate.slice(0, 8) + '01', -1);
  const before = prev < w.joinDate ? 0 : leaveEarnedHundredths(w.country, w.joinDate, prev, w.leaveDaysPerYear);
  const h = now - before, wage = w.basic + w.housing + w.transport + w.other;
  return { hundredths: h, amount: divRoundHalfUp(wage * BigInt(h), 30n * 100n) };
}

// ------------------------------------------------------------------ deductions and advances
export function deductionCheck(deductions: Minor, wage: Minor, warnPct: number): { pct: number; warn: boolean } {
  if (wage <= 0n) return { pct: 0, warn: deductions > 0n };
  const pct = Number(divRoundHalfUp(deductions * 10000n, wage)) / 100;
  return { pct, warn: pct > warnPct };
}
/** The most an advance may be: a % of the monthly wage. */
export const maxAdvance = (wage: Minor, pct: number): Minor => divRoundHalfUp(wage * BigInt(pct), 100n);
export interface RecoveryPlan { kind: 'fixed' | 'percent'; value: Minor | number }   // fixed: an amount; percent: % of net pay (value = whole percent)
/** What is taken from this month's pay: the plan's amount, never more than the balance and never more than the monthly cap (% of net pay). */
export function recoveryFor(balance: Minor, netBeforeRecovery: Minor, plan: RecoveryPlan, capPct: number): Minor {
  if (balance <= 0n || netBeforeRecovery <= 0n) return 0n;
  const planned = plan.kind === 'fixed' ? (plan.value as Minor) : divRoundHalfUp(netBeforeRecovery * BigInt(plan.value as number), 100n);
  const cap = divRoundHalfUp(netBeforeRecovery * BigInt(capPct), 100n);
  return [planned, cap, balance].reduce((m, x) => (x < m ? x : m));
}
/** Can a new advance be given? Not while one is unpaid, unless overridden with a reason; not above the maximum. */
export function advanceAllowed(o: { amount: Minor; wage: Minor; openBalance: Minor; maxPct: number; overrideReason?: string }): { ok: boolean; why?: string } {
  if (o.amount > maxAdvance(o.wage, o.maxPct)) return { ok: false, why: 'above_max' };
  if (o.openBalance > 0n && !(o.overrideReason ?? '').trim()) return { ok: false, why: 'open_advance' };
  return { ok: true };
}

// ------------------------------------------------------------------ expiry reminders
export function expiryTier(expiry: string, today: string, alertDays: number[]): 'expired' | number | null {
  const left = Math.round((t(expiry) - t(today)) / dayMs);
  if (left < 0) return 'expired';
  const tiers = [...alertDays].sort((a, c) => a - c);
  for (const d of tiers) if (left <= d) return d;
  return null;
}
