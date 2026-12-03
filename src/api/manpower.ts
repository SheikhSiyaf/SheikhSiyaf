// Manpower rental, step M1: rules, contracts and rate cards, assignments, charge types, reminders. Pay on an assignment is behind HRM access (permissions.ts).
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/session.js';
import { dateParam, today, uuidParam, type Ctx } from './context.js';
import * as M from '../books/manpowerService.js';
import * as T from '../books/manpowerTimesheets.js';
import * as O from '../books/manpowerOutputs.js';
import * as A from '../books/manpowerAdvances.js';
import * as AC from '../books/manpowerAccruals.js';
import * as CH from '../books/manpowerCharges.js';
import * as RP from '../books/manpowerReports.js';
import { extractTimesheet, extractConfig } from '../books/manpowerExtract.js';
import { Limiter } from '../books/documentExtract.js';
import { HttpError } from './errors.js';

type P = { id: string };
export function registerManpowerRoutes(app: FastifyInstance, { as, pool, opts }: Ctx) {
  const perHour = new Limiter(10, 60 * 60 * 1000), perDay = new Limiter(30, 24 * 60 * 60 * 1000);
  let running = 0;
  const ok = { ok: true };
  // A company the person is not a member of answers "not found" like every other company route, instead of an empty list or the legal defaults (RLS already
  // kept every row out, and writes were refused, but a 200 for a company that is not theirs is the wrong answer).
  const asCo = <T>(req: Parameters<Ctx['as']>[0], fn: (db: Db) => Promise<T>) => as(req, async (db) => {
    const { rows } = await db.query('SELECT 1 FROM companies WHERE id = $1', [uuidParam((req.params as { id: string }).id)]);
    if (!rows[0]) throw new HttpError(404, 'Not found.', 'err.notFound');
    return fn(db);
  });

  app.get<{ Params: P }>('/api/companies/:id/manpower/rules', async (req) => asCo(req, (db) => M.rulesView(db, uuidParam(req.params.id))));
  app.post<{ Params: P; Body: { values?: Record<string, unknown>; reviews?: Record<string, 'confirmed' | 'to_confirm'> } }>('/api/companies/:id/manpower/rules', async (req) =>
    asCo(req, async (db) => { await M.saveRules(db, uuidParam(req.params.id), await M.uid(db), req.body ?? {}); return ok; }));
  app.get<{ Params: P }>('/api/companies/:id/manpower/pick', async (req) => asCo(req, (db) => M.pickLists(db, uuidParam(req.params.id))));
  app.get<{ Params: P; Querystring: { day?: string } }>('/api/companies/:id/manpower/alerts', async (req) =>
    asCo(req, (db) => M.alerts(db, uuidParam(req.params.id), dateParam(req.query.day, today()))));

  app.get<{ Params: P }>('/api/companies/:id/manpower/contracts', async (req) => asCo(req, (db) => M.listContracts(db, uuidParam(req.params.id))));
  app.post<{ Params: P; Body: M.ContractInput }>('/api/companies/:id/manpower/contracts', async (req) =>
    asCo(req, async (db) => ({ id: await M.saveContract(db, uuidParam(req.params.id), await M.uid(db), req.body ?? {}) })));
  app.get<{ Params: P }>('/api/manpower-contracts/:id', async (req) => as(req, (db) => M.getContract(db, uuidParam(req.params.id))));
  app.post<{ Params: P; Body: M.ContractInput }>('/api/manpower-contracts/:id', async (req) => as(req, async (db) => {
    const k = await M.getContract(db, uuidParam(req.params.id));
    return { id: await M.saveContract(db, k.companyId, await M.uid(db), req.body ?? {}, k.id) };
  }));
  app.post<{ Params: P; Body: { role?: string; per?: string; rate?: string; effectiveFrom?: string; effectiveTo?: string | null } }>('/api/manpower-contracts/:id/rates', async (req) =>
    as(req, async (db) => ({ id: await M.addRate(db, uuidParam(req.params.id), req.body ?? {}) })));
  app.post<{ Params: P; Body: { on?: string } }>('/api/manpower-rates/:id/end', async (req) => as(req, async (db) => { await M.endRate(db, uuidParam(req.params.id), String(req.body?.on ?? '')); return ok; }));

  app.get<{ Params: P; Querystring: { contractId?: string; workerId?: string; status?: string } }>('/api/companies/:id/manpower/assignments', async (req) =>
    asCo(req, (db) => M.listAssignments(db, uuidParam(req.params.id), req.query)));
  app.post<{ Params: P; Body: M.AssignmentInput }>('/api/companies/:id/manpower/assignments', async (req) =>
    asCo(req, async (db) => ({ id: await M.saveAssignment(db, uuidParam(req.params.id), await M.uid(db), req.body ?? {}) })));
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

  // ---- timesheets (step M2)
  const month = (q: { month?: string }) => String(q.month ?? new Date().toISOString().slice(0, 7));
  app.get<{ Params: P; Querystring: { month?: string } }>('/api/companies/:id/manpower/timesheets', async (req) => asCo(req, (db) => T.list(db, uuidParam(req.params.id), month(req.query))));
  app.get<{ Params: P; Querystring: { month?: string } }>('/api/companies/:id/manpower/timesheet-grid', async (req) => asCo(req, (db) => T.grid(db, uuidParam(req.params.id), month(req.query))));
  app.post<{ Params: P; Body: { month?: string } }>('/api/companies/:id/manpower/timesheets/create-month', async (req) => asCo(req, async (db) => ({ created: await T.createMonth(db, uuidParam(req.params.id), String(req.body?.month ?? '')) })));
  app.post<{ Params: P; Body: { month?: string; text?: string } }>('/api/companies/:id/manpower/timesheets/import', async (req) =>
    asCo(req, (db) => T.importCsv(db, uuidParam(req.params.id), String(req.body?.month ?? ''), String(req.body?.text ?? '').slice(0, 400_000))));
  app.post<{ Params: P; Body: { month?: string; text?: string } }>('/api/companies/:id/manpower/timesheets/import-preview', async (req) =>
    asCo(req, (db) => T.previewImport(db, uuidParam(req.params.id), String(req.body?.month ?? ''), String(req.body?.text ?? '').slice(0, 400_000))));
  // a photo or PDF of a signed timesheet read into draft lines: needs the customer's tick, is limited per person and in total, and keeps nothing
  app.post<{ Params: P; Body: { month?: string; fileBase64?: unknown; fileType?: unknown; consent?: unknown } }>('/api/companies/:id/manpower/timesheets/extract', { bodyLimit: 8 * 1024 * 1024 }, async (req) => {
    const cfg = extractConfig();
    if (!cfg.enabled) throw new HttpError(400, 'Reading a PDF or picture is not switched on yet. Use an Excel or CSV file.', 'err.extractOff');
    await asCo(req, (db) => db.query('SELECT 1 FROM companies WHERE id = $1', [uuidParam(req.params.id)]).then((r) => { if (!r.rows[0]) throw new HttpError(404, 'Not found.', 'err.notFound'); }));
    if (!perHour.take(req.userId ?? 'x') || !perDay.take(req.userId ?? 'x')) throw new HttpError(429, 'Too many files read just now. Try again later, or use an Excel or CSV file.', 'err.rateLimited');
    if (running >= 3) throw new HttpError(429, 'The reader is busy. Try again in a minute.', 'err.rateLimited');
    running++;
    try { return await extractTimesheet(cfg, req.body ?? {}, opts.extractFetch); } finally { running--; }
  });
  app.get<{ Params: P; Querystring: { month?: string } }>('/api/companies/:id/manpower/outputs', async (req) => asCo(req, (db) => O.listOutputs(db, uuidParam(req.params.id), month(req.query))));
  app.get<{ Params: P }>('/api/manpower-timesheets/:id', async (req) => as(req, (db) => T.get(db, uuidParam(req.params.id))));
  app.post<{ Params: P; Body: { date?: string; type?: string; hours?: string; reason?: string } }>('/api/manpower-timesheets/:id/day', async (req) => as(req, async (db) => { await T.setDay(db, uuidParam(req.params.id), req.body ?? {}); return ok; }));
  app.post<{ Params: P; Body: Record<string, unknown> }>('/api/manpower-timesheets/:id/bulk', async (req) => as(req, (db) => T.bulkFill(db, uuidParam(req.params.id), (req.body ?? {}) as never)));
  app.post<{ Params: P }>('/api/manpower-timesheets/:id/submit', async (req) => as(req, async (db) => { await T.submit(db, uuidParam(req.params.id)); return ok; }));
  app.post<{ Params: P; Body: Record<string, unknown> }>('/api/manpower-timesheets/:id/customer', async (req) => as(req, async (db) => { await T.recordCustomer(db, uuidParam(req.params.id), (req.body ?? {}) as never); return ok; }));
  app.post<{ Params: P; Body: { reason?: string } }>('/api/manpower-timesheets/:id/approve', async (req) => as(req, async (db) => ({ ok: true, outputs: await T.approve(db, uuidParam(req.params.id), req.body ?? {}) })));
  app.post<{ Params: P }>('/api/manpower-timesheets/:id/lock', async (req) => as(req, async (db) => { await T.lock(db, uuidParam(req.params.id)); return ok; }));
  app.post<{ Params: P; Body: { reason?: string } }>('/api/manpower-timesheets/:id/reopen', async (req) => as(req, async (db) => ({ ok: true, outputs: await T.reopen(db, uuidParam(req.params.id), req.body ?? {}) })));
  app.post<{ Params: P; Body: { month?: string } }>('/api/manpower-contracts/:id/approval-links', async (req) => as(req, (db) => T.createApprovalLink(db, uuidParam(req.params.id), String(req.body?.month ?? ''))));
  // ---- the customer's page: public, no login, the secret in the address (same look for wrong, unknown and expired)
  app.get<{ Params: { token: string } }>('/api/public/manpower-approval/:token', async (req) => {
    const r = await T.peekLink(pool, req.params.token);
    if (!r) throw new HttpError(404, 'This link is not valid any more.', 'err.notFound');
    return r;
  });
  app.post<{ Params: { token: string }; Body: Record<string, unknown> }>('/api/public/manpower-approval/:token', async (req) => {
    const n = await T.decideLink(pool, req.params.token, (req.body ?? {}) as never);
    if (n < 0) throw new HttpError(404, 'This link is not valid any more.', 'err.notFound');
    return { decided: n };
  });

  app.get<{ Params: P }>('/api/companies/:id/manpower/charge-types', async (req) => asCo(req, (db) => M.listChargeTypes(db, uuidParam(req.params.id))));
  app.post<{ Params: P; Body: M.ChargeTypeInput }>('/api/companies/:id/manpower/charge-types', async (req) =>
    asCo(req, async (db) => ({ id: await M.saveChargeType(db, uuidParam(req.params.id), req.body ?? {}) })));
  app.post<{ Params: P; Body: M.ChargeTypeInput }>('/api/manpower-charge-types/:id', async (req) => as(req, async (db) => {
    const id = uuidParam(req.params.id);
    const t = (await db.query('SELECT company_id FROM manpower_charge_types WHERE id = $1', [id])).rows[0];
    if (!t) throw new HttpError(404, 'Not found.', 'err.notFound');
    return { id: await M.saveChargeType(db, t.company_id, req.body ?? {}, id) };
  }));
  // ---- advance salary (step M4): the permission rules ask for HRM as well, and the approval right for approve, reject and pay
  app.get<{ Params: P }>('/api/companies/:id/manpower/advances', async (req) => asCo(req, (db) => A.list(db, uuidParam(req.params.id))));
  app.get<{ Params: P }>('/api/companies/:id/manpower/advance-ledger', async (req) => asCo(req, (db) => A.ledger(db, uuidParam(req.params.id))));
  app.post<{ Params: P; Body: A.RequestInput }>('/api/companies/:id/manpower/advances', async (req) =>
    asCo(req, async (db) => ({ id: await A.request(db, uuidParam(req.params.id), req.body ?? {}) })));
  app.get<{ Params: P }>('/api/manpower-advances/:id/file', async (req) => as(req, async (db) => {
    const f = await A.getFile(db, uuidParam(req.params.id));
    return { fileName: f.fileName, contentType: f.contentType, data: Buffer.from(f.bytes).toString('base64') };
  }));
  app.post<{ Params: P; Body: { fileName?: string; data?: string } }>('/api/manpower-advances/:id/file', async (req) =>
    as(req, async (db) => { await A.attachFile(db, uuidParam(req.params.id), req.body ?? {}); return ok; }));
  app.post<{ Params: P }>('/api/manpower-advances/:id/approve', async (req) => as(req, async (db) => { await A.approve(db, uuidParam(req.params.id)); return ok; }));
  app.post<{ Params: P; Body: { reason?: string } }>('/api/manpower-advances/:id/reject', async (req) => as(req, async (db) => { await A.reject(db, uuidParam(req.params.id), req.body?.reason); return ok; }));
  app.post<{ Params: P }>('/api/manpower-advances/:id/cancel', async (req) => as(req, async (db) => { await A.cancel(db, uuidParam(req.params.id)); return ok; }));
  app.post<{ Params: P; Body: { method?: string; bankAccountId?: string; date?: string } }>('/api/manpower-advances/:id/pay', async (req) =>
    as(req, async (db) => ({ entryId: await A.pay(db, uuidParam(req.params.id), req.body ?? {}) })));
  // ---- accruals, pass-through charges, reports and the payment file (step M5)
  app.get<{ Params: P; Querystring: { month?: string } }>('/api/companies/:id/manpower/accruals', async (req) => asCo(req, (db) => AC.overview(db, uuidParam(req.params.id), month(req.query))));
  app.post<{ Params: P; Body: { month?: string; kind?: string } }>('/api/companies/:id/manpower/accruals', async (req) =>
    asCo(req, (db) => AC.post(db, uuidParam(req.params.id), String(req.body?.month ?? ''), String(req.body?.kind ?? ''))));
  app.get<{ Params: P }>('/api/companies/:id/manpower/charges', async (req) => asCo(req, (db) => CH.list(db, uuidParam(req.params.id))));
  app.post<{ Params: P; Body: CH.ChargeInput }>('/api/companies/:id/manpower/charges', async (req) =>
    asCo(req, async (db) => ({ id: await CH.create(db, uuidParam(req.params.id), req.body ?? {}) })));
  app.post<{ Params: P }>('/api/manpower-charges/:id/bill', async (req) => as(req, async (db) => ({ documentId: await CH.bill(db, uuidParam(req.params.id)) })));
  app.post<{ Params: P }>('/api/manpower-charges/:id/cancel', async (req) => as(req, async (db) => { await CH.cancel(db, uuidParam(req.params.id)); return ok; }));
  app.get<{ Params: P; Querystring: { month?: string } }>('/api/companies/:id/manpower/reports/margin', async (req) => asCo(req, (db) => RP.margin(db, uuidParam(req.params.id), month(req.query))));
  app.get<{ Params: P; Querystring: { month?: string } }>('/api/companies/:id/manpower/reports/unbilled', async (req) => asCo(req, (db) => RP.unbilled(db, uuidParam(req.params.id), month(req.query))));
  app.get<{ Params: P; Querystring: { month?: string } }>('/api/companies/:id/manpower/reports/utilisation', async (req) => asCo(req, (db) => RP.utilisation(db, uuidParam(req.params.id), today())));
  app.get<{ Params: P; Querystring: { month?: string } }>('/api/companies/:id/manpower/reports/reconciliation', async (req) => asCo(req, (db) => RP.reconciliation(db, uuidParam(req.params.id), month(req.query))));
  app.get<{ Params: P; Querystring: { month?: string } }>('/api/companies/:id/manpower/reports/deductions', async (req) => asCo(req, (db) => RP.deductions(db, uuidParam(req.params.id), month(req.query))));
  app.get<{ Params: P; Querystring: { month?: string } }>('/api/companies/:id/manpower/payment-file', async (req) => asCo(req, (db) => RP.paymentFile(db, uuidParam(req.params.id), month(req.query))));
}
