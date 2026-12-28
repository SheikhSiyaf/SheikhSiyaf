// Oman e-invoicing routes (Fawtara). The company's Administrator sets it up and sends test invoices; the books team checks, sends and retries
// the real ones. Nothing here is called by issuing, by the ZATCA routes or by any job, and a company outside Oman is refused by the service.
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/session.js';
import { HttpError } from './errors.js';
import { uuidParam, type Ctx } from './context.js';
import * as O from '../books/omanService.js';
import { hrRulesForm, saveHrRules } from '../books/hrmService.js';

type Id = { id: string };
async function member(db: Db, companyId: string) {
  if (!(await db.query('SELECT 1 FROM companies WHERE id = $1 AND (id = ANY (app_company_ids()) OR app_company_admin(id))', [companyId])).rows[0]) throw new HttpError(404, 'Not found.', 'err.notFound');
}
async function adminOf(db: Db, companyId: string) {
  if (!(await db.query('SELECT (app_is_company_admin($1) OR app_company_admin($1)) AS ok', [companyId])).rows[0]?.ok) throw new HttpError(403, 'Only the company Administrator can manage Oman e-invoicing.', 'err.omanAdminOnly');
}

export function registerOmanRoutes(app: FastifyInstance, { as }: Ctx) {
  const inCompany = <T>(req: Parameters<Ctx['as']>[0], id: string, fn: (db: Db, companyId: string) => Promise<T>) => {
    const companyId = uuidParam(id);
    return as(req, async (db) => { await member(db, companyId); return fn(db, companyId); });
  };
  const inAdmin = <T>(req: Parameters<Ctx['as']>[0], id: string, fn: (db: Db, companyId: string) => Promise<T>) =>
    inCompany(req, id, async (db, c) => { await adminOf(db, c); return fn(db, c); });

  app.get<{ Params: Id }>('/api/companies/:id/oman', async (req) => inAdmin(req, req.params.id, (db, c) => O.overview(db, c)));
  app.post<{ Params: Id; Body: O.SettingsInput }>('/api/companies/:id/oman/settings', async (req) => inAdmin(req, req.params.id, (db, c) => O.saveSettings(db, c, req.body ?? {})));
  app.post<{ Params: Id }>('/api/companies/:id/oman/test-invoice', async (req) => inAdmin(req, req.params.id, (db, c) => O.sendTest(db, c)));
  // HR rules (Oman): the Administrator enters the rates payroll, end of service and vacation pay use; the HR screens read them for their labels.
  app.get<{ Params: Id }>('/api/companies/:id/hr-rules', async (req) => inCompany(req, req.params.id, (db, c) => hrRulesForm(db, c)));
  app.put<{ Params: Id; Body: unknown }>('/api/companies/:id/hr-rules', async (req) => inAdmin(req, req.params.id, async (db, c) => { await saveHrRules(db, c, req.body); return hrRulesForm(db, c); }));
  // the books team
  app.get<{ Params: Id; Querystring: { status?: string } }>('/api/companies/:id/oman/invoices', async (req) => inCompany(req, req.params.id, (db, c) => O.list(db, c, req.query.status || undefined)));
  app.get<{ Params: Id & { doc: string } }>('/api/companies/:id/oman/check/:doc', async (req) => inCompany(req, req.params.id, (db, c) => O.check(db, c, uuidParam(req.params.doc))));
  app.post<{ Params: Id & { doc: string } }>('/api/companies/:id/oman/send/:doc', async (req) => inCompany(req, req.params.id, (db, c) => O.submitDocument(db, c, uuidParam(req.params.doc))));
  app.post<{ Params: Id }>('/api/companies/:id/oman/send-pending', async (req) => inCompany(req, req.params.id, (db, c) => O.sendPending(db, c)));
  app.post<{ Params: Id }>('/api/companies/:id/oman/retry', async (req) => inCompany(req, req.params.id, (db, c) => O.retryDue(db, c)));
}
