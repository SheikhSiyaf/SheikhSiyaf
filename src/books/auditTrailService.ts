// The audit log as people read it: who issued an invoice, a credit note or a payment, who voided or reversed what, who locked a month,
// who approved, who changed access. It reads the audit table every audited change already writes (db/migrations/0001) and shows each change
// as one plain event. It never shows an amount: the stored before/after rows are used only to tell what happened, never sent on.
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';

export const KINDS = ['documents', 'payments', 'journals', 'periods', 'approvals', 'stock', 'access', 'einvoicing'] as const;
export type Kind = (typeof KINDS)[number];
export const ACTIONS = ['created', 'issued', 'voided', 'deleted', 'posted', 'reversed', 'locked', 'unlocked', 'approved', 'rejected', 'added', 'removed', 'changed'] as const;
export type Action = (typeof ACTIONS)[number];

export interface RawRow { id: string; at: Date | string; user_id: string | null; table_name: string; row_id: string | null; action: string; detail: { row?: Row; before?: Row; after?: Row } | null }
type Row = Record<string, unknown>;
export interface Event {
  id: string; at: string; userId: string | null; userName: string | null;
  kind: Kind; action: Action;
  /** What it was done to: a document type (invoice, credit_note ...), payment_received, payment_made, journal, delivery_note, job_title ... */
  subject: string;
  number: string | null;
  /** The customer or supplier, found afterwards from partyId. */
  party: string | null;
  partyId: string | null;
  detail: string | null;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
const changed = (b: Row, a: Row, k: string) => (b[k] ?? null) !== (a[k] ?? null);
const gained = (b: Row, a: Row, k: string) => (b[k] ?? null) === null && (a[k] ?? null) !== null;

/** Tables the trail reads, so the database can leave the rest out before any row is fetched. */
export const TRAIL_TABLES = ['documents', 'payments', 'journal_entries', 'periods', 'approval_requests', 'stock_notes', 'stock_transfers', 'memberships', 'client_roles', 'einvoice_devices', 'einvoice_settings'];

/** One stored change as one event, or null when it is not something a person needs to read (a draft being edited, a line, a system entry). */
export function describe(r: RawRow): Omit<Event, 'userName'> | null {
  const d = r.detail ?? {};
  const after: Row = (d.after ?? d.row ?? {}) as Row;
  const before: Row = (d.before ?? {}) as Row;
  const base = { id: String(r.id), at: new Date(r.at).toISOString(), userId: r.user_id, number: str(after.number), party: null, partyId: str(after.contact_id), detail: null as string | null };
  const ev = (kind: Kind, action: Action, subject: string, extra: Partial<Omit<Event, 'userName'>> = {}) => ({ ...base, kind, action, subject, ...extra });
  // The audit trigger names some updates by what they did (a document gaining a status: issue or status; a payment update: void), so all of them are read from the before and after of the row.
  const upd = r.action === 'update' || r.action === 'issue' || r.action === 'status' || r.action === 'void';
  switch (r.table_name) {
    case 'documents': {
      const type = str(after.type) ?? 'document';
      if (r.action === 'insert') return ev('documents', 'created', type);
      if (r.action === 'delete') return ev('documents', 'deleted', type, { number: str(d.row?.number), partyId: str(d.row?.contact_id) });
      if (!upd) return null;
      if (gained(before, after, 'issued_at')) return ev('documents', 'issued', type);
      if (gained(before, after, 'voided_at')) return ev('documents', 'voided', type);
      if (gained(before, after, 'decided_at')) return ev('approvals', str(after.rejection_reason) ? 'rejected' : 'approved', type);
      return null;
    }
    case 'payments': {
      const subject = after.direction === 'made' ? 'payment_made' : 'payment_received';
      if (r.action === 'insert') return ev('payments', 'issued', subject);
      if (upd && gained(before, after, 'voided_at')) return ev('payments', 'voided', subject);
      return null;
    }
    case 'journal_entries': {
      if (r.action === 'reverse') return ev('journals', 'reversed', 'journal', { detail: str(after.memo)?.slice(0, 80) ?? null });
      const source = after.source_type ?? null;
      if (r.action === 'insert' && (source === null || source === 'manual' || source === 'vat_settlement') && !after.reverses_entry_id) return ev('journals', 'posted', 'journal', { detail: str(after.memo)?.slice(0, 80) ?? null });
      return null;
    }
    case 'periods': {
      if (r.action !== 'lock' && r.action !== 'unlock') return null;
      return ev('periods', r.action === 'lock' ? 'locked' : 'unlocked', 'period', { detail: [str(after.start_date), str(after.end_date)].filter(Boolean).join(' to ') || null });
    }
    case 'approval_requests': {
      if (!upd || before.status !== 'pending') return null;
      if (after.status !== 'approved' && after.status !== 'rejected') return null;
      return ev('approvals', after.status, str(after.kind) ?? 'approval', { number: null });
    }
    case 'stock_notes': {
      if (!upd || before.status !== 'draft' || after.status !== 'posted') return null;
      return ev('stock', 'issued', after.type === 'grn' ? 'goods_received_note' : 'delivery_note');
    }
    case 'stock_transfers': {
      if (!upd || before.status !== 'draft' || after.status !== 'posted') return null;
      return ev('stock', 'issued', 'stock_transfer');
    }
    case 'memberships': {
      const role = str(after.role) ?? str(before.role);
      if (r.action === 'insert') return ev('access', 'added', 'user_access', { number: null, partyId: null, detail: role });
      if (r.action === 'delete') return ev('access', 'removed', 'user_access', { number: null, partyId: null, detail: role });
      return upd && (changed(before, after, 'role') || changed(before, after, 'client_role_id')) ? ev('access', 'changed', 'user_access', { number: null, partyId: null, detail: role }) : null;
    }
    case 'client_roles': {
      if (upd && !changed(before, after, 'permissions') && !changed(before, after, 'limits') && !changed(before, after, 'can_manage_users') && !changed(before, after, 'status')) return null;
      return ev('access', r.action === 'insert' ? 'added' : r.action === 'delete' ? 'removed' : 'changed', 'job_title', { number: null, partyId: null, detail: str(after.name) ?? str(before.name) });
    }
    case 'einvoice_devices': {
      if (upd && !changed(before, after, 'status')) return null;
      return ev('einvoicing', 'changed', 'einvoice_device', { number: null, partyId: null, detail: str(after.status) });
    }
    case 'einvoice_settings': {
      if (upd && !changed(before, after, 'enabled')) return null;
      return ev('einvoicing', 'changed', 'einvoice_settings', { number: null, partyId: null, detail: after.enabled === true ? 'on' : after.enabled === false ? 'off' : null });
    }
    default: return null;
  }
}

/** The people who may read the trail: the company's Administrator, and any title the Administrator gave Reports access (Owner and Finance by default). Firm staff without a client title read it too. */
export async function canSeeAudit(db: Db, companyId: string): Promise<boolean> {
  if (!(await db.query('SELECT 1 FROM companies WHERE id = $1 AND id = ANY (app_company_ids())', [companyId])).rows[0]) throw new HttpError(404, 'Not found.', 'err.notFound');
  if ((await db.query('SELECT app_is_company_admin($1) AS ok', [companyId])).rows[0]?.ok === true) return true;
  const r = (await db.query('SELECT permissions FROM app_client_role($1)', [companyId])).rows[0];
  if (!r) return true;                                     // no client title: the firm's own staff
  const level = (r.permissions as Record<string, string> | null)?.Reports;
  return level === 'view' || level === 'edit';
}

export interface Filters { from?: string; to?: string; userId?: string; kind?: string; action?: string; before?: string }
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const PAGE = 400, WANT = 100, MAX_PAGES = 6;

export async function trail(db: Db, companyId: string, f: Filters) {
  if (!(await canSeeAudit(db, companyId))) throw new HttpError(403, 'Only the Administrator and the titles given Reports access can read the audit log.', 'err.auditNoAccess');
  if ((f.from && !DATE.test(f.from)) || (f.to && !DATE.test(f.to))) throw new HttpError(400, 'Enter the dates as YYYY-MM-DD.', 'err.date');
  if (f.userId && !/^[0-9a-f-]{36}$/i.test(f.userId)) throw new HttpError(400, 'Choose a person from the list.', 'err.format');
  if (f.kind && !(KINDS as readonly string[]).includes(f.kind)) throw new HttpError(400, 'Choose a kind from the list.', 'err.format');
  if (f.action && !(ACTIONS as readonly string[]).includes(f.action)) throw new HttpError(400, 'Choose an action from the list.', 'err.format');
  let cursor = f.before && /^\d{1,18}$/.test(f.before) ? f.before : null;
  const out: Event[] = [];
  let more = false;
  for (let page = 0; page < MAX_PAGES && out.length < WANT; page++) {
    const rows = (await db.query(
      `SELECT a.id::text AS id, a.at, a.user_id, a.table_name, a.row_id, a.action, a.detail
       FROM audit_log a
       WHERE a.company_id = $1 AND a.table_name = ANY ($2::text[])
         AND ($3::date IS NULL OR a.at >= $3::date) AND ($4::date IS NULL OR a.at < $4::date + 1)
         AND ($5::uuid IS NULL OR a.user_id = $5) AND ($6::bigint IS NULL OR a.id < $6)
       ORDER BY a.id DESC LIMIT ${PAGE}`,
      [companyId, TRAIL_TABLES, f.from ?? null, f.to ?? null, f.userId ?? null, cursor])).rows as RawRow[];
    for (const r of rows) {
      cursor = String(r.id);
      const e = describe(r);
      if (!e || (f.kind && e.kind !== f.kind) || (f.action && e.action !== f.action)) continue;
      out.push({ ...e, userName: null });
      if (out.length >= WANT) break;
    }
    more = rows.length === PAGE || out.length >= WANT;
    if (rows.length < PAGE) break;
  }
  // Names, found once for the whole page: the people who acted, and the customer or supplier a document or payment was for.
  const userIds = [...new Set(out.map((e) => e.userId).filter((x): x is string => !!x))];
  const names = new Map<string, string>(userIds.length ? (await db.query('SELECT id, full_name FROM users WHERE id = ANY ($1::uuid[])', [userIds])).rows.map((u) => [u.id as string, u.full_name as string]) : []);
  const partyIds = [...new Set(out.map((e) => e.partyId).filter((x): x is string => !!x && /^[0-9a-f-]{36}$/i.test(x)))];
  const parties = new Map<string, string>(partyIds.length ? (await db.query('SELECT id, name FROM contacts WHERE id = ANY ($1::uuid[]) AND company_id = $2', [partyIds, companyId])).rows.map((c) => [c.id as string, c.name as string]) : []);
  // An invoice's number is given when it is issued, so a "created draft" row has none; the issue row has.
  const people = (await db.query(`SELECT u.id, u.full_name AS name FROM users u JOIN memberships m ON m.user_id = u.id WHERE m.company_id = $1 ORDER BY u.full_name`, [companyId])).rows as { id: string; name: string }[];
  return {
    events: out.map((e) => ({ ...e, userName: e.userId ? names.get(e.userId) ?? null : null, party: e.partyId ? parties.get(e.partyId) ?? null : null })),
    next: more && cursor ? cursor : null,
    people,
  };
}
