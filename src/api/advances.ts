// Advance payments from customers: take one (Payments received), see what a customer has, and take it off a draft invoice.
import type { FastifyInstance } from 'fastify';
import { uuidParam, type Ctx } from './context.js';
import { HttpError } from './errors.js';
import * as A from '../books/advanceService.js';

type P = { id: string };
export function registerAdvanceRoutes(app: FastifyInstance, { as }: Ctx) {
  const inCo = <T>(req: Parameters<Ctx['as']>[0], id: string, fn: (db: Parameters<Parameters<Ctx['as']>[1]>[0], companyId: string) => Promise<T>) =>
    as(req, async (db) => {
      const companyId = uuidParam(id);
      if (!(await db.query('SELECT 1 FROM companies WHERE id = $1', [companyId])).rows[0]) throw new HttpError(404, 'Not found.', 'err.notFound');
      return fn(db, companyId);
    });
  app.get<{ Params: P; Querystring: { contactId?: string } }>('/api/companies/:id/advances/available', async (req) =>
    inCo(req, req.params.id, async (db, c) => {
      if (!req.query.contactId) return { mode: await A.advanceMode(db, c), invoices: [], receipts: [] };
      return A.availableAdvances(db, c, uuidParam(req.query.contactId));
    }));
  app.get<{ Params: P }>('/api/companies/:id/advances/mode', async (req) => inCo(req, req.params.id, async (db, c) => ({ mode: await A.advanceMode(db, c) })));
  app.post<{ Params: P; Body: A.ReceiveAdvanceInput }>('/api/companies/:id/advances', async (req) =>
    inCo(req, req.params.id, (db, c) => A.receiveAdvance(db, c, req.body ?? {})));
  // On a draft invoice: take an advance invoice or an advance receipt off it, or put it back.
  app.post<{ Params: P; Body: { advanceId?: string; paymentId?: string; amount?: string } }>('/api/documents/:id/advances', async (req) =>
    as(req, async (db) => {
      const b = req.body ?? {};
      if (b.paymentId) await A.applyReceipt(db, uuidParam(req.params.id), uuidParam(b.paymentId), b.amount);
      else if (b.advanceId) await A.deduct(db, uuidParam(req.params.id), uuidParam(b.advanceId), b.amount);
      else throw new HttpError(400, 'Choose the advance.', 'err.format');
      return { ok: true };
    }));
  app.post<{ Params: P; Body: { advanceId?: string; paymentId?: string } }>('/api/documents/:id/advances/remove', async (req) =>
    as(req, async (db) => {
      const b = req.body ?? {};
      if (b.paymentId) await A.removeReceipt(db, uuidParam(req.params.id), uuidParam(b.paymentId));
      else if (b.advanceId) await A.removeDeduction(db, uuidParam(req.params.id), uuidParam(b.advanceId));
      else throw new HttpError(400, 'Choose the advance.', 'err.format');
      return { ok: true };
    }));
}
