// Starts the API, and serves the built web app from web/dist when it exists.
import { turnstileConfig } from '../auth/turnstile.js';
import { signupConfig } from '../books/signupService.js';
import { reportError } from '../log/errorReport.js';
import { releaseJobs } from '../jobs/runJob.js';
import { loggerOptions } from '../log/redact.js';
import { existsSync } from 'node:fs';
import { config, validateConfig } from '../config.js';
import { createPool } from '../db/session.js';
import { buildServer, WEB_DIST } from './server.js';
import { startFxJobs } from '../books/fxJobs.js';
import { startMailer } from '../email/mailer.js';
import { startToolJobs } from '../books/toolsJobs.js';
import { startBillingJob } from '../books/billingService.js';
import { startLifecycleJob } from '../books/trialJob.js';
import { startBankFeedJob } from '../books/bankFeedService.js';
import { startAuthPurgeJob } from '../auth/throttle.js';
import { startOwnerAlertJob } from '../jobs/ownerAlerts.js';
import { startEInvoiceSender } from '../books/einvoiceSender.js';

// Unsafe settings stop the server in production; elsewhere they are warnings (src/config.ts validateConfig).
const problems = validateConfig(process.env);
if (problems.length) {
  const list = problems.map((p) => `  - ${p}`).join('\n');
  if (config.production) {
    console.error(`Nusuh Books will not start in production until these are fixed:\n${list}\n`);
    process.exit(1);
  }
  console.warn(`Settings that must be fixed before production (NODE_ENV=production refuses to start with them):\n${list}\n`);
}
const apiOnly = process.argv.includes('--api-only') || process.env.SERVE_WEB === 'false';
const serveWeb = !apiOnly && existsSync(WEB_DIST);
const pool = createPool(config.databaseUrl, { ca: config.databaseCa, max: config.databasePoolMax });
// The server connects as nusuh_app, which row-level security applies to: never as a superuser or a role that bypasses it.
{
  const r = (await pool.query(`SELECT current_user AS u, rolsuper AS s, rolbypassrls AS b FROM pg_roles WHERE rolname = current_user`)).rows[0];
  if (r.s || r.b) {
    const msg = `DATABASE_URL connects as "${r.u}", a superuser or a role that bypasses row-level security.`;
    if (config.production) { console.error(`Nusuh Books will not start in production: ${msg}`); process.exit(1); }
    console.warn(`${msg} Use nusuh_app before production.`);
  }
}
// A demo site only runs against a database made as a demo database that holds no real customer (db/migrations/0064).
if (config.demoSite && !(await pool.query('SELECT demo_database_ok() AS ok')).rows[0].ok) {
  console.error('This is set up as the demo site (DEMO_SITE=true) but its database is not a demo database, or it holds a real customer. It will not start. Check DATABASE_URL.');
  process.exit(1);
}
const app = buildServer({
  pool,
  sessionSecret: config.sessionSecret,
  encryptionKey: config.encryptionKey,   // never SESSION_SECRET (src/config.ts)
  signup: signupConfig(process.env, config.sessionSecret),
  turnstile: turnstileConfig(process.env),
  google: /^[0-9A-Za-z._-]+\.apps\.googleusercontent\.com$/.test(process.env.GOOGLE_CLIENT_ID ?? '') ? { clientId: process.env.GOOGLE_CLIENT_ID! } : undefined,
  production: config.production,
  publicUrl: config.publicUrl,
  redirectOldAddress: config.redirectOldAddress,
  cookieSecure: config.cookieSecure,
  demoLogins: config.demoLogins,
  demoSite: config.demoSite ? { linkSecret: config.demoLinkSecret } : undefined,
  demoLink: !config.demoSite && config.demoSiteUrl && config.demoLinkSecret ? { url: config.demoSiteUrl, secret: config.demoLinkSecret } : undefined,
  trustProxy: config.trustProxy,
  staticDir: serveWeb ? WEB_DIST : undefined,
  logger: loggerOptions(),   // masked: no passwords, keys, tokens, one-time codes or amounts (src/log/redact.ts)
});

await app.listen({ port: config.port, host: config.host });
// Crashes are logged (masked) and, with ERROR_REPORT_URL set, reported.
// On shutdown the jobs this copy owns are handed over at once (otherwise when its database connection closes).
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => { void releaseJobs(pool).finally(() => app.close().finally(() => process.exit(0))); });
process.on('unhandledRejection', (e) => { app.log.error(e as Error); void reportError({ where: 'unhandled rejection', message: (e as Error)?.message ?? String(e), stack: (e as Error)?.stack }); });
process.on('uncaughtException', (e) => { app.log.error(e); void reportError({ where: 'crash', message: e.message, stack: e.stack }).finally(() => process.exit(1)); });
// Daily exchange rates and the automatic month-end revaluation (FX_JOBS=off turns them off; FX_RATES_URL sets the provider).
startFxJobs(pool, (m) => app.log.info(m));
// Sending queued emails every minute (EMAIL_PROVIDER chooses the provider; EMAIL_JOBS=off turns it off).
startMailer(pool, (m) => app.log.info(m));
// Recurring sales invoices and automatic payment reminders, hourly (TOOL_JOBS=off turns them off).
startToolJobs(pool, (m) => app.log.info(m));
// Billing the platform's customers for their subscriptions, every six hours (BILLING_JOBS=off turns it off).
startBillingJob(pool, (m) => app.log.info(m));
// Unpaid free trials: lock, then close, as the clock says, every hour (LIFECYCLE_JOBS=off turns it off).
startLifecycleJob(pool, (m) => app.log.info(m));
// Direct bank feeds, synced every six hours (BANK_FEED_JOBS=off turns it off).
startBankFeedJob(pool, (m) => app.log.info(m));
// Simplified e-invoices reported to ZATCA every 2 minutes, with retries and warnings (EINVOICE_JOBS=off turns it off).
startEInvoiceSender(pool, config.publicUrl ?? '', (m) => app.log.info(m));
// Sign-in attempts older than 24 hours are deleted every hour (AUTH_PURGE_JOBS=off turns it off).
startAuthPurgeJob(pool, (m) => app.log.info(m));
// Owner alert emails chosen in Settings > Notifications, hourly (OWNER_ALERT_JOBS=off turns it off).
startOwnerAlertJob(pool, (m) => app.log.info(m));
console.log(serveWeb
  ? `\n  Nusuh Books is running: open http://localhost:${config.port}\n`
  : apiOnly
    ? `\n  API running on port ${config.port}. Open the app at http://localhost:5173\n`
    : `\n  API running on http://localhost:${config.port}, but the web app is not built yet: run "npm run build" first.\n`);
