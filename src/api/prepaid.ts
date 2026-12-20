// Costs spread over months (db/migrations/0177): what is waiting to be released, and releasing a month at month end.
import type { FastifyInstance } from 'fastify';
import { uuidParam, type Ctx } from './context.js';
import * as P from '../books/prepaidService.js';
import { HttpError } from './errors.js';

type Id = { id: string };

export function registerPrepaidRoutes(app: FastifyInstance, { as }: Ctx) {
  const inCompany = <T>(req: Parameters<Ctx['as']>[0], id: string, fn: (db: Parameters<Parameters<Ctx['as']>[1]>[0], companyId: string) => Promise<T>) => {
    const companyId = uuidParam(id);
    return as(req, async (db) => {
      if (!(await db.query('SELECT 1 FROM companies WHERE id = $1', [companyId])).rows[0]) throw new HttpError(404, 'Not found.', 'err.notFound');
      return fn(db, companyId);
    });
  };
  app.get<{ Params: Id }>('/api/companies/:id/prepaid', async (req) => inCompany(req, req.params.id, (db, c) => P.overview(db, c)));
  app.post<{ Params: Id; Body: { periodEnd?: string } }>('/api/companies/:id/prepaid/release', async (req) =>
    inCompany(req, req.params.id, (db, c) => P.release(db, c, String(req.body?.periodEnd ?? ''))));
}
