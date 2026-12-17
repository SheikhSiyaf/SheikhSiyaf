// Gate pass: security registers a truck as it arrives, operations picks that truck on a delivery note, and once every delivery note for it is issued the
// truck is "Ready" and security approves the exit. Records only: nothing posts to the ledger. The rules (who may run the gate, ready before exit, a truck
// inside once at a time) are in the database (0167); the checks here give plain messages first.
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';

export interface VisitInput {
  truckNumber?: string; truckType?: string | null; driverName?: string; driverIdNumber?: string; driverPhone?: string | null; transporter?: string | null; notes?: string | null;
}
const text = (v: unknown, max = 200): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const need = (v: unknown, key: string, what: string): string => text(v) ?? ((): never => { throw new HttpError(400, `Enter ${what}.`, key); })();

const COLS = `v.id, v.number, v.truck_number AS "truckNumber", v.truck_type AS "truckType", v.driver_name AS "driverName", v.driver_id_number AS "driverIdNumber",
  v.driver_phone AS "driverPhone", v.transporter, v.notes, v.status, v.entered_at AS "enteredAt", v.left_at AS "leftAt", v.cancel_reason AS "cancelReason", v.release_reason AS "releaseReason",
  (SELECT u.full_name FROM users u WHERE u.id = v.entered_by) AS "enteredByName", (SELECT u.full_name FROM users u WHERE u.id = v.released_by) AS "releasedByName",
  (SELECT count(*) FROM stock_notes n WHERE n.gate_visit_id = v.id AND n.status = 'posted')::int AS "notesIssued",
  (SELECT count(*) FROM stock_notes n WHERE n.gate_visit_id = v.id AND n.status = 'draft')::int AS "notesDraft"`;

/** inside + at least one goods note (received or delivered) + every goods note issued. A truck with no goods leaves with a reason instead (approveExit). */
const withReady = <T extends { status: string; notesIssued: number; notesDraft: number }>(r: T) => ({ ...r, ready: r.status === 'inside' && r.notesIssued > 0 && r.notesDraft === 0 });

async function must(db: Db, id: string) {
  const r = (await db.query(`SELECT ${COLS}, v.company_id AS "companyId" FROM gate_visits v WHERE v.id = $1`, [id])).rows[0];
  if (!r) throw new HttpError(404, 'Not found.', 'err.notFound');
  return r as { status: string; notesIssued: number; notesDraft: number; companyId: string; number: string; truckNumber: string; driverName: string; enteredByName: string | null; releasedByName: string | null; releaseReason: string | null; leftAt: string | null; cancelReason: string | null; [k: string]: unknown };
}

/** The trucks of a company, newest first. `status` narrows to inside, left or cancelled. */
export async function listVisits(db: Db, companyId: string, status?: string, q = '') {
  const st = status && ['inside', 'left', 'cancelled'].includes(status) ? status : null;
  const { rows } = await db.query(
    `SELECT ${COLS},
       (SELECT coalesce(json_agg(json_build_object('id', n.id, 'number', n.number, 'status', n.status, 'type', n.type) ORDER BY n.created_at), '[]'::json) FROM stock_notes n WHERE n.gate_visit_id = v.id) AS "noteList"
     FROM gate_visits v WHERE v.company_id = $1 AND ($2::text IS NULL OR v.status = $2)
       AND ($3 = '' OR v.truck_number ILIKE '%' || $3 || '%' OR v.driver_name ILIKE '%' || $3 || '%' OR v.number ILIKE '%' || $3 || '%')
     ORDER BY (v.status = 'inside') DESC, v.entered_at DESC LIMIT 300`, [companyId, st, q.trim().slice(0, 60)]);
  return rows.map(withReady);
}

/** What a delivery note offers to pick: the trucks inside now that no delivery note has been issued for yet are first. */
export async function insideTrucks(db: Db, companyId: string) {
  const { rows } = await db.query(
    `SELECT v.id, v.number, v.truck_number AS "truckNumber", v.truck_type AS "truckType", v.driver_name AS "driverName", v.driver_id_number AS "driverIdNumber"
     FROM gate_visits v WHERE v.company_id = $1 AND v.status = 'inside' ORDER BY v.entered_at`, [companyId]);
  return rows;
}

export async function getVisit(db: Db, id: string) {
  const v = withReady(await must(db, id));
  const noteList = (await db.query(`SELECT n.id, n.number, n.status, n.type FROM stock_notes n WHERE n.gate_visit_id = $1 ORDER BY n.created_at`, [id])).rows as { id: string; number: string | null; status: string; type: string }[];
  return { ...v, noteList };
}

export async function registerVisit(db: Db, companyId: string, i: VisitInput) {
  const truck = need(i.truckNumber, 'err.gateTruck', 'the truck number');
  const name = need(i.driverName, 'err.gateDriver', "the driver's name");
  const idn = need(i.driverIdNumber, 'err.gateDriverId', "the driver's Iqama or ID number");
  if ((await db.query(`SELECT 1 FROM gate_visits WHERE company_id = $1 AND status = 'inside' AND upper(btrim(truck_number)) = upper($2)`, [companyId, truck])).rows[0]) {
    throw new HttpError(409, 'This truck is already inside. Approve its exit or cancel that visit first.', 'err.gateAlreadyInside');
  }
  const { rows } = await db.query(
    `INSERT INTO gate_visits (company_id, number, truck_number, truck_type, driver_name, driver_id_number, driver_phone, transporter, notes, entered_by)
     VALUES ($1, 'pending', $2, $3, $4, $5, $6, $7, $8, app_user_id()) RETURNING id`,
    [companyId, truck, text(i.truckType, 60), name, idn, text(i.driverPhone, 40), text(i.transporter, 120), text(i.notes, 500)]);
  return rows[0].id as string;
}

/** Corrects the details while the truck is inside. */
export async function updateVisit(db: Db, id: string, i: VisitInput) {
  const v = await must(db, id);
  if (v.status !== 'inside') throw new HttpError(400, 'A truck that has left or was cancelled cannot be changed.', 'err.gateClosed');
  const truck = need(i.truckNumber, 'err.gateTruck', 'the truck number');
  const name = need(i.driverName, 'err.gateDriver', "the driver's name");
  const idn = need(i.driverIdNumber, 'err.gateDriverId', "the driver's Iqama or ID number");
  if ((await db.query(`SELECT 1 FROM gate_visits WHERE company_id = $1 AND status = 'inside' AND id <> $3 AND upper(btrim(truck_number)) = upper($2)`, [v.companyId, truck, id])).rows[0]) {
    throw new HttpError(409, 'This truck is already inside. Approve its exit or cancel that visit first.', 'err.gateAlreadyInside');
  }
  await db.query(
    `UPDATE gate_visits SET truck_number = $2, truck_type = $3, driver_name = $4, driver_id_number = $5, driver_phone = $6, transporter = $7, notes = $8 WHERE id = $1`,
    [id, truck, text(i.truckType, 60), name, idn, text(i.driverPhone, 40), text(i.transporter, 120), text(i.notes, 500)]);
}

/** The exit approval: only when the truck is Ready (every goods note on it issued). A truck that carries no goods at all leaves with a stated reason, recorded. */
export async function approveExit(db: Db, id: string, reason?: unknown) {
  const v = withReady(await must(db, id));
  if (v.status !== 'inside') throw new HttpError(400, 'A truck that has left or was cancelled cannot be changed.', 'err.gateClosed');
  const noGoods = v.notesIssued === 0 && v.notesDraft === 0;
  const why = noGoods ? text(reason, 300) : null;
  if (!v.ready && !(noGoods && why)) throw new HttpError(400, 'The truck is not ready: every goods note on it must be issued first, or give a reason when it carries no goods.', 'err.gateNotReady');
  await db.query(`UPDATE gate_visits SET status = 'left', release_reason = $2 WHERE id = $1`, [id, why]);
}

export async function cancelVisit(db: Db, id: string, reason: unknown) {
  const v = await must(db, id);
  if (v.status !== 'inside') throw new HttpError(400, 'A truck that has left or was cancelled cannot be changed.', 'err.gateClosed');
  const why = text(reason, 300);
  if (!why) throw new HttpError(400, 'Give a reason for cancelling.', 'err.gateReason');
  if (v.notesIssued > 0) throw new HttpError(400, 'A goods note was already issued for this truck, so the visit cannot be cancelled.', 'err.gateHasNote');
  await db.query(`UPDATE gate_visits SET status = 'cancelled', cancel_reason = $2 WHERE id = $1`, [id, why]);
}
