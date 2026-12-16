// The audit log screen's route: Settings > Audit log. Who may read it is decided in the service (the Administrator and the titles with Reports access).
import type { FastifyInstance } from 'fastify';
import { uuidParam, type Ctx } from './context.js';
import * as A from '../books/auditTrailService.js';

export function registerAuditTrailRoutes(app: FastifyInstance, { as }: Ctx) {
  app.get<{ Params: { id: string }; Querystring: Record<string, string | undefined> }>('/api/companies/:id/audit-trail', async (req) =>
    as(req, (db) => A.trail(db, uuidParam(req.params.id), {
      from: req.query.from || undefined, to: req.query.to || undefined, userId: req.query.user || undefined,
      kind: req.query.kind || undefined, action: req.query.action || undefined, before: req.query.before || undefined,
    })));
}
