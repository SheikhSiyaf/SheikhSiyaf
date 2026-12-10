// Logistics: what a job costs the customer under a price list. Pure rules, no database: money is exact (whole halalas, rounded half up once per line).
//   base       = the unit price x the quantity the price list is based on (a trip is 1; a kilometre uses the distance; a ton uses the weight; a container,
//                pallet or day uses the quantity on the job)
//   waiting    = waiting hours x the waiting-hour rate
//   extra stops= number of extra stops x the extra-stop rate
//   surcharge  = the fuel surcharge percentage of the base only
import { divRoundHalfUp, fromMinor, toMinor } from '../money.js';

export const BASES = ['trip', 'km', 'ton', 'container', 'pallet', 'day'] as const;
export type Basis = (typeof BASES)[number];

export interface PriceList { basis: Basis; unitPrice: string; waitingHourRate: string; extraStopRate: string; fuelSurchargeRatePct: string }
export interface JobFacts { weightKg?: string | null; quantity?: string | null; distanceKm?: string | null; waitingHours?: string | null; extraStops?: number | null }
export interface Priced { base: string; waiting: string; extraStops: string; surcharge: string; total: string }
/** What the job still needs before a price can be worked out. */
export type Missing = { missing: 'weightKg' | 'quantity' | 'distanceKm' };

/** A non-negative decimal string as an integer scaled by 10^scale; digits beyond the scale are rounded half up. */
export function scaled(s: string | null | undefined, scale: number): bigint {
  const t = String(s ?? '').replace(/,/g, '').trim();
  if (!/^\d+(\.\d+)?$/.test(t)) return 0n;
  const [i, f = ''] = t.split('.');
  const keep = f.slice(0, scale).padEnd(scale, '0');
  let n = BigInt(i + keep);
  if (f.length > scale && f.charCodeAt(scale) >= 53) n += 1n;   // '5' or more in the next digit
  return n;
}
const has = (s: string | null | undefined) => scaled(s, 3) > 0n;

export function jobAmount(rate: PriceList, job: JobFacts): Priced | Missing {
  const unit = toMinor(rate.unitPrice);
  let num: bigint, den: bigint;
  switch (rate.basis) {
    case 'trip': num = 1n; den = 1n; break;
    case 'km': if (!has(job.distanceKm)) return { missing: 'distanceKm' }; num = scaled(job.distanceKm, 1); den = 10n; break;
    case 'ton': if (!has(job.weightKg)) return { missing: 'weightKg' }; num = scaled(job.weightKg, 2); den = 100_000n; break;   // tons = kg / 1000
    default: if (!has(job.quantity)) return { missing: 'quantity' }; num = scaled(job.quantity, 3); den = 1000n;
  }
  const base = divRoundHalfUp(unit * num, den);
  const waiting = divRoundHalfUp(toMinor(rate.waitingHourRate) * scaled(job.waitingHours, 2), 100n);
  const stops = BigInt(Math.max(0, Math.trunc(job.extraStops ?? 0)));
  const extra = toMinor(rate.extraStopRate) * stops;
  const surcharge = divRoundHalfUp(base * scaled(rate.fuelSurchargeRatePct, 2), 10_000n);
  return { base: fromMinor(base), waiting: fromMinor(waiting), extraStops: fromMinor(extra), surcharge: fromMinor(surcharge), total: fromMinor(base + waiting + extra + surcharge) };
}
export const isMissing = (r: Priced | Missing): r is Missing => 'missing' in r;
