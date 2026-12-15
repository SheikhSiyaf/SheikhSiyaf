// Multi-country, step M1: a company can be set up in any country with its own currency, timezone and VAT rate. Saudi-only things (ZATCA, the Saudi
// VAT return, Zakat, GOSI, Saudi payroll) stay for Saudi companies and are off for the rest. Saudi companies must not change at all.
import { describe, it, expect, beforeAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { owner, seed, as, type Fixture } from './helpers.js';
import { companyValues, companyCurrency } from '../src/api/admin.js';
import { COUNTRY_CODES, isCountry, isCurrency, isTimezone } from '../src/books/countries.js';
import { deadlinesBetween, defaultSettings, type ComplianceCompany } from '../src/books/compliance.js';
import { localNow } from '../src/books/dateRules.js';
import { hiddenPages } from '../src/books/hiddenFeatures.js';
import { prepareRun } from '../src/books/hrmService.js';
import { saveSettings } from '../src/books/einvoiceService.js';

let f: Fixture;
beforeAll(async () => { f = await seed(); });
const reg = () => `T${randomUUID().replace(/-/g, '').slice(0, 10)}`;
const base = { name: 'Gulf Trading', legalForm: 'LLC', address: 'Street 1', city: 'Dubai', crNumber: '', industry: 'trading', vatStatus: 'registered', vatNumber: '100200300400003', vatRate: '5', timezone: 'Asia/Dubai', currency: 'AED' };
const fail = async (p: unknown, code: string) => { await expect(Promise.resolve().then(() => p)).rejects.toMatchObject({ key: code }); };
const failSync = (fn: () => unknown, code: string) => { try { fn(); } catch (e) { expect((e as { key?: string }).key).toBe(code); return; } throw new Error(`expected ${code}`); };

describe('the country, currency and timezone lists', () => {
  it('knows the countries by their two-letter code, with no duplicates', () => {
    expect(COUNTRY_CODES.length).toBeGreaterThan(240);
    expect(new Set(COUNTRY_CODES).size).toBe(COUNTRY_CODES.length);
    for (const c of ['SA', 'AE', 'OM', 'BH', 'KW', 'QA', 'EG', 'IN', 'GB', 'US', 'JP']) expect(isCountry(c), c).toBe(true);
    for (const c of ['sa', 'SAU', 'XX', '1A', '', 'S', null, undefined, 5]) expect(isCountry(c), String(c)).toBe(false);
  });
  it('knows currencies and timezones', () => {
    for (const c of ['SAR', 'AED', 'USD', 'JPY', 'KWD', 'OMR']) expect(isCurrency(c), c).toBe(true);
    for (const c of ['sar', 'ABC', 'US', '', null]) expect(isCurrency(c), String(c)).toBe(false);
    for (const z of ['Asia/Riyadh', 'Asia/Dubai', 'UTC', 'Europe/London']) expect(isTimezone(z), z).toBe(true);
    for (const z of ['Mars/Base', '', 'riyadh', null]) expect(isTimezone(z), String(z)).toBe(false);
  });
});

describe('what a company in each country is made of', () => {
  it('a Saudi company is exactly as before: riyal, 15% VAT, Riyadh time, whatever else is typed', () => {
    const v = companyValues({ ...base, crNumber: '1010101010', vatNumber: '300000000000003', vatRate: '5', timezone: 'Asia/Dubai', currency: 'USD' }, 'SA');
    expect(v.vat_rate).toBe('15.00');
    expect(v.timezone).toBe('Asia/Riyadh');
    expect(companyCurrency({ currency: 'USD' }, 'SA')).toBe('SAR');
  });
  it('a company in another country uses the currency, rate and timezone it was given', () => {
    const v = companyValues({ ...base, crNumber: 'DED-123' }, 'AE');
    expect(v.vat_rate).toBe('5.00');
    expect(v.timezone).toBe('Asia/Dubai');
    expect(v.cr_number).toBe('DED-123');                                            // free text outside Saudi Arabia
    expect(companyCurrency(base, 'AE')).toBe('AED');
    expect(companyValues({ ...base, crNumber: 'X1', vatRate: '12.5' }, 'IN').vat_rate).toBe('12.50');
  });
  it('an unregistered company has no VAT rate', () => {
    expect(companyValues({ ...base, crNumber: 'X1', vatStatus: 'unregistered', vatNumber: '', vatRate: '' }, 'AE').vat_rate).toBe('0');
  });
  it('refuses a country, currency, rate or timezone that is not valid', () => {
    failSync(() => companyValues({ ...base, crNumber: 'X1' }, 'XX'), 'err.country');
    failSync(() => companyValues({ ...base, crNumber: 'X1' }, ''), 'err.country');
    failSync(() => companyCurrency({ currency: '' }, 'AE'), 'err.chooseCurrency');
    failSync(() => companyCurrency({ currency: 'DIRHAM' }, 'AE'), 'err.chooseCurrency');
    failSync(() => companyCurrency({ currency: 'aed' }, 'AE'), 'err.chooseCurrency');
    for (const r of ['', '-1', '100.01', 'abc', '5.123', '1e2']) failSync(() => companyValues({ ...base, crNumber: 'X1', vatRate: r }, 'AE'), 'err.taxRate');
    failSync(() => companyValues({ ...base, crNumber: 'X1', timezone: '' }, 'AE'), 'err.timezone');
    failSync(() => companyValues({ ...base, crNumber: 'X1', timezone: 'Mars/Base' }, 'AE'), 'err.timezone');
  });
});

describe('the database', () => {
  // A company must have its first client user in the same step, so every insert here is one step with that user.
  const row = async (country: string, currency: string, extra: Record<string, unknown> = {}) => {
    const v = { name: `Co ${reg()}`, cr: reg(), vat: null as string | null, ...extra };
    const c = await owner.connect();
    try {
      await c.query('BEGIN');
      const r = await c.query(
        `INSERT INTO companies (firm_id, name, country, currency, cr_number, legal_form, vat_status, vat_number, vat_rate, address, city, fy_end_month, fy_end_day)
         VALUES ($8, $1, $2, $3, $4, 'LLC', $5, $6, $7, 'Street 1', 'City', 12, 31) RETURNING id, timezone`,
        [v.name, country, currency, (extra.cr as string) ?? v.cr, v.vat ? 'registered' : 'unregistered', v.vat, v.vat ? '5' : '0', f.firmId]);
      const u = (await c.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', 'Client user', $2, 'x') RETURNING id`, [f.firmId, `u-${randomUUID()}@example.com`])).rows[0].id;
      await c.query(`INSERT INTO memberships (user_id, company_id, role) VALUES ($1, $2, 'client_accountant')`, [u, r.rows[0].id]);
      await c.query('COMMIT');
      return r;
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  };
  it('lets a company be in any country, with its own currency; its timezone starts as Riyadh time', async () => {
    const r = await row('AE', 'AED');
    expect(r.rows[0].timezone).toBe('Asia/Riyadh');
    await row('IN', 'INR'); await row('OM', 'OMR'); await row('US', 'USD');
  });
  it('still holds a Saudi company to the riyal and to the Saudi registration and VAT formats', async () => {
    await expect(row('SA', 'USD')).rejects.toThrow();
    await expect(row('SA', 'SAR', { cr: '12345' })).rejects.toThrow();
    await expect(row('SA', 'SAR', { vat: '123' })).rejects.toThrow();
    await row('SA', 'SAR', { cr: '1010' + String(Math.floor(Math.random() * 1e6)).padStart(6, '0'), vat: '300000000000003' });
  });
  it('refuses codes that are not two capital letters and three capital letters', async () => {
    await expect(row('sa', 'SAR')).rejects.toThrow();
    await expect(row('SAU', 'SAR')).rejects.toThrow();
    await expect(row('AE', 'aed')).rejects.toThrow();
    await expect(row('AE', 'DIRHAM')).rejects.toThrow();
  });
  it('still refuses an e-invoice that is not ZATCA, and a self sign-up outside Saudi Arabia', async () => {
    await expect(owner.query(`INSERT INTO einvoices (company_id, scheme) VALUES (gen_random_uuid(), 'other')`)).rejects.toThrow();
    await expect(owner.query(`INSERT INTO signup_requests (email_key, email, country) VALUES ('k', 'x@example.com', 'AE')`)).rejects.toThrow();
  });
});

/** Makes a company the way "Add client" does: the values and the currency come from the same functions, then one row and its first client user. */
async function makeCompany(country: string, input: Record<string, unknown>): Promise<string> {
  const v = companyValues(input, country) as Record<string, unknown>;
  const currency = companyCurrency(input, country);
  const c = await owner.connect();
  try {
    await c.query('BEGIN');
    const cols = Object.keys(v);
    const id = (await c.query(`INSERT INTO companies (firm_id, country, currency, ${cols.join(', ')}) VALUES ($1, $2, $3, ${cols.map((_, i) => `$${i + 4}`).join(', ')}) RETURNING id`,
      [f.firmId, country, currency, ...Object.values(v)])).rows[0].id as string;
    const u = (await c.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', 'Client user', $2, 'x') RETURNING id`, [f.firmId, `u-${randomUUID()}@example.com`])).rows[0].id;
    await c.query(`INSERT INTO memberships (user_id, company_id, role) VALUES ($1, $2, 'client_accountant')`, [u, id]);
    await c.query('COMMIT');
    return id;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}

describe('a company outside Saudi Arabia, end to end', () => {
  let coId: string;
  beforeAll(async () => { coId = await makeCompany('AE', { ...base, name: `Gulf ${reg()}`, crNumber: reg() }); });
  it('is stored with its own currency, rate and timezone', async () => {
    const c = (await owner.query(`SELECT country, currency, vat_rate::text AS rate, timezone FROM companies WHERE id = $1`, [coId])).rows[0];
    expect(c).toEqual({ country: 'AE', currency: 'AED', rate: '5.00', timezone: 'Asia/Dubai' });
  });
  it('has no Saudi deadlines: no VAT return, GOSI, Zakat or CR renewal; its own and document dates still show', () => {
    const co: ComplianceCompany = { country: 'AE', vatStatus: 'registered', vatRegistrationDate: '2024-01-01', fyEndMonth: 12, fyEndDay: 31, crExpiry: '2026-06-30', modules: ['HRM'] };
    const out = deadlinesBetween(co, defaultSettings(co), '2026-01-01', '2026-12-31', { documents: [{ id: 'd1', kind: 'passport', label: 'Passport', expiry: '2026-05-01' }], custom: [{ id: 'c1', title: 'Our filing', firstDue: '2026-04-20', repeat: 'none' }] });
    expect(out.map((d) => d.kind).sort()).toEqual(['custom', 'document_expiry']);
    const sa = { ...co, country: 'SA' };
    const kinds = new Set(deadlinesBetween(sa, defaultSettings(sa), '2026-01-01', '2026-12-31').map((d) => d.kind));
    for (const k of ['vat_return', 'social_insurance', 'zakat', 'cr_renewal']) expect(kinds.has(k as never), k).toBe(true);   // a Saudi company is unchanged
  });
  it('cannot prepare Saudi payroll or connect ZATCA, and the pages are hidden from its menu', async () => {
    await as(f.admin, async (db) => {
      const hidden = await hiddenPages(db, coId);
      for (const p of ['HRM/payroll', 'HRM/loans', 'HRM/end-of-service', 'HRM/saudization', 'Settings/zatca-integration', 'Settings/zatca-monitor']) expect(hidden, p).toContain(p);
    });
    await as(f.admin, async (db) => { await fail(prepareRun(db, coId, '2020-01-31'), 'err.saudiOnly'); });
    await as(f.admin, async (db) => { await fail(saveSettings(db, coId, { enabled: true }), 'err.einvCountry'); });
  });
  it('a Saudi company still shows those pages', async () => {
    await as(f.admin, async (db) => {
      const hidden = await hiddenPages(db, f.a.id);
      for (const p of ['HRM/payroll', 'HRM/loans', 'HRM/end-of-service', 'HRM/saudization', 'Settings/zatca-integration', 'Settings/zatca-monitor']) expect(hidden, p).not.toContain(p);
    });
  });
  it('a document is stamped with the company\'s own local date, not Riyadh time', () => {
    const at = new Date('2026-03-10T22:30:00Z');                                       // 01:30 on the 11th in Riyadh, 02:30 in Dubai, 18:30 on the 10th in New York
    expect(localNow('SA', at).date).toBe('2026-03-11');
    expect(localNow('AE', at, 'Asia/Dubai').date).toBe('2026-03-11');
    expect(localNow('US', at, 'America/New_York').date).toBe('2026-03-10');
    expect(localNow('US', at, 'America/New_York').time).toBe('18:30:00');
    expect(localNow('SA', at, 'Asia/Riyadh').time).toBe('01:30:00');
  });
});

// ---- Step M2: the company's own tax name, and a plain tax summary instead of the Saudi VAT return ----

describe('the company\'s tax name', () => {
  it('a Saudi company is always VAT; another company can call it GST, sales tax or anything up to 30 characters; blank means VAT', () => {
    expect(companyValues({ ...base, crNumber: '1010101010', vatNumber: '300000000000003', taxName: 'GST' }, 'SA').tax_name).toBe('VAT');
    expect(companyValues({ ...base, crNumber: 'X1', taxName: 'GST' }, 'IN').tax_name).toBe('GST');
    expect(companyValues({ ...base, crNumber: 'X1', taxName: '  Sales tax  ' }, 'US').tax_name).toBe('Sales tax');
    expect(companyValues({ ...base, crNumber: 'X1' }, 'AE').tax_name).toBe('VAT');
    expect(companyValues({ ...base, crNumber: 'X1', taxName: '' }, 'AE').tax_name).toBe('VAT');
    expect(companyValues({ ...base, crNumber: 'X1', taxName: 'x'.repeat(30) }, 'AE').tax_name).toHaveLength(30);
  });
  it('refuses a tax name longer than 30 characters', () => {
    failSync(() => companyValues({ ...base, crNumber: 'X1', taxName: 'x'.repeat(31) }, 'AE'), 'err.taxName');
  });
  it('the database starts it as VAT and refuses an empty or very long name', async () => {
    const id = await makeCompany('AE', { ...base, name: `Tax ${reg()}`, crNumber: reg(), vatNumber: reg() });
    expect((await owner.query(`SELECT tax_name FROM companies WHERE id = $1`, [id])).rows[0].tax_name).toBe('VAT');
    await owner.query(`UPDATE companies SET tax_name = 'GST' WHERE id = $1`, [id]);
    await expect(owner.query(`UPDATE companies SET tax_name = '' WHERE id = $1`, [id])).rejects.toThrow();
    await expect(owner.query(`UPDATE companies SET tax_name = $2 WHERE id = $1`, [id, 'x'.repeat(31)])).rejects.toThrow();
  });
});

describe('the tax summary replaces the Saudi VAT return outside Saudi Arabia', () => {
  it('a non-Saudi company hides the Saudi VAT pages and shows the tax summary; a Saudi company is the other way round', async () => {
    const id = await makeCompany('AE', { ...base, name: `Hide ${reg()}`, crNumber: reg(), vatNumber: reg() });
    await as(f.admin, async (db) => {
      const hidden = await hiddenPages(db, id);
      expect(hidden).toContain('Reports/vat-return');
      expect(hidden).toContain('Reports/vat-summary');
      expect(hidden).not.toContain('Reports/tax-summary');
      const sa = await hiddenPages(db, f.a.id);
      expect(sa).toContain('Reports/tax-summary');
      expect(sa).not.toContain('Reports/vat-return');
      expect(sa).not.toContain('Reports/vat-summary');
    });
  });
  it('a 5% company: an invoice of 1,000.00 gives 1,000.00 net and 50.00 tax, and agrees with the books', async () => {
    const id = await makeCompany('AE', { ...base, name: `Five ${reg()}`, crNumber: reg(), vatNumber: reg() });
    for (const [code, name, type] of [['1000', 'Cash in bank', 'asset'], ['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability'], ['2100', 'Output VAT', 'liability'], ['4000', 'Sales', 'income']])
      await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4)`, [id, code, name, type]);
    const sales = (await owner.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '4000'`, [id])).rows[0].id as string;
    for (const [u, role] of [[f.staff, 'staff_accountant'], [f.partner, 'partner']]) await owner.query(`INSERT INTO memberships (user_id, company_id, role) VALUES ($1, $2, $3)`, [u, id, role]);
    const S = await import('../src/books/documentsService.js');
    const R = await import('../src/books/reportsService.js');
    const customer = await as(f.staff, (db) => S.saveContact(db, id, { isCustomer: true, name: 'Dubai Buyer', country: 'AE' }));
    await as(f.staff, async (db) => {
      const doc = await S.saveDraft(db, id, { type: 'invoice', contactId: customer, issueDate: '2026-03-10', lines: [{ description: 'Goods', quantity: '1', unitPrice: '1000.00', accountId: sales, vatCode: 'standard' }] });
      await S.issueDocument(db, doc);
    });
    const v = await as(f.partner, (db) => R.vatReturn(db, id, '2026-03-01', '2026-03-31'));
    expect(v.sales.standard).toMatchObject({ net: '1000.00', vat: '50.00' });
    expect(v.books).toMatchObject({ outputVat: '50.00', inputVat: '0.00' });
    expect(v.agreesWithBooks).toBe(true);
    // a different company sees nothing of it
    const other = await as(f.partner, (db) => R.vatReturn(db, f.a.id, '2026-03-01', '2026-03-31'));
    expect(other.sales.standard?.net ?? '0.00').not.toBe('1000.00');
  });
});
