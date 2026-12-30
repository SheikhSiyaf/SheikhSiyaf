// HTTP API for the web front end. Every request that touches data runs inside withUser(), so the
// database's row-level security and role rules decide what the signed-in user can see and do.
import { reportError } from '../log/errorReport.js';
import { registerHardening } from './hardening.js';
import { googleAvailable } from './google.js';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip as gzipCb } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
const brotli = promisify(brotliCompress), gzip = promisify(gzipCb);
const staticCompressed = new Map<string, Buffer>();
import { withUser, type Db } from '../db/session.js';
import { reverseFromJournal } from '../books/ledgerService.js';
import { settleVat } from '../books/vatSettlement.js';
import { editJournalEntry } from '../books/editPosted.js';
import { reversibleEntries, reverseMany, type ReverseManyInput } from '../books/journalReverseMany.js';
import { checkEntry, postEntry, setPeriodLock, trialBalance, type EntryInput } from '../ledger/ledger.js';
import { SESSION_COOKIE, clearedCookie, readCookie, verifySession } from '../auth/session.js';
import { SYSTEM_ACCOUNTS } from '../books/chartTemplate.js';
import { HttpError, toHttpError } from './errors.js';
import { dateParam, today, uuidParam, type Ctx, type ServerOptions, encryptionKeyOf } from './context.js';
import { registerAuthRoutes } from './auth.js';
import { registerAdminRoutes } from './admin.js';
import { registerOmanRoutes } from './oman.js';
import { registerSalesRoutes } from './sales.js';
import { registerExpenseRoutes } from './expenses.js';
import { registerLedgerRoutes } from './ledger.js';
import { registerBankRoutes } from './bank.js';
import { registerGateRoutes } from './gate.js';
import { registerStockRoutes } from './stock.js';
import { registerStockDepthRoutes } from './stockDepth.js';
import { registerHrmRoutes } from './hrm.js';
import { registerPettyCashRoutes } from './pettyCash.js';
import { registerCrmRoutes } from './crm.js';
import { registerReviewRoutes } from './review.js';
import { registerMonthCloseRoutes } from './monthClose.js';
import { registerPrepaidRoutes } from './prepaid.js';
import { registerFinancingRoutes } from './financing.js';
import { registerCommissionRoutes } from './commissions.js';
import { registerGoLiveRoutes } from './goLive.js';
import { pagesHiddenBy } from '../books/roleLimits.js';
import { ZATCA_ADMIN_PAGES, hiddenPages, registerFeatureGate, showUnfinished } from '../books/hiddenFeatures.js';
import { registerOwnerRoutes } from './owner.js';
import { registerReportRoutes } from './reports.js';
import { registerPortalRoutes } from './portal.js';
import { registerEInvoiceRoutes } from './einvoice.js';
import { registerAuditTrailRoutes } from './auditTrail.js';
import { canSeeAudit } from '../books/auditTrailService.js';
import { registerApprovalRoutes, registerImportRoutes, registerSearchRoutes } from './approvals.js';
import { registerChecklistRoutes } from './checklist.js';
import { registerDashboardRoutes } from './dashboard.js';
import { registerFxRoutes, registerYearEndRoutes } from './fx.js';
import { registerEmailRoutes } from './email.js';
import { registerToolRoutes } from './tools.js';
import { registerBillingRoutes } from './billing.js';
import { registerStaffRoutes } from './staff.js';
import { registerSubpayRoutes } from './subpay.js';
import { registerOrderIntentRoutes } from './orderIntent.js';
import { registerPaymentRoutes } from './payments.js';
import { registerAdvanceRoutes } from './advances.js';
import { registerWriteOffRoutes } from './writeOffs.js';
import { registerRentalRoutes } from './rentals.js';
import { registerManpowerRoutes } from './manpower.js';
import { registerLogisticsRoutes } from './logistics.js';
import { registerProductionRoutes } from './production.js';
import { accessTo } from '../books/modules.js';
import { registerRoomRoutes } from './rooms.js';
import { registerCompanyDocsRoutes } from './companyDocs.js';
import { registerOwnershipRoutes } from './ownership.js';
import { registerEmployeeLinkRoutes } from './employeeLinks.js';
import { registerDemoRoutes } from './demo.js';
import { registerSupportRoutes } from './support.js';
import { configurePayments } from '../books/onlinePayService.js';
import { configureEInvoicing } from '../books/einvoiceService.js';
import { reviewedUpTo } from '../books/reviewService.js';
import { registerSetupRoutes } from './setup.js';
import { profitAndLoss } from '../books/reportsService.js';
import { registerPermissionCheck } from './permissions.js';
import { registerTrialRoutes } from './trial.js';
import { registerGuidedSetupRoutes } from './guidedSetup.js';
import { turnstileOn } from '../auth/turnstile.js';
import { registerSignupRoutes } from './signup.js';
import { registerWebsiteRoutes } from './website.js';

export type { ServerOptions } from './context.js';
const POSTING_ROLES = ['partner', 'staff_accountant', 'client_accountant'];


declare module 'fastify' {
  interface FastifyRequest { userId: string | null; sessionVersion: number | null }
}

export function buildServer(opts: ServerOptions): FastifyInstance {
  // A hop count trusts that many proxies in front of the server (the same as proxy-addr's numeric setting).
  if (opts.production && !opts.encryptionKey) throw new Error('ENCRYPTION_KEY is required in production.');
  const tp = opts.trustProxy ?? false;
  const trustProxy = typeof tp === 'number' ? (_addr: string, hop: number) => hop < tp : tp;
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 1_000_000, trustProxy });
  const { pool } = opts;
  app.decorateRequest('userId', null);
  app.decorateRequest('sessionVersion', null);
  registerHardening(app, { pool, https: Boolean(opts.cookieSecure || opts.production), publicUrl: opts.publicUrl, redirectOldAddress: opts.redirectOldAddress, google: googleAvailable(opts.google), turnstile: turnstileOn(opts.turnstile) });

  const secureCookie = Boolean(opts.cookieSecure);
  app.addHook('onRequest', async (req, reply) => {
    const raw = readCookie(req.headers.cookie, SESSION_COOKIE);
    const s = verifySession(opts.sessionSecret, raw);
    req.userId = s?.userId ?? null;
    req.sessionVersion = s?.version ?? null;
    // A cookie this server cannot read (damaged, expired, or signed with another secret) is thrown away, so the browser does not keep sending it.
    if (raw && !s) reply.header('set-cookie', clearedCookie(secureCookie));
  });

  app.setErrorHandler((err, req, reply) => {
    const status = (err as { statusCode?: number }).statusCode;
    const isPg = typeof (err as { code?: unknown }).code === 'string' && 'severity' in (err as object);
    const e = err instanceof HttpError || isPg
      ? toHttpError(err)
      : status && status < 500
        ? new HttpError(status, 'Some values are not in the right format.', 'err.format')
        : toHttpError(err);
    if (e.status >= 500) {
      req.log.error(err);
      void reportError({ where: 'request', message: (err as Error).message ?? String(err), stack: (err as Error).stack, method: req.method, url: req.url, status: e.status });
    }
    // The sign-in cookie was readable but is no longer valid (the person signed out elsewhere, or changed the password): clear it, so the next request
    // starts clean instead of every one being refused until the browser's site data is cleared by hand.
    if (e.key === 'err.signIn' && readCookie(req.headers.cookie, SESSION_COOKIE) && !reply.hasHeader('set-cookie')) reply.header('set-cookie', clearedCookie(secureCookie));
    reply.status(e.status).send({ error: e.message, key: e.key, details: e.details });
  });

  /** Runs fn as the signed-in user, inside one transaction. */
  const as = <T>(req: FastifyRequest, fn: (db: Db) => Promise<T>): Promise<T> => {
    if (!req.userId) throw new HttpError(401, 'Please sign in.', 'err.signIn');
    // The platform owner names the customer they are working in (only the owner's requests honour it: 0023_tenants.sql).
    const acting = req.headers['x-acting-tenant'];
    return withUser(pool, req.userId, fn, typeof acting === 'string' && /^[0-9a-f-]{36}$/i.test(acting) ? acting : null, req.sessionVersion ?? undefined);
  };
  const ctx: Ctx = { pool, opts, as };
  configureEInvoicing({ encryptionKey: encryptionKeyOf(opts) });
  configurePayments({ encryptionKey: encryptionKeyOf(opts), production: Boolean(opts.production) });
  registerTrialRoutes(app, ctx);   // the free-trial lock must come before the role check
  registerPermissionCheck(app, ctx);

  async function companyRole(db: Db, companyId: string): Promise<string> {
    const { rows } = await db.query(
      `SELECT m.role FROM memberships m JOIN companies c ON c.id = m.company_id   -- suspended clients are hidden by RLS
       WHERE m.user_id = app_user_id() AND m.company_id = $1`, [companyId]);
    if (!rows[0]) throw new HttpError(404, 'Not found.', 'err.notFound');
    return rows[0].role;
  }

  registerFeatureGate(app);
  registerAuthRoutes(app, ctx);

  // ---------------------------------------------------------------- books
  app.get<{ Params: { id: string } }>('/api/companies/:id', async (req) => as(req, async (db) => {
    const id = uuidParam(req.params.id);
    const role = await companyRole(db, id);
    const { rows } = await db.query(
      `SELECT id, name, name_ar AS "nameAr", country, currency, vat_rate AS "vatRate", tax_name AS "taxName", timezone, vat_status AS "vatStatus",
              vat_number AS "vatNumber", cr_number AS "crNumber", city, invoice_prefix AS "invoicePrefix",
              payment_terms_days AS "paymentTermsDays", industry, modules
       FROM companies WHERE id = $1`, [id]);
    const accounts = await db.query(
      `SELECT id, code, name, name_ar AS "nameAr", type, cost_centre_required AS "costCentreRequired", is_bank AS "isBank", currency, parent_id AS "parentId"
       FROM accounts WHERE company_id = $1 ORDER BY code`, [id]);
    const costCentres = await db.query(
      `SELECT id, name, name_ar AS "nameAr", kind FROM cost_centres WHERE company_id = $1 ORDER BY name`, [id]);
    const periods = await db.query(
      `SELECT p.start_date::text AS "startDate", p.end_date::text AS "endDate", p.locked_at AS "lockedAt",
              (SELECT jsonb_build_object('by', person_name(s.signed_by), 'at', s.signed_at, 'month', s.period_end) FROM review_signoffs s
               WHERE s.company_id = p.company_id AND s.withdrawn_at IS NULL
                 AND daterange(date_trunc('month', s.period_end)::date, s.period_end, '[]') && daterange(p.start_date, p.end_date, '[]')
               ORDER BY s.period_end LIMIT 1) AS "signedOff"
       FROM periods p WHERE p.company_id = $1 ORDER BY p.start_date`, [id]);
    const access = (await db.query('SELECT permissions, can_approve AS "canApprove", name, name_ar AS "nameAr", can_review AS "canReview", can_sign_off AS "canSignOff", pos_mode AS "posMode", app_client_limits($1) AS limits FROM app_client_role($1)', [id])).rows[0] ?? null;
    return {
      company: rows[0], role, access, reviewedUpTo: await reviewedUpTo(db, id),
      review: (await db.query('SELECT app_can_review($1) AS "canReview", app_can_sign($1) AS "canSignOff"', [id])).rows[0],
      // Firm staff on this client (the portal's firm side), whether this person keeps the calendar, and the customer's kind.
      portal: (await db.query('SELECT portal_is_firm($1) AS firm, app_has_role($1, calendar_roles()) AS "calendarEdit", app_firm_kind() AS "tenantKind"', [id])).rows[0],
      canPost: POSTING_ROLES.includes(role), canLock: role === 'partner',
      hiddenPages: [...(await hiddenPages(db, id)), ...pagesHiddenBy(access?.limits), ...((await db.query('SELECT app_is_company_admin($1) AS ok', [id])).rows[0]?.ok ? [] : ZATCA_ADMIN_PAGES), ...((await canSeeAudit(db, id)) ? [] : ['Settings/audit-log']), ...(await companySettingsMoved(db, id))], unfinishedShown: showUnfinished(),
      hiddenModules: (await db.query('SELECT hidden_modules AS h FROM company_menu WHERE company_id = $1', [id])).rows[0]?.h ?? [],
      docDefaults: (await db.query(`SELECT doc_type AS "docType", default_account_id AS "accountId", default_cost_centre_id AS "costCentreId", default_vat_code AS "vatCode" FROM company_document_settings WHERE company_id = $1 AND (default_account_id IS NOT NULL OR default_cost_centre_id IS NOT NULL OR default_vat_code IS NOT NULL)`, [id])).rows,
      accounts: accounts.rows, costCentres: costCentres.rows, periods: periods.rows,
    };
  }));

  app.get<{ Params: { id: string } }>('/api/companies/:id/summary', async (req) => as(req, async (db) => {
    const id = uuidParam(req.params.id);
    await companyRole(db, id);
    const t = today();
    const balances = await db.query(
      `SELECT a.code, coalesce(sum(l.debit - l.credit), 0)::numeric(18,2)::text AS balance
       FROM accounts a
       LEFT JOIN journal_lines l ON l.account_id = a.id
       LEFT JOIN journal_entries e ON e.id = l.entry_id AND e.entry_date <= $2
       WHERE a.company_id = $1 AND (l.id IS NULL OR e.id IS NOT NULL)
       GROUP BY a.code`, [id, t]);
    const bal = (code: string) => balances.rows.find((r) => r.code === code)?.balance ?? '0.00';
    const monthStart = `${t.slice(0, 7)}-01`;
    const pnl = await db.query('SELECT income::text, expense::text, profit::text FROM profit_and_loss($1, $2, $3)', [id, monthStart, t]);
    const counts = await db.query(
      `SELECT count(*)::int AS entries,
              count(*) FILTER (WHERE entry_date >= $2)::int AS "entriesThisMonth"
       FROM journal_entries WHERE company_id = $1`, [id, monthStart]);
    const lock = await db.query(
      `SELECT max(end_date)::text AS "lockedUpTo" FROM periods WHERE company_id = $1 AND locked_at IS NOT NULL`, [id]);
    // The month's income, expense and profit are owner figures: a job title without the owner reports does not get them.
    const role = (await db.query('SELECT permissions FROM app_client_role($1)', [id])).rows[0];
    const ownerFigures = !role || accessTo(role.permissions, 'OwnerReports') !== 'none';
    return {
      asOf: t,
      cash: bal(SYSTEM_ACCOUNTS.cash),
      receivables: bal(SYSTEM_ACCOUNTS.receivables),
      payables: bal(SYSTEM_ACCOUNTS.payables),
      inputVat: bal(SYSTEM_ACCOUNTS.inputVat),
      outputVat: bal(SYSTEM_ACCOUNTS.outputVat),
      ...(ownerFigures ? { monthIncome: pnl.rows[0].income, monthExpense: pnl.rows[0].expense, monthProfit: pnl.rows[0].profit } : {}),
      ...counts.rows[0],
      lockedUpTo: lock.rows[0].lockedUpTo,
    };
  }));

  app.get<{ Params: { id: string }; Querystring: { q?: string } }>('/api/companies/:id/entries', async (req) => as(req, async (db) => {
    const id = uuidParam(req.params.id);
    await companyRole(db, id);
    const q = (req.query.q ?? '').trim();
    const { rows } = await db.query(
      `SELECT e.id, e.entry_date::text AS date, e.memo, e.source_type AS "sourceType", e.created_at AS "createdAt",
              u.full_name AS "createdBy",
              e.reverses_entry_id AS "reversesEntryId", e.replaces_entry_id AS "replacesEntryId",
              (SELECT r.id FROM journal_entries r WHERE r.reverses_entry_id = e.id) AS "reversedById",
              (SELECT n.id FROM journal_entries n WHERE n.replaces_entry_id = e.id) AS "replacedById",
              (SELECT json_agg(json_build_object(
                  'id', l.id, 'accountId', l.account_id, 'costCentreId', l.cost_centre_id, 'contactId', l.contact_id, 'vatNet', l.vat_net::text, 'accountCode', a.code, 'accountName', a.name, 'accountNameAr', a.name_ar,
                  'costCentre', cc.name, 'costCentreAr', cc.name_ar, 'contact', ct.name, 'contactAr', ct.name_ar,
                  'debit', l.debit::text, 'credit', l.credit::text, 'currency', a.currency, 'fxAmount', l.fx_amount::text, 'fxRate', l.fx_rate::text) ORDER BY l.debit DESC, a.code)
               FROM journal_lines l JOIN accounts a ON a.id = l.account_id
               LEFT JOIN cost_centres cc ON cc.id = l.cost_centre_id
               LEFT JOIN contacts ct ON ct.id = l.contact_id
               WHERE l.entry_id = e.id) AS lines
       FROM journal_entries e
       LEFT JOIN users u ON u.id = e.created_by
       WHERE e.company_id = $1
         AND ($2 = '' OR e.memo ILIKE '%' || $2 || '%'
              OR EXISTS (SELECT 1 FROM journal_lines l WHERE l.entry_id = e.id
                         AND ($2 = l.debit::text OR $2 = l.credit::text)))
       ORDER BY e.entry_date DESC, e.created_at DESC
       LIMIT 200`, [id, q]);
    return rows;
  }));

  /** The lines of a hand-made entry as sent by the screen, checked before anything is posted (errors are prevented, not shown late). */
  const parseEntry = (companyId: string, body: Partial<Omit<EntryInput, 'companyId'>> | undefined): EntryInput => {
    body = body ?? {};
    const input: EntryInput = {
      companyId,
      entryDate: dateParam(body.entryDate, ''),
      memo: typeof body.memo === 'string' ? body.memo.slice(0, 500) : undefined,
      sourceType: 'manual',
      lines: Array.isArray(body.lines) ? body.lines.map((l) => ({
        accountId: uuidParam(String(l.accountId ?? '')),
        costCentreId: l.costCentreId ? uuidParam(String(l.costCentreId)) : null,
        contactId: l.contactId ? uuidParam(String(l.contactId)) : null,
        debit: l.debit ? String(l.debit) : undefined,
        credit: l.credit ? String(l.credit) : undefined,
        fxAmount: l.fxAmount ? String(l.fxAmount) : null,
        fxRate: l.fxRate ? String(l.fxRate) : null,
        vatNet: l.vatNet ? String(l.vatNet) : null,
      })) : [],
    };
    if (!input.entryDate) throw new HttpError(400, 'Fill in all required fields.', 'err.required');
    let problems: string[];
    try {
      problems = checkEntry(input);
    } catch {
      throw new HttpError(400, 'Amounts must be numbers with at most 2 decimals.', 'err.amountFormat');
    }
    if (problems.length) throw new HttpError(400, problems[0]!, undefined, problems);
    return input;
  };
  app.post<{ Params: { id: string }; Body: Omit<EntryInput, 'companyId'> }>('/api/companies/:id/entries', async (req) => {
    const input = parseEntry(uuidParam(req.params.id), req.body);
    const entryId = await as(req, (db) => postEntry(db, input));
    return { id: entryId };
  });
  // Pay VAT: the settlement of a return period recorded in the books (src/books/vatSettlement.ts). Nothing is sent to ZATCA.
  app.post<{ Params: { id: string }; Body: { from?: string; to?: string; date?: string; accountId?: string } }>('/api/companies/:id/vat-settlements', async (req) => {
    const companyId = uuidParam(req.params.id), b = req.body ?? {};
    return as(req, (db) => settleVat(db, companyId, { from: dateParam(b.from, ''), to: dateParam(b.to, ''), date: dateParam(b.date, ''), accountId: b.accountId ? uuidParam(String(b.accountId)) : undefined }));
  });
  // Edit a hand-made entry: the original is reversed and the corrected one posted in one step (src/books/editPosted.ts).
  app.post<{ Params: { id: string }; Body: Omit<EntryInput, 'companyId'> }>('/api/entries/:id/edit', async (req) => as(req, async (db) => {
    const id = uuidParam(req.params.id);
    const company = (await db.query('SELECT company_id FROM journal_entries WHERE id = $1', [id])).rows[0]?.company_id as string | undefined;
    if (!company) throw new HttpError(404, 'Not found.', 'err.notFound');
    const { companyId: _c, sourceType: _s, sourceId: _i, replacesEntryId: _r, ...rest } = parseEntry(company, req.body);
    return editJournalEntry(db, id, rest);
  }));

  // "Reverse several": the entries a person can still reverse from the Journal, and reversing a part of them (the screen sends a big selection in parts).
  app.get<{ Params: { id: string }; Querystring: { from?: string; to?: string; q?: string } }>('/api/companies/:id/entries/reversible', async (req) => as(req, async (db) => {
    const id = uuidParam(req.params.id);
    await companyRole(db, id);
    return reversibleEntries(db, id, { from: req.query.from, to: req.query.to, q: req.query.q });
  }));
  app.post<{ Params: { id: string }; Body: ReverseManyInput }>('/api/companies/:id/entries/reverse-many', async (req) => as(req, async (db) => {
    const id = uuidParam(req.params.id);
    await companyRole(db, id);
    return reverseMany(db, id, req.body ?? {});
  }));

  app.post<{ Params: { id: string }; Body: { date?: string } }>('/api/entries/:id/reverse', async (req) => {
    const id = uuidParam(req.params.id);
    const date = dateParam(req.body?.date, today());
    return { id: await as(req, (db) => reverseFromJournal(db, id, date)) };
  });

  app.post<{ Params: { id: string; start: string }; Body: { locked?: boolean } }>(
    '/api/companies/:id/periods/:start/lock', async (req) => {
      const id = uuidParam(req.params.id);
      const start = dateParam(req.params.start, '');
      await as(req, async (db) => {
        await companyRole(db, id);
        try {
          await setPeriodLock(db, id, start, Boolean(req.body?.locked));
        } catch (e) {
          if ((e as { code?: string }).code) throw e;
          throw new HttpError(403, 'Only the Firm partner can lock or unlock periods.', 'err.lockPartner');
        }
      });
      return { ok: true };
    });

  app.get<{ Params: { id: string }; Querystring: { asOf?: string } }>('/api/companies/:id/reports/trial-balance', async (req) => as(req, async (db) => {
    const id = uuidParam(req.params.id);
    await companyRole(db, id);
    const asOf = dateParam(req.query.asOf, today());
    const rows = await trialBalance(db, id, asOf);
    const names = await db.query('SELECT id, name_ar AS "nameAr" FROM accounts WHERE company_id = $1', [id]);
    const ar = new Map(names.rows.map((r) => [r.id, r.nameAr]));
    return { asOf, rows: rows.map((r) => ({ ...r, nameAr: ar.get(r.accountId) ?? null })) };
  }));

  app.get<{ Params: { id: string }; Querystring: { from?: string; to?: string } }>('/api/companies/:id/reports/profit-and-loss', async (req) => as(req, async (db) => {
    const id = uuidParam(req.params.id);
    await companyRole(db, id);
    const to = dateParam(req.query.to, today());
    const from = dateParam(req.query.from, `${to.slice(0, 4)}-01-01`);
    const total = await db.query('SELECT income::text, expense::text, profit::text FROM profit_and_loss($1,$2,$3)', [id, from, to]);
    const byCc = await db.query(
      `SELECT p.cost_centre_id AS "costCentreId", p.cost_centre_name AS name, cc.name_ar AS "nameAr", cc.kind,
              p.income::text, p.expense::text, p.profit::text
       FROM profit_and_loss_by_cost_centre($1,$2,$3) p LEFT JOIN cost_centres cc ON cc.id = p.cost_centre_id`, [id, from, to]);
    return { from, to, total: total.rows[0], byCostCentre: byCc.rows, statement: await profitAndLoss(db, id, from, to) };
  }));

  registerAdminRoutes(app, ctx);
  registerOmanRoutes(app, ctx);
  registerSalesRoutes(app, ctx);
  registerExpenseRoutes(app, ctx);
  registerLedgerRoutes(app, ctx);
  registerBankRoutes(app, ctx);
  registerGateRoutes(app, ctx);
  registerStockRoutes(app, ctx);
  registerStockDepthRoutes(app, ctx);
  registerHrmRoutes(app, ctx);
  registerPettyCashRoutes(app, ctx);
  registerMonthCloseRoutes(app, ctx);
  registerPrepaidRoutes(app, ctx);
  registerFinancingRoutes(app, ctx);
  registerCommissionRoutes(app, ctx);
  registerCrmRoutes(app, ctx);
  registerReviewRoutes(app, ctx);
  registerGoLiveRoutes(app, ctx);
  registerOwnerRoutes(app, ctx);
  registerReportRoutes(app, ctx);
  registerPortalRoutes(app, ctx);
  registerEInvoiceRoutes(app, ctx);
  registerAuditTrailRoutes(app, ctx);
  registerApprovalRoutes(app, ctx);
  registerImportRoutes(app, ctx);
  registerGuidedSetupRoutes(app, ctx);
  registerSignupRoutes(app, ctx);
  registerFxRoutes(app, ctx);
  registerYearEndRoutes(app, ctx);
  registerEmailRoutes(app, ctx);
  registerToolRoutes(app, ctx);
  registerBillingRoutes(app, ctx);
  registerStaffRoutes(app, ctx);
  registerOrderIntentRoutes(app, ctx);
  registerSubpayRoutes(app, ctx);
  registerWebsiteRoutes(app, ctx);
  registerAdvanceRoutes(app, ctx);
  registerWriteOffRoutes(app, ctx);
  registerPaymentRoutes(app, ctx);
  registerRentalRoutes(app, ctx);
  registerManpowerRoutes(app, ctx);
  registerLogisticsRoutes(app, ctx);
  registerProductionRoutes(app, ctx);
  registerRoomRoutes(app, ctx);
  registerCompanyDocsRoutes(app, ctx);
  registerOwnershipRoutes(app, ctx);
  registerEmployeeLinkRoutes(app, ctx);
  registerDemoRoutes(app, ctx);
  registerSupportRoutes(app, ctx);
  registerSearchRoutes(app, ctx);
  registerChecklistRoutes(app, ctx);
  registerDashboardRoutes(app, ctx);
  registerSetupRoutes(app, ctx);

  app.all('/api/*', async () => { throw new HttpError(404, 'Not found.', 'err.notFound'); });

  // ---------------------------------------------------------------- built front end
  if (opts.staticDir && existsSync(opts.staticDir)) {
    const root = path.resolve(opts.staticDir);
    const types: Record<string, string> = {
      '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
      '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2',
    };
    app.get('/*', async (req, reply) => {
      const rel = decodeURIComponent((req.url.split('?')[0] ?? '/').replace(/^\/+/, ''));
      let file = path.resolve(root, rel || 'index.html');
      if (!file.startsWith(root + path.sep) || !existsSync(file) || !path.extname(file)) {
        // A missing script, style, font or picture is a plain "not found", never the front page: an old page asking for a file from the
        // previous version must fail clearly (and heal.js then reloads it), not receive HTML where it expected a script.
        if (/\.(js|mjs|css|map|woff2?|png|jpe?g|webp|gif|svg|ico|json|txt|xml)$/i.test(rel)) return reply.code(404).header('cache-control', 'no-store').header('content-type', 'text/plain; charset=utf-8').send('Not found');
        file = path.join(root, 'index.html');
      }
      const ext = path.extname(file);
      reply.header('content-type', types[ext] ?? 'application/octet-stream');
      // Built files under /assets/ have the content in their name, so they never change: kept for a year. The front page and the small
      // loader are never kept, so a new version is picked up on the next visit; other files (icons, fonts) are kept for an hour.
      const rf = path.relative(root, file).split(path.sep).join('/');
      reply.header('cache-control', rf.startsWith('assets/') ? 'public, max-age=31536000, immutable' : (ext === '.html' || rf === 'heal.js') ? 'no-store' : 'public, max-age=3600');
      // The 2 MB script and the stylesheet are sent compressed (about a quarter of the size), made once and kept in memory.
      if (['.js', '.mjs', '.css', '.html', '.svg', '.json'].includes(ext)) {
        const accept = String(req.headers['accept-encoding'] ?? '');
        const enc = /\bbr\b/.test(accept) ? 'br' : /\bgzip\b/.test(accept) ? 'gzip' : null;
        reply.header('vary', 'Accept-Encoding');
        if (enc) {
          const key = `${file}|${enc}`;
          let body = staticCompressed.get(key);
          if (!body) {
            const raw = await readFile(file);
            body = enc === 'br' ? await brotli(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 } }) : await gzip(raw, { level: 9 });
            staticCompressed.set(key, body);
          }
          return reply.header('content-encoding', enc).send(body);
        }
      }
      return reply.send(await readFile(file));
    });
  }

  return app;
}

export const WEB_DIST = fileURLToPath(new URL('../../web/dist/', import.meta.url));

/** In a company that runs its own books, the company settings live in the Administrator console (0172), and the e-mail log is for its administrator only. */
async function companySettingsMoved(db: Db, companyId: string): Promise<string[]> {
  if ((await db.query('SELECT app_firm_kind() AS k')).rows[0]?.k !== 'company') return [];
  const admin = (await db.query('SELECT app_is_company_admin($1) AS ok', [companyId])).rows[0]?.ok === true;
  return admin ? ['Settings/company-settings'] : ['Settings/company-settings', 'Settings/email-log'];
}
