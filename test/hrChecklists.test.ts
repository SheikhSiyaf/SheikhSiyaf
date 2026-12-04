// Onboarding and offboarding checklists (db/migrations/0117, src/books/hrChecklists.ts): the standard list, starting one for an employee with
// due dates counted from the start date, ticking tasks, own tasks, and the separation between companies and roles.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as C from '../src/books/hrChecklists.js';

let f: Fixture;
let emp: string, emp2: string, other: string, notEmployee: string;
const staff = <T>(fn: (db: Parameters<Parameters<typeof as>[1]>[0]) => Promise<T>) => as(f.staff, fn);
const mk = (c: typeof f.a, name: string, isEmployee = true) => as(c === f.b ? f.b.clientAccountant : f.staff, (db) => S.saveContact(db, c.id, { isEmployee, isCustomer: !isEmployee, name, employeeNo: isEmployee ? `E-${name}` : undefined, jobTitle: 'Staff' }));

beforeAll(async () => {
  f = await seed();
  emp = await mk(f.a, 'Check One'); emp2 = await mk(f.a, 'Check Two'); other = await mk(f.b, 'Check Other'); notEmployee = await mk(f.a, 'Not Staff', false);
});

describe('the standard list', () => {
  it('starts with sensible tasks in English and Arabic, and the company can add and archive its own', async () => {
    const on = await staff((db) => C.templates(db, f.a.id, 'onboarding'));
    expect(on.length).toBeGreaterThanOrEqual(8);
    expect(on.every((t) => t.titleAr)).toBe(true);
    const off = await staff((db) => C.templates(db, f.a.id, 'offboarding'));
    expect(off.some((t) => /settlement/i.test(t.title))).toBe(true);
    expect((await staff((db) => C.templates(db, f.a.id, 'onboarding'))).length).toBe(on.length);   // read twice: seeded once
    const id = await staff((db) => C.saveTemplate(db, f.a.id, { kind: 'onboarding', title: 'Safety shoes', titleAr: 'حذاء السلامة', dueDays: 2 }));
    const t = (await staff((db) => C.templates(db, f.a.id, 'onboarding'))).find((x) => x.id === id)!;
    expect(t).toMatchObject({ title: 'Safety shoes', dueDays: 2, status: 'active' });
    await staff((db) => C.saveTemplate(db, f.a.id, { id, title: 'Safety shoes', dueDays: 2, archived: true }));
    expect((await staff((db) => C.templates(db, f.a.id, 'onboarding'))).find((x) => x.id === id)!.status).toBe('archived');
  });
  it('refuses a made-up kind, an empty name and silly day counts', async () => {
    await expect(staff((db) => C.templates(db, f.a.id, 'weird'))).rejects.toThrow(/onboarding or offboarding/);
    await expect(staff((db) => C.saveTemplate(db, f.a.id, { kind: 'onboarding', title: '  ' }))).rejects.toThrow(/name/);
    await expect(staff((db) => C.saveTemplate(db, f.a.id, { kind: 'onboarding', title: 'X', dueDays: 9999 }))).rejects.toThrow(/between/);
  });
});

describe('starting and ticking', () => {
  it('copies the active tasks with due dates from the start date; an archived task is not copied; one checklist per kind', async () => {
    const id = await staff((db) => C.start(db, f.a.id, { employeeId: emp, kind: 'onboarding', startDate: '2026-12-01' }));
    const mine = (await staff((db) => C.ofEmployee(db, f.a.id, emp)))[0]!;
    expect(mine.id).toBe(id);
    expect(mine.items.find((i: { title: string }) => /Probation/.test(i.title)).dueDate).toBe('2027-03-01');   // 90 days after the start
    expect(mine.items.find((i: { title: string }) => /Bank IBAN/.test(i.title)).dueDate).toBe('2026-12-04');
    expect(mine.items.some((i: { title: string }) => i.title === 'Safety shoes')).toBe(false);
    await expect(staff((db) => C.start(db, f.a.id, { employeeId: emp, kind: 'onboarding', startDate: '2026-12-01' }))).rejects.toThrow(/already has/);
    const off = await staff((db) => C.start(db, f.a.id, { employeeId: emp, kind: 'offboarding', startDate: '2027-06-30' }));
    expect(off).not.toBe(id);
    const handover = (await staff((db) => C.ofEmployee(db, f.a.id, emp))).find((l: { kind: string }) => l.kind === 'offboarding')!.items.find((i: { title: string }) => /Handover/.test(i.title));
    expect(handover.dueDate).toBe('2027-06-27');   // before the last day
  });
  it('ticking records who and when; the caller cannot choose either; unticking clears them; a note stays unless changed', async () => {
    const list = (await staff((db) => C.ofEmployee(db, f.a.id, emp)))[0]!;
    const item = list.items[0];
    await staff((db) => C.setItem(db, f.a.id, { itemId: item.id, done: true, note: 'Seen' }));
    let now = (await staff((db) => C.ofEmployee(db, f.a.id, emp)))[0]!.items[0];
    expect(now.done).toBe(true); expect(now.note).toBe('Seen'); expect(now.doneBy).toBeTruthy();
    const firstAt = now.doneAt;
    await staff((db) => C.setItem(db, f.a.id, { itemId: item.id, done: true }));   // ticking again changes nothing
    now = (await staff((db) => C.ofEmployee(db, f.a.id, emp)))[0]!.items[0];
    expect(now.doneAt).toEqual(firstAt); expect(now.note).toBe('Seen');
    // the database sets done_by itself even if a caller tries to write someone else
    await expect(as(f.staff, (db) => db.query(`UPDATE hr_checklist_items SET done_by = $2 WHERE id = $1`, [item.id, f.partner]))).resolves.toBeDefined();
    expect((await owner.query('SELECT done_by FROM hr_checklist_items WHERE id = $1', [item.id])).rows[0].done_by).not.toBe(f.partner);
    await staff((db) => C.setItem(db, f.a.id, { itemId: item.id, done: false }));
    now = (await staff((db) => C.ofEmployee(db, f.a.id, emp)))[0]!.items[0];
    expect(now.done).toBe(false); expect(now.doneBy).toBeNull();
  });
  it('shows progress and what is overdue in the list; an own task can be added', async () => {
    await staff((db) => C.start(db, f.a.id, { employeeId: emp2, kind: 'onboarding', startDate: '2020-01-01' }));
    const l = (await staff((db) => C.list(db, f.a.id, 'onboarding'))).find((x) => x.employeeId === emp2)!;
    expect(l.total).toBeGreaterThanOrEqual(8); expect(l.done).toBe(0); expect(l.overdue).toBe(l.total);   // long ago: everything is late
    const id = await staff((db) => C.addItem(db, f.a.id, { checklistId: l.id, title: 'Parking card', dueDate: '2099-01-01' }));
    const items = (await staff((db) => C.ofEmployee(db, f.a.id, emp2)))[0]!.items;
    expect(items[items.length - 1]).toMatchObject({ id, title: 'Parking card', overdue: false });
    await expect(staff((db) => C.addItem(db, f.a.id, { checklistId: l.id, title: '' }))).rejects.toThrow(/name/);
  });
  it('refuses someone who is not an employee, a bad date, and an employee of another company', async () => {
    await expect(staff((db) => C.start(db, f.a.id, { employeeId: notEmployee, kind: 'onboarding', startDate: '2026-12-01' }))).rejects.toThrow(/Choose the employee/);
    await expect(staff((db) => C.start(db, f.a.id, { employeeId: other, kind: 'onboarding', startDate: '2026-12-01' }))).rejects.toThrow();
    const e3 = await mk(f.a, 'Check Three');
    await expect(staff((db) => C.start(db, f.a.id, { employeeId: e3, kind: 'onboarding', startDate: 'tomorrow' }))).rejects.toThrow(/date/i);
  });
});

describe('who sees and changes what', () => {
  it('another company sees none of it and cannot tick it; a viewer can read but not change', async () => {
    await as(f.b.clientAccountant, (db) => C.start(db, f.b.id, { employeeId: other, kind: 'onboarding', startDate: '2026-12-01' }));
    const bList = await as(f.b.clientAccountant, (db) => C.list(db, f.b.id, 'onboarding'));
    expect(bList.map((x) => x.employeeId)).toEqual([other]);
    expect((await as(f.b.clientAccountant, (db) => C.list(db, f.a.id, 'onboarding'))).length).toBe(0);   // company A's rows are invisible to B
    const aItem = (await staff((db) => C.ofEmployee(db, f.a.id, emp)))[0]!.items[0];
    await expect(as(f.b.clientAccountant, (db) => C.setItem(db, f.b.id, { itemId: aItem.id, done: true }))).rejects.toThrow(/access/);
    expect((await staff((db) => C.templates(db, f.a.id, 'onboarding'))).length).toBeGreaterThan(0);
    await expect(as(f.a.clientViewer, (db) => C.setItem(db, f.a.id, { itemId: aItem.id, done: true }))).rejects.toThrow(/access/);
    expect((await as(f.a.clientViewer, (db) => C.ofEmployee(db, f.a.id, emp)))[0]!.items.length).toBeGreaterThan(0);
  });
  it('tasks are never deleted and a task cannot move to another company\'s checklist', async () => {
    const aItem = (await staff((db) => C.ofEmployee(db, f.a.id, emp)))[0]!.items[0];
    await expect(as(f.staff, (db) => db.query('DELETE FROM hr_checklist_items WHERE id = $1', [aItem.id]))).rejects.toThrow();
    const bList = (await as(f.b.clientAccountant, (db) => C.list(db, f.b.id, 'onboarding')))[0]!;
    await expect(owner.query('UPDATE hr_checklist_items SET checklist_id = $2 WHERE id = $1', [aItem.id, bList.id])).rejects.toThrow(/stays on its checklist|different company/);
  });
});

describe('Deep check: two at once and the audit trail', () => {
  it('five simultaneous starts for one employee make exactly one checklist', async () => {
    const e = await mk(f.a, 'Race Hire');
    const res = await Promise.allSettled(Array.from({ length: 5 }, () => as(f.staff, (db) => C.start(db, f.a.id, { employeeId: e, kind: 'onboarding', startDate: '2026-12-01' }))));
    expect(res.filter((r) => r.status === 'fulfilled').length).toBe(1);
    expect((await owner.query('SELECT count(*)::int AS n FROM hr_checklists WHERE employee_id = $1', [e])).rows[0].n).toBe(1);
    const items = (await owner.query('SELECT count(*)::int AS n FROM hr_checklist_items i JOIN hr_checklists l ON l.id = i.checklist_id WHERE l.employee_id = $1', [e])).rows[0].n;
    const active = (await staff((db) => C.templates(db, f.a.id, 'onboarding'))).filter((t) => t.status === 'active').length;
    expect(items).toBe(active);   // the losers did not leave half a list behind
  });
  it('starting, ticking and archiving are written to the audit log', async () => {
    for (const t of ['hr_checklists', 'hr_checklist_items', 'hr_checklist_templates']) {
      expect((await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE table_name = $1`, [t])).rows[0].n).toBeGreaterThan(0);
    }
  });
});
