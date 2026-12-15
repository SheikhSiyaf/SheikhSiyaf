// The owner's ZATCA board and connecting a device on a customer's behalf (db/migrations/0166).
// The board is read-only and shows statuses, counts and times, never invoice numbers, customers or amounts.
// Connecting needs two things: the customer has switched on "let Nusuh Books connect me to ZATCA" (a grant of up to 7 days), and the one-time
// code from the customer's own Fatoora account. The work runs as the automatic sender in the 'einvoice_assist' job for that one company; the
// database lets that job write the company's e-invoice device and settings and nothing else, and only while the grant is in force.
import type pg from 'pg';
import { withSystem, type Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import * as E from './einvoiceService.js';

const bad = (message: string, key: string, status = 400): never => { throw new HttpError(status, message, key); };

export interface BoardRow {
  companyId: string; company: string; firm: string; enabled: boolean; environment: string | null; deviceStatus: string | null;
  certValidTo: string | null; certDaysLeft: number | null; accepted30d: number; rejected30d: number; pending: number; oldestPendingHours: number | null;
  lastError: string | null; lastSubmittedAt: string | null; supportUntil: string | null;
  /** What the owner should look at first: nothing wrong, or the most urgent thing. */
  attention: 'ok' | 'not_connected' | 'checks_failed' | 'cert_expired' | 'cert_soon' | 'rejected' | 'waiting';
}

/** The most urgent thing about one company, in the order the owner should act on it. Pure, so it is tested without a database. */
export function attentionOf(r: { enabled: boolean; deviceStatus: string | null; certDaysLeft: number | null; rejected30d: number; pending: number; oldestPendingHours: number | null }): BoardRow['attention'] {
  if (r.deviceStatus === 'active' && r.certDaysLeft !== null && r.certDaysLeft < 0) return 'cert_expired';
  if (r.deviceStatus === 'checks_failed') return 'checks_failed';
  if (r.rejected30d > 0) return 'rejected';
  if (r.pending > 0 && (r.oldestPendingHours ?? 0) >= 12) return 'waiting';
  if (r.deviceStatus === 'active' && r.certDaysLeft !== null && r.certDaysLeft <= E.CERT_WARN_DAYS) return 'cert_soon';
  if (r.deviceStatus !== 'active') return 'not_connected';
  return 'ok';
}

export async function board(db: Db): Promise<BoardRow[]> {
  const rows = (await db.query('SELECT * FROM owner_einvoicing_board()')).rows;
  return rows.map((r) => {
    const x = {
      companyId: r.company_id, company: r.company, firm: r.firm, enabled: r.enabled, environment: r.environment, deviceStatus: r.device_status,
      certValidTo: r.cert_valid_to ? new Date(r.cert_valid_to).toISOString() : null, certDaysLeft: r.cert_days_left, accepted30d: r.accepted_30d, rejected30d: r.rejected_30d,
      pending: r.pending, oldestPendingHours: r.oldest_pending_hours, lastError: r.last_error, lastSubmittedAt: r.last_submitted_at ? new Date(r.last_submitted_at).toISOString() : null,
      supportUntil: r.support_until ? new Date(r.support_until).toISOString() : null,
    };
    return { ...x, attention: attentionOf(x) };
  });
}

// ------------------------------------------------------------------ the customer's side: switching support connecting on and off
export async function supportStatus(db: Db, companyId: string) {
  const grant = (await db.query(
    `SELECT g.id, g.granted_at AS "grantedAt", g.expires_at AS "expiresAt", coalesce(u.full_name, '') AS "grantedBy" FROM einvoice_support_grants g LEFT JOIN users u ON u.id = g.granted_by
      WHERE g.company_id = $1 AND g.revoked_at IS NULL AND g.expires_at > now() ORDER BY g.expires_at DESC LIMIT 1`, [companyId])).rows[0] ?? null;
  const log = (await db.query(
    `SELECT l.created_at AS "at", l.action, l.environment, l.outcome, l.detail FROM einvoice_assist_log l WHERE l.company_id = $1 ORDER BY l.created_at DESC LIMIT 30`, [companyId])).rows;
  return { active: grant, log };
}

export async function grantSupport(db: Db, companyId: string, hours: unknown): Promise<{ expiresAt: string }> {
  const h = hours === undefined || hours === null || hours === '' ? 24 : Number(hours);
  if (!Number.isInteger(h) || h < 1 || h > 168) bad('Choose from 1 hour to 7 days.', 'err.supportHours');
  const r = (await db.query(
    `INSERT INTO einvoice_support_grants (company_id, granted_by, expires_at) VALUES ($1, app_user_id(), now() + make_interval(hours => $2)) RETURNING expires_at`, [companyId, h])).rows[0];
  return { expiresAt: new Date(r.expires_at).toISOString() };
}

export async function revokeSupport(db: Db, companyId: string): Promise<{ stopped: number }> {
  const r = await db.query(
    `UPDATE einvoice_support_grants SET revoked_at = now(), revoked_by = app_user_id() WHERE company_id = $1 AND revoked_at IS NULL AND expires_at > now()`, [companyId]);
  return { stopped: r.rowCount ?? 0 };
}

// ------------------------------------------------------------------ the owner's side: connecting for the customer
const NEEDS_GRANT = 'The customer has not switched on "let Nusuh Books connect me to ZATCA", or it has ended. Ask them to switch it on under Sales > E-invoicing.';

async function inAssist<T>(pool: pg.Pool, companyId: string, fn: (db: Db, grantId: string) => Promise<T>): Promise<T> {
  return withSystem(pool, companyId, 'einvoice_assist', async (db) => {
    const g = (await db.query(`SELECT id FROM einvoice_support_grants WHERE company_id = $1 AND revoked_at IS NULL AND expires_at > now() ORDER BY expires_at DESC LIMIT 1`, [companyId])).rows[0];
    if (!g) return bad(NEEDS_GRANT, 'err.supportNeeded', 403);
    return fn(db, g.id);
  });
}
const note = (action: 'connect' | 'finish', ownerId: string, grantId: string, companyId: string, env: string | null, outcome: 'ok' | 'failed', detail: string | null) => (db: Db) =>
  db.query(`INSERT INTO einvoice_assist_log (company_id, grant_id, performed_by, action, environment, outcome, detail) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [companyId, grantId, ownerId, action, env, outcome, detail]);

/** Step 1 for the customer, with the code they read out. Logs the attempt either way. */
export async function assistConnect(pool: pg.Pool, ownerId: string, companyId: string, input: E.OnboardInput): Promise<{ id: string }> {
  const env = ['sandbox', 'simulation', 'production'].includes(String(input.environment)) ? String(input.environment) : null;
  let grant = '';
  try {
    const id = await inAssist(pool, companyId, async (db, g) => {
      grant = g;
      const id = await E.onboard(db, companyId, input);
      await note('connect', ownerId, g, companyId, env, 'ok', null)(db);
      return id;
    });
    return { id };
  } catch (e) {
    if (grant) await inAssist(pool, companyId, (db, g) => note('connect', ownerId, g, companyId, env, 'failed', (e as { key?: string }).key ?? 'error')(db)).catch(() => undefined);
    throw e;
  }
}

/** Step 2: the compliance checks and the production certificate. */
export async function assistFinish(pool: pg.Pool, ownerId: string, companyId: string, deviceId: string) {
  let grant = '', env: string | null = null;
  try {
    return await inAssist(pool, companyId, async (db, g) => {
      grant = g;
      const d = (await db.query('SELECT environment FROM einvoice_devices WHERE id = $1 AND company_id = $2', [deviceId, companyId])).rows[0] ?? bad('Not found.', 'err.notFound', 404);
      env = d.environment;
      const r = await E.finishOnboarding(db, deviceId);
      await note('finish', ownerId, g, companyId, env, r.status === 'active' ? 'ok' : 'failed', r.status)(db);
      return r;
    });
  } catch (e) {
    if (grant) await inAssist(pool, companyId, (db, g) => note('finish', ownerId, g, companyId, env, 'failed', (e as { key?: string }).key ?? 'error')(db)).catch(() => undefined);
    throw e;
  }
}
