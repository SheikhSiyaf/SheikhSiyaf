// An invoice or bill that was brought in as an opening balance (posted to 3000, no sales and no VAT) is posted as a real sale or purchase (migration 0197).
// The amount owed does not change, so payments and ageing stay; the books move: the old entry is reversed and the document posts again on its own date.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';

let f: Fixture; let cust: string; let supp: string; let costA: string;
const entry = async (docId: string) => (await owner.query(
  `SELECT a.code, l.debit::text AS d, l.credit::text AS c FROM documents x JOIN journal_lines l ON l.entry_id = x.journal_entry_id JOIN accounts a ON a.id = l.account_id
   WHERE x.id = $1 ORDER BY a.code`, [docId])).rows;
const row = async (id: string) => (await owner.query(
  `SELECT status, number, is_opening, is_history, net_total::text AS net, vat_total::text AS vat, gross_total::text AS gross, document_amount_due(id)::text AS due, issue_date::text AS date
     FROM documents WHERE id = $1`, [id])).rows[0];
const open = (type: 'invoice' | 'bill', number: string, amount: string, date = '2026-03-10') => as(f.staff, (db) => S.addOpeningDocument(db, f.a.id, {
  type, contactId: type === 'invoice' ? cust : supp, number, issueDate: date, dueDate: '2026-04-10', amount } as never));
const convert = (id: string, accountId: string, vatCode: 'standard' | 'out_of_scope' = 'standard') => as(f.staff, (db) => S.convertOpeningDocument(db, id, { accountId, vatCode }));

beforeAll(async () => {
  f = await seed();
  await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, '1100', 'Receivables', 'asset'), ($1, '1200', 'Input VAT', 'asset'), ($1, '2000', 'Payables', 'liability'), ($1, '3000', 'Opening balances', 'equity')`, [f.a.id]);
  costA = (await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, '5200', 'Purchases', 'expense') RETURNING id`, [f.a.id])).rows[0].id;
  await owner.query('UPDATE accounts SET is_bank = true WHERE id = $1', [f.a.cash]);
  cust = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Steel', country: 'SA' })) as unknown as string;
  supp = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Najd Wholesale' })) as unknown as string;
  cust = (cust as unknown as { id?: string })?.id ?? cust; supp = (supp as unknown as { id?: string })?.id ?? supp;
});

describe('An opening invoice posted as a sale', () => {
  it('keeps its id, number and amount owed; moves from 3000 to sales and output VAT', async () => {
    const id = await open('invoice', 'OB-1', '115.00');
    expect((await entry(id)).map((r) => r.code)).toEqual(['1100', '3000']);
    await convert(id, f.a.sales);
    const r = await row(id);
    expect(r).toMatchObject({ status: 'issued', number: 'OB-1', is_opening: false, is_history: true, net: '100.00', vat: '15.00', gross: '115.00', due: '115.00', date: '2026-03-10' });
    expect(await entry(id)).toEqual([
      { code: '1100', d: '115.00', c: '0.00' }, { code: '2100', d: '0.00', c: '15.00' }, { code: '4000', d: '0.00', c: '100.00' }]);
  });
  it('is never sent to e-invoicing', async () => {
    const id = await open('invoice', 'OB-2', '230.00');
    await convert(id, f.a.sales);
    expect((await owner.query('SELECT count(*)::int AS n FROM einvoices WHERE document_id = $1', [id])).rows[0].n).toBe(0);
  });
  it('out of scope posts the whole amount to sales with no VAT', async () => {
    const id = await open('invoice', 'OB-3', '50.00');
    await convert(id, f.a.sales, 'out_of_scope');
    expect(await row(id)).toMatchObject({ net: '50.00', vat: '0.00', gross: '50.00' });
    expect(await entry(id)).toEqual([{ code: '1100', d: '50.00', c: '0.00' }, { code: '4000', d: '0.00', c: '50.00' }]);
  });
  it('shows the sale in the ledger: the old entry is reversed, so 3000 nets to nothing for it', async () => {
    const id = await open('invoice', 'OB-4', '115.00');
    await convert(id, f.a.sales);
    const t = (await owner.query(
      `SELECT coalesce(sum(l.debit - l.credit), 0)::text AS bal FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id JOIN accounts a ON a.id = l.account_id
        WHERE e.company_id = $1 AND a.code = '3000' AND (e.source_id = $2)`, [f.a.id, id])).rows[0];
    expect(t.bal).toBe('0.00');
  });
  it('is refused for a document that was not an opening balance, or twice', async () => {
    const id = await open('invoice', 'OB-5', '115.00');
    await convert(id, f.a.sales);
    await expect(convert(id, f.a.sales)).rejects.toThrow(/opening balance/);
  });
  it('needs an income account for a sale', async () => {
    const id = await open('invoice', 'OB-6', '115.00');
    await expect(convert(id, costA)).rejects.toThrow(/income account/);
    expect((await row(id)).is_opening).toBe(true);
  });
  it('is refused when a payment is recorded against it, and nothing changes', async () => {
    const id = await open('invoice', 'OB-7', '115.00');
    await as(f.staff, (db) => S.recordPayment(db, f.a.id, { direction: 'received', contactId: cust, date: '2026-03-20', amount: '15.00', accountId: f.a.cash, method: 'cash', allocations: [{ documentId: id, amount: '15.00' }] }));
    await expect(convert(id, f.a.sales)).rejects.toThrow(/payment/);
    expect(await row(id)).toMatchObject({ is_opening: true, gross: '115.00', due: '100.00' });
  });
  it('is refused in a closed month', async () => {
    const id = await open('invoice', 'OB-8', '115.00', '2026-01-10');
    await owner.query(`INSERT INTO periods (company_id, start_date, end_date, locked_at) VALUES ($1, '2026-01-01', '2026-01-31', now()) ON CONFLICT (company_id, start_date) DO UPDATE SET locked_at = now()`, [f.a.id]);
    await expect(convert(id, f.a.sales)).rejects.toThrow(/closed/);
    expect((await row(id)).is_opening).toBe(true);
  });
});

describe('An opening bill posted as a purchase', () => {
  it('moves from 3000 to the expense account and input VAT', async () => {
    const id = await open('bill', 'OB-B1', '115.00');
    await convert(id, costA);
    expect(await row(id)).toMatchObject({ number: 'OB-B1', is_history: true, net: '100.00', vat: '15.00', due: '115.00' });
    expect(await entry(id)).toEqual([{ code: '1200', d: '15.00', c: '0.00' }, { code: '2000', d: '0.00', c: '115.00' }, { code: '5200', d: '100.00', c: '0.00' }]);
  });
  it('needs an expense or asset account for a purchase', async () => {
    const id = await open('bill', 'OB-B2', '115.00');
    await expect(convert(id, f.a.sales)).rejects.toThrow(/expense or asset/);
  });
});

describe('Posting many at once', () => {
  it('posts every one that can be, and names the ones that cannot', async () => {
    const a = await open('invoice', 'OB-M1', '115.00'); const b = await open('invoice', 'OB-M2', '115.00');
    await as(f.staff, (db) => S.recordPayment(db, f.a.id, { direction: 'received', contactId: cust, date: '2026-03-21', amount: '10.00', accountId: f.a.cash, method: 'cash', allocations: [{ documentId: b, amount: '10.00' }] }));
    const before = (await as(f.staff, (db) => S.listOpeningDocuments(db, f.a.id, 'sales'))).filter((r) => ['OB-M1', 'OB-M2'].includes(r.number));
    expect(before.map((r) => [r.number, r.canConvert])).toEqual([['OB-M1', true], ['OB-M2', false]]);
    const r = await as(f.staff, (db) => S.convertOpeningDocuments(db, f.a.id, 'sales', { accountId: f.a.sales, vatCode: 'standard' }, [a, b]));
    expect(r.converted).toBe(1);
    expect(r.skipped.map((x) => x.number)).toEqual(['OB-M2']);
    expect((await row(a)).is_history).toBe(true);
    expect((await row(b)).is_opening).toBe(true);
  });
});
