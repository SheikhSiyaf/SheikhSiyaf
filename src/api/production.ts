// Production, step P1: formulas, production orders and the "Complete production" step.
// Access: the Production module (permissions.ts); every function in the service also refuses a company without the module.
import type { FastifyInstance } from 'fastify';
import { uuidParam, type Ctx } from './context.js';
import * as P from '../books/productionService.js';

type Id = { id: string };
export function registerProductionRoutes(app: FastifyInstance, { as }: Ctx) {
  const co = (req: { params: unknown }) => uuidParam((req.params as Id).id);

  app.get<{ Params: Id }>('/api/companies/:id/production/pick', async (req) => as(req, (db) => P.pickLists(db, co(req))));

  app.get<{ Params: Id }>('/api/companies/:id/production/boms', async (req) => as(req, (db) => P.listBoms(db, co(req))));
  app.post<{ Params: Id; Body: P.BomInput }>('/api/companies/:id/production/boms', async (req) => as(req, async (db) => ({ id: await P.saveBom(db, co(req), req.body ?? {}) })));
  app.get<{ Params: Id }>('/api/boms/:id', async (req) => as(req, (db) => P.getBom(db, uuidParam(req.params.id))));
  app.post<{ Params: Id; Body: P.BomInput }>('/api/boms/:id', async (req) => as(req, async (db) => {
    const b = await P.getBom(db, uuidParam(req.params.id));
    return { id: await P.saveBom(db, await P.companyOfBom(db, b.id), req.body ?? {}, b.id) };
  }));

  app.get<{ Params: Id; Querystring: { bomId?: string; qty?: string; warehouseId?: string } }>('/api/companies/:id/production/availability', async (req) => as(req, (db) => P.availability(db, co(req), req.query)));
  app.get<{ Params: Id; Querystring: { orderIds?: string; from?: string; to?: string } }>('/api/companies/:id/production/requirements', async (req) =>
    as(req, (db) => P.requirements(db, co(req), { orderIds: req.query.orderIds === undefined ? undefined : req.query.orderIds.split(',').filter(Boolean), from: req.query.from, to: req.query.to })));
  app.get<{ Params: Id; Querystring: { month?: string } }>('/api/companies/:id/production/calendar', async (req) => as(req, (db) => P.calendar(db, co(req), req.query)));
  app.get<{ Params: Id; Querystring: { days?: string; asOf?: string } }>('/api/companies/:id/production/lots', async (req) => as(req, (db) => P.listLots(db, co(req), req.query)));
  app.get<{ Params: Id; Querystring: { processorId?: string; orderId?: string } }>('/api/companies/:id/production/processor-bills', async (req) =>
    as(req, (db) => P.processorBills(db, co(req), String(req.query.processorId ?? ''), req.query.orderId)));

  app.get<{ Params: Id; Querystring: { month?: string } }>('/api/companies/:id/production/summary', async (req) => as(req, (db) => P.monthlySummary(db, co(req), req.query.month)));
  app.get<{ Params: Id }>('/api/companies/:id/production/waste', async (req) => as(req, (db) => P.reusableWaste(db, co(req))));
  app.post<{ Params: Id; Body: P.WasteInput }>('/api/companies/:id/production/waste', async (req) => as(req, (db) => P.recordWaste(db, co(req), req.body ?? {})));

  app.get<{ Params: Id; Querystring: { q?: string } }>('/api/companies/:id/production/orders', async (req) => as(req, (db) => P.listOrders(db, co(req), req.query.q)));
  app.post<{ Params: Id; Body: P.OrderInput }>('/api/companies/:id/production/orders', async (req) => as(req, async (db) => ({ id: await P.saveOrder(db, co(req), req.body ?? {}) })));
  app.get<{ Params: Id }>('/api/production-orders/:id', async (req) => as(req, (db) => P.getOrder(db, uuidParam(req.params.id))));
  app.post<{ Params: Id; Body: P.OrderInput }>('/api/production-orders/:id', async (req) => as(req, async (db) => {
    const o = await P.getOrder(db, uuidParam(req.params.id));
    return { id: await P.saveOrder(db, await P.companyOfOrder(db, o.id), req.body ?? {}, o.id) };
  }));
  app.post<{ Params: Id; Body: P.CompleteInput }>('/api/production-orders/:id/complete', async (req) => as(req, (db) => P.completeOrder(db, uuidParam(req.params.id), req.body ?? {})));
  app.post<{ Params: Id }>('/api/production-orders/:id/cancel', async (req) => as(req, async (db) => { await P.cancelOrder(db, uuidParam(req.params.id)); return { ok: true }; }));
}
