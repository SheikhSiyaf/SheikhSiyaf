// Import history and undo (0147): every run is written down; customers, suppliers and items that nothing uses yet can be taken back, opening balances are
// reversed, anything else is refused; a used record blocks the whole undo; another company cannot see or undo it.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as Imp from '../src/books/importService.js';
import * as S from '../src/books/documentsService.js';

let f: Fixture;
beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability'], ['2100', 'Output VAT', 'liability'], ['3000', 'Owner\'s equity', 'equity']])
    await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [f.a.id, code, name, type]);
});
const customers = (...names: string[]) => [['Name', 'City'], ...names.map((n) => [n, 'Riyadh'])];
const count = async (sql: string, ...p: unknown[]) => (await owner.query(sql, p)).rows[0].n as number;

describe('import history', () => {
  it('writes each run down with the file name, the counts and who did it', async () => {
    const r = await as(f.a.clientAccountant, (db) => Imp.run(db, f.a.id, 'customers', customers('Najd One', 'Najd Two'), { fileName: 'customers-2026.xlsx' }));
    expect(r).toMatchObject({ imported: 2, skipped: 0 });
    const h = await as(f.a.clientAccountant, (db) => Imp.history(db, f.a.id));
    expect(h[0]).toMatchObject({ id: r.runId, kind: 'customers', fileName: 'customers-2026.xlsx', imported: 2, skipped: 0, undone: false, undoable: true });
    expect(h[0]!.by).toBeTruthy();
  });
  it('another company cannot see it or undo it', async () => {
    const id = (await owner.query(`SELECT id FROM import_runs WHERE company_id = $1 ORDER BY created_at DESC LIMIT 1`, [f.a.id])).rows[0].id;
    expect(await as(f.partner, (db) => Imp.history(db, f.b.id))).toEqual([]);
    await expect(as(f.admin, (db) => Imp.undo(db, id, 'x', undefined))).rejects.toThrow(/not found/i);
  });
});

describe('undo', () => {
  it('removes customers nothing uses, says why, and a second undo is refused; the same file can be imported again', async () => {
    const r = await as(f.a.clientAccountant, (db) => Imp.run(db, f.a.id, 'customers', customers('Undo Me A', 'Undo Me B')));
    await expect(as(f.a.clientAccountant, (db) => Imp.undo(db, r.runId, '  ', undefined))).rejects.toThrow(/Say why/);
    await as(f.a.clientAccountant, (db) => Imp.undo(db, r.runId, 'Wrong file'));
    expect(await count(`SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND name LIKE 'Undo Me%'`, f.a.id)).toBe(0);
    expect((await owner.query(`SELECT reason, removed FROM import_run_undos WHERE run_id = $1`, [r.runId])).rows[0]).toEqual({ reason: 'Wrong file', removed: 2 });
    await expect(as(f.a.clientAccountant, (db) => Imp.undo(db, r.runId, 'again'))).rejects.toThrow(/already undone/);
    const again = await as(f.a.clientAccountant, (db) => Imp.run(db, f.a.id, 'customers', customers('Undo Me A', 'Undo Me B')));
    expect(again.imported).toBe(2);
    const h = await as(f.a.clientAccountant, (db) => Imp.history(db, f.a.id));
    expect(h.find((x) => x.id === r.runId)).toMatchObject({ undone: true, undoable: false, undoReason: 'Wrong file' });
  });

  it('refuses the whole undo when one of the records is already used, and removes nothing', async () => {
    const r = await as(f.a.clientAccountant, (db) => Imp.run(db, f.a.id, 'customers', customers('Used Co', 'Unused Co')));
    const used = (await owner.query(`SELECT id FROM contacts WHERE company_id = $1 AND name = 'Used Co'`, [f.a.id])).rows[0].id;
    await as(f.staff, async (db) => { const d = await S.saveDraft(db, f.a.id, { type: 'invoice', contactId: used, issueDate: '2026-11-03', lines: [{ description: 'Steel', quantity: '1', unitPrice: '100.00', accountId: f.a.sales, vatCode: 'standard' }] }); await S.issueDocument(db, d); });
    await expect(as(f.a.clientAccountant, (db) => Imp.undo(db, r.runId, 'oops'))).rejects.toThrow(/already used/);
    expect(await count(`SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND name IN ('Used Co', 'Unused Co')`, f.a.id)).toBe(2);
  });

  it('a person pointed to by a journal line counts as used', async () => {
    const r = await as(f.a.clientAccountant, (db) => Imp.run(db, f.a.id, 'suppliers', [['Name'], ['Journal Supplier']]));
    const id = (await owner.query(`SELECT id FROM contacts WHERE company_id = $1 AND name = 'Journal Supplier'`, [f.a.id])).rows[0].id;
    const ap = (await owner.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '2000'`, [f.a.id])).rows[0].id;
    const eq = (await owner.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '3000'`, [f.a.id])).rows[0].id;
    const { postEntry } = await import('../src/ledger/ledger.js');
    await as(f.staff, (db) => postEntry(db, { companyId: f.a.id, entryDate: '2026-11-04', memo: 'adj', lines: [{ accountId: eq, debit: '10.00' }, { accountId: ap, credit: '10.00', contactId: id }] }));
    await expect(as(f.a.clientAccountant, (db) => Imp.undo(db, r.runId, 'oops'))).rejects.toThrow(/already used/);
  });

  it('items nothing uses are archived (items are never deleted)', async () => {
    const r = await as(f.staff, (db) => Imp.run(db, f.a.id, 'items', [['Code', 'Name'], ['UNDO-1', 'Undo item 1'], ['UNDO-2', 'Undo item 2']]));
    expect(r.imported).toBe(2);
    await as(f.staff, (db) => Imp.undo(db, r.runId, 'Wrong price list'));
    expect(await count(`SELECT count(*)::int AS n FROM items WHERE company_id = $1 AND sku LIKE 'UNDO-%' AND status = 'archived'`, f.a.id)).toBe(2);
  });

  it('opening balances are undone by a reversal entry, never by editing the posted one', async () => {
    const tb = [['Account code', 'Debit', 'Credit'], ['1100', '500.00', ''], ['3000', '', '500.00']];
    const r = await as(f.staff, (db) => Imp.run(db, f.a.id, 'opening', tb, { date: '2026-01-01' }));
    const undone = await as(f.staff, (db) => Imp.undo(db, r.runId, 'Wrong date', '2026-11-05'));
    expect(undone).toEqual({ ok: true });
    const rev = (await owner.query(`SELECT reversal_entry_id FROM import_run_undos WHERE run_id = $1`, [r.runId])).rows[0].reversal_entry_id;
    expect(rev).toBeTruthy();
    const net = (await owner.query(`SELECT sum(debit - credit)::text AS s FROM journal_lines WHERE entry_id IN ($1, $2)`, [r.entryId, rev])).rows[0].s;
    expect(Number(net)).toBe(0);
    expect(await count(`SELECT count(*)::int AS n FROM journal_entries WHERE id = $1`, r.entryId)).toBe(1);   // the original is still there
  });

  it('what was posted to the books (open invoices and the like) is refused with the way to correct it', async () => {
    await as(f.staff, (db) => Imp.run(db, f.a.id, 'customers', customers('Open Inv Co')));
    const r = await as(f.staff, (db) => Imp.run(db, f.a.id, 'open-invoices', [['Number', 'Customer', 'Date', 'Amount'], ['OLD-1', 'Open Inv Co', '2026-02-01', '300.00']]));
    const h = await as(f.staff, (db) => Imp.history(db, f.a.id));
    expect(h.find((x) => x.id === r.runId)!.undoable).toBe(false);
    await expect(as(f.staff, (db) => Imp.undo(db, r.runId, 'x'))).rejects.toThrow(/credit note or a reversal/);
  });

  it('a view-only person cannot undo, and the history cannot be edited or deleted', async () => {
    const r = await as(f.a.clientAccountant, (db) => Imp.run(db, f.a.id, 'customers', customers('Viewer Test Co')));
    await expect(as(f.a.clientViewer, (db) => Imp.undo(db, r.runId, 'x'))).rejects.toThrow(/cannot undo/);
    await expect(owner.query(`UPDATE import_runs SET imported = 99 WHERE id = $1`, [r.runId])).rejects.toThrow();
    await expect(owner.query(`DELETE FROM import_runs WHERE id = $1`, [r.runId])).rejects.toThrow();
  });
});
