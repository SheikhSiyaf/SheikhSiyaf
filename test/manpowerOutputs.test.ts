// Manpower rental, step M3 (db/migrations/0100, src/books/manpowerOutputs.ts): an approved timesheet makes the worker's payroll input and the customer's
// draft invoice lines, once; re-opening takes them back (a credit note or a payroll adjustment when they were already posted).
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, addPeriod, type Fixture } from './helpers.js';
import * as M from '../src/books/manpowerService.js';
import * as T from '../src/books/manpowerTimesheets.js';
import * as O from '../src/books/manpowerOutputs.js';
import * as S from '../src/books/documentsService.js';
import * as H from '../src/books/hrmService.js';
import * as P from '../src/books/payroll.js';
import { toMinor, fromMinor } from '../src/money.js';

let f: Fixture;
let cust1: string, cust2: string, k1: string, k2: string, k3: string, w1: string, w2: string, w3: string, w4: string, a1: string, a2: string, a3: string, a4: string;
const OCT = '2026-10', SEP = '2026-09';
const err = async (fn: () => Promise<unknown>) => { try { await fn(); } catch (e) { return (e as Error).message; } return null; };
const worker = async (name: string, no: string) => {
  const id = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name, employeeNo: no, jobTitle: 'Electrician', defaultCostCentreId: f.a.headOffice }));
  await as(f.staff, (db) => H.saveProfile(db, id, { nationality: 'IN', joinDate: '2025-01-01', basic: '2000.00', housing: '500.00', transport: '200.00', idNumber: '2300000000' + no.slice(-1) }));
  return id;
};
const sheetOf = async (month: string, name: string) => (await as(f.staff, (db) => T.list(db, f.a.id, month))).find((x) => x.worker === name)!;
/** The hours of the worked example: 4 days of 8, a 10-hour day (2 overtime), a rest-day Friday of 8, and 2 absent days. Regular 40, overtime 2, rest day 8, absent 2 days. */
async function enter(id: string, month: string) {
  const day = (d: string, type: string, hours: number) => as(f.staff, (db) => T.setDay(db, id, { date: `${month}-${d}`, type, hours }));
  const first = month === OCT ? 4 : 6;      // a Sunday in both months
  const d = (n: number) => String(first + n).padStart(2, '0');
  await day(d(0), 'regular', 8); await day(d(1), 'regular', 8); await day(d(2), 'regular', 10); await day(d(3), 'regular', 8); await day(d(4), 'regular', 8);
  await day(d(5), 'rest_day', 8); await day(d(7), 'absent', 8); await day(d(8), 'absent', 8);
}
const approveAll = async (id: string, reason = 'Customer confirmed') => {
  await as(f.staff, (db) => T.submit(db, id));
  return as(f.staff, (db) => T.approve(db, id, { reason }));
};
const docLines = async (docId: string) => (await owner.query(`SELECT description, quantity::text AS q, unit_price::text AS p, net_amount::text AS net FROM document_lines WHERE document_id = $1 ORDER BY line_no`, [docId])).rows;

beforeAll(async () => {
  f = await seed();
  for (const [c, name, type, cc] of [['1150', 'Employee loans and advances', 'asset', false], ['2210', 'Salaries payable', 'liability', false], ['2220', 'Social insurance payable', 'liability', false],
    ['2230', 'End of service provision', 'liability', false], ['5200', 'Salaries', 'expense', true], ['5210', 'Social insurance', 'expense', false], ['5220', 'End of service benefits', 'expense', false],
    ['1100', 'Accounts receivable', 'asset', false], ['2100', 'Output VAT', 'liability', false], ['1200', 'Input VAT', 'asset', false], ['2000', 'Accounts payable', 'liability', false]] as const) {
    if (!(await owner.query('SELECT 1 FROM accounts WHERE company_id = $1 AND code = $2', [f.a.id, c])).rows[0])
      await owner.query(`INSERT INTO accounts (company_id, code, name, type, cost_centre_required) VALUES ($1,$2,$3,$4,$5)`, [f.a.id, c, name, type, cc]);
  }
  await owner.query(`UPDATE companies SET modules = modules || ARRAY['Manpower'] WHERE id = $1`, [f.a.id]);
  cust1 = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Builders', paymentTermsDays: 30 }));
  cust2 = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Najd Facilities', paymentTermsDays: 45 }));
  w1 = await worker('Ravi Kumar', 'O-001'); w2 = await worker('Imran Khan', 'O-002'); w3 = await worker('Joseph Santos', 'O-003'); w4 = await worker('Hassan Ali', 'O-004');
  k1 = await as(f.staff, (db) => M.saveContract(db, f.a.id, f.staff, { number: 'MP-O1', customerId: cust1, startDate: '2026-01-01', status: 'active', cutOffDay: 0 }));
  k2 = await as(f.staff, (db) => M.saveContract(db, f.a.id, f.staff, { number: 'MP-O2', customerId: cust1, startDate: '2026-01-01', status: 'active', cutOffDay: 0 }));   // the same customer, a second contract
  k3 = await as(f.staff, (db) => M.saveContract(db, f.a.id, f.staff, { number: 'MP-O3', customerId: cust2, startDate: '2026-01-01', status: 'active', cutOffDay: 25 }));  // a 25th cut-off
  const base = { role: 'Electrician', startDate: '2026-01-01', billRate: '45.00', status: 'active' };
  a1 = await as(f.staff, (db) => M.saveAssignment(db, f.a.id, f.staff, { ...base, contractId: k1, workerId: w1 }));
  a2 = await as(f.staff, (db) => M.saveAssignment(db, f.a.id, f.staff, { ...base, contractId: k2, workerId: w2 }));
  a3 = await as(f.staff, (db) => M.saveAssignment(db, f.a.id, f.staff, { ...base, contractId: k3, workerId: w3 }));
  a4 = await as(f.staff, (db) => M.saveAssignment(db, f.a.id, f.staff, { ...base, contractId: k1, workerId: w4 }));
  for (const m of [SEP, OCT]) await as(f.staff, (db) => T.createMonth(db, f.a.id, m));
  void a1; void a2; void a3; void a4;
});

describe('Approval creates the pay and the bill, once', () => {
  it('makes one draft invoice for the customer with the lines worked out by the rules, and a payroll input; approving again creates nothing more', async () => {
    const t = await sheetOf(OCT, 'Ravi Kumar');
    await enter(t.id, OCT);
    const out = await approveAll(t.id);
    expect(out.payroll).toBe('next_run');
    expect(out.invoices).toHaveLength(1);
    const lines = await docLines(out.invoices[0]!.documentId!);
    expect(lines.map((l) => [l.q, l.p, l.net])).toEqual([['40.000', '45.00', '1800.00'], ['2.000', '67.50', '135.00'], ['8.000', '67.50', '540.00']]);
    const doc = (await owner.query(`SELECT type, status, contact_id, net_total::text AS net, vat_total::text AS vat, gross_total::text AS gross, reference FROM documents WHERE id = $1`, [out.invoices[0]!.documentId])).rows[0];
    expect(doc).toMatchObject({ type: 'invoice', status: 'draft', contact_id: cust1, net: '2475.00', vat: '371.25', gross: '2846.25' });
    expect(doc.reference).toBe('2026-10-01 → 2026-10-31');
    const inp = (await owner.query(`SELECT regular_hours::text AS reg, extra_hours::text AS extra, unpaid_days, status, late FROM manpower_payroll_inputs WHERE timesheet_id = $1`, [t.id])).rows[0];
    expect(inp).toEqual({ reg: '40.00', extra: '10.00', unpaid_days: 2, status: 'active', late: false });
    // the same approval run again (a repeat request, a retry): nothing is added
    const n = (await owner.query(`SELECT count(*)::int AS n FROM manpower_invoice_lines WHERE timesheet_id = $1 AND status = 'active'`, [t.id])).rows[0].n;
    expect(n).toBe(3);
    expect(await err(() => as(f.staff, (db) => T.approve(db, t.id)))).toMatch(/customer approved/);      // a second approval is refused
    await as(f.staff, (db) => O.createOutputs(db, t.id));
    expect((await owner.query(`SELECT count(*)::int AS n FROM manpower_invoice_lines WHERE timesheet_id = $1 AND status = 'active'`, [t.id])).rows[0].n).toBe(3);
    expect(await docLines(out.invoices[0]!.documentId!)).toHaveLength(3);
    expect((await owner.query(`SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND type = 'invoice' AND status = 'draft'`, [f.a.id])).rows[0].n).toBe(1);
  });
  it('the same customer\'s second contract goes into the same invoice (one invoice per customer and period)', async () => {
    const t = await sheetOf(OCT, 'Imran Khan');
    await enter(t.id, OCT);
    const out = await approveAll(t.id);
    const first = (await as(f.staff, (db) => O.listOutputs(db, f.a.id, OCT))).invoices;
    expect(first).toHaveLength(1);
    expect(out.invoices[0]!.documentId).toBe(first[0]!.documentId);
    const lines = await docLines(first[0]!.documentId);
    expect(lines).toHaveLength(6);
    expect(lines.some((l) => l.description.includes('MP-O1')) && lines.some((l) => l.description.includes('MP-O2'))).toBe(true);
    const doc = (await owner.query(`SELECT net_total::text AS net, vat_total::text AS vat, gross_total::text AS gross FROM documents WHERE id = $1`, [first[0]!.documentId])).rows[0];
    expect(doc).toEqual({ net: '4950.00', vat: '742.50', gross: '5692.50' });
  });
  it('a customer with a 25th cut-off gets an invoice for each billing period of the month', async () => {
    const t = await sheetOf(OCT, 'Joseph Santos');
    await enter(t.id, OCT);
    await as(f.staff, (db) => T.setDay(db, t.id, { date: `${OCT}-27`, type: 'regular', hours: 8 }));    // after the 25th
    const out = await approveAll(t.id);
    expect(out.invoices.map((i) => [i.from, i.to])).toEqual([['2026-09-26', '2026-10-25'], ['2026-10-26', '2026-11-25']]);
    const all = (await as(f.staff, (db) => O.listOutputs(db, f.a.id, OCT))).invoices.filter((i) => i.customer === 'Najd Facilities');
    expect(all.map((i) => i.lines)).toEqual([3, 1]);
  });
  it('the month\'s draft payroll picks up the overtime hours and unpaid days, and refreshes itself on approval', async () => {
    const run = await as(f.staff, (db) => H.prepareRun(db, f.a.id, '2026-10-31'));
    const line = async (name: string) => (await owner.query(`SELECT l.overtime_hours::text AS ot, l.absent_days AS absent, l.overtime::text AS overtime, l.absence::text AS absence, l.net::text AS net
      FROM payroll_lines l JOIN contacts c ON c.id = l.contact_id WHERE l.run_id = $1 AND c.name = $2`, [run, name])).rows[0];
    expect(await line('Ravi Kumar')).toMatchObject({ ot: '10.00', absent: 2 });
    const pay = { basic: toMinor('2000.00'), housing: toMinor('500.00'), transport: toMinor('200.00'), other: 0n };
    expect((await line('Ravi Kumar')).overtime).toBe(fromMinor(P.overtimePay('SA', pay, 1000)));
    expect((await line('Ravi Kumar')).absence).toBe(fromMinor((P.monthlyWage(pay) * 2n * 2n + 30n) / 60n));      // 2 days of 30 of the 2,700 wage
    // approving a fourth worker while the draft payroll exists puts him in it at once
    const t = await sheetOf(OCT, 'Hassan Ali');
    await enter(t.id, OCT);
    const out = await approveAll(t.id);
    expect(out.payroll).toBe('refreshed');
    expect((await line('Hassan Ali')).ot).toBe('10.00');
  });
});

describe('Re-opening takes it back', () => {
  it('removes the lines from the draft invoice, leaves the other worker\'s, and takes the hours out of the draft payroll; the invoice goes when it is empty', async () => {
    const t = await sheetOf(OCT, 'Hassan Ali');
    const before = (await as(f.staff, (db) => O.listOutputs(db, f.a.id, OCT))).invoices.find((i) => i.customer === 'Gulf Builders')!;
    const out = await as(f.staff, (db) => T.reopen(db, t.id, { reason: 'Wrong hours on the 6th' }));
    expect(out!.payroll).toBe('removed');
    const after = (await as(f.staff, (db) => O.listOutputs(db, f.a.id, OCT))).invoices.find((i) => i.customer === 'Gulf Builders')!;
    expect(after.documentId).toBe(before.documentId);                         // the same draft, fewer lines
    expect(Number(after.net)).toBeLessThan(Number(before.net));
    expect(after.lines).toBe(before.lines - 3);
    const line = (await owner.query(`SELECT l.overtime_hours::text AS ot FROM payroll_lines l JOIN contacts c ON c.id = l.contact_id JOIN payroll_runs r ON r.id = l.run_id WHERE c.name = 'Hassan Ali' AND r.period_end = '2026-10-31'`)).rows[0];
    expect(line.ot).toBe('0.00');
    expect((await owner.query(`SELECT status FROM manpower_payroll_inputs WHERE timesheet_id = $1`, [t.id])).rows[0].status).toBe('withdrawn');
    // corrected and approved again: new lines, once
    await as(f.staff, (db) => T.setDay(db, t.id, { date: `${OCT}-06`, type: 'regular', hours: 8 }));
    const again = await approveAll(t.id);
    expect(again.invoices[0]!.documentId).toBe(before.documentId);
    expect((await owner.query(`SELECT count(*)::int AS n FROM manpower_invoice_lines WHERE timesheet_id = $1 AND status = 'active'`, [t.id])).rows[0].n).toBeGreaterThan(0);
  });
  it('a hand-added line on the draft invoice is kept when the manpower lines are rebuilt', async () => {
    const inv = (await as(f.staff, (db) => O.listOutputs(db, f.a.id, OCT))).invoices.find((i) => i.customer === 'Gulf Builders')!;
    const lines = await owner.query(`SELECT description, quantity::text AS quantity, unit_price::text AS "unitPrice", account_id AS "accountId", vat_code AS "vatCode" FROM document_lines WHERE document_id = $1 ORDER BY line_no`, [inv.documentId]);
    await as(f.staff, (db) => S.saveDraft(db, f.a.id, { type: 'invoice', contactId: cust1, issueDate: '2026-11-02', dueDate: '2026-12-02', reference: 'x', lines: [...lines.rows, { description: 'Site induction fee', quantity: '1', unitPrice: '100.00', accountId: lines.rows[0].accountId, vatCode: 'standard' }] as never }, inv.documentId));
    const t = await sheetOf(OCT, 'Hassan Ali');
    await as(f.staff, (db) => T.reopen(db, t.id, { reason: 'Check' }));
    const left = await docLines(inv.documentId);
    expect(left.some((l) => l.description === 'Site induction fee')).toBe(true);
    expect(left.some((l) => l.description.startsWith('Hassan Ali'))).toBe(false);
    await approveAll(t.id);
  });
  it('once the invoice is posted, re-opening leaves it alone and makes a draft credit note with just those lines', async () => {
    const inv = (await as(f.staff, (db) => O.listOutputs(db, f.a.id, OCT))).invoices.find((i) => i.customer === 'Najd Facilities' && i.from === '2026-09-26')!;
    await addPeriod(f.a.id, '2026-01-01', '2026-12-31');
    await as(f.staff, (db) => S.issueDocument(db, inv.documentId));
    const posted = (await owner.query(`SELECT status, number, gross_total::text AS gross FROM documents WHERE id = $1`, [inv.documentId])).rows[0];
    expect(posted.status).toBe('issued');
    const t = await sheetOf(OCT, 'Joseph Santos');
    const out = await as(f.staff, (db) => T.reopen(db, t.id, { reason: 'Customer disputed the hours' }));
    expect(out!.credits).toHaveLength(1);
    const credit = (await owner.query(`SELECT type, status, original_id, reference, gross_total::text AS gross FROM documents WHERE id = $1`, [out!.credits[0]!.documentId])).rows[0];
    expect(credit).toMatchObject({ type: 'credit_note', status: 'draft', original_id: inv.documentId, reference: posted.number });
    expect(credit.gross).toBe(posted.gross);                                                       // the posted invoice held only these lines
    expect((await owner.query(`SELECT status, gross_total::text AS gross FROM documents WHERE id = $1`, [inv.documentId])).rows[0]).toEqual({ status: 'issued', gross: posted.gross });
    expect((await owner.query(`SELECT count(*)::int AS n FROM manpower_invoice_lines WHERE timesheet_id = $1 AND status = 'credited'`, [t.id])).rows[0].n).toBe(3);
  });
});

describe('After the payroll was posted', () => {
  it('an approval of an earlier month becomes an adjustment for the next payroll, which pays it once; re-opening it later takes it back the same way', async () => {
    const sep = await as(f.staff, (db) => H.prepareRun(db, f.a.id, '2026-09-30'));
    await as(f.staff, (db) => H.postRun(db, sep));
    const t = await sheetOf(SEP, 'Ravi Kumar');
    await enter(t.id, SEP);
    const out = await approveAll(t.id);
    expect(out.payroll).toBe('adjustment');
    const pay = { basic: toMinor('2000.00'), housing: toMinor('500.00'), transport: toMinor('200.00'), other: 0n };
    const expected = P.overtimePay('SA', pay, 1000) - (P.monthlyWage(pay) * 2n * 2n + 30n) / 60n;   // overtime pay less two days off
    const adj = (await owner.query(`SELECT amount::text AS amount, applied_run_id FROM manpower_payroll_adjustments WHERE timesheet_id = $1`, [t.id])).rows;
    expect(adj).toHaveLength(1); expect(adj[0].amount).toBe(fromMinor(expected)); expect(adj[0].applied_run_id).toBeNull();
    expect((await owner.query(`SELECT late FROM manpower_payroll_inputs WHERE timesheet_id = $1`, [t.id])).rows[0].late).toBe(true);
    // the October payroll counts it as extra pay; recalculating does not count it twice
    const octRun = await as(f.staff, (db) => H.prepareRun(db, f.a.id, '2026-10-31'));
    // (two unpaid days cost more than the overtime pays, so the adjustment is a small deduction)
    const taken = async () => (await owner.query(`SELECT l.other_deductions::text AS od, l.bonus::text AS bonus FROM payroll_lines l JOIN contacts c ON c.id = l.contact_id WHERE l.run_id = $1 AND c.name = 'Ravi Kumar'`, [octRun])).rows[0];
    expect(expected).toBeLessThan(0n);
    expect(await taken()).toMatchObject({ od: fromMinor(-expected), bonus: '0.00' });
    await as(f.staff, (db) => H.prepareRun(db, f.a.id, '2026-10-31'));
    expect(await taken()).toMatchObject({ od: fromMinor(-expected), bonus: '0.00' });
    await as(f.staff, (db) => H.postRun(db, octRun));
    const applied = (await owner.query(`SELECT applied_run_id FROM manpower_payroll_adjustments WHERE timesheet_id = $1`, [t.id])).rows[0];
    expect(applied.applied_run_id).toBe(octRun);
    expect(await err(() => owner.query(`UPDATE manpower_payroll_adjustments SET amount = 1 WHERE timesheet_id = $1`, [t.id]))).toMatch(/never changed/);
    // re-opened now: the September payroll is posted, so a negative adjustment waits for the next one
    const back = await as(f.staff, (db) => T.reopen(db, t.id, { reason: 'Hours were wrong' }));
    expect(back!.payroll).toBe('adjusted_back');
    const all = (await owner.query(`SELECT amount::text AS amount, applied_run_id FROM manpower_payroll_adjustments WHERE timesheet_id = $1 ORDER BY created_at`, [t.id])).rows;
    expect(all.map((a) => a.amount)).toEqual([fromMinor(expected), fromMinor(-expected)]);
    expect(all[1].applied_run_id).toBeNull();
  });
});

describe('Auto-post, separation and the screen\'s list', () => {
  it('with "auto-post after approval" on, the invoice is posted by the approval; if it cannot be, it stays a draft and the approval stands', async () => {
    await as(f.staff, (db) => M.saveRules(db, f.a.id, f.staff, { values: { autoPostInvoice: true } }));
    const t = await sheetOf(OCT, 'Imran Khan');
    await as(f.staff, (db) => T.reopen(db, t.id, { reason: 'Redo' }));
    const out = await approveAll(t.id);
    expect(out.autoPost).toHaveLength(1);
    expect((await owner.query(`SELECT status FROM documents WHERE id = $1`, [out.autoPost[0]!.documentId])).rows[0].status).toBe(out.autoPost[0]!.ok ? 'issued' : 'draft');
    expect((await as(f.staff, (db) => T.get(db, t.id))).status).toBe('internally_approved');
    await as(f.staff, (db) => M.saveRules(db, f.a.id, f.staff, { values: { autoPostInvoice: false } }));
  });
  it('the list shows the payroll input and the invoices of a month, and another company sees none of it', async () => {
    const l = await as(f.staff, (db) => O.listOutputs(db, f.a.id, OCT));
    expect(l.payroll.length).toBeGreaterThanOrEqual(3); expect(l.invoices.length).toBeGreaterThanOrEqual(2);
    const o = await as(f.b.clientAccountant, (db) => O.listOutputs(db, f.b.id, OCT));
    expect(o).toMatchObject({ payroll: [], invoices: [], credits: [], adjustments: [] });
    const cross = await as(f.b.clientAccountant, (db) => O.listOutputs(db, f.a.id, OCT));
    expect(cross.invoices).toEqual([]);
  });
});
