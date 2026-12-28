// Edit a posted goods received (GRN) or goods delivered (GDN) note in place (0192): same number and id, the stock and the entry on 1300 Inventory are taken back
// and posted again in one transaction, the earlier version is kept as history, and anything unsafe is refused with nothing changed.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, addPeriod, type Fixture } from './helpers.js';
import * as I from '../src/books/inventoryService.js';
import * as S from '../src/books/documentsService.js';
import { editNote } from '../src/books/editPosted.js';
import { setPeriodLock } from '../src/ledger/ledger.js';

let f: Fixture;
let steel: string, bolts: string, supplier: string, customer: string;

beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1200', 'Input VAT', 'asset'], ['1300', 'Inventory', 'asset'], ['2000', 'Payables', 'liability'],
    ['2050', 'Goods received not yet billed', 'liability'], ['3000', 'Owner', 'equity'], ['1100', 'Receivables', 'asset']]) {
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4)`, [f.a.id, code, name, type]);
  }
  for (const m of ['2026-03', '2026-04']) await addPeriod(f.a.id, `${m}-01`, `${m}-${m === '2026-03' ? '31' : '30'}`);
  steel = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'ST-12', name: 'Steel beam 12m', unit: 'pcs', salePrice: '650.00' }));
  bolts = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'BL-10', name: 'Bolts M10 (box)', unit: 'box' }));
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Najd Wholesale' }));
  customer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Steel' }));
});

const item = (id: string) => as(f.staff, (db) => I.getItem(db, id));
const post = (type: 'grn' | 'gdn', date: string, lines: I.NoteLineInput[]) =>
  as(f.a.clientAccountant, async (db) => {
    const id = await I.saveNoteDraft(db, f.a.id, { type, date, contactId: type === 'grn' ? supplier : customer, lines });
    await I.postNote(db, id);
    return id;
  });
const edit = (id: string, type: 'grn' | 'gdn', date: string, lines: I.NoteLineInput[]) =>
  as(f.a.clientAccountant, (db) => editNote(db, id, { type, date, contactId: type === 'grn' ? supplier : customer, lines }));
const note = async (id: string) => (await owner.query(
  `SELECT status, number, total_value::text AS total, journal_entry_id AS entry, note_date::text AS date FROM stock_notes WHERE id = $1`, [id])).rows[0];
const inventoryBalance = async () => (await owner.query(
  `SELECT coalesce(sum(l.debit - l.credit), 0)::text AS b FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id JOIN accounts a ON a.id = l.account_id
    WHERE e.company_id = $1 AND a.code = '1300'`, [f.a.id])).rows[0].b as string;
const stockOf = async (id: string) => { const i = await item(id); return [i.qtyOnHand, i.valueOnHand]; };

describe('Editing a posted goods received note', () => {
  let grn: string, firstEntry: string;
  it('keeps its number and id, takes the old stock and entry back and posts the corrected one', async () => {
    grn = await post('grn', '2026-03-02', [{ itemId: steel, quantity: '10', unitCost: '400.00' }]);
    const before = await note(grn);
    firstEntry = before.entry;
    expect(before).toMatchObject({ status: 'posted', number: 'GRN-0001', total: '4000.00' });
    expect(await stockOf(steel)).toEqual(['10.000', '4000.00']);

    const r = await edit(grn, 'grn', '2026-03-02', [{ itemId: steel, quantity: '12', unitCost: '410.00' }]);
    expect(r.id).toBe(grn);
    const after = await note(grn);
    expect(after).toMatchObject({ status: 'posted', number: 'GRN-0001', total: '4920.00' });
    expect(after.entry).not.toBe(firstEntry);
    expect(await stockOf(steel)).toEqual(['12.000', '4920.00']);
    // the books agree with the stock: the original entry is reversed, the corrected one replaces it
    expect(await inventoryBalance()).toBe('4920.00');
    const e = (await owner.query(`SELECT replaces_entry_id AS r FROM journal_entries WHERE id = $1`, [after.entry])).rows[0];
    expect(e.r).toBe(firstEntry);
    expect((await owner.query(`SELECT 1 FROM journal_entries WHERE reverses_entry_id = $1`, [firstEntry])).rowCount).toBe(1);
  });

  it('keeps the earlier version as history and does not use up a number', async () => {
    const got = await as(f.a.clientAccountant, (db) => I.getNote(db, grn));
    expect(got.versions).toHaveLength(1);
    expect(got.versions[0]).toMatchObject({ versionNo: 1, number: 'GRN-0001', totalValue: '4000.00' });
    await edit(grn, 'grn', '2026-03-02', [{ itemId: steel, quantity: '12', unitCost: '410.00' }]);
    expect((await as(f.a.clientAccountant, (db) => I.getNote(db, grn))).versions).toHaveLength(2);
    const next = await post('grn', '2026-03-03', [{ itemId: bolts, quantity: '2', unitCost: '30.00' }]);
    expect((await note(next)).number).toBe('GRN-0002');
  });

  it('can change the item, the date and the supplier too', async () => {
    const id = await post('grn', '2026-03-04', [{ itemId: bolts, quantity: '1', unitCost: '10.00' }]);
    const num = (await note(id)).number;
    await edit(id, 'grn', '2026-03-06', [{ itemId: steel, quantity: '1', unitCost: '400.00' }]);
    expect(await note(id)).toMatchObject({ number: num, date: '2026-03-06', total: '400.00' });
    expect(await stockOf(bolts)).toEqual(['2.000', '60.00']);
    expect(await stockOf(steel)).toEqual(['13.000', '5320.00']);
  });
});

describe('Editing a posted goods delivered note', () => {
  it('re-issues at the current average cost under the same number', async () => {
    const before = await stockOf(steel);   // 13 pcs
    const g = await post('gdn', '2026-03-10', [{ itemId: steel, quantity: '3' }]);
    const n1 = await note(g);
    expect(n1.status).toBe('posted');
    const afterIssue = await stockOf(steel);
    expect(afterIssue[0]).toBe('10.000');
    await edit(g, 'gdn', '2026-03-10', [{ itemId: steel, quantity: '5' }]);
    const n2 = await note(g);
    expect(n2.number).toBe(n1.number);
    expect((await stockOf(steel))[0]).toBe('8.000');
    // delivering 5 of 13 at the original average takes the same share of the value
    expect(Number((await stockOf(steel))[1])).toBeCloseTo(Number(before[1]) * 8 / 13, 1);
    expect(await inventoryBalance()).toBe(String((Number(before[1]) * 8 / 13 + Number((await stockOf(bolts))[1])).toFixed(2)));
  });

  it('is refused when the warehouse does not hold enough for the new quantity, and nothing changes', async () => {
    const g = await post('gdn', '2026-03-11', [{ itemId: steel, quantity: '1' }]);
    const stock = await stockOf(steel);
    const entry = (await note(g)).entry;
    await expect(edit(g, 'gdn', '2026-03-11', [{ itemId: steel, quantity: '500' }])).rejects.toThrow(/Not enough stock/);
    expect(await stockOf(steel)).toEqual(stock);
    expect(await note(g)).toMatchObject({ status: 'posted', entry });
    expect((await as(f.a.clientAccountant, (db) => I.getNote(db, g))).versions).toHaveLength(0);
  });
});

describe('Refusals', () => {
  it('a receipt that has been partly delivered cannot be taken back', async () => {
    const r = await post('grn', '2026-03-12', [{ itemId: bolts, quantity: '4', unitCost: '20.00' }]);
    await post('gdn', '2026-03-13', [{ itemId: bolts, quantity: '5' }]);   // 6 boxes on hand, 5 delivered: 1 left of the 6
    const stock = await stockOf(bolts);
    const entry = (await note(r)).entry;
    await expect(edit(r, 'grn', '2026-03-12', [{ itemId: bolts, quantity: '4', unitCost: '25.00' }])).rejects.toThrow(/already been delivered or used/);
    expect(await stockOf(bolts)).toEqual(stock);
    expect(await note(r)).toMatchObject({ status: 'posted', entry });
  });

  it('a closed month is never changed', async () => {
    const id = await post('grn', '2026-04-02', [{ itemId: bolts, quantity: '1', unitCost: '11.00' }]);
    const stock = await stockOf(bolts);
    await as(f.partner, (db) => setPeriodLock(db, f.a.id, '2026-04-01', true));
    await expect(edit(id, 'grn', '2026-04-02', [{ itemId: bolts, quantity: '2', unitCost: '11.00' }])).rejects.toThrow(/locked|closed/i);
    await as(f.partner, (db) => setPeriodLock(db, f.a.id, '2026-04-01', false));
    expect(await stockOf(bolts)).toEqual(stock);
    expect((await note(id)).status).toBe('posted');
  });

  it('a draft is edited directly, not here', async () => {
    const d = await as(f.a.clientAccountant, (db) => I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-03-20', lines: [{ itemId: bolts, quantity: '1', unitCost: '5.00' }] }));
    await expect(edit(d, 'grn', '2026-03-20', [{ itemId: bolts, quantity: '1', unitCost: '5.00' }])).rejects.toThrow(/Only a posted goods note/);
  });

  it('another company\'s user cannot edit it (no such note for them)', async () => {
    const id = await post('grn', '2026-03-21', [{ itemId: bolts, quantity: '1', unitCost: '5.00' }]);
    await expect(as(f.b.clientAccountant, (db) => editNote(db, id, { type: 'grn', date: '2026-03-21', lines: [{ itemId: bolts, quantity: '1', unitCost: '6.00' }] }))).rejects.toThrow();
    expect((await note(id)).total).toBe('5.00');
  });
});

describe('The database guards', () => {
  it('a posted note cannot be reopened by a plain update, or with the flag of another note', async () => {
    const a = await post('grn', '2026-03-22', [{ itemId: bolts, quantity: '1', unitCost: '5.00' }]);
    const b = await post('grn', '2026-03-23', [{ itemId: bolts, quantity: '1', unitCost: '5.00' }]);
    const c = await owner.connect();
    try {
      await c.query('BEGIN');
      await expect(c.query(`UPDATE stock_notes SET status = 'draft', number = NULL, journal_entry_id = NULL WHERE id = $1`, [a])).rejects.toThrow(/never changed/);
      await c.query('ROLLBACK'); await c.query('BEGIN');
      await c.query(`SELECT set_config('app.editing_stock_note', $1, true)`, [b]);
      await expect(c.query(`UPDATE stock_notes SET status = 'draft', number = NULL, journal_entry_id = NULL WHERE id = $1`, [a])).rejects.toThrow(/never changed/);
      await c.query('ROLLBACK');
    } finally { c.release(); }
  });

  it('a view-only user cannot start an edit', async () => {
    const id = await post('grn', '2026-03-24', [{ itemId: bolts, quantity: '1', unitCost: '5.00' }]);
    await expect(as(f.a.clientViewer, (db) => db.query('SELECT begin_note_edit($1, NULL)', [id]))).rejects.toThrow(/Not found/);
  });
});
