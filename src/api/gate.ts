// Gate pass routes: trucks coming in, the list a delivery note picks from, the exit approval.
import { gatePassPdf } from '../books/documentPdf.js';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/session.js';
import { HttpError } from './errors.js';
import { uuidParam, type Ctx } from './context.js';
import * as G from '../books/gateService.js';

type P = { id: string };

export function registerGateRoutes(app: FastifyInstance, { as }: Ctx) {
  const inCompany = <T>(req: Parameters<Ctx['as']>[0], id: string, fn: (db: Db, companyId: string) => Promise<T>) => {
    const companyId = uuidParam(id);
    return as(req, async (db) => {
      if (!(await db.query('SELECT 1 FROM companies WHERE id = $1', [companyId])).rows[0]) throw new HttpError(404, 'Not found.', 'err.notFound');
      return fn(db, companyId);
    });
  };
  const ok = { ok: true };
  app.get<{ Params: P; Querystring: { status?: string; q?: string } }>('/api/companies/:id/gate-visits', async (req) =>
    inCompany(req, req.params.id, (db, c) => G.listVisits(db, c, req.query.status, req.query.q ?? '')));
  app.get<{ Params: P }>('/api/companies/:id/gate-visits/inside', async (req) => inCompany(req, req.params.id, (db, c) => G.insideTrucks(db, c)));
  app.post<{ Params: P; Body: G.VisitInput }>('/api/companies/:id/gate-visits', async (req) =>
    inCompany(req, req.params.id, async (db, c) => ({ id: await G.registerVisit(db, c, req.body ?? {}) })));
  app.get<{ Params: P }>('/api/gate-visits/:id', async (req) => as(req, (db) => G.getVisit(db, uuidParam(req.params.id))));
  // the gate pass as a PDF made on the server
  app.get<{ Params: P }>('/api/gate-visits/:id/pdf', async (req, reply) => {
    const f = await as(req, (db) => gatePassPdf(db, uuidParam(req.params.id)));
    return reply.header('content-type', 'application/pdf').header('content-disposition', `inline; filename="${f.fileName}"`).header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, no-store').send(Buffer.from(f.bytes));
  });
  app.post<{ Params: P; Body: G.VisitInput }>('/api/gate-visits/:id', async (req) => as(req, async (db) => { await G.updateVisit(db, uuidParam(req.params.id), req.body ?? {}); return ok; }));
  app.post<{ Params: P; Body: { reason?: string } }>('/api/gate-visits/:id/approve-exit', async (req) => as(req, async (db) => { await G.approveExit(db, uuidParam(req.params.id), req.body?.reason); return ok; }));
  app.post<{ Params: P; Body: { reason?: string } }>('/api/gate-visits/:id/cancel', async (req) => as(req, async (db) => { await G.cancelVisit(db, uuidParam(req.params.id), req.body?.reason); return ok; }));
}
