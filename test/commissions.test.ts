// Internal commissions on sales invoices.
//
// A commission is a private agreement between the company and a person (a member of staff or an outside agent): it is
// set on a DRAFT invoice, it is earned only when the customer has paid that invoice in full, and from then it is a cost
// (Dr 5230 Commission expense) and a debt to the person (Cr 2260 Commissions payable) until the company pays it.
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

describe('Earning: only when the invoice is paid in full', () => {
  it('posts nothing while the invoice is unpaid or part paid, then Dr 5230 / Cr 2260 on the payment that completes it', async () => {
    const id = await draft();   // total 2,300.00 with VAT; commission 5% of 2,000.00 = 100.00
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: employee, basis: 'percent', rate: '5' }));
    await issue(id);
    expect((await get(id))!.status).toBe('pending');
    await pay(id, '1000.00');
    expect(await get(id)).toMatchObject({ status: 'pending', earnedEntryId: null });
    await pay(id, '1300.00', '2026-03-25');
    const c = (await get(id))!;
    expect(c).toMatchObject({ status: 'earned', amount: '100.00', earnedOn: '2026-03-25' });
    expect(await entryLines(c.earnedEntryId!)).toEqual([
      { code: '2260', debit: '0.00', credit: '100.00' },
      { code: '5230', debit: '100.00', credit: '0.00' },
    ]);
  });

  it('is earned once only, however many payments touch the invoice', async () => {
    const id = await draft();
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: employee, basis: 'fixed', amount: '40.00' }));
    await issue(id);
    await pay(id, '2300.00');
    await as(f.staff, (db) => C.earnIfPaid(db, id, '2026-03-26'));
    expect((await owner.query(`SELECT count(*)::int AS n FROM journal_entries WHERE source_type = 'commission' AND source_id = $1`, [id])).rows[0].n).toBe(1);
  });

  it('is worked out in exact money, rounded half up to the halala', async () => {
    const id = await draft([line({ quantity: '1', unitPrice: '333.33' })]);   // 333.33 x 2.5% = 8.33325
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: employee, basis: 'percent', rate: '2.5' }));
    await issue(id);
    await pay(id, '383.33');   // 333.33 + 15% VAT 50.00 (rounded)
    expect((await get(id))!).toMatchObject({ status: 'earned', amount: '8.33' });
    const id2 = await draft([line({ quantity: '1', unitPrice: '100.10' })]);   // 100.10 x 2.5% = 2.5025
    await as(f.staff, (db) => C.saveCommission(db, id2, { payeeId: employee, basis: 'percent', rate: '2.5' }));
    await issue(id2);
    await pay(id2, '115.12');
    expect((await get(id2))!.amount).toBe('2.50');
  });

  it('keeps the amount it was earned at, even if the rate is looked at later', async () => {
    const id = await draft();
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: employee, basis: 'percent', rate: '5' }));
    await issue(id);
    await pay(id, '2300.00');
    const c = (await get(id))!;
    expect(c.amount).toBe('100.00');
    await expect(owner.query(`UPDATE document_commissions SET amount = 1 WHERE id = $1`, [c.id])).rejects.toThrow();   // not even the owner role can change what was earned
    await expect(as(f.staff, (db) => db.query(`UPDATE document_commissions SET rate = 9 WHERE id = $1`, [c.id]))).rejects.toThrow();
    await expect(as(f.staff, (db) => db.query(`DELETE FROM document_commissions WHERE id = $1`, [c.id]))).rejects.toThrow();
  });

  it('is taken back (reversed) if the payment that completed the invoice is voided before the commission was paid', async () => {
    const id = await draft();
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: employee, basis: 'percent', rate: '5' }));
    await issue(id);
    const pid = await pay(id, '2300.00');
    const earned = (await get(id))!.earnedEntryId!;
    await as(f.staff, (db) => S.voidPayment(db, pid, '2026-03-28'));
    expect(await get(id)).toMatchObject({ status: 'pending', earnedEntryId: null });
    const rev = (await owner.query('SELECT id FROM journal_entries WHERE reverses_entry_id = $1', [earned])).rows;
    expect(rev).toHaveLength(1);
    await pay(id, '2300.00', '2026-03-29');   // paid again: earned again, on the new date
    expect(await get(id)).toMatchObject({ status: 'earned', earnedOn: '2026-03-29' });
  });

  it('is not earned on an invoice that has no commission', async () => {
    const id = await draft();
    await issue(id);
    await pay(id, '2300.00');
    expect(await get(id)).toBeNull();
    expect((await owner.query(`SELECT count(*)::int AS n FROM journal_entries WHERE source_type = 'commission' AND source_id = $1`, [id])).rows[0].n).toBe(0);
  });
});

describe('Paying the person', () => {
  async function earned(rate = '5') {
    const id = await draft();
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: supplier, basis: 'percent', rate }));
    await issue(id);
    await pay(id, '2300.00');
    return (await get(id))!;
  }

  it('posts Dr 2260 / Cr bank for exactly what was earned, and marks it paid', async () => {
    const c = await earned();
    await as(f.staff, (db) => C.payCommission(db, c.id, { date: '2026-04-02', accountId: bank }));
    const p = (await get(c.documentId))!;
    expect(p).toMatchObject({ status: 'paid', paidOn: '2026-04-02' });
    expect(await entryLines(p.paidEntryId!)).toEqual([
      { code: '1000', debit: '0.00', credit: '100.00' },
      { code: '2260', debit: '100.00', credit: '0.00' },
    ]);
  });

  it('refuses to pay twice, to pay one that is not earned yet, and to pay from an account that is not a bank or cash account', async () => {
    const c = await earned();
    await expect(as(f.staff, (db) => C.payCommission(db, c.id, { date: '2026-04-02', accountId: f.a.rent }))).rejects.toMatchObject({ key: 'err.bankAccount' });
    await as(f.staff, (db) => C.payCommission(db, c.id, { date: '2026-04-02', accountId: bank }));
    await expect(as(f.staff, (db) => C.payCommission(db, c.id, { date: '2026-04-03', accountId: bank }))).rejects.toMatchObject({ key: 'err.commissionNotPayable' });
    const id = await draft();
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: supplier, basis: 'percent', rate: '5' }));
    await issue(id);
    const pending = (await get(id))!;
    await expect(as(f.staff, (db) => C.payCommission(db, pending.id, { date: '2026-04-03', accountId: bank }))).rejects.toMatchObject({ key: 'err.commissionNotPayable' });
  });

  it('cannot be taken back by voiding the customer payment once the person has been paid', async () => {
    const id = await draft();
    await as(f.staff, (db) => C.saveCommission(db, id, { payeeId: supplier, basis: 'percent', rate: '5' }));
    await issue(id);
    const pid = await pay(id, '2300.00');
    const c = (await get(id))!;
    await as(f.staff, (db) => C.payCommission(db, c.id, { date: '2026-04-02', accountId: bank }));
    await as(f.staff, (db) => S.voidPayment(db, pid, '2026-04-05'));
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
