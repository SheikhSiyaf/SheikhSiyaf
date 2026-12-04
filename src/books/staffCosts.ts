// HRM staff asset register and staff costs (db/migrations/0118_staff_assets_costs.sql). Records for HR: nothing posts and nothing is deducted.
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { fromMinor, toMinor } from '../money.js';
import { claimable, wholeMonths } from './staffCostRules.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const date = (v: unknown, key = 'err.date') => { const s = String(v ?? ''); return DATE.test(s) && !Number.isNaN(Date.parse(s)) ? s : bad('Enter the date.', key); };
const text = (v: unknown, max: number) => { const s = String(v ?? '').trim(); if (s.length > max) bad('That text is too long.', 'err.checkLong'); return s || null; };
const noAccess = () => new HttpError(403, 'You do not have access to change this.', 'err.roleNoAccess');
const today = () => new Date().toISOString().slice(0, 10);
const amountOf = (v: unknown, allowZero: boolean) => {
  const s = String(v ?? '').replace(/,/g, '').trim() || '0';
  let m: bigint;
  try { m = toMinor(s); } catch { return bad('Enter an amount with up to 2 decimals.', 'err.amountFormat'); }
  if (m < 0n || (m === 0n && !allowZero)) bad('The amount must be more than zero.', 'err.hrAmountPositive');
  return fromMinor(m);
};
export const ASSET_KINDS = ['laptop', 'phone', 'vehicle', 'tools', 'uniform', 'card_keys', 'other'];
export const COST_KINDS = ['iqama_fee', 'work_permit', 'visa', 'ticket', 'insurance', 'training', 'relocation', 'other'];

export async function listAssets(db: Db, companyId: string, employeeId?: string) {
  return (await db.query(
    `SELECT a.id, a.employee_id AS "employeeId", c.name, c.name_ar AS "nameAr", a.name AS item, a.category, a.serial_no AS "serialNo", a.value::text, a.issued_on::text AS "issuedOn",
            a.returned_on::text AS "returnedOn", a.note FROM hr_assets a JOIN contacts c ON c.id = a.employee_id
      WHERE a.company_id = $1 AND ($2::uuid IS NULL OR a.employee_id = $2) ORDER BY (a.returned_on IS NOT NULL), a.issued_on DESC, a.created_at DESC`, [companyId, employeeId ?? null])).rows;
}
export async function saveAsset(db: Db, companyId: string, x: { employeeId?: string; name?: unknown; category?: unknown; serialNo?: unknown; value?: unknown; issuedOn?: unknown; note?: unknown }): Promise<string> {
  if (!x.employeeId) bad('Choose the employee.', 'err.employee');
  const name = text(x.name, 120) ?? bad('Give the item a name.', 'err.hrAssetName');
  const category = ASSET_KINDS.includes(String(x.category)) ? String(x.category) : bad('Choose the kind of item.', 'err.hrAssetKind');
  return (await db.query(`INSERT INTO hr_assets (company_id, employee_id, name, category, serial_no, value, issued_on, note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [companyId, x.employeeId, name, category, text(x.serialNo, 60), amountOf(x.value, true), date(x.issuedOn), text(x.note, 300)])).rows[0].id;
}
/** Hand an item back (or, with returnedOn empty, put it back on the person). */
export async function returnAsset(db: Db, companyId: string, x: { id?: string; returnedOn?: unknown; note?: unknown }): Promise<void> {
  const on = x.returnedOn ? date(x.returnedOn) : null;
  let rowCount: number | null;
  try {
    ({ rowCount } = await db.query(`UPDATE hr_assets SET returned_on = $3, note = CASE WHEN $5::boolean THEN $4 ELSE note END WHERE id = $1 AND company_id = $2`, [x.id, companyId, on, text(x.note, 300), x.note !== undefined]));
  } catch (e) { if (/hr_assets_check/.test(String((e as Error).message))) return bad('It cannot be returned before it was handed out.', 'err.assetReturnDate'); throw e; }
  if (!rowCount) throw noAccess();
}

export async function listCosts(db: Db, companyId: string, employeeId?: string) {
  return (await db.query(
    `SELECT k.id, k.employee_id AS "employeeId", c.name, c.name_ar AS "nameAr", k.kind, k.cost_date::text AS "costDate", k.amount::text, k.description, k.recover_months AS "recoverMonths",
            k.voided_at IS NOT NULL AS voided, k.void_reason AS "voidReason" FROM hr_staff_costs k JOIN contacts c ON c.id = k.employee_id
      WHERE k.company_id = $1 AND ($2::uuid IS NULL OR k.employee_id = $2) ORDER BY (k.voided_at IS NOT NULL), k.cost_date DESC, k.created_at DESC`, [companyId, employeeId ?? null])).rows;
}
export async function saveCost(db: Db, companyId: string, x: { employeeId?: string; kind?: unknown; costDate?: unknown; amount?: unknown; description?: unknown; recoverMonths?: unknown }): Promise<string> {
  if (!x.employeeId) bad('Choose the employee.', 'err.employee');
  const kind = COST_KINDS.includes(String(x.kind)) ? String(x.kind) : bad('Choose the kind of cost.', 'err.costKind');
  const months = Number(x.recoverMonths ?? 0);
  if (!Number.isInteger(months) || months < 0 || months > 120) bad('Months must be a whole number from 0 to 120.', 'err.costMonths');
  return (await db.query(`INSERT INTO hr_staff_costs (company_id, employee_id, kind, cost_date, amount, description, recover_months) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [companyId, x.employeeId, kind, date(x.costDate), amountOf(x.amount, false), text(x.description, 200), months])).rows[0].id;
}
export async function voidCost(db: Db, companyId: string, x: { id?: string; reason?: unknown }): Promise<void> {
  const reason = text(x.reason, 200) ?? bad('Say why it is voided.', 'err.costVoidReason');
  const { rowCount } = await db.query(`UPDATE hr_staff_costs SET voided_at = now(), void_reason = $3 WHERE id = $1 AND company_id = $2 AND voided_at IS NULL`, [x.id, companyId, reason]);
  if (!rowCount) throw noAccess();
}

/** What a person would owe back if they left on `asOf`: each cost's claimable part plus the value of items not yet returned. Exact money, one line per cost and item. */
export async function liability(db: Db, companyId: string, employeeId: string, asOf?: unknown) {
  const on = asOf ? date(asOf) : today();
  const costs = (await listCosts(db, companyId, employeeId)).filter((c) => !c.voided).map((c) => {
    const months = wholeMonths(c.costDate, on < c.costDate ? c.costDate : on);
    const claim = claimable(toMinor(c.amount), c.costDate, c.recoverMonths, on);
    return { ...c, monthsServed: months, claimable: fromMinor(claim), claimMinor: claim };
  });
  const held = (await listAssets(db, companyId, employeeId)).filter((a) => !a.returnedOn);
  const costTotal = costs.reduce((s, c) => s + toMinor(c.amount), 0n);
  const claimTotal = costs.reduce((s, c) => s + c.claimMinor, 0n);
  const heldTotal = held.reduce((s, a) => s + toMinor(a.value), 0n);
  return {
    asOf: on, costs: costs.map(({ claimMinor: _m, ...c }) => c), assetsHeld: held,
    totals: { costs: fromMinor(costTotal), claimableCosts: fromMinor(claimTotal), assetsNotReturned: fromMinor(heldTotal), total: fromMinor(claimTotal + heldTotal) },
  };
}

/** The company overview: one row per employee with something recorded, and totals. */
export async function overview(db: Db, companyId: string, asOf?: unknown) {
  const on = asOf ? date(asOf) : today();
  const ids = (await db.query(`SELECT DISTINCT employee_id FROM (SELECT employee_id FROM hr_assets WHERE company_id = $1 UNION SELECT employee_id FROM hr_staff_costs WHERE company_id = $1) x`, [companyId])).rows.map((r) => r.employee_id as string);
  const names = new Map((await db.query(`SELECT id, name, name_ar FROM contacts WHERE company_id = $1 AND id = ANY($2)`, [companyId, ids])).rows.map((r) => [r.id, r] as const));
  const rows = [];
  let tCost = 0n, tClaim = 0n, tHeld = 0n, tItems = 0;
  for (const id of ids) {
    const l = await liability(db, companyId, id, on);
    const n = names.get(id)!;
    rows.push({ employeeId: id, name: n.name, nameAr: n.name_ar, items: l.assetsHeld.length, ...l.totals });
    tCost += toMinor(l.totals.costs); tClaim += toMinor(l.totals.claimableCosts); tHeld += toMinor(l.totals.assetsNotReturned); tItems += l.assetsHeld.length;
  }
  rows.sort((a, b) => a.name.localeCompare(b.name));
  return { asOf: on, rows, totals: { costs: fromMinor(tCost), claimableCosts: fromMinor(tClaim), assetsNotReturned: fromMinor(tHeld), items: tItems, total: fromMinor(tClaim + tHeld) } };
}
