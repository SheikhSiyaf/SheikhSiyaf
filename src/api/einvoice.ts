// E-invoicing routes: settings, ZATCA onboarding, the e-invoices and sending them. Who may do what is enforced in
// the database (0025_einvoicing.sql); the books team (those who post) sets it up and sends.
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/session.js';
import { HttpError } from './errors.js';
import { uuidParam, type Ctx } from './context.js';
import * as E from '../books/einvoiceService.js';
import { monitor } from '../books/einvoiceMonitor.js';
import * as OE from '../books/ownerEinvoiceService.js';

type Id = { id: string };
async function member(db: Db, companyId: string) {
  if (!(await db.query('SELECT 1 FROM companies WHERE id = $1 AND (id = ANY (app_company_ids()) OR app_company_admin(id))', [companyId])).rows[0]) throw new HttpError(404, 'Not found.', 'err.notFound');
}

/** The ZATCA integration (Settings > ZATCA integration) is for the company Administrator: the firm's partner, a client role that manages users, or the company's separate Administrator login in the admin area (0171). */
async function adminOf(db: Db, companyId: string) {
  if (!(await db.query('SELECT (app_is_company_admin($1) OR app_company_admin($1)) AS ok', [companyId])).rows[0]?.ok) throw new HttpError(403, 'Only the company Administrator can manage the ZATCA integration.', 'err.zatcaAdminOnly');
}

/** A device belongs to a company; whoever works on it must be that company's Administrator (and a member, so another company's device reads as not found). */
async function deviceAdmin(db: Db, deviceId: string) {
  const r = (await db.query('SELECT company_id FROM einvoice_devices WHERE id = $1', [deviceId])).rows[0];
  if (!r) throw new HttpError(404, 'Not found.', 'err.notFound');
  await adminOf(db, r.company_id as string);
}

export function registerEInvoiceRoutes(app: FastifyInstance, { as }: Ctx) {
  const inCompany = <T>(req: Parameters<Ctx['as']>[0], id: string, fn: (db: Db, companyId: string) => Promise<T>) => {
    const companyId = uuidParam(id);
    return as(req, async (db) => { await member(db, companyId); return fn(db, companyId); });
  };
  /** Same, and the person must be the company Administrator. */
  const inAdmin = <T>(req: Parameters<Ctx['as']>[0], id: string, fn: (db: Db, companyId: string) => Promise<T>) =>
    inCompany(req, id, async (db, c) => { await adminOf(db, c); return fn(db, c); });
  app.get<{ Params: Id }>('/api/companies/:id/einvoicing', async (req) => inAdmin(req, req.params.id, (db, c) => E.overview(db, c)));
  // What issuing an invoice will do (nothing / go to a test environment / be reported to ZATCA for real): the issue screen warns and asks accordingly.
  app.get<{ Params: Id }>('/api/companies/:id/einvoicing/mode', async (req) => inCompany(req, req.params.id, (db, c) => E.zatcaMode(db, c)));
  // The ZATCA monitor: read-only, what is recorded about this company's e-invoicing. It never calls ZATCA.
  // Letting Nusuh Books connect this company to ZATCA (db/migrations/0166): switched on here for up to 7 days, off at any time; every step is logged.
  app.get<{ Params: Id }>('/api/companies/:id/einvoicing/support', async (req) => inAdmin(req, req.params.id, (db, c) => OE.supportStatus(db, c)));
  app.post<{ Params: Id; Body: { hours?: unknown } }>('/api/companies/:id/einvoicing/support', async (req) => inAdmin(req, req.params.id, (db, c) => OE.grantSupport(db, c, req.body?.hours)));
  app.post<{ Params: Id }>('/api/companies/:id/einvoicing/support/stop', async (req) => inAdmin(req, req.params.id, (db, c) => OE.revokeSupport(db, c)));
  app.get<{ Params: Id }>('/api/companies/:id/einvoicing/test-invoices', async (req) => inAdmin(req, req.params.id, (db, c) => E.testRuns(db, c)));
  app.post<{ Params: Id; Body: E.TestInvoiceInput }>('/api/companies/:id/einvoicing/test-invoices', async (req) => inAdmin(req, req.params.id, (db, c) => E.sendTestInvoice(db, c, req.body ?? {})));
  app.get<{ Params: Id }>('/api/companies/:id/einvoicing/monitor', async (req) => inAdmin(req, req.params.id, (db, c) => monitor(db, c)));
  app.post<{ Params: Id; Body: Partial<E.Settings> }>('/api/companies/:id/einvoicing/settings', async (req) => inAdmin(req, req.params.id, async (db, c) => { await E.saveSettings(db, c, req.body ?? {}); return { ok: true }; }));
  app.post<{ Params: Id; Body: E.OnboardInput }>('/api/companies/:id/einvoicing/devices', async (req) => inAdmin(req, req.params.id, async (db, c) => ({ id: await E.onboard(db, c, req.body ?? {}) })));
  app.post<{ Params: Id; Body: { otp?: string } }>('/api/einvoicing/devices/:id/renew', async (req) => as(req, async (db) => { await deviceAdmin(db, uuidParam(req.params.id)); return E.renew(db, uuidParam(req.params.id), req.body ?? {}); }));
  app.post<{ Params: Id }>('/api/einvoicing/devices/:id/finish', async (req) => as(req, async (db) => { await deviceAdmin(db, uuidParam(req.params.id)); return E.finishOnboarding(db, uuidParam(req.params.id)); }));
  app.get<{ Params: Id; Querystring: { status?: string } }>('/api/companies/:id/einvoices', async (req) => inAdmin(req, req.params.id, (db, c) => E.list(db, c, req.query.status || undefined)));
  app.post<{ Params: Id }>('/api/companies/:id/einvoices/send-pending', async (req) => inAdmin(req, req.params.id, (db, c) => E.submitPending(db, c)));
  app.post<{ Params: Id }>('/api/einvoices/:id/submit', async (req) => as(req, (db) => E.submit(db, uuidParam(req.params.id))));
  app.get<{ Params: Id; Querystring: { json?: string } }>('/api/einvoices/:id/xml', async (req, reply) => {
    const f = await as(req, (db) => E.xmlOf(db, uuidParam(req.params.id)));
    if (req.query.json === '1') return f;   // the web app saves it as a file
    return reply.header('content-type', 'application/xml; charset=utf-8').header('content-disposition', `attachment; filename="${f.fileName}"`).send(f.xml);
  });
  app.get<{ Params: Id }>('/api/documents/:id/einvoice', async (req) => as(req, (db) => E.forDocument(db, uuidParam(req.params.id))));
  app.post<{ Params: Id }>('/api/documents/:id/einvoice/again', async (req) => {
    const id = uuidParam(req.params.id);
    const eid = await as(req, (db) => E.prepareAgain(db, id));
    if (eid) await as(req, (db) => E.submit(db, eid)).catch(() => undefined);
    return { id: eid };
  });
}

/** After an invoice is issued (in its own transaction), its e-invoice is sent to ZATCA straight away; if ZATCA
 *  cannot be reached it stays pending and is sent again from Sales > E-invoicing. */
export async function sendAfterIssue(as: Ctx['as'], req: Parameters<Ctx['as']>[0], documentId: string) {
  await as(req, async (db) => {
    const e = (await db.query(`SELECT id FROM einvoices WHERE document_id = $1 AND scheme = 'zatca' AND status = 'pending'`, [documentId])).rows[0];
    if (e) await E.submit(db, e.id);
  }).catch(() => undefined);
}
