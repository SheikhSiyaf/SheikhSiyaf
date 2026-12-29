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
import { quickNote } from './inventoryService.js';
import { requiredQty, maxMakeable, unitCost, splitJointCost, COST_SPLITS, COST_KINDS, FIXED_KINDS, type CostKind, type CostSplit } from '../production/rules.js';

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
  const suppliers = (await db.query(`SELECT id, name, name_ar AS "nameAr" FROM contacts WHERE company_id = $1 AND is_supplier AND status = 'active' ORDER BY name`, [companyId])).rows;
  return { items, warehouses, costCentres, expenseAccounts, suppliers };
}

// ------------------------------------------------------------------ formulas
export interface BomLineInput { itemId?: string; quantity?: string | number; wastagePct?: string | number | null }
export interface BomCoInput { itemId?: string; unitPrice?: string | number | null; sharePct?: string | number | null }
export interface BomInput { costSplit?: string; mainUnitPrice?: string | number | null; mainSharePct?: string | number | null; coProducts?: BomCoInput[]; trackLots?: boolean; shelfLifeDays?: string | number | null; name?: string; itemId?: string; batchQty?: string | number; normalScrapPct?: string | number | null; notes?: string | null; status?: string; lines?: BomLineInput[] }
const BOM_COLS = `b.id, b.name, b.item_id AS "itemId", b.batch_qty::text AS "batchQty", b.normal_scrap_pct::text AS "normalScrapPct", b.notes, b.status, b.track_lots AS "trackLots", b.shelf_life_days AS "shelfLifeDays",
  b.cost_split AS "costSplit", b.main_unit_price::text AS "mainUnitPrice", b.main_share_pct::text AS "mainSharePct"`;

export async function listBoms(db: Db, companyId: string) {
  if (!(await moduleOn(db, companyId))) return [];
  return (await db.query(
    `SELECT ${BOM_COLS}, i.name AS "itemName", i.sku AS "itemSku", i.unit,
            (SELECT count(*)::int FROM bom_lines l WHERE l.bom_id = b.id) AS "lineCount", (SELECT count(*)::int FROM bom_co_products k WHERE k.bom_id = b.id) AS "coCount"
       FROM boms b JOIN items i ON i.id = b.item_id WHERE b.company_id = $1 ORDER BY (b.status = 'archived'), lower(b.name)`, [companyId])).rows;
}

export async function getBom(db: Db, id: string, companyId?: string) {
  const cid = await companyOfRow(db, 'boms', id);
  if (companyId && companyId !== cid) notFound();
  const b = (await db.query(`SELECT ${BOM_COLS}, i.name AS "itemName", i.unit FROM boms b JOIN items i ON i.id = b.item_id WHERE b.id = $1`, [id])).rows[0] ?? notFound();
  const lines = (await db.query(
    `SELECT l.id, l.item_id AS "itemId", l.quantity::text AS quantity, l.wastage_pct::text AS "wastagePct", i.name AS "itemName", i.sku AS "itemSku", i.unit
       FROM bom_lines l JOIN items i ON i.id = l.item_id WHERE l.bom_id = $1 ORDER BY l.line_no`, [id])).rows;
  const coProducts = (await db.query(
    `SELECT k.id, k.item_id AS "itemId", k.unit_price::text AS "unitPrice", k.share_pct::text AS "sharePct", i.name AS "itemName", i.sku AS "itemSku", i.unit
       FROM bom_co_products k JOIN items i ON i.id = k.item_id WHERE k.bom_id = $1 ORDER BY k.line_no`, [id])).rows;
  return { ...b, lines, coProducts };
}

/** The other grades of a formula and how the cost is shared (0187). Several grades need the sharing basis to be complete: every price, or every share (adding up to 100). */
function cleanGrades(i: BomInput, mainItemId: string): { split: CostSplit; mainPrice: string | null; mainPct: string | null; grades: { itemId: string; price: string | null; pct: string | null }[] } {
  const split = (COST_SPLITS as readonly string[]).includes(String(i.costSplit ?? 'weight')) ? (String(i.costSplit ?? 'weight') as CostSplit) : bad('Choose how the cost is shared: by weight, by selling value or by percentage.', 'err.bomSplit');
  const raw = Array.isArray(i.coProducts) ? i.coProducts : [];
  const money = (v: unknown, key: string, message: string): string | null => {
    const t = String(v ?? '').replace(/,/g, '').trim();
    if (t === '') return null;
    if (!/^\d+(\.\d{1,2})?$/.test(t) || Number(t) <= 0) bad(message, key);
    return t;
  };
  const pct = (v: unknown): string | null => {
    const t = String(v ?? '').replace(/,/g, '').trim();
    if (t === '') return null;
    if (!/^\d+(\.\d{1,2})?$/.test(t) || Number(t) <= 0 || Number(t) > 100) bad('A share is a percentage more than 0 and up to 100.', 'err.bomSharePct');
    return t;
  };
  const seen = new Set<string>();
  const grades = raw.map((g) => {
    if (!isId(g.itemId)) bad('Choose the item of each grade.', 'err.bomGradeItem');
    if (g.itemId === mainItemId) bad('A grade cannot be the item the formula already makes.', 'err.bomGradeSelf');
    if (seen.has(g.itemId as string)) bad('Each grade can be listed once.', 'err.bomGradeDuplicate');
    seen.add(g.itemId as string);
    return { itemId: g.itemId as string, price: money(g.unitPrice, 'err.bomGradePrice', 'Enter the selling price per unit as an amount more than 0.'), pct: pct(g.sharePct) };
  });
  const mainPrice = money(i.mainUnitPrice, 'err.bomGradePrice', 'Enter the selling price per unit as an amount more than 0.'), mainPct = pct(i.mainSharePct);
  if (grades.length === 0) return { split: 'weight', mainPrice: null, mainPct: null, grades };
  if (split === 'value' && (!mainPrice || grades.some((g) => !g.price))) bad('To share the cost by selling value, give every grade, the main item included, its selling price.', 'err.bomSplitPrices');
  if (split === 'percent') {
    if (!mainPct || grades.some((g) => !g.pct)) bad('To share the cost by percentage, give every grade, the main item included, its share.', 'err.bomSplitShares');
    const total = grades.reduce((t, g) => t + Math.round(Number(g.pct) * 100), Math.round(Number(mainPct) * 100));
    if (total !== 10000) bad('The shares must add up to 100%.', 'err.bomSplitTotal');
  }
  return { split, mainPrice: split === 'value' ? mainPrice : null, mainPct: split === 'percent' ? mainPct : null, grades: grades.map((g) => ({ ...g, price: split === 'value' ? g.price : null, pct: split === 'percent' ? g.pct : null })) };
}

export async function saveBom(db: Db, companyId: string, i: BomInput, id?: string): Promise<string> {
  await requireModule(db, companyId);
  const name = txt(i.name, 120) ?? bad('Enter the name of the formula.', 'err.bomName');
  if (!i.itemId) bad('Choose the item this formula makes.', 'err.bomItem');
  const batch = qty(i.batchQty, 'err.bomBatch', 'Enter how many units one batch makes (more than 0, up to 3 decimals).');
  const status = i.status === 'archived' ? 'archived' : 'active';
  const scrapPct = String(i.normalScrapPct ?? '0').replace(/,/g, '').trim() || '0';
  if (!/^\d+(\.\d{1,2})?$/.test(scrapPct) || Number(scrapPct) > 100) bad('The normal scrap rate is a percentage from 0 to 100.', 'err.bomScrapPct');
  // Lots (0164): the good output of an order gets a lot number, and an expiry date when a shelf life is given.
  const trackLots = i.trackLots === true;
  const rawShelf = String(i.shelfLifeDays ?? '').trim();
  let shelf: number | null = null;
  if (rawShelf !== '') {
    if (!/^\d{1,5}$/.test(rawShelf) || Number(rawShelf) === 0) bad('The shelf life is a whole number of days, more than 0.', 'err.shelfLife');
    if (!trackLots) bad('Turn on lots to give a shelf life.', 'err.shelfLifeNeedsLots');
    shelf = Number(rawShelf);
  }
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
  const joint = cleanGrades(i, i.itemId as string);
  for (const g of joint.grades) { await itemIn(db, companyId, g.itemId); if (seen.has(g.itemId)) bad('A grade of the run cannot also be one of its materials.', 'err.bomGradeMaterial'); }
  if (joint.grades.length > 0) {
    const units = (await db.query(`SELECT unit FROM items WHERE id = ANY ($1::uuid[])`, [[i.itemId, ...joint.grades.map((g) => g.itemId)]])).rows.map((r) => r.unit as string | null);
    if (new Set(units).size > 1) bad('The grades of one run must use the same unit as the main item.', 'err.bomGradeUnit');
  }
  let bomId: string;
  try {
    if (!id) {
      bomId = (await db.query(
        `INSERT INTO boms (company_id, name, item_id, batch_qty, normal_scrap_pct, notes, status, track_lots, shelf_life_days, cost_split, main_unit_price, main_share_pct, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, app_user_id()) RETURNING id`,
        [companyId, name, i.itemId, batch, scrapPct, txt(i.notes, 1000), status, trackLots, shelf, joint.split, joint.mainPrice, joint.mainPct])).rows[0].id;
    } else {
      if (!isId(id)) notFound();
      const r = await db.query(`UPDATE boms SET name = $3, item_id = $4, batch_qty = $5, normal_scrap_pct = $6, notes = $7, status = $8, track_lots = $9, shelf_life_days = $10, cost_split = $11, main_unit_price = $12, main_share_pct = $13 WHERE id = $1 AND company_id = $2 RETURNING id`,
        [id, companyId, name, i.itemId, batch, scrapPct, txt(i.notes, 1000), status, trackLots, shelf, joint.split, joint.mainPrice, joint.mainPct]);
      bomId = r.rows[0]?.id ?? notFound();
      await db.query(`DELETE FROM bom_co_products WHERE bom_id = $1`, [bomId]);
      await db.query(`DELETE FROM bom_lines WHERE bom_id = $1`, [bomId]);   // the materials are replaced; orders already made keep their own copy
    }
  } catch (e) {
    if ((e as { code?: string })?.code === '23505') return bad('A formula with this name already exists.', 'err.bomDuplicateName');
    throw e;
  }
  for (const [n, l] of clean.entries())
    await db.query(`INSERT INTO bom_lines (company_id, bom_id, line_no, item_id, quantity, wastage_pct) VALUES ($1,$2,$3,$4,$5,$6)`, [companyId, bomId, n + 1, l.itemId, l.quantity, l.wastage]);
  for (const [n, g] of joint.grades.entries())
    await db.query(`INSERT INTO bom_co_products (company_id, bom_id, line_no, item_id, unit_price, share_pct) VALUES ($1,$2,$3,$4,$5,$6)`, [companyId, bomId, n + 1, g.itemId, g.price, g.pct]);
  return bomId;
}

// ------------------------------------------------------------------ production orders
export interface CostInput { billId?: string | null; kind?: string; description?: string | null; accountId?: string; amount?: string | number; normalCapacity?: string | number | null }
export interface OutputInput { id?: string; itemId?: string; quantity?: string | number; unitValue?: string | number | null; warehouseId?: string | null }
export interface OrderInput { plannedStart?: string | null; plannedEnd?: string | null; processorId?: string | null; costs?: CostInput[]; outputs?: OutputInput[]; bomId?: string; plannedQty?: string | number; orderDate?: string; warehouseId?: string | null; outputWarehouseId?: string | null; costCentreId?: string | null; notes?: string | null }
export interface CompleteInput { coProducts?: { id?: string; quantity?: string | number }[]; lotNo?: string; expiryDate?: string | null; costs?: CostInput[]; outputs?: OutputInput[]; date?: string; goodQty?: string | number; scrapQty?: string | number; lines?: { id?: string; actualQty?: string | number }[] }

async function defaultWarehouse(db: Db, companyId: string): Promise<string> {
  const r = (await db.query(`SELECT id FROM warehouses WHERE company_id = $1 AND status = 'active' ORDER BY is_default DESC, created_at LIMIT 1`, [companyId])).rows[0];
  return r?.id ?? bad('Add a warehouse first.', 'err.prodNoWarehouse');
}
async function warehouseIn(db: Db, companyId: string, id: string): Promise<void> {
  if (!isId(id) || !(await db.query(`SELECT 1 FROM warehouses WHERE id = $1 AND company_id = $2`, [id, companyId])).rows[0]) notFound();
}

/** The conversion costs of an order: labour and variable overhead are what the run used; a fixed overhead or depreciation line gives the period's pool and the normal capacity of the plant. */
async function cleanCosts(db: Db, companyId: string, costs: CostInput[] | undefined) {
  const out: { kind: CostKind; description: string | null; accountId: string; amount: string; normalCapacity: string | null; billId: string | null }[] = [];
  for (const c of costs ?? []) {
    const kind = (COST_KINDS as readonly string[]).includes(String(c.kind)) ? (c.kind as CostKind) : bad('Choose what kind of cost this is.', 'err.costKind');
    const raw = String(c.amount ?? '').replace(/,/g, '').trim();
    if (!/^\d+(\.\d{1,2})?$/.test(raw) || Number(raw) === 0) bad('Enter each cost as an amount more than 0.', 'err.costAmount');
    let cap: string | null = null;
    if ((FIXED_KINDS as readonly string[]).includes(kind)) cap = qty(c.normalCapacity, 'err.costCapacity', 'A fixed overhead or depreciation needs the normal capacity of the plant, in units for the same period (more than 0).');
    if (!isId(c.accountId)) bad('Choose the expense account the cost is recorded in.', 'err.costAccount');
    const a = (await db.query(`SELECT code, type FROM accounts WHERE id = $1 AND company_id = $2`, [c.accountId, companyId])).rows[0] ?? notFound();
    if (a.type !== 'expense' || EXCLUDED_ACCOUNTS.includes(a.code)) bad('Only a production cost can be moved into the cost of stock: not selling, administration or storage costs.', 'err.costAccount');
    const billId = optId(c.billId);
    if (billId && kind !== 'outside_processing') bad('Only an outside processing cost can come from a bill.', 'err.costBill');
    out.push({ kind, description: txt(c.description, 200), accountId: c.accountId as string, amount: raw, normalCapacity: cap, billId });
  }
  return out;
}
async function writeCosts(db: Db, companyId: string, orderId: string, costs: Awaited<ReturnType<typeof cleanCosts>>) {
  await db.query(`DELETE FROM production_order_costs WHERE order_id = $1`, [orderId]);
  for (const [n, c] of costs.entries()) {
    try {
      await db.query(`INSERT INTO production_order_costs (company_id, order_id, line_no, kind, description, account_id, pool_amount, normal_capacity, bill_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [companyId, orderId, n + 1, c.kind, c.description, c.accountId, c.amount, c.normalCapacity, c.billId]);
    } catch (e) {
      const msg = String((e as { message?: string })?.message ?? '');
      if (/from the processor named/i.test(msg)) throw new HttpError(400, msg, 'err.costBillProcessor');
      if (/more of this bill/i.test(msg)) throw new HttpError(400, msg, 'err.costBillOver');
      if (/issued bill of this company|only an outside processing/i.test(msg)) throw new HttpError(400, msg, 'err.costBill');
      throw e;
    }
  }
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
  const bom = (await db.query(`SELECT id, item_id, batch_qty::text AS batch, normal_scrap_pct::text AS scrap, status, track_lots AS "trackLots", shelf_life_days AS shelf, cost_split AS split, main_unit_price::text AS "mainPrice", main_share_pct::text AS "mainPct" FROM boms WHERE id = $1 AND company_id = $2`, [i.bomId, companyId])).rows[0] ?? notFound();
  // the outside company that does the work, if any (0164): a supplier of this company
  const processor = optId(i.processorId);
  if (processor && !(await db.query(`SELECT 1 FROM contacts WHERE id = $1 AND company_id = $2 AND is_supplier`, [processor, companyId])).rows[0]) bad('Choose one of your suppliers as the processor.', 'err.processor');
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
  // planned dates (0165): optional; an end needs a start and cannot be before it
  const day = (v: unknown): string | null => (v === undefined || v === null || v === '' ? null : typeof v === 'string' && DATE.test(v) && !Number.isNaN(Date.parse(v)) ? v : bad('Enter the planned dates as dates, the end not before the start.', 'err.orderPlanDates'));
  const planStart = day(i.plannedStart), planEnd = day(i.plannedEnd);
  if (planEnd && (!planStart || planEnd < planStart)) bad('Enter the planned dates as dates, the end not before the start.', 'err.orderPlanDates');

  let orderId: string;
  if (!id) {
    const number = await nextNumber(db, companyId, 'production', 'PRD-');
    orderId = (await db.query(
      `INSERT INTO production_orders (company_id, number, bom_id, item_id, planned_qty, batch_qty, normal_scrap_pct, order_date, warehouse_id, output_warehouse_id, cost_centre_id, notes, processor_id, track_lots, shelf_life_days, planned_start, planned_end, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17, app_user_id()) RETURNING id`, [companyId, number, bom.id, bom.item_id, planned, bom.batch, bom.scrap, date, wh, out, cc, txt(i.notes, 1000), processor, bom.trackLots, bom.shelf, planStart, planEnd])).rows[0].id;
  } else {
    if (!isId(id)) notFound();
    const cur = (await db.query(`SELECT status FROM production_orders WHERE id = $1 AND company_id = $2 FOR UPDATE`, [id, companyId])).rows[0] ?? notFound();
    if (cur.status !== 'draft') bad('Only a draft order can be changed.', 'err.orderNotDraft');
    await db.query(
      `UPDATE production_orders SET bom_id = $3, item_id = $4, planned_qty = $5, batch_qty = $6, normal_scrap_pct = $7, order_date = $8, warehouse_id = $9, output_warehouse_id = $10, cost_centre_id = $11, notes = $12, processor_id = $13, track_lots = $14, shelf_life_days = $15, planned_start = $16, planned_end = $17
        WHERE id = $1 AND company_id = $2`,
      [id, companyId, bom.id, bom.item_id, planned, bom.batch, bom.scrap, date, wh, out, cc, txt(i.notes, 1000), processor, bom.trackLots, bom.shelf, planStart, planEnd]);
    await db.query(`DELETE FROM production_order_lines WHERE order_id = $1`, [id]);
    orderId = id;
  }
  // The order keeps its own copy of the materials, so changing the formula later does not change an order already made.
  const bl = (await db.query(`SELECT item_id, quantity::text AS q, wastage_pct::text AS w FROM bom_lines WHERE bom_id = $1 ORDER BY line_no`, [bom.id])).rows;
  for (const [n, l] of bl.entries()) {
    const need = requiredQty(l.q, l.w, planned, bom.batch);
    await db.query(`INSERT INTO production_order_lines (company_id, order_id, line_no, item_id, planned_qty, actual_qty, std_qty, wastage_pct) VALUES ($1,$2,$3,$4,$5,$5,$6,$7)`, [companyId, orderId, n + 1, l.item_id, need, l.q, l.w]);
  }
  // The other grades of the formula (0187): the order keeps its own copy of them and of how the cost is shared, so editing the formula later changes no order already made.
  await db.query(`UPDATE production_orders SET cost_split = $2, main_unit_price = $3, main_share_pct = $4 WHERE id = $1`, [orderId, bom.split, bom.mainPrice, bom.mainPct]);
  await db.query(`DELETE FROM production_order_co_products WHERE order_id = $1`, [orderId]);
  const grades = (await db.query(`SELECT item_id, unit_price::text AS price, share_pct::text AS pct FROM bom_co_products WHERE bom_id = $1 ORDER BY line_no`, [bom.id])).rows;
  for (const [n, g] of grades.entries())
    await db.query(`INSERT INTO production_order_co_products (company_id, order_id, line_no, item_id, warehouse_id, unit_price, share_pct) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [companyId, orderId, n + 1, g.item_id, out, g.price, g.pct]);
  if (costs) await writeCosts(db, companyId, orderId, costs);
  if (i.outputs !== undefined) await saveOutputs(db, companyId, orderId, bom.item_id, out, i.outputs);
  return orderId;
}

const ORDER_COLS = `o.id, o.number, o.bom_id AS "bomId", b.name AS "bomName", o.item_id AS "itemId", i.name AS "itemName", i.sku AS "itemSku", i.unit,
  o.planned_qty::text AS "plannedQty", o.order_date::text AS "orderDate", o.warehouse_id AS "warehouseId", o.output_warehouse_id AS "outputWarehouseId", o.cost_centre_id AS "costCentreId",
  o.status, o.notes, o.planned_start::text AS "plannedStart", o.planned_end::text AS "plannedEnd", o.processor_id AS "processorId", (SELECT c.name FROM contacts c WHERE c.id = o.processor_id) AS "processorName", o.track_lots AS "trackLots", o.shelf_life_days AS "shelfLifeDays", o.completed_date::text AS "completedDate", o.good_qty::text AS "goodQty", o.scrap_qty::text AS "scrapQty",
  o.material_value::text AS "materialValue", o.finished_value::text AS "finishedValue", o.loss_value::text AS "lossValue", o.conversion_value::text AS "conversionValue",
  o.excess_value::text AS "excessValue", o.abnormal_scrap_value::text AS "abnormalScrapValue", o.recovered_value::text AS "recoveredValue", o.normal_scrap_pct::text AS "normalScrapPct", o.batch_qty::text AS "batchQty", o.journal_entry_id AS "journalEntryId",
  o.cost_split AS "costSplit", o.main_unit_price::text AS "mainUnitPrice", o.main_share_pct::text AS "mainSharePct",
  (SELECT count(*)::int FROM production_order_co_products k WHERE k.order_id = o.id) AS "coCount"`;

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
    `SELECT k.id, k.kind, k.description, k.account_id AS "accountId", a.code AS "accountCode", a.name AS "accountName", k.pool_amount::text AS "poolAmount", k.normal_capacity::text AS "normalCapacity", k.amount::text AS amount,
            k.bill_id AS "billId", (SELECT d.number FROM documents d WHERE d.id = k.bill_id) AS "billNumber"
       FROM production_order_costs k JOIN accounts a ON a.id = k.account_id WHERE k.order_id = $1 ORDER BY k.line_no`, [id])).rows;
  const outputs = (await db.query(
    `SELECT r.id, r.item_id AS "itemId", i.name AS "itemName", i.sku AS "itemSku", i.unit, r.warehouse_id AS "warehouseId", w.name AS "warehouseName", r.quantity::text AS quantity, r.unit_value::text AS "unitValue", r.value::text AS value
       FROM production_order_outputs r JOIN items i ON i.id = r.item_id JOIN warehouses w ON w.id = r.warehouse_id WHERE r.order_id = $1 ORDER BY r.line_no`, [id])).rows;
  const lots = (await db.query(
    `SELECT l.id, l.item_id AS "itemId", i.name AS "itemName", i.unit, l.lot_no AS "lotNo", l.produced_qty::text AS "producedQty", l.used_qty::text AS "usedQty", l.produced_date::text AS "producedDate", l.expiry_date::text AS "expiryDate"
       FROM production_lots l JOIN items i ON i.id = l.item_id WHERE l.order_id = $1 ORDER BY (l.item_id <> $2), i.name`, [id, o.itemId])).rows;
  const lot = lots.find((l) => l.itemId === o.itemId) ?? null;
  // the other grades of the run, and what each took of the cost (the main grade took the rest)
  const coProducts = (await db.query(
    `SELECT k.id, k.item_id AS "itemId", i.name AS "itemName", i.sku AS "itemSku", i.unit, k.warehouse_id AS "warehouseId", w.name AS "warehouseName", k.unit_price::text AS "unitPrice", k.share_pct::text AS "sharePct",
            k.quantity::text AS quantity, k.value::text AS value
       FROM production_order_co_products k JOIN items i ON i.id = k.item_id JOIN warehouses w ON w.id = k.warehouse_id WHERE k.order_id = $1 ORDER BY k.line_no`, [id])).rows;
  const mainValue = o.status === 'completed' ? fromMinor(toMinor(o.finishedValue ?? '0') - coProducts.reduce((t, k) => t + toMinor(k.value ?? '0'), 0n)) : null;
  const lotUses = (await db.query(
    `SELECT u.id, l.lot_no AS "lotNo", i.name AS "itemName", i.unit, u.qty::text AS qty, l.expiry_date::text AS "expiryDate", o2.number AS "madeBy"
       FROM production_lot_uses u JOIN production_lots l ON l.id = u.lot_id JOIN items i ON i.id = l.item_id JOIN production_orders o2 ON o2.id = l.order_id
      WHERE u.order_id = $1 ORDER BY i.name, l.expiry_date NULLS LAST`, [id])).rows;
  const open = o.status === 'draft';
  return { ...o, lines, costs, outputs, lot, lots, coProducts, mainValue, lotUses, anyShort: open && lines.some((l) => l.short) };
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
    `SELECT id, number, status, cost_split AS split, main_unit_price::text AS "mainPrice", main_share_pct::text AS "mainPct", item_id AS "itemId", output_warehouse_id AS "outWh", warehouse_id AS "fromWh", cost_centre_id AS cc, track_lots AS "trackLots", shelf_life_days AS shelf FROM production_orders WHERE id = $1 AND company_id = $2 FOR UPDATE`, [id, companyId])).rows[0] ?? notFound();
  if (o.status !== 'draft') bad('Only a draft order can be completed.', 'err.orderNotDraft');
  const date = c.date && DATE.test(String(c.date)) ? String(c.date) : bad('Enter the date the production was completed.', 'err.orderDate');
  // The lot of the good output (0164): the number given or the order's own, and an expiry date from the shelf life unless one is given.
  const lotNo = o.trackLots ? (txt(c.lotNo, 60) ?? o.number) : null;
  let expiry: string | null = null;
  if (o.trackLots) {
    if (c.expiryDate) {
      if (!DATE.test(String(c.expiryDate)) || String(c.expiryDate) < date) bad('The expiry date cannot be before the day of production.', 'err.lotExpiry');
      expiry = String(c.expiryDate);
    } else if (o.shelf) {
      expiry = (await db.query(`SELECT ($1::date + $2::int)::text AS d`, [date, o.shelf])).rows[0].d as string;
    }
    for (const itemId of [o.itemId, ...(await db.query(`SELECT item_id FROM production_order_co_products WHERE order_id = $1`, [id])).rows.map((r) => r.item_id as string)])
      if ((await db.query(`SELECT 1 FROM production_lots WHERE company_id = $1 AND item_id = $2 AND lot_no = $3`, [companyId, itemId, lotNo])).rows[0]) bad('That lot number is already used for this item.', 'err.lotDuplicate');
  }
  const good = qty(c.goodQty ?? '0', 'err.prodOutput', 'Enter the good quantity and the scrapped quantity as numbers (up to 3 decimals).', true);
  const scrap = qty(c.scrapQty ?? '0', 'err.prodOutput', 'Enter the good quantity and the scrapped quantity as numbers (up to 3 decimals).', true);
  // the good quantity of each other grade (0187): they count as good output with the main grade's
  const gradeRows = (await db.query(`SELECT id FROM production_order_co_products WHERE order_id = $1`, [id])).rows.map((r) => r.id as string);
  for (const g of c.coProducts ?? []) {
    if (!isId(g.id) || !gradeRows.includes(g.id)) notFound();
    const q = qty(g.quantity ?? '0', 'err.prodOutput', 'Enter the good quantity and the scrapped quantity as numbers (up to 3 decimals).', true);
    await db.query(`UPDATE production_order_co_products SET quantity = $2 WHERE id = $1`, [g.id, q]);
  }
  const madeGrades = (await db.query(`SELECT k.id, k.item_id AS "itemId", k.warehouse_id AS "wh", k.quantity::text AS q, k.unit_price::text AS price, k.share_pct::text AS pct FROM production_order_co_products k WHERE k.order_id = $1 AND k.quantity > 0 ORDER BY k.line_no`, [id])).rows;
  const totalGood = madeGrades.reduce((t, g) => t + toMilliQ(g.q), toMilliQ(good));
  if (totalGood + toMilliQ(scrap) <= 0n) bad('Enter the good quantity or the scrapped quantity.', 'err.prodOutput');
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
    f = (await db.query(`SELECT production_figures(o, $2::numeric, $3::numeric) AS f FROM production_orders o WHERE o.id = $1`, [id, milliToDecimal(totalGood), scrap])).rows[0].f as Figures;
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
  // Lots (0164): the materials are matched to lots of earlier production, earliest expiry first and never an expired one; the good output becomes a lot.
  const expiredLots = await useMaterialLots(db, companyId, id, o.fromWh, date);
  if (o.trackLots && Number(good) > 0) {
    await db.query(`INSERT INTO production_lots (company_id, order_id, item_id, warehouse_id, lot_no, produced_qty, produced_date, expiry_date) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [companyId, id, o.itemId, o.outWh, lotNo, good, date, expiry]);
  }
  if (o.trackLots) for (const g of madeGrades)   // every other grade gets a lot with the same number and the same expiry rule
    await db.query(`INSERT INTO production_lots (company_id, order_id, item_id, warehouse_id, lot_no, produced_qty, produced_date, expiry_date) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [companyId, id, g.itemId, g.wh, lotNo, g.q, date, expiry]);
  // what each grade took of the cost (the same rule the database used)
  const shares = splitJointCost(f.finished, o.split as CostSplit, [{ key: 'main', qty: good, unitPrice: o.mainPrice, sharePct: o.mainPct },
    ...madeGrades.map((g) => ({ key: g.id as string, qty: g.q as string, unitPrice: g.price as string | null, sharePct: g.pct as string | null }))]);
  const names = new Map((await db.query(`SELECT id, name FROM items WHERE company_id = $1`, [companyId])).rows.map((r) => [r.id as string, r.name as string]));
  const grades = shares.map((x) => ({ itemId: x.key === 'main' ? o.itemId : madeGrades.find((g) => g.id === x.key)!.itemId as string, itemName: '', qty: x.qty, value: x.value, unitCost: x.unitCost }))
    .map((x) => ({ ...x, itemName: names.get(x.itemId) ?? '' }));
  return {
    grades,
    materialValue: f.material, conversionValue: f.conversion, excessValue: f.excess, abnormalScrapValue: f.abnormal_scrap, lossValue: f.loss, recoveredValue: f.recovered, finishedValue: f.finished,
    unitCost: grades[0]?.unitCost ?? null, journalEntryId: entryId, lotNo: o.trackLots && Number(good) > 0 ? lotNo : null, expiryDate: o.trackLots && Number(good) > 0 ? expiry : null, expiredLots,
  };
}

const milli = (s: string): bigint => BigInt(String(s).replace('.', ''));
const toMilliQ = (v: string): bigint => { const [w = '0', fr = ''] = String(v).split('.'); return BigInt(w) * 1000n + BigInt(fr.padEnd(3, '0').slice(0, 3)); };   // a quantity of any decimals, in thousandths
const milliToDecimal = (n: bigint): string => `${n / 1000n}.${String(n % 1000n).padStart(3, '0')}`;
const fromMilli = (n: bigint): string => `${n / 1000n}.${String(n % 1000n).padStart(3, '0')}`;

/** Matches what an order used to the lots of earlier production in the same warehouse: earliest expiry first, a lot without an expiry last, never an expired lot.
 *  Material that no lot covers (bought stock, or stock from before lots) is simply not matched. Returns the numbers of the expired lots that were left alone. */
async function useMaterialLots(db: Db, companyId: string, orderId: string, warehouseId: string, date: string): Promise<string[]> {
  const lines = (await db.query(`SELECT item_id AS "itemId", actual_qty::text AS q FROM production_order_lines WHERE order_id = $1`, [orderId])).rows;
  const expired: string[] = [];
  for (const l of lines) {
    let need = milli(l.q);
    if (need <= 0n) continue;
    const lots = (await db.query(
      `SELECT id, lot_no AS "lotNo", expiry_date::text AS exp, (produced_qty - used_qty)::text AS left FROM production_lots
        WHERE company_id = $1 AND item_id = $2 AND warehouse_id = $3 AND produced_qty > used_qty
        ORDER BY expiry_date NULLS LAST, produced_date, created_at FOR UPDATE`, [companyId, l.itemId, warehouseId])).rows;
    for (const lot of lots) {
      if (lot.exp && lot.exp < date) { expired.push(lot.lotNo); continue; }
      if (need <= 0n) break;
      const left = milli(lot.left);
      const take = need < left ? need : left;
      await db.query(`UPDATE production_lots SET used_qty = used_qty + $2 WHERE id = $1`, [lot.id, fromMilli(take)]);
      await db.query(`INSERT INTO production_lot_uses (company_id, order_id, lot_id, qty) VALUES ($1,$2,$3,$4)`, [companyId, orderId, lot.id, fromMilli(take)]);
      need -= take;
    }
  }
  return expired;
}

/** Lots made by production, earliest expiry first. With `days`, only lots that expire within that many days of `asOf` (default today) and still have stock left. */
export async function listLots(db: Db, companyId: string, f: { days?: string; asOf?: string } = {}) {
  if (!(await moduleOn(db, companyId))) return [];
  const days = f.days !== undefined && /^\d{1,5}$/.test(String(f.days)) ? Number(f.days) : null;
  const asOf = f.asOf && DATE.test(String(f.asOf)) ? String(f.asOf) : (await db.query(`SELECT current_date::text AS d`)).rows[0].d as string;
  return (await db.query(
    `SELECT l.id, l.lot_no AS "lotNo", l.item_id AS "itemId", i.name AS "itemName", i.sku AS "itemSku", i.unit, w.name AS "warehouseName", o.number AS "orderNumber", o.id AS "orderId",
            l.produced_qty::text AS "producedQty", l.used_qty::text AS "usedQty", (l.produced_qty - l.used_qty)::text AS "left", l.produced_date::text AS "producedDate",
            l.expiry_date::text AS "expiryDate", CASE WHEN l.expiry_date IS NULL THEN NULL ELSE (l.expiry_date - $2::date) END AS "daysLeft"
       FROM production_lots l JOIN items i ON i.id = l.item_id JOIN warehouses w ON w.id = l.warehouse_id JOIN production_orders o ON o.id = l.order_id
      WHERE l.company_id = $1 AND ($3::int IS NULL OR (l.expiry_date IS NOT NULL AND l.expiry_date <= $2::date + $3::int AND l.produced_qty > l.used_qty))
      ORDER BY l.expiry_date NULLS LAST, l.produced_date DESC, l.lot_no LIMIT 500`, [companyId, asOf, days])).rows;
}

/** The issued bills of an outside processor, with how much of each is still free to be moved into the cost of goods (the order being edited is not counted against itself). */
export async function processorBills(db: Db, companyId: string, processorId: string, orderId?: string) {
  await requireModule(db, companyId);
  if (!isId(processorId)) notFound();
  return (await db.query(
    `SELECT d.id, d.number, d.issue_date::text AS "issueDate", d.net_total::text AS "netTotal",
            (d.net_total - coalesce((SELECT sum(k.pool_amount) FROM production_order_costs k JOIN production_orders p ON p.id = k.order_id
                                      WHERE k.bill_id = d.id AND p.status <> 'cancelled' AND ($3::uuid IS NULL OR k.order_id <> $3)), 0))::numeric(18,2)::text AS "left"
       FROM documents d WHERE d.company_id = $1 AND d.contact_id = $2 AND d.type = 'bill' AND d.status = 'issued' ORDER BY d.issue_date DESC, d.number DESC LIMIT 100`,
    [companyId, processorId, orderId && isId(orderId) ? orderId : null])).rows;
}

interface Figures {
  material: string; excess: string; conversion: string; abnormal_scrap: string; loss_gross: string; recovered: string; recovered_to_loss: string; recovered_to_good: string; loss: string; finished: string;
  lines: { id: string; item_id: string; qty: string; value: string; excess: string }[]; costs: { id: string; account_id: string; absorbed: string }[]; outputs: { id: string; item_id: string; warehouse_id: string; qty: string; value: string }[];
}

/** The company a formula or an order belongs to (the person must be able to see it and the company must have the module). */
export const companyOfBom = (db: Db, id: string): Promise<string> => companyOfRow(db, 'boms', id);
export const companyOfOrder = (db: Db, id: string): Promise<string> => companyOfRow(db, 'production_orders', id);

// ------------------------------------------------------------------ planning (P5): read-only views of the draft orders and the stock held
type Need = { orderId: string; number: string; itemId: string; itemName: string; unit: string | null; warehouseId: string; warehouseName: string; qty: string; available: string };

/** What each draft order still needs of each material, with what its warehouse holds today. Quantities only, no amounts. */
async function draftNeeds(db: Db, companyId: string, orderIds: string[] | null, from: string | null, to: string | null): Promise<{ orders: Record<string, unknown>[]; needs: Need[] }> {
  const orders = (await db.query(
    `SELECT o.id, o.number, i.name AS "itemName", o.planned_qty::text AS "plannedQty", o.planned_start::text AS "plannedStart", o.planned_end::text AS "plannedEnd", w.name AS "warehouseName"
       FROM production_orders o JOIN items i ON i.id = o.item_id JOIN warehouses w ON w.id = o.warehouse_id
      WHERE o.company_id = $1 AND o.status = 'draft' AND ($2::uuid[] IS NULL OR o.id = ANY ($2::uuid[]))
        AND ($3::date IS NULL OR o.planned_start >= $3) AND ($4::date IS NULL OR o.planned_start <= $4)
      ORDER BY o.planned_start NULLS LAST, o.number`, [companyId, orderIds, from, to])).rows;
  if (orders.length === 0) return { orders, needs: [] };
  const needs = (await db.query(
    `SELECT o.id AS "orderId", o.number, l.item_id AS "itemId", i.name AS "itemName", i.unit, o.warehouse_id AS "warehouseId", w.name AS "warehouseName",
            l.actual_qty::text AS qty, coalesce(s.qty_on_hand, 0)::text AS available
       FROM production_order_lines l JOIN production_orders o ON o.id = l.order_id JOIN items i ON i.id = l.item_id JOIN warehouses w ON w.id = o.warehouse_id
       LEFT JOIN item_stock s ON s.item_id = l.item_id AND s.warehouse_id = o.warehouse_id
      WHERE o.id = ANY ($1::uuid[]) ORDER BY i.name, o.number`, [orders.map((o) => o.id)])).rows as Need[];
  return { orders, needs };
}

/** Group needs by material and warehouse. A clash is two or more orders that each fit the stock but not together. */
function addUp(needs: Need[]) {
  const groups = new Map<string, Need[]>();
  for (const n of needs) groups.set(`${n.itemId}|${n.warehouseId}`, [...(groups.get(`${n.itemId}|${n.warehouseId}`) ?? []), n]);
  return [...groups.values()].map((g) => {
    const g0 = g[0] as Need;
    const total = g.reduce((a, n) => a + milli(n.qty), 0n), avail = milli(g0.available);
    const short = total > avail ? total - avail : 0n;
    return {
      itemId: g0.itemId, itemName: g0.itemName, unit: g0.unit, warehouseName: g0.warehouseName,
      needed: fromMilli(total), available: fromMilli(avail), short: fromMilli(short),
      clash: g.length >= 2 && total > avail && g.every((n) => milli(n.qty) <= avail),
      orders: g.map((n) => ({ id: n.orderId, number: n.number, needed: n.qty })),
    };
  });
}

/** "Can I make N of this formula?" What each material needs, what the warehouse holds, what is short, and the most that could be made today. */
export async function availability(db: Db, companyId: string, i: { bomId?: string; qty?: string | number; warehouseId?: string | null }) {
  await requireModule(db, companyId);
  if (!isId(i.bomId)) notFound();
  const want = qty(i.qty, 'err.orderQty', 'Enter how many units to make (more than 0, up to 3 decimals).');
  const bom = (await db.query(`SELECT b.id, b.name, b.batch_qty::text AS batch, it.name AS "itemName" FROM boms b JOIN items it ON it.id = b.item_id WHERE b.id = $1 AND b.company_id = $2`, [i.bomId, companyId])).rows[0] ?? notFound();
  const wh = optId(i.warehouseId) ?? await defaultWarehouse(db, companyId);
  await warehouseIn(db, companyId, wh);
  const rows = (await db.query(
    `SELECT l.item_id AS "itemId", it.name AS "itemName", it.unit, l.quantity::text AS q, l.wastage_pct::text AS w, coalesce(s.qty_on_hand, 0)::text AS available
       FROM bom_lines l JOIN items it ON it.id = l.item_id LEFT JOIN item_stock s ON s.item_id = l.item_id AND s.warehouse_id = $2
      WHERE l.bom_id = $1 ORDER BY l.line_no`, [bom.id, wh])).rows;
  const lines = rows.map((r) => {
    const needed = requiredQty(r.q, r.w, want, bom.batch);
    const short = milli(needed) > milli(r.available) ? milli(needed) - milli(r.available) : 0n;
    return { itemId: r.itemId, itemName: r.itemName, unit: r.unit, needed, available: fromMilli(milli(r.available)), short: fromMilli(short) };
  });
  const maxQty = maxMakeable(rows.map((r) => ({ quantity: r.q, wastagePct: r.w, available: r.available })), bom.batch);
  return { bomId: bom.id, bomName: bom.name, itemName: bom.itemName, qty: want, canMake: lines.length > 0 && lines.every((l) => l.short === '0.000'), maxQty, lines };
}

/** The combined materials of the draft orders (the ones named, or all of them, optionally those planned to start in a date window), with the shortage of each. */
export async function requirements(db: Db, companyId: string, i: { orderIds?: string[]; from?: string | null; to?: string | null }) {
  await requireModule(db, companyId);
  const ids = i.orderIds === undefined ? null : (Array.isArray(i.orderIds) ? i.orderIds : []).map((x) => (isId(x) ? x : notFound()));
  const from = i.from && DATE.test(i.from) ? i.from : null, to = i.to && DATE.test(i.to) ? i.to : null;
  const { orders, needs } = await draftNeeds(db, companyId, ids, from, to);
  const lines = addUp(needs);
  return { orders, lines, clashes: lines.filter((l) => l.clash).length, shortCount: lines.filter((l) => l.short !== '0.000').length };
}

/** A month of planned draft orders by day. An order sits on every day from its planned start to its planned end (or on its start day alone). */
export async function calendar(db: Db, companyId: string, i: { month?: string }) {
  await requireModule(db, companyId);
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(i.month ?? '')) ?? bad('Choose a month as YYYY-MM.', 'err.month');
  const first = `${m[1]}-${m[2]}-01`;
  const last = new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).toISOString().slice(0, 10);
  const { orders, needs } = await draftNeeds(db, companyId, null, null, last);
  const inMonth = orders.filter((o) => o.plannedStart && String(o.plannedEnd ?? o.plannedStart) >= first) as { id: string; number: string; itemName: string; plannedQty: string; plannedStart: string; plannedEnd: string | null }[];
  const short = new Set(addUp(needs).flatMap((l) => (l.short !== '0.000' ? l.orders.map((o) => o.id) : [])));
  const days = new Map<string, typeof inMonth>();
  for (const o of inMonth) {
    for (let d = new Date(`${o.plannedStart}T00:00:00Z`); d.toISOString().slice(0, 10) <= (o.plannedEnd ?? o.plannedStart); d = new Date(d.getTime() + 86_400_000)) {
      const k = d.toISOString().slice(0, 10);
      if (k >= first && k <= last) days.set(k, [...(days.get(k) ?? []), o]);
    }
  }
  return {
    month: `${m[1]}-${m[2]}`,
    days: [...days.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([date, os]) => {
      const ids = new Set(os.map((o) => o.id));
      const clashing = addUp(needs.filter((n) => ids.has(n.orderId))).filter((l) => l.clash);
      return {
        date, clash: clashing.length > 0, clashItems: clashing.map((l) => l.itemName),
        orders: os.map((o) => ({ id: o.id, number: o.number, itemName: o.itemName, plannedQty: o.plannedQty, plannedStart: o.plannedStart, plannedEnd: o.plannedEnd, short: short.has(o.id) })),
      };
    }),
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// Reusable waste (0194). Scrap and by-products a run kept stay in stock, ready for a later run, while they are usable. When a quantity is not usable any more, it is
// disposed of, scrapped or sold. Each is an ordinary goods-delivered note (stock out at the warehouse's average cost):
//   disposed / scrapped -> charged to 5360 Production wastage; sold -> charged to cost of sales with the buyer on the note (the sale itself is an invoice, so VAT applies).
// ---------------------------------------------------------------------------------------------------------------------------------------------------
export const WASTE_ACTIONS = ['dispose', 'scrap', 'sell'] as const;
export type WasteAction = (typeof WASTE_ACTIONS)[number];

/** Items that production runs have kept, with what is still in stock, and what was done with waste lately. */
export async function reusableWaste(db: Db, companyId: string) {
  if (!(await moduleOn(db, companyId))) return { stock: [], history: [], totalValue: '0.00' };
  const stock = (await db.query(
    `SELECT i.id AS "itemId", i.name AS "itemName", i.name_ar AS "itemNameAr", i.sku, i.unit, w.id AS "warehouseId", w.name AS "warehouseName", w.name_ar AS "warehouseNameAr",
            s.qty_on_hand::text AS qty, s.value_on_hand::text AS value,
            (SELECT p.number FROM production_order_outputs o JOIN production_orders p ON p.id = o.order_id
              WHERE o.item_id = i.id AND p.status = 'completed' ORDER BY p.completed_at DESC LIMIT 1) AS "lastOrder",
            (SELECT p.completed_date::text FROM production_order_outputs o JOIN production_orders p ON p.id = o.order_id
              WHERE o.item_id = i.id AND p.status = 'completed' ORDER BY p.completed_at DESC LIMIT 1) AS "lastDate"
       FROM item_stock s JOIN items i ON i.id = s.item_id JOIN warehouses w ON w.id = s.warehouse_id
      WHERE s.company_id = $1 AND s.qty_on_hand > 0
        AND EXISTS (SELECT 1 FROM production_order_outputs o JOIN production_orders p ON p.id = o.order_id WHERE o.item_id = i.id AND p.company_id = $1 AND p.status = 'completed')
      ORDER BY i.name, w.name`, [companyId])).rows;
  const history = (await db.query(
    `SELECT a.id, a.action_date::text AS date, a.action, a.quantity::text AS qty, a.value::text AS value, a.reason, i.name AS "itemName", i.name_ar AS "itemNameAr", i.unit,
            w.name AS "warehouseName", w.name_ar AS "warehouseNameAr", c.name AS "contactName", c.name_ar AS "contactNameAr", n.number AS "noteNumber", n.id AS "noteId"
       FROM production_waste_actions a JOIN items i ON i.id = a.item_id JOIN warehouses w ON w.id = a.warehouse_id JOIN stock_notes n ON n.id = a.stock_note_id
       LEFT JOIN contacts c ON c.id = a.contact_id
      WHERE a.company_id = $1 ORDER BY a.action_date DESC, a.created_at DESC LIMIT 100`, [companyId])).rows;
  const total = stock.reduce((t, r) => t + toMinor(String(r.value)), 0n);
  return { stock, history, totalValue: fromMinor(total) };
}

export interface WasteInput { itemId?: string; warehouseId?: string; quantity?: string | number; action?: string; date?: string; reason?: string | null; contactId?: string | null }

/** Record that a quantity of kept waste is not usable any more and what became of it. Posts the goods-delivered note and remembers why. */
export async function recordWaste(db: Db, companyId: string, w: WasteInput) {
  await requireModule(db, companyId);
  const action = (WASTE_ACTIONS as readonly string[]).includes(String(w.action)) ? (w.action as WasteAction) : bad('Choose what became of the waste: dispose, scrap or sell.', 'err.wasteAction');
  if (!isId(w.itemId) || !isId(w.warehouseId)) notFound();
  const date = w.date && DATE.test(String(w.date)) ? String(w.date) : bad('Enter the date.', 'err.wasteDate');
  const q = qty(w.quantity, 'err.wasteQty', 'Enter the quantity as a number above 0 (up to 3 decimals).');
  const reason = txt(w.reason, 200);
  const kept = (await db.query(
    `SELECT 1 FROM production_order_outputs o JOIN production_orders p ON p.id = o.order_id WHERE p.company_id = $1 AND p.status = 'completed' AND o.item_id = $2 LIMIT 1`, [companyId, w.itemId])).rows[0];
  if (!kept) bad('This item is not reusable waste from a production run.', 'err.wasteNotKept');
  const buyer = action === 'sell' ? (isId(w.contactId) ? w.contactId : bad('Choose the buyer.', 'err.wasteBuyer')) : null;
  const have = (await db.query(`SELECT qty_on_hand::text AS q FROM item_stock WHERE company_id = $1 AND item_id = $2 AND warehouse_id = $3`, [companyId, w.itemId, w.warehouseId])).rows[0]?.q as string | undefined;
  if (!have || toMilliQ(have) < toMilliQ(q)) bad(`There is only ${have ?? '0'} of this waste in the warehouse.`, 'err.wasteStock');
  const other = action === 'sell' ? null : await accountByCode(db, companyId, '5360');
  const label = action === 'dispose' ? 'disposed of' : action === 'scrap' ? 'scrapped' : 'sold';
  const note = await quickNote(db, companyId, {
    type: 'gdn', warehouseId: w.warehouseId, date, contactId: buyer, otherAccountId: other, notes: `Production waste ${label}${reason ? ` · ${reason}` : ''}`,
    lines: [{ itemId: w.itemId, quantity: q }],
  });
  const id = (await db.query(
    `INSERT INTO production_waste_actions (company_id, action_date, item_id, warehouse_id, quantity, action, reason, contact_id, stock_note_id, value)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`, [companyId, date, w.itemId, w.warehouseId, q, action, reason, buyer, note.id, note.totalValue])).rows[0].id as string;
  return { id, noteId: note.id, number: note.number, value: note.totalValue };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// The monthly production summary: everything the runs completed in a month used, made, lost and kept, what was done with waste, and how it ties to Inventory (1300)
// and to 5360 Production wastage. Materials and finished goods are both stock, so the ledger moves only for the conversion costs put into stock and the loss written off:
//   stock out (materials) , stock in (finished goods + kept scrap); stock in - stock out = conversion costs - loss written off = the movement on 1300 from production entries.
// ---------------------------------------------------------------------------------------------------------------------------------------------------
export async function monthlySummary(db: Db, companyId: string, month?: string) {
  await requireModule(db, companyId);
  const m = month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month) ? month : (await db.query(`SELECT to_char(current_date, 'YYYY-MM') AS m`)).rows[0].m as string;
  const range = (await db.query(`SELECT ($1 || '-01')::date::text AS f, ((($1 || '-01')::date + interval '1 month') - interval '1 day')::date::text AS t`, [m])).rows[0] as { f: string; t: string };
  const inMonth = `o.company_id = $1 AND o.status = 'completed' AND o.completed_date BETWEEN $2::date AND $3::date`;
  const a = [companyId, range.f, range.t];
  const tot = (await db.query(
    `SELECT count(*)::int AS orders, coalesce(sum(o.material_value), 0)::numeric(18,2)::text AS material, coalesce(sum(o.conversion_value), 0)::numeric(18,2)::text AS conversion, coalesce(sum(o.finished_value), 0)::numeric(18,2)::text AS finished,
            coalesce(sum(o.loss_value), 0)::numeric(18,2)::text AS loss, coalesce(sum(o.excess_value), 0)::numeric(18,2)::text AS excess, coalesce(sum(o.abnormal_scrap_value), 0)::numeric(18,2)::text AS "abnormalScrap",
            coalesce(sum(o.recovered_value), 0)::numeric(18,2)::text AS recovered, coalesce(sum(o.scrap_qty), 0)::numeric(18,3)::text AS "scrapQty",
            coalesce(sum(o.good_qty + coalesce((SELECT sum(c.quantity) FROM production_order_co_products c WHERE c.order_id = o.id), 0)), 0)::numeric(18,3)::text AS "goodQty"
       FROM production_orders o WHERE ${inMonth}`, a)).rows[0];
  const made = (await db.query(
    `SELECT i.id AS "itemId", i.name AS "itemName", i.name_ar AS "itemNameAr", i.sku, i.unit, sum(x.q)::text AS qty, sum(x.v)::text AS value, count(DISTINCT x.order_id)::int AS orders,
            CASE WHEN sum(x.q) > 0 THEN round(sum(x.v) / sum(x.q), 2)::text END AS "unitCost"
       FROM (SELECT o.id AS order_id, o.item_id, o.good_qty AS q, o.finished_value - coalesce((SELECT sum(c.value) FROM production_order_co_products c WHERE c.order_id = o.id AND c.quantity > 0), 0) AS v
               FROM production_orders o WHERE ${inMonth}
             UNION ALL
             SELECT o.id, c.item_id, c.quantity, c.value FROM production_orders o JOIN production_order_co_products c ON c.order_id = o.id WHERE ${inMonth} AND c.quantity > 0) x
       JOIN items i ON i.id = x.item_id WHERE x.q > 0 GROUP BY i.id ORDER BY i.name`, a)).rows;
  const materials = (await db.query(
    `SELECT i.id AS "itemId", i.name AS "itemName", i.name_ar AS "itemNameAr", i.sku, i.unit, sum(l.planned_qty)::text AS planned, sum(l.actual_qty)::text AS used, sum(l.value)::text AS value,
            (sum(l.actual_qty) - sum(l.planned_qty))::text AS difference
       FROM production_order_lines l JOIN production_orders o ON o.id = l.order_id JOIN items i ON i.id = l.item_id WHERE ${inMonth} GROUP BY i.id ORDER BY sum(l.value) DESC, i.name`, a)).rows;
  const costs = (await db.query(
    `SELECT k.kind, sum(k.amount)::text AS amount FROM production_order_costs k JOIN production_orders o ON o.id = k.order_id WHERE ${inMonth} GROUP BY k.kind ORDER BY k.kind`, a)).rows;
  const kept = (await db.query(
    `SELECT i.id AS "itemId", i.name AS "itemName", i.name_ar AS "itemNameAr", i.unit, sum(k.quantity)::text AS qty, coalesce(sum(k.value), 0)::text AS value
       FROM production_order_outputs k JOIN production_orders o ON o.id = k.order_id JOIN items i ON i.id = k.item_id WHERE ${inMonth} GROUP BY i.id ORDER BY i.name`, a)).rows;
  const waste = (await db.query(
    `SELECT w.action, i.id AS "itemId", i.name AS "itemName", i.name_ar AS "itemNameAr", i.unit, sum(w.quantity)::text AS qty, sum(w.value)::text AS value
       FROM production_waste_actions w JOIN items i ON i.id = w.item_id WHERE w.company_id = $1 AND w.action_date BETWEEN $2::date AND $3::date
      GROUP BY w.action, i.id ORDER BY w.action, i.name`, a)).rows;
  const byAction = (act: string) => waste.filter((r) => r.action === act).reduce((t, r) => t + toMinor(String(r.value)), 0n);
  const stillKept = await reusableWaste(db, companyId);

  const material = toMinor(tot.material), finished = toMinor(tot.finished), recovered = toMinor(tot.recovered), conversion = toMinor(tot.conversion), loss = toMinor(tot.loss);
  const ledger = toMinor((await db.query(
    `SELECT coalesce(sum(l.debit - l.credit), 0)::text AS v FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id JOIN accounts ac ON ac.id = l.account_id
      WHERE ac.company_id = $1 AND ac.code = '1300' AND e.source_type = 'production' AND e.entry_date BETWEEN $2::date AND $3::date`, a)).rows[0].v);
  const books5360 = toMinor((await db.query(
    `SELECT coalesce(sum(l.debit - l.credit), 0)::text AS v FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id JOIN accounts ac ON ac.id = l.account_id
      WHERE ac.company_id = $1 AND ac.code = '5360' AND e.entry_date BETWEEN $2::date AND $3::date`, a)).rows[0].v);
  const disposedScrapped = byAction('dispose') + byAction('scrap');
  const good = toMilliQ(tot.goodQty), scrap = toMilliQ(tot.scrapQty);
  return {
    month: m, from: range.f, to: range.t,
    totals: { ...tot, yieldPct: good + scrap > 0n ? (Number((good * 10000n) / (good + scrap)) / 100).toFixed(2) : null },
    made, materials, costs, kept, waste,
    wasteTotals: { disposed: fromMinor(byAction('dispose')), scrapped: fromMinor(byAction('scrap')), sold: fromMinor(byAction('sell')) },
    stillReusable: { value: stillKept.totalValue, items: stillKept.stock.length },
    inventory: {
      stockOut: fromMinor(material), stockIn: fromMinor(finished + recovered), change: fromMinor(finished + recovered - material),
      ledgerMovement: fromMinor(ledger), conversion: fromMinor(conversion), lossWrittenOff: fromMinor(loss), agrees: finished + recovered - material === ledger,
    },
    wastage: { fromRuns: fromMinor(loss), disposedScrapped: fromMinor(disposedScrapped), books: fromMinor(books5360), other: fromMinor(books5360 - loss - disposedScrapped) },
  };
}
