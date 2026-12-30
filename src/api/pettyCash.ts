// Petty cash routes: funds, top-up and replenishment, cash counts, the petty cash book. Permission rules are in permissions.ts (module Expenses; money in also needs Bank).
import type { FastifyInstance } from 'fastify';
import { uuidParam, type Ctx } from './context.js';
import * as P from '../books/pettyCashService.js';
import { pettyCashBookPdf } from '../books/documentPdf.js';

type Id = { Params: { id: string } };
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function registerPettyCashRoutes(app: FastifyInstance, { as }: Ctx) {
  app.get<Id>('/api/companies/:id/petty-cash', async (req) => as(req, (db) => P.listFunds(db, uuidParam(req.params.id))));
  app.post<{ Params: { id: string }; Body: P.FundInput }>('/api/companies/:id/petty-cash', async (req) => as(req, async (db) => ({ id: await P.createFund(db, uuidParam(req.params.id), req.body ?? {}) })));
  app.get<Id>('/api/petty-cash/:id', async (req) => as(req, (db) => P.getFund(db, uuidParam(req.params.id))));
  app.post<{ Params: { id: string }; Body: P.FundInput }>('/api/petty-cash/:id', async (req) => as(req, async (db) => { await P.saveFund(db, uuidParam(req.params.id), req.body ?? {}); return { ok: true }; }));
  app.post<{ Params: { id: string }; Body: P.MoveInput & { kind?: string } }>('/api/petty-cash/:id/top-up', async (req) => as(req, async (db) => ({
    id: await P.move(db, uuidParam(req.params.id), req.body?.kind === 'replenish' ? 'replenish' : 'fund', req.body ?? {}) })));
  app.post<{ Params: { id: string }; Body: P.CountInput }>('/api/petty-cash/:id/count', async (req) => as(req, (db) => P.countCash(db, uuidParam(req.params.id), req.body ?? {})));
  app.get<{ Params: { id: string }; Querystring: { from?: string; to?: string } }>('/api/petty-cash/:id/book', async (req) => as(req, (db) => {
    const today = new Date().toISOString().slice(0, 10);
    return P.book(db, uuidParam(req.params.id), req.query.from && DATE.test(req.query.from) ? req.query.from : `${today.slice(0, 8)}01`, req.query.to && DATE.test(req.query.to) ? req.query.to : today);
  }));
  app.get<{ Params: { id: string }; Querystring: { from?: string; to?: string } }>('/api/petty-cash/:id/book.pdf', async (req, reply) => {
    const today = new Date().toISOString().slice(0, 10);
    const f = await as(req, (db) => pettyCashBookPdf(db, uuidParam(req.params.id), req.query.from && DATE.test(req.query.from) ? req.query.from : `${today.slice(0, 8)}01`, req.query.to && DATE.test(req.query.to) ? req.query.to : today));
    return reply.header('content-type', 'application/pdf').header('content-disposition', `inline; filename="${f.fileName}"`).header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, no-store').send(Buffer.from(f.bytes));
  });
}
