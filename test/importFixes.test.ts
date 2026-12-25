// A row with a problem comes back with the change the software would make (field -> corrected value), so nobody hunts for the mistake.
// A suggestion is offered only when it clears a problem and brings no new one. Nothing is applied by the server.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as Imp from '../src/books/importService.js';
import * as S from '../src/books/documentsService.js';
import { suggestFixes, nearest, rowProblems } from '../src/books/importRules.js';

describe('Suggested fixes for one row', () => {
  it('a VAT number typed with spaces, dashes or Arabic digits is cleaned to the 15 digits', () => {
    expect(suggestFixes('customers', { name: 'A', vatNumber: '3000 0000-0000 003' }, 'SA')).toEqual({ vatNumber: '300000000000003' });
    expect(suggestFixes('customers', { name: 'A', vatNumber: '٣٠٠٠٠٠٠٠٠٠٠٠٠٠٣' }, 'SA')).toEqual({ vatNumber: '300000000000003' });
  });
  it('a country written out, and the VAT number that its fix then shows to be wrong, are both fixed in one go', () => {
    expect(suggestFixes('customers', { name: 'A', country: 'Saudi Arabia', vatNumber: '3111-1111-1100-003' }, 'SA')).toEqual({ country: 'SA', vatNumber: '311111111100003' });
  });
  it('a number that cannot be a VAT number gets no guess', () => {
    expect(suggestFixes('customers', { name: 'A', vatNumber: '123' }, 'SA')).toEqual({});
  });
  it('a country written out, an e-mail with spaces and "Net 30" payment terms are corrected', () => {
    expect(suggestFixes('customers', { name: 'A', country: 'Saudi Arabia' }, 'SA')).toEqual({ country: 'SA' });
    expect(suggestFixes('customers', { name: 'A', email: ' Sales @Gulf.com ' }, 'SA')).toEqual({ email: 'sales@gulf.com' });
    expect(suggestFixes('customers', { name: 'A', paymentTermsDays: 'Net 30' }, 'SA')).toEqual({ paymentTermsDays: '30' });
  });
  it('an amount written the European way or with Arabic digits is read, and a date in words becomes a date; a field that is not wrong is left alone', () => {
    const v = { contact: 'Gulf Steel', number: 'INV-1', issueDate: '15 Jan 2026', dueDate: '2026-02-15', amount: '1.250,50' };
    expect(suggestFixes('open-invoices', v, 'SA')).toEqual({ issueDate: '2026-01-15', amount: '1250.50' });
    expect(suggestFixes('open-invoices', { ...v, amount: '١٢٥٠٫٥٠' }, 'SA')).toEqual({ issueDate: '2026-01-15', amount: '1250.50' });
    expect(suggestFixes('open-invoices', { ...v, issueDate: '2026-01-15', amount: 'SAR 1,250.50' }, 'SA')).toEqual({});
  });
  it('a date that could be read either way round is not guessed', () => {
    expect(suggestFixes('open-invoices', { contact: 'G', number: '1', issueDate: '03/04/2026', amount: '10' }, 'SA')).toEqual({});
    expect(suggestFixes('open-invoices', { contact: 'G', number: '1', issueDate: '25/04/2026', amount: '10' }, 'SA')).toEqual({ issueDate: '2026-04-25' });
  });
  it('a due date before the issue date becomes the issue date', () => {
    const v = { contact: 'G', number: '1', issueDate: '2026-03-10', dueDate: '2026-03-01', amount: '10.00' };
    expect(suggestFixes('open-invoices', v, 'SA')).toEqual({ dueDate: '2026-03-10' });
  });
  it('an account type that does not belong to its code is changed to the one that does', () => {
    expect(suggestFixes('accounts', { code: '4100', name: 'Sales', type: 'asset' }, 'SA')).toEqual({ type: 'income' });
    expect(suggestFixes('accounts', { code: '1100 - Receivables', name: 'Receivables', type: 'asset' }, 'SA')).toEqual({ code: '1100' });
  });
  it('a line with both debit and credit keeps the difference on the bigger side', () => {
    expect(suggestFixes('opening', { code: '1000', debit: '500.00', credit: '200.00' }, 'SA')).toEqual({ debit: '300.00', credit: '' });
  });
  it('an asset life in years is turned into months, and too much depreciation is cut to what the cost allows', () => {
    const v = { name: 'Van', accountCode: '1520', purchaseDate: '2025-01-01', cost: '10000', residualValue: '1000', accumulated: '12000', usefulLifeMonths: '5 years' };
    expect(suggestFixes('assets', v, 'SA')).toEqual({ usefulLifeMonths: '60', accumulated: '9000.00' });
  });
  it('every suggestion, applied, leaves fewer problems and none new', () => {
    const cases: [Parameters<typeof suggestFixes>[0], Record<string, string>][] = [
      ['customers', { name: 'A', vatNumber: '3000 0000-0000 003', country: 'KSA', email: 'x @y.com', paymentTermsDays: '30 days', postalCode: '١٢٣٤٥' }],
      ['open-bills', { contact: 'G', number: '9', issueDate: 'Jan 5, 2026', dueDate: '1 Jan 2026', amount: '(250.00)' }],
    ];
    for (const [k, v] of cases) {
      const fx = suggestFixes(k, v, 'SA'), before = rowProblems(k, v, 'SA'), after = rowProblems(k, { ...v, ...fx }, 'SA');
      expect(after.length).toBeLessThan(before.length);
      expect(after.filter((p) => !before.includes(p))).toEqual([]);
    }
  });
  it('a row with nothing wrong gets no suggestion', () => {
    expect(suggestFixes('customers', { name: 'Good Customer', vatNumber: '300000000000003' }, 'SA')).toEqual({});
  });
});

describe('Closest name', () => {
  const names = ['Gulf Steel Trading', 'Al Faisal Contracting', 'Najran Builders'];
  it('finds the one that differs by case, spaces, punctuation or a letter or two', () => {
    expect(nearest('gulf  steel trading', names)).toBe('Gulf Steel Trading');
    expect(nearest('Al-Faisal Contracting.', names)).toBe('Al Faisal Contracting');
    expect(nearest('Najran Buildres', names)).toBe('Najran Builders');
    expect(nearest('Gulf Steel', names)).toBe('Gulf Steel Trading');
  });
  it('gives nothing when nothing is clearly closest', () => {
    expect(nearest('Riyadh Logistics', names)).toBeNull();
    expect(nearest('Gulf Steel', ['Gulf Steel Trading', 'Gulf Steel Works'])).toBeNull();
    expect(nearest('', names)).toBeNull();
  });
});

describe('The preview carries the suggestions', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await seed();
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, '1100', 'Receivables', 'asset'), ($1, '3000', 'Owner''s equity', 'equity')`, [f.a.id]);
    await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Steel Trading', country: 'SA', vatNumber: '300000000000003' }));
  });
  it('a customer with a spaced VAT number, and an open invoice for a customer spelled a little differently, each come with the fix', async () => {
    const c = await as(f.a.clientAccountant, (db) => Imp.preview(db, f.a.id, 'customers', [['Name', 'VAT number'], ['Najran Builders', '3111-1111-1100-003']]));
    expect(c.rows[0]!).toMatchObject({ status: 'error', problems: ['imp.p.saVat'], fixes: { vatNumber: '311111111100003' } });
    const inv = await as(f.a.clientAccountant, (db) => Imp.preview(db, f.a.id, 'open-invoices',
      [['Customer', 'Number', 'Issue date', 'Amount'], ['gulf steel trading.', 'INV-7', '2026-01-10', '1.000,00']]));
    expect(inv.rows[0]!.problems).toContain('imp.p.noContact');
    expect(inv.rows[0]!.fixes).toMatchObject({ contact: 'Gulf Steel Trading', amount: '1000.00' });
  });
  it('an asset whose account is not in the chart is pointed at the account its name suggests, if the company has it; a name that suggests none gets nothing', async () => {
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, '1510', 'Vehicles', 'asset'), ($1, '1530', 'Computers', 'asset') ON CONFLICT DO NOTHING`, [f.a.id]);
    const H = ['Asset name', 'Asset account code', 'Purchase date', 'Cost', 'Useful life (months)', 'Accumulated depreciation to the day before go-live'];
    const p = await as(f.a.clientAccountant, (db) => Imp.preview(db, f.a.id, 'assets', [H,
      ['Delivery van', '9999', '2024-03-15', '60000.00', '60', '0.00'], ['Office laptop', '9999', '2024-03-15', '4000.00', '36', '0.00'],
      ['Generator', '9999', '2024-03-15', '9000.00', '60', '0.00'], ['Thing', '9999', '2024-03-15', '100.00', '12', '0.00']]));
    expect(p.rows[0]!.fixes).toEqual({ accountCode: '1510' });
    expect(p.rows[1]!.fixes).toEqual({ accountCode: '1530' });
    expect(p.rows[2]!.fixes).toBeUndefined();   // Equipment (1500) is not in this company's chart
    expect(p.rows[3]!.fixes).toBeUndefined();
  });
  it('a row that is fine, or has a problem nobody can guess, carries no fixes', async () => {
    const p = await as(f.a.clientAccountant, (db) => Imp.preview(db, f.a.id, 'customers', [['Name', 'VAT number'], ['Good Co', '322222222200003'], ['Bad Co', '123']]));
    expect(p.rows[0]!.fixes).toBeUndefined();
    expect(p.rows[1]!.fixes).toBeUndefined();
  });
});
