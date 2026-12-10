// The date rules for tax documents (master prompt phase 1), in one place so no screen or route has its own copy.
//   - The issue date and time of a ZATCA document (tax invoice, credit note, debit note) are set by the system when it is issued, in the company's
//     local time. Nobody can type or back-date them; a date in the future is refused.
//   - The supply date (or the supply period) is a separate field and may be earlier than the issue date. When a document is issued more than 15
//     days after the end of the supply month the person is reminded.
//   - Supplier bills and expenses carry the supplier's own date. Opening ("issued elsewhere") documents and imports keep their own dates.
// Not confirmed from an official text: whether the e-invoicing platform itself rejects an earlier issue date automatically. Treated as a legal
// requirement and flagged for the owner's accountant (master prompt, "Date rules").
export const ZATCA_TYPES = ['invoice', 'credit_note', 'debit_note'] as const;
export const isZatcaType = (t: string | null | undefined): boolean => (ZATCA_TYPES as readonly string[]).includes(String(t));
/** Days after the end of the supply month after which issuing shows a reminder. */
export const LATE_DAYS = 15;

// Historical dates are for the demo data, the tests and the import tools only: the server in production never switches them on (config.ts refuses it).
let historical = process.env.NUSUH_HISTORICAL_DATES === 'on';
export const configureDateRules = (o: { allowHistorical: boolean }) => { historical = o.allowHistorical; };
/** True only for the seed, tests and imports: a typed issue date is then kept. */
export const historicalDatesAllowed = (): boolean => historical;

/** The company's local date and time: in its own timezone when it has one (Saudi companies: Riyadh, UTC+3). */
export function localNow(country: string, at: Date = new Date(), timezone?: string | null): { date: string; time: string } {
  if (timezone) {
    try {
      const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
        .formatToParts(at).map((x) => [x.type, x.value])) as Record<string, string>;
      return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}:${p.second}` };
    } catch { /* a zone name this server cannot read: fall through to the country default, never a crash */ }
  }
  const s = new Date(at.getTime() + (country === 'SA' ? 3 : 4) * 3600_000).toISOString();
  return { date: s.slice(0, 10), time: s.slice(11, 19) };
}

/** Today's date on the company's own clock (the one the registration validated), or Riyadh's when this person cannot see the company. `at` is only for tests. */
export async function companyToday(db: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> }, companyId: string, at?: Date): Promise<string> {
  const co = (await db.query('SELECT country, timezone FROM companies WHERE id = $1', [companyId])).rows[0];
  return localNow(String(co?.country ?? 'SA'), at ?? new Date(), (co?.timezone as string | undefined) ?? 'Asia/Riyadh').date;
}
const addDays = (d: string, n: number) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const monthEnd = (d: string) => { const x = new Date(`${d.slice(0, 7)}-01T00:00:00Z`); x.setUTCMonth(x.getUTCMonth() + 1); x.setUTCDate(0); return x.toISOString().slice(0, 10); };
/** The last day of the supply month (the end of the supply period when there is one). */
export function supplyMonthEnd(supply: { supplyDate?: string | null; supplyFrom?: string | null; supplyTo?: string | null }): string | null {
  const d = supply.supplyTo || supply.supplyDate || supply.supplyFrom;
  return d ? monthEnd(d) : null;
}
/** The reminder: issuing on `issueDate` is more than 15 days after the end of the supply month. */
export function lateIssue(issueDate: string, supply: { supplyDate?: string | null; supplyFrom?: string | null; supplyTo?: string | null }): { late: boolean; supplyMonthEnd: string | null; days: number } {
  const end = supplyMonthEnd(supply);
  if (!end) return { late: false, supplyMonthEnd: null, days: 0 };
  const days = Math.round((Date.parse(`${issueDate}T00:00:00Z`) - Date.parse(`${end}T00:00:00Z`)) / 86_400_000);
  return { late: days > LATE_DAYS, supplyMonthEnd: end, days };
}
/** The due date after the issue date moves to today: the same number of days of credit. */
export function shiftDue(due: string | null, oldIssue: string, newIssue: string): string | null {
  if (!due) return null;
  const gap = Math.round((Date.parse(`${due}T00:00:00Z`) - Date.parse(`${oldIssue}T00:00:00Z`)) / 86_400_000);
  const moved = addDays(newIssue, Math.max(0, gap));
  return moved;
}
