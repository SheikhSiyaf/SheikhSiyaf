// Saudization page (db/migrations/0119_saudization.sql): who is Saudi among the active employees, against the share the company typed in.
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { saudiOnly } from './hrmService.js';
import { bpToPercent, percentToBp, saudization } from './saudizationRules.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export async function getSaudization(db: Db, companyId: string) {
  await saudiOnly(db, companyId);
  const setting = (await db.query(
    `SELECT required_percent::text AS "requiredPercent", band_label AS "bandLabel", certificate_date::text AS "certificateDate", note, updated_at::text AS "updatedAt"
       FROM company_saudization WHERE company_id = $1`, [companyId])).rows[0] ?? null;
  // Active = an employee record that is not archived and has not left. No HR details yet means no nationality: counted as not Saudi and flagged.
  const staff = (await db.query(
    `SELECT c.id, c.name, c.name_ar AS "nameAr", p.nationality::text AS nationality
       FROM contacts c LEFT JOIN employee_profiles p ON p.contact_id = c.id
      WHERE c.company_id = $1 AND c.is_employee AND c.status = 'active' AND (p.leaving_date IS NULL OR p.leaving_date > current_date)
      ORDER BY (p.nationality IS NULL) DESC, (p.nationality = 'SA') DESC, c.name`, [companyId])).rows as { id: string; name: string; nameAr: string | null; nationality: string | null }[];
  const saudi = staff.filter((s) => s.nationality === 'SA').length;
  const result = setting ? saudization(saudi, staff.length, percentToBp(setting.requiredPercent)!) : null;
  return {
    setting, staff: staff.map((s) => ({ ...s, isSaudi: s.nationality === 'SA' })),
    counts: { saudi, nonSaudi: staff.length - saudi, noNationality: staff.filter((s) => s.nationality === null).length, total: staff.length },
    result: result && { ...result, currentPercent: bpToPercent(result.currentBp), requiredPercent: bpToPercent(result.requiredBp) },
  };
}

export async function saveSaudization(db: Db, companyId: string, x: { requiredPercent?: unknown; bandLabel?: unknown; certificateDate?: unknown; note?: unknown }) {
  await saudiOnly(db, companyId);
  const bp = percentToBp(x.requiredPercent);
  if (bp === null) bad('Enter the required percentage from 0 to 100, with up to 2 decimals.', 'err.szPercent');
  const label = String(x.bandLabel ?? '').trim();
  if (label.length > 60) bad('That text is too long.', 'err.checkLong');
  const date = String(x.certificateDate ?? '').trim();
  if (date && (!DATE.test(date) || Number.isNaN(Date.parse(date)))) bad('Enter the date.', 'err.date');
  const note = String(x.note ?? '').trim();
  if (note.length > 300) bad('That text is too long.', 'err.checkLong');
  try {
    await db.query(
      `INSERT INTO company_saudization (company_id, required_percent, band_label, certificate_date, note) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (company_id) DO UPDATE SET required_percent = EXCLUDED.required_percent, band_label = EXCLUDED.band_label, certificate_date = EXCLUDED.certificate_date, note = EXCLUDED.note`,
      [companyId, bpToPercent(bp!), label || null, date || null, note || null]);
  } catch (e) {
    if (/row-level security/i.test(String((e as Error).message))) throw new HttpError(403, 'You do not have access to change this.', 'err.roleNoAccess');
    throw e;
  }
}
