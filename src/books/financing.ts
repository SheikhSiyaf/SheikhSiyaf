// Leases and financed purchases (db/migrations/0178): the schedule rules, with no database. Money is exact (bigint halalas, src/money.ts); the yearly
// rate is a whole number of millionths of a percent. The instalment (or the amount financed) is found by simulating the schedule and searching for
// the figure that clears it to the halala, never by floating-point maths. The last instalment clears whatever is left.
import type { Minor } from '../money.js';

export type Frequency = 'monthly' | 'quarterly' | 'semiannual' | 'annual';
export type Timing = 'arrears' | 'advance';
export const FREQUENCIES: Frequency[] = ['monthly', 'quarterly', 'semiannual', 'annual'];
export const FREQ_MONTHS: Record<Frequency, number> = { monthly: 1, quarterly: 3, semiannual: 6, annual: 12 };
export const MAX_TERM_MONTHS = 600;

export class FinancingError extends Error {
  constructor(message: string, readonly key?: string) { super(message); }
}
const fail = (message: string, key?: string): never => { throw new FinancingError(message, key); };

export interface Instalment { no: number; dueDate: string; payment: Minor; interest: Minor; principal: Minor; balance: Minor }

/** A yearly rate such as '6.5' (a percent, up to 6 decimals, 0 to 100) as millionths of a percent. */
export function parseRatePct(value: unknown): bigint {
  const s = String(value ?? '').trim();
  const m = /^(\d{1,3})(?:\.(\d{1,6}))?$/.exec(s);
  if (!m) return fail('Enter the yearly rate as a percent, for example 6.5 (0 if there is no interest).', 'err.financingRate');
  const ppm = BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? '').padEnd(6, '0') || '0');
  if (ppm > 100_000_000n) return fail('The yearly rate cannot be more than 100%.', 'err.financingRate');
  return ppm;
}

/** How many instalments a term has: the months must be a whole number of periods. */
export function periodCount(termMonths: number, frequency: Frequency): number {
  const pm = FREQ_MONTHS[frequency];
  if (!pm) return fail('Choose how often the instalments are paid.', 'err.financingFrequency');
  if (!Number.isInteger(termMonths) || termMonths < 1 || termMonths > MAX_TERM_MONTHS) return fail(`Enter the term in whole months, from 1 to ${MAX_TERM_MONTHS}.`, 'err.financingTerm');
  if (termMonths % pm !== 0) return fail('The term must be a whole number of instalment periods (for example 60 months is 20 quarters).', 'err.financingTermPeriods');
  return termMonths / pm;
}

/** The date `n` months on, keeping the day and clamping to the end of a short month. */
export function addMonthsClamped(date: string, n: number): string {
  const y = Number(date.slice(0, 4)), mo = Number(date.slice(5, 7)) - 1, d = Number(date.slice(8, 10));
  const total = mo + n, ny = y + Math.floor(total / 12), nm = ((total % 12) + 12) % 12;
  const last = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  return `${ny}-${String(nm + 1).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

/** One period's interest on a balance, rounded half up to the halala. */
function interestOf(balance: Minor, ratePpm: bigint, periodMonths: number): Minor {
  if (balance <= 0n || ratePpm === 0n) return 0n;
  const num = balance * ratePpm * BigInt(periodMonths), den = 12n * 100_000_000n;
  return (2n * num + den) / (2n * den);
}

/** What is left after all the instalments, paying `p` each time (negative: overpaid). Increases with the amount, decreases with the instalment. */
function finalBalance(P: Minor, p: Minor, ratePpm: bigint, pm: number, n: number, timing: Timing): Minor {
  let bal = P;
  for (let k = 1; k <= n; k++) bal = bal + (timing === 'advance' && k === 1 ? 0n : interestOf(bal, ratePpm, pm)) - p;
  return bal;
}

export interface ScheduleInput {
  /** The amount the schedule repays (the instalment is worked out), or leave it out and give the instalment. */
  amountFinanced?: Minor | null;
  payment?: Minor | null;
  annualRatePct: string;
  termMonths: number;
  frequency: Frequency;
  timing: Timing;
  startDate: string;
}

export function buildSchedule(i: ScheduleInput): { financed: Minor; payment: Minor; rows: Instalment[] } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(i.startDate ?? ''))) fail('Enter the start date.', 'err.date');
  const ratePpm = parseRatePct(i.annualRatePct);
  const n = periodCount(i.termMonths, i.frequency), pm = FREQ_MONTHS[i.frequency];
  const timing: Timing = i.timing === 'advance' ? 'advance' : 'arrears';
  const hasFin = i.amountFinanced !== undefined && i.amountFinanced !== null, hasPay = i.payment !== undefined && i.payment !== null;
  if (hasFin === hasPay) fail('Give either the amount financed or the instalment, not both and not neither.', 'err.financingOne');
  let P: Minor, p: Minor;
  if (hasFin) {
    P = i.amountFinanced!;
    if (P <= 0n) fail('Enter the amount financed.', 'err.financingAmount');
    let hi = 2n * P, guard = 0;
    while (finalBalance(P, hi, ratePpm, pm, n, timing) > 0n) { hi *= 2n; if (++guard > 80) fail('That instalment cannot be worked out.', 'err.financingShape'); }
    let lo = 0n;                                                  // the smallest instalment that clears the amount: lo does not, hi does
    while (hi - lo > 1n) { const mid = (lo + hi) / 2n; if (finalBalance(P, mid, ratePpm, pm, n, timing) <= 0n) hi = mid; else lo = mid; }
    // The exact instalment lies between lo and hi. Take the nearer halala, as a bank does, and let the last instalment carry the odd halalas.
    const over = finalBalance(P, lo, ratePpm, pm, n, timing), under = -finalBalance(P, hi, ratePpm, pm, n, timing);
    p = lo > 0n && over < under ? lo : hi;
  } else {
    p = i.payment!;
    if (p <= 0n) fail('Enter the instalment.', 'err.financingPayment');
    let lo = 0n, hi = p * BigInt(n) + 1n;                          // the largest amount these instalments clear: lo does, hi does not
    while (hi - lo > 1n) { const mid = (lo + hi) / 2n; if (finalBalance(mid, p, ratePpm, pm, n, timing) <= 0n) lo = mid; else hi = mid; }
    P = lo;
    if (P <= 0n) fail('That instalment is too small for this term.', 'err.financingShape');
  }
  const rows: Instalment[] = [];
  let bal = P;
  for (let k = 1; k <= n; k++) {
    const interest = timing === 'advance' && k === 1 ? 0n : interestOf(bal, ratePpm, pm);
    const payment = k < n ? p : bal + interest;                    // the last instalment clears what is left
    const principal = payment - interest;
    if (payment <= 0n || principal < 0n || principal > bal) fail('That schedule does not work out: check the amount, the rate and the term.', 'err.financingShape');
    bal -= principal;
    rows.push({ no: k, dueDate: addMonthsClamped(i.startDate, (timing === 'advance' ? k - 1 : k) * pm), payment, interest, principal, balance: bal });
  }
  return { financed: P, payment: p, rows };
}

export interface RowInput { no: number; dueDate: string; payment: Minor; interest: Minor }
export type ProblemCode = 'empty' | 'payment' | 'interest' | 'interestTooHigh' | 'dates' | 'overpaid' | 'notCleared';
export const PROBLEM_TEXT: Record<ProblemCode, string> = {
  empty: 'The schedule has no instalments.',
  payment: 'Every instalment must be more than nothing.',
  interest: 'Interest cannot be negative.',
  interestTooHigh: 'The interest of an instalment cannot be more than the instalment.',
  dates: 'The due dates must be real dates, each later than the one before.',
  overpaid: 'The balance reaches nothing before the last instalment.',
  notCleared: 'The principal of all the instalments must add up to the amount financed, so that the balance after the last one is nothing.',
};

/**
 * Checks a schedule a person has edited (figures from the bank, for example): principal and the balance after each instalment are worked out
 * again from the instalment and its interest. It must clear the amount financed to the halala on the last instalment.
 */
export function checkRows(financed: Minor, rows: RowInput[]): { rows: Instalment[]; problem?: { code: ProblemCode; no?: number } } {
  const out: Instalment[] = [];
  let problem: { code: ProblemCode; no?: number } | undefined;
  const note = (code: ProblemCode, no?: number) => { problem ??= { code, no }; };
  if (!rows.length) return { rows: out, problem: { code: 'empty' } };
  let bal = financed, prev = '';
  rows.forEach((r, idx) => {
    if (r.payment <= 0n) note('payment', r.no);
    if (r.interest < 0n) note('interest', r.no);
    else if (r.interest > r.payment) note('interestTooHigh', r.no);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(r.dueDate ?? '')) || Number.isNaN(Date.parse(r.dueDate)) || r.dueDate <= prev) note('dates', r.no);
    prev = r.dueDate;
    const principal = r.payment - r.interest;
    bal -= principal;
    if (idx < rows.length - 1 && bal < 0n) note('overpaid', r.no);
    if (idx === rows.length - 1 && bal !== 0n) note('notCleared', r.no);
    out.push({ no: r.no, dueDate: r.dueDate, payment: r.payment, interest: r.interest, principal, balance: bal });
  });
  return problem ? { rows: out, problem } : { rows: out };
}

export function problemError(p: { code: ProblemCode; no?: number }): FinancingError {
  return new FinancingError(`${p.no ? `Instalment ${p.no}: ` : ''}${PROBLEM_TEXT[p.code]}`, `err.financing.${p.code}`);
}
