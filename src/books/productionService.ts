// Production, step P1 (db/migrations/0160): formulas (bills of materials), production orders, and the one-step "complete production".
// Production needs the Inventory module (the materials and the finished goods are stock items) and nothing else: it never reads Logistics, Human resources,
// CRM or Assets. Every write refuses a company that does not have the module (the server enforces it; the menu only hides it).
// Completing an order takes the materials out of the warehouse at its own average cost and puts the finished goods in at that cost. Materials and finished goods are
// both on 1300 Inventory, so the books move only for the scrapped share: Dr 5360 Production wastage / Cr 1300 Inventory. The database trigger re-does all of the
// arithmetic and refuses a completion that does not match, so a changed screen or a hand-made update cannot post wrong figures.
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { fromMinor, toMinor } from '../money.js';
import { postEntry } from '../ledger/ledger.js';
import { nextNumber } from './documentsService.js';
import { issueCost, quantityToMilli } from './inventory.js';
import { requiredQty, finishedCost, unitCost } from '../production/rules.js';

const bad = (message: string, key: string): never => { throw new HttpError(400, message, key); };
const notFound = (): never => { throw new HttpError(404, 'Not found.', 'err.notFound'); };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const txt = (v: unknown, max = 200) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const isId = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
const optId = (v: unknown): string | null => (v === undefined || v === null || v === '' ? null : isId(v) ? v : notFound());

/** A positive quantity with at most 3 decimals, as text for the database. */
const qty = (v: unknown, key: string, message: string, allowZero = false): string => {
  const s = String(v ?? '').replace(/,/g, '').trim();
  if (!/^\d+(\.\d{1,3})?$/.test(s) || Number(s) > 1e12 || (!allowZero && Number(s) === 0)) return bad(message, key);
  return s;
};

/** Whether the company has the module; a person who cannot see the company gets "not found" like for any other missing row. */
async function moduleOn(db: Db, companyId: string): Promise<boolean> {
  const r = (await db.query(`SELECT 'Production' = ANY (modules) AS on FROM companies WHERE id = $1`, [companyId])).rows[0];
  return r ? !!r.on : false;
}
export async function requireModule(db: Db, companyId: string): Promise<void> {
  const r = (await db.query(`SELECT 'Production' = ANY (modules) AS on FROM companies WHERE id = $1`, [companyId])).rows[0];
  if (!r) notFound();
  if (!r.on) throw new HttpError(403, 'This company does not use Production.', 'err.prodOff');
}
async function companyOfRow(db: Db, table: 'boms' | 'production_orders', id: string): Promise<string> {
  if (!isId(id)) return notFound();
  const r = (await db.query(`SELECT company_id FROM ${table} WHERE id = $1`, [id])).rows[0];
  if (!r) return notFound();
  await requireModule(db, r.company_id);
  return r.company_id as string;
}
async function accountByCode(db: Db, companyId: string, code: string): Promise<string> {
  const { rows } = await db.query('SELECT id FROM accounts WHERE company_id = $1 AND code = $2', [companyId, code]);
  return rows[0]?.id ?? bad(`This client's chart of accounts has no account ${code}.`, 'err.chart');
}
async function itemIn(db: Db, companyId: string, itemId: string): Promise<void> {
  if (!isId(itemId) || !(await db.query(`SELECT 1 FROM items WHERE id = $1 AND company_id = $2`, [itemId, companyId])).rows[0]) notFound();
}

// ------------------------------------------------------------------ lists for the forms
export async function pickLists(db: Db, companyId: string) {
  await requireModule(db, companyId);
  const items = (await db.query(`SELECT id, sku, name, name_ar AS "nameAr", unit FROM items WHERE company_id = $1 AND status = 'active' ORDER BY name`, [companyId])).rows;
  const warehouses = (await db.query(`SELECT id, name, name_ar AS "nameAr", is_default AS "isDefault" FROM warehouses WHERE company_id = $1 AND status = 'active' ORDER BY is_default DESC, name`, [companyId])).rows;
  const costCentres = (await db.query(`SELECT id, code, name FROM cost_centres WHERE company_id = $1 AND status = 'active' ORDER BY code`, [companyId])).rows;
  return { items, warehouses, costCentres };
}

// ------------------------------------------------------------------ formulas
export interface BomLineInput { itemId?: string; quantity?: string | number; wastagePct?: string | number | null }
export interface BomInput { name?: string; itemId?: string; batchQty?: string | number; notes?: string | null; status?: string; lines?: BomLineInput[] }
const BOM_COLS = `b.id, b.name, b.item_id AS "itemId", b.batch_qty::text AS "batchQty", b.notes, b.status`;

export async function listBoms(db: Db, companyId: string) {
  if (!(await moduleOn(db, companyId))) return [];
  return (await db.query(
    `SELECT ${BOM_COLS}, i.name AS "itemName", i.sku AS "itemSku", i.unit,
            (SELECT count(*)::int FROM bom_lines l WHERE l.bom_id = b.id) AS "lineCount"
       FROM boms b JOIN items i ON i.id = b.item_id WHERE b.company_id = $1 ORDER BY (b.status = 'archived'), lower(b.name)`, [companyId])).rows;
}

export async function getBom(db: Db, id: string, companyId?: string) {
  const cid = await companyOfRow(db, 'boms', id);
  if (companyId && companyId !== cid) notFound();
  const b = (await db.query(`SELECT ${BOM_COLS}, i.name AS "itemName", i.unit FROM boms b JOIN items i ON i.id = b.item_id WHERE b.id = $1`, [id])).rows[0] ?? notFound();
  const lines = (await db.query(
    `SELECT l.id, l.item_id AS "itemId", l.quantity::text AS quantity, l.wastage_pct::text AS "wastagePct", i.name AS "itemName", i.sku AS "itemSku", i.unit
       FROM bom_lines l JOIN items i ON i.id = l.item_id WHERE l.bom_id = $1 ORDER BY l.line_no`, [id])).rows;
  return { ...b, lines };
}

export async function saveBom(db: Db, companyId: string, i: BomInput, id?: string): Promise<string> {
  await requireModule(db, companyId);
  const name = txt(i.name, 120) ?? bad('Enter the name of the formula.', 'err.bomName');
  if (!i.itemId) bad('Choose the item this formula makes.', 'err.bomItem');
  const batch = qty(i.batchQty, 'err.bomBatch', 'Enter how many units one batch makes (more than 0, up to 3 decimals).');
  const status = i.status === 'archived' ? 'archived' : 'active';
  const lines = Array.isArray(i.lines) ? i.lines : [];
  if (lines.length === 0) bad('Add at least one material.', 'err.bomNoLines');
  const seen = new Set<string>();
  const clean: { itemId: string; quantity: string; wastage: string }[] = [];
  for (const l of lines) {
    const q = qty(l.quantity, 'err.bomLineQty', 'Enter the quantity of each material (more than 0, up to 3 decimals).');
    const w = String(l.wastagePct ?? '0').replace(/,/g, '').trim() || '0';
    if (!/^\d+(\.\d{1,2})?$/.test(w) || Number(w) > 100) bad('Wastage is a percentage from 0 to 100.', 'err.bomWastage');
    if (!isId(l.itemId)) notFound();
    const lid = l.itemId as string;
    if (lid === i.itemId) bad('A formula cannot use the item it makes as a material.', 'err.bomSelf');
    if (seen.has(lid)) bad('Each material can be listed once.', 'err.bomDuplicate');
    seen.add(lid);
    clean.push({ itemId: lid, quantity: q, wastage: w });
  }
  await itemIn(db, companyId, i.itemId as string);
  for (const l of clean) await itemIn(db, companyId, l.itemId);
  let bomId: string;
  try {
    if (!id) {
      bomId = (await db.query(
        `INSERT INTO boms (company_id, name, item_id, batch_qty, notes, status, created_by) VALUES ($1,$2,$3,$4,$5,$6, app_user_id()) RETURNING id`,
        [companyId, name, i.itemId, batch, txt(i.notes, 1000), status])).rows[0].id;
    } else {
      if (!isId(id)) notFound();
      const r = await db.query(`UPDATE boms SET name = $3, item_id = $4, batch_qty = $5, notes = $6, status = $7 WHERE id = $1 AND company_id = $2 RETURNING id`,
        [id, companyId, name, i.itemId, batch, txt(i.notes, 1000), status]);
      bomId = r.rows[0]?.id ?? notFound();
      await db.query(`DELETE FROM bom_lines WHERE bom_id = $1`, [bomId]);   // the materials are replaced; orders already made keep their own copy
    }
  } catch (e) {
    if ((e as { code?: string })?.code === '23505') return bad('A formula with this name already exists.', 'err.bomDuplicateName');
    throw e;
  }
  for (const [n, l] of clean.entries())
    await db.query(`INSERT INTO bom_lines (company_id, bom_id, line_no, item_id, quantity, wastage_pct) VALUES ($1,$2,$3,$4,$5,$6)`, [companyId, bomId, n + 1, l.itemId, l.quantity, l.wastage]);
  return bomId;
}

// ------------------------------------------------------------------ production orders
export interface OrderInput { bomId?: string; plannedQty?: string | number; orderDate?: string; warehouseId?: string | null; outputWarehouseId?: string | null; costCentreId?: string | null; notes?: string | null }
export interface CompleteInput { date?: string; goodQty?: string | number; scrapQty?: string | number; lines?: { id?: string; actualQty?: string | number }[] }

async function defaultWarehouse(db: Db, companyId: string): Promise<string> {
  const r = (await db.query(`SELECT id FROM warehouses WHERE company_id = $1 AND status = 'active' ORDER BY is_default DESC, created_at LIMIT 1`, [companyId])).rows[0];
  return r?.id ?? bad('Add a warehouse first.', 'err.prodNoWarehouse');
}
async function warehouseIn(db: Db, companyId: string, id: string): Promise<void> {
  if (!isId(id) || !(await db.query(`SELECT 1 FROM warehouses WHERE id = $1 AND company_id = $2`, [id, companyId])).rows[0]) notFound();
}

export async function saveOrder(db: Db, companyId: string, i: OrderInput, id?: string): Promise<string> {
  await requireModule(db, companyId);
  if (!isId(i.bomId)) notFound();
  const bom = (await db.query(`SELECT id, item_id, batch_qty::text AS batch, status FROM boms WHERE id = $1 AND company_id = $2`, [i.bomId, companyId])).rows[0] ?? notFound();
  if (bom.status !== 'active') bad('This formula is archived. Choose another, or make it active again.', 'err.orderBomArchived');
  const planned = qty(i.plannedQty, 'err.orderQty', 'Enter how many units to make (more than 0, up to 3 decimals).');
  const date = i.orderDate && DATE.test(String(i.orderDate)) ? String(i.orderDate) : bad('Enter the date of the order.', 'err.orderDate');
  const wh = optId(i.warehouseId) ?? await defaultWarehouse(db, companyId);
  const out = optId(i.outputWarehouseId) ?? wh;
  await warehouseIn(db, companyId, wh);
  if (out !== wh) await warehouseIn(db, companyId, out);
  const cc = optId(i.costCentreId);
  if (cc && !(await db.query(`SELECT 1 FROM cost_centres WHERE id = $1 AND company_id = $2`, [cc, companyId])).rows[0]) notFound();

  let orderId: string;
  if (!id) {
    const number = await nextNumber(db, companyId, 'production', 'PRD-');
    orderId = (await db.query(
      `INSERT INTO production_orders (company_id, number, bom_id, item_id, planned_qty, order_date, warehouse_id, output_warehouse_id, cost_centre_id, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, app_user_id()) RETURNING id`, [companyId, number, bom.id, bom.item_id, planned, date, wh, out, cc, txt(i.notes, 1000)])).rows[0].id;
  } else {
    if (!isId(id)) notFound();
    const cur = (await db.query(`SELECT status FROM production_orders WHERE id = $1 AND company_id = $2 FOR UPDATE`, [id, companyId])).rows[0] ?? notFound();
    if (cur.status !== 'draft') bad('Only a draft order can be changed.', 'err.orderNotDraft');
    await db.query(
      `UPDATE production_orders SET bom_id = $3, item_id = $4, planned_qty = $5, order_date = $6, warehouse_id = $7, output_warehouse_id = $8, cost_centre_id = $9, notes = $10 WHERE id = $1 AND company_id = $2`,
      [id, companyId, bom.id, bom.item_id, planned, date, wh, out, cc, txt(i.notes, 1000)]);
    await db.query(`DELETE FROM production_order_lines WHERE order_id = $1`, [id]);
    orderId = id;
  }
  // The order keeps its own copy of the materials, so changing the formula later does not change an order already made.
  const bl = (await db.query(`SELECT item_id, quantity::text AS q, wastage_pct::text AS w FROM bom_lines WHERE bom_id = $1 ORDER BY line_no`, [bom.id])).rows;
  for (const [n, l] of bl.entries()) {
    const need = requiredQty(l.q, l.w, planned, bom.batch);
    await db.query(`INSERT INTO production_order_lines (company_id, order_id, line_no, item_id, planned_qty, actual_qty) VALUES ($1,$2,$3,$4,$5,$5)`, [companyId, orderId, n + 1, l.item_id, need]);
  }
  return orderId;
}

const ORDER_COLS = `o.id, o.number, o.bom_id AS "bomId", b.name AS "bomName", o.item_id AS "itemId", i.name AS "itemName", i.sku AS "itemSku", i.unit,
  o.planned_qty::text AS "plannedQty", o.order_date::text AS "orderDate", o.warehouse_id AS "warehouseId", o.output_warehouse_id AS "outputWarehouseId", o.cost_centre_id AS "costCentreId",
  o.status, o.notes, o.completed_date::text AS "completedDate", o.good_qty::text AS "goodQty", o.scrap_qty::text AS "scrapQty",
  o.material_value::text AS "materialValue", o.finished_value::text AS "finishedValue", o.loss_value::text AS "lossValue", o.journal_entry_id AS "journalEntryId"`;

export async function listOrders(db: Db, companyId: string, q?: string) {
  if (!(await moduleOn(db, companyId))) return [];
  const term = q && q.trim() ? `%${q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
  return (await db.query(
    `SELECT ${ORDER_COLS}, w.name AS "warehouseName"
       FROM production_orders o JOIN items i ON i.id = o.item_id JOIN boms b ON b.id = o.bom_id JOIN warehouses w ON w.id = o.warehouse_id
      WHERE o.company_id = $1 AND ($2::text IS NULL OR o.number ILIKE $2 OR i.name ILIKE $2 OR b.name ILIKE $2)
      ORDER BY (o.status <> 'draft'), o.order_date DESC, o.created_at DESC`, [companyId, term])).rows;
}

export async function getOrder(db: Db, id: string, companyId?: string) {
  const cid = await companyOfRow(db, 'production_orders', id);
  if (companyId && companyId !== cid) notFound();
  const o = (await db.query(
    `SELECT ${ORDER_COLS} FROM production_orders o JOIN items i ON i.id = o.item_id JOIN boms b ON b.id = o.bom_id WHERE o.id = $1`, [id])).rows[0] ?? notFound();
  const lines = (await db.query(
    `SELECT l.id, l.item_id AS "itemId", i.name AS "itemName", i.sku AS "itemSku", i.unit, l.planned_qty::text AS "plannedQty", l.actual_qty::text AS "actualQty", l.value::text AS value,
            coalesce(s.qty_on_hand, 0)::text AS available, (l.actual_qty > coalesce(s.qty_on_hand, 0)) AS short
       FROM production_order_lines l JOIN items i ON i.id = l.item_id
       LEFT JOIN item_stock s ON s.item_id = l.item_id AND s.warehouse_id = $2
      WHERE l.order_id = $1 ORDER BY l.line_no`, [id, o.warehouseId])).rows;
  const open = o.status === 'draft';
  return { ...o, lines, anyShort: open && lines.some((l) => l.short) };
}

export async function cancelOrder(db: Db, id: string): Promise<void> {
  const cid = await companyOfRow(db, 'production_orders', id);
  const cur = (await db.query(`SELECT status FROM production_orders WHERE id = $1 AND company_id = $2 FOR UPDATE`, [id, cid])).rows[0] ?? notFound();
  if (cur.status !== 'draft') bad('Only a draft order can be cancelled.', 'err.orderNotDraft');
  await db.query(`UPDATE production_orders SET status = 'cancelled' WHERE id = $1`, [id]);
}

/** Complete production: materials out at the warehouse average, finished goods in at that cost, the scrapped share written off. All or nothing. */
export async function completeOrder(db: Db, id: string, c: CompleteInput) {
  const companyId = await companyOfRow(db, 'production_orders', id);
  const o = (await db.query(
    `SELECT id, number, status, warehouse_id AS wh, cost_centre_id AS cc FROM production_orders WHERE id = $1 AND company_id = $2 FOR UPDATE`, [id, companyId])).rows[0] ?? notFound();
  if (o.status !== 'draft') bad('Only a draft order can be completed.', 'err.orderNotDraft');
  const date = c.date && DATE.test(String(c.date)) ? String(c.date) : bad('Enter the date the production was completed.', 'err.orderDate');
  const good = qty(c.goodQty ?? '0', 'err.prodOutput', 'Enter the good quantity and the scrapped quantity as numbers (up to 3 decimals).', true);
  const scrap = qty(c.scrapQty ?? '0', 'err.prodOutput', 'Enter the good quantity and the scrapped quantity as numbers (up to 3 decimals).', true);
  if (Number(good) + Number(scrap) <= 0) bad('Enter the good quantity or the scrapped quantity.', 'err.prodOutput');
  if ((await db.query(`SELECT 1 FROM periods WHERE company_id = $1 AND $2::date BETWEEN start_date AND end_date AND locked_at IS NOT NULL LIMIT 1`, [companyId, date])).rows[0])
    bad('This period is locked. Choose a date in an open period.', 'err.periodLocked');

  // the quantities really used, where they differ from the plan
  const lineRows = (await db.query(`SELECT id FROM production_order_lines WHERE order_id = $1`, [id])).rows.map((r) => r.id as string);
  for (const l of c.lines ?? []) {
    if (!isId(l.id) || !lineRows.includes(l.id)) notFound();
    const actual = qty(l.actualQty ?? '0', 'err.prodLineQty', 'Enter the quantity used as a number (up to 3 decimals).', true);
    await db.query(`UPDATE production_order_lines SET actual_qty = $2 WHERE id = $1`, [l.id, actual]);
  }

  // the same arithmetic as the database trigger: each material leaves at the warehouse's own average cost
  let material = 0n;
  const lines = (await db.query(
    `SELECT l.item_id, l.actual_qty::text AS q, i.name, i.sku FROM production_order_lines l JOIN items i ON i.id = l.item_id WHERE l.order_id = $1 ORDER BY l.line_no`, [id])).rows;
  if (lines.length === 0) bad('A production order needs at least one material.', 'err.bomNoLines');
  // lock the materials in the order the database trigger takes them, so two runs at once wait for each other instead of both passing the check below
  for (const l of lines) await db.query(`SELECT id FROM items WHERE id = $1 FOR UPDATE`, [l.item_id]);
  for (const l of lines) {
    const need = quantityToMilli(l.q);
    if (need === 0n) continue;
    const s = (await db.query(`SELECT qty_on_hand::text AS q, value_on_hand::text AS v FROM item_stock WHERE item_id = $1 AND warehouse_id = $2`, [l.item_id, o.wh])).rows[0];
    const have = s ? quantityToMilli(s.q) : 0n;
    if (have < need) throw new HttpError(400, `Not enough stock of ${l.name} (${l.sku}) in this warehouse: ${s ? s.q : '0.000'} there, ${l.q} needed.`, 'err.prodNotEnough');
    material += issueCost(have, toMinor(s.v), need);
  }
  const m = fromMinor(material);
  const { finished, loss } = finishedCost(m, good, scrap);

  let entryId: string | null = null;
  if (loss !== '0.00') {
    const waste = await accountByCode(db, companyId, '5360');
    const inv = await accountByCode(db, companyId, '1300');
    entryId = await postEntry(db, {
      companyId, entryDate: date, memo: `${o.number} · production loss`, sourceType: 'production', sourceId: id,
      lines: [{ accountId: waste, costCentreId: o.cc ?? null, debit: loss }, { accountId: inv, credit: loss }],
    });
  }
  try {
    await db.query(`UPDATE production_orders SET status = 'completed', completed_date = $2, good_qty = $3, scrap_qty = $4, journal_entry_id = $5 WHERE id = $1`, [id, date, good, scrap, entryId]);
  } catch (e) {
    const msg = String((e as { message?: string })?.message ?? '');
    if (/Not enough stock/i.test(msg)) throw new HttpError(400, msg, 'err.prodNotEnough');
    if (/period is locked/i.test(msg)) throw new HttpError(400, msg, 'err.periodLocked');
    throw e;
  }
  return { materialValue: m, finishedValue: finished, lossValue: loss, unitCost: unitCost(finished, good), journalEntryId: entryId };
}

/** The company a formula or an order belongs to (the person must be able to see it and the company must have the module). */
export const companyOfBom = (db: Db, id: string): Promise<string> => companyOfRow(db, 'boms', id);
export const companyOfOrder = (db: Db, id: string): Promise<string> => companyOfRow(db, 'production_orders', id);
