// Restaurant POS import: a till's receipts (a CSV or Excel sheet already read into rows of text) turned into food sales.
// The caller says which column holds what (the mapping); the file is checked in full before anything is posted, and each new
// receipt is then posted with sellFood, so it is exactly a sale typed in by hand: tax invoice, materials out of stock, payment.
// A receipt number already recorded is skipped (db/migrations/0130), so the same file can be sent twice.
// Prices always come from the menu; the till's own prices are not read.
import type { Db } from '../db/session.js';
import { fromMinor } from '../money.js';
import { HttpError } from '../api/errors.js';
import { priceLine } from './documents.js';
import * as R from './restaurantService.js';

export type PosMethod = 'cash' | 'card' | 'bank_transfer';
/** Zero-based column numbers in the file. Receipt, date, item and quantity are needed; the payment column is optional. */
export interface PosMapping { receipt: number; date: number; item: number; quantity: number; method?: number | null }
export interface PosImportInput {
  rows?: string[][]; mapping?: PosMapping; hasHeader?: boolean; dateOrder?: 'dmy' | 'mdy' | 'ymd'; defaultMethod?: PosMethod | null;
  cashAccountId?: string | null; cardAccountId?: string | null; costCentreId?: string | null;
}
export interface PosProblem { key: string; value?: string }
export interface PosReceipt {
  receipt: string; date: string | null; method: PosMethod | null; status: 'new' | 'exists' | 'error';
  lines: { item: string; recipeId: string | null; quantity: number }[]; problems: PosProblem[]; gross: string | null;
}

const MAX_ROWS = 5000;
const bad = (message: string, key: string): never => { throw new HttpError(400, message, key); };
const DIGITS = '٠١٢٣٤٥٦٧٨٩';
const latin = (s: string) => s.replace(/[٠-٩]/g, (d) => String(DIGITS.indexOf(d))).trim();
const norm = (s: string) => latin(s).replace(/\s+/g, ' ').toLowerCase();

const METHOD_WORDS: [RegExp, PosMethod][] = [
  [/^(cash|نقد|نقدا|نقدي|كاش)$/, 'cash'],
  [/^(card|mada|visa|master|mastercard|credit|debit|apple ?pay|stc ?pay|pos|بطاقة|مدى|شبكة|فيزا|ماستر|ماستركارد|ائتمان|بطاقه)$/, 'card'],
  [/^(bank|transfer|bank transfer|wire|iban|تحويل|تحويل بنكي|حوالة)$/, 'bank_transfer'],
];
const methodOf = (s: string): PosMethod | null => { const w = norm(s); return METHOD_WORDS.find(([re]) => re.test(w))?.[1] ?? null; };

/** A date as the till wrote it (ISO, day/month/year, month/day/year, or an Excel day number) to YYYY-MM-DD, or null when it is not a real date. */
export function parsePosDate(raw: string, order: 'dmy' | 'mdy' | 'ymd' = 'dmy'): string | null {
  const s = latin(raw);
  let y: number, m: number, d: number;
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T].*)?$/.exec(s);
  if (iso) { y = +iso[1]!; m = +iso[2]!; d = +iso[3]!; }
  else if (/^\d{5}(\.\d+)?$/.test(s) && +s > 20000 && +s < 80000) {   // an Excel day number
    const t = new Date(Date.UTC(1899, 11, 30) + Math.floor(+s) * 86400000);
    y = t.getUTCFullYear(); m = t.getUTCMonth() + 1; d = t.getUTCDate();
  } else {
    const p = /^(\d{1,4})[/.\-](\d{1,2})[/.\-](\d{1,4})(?:[ T].*)?$/.exec(s);
    if (!p) return null;
    const [a, b, c] = [+p[1]!, +p[2]!, +p[3]!];
    if (order === 'ymd') { y = a; m = b; d = c; } else if (order === 'mdy') { m = a; d = b; y = c; } else { d = a; m = b; y = c; }
    if (y < 100) y += 2000;
  }
  const t = new Date(Date.UTC(y, m - 1, d));
  if (y < 2000 || y > 2100 || t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function readInput(i: PosImportInput) {
  const rows = Array.isArray(i.rows) ? i.rows : [];
  if (rows.length > MAX_ROWS) bad(`A file can have at most ${MAX_ROWS} rows.`, 'pos.err.tooMany');
  const m = i.mapping;
  const need = ['receipt', 'date', 'item', 'quantity'] as const;
  const missing = need.filter((k) => !m || !Number.isInteger(m[k]) || m[k]! < 0);
  if (missing.length) bad(`Choose the column for: ${missing.join(', ')}.`, 'pos.err.columns');
  const cols = Math.max(0, ...rows.map((r) => r.length));
  if (need.some((k) => m![k] >= cols) || (m!.method != null && m!.method >= cols) && cols > 0) bad('A chosen column is not in the file.', 'pos.err.columns');
  return { rows: i.hasHeader === false ? rows : rows.slice(1), m: m!, order: i.dateOrder ?? 'dmy' };
}

export async function previewPosImport(db: Db, companyId: string, i: PosImportInput) {
  await R.requireRestaurant(db, companyId);
  const { rows, m, order } = readInput(i);
  const recipes = await R.listRecipes(db, companyId);
  const byName = new Map<string, (typeof recipes)[number]>();
  for (const r of recipes.filter((x) => x.status === 'active')) { byName.set(norm(r.name), r); if (r.nameAr) byName.set(norm(r.nameAr), r); }
  const vatRate = (await db.query('SELECT vat_rate::text AS r FROM companies WHERE id = $1', [companyId])).rows[0].r as string;
  const accounts = new Set((await db.query('SELECT id FROM accounts WHERE company_id = $1', [companyId])).rows.map((r) => r.id as string));
  const toMilli = (q: string) => { const [w, f = ''] = q.split('.'); return BigInt(w!) * 1000n + BigInt(f.padEnd(3, '0').slice(0, 3)); };
  // Materials come out of the default warehouse, as a sale typed in by hand does.
  const stock = new Map<string, bigint>();
  for (const r of (await db.query(`SELECT s.item_id AS id, s.qty_on_hand::text AS q FROM item_stock s JOIN warehouses w ON w.id = s.warehouse_id AND w.is_default WHERE s.company_id = $1`, [companyId])).rows)
    stock.set(r.id as string, toMilli(r.q));

  // Group the rows into receipts, in the order they first appear.
  const groups = new Map<string, { cells: string[]; line: number }[]>();
  rows.forEach((cells, n) => {
    const ref = String(cells[m.receipt] ?? '').trim();
    if (!ref && cells.every((c) => !String(c ?? '').trim())) return;   // a blank row
    const key = ref || `(no number, row ${n + 1})`;
    (groups.get(key) ?? groups.set(key, []).get(key)!).push({ cells, line: n + (i.hasHeader === false ? 1 : 2) });
  });
  const existing = new Set((await db.query('SELECT receipt_ref FROM restaurant_sales WHERE company_id = $1 AND receipt_ref = ANY ($2::text[])', [companyId, [...groups.keys()]])).rows.map((r) => r.receipt_ref as string));

  const receipts: PosReceipt[] = [];
  for (const [receipt, list] of groups) {
    const problems: PosProblem[] = [];
    const add = (key: string, value?: string) => { if (!problems.some((p) => p.key === key && p.value === value)) problems.push({ key, value }); };
    if (receipt.startsWith('(no number')) add('pos.err.noNumber');
    if (receipt.length > 60) add('pos.err.numberLong');
    const dates = new Set(list.map((x) => parsePosDate(String(x.cells[m.date] ?? ''), order) ?? `bad:${x.cells[m.date] ?? ''}`));
    let date: string | null = null;
    if (dates.size > 1) add('pos.err.twoDates');
    else { const d = [...dates][0]!; if (d.startsWith('bad:')) add('pos.err.date', d.slice(4)); else date = d; }
    let method: PosMethod | null = null;
    const words = new Set(list.map((x) => (m.method == null ? '' : String(x.cells[m.method] ?? '').trim())));
    if (words.size > 1) add('pos.err.twoMethods');
    else {
      const w = [...words][0]!;
      method = w ? methodOf(w) : (i.defaultMethod ?? null);
      if (!method) add('pos.err.method', w || undefined);
    }
    const lines: PosReceipt['lines'] = [];
    const need = new Map<string, bigint>();
    let gross = 0n;
    for (const x of list) {
      const name = String(x.cells[m.item] ?? '').trim();
      const q = latin(String(x.cells[m.quantity] ?? ''));
      const r = byName.get(norm(name));
      const qty = /^\d{1,3}(\.0+)?$/.test(q) ? Number(q) : NaN;
      if (!r) add('pos.err.item', name || undefined);
      if (!(qty >= 1 && qty <= 999)) add('pos.err.qty', q || undefined);
      lines.push({ item: r?.name ?? name, recipeId: r?.id ?? null, quantity: Number.isFinite(qty) ? qty : 0 });
      if (r && qty >= 1 && qty <= 999) {
        { const pl = priceLine({ description: r.name, quantity: String(qty), unitPrice: r.salePrice, accountId: r.incomeAccountId, vatCode: r.vatCode }, vatRate); gross += pl.net + pl.vat; }
        for (const mat of r.lines) need.set(mat.itemId, (need.get(mat.itemId) ?? 0n) + toMilli(mat.quantity) * BigInt(qty));
      }
    }
    if (method) {
      const acct = method === 'cash' ? i.cashAccountId : i.cardAccountId;
      if (!acct || !accounts.has(acct)) add('pos.err.account');
    }
    const status: PosReceipt['status'] = existing.has(receipt) ? 'exists' : problems.length ? 'error' : 'new';
    if (status === 'new') {
      for (const [id, q] of need) if (q > (stock.get(id) ?? 0n)) { add('pos.err.stock'); break; }
      if (!problems.length) for (const [id, q] of need) stock.set(id, (stock.get(id) ?? 0n) - q);
    }
    receipts.push({ receipt, date, method, status: existing.has(receipt) ? 'exists' : problems.length ? 'error' : 'new', lines, problems: status === 'exists' ? [] : problems,
      gross: lines.length && !problems.some((p) => p.key === 'pos.err.item' || p.key === 'pos.err.qty') ? fromMinor(gross) : null });
  }
  const counts = { new: 0, exists: 0, error: 0 };
  for (const r of receipts) counts[r.status]++;
  return { receipts, counts };
}

/** Posts every new, valid receipt. A receipt that fails while posting is rolled back alone and reported; the others stay. */
export async function runPosImport(db: Db, companyId: string, i: PosImportInput) {
  const p = await previewPosImport(db, companyId, i);
  const failed: { receipt: string; message: string; key?: string }[] = [];
  const invoiceIds: string[] = [];
  let imported = 0;
  for (const r of p.receipts) {
    if (r.status === 'error') { failed.push({ receipt: r.receipt, message: r.problems.map((x) => x.key).join(', '), key: r.problems[0]?.key }); continue; }
    if (r.status !== 'new') continue;
    await db.query('SAVEPOINT pos_receipt');
    try {
      const sale = await R.sellFood(db, companyId, {
        date: r.date!, method: r.method!, accountId: r.method === 'cash' ? i.cashAccountId : i.cardAccountId, costCentreId: i.costCentreId || null, receiptRef: r.receipt, noOrder: true,   // a receipt from a till file is not an order at this till
        lines: r.lines.map((l) => ({ recipeId: l.recipeId!, quantity: l.quantity })) });
      await db.query('RELEASE SAVEPOINT pos_receipt');
      invoiceIds.push(sale.invoiceId); imported++;
    } catch (e) {
      await db.query('ROLLBACK TO SAVEPOINT pos_receipt');
      failed.push({ receipt: r.receipt, message: (e as Error).message, key: (e as { key?: string }).key });
    }
  }
  return { imported, skipped: p.counts.exists, failed, invoiceIds };
}
