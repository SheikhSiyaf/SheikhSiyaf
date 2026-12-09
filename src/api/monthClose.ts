// Month-end closing routes. Who may close or reopen is enforced in the database (0143_month_closing.sql).
import type { FastifyInstance } from 'fastify';
import { uuidParam, type Ctx } from './context.js';
import * as M from '../books/monthCloseService.js';
import { HttpError } from './errors.js';

type P = { id: string };

export function registerMonthCloseRoutes(app: FastifyInstance, { as }: Ctx) {
  const inCompany = <T>(req: Parameters<Ctx['as']>[0], id: string, fn: (db: Parameters<Parameters<Ctx['as']>[1]>[0], companyId: string) => Promise<T>) => {
    const companyId = uuidParam(id);
    return as(req, async (db) => {
      if (!(await db.query('SELECT 1 FROM companies WHERE id = $1', [companyId])).rows[0]) throw new HttpError(404, 'Not found.', 'err.notFound');
      return fn(db, companyId);
    });
  };
  app.get<{ Params: P; Querystring: { month?: string } }>('/api/companies/:id/month-close', async (req) =>
    inCompany(req, req.params.id, async (db, c) => ({ ...(await M.overview(db, c, String(req.query.month ?? ''))), months: await M.closedMonths(db, c) })));
  app.post<{ Params: P; Body: { month?: string; answers?: unknown; note?: string } }>('/api/companies/:id/month-close', async (req) =>
    inCompany(req, req.params.id, async (db, c) => ({ id: await M.closeMonth(db, c, String(req.body?.month ?? ''), req.body?.answers, req.body?.note) })));
  app.post<{ Params: P; Body: { reason?: string } }>('/api/month-closings/:id/reopen', async (req) => {
    const id = uuidParam(req.params.id);
    return as(req, async (db) => { await M.reopenMonth(db, id, req.body?.reason); return { ok: true }; });
  });
}
