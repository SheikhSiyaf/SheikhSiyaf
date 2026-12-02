// Manpower rental, step M2 (db/migrations/0099, src/books/manpowerTimesheets.ts): monthly timesheets, the steps and who may take them, the trail,
// the customer's no-login link, and separation between companies.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, app, owner, seed, type Fixture } from './helpers.js';
import * as M from '../src/books/manpowerService.js';
import * as T from '../src/books/manpowerTimesheets.js';
import * as S from '../src/books/documentsService.js';
import * as H from '../src/books/hrmService.js';
import { createHash } from 'node:crypto';

let f: Fixture;
let customer: string, w1: string, w2: string, w3: string, k1: string, k2: string, a1: string, a2: string, aLate: string;
const MONTH = '2026-09';
const worker = async (name: string, no: string) => {
  const id = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name, employeeNo: no, jobTitle: 'Operator', defaultCostCentreId: f.a.headOffice }));
  await as(f.staff, (db) => H.saveProfile(db, id, { nationality: 'IN', joinDate: '2025-01-01', basic: '2000.00', housing: '500.00', idNumber: '2300000000' + no.slice(-1) }));
  return id;
};
const sheet = async (assignment: string) => (await as(f.staff, (db) => T.list(db, f.a.id, MONTH))).find((x) => (x as { id: string }).id && true && x.worker && assignmentOf.get(assignment) === x.worker)!;
const assignmentOf = new Map<string, string>();
const fill = (id: string, days: number = 5) => as(f.staff, (db) => T.bulkFill(db, id, { from: `${MONTH}-01`, to: `${MONTH}-0${days + 2}`, hours: 8 }));
const err = async (fn: () => Promise<unknown>) => { try { await fn(); } catch (e) { return (e as Error).message; } return null; };

beforeAll(async () => {
  f = await seed();
  await owner.query(`UPDATE companies SET modules = modules || ARRAY['Manpower'] WHERE id = $1`, [f.a.id]);
  customer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Builders', paymentTermsDays: 30 }));
  w1 = await worker('Ravi Kumar', 'T-001'); w2 = await worker('Imran Khan', 'T-002'); w3 = await worker('Joseph Santos', 'T-003');
  k1 = await as(f.staff, (db) => M.saveContract(db, f.a.id, f.staff, { number: 'MP-T1', customerId: customer, startDate: '2026-01-01', status: 'active' }));
  k2 = await as(f.staff, (db) => M.saveContract(db, f.a.id, f.staff, { number: 'MP-T2', customerId: customer, startDate: '2026-01-01', status: 'active' }));
  const base = { role: 'Electrician', startDate: '2026-02-01', billRate: '45.00', status: 'active' };
  a1 = await as(f.staff, (db) => M.saveAssignment(db, f.a.id, f.staff, { ...base, contractId: k1, workerId: w1 }));
  a2 = await as(f.staff, (db) => M.saveAssignment(db, f.a.id, f.staff, { ...base, contractId: k2, workerId: w2 }));
  aLate = await as(f.staff, (db) => M.saveAssignment(db, f.a.id, f.staff, { ...base, contractId: k1, workerId: w3, startDate: '2026-09-16' }));   // starts mid-month
  assignmentOf.set(a1, 'Ravi Kumar'); assignmentOf.set(a2, 'Imran Khan'); assignmentOf.set(aLate, 'Joseph Santos');
});

describe('The month', () => {
  it('makes a draft timesheet for each assignment running in it, once', async () => {
    expect(await as(f.staff, (db) => T.createMonth(db, f.a.id, MONTH))).toBe(3);
    expect(await as(f.staff, (db) => T.createMonth(db, f.a.id, MONTH))).toBe(0);
    const list = await as(f.staff, (db) => T.list(db, f.a.id, MONTH));
    expect(list.map((x) => x.status)).toEqual(['draft', 'draft', 'draft']);
    expect(await as(f.staff, (db) => T.createMonth(db, f.a.id, '2026-01'))).toBe(0);   // nobody was placed yet in January
  });
});

describe('Days', () => {
  it('bulk fill puts hours on the chosen weekdays within the assignment, and the totals follow', async () => {
    const t = await sheet(a1);
    const r = await as(f.staff, (db) => T.bulkFill(db, t.id, { from: `${MONTH}-01`, to: `${MONTH}-30`, hours: 8 }));   // Sunday to Thursday
    expect(r.days).toBe(22);
    const d = await as(f.staff, (db) => T.get(db, t.id));
    expect(d.regular).toBe(17600); expect(d.overtime).toBe(0);
    const late = await sheet(aLate);
    expect((await as(f.staff, (db) => T.bulkFill(db, late.id, { from: `${MONTH}-01`, to: `${MONTH}-30`, hours: 8 }))).days).toBe(11);   // only from the 16th
  });
  it('one day can be set, replaced and cleared; hours above the day become overtime in the totals', async () => {
    const t = await sheet(a1);
    await as(f.staff, (db) => T.setDay(db, t.id, { date: `${MONTH}-06`, type: 'regular', hours: 10 }));
    expect((await as(f.staff, (db) => T.get(db, t.id))).overtime).toBe(200);
    await as(f.staff, (db) => T.setDay(db, t.id, { date: `${MONTH}-06`, type: 'regular', hours: 0 }));
    expect((await as(f.staff, (db) => T.get(db, t.id))).rows.some((r) => r.date === `${MONTH}-06`)).toBe(false);
    await as(f.staff, (db) => T.setDay(db, t.id, { date: `${MONTH}-04`, type: 'sick', hours: 8 }));
    expect((await as(f.staff, (db) => T.get(db, t.id))).sick).toBe(800);
  });
  it('a day outside the assignment or the month is refused by the database', async () => {
    const late = await sheet(aLate);
    expect(await err(() => as(f.staff, (db) => T.setDay(db, late.id, { date: `${MONTH}-05`, type: 'regular', hours: 8 })))).toMatch(/not on this assignment/);
    expect(await err(() => as(f.staff, (db) => T.setDay(db, late.id, { date: '2026-10-01', type: 'regular', hours: 8 })))).toMatch(/outside/);
  });
  it('a day above the legal maximum needs a reason; with one it is saved and noted; without one nothing changes', async () => {
    const t = await sheet(a2);
    expect(await err(() => as(f.staff, (db) => T.setDay(db, t.id, { date: `${MONTH}-02`, type: 'regular', hours: 15 })))).toMatch(/legal maximum/);
    expect((await as(f.staff, (db) => T.get(db, t.id))).rows).toHaveLength(0);
    await as(f.staff, (db) => T.setDay(db, t.id, { date: `${MONTH}-02`, type: 'regular', hours: 15, reason: 'Emergency repair' }));
    const d = await as(f.staff, (db) => T.get(db, t.id));
    expect(d.reasons[`${MONTH}-02`]).toBe('Emergency repair'); expect(d.openWarnings).toBe(0); expect(d.warnings.length).toBeGreaterThan(0);
    await as(f.staff, (db) => T.setDay(db, t.id, { date: `${MONTH}-02`, type: 'regular', hours: 0 }));
  });
  it('CSV import is all or nothing and says which line is wrong; a header line is allowed', async () => {
    const t = await sheet(a2);
    const bad = await as(f.staff, (db) => T.importCsv(db, f.a.id, MONTH, `employee,date,type,hours\nT-002,${MONTH}-01,regular,8\nNOBODY,${MONTH}-02,regular,8\nT-002,2026-10-03,regular,8\nT-002,${MONTH}-03,flying,8`));
    expect(bad.errors.map((e) => e.line)).toEqual([3, 4, 5]);
    expect((await as(f.staff, (db) => T.get(db, t.id))).rows).toHaveLength(0);   // nothing was applied
    const ok = await as(f.staff, (db) => T.importCsv(db, f.a.id, MONTH, `Imran Khan,${MONTH}-01,8\nT-002,${MONTH}-02,overtime,3,Customer asked\nT-002,${MONTH}-03,regular,8`));
    expect(ok.errors).toEqual([]); expect(ok.lines).toBe(3);
    const d = await as(f.staff, (db) => T.get(db, t.id));
    expect(d.rows.map((r) => r.type)).toEqual(['regular', 'overtime', 'regular']);
    expect(d.events.some((e) => e.action === 'imported')).toBe(true);
  });
});

describe('The steps and the trail', () => {
  it('submit needs hours; after it the days cannot be changed; withdrawing goes back to draft', async () => {
    const t = await sheet(a1);
    await as(f.staff, (db) => T.submit(db, t.id));
    expect((await as(f.staff, (db) => T.get(db, t.id))).status).toBe('submitted');
    expect(await err(() => as(f.staff, (db) => T.setDay(db, t.id, { date: `${MONTH}-10`, type: 'regular', hours: 5 })))).toMatch(/re-open it first/);
    expect(await err(() => as(f.staff, (db) => T.submit(db, t.id)))).toMatch(/draft or disputed/);
    await as(f.staff, (db) => T.reopen(db, t.id));
    expect((await as(f.staff, (db) => T.get(db, t.id))).status).toBe('draft');
    const blank = await sheet(aLate);
    await owner.query('DELETE FROM manpower_timesheet_days WHERE timesheet_id = $1', [blank.id]);
    expect(await err(() => as(f.staff, (db) => T.submit(db, blank.id)))).toMatch(/no hours/);
  });
  it('the customer\'s decision is recorded with a name; an approval needs it; a stamp must be a picture', async () => {
    const t = await sheet(a1);
    await as(f.staff, (db) => T.submit(db, t.id));
    expect(await err(() => as(f.staff, (db) => T.recordCustomer(db, t.id, { decision: 'approve' })))).toMatch(/name/);
    expect(await err(() => as(f.staff, (db) => T.recordCustomer(db, t.id, { decision: 'approve', name: 'Site manager', stamp: { data: Buffer.from('not a picture').toString('base64') } })))).toMatch(/PNG or JPEG/);
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)]).toString('base64');
    await as(f.staff, (db) => T.recordCustomer(db, t.id, { decision: 'approve', name: 'Site manager', stamp: { data: png } }));
    const d = await as(f.staff, (db) => T.get(db, t.id));
    expect(d.status).toBe('customer_approved'); expect(d.customerApproval).toMatchObject({ by: 'Site manager', stamp: true });
  });
  it('the internal approval needs the customer\'s first, or a reason; then lock; a locked sheet is final', async () => {
    const t = await sheet(a1);
    await as(f.staff, (db) => T.approve(db, t.id));
    expect((await as(f.staff, (db) => T.get(db, t.id))).status).toBe('internally_approved');
    expect(await err(() => as(f.staff, (db) => T.setDay(db, t.id, { date: `${MONTH}-10`, type: 'regular', hours: 5 })))).toMatch(/re-open it first/);
    await as(f.staff, (db) => T.lock(db, t.id));
    expect(await err(() => as(f.staff, (db) => T.reopen(db, t.id, { reason: 'x' })))).toMatch(/locked/);
    expect(await err(() => owner.query(`UPDATE manpower_timesheets SET status = 'draft' WHERE id = $1`, [t.id]))).toMatch(/locked timesheet/);
    const u = (await as(f.staff, (db) => T.list(db, f.a.id, MONTH))).find((x) => x.worker === 'Imran Khan')!;
    await as(f.staff, (db) => T.submit(db, u.id));
    expect(await err(() => as(f.staff, (db) => T.approve(db, u.id)))).toMatch(/give a reason/);
    await as(f.staff, (db) => T.approve(db, u.id, { reason: 'Customer confirmed by phone' }));
    expect(await err(() => as(f.staff, (db) => T.reopen(db, u.id)))).toMatch(/why/);
    await as(f.staff, (db) => T.reopen(db, u.id, { reason: 'Wrong hours on the 3rd' }));
    expect((await as(f.staff, (db) => T.get(db, u.id))).status).toBe('draft');
  });
  it('every step is in the trail, in order, with who did it; the trail cannot be edited or deleted; the audit log has the status changes', async () => {
    const t = await sheet(a1);
    const d = await as(f.staff, (db) => T.get(db, t.id));
    expect(d.events.map((e) => e.action)).toEqual(['created', 'bulk_fill', 'submitted', 'withdrawn', 'submitted', 'customer_approved', 'approved', 'locked']);
    expect(d.events.every((e) => e.by)).toBe(true);
    expect(await err(() => owner.query(`UPDATE manpower_timesheet_events SET note = 'x' WHERE timesheet_id = $1`, [t.id]))).toMatch(/never edited/);
    expect(await err(() => owner.query(`DELETE FROM manpower_timesheet_events WHERE timesheet_id = $1`, [t.id]))).toMatch(/never edited/);
    const n = (await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE company_id = $1 AND table_name = 'manpower_timesheets'`, [f.a.id])).rows[0].n;
    expect(n).toBeGreaterThanOrEqual(8);
  });
});

describe('The customer\'s link (no login)', () => {
  let token: string, other: string;
  it('is made for a contract and month, valid the number of days in the rules, and shows hours only', async () => {
    const t2 = (await as(f.staff, (db) => T.list(db, f.a.id, MONTH))).find((x) => x.worker === 'Imran Khan')!;
    await as(f.staff, (db) => T.submit(db, t2.id));
    const link = await as(f.staff, (db) => T.createApprovalLink(db, k2, MONTH));
    token = link.token; expect(link.days).toBe(14); expect(link.path).toBe(`/approve/${token}`);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const stored = (await owner.query(`SELECT token_hash, expires_at FROM manpower_approval_links WHERE contract_id = $1`, [k2])).rows[0];
    expect(stored.token_hash).not.toContain(token);
    expect(Math.round((stored.expires_at.getTime() - Date.now()) / 86400000)).toBe(14);
    const p = await T.peekLink(app, token);
    expect(p.contract).toBe('MP-T2'); expect(p.customer).toBe('Gulf Builders');
    expect(p.timesheets.map((x: { worker: string }) => x.worker)).toEqual(['Imran Khan']);       // only this contract's workers
    expect(JSON.stringify(p)).not.toMatch(/basic|salary|pay|rate|iban/i);
    other = (await as(f.staff, (db) => T.createApprovalLink(db, k1, MONTH))).token;
  });
  it('a wrong, unknown or expired token shows nothing', async () => {
    expect(await T.peekLink(app, 'x'.repeat(43))).toBeNull();
    expect(await T.peekLink(app, 'short')).toBeNull();
    expect(await T.decideLink(app, 'x'.repeat(43), { ids: ['00000000-0000-0000-0000-000000000000'], name: 'A' })).toBe(-1);
    const dead = (await as(f.staff, (db) => T.createApprovalLink(db, k2, MONTH))).token;
    await owner.query(`UPDATE manpower_approval_links SET expires_at = now() - interval '1 minute' WHERE token_hash = $1`, [createHash('sha256').update(dead).digest('base64url')]);
    expect(await T.peekLink(app, dead)).toBeNull();
  });
  it('the customer disputes with a reason, then approves after the hours are corrected; a link cannot touch another contract\'s sheets', async () => {
    const t2 = (await as(f.staff, (db) => T.list(db, f.a.id, MONTH))).find((x) => x.worker === 'Imran Khan')!;
    await expect(T.decideLink(app, token, { ids: [t2.id], decision: 'dispute', name: 'Site manager' })).rejects.toThrow(/Say which days/);
    await expect(T.decideLink(app, token, { ids: [t2.id], decision: 'approve', name: '' })).rejects.toThrow(/name/);
    const t1 = await sheet(a1);
    expect(await T.decideLink(app, other, { ids: [t2.id], decision: 'approve', name: 'Someone else' })).toBe(0);      // wrong contract: nothing changes
    expect(await T.decideLink(app, token, { ids: [t1.id], decision: 'approve', name: 'Site manager' })).toBe(0);       // not this contract's
    expect(await T.decideLink(app, token, { ids: [t2.id], decision: 'dispute', name: 'Site manager', note: 'Gate log shows 2 days absent', days: [`${MONTH}-02`, `${MONTH}-03`] })).toBe(1);
    let d = await as(f.staff, (db) => T.get(db, t2.id));
    expect(d.status).toBe('disputed'); expect(d.disputed.map((x) => x.date)).toEqual([`${MONTH}-02`, `${MONTH}-03`]);
    await as(f.staff, (db) => T.setDay(db, t2.id, { date: `${MONTH}-02`, type: 'absent', hours: 8 }));    // corrected while disputed
    await as(f.staff, (db) => T.submit(db, t2.id));
    expect(await T.decideLink(app, token, { ids: [t2.id], decision: 'approve', name: 'Site manager' })).toBe(1);
    d = await as(f.staff, (db) => T.get(db, t2.id));
    expect(d.status).toBe('customer_approved');
    expect(d.events.map((e) => e.action).slice(-3)).toEqual(['customer_disputed', 'resubmitted', 'customer_approved']);
    expect(d.events.some((e) => e.by.includes('Site manager (customer, by link)'))).toBe(true);
    expect(await T.decideLink(app, token, { ids: [t2.id], decision: 'dispute', name: 'Late change', note: 'x' })).toBe(0);   // already decided
  });
});

describe('Separation between companies', () => {
  it('another company sees no timesheets, links or trail, and cannot change them', async () => {
    expect(await as(f.b.clientAccountant, (db) => T.list(db, f.b.id, MONTH))).toEqual([]);
    expect(await as(f.b.clientAccountant, (db) => T.list(db, f.a.id, MONTH))).toEqual([]);
    const t = await sheet(a1);
    expect(await err(() => as(f.b.clientAccountant, (db) => T.get(db, t.id)))).toBeTruthy();
    expect(await err(() => as(f.b.clientAccountant, (db) => T.setDay(db, t.id, { date: `${MONTH}-07`, type: 'regular', hours: 8 })))).toBeTruthy();
    expect((await owner.query(`SELECT count(*)::int AS n FROM manpower_timesheets WHERE company_id = $1`, [f.b.id])).rows[0].n).toBe(0);
  });
  it('a read-only user cannot enter or approve', async () => {
    const t = (await as(f.staff, (db) => T.list(db, f.a.id, MONTH))).find((x) => x.status === 'draft')!;
    expect(await err(() => as(f.a.clientViewer, (db) => T.setDay(db, t.id, { date: `${MONTH}-07`, type: 'regular', hours: 8 })))).toBeTruthy();
    expect(await err(() => as(f.a.clientViewer, (db) => T.createMonth(db, f.a.id, '2026-10')))).toBeTruthy();
  });
});

describe('Timesheets read from a file or a photo', () => {
  const M8 = '2026-08';
  beforeAll(async () => { await as(f.staff, (db) => T.createMonth(db, f.a.id, M8)); });
  const days = async () => (await owner.query(`SELECT count(*)::int AS n FROM manpower_timesheet_days WHERE company_id = $1`, [f.a.id])).rows[0].n as number;
  it('previews an import line by line (the matched worker, what is wrong) and writes nothing', async () => {
    const before = await days();
    const p = await as(f.staff, (db) => T.previewImport(db, f.a.id, M8, ['T-001,2026-08-02,regular,8', 'Imran Khan,2026-08-03,overtime,3,Customer asked', 'X-9,2026-08-02,regular,8', 'T-001,2026-10-02,regular,8', 'T-001,2026-08-04,flying,8', 'T-001,2026-08-05,regular,30'].join('\n')));
    expect(p.ok).toBe(false);
    expect(p.rows.map((r) => [r.worker, r.error])).toEqual([['Ravi Kumar', null], ['Imran Khan', null], [null, 'Unknown worker "X-9".'], ['Ravi Kumar', 'The date must be in 2026-08.'],
      ['Ravi Kumar', 'Unknown type "flying".'], ['Ravi Kumar', 'Hours are above 0 and at most 24.']]);
    expect(p.rows[1]).toMatchObject({ line: 2, type: 'overtime', hours: '3', reason: 'Customer asked' });
    expect(await days()).toBe(before);
  });
  it('a clean preview says ok, and the same text then imports, all or nothing', async () => {
    const text = 'T-001,2026-08-02,regular,8\nT-001,2026-08-03,regular,8';
    expect((await as(f.staff, (db) => T.previewImport(db, f.a.id, M8, text))).ok).toBe(true);
    expect((await as(f.staff, (db) => T.previewImport(db, f.a.id, M8, ''))).ok).toBe(false);
    const before = await days();
    expect(await as(f.staff, (db) => T.importCsv(db, f.a.id, M8, `${text}\nX-9,2026-08-04,regular,8`))).toMatchObject({ errors: [{ line: 3 }] });
    expect(await days()).toBe(before);
    expect(await as(f.staff, (db) => T.importCsv(db, f.a.id, M8, text))).toEqual({ lines: 2, errors: [] });
    expect(await days()).toBe(before + 2);
  });
  it('the reader keeps only what the import can use and never guesses', async () => {
    const { cleanTimesheetRows } = await import('../src/books/manpowerExtract.js');
    const r = cleanTimesheetRows([
      { worker: 'T-001', date: '2026-08-02', hours: '8' }, { worker: 'Imran, Khan', date: '2026-08-03', hours: '3,5', type: 'Over-time', note: 'late, again' },
      { worker: 'T-001', date: '2026-10-02', hours: '8' }, { worker: 'T-001', date: '2026-08-04', hours: '30' }, { worker: '', date: '2026-08-05', hours: '8' }, { worker: 'T-001', date: '2026-08-06', hours: 'abc' },
      { worker: 'T-002', date: '2026-08-07', hours: '7', type: 'nonsense' }], '2026-08');
    expect(r.csv.split('\n')).toEqual(['T-001,2026-08-02,regular,8,', 'Imran Khan,2026-08-03,overtime,3.5,late again', 'T-002,2026-08-07,regular,7,']);
    expect([r.lines, r.dropped]).toEqual([3, 4]);
    expect(() => cleanTimesheetRows([], '2026-08')).toThrow(/Nothing that looks like a timesheet/);
    expect(() => cleanTimesheetRows([{ worker: 'x', date: '2026-10-01', hours: '1' }], '2026-08')).toThrow(/Nothing that looks like a timesheet/);
  });
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');
  const cfg = { enabled: true, apiKey: 'k', model: 'm', endpoint: 'https://reader.test/v1' };
  it('reading a photo needs the switch, the tick, a real picture or PDF, and the month; and sends the file only then', async () => {
    const { extractTimesheet } = await import('../src/books/manpowerExtract.js');
    let calls = 0;
    const fetcher = async () => { calls++; return { ok: true, status: 200, json: async () => ({ content: [{ type: 'tool_use', name: 'submit_days', input: { rows: [{ worker: 'T-001', date: '2026-08-02', hours: '8' }] } }] }) }; };
    const ok = { month: '2026-08', fileBase64: png, fileType: 'image/png', consent: true };
    await expect(extractTimesheet({ ...cfg, enabled: false }, ok, fetcher)).rejects.toThrow(/not switched on/);
    await expect(extractTimesheet(cfg, { ...ok, consent: false }, fetcher)).rejects.toThrow(/confirm/);
    await expect(extractTimesheet(cfg, { ...ok, fileType: 'text/html' }, fetcher)).rejects.toThrow(/PDF, PNG, JPG or WebP/);
    await expect(extractTimesheet(cfg, { ...ok, fileBase64: Buffer.from('not a picture').toString('base64') }, fetcher)).rejects.toThrow(/PDF, PNG, JPG or WebP/);
    await expect(extractTimesheet(cfg, { ...ok, month: 'soon' }, fetcher)).rejects.toThrow(/month/);
    expect(calls).toBe(0);
    expect(await extractTimesheet(cfg, ok, fetcher)).toEqual({ csv: 'T-001,2026-08-02,regular,8,', lines: 1, dropped: 0 });
    expect(calls).toBe(1);
    await expect(extractTimesheet(cfg, ok, async () => ({ ok: false, status: 500, json: async () => ({}) }))).rejects.toThrow(/could not read/);
  });
});
