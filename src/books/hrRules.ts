// HR rules as data (pure, no database): the numbers that payroll, end of service and leave pay use. Saudi Arabia's are fixed here (SAUDI_RULES, exactly
// what src/books/payroll.ts always did); a company in Oman enters its own, because they depend on its contracts and on the law as it stands, and nothing
// is preset. Money is in minor units, rates in basis points (1/100 of a percent), days in whole days.
import type { Minor } from '../money.js';

/** How the employee's and the employer's social contributions are worked out. 'gosi' is the Saudi system (src/books/payroll.ts); 'none' deducts nothing. */
export type InsuranceRules =
  | { kind: 'gosi' }
  | { kind: 'none' }
  | { kind: 'rates'; label: string; baseOn: 'basic' | 'basic_housing' | 'wage'; cap: Minor | null;
      national: { employeeBp: number; employerBp: number }; expatriate: { employeeBp: number; employerBp: number } };

export interface HrRules {
  /** A day's pay is the monthly wage over this many days (Saudi Arabia 30): unpaid days, absence, sick days and leave pay. */
  dayDivisor: number;
  /** Overtime for an hour = wage / hoursPerMonth + premium % of (basic or the whole wage) / hoursPerMonth. Saudi: 240 hours, 50% of basic. */
  overtime: { hoursPerMonth: number; premiumBp: number; premiumOn: 'basic' | 'wage' };
  /** Sick leave in the past 12 months: [last day of the band, % of the day that is unpaid]. A day past the last band is fully unpaid. */
  sickTiers: [number, number][];
  /** End of service: who gets it, what it is worked on, days of pay a year for the first years and after, and the share paid on resignation as [from year, num, den]. */
  eos: { applies: 'none' | 'all' | 'expatriates'; basisOn: 'basic' | 'wage'; firstYears: number; firstDaysPerYear: number; laterDaysPerYear: number; resignation: [number, number, number][] };
  insurance: InsuranceRules;
  /** The days of annual leave a year the company gives when a person's own contract does not say (null = none). */
  annualLeaveDays: number | null;
}

/** Saudi Arabia: what payroll.ts did before the rules were data. Every number here is pinned by the Saudi tests. */
export const SAUDI_RULES: HrRules = {
  dayDivisor: 30,
  overtime: { hoursPerMonth: 240, premiumBp: 5000, premiumOn: 'basic' },
  sickTiers: [[30, 0], [90, 25], [120, 100]],
  eos: { applies: 'all', basisOn: 'wage', firstYears: 5, firstDaysPerYear: 15, laterDaysPerYear: 30, resignation: [[0, 0, 1], [2, 1, 3], [5, 2, 3], [10, 1, 1]] },
  insurance: { kind: 'gosi' },
  annualLeaveDays: null,
};

export class RulesProblem extends Error {
  constructor(message: string, readonly key: string, readonly field: string) { super(message); }
}
const problem = (field: string, key: string, message: string): never => { throw new RulesProblem(message, key, field); };
const int = (v: unknown, field: string, min: number, max: number): number => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) return problem(field, 'err.hrRulesRange', `${field} must be a whole number from ${min} to ${max}.`);
  return n;
};
const oneOf = <T extends string>(v: unknown, field: string, allowed: readonly T[]): T =>
  (allowed as readonly string[]).includes(v as string) ? (v as T) : problem(field, 'err.hrRulesChoice', `Choose a value for ${field}.`);
/** A percentage typed as "9.5" (at most 2 decimals) to basis points (950). */
const pctToBp = (v: unknown, field: string, max = 50): number => {
  const s = String(v ?? '').trim();
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s) || Number(s) > max) return problem(field, 'err.hrRulesPct', `${field} must be a percentage from 0 to ${max} with at most 2 decimals.`);
  const [w, f = ''] = s.split('.');
  return Number(w) * 100 + Number(f.padEnd(2, '0'));
};

/** Checks what the Administrator typed and turns it into rules. Every field is required: nothing is assumed for the company. */
export function parseHrRules(input: unknown): HrRules {
  if (!input || typeof input !== 'object') return problem('rules', 'err.hrRulesRequired', 'Enter the HR rules.');
  const x = input as Record<string, unknown>;
  const o = (x.overtime ?? {}) as Record<string, unknown>, e = (x.eos ?? {}) as Record<string, unknown>, i = (x.insurance ?? {}) as Record<string, unknown>;
  const overtime = { hoursPerMonth: int(o.hoursPerMonth, 'overtime.hoursPerMonth', 100, 300), premiumBp: pctToBp(o.premiumPct, 'overtime.premiumPct', 200), premiumOn: oneOf(o.premiumOn, 'overtime.premiumOn', ['basic', 'wage']) };
  const tiersIn = Array.isArray(x.sickTiers) ? x.sickTiers : problem('sickTiers', 'err.hrRulesRequired', 'Enter the sick leave bands (none if every sick day is unpaid).');
  let last = 0;
  const sickTiers = (tiersIn as unknown[]).map((t, k): [number, number] => {
    const r = (t ?? {}) as Record<string, unknown>;
    const upTo = int(r.upToDay, `sickTiers.${k}.upToDay`, 1, 365), unpaid = int(r.unpaidPct, `sickTiers.${k}.unpaidPct`, 0, 100);
    if (upTo <= last) problem(`sickTiers.${k}.upToDay`, 'err.hrRulesOrder', 'Each sick leave band must end after the one before it.');
    last = upTo;
    return [upTo, unpaid];
  });
  const applies = oneOf(e.applies, 'eos.applies', ['none', 'all', 'expatriates'] as const);
  const resIn = Array.isArray(e.resignation) ? e.resignation : [];
  let prev = -1;
  const resignation = (resIn as unknown[]).map((t, k): [number, number, number] => {
    const r = (t ?? {}) as Record<string, unknown>;
    const from = int(r.fromYears, `eos.resignation.${k}.fromYears`, 0, 60), num = int(r.num, `eos.resignation.${k}.num`, 0, 12), den = int(r.den, `eos.resignation.${k}.den`, 1, 12);
    if (num > den) problem(`eos.resignation.${k}.num`, 'err.hrRulesRange', 'The share on resignation cannot be more than the whole.');
    if (from <= prev) problem(`eos.resignation.${k}.fromYears`, 'err.hrRulesOrder', 'Each resignation band must start after the one before it.');
    prev = from;
    return [from, num, den];
  });
  if (applies !== 'none' && (!resignation.length || resignation[0]![0] !== 0)) problem('eos.resignation', 'err.hrRulesResignation', 'Give the share paid on resignation, starting from year 0 (0 if nothing is paid early on).');
  const eos = { applies, basisOn: oneOf(e.basisOn, 'eos.basisOn', ['basic', 'wage'] as const), firstYears: int(e.firstYears, 'eos.firstYears', 0, 60),
    firstDaysPerYear: int(e.firstDaysPerYear, 'eos.firstDaysPerYear', 0, 60), laterDaysPerYear: int(e.laterDaysPerYear, 'eos.laterDaysPerYear', 0, 60), resignation };
  const kind = oneOf(i.kind, 'insurance.kind', ['none', 'rates'] as const);
  let insurance: InsuranceRules = { kind: 'none' };
  if (kind === 'rates') {
    const n = (i.national ?? {}) as Record<string, unknown>, ex = (i.expatriate ?? {}) as Record<string, unknown>;
    const label = typeof i.label === 'string' && i.label.trim() && i.label.trim().length <= 40 ? i.label.trim() : problem('insurance.label', 'err.hrRulesLabel', 'Name the scheme (up to 40 characters).');
    const capText = String(i.cap ?? '').replace(/,/g, '').trim();
    let cap: Minor | null = null;
    if (capText) {
      if (!/^\d{1,9}(\.\d{1,2})?$/.test(capText)) problem('insurance.cap', 'err.hrRulesCap', 'The ceiling is an amount with at most 2 decimals, or leave it empty.');
      const [w, f = ''] = capText.split('.');
      cap = BigInt(w!) * 100n + BigInt(f.padEnd(2, '0'));
    }
    insurance = { kind: 'rates', label, baseOn: oneOf(i.baseOn, 'insurance.baseOn', ['basic', 'basic_housing', 'wage'] as const), cap,
      national: { employeeBp: pctToBp(n.employeePct, 'insurance.national.employeePct'), employerBp: pctToBp(n.employerPct, 'insurance.national.employerPct') },
      expatriate: { employeeBp: pctToBp(ex.employeePct, 'insurance.expatriate.employeePct'), employerBp: pctToBp(ex.employerPct, 'insurance.expatriate.employerPct') } };
  }
  const leave = String(x.annualLeaveDays ?? '').trim();
  return { dayDivisor: int(x.dayDivisor, 'dayDivisor', 20, 31), overtime, sickTiers, eos, insurance, annualLeaveDays: leave === '' ? null : int(leave, 'annualLeaveDays', 1, 90) };
}

/** The rules as the Administrator's form shows them (percentages as text, the cap as an amount). */
export function hrRulesToForm(r: HrRules) {
  const pct = (bp: number) => (bp / 100).toFixed(2).replace(/\.?0+$/, '');
  const ins = r.insurance;
  return {
    dayDivisor: r.dayDivisor,
    overtime: { hoursPerMonth: r.overtime.hoursPerMonth, premiumPct: pct(r.overtime.premiumBp), premiumOn: r.overtime.premiumOn },
    sickTiers: r.sickTiers.map(([upToDay, unpaidPct]) => ({ upToDay, unpaidPct })),
    eos: { ...r.eos, resignation: r.eos.resignation.map(([fromYears, num, den]) => ({ fromYears, num, den })) },
    insurance: ins.kind === 'rates'
      ? { kind: 'rates', label: ins.label, baseOn: ins.baseOn, cap: ins.cap == null ? '' : `${ins.cap / 100n}.${String(ins.cap % 100n).padStart(2, '0')}`,
          national: { employeePct: pct(ins.national.employeeBp), employerPct: pct(ins.national.employerBp) }, expatriate: { employeePct: pct(ins.expatriate.employeeBp), employerPct: pct(ins.expatriate.employerBp) } }
      : { kind: ins.kind },
    annualLeaveDays: r.annualLeaveDays,
  };
}
