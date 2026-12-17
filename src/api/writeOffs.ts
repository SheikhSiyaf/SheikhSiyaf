// Bad debts, phase 1: write off what a customer will not pay, reverse a write-off, and record money that comes in later.
import type { FastifyInstance } from 'fastify';
import { uuidParam, type Ctx } from './context.js';
import { HttpError, listOf } from './errors.js';
import * as W from '../books/writeOffService.js';

type P = { id: string };
type Q = { contactId?: string; status?: string };
export function registerWriteOffRoutes(app: FastifyInstance, { as }: Ctx) {
  const inCo = <T>(req: Parameters<Ctx['as']>[0], id: string, fn: (db: Parameters<Parameters<Ctx['as']>[1]>[0], companyId: string) => Promise<T>) =>
    as(req, async (db) => {
      const companyId = uuidParam(id);
      if (!(await db.query('SELECT 1 FROM companies WHERE id = $1', [companyId])).rows[0]) throw new HttpError(404, 'Not found.', 'err.notFound');
      return fn(db, companyId);
    });
  app.get<{ Params: P; Querystring: Q }>('/api/companies/:id/write-offs', async (req) =>
    inCo(req, req.params.id, (db, c) => W.listWriteOffs(db, c, { contactId: req.query.contactId ? uuidParam(req.query.contactId) : undefined, status: req.query.status })));
  /** The customer's open invoices a write-off can take, oldest due first. */
  app.get<{ Params: P; Querystring: Q }>('/api/companies/:id/write-offs/open', async (req) =>
    inCo(req, req.params.id, async (db, c) => {
      if (!req.query.contactId) throw new HttpError(400, 'Choose the customer.', 'err.contact');
      return W.openForWriteOff(db, c, uuidParam(req.query.contactId));
    }));
  app.post<{ Params: P; Body: Partial<W.WriteOffInput> }>('/api/companies/:id/write-offs', async (req) =>
    inCo(req, req.params.id, async (db, c) => {
      const b = req.body ?? {};
      const allocations = b.allocations === undefined ? undefined : listOf<{ documentId: string; amount: string }>(b.allocations, 'invoices');
      const id = await W.recordWriteOff(db, c, { contactId: String(b.contactId ?? ''), date: String(b.date ?? ''), reason: String(b.reason ?? ''), note: b.note,
        amount: b.amount, allocations, expenseAccountId: b.expenseAccountId || undefined, costCentreId: b.costCentreId || null });
      return { id };
    }));
  app.get<{ Params: P }>('/api/write-offs/:id', async (req) => as(req, (db) => W.getWriteOff(db, uuidParam(req.params.id))));
  app.post<{ Params: P; Body: { date?: string; reason?: string } }>('/api/write-offs/:id/reverse', async (req) =>
    as(req, async (db) => { await W.reverseWriteOff(db, uuidParam(req.params.id), String(req.body?.date ?? ''), String(req.body?.reason ?? '')); return { ok: true }; }));
  app.post<{ Params: P; Body: Partial<W.RecoveryInput> }>('/api/write-offs/:id/recoveries', async (req) =>
    as(req, async (db) => {
      const b = req.body ?? {};
      return { id: await W.recordRecovery(db, uuidParam(req.params.id), { date: String(b.date ?? ''), amount: String(b.amount ?? ''), accountId: uuidParam(String(b.accountId ?? '')), reference: b.reference }) };
    }));
  app.post<{ Params: P; Body: { date?: string } }>('/api/write-off-recoveries/:id/void', async (req) =>
    as(req, async (db) => { await W.voidRecovery(db, uuidParam(req.params.id), String(req.body?.date ?? '')); return { ok: true }; }));
  /** For the invoice screen: the write-offs an invoice has. */
  app.get<{ Params: P }>('/api/documents/:id/write-offs', async (req) => as(req, (db) => W.writeOffsOfDocument(db, uuidParam(req.params.id))));
}
