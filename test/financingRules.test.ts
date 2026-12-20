// The schedule of a lease or a financed purchase (src/books/financing.ts): pure rules, no database. Money is exact (bigint halalas); the rate is a
// whole number of millionths of a percent. The instalment (or the amount financed) is found by exact simulation, never by floating-point maths.
import { describe, it, expect } from 'vitest';
import { addMonthsClamped, buildSchedule, checkRows, FinancingError, periodCount, parseRatePct } from '../src/books/financing.js';
import { toMinor, fromMinor } from '../src/money.js';

const M = toMinor;
const sum = (xs: bigint[]) => xs.reduce((s, x) => s + x, 0n);

describe('Reading the inputs', () => {
  it('reads a yearly rate with up to 6 decimals as millionths of a percent', () => {
    expect(parseRatePct('6.5')).toBe(6_500_000n);
    expect(parseRatePct('0')).toBe(0n);
    expect(parseRatePct('4.123456')).toBe(4_123_456n);
    expect(parseRatePct(' 12 ')).toBe(12_000_000n);
  });
  it('refuses a rate that is negative, above 100, or not a number', () => {
    for (const bad of ['-1', '100.01', 'abc', '', '1.1234567', '5%']) expect(() => parseRatePct(bad)).toThrow(FinancingError);
  });
  it('counts the instalments and refuses a term that does not divide by the period', () => {
    expect(periodCount(60, 'monthly')).toBe(60);
    expect(periodCount(60, 'quarterly')).toBe(20);
    expect(periodCount(60, 'annual')).toBe(5);
    expect(() => periodCount(10, 'quarterly')).toThrow(FinancingError);
    expect(() => periodCount(0, 'monthly')).toThrow(FinancingError);
    expect(() => periodCount(601, 'monthly')).toThrow(FinancingError);
  });
  it('adds months and keeps the day, clamping to the end of a short month', () => {
    expect(addMonthsClamped('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonthsClamped('2026-01-31', 2)).toBe('2026-03-31');
    expect(addMonthsClamped('2028-01-31', 1)).toBe('2028-02-29');
    expect(addMonthsClamped('2026-11-15', 3)).toBe('2027-02-15');
    expect(addMonthsClamped('2026-12-01', 12)).toBe('2027-12-01');
  });
});

describe('Building the schedule from the amount financed', () => {
  it('splits every instalment into interest and principal, and the principal adds up to the amount financed exactly', () => {
    const s = buildSchedule({ amountFinanced: M('100000.00'), annualRatePct: '6', termMonths: 60, frequency: 'monthly', timing: 'arrears', startDate: '2026-01-01' });
    expect(s.rows).toHaveLength(60);
    expect(s.financed).toBe(M('100000.00'));
    expect(sum(s.rows.map((r) => r.principal))).toBe(M('100000.00'));
    expect(s.rows.every((r) => r.payment === r.interest + r.principal)).toBe(true);
    expect(s.rows[59]!.balance).toBe(0n);
    expect(s.rows.every((r) => r.balance >= 0n)).toBe(true);
  });
  it('the first month\'s interest is the balance times the yearly rate over twelve', () => {
    const s = buildSchedule({ amountFinanced: M('100000.00'), annualRatePct: '6', termMonths: 60, frequency: 'monthly', timing: 'arrears', startDate: '2026-01-01' });
    expect(s.rows[0]!.interest).toBe(M('500.00'));                                  // 100,000 x 6% / 12
    expect(s.rows[0]!.dueDate).toBe('2026-02-01');                                  // paid in arrears: a month after the start
    expect(fromMinor(s.rows[0]!.payment)).toBe('1933.28');                          // the standard instalment for 100,000 at 6% over 60 months
  });
  it('interest falls and principal rises as the balance reduces', () => {
    const s = buildSchedule({ amountFinanced: M('50000.00'), annualRatePct: '8', termMonths: 36, frequency: 'monthly', timing: 'arrears', startDate: '2026-03-15' });
    for (let i = 1; i < s.rows.length; i++) {
      expect(s.rows[i]!.interest <= s.rows[i - 1]!.interest).toBe(true);
      expect(s.rows[i]!.principal >= s.rows[i - 1]!.principal - 1n).toBe(true);
    }
  });
  it('the last instalment clears the balance and differs from the others by only a few halalas', () => {
    const s = buildSchedule({ amountFinanced: M('73456.78'), annualRatePct: '5.25', termMonths: 48, frequency: 'monthly', timing: 'arrears', startDate: '2026-01-01' });
    const first = s.rows[0]!.payment, last = s.rows[47]!.payment;
    expect(s.rows[47]!.balance).toBe(0n);
    expect(first - last <= 50n && last - first <= 50n).toBe(true);
    expect(sum(s.rows.map((r) => r.principal))).toBe(M('73456.78'));
  });
  it('works quarterly and yearly, and with a rate of nothing', () => {
    const q = buildSchedule({ amountFinanced: M('120000.00'), annualRatePct: '6', termMonths: 60, frequency: 'quarterly', timing: 'arrears', startDate: '2026-01-01' });
    expect(q.rows).toHaveLength(20);
    expect(q.rows[0]!.interest).toBe(M('1800.00'));                                 // 120,000 x 6% / 4
    expect(q.rows[0]!.dueDate).toBe('2026-04-01');
    const z = buildSchedule({ amountFinanced: M('1000.00'), annualRatePct: '0', termMonths: 3, frequency: 'monthly', timing: 'arrears', startDate: '2026-01-01' });
    expect(z.rows.map((r) => r.interest)).toEqual([0n, 0n, 0n]);
    expect(sum(z.rows.map((r) => r.principal))).toBe(M('1000.00'));
    expect(z.rows.map((r) => r.payment)).toEqual([M('333.33'), M('333.33'), M('333.34')]);   // the nearer halala each time; the last carries the odd one
  });
  it('paying in advance: the first instalment falls on the start date and carries no interest', () => {
    const s = buildSchedule({ amountFinanced: M('60000.00'), annualRatePct: '6', termMonths: 12, frequency: 'monthly', timing: 'advance', startDate: '2026-01-01' });
    expect(s.rows[0]!.dueDate).toBe('2026-01-01');
    expect(s.rows[0]!.interest).toBe(0n);
    expect(s.rows[0]!.principal).toBe(s.rows[0]!.payment);
    expect(s.rows[11]!.balance).toBe(0n);
    expect(sum(s.rows.map((r) => r.principal))).toBe(M('60000.00'));
  });
});

describe('Building the schedule from the instalment', () => {
  it('finds the amount financed that these instalments repay, and returns to the same instalment', () => {
    const a = buildSchedule({ amountFinanced: M('100000.00'), annualRatePct: '6', termMonths: 60, frequency: 'monthly', timing: 'arrears', startDate: '2026-01-01' });
    const b = buildSchedule({ payment: a.rows[0]!.payment, annualRatePct: '6', termMonths: 60, frequency: 'monthly', timing: 'arrears', startDate: '2026-01-01' });
    const diff = b.financed - M('100000.00');
    expect(diff <= 60n && diff >= -60n).toBe(true);                                // within a halala per instalment: the rounding of the first schedule
    expect(b.rows[59]!.balance).toBe(0n);
    expect(sum(b.rows.map((r) => r.principal))).toBe(b.financed);
  });
  it('a rate of nothing: the amount financed is the sum of the instalments', () => {
    const s = buildSchedule({ payment: M('250.00'), annualRatePct: '0', termMonths: 12, frequency: 'monthly', timing: 'arrears', startDate: '2026-01-01' });
    expect(s.financed).toBe(M('3000.00'));
  });
  it('a higher rate means a smaller amount financed for the same instalment', () => {
    const lo = buildSchedule({ payment: M('1000.00'), annualRatePct: '3', termMonths: 60, frequency: 'monthly', timing: 'arrears', startDate: '2026-01-01' });
    const hi = buildSchedule({ payment: M('1000.00'), annualRatePct: '9', termMonths: 60, frequency: 'monthly', timing: 'arrears', startDate: '2026-01-01' });
    expect(hi.financed < lo.financed).toBe(true);
  });
  it('refuses when neither or both are given, or when the amount is not positive', () => {
    const base = { annualRatePct: '6', termMonths: 12, frequency: 'monthly' as const, timing: 'arrears' as const, startDate: '2026-01-01' };
    expect(() => buildSchedule({ ...base })).toThrow(FinancingError);
    expect(() => buildSchedule({ ...base, amountFinanced: M('1.00'), payment: M('1.00') })).toThrow(FinancingError);
    expect(() => buildSchedule({ ...base, amountFinanced: 0n })).toThrow(FinancingError);
    expect(() => buildSchedule({ ...base, payment: 0n })).toThrow(FinancingError);
  });
  it('holds up for large amounts and the longest term', () => {
    const s = buildSchedule({ amountFinanced: M('99999999.99'), annualRatePct: '12', termMonths: 600, frequency: 'monthly', timing: 'arrears', startDate: '2026-01-01' });
    expect(s.rows).toHaveLength(600);
    expect(s.rows[599]!.balance).toBe(0n);
    expect(sum(s.rows.map((r) => r.principal))).toBe(M('99999999.99'));
  });
});

describe('Checking a schedule that a person has edited', () => {
  const base = () => buildSchedule({ amountFinanced: M('12000.00'), annualRatePct: '6', termMonths: 12, frequency: 'monthly', timing: 'arrears', startDate: '2026-01-01' });
  const asInput = (rows: ReturnType<typeof base>['rows']) => rows.map((r) => ({ no: r.no, dueDate: r.dueDate, payment: r.payment, interest: r.interest }));

  it('accepts the schedule as built and recomputes principal and balance', () => {
    const s = base();
    const c = checkRows(s.financed, asInput(s.rows));
    expect(c.problem).toBeUndefined();
    expect(c.rows.map((r) => r.balance)).toEqual(s.rows.map((r) => r.balance));
  });
  it('accepts the bank\'s own figures when they clear the balance', () => {
    const s = base();
    const edited = asInput(s.rows);
    edited[0] = { ...edited[0]!, interest: edited[0]!.interest + 10n, payment: edited[0]!.payment };       // 0.10 more interest, 0.10 less principal
    edited[11] = { ...edited[11]!, payment: edited[11]!.payment + 10n };                                     // paid back at the end
    const c = checkRows(s.financed, edited);
    expect(c.problem).toBeUndefined();
    expect(c.rows[0]!.principal).toBe(s.rows[0]!.principal - 10n);
  });
  it('refuses a schedule whose principal does not add up to the amount financed', () => {
    const s = base();
    const edited = asInput(s.rows); edited[5] = { ...edited[5]!, payment: edited[5]!.payment + M('1.00') };
    expect(checkRows(s.financed, edited).problem?.code).toBe('notCleared');
  });
  it('refuses a balance that goes below nothing before the end', () => {
    const s = base();
    const edited = asInput(s.rows); edited[0] = { ...edited[0]!, payment: M('13000.00') };
    expect(checkRows(s.financed, edited).problem?.code).toBe('overpaid');
  });
  it('refuses interest above the instalment, a payment of nothing, dates out of order and a negative figure', () => {
    const s = base();
    let e = asInput(s.rows); e[2] = { ...e[2]!, interest: e[2]!.payment + 1n };
    expect(checkRows(s.financed, e).problem?.code).toBe('interestTooHigh');
    e = asInput(s.rows); e[2] = { ...e[2]!, payment: 0n };
    expect(checkRows(s.financed, e).problem?.code).toBe('payment');
    e = asInput(s.rows); e[3] = { ...e[3]!, dueDate: '2026-01-01' };
    expect(checkRows(s.financed, e).problem?.code).toBe('dates');
    e = asInput(s.rows); e[3] = { ...e[3]!, interest: -1n };
    expect(checkRows(s.financed, e).problem?.code).toBe('interest');
    expect(checkRows(s.financed, []).problem?.code).toBe('empty');
  });
});
