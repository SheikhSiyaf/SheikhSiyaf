// Features that are built but not finished (direct bank feeds, online payment of invoices) are hidden from clients: not in the menu, not in
// search, not offered on a screen, and refused if someone opens the address. The code and the tables stay, so one switch brings them back:
// the host setting SHOW_UNFINISHED_FEATURES=on (tests and the owner's own try-outs). Also here: when the Migration and go-live screen
// goes away for a company (live, and e-invoicing connected where the company has it).
import type { Db } from '../db/session.js';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../api/errors.js';

let shown = process.env.SHOW_UNFINISHED_FEATURES === 'on';
export const showUnfinished = () => shown;
export function configureFeatures(o: { showUnfinished?: boolean }) { if (o.showUnfinished !== undefined) shown = o.showUnfinished; }

/** Call at the top of a route that belongs to an unfinished feature. */
export function requireFinished(): void {
  if (!shown) throw new HttpError(404, 'This is not available.', 'err.featureOff');
}

/** A company's migration is finished for good: signed off and live, and (Saudi companies) a ZATCA device is connected. */
export async function goLiveFinished(db: Db, companyId: string): Promise<boolean> {
  const r = (await db.query(
    `SELECT g.status = 'live' AS live, c.country,
            EXISTS (SELECT 1 FROM einvoice_devices d WHERE d.company_id = c.id AND d.status = 'active') AS connected
     FROM companies c LEFT JOIN go_live g ON g.company_id = c.id WHERE c.id = $1`, [companyId])).rows[0];
  return Boolean(r?.live) && (r.country !== 'SA' || Boolean(r.connected));
}

/** Pages that belong to Saudi companies only (multi-country, step M1). */
export const SAUDI_ONLY_PAGES = ['HRM/payroll', 'HRM/loans', 'HRM/end-of-service', 'HRM/saudization', 'Settings/zatca-integration', 'Settings/zatca-monitor'];
/** The Saudi-only pages an Omani company does use (payroll and end of service run on its own entered rules). */
export const OMAN_HR_PAGES = ['HRM/payroll', 'HRM/end-of-service'];
/** The ZATCA integration is the company Administrator's: the menu leaves it out for everyone else. */
export const ZATCA_ADMIN_PAGES = ['Settings/zatca-integration', 'Settings/zatca-monitor'];

/** Pages ("Module/page") the menu, search and "More" links leave out for this company. */
export async function hiddenPages(db: Db, companyId: string): Promise<string[]> {
  const out: string[] = [];
  if (!shown) out.push('Sales/online-payments');
  if (await goLiveFinished(db, companyId)) out.push('Ledger/go-live');
  // Saudi-only pages: payroll with GOSI and end of service, Saudization and ZATCA e-invoicing. A company in another country does not see them.
  // The Saudi VAT return and its simple VAT page give way to the plain tax summary (M2); a Saudi company does not see the tax summary.
  const country = (await db.query(`SELECT country FROM companies WHERE id = $1`, [companyId])).rows[0]?.country;
  // An Omani company runs payroll, end of service, vacations and air tickets on the rules its Administrator enters; loans, Saudization and ZATCA stay Saudi-only.
  if (country !== 'SA') out.push(...SAUDI_ONLY_PAGES.filter((p) => country !== 'OM' || !OMAN_HR_PAGES.includes(p)), 'Reports/vat-return', 'Reports/vat-summary');
  else out.push('Reports/tax-summary');
  // Manpower reports sit under Reports, only for a company that has the Manpower module on.
  if (!(await db.query(`SELECT 1 FROM companies WHERE id = $1 AND 'Manpower' = ANY (modules)`, [companyId])).rows[0]) out.push('Reports/manpower-reports');
  return out;
}

/** Addresses that belong to the unfinished features. One gate for all of them, so a new route cannot be forgotten by accident. */
const UNFINISHED_ROUTES = [
  /^\/api\/bank-accounts\/[^/]+\/feed(\/|$)/,                // direct bank feeds
  /^\/api\/companies\/[^/]+\/online-payments$/,               // online payment settings and list
  /^\/api\/public\/documents\/[^/]+\/pay$/,                  // "Pay online" on an invoice link
  /^\/api\/public\/payments\//,                             // the provider's return, webhook and the sandbox checkout
];
export function registerFeatureGate(app: FastifyInstance) {
  app.addHook('onRequest', async (req) => {
    if (!shown && UNFINISHED_ROUTES.some((r) => r.test(req.url.split('?')[0]!))) requireFinished();
  });
}
