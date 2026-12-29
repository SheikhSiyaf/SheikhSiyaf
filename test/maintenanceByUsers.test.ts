// The yearly maintenance by number of users: SAR 1,500 covers 1 to 3 users; 4 to 6 add 300; 7 to 10 add 600; 11 to 20 add 1,000; then 1,000 more for each further 10 users.
// The pure rule (src/books/maintenanceRules.ts) and the database function that bills it must agree for every number of users, and the yearly invoice shows the step.
import { describe, it, expect, beforeAll } from 'vitest';
import { app as appPool, as, owner, seed, type Fixture } from './helpers.js';
import * as B from '../src/books/billingService.js';
import { DEFAULT_MAINTENANCE, userBand, yearlyMaintenance } from '../src/books/maintenanceRules.js';

describe('The rule', () => {
  it('follows the price list, the first 3 users included', () => {
    const want: [number, string][] = [[0, '0.00'], [1, '0.00'], [3, '0.00'], [4, '300.00'], [6, '300.00'], [7, '600.00'], [10, '600.00'], [11, '1000.00'], [20, '1000.00'],
      [21, '2000.00'], [30, '2000.00'], [31, '3000.00'], [40, '3000.00'], [41, '4000.00'], [100, '9000.00']];
    for (const [users, extra] of want) expect(userBand(users).extra, `${users} users`).toBe(extra);
  });
  it('names the band the users fall in', () => {
    expect(userBand(5)).toEqual({ extra: '300.00', from: 4, to: 6 });
    expect(userBand(10)).toEqual({ extra: '600.00', from: 7, to: 10 });
    expect(userBand(20)).toEqual({ extra: '1000.00', from: 11, to: 20 });
    expect(userBand(23)).toEqual({ extra: '2000.00', from: 21, to: 30 });
    expect(userBand(31)).toEqual({ extra: '3000.00', from: 31, to: 40 });
  });
  it('adds the extra to the base fee', () => {
    expect(yearlyMaintenance('1500.00', 3)).toMatchObject({ base: '1500.00', extra: '0.00', total: '1500.00' });
    expect(yearlyMaintenance('1500.00', 5)).toMatchObject({ extra: '300.00', total: '1800.00' });
    expect(yearlyMaintenance('1500.00', 8).total).toBe('2100.00');
    expect(yearlyMaintenance('1500.00', 15).total).toBe('2500.00');
    expect(yearlyMaintenance('1500.00', 25).total).toBe('3500.00');
  });
  it('a plan without steps adds nothing', () => { expect(userBand(50, { tiers: [], blockSize: 10, blockPrice: '1000.00' }).extra).toBe('0.00'); });
});

describe('The database bills the same', () => {
  it('agrees with the rule for every number of users from 0 to 200', async () => {
    const t = JSON.stringify(DEFAULT_MAINTENANCE.tiers.map((x) => ({ upTo: x.upTo, extra: Number(x.extra) })));
    for (let n = 0; n <= 200; n++) {
      const r = (await owner.query(`SELECT maintenance_user_tier($1, $2::jsonb, 10, 1000) AS b`, [n, t])).rows[0].b as { extra: number; from: number; to: number };
      const js = userBand(n);
      expect([Number(r.extra).toFixed(2), r.from, r.to], `${n} users`).toEqual([js.extra, js.from, js.to]);
    }
  });
});

describe('The yearly invoice', () => {
  let f: Fixture;
  let planId: string;
  const quote = async () => as(f.platformOwner, (db) => B.quote(db, f.firmId, '2027-01-01'));
  const addUsers = async (n: number) => {
    for (let i = 0; i < n; i++) await owner.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', $2, $3, 'x')`, [f.firmId, `Extra ${i}`, `extra.${Date.now()}.${i}.${Math.random().toString(36).slice(2)}@example.com`]);
  };
  const countNow = async () => (await owner.query(`SELECT count(*)::int AS n FROM users WHERE firm_id = $1 AND status = 'active' AND kind IN ('firm_staff', 'client')`, [f.firmId])).rows[0].n as number;
  beforeAll(async () => {
    f = await seed();
    planId = (await owner.query(`SELECT id FROM plans WHERE code = 'nusuh'`)).rows[0].id;
    await as(f.platformOwner, (db) => B.saveSubscription(db, f.firmId, { planId, cycle: 'yearly', startOn: '2027-01-01' }));
  });
  it('the Nusuh Books plan carries the price list', async () => {
    const p = (await owner.query(`SELECT user_tiers, extra_users_block AS b, extra_users_block_price::text AS bp FROM plans WHERE code = 'nusuh'`)).rows[0];
    expect(p.user_tiers).toEqual([{ upTo: 3, extra: 0 }, { upTo: 6, extra: 300 }, { upTo: 10, extra: 600 }, { upTo: 20, extra: 1000 }]);
    expect([p.b, p.bp]).toEqual([10, '1000.00']);
  });
  it('a customer inside the first 3 users pays the fee alone; each step up adds its own line, before VAT', async () => {
    // the shared fixture has people already: put the count where we want it by marking the extra ones inactive, then adding users
    await owner.query(`UPDATE users SET status = 'suspended' WHERE firm_id = $1 AND kind IN ('firm_staff', 'client') AND id <> (SELECT id FROM users WHERE firm_id = $1 AND kind IN ('firm_staff','client') ORDER BY created_at LIMIT 1) AND id NOT IN (SELECT id FROM users WHERE firm_id = $1 AND kind IN ('firm_staff','client') ORDER BY created_at LIMIT 3)`, [f.firmId]);
    expect(await countNow()).toBe(3);
    let q = await quote();
    expect(q.lines.some((l: { key: string }) => l.key === 'maintenanceUsers')).toBe(false);
    const keys = (q.lines as { key: string }[]).map((l) => l.key); expect(keys).toContain('membership');
    await addUsers(1);   // 4 users
    q = await quote();
    expect(q.lines.find((l: { key: string }) => l.key === 'maintenanceUsers')).toMatchObject({ quantity: 4, amount: 300, from: 4, to: 6 });
    expect(Number(q.subtotal)).toBe(q.lines.reduce((t: number, l: { amount: number }) => t + Number(l.amount), 0));
    await addUsers(3);   // 7 users
    q = await quote(); expect(q.lines.find((l: { key: string }) => l.key === 'maintenanceUsers')).toMatchObject({ quantity: 7, amount: 600, from: 7, to: 10 });
    await addUsers(4);   // 11 users
    q = await quote(); expect(q.lines.find((l: { key: string }) => l.key === 'maintenanceUsers')).toMatchObject({ quantity: 11, amount: 1000, from: 11, to: 20 });
    await addUsers(10);  // 21 users
    q = await quote(); expect(q.lines.find((l: { key: string }) => l.key === 'maintenanceUsers')).toMatchObject({ quantity: 21, amount: 2000, from: 21, to: 30 });
    // the VAT is on the whole subtotal, the extra line included
    expect(Number(q.vat)).toBeCloseTo(Number(q.subtotal) * 0.15, 2);
  });
  it('a plan that is not annual is unchanged: no maintenance line', async () => {
    const legacy = (await owner.query(`SELECT count(*)::int AS n FROM plans WHERE NOT annual AND user_tiers <> '[]'::jsonb`)).rows[0].n;
    expect(legacy).toBe(0);
  });
});
