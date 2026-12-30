// Inventory depth routes: warehouses, transfers, stock counts, price lists (src/books/stockDepthService.ts).
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/session.js';
import { HttpError } from './errors.js';
import { uuidParam, type Ctx } from './context.js';
import * as D from '../books/stockDepthService.js';
import { stockCountPdf } from '../books/documentPdf.js';
import * as I from '../books/inventoryService.js';

type P = { id: string };
type Table = 'warehouses' | 'stock_transfers' | 'stock_counts' | 'price_lists' | 'contacts';

export function registerStockDepthRoutes(app: FastifyInstance, { as }: Ctx) {
  const inCompany = <T>(req: Parameters<Ctx['as']>[0], id: string, fn: (db: Db, companyId: string) => Promise<T>) => {
    const companyId = uuidParam(id);
    return as(req, async (db) => {
      if (!(await db.query('SELECT 1 FROM companies WHERE id = $1', [companyId])).rows[0]) throw new HttpError(404, 'Not found.', 'err.notFound');
      return fn(db, companyId);
    });
  };
  const companyOf = async (db: Db, table: Table, id: string) => {
    const r = (await db.query(`SELECT company_id FROM ${table} WHERE id = $1`, [uuidParam(id)])).rows[0];
    if (!r) throw new HttpError(404, 'Not found.', 'err.notFound');
    return r.company_id as string;
  };
  const ok = { ok: true };

  // warehouses
  app.get<{ Params: P }>('/api/companies/:id/warehouses', async (req) => inCompany(req, req.params.id, (db, c) => D.listWarehouses(db, c)));
  app.post<{ Params: P; Body: D.WarehouseInput }>('/api/companies/:id/warehouses', async (req) =>
    inCompany(req, req.params.id, async (db, c) => ({ id: await D.saveWarehouse(db, c, req.body ?? {}) })));
  app.post<{ Params: P; Body: D.WarehouseInput }>('/api/warehouses/:id', async (req) =>
    as(req, async (db) => ({ id: await D.saveWarehouse(db, await companyOf(db, 'warehouses', req.params.id), req.body ?? {}, req.params.id) })));
  app.get<{ Params: P; Querystring: { warehouseId?: string } }>('/api/companies/:id/warehouse-occupancy', async (req) =>
    inCompany(req, req.params.id, (db, c) => D.warehouseOccupancy(db, c, req.query.warehouseId ? uuidParam(req.query.warehouseId) : undefined)));
  app.get<{ Params: P; Querystring: { warehouseId?: string } }>('/api/companies/:id/stock-by-warehouse', async (req) =>
    inCompany(req, req.params.id, (db, c) => D.stockByWarehouse(db, c, req.query.warehouseId ? uuidParam(req.query.warehouseId) : undefined)));

  // transfers
  app.get<{ Params: P; Querystring: { q?: string } }>('/api/companies/:id/stock-transfers', async (req) => inCompany(req, req.params.id, (db, c) => D.listTransfers(db, c, req.query.q ?? '')));
  app.post<{ Params: P; Body: D.TransferInput }>('/api/companies/:id/stock-transfers', async (req) =>
    inCompany(req, req.params.id, async (db, c) => ({ id: await D.saveTransferDraft(db, c, req.body ?? {}) })));
  app.get<{ Params: P }>('/api/stock-transfers/:id', async (req) => as(req, (db) => D.getTransfer(db, uuidParam(req.params.id))));
  app.post<{ Params: P; Body: D.TransferInput }>('/api/stock-transfers/:id', async (req) =>
    as(req, async (db) => ({ id: await D.saveTransferDraft(db, await companyOf(db, 'stock_transfers', req.params.id), req.body ?? {}, req.params.id) })));
  app.post<{ Params: P }>('/api/stock-transfers/:id/post', async (req) => as(req, async (db) => { await D.postTransfer(db, uuidParam(req.params.id)); return ok; }));
  app.post<{ Params: P }>('/api/stock-transfers/:id/delete', async (req) => as(req, async (db) => { await D.deleteTransferDraft(db, uuidParam(req.params.id)); return ok; }));

  // stock counts
  app.get<{ Params: P; Querystring: { q?: string } }>('/api/companies/:id/stock-counts', async (req) => inCompany(req, req.params.id, (db, c) => D.listCounts(db, c, req.query.q ?? '')));
  app.post<{ Params: P; Body: D.CountInput }>('/api/companies/:id/stock-counts', async (req) =>
    inCompany(req, req.params.id, async (db, c) => ({ id: await D.saveCountDraft(db, c, req.body ?? {}) })));
  // the count sheet as a PDF made on the server: ?blank=1 prints it empty, to take to the shelves
  app.get<{ Params: P; Querystring: { blank?: string } }>('/api/stock-counts/:id/pdf', async (req, reply) => {
    const f = await as(req, (db) => stockCountPdf(db, uuidParam(req.params.id), { blank: req.query.blank === '1' }));
    return reply.header('content-type', 'application/pdf').header('content-disposition', `inline; filename="${f.fileName}"`).header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, no-store').send(Buffer.from(f.bytes));
  });
  app.get<{ Params: P }>('/api/stock-counts/:id', async (req) => as(req, (db) => D.getCount(db, uuidParam(req.params.id))));
  app.post<{ Params: P; Body: D.CountInput }>('/api/stock-counts/:id', async (req) =>
    as(req, async (db) => ({ id: await D.saveCountDraft(db, await companyOf(db, 'stock_counts', req.params.id), req.body ?? {}, req.params.id) })));
  app.post<{ Params: P }>('/api/stock-counts/:id/post', async (req) => as(req, async (db) => ({ ok: true, ...(await D.postCount(db, uuidParam(req.params.id))) })));
  app.post<{ Params: P }>('/api/stock-counts/:id/delete', async (req) => as(req, async (db) => { await D.deleteCountDraft(db, uuidParam(req.params.id)); return ok; }));

  // price lists
  app.get<{ Params: P }>('/api/companies/:id/price-lists', async (req) => inCompany(req, req.params.id, (db, c) => D.listPriceLists(db, c)));
  app.post<{ Params: P; Body: D.PriceListInput }>('/api/companies/:id/price-lists', async (req) =>
    inCompany(req, req.params.id, async (db, c) => ({ id: await D.savePriceList(db, c, req.body ?? {}) })));
  app.get<{ Params: P }>('/api/price-lists/:id', async (req) => as(req, (db) => D.getPriceList(db, uuidParam(req.params.id))));
  app.post<{ Params: P; Body: D.PriceListInput }>('/api/price-lists/:id', async (req) =>
    as(req, async (db) => ({ id: await D.savePriceList(db, await companyOf(db, 'price_lists', req.params.id), req.body ?? {}, req.params.id) })));
  app.post<{ Params: P; Body: { priceListId?: string | null } }>('/api/contacts/:id/price-list', async (req) =>
    as(req, async (db) => { await D.setContactPriceList(db, uuidParam(req.params.id), req.body?.priceListId ? uuidParam(req.body.priceListId) : null); return ok; }));
  // items with a customer's own prices
  app.get<{ Params: P; Querystring: { contactId?: string; q?: string } }>('/api/companies/:id/items-priced', async (req) =>
    inCompany(req, req.params.id, (db, c) => I.listItems(db, c, req.query.q ?? '', req.query.contactId ? uuidParam(req.query.contactId) : null)));
}
