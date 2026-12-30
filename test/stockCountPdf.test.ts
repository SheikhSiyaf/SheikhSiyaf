// The stock count sheet as a server-made PDF (src/pdf/stockCount.ts, src/books/documentPdf.ts stockCountPdf): blank to take to the shelves, or complete with differences.
import { describe, it, expect, beforeAll } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as I from '../src/books/inventoryService.js';
import * as D from '../src/books/stockDepthService.js';
import * as S from '../src/books/documentsService.js';
import { stockCountPdf } from '../src/books/documentPdf.js';

async function texts(bytes: Uint8Array): Promise<string[]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, isEvalSupported: false }).promise;
  const out: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) out.push((await (await doc.getPage(i)).getTextContent()).items.map((it: any) => it.str).join(' ').replace(/\s+/g, ' '));
  return out;
}

let f: Fixture, steel: string, bolts: string, main: string, adjustment: string;

beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1200', 'Input VAT', 'asset'], ['1300', 'Inventory', 'asset'], ['2000', 'Payables', 'liability'], ['2050', 'Goods received not yet billed', 'liability'],
    ['3000', 'Owner', 'equity'], ['1100', 'Receivables', 'asset'], ['5000', 'Cost of sales', 'expense'], ['5070', 'Stock adjustments', 'expense']] as const)
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [f.a.id, code, name, type]);
  adjustment = (await owner.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '5070'`, [f.a.id])).rows[0].id;
  steel = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'ST-12', name: 'Steel beam 12m', unit: 'pcs', salePrice: '650.00' }));
  bolts = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'BL-10', name: 'Bolts M10 (box)', unit: 'box', salePrice: '40.00' }));
  const supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Najd Wholesale' }));
  main = (await as(f.staff, (db) => D.listWarehouses(db, f.a.id))).find((w) => w.isDefault)!.id;
  for (const [item, qty, cost] of [[steel, '7', '500.00'], [bolts, '20', '30.00']] as const)
    await as(f.a.clientAccountant, async (db) => { const id = await I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-11-03', contactId: supplier, lines: [{ itemId: item, quantity: qty, unitCost: cost }] }); await I.postNote(db, id); });
});

describe('stock count sheet', () => {
  let id: string;
  it('blank: the items to count with an empty Counted column and no system quantities', async () => {
    id = await as(f.a.clientAccountant, (db) => D.saveCountDraft(db, f.a.id, { date: '2026-11-30', warehouseId: main, adjustmentAccountId: adjustment,
      lines: [{ itemId: steel, countedQty: '6' }, { itemId: bolts, countedQty: '20' }] } as D.CountInput));
    const r = await as(f.staff, (db) => stockCountPdf(db, id, { blank: true }));
    expect(r.fileName).toContain('stock-count-sheet-');
    expect((await PDFDocument.load(r.bytes)).getPageCount()).toBe(1);
    const t = (await texts(r.bytes)).join(' ');
    expect(t).toContain('Stock Count Sheet'); expect(t).toMatch(/[\u0600-\u06FF]{3,}/); expect(t).toContain('Steel beam 12m'); expect(t).toContain('Bolts M10'); expect(t).toMatch(/counted by/i);
    expect(t).not.toContain('System qty');
  });
  it('complete: system and counted quantities and the difference', async () => {
    const r = await as(f.staff, (db) => stockCountPdf(db, id));
    expect(r.fileName).toMatch(/^stock-count-.*\.pdf$/); expect(r.fileName).not.toContain('sheet');
    const t = (await texts(r.bytes)).join(' ');
    expect(t).toContain('System qty'); expect(t).toContain('Difference'); expect(t).toContain('Steel beam 12m'); expect(t).toContain('Items with a difference: 1');
  });
  it('a count that does not exist is not found', async () => {
    await expect(as(f.staff, (db) => stockCountPdf(db, '00000000-0000-4000-8000-000000000000'))).rejects.toThrow(/Not found/);
  });
});
