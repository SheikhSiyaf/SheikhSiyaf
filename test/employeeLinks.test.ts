// Employee self-service by private link (db/migrations/0113, src/books/employeeLinks.ts): an employee sends an expense claim and asks
// for annual leave on a page of their own, without a password. Staff turn a sent claim into a draft claim or decline it; HR approves leave.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { app as appPool, as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as H from '../src/books/hrmService.js';
import * as L from '../src/books/employeeLinks.js';
import { buildServer } from '../src/api/server.js';
import { hashPassword } from '../src/auth/password.js';
import { createHash } from 'node:crypto';

let f: Fixture;
let server: FastifyInstance;
let emp: string, emp2: string, other: string, noProfile: string;
const sha = (s: string) => createHash('sha256').update(s).digest('base64url');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 1)]);
const png = () => ({ fileName: 'receipt.png', type: 'image/png', data: PNG.toString('base64') });
const mk = (c: typeof f.a, name: string, no: string) => as(c === f.b ? f.b.clientAccountant : f.staff, (db) => S.saveContact(db, c.id, { isEmployee: true, name, employeeNo: no, jobTitle: 'Staff' }));
const link = async (contact = emp) => (await as(f.staff, (db) => L.createLink(db, contact))).token;
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const line = (over: Record<string, unknown> = {}) => ({ date: day(-3), reason: 'Taxi to the client', accountId: f.a.rent, amount: '45.50', ...over });
const expire = async (token: string) => {
  const c = await owner.connect();
  try { await c.query("SET session_replication_role = 'replica'"); await c.query(`UPDATE employee_links SET expires_at = now() - interval '1 day' WHERE token_hash = $1`, [sha(token)]); await c.query("SET session_replication_role = 'origin'"); } finally { c.release(); }
};
const emails: Record<string, string> = {};

beforeAll(async () => {
  f = await seed();
  emp = await mk(f.a, 'Layla Al Qahtani', 'E-101');
  emp2 = await mk(f.a, 'Omar Hassan', 'E-102');
  noProfile = await mk(f.a, 'Newcomer', 'E-103');
  other = await mk(f.b, 'Other Company Employee', 'E-201');
  await as(f.staff, (db) => H.saveProfile(db, emp, { nationality: 'SA', joinDate: '2021-01-01', basic: '8000.00', housing: '2000.00' }));
  await as(f.staff, (db) => H.saveProfile(db, emp2, { nationality: 'EG', joinDate: '2024-03-01', basic: '5000.00', annualLeaveDays: 30 }));
  await as(f.b.clientAccountant, (db) => H.saveProfile(db, other, { nationality: 'SA', joinDate: '2022-01-01', basic: '5000.00' }));
  const hash = await hashPassword('pw-123456');
  for (const [k, id] of Object.entries({ viewer: f.a.clientViewer, accountant: f.a.clientAccountant, partner: f.partner })) {
    emails[k] = (await owner.query('UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING email', [hash, id])).rows[0].email;
  }
  server = buildServer({ pool: appPool, sessionSecret: 'test-secret' });
});
afterAll(async () => { await server.close(); });

describe('The link', () => {
  it('has a long secret, only its hash is kept, a new link stops the old one, and it can be stopped', async () => {
    const a = await link(), b = await link();
    expect(a).toMatch(/^[\w-]{43}$/);
    expect(await L.peek(appPool, a)).toBeNull();                 // the first one stopped when the second was made
    expect((await L.peek(appPool, b))!.employee).toBe('Layla Al Qahtani');
    const rows = (await owner.query('SELECT token_hash, revoked_at FROM employee_links WHERE contact_id = $1 ORDER BY created_at', [emp])).rows;
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.token_hash)).toEqual([sha(a), sha(b)]);
    expect(JSON.stringify(rows)).not.toContain(b);               // never the secret itself
    expect(await as(f.staff, (db) => L.listLinks(db, f.a.id))).toHaveLength(1);
    await as(f.staff, (db) => L.revokeLink(db, emp));
    expect(await L.peek(appPool, b)).toBeNull();
    expect(await as(f.staff, (db) => L.listLinks(db, f.a.id))).toHaveLength(0);
  });

  it('is refused for a person who is not an employee, who has no HR details, or who works for another company', async () => {
    const customer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Not staff' }));
    await expect(as(f.staff, (db) => L.createLink(db, customer))).rejects.toThrow(/not found/i);
    await expect(as(f.staff, (db) => L.createLink(db, noProfile))).rejects.toThrow(/HR details/);
    await expect(as(f.a.clientAccountant, (db) => L.createLink(db, other))).rejects.toThrow();
    await expect(as(f.a.clientViewer, (db) => L.createLink(db, emp))).rejects.toThrow();
  });

  it('a wrong, short, unknown, stopped or expired secret all look the same', async () => {
    const t = await link(emp2);
    expect(await L.peek(appPool, t)).not.toBeNull();
    for (const bad of ['', 'x', 'a'.repeat(43), 'a'.repeat(44), undefined, 42, `${t.slice(0, 42)}${t.endsWith('A') ? 'B' : 'A'}`]) expect(await L.peek(appPool, bad)).toBeNull();
    await expire(t);
    expect(await L.peek(appPool, t)).toBeNull();
    expect(await L.sendClaim(appPool, t, { lines: [line()] })).toBeNull();
    expect(await L.requestLeave(appPool, t, { startDate: day(10), endDate: day(12) })).toBeNull();
    expect(await L.cancelLeave(appPool, t, '00000000-0000-4000-8000-000000000000')).toBeNull();
  });

  it('stops working when the employee leaves', async () => {
    const t = await link(emp2);
    await owner.query(`UPDATE employee_profiles SET leaving_date = '2026-01-01', leaving_reason = 'resignation' WHERE contact_id = $1`, [emp2]);
    expect(await L.peek(appPool, t)).toBeNull();
    await owner.query(`UPDATE employee_profiles SET leaving_date = NULL, leaving_reason = NULL WHERE contact_id = $1`, [emp2]);
  });
});

describe('What the employee sees', () => {
  it('only their own claims and leave, the expense categories and cost centres of the company, and no one else\'s data', async () => {
    const t = await link(emp);
    const t2 = await link(emp2);
    await L.sendClaim(appPool, t, { lines: [line({ reason: 'Layla only' })] });
    await L.requestLeave(appPool, t2, { startDate: day(20), endDate: day(22), reason: 'Omar only' });
    const p = (await L.peek(appPool, t))!;
    const text = JSON.stringify(p);
    expect(text).not.toContain('Omar'); expect(text).not.toContain('Other Company');
    expect((p.claims as unknown[]).length).toBeGreaterThan(0);
    expect((p.leave as unknown[]).length).toBe(0);
    const cats = p.categories as { id: string }[];
    expect(cats.map((c) => c.id)).toContain(f.a.rent);
    expect(cats.every((c) => c.id !== f.a.sales && c.id !== f.a.cash)).toBe(true);   // expenses only
    expect((p.costCentres as { id: string }[]).map((c) => c.id).sort()).toEqual([f.a.headOffice, f.a.branch1].sort());
    // no pay data: look for the words and the salary figure as a number, not inside the random ids (a UUID can hold '8000' by chance)
    expect(text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '')).not.toMatch(/basic|salary|iban|\b8000(\.\d\d)?\b/i);
  });

  it('the leave balance on the page is the same as the one HR sees', async () => {
    const t = await link(emp2);
    const p = (await L.peek(appPool, t))!;
    const e = await as(f.staff, (db) => H.employee(db, emp2));
    const hr = await as(f.staff, (db) => H.leaveBalance(db, e, p.today as string));
    expect((p.balance as { balance: number }).balance).toBe(hr.balance);
    expect((p.balance as { earned: number }).earned).toBe(hr.earned);
    expect((p.balance as { perYear: number }).perYear).toBe(30);
  });
});

describe('Sending a claim', () => {
  it('saves the lines, the note and the receipt as a new claim of that employee, and nothing is posted', async () => {
    const t = await link(emp);
    const before = (await owner.query('SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1', [f.a.id])).rows[0].n;
    const id = await L.sendClaim(appPool, t, { note: 'Client visit', lines: [line(), line({ reason: 'Parking', amount: '12.00', costCentreId: f.a.branch1, date: day(-2) })], receipt: png() });
    expect(id).toBeTruthy();
    const s = (await owner.query('SELECT status, contact_id, note FROM employee_claim_submissions WHERE id = $1', [id])).rows[0];
    expect(s).toMatchObject({ status: 'new', contact_id: emp, note: 'Client visit' });
    const lines = (await owner.query('SELECT reason, amount::text AS a, cost_centre_id FROM employee_claim_lines WHERE submission_id = $1 ORDER BY line_no', [id])).rows;
    expect(lines.map((l) => [l.reason, l.a, l.cost_centre_id])).toEqual([['Taxi to the client', '45.50', null], ['Parking', '12.00', f.a.branch1]]);
    expect((await owner.query('SELECT size_bytes FROM employee_claim_receipts WHERE submission_id = $1', [id])).rows[0].size_bytes).toBe(PNG.length);
    expect((await owner.query('SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1', [f.a.id])).rows[0].n).toBe(before);
  });

  it('refuses nothing to claim, too many lines, bad dates, amounts, reasons, categories and cost centres of another company', async () => {
    const t = await link(emp);
    const go = (lines: unknown[], extra: object = {}) => L.sendClaim(appPool, t, { lines, ...extra });
    await expect(go([])).rejects.toThrow(/at least one/i);
    await expect(go(Array.from({ length: 31 }, () => line()))).rejects.toThrow(/30/);
    await expect(go([line({ date: 'soon' })])).rejects.toThrow(/valid date/i);
    await expect(go([line({ date: day(5) })])).rejects.toThrow(/future/i);
    await expect(go([line({ date: day(-400) })])).rejects.toThrow(/year old/i);
    for (const amount of ['0', '0.00', '-5', '1.234', 'abc', '', '1e3']) await expect(go([line({ amount })]), `amount ${amount}`).rejects.toThrow();
    await expect(go([line({ reason: '   ' })])).rejects.toThrow(/what it was for/i);
    await expect(go([line({ accountId: 'nope' })])).rejects.toThrow(/category/i);
    await expect(go([line({ accountId: f.a.sales })])).rejects.toThrow(/expense category/i);       // not an expense account
    await expect(go([line({ accountId: f.b.rent })])).rejects.toThrow(/expense category/i);        // another company's
    await expect(go([line({ costCentreId: f.b.headOffice })])).rejects.toThrow(/cost centre/i);
    expect((await owner.query(`SELECT count(*)::int AS n FROM employee_claim_submissions s WHERE s.contact_id = $1 AND s.note IS NULL AND NOT EXISTS (SELECT 1 FROM employee_claim_lines l WHERE l.submission_id = s.id)`, [emp])).rows[0].n).toBe(0);   // nothing half saved
  });

  it('checks the receipt: a real PDF or photo, up to 5 MB', async () => {
    const t = await link(emp);
    const go = (receipt: unknown) => L.sendClaim(appPool, t, { lines: [line()], receipt: receipt as never });
    await expect(go({ fileName: 'x.png', type: 'image/png', data: Buffer.from('not a picture').toString('base64') })).rejects.toThrow(/PDF or a photo/);
    await expect(go({ fileName: 'x.exe', type: 'application/octet-stream', data: PNG.toString('base64') })).rejects.toThrow(/PDF or a photo/);
    await expect(go({ fileName: 'x.pdf', type: 'application/pdf', data: PNG.toString('base64') })).rejects.toThrow(/PDF or a photo/);   // wrong inside
    await expect(go({ fileName: 'big.png', type: 'image/png', data: Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]).toString('base64') })).rejects.toThrow(/5 MB/);
    expect(await go({ fileName: 'ok.pdf', type: 'application/pdf', data: Buffer.from('%PDF-1.4 test').toString('base64') })).toBeTruthy();
  });

  it('limits how many claims one link sends in a day', async () => {
    const t = await link(emp2);
    const before = (await owner.query(`SELECT count(*)::int AS n FROM employee_claim_submissions WHERE contact_id = $1`, [emp2])).rows[0].n;
    for (let i = before; i < 20; i++) await L.sendClaim(appPool, t, { lines: [line()] });
    await expect(L.sendClaim(appPool, t, { lines: [line()] })).rejects.toThrow(/many claims/);
  });
});

describe('Annual leave', () => {
  it('a request is saved as requested for HR to decide; HR approves it and the balance on the page falls', async () => {
    const t = await link(emp);
    const before = (await L.peek(appPool, t))!;
    const id = (await L.requestLeave(appPool, t, { startDate: day(-12), endDate: day(-8), reason: 'Family trip' }))!;
    const r = (await owner.query('SELECT kind, status, days, reason, created_by FROM leave_requests WHERE id = $1', [id])).rows[0];
    expect(r).toMatchObject({ kind: 'annual', status: 'requested', days: 5, reason: 'Family trip' });
    expect(((await L.peek(appPool, t))!.balance as { taken: number }).taken).toBe((before.balance as { taken: number }).taken);   // not taken until approved
    await as(f.staff, (db) => H.decideLeave(db, id, 'approved'));
    const after = (await L.peek(appPool, t))!;
    expect((after.balance as { taken: number }).taken).toBe((before.balance as { taken: number }).taken + 5);
    expect((after.balance as { balance: number }).balance).toBeCloseTo((before.balance as { balance: number }).balance - 5, 2);
    expect((after.leave as { id: string; status: string }[]).find((x) => x.id === id)!.status).toBe('approved');
  });

  it('refuses the last day before the first, before they joined, too long, too far back or ahead, and days already taken', async () => {
    const t = await link(emp2);
    const ask = (startDate: string, endDate: string) => L.requestLeave(appPool, t, { startDate, endDate });
    await expect(ask(day(12), day(10))).rejects.toThrow(/before the first/i);
    await expect(ask('2023-01-01', '2023-01-05')).rejects.toThrow();                      // before the join date and long ago
    await expect(ask(day(10), day(80))).rejects.toThrow(/60 days/);
    await expect(ask(day(-60), day(-58))).rejects.toThrow(/month ago/i);
    await expect(ask(day(900), day(902))).rejects.toThrow(/too far/i);
    await expect(ask('not a date', day(3))).rejects.toThrow(/last day/i);
    await ask(day(40), day(42));
    await expect(ask(day(42), day(44))).rejects.toThrow(/already has leave/);
  });

  it('the same request sent many times at once is saved once', async () => {
    const t = await link(emp);
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => L.requestLeave(appPool, t, { startDate: day(200), endDate: day(202) })));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await owner.query(`SELECT count(*)::int AS n FROM leave_requests WHERE contact_id = $1 AND start_date = $2`, [emp, day(200)])).rows[0].n).toBe(1);
  });

  it('the employee can take back a request nobody has decided, and only their own', async () => {
    const t = await link(emp), t2 = await link(emp2);
    const id = (await L.requestLeave(appPool, t, { startDate: day(60), endDate: day(61) }))!;
    expect(await L.cancelLeave(appPool, t2, id)).toBe(false);                                // someone else's
    expect((await owner.query('SELECT status FROM leave_requests WHERE id = $1', [id])).rows[0].status).toBe('requested');
    expect(await L.cancelLeave(appPool, t, id)).toBe(true);
    expect((await owner.query('SELECT status FROM leave_requests WHERE id = $1', [id])).rows[0].status).toBe('cancelled');
    expect(await L.cancelLeave(appPool, t, id)).toBe(false);                                 // already closed
    const approved = (await L.requestLeave(appPool, t, { startDate: day(70), endDate: day(71) }))!;
    await as(f.staff, (db) => H.decideLeave(db, approved, 'approved'));
    expect(await L.cancelLeave(appPool, t, approved)).toBe(false);                           // decided: HR's to change
    expect(await L.cancelLeave(appPool, t, 'not an id')).toBe(false);
  });
});

describe('What staff do with a sent claim', () => {
  const fresh = async (over: Record<string, unknown> = {}) => (await L.sendClaim(appPool, await link(emp), { note: 'Conference', lines: [line(), line({ reason: 'Hotel', amount: '300.00', costCentreId: f.a.headOffice })], receipt: png(), ...over }))!;

  it('becomes an ordinary draft claim of the employee, with the lines, the receipt and no VAT yet', async () => {
    const id = await fresh();
    const list = await as(f.staff, (db) => L.listSubmissions(db, f.a.id));
    const mine = list.find((x) => x.id === id)!;
    expect(mine).toMatchObject({ employeeName: 'Layla Al Qahtani', total: '345.50', status: 'new' });
    expect((mine.receipt as { fileName: string }).fileName).toBe('receipt.png');
    const doc = await as(f.staff, (db) => L.convertSubmission(db, id));
    const d = (await owner.query('SELECT type, status, contact_id, gross_total::text AS g, vat_total::text AS v, notes FROM documents WHERE id = $1', [doc])).rows[0];
    expect(d).toMatchObject({ type: 'claim', status: 'draft', contact_id: emp, g: '345.50', v: '0.00', notes: 'Conference' });
    const lines = (await owner.query('SELECT description, account_id, cost_centre_id, vat_code, net_amount::text AS n FROM document_lines WHERE document_id = $1 ORDER BY line_no', [doc])).rows;
    expect(lines.map((l) => [l.description.slice(13), l.n, l.vat_code, l.cost_centre_id])).toEqual([['Taxi to the client', '45.50', 'out_of_scope', null], ['Hotel', '300.00', 'out_of_scope', f.a.headOffice]]);
    expect((await owner.query(`SELECT count(*)::int AS n FROM attachments a JOIN attachment_files x ON x.attachment_id = a.id WHERE a.document_id = $1 AND a.file_name = 'receipt.png'`, [doc])).rows[0].n).toBe(1);
    expect((await owner.query('SELECT status, document_id FROM employee_claim_submissions WHERE id = $1', [id])).rows[0]).toMatchObject({ status: 'converted', document_id: doc });
    await expect(as(f.staff, (db) => L.convertSubmission(db, id))).rejects.toThrow(/already been dealt with/);
    await expect(as(f.staff, (db) => L.declineSubmission(db, id, 'too late'))).rejects.toThrow(/already been dealt with/);
    // The employee sees what became of it, and the draft goes through the usual claim steps.
    const seen = ((await L.peek(appPool, await link(emp)))!.claims as { id: string; status: string; claimStatus: string }[]).find((c) => c.id === id)!;
    expect(seen).toMatchObject({ status: 'converted', claimStatus: 'draft' });
    await as(f.a.clientAccountant, (db) => S.submitClaim(db, doc));
    expect((await owner.query('SELECT status, submitted_by FROM documents WHERE id = $1', [doc])).rows[0]).toMatchObject({ status: 'submitted', submitted_by: f.a.clientAccountant });
  });

  it('can be declined with a reason the employee then sees', async () => {
    const id = await fresh();
    await expect(as(f.staff, (db) => L.declineSubmission(db, id, '  '))).rejects.toThrow(/why/i);
    await as(f.staff, (db) => L.declineSubmission(db, id, 'Please attach the invoice'));
    const seen = ((await L.peek(appPool, await link(emp)))!.claims as { id: string; status: string; declineReason: string }[]).find((c) => c.id === id)!;
    expect(seen).toMatchObject({ status: 'declined', declineReason: 'Please attach the invoice' });
    await expect(as(f.staff, (db) => L.convertSubmission(db, id))).rejects.toThrow(/already been dealt with/);
  });

  it('the receipt can be opened by staff, and a sent claim is never changed or deleted', async () => {
    const id = await fresh();
    const r = await as(f.staff, (db) => L.receiptFile(db, id));
    expect(r.contentType).toBe('image/png'); expect(r.bytes.equals(PNG)).toBe(true);
    for (const sql of [`UPDATE employee_claim_lines SET amount = 1 WHERE submission_id = $1`, `DELETE FROM employee_claim_lines WHERE submission_id = $1`,
      `UPDATE employee_claim_receipts SET file_name = 'x' WHERE submission_id = $1`, `DELETE FROM employee_claim_submissions WHERE id = $1`, `UPDATE employee_claim_submissions SET note = 'changed' WHERE id = $1`]) {
      await expect(owner.query(sql, [id]), sql).rejects.toThrow(/never|not changed/i);
    }
  });
});

describe('Separation, roles and the audit log', () => {
  it('another company sees none of it, and a viewer cannot deal with a claim', async () => {
    const id = (await L.sendClaim(appPool, await link(emp), { lines: [line()] }))!;
    expect(await as(f.b.clientAccountant, (db) => L.listSubmissions(db, f.a.id, 'all'))).toEqual([]);
    await expect(as(f.b.clientAccountant, (db) => L.convertSubmission(db, id))).rejects.toThrow(/not found/i);
    await expect(as(f.b.clientAccountant, (db) => L.declineSubmission(db, id, 'x'))).rejects.toThrow(/not found/i);
    await expect(as(f.b.clientAccountant, (db) => L.receiptFile(db, id))).rejects.toThrow(/not found/i);
    await expect(as(f.a.clientViewer, (db) => L.convertSubmission(db, id))).rejects.toThrow();
    await expect(as(f.a.clientViewer, (db) => L.declineSubmission(db, id, 'x'))).rejects.toThrow();
    expect((await owner.query('SELECT status FROM employee_claim_submissions WHERE id = $1', [id])).rows[0].status).toBe('new');
    expect(await as(f.b.clientAccountant, (db) => L.listLinks(db, f.a.id))).toEqual([]);
  });

  it('links and sent claims are in the audit log, and the receipt picture never is', async () => {
    const n = async (t: string) => (await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE table_name = $1`, [t])).rows[0].n;
    expect(await n('employee_links')).toBeGreaterThan(0);
    expect(await n('employee_claim_submissions')).toBeGreaterThan(0);
    expect(await n('employee_claim_lines')).toBeGreaterThan(0);
    expect(await n('employee_claim_receipts')).toBe(0);
    expect((await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE detail::text LIKE '%' || $1 || '%'`, [PNG.toString('base64').slice(0, 20)])).rows[0].n).toBe(0);
  });
});

describe('Through the server', () => {
  const login = async (who: string) => String((await server.inject({ method: 'POST', url: '/api/login', payload: { email: emails[who], password: 'pw-123456' } })).headers['set-cookie']).split(';')[0]!;

  it('the public page needs no sign-in, and a wrong secret is a plain 404 that looks the same every time', async () => {
    const t = await link(emp);
    const ok = await server.inject({ method: 'GET', url: `/api/public/employee/${t}` });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().employee).toBe('Layla Al Qahtani');
    const a = await server.inject({ method: 'GET', url: `/api/public/employee/${'a'.repeat(43)}` });
    const b = await server.inject({ method: 'GET', url: `/api/public/employee/short` });
    expect([a.statusCode, b.statusCode]).toEqual([404, 404]);
    expect(a.body).toBe(b.body);
    const c = await server.inject({ method: 'POST', url: `/api/public/employee/${'a'.repeat(43)}/claim`, payload: { lines: [line()] } });
    expect(c.statusCode).toBe(404);
  });

  it('sends a claim and a leave request, and shows a plain error with its Arabic key for a bad one', async () => {
    const t = await link(emp);
    const sent = await server.inject({ method: 'POST', url: `/api/public/employee/${t}/claim`, payload: { note: 'Via the page', lines: [line()], receipt: png() } });
    expect(sent.statusCode).toBe(200);
    const bad = await server.inject({ method: 'POST', url: `/api/public/employee/${t}/claim`, payload: { lines: [line({ amount: '0' })] } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ key: 'err.claimAmount' });
    const leave = await server.inject({ method: 'POST', url: `/api/public/employee/${t}/leave`, payload: { startDate: day(100), endDate: day(103), reason: 'Rest' } });
    expect(leave.statusCode).toBe(200);
    const again = await server.inject({ method: 'POST', url: `/api/public/employee/${t}/leave`, payload: { startDate: day(102), endDate: day(105) } });
    expect(again.json()).toMatchObject({ key: 'err.leaveOverlap' });
    const cancel = await server.inject({ method: 'POST', url: `/api/public/employee/${t}/leave/${leave.json().id}/cancel` });
    expect(cancel.json()).toEqual({ cancelled: true });
  });

  it('staff routes need the right access: a viewer cannot make a link or deal with a claim, a person with access can', async () => {
    const viewer = await login('viewer'), staff = await login('partner');
    expect((await server.inject({ method: 'POST', url: `/api/employees/${emp}/link`, headers: { cookie: viewer } })).statusCode).toBe(403);
    expect((await server.inject({ method: 'GET', url: `/api/companies/${f.a.id}/hr/employee-links`, headers: { cookie: viewer } })).statusCode).toBe(200);   // may look
    const made = await server.inject({ method: 'POST', url: `/api/employees/${emp}/link`, headers: { cookie: staff } });
    expect(made.statusCode).toBe(200);
    expect(made.json().path).toMatch(/^\/e\/[\w-]{43}$/);
    const id = (await L.sendClaim(appPool, made.json().token, { lines: [line()] }))!;
    expect((await server.inject({ method: 'POST', url: `/api/employee-claims/${id}/convert`, headers: { cookie: viewer } })).statusCode).toBe(403);
    const list = await server.inject({ method: 'GET', url: `/api/companies/${f.a.id}/employee-claims`, headers: { cookie: staff } });
    expect(list.statusCode).toBe(200);
    expect(list.json().some((x: { id: string }) => x.id === id)).toBe(true);
    expect((await server.inject({ method: 'POST', url: `/api/employee-claims/${id}/convert`, headers: { cookie: staff } })).statusCode).toBe(200);
    expect((await server.inject({ method: 'GET', url: `/api/employee-claims/${id}/receipt`, headers: { cookie: staff } })).statusCode).toBe(404);   // none was attached
    expect((await server.inject({ method: 'POST', url: `/api/employees/${emp}/link/revoke`, headers: { cookie: staff } })).statusCode).toBe(200);
  });
});
