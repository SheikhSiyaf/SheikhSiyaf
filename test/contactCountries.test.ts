// Multi-country, step M3: customers and suppliers can be from any country (a real list, not any two letters), carry an optional default currency,
// and the list can be filtered by country. Only a Saudi tax number is format-checked; every other country's number is kept as typed.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import { rowProblems } from '../src/books/importRules.js';

let f: Fixture;
beforeAll(async () => { f = await seed(); });
const save = (companyId: string, c: S.ContactInput) => as(f.staff, (db) => S.saveContact(db, companyId, { isCustomer: true, name: 'Buyer', ...c }));
const get = (id: string) => as(f.staff, (db) => S.getContact(db, id)) as Promise<Record<string, unknown>>;
const refused = async (p: Promise<unknown>, key: string) => { await expect(p).rejects.toMatchObject({ key }); };

describe('the country of a customer or supplier', () => {
  it('can be any real country, kept as two capital letters', async () => {
    for (const code of ['AE', 'OM', 'IN', 'GB', 'US', 'JP', 'EG']) {
      const id = await save(f.a.id, { name: `Buyer ${code}`, country: code.toLowerCase() });
      expect((await get(id)).country, code).toBe(code);
    }
  });
  it('an unknown country is refused with a clear message; blank means not set', async () => {
    for (const bad of ['XX', 'ZZ', 'SAU', 'A1', '12']) await refused(save(f.a.id, { country: bad }), 'err.country');
    const id = await save(f.a.id, { name: 'No country', country: '' });
    expect((await get(id)).country).toBeNull();
  });
  it('only a Saudi tax number is format-checked; another country\'s number is kept as typed, without spaces', async () => {
    await expect(save(f.a.id, { country: 'SA', vatNumber: '123' })).rejects.toThrow();
    const ok = await save(f.a.id, { name: 'Saudi buyer', country: 'SA', vatNumber: '300000000000003' });
    expect((await get(ok)).vatNumber).toBe('300000000000003');
    const india = await save(f.a.id, { name: 'Indian buyer', country: 'IN', vatNumber: '29ABCDE1234F1Z5' });
    expect((await get(india)).vatNumber).toBe('29ABCDE1234F1Z5');
    const uae = await save(f.a.id, { name: 'UAE buyer', country: 'AE', vatNumber: '1234 5' });
    expect((await get(uae)).vatNumber).toBe('12345');                                  // no UAE format rule: the owner's decision, 2026-12-10
  });
});

describe('the default currency of a customer or supplier', () => {
  it('is kept when it is a currency the software can convert; lower case is fixed; the company\'s own currency or blank means none', async () => {
    const usd = await save(f.a.id, { name: 'Dollar buyer', country: 'US', currency: 'usd' });
    expect((await get(usd)).currency).toBe('USD');
    const own = await save(f.a.id, { name: 'Local buyer', currency: 'SAR' });         // the test company is in riyals
    expect((await get(own)).currency).toBeNull();
    const blank = await save(f.a.id, { name: 'Blank', currency: '' });
    expect((await get(blank)).currency).toBeNull();
    expect((await get(usd)).currency).toBe('USD');
  });
  it('a currency the software cannot convert is refused', async () => {
    for (const bad of ['DIRHAM', 'US', 'ZZZ', '1', 'THB']) await refused(save(f.a.id, { currency: bad }), 'err.contactCurrency');
  });
  it('the dirham and the Omani rial are offered since multi-country step M5', async () => {
    for (const ok of ['AED', 'OMR']) expect((await get(await save(f.a.id, { name: `Gulf ${ok}`, currency: ok }))).currency).toBe(ok);
  });
  it('can be changed or cleared on an existing contact', async () => {
    const id = await save(f.a.id, { name: 'Changing', currency: 'EUR' });
    await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Changing', currency: 'GBP' }, id));
    expect((await get(id)).currency).toBe('GBP');
    await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Changing', currency: '' }, id));
    expect((await get(id)).currency).toBeNull();
  });
  it('the database refuses anything but three capital letters', async () => {
    const id = await save(f.a.id, { name: 'Check' });
    await expect(owner.query(`UPDATE contacts SET currency = 'usd' WHERE id = $1`, [id])).rejects.toThrow();
    await expect(owner.query(`UPDATE contacts SET currency = 'US' WHERE id = $1`, [id])).rejects.toThrow();
    await owner.query(`UPDATE contacts SET currency = 'USD' WHERE id = $1`, [id]);
  });
});

describe('the list of customers filtered by country', () => {
  it('shows only that country; no filter shows everyone; an unknown country is refused', async () => {
    const co = f.b.id;
    const mk = (name: string, country: string) => as(f.partner, (db) => S.saveContact(db, co, { isCustomer: true, name, country }));
    await mk('Riyadh Co', 'SA'); await mk('Dubai Co', 'AE'); await mk('Abu Dhabi Co', 'AE'); await mk('Mumbai Co', 'IN');
    const list = (country?: string) => as(f.partner, (db) => S.listContacts(db, co, 'customer', '', country));
    expect((await list()).length).toBeGreaterThanOrEqual(4);
    expect((await list('AE')).map((c) => c.name).sort()).toEqual(['Abu Dhabi Co', 'Dubai Co']);
    expect((await list('ae')).length).toBe(2);
    expect((await list('IN')).map((c) => c.name)).toEqual(['Mumbai Co']);
    expect(await list('JP')).toEqual([]);
    await expect(list('XX')).rejects.toMatchObject({ key: 'err.country' });
  });
  it('a contact of one company is never in another company\'s list', async () => {
    const a = await save(f.a.id, { name: 'Only in A', country: 'IN', currency: 'USD' });
    await expect(as(f.b.clientAccountant, (db) => S.getContact(db, a))).rejects.toThrow();                     // another company's client cannot open it
    expect(await as(f.b.clientAccountant, (db) => S.listContacts(db, f.a.id, 'customer', 'Only in A', 'IN'))).toEqual([]);   // nor list it
    expect((await get(a)).currency).toBe('USD');
  });
});

describe('the Excel import follows the same country list', () => {
  it('a real country passes, an unknown two-letter code is flagged, and no tax number rule applies outside Saudi Arabia', () => {
    expect(rowProblems('customers', { name: 'A', country: 'AE' }, 'SA')).toEqual([]);
    expect(rowProblems('customers', { name: 'A', country: 'ae', vatNumber: 'anything 123' }, 'SA')).toEqual([]);
    expect(rowProblems('customers', { name: 'A', country: 'XX' }, 'SA')).toContain('imp.p.country');
    expect(rowProblems('customers', { name: 'A', country: 'SAU' }, 'SA')).toContain('imp.p.country');
    expect(rowProblems('customers', { name: 'A', country: 'SA', vatNumber: '123' }, 'SA')).toContain('imp.p.saVat');
  });
});
