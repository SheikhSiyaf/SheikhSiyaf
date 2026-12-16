// Storage billing by the square metre (Logistics step L5). Pure rules, shared by the server and the tests: which months of a contract are due, and what one month comes to.
// A month is billed in full, or by the days when the contract starts or ends part-way (amount x days / days in that month). Money is exact (cents as bigint, rounded half up once).
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const iso = (y: number, m: number, d: number) => `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
export const isDate = (s: unknown): s is string => typeof s === 'string' && DATE.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const dayNo = (s: string) => Math.round(Date.parse(`${s}T00:00:00Z`) / 86400000);

export interface Period { start: string; end: string; days: number; monthDays: number; full: boolean }

/** The months of a contract that can be billed as of a day: every month that has ended, and the last part-month once the contract has ended. */
export function duePeriods(startDate: string, endDate: string | null, asOf: string): Period[] {
  if (!isDate(startDate) || !isDate(asOf) || (endDate !== null && !isDate(endDate))) throw new Error('Not a date.');
  const out: Period[] = [];
  let [, y, m] = DATE.exec(startDate)!.map(Number) as [number, number, number, number];
  for (let guard = 0; guard < 600; guard++) {
    const monthDays = daysIn(y, m), mStart = iso(y, m, 1), mEnd = iso(y, m, monthDays);
    if (mStart > (endDate ?? asOf)) break;
    const start = startDate > mStart ? startDate : mStart;
    const end = endDate !== null && endDate < mEnd ? endDate : mEnd;
    const complete = end === mEnd || (endDate !== null && end === endDate);
    if (end <= asOf && complete) out.push({ start, end, days: dayNo(end) - dayNo(start) + 1, monthDays, full: start === mStart && end === mEnd });
    m += 1; if (m > 12) { m = 1; y += 1; }
  }
  return out;
}

const cents = (v: string): bigint => {
  const x = /^(\d+)(?:\.(\d{1,2}))?$/.exec(v.trim());
  if (!x) throw new Error(`Not an amount: ${v}`);
  return BigInt(x[1]!) * 100n + BigInt((x[2] ?? '').padEnd(2, '0') || '0');
};
const text = (c: bigint) => `${c / 100n}.${String(c % 100n).padStart(2, '0')}`;

/** sqm x monthly rate per sqm x days / days in the month, to the cent (half up). A whole month is exactly sqm x rate. */
export function periodAmount(sqm: string, ratePerSqm: string, days: number, monthDays: number): string {
  if (!Number.isInteger(days) || !Number.isInteger(monthDays) || days < 1 || days > monthDays) throw new Error('Not a number of days.');
  const num = cents(sqm) * cents(ratePerSqm) * BigInt(days);
  const den = 100n * BigInt(monthDays);
  return text((num * 2n + den) / (2n * den));
}
