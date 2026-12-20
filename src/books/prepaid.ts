// Spreading a cost over months (db/migrations/0177). Pure rules, no database: the first month, the monthly shares, and how much is expensed
// at once when the bill is issued. The service (prepaidService.ts) and the posting (documents.ts postingFor) both use these.
import type { Minor } from '../money.js';

export const SPREAD_MIN_MONTHS = 2;
export const SPREAD_MAX_MONTHS = 60;

/** The first of the month for 'YYYY-MM' or 'YYYY-MM-DD'. */
export function spreadFromMonth(value: unknown): string {
  const m = /^(\d{4})-(0[1-9]|1[0-2])(?:-(0[1-9]|[12]\d|3[01]))?$/.exec(String(value ?? '').trim());
  if (!m) throw new Error('Choose the first month of the spread.');
  return `${m[1]}-${m[2]}-01`;
}

/** The first of the month `n` months after `first` (a first of the month). */
export function addMonths(first: string, n: number): string {
  const y = Number(first.slice(0, 4)), mo = Number(first.slice(5, 7)) - 1 + n;
  return `${y + Math.floor(mo / 12)}-${String((mo % 12 + 12) % 12 + 1).padStart(2, '0')}-01`;
}

/** The last day of the month that starts on `first`. */
export function monthEndOf(first: string): string {
  const next = addMonths(first, 1);
  const d = new Date(`${next}T00:00:00Z`); d.setUTCDate(0);
  return d.toISOString().slice(0, 10);
}

export interface SpreadShare { month: string; amount: Minor }

/**
 * The shares of a line's `net` over `months` months from `from`. The odd halalas go to the last months, one each, so the shares always add up to
 * the net exactly. `immediate` is what is expensed when the bill is issued: the share of its own month (`issueMonth`) and of every earlier month,
 * because those months are not released later (a closed month cannot take a posting, and a share for a month already gone belongs to the month
 * the bill is booked in).
 */
export function planSpread(net: Minor, months: number, from: string, issueMonth: string): { rows: SpreadShare[]; immediate: Minor } {
  const n = BigInt(months);
  const base = net / n, extra = Number(net % n);
  const rows = Array.from({ length: months }, (_, i) => ({ month: addMonths(from, i), amount: base + (i >= months - extra ? 1n : 0n) }));
  const immediate = rows.filter((r) => r.month <= issueMonth).reduce((s, r) => s + r.amount, 0n);
  return { rows, immediate };
}
