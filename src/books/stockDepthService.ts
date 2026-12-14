// Inventory depth: warehouses, transfers between them, stock counts (gains and losses), price lists.
// Every function runs inside withUser(); db/migrations/0111_inventory_depth.sql re-checks the stock, the posting rules and the company.
import type { Db } from '../db/session.js';
import { fromMinor, toMinor, type Minor } from '../money.js';
import { HttpError, listOf } from '../api/errors.js';
import { averageCost, milliToString, quantityToMilli, receivedValue } from './inventory.js';
import { nextNumber } from './documentsService.js';
import { postNote } from './inventoryService.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
const notFound = (): never => { throw new HttpError(404, 'Not found.', 'err.notFound'); };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const toMilli = (q: string) => { const [w, f = ''] = q.split('.'); return BigInt(w!) * 1000n + BigInt(f.padEnd(3, '0').slice(0, 3)); };
/** A quantity typed by a person, zero allowed (a count can find nothing). */
function countedToMilli(s: string, line: number): bigint {
  const t = String(s ?? '').replace(/,/g, '').trim();
  if (t === '') return bad(`Line ${line}: enter the counted quantity (0 if none).`, 'err.countQty');
  if (/^0+(\.0*)?$/.test(t)) return 0n;
  try { return quantityToMilli(t); } catch { return bad(`Line ${line}: enter the counted quantity (up to 3 decimals).`, 'err.countQty'); }
}

// ------------------------------------------------------------------ warehouses
export interface WarehouseInput { name?: string; nameAr?: string | null; isDefault?: boolean; status?: 'active' | 'archived'; areaSqm?: string | null; usableAreaSqm?: string | null }

/** An area in square metres typed by a person: undefined keeps what is saved, empty or null clears it, otherwise at most 2 decimals. Returns hundredths too, for comparing. */
function parseArea(v: unknown): undefined | null | { text: string; hundredths: bigint } {
  if (v === undefined) return undefined;
  if (v === null) return null;
  const t = String(v).replace(/,/g, '').trim();
  if (t === '') return null;
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(t)) return bad('Enter the area in square metres as a number with at most 2 decimals.', 'err.whArea');
  const [w, f = ''] = t.split('.');
  return { text: `${w}.${f.padEnd(2, '0')}`, hundredths: BigInt(w!) * 100n + BigInt(f.padEnd(2, '0')) };
}

export async function listWarehouses(db: Db, companyId: string) {
  await db.query('SELECT default_warehouse($1)', [companyId]);
  const { rows } = await db.query(
    `SELECT w.id, w.name, w.name_ar AS "nameAr", w.is_default AS "isDefault", w.status,
       (SELECT count(*) FROM item_stock s WHERE s.warehouse_id = w.id AND s.qty_on_hand > 0)::int AS "itemCount",
       (SELECT coalesce(sum(s.value_on_hand), 0)::numeric(18,2)::text FROM item_stock s WHERE s.warehouse_id = w.id) AS "value",
       w.area_sqm::text AS "areaSqm", w.usable_area_sqm::text AS "usableAreaSqm",
       o.occupied::text AS "occupiedSqm", o.measured AS "measuredItems", o.unmeasured AS "unmeasuredItems", o.mvalue::text AS "measuredValue",
       CASE WHEN coalesce(w.usable_area_sqm, w.area_sqm) IS NULL THEN NULL ELSE (coalesce(w.usable_area_sqm, w.area_sqm) - o.occupied)::text END AS "freeSqm",
       CASE WHEN coalesce(w.usable_area_sqm, w.area_sqm) > 0 THEN round(o.occupied / coalesce(w.usable_area_sqm, w.area_sqm) * 100, 1)::text END AS "fullPercent",
       CASE WHEN o.occupied > 0 THEN round(o.mvalue / o.occupied, 2)::text END AS "costPerSqm"
     FROM warehouses w
     CROSS JOIN LATERAL (
       SELECT coalesce(sum(round(s.qty_on_hand * i.sqm_per_unit, 2)) FILTER (WHERE i.sqm_per_unit IS NOT NULL), 0.00) AS occupied,
              coalesce(sum(s.value_on_hand) FILTER (WHERE i.sqm_per_unit IS NOT NULL), 0.00) AS mvalue,
              (count(*) FILTER (WHERE i.sqm_per_unit IS NOT NULL))::int AS measured,
              (count(*) FILTER (WHERE i.sqm_per_unit IS NULL))::int AS unmeasured
       FROM item_stock s JOIN items i ON i.id = s.item_id WHERE s.warehouse_id = w.id AND s.qty_on_hand > 0) o
     WHERE w.company_id = $1 ORDER BY (w.status = 'archived'), w.is_default DESC, w.name`, [companyId]);
  return rows;
}

/** Where the space goes: each item held, its quantity, the floor it takes, its value and the value per square metre. One warehouse, or all of them. */
export async function warehouseOccupancy(db: Db, companyId: string, warehouseId?: string) {
  if (warehouseId) {
    const ok = (await db.query('SELECT 1 FROM warehouses WHERE id = $1 AND company_id = $2', [warehouseId, companyId])).rows[0];
    if (!ok) notFound();
  }
  const warehouses = (await listWarehouses(db, companyId)).filter((w) => !warehouseId || w.id === warehouseId);
  const { rows: items } = await db.query(
    `SELECT s.item_id AS "itemId", i.sku, i.name, i.name_ar AS "nameAr", i.unit, s.warehouse_id AS "warehouseId", w.name AS "warehouse", w.name_ar AS "warehouseAr",
            s.qty_on_hand::text AS qty, i.sqm_per_unit::text AS "sqmPerUnit", (i.sqm_per_unit IS NOT NULL) AS measured,
            round(s.qty_on_hand * i.sqm_per_unit, 2)::text AS "occupiedSqm", s.value_on_hand::text AS value,
            CASE WHEN round(s.qty_on_hand * i.sqm_per_unit, 2) > 0 THEN round(s.value_on_hand / round(s.qty_on_hand * i.sqm_per_unit, 2), 2)::text END AS "valuePerSqm"
     FROM item_stock s JOIN items i ON i.id = s.item_id JOIN warehouses w ON w.id = s.warehouse_id
     WHERE s.company_id = $1 AND s.qty_on_hand > 0 AND ($2::uuid IS NULL OR s.warehouse_id = $2)
     ORDER BY w.is_default DESC, w.name, round(s.qty_on_hand * i.sqm_per_unit, 2) DESC NULLS LAST, i.name`, [companyId, warehouseId ?? null]);
  const totalHundredths = items.reduce((a, r) => a + (r.occupiedSqm ? BigInt(String(r.occupiedSqm).replace('.', '')) : 0n), 0n);
  const abs = totalHundredths < 0n ? -totalHundredths : totalHundredths;
  return {
    warehouses, items,
    totalOccupiedSqm: `${abs / 100n}.${String(abs % 100n).padStart(2, '0')}`,
    unmeasuredItems: items.filter((r) => !r.measured).length,
  };
}

export async function saveWarehouse(db: Db, companyId: string, w: WarehouseInput, id?: string): Promise<string> {
  const name = String(w.name ?? '').trim();
  if (!name) bad('Enter the warehouse name.', 'err.whName');
  const dup = await db.query('SELECT 1 FROM warehouses WHERE company_id = $1 AND lower(name) = lower($2) AND id IS DISTINCT FROM $3', [companyId, name, id ?? null]);
  if (dup.rows[0]) bad('A warehouse with this name already exists.', 'err.whDuplicate');
  const nameAr = String(w.nameAr ?? '').trim() || null;
  const area = parseArea(w.areaSqm), usable = parseArea(w.usableAreaSqm);
  const checkAreas = (total: { hundredths: bigint } | null, use: { hundredths: bigint } | null) => {
    if (use && (!total || use.hundredths > total.hundredths)) bad('The usable area cannot be larger than the total area, and needs a total area.', 'err.whUsableArea');
  };
  if (!id) {
    checkAreas(area ?? null, usable ?? null);
    await db.query('SELECT default_warehouse($1)', [companyId]);
    const r = await db.query('INSERT INTO warehouses (company_id, name, name_ar, is_default, area_sqm, usable_area_sqm) VALUES ($1, $2, $3, false, $4, $5) RETURNING id',
      [companyId, name, nameAr, area?.text ?? null, usable?.text ?? null]);
    id = r.rows[0].id as string;
    if (w.isDefault) await makeDefault(db, companyId, id);
    return id;
  }
  const cur = (await db.query('SELECT is_default AS "isDefault", status, area_sqm::text AS "areaSqm", usable_area_sqm::text AS "usableAreaSqm" FROM warehouses WHERE id = $1 AND company_id = $2 FOR UPDATE', [id, companyId])).rows[0] ?? notFound();
  const keep = (t: string | null) => (t === null ? null : parseArea(t) as { text: string; hundredths: bigint });
  const newArea = area === undefined ? keep(cur.areaSqm) : area, newUsable = usable === undefined ? keep(cur.usableAreaSqm) : usable;
  checkAreas(newArea, newUsable);
  if (w.status === 'archived' && cur.status !== 'archived' && cur.isDefault) bad('Make another warehouse the default before archiving this one.', 'err.whDefaultArchive');
  if (w.status === 'archived' && cur.status !== 'archived') {
    const held = (await db.query('SELECT 1 FROM item_stock WHERE warehouse_id = $1 AND qty_on_hand > 0 LIMIT 1', [id])).rows[0];
    if (held) bad('This warehouse still holds stock. Move it to another warehouse first.', 'err.whHasStock');
  }
  await db.query('UPDATE warehouses SET name = $2, name_ar = $3, status = $4, area_sqm = $5, usable_area_sqm = $6 WHERE id = $1',
    [id, name, nameAr, w.status === 'archived' ? 'archived' : 'active', newArea?.text ?? null, newUsable?.text ?? null]);
  if (w.isDefault && !cur.isDefault && w.status !== 'archived') await makeDefault(db, companyId, id);
  return id;
}

async function makeDefault(db: Db, companyId: string, id: string): Promise<void> {
  await db.query('UPDATE warehouses SET is_default = false WHERE company_id = $1 AND is_default AND id <> $2', [companyId, id]);
  await db.query(`UPDATE warehouses SET is_default = true WHERE id = $1 AND status = 'active'`, [id]);
}

/** Quantity of every item in every active warehouse (rows only where something is held, or for the one warehouse asked for). */
export async function stockByWarehouse(db: Db, companyId: string, warehouseId?: string) {
  const { rows } = await db.query(
    `SELECT s.item_id AS "itemId", i.sku, i.name, i.name_ar AS "nameAr", i.unit, s.warehouse_id AS "warehouseId", w.name AS "warehouse", s.qty_on_hand::text AS qty,
            s.value_on_hand::text AS value, round(s.value_on_hand / s.qty_on_hand, 2)::text AS "averageCost"
     FROM item_stock s JOIN items i ON i.id = s.item_id JOIN warehouses w ON w.id = s.warehouse_id
     WHERE s.company_id = $1 AND s.qty_on_hand > 0 AND ($2::uuid IS NULL OR s.warehouse_id = $2)
     ORDER BY i.name, w.is_default DESC, w.name`, [companyId, warehouseId ?? null]);
  return rows;
}

/** Quantity of one item in each warehouse (shown on the item page). */
export async function itemWarehouses(db: Db, itemId: string) {
  const { rows } = await db.query(
    `SELECT w.id AS "warehouseId", w.name, w.name_ar AS "nameAr", s.qty_on_hand::text AS qty, s.value_on_hand::text AS value,
            round(s.value_on_hand / s.qty_on_hand, 2)::text AS "averageCost"
     FROM item_stock s JOIN warehouses w ON w.id = s.warehouse_id WHERE s.item_id = $1 AND s.qty_on_hand > 0 ORDER BY w.is_default DESC, w.name`, [itemId]);
  return rows;
}

// ------------------------------------------------------------------ transfers
export interface TransferLineInput { itemId?: string; quantity?: string }
export interface TransferInput { date?: string; fromWarehouseId?: string; toWarehouseId?: string; notes?: string; lines?: TransferLineInput[] }

export async function listTransfers(db: Db, companyId: string, q = '') {
  const { rows } = await db.query(
    `SELECT t.id, t.status, t.number, t.transfer_date::text AS date, f.name AS "fromName", f.name_ar AS "fromNameAr", w.name AS "toName", w.name_ar AS "toNameAr",
       (SELECT count(*) FROM stock_transfer_lines l WHERE l.transfer_id = t.id)::int AS "lineCount"
     FROM stock_transfers t JOIN warehouses f ON f.id = t.from_warehouse_id JOIN warehouses w ON w.id = t.to_warehouse_id
     WHERE t.company_id = $1 AND ($2 = '' OR coalesce(t.number, '') ILIKE '%' || $2 || '%' OR f.name ILIKE '%' || $2 || '%' OR w.name ILIKE '%' || $2 || '%')
     ORDER BY (t.status = 'draft') DESC, t.transfer_date DESC, t.created_at DESC`, [companyId, q.trim()]);
  return rows;
}

export async function getTransfer(db: Db, id: string) {
  const t = (await db.query(
    `SELECT t.id, t.company_id AS "companyId", t.status, t.number, t.transfer_date::text AS date, t.notes, t.from_warehouse_id AS "fromWarehouseId", t.to_warehouse_id AS "toWarehouseId",
       f.name AS "fromName", f.name_ar AS "fromNameAr", w.name AS "toName", w.name_ar AS "toNameAr"
     FROM stock_transfers t JOIN warehouses f ON f.id = t.from_warehouse_id JOIN warehouses w ON w.id = t.to_warehouse_id WHERE t.id = $1`, [id])).rows[0] ?? notFound();
  const lines = (await db.query(
    `SELECT l.id, l.line_no AS "lineNo", l.item_id AS "itemId", i.sku, i.name, i.name_ar AS "nameAr", i.unit, l.quantity::text,
       coalesce((SELECT s.qty_on_hand::text FROM item_stock s WHERE s.item_id = l.item_id AND s.warehouse_id = $2), '0') AS "available"
     FROM stock_transfer_lines l JOIN items i ON i.id = l.item_id WHERE l.transfer_id = $1 ORDER BY l.line_no`, [id, t.fromWarehouseId])).rows;
  return { ...t, lines };
}

export async function saveTransferDraft(db: Db, companyId: string, t: TransferInput, id?: string): Promise<string> {
  if (id) {
    const cur = (await db.query('SELECT status FROM stock_transfers WHERE id = $1 AND company_id = $2 FOR UPDATE', [id, companyId])).rows[0] ?? notFound();
    if (cur.status !== 'draft') bad('A posted transfer is never changed. Record a new transfer to correct it.', 'err.transferPosted');
  }
  if (!t.date || !DATE.test(t.date)) bad('Enter the date.', 'err.date');
  if (!t.fromWarehouseId || !t.toWarehouseId) bad('Choose the warehouse the stock leaves and the one it goes to.', 'err.transferWarehouses');
  if (t.fromWarehouseId === t.toWarehouseId) bad('Choose two different warehouses.', 'err.transferSame');
  const lines = listOf<TransferLineInput>(t.lines, 'lines').filter((l) => l.itemId || (l.quantity && String(l.quantity).trim()));
  const parsed = lines.map((l, i) => {
    if (!l.itemId) bad(`Line ${i + 1}: choose the item.`, 'err.noteItem');
    let q: bigint;
    try { q = quantityToMilli(String(l.quantity ?? '').trim()); } catch { return bad(`Line ${i + 1}: enter a quantity above 0 (up to 3 decimals).`, 'err.noteQty'); }
    return { itemId: l.itemId!, qty: q };
  });
  if (!id) {
    id = (await db.query(
      `INSERT INTO stock_transfers (company_id, transfer_date, from_warehouse_id, to_warehouse_id, notes, created_by) VALUES ($1,$2,$3,$4,$5, app_user_id()) RETURNING id`,
      [companyId, t.date, t.fromWarehouseId, t.toWarehouseId, t.notes?.trim() || null])).rows[0].id as string;
  } else {
    await db.query('UPDATE stock_transfers SET transfer_date = $2, from_warehouse_id = $3, to_warehouse_id = $4, notes = $5 WHERE id = $1', [id, t.date, t.fromWarehouseId, t.toWarehouseId, t.notes?.trim() || null]);
    await db.query('DELETE FROM stock_transfer_lines WHERE transfer_id = $1', [id]);
  }
  for (const [i, l] of parsed.entries()) {
    await db.query('INSERT INTO stock_transfer_lines (company_id, transfer_id, line_no, item_id, quantity) VALUES ($1,$2,$3,$4,$5)', [companyId, id, i + 1, l.itemId, milliToString(l.qty)]);
  }
  return id;
}

export async function deleteTransferDraft(db: Db, id: string): Promise<void> {
  const t = (await db.query('SELECT status FROM stock_transfers WHERE id = $1 FOR UPDATE', [id])).rows[0] ?? notFound();
  if (t.status !== 'draft') bad('A posted transfer is never changed. Record a new transfer to correct it.', 'err.transferPosted');
  await db.query('DELETE FROM stock_transfer_lines WHERE transfer_id = $1', [id]);
  await db.query('DELETE FROM stock_transfers WHERE id = $1', [id]);
}

export async function postTransfer(db: Db, id: string): Promise<void> {
  const t = (await db.query('SELECT company_id AS "companyId", status FROM stock_transfers WHERE id = $1 FOR UPDATE', [id])).rows[0] ?? notFound();
  if (t.status !== 'draft') bad('This transfer has already been posted.', 'err.transferPosted');
  const ids = (await db.query('SELECT DISTINCT item_id FROM stock_transfer_lines WHERE transfer_id = $1', [id])).rows.map((r) => r.item_id as string).sort();
  if (!ids.length) bad('Add at least one item.', 'err.noteNoLines');
  await db.query('SELECT id FROM items WHERE id = ANY ($1::uuid[]) ORDER BY id FOR UPDATE', [ids]);   // fixed lock order, like goods notes
  const number = await nextNumber(db, t.companyId, 'stock_transfer', 'TRF-');
  await db.query(`UPDATE stock_transfers SET status = 'posted', number = $2 WHERE id = $1`, [id, number]);
}

// ------------------------------------------------------------------ stock counts
export interface CountLineInput { itemId?: string; countedQty?: string; gainCost?: string | null }
export interface CountInput { date?: string; warehouseId?: string; adjustmentAccountId?: string | null; notes?: string; lines?: CountLineInput[] }

export async function listCounts(db: Db, companyId: string, q = '') {
  const { rows } = await db.query(
    `SELECT c.id, c.status, c.number, c.count_date::text AS date, w.name AS "warehouseName", w.name_ar AS "warehouseNameAr",
       (SELECT count(*) FROM stock_count_lines l WHERE l.count_id = c.id)::int AS "lineCount",
       coalesce((SELECT sum(n.total_value) FROM stock_notes n WHERE n.count_id = c.id AND n.type = 'grn'), 0)::numeric(18,2)::text AS "gainValue",
       coalesce((SELECT sum(n.total_value) FROM stock_notes n WHERE n.count_id = c.id AND n.type = 'gdn'), 0)::numeric(18,2)::text AS "lossValue"
     FROM stock_counts c JOIN warehouses w ON w.id = c.warehouse_id
     WHERE c.company_id = $1 AND ($2 = '' OR coalesce(c.number, '') ILIKE '%' || $2 || '%' OR w.name ILIKE '%' || $2 || '%')
     ORDER BY (c.status = 'draft') DESC, c.count_date DESC, c.created_at DESC`, [companyId, q.trim()]);
  return rows;
}

export async function getCount(db: Db, id: string) {
  const c = (await db.query(
    `SELECT c.id, c.company_id AS "companyId", c.status, c.number, c.count_date::text AS date, c.notes, c.warehouse_id AS "warehouseId", w.name AS "warehouseName", w.name_ar AS "warehouseNameAr",
       c.adjustment_account_id AS "adjustmentAccountId", a.code AS "adjustmentAccountCode", a.name AS "adjustmentAccountName", a.name_ar AS "adjustmentAccountNameAr",
       c.gain_note_id AS "gainNoteId", c.loss_note_id AS "lossNoteId"
     FROM stock_counts c JOIN warehouses w ON w.id = c.warehouse_id JOIN accounts a ON a.id = c.adjustment_account_id WHERE c.id = $1`, [id])).rows[0] ?? notFound();
  const rows = (await db.query(
    `SELECT l.id, l.item_id AS "itemId", i.sku, i.name, i.name_ar AS "nameAr", i.unit, l.counted_qty::text AS "countedQty", l.gain_cost::text AS "gainCost",
       coalesce(l.system_qty, (SELECT s.qty_on_hand FROM item_stock s WHERE s.item_id = l.item_id AND s.warehouse_id = $2), 0)::text AS "systemQty",
       i.qty_on_hand::text AS "totalQty", i.value_on_hand::text AS "totalValue"
     FROM stock_count_lines l JOIN items i ON i.id = l.item_id WHERE l.count_id = $1 ORDER BY i.name`, [id, c.warehouseId])).rows;
  const lines = rows.map((r) => {
    const diff = toMilli(r.countedQty) - toMilli(r.systemQty);
    const avg = averageCost(toMilli(r.totalQty), toMinor(r.totalValue));
    const unit = diff > 0n ? (avg > 0n ? avg : r.gainCost !== null ? toMinor(r.gainCost) : null) : diff < 0n ? avg : null;
    const value = unit === null || diff === 0n ? null : fromMinor((diff < 0n ? -diff : diff) * unit / 1000n);   // for display; the books use the posted notes
    return { ...r, difference: milliToString(diff), averageCost: fromMinor(avg), needsCost: diff > 0n && avg === 0n && r.gainCost === null, estimate: value };
  });
  const notes = (await db.query(`SELECT n.id, n.type, n.number, n.total_value::text AS "totalValue", n.journal_entry_id AS "journalEntryId" FROM stock_notes n WHERE n.count_id = $1 ORDER BY n.type DESC`, [id])).rows;
  return { ...c, lines, adjustmentNotes: notes };
}

export async function saveCountDraft(db: Db, companyId: string, c: CountInput, id?: string): Promise<string> {
  if (id) {
    const cur = (await db.query('SELECT status FROM stock_counts WHERE id = $1 AND company_id = $2 FOR UPDATE', [id, companyId])).rows[0] ?? notFound();
    if (cur.status !== 'draft') bad('A posted stock count is never changed. Record a new count.', 'err.countPosted');
  }
  if (!c.date || !DATE.test(c.date)) bad('Enter the date.', 'err.date');
  if (!c.warehouseId) bad('Choose the warehouse you counted.', 'err.countWarehouse');
  const account = c.adjustmentAccountId
    || (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '5070'`, [companyId])).rows[0]?.id
    || (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '5000'`, [companyId])).rows[0]?.id
    || bad('Choose the expense account for gains and losses.', 'err.countAccount');
  const lines = listOf<CountLineInput>(c.lines, 'lines').filter((l) => l.itemId || (l.countedQty !== undefined && String(l.countedQty).trim()));
  const seen = new Set<string>();
  const parsed = lines.map((l, i) => {
    if (!l.itemId) bad(`Line ${i + 1}: choose the item.`, 'err.noteItem');
    if (seen.has(l.itemId!)) bad(`Line ${i + 1}: this item is already on the count.`, 'err.countDuplicate');
    seen.add(l.itemId!);
    let gain: string | null = null;
    if (l.gainCost !== undefined && l.gainCost !== null && String(l.gainCost).trim() !== '') {
      try { const m = toMinor(String(l.gainCost).replace(/,/g, '').trim()); if (m < 0n) throw new Error('neg'); gain = fromMinor(m); } catch { return bad(`Line ${i + 1}: enter the cost per unit.`, 'err.noteCost'); }
    }
    return { itemId: l.itemId!, counted: countedToMilli(String(l.countedQty ?? ''), i + 1), gain };
  });
  if (!id) {
    id = (await db.query(
      `INSERT INTO stock_counts (company_id, warehouse_id, count_date, notes, adjustment_account_id, created_by) VALUES ($1,$2,$3,$4,$5, app_user_id()) RETURNING id`,
      [companyId, c.warehouseId, c.date, c.notes?.trim() || null, account])).rows[0].id as string;
  } else {
    await db.query('UPDATE stock_counts SET warehouse_id = $2, count_date = $3, notes = $4, adjustment_account_id = $5 WHERE id = $1', [id, c.warehouseId, c.date, c.notes?.trim() || null, account]);
    await db.query('DELETE FROM stock_count_lines WHERE count_id = $1', [id]);
  }
  for (const l of parsed) {
    await db.query('INSERT INTO stock_count_lines (company_id, count_id, item_id, counted_qty, gain_cost) VALUES ($1,$2,$3,$4,$5)', [companyId, id, l.itemId, milliToString(l.counted), l.gain]);
  }
  return id;
}

export async function deleteCountDraft(db: Db, id: string): Promise<void> {
  const c = (await db.query('SELECT status FROM stock_counts WHERE id = $1 FOR UPDATE', [id])).rows[0] ?? notFound();
  if (c.status !== 'draft') bad('A posted stock count is never changed. Record a new count.', 'err.countPosted');
  await db.query('DELETE FROM stock_count_lines WHERE count_id = $1', [id]);
  await db.query('DELETE FROM stock_counts WHERE id = $1', [id]);
}

/** Posting compares what was counted with what the books say now, and posts the difference as an ordinary GRN (gains) and GDN (losses). */
export async function postCount(db: Db, id: string): Promise<{ gainNoteId: string | null; lossNoteId: string | null }> {
  const c = (await db.query(
    `SELECT id, company_id AS "companyId", status, warehouse_id AS "warehouseId", count_date::text AS date, adjustment_account_id AS "accountId" FROM stock_counts WHERE id = $1 FOR UPDATE`, [id])).rows[0] ?? notFound();
  if (c.status !== 'draft') bad('This count has already been posted.', 'err.countPosted');
  const lines = (await db.query(
    `SELECT l.id, l.item_id AS "itemId", l.counted_qty::text AS counted, l.gain_cost::text AS "gainCost" FROM stock_count_lines l WHERE l.count_id = $1 ORDER BY l.item_id`, [id])).rows;
  if (!lines.length) bad('Add at least one item.', 'err.noteNoLines');
  const gains: { itemId: string; qty: bigint; cost: Minor }[] = [];
  const losses: { itemId: string; qty: bigint }[] = [];
  const itemRows = (await db.query('SELECT id, name, sku, qty_on_hand::text AS q, value_on_hand::text AS v FROM items WHERE id = ANY ($1::uuid[]) ORDER BY id FOR UPDATE', [lines.map((l) => l.itemId)])).rows;
  const byId = new Map(itemRows.map((r) => [r.id as string, r]));
  for (const l of lines) {
    const it = byId.get(l.itemId)!;
    const cell = (await db.query('SELECT coalesce((SELECT qty_on_hand FROM item_stock WHERE item_id = $1 AND warehouse_id = $2), 0)::text AS q, coalesce((SELECT value_on_hand FROM item_stock WHERE item_id = $1 AND warehouse_id = $2), 0)::text AS v', [l.itemId, c.warehouseId])).rows[0];
    const sys = toMilli(cell.q);
    await db.query('UPDATE stock_count_lines SET system_qty = $2 WHERE id = $1', [l.id, milliToString(sys)]);
    const diff = toMilli(l.counted) - sys;
    if (diff > 0n) {
      // A gain is costed at this warehouse's own average; when it holds none, at the item's average elsewhere, then at the typed cost.
      const own = averageCost(sys, toMinor(cell.v));
      const avg = own > 0n ? own : averageCost(toMilli(it.q), toMinor(it.v));
      const cost = avg > 0n ? avg : l.gainCost !== null ? toMinor(l.gainCost) : bad(`Enter the cost per unit of ${it.name} (${it.sku}): it has no stock value yet.`, 'err.countCost');
      gains.push({ itemId: l.itemId, qty: diff, cost });
    } else if (diff < 0n) losses.push({ itemId: l.itemId, qty: -diff });
  }
  const number = await nextNumber(db, c.companyId, 'stock_count', 'CNT-');
  const make = async (type: 'grn' | 'gdn', rows: { itemId: string; qty: bigint; cost?: Minor }[]): Promise<string | null> => {
    if (!rows.length) return null;
    const noteId = (await db.query(
      `INSERT INTO stock_notes (company_id, type, note_date, reference, notes, other_account_id, warehouse_id, adjustment, count_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,true,$8, app_user_id()) RETURNING id`,
      [c.companyId, type, c.date, number, 'Stock count', c.accountId, c.warehouseId, id])).rows[0].id as string;
    for (const [i, r] of rows.entries()) {
      const value = type === 'grn' ? fromMinor(receivedValue(r.qty, r.cost!)) : '0';
      await db.query(
        `INSERT INTO stock_note_lines (company_id, note_id, line_no, item_id, quantity, unit_cost, value) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [c.companyId, noteId, i + 1, r.itemId, milliToString(r.qty), type === 'grn' ? fromMinor(r.cost!) : null, value]);
    }
    await postNote(db, noteId);
    return noteId;
  };
  const gainNoteId = await make('grn', gains);
  const lossNoteId = await make('gdn', losses);
  await db.query(`UPDATE stock_counts SET status = 'posted', number = $2, gain_note_id = $3, loss_note_id = $4 WHERE id = $1`, [id, number, gainNoteId, lossNoteId]);
  return { gainNoteId, lossNoteId };
}

// ------------------------------------------------------------------ price lists
export interface PriceListInput { name?: string; nameAr?: string | null; status?: 'active' | 'archived'; items?: { itemId?: string; price?: string }[] }

export async function listPriceLists(db: Db, companyId: string) {
  const { rows } = await db.query(
    `SELECT p.id, p.name, p.name_ar AS "nameAr", p.status,
       (SELECT count(*) FROM price_list_items x WHERE x.price_list_id = p.id)::int AS "itemCount",
       (SELECT count(*) FROM contacts c WHERE c.price_list_id = p.id)::int AS "customerCount"
     FROM price_lists p WHERE p.company_id = $1 ORDER BY (p.status = 'archived'), p.name`, [companyId]);
  return rows;
}

export async function getPriceList(db: Db, id: string) {
  const p = (await db.query(`SELECT id, company_id AS "companyId", name, name_ar AS "nameAr", status FROM price_lists WHERE id = $1`, [id])).rows[0] ?? notFound();
  const items = (await db.query(
    `SELECT x.item_id AS "itemId", i.sku, i.name, i.name_ar AS "nameAr", x.price::text, i.sale_price::text AS "salePrice"
     FROM price_list_items x JOIN items i ON i.id = x.item_id WHERE x.price_list_id = $1 ORDER BY i.name`, [id])).rows;
  const customers = (await db.query(`SELECT id, name, name_ar AS "nameAr" FROM contacts WHERE price_list_id = $1 ORDER BY name`, [id])).rows;
  return { ...p, items, customers };
}

export async function savePriceList(db: Db, companyId: string, p: PriceListInput, id?: string): Promise<string> {
  const name = String(p.name ?? '').trim();
  if (!name) bad('Enter the price list name.', 'err.plName');
  const dup = await db.query('SELECT 1 FROM price_lists WHERE company_id = $1 AND lower(name) = lower($2) AND id IS DISTINCT FROM $3', [companyId, name, id ?? null]);
  if (dup.rows[0]) bad('A price list with this name already exists.', 'err.plDuplicate');
  const nameAr = String(p.nameAr ?? '').trim() || null;
  const status = p.status === 'archived' ? 'archived' : 'active';
  const items = p.items === undefined ? null : listOf<{ itemId?: string; price?: string }>(p.items, 'items').filter((x) => x.itemId);
  const prices = items?.map((x, i) => {
    let m: Minor;
    try { m = toMinor(String(x.price ?? '').replace(/,/g, '').trim()); } catch { return bad(`Line ${i + 1}: enter the price.`, 'err.plPrice'); }
    if (m < 0n) bad(`Line ${i + 1}: enter the price.`, 'err.plPrice');
    return { itemId: x.itemId!, price: fromMinor(m) };
  });
  if (prices && new Set(prices.map((x) => x.itemId)).size !== prices.length) bad('An item appears twice on this price list.', 'err.plDuplicateItem');
  if (!id) {
    id = (await db.query('INSERT INTO price_lists (company_id, name, name_ar, status, created_by) VALUES ($1,$2,$3,$4, app_user_id()) RETURNING id', [companyId, name, nameAr, status])).rows[0].id as string;
  } else {
    const { rowCount } = await db.query('UPDATE price_lists SET name = $2, name_ar = $3, status = $4 WHERE id = $1 AND company_id = $5', [id, name, nameAr, status, companyId]);
    if (!rowCount) notFound();
  }
  if (prices) {
    await db.query('DELETE FROM price_list_items WHERE price_list_id = $1', [id]);
    for (const x of prices) await db.query('INSERT INTO price_list_items (company_id, price_list_id, item_id, price) VALUES ($1,$2,$3,$4)', [companyId, id, x.itemId, x.price]);
  }
  return id;
}

/** Put a customer on a price list (or take them off it with null). */
export async function setContactPriceList(db: Db, contactId: string, priceListId: string | null): Promise<void> {
  const c = (await db.query('SELECT is_customer FROM contacts WHERE id = $1 FOR UPDATE', [contactId])).rows[0] ?? notFound();
  if (!c.is_customer) bad('Only a customer can have a price list.', 'err.plCustomer');
  await db.query('UPDATE contacts SET price_list_id = $2 WHERE id = $1', [contactId, priceListId]);
}

/** The customer's own prices (item id -> price), empty when the customer has no active price list. */
export async function priceListPrices(db: Db, contactId: string): Promise<Map<string, string>> {
  const { rows } = await db.query(
    `SELECT x.item_id AS "itemId", x.price::text AS price FROM contacts c JOIN price_lists p ON p.id = c.price_list_id AND p.status = 'active'
     JOIN price_list_items x ON x.price_list_id = p.id WHERE c.id = $1`, [contactId]);
  return new Map(rows.map((r) => [r.itemId as string, r.price as string]));
}
