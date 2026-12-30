// Inventory (items, goods received and delivery notes, stock value) and fixed asset routes.
import { sendAfterIssue } from './einvoice.js';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/session.js';
import { HttpError } from './errors.js';
import { dateParam, uuidParam, type Ctx } from './context.js';
import * as I from '../books/inventoryService.js';
import * as E from '../books/editPosted.js';
import * as F from '../books/assetsService.js';
import * as R from '../books/restaurantService.js';
import * as PI from '../books/posImportService.js';
import * as K from '../books/counterService.js';
import { taxDocumentPdf, kitchenTicketPdf, stockNotePdf } from '../books/documentPdf.js';
import { today } from './context.js';

async function member(db: Db, companyId: string) {
  const { rows } = await db.query('SELECT 1 FROM companies WHERE id = $1', [companyId]);
  if (!rows[0]) throw new HttpError(404, 'Not found.', 'err.notFound');
}
type P = { id: string };
const noteType = (t: unknown) => (t === 'grn' || t === 'gdn' ? t : (() => { throw new HttpError(404, 'Not found.', 'err.notFound'); })());

export function registerStockRoutes(app: FastifyInstance, { as }: Ctx) {
  const inCompany = <T>(req: Parameters<Ctx['as']>[0], id: string, fn: (db: Db, companyId: string) => Promise<T>) => {
    const companyId = uuidParam(id);
    return as(req, async (db) => { await member(db, companyId); return fn(db, companyId); });
  };
  const ok = { ok: true };
  const companyOf = async (db: Db, table: 'items' | 'stock_notes' | 'fixed_assets', id: string) => {
    const r = (await db.query(`SELECT company_id FROM ${table} WHERE id = $1`, [uuidParam(id)])).rows[0];
    if (!r) throw new HttpError(404, 'Not found.', 'err.notFound');
    return r.company_id as string;
  };

  // items
  app.get<{ Params: P; Querystring: { q?: string } }>('/api/companies/:id/items', async (req) => inCompany(req, req.params.id, (db, c) => I.listItems(db, c, req.query.q ?? '')));
  app.post<{ Params: P; Body: I.ItemInput }>('/api/companies/:id/items', async (req) => inCompany(req, req.params.id, async (db, c) => ({ id: await I.saveItem(db, c, req.body ?? {}) })));
  app.get<{ Params: P }>('/api/items/:id', async (req) => as(req, (db) => I.getItem(db, uuidParam(req.params.id))));
  app.post<{ Params: P; Body: I.ItemInput }>('/api/items/:id', async (req) => as(req, async (db) => ({ id: await I.saveItem(db, await companyOf(db, 'items', req.params.id), req.body ?? {}, req.params.id) })));
  app.get<{ Params: P }>('/api/companies/:id/stock-value', async (req) => inCompany(req, req.params.id, (db, c) => I.stockValue(db, c)));

  // goods notes
  app.get<{ Params: P; Querystring: { type?: string; q?: string; manual?: string } }>('/api/companies/:id/stock-notes', async (req) =>
    inCompany(req, req.params.id, (db, c) => I.listNotes(db, c, noteType(req.query.type), req.query.q ?? '', req.query.manual === '1')));
  app.post<{ Params: P; Body: I.NoteInput }>('/api/companies/:id/stock-notes', async (req) =>
    inCompany(req, req.params.id, async (db, c) => ({ id: await I.saveNoteDraft(db, c, req.body ?? {}) })));
  app.get<{ Params: P }>('/api/stock-notes/:id', async (req) => as(req, (db) => I.getNote(db, uuidParam(req.params.id))));
  // the goods note as a PDF made on the server (so a phone can save it); ?restaurant=1 names a restaurant's notes "Materials Received" and "Waste Note"
  app.get<{ Params: P; Querystring: { restaurant?: string } }>('/api/stock-notes/:id/pdf', async (req, reply) => {
    const f = await as(req, (db) => stockNotePdf(db, uuidParam(req.params.id), { restaurant: req.query.restaurant === '1' }));
    return reply.header('content-type', 'application/pdf').header('content-disposition', `inline; filename="${f.fileName}"`).header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, no-store').send(Buffer.from(f.bytes));
  });
  app.post<{ Params: P; Body: I.NoteInput }>('/api/stock-notes/:id', async (req) =>
    as(req, async (db) => ({ id: await I.saveNoteDraft(db, await companyOf(db, 'stock_notes', req.params.id), req.body ?? {}, req.params.id) })));
  // warehouse counter: find an item by scanned code; record and post goods in or out in one step
  app.get<{ Params: P; Querystring: { code?: string } }>('/api/companies/:id/items/by-code', async (req) => inCompany(req, req.params.id, async (db, c) => ({ item: await I.findByCode(db, c, req.query.code ?? '') })));
  // The counter joined to sales and purchases: goods out with the invoice, goods in with the supplier's bill.
  app.post<{ Params: P; Body: K.CounterSaleInput }>('/api/companies/:id/counter/sale', async (req) => {
    const r = await inCompany(req, req.params.id, (db, c) => K.counterSale(db, c, req.body ?? {}));
    await sendAfterIssue(as, req, r.invoice.id).catch(() => undefined);   // a problem with ZATCA shows on the invoice
    return r;
  });
  app.post<{ Params: P; Body: K.CounterReceiveInput }>('/api/companies/:id/counter/receive', async (req) => inCompany(req, req.params.id, (db, c) => K.counterReceive(db, c, req.body ?? {})));
  app.get<{ Params: P; Querystring: { contactId?: string } }>('/api/companies/:id/counter/orders', async (req) =>
    inCompany(req, req.params.id, (db, c) => K.openOrders(db, c, uuidParam(String(req.query.contactId ?? '')))));
  app.post<{ Params: P; Body: I.NoteInput }>('/api/companies/:id/stock-notes/quick', async (req) => inCompany(req, req.params.id, (db, c) => I.quickNote(db, c, req.body ?? {})));
  // Edit a posted goods note in place (keeps its number; the stock and the entry are taken back and posted again in one transaction).
  app.post<{ Params: P; Body: I.NoteInput }>('/api/stock-notes/:id/correct', async (req) => as(req, (db) => E.editNote(db, uuidParam(req.params.id), req.body ?? {})));
  app.post<{ Params: P }>('/api/stock-notes/:id/post', async (req) => as(req, async (db) => { await I.postNote(db, uuidParam(req.params.id)); return ok; }));
  app.post<{ Params: P }>('/api/stock-notes/:id/delete', async (req) => as(req, async (db) => { await I.deleteNoteDraft(db, uuidParam(req.params.id)); return ok; }));

  // restaurant: menu items (recipes) and food sales
  app.get<{ Params: P; Querystring: { q?: string } }>('/api/companies/:id/recipes', async (req) => inCompany(req, req.params.id, (db, c) => R.listRecipes(db, c, req.query.q ?? '')));
  app.post<{ Params: P; Body: R.RecipeInput }>('/api/companies/:id/recipes', async (req) => inCompany(req, req.params.id, async (db, c) => ({ id: await R.saveRecipe(db, c, req.body ?? {}) })));
  app.get<{ Params: P }>('/api/recipes/:id', async (req) => as(req, (db) => R.getRecipe(db, uuidParam(req.params.id))));
  app.post<{ Params: P; Body: R.RecipeInput }>('/api/recipes/:id', async (req) => as(req, async (db) => {
    const r = (await db.query('SELECT company_id FROM recipes WHERE id = $1', [uuidParam(req.params.id)])).rows[0];
    if (!r) throw new HttpError(404, 'Not found.', 'err.notFound');
    return { id: await R.saveRecipe(db, r.company_id, req.body ?? {}, req.params.id) };
  }));
  app.post<{ Params: P; Body: R.SaleInput }>('/api/companies/:id/restaurant/sales', async (req) => {
    const r = await inCompany(req, req.params.id, (db, c) => R.sellFood(db, c, { ...(req.body ?? {}), noOrder: false }));   // a sale at the till always takes an order number
    await sendAfterIssue(as, req, r.invoiceId);   // simplified invoice reported to ZATCA
    return r;
  });
  // POS import: a till file read into rows, checked in full, then posted receipt by receipt (each new invoice is reported to ZATCA afterwards)
  app.post<{ Params: P; Body: PI.PosImportInput }>('/api/companies/:id/restaurant/pos-import/preview', async (req) =>
    inCompany(req, req.params.id, (db, c) => PI.previewPosImport(db, c, req.body ?? {})));
  app.post<{ Params: P; Body: PI.PosImportInput }>('/api/companies/:id/restaurant/pos-import/run', async (req) => {
    const r = await inCompany(req, req.params.id, (db, c) => PI.runPosImport(db, c, req.body ?? {}));
    for (const id of r.invoiceIds) await sendAfterIssue(as, req, id);
    return { imported: r.imported, skipped: r.skipped, failed: r.failed };
  });
  app.get<{ Params: P; Querystring: { from?: string; to?: string } }>('/api/companies/:id/restaurant/sales', async (req) =>
    inCompany(req, req.params.id, (db, c) => { const to = dateParam(req.query.to, today()); return R.listSales(db, c, dateParam(req.query.from, to), to); }));

  // The receipt of a food sale: the simplified tax invoice the sale made, on 80 mm paper, with its QR code. It is its own route under the restaurant because a
  // counter-only title has the Restaurant module and not Sales, so it cannot reach /api/documents/:id/pdf. Only a document a food sale made can be read here.
  app.get<{ Params: { id: string; doc: string } }>('/api/companies/:id/restaurant/sales/:doc/receipt', async (req, reply) => {
    const f = await inCompany(req, req.params.id, async (db, c) => {
      const docId = uuidParam(req.params.doc);
      const sale = (await db.query('SELECT order_no AS "orderNo", table_no AS "tableNo" FROM restaurant_sales WHERE company_id = $1 AND document_id = $2', [c, docId])).rows[0];
      if (!sale) throw new HttpError(404, 'Not found.', 'err.notFound');
      // the order and table are printed on the customer's copy too, as plain text (they are not part of the signed invoice)
      const topLines = [...(sale.orderNo ? [{ label: ['Order no.', 'رقم الطلب'] as const, value: String(sale.orderNo) }] : []), ...(sale.tableNo ? [{ label: ['Table', 'الطاولة'] as const, value: String(sale.tableNo) }] : [])];
      return taxDocumentPdf(db, docId, { paper: '80mm', topLines });   // a sale on account to a customer with a VAT number is a standard invoice: it has no 80 mm layout and comes out as set for A4
    });
    return reply.header('content-type', 'application/pdf').header('content-disposition', `inline; filename="${f.fileName}"`).header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, no-store').send(Buffer.from(f.bytes));
  });

  // The kitchen ticket of a sale made at the till: a separate 80 mm printout with the order number, table and items and no prices. Only a sale the till made has one.
  app.get<{ Params: { id: string; doc: string } }>('/api/companies/:id/restaurant/sales/:doc/kitchen-ticket', async (req, reply) => {
    const f = await inCompany(req, req.params.id, async (db, c) => (await kitchenTicketPdf(db, c, uuidParam(req.params.doc))) ?? (() => { throw new HttpError(404, 'Not found.', 'err.notFound'); })());
    return reply.header('content-type', 'application/pdf').header('content-disposition', `inline; filename="${f.fileName}"`).header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, no-store').send(Buffer.from(f.bytes));
  });

  // The counter's sales of the day, and the receipt of one: the simplified tax invoice the sale made, on 80 mm paper. Their own routes under the counter, because a counter-only
  // title has Inventory and Sales but no document pages (it cannot reach /api/documents/:id/pdf). Only a document a counter sale made can be read here.
  app.get<{ Params: P; Querystring: { from?: string; to?: string } }>('/api/companies/:id/counter/sales', async (req) =>
    inCompany(req, req.params.id, (db, c) => { const to = dateParam(req.query.to, today()); return K.listCounterSales(db, c, dateParam(req.query.from, to), to); }));
  app.get<{ Params: { id: string; doc: string } }>('/api/companies/:id/counter/sales/:doc/receipt', async (req, reply) => {
    const f = await inCompany(req, req.params.id, async (db, c) => {
      const docId = uuidParam(req.params.doc);
      if (!(await db.query(`SELECT 1 FROM counter_links cl JOIN documents d ON d.id = cl.document_id WHERE cl.company_id = $1 AND cl.document_id = $2 AND d.type = 'invoice'`, [c, docId])).rows[0]) throw new HttpError(404, 'Not found.', 'err.notFound');
      return taxDocumentPdf(db, docId, { paper: '80mm' });   // a sale on account to a customer with a VAT number is a standard invoice: it has no 80 mm layout and comes out as set for A4
    });
    return reply.header('content-type', 'application/pdf').header('content-disposition', `inline; filename="${f.fileName}"`).header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, no-store').send(Buffer.from(f.bytes));
  });

  // fixed assets
  app.get<{ Params: P; Querystring: { q?: string } }>('/api/companies/:id/assets', async (req) => inCompany(req, req.params.id, (db, c) => F.listAssets(db, c, req.query.q ?? '')));
  app.post<{ Params: P; Body: F.AssetInput }>('/api/companies/:id/assets', async (req) => inCompany(req, req.params.id, async (db, c) => ({ id: await F.saveAsset(db, c, req.body ?? {}) })));
  app.get<{ Params: P }>('/api/companies/:id/asset-summary', async (req) => inCompany(req, req.params.id, (db, c) => F.registerSummary(db, c)));
  app.get<{ Params: P }>('/api/assets/:id', async (req) => as(req, (db) => F.getAsset(db, uuidParam(req.params.id))));
  app.post<{ Params: P; Body: F.AssetInput }>('/api/assets/:id', async (req) =>
    as(req, async (db) => ({ id: await F.saveAsset(db, await companyOf(db, 'fixed_assets', req.params.id), req.body ?? {}, req.params.id) })));
  app.post<{ Params: P; Body: F.DisposalInput }>('/api/assets/:id/dispose', async (req) => as(req, async (db) => ({ entryId: await F.disposeAsset(db, uuidParam(req.params.id), req.body ?? {}) })));
  app.get<{ Params: P }>('/api/companies/:id/depreciation', async (req) => inCompany(req, req.params.id, async (db, c) => ({ next: await F.nextRunMonth(db, c), runs: await F.listRuns(db, c) })));
  app.get<{ Params: P; Querystring: { periodEnd?: string } }>('/api/companies/:id/depreciation/preview', async (req) =>
    inCompany(req, req.params.id, (db, c) => F.previewRun(db, c, dateParam(req.query.periodEnd, ''))));
  app.post<{ Params: P; Body: { periodEnd?: string } }>('/api/companies/:id/depreciation/run', async (req) =>
    inCompany(req, req.params.id, (db, c) => F.runDepreciation(db, c, dateParam(req.body?.periodEnd, ''))));
}
