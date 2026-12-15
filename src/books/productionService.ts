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
import { requiredQty, unitCost, COST_KINDS, FIXED_KINDS, type CostKind } from '../production/rules.js';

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

/** Accounts whose cost is never moved into stock (IAS 2.16: selling costs, and the stock accounts themselves): cost of sales, stock adjustments, commission, production wastage. */
const EXCLUDED_ACCOUNTS = ['5000', '5070', '5230', '5360'];

// ------------------------------------------------------------------ lists for the forms
export async function pickLists(db: Db, companyId: string) {
  await requireModule(db, companyId);
  const items = (await db.query(`SELECT id, sku, name, name_ar AS "nameAr", unit FROM items WHERE company_id = $1 AND status = 'active' ORDER BY name`, [companyId])).rows;
  const warehouses = (await db.query(`SELECT id, name, name_ar AS "nameAr", is_default AS "isDefault" FROM warehouses WHERE company_id = $1 AND status = 'active' ORDER BY is_default DESC, name`, [companyId])).rows;
  const costCentres = (await db.query(`SELECT id, name, name_ar AS "nameAr", kind FROM cost_centres WHERE company_id = $1 ORDER BY name`, [companyId])).rows;
  const expenseAccounts = (await db.query(`SELECT id, code, name, name_ar AS "nameAr" FROM accounts WHERE company_id = $1 AND type = 'expense' AND code NOT IN (${EXCLUDED_ACCOUNTS.map((c) => `'${c}'`).join(',')}) ORDER BY code`, [companyId])).rows;
  return { items, warehouses, costCentres, expenseAccounts };
}

// ------------------------------------------------------------------ formulas
export interface BomLineInput { itemId?: string; quantity?: string | number; wastagePct?: string | number | null }
export interface BomInput { name?: string; itemId?: string; batchQty?: string | number; normalScrapPct?: string | number | null; notes?: string | null; status?: string; lines?: BomLineInput[] }
const BOM_COLS = `b.id, b.name, b.item_id AS "itemId", b.batch_qty::text AS "batchQty", b.normal_scrap_pct::text AS "normalScrapPct", b.notes, b.status`;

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
  const scrapPct = String(i.normalScrapPct ?? '0').replace(/,/g, '').trim() || '0';
  if (!/^\d+(\.\d{1,2})?$/.test(scrapPct) || Number(scrapPct) > 100) bad('The normal scrap rate is a percentage from 0 to 100.', 'err.bomScrapPct');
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
        `INSERT INTO boms (company_id, name, item_id, batch_qty, normal_scrap_pct, notes, status, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7, app_user_id()) RETURNING id`,
        [companyId, name, i.itemId, batch, scrapPct, txt(i.notes, 1000), status])).rows[0].id;
    } else {
      if (!isId(id)) notFound();
      const r = await db.query(`UPDATE boms SET name = $3, item_id = $4, batch_qty = $5, normal_scrap_pct = $6, notes = $7, status = $8 WHERE id = $1 AND company_id = $2 RETURNING id`,
        [id, companyId, name, i.itemId, batch, scrapPct, txt(i.notes, 1000), status]);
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
export interface CostInput { kind?: string; description?: string | null; accountId?: string; amount?: string | number; normalCapacity?: string | number | null }
export interface OutputInput { id?: string; itemId?: string; quantity?: string | number; unitValue?: string | number | null; warehouseId?: string | null }
export interface OrderInput { costs?: CostInput[]; outputs?: OutputInput[]; bomId?: string; plannedQty?: string | number; orderDate?: string; warehouseId?: string | null; outputWarehouseId?: string | null; costCentreId?: string | null; notes?: string | null }
export interface CompleteInput { costs?: CostInput[]; outputs?: OutputInput[]; date?: string; goodQty?: string | number; scrapQty?: string | number; lines?: { id?: string; actualQty?: string | number }[] }

async function defaultWarehouse(db: Db, companyId: string): Promise<string> {
  const r = (await db.query(`SELECT id FROM warehouses WHERE company_id = $1 AND status = 'active' ORDER BY is_default DESC, created_at LIMIT 1`, [companyId])).rows[0];
  return r?.id ?? bad('Add a warehouse first.', 'err.prodNoWarehouse');
}
async function warehouseIn(db: Db, companyId: string, id: string): Promise<void> {
  if (!isId(id) || !(await db.query(`SELECT 1 FROM warehouses WHERE id = $1 AND company_id = $2`, [id, companyId])).rows[0]) notFound();
}

/** The conversion costs of an order: labour and variable overhead are what the run used; a fixed overhead or depreciation line gives the period's pool and the normal capacity of the plant. */
async function cleanCosts(db: Db, companyId: string, costs: CostInput[] | undefined) {
  const out: { kind: CostKind; description: string | null; accountId: string; amount: string; normalCapacity: string | null }[] = [];
  for (const c of costs ?? []) {
    const kind = (COST_KINDS as readonly string[]).includes(String(c.kind)) ? (c.kind as CostKind) : bad('Choose what kind of cost this is.', 'err.costKind');
    const raw = String(c.amount ?? '').replace(/,/g, '').trim();
    if (!/^\d+(\.\d{1,2})?$/.test(raw) || Number(raw) === 0) bad('Enter each cost as an amount more than 0.', 'err.costAmount');
    let cap: string | null = null;
    if ((FIXED_KINDS as readonly string[]).includes(kind)) cap = qty(c.normalCapacity, 'err.costCapacity', 'A fixed overhead or depreciation needs the normal capacity of the plant, in units for the same period (more than 0).');
    if (!isId(c.accountId)) bad('Choose the expense account the cost is recorded in.', 'err.costAccount');
    const a = (await db.query(`SELECT code, type FROM accounts WHERE id = $1 AND company_id = $2`, [c.accountId, companyId])).rows[0] ?? notFound();
    if (a.type !== 'expense' || EXCLUDED_ACCOUNTS.includes(a.code)) bad('Only a production cost can be moved into the cost of stock: not selling, administration or storage costs.', 'err.costAccount');
    out.push({ kind, description: txt(c.description, 200), accountId: c.accountId as string, amount: raw, normalCapacity: cap });
  }
  return out;
}
async function writeCosts(db: Db, companyId: string, orderId: string, costs: Awaited<ReturnType<typeof cleanCosts>>) {
  await db.query(`DELETE FROM production_order_costs WHERE order_id = $1`, [orderId]);
  for (const [n, c] of costs.entries())
    await db.query(`INSERT INTO production_order_costs (company_id, order_id, line_no, kind, description, account_id, pool_amount, normal_capacity) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [companyId, orderId, n + 1, c.kind, c.description, c.accountId, c.amount, c.normalCapacity]);
}

/** Scrap and by-products kept in stock. A line with an id and no value keeps the value already estimated (a role that cannot see amounts must not wipe it). */
async function saveOutputs(db: Db, companyId: string, orderId: string, orderItemId: string, defaultWh: string, raw: OutputInput[]) {
  const before = new Map((await db.query(`SELECT id, unit_value::text AS v FROM production_order_outputs WHERE order_id = $1`, [orderId])).rows.map((r) => [r.id as string, r.v as string]));
  const clean: { itemId: string; warehouseId: string; quantity: string; unitValue: string }[] = [];
  for (const o of raw) {
    if (!isId(o.itemId)) bad('Choose the item that is kept.', 'err.outputItem');
    if (o.itemId === orderItemId) bad('The item the order makes cannot also be kept as scrap or a by-product.', 'err.outputSelf');
    if (!(await db.query(`SELECT 1 FROM items WHERE id = $1 AND company_id = $2`, [o.itemId, companyId])).rows[0]) notFound();
    const quantity = qty(o.quantity, 'err.outputQty', 'Enter the quantity kept (more than 0, up to 3 decimals).');
    let unitValue = String(o.unitValue ?? '').replace(/,/g, '').trim();
    if (unitValue === '') unitValue = (o.id && before.get(o.id)) || '0';
    if (!/^\d+(\.\d{1,2})?$/.test(unitValue)) bad('Enter the estimated value per unit as an amount, or leave it blank for 0.', 'err.outputValue');
    const warehouseId = optId(o.warehouseId) ?? defaultWh;
    await warehouseIn(db, companyId, warehouseId);
    clean.push({ itemId: o.itemId as string, warehouseId, quantity, unitValue });
  }
  await db.query(`DELETE FROM production_order_outputs WHERE order_id = $1`, [orderId]);
  for (const [n, c] of clean.entries())
    await db.query(`INSERT INTO production_order_outputs (company_id, order_id, line_no, item_id, warehouse_id, quantity, unit_value) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [companyId, orderId, n + 1, c.itemId, c.warehouseId, c.quantity, c.unitValue]);
}

export async function saveOrder(db: Db, companyId: string, i: OrderInput, id?: string): Promise<string> {
  await requireModule(db, companyId);
  if (!isId(i.bomId)) notFound();
  const bom = (await db.query(`SELECT id, item_id, batch_qty::text AS batch, normal_scrap_pct::text AS scrap, status FROM boms WHERE id = $1 AND company_id = $2`, [i.bomId, companyId])).rows[0] ?? notFound();
  if (bom.status !== 'active') bad('This formula is archived. Choose another, or make it active again.', 'err.orderBomArchived');
  const planned = qty(i.plannedQty, 'err.orderQty', 'Enter how many units to make (more than 0, up to 3 decimals).');
  const date = i.orderDate && DATE.test(String(i.orderDate)) ? String(i.orderDate) : bad('Enter the date of the order.', 'err.orderDate');
  const wh = optId(i.warehouseId) ?? await defaultWarehouse(db, companyId);
  const out = optId(i.outputWarehouseId) ?? wh;
  await warehouseIn(db, companyId, wh);
  if (out !== wh) await warehouseIn(db, companyId, out);
  const cc = optId(i.costCentreId);
  if (cc && !(await db.query(`SELECT 1 FROM cost_centres WHERE id = $1 AND company_id = $2`, [cc, companyId])).rows[0]) notFound();
  const costs = i.costs === undefined ? undefined : await cleanCosts(db, companyId, i.costs);

  let orderId: string;
  if (!id) {
    const number = await nextNumber(db, companyId, 'production', 'PRD-');
    orderId = (await db.query(
      `INSERT INTO production_orders (company_id, number, bom_id, item_id, planned_qty, batch_qty, normal_scrap_pct, order_date, warehouse_id, output_warehouse_id, cost_centre_id, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, app_user_id()) RETURNING id`, [companyId, number, bom.id, bom.item_id, planned, bom.batch, bom.scrap, date, wh, out, cc, txt(i.notes, 1000)])).rows[0].id;
  } else {
    if (!isId(id)) notFound();
    const cur = (await db.query(`SELECT status FROM production_orders WHERE id = $1 AND company_id = $2 FOR UPDATE`, [id, companyId])).rows[0] ?? notFound();
    if (cur.status !== 'draft') bad('Only a draft order can be changed.', 'err.orderNotDraft');
    await db.query(
      `UPDATE production_orders SET bom_id = $3, item_id = $4, planned_qty = $5, batch_qty = $6, normal_scrap_pct = $7, order_date = $8, warehouse_id = $9, output_warehouse_id = $10, cost_centre_id = $11, notes = $12
        WHERE id = $1 AND company_id = $2`,
      [id, companyId, bom.id, bom.item_id, planned, bom.batch, bom.scrap, date, wh, out, cc, txt(i.notes, 1000)]);
    await db.query(`DELETE FROM production_order_lines WHERE order_id = $1`, [id]);
    orderId = id;
  }
  // The order keeps its own copy of the materials, so changing the formula later does not change an order already made.
  const bl = (await db.query(`SELECT item_id, quantity::text AS q, wastage_pct::text AS w FROM bom_lines WHERE bom_id = $1 ORDER BY line_no`, [bom.id])).rows;
  for (const [n, l] of bl.entries()) {
    const need = requiredQty(l.q, l.w, planned, bom.batch);
    await db.query(`INSERT INTO production_order_lines (company_id, order_id, line_no, item_id, planned_qty, actual_qty, std_qty, wastage_pct) VALUES ($1,$2,$3,$4,$5,$5,$6,$7)`, [companyId, orderId, n + 1, l.item_id, need, l.q, l.w]);
  }
  if (costs) await writeCosts(db, companyId, orderId, costs);
  if (i.outputs !== undefined) await saveOutputs(db, companyId, orderId, bom.item_id, out, i.outputs);
  return orderId;
}

const ORDER_COLS = `o.id, o.number, o.bom_id AS "bomId", b.name AS "bomName", o.item_id AS "itemId", i.name AS "itemName", i.sku AS "itemSku", i.unit,
  o.planned_qty::text AS "plannedQty", o.order_date::text AS "orderDate", o.warehouse_id AS "warehouseId", o.output_warehouse_id AS "outputWarehouseId", o.cost_centre_id AS "costCentreId",
  o.status, o.notes, o.completed_date::text AS "completedDate", o.good_qty::text AS "goodQty", o.scrap_qty::text AS "scrapQty",
  o.material_value::text AS "materialValue", o.finished_value::text AS "finishedValue", o.loss_value::text AS "lossValue", o.conversion_value::text AS "conversionValue",
  o.excess_value::text AS "excessValue", o.abnormal_scrap_value::text AS "abnormalScrapValue", o.recovered_value::text AS "recoveredValue", o.normal_scrap_pct::text AS "normalScrapPct", o.batch_qty::text AS "batchQty", o.journal_entry_id AS "journalEntryId"`;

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
  const costs = (await db.query(
    `SELECT k.id, k.kind, k.description, k.account_id AS "accountId", a.code AS "accountCode", a.name AS "accountName", k.pool_amount::text AS "poolAmount", k.normal_capacity::text AS "normalCapacity", k.amount::text AS amount
       FROM production_order_costs k JOIN accounts a ON a.id = k.account_id WHERE k.order_id = $1 ORDER BY k.line_no`, [id])).rows;
  const outputs = (await db.query(
    `SELECT r.id, r.item_id AS "itemId", i.name AS "itemName", i.sku AS "itemSku", i.unit, r.warehouse_id AS "warehouseId", w.name AS "warehouseName", r.quantity::text AS quantity, r.unit_value::text AS "unitValue", r.value::text AS value
       FROM production_order_outputs r JOIN items i ON i.id = r.item_id JOIN warehouses w ON w.id = r.warehouse_id WHERE r.order_id = $1 ORDER BY r.line_no`, [id])).rows;
  const open = o.status === 'draft';
  return { ...o, lines, costs, outputs, anyShort: open && lines.some((l) => l.short) };
}

export async function cancelOrder(db: Db, id: string): Promise<void> {
  const cid = await companyOfRow(db, 'production_orders', id);
  const cur = (await db.query(`SELECT status FROM production_orders WHERE id = $1 AND company_id = $2 FOR UPDATE`, [id, cid])).rows[0] ?? notFound();
  if (cur.status !== 'draft') bad('Only a draft order can be cancelled.', 'err.orderNotDraft');
  await db.query(`UPDATE production_orders SET status = 'cancelled' WHERE id = $1`, [id]);
}

/** Complete production: materials out at the warehouse average, finished goods in at that cost plus the conversion costs, abnormal waste written off. All or nothing.
 *  The figures come from the database function production_figures(), which the completion trigger also uses to check what was posted. */
export async function completeOrder(db: Db, id: string, c: CompleteInput) {
  const companyId = await companyOfRow(db, 'production_orders', id);
  const o = (await db.query(
    `SELECT id, number, status, item_id AS "itemId", output_warehouse_id AS "outWh", cost_centre_id AS cc FROM production_orders WHERE id = $1 AND company_id = $2 FOR UPDATE`, [id, companyId])).rows[0] ?? notFound();
  if (o.status !== 'draft') bad('Only a draft order can be completed.', 'err.orderNotDraft');
  const date = c.date && DATE.test(String(c.date)) ? String(c.date) : bad('Enter the date the production was completed.', 'err.orderDate');
  const good = qty(c.goodQty ?? '0', 'err.prodOutput', 'Enter the good quantity and the scrapped quantity as numbers (up to 3 decimals).', true);
  const scrap = qty(c.scrapQty ?? '0', 'err.prodOutput', 'Enter the good quantity and the scrapped quantity as numbers (up to 3 decimals).', true);
  if (Number(good) + Number(scrap) <= 0) bad('Enter the good quantity or the scrapped quantity.', 'err.prodOutput');
  if ((await db.query(`SELECT 1 FROM periods WHERE company_id = $1 AND $2::date BETWEEN start_date AND end_date AND locked_at IS NOT NULL LIMIT 1`, [companyId, date])).rows[0])
    bad('This period is locked. Choose a date in an open period.', 'err.periodLocked');

  // the quantities really used and the conversion costs of the run, where they are given now
  const lineRows = (await db.query(`SELECT id FROM production_order_lines WHERE order_id = $1`, [id])).rows.map((r) => r.id as string);
  for (const l of c.lines ?? []) {
    if (!isId(l.id) || !lineRows.includes(l.id)) notFound();
    const actual = qty(l.actualQty ?? '0', 'err.prodLineQty', 'Enter the quantity used as a number (up to 3 decimals).', true);
    await db.query(`UPDATE production_order_lines SET actual_qty = $2 WHERE id = $1`, [l.id, actual]);
  }
  if (c.costs !== undefined) await writeCosts(db, companyId, id, await cleanCosts(db, companyId, c.costs));
  if (c.outputs !== undefined) await saveOutputs(db, companyId, id, o.itemId, o.outWh, c.outputs);
  if (lineRows.length === 0) bad('A production order needs at least one material.', 'err.bomNoLines');

  // what the run costs: one function, shared with the database trigger that checks the posting
  let f: Figures;
  try {
    f = (await db.query(`SELECT production_figures(o, $2::numeric, $3::numeric) AS f FROM production_orders o WHERE o.id = $1`, [id, good, scrap])).rows[0].f as Figures;
  } catch (e) {
    const msg = String((e as { message?: string })?.message ?? '');
    if (/Not enough stock/i.test(msg)) throw new HttpError(400, msg, 'err.prodNotEnough');
    if (/more than the cost of the run/i.test(msg)) throw new HttpError(400, msg, 'err.prodRecoveryHigh');
    throw e;
  }

  // a cost can be moved into stock only if it has been recorded as an expense in that account (nothing is counted twice)
  const took = new Map<string, bigint>();
  for (const k of f.costs) took.set(k.account_id, (took.get(k.account_id) ?? 0n) + toMinor(k.absorbed));
  for (const [accountId, amount] of took) {
    const bal = (await db.query(
      `SELECT coalesce(sum(l.debit - l.credit), 0)::text AS b, (SELECT name FROM accounts WHERE id = $1) AS name FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
        WHERE l.account_id = $1 AND e.entry_date <= $2`, [accountId, date])).rows[0];
    if (toMinor(bal.b) < amount) bad(`The cost of ${bal.name} to move into stock (${fromMinor(amount)}) is more than has been recorded as an expense in that account up to this date (${bal.b}). Record the cost first, or take on less.`, 'err.prodCostExceeds');
  }

  let entryId: string | null = null;
  const conversion = toMinor(f.conversion), loss = toMinor(f.loss);
  if (conversion > 0n || loss > 0n) {
    const inv = await accountByCode(db, companyId, '1300');
    const lines: { accountId: string; costCentreId?: string | null; debit?: string; credit?: string }[] = [];
    if (conversion > 0n) {
      lines.push({ accountId: inv, debit: f.conversion });
      for (const [accountId, amount] of took) lines.push({ accountId, costCentreId: o.cc ?? null, credit: fromMinor(amount) });
    }
    if (loss > 0n) {
      const waste = await accountByCode(db, companyId, '5360');
      lines.push({ accountId: waste, costCentreId: o.cc ?? null, debit: f.loss }, { accountId: inv, credit: f.loss });
    }
    entryId = await postEntry(db, { companyId, entryDate: date, memo: `${o.number} · production`, sourceType: 'production', sourceId: id, lines });
  }
  try {
    await db.query(`UPDATE production_orders SET status = 'completed', completed_date = $2, good_qty = $3, scrap_qty = $4, journal_entry_id = $5 WHERE id = $1`, [id, date, good, scrap, entryId]);
  } catch (e) {
    const msg = String((e as { message?: string })?.message ?? '');
    if (/Not enough stock/i.test(msg)) throw new HttpError(400, msg, 'err.prodNotEnough');
    if (/period is locked/i.test(msg)) throw new HttpError(400, msg, 'err.periodLocked');
    if (/more than has been recorded as an expense/i.test(msg)) throw new HttpError(400, msg, 'err.prodCostExceeds');
    throw e;
  }
  return {
    materialValue: f.material, conversionValue: f.conversion, excessValue: f.excess, abnormalScrapValue: f.abnormal_scrap, lossValue: f.loss, recoveredValue: f.recovered, finishedValue: f.finished,
    unitCost: unitCost(f.finished, good), journalEntryId: entryId,
  };
}

interface Figures {
  material: string; excess: string; conversion: string; abnormal_scrap: string; loss_gross: string; recovered: string; recovered_to_loss: string; recovered_to_good: string; loss: string; finished: string;
  lines: { id: string; item_id: string; qty: string; value: string; excess: string }[]; costs: { id: string; account_id: string; absorbed: string }[]; outputs: { id: string; item_id: string; warehouse_id: string; qty: string; value: string }[];
}

/** The company a formula or an order belongs to (the person must be able to see it and the company must have the module). */
export const companyOfBom = (db: Db, id: string): Promise<string> => companyOfRow(db, 'boms', id);
export const companyOfOrder = (db: Db, id: string): Promise<string> => companyOfRow(db, 'production_orders', id);
