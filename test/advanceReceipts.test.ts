// Advance receipts (db/migrations/0164, src/books/advanceService.ts): money from a customer before any invoice.
// A company that issues no VAT advance invoice books Dr bank / Cr 2160 and applies it to a later draft invoice; a VAT-registered
// Saudi company gets a VAT advance invoice instead. Posted entries are never changed.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as A from '../src/books/advanceService.js';

let f: Fixture, plainCo: string, plainBank: string, plainSales: string, customer: string, other: string;
const code = async (co: string, c: string) => (await owner.query('SELECT id FROM accounts WHERE company_id = $1 AND code = $2', [co, c])).rows[0].id as string;
const bal = async (co: string, c: string) => (await owner.query(`SELECT coalesce(sum(l.debit - l.credit), 0)::numeric(18,2)::text AS b FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.company_id = $1 AND a.code = $2`, [co, c])).rows[0].b as string;

beforeAll(async () => {
  f = await seed();
  for (const [c, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability'], ['2160', 'Customer advances', 'liability']])
    for (const co of [f.a.id, f.b.id]) await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [co, c, name, type]);
  await owner.query('UPDATE accounts SET is_bank = true WHERE id = ANY ($1)', [[f.a.cash, f.b.cash]]);
  // Company b stands for a company that issues no VAT advance invoice: not VAT registered.
  plainCo = f.b.id;
  await owner.query(`UPDATE companies SET vat_status = 'unregistered', vat_number = NULL, vat_rate = 0 WHERE id = $1`, [plainCo]);
  plainBank = f.b.cash; plainSales = f.b.sales;
  customer = await as(f.partner, (db) => S.saveContact(db, plainCo, { isCustomer: true, name: 'Advance Customer' }));
  other = await as(f.partner, (db) => S.saveContact(db, plainCo, { isCustomer: true, name: 'Another Customer' }));
});

const invoiceFor = (contact: string, price: string) => as(f.partner, (db) => S.saveDraft(db, plainCo, { type: 'invoice', contactId: contact, issueDate: '2026-12-10',
  lines: [{ description: 'Steel', quantity: '1', unitPrice: price, accountId: plainSales, vatCode: 'out_of_scope' }] } as never));

describe('A plain advance receipt', () => {
  let pay: string, inv: string;
  it('is Dr bank / Cr 2160, owes nothing and is not an open document', async () => {
    const r = await as(f.partner, (db) => A.receiveAdvance(db, plainCo, { contactId: customer, amount: '1000.00', date: '2026-12-01', accountId: plainBank, method: 'bank_transfer' }));
    expect(r.mode).toBe('receipt');
    expect(r.documentId).toBeNull();
    pay = r.paymentId;
    const lines = (await owner.query(`SELECT a.code, l.debit::text AS d, l.credit::text AS c FROM payments p JOIN journal_lines l ON l.entry_id = p.journal_entry_id JOIN accounts a ON a.id = l.account_id WHERE p.id = $1 ORDER BY a.code`, [pay])).rows;
    expect(lines).toEqual([{ code: '1000', d: '1000.00', c: '0.00' }, { code: '2160', d: '0.00', c: '1000.00' }]);
    expect(await bal(plainCo, '1100')).toBe('0.00');
    expect(await as(f.partner, (db) => S.openDocuments(db, plainCo, customer, 'received'))).toEqual([]);
    expect((await as(f.partner, (db) => S.getPayment(db, pay)) as { isAdvance: boolean }).isAdvance).toBe(true);
  });
  it('is applied to a draft invoice of the same customer, and the invoice entry clears 2160 against receivables', async () => {
    inv = await invoiceFor(customer, '1500.00');
    await as(f.partner, (db) => A.applyReceipt(db, inv, pay, '600.00'));
    expect((await as(f.partner, (db) => A.availableAdvances(db, plainCo, customer))).receipts[0]).toMatchObject({ id: pay, left: '400.00' });
    await as(f.partner, (db) => S.issueDocument(db, inv));
    const e = (await owner.query(`SELECT a.code, l.debit::text AS d, l.credit::text AS c FROM documents x JOIN journal_lines l ON l.entry_id = x.journal_entry_id JOIN accounts a ON a.id = l.account_id WHERE x.id = $1 ORDER BY a.code`, [inv])).rows;
    expect(e.find((l) => l.code === '2160')).toMatchObject({ d: '600.00' });
    expect((await owner.query('SELECT document_amount_due($1)::text AS d', [inv])).rows[0].d).toBe('900.00');   // 1500 less the 600 advance
    expect(await bal(plainCo, '2160')).toBe('-400.00');                                                          // 1000 received, 600 used
    expect(await bal(plainCo, '1100')).toBe('900.00');
  });
  it('is never applied twice over, to another customer, or to an issued invoice', async () => {
    const inv2 = await invoiceFor(customer, '2000.00');
    await expect(as(f.partner, (db) => A.applyReceipt(db, inv2, pay, '500.00'))).rejects.toThrow(/left to apply/);
    const inv3 = await invoiceFor(other, '100.00');
    await expect(as(f.partner, (db) => A.applyReceipt(db, inv3, pay, '50.00'))).rejects.toThrow(/same customer/);
    await expect(as(f.partner, (db) => A.applyReceipt(db, inv, pay, '10.00'))).rejects.toThrow(/draft invoice/);
  });
  it('cannot be voided once applied, and can be removed from a draft', async () => {
    await expect(as(f.partner, (db) => S.voidPayment(db, pay, '2026-12-11'))).rejects.toThrow(/applied to an invoice/);
    const inv4 = await invoiceFor(customer, '300.00');
    await as(f.partner, (db) => A.applyReceipt(db, inv4, pay, '100.00'));
    expect((await as(f.partner, (db) => A.receiptsOf(db, inv4)))).toHaveLength(1);
    await as(f.partner, (db) => A.removeReceipt(db, inv4, pay));
    expect((await as(f.partner, (db) => A.receiptsOf(db, inv4)))).toHaveLength(0);
  });
  it('takes no allocations, no foreign currency and no bank charge, and an unused one can be voided', async () => {
    const r2 = await as(f.partner, (db) => A.receiveAdvance(db, plainCo, { contactId: other, amount: '50.00', date: '2026-12-02', accountId: plainBank }));
    await expect(as(f.partner, (db) => S.recordPayment(db, plainCo, { direction: 'received', contactId: other, date: '2026-12-02', amount: '10.00', accountId: plainBank, advance: true, bankCharge: '1.00' }))).rejects.toThrow(/bank charge/);
    await expect(as(f.partner, (db) => S.recordPayment(db, plainCo, { direction: 'made', contactId: other, date: '2026-12-02', amount: '10.00', accountId: plainBank, advance: true }))).rejects.toThrow(/received from a customer/);
    await expect(owner.query(`INSERT INTO payment_allocations (payment_id, document_id, amount) SELECT $1, d.id, 1 FROM documents d WHERE d.company_id = $2 LIMIT 1`, [r2.paymentId, plainCo])).rejects.toThrow();
    await as(f.partner, (db) => S.voidPayment(db, r2.paymentId, '2026-12-03'));
    expect((await as(f.partner, (db) => A.availableAdvances(db, plainCo, other))).receipts).toEqual([]);
  });
  it('one company cannot see or apply another company\'s receipt', async () => {
    const mine = await as(f.partner, (db) => A.availableAdvances(db, f.a.id, customer));
    expect(mine.receipts).toEqual([]);
    const inA = await as(f.partner, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Company A customer' }));
    const invA = await as(f.partner, (db) => S.saveDraft(db, f.a.id, { type: 'invoice', contactId: inA, issueDate: '2026-12-10', lines: [{ description: 'x', quantity: '1', unitPrice: '10.00', accountId: f.a.sales, vatCode: 'standard' }] } as never));
    await expect(as(f.partner, (db) => A.applyReceipt(db, invA, pay, '5.00'))).rejects.toThrow();
  });
});

describe('A VAT-registered Saudi company', () => {
  it('gets a VAT advance invoice with the receipt recorded against it, not a plain receipt', async () => {
    expect(await as(f.partner, (db) => A.advanceMode(db, f.a.id))).toBe('invoice');
    const c = await as(f.partner, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Saudi Advance Customer' }));
    const r = await as(f.partner, (db) => A.receiveAdvance(db, f.a.id, { contactId: c, amount: '1150.00', date: '2026-12-05', accountId: f.a.cash }));
    expect(r.mode).toBe('invoice');
    expect(r.documentId).toBeTruthy();
    const d = (await owner.query('SELECT is_advance, status, gross_total::text AS g, vat_total::text AS v FROM documents WHERE id = $1', [r.documentId])).rows[0];
    expect(d).toMatchObject({ is_advance: true, status: 'issued', g: '1150.00', v: '150.00' });
    expect((await owner.query('SELECT document_amount_due($1)::text AS d', [r.documentId])).rows[0].d).toBe('0.00');
    expect((await owner.query('SELECT is_advance FROM payments WHERE id = $1', [r.paymentId])).rows[0].is_advance).toBe(false);   // the payment settles the advance invoice
    expect((await as(f.partner, (db) => A.availableAdvances(db, f.a.id, c))).invoices).toHaveLength(1);
  });
});
