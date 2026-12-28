// HR and payroll rules for Saudi Arabia, as pure functions shared by the API and the demo build.
// Money is in minor units (bigint); rates are in basis points (1/100 of a percent). Days are whole days or
// hundredths of a day. The rates below must be confirmed with GOSI before going live (docs/DECISIONS.md).
import { divRoundHalfUp, type Minor } from '../money.js';
import { SAUDI_RULES, type HrRules } from './hrRules.js';

/** The company's country code. Saudi Arabia's rules are in the code (SAUDI_RULES); a company in Oman passes the rules its Administrator entered. */
export type Country = string;
export interface PayStructure { basic: Minor; housing: Minor; transport: Minor; other: Minor }
export const monthlyWage = (p: PayStructure): Minor => p.basic + p.housing + p.transport + p.other;
const pct = (amount: Minor, bp: number): Minor => divRoundHalfUp(amount * BigInt(bp), 10000n);
const min = (a: Minor, b: Minor) => (a < b ? a : b);

// ------------------------------------------------------------------ dates
/** Whole days from a to b, counting both (2026-01-01..2026-01-01 = 1). */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10)) - Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10))) / 86400000) + 1;
}
export const daysInMonth = (periodEnd: string) => +periodEnd.slice(8, 10);
/** Days of the month (ending periodEnd) that overlap from..to, both inclusive; to may be null (open). */
export function overlapDays(periodEnd: string, from: string, to: string | null): number {
  const start = `${periodEnd.slice(0, 7)}-01`;
  const a = from > start ? from : start;
  const b = to && to < periodEnd ? to : periodEnd;
  return a > b ? 0 : daysBetween(a, b);
}

// ------------------------------------------------------------------ service in calendar years
const ymd = (d: string) => [+d.slice(0, 4), +d.slice(5, 7), +d.slice(8, 10)] as const;
const dayNo = (d: string) => { const [y, m, dd] = ymd(d); return Date.UTC(y, m - 1, dd) / 86400000; };
const iso = (t: number) => new Date(t * 86400000).toISOString().slice(0, 10);
/** The date k months after the join date, on the same day of the month or the month's last day when it has fewer
 *  (a join date of 29 February has its anniversary on 28 February in other years). Always counted from the join date. */
export function monthsAfter(join: string, k: number): string {
  const [y, m, d] = ymd(join);
  const t = m - 1 + k, ny = y + Math.floor(t / 12), nm = ((t % 12) + 12) % 12;
  const last = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  return iso(Date.UTC(ny, nm, Math.min(d, last)) / 86400000);
}
/** Service from the join date to the end date: whole calendar months since the join date, then the days since the
 *  last monthly anniversary over the days of that month. Years = (months + days / monthDays) / 12, exactly. */
export interface Service { months: number; days: number; monthDays: number }
export function serviceBetween(join: string, end: string): Service {
  if (end <= join) return { months: 0, days: 0, monthDays: 1 };
  const [jy, jm] = ymd(join), [ey, em] = ymd(end);
  let months = (ey - jy) * 12 + (em - jm);
  while (months > 0 && monthsAfter(join, months) > end) months--;
  const anchor = monthsAfter(join, months), next = monthsAfter(join, months + 1);
  return { months, days: dayNo(end) - dayNo(anchor), monthDays: dayNo(next) - dayNo(anchor) };
}
/** Service as an exact fraction of years: num / den. */
export const yearsFraction = (sv: Service) => ({ num: BigInt(sv.months * sv.monthDays + sv.days), den: BigInt(12 * sv.monthDays) });
/** Whole years completed (a person is "2 years" from the second anniversary of the join date). */
export const wholeYears = (sv: Service) => Math.floor(sv.months / 12);
export const nextDay = (d: string) => iso(dayNo(d) + 1);

// ------------------------------------------------------------------ social insurance
export type Scheme = 'gosi' | 'rates' | 'none';
export interface InsuranceInput { country: Country; national: boolean; registeredOn: string | null; pay: PayStructure; asOf: string; rules?: HrRules }
export interface Insurance { scheme: Scheme; base: Minor; employeeRate: number; employerRate: number; employee: Minor; employer: Minor }

/** First date of the new GOSI annuity system (Social Insurance Law 2024): Saudis registered from then pay the rising rate. */
export const GOSI_NEW_SYSTEM = '2024-07-03';
export const GOSI_CAP = 4500000n;        // SAR 45,000 a month

/** GOSI annuity (pension) rate for each side, in basis points: 9% for the old system; the new system rises 0.5% each July to 11%. */
export function gosiAnnuityRate(registeredOn: string | null, asOf: string): number {
  if (!registeredOn || registeredOn < GOSI_NEW_SYSTEM) return 900;
  const steps: [string, number][] = [['2028-07-01', 1100], ['2027-07-01', 1050], ['2026-07-01', 1000], ['2025-07-01', 950]];
  return steps.find(([from]) => asOf >= from)?.[1] ?? 900;
}

/**
 * Saudi Arabia (GOSI): Saudis pay annuity + 0.75% SANED; the employer pays the same plus 2% occupational hazards.
 * Non-Saudis: the employer pays 2% hazards only. Base: basic + housing, capped at SAR 45,000.
 */
export function socialInsurance(i: InsuranceInput): Insurance {
  const ir = i.rules?.insurance;
  if (ir?.kind === 'rates') {
    // The company's own scheme (Oman): rates for nationals and for expatriates on the base it chose, up to its ceiling.
    const raw = ir.baseOn === 'basic' ? i.pay.basic : ir.baseOn === 'basic_housing' ? i.pay.basic + i.pay.housing : monthlyWage(i.pay);
    const base = ir.cap != null ? min(raw, ir.cap) : raw;
    const r = i.national ? ir.national : ir.expatriate;
    return { scheme: 'rates', base, employeeRate: r.employeeBp, employerRate: r.employerBp, employee: pct(base, r.employeeBp), employer: pct(base, r.employerBp) };
  }
  if (ir?.kind === 'none') return { scheme: 'none', base: 0n, employeeRate: 0, employerRate: 0, employee: 0n, employer: 0n };
  if (i.country === 'SA') {
    const base = min(i.pay.basic + i.pay.housing, GOSI_CAP);
    if (!i.national) return { scheme: 'gosi', base, employeeRate: 0, employerRate: 200, employee: 0n, employer: pct(base, 200) };
    const a = gosiAnnuityRate(i.registeredOn, i.asOf);
    const er = a + 75, rr = a + 75 + 200;
    return { scheme: 'gosi', base, employeeRate: er, employerRate: rr, employee: pct(base, er), employer: pct(base, rr) };
  }
  return { scheme: 'none', base: 0n, employeeRate: 0, employerRate: 0, employee: 0n, employer: 0n };
}

// ------------------------------------------------------------------ overtime, absence, sick leave
/** Hours as hundredths ("2.5" -> 250). */
export function hoursToHundredths(h: string | number): number {
  const s = String(h ?? '').trim();
  if (!s) return 0;
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new Error('Hours are a number with at most 2 decimals.');
  const [w, f = ''] = s.split('.');
  return Number(w) * 100 + Number(f.padEnd(2, '0'));
}

/**
 * Overtime pay for the hours (in hundredths), on a 30-day, 8-hour month (240 hours):
 * Saudi Arabia (Labour Law art. 107): the hourly wage plus 50% of the hourly basic wage.
 */
export function overtimePay(country: Country, pay: PayStructure, hundredths: number, rules: HrRules = SAUDI_RULES): Minor {
  if (hundredths <= 0) return 0n;
  const h = BigInt(hundredths), o = rules.overtime;
  // an hour's wage plus the company's premium on its basis, over the hours of a month (Saudi: 240 hours, 50% of basic = (2 x wage + basic) / 480)
  const base = o.premiumOn === 'basic' ? pay.basic : monthlyWage(pay);
  return divRoundHalfUp(h * (monthlyWage(pay) * 10000n + BigInt(o.premiumBp) * base), 10000n * BigInt(o.hoursPerMonth) * 100n);
}

/** A monthly amount less days off on a 30-day month: amount x (30 - days) / 30. */
export const lessDays = (amount: Minor, days: number, divisor = 30): Minor =>
  days >= divisor ? 0n : days <= 0 ? amount : amount - divRoundHalfUp(amount * BigInt(days), BigInt(divisor));

/**
 * Sick leave: how much of each sick day is unpaid, in hundredths of a day, given the sick days already taken in the
 * past 12 months. Saudi Arabia (art. 117): 30 days full pay, 60 days at 75%, 30 unpaid. Days beyond that are unpaid.
 */
export function sickUnpaidHundredths(country: Country, priorDays: number, days: number, rules: HrRules = SAUDI_RULES): number {
  const tiers = rules.sickTiers;
  let out = 0;
  for (let d = priorDays + 1; d <= priorDays + days; d++) out += tiers.find(([upTo]) => d <= upTo)?.[1] ?? 100;
  return out;
}

// ------------------------------------------------------------------ annual leave
/** Annual leave a year: Saudi Arabia 21 days, 30 once 5 years of service are completed (art. 109).
 *  Years are calendar years of service through the end of asOf. */
export const annualLeaveDays = (country: Country, joinDate: string, asOf: string) =>
  (wholeYears(serviceBetween(joinDate, nextDay(asOf))) >= 5 ? 30 : 21);

/** Leave earned from the join date through the end of asOf, in hundredths of a day: the yearly entitlement times the
 *  service in calendar years (SA moves to 30 a year after the 5th anniversary). Exact, rounded once at the end. */
export function leaveEarnedHundredths(country: Country, joinDate: string, asOf: string, perYear?: number | null): number {
  if (asOf < joinDate) return 0;
  const { num, den } = yearsFraction(serviceBetween(joinDate, nextDay(asOf)));
  if (perYear) return Number(divRoundHalfUp(num * BigInt(perYear) * 100n, den));
  const five = 5n * den, first = num < five ? num : five, after = num > five ? num - five : 0n;
  return Number(divRoundHalfUp((first * 21n + after * 30n) * 100n, den));
}

/** Pay for a number of leave days (hundredths): Saudi Arabia on the full wage, a day = 1/30 of a month. */
export const leaveDaysPay = (country: Country, pay: PayStructure, hundredths: number, rules: HrRules = SAUDI_RULES): Minor =>
  hundredths <= 0 ? 0n : divRoundHalfUp(monthlyWage(pay) * BigInt(hundredths), BigInt(rules.dayDivisor) * 100n);

// ------------------------------------------------------------------ end of service
export type LeavingReason = 'resignation' | 'termination' | 'contract_end' | 'retirement' | 'death' | 'other';
export const LEAVING_REASONS: LeavingReason[] = ['resignation', 'termination', 'contract_end', 'retirement', 'death', 'other'];
export interface EosInput { country: Country; joinDate: string; endDate: string; pay: PayStructure; reason: LeavingReason; national?: boolean; rules?: HrRules }
export interface Eos { serviceDays: number; service: { years: number; months: number; days: number }; basis: Minor; full: Minor; share: string; amount: Minor }
const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/**
 * End of service benefit.
 * Saudi Arabia (art. 84): half a month's wage (basic + allowances) for each of the first 5 years, a full month for each
 * year after; parts of a year count pro rata. On resignation (art. 85): nothing under 2 years, a third from 2 to 5
 * years, two thirds from 5 to 10 years, all of it from 10 years.
 * With accrual, the amount owed as if the person left today for a reason giving the full benefit, from day one:
 * this is what the end of service provision holds.
 * Service is measured in calendar years, months and days from the join date to the end date (serviceBetween), so a
 * leap day adds nothing; the thresholds use completed years (2 years from the second anniversary). The amount is
 * worked out exactly and rounded once, half away from zero.
 */
export function endOfService(i: EosInput, accrual = false): Eos {
  const d = Math.max(daysBetween(i.joinDate, i.endDate), 0);
  const sv = serviceBetween(i.joinDate, i.endDate);
  const service = { years: wholeYears(sv), months: sv.months % 12, days: sv.days };
  const { num, den } = yearsFraction(sv);
  const years = service.years;
  const R = (i.rules ?? SAUDI_RULES), rule = R.eos;
  const basis = rule.basisOn === 'wage' ? monthlyWage(i.pay) : i.pay.basic;
  // Nothing for a person the company's rules leave out (none at all, or nationals when only expatriates get it).
  if (rule.applies === 'none' || (rule.applies === 'expatriates' && i.national)) return { serviceDays: d, service, basis, full: 0n, share: '0', amount: 0n };
  // Days of pay a year for the first years and a different number after, on a day = wage / divisor (Saudi: 15 days = half a month for 5 years, then 30 days).
  // basis x (firstDays x first + laterDays x after) / (divisor x den), with first and after as exact fractions of years.
  const firstCap = BigInt(rule.firstYears) * den, firstPart = num < firstCap ? num : firstCap, laterPart = num > firstCap ? num - firstCap : 0n;
  const exact = basis * (BigInt(rule.firstDaysPerYear) * firstPart + BigInt(rule.laterDaysPerYear) * laterPart), per = BigInt(R.dayDivisor) * den;
  const full = divRoundHalfUp(exact, per);
  let sn = 1, sd = 1;
  if (!accrual && i.reason === 'resignation') {
    const band = [...rule.resignation].reverse().find(([from]) => years >= from);
    [sn, sd] = band ? [band[1], band[2]] : [0, 1];
  }
  const share = sn === sd ? '1' : sn === 0 ? '0' : `${sn / gcd(sn, sd)}/${sd / gcd(sn, sd)}`;
  const amount = sn === sd ? full : sn === 0 ? 0n : divRoundHalfUp(exact * BigInt(sn), per * BigInt(sd));
  return { serviceDays: d, service, basis, full, share, amount };
}

// ------------------------------------------------------------------ one employee's month
export interface PayLineInput {
  country: Country; national: boolean; registeredOn: string | null; pay: PayStructure; periodEnd: string;
  joinDate: string; endDate: string | null;
  unpaidLeaveDays: number; absentDays: number; sickUnpaidHundredths: number; overtimeHundredths: number;
  bonus: Minor; otherDeductions: Minor; loanDeduction: Minor;
  /** The company's own rules (Oman); left out, the Saudi rules apply. */
  rules?: HrRules;
}
export interface PayLine {
  daysOff: number; basic: Minor; housing: Minor; transport: Minor; other: Minor; overtime: Minor; bonus: Minor; gross: Minor;
  absence: Minor; sick: Minor; insuranceEmployee: Minor; insuranceEmployer: Minor; loan: Minor; otherDeductions: Minor; net: Minor;
}

/**
 * A month's pay on a 30-day month: each part of the wage less the days not employed, unpaid leave and absence;
 * sick days part paid by the tiers above; plus overtime and any bonus; less social insurance, loan repayment and
 * other deductions. Social insurance is on the contract base for the days employed.
 */
export function payLine(i: PayLineInput): PayLine {
  const dim = daysInMonth(i.periodEnd);
  const employed = overlapDays(i.periodEnd, i.joinDate, i.endDate);
  const R = i.rules ?? SAUDI_RULES, D = R.dayDivisor;
  const notEmployed = employed === dim ? 0 : Math.min(D, Math.max(0, D - employed));
  const off = Math.min(D, notEmployed);
  const basic = lessDays(i.pay.basic, off, D), housing = lessDays(i.pay.housing, off, D), transport = lessDays(i.pay.transport, off, D), other = lessDays(i.pay.other, off, D);
  const earned: PayStructure = { basic, housing, transport, other };
  const wage = monthlyWage(i.pay);
  const absenceDays = Math.min(D - off, i.unpaidLeaveDays + i.absentDays);
  const absence = min(divRoundHalfUp(wage * BigInt(absenceDays), BigInt(D)), monthlyWage(earned));
  const sick = min(divRoundHalfUp(wage * BigInt(i.sickUnpaidHundredths), BigInt(D) * 100n), monthlyWage(earned) - absence);
  const overtime = overtimePay(i.country, i.pay, i.overtimeHundredths, R);
  const gross = monthlyWage(earned) + overtime + i.bonus;
  const ins = socialInsurance({ country: i.country, national: i.national, registeredOn: i.registeredOn, pay: earned, asOf: i.periodEnd, rules: i.rules });
  const net = gross - absence - sick - ins.employee - i.loanDeduction - i.otherDeductions;
  return { daysOff: off + absenceDays, basic, housing, transport, other, overtime, bonus: i.bonus, gross, absence, sick,
    insuranceEmployee: ins.employee, insuranceEmployer: ins.employer, loan: i.loanDeduction, otherDeductions: i.otherDeductions, net };
}

// ------------------------------------------------------------------ salary transfer file (Mudad or the bank)
export interface WpsRow { personId: string; routing: string; iban: string; name: string; employeeNo: string; idNumber: string;
  fixed: Minor; variable: Minor; deductions: Minor; net: Minor; leaveDays: number; basic: Minor; housing: Minor; otherAllowances: Minor }
const amt = (v: Minor) => { const s = (v < 0n ? -v : v).toString().padStart(3, '0'); return `${v < 0n ? '-' : ''}${s.slice(0, -2)}.${s.slice(-2)}`; };

/** Saudi payroll file for Mudad or the bank: one line per employee (check the layout with Mudad or the bank). */
export function saudiPayrollCsv(rows: WpsRow[]): string {
  const q = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const head = ['Employee number', 'Name', 'National ID or Iqama', 'IBAN', 'Basic salary', 'Housing allowance', 'Other allowances', 'Deductions', 'Net salary'];
  return [head.join(','), ...rows.map((r) => [q(r.employeeNo), q(r.name), q(r.idNumber), q(r.iban), amt(r.basic), amt(r.housing), amt(r.otherAllowances), amt(r.deductions), amt(r.net)].join(','))]
    .join('\r\n') + '\r\n';
}
