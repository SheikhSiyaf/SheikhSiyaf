// Manpower rental, step M4 (db/migrations/0101, src/books/manpowerAdvances.ts): advance salary, separate from the employee loans.
// Request -> approval by someone else -> payment (Dr 1155 / Cr bank) -> recovery in the HRM payroll (Cr 1155) -> the final settlement takes the rest.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, addPeriod, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as H from '../src/books/hrmService.js';
import * as A from '../src/books/manpowerAdvances.js';

let f: Fixture;
let w1: string, w2: string, bank: string;
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF').toString('base64');
const err = async (fn: () => Promise<unknown>) => { try { await fn(); } catch (e) { return (e as Error).message; } return null; };
const bal = async (code: string) => (await owner.query(`SELECT coalesce(sum(l.debit - l.credit), 0)::numeric(18,2)::text AS v FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.company_id = $1 AND a.code = $2`, [f.a.id, code])).rows[0].v as string;
const worker = async (name: string, no: string) => {
  const id = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name, employeeNo: no, jobTitle: 'Electrician', defaultCostCentreId: f.a.headOffice }));
  await as(f.staff, (db) => H.saveProfile(db, id, { nationality: 'IN', joinDate: '2025-01-01', basic: '2000.00', housing: '500.00', transport: '200.00', idNumber: '2300000000' + no.slice(-1) }));
  return id;
};
const ask = (workerId: string, amount: string, extra: Partial<A.RequestInput> = {}) =>
  as(f.staff, (db) => A.request(db, f.a.id, { workerId, amount, planKind: 'fixed', planValue: '300.00', consentName: 'Worker Name', consentOn: '2026-09-18', ...extra }));
const row = async (id: string) => (await as(f.staff, (db) => A.list(db, f.a.id))).find((x) => x.id === id)!;
let adv1: string;

beforeAll(async () => {
  f = await seed();
  await owner.query(`UPDATE accounts SET is_bank = true WHERE id = $1`, [f.a.cash]);
  for (const [c, name, type, cc] of [['1150', 'Employee loans and advances', 'asset', false], ['2210', 'Salaries payable', 'liability', false], ['2220', 'Social insurance payable', 'liability', false],
    ['2230', 'End of service provision', 'liability', false], ['5200', 'Salaries', 'expense', true], ['5210', 'Social insurance', 'expense', false], ['5220', 'End of service benefits', 'expense', false]] as const) {
    if (!(await owner.query('SELECT 1 FROM accounts WHERE company_id = $1 AND code = $2', [f.a.id, c])).rows[0])
      await owner.query(`INSERT INTO accounts (company_id, code, name, type, cost_centre_required) VALUES ($1,$2,$3,$4,$5)`, [f.a.id, c, name, type, cc]);
  }
  if (!(await owner.query(`SELECT 1 FROM accounts WHERE company_id = $1 AND code = '1155'`, [f.a.id])).rows[0])
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1,'1155','Employee salary advances','asset')`, [f.a.id]);
  bank = f.a.cash;
  await addPeriod(f.a.id, '2026-01-01', '2026-12-31');
  w1 = await worker('Ravi Kumar', 'A-001'); w2 = await worker('Imran Khan', 'A-002');
});

describe('Requesting an advance', () => {
  it('needs the worker who signed, an amount within the limit and a recovery that makes sense', async () => {
    expect(await err(() => ask(w1, '1000.00', { consentName: '  ' }))).toMatch(/signed/);
    expect(await err(() => ask(w1, '2800.00'))).toMatch(/more than 100%/);
    expect(await err(() => ask(w1, '1000.00', { planValue: '1500.00' }))).toMatch(/cannot be more than the advance/);
    expect(await err(() => ask(w1, '1000.00', { planKind: 'percent', planValue: '120' }))).toMatch(/percentage/);
    expect(await err(() => ask('00000000-0000-4000-8000-000000000000', '10.00'))).toBeTruthy();
  });
  it('blocks a second advance while one is unpaid, unless a reason is given', async () => {
    adv1 = await ask(w1, '1000.00');
    expect(await err(() => ask(w1, '200.00', { planValue: '100.00' }))).toMatch(/still owes/);
    const again = await ask(w1, '200.00', { planValue: '100.00', overrideReason: 'Medical emergency' });
    expect((await row(again)).overrideReason).toBe('Medical emergency');
    await as(f.staff, (db) => A.cancel(db, again));
    expect((await row(again)).status).toBe('cancelled');
  });
});

describe('Approving and paying', () => {
  it('is never decided by the person who asked, and a rejection needs a reason', async () => {
    expect(await err(() => as(f.staff, (db) => A.approve(db, adv1)))).toMatch(/your own request/);
    expect(await err(() => as(f.partner, (db) => A.reject(db, adv1, ' ')))).toMatch(/why/);
  });
  it('is not paid before it is approved and the signed request is attached', async () => {
    expect(await err(() => as(f.partner, (db) => A.pay(db, adv1, { date: '2026-09-20' })))).toMatch(/Approve/);
    await as(f.partner, (db) => A.approve(db, adv1));
    expect(await err(() => as(f.partner, (db) => A.pay(db, adv1, { date: '2026-09-20' })))).toMatch(/signed request/);
    expect(await err(() => as(f.staff, (db) => A.attachFile(db, adv1, { fileName: 'x.txt', data: Buffer.from('hello').toString('base64') })))).toMatch(/PDF, PNG or JPEG/);
    await as(f.staff, (db) => A.attachFile(db, adv1, { fileName: 'signed request.pdf', data: PDF }));
    expect((await as(f.staff, (db) => A.getFile(db, adv1))).contentType).toBe('application/pdf');
  });
  it('posts Dr 1155 Employee salary advances and Cr the bank, once', async () => {
    const entry = await as(f.partner, (db) => A.pay(db, adv1, { date: '2026-09-20', bankAccountId: bank }));
    const lines = (await owner.query(`SELECT a.code, l.debit::text AS d, l.credit::text AS c FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = $1 ORDER BY a.code`, [entry])).rows;
    expect(lines.map((l) => [l.code, l.d, l.c]).filter((l) => l[0] === '1155')).toEqual([['1155', '1000.00', '0.00']]);
    expect(lines.reduce((s, l) => s + Number(l.c), 0)).toBe(1000);
    expect(await bal('1155')).toBe('1000.00');
    expect(await err(() => as(f.partner, (db) => A.pay(db, adv1, { date: '2026-09-20' })))).toMatch(/Approve/);
    const r = await row(adv1);
    expect([r.status, r.balance]).toEqual(['paid', '1000.00']);
  });
  it('cannot be changed once paid', async () => {
    expect(await err(async () => { await owner.query(`UPDATE manpower_advances SET amount = 5 WHERE id = $1`, [adv1]); })).toMatch(/does not change/);
    expect(await err(async () => { await owner.query(`UPDATE manpower_advances SET decided_by = requested_by WHERE id = $1`, [adv1]); })).toBeTruthy();
  });
});

describe('Recovery in the payroll', () => {
  let run: string, net0 = '';
  it('takes the fixed instalment as a deduction and shows the balance left on the payslip', async () => {
    run = await as(f.staff, (db) => H.prepareRun(db, f.a.id, '2026-10-31'));
    const r = await as(f.staff, (db) => H.getRun(db, run));
    const l = r.lines.find((x: { contactId: string }) => x.contactId === w1);
    expect(l.advance).toBe('300.00');
    expect(l.advanceBalance).toBe('700.00');
    expect((Number(l.net) + 300).toFixed(2)).toBe((Number(l.gross) - Number(l.absence ?? 0) - Number(l.sick ?? 0) - Number(l.insuranceEmployee ?? 0) - Number(l.loan ?? 0) - Number(l.otherDeductions ?? 0)).toFixed(2));
    net0 = l.net;
    // preparing again changes nothing
    await as(f.staff, (db) => H.prepareRun(db, f.a.id, '2026-10-31'));
    expect((await as(f.staff, (db) => H.getRun(db, run))).lines.find((x: { contactId: string }) => x.contactId === w1).advance).toBe('300.00');
    // nobody else is touched
    expect(r.lines.find((x: { contactId: string }) => x.contactId === w2).advance).toBe('0.00');
  });
  it('credits 1155 when posted, writes one recovery, and the posted payroll never changes', async () => {
    await as(f.staff, (db) => H.postRun(db, run));
    expect(await bal('1155')).toBe('700.00');
    const rec = (await owner.query(`SELECT amount::text AS a, run_id FROM manpower_advance_recoveries WHERE advance_id = $1`, [adv1])).rows;
    expect(rec.map((x) => x.a)).toEqual(['300.00']);
    expect((await row(adv1)).balance).toBe('700.00');
    expect(await err(async () => { await owner.query(`UPDATE payroll_lines SET advance = 1 WHERE run_id = $1`, [run]); })).toBeTruthy();
    void net0;
  });
  it('never takes more than the monthly cap of the net pay, and a percentage plan follows the net', async () => {
    const id = await ask(w2, '2000.00', { planKind: 'percent', planValue: '90' });
    await as(f.partner, (db) => A.approve(db, id));
    await as(f.staff, (db) => A.attachFile(db, id, { fileName: 's.pdf', data: PDF }));
    await as(f.partner, (db) => A.pay(db, id, { date: '2026-10-05', bankAccountId: bank }));
    const run2 = await as(f.staff, (db) => H.prepareRun(db, f.a.id, '2026-11-30'));
    const l = (await as(f.staff, (db) => H.getRun(db, run2))).lines.find((x: { contactId: string }) => x.contactId === w2);
    const netBefore = Number(l.net) + Number(l.advance);
    expect(Number(l.advance)).toBeCloseTo(netBefore * 0.25, 2);          // 90% of the net, held to the 25% cap
    expect(Number(l.advance)).toBeLessThanOrEqual(2000);
  });
});

describe('The final settlement', () => {
  it('takes what is still owed out of what the worker is due, warns above the limit, and clears the advance', async () => {
    const p = await as(f.staff, (db) => H.settlementPreview(db, w1, { leavingDate: '2026-11-15', reason: 'resignation' }));
    expect(p.advanceBalance).toBe('700.00');
    const due = Number(p.eosAmount) + Number(p.leavePay) - Number(p.loanRecovered);
    expect(Number(p.advanceRecovered)).toBe(Math.min(700, due));
    expect(Number(p.totalDue)).toBeCloseTo(due - Number(p.advanceRecovered), 2);
    await as(f.staff, (db) => H.settle(db, w1, { leavingDate: '2026-11-15', reason: 'resignation' }));
    if (Number(p.advanceRecovered) === 700) {
      expect(await bal('1155')).toBe('2000.00');      // only the second worker's advance is still open
      expect((await row(adv1)).status).toBe('cleared');
    }
    const s = (await owner.query(`SELECT advance_recovered::text AS a, total_due::text AS t FROM eos_settlements WHERE contact_id = $1`, [w1])).rows[0];
    expect(s.a).toBe(p.advanceRecovered);
  });
  it('never takes more than is due: what is left stays owed, with a warning when it passes the limit', async () => {
    const p = await as(f.staff, (db) => H.settlementPreview(db, w2, { leavingDate: '2026-11-15', reason: 'resignation' }));
    const due = Number(p.eosAmount) + Number(p.leavePay) - Number(p.loanRecovered);
    expect(Number(p.advanceBalance)).toBeGreaterThan(0);
    expect(Number(p.advanceRecovered)).toBeLessThanOrEqual(due + 0.001);
    expect(Number(p.totalDue)).toBeGreaterThanOrEqual(0);
    expect(Number(p.advanceLeft)).toBeCloseTo(Number(p.advanceBalance) - Number(p.advanceRecovered), 2);
    expect(p.advanceWarn).toBe(Number(p.advanceRecovered) > 0 && Number(p.advanceRecovered) / due * 100 > Number(p.advanceLimit));
  });
});
