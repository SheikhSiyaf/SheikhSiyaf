// Employee self-service routes (src/books/employeeLinks.ts, db/migrations/0113).
// Staff: make or stop an employee's link, see and deal with the claims employees sent. Who may do what: src/api/permissions.ts.
// Public (no sign-in; the secret in the address is the credential; limited in hardening.ts): the employee's own page.
import type { FastifyInstance } from 'fastify';
import { HttpError } from './errors.js';
import { uuidParam, type Ctx } from './context.js';
import * as L from '../books/employeeLinks.js';

type P = { id: string };
type Token = { token: string };
const gone = () => new HttpError(404, 'This link is not valid any more.', 'err.notFound');

export function registerEmployeeLinkRoutes(app: FastifyInstance, { as, pool }: Ctx) {
  const ok = { ok: true };
  // ---- staff
  app.get<{ Params: P }>('/api/companies/:id/hr/employee-links', async (req) => as(req, (db) => L.listLinks(db, uuidParam(req.params.id))));
  app.post<{ Params: P }>('/api/employees/:id/link', async (req) => as(req, (db) => L.createLink(db, uuidParam(req.params.id))));
  app.post<{ Params: P }>('/api/employees/:id/link/revoke', async (req) => as(req, async (db) => { await L.revokeLink(db, uuidParam(req.params.id)); return ok; }));
  app.get<{ Params: P; Querystring: { status?: string } }>('/api/companies/:id/employee-claims', async (req) =>
    as(req, (db) => L.listSubmissions(db, uuidParam(req.params.id), ['new', 'converted', 'declined', 'all'].includes(String(req.query.status)) ? String(req.query.status) : 'new')));
  app.post<{ Params: P }>('/api/employee-claims/:id/convert', async (req) => as(req, async (db) => ({ id: await L.convertSubmission(db, uuidParam(req.params.id)) })));
  app.post<{ Params: P; Body: { reason?: string } }>('/api/employee-claims/:id/decline', async (req) => as(req, async (db) => { await L.declineSubmission(db, uuidParam(req.params.id), req.body?.reason); return ok; }));
  app.get<{ Params: P }>('/api/employee-claims/:id/receipt', async (req) => as(req, async (db) => {
    const f = await L.receiptFile(db, uuidParam(req.params.id));
    return { fileName: f.fileName, contentType: f.contentType, data: f.bytes.toString('base64') };
  }));

  // ---- public: the employee's own page. A wrong, unknown, stopped or expired secret looks the same.
  app.get<{ Params: Token }>('/api/public/employee/:token', async (req) => {
    const r = await L.peek(pool, req.params.token);
    if (!r) throw gone();
    return r;
  });
  app.post<{ Params: Token; Body: L.SendClaimInput }>('/api/public/employee/:token/claim', { bodyLimit: 8 * 1024 * 1024 }, async (req) => {
    const id = await L.sendClaim(pool, req.params.token, req.body ?? {});
    if (!id) throw gone();
    return { id };
  });
  app.post<{ Params: Token; Body: { startDate?: string; endDate?: string; reason?: string } }>('/api/public/employee/:token/leave', async (req) => {
    const id = await L.requestLeave(pool, req.params.token, req.body ?? {});
    if (!id) throw gone();
    return { id };
  });
  app.post<{ Params: Token & { id: string } }>('/api/public/employee/:token/leave/:id/cancel', async (req) => {
    const r = await L.cancelLeave(pool, req.params.token, req.params.id);
    if (r === null) throw gone();
    return { cancelled: r };
  });
}
