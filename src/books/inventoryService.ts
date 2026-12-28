// Inventory: items, goods received notes (GRN), goods delivery notes (GDN) and stock value.
// Every function runs inside withUser(); db/migrations/0011_inventory.sql re-checks the stock and its value.
import { suggestArabicName } from './arabicName.js';
import type { Db } from '../db/session.js';
import { postEntry } from '../ledger/ledger.js';
import { fromMinor, toMinor, type Minor } from '../money.js';
import { HttpError, listOf } from '../api/errors.js';
import { SYSTEM_ACCOUNTS } from './chartTemplate.js';
import { averageCost, issueCost, milliToString, notePrefix, quantityToMilli, receivedValue, type NoteType } from './inventory.js';
import { nextNumber } from './documentsService.js';
import { cleanBarcode, validBarcode } from './barcode.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
const notFound = (): never => { throw new HttpError(404, 'Not found.', 'err.notFound'); };
const DATE = /^\d{4}-\d{2}-\d{2}$/;

async function accountByCode(db: Db, companyId: string, code: string): Promise<string> {
  const { rows } = await db.query('SELECT id FROM accounts WHERE company_id = $1 AND code = $2', [companyId, code]);
  return rows[0]?.id ?? bad(`This client's chart of accounts has no account ${code}.`, 'err.chart');
}

// ------------------------------------------------------------------ items
const ITEM_COLS = `i.id, i.company_id AS "companyId", i.sku, i.barcode, i.name, i.name_ar AS "nameAr", i.unit, i.sale_price::text AS "salePrice",
  i.reorder_level::text AS "reorderLevel", i.sqm_per_unit::text AS "sqmPerUnit", i.qty_on_hand::text AS "qtyOnHand", i.value_on_hand::text AS "valueOnHand", i.status`;
const withAverage = <T extends { qtyOnHand: string; valueOnHand: string; reorderLevel: string | null }>(r: T) => {
  const q = toMilli(r.qtyOnHand);
  return { ...r, averageCost: fromMinor(averageCost(q, toMinor(r.valueOnHand))), low: r.reorderLevel !== null && q <= toMilli(r.reorderLevel) };
};
/** "12.500" -> thousandths (zero allowed, for stock on hand). */
const toMilli = (q: string) => { const [w, f = ''] = q.split('.'); return BigInt(w!) * 1000n + BigInt(f.padEnd(3, '0').slice(0, 3)); };

export async function listItems(db: Db, companyId: string, q = '', contactId?: string | null) {
  const { rows } = await db.query(
    `SELECT ${ITEM_COLS} FROM items i WHERE i.company_id = $1
       AND ($2 = '' OR i.name ILIKE '%' || $2 || '%' OR i.sku ILIKE '%' || $2 || '%' OR i.barcode = $2 OR coalesce(i.name_ar, '') ILIKE '%' || $2 || '%')
     ORDER BY i.status, i.name`, [companyId, q.trim()]);
  const items = rows.map(withAverage);
  if (!contactId) return items;
  // A customer on a price list gets their own price where the list has one (the screen can still change it on the line).
  const own = new Map((await db.query(
    `SELECT x.item_id AS "itemId", x.price::text AS price FROM contacts c JOIN price_lists p ON p.id = c.price_list_id AND p.status = 'active'
     JOIN price_list_items x ON x.price_list_id = p.id WHERE c.id = $1 AND c.company_id = $2`, [contactId, companyId])).rows.map((r) => [r.itemId as string, r.price as string]));
  return items.map((i) => ({ ...i, price: own.get(i.id) ?? i.salePrice, fromPriceList: own.has(i.id) }));
}

export async function getItem(db: Db, id: string) {
  const { rows } = await db.query(`SELECT ${ITEM_COLS} FROM items i WHERE i.id = $1`, [id]);
  const item = rows[0] ?? notFound();
  const moves = (await db.query(
    `SELECT n.id AS "noteId", n.type, n.number, n.note_date::text AS date, c.name AS "contactName", l.quantity::text, l.value::text
     FROM stock_note_lines l JOIN stock_notes n ON n.id = l.note_id LEFT JOIN contacts c ON c.id = n.contact_id
     WHERE l.item_id = $1 AND n.status = 'posted' ORDER BY n.posted_at, l.line_no`, [id])).rows;
  let q = 0n, v = 0n;
  const movements = moves.map((m) => {
    const sign = m.type === 'grn' ? 1n : -1n;
    q += sign * toMilli(m.quantity); v += sign * toMinor(m.value);
    return { ...m, qtyAfter: milliToString(q), valueAfter: fromMinor(v) };
  });
  const warehouses = (await db.query(
    `SELECT w.id AS "warehouseId", w.name, w.name_ar AS "nameAr", s.qty_on_hand::text AS qty, s.value_on_hand::text AS value,
            (CASE WHEN s.qty_on_hand > 0 THEN round(s.value_on_hand / s.qty_on_hand, 2) ELSE 0 END)::text AS "averageCost" FROM item_stock s JOIN warehouses w ON w.id = s.warehouse_id
     WHERE s.item_id = $1 AND s.qty_on_hand > 0 ORDER BY w.is_default DESC, w.name`, [id])).rows;
  return { ...withAverage(item), movements, warehouses };
}

export interface ItemInput { sku?: string; barcode?: string | null; name?: string; nameAr?: string; unit?: string; salePrice?: string | null; reorderLevel?: string | null; sqmPerUnit?: string | null; status?: 'active' | 'archived' }

export async function saveItem(db: Db, companyId: string, i: ItemInput, id?: string): Promise<string> {
  const sku = String(i.sku ?? '').trim(), name = String(i.name ?? '').trim();
  if (!sku) bad('Enter the item code.', 'err.itemSku');
  if (!name) bad('Enter the item name.', 'err.itemName');
  let price: string | null = null, reorder: string | null = null, sqm: string | null | undefined = id ? undefined : null;   // left out when editing keeps the saved space
  if (i.sqmPerUnit !== undefined) {
    const t = String(i.sqmPerUnit ?? '').replace(/,/g, '').trim();
    if (t === '') sqm = null;
    else if (!/^\d{1,8}(\.\d{1,4})?$/.test(t)) bad('Enter the space one unit takes in square metres, with at most 4 decimals.', 'err.itemSqm');
    else sqm = t;
  }
  try {
    if (i.salePrice !== undefined && i.salePrice !== null && String(i.salePrice).trim() !== '') price = fromMinor(toMinor(String(i.salePrice).replace(/,/g, '').trim()));
    if (i.reorderLevel !== undefined && i.reorderLevel !== null && String(i.reorderLevel).trim() !== '') reorder = milliToString(toMilli(String(i.reorderLevel).trim()));
  } catch { bad('Prices have at most 2 decimals; quantities at most 3.', 'err.amountFormat'); }
  // Barcode: the supplier's code, or empty for one made by Nusuh. When editing, leaving it out keeps the code.
  const barcode = i.barcode === undefined && id ? undefined : cleanBarcode(i.barcode);
  if (barcode && !validBarcode(barcode)) bad('Check the barcode: its last digit does not match, or it has characters a label cannot print.', 'err.barcode');
  const v = [sku, name, i.nameAr?.trim() || suggestArabicName(name) || null, i.unit?.trim() || 'pcs', price, reorder, i.status === 'archived' ? 'archived' : 'active'];
  if (id) {
    const { rowCount } = await db.query(
      `UPDATE items SET sku=$2, name=$3, name_ar=$4, unit=$5, sale_price=$6, reorder_level=$7, status=$8${barcode === undefined ? '' : ', barcode=$9'}${sqm === undefined ? '' : `, sqm_per_unit=$${barcode === undefined ? 9 : 10}`} WHERE id = $1`,
      [id, ...v, ...(barcode === undefined ? [] : [barcode]), ...(sqm === undefined ? [] : [sqm])]);
    if (!rowCount) notFound();
    return id;
  }
  return (await db.query(
    `INSERT INTO items (company_id, sku, name, name_ar, unit, sale_price, reorder_level, status, barcode, sqm_per_unit, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, app_user_id()) RETURNING id`,
    [companyId, ...v, barcode ?? '', sqm ?? null])).rows[0].id;
}

// ------------------------------------------------------------------ goods notes
export interface NoteLineInput { itemId?: string; quantity?: string; unitCost?: string | null; costCentreId?: string | null }
/** Why materials went to waste at a restaurant (db/migrations/0183). A goods-out note with one of these is charged to 5370 Food waste, not to cost of sales. */
export const WASTE_REASONS = ['spoiled', 'spilled', 'remade', 'staff_meal', 'other'] as const;
export type WasteReason = (typeof WASTE_REASONS)[number];

export interface NoteInput { type?: NoteType; warehouseId?: string | null; date?: string; contactId?: string | null; reference?: string; notes?: string; otherAccountId?: string | null; gateVisitId?: string | null;
  /** The vehicle and driver, typed on the note when no Security user registered the truck (all three or none). Ignored when a truck from the gate is chosen: the gate pass's details are used. */
  vehicleNumber?: string | null; driverName?: string | null; driverIdNumber?: string | null;
  /** Goods out recorded as waste (a restaurant's materials spoiled, spilled, remade, eaten by staff): one of WASTE_REASONS. Blank or left out is an ordinary delivery. */
  wasteReason?: string | null; lines?: NoteLineInput[] }

const NOTE_COLS = `n.id, n.company_id AS "companyId", n.type, n.status, n.number, n.note_date::text AS date, n.contact_id AS "contactId",
  c.name AS "contactName", c.name_ar AS "contactNameAr", n.reference, n.notes, n.other_account_id AS "otherAccountId",
  a.code AS "otherAccountCode", a.name AS "otherAccountName", a.name_ar AS "otherAccountNameAr", n.total_value::text AS "totalValue",
  n.journal_entry_id AS "journalEntryId", n.created_at AS "createdAt", n.warehouse_id AS "warehouseId", n.adjustment, n.count_id AS "countId",
  (SELECT w.name FROM warehouses w WHERE w.id = n.warehouse_id) AS "warehouseName", (SELECT w.name_ar FROM warehouses w WHERE w.id = n.warehouse_id) AS "warehouseNameAr",
  n.gate_visit_id AS "gateVisitId", n.waste_reason AS "wasteReason", (SELECT g.number FROM gate_visits g WHERE g.id = n.gate_visit_id) AS "gateNumber",
  (SELECT g.truck_number FROM gate_visits g WHERE g.id = n.gate_visit_id) AS "gateTruck", (SELECT g.driver_name FROM gate_visits g WHERE g.id = n.gate_visit_id) AS "gateDriver",
  -- a draft shows the gate pass as it is now (it can still be corrected at the gate); an issued note shows what it kept when it was issued
  CASE WHEN n.status = 'draft' THEN coalesce((SELECT g.truck_number FROM gate_visits g WHERE g.id = n.gate_visit_id), n.vehicle_number) ELSE n.vehicle_number END AS "vehicleNumber",
  CASE WHEN n.status = 'draft' THEN coalesce((SELECT g.driver_name FROM gate_visits g WHERE g.id = n.gate_visit_id), n.driver_name) ELSE n.driver_name END AS "driverName",
  CASE WHEN n.status = 'draft' THEN coalesce((SELECT g.driver_id_number FROM gate_visits g WHERE g.id = n.gate_visit_id), n.driver_id_number) ELSE n.driver_id_number END AS "driverIdNumber",
  (SELECT count(*) FROM stock_note_lines l WHERE l.note_id = n.id)::int AS "lineCount"`;

/** Goods notes of one type. `manualOnly` leaves out the notes made by restaurant food sales. */
export async function listNotes(db: Db, companyId: string, type: NoteType, q = '', manualOnly = false) {
  const { rows } = await db.query(
    `SELECT ${NOTE_COLS} FROM stock_notes n LEFT JOIN contacts c ON c.id = n.contact_id JOIN accounts a ON a.id = n.other_account_id
     WHERE n.company_id = $1 AND n.type = $2 AND (NOT $4 OR NOT EXISTS (SELECT 1 FROM restaurant_sales rs WHERE rs.stock_note_id = n.id))
       AND ($3 = '' OR coalesce(n.number, '') ILIKE '%' || $3 || '%' OR coalesce(c.name, '') ILIKE '%' || $3 || '%' OR coalesce(n.reference, '') ILIKE '%' || $3 || '%')
     ORDER BY (n.status = 'draft') DESC, n.note_date DESC, n.created_at DESC`, [companyId, type, q.trim(), manualOnly]);
  return rows;
}

export async function getNote(db: Db, id: string) {
  const { rows } = await db.query(`SELECT ${NOTE_COLS} FROM stock_notes n LEFT JOIN contacts c ON c.id = n.contact_id JOIN accounts a ON a.id = n.other_account_id WHERE n.id = $1`, [id]);
  const note = rows[0] ?? notFound();
  const lines = (await db.query(
    `SELECT l.id, l.line_no AS "lineNo", l.item_id AS "itemId", i.sku, i.name, i.name_ar AS "nameAr", i.unit, l.quantity::text, l.unit_cost::text AS "unitCost",
            l.value::text, l.cost_centre_id AS "costCentreId", cc.name AS "costCentre", cc.name_ar AS "costCentreAr"
     FROM stock_note_lines l JOIN items i ON i.id = l.item_id LEFT JOIN cost_centres cc ON cc.id = l.cost_centre_id
     WHERE l.note_id = $1 ORDER BY l.line_no`, [id])).rows;
  // The invoice or bill made with it at the counter (db/migrations/0036).
  const counter = (await db.query(`SELECT d.id, d.type, d.number, d.status FROM counter_links k JOIN documents d ON d.id = k.document_id WHERE k.stock_note_id = $1`, [id])).rows[0] ?? null;
  // The versions an edit in place replaced (0192), newest first.
  const versions = (await db.query(
    `SELECT v.version_no AS "versionNo", v.number, v.edited_at::text AS "editedAt", u.full_name AS "editedBy", v.snapshot->'note'->>'total_value' AS "totalValue", v.snapshot->'note'->>'note_date' AS date
       FROM stock_note_versions v LEFT JOIN users u ON u.id = v.edited_by WHERE v.note_id = $1 ORDER BY v.version_no DESC`, [id])).rows;
  // Made together with a sale or a bill (counter, restaurant): it is not edited on its own.
  const linked = !!counter || (await db.query('SELECT 1 FROM restaurant_sales WHERE stock_note_id = $1', [id])).rowCount === 1;
  return { ...note, lines, counter, versions, linked };
}

async function lockNote(db: Db, id: string) {
  const { rows } = await db.query(`SELECT id, company_id AS "companyId", type, status, adjustment, note_date::text AS date, other_account_id AS "otherAccountId", contact_id AS "contactId", warehouse_id AS "warehouseId", gate_visit_id AS "gateVisitId",
    vehicle_number AS "vehicleNumber", driver_name AS "driverName", driver_id_number AS "driverIdNumber", waste_reason AS "wasteReason"
    FROM stock_notes WHERE id = $1 FOR UPDATE`, [id]);
  return rows[0] ?? notFound();
}

export async function saveNoteDraft(db: Db, companyId: string, n: NoteInput, id?: string): Promise<string> {
  const existing = id ? await lockNote(db, id) : null;
  if (existing && existing.status !== 'draft') bad('Posted goods notes are never changed. Record a new note to correct one.', 'err.notePosted');
  if (existing?.adjustment) bad('A stock adjustment is made by posting a stock count.', 'err.noteAdjustment');
  const type: NoteType = existing?.type ?? (n.type === 'gdn' ? 'gdn' : n.type === 'grn' ? 'grn' : bad('Choose goods received or goods delivered.', 'err.format'));
  if (!n.date || !DATE.test(n.date)) bad('Enter the date.', 'err.date');
  // Waste: goods out with a reason, charged to 5370 Food waste. A blank reason is an ordinary delivery; a reason on goods received, or with a customer, is refused.
  const reasonText = n.wasteReason === undefined ? existing?.wasteReason ?? '' : String(n.wasteReason ?? '').trim();
  const wasteReason = reasonText || null;
  if (wasteReason) {
    if (!(WASTE_REASONS as readonly string[]).includes(wasteReason)) bad('Choose why the materials were wasted.', 'err.wasteReason');
    if (type !== 'gdn') bad('Only goods out can be recorded as waste.', 'err.wasteType');
    if (n.contactId) bad('Waste has no customer.', 'err.wasteCustomer');
  }
  const wasteAccount = wasteReason
    ? (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '5370'`, [companyId])).rows[0]?.id as string | undefined ?? bad('This client\'s chart of accounts has no account 5370 Food waste: waste is recorded for a restaurant.', 'err.wasteAccount')
    : null;
  const other = wasteAccount || n.otherAccountId || await accountByCode(db, companyId, type === 'grn' ? SYSTEM_ACCOUNTS.goodsReceived : SYSTEM_ACCOUNTS.costOfSales);
  const lines = listOf<NoteLineInput>(n.lines, 'lines').filter((l) => l.itemId || (l.quantity && String(l.quantity).trim()));
  const priced = lines.map((l, i) => {
    if (!l.itemId) bad(`Line ${i + 1}: choose the item.`, 'err.noteItem');
    let q: bigint;
    try { q = quantityToMilli(String(l.quantity ?? '').trim()); } catch { return bad(`Line ${i + 1}: enter a quantity above 0 (up to 3 decimals).`, 'err.noteQty'); }
    let cost: Minor | null = null;
    if (type === 'grn') {
      try { cost = toMinor(String(l.unitCost ?? '').replace(/,/g, '').trim()); } catch { return bad(`Line ${i + 1}: enter the cost per unit.`, 'err.noteCost'); }
      if (cost < 0n) bad(`Line ${i + 1}: enter the cost per unit.`, 'err.noteCost');
    }
    return { itemId: l.itemId!, qty: q, cost, costCentreId: l.costCentreId || null };
  });
  const warehouseId = n.warehouseId || (await db.query('SELECT default_warehouse($1) AS id', [companyId])).rows[0].id as string;
  // a goods note (received or delivered) may carry the truck that is inside (gate pass); left out of the request, an existing note keeps its truck
  const gateRaw = n.gateVisitId === undefined ? existing?.gateVisitId ?? null : n.gateVisitId || null;
  if (gateRaw && !/^[0-9a-f-]{36}$/i.test(String(gateRaw))) bad('Choose a truck from the list.', 'err.format');
  const gate = gateRaw;
  // The vehicle and driver: from the gate pass when a truck is chosen (the database copies them), otherwise as typed. All three or none; a field left out of the request keeps what a draft had.
  const keep = (v: string | null | undefined, old: string | null | undefined) => (v === undefined ? old ?? null : v?.trim() || null);
  const typed = gate ? [null, null, null] : [keep(n.vehicleNumber, existing?.vehicleNumber), keep(n.driverName, existing?.driverName), keep(n.driverIdNumber, existing?.driverIdNumber)];
  if (typed.some(Boolean) && !typed.every(Boolean)) bad('Fill in the vehicle number, the driver\'s name and the driver\'s Iqama or ID number, or leave all three empty.', 'err.noteTruckAll');
  const head = [n.date, n.contactId || null, n.reference?.trim() || null, n.notes?.trim() || null, other, warehouseId, gate, ...typed];
  let noteId = id;
  if (existing) {
    await db.query(`UPDATE stock_notes SET note_date=$2, contact_id=$3, reference=$4, notes=$5, other_account_id=$6, warehouse_id=$7, gate_visit_id=$8, vehicle_number=$9, driver_name=$10, driver_id_number=$11, waste_reason=$12 WHERE id = $1`, [id, ...head, wasteReason]);
    await db.query('DELETE FROM stock_note_lines WHERE note_id = $1', [id]);
  } else {
    noteId = (await db.query(
      `INSERT INTO stock_notes (company_id, type, note_date, contact_id, reference, notes, other_account_id, warehouse_id, gate_visit_id, vehicle_number, driver_name, driver_id_number, waste_reason, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, app_user_id()) RETURNING id`,
      [companyId, type, ...head, wasteReason])).rows[0].id;
  }
  for (const [i, l] of priced.entries()) {
    await db.query(
      `INSERT INTO stock_note_lines (company_id, note_id, line_no, item_id, quantity, unit_cost, value, cost_centre_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [companyId, noteId, i + 1, l.itemId, milliToString(l.qty), l.cost === null ? null : fromMinor(l.cost), l.cost === null ? '0' : fromMinor(receivedValue(l.qty, l.cost)), l.costCentreId]);
  }
  return noteId!;
}

export async function deleteNoteDraft(db: Db, id: string): Promise<void> {
  const n = await lockNote(db, id);
  if (n.status !== 'draft') bad('Posted goods notes are never changed. Record a new note to correct one.', 'err.notePosted');
  await db.query('DELETE FROM stock_note_lines WHERE note_id = $1', [id]);
  await db.query('DELETE FROM stock_notes WHERE id = $1', [id]);
}

/** Posts a goods note: moves the stock at cost (GRN) or average cost (GDN), numbers it and posts its journal entry. */
export async function postNote(db: Db, id: string, again?: { number: string; replacesEntryId: string | null }): Promise<void> {
  const n = await lockNote(db, id);
  if (n.status !== 'draft') bad('This note has already been posted.', 'err.notePosted');
  const lines = (await db.query(
    `SELECT l.id, l.item_id AS "itemId", l.quantity::text, l.value::text, l.cost_centre_id AS "costCentreId", i.name, i.sku
     FROM stock_note_lines l JOIN items i ON i.id = l.item_id WHERE l.note_id = $1 ORDER BY l.line_no`, [id])).rows;
  if (!lines.length) bad('Add at least one item.', 'err.noteNoLines');
  // Lock the items in a fixed order and follow their stock line by line, as the database will.
  const itemIds = [...new Set(lines.map((l) => l.itemId as string))].sort();
  // Stock is followed in the note's warehouse: a delivery is costed at that warehouse's own average cost (0129).
  const stock = new Map<string, { q: bigint; v: Minor }>();
  for (const iid of itemIds) {
    await db.query('SELECT 1 FROM items WHERE id = $1 FOR UPDATE', [iid]);
    const r = (await db.query('SELECT qty_on_hand::text AS q, value_on_hand::text AS v FROM item_stock WHERE item_id = $1 AND warehouse_id = $2', [iid, n.warehouseId])).rows[0];
    stock.set(iid, { q: r ? toMilli(r.q) : 0n, v: r ? toMinor(r.v) : 0n });
  }
  let total = 0n;
  const byCentre = new Map<string, Minor>();
  for (const l of lines) {
    const s = stock.get(l.itemId)!;
    const q = toMilli(l.quantity);
    let value = toMinor(l.value);
    if (n.type === 'gdn') {
      if (q > s.q) bad(`Not enough stock of ${l.name} (${l.sku}) in this warehouse: ${milliToString(s.q)} there.`, 'err.notEnoughStock');
      value = issueCost(s.q, s.v, q);
      await db.query('UPDATE stock_note_lines SET value = $2 WHERE id = $1', [l.id, fromMinor(value)]);
      s.q -= q; s.v -= value;
    } else { s.q += q; s.v += value; }
    total += value;
    const k = l.costCentreId ?? '';
    byCentre.set(k, (byCentre.get(k) ?? 0n) + value);
  }
  // A note edited in place (editNote) is posted again under the number it already had; a new note takes the next one.
  const number = again?.number ?? await nextNumber(db, n.companyId, n.type, notePrefix(n.type));
  let entryId: string | null = null;
  if (total > 0n) {
    const inv = await accountByCode(db, n.companyId, SYSTEM_ACCOUNTS.inventory);
    const contact = n.contactId ? (await db.query('SELECT name FROM contacts WHERE id = $1', [n.contactId])).rows[0]?.name : null;
    const parts = [...byCentre.entries()].filter(([, v]) => v > 0n);
    const sideLines = parts.map(([cc, v]) => ({ accountId: n.type === 'grn' ? inv : n.otherAccountId, costCentreId: cc || null, debit: fromMinor(v) }));
    entryId = await postEntry(db, {
      companyId: n.companyId, entryDate: n.date, memo: `${number}${contact ? ` · ${contact}` : ''}`, sourceType: n.type, sourceId: id, replacesEntryId: again?.replacesEntryId ?? null,
      lines: n.type === 'grn'
        ? [...sideLines, { accountId: n.otherAccountId, credit: fromMinor(total) }]
        : [...sideLines, { accountId: inv, credit: fromMinor(total) }],
    });
  }
  await db.query(`UPDATE stock_notes SET status = 'posted', number = $2, total_value = $3, journal_entry_id = $4 WHERE id = $1`, [id, number, fromMinor(total), entryId]);
}

/** The item a scanned or typed code stands for: its barcode first, then its item code. Archived items are not offered. */
export async function findByCode(db: Db, companyId: string, code: string) {
  const c = cleanBarcode(code);
  if (!c) return null;
  const { rows } = await db.query(
    `SELECT ${ITEM_COLS} FROM items i WHERE i.company_id = $1 AND i.status = 'active' AND (i.barcode = $2 OR lower(i.sku) = lower($2))
     ORDER BY (i.barcode = $2) DESC LIMIT 1`, [companyId, c]);
  return rows[0] ? withAverage(rows[0]) : null;
}

/** The warehouse counter: goods in or out recorded and posted in one step (one transaction: all or nothing). */
export async function quickNote(db: Db, companyId: string, n: NoteInput): Promise<{ id: string; number: string; totalValue: string }> {
  const id = await saveNoteDraft(db, companyId, n);
  await postNote(db, id);
  const r = (await db.query('SELECT number, total_value::text AS "totalValue" FROM stock_notes WHERE id = $1', [id])).rows[0];
  return { id, number: r.number, totalValue: r.totalValue };
}

// ------------------------------------------------------------------ stock value
/** Every item's stock and value, and whether the total agrees with 1300 Inventory in the books. */
export async function stockValue(db: Db, companyId: string) {
  const items = (await listItems(db, companyId)).filter((i) => i.status === 'active' || toMinor(i.valueOnHand) !== 0n);
  const total = items.reduce((s, i) => s + toMinor(i.valueOnHand), 0n);
  const books = (await db.query(
    `SELECT coalesce(sum(l.debit - l.credit), 0)::numeric(18,2)::text AS v FROM journal_lines l JOIN accounts a ON a.id = l.account_id
     WHERE a.company_id = $1 AND a.code = $2`, [companyId, SYSTEM_ACCOUNTS.inventory])).rows[0].v;
  return { items, total: fromMinor(total), booksValue: books, difference: fromMinor(toMinor(books) - total) };
}

