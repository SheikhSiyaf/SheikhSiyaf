// Logistics, step L1: locations, drivers, vehicles, price lists and jobs, and the job's buttons (assign, start, complete, reopen, cancel). Step L2: vehicle costs.
// Steps L3 and L4: the Ready to invoice list and the draft invoice from jobs, supplier bills linked to a job, and the trip profit.
// Access: the Logistics module (permissions.ts); every function in the service also refuses a company without the module.
import type { FastifyInstance } from 'fastify';
import { dateParam, today, uuidParam, type Ctx } from './context.js';
import * as L from '../books/logisticsService.js';
import * as I from '../books/logisticsInvoicing.js';
import * as ST from '../books/logisticsStorage.js';
import { tripSheetPdf } from '../books/documentPdf.js';

type P = { id: string };
export function registerLogisticsRoutes(app: FastifyInstance, { as }: Ctx) {
  const co = (req: { params: unknown }) => uuidParam((req.params as P).id);

  app.get<{ Params: P }>('/api/companies/:id/logistics/pick', async (req) => as(req, (db) => L.pickLists(db, co(req))));
  app.get<{ Params: P; Querystring: { day?: string } }>('/api/companies/:id/logistics/alerts', async (req) => as(req, (db) => L.alerts(db, co(req), dateParam(req.query.day, today()))));

  app.get<{ Params: P }>('/api/companies/:id/logistics/locations', async (req) => as(req, (db) => L.listLocations(db, co(req))));
  app.post<{ Params: P; Body: L.LocationInput & { id?: string } }>('/api/companies/:id/logistics/locations', async (req) =>
    as(req, async (db) => ({ id: await L.saveLocation(db, co(req), await L.uid(db), req.body ?? {}, req.body?.id ? uuidParam(req.body.id) : undefined) })));

  app.get<{ Params: P }>('/api/companies/:id/logistics/drivers', async (req) => as(req, (db) => L.listDrivers(db, co(req))));
  app.post<{ Params: P; Body: L.DriverInput & { id?: string } }>('/api/companies/:id/logistics/drivers', async (req) =>
    as(req, async (db) => ({ id: await L.saveDriver(db, co(req), await L.uid(db), req.body ?? {}, req.body?.id ? uuidParam(req.body.id) : undefined) })));

  app.get<{ Params: P }>('/api/companies/:id/logistics/vehicles', async (req) => as(req, (db) => L.listVehicles(db, co(req))));
  app.post<{ Params: P; Body: L.VehicleInput & { id?: string } }>('/api/companies/:id/logistics/vehicles', async (req) =>
    as(req, async (db) => ({ id: await L.saveVehicle(db, co(req), await L.uid(db), req.body ?? {}, req.body?.id ? uuidParam(req.body.id) : undefined) })));

  app.get<{ Params: P; Querystring: { vehicleId?: string; from?: string; to?: string } }>('/api/companies/:id/logistics/vehicle-costs', async (req) => as(req, (db) => L.listVehicleCosts(db, co(req), req.query)));
  app.post<{ Params: P; Body: L.CostInput }>('/api/companies/:id/logistics/vehicle-costs', async (req) =>
    as(req, async (db) => ({ id: await L.recordVehicleCost(db, co(req), await L.uid(db), req.body ?? {}) })));

  app.get<{ Params: P; Querystring: { customerId?: string } }>('/api/companies/:id/logistics/rates', async (req) => as(req, (db) => L.listRates(db, co(req), { customerId: req.query.customerId })));
  app.post<{ Params: P; Body: L.RateInput & { id?: string } }>('/api/companies/:id/logistics/rates', async (req) =>
    as(req, async (db) => ({ id: await L.saveRate(db, co(req), await L.uid(db), req.body ?? {}, req.body?.id ? uuidParam(req.body.id) : undefined) })));

  app.get<{ Params: P; Querystring: { status?: string; q?: string } }>('/api/companies/:id/logistics/jobs', async (req) => as(req, (db) => L.listJobs(db, co(req), req.query)));
  app.post<{ Params: P; Body: L.JobInput }>('/api/companies/:id/logistics/jobs', async (req) =>
    as(req, async (db) => ({ id: await L.saveJob(db, co(req), await L.uid(db), req.body ?? {}) })));
  app.get<{ Params: P }>('/api/logistics-jobs/:id', async (req) => as(req, (db) => L.getJob(db, uuidParam(req.params.id))));
  app.post<{ Params: P; Body: L.JobInput }>('/api/logistics-jobs/:id', async (req) => as(req, async (db) => {
    const j = await L.getJob(db, uuidParam(req.params.id));
    return { id: await L.saveJob(db, j.companyId, await L.uid(db), req.body ?? {}, j.id) };
  }));
  app.post<{ Params: P; Body: { action?: string } }>('/api/logistics-jobs/:id/move', async (req) => as(req, (db) => L.moveJob(db, uuidParam(req.params.id), req.body?.action)));

  app.get<{ Params: P }>('/api/companies/:id/logistics/ready-to-invoice', async (req) => as(req, (db) => I.readyToInvoice(db, co(req))));
  app.post<{ Params: P; Body: { jobIds?: string[] } }>('/api/companies/:id/logistics/invoice-jobs', async (req) => as(req, (db) => I.createInvoiceFromJobs(db, co(req), req.body?.jobIds)));
  // storage billing by the square metre (3PL): contracts, the months that are due, and one draft invoice for the months chosen
  app.get<{ Params: P }>('/api/companies/:id/logistics/storage/contracts', async (req) => as(req, (db) => ST.listContracts(db, co(req))));
  app.post<{ Params: P; Body: ST.ContractInput & { id?: string } }>('/api/companies/:id/logistics/storage/contracts', async (req) =>
    as(req, async (db) => ({ id: await ST.saveContract(db, co(req), await L.uid(db), req.body ?? {}, req.body?.id ? uuidParam(req.body.id) : undefined) })));
  app.get<{ Params: P; Querystring: { asOf?: string } }>('/api/companies/:id/logistics/storage/due', async (req) => as(req, (db) => ST.storageDue(db, co(req), dateParam(req.query.asOf, today()))));
  app.post<{ Params: P; Body: { items?: unknown } }>('/api/companies/:id/logistics/storage/invoice', async (req) =>
    as(req, async (db) => ST.createStorageInvoice(db, co(req), await L.uid(db), req.body?.items, today())));
  // the trip sheet the driver carries and the receiver signs (no prices)
  app.get<{ Params: P }>('/api/logistics-jobs/:id/trip-sheet.pdf', async (req, reply) => {
    const f = await as(req, (db) => tripSheetPdf(db, uuidParam(req.params.id)));
    return reply.header('content-type', 'application/pdf').header('content-disposition', `inline; filename="${f.fileName}"`).header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, no-store').send(Buffer.from(f.bytes));
  });
  app.get<{ Params: P; Querystring: { from?: string; to?: string } }>('/api/companies/:id/logistics/trip-profit', async (req) => as(req, (db) => I.tripProfit(db, co(req), req.query)));
  app.get<{ Params: P }>('/api/companies/:id/logistics/linkable-bills', async (req) => as(req, (db) => I.linkableBills(db, co(req))));
  app.get<{ Params: P }>('/api/logistics-jobs/:id/bills', async (req) => as(req, (db) => I.jobBills(db, uuidParam(req.params.id))));
  app.post<{ Params: P; Body: { documentId?: string } }>('/api/logistics-jobs/:id/bills', async (req) => as(req, async (db) => ({ id: await I.linkBill(db, uuidParam(req.params.id), await L.uid(db), req.body?.documentId) })));
  app.post<{ Params: P; Body: { linkId?: string } }>('/api/logistics-jobs/:id/bills/unlink', async (req) => as(req, async (db) => { await I.unlinkBill(db, uuidParam(String(req.body?.linkId ?? ''))); return { ok: true }; }));
}
