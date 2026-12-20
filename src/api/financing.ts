// Leases and financed purchases (db/migrations/0178): the schedule preview, saving a draft, starting it, and paying each instalment.
import type { FastifyInstance } from 'fastify';
import { uuidParam, type Ctx } from './context.js';
import * as F from '../books/financingService.js';
import { HttpError } from './errors.js';

type Id = { id: string };
type Fid = { id: string; fid: string };

export function registerFinancingRoutes(app: FastifyInstance, { as }: Ctx) {
  const inCompany = <T>(req: Parameters<Ctx['as']>[0], id: string, fn: (db: Parameters<Parameters<Ctx['as']>[1]>[0], companyId: string) => Promise<T>) => {
    const companyId = uuidParam(id);
    return as(req, async (db) => {
      if (!(await db.query('SELECT 1 FROM companies WHERE id = $1', [companyId])).rows[0]) throw new HttpError(404, 'Not found.', 'err.notFound');
      return fn(db, companyId);
    });
  };
  const body = (req: { body?: unknown }) => (req.body ?? {}) as F.FinancingInput;

  app.get<{ Params: Id }>('/api/companies/:id/financings', async (req) => inCompany(req, req.params.id, async (db, c) => F.list(db, c, await F.todayOf(db, c))));
  app.post<{ Params: Id }>('/api/companies/:id/financings/preview', async (req) => inCompany(req, req.params.id, (db, c) => F.preview(db, c, body(req))));
  app.post<{ Params: Id }>('/api/companies/:id/financings', async (req, reply) => inCompany(req, req.params.id, async (db, c) => { reply.code(201); return { id: await F.create(db, c, body(req)) }; }));
  app.get<{ Params: Fid }>('/api/companies/:id/financings/:fid', async (req) => inCompany(req, req.params.id, async (db, c) => F.get(db, c, uuidParam(req.params.fid), await F.todayOf(db, c))));
  app.put<{ Params: Fid }>('/api/companies/:id/financings/:fid', async (req) => inCompany(req, req.params.id, async (db, c) => ({ id: await F.update(db, c, uuidParam(req.params.fid), body(req)) })));
  app.delete<{ Params: Fid }>('/api/companies/:id/financings/:fid', async (req) => inCompany(req, req.params.id, async (db, c) => { await F.remove(db, c, uuidParam(req.params.fid)); return { ok: true }; }));
  app.post<{ Params: Fid; Body: { bankAccountId?: string | null } }>('/api/companies/:id/financings/:fid/start', async (req) =>
    inCompany(req, req.params.id, (db, c) => F.start(db, c, uuidParam(req.params.fid), { bankAccountId: req.body?.bankAccountId })));
  app.post<{ Params: Fid & { no: string }; Body: { date?: string; bankAccountId?: string | null } }>('/api/companies/:id/financings/:fid/instalments/:no/pay', async (req) =>
    inCompany(req, req.params.id, (db, c) => F.payInstalment(db, c, uuidParam(req.params.fid), Number(req.params.no), { date: req.body?.date, bankAccountId: req.body?.bankAccountId })));
}
