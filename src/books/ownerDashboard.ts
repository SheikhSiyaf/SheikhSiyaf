// Owner dashboard and system health (db/migrations/0108). Read only, owner only, counts and totals only: never a customer's name,
// email or books. Money stays exact because the database sums NUMERIC(18,2) and sends text.
import type { Db } from '../db/session.js';
import { JOBS } from '../jobs/runJob.js';

export interface Money { currency: string; paidThisMonth: string; paidThisYear: string; open: string; overdue: string; overdueCount: number }
export interface Overview {
  customers: { active: number; suspended: number; firms: number; direct: number; newLast30: number; companies: number; users: number; signedInLast7: number };
  trials: { inTrial: number; endingIn7: number; ended: number; paying: number; pastDue: number; cancelled: number; ordersWaiting: number; convertedLast30: number; signupsLast7: number; signupsUnverified: number };
  money: Money[];
  support: { open: number; unread: number };
  einvoicing: { devicesSandbox: number; devicesSimulation: number; devicesProduction: number; companiesProductionAllowed: number; sentLast7: number; rejectedLast7: number };
  goLive: { migrating: number; waitingSignOff: number; live: number };
}
export interface HealthFacts {
  database: { ok: boolean; sizeBytes: number; migrations: number; latestMigration: string | null; connections: number; lastAuditAt: string | null };
  email: { queued: number; failed: number; oldestQueuedMinutes: number | null };
  einvoicing: { pending: number; rejected: number; oldestPendingMinutes: number | null; certsExpiringSoon: number };
  security: { lockedSignIns: number };
  jobs: { job: string; lastFinishedAt: string | null; ok: boolean | null; runs: number }[];
}
export interface JobState { job: string; on: boolean; lastRunAt: string | null; ok: boolean | null; late: boolean; everyMinutes: number }
export type Level = 'ok' | 'warn' | 'bad';
export interface Check { key: string; level: Level; value: number | string | null }

export const overview = async (db: Db): Promise<Overview> => (await db.query('SELECT owner_overview() AS o')).rows[0].o;
export const healthFacts = async (db: Db): Promise<HealthFacts> => (await db.query('SELECT owner_health() AS h')).rows[0].h;

/** Each background job: switched on, when it last finished, and whether it is late (three runs missed, plus five minutes) or failed last time. */
export function jobStates(jobs: HealthFacts['jobs'], now = Date.now(), env: NodeJS.ProcessEnv = process.env): JobState[] {
  return Object.entries(JOBS).map(([job, j]) => {
    const on = env[j.off] !== 'off';
    const r = jobs.find((x) => x.job === job);
    const last = r?.lastFinishedAt ? new Date(r.lastFinishedAt).getTime() : null;
    return { job, on, lastRunAt: r?.lastFinishedAt ?? null, ok: r ? r.ok : null, late: on && last !== null && now - last > (j.everyMinutes * 3 + 5) * 60_000, everyMinutes: j.everyMinutes };
  });
}

/** What the host is running: switches and versions only, never a secret value. */
export function runtimeFlags(env: NodeJS.ProcessEnv = process.env) {
  return {
    node: process.version, uptimeMinutes: Math.floor(process.uptime() / 60), memoryMb: Math.round(process.memoryUsage().rss / 1048576),
    commit: (env.RENDER_GIT_COMMIT ?? '').slice(0, 7) || null,
    zatcaProduction: env.ZATCA_PRODUCTION === 'on', emailConfigured: Boolean(env.EMAIL_PROVIDER), outsideCalls: env.OUTSIDE_CALLS !== 'off',
    unfinishedShown: env.SHOW_UNFINISHED_FEATURES === 'on',
  };
}

/** The plain checklist: one line per thing worth checking, each ok, needs attention (warn) or failing (bad). */
export function checksFrom(h: HealthFacts, o: { jobs: JobState[]; flags: { zatcaProduction: boolean } }): Check[] {
  const c: Check[] = [];
  c.push({ key: 'database', level: h.database.ok ? 'ok' : 'bad', value: h.database.latestMigration });
  const lateJobs = o.jobs.filter((j) => j.on && (j.late || j.ok === false));
  c.push({ key: 'jobs', level: lateJobs.length ? 'bad' : 'ok', value: lateJobs.length });
  const stuck = (h.email.oldestQueuedMinutes ?? 0) > 30;
  c.push({ key: 'email', level: stuck ? 'bad' : h.email.failed > 0 ? 'warn' : 'ok', value: h.email.failed });
  const eStuck = (h.einvoicing.oldestPendingMinutes ?? 0) > 60;
  c.push({ key: 'einvoice', level: eStuck ? 'bad' : h.einvoicing.rejected > 0 || h.einvoicing.certsExpiringSoon > 0 ? 'warn' : 'ok', value: h.einvoicing.rejected + h.einvoicing.certsExpiringSoon });
  c.push({ key: 'security', level: h.security.lockedSignIns >= 5 ? 'warn' : 'ok', value: h.security.lockedSignIns });
  c.push({ key: 'zatca', level: 'ok', value: o.flags.zatcaProduction ? 'production' : 'sandbox' });
  return c;
}

export interface ClientIssue { id: string; name: string; failedEmails: number; rejectedInvoices: number; certsExpiring: number; overdueBilling: number; total: number }
export const clientIssues = async (db: Db): Promise<ClientIssue[]> => (await db.query('SELECT owner_client_issues() AS h')).rows[0].h;

export interface Charts { months: string[]; customersByMonth: { month: string; customers: number }[]; revenueByMonth: { month: string; plan: string; amount: string }[]; einvoiceDays: { day: string; sent: number; rejected: number }[]; mrr: string;
  customers: { id: string; name: string; kind: string; status: string; plan: string | null; subscription: string | null; monthly: string; zatca: 'none' | 'simulation' | 'production' | 'error' }[] }
export const charts = async (db: Db): Promise<Charts> => (await db.query('SELECT owner_dashboard_charts() AS h')).rows[0].h;
