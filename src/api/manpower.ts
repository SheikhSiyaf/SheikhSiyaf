// Manpower rental, step M1: rules, contracts and rate cards, assignments, charge types, reminders. Pay on an assignment is behind HRM access (permissions.ts).
import type { FastifyInstance } from 'fastify';
import { dateParam, today, uuidParam, type Ctx } from './context.js';
import * as M from '../books/manpowerService.js';
import { HttpError } from './errors.js';

type P = { id: string };
export function registerManpowerRoutes(app: FastifyInstance, { as }: Ctx) {
  const ok = { ok: true };
  app.get<{ Params: P }>('/api/companies/:id/manpower/rules', async (req) => as(req, (db) => M.rulesView(db, uuidParam(req.params.id))));
  app.post<{ Params: P; Body: { values?: Record<string, unknown>; reviews?: Record<string, 'confirmed' | 'to_confirm'> } }>('/api/companies/:id/manpower/rules', async (req) =>
    as(req, async (db) => { await M.saveRules(db, uuidParam(req.params.id), await M.uid(db), req.body ?? {}); return ok; }));
  app.get<{ Params: P }>('/api/companies/:id/manpower/pick', async (req) => as(req, (db) => M.pickLists(db, uuidParam(req.params.id))));
  app.get<{ Params: P; Querystring: { day?: string } }>('/api/companies/:id/manpower/alerts', async (req) =>
    as(req, (db) => M.alerts(db, uuidParam(req.params.id), dateParam(req.query.day, today()))));

  app.get<{ Params: P }>('/api/companies/:id/manpower/contracts', async (req) => as(req, (db) => M.listContracts(db, uuidParam(req.params.id))));
  app.post<{ Params: P; Body: M.ContractInput }>('/api/companies/:id/manpower/contracts', async (req) =>
    as(req, async (db) => ({ id: await M.saveContract(db, uuidParam(req.params.id), await M.uid(db), req.body ?? {}) })));
  app.get<{ Params: P }>('/api/manpower-contracts/:id', async (req) => as(req, (db) => M.getContract(db, uuidParam(req.params.id))));
  app.post<{ Params: P; Body: M.ContractInput }>('/api/manpower-contracts/:id', async (req) => as(req, async (db) => {
    const k = await M.getContract(db, uuidParam(req.params.id));
    return { id: await M.saveContract(db, k.companyId, await M.uid(db), req.body ?? {}, k.id) };
  }));
  app.post<{ Params: P; Body: { role?: string; per?: string; rate?: string; effectiveFrom?: string; effectiveTo?: string | null } }>('/api/manpower-contracts/:id/rates', async (req) =>
    as(req, async (db) => ({ id: await M.addRate(db, uuidParam(req.params.id), req.body ?? {}) })));
  app.post<{ Params: P; Body: { on?: string } }>('/api/manpower-rates/:id/end', async (req) => as(req, async (db) => { await M.endRate(db, uuidParam(req.params.id), String(req.body?.on ?? '')); return ok; }));

  app.get<{ Params: P; Querystring: { contractId?: string; workerId?: string; status?: string } }>('/api/companies/:id/manpower/assignments', async (req) =>
    as(req, (db) => M.listAssignments(db, uuidParam(req.params.id), req.query)));
  app.post<{ Params: P; Body: M.AssignmentInput }>('/api/companies/:id/manpower/assignments', async (req) =>
    as(req, async (db) => ({ id: await M.saveAssignment(db, uuidParam(req.params.id), await M.uid(db), req.body ?? {}) })));
  app.get<{ Params: P }>('/api/manpower-assignments/:id', async (req) => as(req, (db) => M.getAssignment(db, uuidParam(req.params.id))));
  app.post<{ Params: P; Body: M.AssignmentInput }>('/api/manpower-assignments/:id', async (req) => as(req, async (db) => {
    const a = await M.getAssignment(db, uuidParam(req.params.id));
    return { id: await M.saveAssignment(db, a.companyId, await M.uid(db), req.body ?? {}, a.id) };
  }));
  app.post<{ Params: P; Body: { newWorkerId?: string; from?: string } }>('/api/manpower-assignments/:id/replace', async (req) =>
    as(req, async (db) => ({ id: await M.replaceWorker(db, uuidParam(req.params.id), await M.uid(db), req.body ?? {}) })));
  // pay on an assignment: the permission rule asks for HRM access on these two
  app.get<{ Params: P }>('/api/manpower-assignments/:id/pay', async (req) => as(req, async (db) => (await M.getAssignmentPay(db, uuidParam(req.params.id))) ?? { payRate: null, payPer: 'hour' }));
  app.post<{ Params: P; Body: { payRate?: string | null; payPer?: string } }>('/api/manpower-assignments/:id/pay', async (req) =>
    as(req, async (db) => { await M.saveAssignmentPay(db, uuidParam(req.params.id), req.body ?? {}); return ok; }));

  app.get<{ Params: P }>('/api/companies/:id/manpower/charge-types', async (req) => as(req, (db) => M.listChargeTypes(db, uuidParam(req.params.id))));
  app.post<{ Params: P; Body: M.ChargeTypeInput }>('/api/companies/:id/manpower/charge-types', async (req) =>
    as(req, async (db) => ({ id: await M.saveChargeType(db, uuidParam(req.params.id), req.body ?? {}) })));
  app.post<{ Params: P; Body: M.ChargeTypeInput }>('/api/manpower-charge-types/:id', async (req) => as(req, async (db) => {
    const id = uuidParam(req.params.id);
    const t = (await db.query('SELECT company_id FROM manpower_charge_types WHERE id = $1', [id])).rows[0];
    if (!t) throw new HttpError(404, 'Not found.', 'err.notFound');
    return { id: await M.saveChargeType(db, t.company_id, req.body ?? {}, id) };
  }));
}
