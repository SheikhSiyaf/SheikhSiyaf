// Petty cash (imprest funds): the rules that need no database, shared by the service and its tests.
// All amounts are held in minor units (halalas, baisa) so nothing here can round.
import { toMinor, fromMinor } from '../money.js';

/** What a replenishment pays in: the amount spent since the fund was last topped up, which brings the balance back to the float. Never negative. */
export function replenishAmount(floatMinor: bigint, balanceMinor: bigint): bigint {
  return balanceMinor >= floatMinor ? 0n : floatMinor - balanceMinor;
}

/** The difference of a cash count: the cash counted minus the balance in the books. Negative = short, positive = over. */
export const countDifference = (countedMinor: bigint, bookMinor: bigint): bigint => countedMinor - bookMinor;

export interface Denomination { value: string; count: number }

/** The cash counted by note and coin. Each line is a face value and a number of pieces; the total is exact. Throws a message the person can act on. */
export function denominationsTotal(rows: unknown): { total: bigint; rows: Denomination[] } {
  if (!Array.isArray(rows)) throw new Error('Count the cash by note and coin, or enter the total.');
  if (rows.length > 40) throw new Error('Too many lines in the cash count.');
  let total = 0n;
  const out: Denomination[] = [];
  for (const r of rows) {
    const rec = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
    const count = typeof rec.count === 'number' ? rec.count : Number(rec.count);
    if (!Number.isInteger(count) || count < 0 || count > 1_000_000) throw new Error('Each count is a whole number of notes or coins.');
    let value: bigint;
    try { value = toMinor(String(rec.value ?? '').replace(/,/g, '')); } catch { throw new Error('Each note or coin needs its face value.'); }
    if (value <= 0n) throw new Error('Each note or coin needs its face value.');
    if (count === 0) continue;
    total += value * BigInt(count);
    out.push({ value: fromMinor(value), count });
  }
  return { total, rows: out };
}

export interface VoucherFacts {
  /** The gross amount of the voucher. */
  amount: bigint;
  /** The fund's balance in the books right now. */
  balance: bigint;
  voucherLimit: bigint;
  /** The amount above which a receipt is required; null = never. */
  receiptAbove: bigint | null;
  hasReceipt: boolean;
  fundClosed: boolean;
  isCustodian: boolean;
  /** The company Administrator, or someone whose title may approve. */
  isApprover: boolean;
}

/** Why a voucher cannot be issued from the fund, or null when it can. The key is the message the app shows (the same in English and Arabic). */
export function voucherProblem(f: VoucherFacts): { key: string; message: string } | null {
  if (f.fundClosed) return { key: 'err.pettyClosed', message: 'This petty cash fund is closed.' };
  if (!f.isCustodian && !f.isApprover) return { key: 'err.pettyNotCustodian', message: 'Only the custodian of this fund, or an administrator, can spend from it.' };
  if (f.amount > f.voucherLimit && !f.isApprover) return { key: 'err.pettyOverLimit', message: 'This voucher is above the limit for one voucher. An administrator or approver issues it.' };
  if (f.amount > f.balance) return { key: 'err.pettyNotEnough', message: 'There is not enough cash in the fund for this voucher. Replenish the fund first.' };
  if (f.receiptAbove !== null && f.amount > f.receiptAbove && !f.hasReceipt) return { key: 'err.pettyReceipt', message: 'Attach the receipt before issuing this voucher.' };
  return null;
}
