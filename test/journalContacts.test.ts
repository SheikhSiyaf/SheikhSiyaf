// A manual journal line can name a customer, supplier or employee; a customer or supplier can be given an opening balance.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import { postEntry, reverseEntry } from '../src/ledger/ledger.js';
import * as L from '../src/books/ledgerService.js';
import * as S from '../src/books/documentsService.js';

let f: Fixture;
let ar: string, ap: string, claims: string, eq: string;
let cust: string, supp: string, emp: string, otherCust: string;
const DAY = '2026-03-10';
const acct = async (id: string, code: string, name: string, type: string) =>
  (await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4) ON CONFLICT (company_id, code) DO UPDATE SET name = accounts.name RETURNING id`, [id, code, name, type])).rows[0].id as string;
const contact = async (company: string, name: string, flag: 'is_customer' | 'is_supplier' | 'is_employee') =>
  (await owner.query(`INSERT INTO contacts (company_id, name, ${flag}) VALUES ($1, $2, true) RETURNING id`, [company, name])).rows[0].id as string;
const bal = async (role: 'customer' | 'supplier' | 'employee', id: string) =>
  (await as(f.staff, (db) => L.contactBalances(db, f.a.id, role, '2026-12-31'))).find((r) => r.id === id)?.balance;

beforeAll(async () => {
  f = await seed();
  ar = await acct(f.a.id, '1100', 'Receivables', 'asset');
  ap = await acct(f.a.id, '2000', 'Payables', 'liability');
  claims = await acct(f.a.id, '2200', 'Claims payable', 'liability');
  eq = await acct(f.a.id, '3000', 'Opening balances', 'equity');
  await acct(f.a.id, '1200', 'Input VAT', 'asset');
  await acct(f.a.id, '2100', 'Output VAT', 'liability');
  cust = await contact(f.a.id, 'Journal Customer', 'is_customer');
  supp = await contact(f.a.id, 'Journal Supplier', 'is_supplier');
  emp = await contact(f.a.id, 'Journal Employee', 'is_employee');
  otherCust = await contact(f.b.id, 'Other company customer', 'is_customer');
});

const post = (lines: { accountId: string; contactId?: string; debit?: string; credit?: string }[]) =>
  as(f.staff, (db) => postEntry(db, { companyId: f.a.id, entryDate: DAY, memo: 'Manual', sourceType: 'manual', lines }));

describe('Manual journal lines for a customer, supplier or employee', () => {
  it('a customer line counts in the customer\'s balance and ledger', async () => {
    await post([{ accountId: ar, contactId: cust, debit: '100.00' }, { accountId: eq, credit: '100.00' }]);
    expect(await bal('customer', cust)).toBe('100.00');
    const led = await as(f.staff, (db) => L.contactLedger(db, f.a.id, cust, '2026-01-01', '2026-12-31'));
    expect(led.rows).toHaveLength(1);
  });
  it('a supplier line and an employee line count the same way, on the supplier and employee control accounts', async () => {
    await post([{ accountId: eq, debit: '250.00' }, { accountId: ap, contactId: supp, credit: '250.00' }]);
    await post([{ accountId: eq, debit: '40.00' }, { accountId: claims, contactId: emp, credit: '40.00' }]);
    expect(await bal('supplier', supp)).toBe('250.00');
    expect(await bal('employee', emp)).toBe('40.00');
  });
  it('a line without a person is as before, and does not count for anyone', async () => {
    const before = await bal('customer', cust);
    await post([{ accountId: ar, debit: '5.00' }, { accountId: eq, credit: '5.00' }]);
    expect(await bal('customer', cust)).toBe(before);
  });
  it('the person must be on their own control account, and in the same company', async () => {
    await expect(post([{ accountId: ap, contactId: cust, debit: '10.00' }, { accountId: eq, credit: '10.00' }])).rejects.toThrow(/must be on account 1100/);
    await expect(post([{ accountId: ar, contactId: supp, debit: '10.00' }, { accountId: eq, credit: '10.00' }])).rejects.toThrow(/must be on account 2000/);
    await expect(post([{ accountId: ar, contactId: otherCust, debit: '10.00' }, { accountId: eq, credit: '10.00' }])).rejects.toThrow(/not in this company/);
  });
  it('a reversal puts the balance back', async () => {
    const id = await post([{ accountId: ar, contactId: cust, debit: '70.00' }, { accountId: eq, credit: '70.00' }]);
    expect(await bal('customer', cust)).toBe('170.00');
    await as(f.staff, (db) => reverseEntry(db, id, DAY));
    expect(await bal('customer', cust)).toBe('100.00');
  });
  it('the line keeps its person: it cannot be changed after posting', async () => {
    await expect(owner.query(`UPDATE journal_lines SET contact_id = NULL WHERE contact_id = $1`, [cust])).rejects.toThrow();
  });
});

describe('Opening balance on a customer or supplier', () => {
  it('a customer opening balance is one opening invoice: it shows in the balance and is settled like any invoice', async () => {
    const c2 = await contact(f.a.id, 'Opening Customer', 'is_customer');
    const id = await as(f.staff, (db) => S.addContactOpeningBalance(db, f.a.id, c2, { amount: '1,250.50', date: '2025-12-31' }));
    const d = (await owner.query(`SELECT type, status, is_opening, gross_total::text AS g, number FROM documents WHERE id = $1`, [id])).rows[0];
    expect(d).toMatchObject({ type: 'invoice', status: 'issued', is_opening: true, g: '1250.50' });
    expect(d.number).toMatch(/^OB-20251231-/);
    expect(await bal('customer', c2)).toBe('1250.50');
  });
  it('a supplier opening balance is one opening bill', async () => {
    const s2 = await contact(f.a.id, 'Opening Supplier', 'is_supplier');
    const id = await as(f.staff, (db) => S.addContactOpeningBalance(db, f.a.id, s2, { amount: '900', date: '2025-12-31', number: 'OLD-77' }));
    expect((await owner.query(`SELECT type, number FROM documents WHERE id = $1`, [id])).rows[0]).toEqual({ type: 'bill', number: 'OLD-77' });
    expect(await bal('supplier', s2)).toBe('900.00');
  });
  it('an employee, another company\'s person, a bad amount or a viewer are refused', async () => {
    await expect(as(f.staff, (db) => S.addContactOpeningBalance(db, f.a.id, emp, { amount: '10', date: '2025-12-31' }))).rejects.toThrow(/customers and suppliers/);
    await expect(as(f.staff, (db) => S.addContactOpeningBalance(db, f.a.id, otherCust, { amount: '10', date: '2025-12-31' }))).rejects.toThrow();
    await expect(as(f.staff, (db) => S.addContactOpeningBalance(db, f.a.id, cust, { amount: '0', date: '2025-12-31' }))).rejects.toThrow();
    await expect(as(f.staff, (db) => S.addContactOpeningBalance(db, f.a.id, cust, { amount: '10.005', date: '2025-12-31' }))).rejects.toThrow();
    await expect(as(f.a.clientViewer, (db) => S.addContactOpeningBalance(db, f.a.id, cust, { amount: '10', date: '2025-12-31' }))).rejects.toThrow();
  });
});
