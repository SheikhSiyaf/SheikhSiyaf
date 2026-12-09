// The date rules for tax documents (src/books/dateRules.ts, migration 0104), tested with historical dates switched OFF, as in real use:
// the issue date of an invoice, credit note or debit note is set by the system; a future date is refused; the supply date is separate and may be
// earlier; a reminder shows when issuing is more than 15 days after the end of the supply month; supplier bills and opening documents keep their dates.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { as, owner, seed, addPeriod, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import { configureDateRules, lateIssue, shiftDue, localNow, isZatcaType, supplyMonthEnd } from '../src/books/dateRules.js';

describe('date rules (pure)', () => {
  it('only invoices, credit notes and debit notes are tax documents', () => {
    expect(['invoice', 'credit_note', 'debit_note'].every(isZatcaType)).toBe(true);
    expect(['bill', 'quotation', 'purchase_order', 'supplier_credit', 'expense'].some(isZatcaType)).toBe(false);
  });
  it('local time: Saudi Arabia is UTC+3, the UAE UTC+4; just before midnight UTC is already tomorrow there', () => {
    const at = new Date('2026-12-01T21:30:00Z');
    expect(localNow('SA', at)).toEqual({ date: '2026-12-02', time: '00:30:00' });
    expect(localNow('AE', at)).toEqual({ date: '2026-12-02', time: '01:30:00' });
  });
  it('the reminder: late only when issued more than 15 days after the end of the supply month', () => {
    expect(supplyMonthEnd({ supplyDate: '2026-03-20' })).toBe('2026-03-31');
    expect(supplyMonthEnd({ supplyFrom: '2026-02-10', supplyTo: '2026-03-05' })).toBe('2026-03-31');
    expect(lateIssue('2026-04-15', { supplyDate: '2026-03-20' })).toEqual({ late: false, supplyMonthEnd: '2026-03-31', days: 15 });
    expect(lateIssue('2026-04-16', { supplyDate: '2026-03-20' })).toEqual({ late: true, supplyMonthEnd: '2026-03-31', days: 16 });
    expect(lateIssue('2026-04-16', {})).toEqual({ late: false, supplyMonthEnd: null, days: 0 });
    expect(supplyMonthEnd({ supplyDate: '2028-02-03' })).toBe('2028-02-29');
  });
  it('moving the issue date keeps the same days of credit', () => {
    expect(shiftDue('2026-04-09', '2026-03-10', '2026-12-02')).toBe('2027-01-01');
    expect(shiftDue(null, '2026-03-10', '2026-12-02')).toBeNull();
  });
});

let f: Fixture;
let customer: string, supplier: string;
const day = (n: number) => new Date(Date.now() + n * 86_400_000 + 3 * 3600_000).toISOString().slice(0, 10);   // Saudi local date, n days from now
const lines = () => [{ description: 'Service', quantity: '1', unitPrice: '100.00', accountId: f.a.sales, vatCode: 'standard' as const }];
const row = async (id: string) => (await owner.query(`SELECT issue_date::text AS issue, due_date::text AS due, supply_date::text AS sd, supply_from::text AS sf, supply_to::text AS st, status FROM documents WHERE id = $1`, [id])).rows[0];

beforeAll(async () => {
  configureDateRules({ allowHistorical: false });
  f = await seed();
  await addPeriod(f.a.id, '2020-01-01', '2035-12-31');
  await owner.query(`UPDATE accounts SET is_bank = true WHERE id = $1`, [f.a.cash]);
  for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability'], ['5400', 'Purchases', 'expense']] as const)
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) SELECT $1,$2,$3,$4 WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE company_id = $1 AND code = $2)`, [f.a.id, code, name, type]);
  customer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Steel', country: 'SA', paymentTermsDays: 30 }));
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Riyadh Wholesale' }));
});
afterAll(() => configureDateRules({ allowHistorical: process.env.NUSUH_HISTORICAL_DATES === 'on' }));

describe('tax documents', () => {
  it('a draft invoice typed with an earlier date is stamped with today when it is issued, and the days of credit are kept', async () => {
    const id = await as(f.staff, async (db) => {
      const d = await S.saveDraft(db, f.a.id, { type: 'invoice', contactId: customer, issueDate: '2026-03-10', dueDate: '2026-04-09', lines: lines() });
      await S.issueDocument(db, d);
      return d;
    });
    const r = await row(id);
    expect(r.issue).toBe(day(0));
    expect(r.due).toBe(shiftDue('2026-04-09', '2026-03-10', day(0)));
    expect(r.status).toBe('issued');
  });
  it('a date in the future is refused', async () => {
    await expect(as(f.staff, (db) => S.saveDraft(db, f.a.id, { type: 'invoice', contactId: customer, issueDate: day(5), lines: lines() }))).rejects.toThrow(/future/i);
  });
  it('the supply date may be earlier than the issue date and is kept apart from it', async () => {
    const id = await as(f.staff, async (db) => {
      const d = await S.saveDraft(db, f.a.id, { type: 'invoice', contactId: customer, issueDate: day(0), supplyDate: '2026-01-20', lines: lines() });
      await S.issueDocument(db, d);
      return d;
    });
    const r = await row(id);
    expect([r.issue, r.sd]).toEqual([day(0), '2026-01-20']);
    const shown = await as(f.partner, (db) => S.getDocument(db, id));
    expect(shown.supplyDate).toBe('2026-01-20');
    expect(shown.dateRules.issueDateBySystem).toBe(true);
  });
  it('a supply period is saved with its two ends and must not end before it starts', async () => {
    const id = await as(f.staff, (db) => S.saveDraft(db, f.a.id, { type: 'invoice', contactId: customer, issueDate: day(0), supplyFrom: '2026-01-01', supplyTo: '2026-01-31', lines: lines() }));
    expect(await row(id)).toMatchObject({ sf: '2026-01-01', st: '2026-01-31' });
    await expect(as(f.staff, (db) => S.saveDraft(db, f.a.id, { type: 'invoice', contactId: customer, issueDate: day(0), supplyFrom: '2026-02-01', supplyTo: '2026-01-31', lines: lines() }))).rejects.toThrow(/supply period/i);
  });
  it('a draft whose supply month ended more than 15 days ago carries the late reminder; a recent one does not', async () => {
    const old = await as(f.staff, (db) => S.saveDraft(db, f.a.id, { type: 'invoice', contactId: customer, issueDate: day(0), supplyDate: '2026-01-20', lines: lines() }));
    const recent = await as(f.staff, (db) => S.saveDraft(db, f.a.id, { type: 'invoice', contactId: customer, issueDate: day(0), supplyDate: day(-1), lines: lines() }));
    expect((await as(f.partner, (db) => S.getDocument(db, old))).dateRules.late.late).toBe(true);
    expect((await as(f.partner, (db) => S.getDocument(db, recent))).dateRules.late.late).toBe(false);
  });
  it('a credit note is a tax document too: its date is the day it is issued', async () => {
    const inv = await as(f.staff, async (db) => { const d = await S.saveDraft(db, f.a.id, { type: 'invoice', contactId: customer, issueDate: day(0), lines: lines() }); await S.issueDocument(db, d); return d; });
    const cn = await as(f.staff, async (db) => {
      const d = await S.saveDraft(db, f.a.id, { type: 'credit_note', contactId: customer, issueDate: '2026-02-02', originalId: inv, lines: lines() });
      await S.issueDocument(db, d);
      return d;
    });
    expect((await row(cn)).issue).toBe(day(0));
  });
});

describe('what a draft tax document shows before it is issued', () => {
  it('today\'s date, not the day the draft was last saved, in the document and in the list; the due date moves the same way', async () => {
    const id = await as(f.staff, (db) => S.saveDraft(db, f.a.id, { type: 'invoice', contactId: customer, issueDate: day(0), dueDate: day(30), lines: lines() }));
    await owner.query(`UPDATE documents SET issue_date = '2026-03-10', due_date = '2026-04-09' WHERE id = $1`, [id]);   // a draft saved long ago
    const shown = await as(f.partner, (db) => S.getDocument(db, id));
    expect(shown.issueDate).toBe(day(0));
    expect(shown.dueDate).toBe(shiftDue('2026-04-09', '2026-03-10', day(0)));
    const inList = (await as(f.partner, (db) => S.listDocuments(db, f.a.id, 'invoice'))).find((r) => r.id === id)!;
    expect([inList.issueDate, inList.dueDate]).toEqual([day(0), shiftDue('2026-04-09', '2026-03-10', day(0))]);
    expect((await row(id)).issue).toBe('2026-03-10');   // only what is shown changes; the day is stamped when it is issued
    await as(f.staff, (db) => S.issueDocument(db, id));
    expect((await as(f.partner, (db) => S.getDocument(db, id))).issueDate).toBe(day(0));
    expect((await row(id)).issue).toBe(day(0));
  });
  it('a draft supplier bill keeps its own date on screen', async () => {
    const bill = await as(f.staff, (db) => S.saveDraft(db, f.a.id, { type: 'bill', contactId: supplier, issueDate: '2026-02-14', dueDate: '2026-03-14', reference: 'SUP-2', lines: [{ description: 'Goods', quantity: '1', unitPrice: '50.00', accountId: f.a.rent, vatCode: 'standard' as const }] }));
    expect((await as(f.partner, (db) => S.getDocument(db, bill))).issueDate).toBe('2026-02-14');
  });
});

describe('documents that keep their own dates', () => {
  it('a supplier bill keeps the date on the supplier\'s paper, even in the past', async () => {
    const id = await as(f.staff, async (db) => {
      const d = await S.saveDraft(db, f.a.id, { type: 'bill', contactId: supplier, issueDate: '2026-02-14', dueDate: '2026-03-14', reference: 'SUP-1', lines: [{ description: 'Goods', quantity: '1', unitPrice: '50.00', accountId: f.a.rent, vatCode: 'standard' as const }] });
      await S.issueDocument(db, d);
      return d;
    });
    expect((await row(id)).issue).toBe('2026-02-14');
  });
  it('a quotation keeps its typed date', async () => {
    const id = await as(f.staff, (db) => S.saveDraft(db, f.a.id, { type: 'quotation', contactId: customer, issueDate: '2026-02-01', lines: lines() }));
    expect((await row(id)).issue).toBe('2026-02-01');
  });
});
