// The yearly maintenance fee by number of users: the same rule as the database function maintenance_user_tier (db/migrations/0195).
// The fee itself covers the first users; each band of users above adds its own amount, and past the last band each further block of users adds the block price.
// Amounts are in halalas (bigint), as everywhere else; they are before VAT.
import { fromMinor, toMinor } from '../money.js';

export interface UserTier { upTo: number; extra: string }
export interface MaintenanceRule { tiers: UserTier[]; blockSize: number; blockPrice: string }

/** The prices set on the Nusuh Books plan: SAR 1,500 covers 1 to 3 users, then 300, 600 and 1,000 a year, then 1,000 for each further 10 users. */
export const DEFAULT_MAINTENANCE: MaintenanceRule = {
  tiers: [{ upTo: 3, extra: '0.00' }, { upTo: 6, extra: '300.00' }, { upTo: 10, extra: '600.00' }, { upTo: 20, extra: '1000.00' }],
  blockSize: 10, blockPrice: '1000.00',
};

export interface UserBand { extra: string; from: number; to: number }

/** The extra yearly amount for `users` people and the band they fall in. */
export function userBand(users: number, rule: MaintenanceRule = DEFAULT_MAINTENANCE): UserBand {
  const n = Math.max(0, Math.trunc(users));
  const tiers = [...rule.tiers].sort((a, b) => a.upTo - b.upTo);
  if (tiers.length === 0) return { extra: '0.00', from: 1, to: n };
  let prev = 0;
  for (const t of tiers) { if (n <= t.upTo) return { extra: fromMinor(toMinor(t.extra)), from: prev + 1, to: t.upTo }; prev = t.upTo; }
  const last = tiers[tiers.length - 1]!;
  if (rule.blockSize <= 0) return { extra: fromMinor(toMinor(last.extra)), from: last.upTo + 1, to: n };
  const blocks = Math.ceil((n - last.upTo) / rule.blockSize);
  return { extra: fromMinor(toMinor(last.extra) + BigInt(blocks) * toMinor(rule.blockPrice)), from: last.upTo + (blocks - 1) * rule.blockSize + 1, to: last.upTo + blocks * rule.blockSize };
}

/** The whole yearly maintenance for `users` people: the base fee plus the extra for their band. */
export function yearlyMaintenance(baseFee: string, users: number, rule: MaintenanceRule = DEFAULT_MAINTENANCE): { base: string; extra: string; total: string; band: UserBand } {
  const band = userBand(users, rule);
  return { base: fromMinor(toMinor(baseFee)), extra: band.extra, total: fromMinor(toMinor(baseFee) + toMinor(band.extra)), band };
}
