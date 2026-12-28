// Edit in place, part 2 (migration 0191, src/books/editPosted.ts): a sent quotation or purchase order is saved again under the same number and status
// (nothing is posted for either), and a recorded supplier credit is reversed and re-posted like a bill. Invoices, credit notes and debit notes stay locked.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import { correctDocument } from '../src/books/editPosted.js';
import { trialBalance } from '../src/ledger/ledger.js';
import { toMinor } from '../src/money.js';

let f: Fixture;
let supplier: string, customer: string;

beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability'], ['3000', 'Owner', 'equity'], ['1210', 'Prepaid expenses', 'asset']]) {
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4)`, [f.a.id, code, name, type]);
  }
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Sent Supplies' }));
  customer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Sent Customer' }));
});

const balanceOf = async (code: string) => {
  const tb = await as(f.partner, (db) => trialBalance(db, f.a.id, '2026-12-31'));
  const r = tb.find((x) => x.code === code);
  return r ? toMinor(r.debit) - toMinor(r.credit) : 0n;
};
const entries = async () => Number((await owner.query(`SELECT count(*) AS n FROM journal_entries WHERE company_id = $1`, [f.a.id])).rows[0].n);
const line = (over: Record<string, unknown> = {}) => ({ description: 'Pipe', quantity: '2', unitPrice: '50.00', accountId: f.a.rent, vatCode: 'standard' as const, ...over });
const sline = (over: Record<string, unknown> = {}) => line({ accountId: f.a.sales, ...over });
const doc = (id: string) => as(f.staff, (db) => S.getDocument(db, id));
const row = async (sql: string, p: unknown[]) => (await owner.query(sql, p)).rows[0];

const quotation = (status: 'sent' | 'accepted' | 'declined' | 'draft' = 'sent') => as(f.staff, async (db) => {
  const id = await S.saveDraft(db, f.a.id, { type: 'quotation', contactId: customer, reference: 'RFQ-1', issueDate: '2026-03-10', lines: [sline()] });
  if (status !== 'draft') await S.setQuotationStatus(db, id, status);
  return id;
});
const order = (status: 'sent' | 'received' | 'draft' = 'sent') => as(f.staff, async (db) => {
  const id = await S.saveDraft(db, f.a.id, { type: 'purchase_order', contactId: supplier, reference: 'PO-REQ', issueDate: '2026-03-10', lines: [line()] });
  if (status !== 'draft') await S.setQuotationStatus(db, id, status);
  return id;
});

describe('Editing a sent quotation', () => {
  it('saves the quotation itself: same id, same number, same status, the new lines and totals, the earlier version kept as history, nothing posted', async () => {
    const id = await quotation('accepted');
    const before = await doc(id);
    const posted = await entries();
    const r = await as(f.staff, (db) => correctDocument(db, id, { contactId: customer, reference: 'RFQ-1b', issueDate: '2026-03-11', notes: 'Revised', lines: [sline({ unitPrice: '80.00', quantity: '3' }), sline({ description: 'Fitting', quantity: '1', unitPrice: '10.00' })] }));
    expect(r.id).toBe(id);
    const after = await doc(id);
    expect(after.number).toBe(before.number);
    expect(after.status).toBe('accepted');
    expect(after.reference).toBe('RFQ-1b');
    expect(after.grossTotal).toBe('287.50');   // (3 x 80 + 10) = 250 net, 15% VAT
    expect(after.lines).toHaveLength(2);
    expect(await entries()).toBe(posted);   // a quotation posts nothing, before or after
    expect(after.versions).toHaveLength(1);
    expect(after.versions[0]).toMatchObject({ versionNo: 1, number: before.number, grossTotal: before.grossTotal, reference: 'RFQ-1' });
    expect(after.versions[0].lines).toHaveLength(1);
    const v = await row(`SELECT journal_entry_id, reversal_entry_id FROM document_versions WHERE document_id = $1`, [id]);
    expect(v).toEqual({ journal_entry_id: null, reversal_entry_id: null });
  });

  it('can be edited more than once, and a sent, accepted or declined quotation can each be edited', async () => {
    for (const status of ['sent', 'accepted', 'declined'] as const) {
      const id = await quotation(status);
      await as(f.staff, (db) => correctDocument(db, id, { contactId: customer, issueDate: '2026-03-10', lines: [sline({ unitPrice: '60.00' })] }));
      await as(f.staff, (db) => correctDocument(db, id, { contactId: customer, issueDate: '2026-03-10', lines: [sline({ unitPrice: '70.00' })] }));
      const d = await doc(id);
      expect(d.status).toBe(status);
      expect(d.versions).toHaveLength(2);
      expect(d.grossTotal).toBe('161.00');
    }
  });

  it('a draft is edited directly, and a quotation already turned into an invoice is refused with nothing changed', async () => {
    const draft = await quotation('draft');
    await expect(as(f.staff, (db) => correctDocument(db, draft, { contactId: customer, issueDate: '2026-03-10', lines: [sline()] }))).rejects.toThrow(/Edit the draft/);
    const id = await quotation('sent');
    await as(f.staff, (db) => S.convertQuotation(db, id));
    await expect(as(f.staff, (db) => correctDocument(db, id, { contactId: customer, issueDate: '2026-03-10', lines: [sline({ unitPrice: '1.00' })] }))).rejects.toThrow(/turned into an invoice/);
    const d = await doc(id);
    expect(d.status).toBe('invoiced');
    expect(d.versions).toHaveLength(0);
    expect(d.lines[0].unitPrice).toBe('50.00');
  });

  it('a refused edit leaves the quotation exactly as it was, including its history', async () => {
    const id = await quotation('sent');
    await expect(as(f.staff, (db) => correctDocument(db, id, { contactId: customer, issueDate: '2026-03-10', lines: [] }))).rejects.toThrow();
    await expect(as(f.staff, (db) => correctDocument(db, id, { contactId: supplier, issueDate: '2026-03-10', lines: [sline()] }))).rejects.toThrow(/customer or supplier/i);
    const d = await doc(id);
    expect(d.versions).toHaveLength(0);
    expect(d.grossTotal).toBe('115.00');
  });

  it('another company and a view-only user cannot edit it', async () => {
    const id = await quotation('sent');
    const input = { contactId: customer, issueDate: '2026-03-10', lines: [sline({ unitPrice: '1.00' })] };
    await expect(as(f.b.clientAccountant, (db) => correctDocument(db, id, input))).rejects.toThrow(/Not found/);
    await expect(as(f.a.clientViewer, (db) => correctDocument(db, id, input))).rejects.toThrow(/Not found|permission|row-level/i);
    expect((await doc(id)).grossTotal).toBe('115.00');
  });

  it('the database still refuses every other way of changing a sent quotation', async () => {
    const id = await quotation('sent');
    await expect(owner.query(`UPDATE documents SET notes = 'sneaky' WHERE id = $1`, [id])).rejects.toThrow(/cannot be changed|never changed/);
    await expect(owner.query(`DELETE FROM document_lines WHERE document_id = $1`, [id])).rejects.toThrow(/never changed|credit note/);
    // with the edit flag set, only the details may change: not the number, a move back to a draft, or the type
    for (const set of [`number = 'QUO-9999'`, `status = 'draft'`, `type = 'invoice'`]) {
      await expect(as(f.staff, async (db) => { await db.query(`SELECT begin_unposted_edit($1)`, [id]); await db.query(`UPDATE documents SET ${set} WHERE id = $1`, [id]); })).rejects.toThrow();
    }
    // the flag belongs to one document in one transaction: it opens nothing else
    const other = await quotation('sent');
    await expect(as(f.staff, async (db) => { await db.query(`SELECT begin_unposted_edit($1)`, [id]); await db.query(`UPDATE documents SET notes = 'x' WHERE id = $1`, [other]); })).rejects.toThrow(/cannot be changed/);
    expect((await doc(id)).versions).toHaveLength(0);
  });
});

describe('Editing a sent purchase order', () => {
  it('saves the order itself under the same number and status, and keeps the earlier version', async () => {
    for (const status of ['sent', 'received'] as const) {
      const id = await order(status);
      const before = await doc(id);
      const posted = await entries();
      await as(f.staff, (db) => correctDocument(db, id, { contactId: supplier, reference: 'PO-REQ', issueDate: '2026-03-10', lines: [line({ quantity: '10' })] }));
      const after = await doc(id);
      expect(after).toMatchObject({ number: before.number, status, grossTotal: '575.00' });
      expect(after.versions).toHaveLength(1);
      expect(after.versions[0].grossTotal).toBe('115.00');
      expect(await entries()).toBe(posted);
    }
  });

  it('is refused once it has been billed, and for a draft', async () => {
    const id = await order('sent');
    await as(f.staff, (db) => S.convertPurchaseOrder(db, id));
    await expect(as(f.staff, (db) => correctDocument(db, id, { contactId: supplier, issueDate: '2026-03-10', lines: [line()] }))).rejects.toThrow(/billed or cancelled/);
    const draft = await order('draft');
    await expect(as(f.staff, (db) => correctDocument(db, draft, { contactId: supplier, issueDate: '2026-03-10', lines: [line()] }))).rejects.toThrow(/Edit the draft/);
    const cancelled = await order('sent');
    await as(f.staff, (db) => S.setQuotationStatus(db, cancelled, 'cancelled'));
    await expect(as(f.staff, (db) => correctDocument(db, cancelled, { contactId: supplier, issueDate: '2026-03-10', lines: [line()] }))).rejects.toThrow(/billed or cancelled/);
  });
});

describe('Editing a recorded supplier credit', () => {
  const billAndCredit = () => as(f.staff, async (db) => {
    const bill = await S.saveDraft(db, f.a.id, { type: 'bill', contactId: supplier, reference: 'SUP-C1', issueDate: '2026-03-10', lines: [line()] });
    await S.issueDocument(db, bill);
    const credit = await S.createCredit(db, bill);
    await S.issueDocument(db, credit);
    return { bill, credit };
  });

  it('changes the credit itself: same id and number, the old entry reversed and the corrected one posted, so we owe the supplier the corrected amount', async () => {
    const start = await balanceOf('2000');
    const { bill, credit } = await billAndCredit();
    expect(await balanceOf('2000')).toBe(start);   // the credit cancelled the bill
    const before = await doc(credit);
    const r = await as(f.staff, (db) => correctDocument(db, credit, { contactId: supplier, reference: 'SUP-C1', issueDate: '2026-03-10', lines: [line({ quantity: '1' })] }));
    expect(r.id).toBe(credit);
    const after = await doc(credit);
    expect(after).toMatchObject({ number: before.number, status: 'issued', grossTotal: '57.50' });
    expect(after.versions).toHaveLength(1);
    expect(after.versions[0].grossTotal).toBe('115.00');
    expect(await balanceOf('2000')).toBe(start - 5750n);   // the bill's 115.00 less the corrected credit of 57.50
    const v = await row(`SELECT journal_entry_id, reversal_entry_id FROM document_versions WHERE document_id = $1`, [credit]);
    expect(v.journal_entry_id).not.toBeNull();
    expect(v.reversal_entry_id).not.toBeNull();
    expect((await doc(bill)).amountDue).toBe('57.50');
  });

  it('a credit larger than the bill is still refused, with the credit as it was', async () => {
    const { credit } = await billAndCredit();
    await expect(as(f.staff, (db) => correctDocument(db, credit, { contactId: supplier, reference: 'SUP-C1', issueDate: '2026-03-10', lines: [line({ quantity: '5' })] }))).rejects.toThrow(/cannot be more than/);
    const d = await doc(credit);
    expect(d).toMatchObject({ status: 'issued', grossTotal: '115.00' });
    expect(d.versions).toHaveLength(0);
  });
});

describe('Invoices, credit notes and debit notes stay locked', () => {
  it('are refused by the service with a plain message, and the database refuses to reopen them', async () => {
    const inv = await as(f.staff, async (db) => { const i = await S.saveDraft(db, f.a.id, { type: 'invoice', contactId: customer, issueDate: '2026-03-10', lines: [sline()] }); await S.issueDocument(db, i); return i; });
    const credit = await as(f.staff, async (db) => { const c = await S.createCredit(db, inv); await S.issueDocument(db, c); return c; });
    for (const d of [inv, credit]) {
      await expect(as(f.staff, (db) => correctDocument(db, d, { contactId: customer, issueDate: '2026-03-10', lines: [sline()] }))).rejects.toThrow(/never changed/);
      await expect(as(f.staff, (db) => db.query(`SELECT begin_unposted_edit($1)`, [d]))).rejects.toThrow(/Only a sent quotation or purchase order/);
      await expect(as(f.staff, (db) => db.query(`SELECT begin_document_edit($1, $1)`, [d]))).rejects.toThrow(/Only a recorded expense|original entry/);
    }
  });
});
