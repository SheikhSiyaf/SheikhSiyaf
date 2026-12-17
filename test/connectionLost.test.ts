// Found by the Deep Check of the data import: when the database cuts a connection in the middle of a request (a restart, a failover, a host
// resetting an idle link), the connection that request had checked out emitted an 'error' nobody listened for. Node ended the whole server
// (src/api/main.ts exits on an uncaught exception), so one dropped connection failed every other person's request until the host restarted it.
// The request that owned the connection must fail on its own, the server must keep running, and the next request must work.
import { describe, it, expect } from 'vitest';
import { createPool, withUser, withSystem } from '../src/db/session.js';
import { APP_URL } from './config.js';
import { owner, seed } from './helpers.js';

const waitTick = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('a database connection cut in the middle of a request', () => {
  it('fails that request only: no uncaught error, and the pool still serves the next one', async () => {
    const f = await seed();
    const pool = createPool(APP_URL, { max: 2 });
    const uncaught: unknown[] = [];
    const listener = (e: unknown) => uncaught.push(e);
    process.on('uncaughtException', listener);
    try {
      await expect(withUser(pool, f.a.clientAccountant, async (db) => {
        const pid = (await db.query('SELECT pg_backend_pid() AS p')).rows[0].p as number;
        await owner.query('SELECT pg_terminate_backend($1)', [pid]);
        await waitTick(300);                       // the connection sits idle inside the request while the database has already cut it
        return db.query('SELECT 1');
      })).rejects.toThrow();
      await waitTick(300);
      expect(uncaught).toEqual([]);
      const again = await withUser(pool, f.a.clientAccountant, async (db) => (await db.query('SELECT 1 AS x')).rows[0].x);
      expect(again).toBe(1);
    } finally {
      process.off('uncaughtException', listener);
      await pool.end();
    }
  });

  it('the same holds for the built-in automatic sender', async () => {
    const f = await seed();
    const pool = createPool(APP_URL, { max: 2 });
    const uncaught: unknown[] = [];
    const listener = (e: unknown) => uncaught.push(e);
    process.on('uncaughtException', listener);
    try {
      await expect(withSystem(pool, f.a.id, 'reminders', async (db) => {
        const pid = (await db.query('SELECT pg_backend_pid() AS p')).rows[0].p as number;
        await owner.query('SELECT pg_terminate_backend($1)', [pid]);
        await waitTick(300);
        return db.query('SELECT 1');
      })).rejects.toThrow();
      await waitTick(300);
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', listener);
      await pool.end();
    }
  });
});
