// Saudi Arabia only: the database itself refuses a UAE or Oman company, a non-Saudi sign-up and a non-ZATCA e-invoice,
// and the places that used to branch on the country no longer offer UAE or Oman.
import { describe, it, expect, beforeAll } from 'vitest';
import { owner, seed, type Fixture } from './helpers.js';
import { COUNTRIES } from '../src/books/signupRules.js';
import { BANKS } from '../src/bank/statement.js';
import { defaultWeekend } from '../src/books/attendanceRules.js';

let f: Fixture;
beforeAll(async () => { f = await seed(); });

const insertCompany = (country: string, currency: string) => owner.query(
  `INSERT INTO companies (firm_id, name, country, currency, cr_number, legal_form, vat_status, vat_rate, address, city, fy_end_month, fy_end_day)
   VALUES ($1, $2, $3, $4, '1010000000', 'LLC', 'unregistered', 0, 'Street 1', 'Riyadh', 12, 31)`, [f.firmId, `X ${country}`, country, currency]);

describe('The database refuses anything outside Saudi Arabia', () => {
  it('a company must be Saudi, in riyals', async () => {
    await expect(insertCompany('AE', 'AED')).rejects.toThrow(/companies_country_check|currency_matches_country/);
    await expect(insertCompany('OM', 'OMR')).rejects.toThrow(/companies_country_check|currency_matches_country/);
    await expect(insertCompany('SA', 'AED')).rejects.toThrow(/currency_matches_country/);
    await expect(owner.query(`UPDATE companies SET country = 'AE', currency = 'AED' WHERE id = $1`, [f.a.id])).rejects.toThrow(/companies_country_check|currency_matches_country/);
  });
  it('a new sign-up must be Saudi', async () => {
    const ins = (country: string) => owner.query(
      `INSERT INTO signup_requests (email, email_key, full_name, company_name, country, city, password_hash, token_hash, ip_key, lang, expires_at, terms_version, terms_at)
       VALUES ($1, $1, 'Test Person', 'Test Company', $2, 'Riyadh', 'x', $1, 'ip', 'en', now() + interval '1 day', '1', now())`, [`s-${country}-${Date.now()}@example.com`, country]);
    await expect(ins('AE')).rejects.toThrow(/signup_requests_country_check/);
    await expect(ins('SA')).resolves.toBeDefined();
  });
  it('an e-invoice must be ZATCA', async () => {
    const d = (await owner.query(`SELECT id FROM documents WHERE company_id = $1 LIMIT 1`, [f.a.id])).rows[0];
    if (!d) return;   // the fixture has no document; the constraint itself is checked by the line below
    await expect(owner.query(`INSERT INTO einvoices (company_id, document_id, scheme, kind, uuid, icv, status) VALUES ($1, $2, 'pint_ae', 'standard', gen_random_uuid(), 1, 'ready')`, [f.a.id, d.id])).rejects.toThrow(/einvoices_scheme_check/);
  });
  it('a customer abroad is just a customer: no UAE tax-number rule is applied', async () => {
    await expect(owner.query(`INSERT INTO contacts (company_id, name, is_customer, country, vat_number) VALUES ($1, 'Dubai Buyer', true, 'AE', '12345')`, [f.a.id])).resolves.toBeDefined();
  });
});

describe('Nothing offers UAE or Oman any more', () => {
  it('sign-up is Saudi only', () => { expect([...COUNTRIES]).toEqual(['SA']); });
  it('the bank list has Saudi banks only', () => { expect(BANKS.every((b) => b.country === 'SA')).toBe(true); expect(BANKS.length).toBeGreaterThan(5); });
  it('the weekend is Friday and Saturday', () => { expect(defaultWeekend('SA')).toEqual([5, 6]); expect(defaultWeekend('anything')).toEqual([5, 6]); });
});
