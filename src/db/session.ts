// Every request runs inside one transaction with app.user_id set.
// The database derives the user's companies and roles from memberships (row-level security).
import pg from 'pg';
import { HttpError } from '../api/errors.js';

export type Db = pg.PoolClient;

export { sslFor, caFrom, clientConfig } from './ssl.js';
import { sslFor } from './ssl.js';

/** Pool limits. 10 is the driver's own default; the ceiling stops a typo (a setting of 5000) from opening that many
 *  connections to a database host that allows a few dozen, and the floor keeps the server able to answer at all. */
export const POOL_DEFAULT = 10, POOL_MAX = 50;

export function createPool(connectionString: string, o: { ca?: string; max?: number } = {}): pg.Pool {
  const max = Math.min(POOL_MAX, Math.max(1, Math.floor(Number.isFinite(o.max) ? (o.max as number) : POOL_DEFAULT)));
  const pool = new pg.Pool({
    connectionString, ssl: sslFor(connectionString, o.ca), max,
    // A connect attempt that never answers must end, or every request waits behind it. Idle connections are recycled
    // before a host's idle timeout can cut them silently, and keep-alive probes stop a cloud network from dropping them.
    connectionTimeoutMillis: 10_000, idleTimeoutMillis: 30_000, keepAlive: true,
  });
  // An idle connection dropped by the database (restart, failover) must not crash the server;
  // the pool opens a new connection for the next request.
  pool.on('error', (err) => console.error('Database connection lost:', err.message));
  return pool;
}

/** A connection that is checked out of the pool is NOT covered by the pool's own 'error' listener (that one is for idle connections). When the
 *  database cuts a connection in the middle of a request (a restart, a failover, a host resetting a link) it reports the loss as an 'error'
 *  on that connection; with no listener Node treats it as an uncaught exception and the whole server stops (src/api/main.ts exits), so one
 *  dropped connection failed every other request until the host restarted the server. This keeps the loss with the request that owned the
 *  connection (it fails on its own), and gives the dead connection back to the pool as broken so it is thrown away, never reused. */
function guarded(client: pg.PoolClient) {
  let broken: Error | undefined;
  const onError = (e: Error) => { broken = e; };
  client.on('error', onError);
  return {
    broke: (e: unknown) => { broken = e instanceof Error ? e : new Error(String(e)); },
    release: () => { client.removeListener('error', onError); client.release(broken); },
  };
}

/** actingFirm: the tenant the platform owner is working in on this request (ignored for everyone else by the database).
 *  sessionVersion: the sign-in cookie's version; the request is refused unless it is the person's current one (0053). */
export async function withUser<T>(pool: pg.Pool, userId: string, fn: (db: Db) => Promise<T>, actingFirm?: string | null, sessionVersion?: number): Promise<T> {
  const client = await pool.connect();
  const g = guarded(client);
  try {
    await client.query('BEGIN');
    const ok = (await client.query("SELECT set_config('app.user_id', $1, true), CASE WHEN $2::int IS NULL THEN true ELSE session_ok($1::uuid, $2::int) END AS ok",
      [userId, sessionVersion ?? null])).rows[0].ok;
    if (!ok) throw new HttpError(401, 'Please sign in.', 'err.signIn');
    if (actingFirm) await client.query("SELECT set_config('app.acting_firm', $1, true)", [actingFirm]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((e) => g.broke(e));   // a rollback that cannot run means the connection is gone
    throw err;
  } finally {
    g.release();
  }
}

/** The automatic jobs (db/migrations/0051, 0052): ZATCA's answers, paid online payments, recurring invoices, automatic
 *  reminders, the month-end exchange-rate revaluation and bank feed syncs. */
export type SystemJob = 'einvoice' | 'einvoice_assist' | 'online_payment' | 'recurring' | 'reminders' | 'fx' | 'bank_feed';
/** Runs `fn` as the built-in automatic sender, for one company and one job. The database allows nothing else. */
export async function withSystem<T>(pool: pg.Pool, companyId: string, job: SystemJob, fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  const g = guarded(client);
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.user_id', (SELECT system_user_id())::text, true), set_config('app.system_company', $1, true), set_config('app.system_job', $2, true)`,
      [companyId, job]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((e) => g.broke(e));   // a rollback that cannot run means the connection is gone
    throw err;
  } finally {
    g.release();
  }
}
