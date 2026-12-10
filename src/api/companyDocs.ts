// Company settings for documents: branding, the logo, defaults per document type, bank details (src/books/companyDocsService.ts).
import type { FastifyInstance } from 'fastify';
import { uuidParam, type Ctx } from './context.js';
import { HttpError } from './errors.js';
import * as D from '../books/companyDocsService.js';
import * as F from '../books/documentFieldsService.js';

type P = { id: string };
export function registerCompanyDocsRoutes(app: FastifyInstance, { as }: Ctx) {
  const ok = { ok: true };
  const id = (req: { params: P }) => uuidParam(req.params.id);
  app.get<{ Params: P }>('/api/companies/:id/document-settings', async (req) => as(req, (db) => D.getAll(db, id(req))));
  app.get<{ Params: P }>('/api/companies/:id/branding', async (req) => as(req, (db) => D.getBrandingChecked(db, id(req))));
  app.post<{ Params: P; Body: D.BrandingInput }>('/api/companies/:id/branding', async (req) => as(req, async (db) => { await D.saveBranding(db, id(req), req.body ?? {}); return ok; }));
  app.post<{ Params: P; Body: D.BankInput }>('/api/companies/:id/bank-details', async (req) => as(req, async (db) => { await D.saveBank(db, id(req), req.body ?? {}); return ok; }));
  app.post<{ Params: P & { type: string }; Body: D.DocSettingInput }>('/api/companies/:id/document-settings/:type', async (req) => as(req, async (db) => { await D.saveDocSetting(db, id(req), String(req.params.type), req.body ?? {}); return ok; }));
  app.post<{ Params: P; Body: { hiddenModules?: unknown } }>('/api/companies/:id/menu', async (req) => as(req, async (db) => { await D.saveMenu(db, id(req), req.body ?? {}); return ok; }));
  // extra fields on documents (db/migrations/0116)
  app.get<{ Params: P }>('/api/companies/:id/document-fields', async (req) => as(req, (db) => F.listFields(db, id(req), true)));
  app.post<{ Params: P; Body: F.FieldInput }>('/api/companies/:id/document-fields', async (req) => as(req, async (db) => ({ id: await F.saveField(db, id(req), req.body ?? {}) })));
  app.get<{ Params: P }>('/api/documents/:id/custom-values', async (req) => as(req, (db) => F.documentFields(db, id(req))));
  app.post<{ Params: P; Body: { values?: unknown } }>('/api/documents/:id/custom-values', async (req) => as(req, async (db) => { await F.setCustomValues(db, id(req), req.body?.values ?? {}); return ok; }));
  // the logo: a PNG or JPG sent as base64 (up to 2 MB), kept privately and shown only to the company's own signed-in people
  app.post<{ Params: P; Body: { fileName?: string; data?: string } }>('/api/companies/:id/logo', { bodyLimit: 3.5 * 1024 * 1024 }, async (req) => as(req, (db) => D.saveLogo(db, id(req), req.body ?? {})));
  app.post<{ Params: P }>('/api/companies/:id/logo/remove', async (req) => as(req, async (db) => { await D.removeLogo(db, id(req)); return ok; }));
  // the company's stamp (0148): the same checks as the logo; the switch per document type and the print size are separate calls
  app.post<{ Params: P; Body: { fileName?: string; data?: string } }>('/api/companies/:id/stamp', { bodyLimit: 3.5 * 1024 * 1024 }, async (req) => as(req, (db) => D.saveStamp(db, id(req), req.body ?? {})));
  app.post<{ Params: P }>('/api/companies/:id/stamp/remove', async (req) => as(req, async (db) => { await D.removeStamp(db, id(req)); return ok; }));
  app.post<{ Params: P; Body: { size?: unknown } }>('/api/companies/:id/stamp/size', async (req) => as(req, async (db) => { await D.saveStampSize(db, id(req), req.body?.size); return ok; }));
  app.post<{ Params: P & { type: string }; Body: { on?: unknown } }>('/api/companies/:id/document-settings/:type/stamp', async (req) => as(req, async (db) => { await D.saveDocStamp(db, id(req), String(req.params.type), req.body?.on); return ok; }));
  app.get<{ Params: P }>('/api/companies/:id/stamp', async (req, reply) => {
    const l = await as(req, (db) => D.getStamp(db, id(req)));
    if (!l) throw new HttpError(404, 'Not found.', 'err.notFound');
    return reply.header('content-type', l.contentType).header('x-content-type-options', 'nosniff').header('cache-control', 'private, max-age=0, must-revalidate').header('etag', `"${l.sha256}"`)
      .header('content-security-policy', "default-src 'none'; sandbox").send(l.data);
  });
  app.get<{ Params: P }>('/api/companies/:id/logo', async (req, reply) => {
    const l = await as(req, (db) => D.getLogo(db, id(req)));
    if (!l) throw new HttpError(404, 'Not found.', 'err.notFound');
    return reply.header('content-type', l.contentType).header('x-content-type-options', 'nosniff').header('cache-control', 'private, max-age=0, must-revalidate').header('etag', `"${l.sha256}"`)
      .header('content-security-policy', "default-src 'none'; sandbox").send(l.data);
  });
}
