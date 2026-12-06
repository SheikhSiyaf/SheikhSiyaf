// The owner dashboard and the system health section: aggregate figures only (never a customer's books), owner-only, and exact.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as D from '../src/books/ownerDashboard.js';

let f: Fixture;
beforeAll(async () => {
  f = await seed();
  const inv = (n: string, status: string, due: string, paid: string | null, total: string, cur = 'SAR') => owner.query(
    `INSERT INTO billing_invoices (firm_id, number, customer_name, plan_name, cycle, period_start, period_end, issued_on, due_on, currency, lines, subtotal, vat_rate, vat, total, status, paid_on)
     VALUES ($1, $2, 'X', 'P', 'yearly', ('2020-01-01'::date + (length($2) + ascii(right($2, 1)) * 40)), '2026-12-31', '1999-01-01', $3, $6, '[]', $5, 0, 0, $5, $4, $7)`, [f.firmId, n, due, status, total, cur, paid]);
  const today = new Date().toISOString().slice(0, 10);
  await inv('T-1', 'paid', today, today, '1000.10');
  await inv('T-2', 'paid', today, today, '0.20');
  await inv('T-3', 'open', '2000-01-01', null, '300.05');      // long overdue
  await inv('T-4', 'open', '2999-01-01', null, '50.00');       // not due yet
  await owner.query(`INSERT INTO support_threads (firm_id, opened_by, subject, status) VALUES ($1, $2, 'Help', 'open')`, [f.firmId, f.admin]);
});

describe('Who may look', () => {
  it('only the platform owner can read the overview or the health figures', async () => {
    for (const u of [f.staff, f.partner, f.admin]) {
      await expect(as(u, (db) => D.overview(db))).rejects.toThrow(/platform owner/i);
      await expect(as(u, (db) => D.healthFacts(db))).rejects.toThrow(/platform owner/i);
    }
    await expect(as(f.platformOwner, (db) => D.overview(db))).resolves.toBeDefined();
  });
});

describe('Owner dashboard', () => {
  it('counts customers, companies and users from the real rows', async () => {
    // Other test files add rows at the same time, so compare two reads taken back to back and try again if a row arrived between them.
    const n = async (sql: string) => Number((await owner.query(sql)).rows[0].n);
    const read = async () => {
      const o = await as(f.platformOwner, (db) => D.overview(db));
      return [[o.customers.active, await n(`SELECT count(*) AS n FROM firms WHERE status = 'active' AND removed_at IS NULL AND kind <> 'platform'`)],
        [o.customers.companies, await n(`SELECT count(*) AS n FROM companies WHERE status = 'active'`)],
        [o.customers.users, await n(`SELECT count(*) AS n FROM users WHERE status = 'active' AND kind <> 'owner'`)]];
    };
    let pairs = await read();
    for (let i = 0; i < 6 && pairs.some(([a, b]) => a !== b); i++) pairs = await read();
    for (const [shown, real] of pairs) expect(shown).toBe(real);
  });
  it('money is exact per currency: paid this month, paid this year, open and overdue', async () => {
    // Other test files add invoices to the same database, so check against an independent sum of every row, and that this file's rows are in it.
    const o = await as(f.platformOwner, (db) => D.overview(db));
    const sar = o.money.find((m) => m.currency === 'SAR')!;
    const sum = async (where: string) => (await owner.query(`SELECT coalesce(sum(total), 0)::numeric(18,2)::text AS s FROM billing_invoices WHERE currency = 'SAR' AND ${where}`)).rows[0].s as string;
    expect(sar.paidThisYear).toBe(await sum(`status = 'paid' AND paid_on >= date_trunc('year', current_date)::date`));
    expect(sar.open).toBe(await sum(`status = 'open'`));
    expect(sar.overdue).toBe(await sum(`status = 'open' AND due_on < current_date`));
    expect(Number(sar.paidThisMonth)).toBeGreaterThanOrEqual(1000.3);
    expect(Number(sar.overdue)).toBeGreaterThanOrEqual(300.05);
    expect(sar.overdueCount).toBeGreaterThanOrEqual(1);
  });
  it('support shows what is waiting', async () => {
    const o = await as(f.platformOwner, (db) => D.overview(db));
    expect(o.support.open).toBeGreaterThanOrEqual(1);
  });
  it('holds no customer names, books or emails', async () => {
    const o = JSON.stringify(await as(f.platformOwner, (db) => D.overview(db)));
    expect(o).not.toMatch(/@/);
    expect(o).not.toContain(f.a.id);
  });
});

describe('System health', () => {
  it('reports the database, migrations, the queues and the jobs without secrets', async () => {
    const h = await as(f.platformOwner, (db) => D.healthFacts(db));
    expect(h.database.ok).toBe(true);
    expect(h.database.migrations).toBeGreaterThan(100);
    expect(h.database.latestMigration).toMatch(/^\d{4}_/);
    expect(h.email).toMatchObject({ queued: expect.any(Number), failed: expect.any(Number) });
    expect(h.einvoicing).toMatchObject({ pending: expect.any(Number), rejected: expect.any(Number), certsExpiringSoon: expect.any(Number) });
    expect(JSON.stringify(h)).not.toMatch(/password|secret|token|postgres:\/\//i);
  });
  it('the checks list says plainly what is fine and what needs attention', async () => {
    await owner.query(`INSERT INTO email_outbox (firm_id, kind, to_email, subject, body_text, status, last_error) VALUES ($1, 'notice', 'x@example.com', 's', 'b', 'failed', 'boom')`, [f.firmId]);
    const checks = D.checksFrom(await as(f.platformOwner, (db) => D.healthFacts(db)), { jobs: [], flags: { zatcaProduction: false } });
    expect(checks.find((c) => c.key === 'database')!.level).toBe('ok');
    expect(checks.find((c) => c.key === 'email')!.level).toBe('warn');
  });
});

describe('Clients facing issues', () => {
  it('lists a customer with an overdue platform invoice, owner only', async () => {
    for (const u of [f.staff, f.partner, f.admin]) await expect(as(u, (db) => D.clientIssues(db))).rejects.toThrow(/platform owner/i);
    const rows = await as(f.platformOwner, (db) => D.clientIssues(db));
    const mine = rows.find((r) => r.id === f.firmId);
    expect(mine).toBeDefined();
    expect(mine!.overdueBilling).toBeGreaterThanOrEqual(1);
    expect(mine!.total).toBe(mine!.failedEmails + mine!.rejectedInvoices + mine!.certsExpiring + mine!.overdueBilling);
    expect(rows.every((r) => r.total > 0)).toBe(true);
  });
});

describe('Dashboard charts', () => {
  it('owner only; 12 months, 14 days, revenue before VAT by plan, and a row per customer', async () => {
    for (const u of [f.staff, f.partner, f.admin]) await expect(as(u, (db) => D.charts(db))).rejects.toThrow(/platform owner/i);
    const c = await as(f.platformOwner, (db) => D.charts(db));
    expect(c.months).toHaveLength(12);
    expect(c.customersByMonth).toHaveLength(12);
    expect(c.einvoiceDays).toHaveLength(14);
    const thisMonth = new Date().toISOString().slice(0, 7);
    const mine = c.revenueByMonth.filter((r) => r.month === thisMonth).reduce((s, r) => s + Number(r.amount), 0);
    const want = Number((await owner.query(`SELECT coalesce(sum(total - vat), 0) AS n FROM billing_invoices WHERE status = 'paid' AND to_char(paid_on, 'YYYY-MM') = $1`, [thisMonth])).rows[0].n);
    expect(mine).toBeCloseTo(want, 2);
    expect(c.customers.find((x) => x.id === f.firmId)).toBeDefined();
    expect(c.customersByMonth[11]!.customers).toBe(c.customers.length);
  });
});
