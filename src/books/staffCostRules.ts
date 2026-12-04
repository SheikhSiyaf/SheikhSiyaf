// What a company could claim back for what it paid to employ someone, if the person leaves early. Pure arithmetic on exact minor units:
// the amount falls in a straight line to nothing over `recoverMonths` whole months from the cost date. 0 months = not claimable.
// This is a record for HR to decide on; whether and how much a contract lets a company claim is a legal question this does not answer.
import { divRoundHalfUp } from '../money.js';

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** Whole months from one date to another (never below 0): 2026-01-15 to 2026-03-14 is 1. */
export function wholeMonths(from: string, to: string): number {
  const f = DATE.exec(from), t = DATE.exec(to);
  if (!f || !t) throw new Error('Dates must look like 2026-12-31.');
  const m = (Number(t[1]) - Number(f[1])) * 12 + (Number(t[2]) - Number(f[2])) - (Number(t[3]) < Number(f[3]) ? 1 : 0);
  return Math.max(0, m);
}

export function claimable(amount: bigint, costDate: string, recoverMonths: number, leavingDate: string): bigint {
  if (!Number.isInteger(recoverMonths) || recoverMonths < 0) throw new Error('Months must be a whole number.');
  if (recoverMonths === 0 || amount <= 0n) return 0n;
  const left = recoverMonths - wholeMonths(costDate, leavingDate);
  return left <= 0 ? 0n : divRoundHalfUp(amount * BigInt(left), BigInt(recoverMonths));
}
