// Saudization (Nitaqat) counting. Pure whole-number maths: the share is kept in hundredths of a percent (basis points, 10000 = 100%),
// so there is no rounding drift and a count of people is always a whole number. The required share is typed by the company
// (from its own Qiwa / Nitaqat certificate); nothing here knows the Ministry's tables.
export interface SaudizationResult {
  saudi: number; total: number;
  currentBp: number;                 // Saudi share now, rounded to 0.01%
  requiredBp: number;
  requiredSaudis: number;            // Saudis needed at today's headcount (rounded up to a whole person)
  difference: number;                // Saudis extra (+) or short (-) against that
  meets: boolean;
  saudisToAdd: number | null;        // new Saudi hires needed to reach the share, keeping everyone else (null = cannot be reached by hiring alone)
  nonSaudisCanAdd: number | null;    // non-Saudis that could still be added and stay at the share (null = no limit)
}

const ceilDiv = (a: bigint, b: bigint) => (a >= 0n ? (a + b - 1n) / b : -((-a) / b));

/** '33', '33.5' or '33.50' -> 3300 / 3350 / 3350; anything else (more decimals, negative, over 100) -> null. */
export function percentToBp(v: unknown): number | null {
  const s = String(v ?? '').trim();
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) return null;
  const [w, f = ''] = s.split('.');
  const bp = Number(w) * 100 + Number(f.padEnd(2, '0'));
  return bp <= 10000 ? bp : null;
}
export const bpToPercent = (bp: number) => `${Math.floor(bp / 100)}.${String(bp % 100).padStart(2, '0')}`;

export function saudization(saudi: number, total: number, requiredBp: number): SaudizationResult {
  const S = BigInt(saudi), T = BigInt(total), R = BigInt(requiredBp);
  const currentBp = total === 0 ? 0 : Number((S * 20000n + T) / (2n * T));   // half up
  const requiredSaudis = Number(ceilDiv(R * T, 10000n));
  const meets = S * 10000n >= R * T;
  const saudisToAdd = meets ? 0 : R >= 10000n ? null : Number(ceilDiv(R * T - 10000n * S, 10000n - R));
  const nonSaudisCanAdd = !meets ? 0 : R === 0n ? null : Number((10000n * S - R * T) / R);
  return { saudi, total, currentBp, requiredBp, requiredSaudis, difference: saudi - requiredSaudis, meets, saudisToAdd, nonSaudisCanAdd };
}
