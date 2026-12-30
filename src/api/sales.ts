// Sales and purchases routes: customers, suppliers, quotations, invoices, credit notes, bills,
// supplier credits and payments. Row-level security decides what each person can see and do.
import { taxDocumentPdf, paymentReceiptPdf, purchaseDocumentPdf } from '../books/documentPdf.js';
import { sendAfterIssue } from './einvoice.js';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/session.js';
import { HttpError } from './errors.js';
import { contactFigures } from './permissions.js';
import { dateParam, today, uuidParam, type Ctx } from './context.js';
import { DOC_TYPES, type DocType, type Direction } from '../books/documents.js';
import * as S from '../books/documentsService.js';
import { correctDocument, correctPayment } from '../books/editPosted.js';
import * as Salesmen from '../books/salesmanService.js';

async function member(db: Db, companyId: string) {
  const { rows } = await db.query('SELECT 1 FROM companies WHERE id = $1', [companyId]);   // RLS: members of active clients only
  if (!rows[0]) throw new HttpError(404, 'Not found.', 'err.notFound');
}
const docType = (v: unknown): DocType => {
  if (!DOC_TYPES.includes(v as DocType)) throw new HttpError(400, 'Some values are not in the right format.', 'err.format');
  return v as DocType;
};
const direction = (v: unknown): Direction => (v === 'made' ? 'made' : v === 'received' ? 'received'
  : (() => { throw new HttpError(400, 'Some values are not in the right format.', 'err.format'); })());

type P = { id: string };
export function registerSalesRoutes(app: FastifyInstance, { as }: Ctx) {
  const inCompany = <T>(req: Parameters<Ctx['as']>[0], id: string, fn: (db: Db, companyId: string) => Promise<T>) => {
    const companyId = uuidParam(id);
    return as(req, async (db) => { await member(db, companyId); return fn(db, companyId); });
  };

  // ---------------------------------------------------------------- contacts
  app.get<{ Params: P; Querystring: { role?: string; q?: string; country?: string; salesmanId?: string } }>('/api/companies/:id/contacts', async (req) =>
    inCompany(req, req.params.id, async (db, c) => {
      const kind = (['supplier', 'employee', 'payee'] as const).find((r) => r === req.query.role) ?? 'customer';
      const rows = await S.listContacts(db, c, kind, req.query.q ?? '', req.query.country, { salesmanId: req.query.salesmanId });
      // What a person owes or is owed is a figure of the books: a role without that side (or without any books access) gets the names and no balance.
      const may = await contactFigures(db, c);
      return (kind === 'customer' ? may.customers : kind === 'employee' ? may.employees : may.suppliers) ? rows : rows.map((x) => ({ ...x, balanceDue: null, overdue: null }));
    }));
  app.post<{ Params: P; Body: S.ContactInput }>('/api/companies/:id/contacts', async (req) =>
    inCompany(req, req.params.id, async (db, c) => ({ id: await S.saveContact(db, c, req.body ?? {}) })));
  // The built-in B2C customer: a consumer with no VAT number or address. One per company, made the first time it is asked for.
  app.post<{ Params: P }>('/api/companies/:id/contacts/walk-in', async (req) =>
    inCompany(req, req.params.id, async (db, c) => ({ id: await S.walkInCustomer(db, c) })));
  app.get<{ Params: P }>('/api/contacts/:id', async (req) => as(req, (db) => S.getContact(db, uuidParam(req.params.id))));
  app.post<{ Params: P; Body: S.ContactInput }>('/api/contacts/:id', async (req) => as(req, async (db) => {
    const c = await S.getContact(db, uuidParam(req.params.id));
    return { id: await S.saveContact(db, c.companyId, req.body ?? {}, c.id) };
  }));

  app.post<{ Params: P; Body: { amount?: string; date?: string; dueDate?: string; number?: string } }>('/api/contacts/:id/opening-balance', async (req) => as(req, async (db) => {
    const c = await S.getContact(db, uuidParam(req.params.id));
    const b = req.body ?? {};
    return { id: await S.addContactOpeningBalance(db, c.companyId, c.id, { amount: String(b.amount ?? ''), date: String(b.date ?? ''), dueDate: b.dueDate ? String(b.dueDate) : undefined, number: b.number ? String(b.number) : undefined }) };
  }));

  // ---------------------------------------------------------------- documents
  app.get<{ Params: P; Querystring: { type?: string; status?: string; q?: string; contactId?: string; salesmanId?: string } }>('/api/companies/:id/documents', async (req) =>
    inCompany(req, req.params.id, (db, c) => S.listDocuments(db, c, docType(req.query.type), {
      status: req.query.status, q: req.query.q, contactId: req.query.contactId ? uuidParam(req.query.contactId) : undefined, salesmanId: req.query.salesmanId })));
  // A customer's salesman (0176): the staff to choose from, and the record of changes on one customer. Internal: never on a document.
  app.get<{ Params: P }>('/api/companies/:id/salesmen', async (req) => inCompany(req, req.params.id, (db, c) => Salesmen.listSalesmen(db, c)));
  // A salesman added by name, phone and nothing else, so a company without HR can still have salesmen (the customer form's "Add salesman").
  app.post<{ Params: P; Body: { name?: unknown; nameAr?: unknown; phone?: unknown } }>('/api/companies/:id/salesmen', async (req) =>
    inCompany(req, req.params.id, (db, c) => Salesmen.addSalesman(db, c, req.body ?? {})));
  app.get<{ Params: P }>('/api/contacts/:id/salesman-changes', async (req) => as(req, async (db) => {
    const c = await S.getContact(db, uuidParam(req.params.id));
    return Salesmen.salesmanChanges(db, c.companyId, c.id);
  }));
  app.post<{ Params: P; Body: S.DocumentInput }>('/api/companies/:id/documents', async (req) =>
    inCompany(req, req.params.id, async (db, c) => {
      const b = req.body ?? {};
      if (b.type === 'credit_note' || b.type === 'supplier_credit') throw new HttpError(400, 'Create credit notes from the invoice or bill.', 'err.format');
      return { id: await S.saveDraft(db, c, { ...b, originalId: null }) };
    }));
  // the tax document as a PDF made on the server (PDF phase C): ?paper=80mm for the receipt layout of a simplified invoice
  app.get<{ Params: P; Querystring: { paper?: string } }>('/api/documents/:id/pdf', async (req, reply) => {
    const f = await as(req, async (db) => {
      const id = uuidParam(req.params.id);
      // a supplier's bill, supplier credit, expense voucher or claim has its own layout (a purchase order is a tax document and keeps the one above)
      const type = (await db.query('SELECT type FROM documents WHERE id = $1', [id])).rows[0]?.type as string | undefined;
      return type && ['bill', 'supplier_credit', 'expense', 'claim'].includes(type) ? purchaseDocumentPdf(db, id) : taxDocumentPdf(db, id, { paper: req.query.paper });
    });
    return reply.header('content-type', 'application/pdf').header('content-disposition', `inline; filename="${f.fileName}"`).header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, no-store').send(Buffer.from(f.bytes));
  });
  app.get<{ Params: P }>('/api/payments/:id/pdf', async (req, reply) => {
    const f = await as(req, (db) => paymentReceiptPdf(db, uuidParam(req.params.id)));
    return reply.header('content-type', 'application/pdf').header('content-disposition', `inline; filename="${f.fileName}"`).header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, no-store').send(Buffer.from(f.bytes));
  });
  app.get<{ Params: P }>('/api/documents/:id', async (req) => as(req, (db) => S.getDocument(db, uuidParam(req.params.id))));
  app.post<{ Params: P; Body: S.DocumentInput }>('/api/documents/:id', async (req) => as(req, async (db) => {
    const d = await S.getDocument(db, uuidParam(req.params.id));
    return { id: await S.saveDraft(db, d.companyId, { ...req.body, type: d.type, originalId: d.originalId }, d.id) };
  }));
  // Edit a recorded expense or supplier bill: the original is voided (reversed) and the corrected one recorded in its place (src/books/editPosted.ts).
  app.post<{ Params: P; Body: S.DocumentInput }>('/api/documents/:id/correct', async (req) => as(req, (db) => correctDocument(db, uuidParam(req.params.id), req.body ?? {})));
  // Opening invoices and bills (brought in as balances, posted to 3000) turned into real sales and purchases: one at a time or all at once (migration 0197).
  app.get<{ Params: P; Querystring: { side?: string } }>('/api/companies/:id/opening-documents', async (req) => as(req, async (db) => {
    const companyId = uuidParam(req.params.id); await member(db, companyId);
    return S.listOpeningDocuments(db, companyId, req.query.side === 'purchases' ? 'purchases' : 'sales');
  }));
  app.post<{ Params: P; Body: S.ConvertOpeningInput }>('/api/documents/:id/convert-opening', async (req) => as(req, (db) => S.convertOpeningDocument(db, uuidParam(req.params.id), req.body ?? {} as S.ConvertOpeningInput)));
  app.post<{ Params: P; Body: S.ConvertOpeningInput & { side?: string; ids?: string[] } }>('/api/companies/:id/convert-opening', async (req) => as(req, async (db) => {
    const companyId = uuidParam(req.params.id); await member(db, companyId);
    const b = req.body ?? {} as S.ConvertOpeningInput & { side?: string; ids?: string[] };
    return S.convertOpeningDocuments(db, companyId, b.side === 'purchases' ? 'purchases' : 'sales', b, Array.isArray(b.ids) ? b.ids.map((x) => uuidParam(String(x))) : undefined);
  }));
  app.post<{ Params: P }>('/api/documents/:id/delete', async (req) => as(req, async (db) => { await S.deleteDraft(db, uuidParam(req.params.id)); return { ok: true }; }));
  app.post<{ Params: P }>('/api/documents/:id/issue', async (req) => {
    const id = uuidParam(req.params.id);
    await as(req, (db) => S.issueDocument(db, id));
    await sendAfterIssue(as, req, id);   // ZATCA clearance or reporting, outside the issuing transaction
    return { ok: true };
  });
  app.post<{ Params: P; Body: { status?: string } }>('/api/documents/:id/quotation-status', async (req) => as(req, async (db) => {
    const st = req.body?.status;
    if (st !== 'sent' && st !== 'accepted' && st !== 'declined' && st !== 'received' && st !== 'cancelled') throw new HttpError(400, 'Some values are not in the right format.', 'err.format');
    await S.setQuotationStatus(db, uuidParam(req.params.id), st);
    return { ok: true };
  }));
  app.post<{ Params: P }>('/api/documents/:id/convert', async (req) => as(req, async (db) => ({ id: await S.convertQuotation(db, uuidParam(req.params.id)) })));
  app.post<{ Params: P }>('/api/documents/:id/convert-po', async (req) => as(req, async (db) => ({ id: await S.convertPurchaseOrder(db, uuidParam(req.params.id)) })));
  app.post<{ Params: P }>('/api/documents/:id/debit', async (req) => as(req, async (db) => ({ id: await S.createDebit(db, uuidParam(req.params.id)) })));
  app.post<{ Params: P }>('/api/documents/:id/credit', async (req) => as(req, async (db) => ({ id: await S.createCredit(db, uuidParam(req.params.id)) })));

  // ---------------------------------------------------------------- payments
  app.get<{ Params: P; Querystring: { direction?: string; q?: string; contactId?: string } }>('/api/companies/:id/payments', async (req) =>
    inCompany(req, req.params.id, (db, c) => S.listPayments(db, c, direction(req.query.direction), {
      q: req.query.q, contactId: req.query.contactId ? uuidParam(req.query.contactId) : undefined })));
  app.post<{ Params: P; Body: S.PaymentInput }>('/api/companies/:id/payments', async (req) =>
    inCompany(req, req.params.id, async (db, c) => ({ id: await S.recordPayment(db, c, req.body ?? {}) })));
  app.get<{ Params: P }>('/api/payments/:id', async (req) => as(req, (db) => S.getPayment(db, uuidParam(req.params.id))));
  // Edit a posted payment in place (0193): same number, earlier version kept as History; replies with the corrected payment's id.
  app.post<{ Params: P; Body: S.PaymentInput }>('/api/payments/:id/correct', async (req) =>
    as(req, (db) => correctPayment(db, uuidParam(req.params.id), req.body ?? {})));
  app.post<{ Params: P; Body: { date?: string } }>('/api/payments/:id/void', async (req) => as(req, async (db) => {
    await S.voidPayment(db, uuidParam(req.params.id), dateParam(req.body?.date, today()));
    return { ok: true };
  }));
  app.get<{ Params: P; Querystring: { contactId?: string; direction?: string; excludePayment?: string } }>('/api/companies/:id/open-documents', async (req) =>
    inCompany(req, req.params.id, (db, c) => S.openDocuments(db, c, uuidParam(String(req.query.contactId ?? '')), direction(req.query.direction),
      req.query.excludePayment ? uuidParam(req.query.excludePayment) : null)));
  // What we are holding for a contact and can pay back (0055).
  app.get<{ Params: P; Querystring: { contactId?: string } }>('/api/companies/:id/refundable', async (req) =>
    inCompany(req, req.params.id, (db, c) => S.refundable(db, c, uuidParam(String(req.query.contactId ?? '')))));

  // ---------------------------------------------------------------- overview and ageing
  app.get<{ Params: P; Querystring: { side?: string } }>('/api/companies/:id/overview', async (req) =>
    inCompany(req, req.params.id, (db, c) => S.overview(db, c, req.query.side === 'purchases' ? 'purchases' : 'sales')));
  // salesmanId: one salesman's customers, or 'none'; groupBy=salesman: every salesman's customers together, each with his total, ready to share.
  app.get<{ Params: P; Querystring: { side?: string; asOf?: string; salesmanId?: string; groupBy?: string } }>('/api/companies/:id/reports/aged', async (req) =>
    inCompany(req, req.params.id, async (db, c) => {
      const purchases = req.query.side === 'purchases', asOf = dateParam(req.query.asOf, today());
      return !purchases && req.query.groupBy === 'salesman' ? Salesmen.receivablesBySalesman(db, c, asOf)
        : S.aged(db, c, purchases ? 'purchases' : 'sales', asOf, { salesmanId: req.query.salesmanId });
    }));
}
