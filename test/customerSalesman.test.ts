// A customer's salesman (db/migrations/0176, src/books/salesmanService.ts): chosen from existing staff on the CUSTOMER, never on the invoice;
// every invoice, debit note and credit note of that customer is recorded under the customer's salesman at that moment; when the salesman
// changes the unpaid documents move and the paid ones stay; receivables can be aged and listed per salesman; nothing is on the document.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as M from '../src/books/salesmanService.js';

let f: Fixture, ali: string, omar: string, outsider: string, customer: string, other: string, supplier: string;
const salesmanOf = async (doc: string) => (await owner.query('SELECT salesman_id AS s FROM document_salesmen WHERE document_id = $1', [doc])).rows[0]?.s as string | null | undefined;

async function invoice(contact: string, price: string, issue = true): Promise<string> {
  const id = await as(f.partner, (db) => S.saveDraft(db, f.a.id, { type: 'invoice', contactId: contact, issueDate: '2026-12-02', dueDate: '2026-12-10',
    lines: [{ description: 'Steel', quantity: '1', unitPrice: price, accountId: f.a.sales, vatCode: 'standard' }] } as never));
  if (issue) await as(f.partner, (db) => S.issueDocument(db, id));
  return id;
}
const pay = (contact: string, doc: string, amount: string) => as(f.partner, (db) => S.recordPayment(db, f.a.id,
  { direction: 'received', contactId: contact, date: '2026-12-05', amount, accountId: f.a.cash, allocations: [{ documentId: doc, amount }] }));

beforeAll(async () => {
  f = await seed();
  await owner.query('UPDATE accounts SET is_bank = true WHERE id = $1', [f.a.cash]);
  for (const [c, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability'], ['2100', 'Output VAT', 'liability'], ['3000', 'Opening balances', 'equity']] as const)
    for (const co of [f.a.id, f.b.id]) await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [co, c, name, type]);
  ali = await as(f.partner, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name: 'Ali Salesman', employeeNo: 'E1' }));
  omar = await as(f.partner, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name: 'Omar Salesman', employeeNo: 'E2' }));
  outsider = await as(f.partner, (db) => S.saveContact(db, f.b.id, { isEmployee: true, name: 'Other Company Staff', employeeNo: 'E9' }));
  customer = await as(f.partner, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Steel Buyer', salesmanId: ali } as never));
  other = await as(f.partner, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'No Salesman Trading' }));
  supplier = await as(f.partner, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'A Supplier' }));
});

describe('Choosing the salesman on the customer', () => {
  it('keeps the salesman chosen when the customer was made, and shows his name on the customer and in the customer list', async () => {
    expect((await as(f.partner, (db) => S.getContact(db, customer))).salesmanId).toBe(ali);
    const row = (await as(f.partner, (db) => S.listContacts(db, f.a.id, 'customer'))).find((c: { id: string }) => c.id === customer);
    expect(row).toMatchObject({ salesmanId: ali, salesmanName: 'Ali Salesman' });
    expect((await as(f.partner, (db) => S.getContact(db, other))).salesmanId).toBeNull();
  });
  it('refuses a salesman who is not staff, who is another company\'s, or on something that is not a customer', async () => {
    await expect(as(f.partner, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'X', salesmanId: supplier } as never))).rejects.toThrow(/staff/i);
    await expect(as(f.partner, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'X', salesmanId: outsider } as never))).rejects.toThrow(/staff|not found/i);
    await expect(as(f.partner, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Y', salesmanId: ali } as never))).rejects.toThrow(/customer/i);
  });
  it('refuses something that is not a salesman id, instead of failing inside the database', async () => {
    await expect(as(f.partner, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'X', salesmanId: 'not-an-id' } as never))).rejects.toThrow(/Choose the salesman/);
    await expect(as(f.partner, (db) => S.aged(db, f.a.id, 'sales', '2026-12-17', { salesmanId: 'not-an-id' }))).rejects.toThrow(/Choose the salesman/);
  });
  it('lists the staff a salesman can be chosen from', async () => {
    const list = await as(f.partner, (db) => M.listSalesmen(db, f.a.id));
    expect(list.map((s: { name: string }) => s.name)).toEqual(['Ali Salesman', 'Omar Salesman']);
  });
});

describe('Invoices follow the customer', () => {
  it('records the customer\'s salesman on every invoice, draft or issued, and none when the customer has none', async () => {
    const draft = await invoice(customer, '100.00', false), issued = await invoice(customer, '200.00'), none = await invoice(other, '50.00');
    expect(await salesmanOf(draft)).toBe(ali);
    expect(await salesmanOf(issued)).toBe(ali);
    expect(await salesmanOf(none)).toBeNull();
  });
  it('is not a field on the invoice: the document itself carries no salesman', async () => {
    const id = await invoice(customer, '10.00');
    expect(Object.keys(await as(f.partner, (db) => S.getDocument(db, id)))).not.toContain('salesmanId');
  });
  it('puts a credit note under the salesman of the invoice it credits', async () => {
    const inv = await invoice(customer, '300.00');
    const cn = await as(f.partner, (db) => S.saveDraft(db, f.a.id, { type: 'credit_note', contactId: customer, originalId: inv, issueDate: '2026-12-03',
      lines: [{ description: 'Steel', quantity: '1', unitPrice: '30.00', accountId: f.a.sales, vatCode: 'standard' }] } as never));
    expect(await salesmanOf(cn)).toBe(ali);
  });
  it('puts an opening balance, which does not come through the invoice screen, under the customer\'s salesman too', async () => {
    const id = await as(f.partner, (db) => S.addContactOpeningBalance(db, f.a.id, customer, { amount: '115.00', date: '2026-01-01' }));
    expect(await salesmanOf(id)).toBe(ali);
  });
  it('does not record a salesman on purchases', async () => {
    const bill = await as(f.partner, (db) => S.saveDraft(db, f.a.id, { type: 'bill', contactId: supplier, issueDate: '2026-12-02', dueDate: '2026-12-30',
      lines: [{ description: 'Steel', quantity: '1', unitPrice: '10.00', accountId: f.a.rent, vatCode: 'standard' }] } as never));
    expect(await salesmanOf(bill)).toBeUndefined();
  });
  it('moves a draft to the new customer\'s salesman when the draft is moved to another customer', async () => {
    const d = await invoice(customer, '10.00', false);
    await as(f.partner, (db) => S.saveDraft(db, f.a.id, { type: 'invoice', contactId: other, issueDate: '2026-12-02', dueDate: '2026-12-10',
      lines: [{ description: 'Steel', quantity: '1', unitPrice: '10.00', accountId: f.a.sales, vatCode: 'standard' }] } as never, d));
    expect(await salesmanOf(d)).toBeNull();
  });
});

describe('Changing a customer\'s salesman', () => {
  let paid: string, part: string, unpaid: string, draft: string, cn: string, big: string;
  beforeAll(async () => {
    big = await as(f.partner, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Moving Customer', salesmanId: ali } as never));
    paid = await invoice(big, '100.00');                                              // 115.00
    await pay(big, paid, '115.00');
    part = await invoice(big, '200.00');                                              // 230.00
    await pay(big, part, '100.00');
    unpaid = await invoice(big, '300.00');
    draft = await invoice(big, '40.00', false);
    cn = await as(f.partner, (db) => S.saveDraft(db, f.a.id, { type: 'credit_note', contactId: big, originalId: unpaid, issueDate: '2026-12-04',
      lines: [{ description: 'Steel', quantity: '1', unitPrice: '10.00', accountId: f.a.sales, vatCode: 'standard' }] } as never));
  });
  it('moves what is still owed and keeps what is paid, and says how many moved', async () => {
    const r = await as(f.partner, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Moving Customer', salesmanId: omar } as never, big));
    expect(r).toBe(big);
    expect(await salesmanOf(paid)).toBe(ali);                                         // paid: stays with the one who had it
    expect(await salesmanOf(part)).toBe(omar);                                        // part paid: still owed, moves
    expect(await salesmanOf(unpaid)).toBe(omar);
    expect(await salesmanOf(draft)).toBe(omar);
    expect(await salesmanOf(cn)).toBe(omar);                                          // the credit note follows its invoice
    expect((await as(f.partner, (db) => S.getContact(db, big))).salesmanId).toBe(omar);
  });
  it('records the change: who, when, from, to and how many documents moved', async () => {
    const log = await as(f.partner, (db) => M.salesmanChanges(db, f.a.id, big));
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ fromSalesmanId: ali, toSalesmanId: omar, fromName: 'Ali Salesman', toName: 'Omar Salesman', movedCount: 4 });
    expect(log[0].changedBy).toBeTruthy();
  });
  it('writes nothing when the salesman is left as it was', async () => {
    await as(f.partner, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Moving Customer renamed', salesmanId: omar } as never, big));
    expect(await as(f.partner, (db) => M.salesmanChanges(db, f.a.id, big))).toHaveLength(1);
  });
  it('lets a customer have no salesman again: what is owed has none, what is paid keeps its salesman', async () => {
    await as(f.partner, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Moving Customer', salesmanId: null } as never, big));
    expect(await salesmanOf(unpaid)).toBeNull();
    expect(await salesmanOf(paid)).toBe(ali);
    expect(await as(f.partner, (db) => M.salesmanChanges(db, f.a.id, big))).toHaveLength(2);
  });
  it('never touches a posted document or a journal entry', async () => {
    const before = (await owner.query(`SELECT count(*)::int AS n, coalesce(sum(debit),0)::text AS d FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE e.company_id = $1`, [f.a.id])).rows[0];
    await as(f.partner, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Moving Customer', salesmanId: ali } as never, big));
    const after = (await owner.query(`SELECT count(*)::int AS n, coalesce(sum(debit),0)::text AS d FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE e.company_id = $1`, [f.a.id])).rows[0];
    expect(after).toEqual(before);
  });
  it('never lets a record of a change be edited or deleted', async () => {
    await expect(owner.query('UPDATE contact_salesman_changes SET moved_count = 99')).rejects.toThrow(/never edited/i);
    await expect(owner.query('DELETE FROM contact_salesman_changes')).rejects.toThrow(/never edited/i);
  });
});

describe('Receivables by salesman', () => {
  let a1: string, o1: string, n1: string;
  beforeAll(async () => {
    const c1 = await as(f.partner, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Ali Account', salesmanId: ali } as never));
    const c2 = await as(f.partner, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Omar Account', salesmanId: omar } as never));
    const c3 = await as(f.partner, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Nobody Account' }));
    a1 = c1; o1 = c2; n1 = c3;
    await invoice(c1, '1000.00'); await invoice(c2, '2000.00'); await invoice(c3, '4000.00');
  });
  const names = (r: { rows: { name: string }[] }) => r.rows.map((x) => x.name);
  it('ages only one salesman\'s customers when asked', async () => {
    const r = await as(f.partner, (db) => S.aged(db, f.a.id, 'sales', '2026-12-17', { salesmanId: omar }));
    expect(names(r)).toContain('Omar Account');
    expect(names(r)).not.toContain('Ali Account');
    expect(names(r)).not.toContain('Nobody Account');
    const row = r.rows.find((x: { contactId: string }) => x.contactId === o1)!;
    expect(row.total).toBe('2300.00');
  });
  it('ages the customers with no salesman when asked', async () => {
    const r = await as(f.partner, (db) => S.aged(db, f.a.id, 'sales', '2026-12-17', { salesmanId: 'none' }));
    expect(names(r)).toContain('Nobody Account');
    expect(names(r)).not.toContain('Ali Account');
  });
  it('gives the whole company when no salesman is asked for, and a total per salesman that adds up to it', async () => {
    const all = await as(f.partner, (db) => S.aged(db, f.a.id, 'sales', '2026-12-17'));
    const by = await as(f.partner, (db) => M.receivablesBySalesman(db, f.a.id, '2026-12-17'));
    const sum = (rows: { total: string }[]) => rows.reduce((s, x) => s + Math.round(Number(x.total) * 100), 0);
    expect(sum(by.salesmen)).toBe(sum(all.rows));
    expect(by.salesmen.find((s: { salesmanId: string | null }) => s.salesmanId === ali)).toMatchObject({ name: 'Ali Salesman' });
    expect(by.salesmen.find((s: { salesmanId: string | null }) => s.salesmanId === null)).toBeDefined();
    expect(by.salesmen.find((s: { salesmanId: string | null }) => s.salesmanId === ali)!.customers.map((c: { name: string }) => c.name)).toContain('Ali Account');
  });
  it('lists the customers of one salesman, and the sales invoices still owed to him', async () => {
    const cs = await as(f.partner, (db) => S.listContacts(db, f.a.id, 'customer', '', undefined, { salesmanId: ali }));
    expect(cs.map((c: { id: string }) => c.id)).toContain(a1);
    expect(cs.map((c: { id: string }) => c.id)).not.toContain(o1);
    const docs = await as(f.partner, (db) => S.listDocuments(db, f.a.id, 'invoice', { status: 'unpaid', salesmanId: omar }));
    expect(docs.every((d: { contactId: string }) => d.contactId !== a1 && d.contactId !== n1)).toBe(true);
    expect(docs.length).toBeGreaterThan(0);
  });
});

describe('Keeping companies apart', () => {
  it('shows a user who is not assigned to a company nothing of that company\'s salesman records', async () => {
    const staffB = await as(f.partner, (db) => S.saveContact(db, f.b.id, { isEmployee: true, name: 'B Salesman', employeeNo: 'B1' }));
    const custB = await as(f.partner, (db) => S.saveContact(db, f.b.id, { isCustomer: true, name: 'B Customer', salesmanId: staffB } as never));
    await as(f.partner, (db) => S.saveDraft(db, f.b.id, { type: 'invoice', contactId: custB, issueDate: '2026-12-02', dueDate: '2026-12-10',
      lines: [{ description: 'Steel', quantity: '1', unitPrice: '10.00', accountId: f.b.sales, vatCode: 'standard' }] } as never));
    expect((await owner.query('SELECT count(*)::int AS n FROM document_salesmen WHERE company_id = $1', [f.b.id])).rows[0].n).toBeGreaterThan(0);
    for (const t of ['document_salesmen', 'contact_salesman_changes']) {
      const seen = await as(f.staff, (db) => db.query(`SELECT count(*)::int AS n FROM ${t} WHERE company_id = $1`, [f.b.id]));
      expect(seen.rows[0].n).toBe(0);
    }
  });
  it('refuses a salesman record that crosses companies', async () => {
    const inv = await invoice(customer, '5.00');
    await expect(owner.query('UPDATE document_salesmen SET salesman_id = $2 WHERE document_id = $1', [inv, outsider])).rejects.toThrow(/staff of this company/i);
  });
});

describe('Adding a salesman without the HR module', () => {
  it('makes a member of staff from a name, an Arabic name and a phone, who can then be chosen on a customer', async () => {
    const r = await as(f.partner, (db) => M.addSalesman(db, f.a.id, { name: '  Khalid   Al Harbi ', nameAr: 'خالد الحربي', phone: '+966 55 123 4567' }));
    expect(r).toMatchObject({ name: 'Khalid Al Harbi', nameAr: 'خالد الحربي' });
    const row = (await owner.query('SELECT is_employee, is_customer, is_supplier, job_title, status, phone FROM contacts WHERE id = $1', [r.id])).rows[0];
    expect(row).toEqual({ is_employee: true, is_customer: false, is_supplier: false, job_title: 'Salesman', status: 'active', phone: '+966 55 123 4567' });
    expect((await as(f.partner, (db) => M.listSalesmen(db, f.a.id))).map((x) => x.name)).toContain('Khalid Al Harbi');
    const cust = await as(f.partner, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Chosen By Khalid', salesmanId: r.id } as never));
    expect((await as(f.partner, (db) => S.getContact(db, cust))).salesmanId).toBe(r.id);
  });
  it('works in a company that has not switched the HR module on, and leaves no HR record behind', async () => {
    await owner.query(`UPDATE companies SET modules = array_remove(modules, 'HRM') WHERE id = $1`, [f.a.id]);
    const r = await as(f.partner, (db) => M.addSalesman(db, f.a.id, { name: 'Sami No HR' }));
    expect((await owner.query('SELECT count(*)::int AS n FROM employee_profiles WHERE contact_id = $1', [r.id])).rows[0].n).toBe(0);
    expect((await as(f.partner, (db) => M.listSalesmen(db, f.a.id))).some((x) => x.id === r.id)).toBe(true);
  });
  it('asks for a name, a sensible phone, and refuses someone who is already staff', async () => {
    await expect(as(f.partner, (db) => M.addSalesman(db, f.a.id, { name: '   ' }))).rejects.toThrow(/name/i);
    await expect(as(f.partner, (db) => M.addSalesman(db, f.a.id, { name: 'Bad Phone', phone: 'call me' }))).rejects.toThrow(/phone/i);
    await expect(as(f.partner, (db) => M.addSalesman(db, f.a.id, { name: 'ali salesman' }))).rejects.toThrow(/already/i);
  });
  it('adds to this company only: the same name in another company is a different person', async () => {
    const r = await as(f.partner, (db) => M.addSalesman(db, f.b.id, { name: 'Ali Salesman' }));
    expect((await owner.query('SELECT company_id FROM contacts WHERE id = $1', [r.id])).rows[0].company_id).toBe(f.b.id);
    expect((await as(f.partner, (db) => M.listSalesmen(db, f.a.id))).filter((x) => x.name === 'Ali Salesman')).toHaveLength(1);
  });
});

