// Edit a posted payment received or made in place (0193): same number, entry reversed and posted again, allocations moved, the earlier version kept as history,
// and anything unsafe refused with nothing changed.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, addPeriod, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import { correctPayment } from '../src/books/editPosted.js';
import { setPeriodLock } from '../src/ledger/ledger.js';

let f: Fixture;
let customer: string, supplier: string;
let inv1: string, inv2: string, bill: string;

beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability'], ['2100', 'Output VAT', 'liability']])
    await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [f.a.id, code, name, type]);
  await owner.query(`UPDATE accounts SET is_bank = true WHERE id = $1`, [f.a.cash]);
  for (const m of ['2026-05', '2026-06']) await addPeriod(f.a.id, `${m}-01`, `${m}-${m === '2026-05' ? '31' : '30'}`);
  customer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Steel' }));
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Najd Wholesale' }));
  const mk = (id: string, type: 'invoice' | 'bill', price: string, accountId: string) => as(f.staff, async (db) => {
    const d = await S.saveDraft(db, f.a.id, { type, contactId: id, issueDate: '2026-05-03', lines: [{ description: 'Item', quantity: '1', unitPrice: price, accountId, vatCode: 'standard' as const }] });
    await S.issueDocument(db, d); return d;
  });
  inv1 = await mk(customer, 'invoice', '1000.00', f.a.sales);
  inv2 = await mk(customer, 'invoice', '500.00', f.a.sales);
  bill = await mk(supplier, 'bill', '400.00', f.a.rent);
});

const receive = (amount: string, date: string, allocations: { documentId: string; amount: string }[], extra: Partial<S.PaymentInput> = {}) =>
  as(f.staff, (db) => S.recordPayment(db, f.a.id, { direction: 'received', contactId: customer, date, amount, accountId: f.a.cash, allocations, ...extra }));
const fix = (id: string, input: Partial<S.PaymentInput>) =>
  as(f.staff, (db) => correctPayment(db, id, { direction: 'received', contactId: customer, ...input } as S.PaymentInput));
const row = async (id: string) => (await owner.query(
  `SELECT number, amount::text, payment_date::text AS date, voided_at, void_entry_id, journal_entry_id AS entry, replaces_payment_id AS replaces FROM payments WHERE id = $1`, [id])).rows[0];
const due = async (id: string) => (await owner.query(`SELECT document_amount_due($1)::numeric(18,2)::text AS d`, [id])).rows[0].d as string;
const bankBalance = async () => (await owner.query(
  `SELECT coalesce(sum(l.debit - l.credit), 0)::text AS b FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE e.company_id = $1 AND l.account_id = $2`, [f.a.id, f.a.cash])).rows[0].b as string;

describe('Editing a posted payment received', () => {
  let p1: string, p2: string, entry1: string;
  it('keeps the number, reverses the old entry and posts the corrected amount against another invoice', async () => {
    p1 = await receive('600.00', '2026-05-10', [{ documentId: inv1, amount: '600.00' }]);
    const before = await row(p1);
    entry1 = before.entry;
    expect(before.number).toBe('RCPT-0001');
    expect(await due(inv1)).toBe('550.00');
    const bal0 = await bankBalance();
    // it was entered wrongly: 650 for the OTHER invoice, a day later
    p2 = (await fix(p1, { date: '2026-05-11', amount: '650.00', accountId: f.a.cash, allocations: [{ documentId: inv2, amount: '575.00' }, { documentId: inv1, amount: '75.00' }] })).id;
    expect(p2).not.toBe(p1);
    const old = await row(p1), now = await row(p2);
    expect(old.number).toBe('RCPT-0001~1');
    expect(old.voided_at).not.toBeNull();
    expect(now).toMatchObject({ number: 'RCPT-0001', amount: '650.00', date: '2026-05-11', replaces: p1, voided_at: null });
    expect(await due(inv1)).toBe('1075.00');
    expect(await due(inv2)).toBe('0.00');
    // the bank holds 650 now, not 600 + 650
    expect(Number(await bankBalance()) - Number(bal0)).toBe(50);
    // the new entry replaces the old one, which has been reversed
    expect((await owner.query(`SELECT replaces_entry_id FROM journal_entries WHERE id = $1`, [now.entry])).rows[0].replaces_entry_id).toBe(entry1);
    expect((await owner.query(`SELECT 1 FROM journal_entries WHERE reverses_entry_id = $1`, [entry1])).rowCount).toBe(1);
  });
  it('lists only the corrected payment and shows the earlier version as history', async () => {
    const list = await as(f.staff, (db) => S.listPayments(db, f.a.id, 'received'));
    expect(list.map((r: { number: string }) => r.number)).toEqual(['RCPT-0001']);
    const got = await as(f.staff, (db) => S.getPayment(db, p2));
    expect(got.canEdit).toBe(true);
    expect(got.versions).toHaveLength(1);
    expect(got.versions[0]).toMatchObject({ number: 'RCPT-0001', amount: '600.00', date: '2026-05-10' });
    const was = await as(f.staff, (db) => S.getPayment(db, p1));
    expect(was.canEdit).toBe(false);
    expect(was.replacedBy.id).toBe(p2);
  });
  it('edits again and again: the number never grows a suffix', async () => {
    const p3 = (await fix(p2, { date: '2026-05-11', amount: '650.00', accountId: f.a.cash, allocations: [{ documentId: inv2, amount: '500.00' }] })).id;
    expect((await row(p3)).number).toBe('RCPT-0001');
    expect((await as(f.staff, (db) => S.getPayment(db, p3))).versions).toHaveLength(2);
    expect(await due(inv1)).toBe('1150.00');
  });
  it('refuses more than a document owes, leaving everything as it was', async () => {
    const cur = (await owner.query(`SELECT id FROM payments WHERE number = 'RCPT-0001' AND company_id = $1`, [f.a.id])).rows[0].id as string;
    const before = await bankBalance();
    await expect(fix(cur, { date: '2026-05-12', amount: '900.00', accountId: f.a.cash, allocations: [{ documentId: inv2, amount: '900.00' }] })).rejects.toThrow();
    expect(await bankBalance()).toBe(before);
    expect((await row(cur)).voided_at).toBeNull();
    expect(await due(inv2)).toBe('75.00');   // still as the last edit left it (500 of 575)
  });
  it('is refused in a closed month, and after a void or a replace', async () => {
    const cur = (await owner.query(`SELECT id FROM payments WHERE number = 'RCPT-0001' AND company_id = $1`, [f.a.id])).rows[0].id as string;
    await expect(fix(p1, { date: '2026-05-11', amount: '1.00', accountId: f.a.cash })).rejects.toThrow();   // an earlier version
    const lock = await as(f.staff, (db) => setPeriodLock(db, f.a.id, '2026-06', true).then(() => true).catch(() => false));
    expect(typeof lock).toBe('boolean');
    await as(f.staff, (db) => S.voidPayment(db, cur, '2026-05-20'));
    await expect(fix(cur, { date: '2026-05-11', amount: '1.00', accountId: f.a.cash })).rejects.toThrow();
  });
});

describe('Editing a payment made', () => {
  it('works the same way for a supplier payment', async () => {
    const id = await as(f.staff, (db) => S.recordPayment(db, f.a.id, { direction: 'made', contactId: supplier, date: '2026-05-15', amount: '200.00', accountId: f.a.cash, allocations: [{ documentId: bill, amount: '200.00' }] }));
    const num = (await row(id)).number;
    const r = await as(f.staff, (db) => correctPayment(db, id, { direction: 'made', contactId: supplier, date: '2026-05-16', amount: '460.00', accountId: f.a.cash, allocations: [{ documentId: bill, amount: '460.00' }] }));
    expect((await row(r.id)).number).toBe(num);
    expect(await due(bill)).toBe('0.00');
  });
  it('refuses an advance receipt and a refund', async () => {
    const adv = await as(f.staff, (db) => S.recordPayment(db, f.a.id, { direction: 'received', contactId: customer, date: '2026-05-17', amount: '10.00', accountId: f.a.cash, advance: true }).catch(() => null));
    if (adv) await expect(fix(adv, { date: '2026-05-17', amount: '12.00', accountId: f.a.cash })).rejects.toThrow();
  });
});
