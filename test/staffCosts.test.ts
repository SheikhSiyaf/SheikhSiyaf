// Staff assets and costs (db/migrations/0118, src/books/staffCosts.ts, staffCostRules.ts): exact claim-back arithmetic, never-deleted records, company separation.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as C from '../src/books/staffCosts.js';
import { claimable, wholeMonths } from '../src/books/staffCostRules.js';

let f: Fixture;
let emp: string, other: string, notEmp: string;
const staff = <T>(fn: (db: Parameters<Parameters<typeof as>[1]>[0]) => Promise<T>) => as(f.staff, fn);
const mk = (c: typeof f.a, name: string, isEmployee = true) => as(c === f.b ? f.b.clientAccountant : f.staff, (db) => S.saveContact(db, c.id, { isEmployee, isCustomer: !isEmployee, name, employeeNo: isEmployee ? `S-${name}` : undefined, jobTitle: 'Staff' }));
beforeAll(async () => { f = await seed(); emp = await mk(f.a, 'Cost Person'); other = await mk(f.b, 'Cost Other'); notEmp = await mk(f.a, 'Not An Employee', false); });

describe('the claim-back arithmetic', () => {
  it('counts whole months and never goes below zero', () => {
    expect(wholeMonths('2026-01-15', '2026-03-14')).toBe(1);
    expect(wholeMonths('2026-01-15', '2026-03-15')).toBe(2);
    expect(wholeMonths('2026-01-31', '2026-02-28')).toBe(0);
    expect(wholeMonths('2026-05-01', '2026-01-01')).toBe(0);
  });
  it('falls in a straight line over the months, rounding to the halala, and is zero when not claimable or after the period', () => {
    expect(claimable(240000n, '2026-01-01', 24, '2026-01-01')).toBe(240000n);   // SAR 2,400.00, nothing served yet
    expect(claimable(240000n, '2026-01-01', 24, '2026-07-01')).toBe(180000n);   // 6 of 24 months served: 3/4 left
    expect(claimable(100000n, '2026-01-01', 3, '2026-02-01')).toBe(66667n);     // 2/3 of 1,000.00 = 666.666... rounds to 666.67
    expect(claimable(240000n, '2026-01-01', 24, '2028-01-01')).toBe(0n);
    expect(claimable(240000n, '2026-01-01', 0, '2026-01-01')).toBe(0n);
    expect(() => claimable(1n, '2026-01-01', -1, '2026-01-01')).toThrow();
  });
});

describe('the asset register', () => {
  it('hands an item out, shows it as held, takes it back, and refuses a return before the hand-out', async () => {
    const id = await staff((db) => C.saveAsset(db, f.a.id, { employeeId: emp, name: 'Laptop X1', category: 'laptop', serialNo: 'SN-1', value: '3,500.50', issuedOn: '2026-01-10' }));
    let l = await staff((db) => C.liability(db, f.a.id, emp, '2026-06-01'));
    expect(l.assetsHeld.map((a) => a.item)).toEqual(['Laptop X1']);
    expect(l.totals.assetsNotReturned).toBe('3500.50');
    await expect(staff((db) => C.returnAsset(db, f.a.id, { id, returnedOn: '2026-01-01' }))).rejects.toThrow(/before it was handed out/);
    await staff((db) => C.returnAsset(db, f.a.id, { id, returnedOn: '2026-05-01', note: 'Good condition' }));
    l = await staff((db) => C.liability(db, f.a.id, emp, '2026-06-01'));
    expect(l.assetsHeld).toEqual([]); expect(l.totals.assetsNotReturned).toBe('0.00');
    expect((await staff((db) => C.listAssets(db, f.a.id, emp)))[0]).toMatchObject({ returnedOn: '2026-05-01', note: 'Good condition' });
  });
  it('refuses a made-up kind, no name, a bad amount and someone who is not an employee or belongs to another company', async () => {
    const base = { employeeId: emp, name: 'Phone', category: 'phone', issuedOn: '2026-01-10' };
    await expect(staff((db) => C.saveAsset(db, f.a.id, { ...base, category: 'boat' }))).rejects.toThrow(/kind of item/);
    await expect(staff((db) => C.saveAsset(db, f.a.id, { ...base, name: ' ' }))).rejects.toThrow(/name/);
    await expect(staff((db) => C.saveAsset(db, f.a.id, { ...base, value: '1.234' }))).rejects.toThrow(/decimals/);
    await expect(staff((db) => C.saveAsset(db, f.a.id, { ...base, employeeId: notEmp }))).rejects.toThrow(/employee of this company/);
    await expect(staff((db) => C.saveAsset(db, f.a.id, { ...base, employeeId: other }))).rejects.toThrow(/employee of this company/);
  });
});

describe('staff costs', () => {
  it('records the Iqama fee and a ticket and works out what could be claimed on a leaving date, exact to the halala', async () => {
    await staff((db) => C.saveCost(db, f.a.id, { employeeId: emp, kind: 'iqama_fee', costDate: '2026-01-01', amount: '1000.00', description: 'Iqama 2026', recoverMonths: 3 }));
    await staff((db) => C.saveCost(db, f.a.id, { employeeId: emp, kind: 'ticket', costDate: '2026-01-01', amount: '2400.00', recoverMonths: 24 }));
    await staff((db) => C.saveCost(db, f.a.id, { employeeId: emp, kind: 'insurance', costDate: '2026-01-01', amount: '900.00', recoverMonths: 0 }));   // not claimable
    const l = await staff((db) => C.liability(db, f.a.id, emp, '2026-02-01'));
    const by = (k: string) => l.costs.find((c) => c.kind === k)!;
    expect(by('iqama_fee').claimable).toBe('666.67'); expect(by('ticket').claimable).toBe('2300.00'); expect(by('insurance').claimable).toBe('0.00');
    expect(l.totals).toMatchObject({ costs: '4300.00', claimableCosts: '2966.67', assetsNotReturned: '0.00', total: '2966.67' });
    expect((await staff((db) => C.liability(db, f.a.id, emp, '2027-01-01'))).totals.claimableCosts).toBe('1200.00');   // the Iqama share is gone, half the ticket is left
  });
  it('a cost is voided with a reason, never edited or deleted; a voided cost drops out of the totals', async () => {
    const id = await staff((db) => C.saveCost(db, f.a.id, { employeeId: emp, kind: 'visa', costDate: '2026-01-01', amount: '500.00', recoverMonths: 12 }));
    await expect(staff((db) => C.voidCost(db, f.a.id, { id }))).rejects.toThrow(/why/);
    const before = (await staff((db) => C.liability(db, f.a.id, emp, '2026-01-01'))).totals.costs;
    await staff((db) => C.voidCost(db, f.a.id, { id, reason: 'Entered twice' }));
    expect((await staff((db) => C.liability(db, f.a.id, emp, '2026-01-01'))).totals.costs).not.toBe(before);
    await expect(owner.query(`UPDATE hr_staff_costs SET amount = 1 WHERE id = $1`, [id])).rejects.toThrow(/never changed/);
    await expect(staff((db) => C.voidCost(db, f.a.id, { id, reason: 'again' }))).rejects.toThrow(/access/);
    await expect(as(f.staff, (db) => db.query('DELETE FROM hr_staff_costs WHERE id = $1', [id]))).rejects.toThrow();
    await expect(owner.query(`UPDATE hr_staff_costs SET amount = 7 WHERE employee_id = $1 AND voided_at IS NULL AND kind = 'ticket'`, [emp])).rejects.toThrow(/not edited/);
  });
  it('refuses a zero amount, a made-up kind and silly months', async () => {
    const base = { employeeId: emp, kind: 'visa', costDate: '2026-01-01', amount: '10.00' };
    await expect(staff((db) => C.saveCost(db, f.a.id, { ...base, amount: '0' }))).rejects.toThrow(/more than zero/);
    await expect(staff((db) => C.saveCost(db, f.a.id, { ...base, kind: 'gift' }))).rejects.toThrow(/kind of cost/);
    await expect(staff((db) => C.saveCost(db, f.a.id, { ...base, recoverMonths: 500 }))).rejects.toThrow(/0 to 120/);
  });
  it('the company overview adds up the people and the totals to the cent', async () => {
    const o = await staff((db) => C.overview(db, f.a.id, '2026-02-01'));
    const mine = o.rows.find((r) => r.employeeId === emp)!;
    expect(mine.total).toBe('2966.67');
    const sum = o.rows.reduce((s, r) => s + Math.round(Number(r.total) * 100), 0);
    expect(Math.round(Number(o.totals.total) * 100)).toBe(sum);
  });
});

describe('who sees and changes what, and the audit log', () => {
  it('another company sees none of it, cannot return or void it, and a read-only user cannot change it', async () => {
    expect((await as(f.b.clientAccountant, (db) => C.listCosts(db, f.a.id))).length).toBe(0);
    expect((await as(f.b.clientAccountant, (db) => C.listAssets(db, f.a.id))).length).toBe(0);
    const cost = (await staff((db) => C.listCosts(db, f.a.id, emp)))[0]!;
    await expect(as(f.b.clientAccountant, (db) => C.voidCost(db, f.b.id, { id: cost.id, reason: 'x' }))).rejects.toThrow(/access/);
    await expect(as(f.a.clientViewer, (db) => C.saveCost(db, f.a.id, { employeeId: emp, kind: 'visa', costDate: '2026-01-01', amount: '1.00' }))).rejects.toThrow();
    expect((await as(f.a.clientViewer, (db) => C.listCosts(db, f.a.id, emp))).length).toBeGreaterThan(0);
    for (const t of ['hr_assets', 'hr_staff_costs']) expect((await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE table_name = $1`, [t])).rows[0].n).toBeGreaterThan(0);
  });
});
