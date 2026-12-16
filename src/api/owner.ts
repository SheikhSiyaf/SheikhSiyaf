// Platform owner (the seller of Nusuh Books): customer accounts (accounting firms and companies that run their own
// books) and their first Administrator. The owner adds companies by working inside a customer's Administrator console
// (header x-acting-tenant); like an Administrator, the owner never sees books.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { signDemoToken } from '../demo/demoLink.js';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/session.js';
import { HttpError } from './errors.js';
import { baseUrl, uuidParam, type Ctx } from './context.js';
import { companyCurrency, companyValues, insertCompany, newInvite, person, setupCompanyBooks, text } from './admin.js';
import { emailConfig } from '../email/transport.js';
import { sendQueued } from '../email/mailer.js';
import { testEmail } from '../email/templates.js';
import * as OD from '../books/ownerDashboard.js';
import * as EI from '../books/einvoiceService.js';
import * as OE from '../books/ownerEinvoiceService.js';

/** The job titles every customer starts with (db/migrations/0062_department_roles.sql); a new company's people are given one. */
/** The one kind of person in a company's people list who is not a job title: the separate Administrator login. */
export const ADMINISTRATOR = 'Administrator';
export const COMPANY_JOB_TITLES = ['Owner', 'Finance', 'Sales', 'Commercial', 'Client accountant', 'Client management'] as const;

async function requireOwner(db: Db) {
  if (!(await db.query('SELECT app_is_owner() AS o')).rows[0].o) throw new HttpError(403, 'Only the platform owner can do this.', 'err.ownerOnly');
}
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
/** The alert emails an owner can switch on or off (db/migrations/0135). */
export const OWNER_ALERTS = ['payment_waiting', 'support_waiting', 'trial_ending', 'zatca_error', 'health_bad'] as const;

export function registerOwnerRoutes(app: FastifyInstance, { as, opts, pool }: Ctx) {
  const owner = <T>(req: Parameters<Ctx['as']>[0], fn: (db: Db) => Promise<T>) => as(req, async (db) => { await requireOwner(db); return fn(db); });

  /** The owner's dashboard: counts and totals across all customers, nothing about anyone's books. */
  // ZATCA Production, second gate (db/migrations/0105, 0115): allow or stop it for one company or all Saudi companies. No call to ZATCA is made here.
  app.get('/api/owner/zatca/production', async (req) => owner(req, (db) => EI.productionOverview(db)));
  app.post<{ Body: { allowed?: unknown; companyId?: unknown } }>('/api/owner/zatca/production', async (req) => owner(req, async (db) => {
    if (typeof req.body?.allowed !== 'boolean') throw new HttpError(400, 'Choose allow or stop.', 'err.invalid');
    if (req.body.companyId === undefined || req.body.companyId === null || req.body.companyId === '') return { changed: await EI.setProductionAllowedForAll(db, req.body.allowed) };
    await EI.setProductionAllowed(db, uuidParam(String(req.body.companyId)), req.body.allowed);
    return { changed: 1 };
  }));
  // The owner's ZATCA board (db/migrations/0166): statuses, counts and times for every Saudi company, and connecting a device with the customer's
  // consent and the one-time code from their own Fatoora account. The customer sees every step in their own log.
  const ownerId = async (db: Db) => (await db.query('SELECT app_user_id() AS u')).rows[0].u as string;
  app.get('/api/owner/einvoicing', async (req) => owner(req, (db) => OE.board(db)));
  app.post<{ Params: { id: string }; Body: EI.OnboardInput }>('/api/owner/einvoicing/:id/connect', async (req) =>
    owner(req, async (db) => OE.assistConnect(pool, await ownerId(db), uuidParam(req.params.id), req.body ?? {})));
  app.post<{ Params: { id: string; device: string } }>('/api/owner/einvoicing/:id/devices/:device/finish', async (req) =>
    owner(req, async (db) => OE.assistFinish(pool, await ownerId(db), uuidParam(req.params.id), uuidParam(req.params.device))));
  app.get('/api/owner/dashboard', async (req) => owner(req, (db) => OD.overview(db)));
  /** The dashboard's charts and customer table (counts and totals only). */
  app.get('/api/owner/dashboard/charts', async (req) => owner(req, (db) => OD.charts(db)));
  /** System health for maintenance: database, queues, background jobs, and the host's switches (no secrets). */
  app.get('/api/owner/health', async (req) => owner(req, async (db) => {
    const facts = await OD.healthFacts(db);
    const jobs = OD.jobStates(facts.jobs);
    const flags = OD.runtimeFlags();
    return { time: new Date().toISOString(), facts, jobs, flags, checks: OD.checksFrom(facts, { jobs, flags }) };
  }));

  /** Which customers are facing a problem (counts per customer). */
  app.get('/api/owner/health/clients', async (req) => owner(req, (db) => OD.clientIssues(db)));

  app.get('/api/owner/tenants', async (req) => owner(req, async (db) => (await db.query(
    `SELECT id, name, kind, status, created_at AS "createdAt", companies, users, admins, removed_at AS "removedAt", erase_blockers AS "eraseBlockers" FROM owner_tenants()`)).rows));

  /** A new customer with its first Administrator; returns the Administrator's sign-in link token. */
  app.post<{ Body: { name?: string; kind?: string; adminName?: string; adminEmail?: string } }>('/api/owner/tenants', async (req) => {
    const name = String(req.body?.name ?? '').trim(), adminName = String(req.body?.adminName ?? '').trim(), adminEmail = String(req.body?.adminEmail ?? '').trim();
    if (!name) throw new HttpError(400, 'Enter the customer\'s name.', 'err.tenantName');
    if (req.body?.kind !== 'firm' && req.body?.kind !== 'company') throw new HttpError(400, 'Choose an accounting firm or a company.', 'err.tenantKind');
    if (!adminName || !EMAIL.test(adminEmail)) throw new HttpError(400, 'Enter the Administrator\'s name and email.', 'err.nameEmail');
    return owner(req, async (db) => {
      const id = (await db.query('SELECT owner_create_tenant($1, $2) AS id', [name, req.body!.kind])).rows[0].id as string;
      await db.query("SELECT set_config('app.acting_firm', $1, true)", [id]);   // work inside the new customer for the rest
      const u = (await db.query(`INSERT INTO users (firm_id, kind, full_name, email) VALUES ($1, 'admin', $2, $3) RETURNING id`, [id, adminName, adminEmail])).rows[0].id;
      return { id, invite: { userId: u, name: adminName, email: adminEmail, token: await newInvite(db, u, baseUrl(req, opts)) } };
    });
  });

  /**
   * "Company own accounts": ONE customer with ONE company, created in a single save with its people. Nothing here asks for
   * more companies: that belongs to accounting firms only. Everything happens in one database transaction, so either the
   * customer, its company, its books and all its people exist, or nothing does. There are two kinds of person: the
   * Administrator (at least one) manages the company's users, job titles and access, raises issues with Nusuh Books and
   * never sees the books; the others use the books, and each has one job title that sets what they can open.
   */
  app.post<{ Body: { company?: Record<string, unknown>; users?: { name?: string; email?: string; jobTitle?: string }[] } }>('/api/owner/customers/company', async (req) => {
    const c = req.body?.company ?? {};
    const country = text(c, 'country') ?? '';
    const v = companyValues(c, country);
    const currency = companyCurrency(c, country);
    const name = v.name;
    if (!name) throw new HttpError(400, 'Enter the company name.', 'err.tenantName');
    const raw = Array.isArray(req.body?.users) ? req.body!.users! : [];
    if (!raw.length) throw new HttpError(400, 'Add the Administrator and at least one person who will use the books.', 'err.companyUsers');
    const people = raw.map((u) => {
      const p = person(u as Record<string, unknown>);
      const title = String(u?.jobTitle ?? '');
      if (title !== ADMINISTRATOR && !(COMPANY_JOB_TITLES as readonly string[]).includes(title)) throw new HttpError(400, 'Choose a job title for each person.', 'err.roleChoose');
      return { ...p, title };
    });
    if (new Set(people.map((p) => p.email.toLowerCase())).size !== people.length) throw new HttpError(400, 'Each person needs a different email.', 'err.sameEmail');
    if (!people.some((p) => p.title === ADMINISTRATOR)) throw new HttpError(400, 'Add an Administrator: the person who manages the company\'s users, roles and permissions.', 'err.companyAdmin');
    if (!people.some((p) => p.title !== ADMINISTRATOR)) throw new HttpError(400, 'Add at least one person who will use the books (for example the Owner).', 'err.companyUsers');
    return owner(req, async (db) => {
      const customerId = (await db.query('SELECT owner_create_tenant($1, $2) AS id', [name, 'company'])).rows[0].id as string;
      await db.query("SELECT set_config('app.acting_firm', $1, true)", [customerId]);   // work inside the new customer for the rest
      const titles = new Map((await db.query(`SELECT name, id, default_for FROM client_roles WHERE firm_id = app_firm_id() AND status = 'active'`)).rows.map((r) => [r.name as string, r]));
      const companyId = await insertCompany(db, country, v, currency);
      const invites = [];
      // the company's first user of the books must exist in this same transaction (a deferred database rule), so books people go first
      for (const p of [...people.filter((x) => x.title !== ADMINISTRATOR), ...people.filter((x) => x.title === ADMINISTRATOR)]) {
        const isAdmin = p.title === ADMINISTRATOR;
        const t = isAdmin ? undefined : titles.get(p.title);
        if (!isAdmin && !t) throw new HttpError(500, 'Something went wrong. Please try again.', 'err.server');
        const u = (await db.query(`INSERT INTO users (firm_id, kind, full_name, email) VALUES (app_firm_id(), $1, $2, $3) RETURNING id`, [isAdmin ? 'admin' : 'client', p.name, p.email])).rows[0].id as string;
        if (t) await db.query('INSERT INTO memberships (user_id, company_id, role, client_role_id) VALUES ($1, $2, $3, $4)', [u, companyId, t.default_for ?? 'client_accountant', t.id]);
        invites.push({ userId: u, name: p.name, email: p.email, jobTitle: p.title, token: await newInvite(db, u, baseUrl(req, opts)) });
      }
      await setupCompanyBooks(db, companyId);
      return { id: customerId, companyId, invites };
    });
  });

  /**
   * The owner's Settings page: the sign-in email and backup email, which email service is in use (never its key), and the
   * last test emails with what became of each.
   */
  const settings = async (db: Db) => {
    const r = (await db.query('SELECT * FROM own_email_settings()')).rows[0];
    const cfg = emailConfig();
    return {
      email: r.email, backupEmail: r.backup_email, backupVerified: r.backup_verified,
      twoFactor: (await db.query('SELECT (totp_enabled_at IS NOT NULL) AS t FROM users WHERE id = app_user_id()')).rows[0]?.t === true,
      pending: (await db.query('SELECT purpose, new_email AS "newEmail", expires_at AS "expiresAt" FROM own_pending_email_changes()')).rows,
      service: { provider: cfg.provider, from: cfg.from, keySet: Boolean(cfg.key) },
      name: (await db.query('SELECT full_name AS n FROM users WHERE id = app_user_id()')).rows[0]?.n ?? '',
      notifications: (await db.query('SELECT key, enabled FROM own_notify_get()')).rows as { key: string; enabled: boolean }[],
      tests: (await db.query('SELECT id, created_at AS "createdAt", to_email AS "to", status, attempts, last_error AS "lastError", sent_at AS "sentAt" FROM owner_email_tests()')).rows,
    };
  };
  app.get('/api/owner/settings', async (req) => owner(req, settings));

  /** Profile: the name the rest of the Nusuh Books team sees. */
  app.put<{ Body: { name?: string } }>('/api/owner/settings/profile', async (req) => owner(req, async (db) => {
    const name = String(req.body?.name ?? '').trim();
    if (name.length < 2 || name.length > 120) throw new HttpError(400, 'Enter your name (2 to 120 characters).', 'err.format');
    await db.query('SELECT own_profile_set($1)', [name]);
    return settings(db);
  }));

  /** Notifications: which alert emails reach this owner. Security alerts and bank details changes are not on this list: they always go to every owner. */
  app.put<{ Body: { key?: string; enabled?: boolean } }>('/api/owner/settings/notifications', async (req) => owner(req, async (db) => {
    const key = String(req.body?.key ?? '');
    if (!OWNER_ALERTS.includes(key as (typeof OWNER_ALERTS)[number]) || typeof req.body?.enabled !== 'boolean') throw new HttpError(400, 'Something is not right with that request.', 'err.format');
    await db.query('SELECT own_notify_set($1, $2)', [key, req.body.enabled]);
    return settings(db);
  }));

  /** Change history: prices, bank details and ZATCA Production in one list, with who and why. */
  app.get('/api/owner/change-history', async (req) => owner(req, async (db) => ({
    rows: (await db.query('SELECT to_char(at, \'YYYY-MM-DD"T"HH24:MI:SS"Z"\') AS at, by_name AS "by", setting, detail, reason FROM owner_change_history()')).rows,
  })));

  /** Sends a test email to the owner's own address(es) now, through the same queue every email uses, and reports what happened. */
  app.post('/api/owner/settings/test-email', async (req) => {
    const waiting = new Set<string>(await owner(req, async (db) => {
      const me = (await db.query('SELECT full_name AS name FROM users WHERE id = app_user_id()')).rows[0];
      const mail = testEmail(me.name, new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC');
      return (await db.query('SELECT outbox_id FROM owner_queue_test_emails($1, $2, $3)', [mail.subject, mail.text, mail.html])).rows.map((r) => r.outbox_id as string);
    }));
    // Now, not at the next minute: the owner is waiting for the answer. Other emails may be ahead in the queue, so keep going
    // (a few rounds at most) until these have been tried.
    for (let round = 0; round < 10 && waiting.size; round++) {
      const done = await sendQueued(pool, { limit: 20 }).catch(() => []);
      for (const d of done) waiting.delete(d.id);
      if (!done.length) break;
    }
    return owner(req, settings);
  });

  /** The platform owner's Demo mode button: a short-lived signed link to the demo site (src/demo/demoLink.ts). */
  app.get('/api/owner/demo-link', async (req) => owner(req, async () => {
    const d = opts.demoLink;
    // No separate demo site: open the built-in preview (sample data held in the browser page, no database) when this build has it.
    if (!d && opts.staticDir && existsSync(path.join(opts.staticDir, 'preview', 'index.html'))) return { url: '/preview/index.html', minutes: 0 };
    if (!d) throw new HttpError(400, 'The demo site is not set up yet. Ask your developer to finish the demo site settings.', 'err.demoNotSet');
    return { url: `${d.url.replace(/\/+$/, '')}/demo?t=${signDemoToken(d.secret, 'link', 900)}`, minutes: 15 };
  }));

  app.post<{ Params: { id: string }; Body: { name?: string; status?: string } }>('/api/owner/tenants/:id', async (req) => owner(req, async (db) => {
    await db.query('SELECT owner_update_tenant($1, $2, $3)', [uuidParam(req.params.id), String(req.body?.name ?? ''), String(req.body?.status ?? 'active')]);
    return { ok: true };
  }));

  /**
   * Remove a customer from the owner's list, or restore it. Its books and history are never deleted (posted entries and the
   * audit log are permanent): removing locks everyone out, cancels the subscription and hides it; restoring undoes the lock.
   */
  app.post<{ Params: { id: string }; Body: { removed?: boolean } }>('/api/owner/tenants/:id/remove', async (req) => owner(req, async (db) => {
    await db.query('SELECT owner_remove_tenant($1, $2)', [uuidParam(req.params.id), req.body?.removed !== false]);
    return { ok: true };
  }));

  /**
   * Erase a REMOVED customer for good. Only for a customer that never used the books (migration 0085): anything with posted entries,
   * issued documents, payments, e-invoices, payroll, sign-offs, Nusuh invoices or paid orders can only be removed. The owner types the
   * customer's exact name. One transaction: all of it, or nothing. There is no way back.
   */
  app.post<{ Params: { id: string }; Body: { confirmName?: unknown } }>('/api/owner/tenants/:id/erase', async (req) => owner(req, async (db) => {
    const id = uuidParam(req.params.id);
    const t = (await db.query(`SELECT name, removed_at AS "removedAt", erase_blockers AS blockers FROM owner_tenants() WHERE id = $1`, [id])).rows[0];
    if (!t) throw new HttpError(404, 'Not found.', 'err.notFound');
    if (!t.removedAt) throw new HttpError(400, 'Remove the customer first. Only a removed customer can be erased.', 'err.eraseNotRemoved');
    if ((t.blockers as string[]).length) throw new HttpError(409, 'This customer has used the books, so it can only be removed, not erased.', 'err.eraseUsed', t.blockers as string[]);
    if (typeof req.body?.confirmName !== 'string' || req.body.confirmName.trim() !== t.name) throw new HttpError(400, 'Type the customer\'s name exactly to confirm.', 'err.eraseName');
    let r: { rows: number };
    try { r = (await db.query('SELECT owner_erase_tenant($1, $2) AS r', [id, req.body.confirmName])).rows[0].r as { rows: number }; }
    catch (e) {
      // something of ANOTHER customer still points at this one: the database refuses, and nothing at all was deleted
      if ((e as { code?: string }).code === '23503') throw new HttpError(409, 'Something outside this customer still refers to it, so nothing was deleted. It can stay removed.', 'err.eraseTied');
      throw e;
    }
    return { ok: true, ...r };
  }));

  /** Another Administrator for a customer (for example when theirs has left). */
  app.post<{ Params: { id: string }; Body: { name?: string; email?: string } }>('/api/owner/tenants/:id/admins', async (req) => owner(req, async (db) => {
    const id = uuidParam(req.params.id);
    const name = String(req.body?.name ?? '').trim(), email = String(req.body?.email ?? '').trim();
    if (!name || !EMAIL.test(email)) throw new HttpError(400, 'Enter the Administrator\'s name and email.', 'err.nameEmail');
    await db.query("SELECT set_config('app.acting_firm', $1, true)", [id]);
    if ((await db.query('SELECT app_firm_id() AS f')).rows[0].f !== id) throw new HttpError(404, 'Not found.', 'err.notFound');
    const u = (await db.query(`INSERT INTO users (firm_id, kind, full_name, email) VALUES ($1, 'admin', $2, $3) RETURNING id`, [id, name, email])).rows[0].id;
    return { invite: { userId: u, name, email, token: await newInvite(db, u, baseUrl(req, opts)) } };
  }));
}
