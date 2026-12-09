// Contract leave and air-ticket terms (Saudi Arabia, Labour Law art. 109): the contract says how often a vacation is due, how many days it is,
// and what the ticket is worth. The law is the floor: a contract can give more than 21 days a year (30 after 5 years), never less.
// Pure rules, no database. Money is bigint minor units; leave is whole hundredths of a day.
import { divRoundHalfUp, type Minor } from '../money.js';
import * as P from './payroll.js';

export interface LeaveTerms {
  leaveCycleMonths: number | null;     // a vacation is due every this many months (12, 18, 24 ...)
  leaveCycleDays: number | null;       // and it lasts this many days (21, 30, 45 ...)
  ticketCycleMonths: number | null;    // an air ticket is due every this many months (normally the same as the vacation)
  ticketAmount: Minor;                 // what one ticket is worth in the contract (0 = none)
}
export const LEGAL_DAYS_A_YEAR = 21;
export const MAX_CYCLE_MONTHS = 60;

/** The least a vacation may be for a cycle of this many months: 21 days a year, as many whole days as the cycle has earned. */
export const legalMinDays = (months: number): number => Math.ceil((LEGAL_DAYS_A_YEAR * months) / 12);

/** Why these contract terms are not allowed, or null. Both are given together, whole numbers, and never below the law. */
export function leaveTermsProblem(months: number | null, days: number | null): 'both' | 'range' | 'law' | null {
  if (months == null && days == null) return null;
  if (months == null || days == null) return 'both';
  if (!Number.isInteger(months) || !Number.isInteger(days) || months < 6 || months > MAX_CYCLE_MONTHS || days < 1 || days > 120) return 'range';
  return days < legalMinDays(months) ? 'law' : null;
}

/** Days the contract earns in a month, exactly: days a cycle / months a cycle. Leave earned from the join date through the end of asOf, in hundredths. */
export function contractLeaveEarnedHundredths(joinDate: string, asOf: string, months: number, days: number): number {
  if (asOf < joinDate) return 0;
  const { num, den } = P.yearsFraction(P.serviceBetween(joinDate, P.nextDay(asOf)));
  // years x 12 / months = cycles; cycles x days = days earned
  return Number(divRoundHalfUp(num * 12n * BigInt(days) * 100n, den * BigInt(months)));
}

/** Leave earned from the join date: what the contract earns, or what the law earns if that is more (the contract can never fall below the law). */
export function earnedWithTerms(joinDate: string, asOf: string, perYear: number | null, t: Pick<LeaveTerms, 'leaveCycleMonths' | 'leaveCycleDays'>): number {
  const law = P.leaveEarnedHundredths('SA', joinDate, asOf, perYear);
  if (t.leaveCycleMonths == null || t.leaveCycleDays == null) return law;
  return Math.max(law, contractLeaveEarnedHundredths(joinDate, asOf, t.leaveCycleMonths, t.leaveCycleDays));
}

/** The day the next vacation is due: a cycle after the last return (the day after the last vacation ended), or after the join date when there has been none. */
export function nextVacationDue(joinDate: string, lastVacationEnd: string | null, months: number): string {
  const anchor = lastVacationEnd && lastVacationEnd >= joinDate ? P.nextDay(lastVacationEnd) : joinDate;
  return P.monthsAfter(anchor, months);
}

/** What the ticket provision should be at the end of asOf: the ticket's value times the part of the cycle that has passed, never more than one ticket. */
export function ticketTarget(amount: Minor, cycleMonths: number, cycleStart: string, asOf: string): Minor {
  if (amount <= 0n || asOf < cycleStart) return 0n;
  const { num, den } = P.yearsFraction(P.serviceBetween(cycleStart, P.nextDay(asOf)));
  if (num * 12n >= den * BigInt(cycleMonths)) return amount;                 // a whole cycle has passed: one full ticket
  return divRoundHalfUp(amount * num * 12n, den * BigInt(cycleMonths));
}

/** What the leave provision should be for someone with this balance of days: the balance times a day's pay (1/30 of the full wage). Nothing for a negative balance. */
export const leaveTarget = (balanceHundredths: number, wage: Minor): Minor => (balanceHundredths <= 0 ? 0n : divRoundHalfUp(wage * BigInt(balanceHundredths), 3000n));
