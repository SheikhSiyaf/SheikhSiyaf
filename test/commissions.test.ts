// Internal commissions on sales invoices.
//
// A commission is a private agreement between the company and a person (a member of staff or an outside agent): it is
// set on a DRAFT invoice, it is earned the moment the invoice is ISSUED, and from then it is a cost
// (Dr 5230 Commission expense) and a debt to the person (Cr 2260 Commissions payable) until the company pays it
// (Dr 2260 / Cr bank). It never creates a credit note and the customer's payments never change it.
// It is never printed on a document, never sent to ZATCA and never shown on the customer's link.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture, type Company } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as C from '../src/books/commissionService.js';
import * as E from '../src/books/einvoiceService.js';
import { hasRoleRule } from '../src/api/permissions.js';
import { SYSTEM_ACCOUNTS } from '../src/books/chartTemplate.js';

let f: Fixture;
let customer: string, supplier: string, employee: string, bank: string;

async function accountId(co: Company, code: string, name: string, type: string) {
  const found = await owner.query('SELECT id FROM accounts WHERE company_id = $1 AND code = $2', [co.id, code]);
  if (found.rows[0]) return found.rows[0].id;
  return (await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) RETURNING id', [co.id, code, name, type])).rows[0].id;
}

beforeAll(async () => {
  f = await seed();
  await owner.query('UPDATE accounts SET is_bank = true WHERE id = $1', [f.a.cash]);
  bank = f.a.cash;
  await accountId(f.a, '1100', 'Receivables', 'asset');
  await accountId(f.a, '1200', 'Input VAT', 'asset');
  await accountId(f.a, '2000', 'Payables', 'liability');
  await accountId(f.a, '2200', 'Employee payables', 'liability');
  await accountId(f.b, '1100', 'Receivables', 'asset');
  await owner.query('SELECT add_commission_accounts($1)', [f.a.id]);
  customer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Steel', country: 'SA', vatNumber: '300000000000003', paymentTermsDays: 30 }));
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Agent Al Noor' }));
  employee = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name: 'Salim Sales' }));
});

const line = (over: Record<string, unknown> = {}) => ({ description: 'Steel beams', quantity: '2', unitPrice: '1000.00', accountId: f.a.sales, vatCode: 'standard' as const, ...over });
const draft = (lines = [line()], date = '2026-03-10', type: 'invoice' | 'bill' = 'invoice') => as(f.staff, (db) => S.saveDraft(db, f.a.id,
  { type, contactId: type === 'bill' ? supplier : customer, issueDate: date, dueDate: '2026-04-09', lines } as never));
const issue = (id: string) => as(f.staff, (db) => S.issueDocument(db, id));
const pay = (docId: string, amount: string, date = '2026-03-20') => as(f.staff, (db) => S.recordPayment(db, f.a.id,
  { direction: 'received', contactId: customer, date, amount, accountId: bank, allocations: [{ documentId: docId, amount }] }));
const get = (docId: string) => as(f.partner, (db) => C.getCommission(db, docId));
const entryLines = async (entryId: string) => (await owner.query(
  `SELECT a.code, l.debit::text, l.credit::text FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = $1 ORDER BY a.code`, [entryId])).rows;

describe('Setting a commission on a draft invoice', () => {
  it('keeps a percentage of the invoice before tax and shows what it comes to', async () => {
    const id = await draft();   // 2 x 1,000.00 = 2,000.00 before VAT
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: employee, basis: 'percent', rate: '5' }));
    expect(await get(id)).toMatchObject({ payeeId: employee, payeeName: 'Salim Sales', internal: true, basis: 'percent', rate: '5.00', status: 'pending', amount: '100.00' });
  });

  it('keeps a fixed amount for an outside agent', async () => {
    const id = await draft();
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: supplier, basis: 'fixed', amount: '250.00', note: 'Introduced the customer' }));
    expect(await get(id)).toMatchObject({ internal: false, basis: 'fixed', amount: '250.00', rate: null, note: 'Introduced the customer' });
  });

  it('can be changed and removed while the invoice is a draft; there is only one per invoice', async () => {
    const id = await draft();
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: employee, basis: 'percent', rate: '5' }));
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: supplier, basis: 'percent', rate: '2.5' }));
    expect(await get(id)).toMatchObject({ payeeId: supplier, rate: '2.50', amount: '50.00' });
    expect((await owner.query('SELECT count(*)::int AS n FROM document_commissions WHERE document_id = $1', [id])).rows[0].n).toBe(1);
    await as(f.staff, (db) => C.removeCommission(db, id));
    expect(await get(id)).toBeNull();
  });

  it('follows the invoice when its lines change (the amount is worked out from the current total)', async () => {
    const id = await draft();
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: employee, basis: 'percent', rate: '10' }));
    await as(f.staff, (db) => S.saveDraft(db, f.a.id, { type: 'invoice', contactId: customer, issueDate: '2026-03-10', dueDate: '2026-04-09', lines: [line({ quantity: '5' })] } as never, id));
    expect((await get(id))!.amount).toBe('500.00');
  });

  it('refuses a rate of 0 or more than 100, a missing person, a fixed amount of 0 or more than the invoice, and a customer-only contact', async () => {
    const id = await draft();
    const tryIt = (i: C.CommissionInput) => as(f.staff, (db) => C.saveCommission(db, id, i));
    await expect(tryIt({ payeeId: employee, basis: 'percent', rate: '0' })).rejects.toMatchObject({ key: 'err.commissionRate' });
    await expect(tryIt({ payeeId: employee, basis: 'percent', rate: '100.01' })).rejects.toMatchObject({ key: 'err.commissionRate' });
    await expect(tryIt({ payeeId: employee, basis: 'percent', rate: 'abc' })).rejects.toMatchObject({ key: 'err.commissionRate' });
    await expect(tryIt({ basis: 'percent', rate: '5' })).rejects.toMatchObject({ key: 'err.commissionPayee' });
    await expect(tryIt({ payeeId: employee, basis: 'fixed', amount: '0' })).rejects.toMatchObject({ key: 'err.commissionAmount' });
    await expect(tryIt({ payeeId: employee, basis: 'fixed', amount: '2000.01' })).rejects.toMatchObject({ key: 'err.commissionAmount' });
    await expect(tryIt({ payeeId: employee, basis: 'fixed', amount: '10.001' })).rejects.toMatchObject({ key: 'err.amountFormat' });
    await expect(tryIt({ payeeId: customer, basis: 'percent', rate: '5' })).rejects.toMatchObject({ key: 'err.commissionPayee' });
    await expect(tryIt({ payeeId: employee, basis: 'weight', rate: '5' })).rejects.toMatchObject({ key: 'err.commissionBasis' });
  });

  it('is for sales invoices only: not a bill, not a quotation, not a credit note', async () => {
    const bill = await draft([line({ accountId: f.a.rent })], '2026-03-10', 'bill');
    await expect(as(f.staff, (db) => C.saveCommission(db, bill, { payeeId: employee, basis: 'percent', rate: '5' }))).rejects.toMatchObject({ key: 'err.commissionInvoiceOnly' });
    const q = await as(f.staff, (db) => S.saveDraft(db, f.a.id, { type: 'quotation', contactId: customer, issueDate: '2026-03-10', lines: [line()] } as never));
    await expect(as(f.staff, (db) => C.saveCommission(db, q, { payeeId: employee, basis: 'percent', rate: '5' }))).rejects.toMatchObject({ key: 'err.commissionInvoiceOnly' });
  });

  it('cannot be set, changed or removed once the invoice is issued', async () => {
    const id = await draft();
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: employee, basis: 'percent', rate: '5' }));
    await issue(id);
    await expect(as(f.staff, (db) => C.saveCommission(db, id, { payeeId: employee, basis: 'percent', rate: '6' }))).rejects.toMatchObject({ key: 'err.commissionLocked' });
    await expect(as(f.staff, (db) => C.removeCommission(db, id))).rejects.toMatchObject({ key: 'err.commissionLocked' });
    expect((await get(id))!.rate).toBe('5.00');
    const other = await issue(await draft()).then(async () => (await owner.query(`SELECT id FROM documents WHERE company_id = $1 AND status = 'issued' ORDER BY created_at DESC LIMIT 1`, [f.a.id])).rows[0].id as string);
    await expect(as(f.staff, (db) => C.saveCommission(db, other, { payeeId: employee, basis: 'percent', rate: '5' }))).rejects.toMatchObject({ key: 'err.commissionLocked' });
  });

  it('is removed with the draft when the draft is deleted', async () => {
    const id = await draft();
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: employee, basis: 'percent', rate: '5' }));
    await as(f.staff, (db) => S.deleteDraft(db, id));
    expect((await owner.query('SELECT count(*)::int AS n FROM document_commissions WHERE document_id = $1', [id])).rows[0].n).toBe(0);
  });
});

const issueDay = async (docId: string) => (await owner.query('SELECT issue_date::text AS d FROM documents WHERE id = $1', [docId])).rows[0].d as string;
const commissionEntries = async (docId: string) => (await owner.query(`SELECT count(*)::int AS n FROM journal_entries WHERE source_type = 'commission' AND source_id = $1`, [docId])).rows[0].n as number;

describe('Earning: when the tax invoice is issued', () => {
  it('posts nothing on the draft, then Dr 5230 Commission expense / Cr 2260 Commissions payable the moment the invoice is issued', async () => {
    const id = await draft();   // total 2,300.00 with VAT; commission 5% of 2,000.00 = 100.00
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: employee, basis: 'percent', rate: '5' }));
    expect((await get(id))).toMatchObject({ status: 'pending', earnedEntryId: null });
    expect(await commissionEntries(id)).toBe(0);
    await issue(id);
    const c = (await get(id))!;
    expect(c).toMatchObject({ status: 'earned', amount: '100.00', earnedOn: await issueDay(id) });
    expect(await entryLines(c.earnedEntryId!)).toEqual([
      { code: '2260', debit: '0.00', credit: '100.00' },
      { code: '5230', debit: '100.00', credit: '0.00' },
    ]);
  });

  it('is booked at issue whether or not the customer ever pays, and paying or voiding the customer payment changes nothing', async () => {
    const id = await draft();
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: employee, basis: 'percent', rate: '5' }));
    await issue(id);
    const before = (await get(id))!;
    const pid = await pay(id, '1000.00');
    await pay(id, '1300.00', '2026-03-25');
    expect(await get(id)).toMatchObject({ status: 'earned', amount: '100.00', earnedEntryId: before.earnedEntryId });
    await as(f.staff, (db) => S.voidPayment(db, pid, '2026-03-28'));
    expect(await get(id)).toMatchObject({ status: 'earned', amount: '100.00', earnedEntryId: before.earnedEntryId });
    expect(await commissionEntries(id)).toBe(1);   // no reversal, no second entry
  });

  it('is earned once only', async () => {
    const id = await draft();
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: employee, basis: 'fixed', amount: '40.00' }));
    await issue(id);
    await as(f.staff, (db) => C.earnOnIssue(db, id));
    await as(f.staff, (db) => C.earnOutstanding(db, f.a.id));
    expect(await commissionEntries(id)).toBe(1);
  });

  it('is worked out in exact money, rounded half up to the halala', async () => {
    const id = await draft([line({ quantity: '1', unitPrice: '333.33' })]);   // 333.33 x 2.5% = 8.33325
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: employee, basis: 'percent', rate: '2.5' }));
    await issue(id);
    expect((await get(id))!).toMatchObject({ status: 'earned', amount: '8.33' });
    const id2 = await draft([line({ quantity: '1', unitPrice: '100.10' })]);   // 100.10 x 2.5% = 2.5025
    await as(f.staff, (db) => C.saveCommission(db, id2, { payeeId: employee, basis: 'percent', rate: '2.5' }));
    await issue(id2);
    expect((await get(id2))!.amount).toBe('2.50');
    const id3 = await draft([line({ quantity: '1', unitPrice: '100.30' })]);   // 100.30 x 2.5% = 2.5075 -> 2.51
    await as(f.staff, (db) => C.saveCommission(db, id3, { payeeId: employee, basis: 'percent', rate: '2.5' }));
    await issue(id3);
    expect((await get(id3))!.amount).toBe('2.51');
  });

  it('keeps the amount it was earned at; not even the owner role can change it, and it cannot be deleted', async () => {
    const id = await draft();
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: employee, basis: 'percent', rate: '5' }));
    await issue(id);
    const c = (await get(id))!;
    expect(c.amount).toBe('100.00');
    await expect(owner.query(`UPDATE document_commissions SET amount = 1 WHERE id = $1`, [c.id])).rejects.toThrow();
    await expect(as(f.staff, (db) => db.query(`UPDATE document_commissions SET rate = 9 WHERE id = $1`, [c.id]))).rejects.toThrow();
    await expect(as(f.staff, (db) => db.query(`DELETE FROM document_commissions WHERE id = $1`, [c.id]))).rejects.toThrow();
  });

  it('is on the cost centre of the invoice line, so the cost follows the job or vehicle', async () => {
    const cc = (await owner.query(`INSERT INTO cost_centres (company_id, kind, name) VALUES ($1, 'project', 'Commission job') RETURNING id`, [f.a.id])).rows[0].id as string;
    const id = await draft([line({ costCentreId: cc })]);
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: employee, basis: 'percent', rate: '5' }));
    await issue(id);
    const c = (await get(id))!;
    const row = (await owner.query(`SELECT cost_centre_id FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = $1 AND a.code = '5230'`, [c.earnedEntryId])).rows[0];
    expect(row.cost_centre_id).toBe(cc);
  });

  it('is not booked on an invoice that has no commission', async () => {
    const id = await draft();
    await issue(id);
    expect(await get(id)).toBeNull();
    expect(await commissionEntries(id)).toBe(0);
  });

  it('is cancelled, with nothing booked, when a percentage of a tiny invoice rounds to nothing', async () => {
    const id = await draft([line({ quantity: '1', unitPrice: '0.10' })]);   // 0.10 x 1% = 0.001
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: employee, basis: 'percent', rate: '1' }));
    await issue(id);
    expect(await get(id)).toMatchObject({ status: 'cancelled' });
    expect(await commissionEntries(id)).toBe(0);
  });

  it('never creates a credit note or any other document: issuing the invoice adds only the invoice', async () => {
    const before = (await owner.query(`SELECT count(*)::int AS n FROM documents WHERE company_id = $1`, [f.a.id])).rows[0].n as number;
    const id = await draft();
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: employee, basis: 'percent', rate: '5' }));
    await issue(id);
    const after = (await owner.query(`SELECT count(*)::int AS n FROM documents WHERE company_id = $1`, [f.a.id])).rows[0].n as number;
    expect(after - before).toBe(1);
    expect((await owner.query(`SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND type IN ('credit_note','debit_note') AND reference = (SELECT number FROM documents WHERE id = $2)`, [f.a.id, id])).rows[0].n).toBe(0);
  });

  it('does not touch the invoice itself: its own entry, totals and receivable are the same with or without a commission', async () => {
    const withC = await draft();
    const without = await draft();
    await as(f.staff, (db) => C.saveCommission(db, withC, { payeeId: employee, basis: 'percent', rate: '5' }));
    await issue(withC); await issue(without);
    const totals = async (id: string) => (await owner.query(`SELECT net_total::text AS n, vat_total::text AS v, gross_total::text AS g FROM documents WHERE id = $1`, [id])).rows[0];
    expect(await totals(withC)).toEqual(await totals(without));
    const invoiceEntry = async (id: string) => (await owner.query(
      `SELECT a.code, sum(l.debit)::text AS dr, sum(l.credit)::text AS cr FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id JOIN accounts a ON a.id = l.account_id
       WHERE e.source_type = 'document' AND e.source_id = $1 GROUP BY a.code ORDER BY a.code`, [id])).rows;
    expect(await invoiceEntry(withC)).toEqual(await invoiceEntry(without));
  });

  it('is booked by the catch-up for an invoice that was issued before commissions were booked at issue', async () => {
    const id = await draft();
    await issue(id);
    // an invoice issued under the old rule: its commission was set while it was a draft and is still waiting
    await owner.query('ALTER TABLE document_commissions DISABLE TRIGGER document_commissions_before');
    try {
      await owner.query(`INSERT INTO document_commissions (company_id, document_id, payee_id, basis, rate) VALUES ($1, $2, $3, 'percent', 5)`, [f.a.id, id, employee]);
    } finally { await owner.query('ALTER TABLE document_commissions ENABLE TRIGGER document_commissions_before'); }
    expect(await get(id)).toMatchObject({ status: 'pending' });
    const n = await as(f.staff, (db) => C.earnOutstanding(db, f.a.id, '2026-12-10'));
    expect(n).toBeGreaterThanOrEqual(1);
    expect(await get(id)).toMatchObject({ status: 'earned', amount: '100.00', earnedOn: '2026-12-10' });
    expect(await commissionEntries(id)).toBe(1);
    expect(await as(f.staff, (db) => C.earnOutstanding(db, f.a.id, '2026-12-10'))).toBe(0);   // nothing left to book
  });
});

describe('Paying the person', () => {
  async function earned(rate = '5') {
    const id = await draft();
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: supplier, basis: 'percent', rate }));
    await issue(id);
    return (await get(id))!;
  }

  it('posts Dr 2260 / Cr bank for exactly what was earned: the payable goes down and the cash goes down', async () => {
    const c = await earned();
    const bal = async (code: string) => Number((await owner.query(
      `SELECT coalesce(sum(l.debit) - sum(l.credit), 0)::text AS b FROM journal_lines l JOIN accounts a ON a.id = l.account_id JOIN journal_entries e ON e.id = l.entry_id
       WHERE a.company_id = $1 AND a.code = $2`, [f.a.id, code])).rows[0].b);
    const payableBefore = await bal('2260'); const cashBefore = await bal('1000');
    await as(f.staff, (db) => C.payCommission(db, c.id, { date: '2026-12-11', accountId: bank }));
    const p = (await get(c.documentId))!;
    expect(p).toMatchObject({ status: 'paid', paidOn: '2026-12-11' });
    expect(await entryLines(p.paidEntryId!)).toEqual([
      { code: '1000', debit: '0.00', credit: '100.00' },
      { code: '2260', debit: '100.00', credit: '0.00' },
    ]);
    expect(await bal('2260')).toBeCloseTo(payableBefore + 100, 2);   // the payable account is a credit balance: debiting it brings it nearer to nothing
    expect(await bal('1000')).toBeCloseTo(cashBefore - 100, 2);
  });

  it('refuses to pay twice, to pay one that is not earned, and to pay from an account that is not a bank or cash account', async () => {
    const c = await earned();
    await expect(as(f.staff, (db) => C.payCommission(db, c.id, { date: '2026-12-11', accountId: f.a.rent }))).rejects.toMatchObject({ key: 'err.bankAccount' });
    await as(f.staff, (db) => C.payCommission(db, c.id, { date: '2026-12-11', accountId: bank }));
    await expect(as(f.staff, (db) => C.payCommission(db, c.id, { date: '2026-12-12', accountId: bank }))).rejects.toMatchObject({ key: 'err.commissionNotPayable' });
    const id = await draft();
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: supplier, basis: 'percent', rate: '5' }));
    const notYet = (await get(id))!;   // still a draft: pending
    await expect(as(f.staff, (db) => C.payCommission(db, notYet.id, { date: '2026-12-12', accountId: bank }))).rejects.toMatchObject({ key: 'err.commissionNotPayable' });
  });

  it('is not affected by the customer paying or by a void of that payment', async () => {
    const id = await draft();
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: supplier, basis: 'percent', rate: '5' }));
    await issue(id);
    const c = (await get(id))!;
    await as(f.staff, (db) => C.payCommission(db, c.id, { date: '2026-12-11', accountId: bank }));
    const pid = await pay(id, '2300.00');
    await as(f.staff, (db) => S.voidPayment(db, pid, '2026-12-12'));
    expect((await get(id))!.status).toBe('paid');   // the money has gone; correct it with a journal, never silently
  });
});

describe('The list', () => {
  it('lists commissions with their invoice and person, filtered by status and person, with totals', async () => {
    const all = await as(f.partner, (db) => C.listCommissions(db, f.a.id, {}));
    expect(all.rows.length).toBeGreaterThan(3);
    expect(all.rows[0]).toMatchObject({ documentNumber: expect.anything(), payeeName: expect.any(String), status: expect.any(String) });
    const paid = await as(f.partner, (db) => C.listCommissions(db, f.a.id, { status: 'paid' }));
    expect(paid.rows.every((r) => r.status === 'paid')).toBe(true);
    const mine = await as(f.partner, (db) => C.listCommissions(db, f.a.id, { payeeId: employee }));
    expect(mine.rows.every((r) => r.payeeId === employee)).toBe(true);
    const sum = (rows: typeof all.rows, st: string) => rows.filter((r) => r.status === st).reduce((s, r) => s + Number(r.amount), 0);
    expect(Number(all.totals.earned)).toBeCloseTo(sum(all.rows, 'earned'), 2);
    expect(Number(all.totals.paid)).toBeCloseTo(sum(all.rows, 'paid'), 2);
  });

  it('lists who can be given a commission: staff and suppliers, not customers', async () => {
    const p = await as(f.staff, (db) => C.payees(db, f.a.id));
    expect(p.map((x) => x.id).sort()).toEqual([employee, supplier].sort());
    expect(p.find((x) => x.id === employee)!.internal).toBe(true);
  });
});

describe('Private: nothing leaves the company', () => {
  it('is not in the ZATCA invoice data, the printed document data, or the customer link', async () => {
    const withC = await draft();
    const without = await draft();
    await as(f.staff, (db) => C.saveCommission(db, withC, { payeeId: employee, basis: 'percent', rate: '5' }));
    await issue(withC); await issue(without);
    const json = async (id: string) => as(f.partner, async (db) => JSON.stringify(await S.getDocument(db, id)));
    expect(await json(withC)).not.toMatch(/commission/i);
    const data = async (id: string) => JSON.stringify((await as(f.partner, (db) => E.invoiceData(db, id, '00000000-0000-4000-8000-000000000000'))).data);
    expect(await data(withC)).not.toMatch(/commission/i);
    const publicFn = (await owner.query(`SELECT pg_get_functiondef('document_public(text)'::regprocedure) AS d`)).rows[0].d as string;
    expect(publicFn).not.toMatch(/commission/i);
  });

  it('has its own separation between companies, and is audited', async () => {
    const id = await draft();
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: employee, basis: 'percent', rate: '5' }));
    // the other company's people see nothing of it
    const seen = await as(f.partner, (db) => db.query('SELECT count(*)::int AS n FROM document_commissions WHERE company_id = $1', [f.b.id]));
    expect(seen.rows[0].n).toBe(0);
    await expect(as(f.partner, (db) => C.listCommissions(db, f.b.id, {}))).resolves.toMatchObject({ rows: [] });
    const row = (await owner.query('SELECT id FROM document_commissions WHERE document_id = $1', [id])).rows[0];
    const audit = await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE table_name = 'document_commissions' AND row_id = $1`, [row.id]);
    expect(audit.rows[0].n).toBeGreaterThan(0);
  });

  it('is behind the sales rule for roles: the routes are covered by the permission rules', () => {
    expect(hasRoleRule('GET', `/api/companies/${f.a.id}/commissions`)).toBe(true);
    expect(hasRoleRule('POST', `/api/documents/${f.a.id}/commission`)).toBe(true);
    expect(hasRoleRule('POST', `/api/commissions/${f.a.id}/pay`)).toBe(true);
  });
});

describe('The accounts', () => {
  it('are named in the chart: 2260 Commissions payable and 5230 Commission expense', () => {
    expect(SYSTEM_ACCOUNTS.commissionsPayable).toBe('2260');
    expect(SYSTEM_ACCOUNTS.commissionExpense).toBe('5230');
  });
  it('are added to every existing company by the migration, once', async () => {
    const r = await owner.query(`SELECT code, type FROM accounts WHERE company_id = $1 AND code IN ('2260','5230') ORDER BY code`, [f.a.id]);
    expect(r.rows).toEqual([{ code: '2260', type: 'liability' }, { code: '5230', type: 'expense' }]);
    await owner.query('SELECT add_commission_accounts($1)', [f.a.id]);
    expect((await owner.query(`SELECT count(*)::int AS n FROM accounts WHERE company_id = $1 AND code IN ('2260','5230')`, [f.a.id])).rows[0].n).toBe(2);
  });
});

describe('commission accounts function is not callable by the app role', () => {
  it('add_commission_accounts cannot be executed by the application role (it writes into any company)', async () => {
    const r = await owner.query(`SELECT has_function_privilege('nusuh_app', 'add_commission_accounts(uuid)', 'EXECUTE') AS can`);
    expect(r.rows[0].can).toBe(false);
  });
});
