// Manpower rental rules (src/manpower/rules.ts): hours, Ramadan, overtime, bill lines, boundary splitting, proration, accruals, advances, reminders.
import { describe, it, expect } from 'vitest';
import { RULE_DEFAULTS as R, RULE_META, classify, billLines, billTotal, hourlyBill, hourlyPay, extraPay, unpaidDays, prorate, billingPeriod, splitByPeriods,
  eosAccrual, leaveAccrual, deductionCheck, maxAdvance, recoveryFor, advanceAllowed, expiryTier, isRamadan, weekStart, type DayRow, type Rules } from '../src/manpower/rules.js';

const h = (x: number) => Math.round(x * 100);
const day = (date: string, hours: number, type: DayRow['type'] = 'regular'): DayRow => ({ date, type, hours: h(hours) });
const run = (from: string, n: number, hours: number, skipWeekdays: number[] = []) => {
  const out: DayRow[] = []; const d0 = new Date(from + 'T00:00:00Z');
  for (let i = 0; i < n; i++) { const d = new Date(d0.getTime() + i * 86400000); if (!skipWeekdays.includes(d.getUTCDay())) out.push(day(d.toISOString().slice(0, 10), hours)); }
  return out;
};

describe('every default has its source, a review date and a status', () => {
  it('covers every setting', () => { for (const k of Object.keys(R)) expect(RULE_META.find((m) => m.key === k), k).toBeTruthy(); });
  it('names where each came from', () => { for (const m of RULE_META) { expect(m.source.length).toBeGreaterThan(10); expect(m.reviewed).toMatch(/^\d{4}-\d{2}-\d{2}$/); } });
});

describe('hours and overtime', () => {
  it('8 hours a day is regular; the 9th and 10th are overtime', () => {
    const c = classify([day('2026-11-02', 10)], R);
    expect(c.buckets.regular).toBe(h(8)); expect(c.buckets.overtime).toBe(h(2));
  });
  it('48 regular hours a week; the rest of a 6 x 9 week is overtime', () => {
    const rows = run('2026-11-02', 6, 9);            // Monday to Saturday
    const c = classify(rows, R);
    expect(c.buckets.regular).toBe(h(48)); expect(c.buckets.overtime).toBe(h(6));
  });
  it('Ramadan: 6 hours a day, 36 a week', () => {
    expect(isRamadan('2027-02-10', R)).toBe(true); expect(isRamadan('2027-04-01', R)).toBe(false);
    const c = classify(run('2027-02-08', 6, 7), R);   // Monday to Saturday, 7 h a day in Ramadan
    expect(c.buckets.regular).toBe(h(36)); expect(c.buckets.overtime).toBe(h(6));
  });
  it('the limits are settings: with 9-hour days nothing is overtime at 9', () => {
    const c = classify([day('2026-11-02', 9)], { ...R, dayHours: h(9), weekHours: h(54) });
    expect(c.buckets.overtime).toBe(0);
  });
  it('rest-day and holiday work are their own buckets; leave and absence are counted, not worked', () => {
    const c = classify([day('2026-11-06', 8, 'rest_day'), day('2026-11-07', 8, 'holiday'), day('2026-11-08', 8, 'sick'), day('2026-11-09', 8, 'unpaid_leave'), day('2026-11-10', 8, 'absent'), day('2026-11-11', 8, 'paid_leave')], R);
    expect(c.buckets).toMatchObject({ restDay: h(8), holiday: h(8), sick: h(8), unpaidLeave: h(8), absent: h(8), paidLeave: h(8), regular: 0 });
    expect(unpaidDays(c.buckets, R)).toBe(2);
  });
  it('a day above the legal maximum, or a week, is warned (a reason is required)', () => {
    expect(classify([day('2026-11-02', 17)], R).warnings).toHaveLength(1);
    expect(classify(run('2026-11-02', 7, 10), R).warnings.some((w) => w.message.includes('week'))).toBe(true);
    expect(classify([day('2026-11-02', 10)], R).warnings).toHaveLength(0);
  });
  it('weeks start on Monday', () => { expect(weekStart('2026-11-08')).toBe('2026-11-02'); expect(weekStart('2026-11-02')).toBe('2026-11-02'); });
});

describe('what the customer is billed', () => {
  const terms = { billRate: 5000n, per: 'hour' as const, otMult: 150, restDayMult: 200, holidayMult: 200, minGuaranteedHours: 0 };   // SAR 50.00 an hour
  it('regular at the bill rate, overtime at the overtime multiplier', () => {
    const lines = billLines({ ...classify([day('2026-11-02', 10)], R).buckets }, terms, R);
    expect(lines.map((l) => [l.key, l.hours, l.amount])).toEqual([['regular', h(8), 40000n], ['overtime', h(2), 15000n]]);
    expect(billTotal(lines)).toBe(55000n);
  });
  it('a day or month rate is turned into an hour rate', () => {
    expect(hourlyBill({ billRate: 40000n, per: 'day' }, R)).toBe(5000n);
    expect(hourlyBill({ billRate: 1200000n, per: 'month' }, R)).toBe(5000n);
  });
  it('minimum guaranteed hours are billed even if fewer were worked', () => {
    const lines = billLines(classify(run('2026-11-02', 3, 8), R).buckets, { ...terms, minGuaranteedHours: h(208) }, R);
    expect(lines.find((l) => l.key === 'minimum')!.hours).toBe(h(208 - 24));
    expect(billTotal(lines)).toBe(BigInt(208) * 5000n);
  });
  it('nothing extra when the minimum is met', () => { expect(billLines(classify(run('2026-11-02', 3, 8), R).buckets, { ...terms, minGuaranteedHours: h(24) }, R).some((l) => l.key === 'minimum')).toBe(false); });
});

describe('what the worker is paid for the hours', () => {
  it('overtime at 150% of the hourly wage; the hourly wage is monthly wage / 240', () => {
    const p = hourlyPay(300000n, 480000n, R);          // basic 3,000, wage 4,800
    expect(p.hourlyWage).toBe(2000n);                    // SAR 20.00
    const e = extraPay({ ...classify([day('2026-11-02', 10)], R).buckets }, p, R);
    expect(e.overtime).toBe(6000n);                      // 2 h x 20.00 x 1.5
  });
  it('proration: 30-day month or calendar days', () => {
    expect(prorate(300000n, 15, 31, 'thirty')).toBe(150000n);
    expect(prorate(310000n, 15, 31, 'calendar')).toBe(150000n);
    expect(prorate(300000n, 31, 31, 'thirty')).toBe(300000n);   // never above one month
  });
});

describe('customer period versus payroll month', () => {
  it('cut-off 25: the 26th of last month to the 25th', () => {
    expect(billingPeriod('2026-11-10', 25)).toEqual({ from: '2026-10-26', to: '2026-11-25' });
    expect(billingPeriod('2026-11-26', 25)).toEqual({ from: '2026-11-26', to: '2026-12-25' });
    expect(billingPeriod('2026-12-30', 25)).toEqual({ from: '2026-12-26', to: '2027-01-25' });
    expect(billingPeriod('2027-01-05', 25)).toEqual({ from: '2026-12-26', to: '2027-01-25' });
  });
  it('a calendar-month customer', () => { expect(billingPeriod('2026-02-14', 0)).toEqual({ from: '2026-02-01', to: '2026-02-28' }); });
  it('hours are split at the boundary by date, and every hour lands once', () => {
    const rows = run('2026-11-20', 15, 8);      // 20 Nov to 4 Dec
    const g = splitByPeriods(rows, 25);
    expect(g.map((x) => [x.payrollMonth, x.billFrom, x.rows.length])).toEqual([['2026-11', '2026-10-26', 6], ['2026-11', '2026-11-26', 5], ['2026-12', '2026-11-26', 4]]);
    expect(g.reduce((s, x) => s + x.rows.reduce((a, r) => a + r.hours, 0), 0)).toBe(rows.reduce((a, r) => a + r.hours, 0));
  });
});

describe('accruals', () => {
  const w = { country: 'SA' as const, joinDate: '2024-01-01', basic: 300000n, housing: 100000n, transport: 50000n, other: 0n };
  const year = (v: typeof w, y: number) => { let sum = 0n; for (let m = 1; m <= 12; m++) sum += eosAccrual(v, `${y}-${String(m).padStart(2, '0')}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`); return sum; };
  it('end of service: the 12 monthly accruals of a year add up to half a month of wage (wage 4,500 => 2,250.00)', () => { expect(year(w, 2025)).toBe(225000n); });
  it('after year 5 the year adds a full month (4,500.00)', () => { expect(year({ ...w, joinDate: '2020-01-01' }, 2026)).toBe(450000n); });
  it('a month accrues about a twenty-fourth of the wage in the first years', () => { const m = eosAccrual(w, '2026-11-30'); expect(m).toBeGreaterThan(18000n); expect(m).toBeLessThan(19500n); });
  it('nothing accrues before the join date', () => { expect(eosAccrual({ ...w, joinDate: '2026-12-01' }, '2026-11-30')).toBe(0n); });
  it('leave accrues in the month and is valued at the daily wage', () => {
    const l = leaveAccrual(w, '2026-11-30');
    expect(l.hundredths).toBeGreaterThan(0); expect(l.amount).toBeGreaterThan(0n);
  });
});

describe('deductions and advances', () => {
  it('warns above 50% of the wage (the limit is a setting)', () => {
    expect(deductionCheck(240000n, 480000n, 50)).toEqual({ pct: 50, warn: false });
    expect(deductionCheck(250000n, 480000n, 50).warn).toBe(true);
    expect(deductionCheck(250000n, 480000n, 60).warn).toBe(false);
  });
  it('an advance is limited to a % of the wage and blocked while one is open unless overridden with a reason', () => {
    expect(maxAdvance(480000n, 50)).toBe(240000n);
    expect(advanceAllowed({ amount: 250000n, wage: 480000n, openBalance: 0n, maxPct: 50 })).toEqual({ ok: false, why: 'above_max' });
    expect(advanceAllowed({ amount: 100000n, wage: 480000n, openBalance: 5000n, maxPct: 50 })).toEqual({ ok: false, why: 'open_advance' });
    expect(advanceAllowed({ amount: 100000n, wage: 480000n, openBalance: 5000n, maxPct: 50, overrideReason: 'Emergency' }).ok).toBe(true);
  });
  it('recovery: fixed instalment or % of net, never above the cap or the balance; the balance runs down to zero', () => {
    let bal = 100000n; const taken: bigint[] = [];
    while (bal > 0n) { const r = recoveryFor(bal, 400000n, { kind: 'fixed', value: 40000n }, 25); taken.push(r); bal -= r; }
    expect(taken).toEqual([40000n, 40000n, 20000n]);
    expect(recoveryFor(150000n, 400000n, { kind: 'fixed', value: 120000n }, 25)).toBe(100000n);   // cap 25% of 4,000 = 1,000.00
    expect(recoveryFor(1000000n, 400000n, { kind: 'percent', value: 10 }, 25)).toBe(40000n);
    expect(recoveryFor(0n, 400000n, { kind: 'fixed', value: 1n }, 25)).toBe(0n);
  });
});

describe('document reminders', () => {
  it('30, 15 and 7 days, then expired', () => {
    expect(expiryTier('2026-12-31', '2026-11-01', R.alertDays)).toBeNull();
    expect(expiryTier('2026-12-01', '2026-11-05', R.alertDays)).toBe(30);
    expect(expiryTier('2026-11-18', '2026-11-05', R.alertDays)).toBe(15);
    expect(expiryTier('2026-11-10', '2026-11-05', R.alertDays)).toBe(7);
    expect(expiryTier('2026-11-04', '2026-11-05', R.alertDays)).toBe('expired');
  });
});
void ({} as Rules);
