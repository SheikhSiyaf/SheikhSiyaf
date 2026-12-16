// The server's ZATCA sender: reports simplified e-invoices automatically (ZATCA allows 24 hours from issue), retries
// while ZATCA cannot be reached, and warns the customer's Administrators and the company's sales people at 12, 20 and
// 24 hours, on a rejection and when ZATCA refuses the device's login. Warnings carry counts and invoice numbers only.
//   * One sender per device (a lease in the database), so two servers never send the same invoice.
//   * Each device sends in invoice-counter order; one that cannot be reached holds back the ones after it, a rejected
//     one does not.
//   * Each answer is saved in its own transaction, so a crash loses nothing: what was not answered is sent again.
import { runExclusive } from '../jobs/runJob.js';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { withSystem } from '../db/session.js';
import { bilingual } from '../email/templates.js';
import { queue } from './emailService.js';
import { submit } from './einvoiceService.js';

export const JOB = 'einvoice_sender';
const LEASE_SECONDS = 300;

export interface SenderResult { reported: number; rejected: number; waiting: number; skippedDevices: number; warnings: number }

/** One run. `all` sends everything waiting, ignoring the retry times (used when the server starts). */
export async function runEInvoiceSender(pool: pg.Pool, o: { now?: Date; all?: boolean; base?: string; companyIds?: string[] } = {}): Promise<SenderResult> {
  const now = o.now ?? new Date();
  const out: SenderResult = { reported: 0, rejected: 0, waiting: 0, skippedDevices: 0, warnings: 0 };
  await pool.query('SELECT job_started($1)', [JOB]);
  let problem: string | null = null;
  try {
    const only = (id: string) => !o.companyIds || o.companyIds.includes(id);   // tests limit a run to their own companies
    const devices = ((await pool.query('SELECT device_id, company_id, run_as FROM einvoices_to_send($1, $2)', [now, !!o.all])).rows as { device_id: string; company_id: string; run_as: string }[])
      .filter((d) => only(d.company_id));
    for (const d of devices) {
      const lease = randomUUID();
      if (!(await pool.query('SELECT einvoice_lease($1, $2, $3) AS ok', [d.device_id, lease, LEASE_SECONDS])).rows[0].ok) { out.skippedDevices++; continue; }
      try { await sendDevice(pool, d.device_id, d.company_id, now, !!o.all, out); }
      catch (e) { problem = `device ${d.device_id}: ${(e as Error).message}`; }
      finally { await pool.query('SELECT einvoice_release($1, $2)', [d.device_id, lease]); }
    }
    out.warnings = await sendWarnings(pool, now, o.base, only);
    out.warnings += await sendCertWarnings(pool, now, o.base, only);
  } catch (e) { problem = (e as Error).message; }
  await pool.query('SELECT job_finished($1, $2)', [JOB, problem]);
  if (problem) throw new Error(problem);
  return out;
}

/** A device's waiting e-invoices (standard and simplified), in counter order, sent as the automatic sender. */
async function sendDevice(pool: pg.Pool, deviceId: string, companyId: string, now: Date, all: boolean, out: SenderResult) {
  const waiting = await withSystem(pool, companyId, 'einvoice', async (db) => (await db.query(
    `SELECT id, next_attempt_at FROM einvoices WHERE device_id = $1 AND status = 'pending' ORDER BY icv`, [deviceId])).rows) as { id: string; next_attempt_at: Date | null }[];
  for (const [i, e] of waiting.entries()) {
    if (!all && e.next_attempt_at && e.next_attempt_at > now) { out.waiting += waiting.length - i; return; }   // keep the order: wait for this one
    const r = await withSystem(pool, companyId, 'einvoice', (db) => submit(db, e.id));
    if (r.status === 'reported' || r.status === 'cleared') out.reported++;
    else if (r.status === 'rejected') out.rejected++;                           // its own warning; the next ones go on
    else if (r.status === 'pending') { out.waiting += waiting.length - i; return; }   // ZATCA not reached: try again later, in order
  }
}

// ------------------------------------------------------------------ warnings
type Stage = 'h12' | 'h20' | 'h24' | 'c1' | 'c4' | 'c24' | 'rejected' | 'login';
interface Due { einvoice_id: string; company_id: string; company: string; number: string; created_at: Date; status: string; http_status: number | null; warned: Stage[]; kind?: string }

/** The warning an e-invoice needs now (the highest time stage it reached), if it has not had it. */
export function stageFor(e: Pick<Due, 'created_at' | 'status' | 'http_status' | 'warned' | 'kind'>, now: Date): { stage: Stage; mark: Stage[] } | null {
  if (e.status === 'rejected') return e.warned.includes('rejected') ? null : { stage: 'rejected', mark: ['rejected'] };
  const hours = (now.getTime() - new Date(e.created_at).getTime()) / 3_600_000;
  // Simplified: ZATCA allows 24 hours to report. Standard: not cleared yet, so the buyer has an uncleared invoice.
  const reached: Stage[] = e.kind === 'standard'
    ? (hours >= 24 ? ['c1', 'c4', 'c24'] : hours >= 4 ? ['c1', 'c4'] : hours >= 1 ? ['c1'] : [])
    : (hours >= 24 ? ['h12', 'h20', 'h24'] : hours >= 20 ? ['h12', 'h20'] : hours >= 12 ? ['h12'] : []);
  const top = reached[reached.length - 1];
  if (top && !e.warned.includes(top)) return { stage: top, mark: reached };
  if ((e.http_status === 401 || e.http_status === 403) && !e.warned.includes('login')) return { stage: 'login', mark: ['login'] };
  return null;
}

const list = (xs: string[]) => xs.join(', ');
function warningMail(stage: Stage, company: string, numbers: string[], oldestHours: number, link: string) {
  const n = numbers.length;
  const left = Math.max(0, 24 - oldestHours);
  const where = link ? [`See Sales > E-invoicing: ${link}`] : ['See Sales > E-invoicing in Nusuh Books.'];
  const whereAr = link ? [`راجع المبيعات > الفوترة الإلكترونية: ${link}`] : ['راجع المبيعات > الفوترة الإلكترونية في نُصح.'];
  switch (stage) {
    case 'h12': return bilingual(`ZATCA: ${n} simplified invoice(s) not yet reported · ${n} فاتورة مبسطة لم تُبلَّغ بعد`,
      [`${company}: ${n} simplified invoice(s) are not yet reported to ZATCA: ${list(numbers)}.`, `The oldest was issued ${oldestHours} hours ago. ZATCA allows 24 hours from issue. Nusuh Books keeps trying.`, ...where],
      [`${company}: لم تُبلَّغ الهيئة بعد عن ${n} فاتورة مبسطة: ${list(numbers)}.`, `أقدمها صدرت قبل ${oldestHours} ساعة. تسمح الهيئة بـ 24 ساعة من الإصدار. يواصل نُصح المحاولة.`, ...whereAr], 'Nusuh Books');
    case 'h20': return bilingual(`Urgent: ${left} hours left to report ${n} invoice(s) to ZATCA · عاجل: بقيت ${left} ساعات للإبلاغ`,
      [`${company}: ${n} simplified invoice(s) are still not reported to ZATCA: ${list(numbers)}.`, `About ${left} hours are left of the 24 hours ZATCA allows.`, ...where],
      [`${company}: ما زالت ${n} فاتورة مبسطة دون إبلاغ الهيئة: ${list(numbers)}.`, `بقيت قرابة ${left} ساعات من مهلة الـ 24 ساعة.`, ...whereAr], 'Nusuh Books');
    case 'h24': return bilingual(`Overdue: ${n} invoice(s) not reported to ZATCA within 24 hours · متأخرة: ${n} فاتورة لم تُبلَّغ خلال 24 ساعة`,
      [`${company}: ${n} simplified invoice(s) were not reported to ZATCA within 24 hours: ${list(numbers)}.`, 'ZATCA asks you to notify them through the form on its website. Nusuh Books keeps trying to send them.', ...where],
      [`${company}: لم تُبلَّغ الهيئة خلال 24 ساعة عن ${n} فاتورة مبسطة: ${list(numbers)}.`, 'تطلب الهيئة إشعارها عبر النموذج المخصص في موقعها. يواصل نُصح محاولة الإرسال.', ...whereAr], 'Nusuh Books');
    case 'c1': case 'c4': case 'c24': return bilingual(`ZATCA: ${n} business invoice(s) not cleared yet · ${n} فاتورة ضريبية لم تُعتمد بعد`,
      [`${company}: ZATCA has not cleared ${n} tax invoice(s) to business customers yet: ${list(numbers)}.`,
        `The oldest was issued ${oldestHours} hour(s) ago. Nusuh Books keeps trying. Until ZATCA clears it, an invoice is marked "Not cleared by ZATCA yet"; send the cleared invoice to the customer when it is cleared.`,
        ...(stage === 'c24' ? ['If the problem is your own internet connection, ZATCA asks you to tell them through the form on its website.'] : []), ...where],
      [`${company}: لم تعتمد الهيئة بعد ${n} فاتورة ضريبية لعملاء من الشركات: ${list(numbers)}.`,
        `أقدمها صدرت قبل ${oldestHours} ساعة. يواصل نُصح المحاولة. حتى تعتمدها الهيئة تظهر الفاتورة بعبارة "لم تعتمدها الهيئة بعد"؛ أرسل الفاتورة المعتمدة إلى العميل عند اعتمادها.`,
        ...(stage === 'c24' ? ['إذا كانت المشكلة في اتصالك بالإنترنت فالهيئة تطلب إشعارها عبر النموذج المخصص في موقعها.'] : []), ...whereAr], 'Nusuh Books');
    case 'rejected': return bilingual(`ZATCA rejected ${n} invoice(s) · رفضت الهيئة ${n} فاتورة`,
      [`${company}: ZATCA rejected ${n} invoice(s): ${list(numbers)}.`, 'Correct the problem and prepare the e-invoice again.', ...where],
      [`${company}: رفضت الهيئة ${n} فاتورة: ${list(numbers)}.`, 'صحّح المشكلة ثم أعد إعداد الفاتورة الإلكترونية.', ...whereAr], 'Nusuh Books');
    case 'login': return bilingual(`ZATCA refused the e-invoicing device's login · رفضت الهيئة دخول جهاز الفوترة`,
      [`${company}: ZATCA refused the login of the e-invoicing device, so ${n} invoice(s) are waiting: ${list(numbers)}.`, 'Connect the device again in Sales > E-invoicing. Nusuh Books keeps trying.', ...where],
      [`${company}: رفضت الهيئة دخول جهاز الفوترة، لذلك تنتظر ${n} فاتورة: ${list(numbers)}.`, 'اربط الجهاز من جديد من المبيعات > الفوترة الإلكترونية. يواصل نُصح المحاولة.', ...whereAr], 'Nusuh Books');
  }
}

/** One email per company and warning stage, to its Administrators and sales people. Returns the emails queued. */
async function sendWarnings(pool: pg.Pool, now: Date, base: string | undefined, only: (companyId: string) => boolean): Promise<number> {
  const due = ((await pool.query('SELECT * FROM einvoice_warnings_due($1)', [now])).rows as Due[]).filter((e) => only(e.company_id));
  const groups = new Map<string, { company_id: string; company: string; stage: Stage; items: Due[]; mark: Map<string, Stage[]> }>();
  for (const e of due) {
    const s = stageFor(e, now);
    if (!s) continue;
    const g = groups.get(`${e.company_id}:${s.stage}`) ?? { company_id: e.company_id, company: e.company, stage: s.stage, items: [] as Due[], mark: new Map<string, Stage[]>() };
    g.items.push(e); g.mark.set(e.einvoice_id, s.mark);
    groups.set(`${e.company_id}:${s.stage}`, g);
  }
  let sent = 0;
  for (const g of groups.values()) {
    const numbers = g.items.map((e) => e.number);
    const oldest = Math.floor(Math.max(...g.items.map((e) => (now.getTime() - new Date(e.created_at).getTime()) / 3_600_000)));
    const mail = warningMail(g.stage, g.company, numbers, oldest, base ? `${base.replace(/\/+$/, '')}/c/${g.company_id}/Settings/zatca-integration` : '');
    const people = (await pool.query('SELECT name, email FROM einvoice_notify_recipients($1, $2)', [g.company_id, 'unsent'])).rows as { name: string; email: string }[];
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const p of people) {
        try { await queue(client, { companyId: g.company_id, kind: 'notice', to: p.email, toName: p.name, mail }); sent++; } catch { /* no valid address: skip */ }
      }
      for (const [id, stages] of g.mark) await client.query('SELECT einvoice_warned($1, $2)', [[id], stages]);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  }
  return sent;
}

/** One email per certificate, 30 days before it ends (or once it has ended), to the company's Administrators and sales
 *  people (db/migrations/0054). Returns the emails queued. */
export async function sendCertWarnings(pool: pg.Pool, now: Date, base?: string, only: (companyId: string) => boolean = () => true): Promise<number> {
  const due = ((await pool.query('SELECT * FROM einvoice_cert_warnings_due($1)', [now])).rows as { device_id: string; company_id: string; company: string; device: string; cert_valid_to: Date }[]).filter((d) => only(d.company_id));
  let sent = 0;
  for (const d of due) {
    const date = new Date(d.cert_valid_to).toISOString().slice(0, 10);
    const days = Math.ceil((new Date(d.cert_valid_to).getTime() - now.getTime()) / 86_400_000);
    const link = base ? `${base.replace(/\/+$/, '')}/c/${d.company_id}/Settings/zatca-integration` : '';
    const mail = bilingual(`Renew the ZATCA certificate before ${date} · جدّد شهادة الهيئة قبل ${date}`,
      [days > 0 ? `${d.company}: the ZATCA certificate of the e-invoicing device "${d.device}" ends on ${date} (${days} days).` : `${d.company}: the ZATCA certificate of the e-invoicing device "${d.device}" ended on ${date}. Invoices cannot be sent to ZATCA until it is renewed.`,
        'Renew it in Sales > E-invoicing with a one-time password from the Fatoora portal. Invoice numbering carries on as before.', ...(link ? [link] : [])],
      [days > 0 ? `${d.company}: تنتهي شهادة الهيئة لجهاز الفوترة "${d.device}" في ${date} (بعد ${days} يوماً).` : `${d.company}: انتهت شهادة الهيئة لجهاز الفوترة "${d.device}" في ${date}. لا يمكن إرسال الفواتير إلى الهيئة حتى تُجدَّد.`,
        'جدّدها من المبيعات > الفوترة الإلكترونية برمز لمرة واحدة من بوابة فاتورة. يستمر تسلسل الفواتير كما هو.', ...(link ? [link] : [])], 'Nusuh Books');
    const people = (await pool.query('SELECT name, email FROM einvoice_notify_recipients($1, $2)', [d.company_id, 'cert'])).rows as { name: string; email: string }[];
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const p of people) { try { await queue(client, { companyId: d.company_id, kind: 'notice', to: p.email, toName: p.name, mail }); sent++; } catch { /* no valid address: skip */ } }
      await client.query('SELECT einvoice_cert_warned($1)', [d.device_id]);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  }
  return sent;
}

/** Every 2 minutes; at start everything waiting is sent (EINVOICE_JOBS=off turns it off). */
export function startEInvoiceSender(pool: pg.Pool, base: string, log: (m: string) => void = console.log) {
  if (process.env.EINVOICE_JOBS === 'off') return () => undefined;
  let busy = false;
  const go = async (all: boolean) => {
    if (busy) return;
    busy = true;
    try {
      const x = await runExclusive(pool, JOB, () => runEInvoiceSender(pool, { all, base }), { record: false });   // it records its own runs
      if (!x.ran) return;
      const r = x.result;
      if (r.reported || r.rejected || r.warnings) log(`ZATCA sender: ${r.reported} reported, ${r.rejected} rejected, ${r.waiting} waiting, ${r.warnings} warnings`);
    } catch (e) { log(`ZATCA sender failed: ${(e as Error).message}`); }
    finally { busy = false; }
  };
  const first = setTimeout(() => void go(true), 15_000);
  const every = setInterval(() => void go(false), 2 * 60 * 1000);
  first.unref(); every.unref();
  return () => { clearTimeout(first); clearInterval(every); };
}
