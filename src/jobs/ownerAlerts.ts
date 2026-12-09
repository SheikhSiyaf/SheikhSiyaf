// Owner alert emails (Settings > Notifications, db/migrations/0135): once an hour, for each platform owner, the alerts that are
// true now and that this owner switched on are sent as one email, at most once a day per alert. Security alerts and bank
// details changes are not here: those always go to every owner by their own path.
import type pg from 'pg';
import { withUser } from '../db/session.js';
import { runExclusive } from './runJob.js';
import * as OD from '../books/ownerDashboard.js';
import { bilingual } from '../email/templates.js';

export type AlertKey = 'payment_waiting' | 'support_waiting' | 'trial_ending' | 'zatca_error' | 'health_bad';

/** The alerts that are true right now, with the line each one adds to the email (English, Arabic). */
export function alertsNow(o: OD.Overview, h: OD.HealthFacts, checks: OD.Check[]): { key: AlertKey; en: string; ar: string }[] {
  const out: { key: AlertKey; en: string; ar: string }[] = [];
  if (o.trials.ordersWaiting > 0) out.push({ key: 'payment_waiting', en: `Bank transfer payments waiting for review: ${o.trials.ordersWaiting}.`, ar: `مدفوعات بالتحويل البنكي بانتظار المراجعة: ${o.trials.ordersWaiting}.` });
  if (o.support.unread > 0) out.push({ key: 'support_waiting', en: `Support requests waiting for a reply: ${o.support.unread}.`, ar: `طلبات دعم بانتظار الرد: ${o.support.unread}.` });
  if (o.trials.endingIn7 > 0) out.push({ key: 'trial_ending', en: `Trials ending within 7 days: ${o.trials.endingIn7}.`, ar: `تجارب تنتهي خلال 7 أيام: ${o.trials.endingIn7}.` });
  if (h.einvoicing.rejected > 0) out.push({ key: 'zatca_error', en: `E-invoices rejected by ZATCA: ${h.einvoicing.rejected}.`, ar: `فواتير إلكترونية رفضتها هيئة الزكاة والضريبة والجمارك: ${h.einvoicing.rejected}.` });
  const bad = checks.filter((c) => c.level === 'bad').length;
  if (bad > 0) out.push({ key: 'health_bad', en: `System health checks that need attention: ${bad}.`, ar: `فحوصات سلامة النظام التي تحتاج إلى متابعة: ${bad}.` });
  return out;
}

/** One pass: every active owner gets at most one email. Returns the number of emails queued. */
export async function sendOwnerAlerts(pool: pg.Pool): Promise<number> {
  const ids = (await pool.query('SELECT id FROM owner_alert_targets()')).rows.map((r) => r.id as string);
  let sent = 0;
  for (const id of ids) {
    // one owner's problem (for example an owner whose session cannot start) must not stop the others getting their emails
    sent += await withUser(pool, id, async (db) => {
      const o = await OD.overview(db);
      const h = await OD.healthFacts(db);
      const jobs = OD.jobStates(h.jobs);
      const due = alertsNow(o, h, OD.checksFrom(h, { jobs, flags: OD.runtimeFlags() }));
      if (!due.length) return 0;
      const keys: string[] = (await db.query('SELECT owner_alert_claim($1::text[]) AS k', [due.map((d) => d.key)])).rows[0].k;
      const lines = due.filter((d) => keys.includes(d.key));
      if (!lines.length) return 0;
      const mail = bilingual('Nusuh Books: needs your attention · يحتاج إلى متابعتك',
        ['Hello,', ...lines.map((l) => l.en), 'Open the Owner console to see the details. You can choose which of these emails you get in Settings > Notifications.'],
        ['مرحباً،', ...lines.map((l) => l.ar), 'افتح لوحة المالك لعرض التفاصيل. يمكنك اختيار الرسائل التي تصلك من الإعدادات ثم الإشعارات.'], 'Nusuh Books');
      return Number((await db.query('SELECT owner_queue_alert($1, $2, $3) AS n', [mail.subject, mail.text, mail.html])).rows[0].n) > 0 ? 1 : 0;
    }).catch(() => 0);
  }
  return sent;
}

/** Runs every hour with the server's other jobs (OWNER_ALERT_JOBS=off turns it off). */
export function startOwnerAlertJob(pool: pg.Pool, log: (m: string) => void = console.log) {
  if (process.env.OWNER_ALERT_JOBS === 'off') return () => undefined;
  const go = () => void runExclusive(pool, 'owner_alerts', () => sendOwnerAlerts(pool)).then((x) => { if (x.ran && x.result) log(`Owner alert emails queued: ${x.result}`); }).catch((e) => log(`Owner alerts failed: ${(e as Error).message}`));
  const first = setTimeout(go, 90_000);
  const every = setInterval(go, 60 * 60 * 1000);
  first.unref(); every.unref();
  return () => { clearTimeout(first); clearInterval(every); };
}
