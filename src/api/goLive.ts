// Migration and go-live routes. Who may do what is enforced in the database (db/migrations/0106_go_live.sql).
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/session.js';
import { HttpError } from './errors.js';
import { uuidParam, type Ctx } from './context.js';
import * as G from '../books/goLiveService.js';

type P = { id: string };

export function registerGoLiveRoutes(app: FastifyInstance, { as }: Ctx) {
  const inCompany = <T>(req: Parameters<Ctx['as']>[0], id: string, fn: (db: Db, companyId: string) => Promise<T>) => {
    const companyId = uuidParam(id);
    return as(req, async (db) => {
      if (!(await db.query('SELECT 1 FROM companies WHERE id = $1', [companyId])).rows[0]) throw new HttpError(404, 'Not found.', 'err.notFound');
      return fn(db, companyId);
    });
  };
  const ok = { ok: true };
  app.get<{ Params: P }>('/api/companies/:id/go-live', async (req) => inCompany(req, req.params.id, (db, c) => G.status(db, c)));
  app.post<{ Params: P; Body: { goLiveDate?: string; targetDate?: string | null } }>('/api/companies/:id/go-live/start',
    async (req) => inCompany(req, req.params.id, async (db, c) => { await G.start(db, c, req.body ?? {}); return ok; }));
  app.post<{ Params: P }>('/api/companies/:id/go-live/submit', async (req) => inCompany(req, req.params.id, async (db, c) => { await G.submit(db, c); return ok; }));
  app.post<{ Params: P; Body: { note?: string } }>('/api/companies/:id/go-live/return',
    async (req) => inCompany(req, req.params.id, async (db, c) => { await G.returnForFixes(db, c, String(req.body?.note ?? '')); return ok; }));
  app.post<{ Params: P; Body: { key?: string; done?: boolean } }>('/api/companies/:id/go-live/tick',
    async (req) => inCompany(req, req.params.id, async (db, c) => { await G.tick(db, c, String(req.body?.key ?? ''), req.body?.done !== false); return ok; }));
  app.post<{ Params: P }>('/api/companies/:id/go-live/approve', async (req) => inCompany(req, req.params.id, async (db, c) => { await G.approve(db, c); return ok; }));
}
