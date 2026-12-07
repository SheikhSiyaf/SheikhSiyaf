// Restaurant POS import (db/migrations/0130, src/books/posImportService.ts): a file of receipts from any till (a CSV or Excel sheet read into
// rows) is mapped column by column, checked before anything is posted, and every new receipt becomes a food sale exactly like one typed in:
// tax invoice, materials out of stock, payment. A receipt number that was imported before is skipped, so a file can be sent twice.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as R from '../src/books/restaurantService.js';
import * as P from '../src/books/posImportService.js';
import * as I from '../src/books/inventoryService.js';

let f: Fixture, bank: string, chicken: string, coffee: string;
beforeAll(async () => {
  f = await seed();
  await owner.query(`UPDATE accounts SET is_bank = true WHERE id = $1`, [f.a.cash]);
  for (const [code, name, type] of [['1010', 'Bank', 'asset'], ['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['1300', 'Inventory', 'asset'],
    ['2000', 'Payables', 'liability'], ['2050', 'Goods received not yet billed', 'liability']])
    await owner.query(`INSERT INTO accounts (company_id, code, name, type, is_bank) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [f.a.id, code, name, type, code === '1010']);
  bank = (await owner.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '1010'`, [f.a.id])).rows[0].id;
  await owner.query(`UPDATE companies SET modules = ARRAY['Restaurant'] WHERE id = $1`, [f.a.id]);
  chicken = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'CH', name: 'Chicken', unit: 'kg' }));
  coffee = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'CO', name: 'Coffee beans', unit: 'kg' }));
  await as(f.staff, async (db) => {
    const id = await I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-03-01', lines: [{ itemId: chicken, quantity: '2', unitCost: '22.00' }, { itemId: coffee, quantity: '5', unitCost: '80.00' }] });
    await I.postNote(db, id);
  });
  await as(f.staff, (db) => R.saveRecipe(db, f.a.id, { name: 'Chicken machboos', nameAr: 'مكبوس دجاج', salePrice: '38.00', lines: [{ itemId: chicken, quantity: '0.500' }] }));
  await as(f.staff, (db) => R.saveRecipe(db, f.a.id, { name: 'Cappuccino', salePrice: '16.00', lines: [{ itemId: coffee, quantity: '0.018' }] }));
});

// A till export: receipt, date (day/month/year), menu item, quantity, how it was paid.
const head = ['Receipt', 'Date', 'Item', 'Qty', 'Paid by'];
const file = [head,
  ['A-1001', '05/03/2026', 'Chicken machboos', '2', 'Cash'],
  ['A-1001', '05/03/2026', 'cappuccino ', '1', 'Cash'],
  ['A-1002', '05/03/2026', 'مكبوس دجاج', '1', 'Mada'],
  ['A-1003', '06/03/2026', 'Cappuccino', '3', 'Visa']];
const input = (rows: string[][] = file, over: Partial<P.PosImportInput> = {}): P.PosImportInput => ({
  rows, mapping: { receipt: 0, date: 1, item: 2, quantity: 3, method: 4 }, dateOrder: 'dmy', cashAccountId: f.a.cash, cardAccountId: bank, ...over });
const preview = (i: P.PosImportInput) => as(f.a.clientAccountant, (db) => P.previewPosImport(db, f.a.id, i));
const run = (i: P.PosImportInput) => as(f.a.clientAccountant, (db) => P.runPosImport(db, f.a.id, i));

describe('checking the file', () => {
  it('groups rows into receipts, matches menu items by English or Arabic name, reads the date order and the payment words', async () => {
    const p = await preview(input());
    expect(p.counts).toEqual({ new: 3, exists: 0, error: 0 });
    expect(p.receipts.map((r) => [r.receipt, r.date, r.method, r.lines.length])).toEqual([['A-1001', '2026-03-05', 'cash', 2], ['A-1002', '2026-03-05', 'card', 1], ['A-1003', '2026-03-06', 'card', 1]]);
    expect(p.receipts[0]!.lines.map((l) => [l.item, l.quantity])).toEqual([['Chicken machboos', 2], ['Cappuccino', 1]]);
  });
  it('names every problem and posts nothing: unknown item, bad date, bad quantity, unknown payment word, a receipt on two dates, missing account', async () => {
    const rows = [head,
      ['B-1', '05/03/2026', 'Pizza', '1', 'Cash'],
      ['B-2', '31/02/2026', 'Cappuccino', '1', 'Cash'],
      ['B-3', '05/03/2026', 'Cappuccino', '1.5', 'Cash'],
      ['B-4', '05/03/2026', 'Cappuccino', '1', 'Bitcoin'],
      ['B-5', '05/03/2026', 'Cappuccino', '1', 'Cash'], ['B-5', '06/03/2026', 'Cappuccino', '1', 'Cash']];
    const p = await preview(input(rows));
    expect(p.counts).toEqual({ new: 0, exists: 0, error: 5 });
    const keys = (n: string) => p.receipts.find((r) => r.receipt === n)!.problems.map((x) => x.key);
    expect(keys('B-1')).toEqual(['pos.err.item']);
    expect(p.receipts.find((r) => r.receipt === 'B-1')!.problems[0]!.value).toBe('Pizza');
    expect(keys('B-2')).toEqual(['pos.err.date']);
    expect(keys('B-3')).toEqual(['pos.err.qty']);
    expect(keys('B-4')).toEqual(['pos.err.method']);
    expect(keys('B-5')).toEqual(['pos.err.twoDates']);
    expect(await owner.query(`SELECT 1 FROM restaurant_sales WHERE company_id = $1`, [f.a.id]).then((r) => r.rowCount)).toBe(0);
    const noAccount = await preview(input(file, { cardAccountId: null }));
    expect(noAccount.receipts.find((r) => r.receipt === 'A-1002')!.problems.map((x) => x.key)).toContain('pos.err.account');
  });
  it('flags a receipt that would use more material than is in stock', async () => {
    const p = await preview(input([head, ['S-1', '05/03/2026', 'Chicken machboos', '5', 'Cash']]));   // 2.5 kg needed, 2 kg held
    expect(p.receipts[0]!.problems.map((x) => x.key)).toEqual(['pos.err.stock']);
  });
  it('a file with no method column uses the default method; missing columns are reported', async () => {
    const rows = [['Receipt', 'Date', 'Item', 'Qty'], ['C-1', '2026-03-05', 'Cappuccino', '1']];
    const p = await preview({ rows, mapping: { receipt: 0, date: 1, item: 2, quantity: 3 }, dateOrder: 'ymd', defaultMethod: 'cash', cashAccountId: f.a.cash });
    expect(p.receipts[0]).toMatchObject({ method: 'cash', status: 'new' });
    await expect(preview({ rows, mapping: { receipt: 0, date: 1, item: 2 } as P.PosMapping, dateOrder: 'ymd' })).rejects.toThrow(/column/i);
  });
});

describe('importing', () => {
  it('posts each new receipt as a food sale: invoice with the receipt number, materials out, payment into the right account', async () => {
    const r = await run(input());
    expect(r).toMatchObject({ imported: 3, skipped: 0, failed: [] });
    expect(r.invoiceIds).toHaveLength(3);
    const sales = (await owner.query(
      `SELECT s.receipt_ref, s.method, d.reference, d.gross_total::text AS gross, d.issue_date::text AS date, n.total_value::text AS cost, p.account_id
       FROM restaurant_sales s JOIN documents d ON d.id = s.document_id LEFT JOIN stock_notes n ON n.id = s.stock_note_id LEFT JOIN payments p ON p.id = s.payment_id
       WHERE s.company_id = $1 ORDER BY s.receipt_ref`, [f.a.id])).rows;
    expect(sales.map((s) => [s.receipt_ref, s.method, s.reference, s.gross, s.date])).toEqual([
      ['A-1001', 'cash', 'A-1001', '105.80', '2026-03-05'],     // 2 x 38 + 16 = 92.00, VAT 13.80
      ['A-1002', 'card', 'A-1002', '43.70', '2026-03-05'],
      ['A-1003', 'card', 'A-1003', '55.20', '2026-03-06']]);
    expect(sales.map((s) => s.account_id)).toEqual([f.a.cash, bank, bank]);
    expect(sales[0]!.cost).toBe('23.44');                        // 1 kg chicken at 22.00 + 0.018 kg coffee at 80.00
  });
  it('sending the same file again imports nothing: every receipt number is already there', async () => {
    const p = await preview(input());
    expect(p.counts).toEqual({ new: 0, exists: 3, error: 0 });
    expect(await run(input())).toMatchObject({ imported: 0, skipped: 3, failed: [] });
    expect((await owner.query(`SELECT count(*)::int AS n FROM restaurant_sales WHERE company_id = $1`, [f.a.id])).rows[0].n).toBe(3);
  });
  it('the database itself refuses a second sale with the same receipt number', async () => {
    const recipe = (await as(f.staff, (db) => R.listRecipes(db, f.a.id))).find((x) => x.name === 'Cappuccino')!.id;
    await expect(as(f.a.clientAccountant, (db) => R.sellFood(db, f.a.id, { date: '2026-03-07', method: 'cash', accountId: f.a.cash, receiptRef: 'A-1001', lines: [{ recipeId: recipe, quantity: 1 }] })))
      .rejects.toThrow(/receipt/i);
  });
  it('a receipt that fails is reported and the others still go in', async () => {
    const rows = [head, ['D-1', '07/03/2026', 'Cappuccino', '1', 'Cash'], ['D-2', '07/03/2026', 'Chicken machboos', '3', 'Cash'], ['D-3', '07/03/2026', 'Cappuccino', '1', 'Visa']];
    // Chicken left after the first import: 2 - 1.5 (A-1001: 1 kg + A-1002: 0.5) = 0.5 kg, so D-2 (1.5 kg) cannot be served.
    const r = await run(input(rows));
    expect(r.imported).toBe(2);
    expect(r.failed.map((x) => x.receipt)).toEqual(['D-2']);
    expect((await owner.query(`SELECT receipt_ref FROM restaurant_sales WHERE company_id = $1 AND receipt_ref LIKE 'D-%' ORDER BY 1`, [f.a.id])).rows.map((x) => x.receipt_ref)).toEqual(['D-1', 'D-3']);
  });
  it('needs the Restaurant module and a company the user belongs to', async () => {
    await expect(as(f.b.clientAccountant, (db) => P.runPosImport(db, f.a.id, input()))).rejects.toThrow();
    await owner.query(`UPDATE companies SET modules = ARRAY['Assets'] WHERE id = $1`, [f.a.id]);
    await expect(preview(input())).rejects.toThrow(/Restaurant module is not turned on/);
    await owner.query(`UPDATE companies SET modules = ARRAY['Restaurant'] WHERE id = $1`, [f.a.id]);
  });
});
