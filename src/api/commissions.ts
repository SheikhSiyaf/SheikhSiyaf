// Internal commissions on sales invoices (src/books/commissionService.ts). Never part of a printed document, the ZATCA file or the customer's link.
import type { FastifyInstance } from 'fastify';
import { uuidParam, type Ctx } from './context.js';
import * as C from '../books/commissionService.js';

type P = { id: string };

export function registerCommissionRoutes(app: FastifyInstance, { as }: Ctx) {
  const ok = { ok: true };
  app.get<{ Params: P }>('/api/documents/:id/commission', async (req) => as(req, async (db) => ({ commission: await C.getCommission(db, uuidParam(req.params.id)) })));
  app.post<{ Params: P; Body: C.CommissionInput }>('/api/documents/:id/commission', async (req) => as(req, async (db) => { await C.saveCommission(db, uuidParam(req.params.id), req.body ?? {}); return ok; }));
  app.post<{ Params: P }>('/api/documents/:id/commission/remove', async (req) => as(req, async (db) => { await C.removeCommission(db, uuidParam(req.params.id)); return ok; }));
  app.get<{ Params: P }>('/api/companies/:id/commission-payees', async (req) => as(req, (db) => C.payees(db, uuidParam(req.params.id))));
  app.get<{ Params: P; Querystring: C.ListFilter }>('/api/companies/:id/commissions', async (req) => as(req, (db) => C.listCommissions(db, uuidParam(req.params.id), {
    status: req.query.status, payeeId: req.query.payeeId, from: req.query.from, to: req.query.to })));
  // Books the commissions of invoices that were issued before commissions were booked at issue (today's date).
  app.post<{ Params: P }>('/api/companies/:id/commissions/catch-up', async (req) => as(req, async (db) => ({ booked: await C.earnOutstanding(db, uuidParam(req.params.id)) })));
  app.post<{ Params: P; Body: C.PayInput }>('/api/commissions/:id/pay', async (req) => as(req, async (db) => { await C.payCommission(db, uuidParam(req.params.id), req.body ?? {}); return ok; }));
}
