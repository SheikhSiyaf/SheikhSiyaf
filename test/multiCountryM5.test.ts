// Multi-country, step M5 (the rest): a company outside Saudi Arabia sees nothing that belongs to Saudi Arabia in its checklist, and its own clock
// (not Riyadh's) decides "today" for the checklist, the month close and the dashboard. The dirham and the Omani rial are offered as foreign currencies.
// Saudi companies must not change at all.
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { owner, seed, as, type Fixture } from './helpers.js';
import { BUILT_IN, buildChecklist, type Facts, type Inputs } from '../src/books/checklistRules.js';
import { CURRENCIES, isCurrency } from '../src/books/fx.js';
import * as C from '../src/books/checklistService.js';
import * as M from '../src/books/monthCloseService.js';
import * as D from '../src/books/dashboardService.js';

let f: Fixture;
beforeAll(async () => { f = await seed(); });
afterEach(async () => { await owner.query(`UPDATE companies SET timezone = 'Asia/Riyadh' WHERE id = $1`, [f.a.id]); });
const setZone = (zone: string) => owner.query(`UPDATE companies SET timezone = $2 WHERE id = $1`, [f.a.id, zone]);

const facts: Facts = {
  country: 'SA', vatStatus: 'registered', cr: '1010123456', vat: '300000000000003', modules: [], addressDone: true, logo: false, bankAccounts: false,
  customers: false, suppliers: false, items: false, entries: false, invoice: false, einvoicing: false, approvalRules: false, members: 1, twofa: false,
  openBankLines: false, openBankLinesToMonthEnd: false, draftsToMonthEnd: false, signedOff: false,
};
const inputs = (over: Partial<Facts> = {}): Inputs => ({ facts: { ...facts, ...over }, role: null, isAdmin: true, today: '2026-11-25', userId: 'u1', overrides: [], ticks: [], hiddenByMe: [] });
const keys = (over: Partial<Facts> = {}) => buildChecklist(inputs(over)).map((x) => x.key);

describe('the checklist for a company outside Saudi Arabia', () => {
  it('does not ask a VAT-registered Saudi company any less: it still has the e-invoicing item', () => {
    expect(keys({ country: 'SA' })).toContain('einvoicing');
  });
  it('has no e-invoicing item, because ZATCA e-invoicing is a Saudi page the company cannot open', () => {
    for (const country of ['AE', 'OM', 'IN', 'GB']) expect(keys({ country }), country).not.toContain('einvoicing');
  });
  it('keeps every other item (company, registration, the first invoice, the month-end VAT item) for them', () => {
    const k = keys({ country: 'AE' });
    for (const x of ['company', 'registration', 'invoice', 'me_vat', 'me_signoff']) expect(k, x).toContain(x);
    expect(BUILT_IN.filter((b) => b.key === 'einvoicing')).toHaveLength(1);
  });
});

describe("the company's own clock decides today", () => {
  // 20:30 UTC on 31 March is 23:30 in Riyadh (still 31 March) and 09:30 on 1 April in Auckland (summer time, UTC+13).
  const AT = new Date('2026-03-31T20:30:00Z');
  it('a Saudi company keeps Riyadh time', async () => {
    const c = await as(f.admin, (db) => C.checklistFor(db, f.a.id, AT));
    expect(c.today).toBe('2026-03-31');
    expect(c.month).toBe('2026-02');
  });
  it('a company in another timezone gets its own date and so its own finished month', async () => {
    await setZone('Pacific/Auckland');
    const c = await as(f.admin, (db) => C.checklistFor(db, f.a.id, AT));
    expect(c.today).toBe('2026-04-01');
    expect(c.month).toBe('2026-03');
  });
  it('the dashboard uses the same date', async () => {
    const q = { period: { kind: 'this_month' }, widgets: [{ id: 'x', type: 'cash' }] };
    expect((await as(f.partner, (db) => D.widgetData(db, f.a.id, q, AT))).today).toBe('2026-03-31');
    await setZone('Pacific/Auckland');
    expect((await as(f.partner, (db) => D.widgetData(db, f.a.id, q, AT))).today).toBe('2026-04-01');
  });
  it('a month has ended by the company clock, not by Riyadh', async () => {
    const MARCH = '2026-03-31';
    expect((await as(f.staff, (db) => M.overview(db, f.a.id, MARCH, AT))).ended).toBe(false);    // 23:30 on 31 March in Riyadh: the month is still running
    await setZone('Pacific/Auckland');
    expect((await as(f.staff, (db) => M.overview(db, f.a.id, MARCH, AT))).ended).toBe(true);     // already 1 April there
  });
});

describe("a zone name the registration accepts but the database does not list", () => {
  // Node's zone list has old names (Asia/Calcutta) that some Postgres builds do not know. The clock is worked out in JavaScript, with the same list the registration checks, so they never disagree.
  const AT = new Date('2026-03-31T20:30:00Z');       // 02:00 on 1 April in Kolkata (UTC+5:30)
  it('a company on Asia/Calcutta gets its own date from the checklist, the month close and the dashboard', async () => {
    await setZone('Asia/Calcutta');
    expect((await as(f.admin, (db) => C.checklistFor(db, f.a.id, AT))).today).toBe('2026-04-01');
    expect((await as(f.staff, (db) => M.overview(db, f.a.id, '2026-03-31', AT))).ended).toBe(true);
    const q = { period: { kind: 'this_month' }, widgets: [{ id: 'x', type: 'cash' }] };
    expect((await as(f.partner, (db) => D.widgetData(db, f.a.id, q, AT))).today).toBe('2026-04-01');
  });
  it('a stored zone name this server cannot read falls back to the country clock instead of failing', async () => {
    await setZone('Mars/Olympus');
    expect((await as(f.admin, (db) => C.checklistFor(db, f.a.id, AT))).today).toBe('2026-03-31');   // Riyadh, the Saudi default
    expect((await as(f.staff, (db) => M.overview(db, f.a.id, '2026-03-31', AT))).ended).toBe(false);
  });
});

describe('the dirham and the Omani rial', () => {
  it('are foreign currencies a company can use, with their Arabic names', () => {
    for (const code of ['AED', 'OMR']) {
      expect(isCurrency(code), code).toBe(true);
      const c = CURRENCIES.find((x) => x.code === code);
      expect(c?.en).toBeTruthy();
      expect(c?.ar).toMatch(/[؀-ۿ]/);
    }
  });
  it('are in the list once, and the list has no duplicates', () => {
    const codes = CURRENCIES.map((c) => c.code);
    expect(new Set(codes).size).toBe(codes.length);
  });
});
