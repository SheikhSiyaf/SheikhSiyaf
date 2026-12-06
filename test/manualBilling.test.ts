// Customer invoicing is manual (0113): the owner makes each invoice with its lines and a discount; a voided invoice's period can be invoiced
// again; nothing is made by a job unless automatic invoicing is switched on; a suspended customer cannot be given a subscription.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as B from '../src/books/billingService.js';

let f: Fixture;
let planId: string;
const lines = [{ name: 'Software licence', quantity: '1', unitPrice: '6000' }, { name: 'Training day', quantity: '2', unitPrice: '500.50' }];
const make = (over: Partial<B.ManualInvoiceInput> = {}) => as(f.platformOwner, (db) => B.createInvoice(db, f.firmId, { periodStart: '2026-03-01', periodEnd: '2027-02-28', lines, ...over }));
const inv = (id: string) => as(f.platformOwner, (db) => B.invoice(db, id));

beforeAll(async () => {
  f = await seed();
  planId = (await owner.query(`SELECT id FROM plans WHERE annual AND active LIMIT 1`)).rows[0].id;
});

describe('A manual customer invoice', () => {
  it('works out the lines, the discount (percentage then amount) and the VAT on what is left', async () => {
    const { id } = await make({ discountPct: '10', discountAmount: '100' });
    const x = await inv(id);
    // 6000 + 2 x 500.50 = 7001.00; 10% = 700.10; plus 100.00 = 800.10 off; VAT 15% on 6200.90 = 930.14 (rounded)
    expect(x).toMatchObject({ subtotal: '7001.00', discount: '800.10', status: 'open' });
    expect(Number(x.total)).toBeCloseTo(6200.9 + 930.14, 2);
    expect(x.lines.map((l: { name: string }) => l.name)).toEqual(['Software licence', 'Training day']);
    expect(x.number).toMatch(/^NB-\d{4}-\d{4}$/);
  });
  it('is refused for a discount larger than the invoice, bad numbers, no lines, and anybody but the owner', async () => {
    await expect(make({ periodStart: '2027-03-01', periodEnd: '2028-02-29', discountAmount: '99999' })).rejects.toThrow(/discount/i);
    await expect(make({ periodStart: '2027-03-01', periodEnd: '2028-02-29', discountPct: '101' })).rejects.toThrow();
    await expect(make({ periodStart: '2027-03-01', periodEnd: '2028-02-29', lines: [{ name: '', quantity: '1', unitPrice: '5' }] })).rejects.toThrow();
    await expect(make({ periodStart: '2027-03-01', periodEnd: '2028-02-29', lines: [{ name: 'x', quantity: '0', unitPrice: '5' }] })).rejects.toThrow();
    await expect(make({ periodStart: '2027-03-01', periodEnd: '2028-02-29', lines: [] })).rejects.toThrow();
    await expect(as(f.admin, (db) => B.createInvoice(db, f.firmId, { periodStart: '2027-03-01', periodEnd: '2028-02-29', lines }))).rejects.toThrow(/platform owner/);
  });
  it('a second invoice for the same period is refused until the first is voided, and then it can be made again', async () => {
    await expect(make()).rejects.toThrow(/already exists/i);
    const open = (await as(f.platformOwner, (db) => B.invoices(db, f.firmId))).find((x) => x.periodStart === '2026-03-01')!;
    await as(f.platformOwner, (db) => B.voidInvoice(db, open.id, 'Wrong amount'));
    const { id } = await make({ discountPct: '0' });
    expect((await inv(id)).status).toBe('open');
  });
  it('an invoice is never changed once made', async () => {
    const { id } = await make({ periodStart: '2028-03-01', periodEnd: '2029-02-28' });
    await expect(owner.query(`UPDATE billing_invoices SET total = 1 WHERE id = $1`, [id])).rejects.toThrow(/not changed/);
  });
});

describe('Automatic invoicing is off by default', () => {
  it('the shipped default is manual', async () => {
    const d = (await owner.query(`SELECT column_default FROM information_schema.columns WHERE table_name = 'billing_settings' AND column_name = 'auto_invoicing'`)).rows[0].column_default;
    expect(d).toBe('false');
  });
  it('with it off, the billing run makes no invoice (but still cancels at the end of a period)', async () => {
    const c = await owner.connect();
    try {
      await c.query('BEGIN');
      await c.query('UPDATE billing_settings SET auto_invoicing = false');
      const id = (await c.query(`INSERT INTO subscriptions (firm_id, plan_id, cycle, status, started_on, next_bill_on) VALUES ($1, $2, 'yearly', 'active', '2026-01-01', '2026-01-01') RETURNING id`, [f.firmId, planId]));
      const made = await B.run(c, '2026-02-01');
      expect(made.filter((x) => x.firmId === f.firmId)).toHaveLength(0);
      void id;
    } finally { await c.query('ROLLBACK'); c.release(); }
  });
});

describe('A suspended customer', () => {
  it('cannot be given a subscription', async () => {
    await owner.query(`UPDATE firms SET status = 'suspended' WHERE id = $1`, [f.firmId]);
    try { await expect(as(f.platformOwner, (db) => B.saveSubscription(db, f.firmId, { planId, cycle: 'yearly', startOn: '2026-01-01' }))).rejects.toThrow(/suspended/i); }
    finally { await owner.query(`UPDATE firms SET status = 'active' WHERE id = $1`, [f.firmId]); }
  });
});

describe('A confirmed purchase still gets its first invoice', () => {
  it('billing_run(day, firm) makes the invoice for that one customer even when routine invoicing is by hand', async () => {
    const c = await owner.connect();
    try {
      await c.query('BEGIN');
      await c.query(`UPDATE billing_settings SET auto_invoicing = false`);
      const plan = (await c.query(`SELECT id FROM plans WHERE active ORDER BY created_at LIMIT 1`)).rows[0].id;
      const mk = async (name: string) => {
        const id = (await c.query(`INSERT INTO firms (name, kind) VALUES ($1, 'company') RETURNING id`, [name])).rows[0].id as string;
        await c.query(`INSERT INTO subscriptions (firm_id, plan_id, cycle, status, started_on, next_bill_on) VALUES ($1, $2, 'yearly', 'active', current_date, current_date)`, [id, plan]);
        return id;
      };
      const a = await mk('Forced Co'), b = await mk('Other Co');
      await c.query(`SELECT * FROM billing_run(current_date, $1)`, [a]);
      expect(Number((await c.query(`SELECT count(*) AS n FROM billing_invoices WHERE firm_id = $1`, [a])).rows[0].n)).toBe(1);
      expect(Number((await c.query(`SELECT count(*) AS n FROM billing_invoices WHERE firm_id = $1`, [b])).rows[0].n)).toBe(0);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });
});
