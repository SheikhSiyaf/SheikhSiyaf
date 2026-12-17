// Bad debts, phase 1 (db/migrations/0175, src/books/writeOffService.ts): writing off an amount against a customer's issued invoices.
// Dr Bad debts / Cr Receivables (the customer on the receivables line), the invoice's amount due falls by it, the VAT inside it is kept
// per invoice for the later VAT relief (nothing is claimed here), and a write-off is never edited: a mistake is reversed, a payment that
// arrives later is recorded as a recovery.
import { describe, it, expect, beforeAll } from 'vitest';
import { addPeriod, as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as W from '../src/books/writeOffService.js';
import * as L from '../src/books/ledgerService.js';
import { setPeriodLock } from '../src/ledger/ledger.js';

let f: Fixture, customer: string, other: string, supplier: string, bad: string, recv: string;
const code = async (co: string, c: string) => (await owner.query('SELECT id FROM accounts WHERE company_id = $1 AND code = $2', [co, c])).rows[0].id as string;
const bal = async (co: string, c: string) => (await owner.query(`SELECT coalesce(sum(l.debit - l.credit), 0)::numeric(18,2)::text AS b FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.company_id = $1 AND a.code = $2`, [co, c])).rows[0].b as string;
const due = async (inv: string) => (await owner.query('SELECT document_amount_due($1)::numeric(18,2)::text AS d', [inv])).rows[0].d as string;
const lines = async (entryId: string) => (await owner.query(`SELECT a.code, l.debit::text AS d, l.credit::text AS c, l.contact_id AS contact FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = $1 ORDER BY a.code`, [entryId])).rows as { code: string; d: string; c: string; contact: string | null }[];

/** An issued invoice with 15% VAT: price is the net. */
async function invoice(contact: string, price: string, issueDate = '2026-12-02', dueDate = '2026-12-10'): Promise<string> {
  const id = await as(f.partner, (db) => S.saveDraft(db, f.a.id, { type: 'invoice', contactId: contact, issueDate, dueDate,
    lines: [{ description: 'Steel', quantity: '1', unitPrice: price, accountId: f.a.sales, vatCode: 'standard' }] } as never));
  await as(f.partner, (db) => S.issueDocument(db, id));
  return id;
}
const writeOff = (x: Partial<W.WriteOffInput>) => as(f.partner, (db) => W.recordWriteOff(db, f.a.id, { contactId: customer, date: '2026-12-15', reason: 'insolvent', ...x }));

beforeAll(async () => {
  f = await seed();
  for (const [c, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability'], ['2100', 'Output VAT', 'liability'], ['5450', 'Bad debts', 'expense']])
    for (const co of [f.a.id, f.b.id]) await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [co, c, name, type]);
  bad = await code(f.a.id, '5450'); recv = await code(f.a.id, '1100');
  customer = await as(f.partner, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Slow Payer Trading', country: 'SA' }));
  other = await as(f.partner, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Another Customer', country: 'SA' }));
  supplier = await as(f.partner, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'A Supplier' }));
});

describe('Writing off a whole invoice', () => {
  let inv: string, wo: string;
  it('posts Dr Bad debts / Cr Receivables with the customer on the receivables line, and the invoice owes nothing', async () => {
    inv = await invoice(customer, '1000.00');                                            // 1,000 + 150 VAT = 1,150
    expect(await due(inv)).toBe('1150.00');
    const before = await bal(f.a.id, '1100');
    wo = await writeOff({ allocations: [{ documentId: inv, amount: '1150.00' }] });
    const w = await as(f.partner, (db) => W.getWriteOff(db, wo));
    expect(w).toMatchObject({ number: 'WO-0001', amount: '1150.00', reason: 'insolvent', contactId: customer, status: 'posted' });
    expect(await lines(w.journalEntryId)).toEqual([{ code: '1100', d: '0.00', c: '1150.00', contact: customer }, { code: '5450', d: '1150.00', c: '0.00', contact: null }]);
    expect(await due(inv)).toBe('0.00');
    expect(await bal(f.a.id, '1100')).toBe((Number(before) - 1150).toFixed(2));
    expect(await bal(f.a.id, '2100')).toBe('-150.00');                                    // the output VAT stays declared: nothing is claimed here
  });
  it('keeps the VAT inside the amount for the invoice, for the relief that comes later', async () => {
    const w = await as(f.partner, (db) => W.getWriteOff(db, wo));
    expect(w.vatAmount).toBe('150.00');
    expect(w.allocations).toEqual([expect.objectContaining({ documentId: inv, amount: '1150.00', vatAmount: '150.00' })]);
  });
  it('is no longer open on the customer: not in the open invoices, not in the ageing, and the statement shows it as a credit', async () => {
    expect((await as(f.partner, (db) => S.openDocuments(db, f.a.id, customer, 'received'))).map((d: { id: string }) => d.id)).not.toContain(inv);
    const aged = await as(f.partner, (db) => S.aged(db, f.a.id, 'sales', '2026-12-17'));
    expect(aged.rows.find((r) => r.contactId === customer)).toBeUndefined();
    const led = await as(f.partner, (db) => L.contactLedger(db, f.a.id, customer, '2026-12-01', '2026-12-31'));
    expect(led.rows.some((r: { credit: string; memo: string | null }) => r.credit === '1150.00' && /WO-0001/.test(String(r.memo)))).toBe(true);
    expect(led.closing).toBe('0.00');
  });
  it('shows on the invoice, so the screen can say it was written off', async () => {
    const list = await as(f.partner, (db) => W.writeOffsOfDocument(db, inv));
    expect(list).toEqual([expect.objectContaining({ id: wo, number: 'WO-0001', amount: '1150.00', reversed: false })]);
  });
});

describe('A part of an invoice', () => {
  let inv: string;
  it('leaves the rest open, and the VAT share is pro rata', async () => {
    inv = await invoice(other, '2000.00');                                              // 2,000 + 300 VAT = 2,300
    const w = await as(f.partner, async (db) => W.getWriteOff(db, await W.recordWriteOff(db, f.a.id, { contactId: other, date: '2026-12-15', reason: 'settlement', allocations: [{ documentId: inv, amount: '1000.00' }] })));
    expect(await due(inv)).toBe('1300.00');
    expect(w.vatAmount).toBe('130.43');                                                 // 1,000 x 300 / 2,300
    const open = await as(f.partner, (db) => S.openDocuments(db, f.a.id, other, 'received'));
    expect(open.find((d: { id: string }) => d.id === inv)).toBeTruthy();
  });
  it('the rest written off later brings the VAT recorded to exactly the VAT of the invoice', async () => {
    const w = await as(f.partner, async (db) => W.getWriteOff(db, await W.recordWriteOff(db, f.a.id, { contactId: other, date: '2026-12-16', reason: 'uneconomic', allocations: [{ documentId: inv, amount: '1300.00' }] })));
    expect(w.vatAmount).toBe('169.57');
    expect(await due(inv)).toBe('0.00');
    const total = (await owner.query(`SELECT sum(a.vat_amount)::text AS v FROM write_off_allocations a WHERE a.document_id = $1`, [inv])).rows[0].v;
    expect(total).toBe('300.00');
  });
  it('is refused when it is more than the invoice still owes, or not a proper amount', async () => {
    const inv2 = await invoice(other, '100.00');
    await expect(writeOff({ contactId: other, allocations: [{ documentId: inv2, amount: '115.01' }] })).rejects.toThrow(/owes|more than/i);
    await expect(writeOff({ contactId: other, allocations: [{ documentId: inv2, amount: '0' }] })).rejects.toThrow();
    await expect(writeOff({ contactId: other, allocations: [{ documentId: inv2, amount: '1.234' }] })).rejects.toThrow(/2 decimals|numbers/i);
    await expect(writeOff({ contactId: other, allocations: [] })).rejects.toThrow();
    expect(await due(inv2)).toBe('115.00');
  });
});

describe('An amount from the customer is spread over the oldest invoices first', () => {
  it('takes the oldest due date first and stops at the amount', async () => {
    const c = await as(f.partner, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Spread Customer', country: 'SA' }));
    const newer = await invoice(c, '600.00', '2026-12-05', '2026-12-20');               // 690 due 20 Dec
    const older = await invoice(c, '400.00', '2026-12-01', '2026-12-05');               // 460 due 5 Dec
    const id = await writeOff({ contactId: c, amount: '800.00' });
    const w = await as(f.partner, (db) => W.getWriteOff(db, id));
    expect(w.allocations.map((a: { documentId: string; amount: string }) => [a.documentId, a.amount])).toEqual([[older, '460.00'], [newer, '340.00']]);
    expect(await due(older)).toBe('0.00');
    expect(await due(newer)).toBe('350.00');
    expect(w.amount).toBe('800.00');
  });
  it('is refused when it is more than the customer owes in all', async () => {
    const c = await as(f.partner, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Small Debt', country: 'SA' }));
    await invoice(c, '100.00');
    await expect(writeOff({ contactId: c, amount: '116.00' })).rejects.toThrow(/owes|more than/i);
  });
  it('lists the open invoices a write-off can take, oldest due first, with the VAT inside what is open', async () => {
    const c = await as(f.partner, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Listed Customer', country: 'SA' }));
    const a = await invoice(c, '200.00', '2026-12-03', '2026-12-04');
    const b = await invoice(c, '100.00', '2026-12-01', '2026-12-02');
    const open = await as(f.partner, (db) => W.openForWriteOff(db, f.a.id, c));
    expect(open.map((d: { id: string }) => d.id)).toEqual([b, a]);
    expect(open[0]).toMatchObject({ amountDue: '115.00', vatInDue: '15.00' });
  });
});

describe('What can be written off', () => {
  it('only a customer: not a supplier, and not another customer\'s invoice', async () => {
    const inv = await invoice(customer, '50.00');
    await expect(writeOff({ contactId: supplier, allocations: [{ documentId: inv, amount: '10.00' }] })).rejects.toThrow(/customer/i);
    await expect(writeOff({ contactId: other, allocations: [{ documentId: inv, amount: '10.00' }] })).rejects.toThrow(/customer|invoice/i);
  });
  it('only an issued invoice: not a draft, a quotation or a bill', async () => {
    const draft = await as(f.partner, (db) => S.saveDraft(db, f.a.id, { type: 'invoice', contactId: customer, issueDate: '2026-12-02',
      lines: [{ description: 'x', quantity: '1', unitPrice: '10.00', accountId: f.a.sales, vatCode: 'standard' }] } as never));
    await expect(writeOff({ allocations: [{ documentId: draft, amount: '5.00' }] })).rejects.toThrow(/issued invoice|owes|invoice/i);
    const quote = await as(f.partner, (db) => S.saveDraft(db, f.a.id, { type: 'quotation', contactId: customer, issueDate: '2026-12-02',
      lines: [{ description: 'x', quantity: '1', unitPrice: '10.00', accountId: f.a.sales, vatCode: 'standard' }] } as never));
    await expect(writeOff({ allocations: [{ documentId: quote, amount: '5.00' }] })).rejects.toThrow();
  });
  it('not an invoice in another currency (phase 1 handles the company\'s own currency)', async () => {
    const inv = await invoice(customer, '70.00');
    await owner.query(`UPDATE documents SET currency = 'USD' WHERE id = $1`, [inv]).catch(() => undefined);
    const row = (await owner.query('SELECT currency FROM documents WHERE id = $1', [inv])).rows[0];
    if (row.currency) await expect(writeOff({ allocations: [{ documentId: inv, amount: '10.00' }] })).rejects.toThrow(/currency/i);
  });
  it('not before the invoice was issued, and not in a locked period', async () => {
    const inv = await invoice(customer, '80.00', '2026-11-05', '2026-11-10');
    await expect(writeOff({ date: '2026-11-01', allocations: [{ documentId: inv, amount: '10.00' }] })).rejects.toThrow(/before|issued/i);
    await addPeriod(f.a.id, '2026-11-01', '2026-11-30');
    await as(f.partner, (db) => setPeriodLock(db, f.a.id, '2026-11-01', true));
    await expect(writeOff({ date: '2026-11-20', allocations: [{ documentId: inv, amount: '10.00' }] })).rejects.toThrow(/locked/i);
    await as(f.partner, (db) => setPeriodLock(db, f.a.id, '2026-11-01', false));
    expect(await due(inv)).toBe('92.00');
  });
  it('not in the future, and the reason has to be one of the list (and "other" needs a note)', async () => {
    const inv = await invoice(customer, '30.00');
    await expect(writeOff({ date: '2999-01-01', allocations: [{ documentId: inv, amount: '5.00' }] })).rejects.toThrow(/future|date/i);
    await expect(writeOff({ reason: 'felt like it', allocations: [{ documentId: inv, amount: '5.00' }] })).rejects.toThrow(/reason/i);
    await expect(writeOff({ reason: '', allocations: [{ documentId: inv, amount: '5.00' }] })).rejects.toThrow(/reason/i);
    await expect(writeOff({ reason: 'other', allocations: [{ documentId: inv, amount: '5.00' }] })).rejects.toThrow(/note|explain/i);
    const ok = await writeOff({ reason: 'other', note: 'Customer closed down, owner untraceable', allocations: [{ documentId: inv, amount: '5.00' }] });
    expect((await as(f.partner, (db) => W.getWriteOff(db, ok))).note).toBe('Customer closed down, owner untraceable');
  });
  it('goes to the expense account chosen, or "Bad debts", and the cost centre chosen, the invoice\'s own, or Head office', async () => {
    const other5 = await code(f.a.id, '5000').catch(() => null);
    const inv = await invoice(customer, '40.00');
    const a = await writeOff({ costCentreId: f.a.branch1, allocations: [{ documentId: inv, amount: '10.00' }] });
    const ea = await as(f.partner, (db) => W.getWriteOff(db, a));
    const cc = (await owner.query(`SELECT cost_centre_id AS cc FROM journal_lines WHERE entry_id = $1 AND account_id = $2`, [ea.journalEntryId, bad])).rows[0].cc;
    expect(cc).toBe(f.a.branch1);
    const b = await writeOff({ allocations: [{ documentId: inv, amount: '10.00' }] });
    const eb = await as(f.partner, (db) => W.getWriteOff(db, b));
    expect((await owner.query(`SELECT cost_centre_id AS cc FROM journal_lines WHERE entry_id = $1 AND account_id = $2`, [eb.journalEntryId, bad])).rows[0].cc).toBe(f.a.headOffice);
    if (other5) await expect(writeOff({ expenseAccountId: recv, allocations: [{ documentId: inv, amount: '1.00' }] })).rejects.toThrow(/expense/i);
  });
});

describe('Dates follow the company\'s own day, not the server\'s', () => {
  it('lets an invoice issued today in the company\'s timezone be written off today, and still refuses a date after it', async () => {
    // Kiritimati is UTC+14: for most of the day it is already "tomorrow" there. The server's own UTC day would call a write-off dated that day a future date,
    // or one dated before the invoice (which is issued on the company's day). In Riyadh the same happens between midnight and 3 am.
    const was = (await owner.query('SELECT timezone FROM companies WHERE id = $1', [f.a.id])).rows[0].timezone as string | null;
    await owner.query(`UPDATE companies SET timezone = 'Pacific/Kiritimati' WHERE id = $1`, [f.a.id]);
    try {
      const day = (await owner.query(`SELECT (now() AT TIME ZONE 'Pacific/Kiritimati')::date::text AS d`)).rows[0].d as string;
      const nextDay = (await owner.query(`SELECT ((now() AT TIME ZONE 'Pacific/Kiritimati')::date + 1)::text AS d`)).rows[0].d as string;
      const inv = await invoice(customer, '10.00', day, day);
      const id = await writeOff({ date: day, allocations: [{ documentId: inv, amount: '11.50' }] });
      expect((await as(f.partner, (db) => W.getWriteOff(db, id))).date).toBe(day);
      const inv2 = await invoice(customer, '10.00', day, day);
      await expect(writeOff({ date: nextDay, allocations: [{ documentId: inv2, amount: '11.50' }] })).rejects.toThrow(/future/i);
    } finally {
      await owner.query('UPDATE companies SET timezone = $2 WHERE id = $1', [f.a.id, was]);
    }
  });
});

describe('Reversing a write-off', () => {
  it('brings the invoice back and posts the reverse entry, once', async () => {
    const inv = await invoice(customer, '500.00');
    const id = await writeOff({ allocations: [{ documentId: inv, amount: '575.00' }] });
    expect(await due(inv)).toBe('0.00');
    await as(f.partner, (db) => W.reverseWriteOff(db, id, '2026-12-16', 'Written off by mistake'));
    expect(await due(inv)).toBe('575.00');
    const w = await as(f.partner, (db) => W.getWriteOff(db, id));
    expect(w).toMatchObject({ status: 'reversed', reverseReason: 'Written off by mistake' });
    expect((await lines(w.reverseEntryId)).find((l: { code: string }) => l.code === '1100')).toMatchObject({ d: '575.00' });
    await expect(as(f.partner, (db) => W.reverseWriteOff(db, id, '2026-12-16', 'Again'))).rejects.toThrow(/already/i);
    await expect(as(f.partner, (db) => W.reverseWriteOff(db, id, '2026-12-16', ''))).rejects.toThrow();
    // the invoice can be written off again, and a reversed write-off no longer counts towards the VAT recorded
    const again = await writeOff({ allocations: [{ documentId: inv, amount: '575.00' }] });
    expect((await as(f.partner, (db) => W.getWriteOff(db, again))).vatAmount).toBe('75.00');
  });
  it('is not something the Journal can reverse on its own: it is undone from the write-off', async () => {
    const inv = await invoice(customer, '60.00');
    const id = await writeOff({ allocations: [{ documentId: inv, amount: '69.00' }] });
    const w = await as(f.partner, (db) => W.getWriteOff(db, id));
    await expect(as(f.partner, (db) => L.reverseFromJournal(db, w.journalEntryId, '2026-12-16'))).rejects.toThrow(/cannot be reversed from the Journal/);
    expect(await due(inv)).toBe('0.00');
  });
});

describe('Recovering something written off', () => {
  let inv: string, id: string, rec: string;
  it('is Dr bank / Cr Bad debts, never above what was written off', async () => {
    inv = await invoice(customer, '200.00');
    id = await writeOff({ allocations: [{ documentId: inv, amount: '230.00' }] });
    rec = await as(f.partner, (db) => W.recordRecovery(db, id, { date: '2026-12-16', amount: '100.00', accountId: f.a.cash, reference: 'Cheque 7781' }));
    const w = await as(f.partner, (db) => W.getWriteOff(db, id));
    expect(w.recovered).toBe('100.00');
    const r = w.recoveries[0];
    expect(r).toMatchObject({ id: rec, amount: '100.00', number: 'WR-0001', voided: false });
    const l = await lines((await owner.query('SELECT journal_entry_id AS e FROM write_off_recoveries WHERE id = $1', [rec])).rows[0].e);
    expect(l).toEqual([{ code: '1000', d: '100.00', c: '0.00', contact: null }, { code: '5450', d: '0.00', c: '100.00', contact: null }]);
    expect(await due(inv)).toBe('0.00');                                                 // the invoice stays closed
    await expect(as(f.partner, (db) => W.recordRecovery(db, id, { date: '2026-12-16', amount: '130.01', accountId: f.a.cash }))).rejects.toThrow(/more than|left/i);
    await as(f.partner, (db) => W.recordRecovery(db, id, { date: '2026-12-16', amount: '130.00', accountId: f.a.cash }));
    expect((await as(f.partner, (db) => W.getWriteOff(db, id))).recovered).toBe('230.00');
  });
  it('stops the write-off being reversed while it stands, and a recovery can be voided', async () => {
    await expect(as(f.partner, (db) => W.reverseWriteOff(db, id, '2026-12-16', 'Mistake'))).rejects.toThrow(/recover/i);
    await as(f.partner, (db) => W.voidRecovery(db, rec, '2026-12-17'));
    const w = await as(f.partner, (db) => W.getWriteOff(db, id));
    expect(w.recovered).toBe('130.00');
    expect(w.recoveries.find((r: { id: string }) => r.id === rec)).toMatchObject({ voided: true });
    await expect(as(f.partner, (db) => W.voidRecovery(db, rec, '2026-12-17'))).rejects.toThrow(/already/i);
  });
  it('is not recorded on a write-off that has been reversed, or into a bank account that is not an asset', async () => {
    const inv2 = await invoice(customer, '10.00');
    const id2 = await writeOff({ allocations: [{ documentId: inv2, amount: '11.50' }] });
    await expect(as(f.partner, (db) => W.recordRecovery(db, id2, { date: '2026-12-16', amount: '1.00', accountId: bad }))).rejects.toThrow(/bank|cash|account/i);
    await as(f.partner, (db) => W.reverseWriteOff(db, id2, '2026-12-16', 'Mistake'));
    await expect(as(f.partner, (db) => W.recordRecovery(db, id2, { date: '2026-12-16', amount: '1.00', accountId: f.a.cash }))).rejects.toThrow(/reversed/i);
  });
});

describe('Who can see and do it, and what the database keeps', () => {
  it('a write-off is invisible to another company, and a viewer cannot make one', async () => {
    const inv = await invoice(customer, '20.00');
    const id = await writeOff({ allocations: [{ documentId: inv, amount: '23.00' }] });
    await expect(as(f.b.clientAccountant, (db) => W.getWriteOff(db, id))).rejects.toThrow(/not found/i);
    expect(await as(f.b.clientAccountant, (db) => W.listWriteOffs(db, f.a.id, {}))).toEqual([]);
    const inv2 = await invoice(customer, '20.00');
    await expect(as(f.a.clientViewer, (db) => W.recordWriteOff(db, f.a.id, { contactId: customer, date: '2026-12-15', reason: 'insolvent', allocations: [{ documentId: inv2, amount: '1.00' }] }))).rejects.toThrow();
  });
  it('is written to the audit log with the person who made it', async () => {
    const inv = await invoice(customer, '25.00');
    const id = await writeOff({ allocations: [{ documentId: inv, amount: '28.75' }] });
    const rows = (await owner.query(`SELECT action, user_id FROM audit_log WHERE table_name = 'write_offs' AND row_id = $1`, [id])).rows;
    expect(rows).toEqual([{ action: 'insert', user_id: f.partner }]);
    expect((await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE table_name = 'write_off_allocations' AND company_id = $1`, [f.a.id])).rows[0].n).toBeGreaterThan(0);
  });
  it('is never edited or deleted, and the database refuses an allocation that is more than the invoice owes or a write-off that does not match its entry', async () => {
    const inv = await invoice(customer, '15.00');
    const id = await writeOff({ allocations: [{ documentId: inv, amount: '17.25' }] });
    await expect(owner.query(`UPDATE write_offs SET amount = 1 WHERE id = $1`, [id])).rejects.toThrow(/never edited|reverse/i);
    await expect(owner.query(`DELETE FROM write_offs WHERE id = $1`, [id])).rejects.toThrow(/never deleted|reverse/i);
    await expect(owner.query(`UPDATE write_off_allocations SET amount = 1 WHERE write_off_id = $1`, [id])).rejects.toThrow();
    await expect(owner.query(`DELETE FROM write_off_allocations WHERE write_off_id = $1`, [id])).rejects.toThrow();
    const w = await as(f.partner, (db) => W.getWriteOff(db, id));
    const inv2 = await invoice(customer, '15.00');
    // a hand-made row against an invoice that owes less than the amount
    await expect(owner.query(`INSERT INTO write_off_allocations (id, write_off_id, company_id, document_id, amount, vat_amount) VALUES (gen_random_uuid(), $1, $2, $3, 99999, 0)`, [id, f.a.id, inv2])).rejects.toThrow();
    // a write-off whose amount is not what its entry posted
    await expect(owner.query(`INSERT INTO write_offs (id, company_id, number, contact_id, write_off_date, reason, amount, vat_amount, expense_account_id, journal_entry_id) VALUES (gen_random_uuid(), $1, 'WO-9999', $2, '2026-12-15', 'insolvent', 5, 0, $3, $4)`, [f.a.id, customer, bad, w.journalEntryId])).rejects.toThrow();
  });
  it('the amount due on an invoice agrees in both currencies of the due functions', async () => {
    const inv = await invoice(customer, '90.00');
    await writeOff({ allocations: [{ documentId: inv, amount: '50.00' }] });
    const r = (await owner.query('SELECT document_amount_due($1)::numeric(18,2)::text AS a, document_fx_due($1)::numeric(18,2)::text AS f', [inv])).rows[0];
    expect(r).toEqual({ a: '53.50', f: '53.50' });
  });
  it('the ledger and the ageing agree after write-offs: receivables equals what the open invoices owe', async () => {
    const aged = await as(f.partner, (db) => S.aged(db, f.a.id, 'sales', '2026-12-31'));
    const total = aged.rows.reduce((s: number, r: { total: string }) => s + Number(r.total), 0).toFixed(2);
    expect(await bal(f.a.id, '1100')).toBe(total);
  });
});
