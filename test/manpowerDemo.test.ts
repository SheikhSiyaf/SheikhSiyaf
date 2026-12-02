// The Manpower module in the browser demo (web/src/demo/manpowerDemo.ts): the sample data and the preview flows add up, using the real rules.
import { describe, it, expect, beforeAll } from 'vitest';
import { manpowerRoutes, seedManpower, manpowerStore, invoices, payrollRows, type H } from '../web/src/demo/manpowerDemo.js';

const CO = 'co-1';
const people = new Map<string, { name: string; nameAr: string | null; profile?: { basic: bigint; housing: bigint; transport: bigint; other: bigint; joinDate: string; nationality: string; registeredOn: string | null } }>();
const docs: { id: string; contactId: string; kind: string; expiryDate: string | null }[] = [];
let n = 0;
const today = () => new Date().toISOString().slice(0, 10);
class Fail extends Error { constructor(public status: number, m: string, public key?: string) { super(m); } }
const h: H = {
  fail: (status, message, key) => { throw new Fail(status, message, key); }, inCo: (id) => id, canPost: () => undefined, today, uid: () => `id-${++n}`, userName: () => 'Demo user',
  addWorker: (_c, w) => { const id = `w-${++n}`; people.set(id, { name: w.name, nameAr: w.nameAr, profile: { basic: w.basic, housing: w.housing, transport: w.transport, other: 0n, joinDate: w.joinDate, nationality: w.nationality, registeredOn: null } }); return id; },
  addCustomer: (_c, c) => { const id = `c-${++n}`; people.set(id, { name: c.name, nameAr: c.nameAr }); return id; },
  addHrDoc: (_c, contactId, kind, _no, expiry) => { docs.push({ id: `d-${++n}`, contactId, kind, expiryDate: expiry }); },
  contactName: (id) => people.get(id) ?? null, profile: (id) => people.get(id)?.profile ?? null, hrDocs: () => docs, country: () => 'SA',
};
let routes: ReturnType<typeof manpowerRoutes>;
const call = (method: string, path: string, body?: Record<string, unknown>) => {
  const [p, qs] = path.split('?');
  for (const [m, re, fn] of routes) { const mm = p!.match(re); if (m === method && mm) return JSON.parse(JSON.stringify(fn(mm, body, new URLSearchParams(qs ?? '')), (_k, v) => (typeof v === 'bigint' ? v.toString() : v))); }
  throw new Error(`no route ${method} ${path}`);
};
const lastMonth = () => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
const M = lastMonth();
const fail = (fn: () => unknown) => { try { fn(); } catch (e) { return e as Fail; } return null; };

beforeAll(() => { seedManpower(h, CO); routes = manpowerRoutes(h); });

describe('The sample company', () => {
  it('has 25 workers, 3 customers, a mid-month replacement, a bench worker and two advances', () => {
    expect([...people.values()].filter((x) => x.profile).length).toBe(25);
    expect(manpowerStore.ctrs.length).toBe(3);
    expect(new Set(manpowerStore.ctrs.map((c) => c.cutOffDay)).size).toBeGreaterThan(1);                 // one with a different cut-off
    const repl = manpowerStore.asgs.find((a) => a.replacesId);
    expect(repl).toBeTruthy();
    expect(manpowerStore.asgs.find((a) => a.id === repl!.replacesId)!.endDate).toBe(new Date(Date.parse(repl!.startDate + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10));
    const o = call('GET', `/api/companies/${CO}/manpower/overview?month=${M}`);
    expect(o.bench).toBeGreaterThanOrEqual(1);
    expect(manpowerStore.advs.length).toBeGreaterThanOrEqual(2);
  });
  it('answers the live routes too: contracts, assignments, rules, reminders', () => {
    expect(call('GET', `/api/companies/${CO}/manpower/contracts`)).toHaveLength(3);
    expect(call('GET', `/api/companies/${CO}/manpower/assignments`).length).toBe(manpowerStore.asgs.length);
    expect(call('GET', `/api/companies/${CO}/manpower/rules`).find((r: { key: string }) => r.key === 'approvalLinkDays').value).toBe(14);
    const kinds = call('GET', `/api/companies/${CO}/manpower/alerts`).map((a: { kind: string }) => a.kind);
    expect(kinds).toEqual(expect.arrayContaining(['iqama', 'ajeer', 'passport']));
  });
});

describe('Invoices from approved timesheets', () => {
  it('VAT is 15% worked per line and the totals add up', () => {
    const list = invoices(CO, M);
    expect(list.length).toBeGreaterThan(0);
    for (const i of list) {
      const net = i.lines.reduce((a, l) => a + l.amount, 0n) + i.charges.reduce((a, c) => a + c.net, 0n);
      const vat = [...i.lines.map((l) => l.amount), ...i.charges.map((c) => c.net)].reduce((a, x) => a + (x * 15n * 2n + 100n) / 200n, 0n);
      expect(i.subtotal).toBe(net); expect(i.vat).toBe(vat); expect(i.total).toBe(net + vat);
    }
  });
  it('a customer cut-off splits the month into two invoices at the boundary; a calendar-month customer gets one', () => {
    const cut = invoices(CO, M).filter((i) => i.contractNumber === 'MP-2026-001');
    expect(cut).toHaveLength(2);
    expect(cut[0]!.supplyTo.slice(8)).toBe('25'); expect(cut[1]!.supplyFrom.slice(8)).toBe('26');
    expect(invoices(CO, M).filter((i) => i.contractNumber === 'MP-2026-002')).toHaveLength(1);
  });
  it('minimum guaranteed hours are billed when a worker works fewer', () => {
    const najd = invoices(CO, M).find((i) => i.contractNumber === 'MP-2026-002')!;
    expect(najd.lines.some((l) => l.label.startsWith('Minimum guaranteed') && l.worker === 'Anita Devi')).toBe(true);
  });
  it('pass-through charges are billed with their mark-up only where the customer agreed; absorbed ones are not billed', () => {
    const inv = invoices(CO, M).find((i) => i.contractNumber === 'MP-2026-001')!;
    const mob = inv.charges.find((c) => c.description.startsWith('Mobilisation'))!;
    expect(mob.net).toBe(132000n);                                   // 1,200.00 + 10%
    expect(invoices(CO, M).flatMap((i) => i.charges).some((c) => c.description.startsWith('Training'))).toBe(false);
  });
});

describe('Approval is idempotent and re-opening reverses', () => {
  it('approving a submitted timesheet creates its invoice lines once; approving again is refused and changes nothing', () => {
    const rows = call('GET', `/api/companies/${CO}/manpower/timesheets?month=${M}`);
    const t = rows.find((r: { worker: string }) => r.worker === 'Anil Sharma');
    const before = invoices(CO, M).reduce((a, i) => a + i.lines.length, 0);
    call('POST', `/api/manpower-timesheets/${t.id}/approve`, {});
    const after = invoices(CO, M).reduce((a, i) => a + i.lines.length, 0);
    expect(after).toBeGreaterThan(before);
    expect(fail(() => call('POST', `/api/manpower-timesheets/${t.id}/approve`, {}))).toBeTruthy();
    expect(invoices(CO, M).reduce((a, i) => a + i.lines.length, 0)).toBe(after);
    // re-open: the draft lines and the payroll input go away
    call('POST', `/api/manpower-timesheets/${t.id}/reopen`, {});
    expect(invoices(CO, M).reduce((a, i) => a + i.lines.length, 0)).toBe(before);
    expect(payrollRows(CO, M).some((p) => p.worker === 'Anil Sharma')).toBe(false);
  });
  it('re-opening after the invoice is posted gives a credit note; after the payroll is locked it adds a payroll adjustment', () => {
    const rows = call('GET', `/api/companies/${CO}/manpower/timesheets?month=${M}`);
    const ravi = rows.find((r: { worker: string }) => r.worker === 'Ravi Kumar');
    const inv = invoices(CO, M).find((i) => i.lines.some((l) => l.worker === 'Ravi Kumar'))!;
    call('POST', `/api/manpower-invoices/${encodeURIComponent(inv.key)}/post`, {});
    call('POST', `/api/manpower-timesheets/${ravi.id}/reopen`, {});
    expect(call('GET', `/api/companies/${CO}/manpower/outputs/invoices?month=${M}`).credits.length).toBeGreaterThanOrEqual(1);
    const lak = rows.find((r: { worker: string }) => r.worker === 'Lakshmi Pillai');
    call('POST', `/api/manpower-timesheets/${lak.id}/reopen`, {});
    expect(call('GET', `/api/companies/${CO}/manpower/outputs/payroll?month=${M}`).adjustments.length).toBeGreaterThanOrEqual(1);
  });
  it('a day above the legal maximum needs a reason; the customer link needs a name', () => {
    const rows = call('GET', `/api/companies/${CO}/manpower/timesheets?month=${M}`);
    const t = rows.find((r: { status: string }) => r.status === 'draft');
    expect(fail(() => call('POST', `/api/manpower-timesheets/${t.id}/day`, { date: `${M}-03`, type: 'regular', hours: '15' }))?.message).toMatch(/legal maximum/);
    expect(fail(() => call('POST', `/api/manpower-timesheets/${t.id}/day`, { date: `${M}-03`, type: 'regular', hours: '15', reason: 'Emergency repair' }))).toBeNull();
    const sub = rows.find((r: { status: string }) => r.status === 'submitted');
    expect(fail(() => call('POST', `/api/manpower-timesheets/${sub.id}/customer`, { decision: 'approve' }))?.message).toMatch(/name/);
  });
});

describe('Advances', () => {
  it('are limited, blocked while one is open unless overridden, need a signed request, and recover down to zero', () => {
    const list = call('GET', `/api/companies/${CO}/manpower/advances`);
    const imran = list.find((a: { worker: string }) => a.worker === 'Imran Khan');
    expect(fail(() => call('POST', `/api/companies/${CO}/manpower/advances`, { workerId: imran.workerId, amount: '100.00', consentName: 'Imran Khan' }))?.message).toMatch(/still owes/);
    expect(fail(() => call('POST', `/api/companies/${CO}/manpower/advances`, { workerId: imran.workerId, amount: '100.00', overrideReason: 'Emergency' }))?.message).toMatch(/signed request/);
    const sched = imran.schedule as { amount: string }[];
    expect(sched.reduce((a, x) => a + Math.round(Number(x.amount) * 100), 0)).toBe(Math.round(Number(imran.balance) * 100));   // the schedule clears the balance exactly
    const wage = Number(imran.wage);
    expect(fail(() => call('POST', `/api/companies/${CO}/manpower/advances`, { workerId: manpowerStore.advs.find((a) => a.status === 'requested')!.workerId, amount: String(wage * 5), overrideReason: 'x', consentName: 'x' }))).toBeTruthy();
  });
  it('request, approve, pay: each step only when the one before is done', () => {
    const anil = call('GET', `/api/companies/${CO}/manpower/advances`).find((a: { status: string }) => a.status === 'requested');
    expect(fail(() => call('POST', `/api/manpower-advances/${anil.id}/pay`, { method: 'bank' }))).toBeTruthy();
    call('POST', `/api/manpower-advances/${anil.id}/approve`, {});
    call('POST', `/api/manpower-advances/${anil.id}/pay`, { method: 'cash' });
    expect(call('GET', `/api/companies/${CO}/manpower/advances`).find((a: { id: string }) => a.id === anil.id).status).toBe('paid');
  });
  it('the deductions report warns above the limit', () => {
    const d = call('GET', `/api/companies/${CO}/manpower/reports/deductions?month=${M}`);
    expect(d.rows.some((r: { warn: boolean }) => r.warn)).toBe(true);
    expect(d.limit).toBe(50);
  });
});

describe('Reports', () => {
  it('margin = revenue less the full cost, and the groups add up to the same totals', () => {
    const r = call('GET', `/api/companies/${CO}/manpower/reports/margin?month=${M}`);
    const sum = (rows: { revenue: string; cost: string; margin: string }[], k: 'revenue' | 'cost' | 'margin') => Math.round(rows.reduce((a, x) => a + Number(x[k]), 0) * 100);
    for (const k of ['revenue', 'cost', 'margin'] as const) { expect(sum(r.byCustomer, k)).toBe(sum(r.byWorker, k)); expect(sum(r.byContract, k)).toBe(sum(r.byWorker, k)); }
    expect(sum(r.byWorker, 'revenue') - sum(r.byWorker, 'cost')).toBe(sum(r.byWorker, 'margin'));
  });
  it('unbilled approved revenue is the draft invoices before VAT; utilisation lists the bench; reconciliation flags mismatches', () => {
    const u = call('GET', `/api/companies/${CO}/manpower/reports/unbilled?month=${M}`);
    expect(Math.round(Number(u.total) * 100)).toBe(Number(invoices(CO, M).filter((i) => i.status === 'draft').reduce((a, i) => a + i.subtotal, 0n)));
    expect(call('GET', `/api/companies/${CO}/manpower/reports/utilisation`).bench.length).toBeGreaterThanOrEqual(1);
    expect(call('GET', `/api/companies/${CO}/manpower/reports/reconciliation?month=${M}`).mismatches).toBeGreaterThanOrEqual(1);
  });
  it('month end: the unbilled accrual equals the unbilled report, posts once, and the payment file has a row per worker', () => {
    const a = call('GET', `/api/companies/${CO}/manpower/accruals?month=${M}`);
    expect(a.accruals.find((x: { kind: string }) => x.kind === 'unbilled').amount).toBe(call('GET', `/api/companies/${CO}/manpower/reports/unbilled?month=${M}`).total);
    call('POST', `/api/companies/${CO}/manpower/accruals`, { month: M, kind: 'leave' });
    expect(() => call('POST', `/api/companies/${CO}/manpower/accruals`, { month: M, kind: 'leave' })).toThrow(/already posted/);
    const f = call('GET', `/api/companies/${CO}/manpower/payment-file?month=${M}`);
    expect(f.content.trim().split('\r\n').length).toBe(payrollRows(CO, M).length + 1);
  });
  it('timesheet lines are checked before they are written, and a photo reading (a stand-in in the demo) needs the tick and gives lines to check', () => {
    const open = call('GET', `/api/companies/${CO}/manpower/timesheets?month=${M}`) as { worker: string; status: string }[];
    const who = open.find((x) => ['draft', 'disputed'].includes(x.status))?.worker;
    if (!who) return;
    const text = `${who},${M}-03,regular,8\nNobody Here,${M}-04,regular,8\n${who},${M}-05,flying,8`;
    const p = call('POST', `/api/companies/${CO}/manpower/timesheets/import-preview`, { month: M, text });
    expect(p.ok).toBe(false);
    expect(p.rows.map((r: { error: string | null }) => r.error)).toEqual([null, 'Unknown worker "Nobody Here".', 'Unknown type "flying".']);
    expect(() => call('POST', `/api/companies/${CO}/manpower/timesheets/extract`, { month: M, consent: false })).toThrow(/confirm/);
    const r = call('POST', `/api/companies/${CO}/manpower/timesheets/extract`, { month: M, consent: true });
    expect(r.demo).toBe(true);
    expect(call('POST', `/api/companies/${CO}/manpower/timesheets/import-preview`, { month: M, text: r.csv }).ok).toBe(true);
  });
});

