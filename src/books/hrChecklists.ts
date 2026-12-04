// HRM onboarding and offboarding checklists (db/migrations/0117_hr_checklists.sql). Not the checklist beside the bell (checklistService.ts). Tasks only: nothing here posts to the ledger or touches payroll.
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
const notFound = (): never => { throw new HttpError(404, 'Not found.', 'err.notFound'); };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const KINDS = ['onboarding', 'offboarding'];
const kindOf = (k: unknown) => (KINDS.includes(String(k)) ? String(k) : bad('Choose onboarding or offboarding.', 'err.checkKind'));
const text = (v: unknown, max: number) => { const s = String(v ?? '').trim(); if (s.length > max) bad('That text is too long.', 'err.checkLong'); return s || null; };
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

// The standard lists a company starts with. They are ordinary rows the company edits; due_days counts from the start date.
// The titles are plain tasks, not legal advice: the company decides what applies to it.
const DEFAULTS: Record<string, [string, string, number][]> = {
  onboarding: [
    ['Signed employment contract on file', 'عقد العمل الموقّع في الملف', 0],
    ['Copy of national ID or Iqama', 'صورة الهوية الوطنية أو الإقامة', 0],
    ['Passport copy and work permit (non-Saudi)', 'صورة الجواز ورخصة العمل (لغير السعوديين)', 0],
    ['HR details complete in the system', 'اكتمال بيانات الموظف في النظام', 0],
    ['Bank IBAN for salary', 'رقم الآيبان لتحويل الراتب', 3],
    ['Laptop, phone and system access', 'الحاسوب والجوال وصلاحيات النظام', 1],
    ['First-day induction and policies read', 'تعريف اليوم الأول والاطلاع على السياسات', 1],
    ['Social insurance (GOSI) registration', 'التسجيل في التأمينات الاجتماعية', 7],
    ['Health insurance enrolment', 'التسجيل في التأمين الصحي', 7],
    ['Probation review', 'تقييم فترة التجربة', 90],
  ],
  offboarding: [
    ['Resignation or termination letter on file', 'خطاب الاستقالة أو إنهاء الخدمة في الملف', 0],
    ['Handover of work and files', 'تسليم العمل والملفات', -3],
    ['Return laptop, phone, keys and cards', 'إعادة الحاسوب والجوال والمفاتيح والبطاقات', 0],
    ['Remove system and bank access', 'إلغاء صلاحيات النظام والبنك', 0],
    ['Loans and advances settled', 'تسوية القروض والسلف', 0],
    ['Annual leave balance taken or paid', 'استنفاد رصيد الإجازة السنوية أو صرفه', 0],
    ['Final settlement worked out and paid', 'احتساب المستحقات النهائية وصرفها', 0],
    ['Experience certificate given', 'تسليم شهادة الخبرة', 3],
    ['Social and health insurance updated', 'تحديث التأمينات الاجتماعية والصحية', 7],
  ],
};

export interface Template { id: string; kind: string; title: string; titleAr: string | null; dueDays: number; status: string }

export async function templates(db: Db, companyId: string, kind: unknown): Promise<Template[]> {
  const k = kindOf(kind);
  const read = async () => (await db.query(
    `SELECT id, kind, title, title_ar AS "titleAr", due_days AS "dueDays", status FROM hr_checklist_templates WHERE company_id = $1 AND kind = $2 ORDER BY sort_order, created_at, id`, [companyId, k])).rows as Template[];
  let rows = await read();
  if (rows.length === 0) {
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`hr-checklist-seed-${companyId}-${k}`]);
    if ((await read()).length === 0) {
      let i = 0;
      for (const [title, titleAr, days] of DEFAULTS[k]!) {
        await db.query('INSERT INTO hr_checklist_templates (company_id, kind, title, title_ar, due_days, sort_order) VALUES ($1,$2,$3,$4,$5,$6)', [companyId, k, title, titleAr, days, i += 10]);
      }
    }
    rows = await read();
  }
  return rows;
}

export async function saveTemplate(db: Db, companyId: string, x: { id?: string; kind?: unknown; title?: unknown; titleAr?: unknown; dueDays?: unknown; archived?: unknown }): Promise<string> {
  const title = text(x.title, 120) ?? bad('Give the task a name.', 'err.checkTitle');
  const days = Number(x.dueDays ?? 0);
  if (!Number.isInteger(days) || days < -365 || days > 365) bad('Days must be a whole number between -365 and 365.', 'err.checkDays');
  if (x.id) {
    const { rowCount } = await db.query(`UPDATE hr_checklist_templates SET title = $3, title_ar = $4, due_days = $5, status = $6 WHERE id = $1 AND company_id = $2`,
      [x.id, companyId, title, text(x.titleAr, 120), days, x.archived ? 'archived' : 'active']);
    if (!rowCount) notFound();
    return x.id;
  }
  const k = kindOf(x.kind);
  await templates(db, companyId, k);   // the standard list exists before an own task is added to it
  const max = (await db.query('SELECT coalesce(max(sort_order), 0) AS m FROM hr_checklist_templates WHERE company_id = $1 AND kind = $2', [companyId, k])).rows[0].m as number;
  return (await db.query('INSERT INTO hr_checklist_templates (company_id, kind, title, title_ar, due_days, sort_order) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
    [companyId, k, title, text(x.titleAr, 120), days, max + 10])).rows[0].id;
}

/** The checklists of a company (one row each, with how far they are), newest first. */
export async function list(db: Db, companyId: string, kind: unknown) {
  const k = kindOf(kind);
  return (await db.query(
    `SELECT l.id, l.employee_id AS "employeeId", c.name, c.name_ar AS "nameAr", l.kind, l.start_date::text AS "startDate",
            count(i.id)::int AS total, count(i.done_at)::int AS done,
            count(i.id) FILTER (WHERE i.done_at IS NULL AND i.due_date < current_date)::int AS overdue
       FROM hr_checklists l JOIN contacts c ON c.id = l.employee_id LEFT JOIN hr_checklist_items i ON i.checklist_id = l.id
      WHERE l.company_id = $1 AND l.kind = $2 GROUP BY l.id, c.name, c.name_ar ORDER BY l.start_date DESC, l.created_at DESC`, [companyId, k])).rows;
}

/** Both checklists of one employee, with their tasks. */
export async function ofEmployee(db: Db, companyId: string, employeeId: string) {
  const lists = (await db.query(`SELECT id, kind, start_date::text AS "startDate" FROM hr_checklists WHERE company_id = $1 AND employee_id = $2 ORDER BY kind`, [companyId, employeeId])).rows;
  for (const l of lists) {
    l.items = (await db.query(
      `SELECT i.id, i.title, i.title_ar AS "titleAr", i.due_date::text AS "dueDate", i.done_at IS NOT NULL AS done, i.done_at AS "doneAt", u.full_name AS "doneBy", i.note,
              (i.done_at IS NULL AND i.due_date < current_date) AS overdue
         FROM hr_checklist_items i LEFT JOIN users u ON u.id = i.done_by WHERE i.checklist_id = $1 ORDER BY i.sort_order, i.created_at, i.id`, [l.id])).rows;
  }
  return lists;
}

/** Start a checklist: the company's active standard tasks are copied for this employee with due dates counted from the start date. */
export async function start(db: Db, companyId: string, x: { employeeId?: string; kind?: unknown; startDate?: unknown }): Promise<string> {
  const k = kindOf(x.kind);
  if (!x.employeeId) bad('Choose the employee.', 'err.employee');
  const startDate = String(x.startDate ?? '');
  if (!DATE.test(startDate) || Number.isNaN(Date.parse(startDate))) bad('Enter the date.', 'err.date');
  const emp = (await db.query('SELECT 1 FROM contacts WHERE id = $1 AND company_id = $2 AND is_employee', [x.employeeId, companyId])).rows[0];
  if (!emp) bad('Choose the employee.', 'err.employee');
  if ((await db.query('SELECT 1 FROM hr_checklists WHERE employee_id = $1 AND kind = $2', [x.employeeId, k])).rows[0]) bad('This employee already has that checklist.', 'err.checkExists');
  const tasks = (await templates(db, companyId, k)).filter((t) => t.status === 'active');
  const id = (await db.query('INSERT INTO hr_checklists (company_id, employee_id, kind, start_date) VALUES ($1,$2,$3,$4) RETURNING id', [companyId, x.employeeId, k, startDate])).rows[0].id as string;
  let i = 0;
  for (const t of tasks) {
    await db.query('INSERT INTO hr_checklist_items (company_id, checklist_id, title, title_ar, due_date, sort_order) VALUES ($1,$2,$3,$4,$5,$6)', [companyId, id, t.title, t.titleAr, addDays(startDate, t.dueDays), i += 10]);
  }
  return id;
}

export async function addItem(db: Db, companyId: string, x: { checklistId?: string; title?: unknown; titleAr?: unknown; dueDate?: unknown }): Promise<string> {
  const title = text(x.title, 120) ?? bad('Give the task a name.', 'err.checkTitle');
  const due = x.dueDate ? String(x.dueDate) : null;
  if (due && !DATE.test(due)) bad('Enter the date.', 'err.date');
  if (!(await db.query('SELECT 1 FROM hr_checklists WHERE id = $1 AND company_id = $2', [x.checklistId, companyId])).rows[0]) notFound();
  const max = (await db.query('SELECT coalesce(max(sort_order), 0) AS m FROM hr_checklist_items WHERE checklist_id = $1', [x.checklistId])).rows[0].m as number;
  return (await db.query('INSERT INTO hr_checklist_items (company_id, checklist_id, title, title_ar, due_date, sort_order) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
    [companyId, x.checklistId, title, text(x.titleAr, 120), due, max + 10])).rows[0].id;
}

/** Tick a task off (or back on). Who and when are recorded by the database. */
export async function setItem(db: Db, companyId: string, x: { itemId?: string; done?: unknown; note?: unknown }): Promise<void> {
  const { rowCount } = await db.query(`UPDATE hr_checklist_items SET done_at = CASE WHEN $3::boolean THEN coalesce(done_at, now()) ELSE NULL END, note = CASE WHEN $5::boolean THEN $4 ELSE note END WHERE id = $1 AND company_id = $2`,
    [x.itemId, companyId, Boolean(x.done), text(x.note, 300), x.note !== undefined]);
  if (!rowCount) throw new HttpError(403, 'You do not have access to change this.', 'err.roleNoAccess');
}
