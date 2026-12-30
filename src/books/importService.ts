// Bulk import: checks each row against the books (already there, repeated in the file, unknown account) and
// imports through the same services as typing it in, so every rule, the audit log and data separation apply.
// Customers, suppliers, items and accounts: new rows are added, rows already in the books are left as they are,
// rows with problems are left out. Opening balances: all or nothing, as one balanced journal entry.
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { fromMinor } from '../money.js';
import { postEntry } from '../ledger/ledger.js';
import { importStatement } from './bankService.js';
import { addHistoryDocument, addOpeningDocument, recordPayment, saveContact } from './documentsService.js';
import { saveItem } from './inventoryService.js';
import { saveAccount } from './setupService.js';
import { saveAsset } from './assetsService.js';
import { SYSTEM_ACCOUNTS } from './chartTemplate.js';
import { ACCOUNT_TYPE_WORDS, IMPORT_KINDS, amount, assetAccountFor, historyType, isYes, mapRows, nearest, paymentDirection, rowProblems, runRowLimit, suggestFixes, type ImportKind } from './importRules.js';

const bad = (message: string, key?: string, details?: string[]): never => { throw new HttpError(400, message, key, details); };
export const MAX_ROWS = 5000;
/** A request must finish well inside the time the host's front door waits (a request that runs for minutes ends in a 502 page, and the person cannot tell whether it was saved). If a run is still adding rows after this long, it stops and nothing from it is kept. */
export const RUN_BUDGET_MS = 25_000;
let runBudgetMs = RUN_BUDGET_MS;
export const setRunBudget = (ms: number) => { runBudgetMs = ms; };
const overBudget = (since: number) => Date.now() - since > runBudgetMs;
const tooSlow = (): never => bad('This took too long, so nothing from this part was saved. Import the file again: rows already added are skipped, and a big file goes in smaller parts.', 'err.importTooSlow');
export interface Options { date?: string; balanceToEquity?: boolean; dateOrder?: unknown; fileName?: string; costCentreId?: unknown }
/** `fixes` is the change the software suggests for a row with a problem: field -> corrected value. The person applies it; nothing changes by itself. */
export interface PreviewRow { line: number; values: Record<string, string>; status: 'new' | 'exists' | 'error'; problems: string[]; fixes?: Record<string, string> }

// ------------------------------------------------------------------ cost centres
/** A company's cost centres by name (English and Arabic, lower case) and by id, and the Head office to fall back on. */
interface Ccs { byName: Map<string, string>; ids: Set<string>; head: string | null }
async function costCentres(db: Db, companyId: string): Promise<Ccs> {
  const rows = (await db.query(
    `SELECT id, lower(name) AS n, lower(name_ar) AS na FROM cost_centres WHERE company_id = $1
     ORDER BY (lower(name) = 'head office') DESC, (kind = 'branch' AND parent_id IS NULL) DESC, name, id`, [companyId])).rows;
  const byName = new Map<string, string>();
  for (const r of rows) { if (!byName.has(r.n)) byName.set(r.n, r.id); if (r.na && !byName.has(r.na)) byName.set(r.na, r.id); }
  return { byName, ids: new Set(rows.map((r) => r.id as string)), head: rows[0]?.id ?? null };
}
/** The cost centre chosen for the whole run, if any: it must be this company's own. */
function runCostCentre(ccs: Ccs, o: Options): string | null {
  const id = typeof o.costCentreId === 'string' ? o.costCentreId.trim() : '';
  if (!id) return null;
  if (!ccs.ids.has(id)) bad('Choose one of this company\'s cost centres.', 'err.importCostCentre');
  return id;
}
/** One row's cost centre: the one it names, else the one chosen for the run, else Head office. */
function rowCostCentre(ccs: Ccs, runCc: string | null, name: string | undefined): string | null {
  const n = (name ?? '').trim().toLowerCase();
  return (n ? ccs.byName.get(n) : undefined) ?? runCc ?? ccs.head;
}

export function kindOf(v: unknown): ImportKind {
  return IMPORT_KINDS.find((k) => k === v) ?? bad('Choose what to import.', 'err.format');
}

export async function preview(db: Db, companyId: string, kind: ImportKind, rows: unknown, o: Options = {}) {
  if (!Array.isArray(rows) || !rows.every((r) => Array.isArray(r))) bad('The file could not be read.', 'err.importFile');
  const cells = (rows as unknown[][]).map((r) => r.map((c) => (c == null ? '' : String(c))));
  if (cells.length > MAX_ROWS + 20) bad(`Import up to ${MAX_ROWS} rows at a time.`, 'err.importTooMany');
  const co = (await db.query('SELECT country, currency FROM companies WHERE id = $1', [companyId])).rows[0] ?? bad('Not found.', 'err.notFound');
  const m = mapRows(kind, cells, o.dateOrder === 'mdy' ? 'mdy' : 'dmy');
  const out: PreviewRow[] = [];
  const seen = new Set<string>();
  const existing = await existingKeys(db, companyId, kind);
  const assetAccounts = kind === 'assets' ? new Map((await db.query(`SELECT code, type FROM accounts WHERE company_id = $1`, [companyId])).rows.map((r) => [r.code as string, r.type as string])) : new Map<string, string>();
  const accounts = kind === 'opening' ? new Map((await db.query(
    `SELECT code, id, name, cost_centre_required AS ccr FROM accounts WHERE company_id = $1`, [companyId])).rows.map((r) => [r.code as string, r])) : new Map();
  const contacts = isOpenDocs(kind) ? await contactsByName(db, companyId, kind) : new Map<string, string>();
  // An already-open document brought in as a balance carries no sales and no VAT, so it must come from before go-live. From go-live on it is a new sale or purchase and is entered in Sales or Purchases.
  const openGoLive: string | null = isOpenDocs(kind) ? ((await db.query(`SELECT go_live_date::text AS d FROM go_live WHERE company_id = $1`, [companyId])).rows[0]?.d ?? null) : null;
  const hist = isHistory(kind) ? await historyContext(db, companyId, kind) : null;
  const ccs = await costCentres(db, companyId);
  const runCc = runCostCentre(ccs, o);
  const groups = new Map<string, { dr: bigint; cr: bigint; n: number }>();
  if (kind === 'history-journals') for (const r of m.records) {
    const g = groups.get((r.values.number ?? '').trim().toLowerCase()) ?? { dr: 0n, cr: 0n, n: 0 };
    g.dr += amount(r.values.debit ?? '') ?? 0n; g.cr += amount(r.values.credit ?? '') ?? 0n; g.n += 1;
    groups.set((r.values.number ?? '').trim().toLowerCase(), g);
  }
  for (const r of m.records) {
    const problems = rowProblems(kind, r.values, co.country);
    const key = keyOf(kind, r.values);
    if (key && seen.has(key)) problems.push('imp.p.repeated');
    if (key) seen.add(key);
    if (r.values.costCentre?.trim() && !ccs.byName.has(r.values.costCentre.trim().toLowerCase())) problems.push('imp.p.costCentreUnknown');
    if (kind === 'opening' && r.values.code) {
      const a = accounts.get(r.values.code);
      if (!a) problems.push('imp.p.noAccount');
      // An account that needs a cost centre takes the row's, the run's, or Head office: only a company with no cost centre at all cannot.
      else if (a.ccr && !rowCostCentre(ccs, runCc, r.values.costCentre)) problems.push('imp.p.costCentre');
    }
    if (kind === 'assets' && r.values.accountCode && /^[1-9]\d{3}$/.test(r.values.accountCode)) {
      const t = assetAccounts.get(r.values.accountCode);
      if (!t) problems.push('imp.p.noAccount');
      else if (t !== 'asset') problems.push('imp.p.notAssetAccount');
    }
    // The customer or supplier must already be in the books: import them first, so nothing is created by guesswork.
    if (isOpenDocs(kind) && r.values.contact && !contacts.has(r.values.contact.trim().toLowerCase())) problems.push('imp.p.noContact');
    if (openGoLive && /^\d{4}-\d{2}-\d{2}$/.test((r.values.issueDate ?? '').trim()) && (r.values.issueDate ?? '').trim() >= openGoLive) problems.push('imp.p.openAfterGoLive');
    if (hist) problems.push(...historyProblems(hist, kind, r.values));
    if (kind === 'history-journals') {
      const g = groups.get((r.values.number ?? '').trim().toLowerCase());
      if (g && g.n < 2) problems.push('imp.p.groupOneLine');
      else if (g && g.dr !== g.cr) problems.push('imp.p.groupUnbalanced');
    }
    const exists = kind !== 'opening' && !problems.length && (existing.has(kind === 'history-journals' ? `jrn:${(r.values.number ?? '').trim().toLowerCase()}` : key) || (r.values.vatNumber && existing.has(`vat:${r.values.vatNumber.replace(/\s/g, '')}`)));
    const fixes = problems.length ? suggestFixes(kind, r.values, co.country) : {};
    out.push({ line: r.line, values: r.values, status: problems.length ? 'error' : exists ? 'exists' : 'new', problems, ...(Object.keys(fixes).length ? { fixes } : {}) });
  }
  await suggestFromBooks(db, companyId, kind, out);
  const counts = { new: out.filter((x) => x.status === 'new').length, exists: out.filter((x) => x.status === 'exists').length, error: out.filter((x) => x.status === 'error').length };
  let opening = null as null | { debit: string; credit: string; difference: string; date: string | null; problems: string[]; warnings: string[] };
  if (kind === 'opening') {
    let dr = 0n, cr = 0n;
    for (const x of out) { dr += amount(x.values.debit ?? '') ?? 0n; cr += amount(x.values.credit ?? '') ?? 0n; }
    const problems: string[] = [], warnings: string[] = [];
    const date = o.date && /^\d{4}-\d{2}-\d{2}$/.test(o.date) ? o.date : null;
    if (!date) problems.push('imp.p.date');
    else if ((await db.query(`SELECT 1 FROM periods WHERE company_id = $1 AND $2::date BETWEEN start_date AND end_date AND locked_at IS NOT NULL`, [companyId, date])).rows[0]) problems.push('imp.p.locked');
    if (dr !== cr && !o.balanceToEquity) problems.push('imp.p.unbalanced');
    if (dr === 0n && cr === 0n) problems.push('imp.p.nothing');
    if (out.some((x) => ([SYSTEM_ACCOUNTS.receivables, SYSTEM_ACCOUNTS.payables] as string[]).includes(x.values.code ?? ''))) warnings.push('imp.w.control');
    if ((await db.query(`SELECT 1 FROM journal_entries WHERE company_id = $1 AND memo = 'Opening balances (imported)'`, [companyId])).rows[0]) warnings.push('imp.w.again');
    opening = { debit: fromMinor(dr), credit: fromMinor(cr), difference: fromMinor(dr - cr), date, problems, warnings };
  }
  return { kind, columns: m.columns, missing: m.missing, rows: out, counts, opening, dates: m.dates ?? null };
}

/** Suggestions that need the books: a customer, supplier or cost centre typed a little differently from the one already in the books. The closest name is
 *  offered only when it is clearly the closest, so a row is never pointed at the wrong person. */
async function suggestFromBooks(db: Db, companyId: string, kind: ImportKind, rows: PreviewRow[]) {
  const want = (p: string) => rows.filter((r) => r.problems.includes(p));
  const noContact = want('imp.p.noContact'), noCc = want('imp.p.costCentreUnknown');
  if (noContact.length) {
    const sales = kind === 'open-invoices' || kind === 'history-invoices' || (kind === 'history-payments' && noContact.every((r) => paymentDirection(r.values.type ?? '') === 'received'));
    const purchases = kind === 'open-bills' || kind === 'history-bills' || (kind === 'history-payments' && !sales);
    if (sales || purchases) {
      const names = (await db.query(`SELECT name FROM contacts WHERE company_id = $1 AND status = 'active' AND ${sales ? 'is_customer' : 'is_supplier'}`, [companyId])).rows.map((x) => String(x.name));
      for (const r of noContact) { const n = nearest(r.values.contact ?? '', names); if (n && n !== r.values.contact) r.fixes = { ...(r.fixes ?? {}), contact: n }; }
    }
  }
  // A bank code that is not one of the company's bank accounts: when the company has exactly one active bank account, that is the one the rows mean.
  const noBank = rows.filter((r) => (kind === 'history-bank' && r.problems.includes('imp.p.noBankAccount'))
    || (kind === 'history-payments' && (r.problems.includes('imp.p.noAccount') || r.problems.includes('imp.p.wrongAccountType'))));
  if (noBank.length) {
    const codes = (await db.query(`SELECT a.code FROM bank_accounts b JOIN accounts a ON a.id = b.account_id WHERE b.company_id = $1 AND b.status = 'active'`, [companyId])).rows.map((x) => String(x.code));
    if (codes.length === 1) for (const r of noBank) if (r.values.bankCode !== codes[0]) r.fixes = { ...(r.fixes ?? {}), bankCode: codes[0]! };
  }
  // An asset whose account is not in the chart, or is not an asset account: the account its name points at (a vehicle in Vehicles, a laptop in Computers...),
  // only when the company has that account. A name that points nowhere gets no suggestion.
  const noAsset = kind === 'assets' ? rows.filter((r) => r.problems.includes('imp.p.noAccount') || r.problems.includes('imp.p.notAssetAccount')) : [];
  if (noAsset.length) {
    const have = new Set((await db.query(`SELECT code FROM accounts WHERE company_id = $1 AND type = 'asset' AND code IN ('1500','1510','1520','1530')`, [companyId])).rows.map((x) => String(x.code)));
    for (const r of noAsset) {
      const code = assetAccountFor(`${r.values.name ?? ''} ${r.values.nameAr ?? ''}`);
      if (code && have.has(code) && r.values.accountCode !== code) r.fixes = { ...(r.fixes ?? {}), accountCode: code };
    }
  }
  if (noCc.length) {
    const names = (await db.query(`SELECT name FROM cost_centres WHERE company_id = $1`, [companyId])).rows.map((x) => String(x.name));
    for (const r of noCc) { const n = nearest(r.values.costCentre ?? '', names); if (n && n !== r.values.costCentre) r.fixes = { ...(r.fixes ?? {}), costCentre: n }; }
  }
}

function keyOf(kind: ImportKind, v: Record<string, string>): string {
  if (kind === 'history-invoices' || kind === 'history-bills' || kind === 'history-expenses') return `hist:${historyType(kind, v.docType ?? '')}:${(v.number ?? '').trim().toLowerCase()}`;
  if (kind === 'history-journals' || kind === 'history-bank') return '';
  if (kind === 'history-payments') return `pay:${paymentDirection(v.type ?? '')}:${(v.number ?? '').trim().toLowerCase()}`;
  if (kind === 'customers' || kind === 'suppliers') return `name:${(v.name ?? '').trim().toLowerCase()}`;
  if (kind === 'items') return `sku:${(v.sku ?? '').trim().toLowerCase()}`;
  // An open document is known by its number: the same number twice is the same document.
  if (kind === 'open-invoices' || kind === 'open-bills') return `number:${(v.number ?? '').trim().toLowerCase()}`;
  // An asset is known by its name and purchase date: the same two twice is the same asset.
  if (kind === 'assets') return `asset:${(v.name ?? '').trim().toLowerCase()}|${(v.purchaseDate ?? '').trim()}`;
  return `code:${(v.code ?? '').trim()}`;
}
const isHistory = (k: ImportKind): k is 'history-invoices' | 'history-bills' | 'history-expenses' | 'history-payments' | 'history-journals' | 'history-bank' => k.startsWith('history-');
const isOpenDocs = (k: ImportKind): k is 'open-invoices' | 'open-bills' => k === 'open-invoices' || k === 'open-bills';
async function existingKeys(db: Db, companyId: string, kind: ImportKind): Promise<Set<string>> {
  if (kind === 'customers' || kind === 'suppliers') {
    const rows = (await db.query(`SELECT lower(name) AS n, vat_number AS v FROM contacts WHERE company_id = $1 AND ${kind === 'customers' ? 'is_customer' : 'is_supplier'}`, [companyId])).rows;
    return new Set(rows.flatMap((r) => [`name:${r.n}`, ...(r.v ? [`vat:${r.v}`] : [])]));
  }
  if (kind === 'items') return new Set((await db.query('SELECT lower(sku) AS s FROM items WHERE company_id = $1', [companyId])).rows.map((r) => `sku:${r.s}`));
  if (kind === 'assets') return new Set((await db.query('SELECT lower(name) AS n, purchase_date::text AS d FROM fixed_assets WHERE company_id = $1', [companyId])).rows.map((r) => `asset:${r.n}|${r.d}`));
  if (kind === 'history-journals') {
    return new Set((await db.query(`SELECT lower(split_part(memo, ' · ', 1)) AS n FROM journal_entries WHERE company_id = $1 AND source_type = 'manual' AND memo IS NOT NULL`, [companyId])).rows.map((r) => `jrn:${r.n}`));
  }
  if (kind === 'history-bank') return new Set<string>();
  if (isHistory(kind)) {
    if (kind === 'history-payments') {
      return new Set((await db.query(`SELECT direction, lower(reference) AS r FROM payments WHERE company_id = $1 AND reference LIKE 'Imported · %'`, [companyId])).rows
        .map((r) => `pay:${r.direction}:${String(r.r).slice('imported · '.length)}`));
    }
    return new Set((await db.query(`SELECT type, lower(number) AS n FROM documents WHERE company_id = $1 AND number IS NOT NULL AND type = ANY($2)`,
      [companyId, kind === 'history-invoices' ? ['invoice', 'credit_note'] : kind === 'history-bills' ? ['bill', 'supplier_credit'] : ['expense']])).rows.map((r) => `hist:${r.type}:${r.n}`));
  }
  if (kind === 'accounts') return new Set((await db.query('SELECT code FROM accounts WHERE company_id = $1', [companyId])).rows.map((r) => `code:${r.code}`));
  if (isOpenDocs(kind)) {
    // A document number already in the books is left alone, never brought in twice.
    const rows = (await db.query('SELECT lower(number) AS n FROM documents WHERE company_id = $1 AND type = $2 AND number IS NOT NULL',
      [companyId, kind === 'open-invoices' ? 'invoice' : 'bill'])).rows;
    return new Set(rows.map((r) => `number:${r.n}`));
  }
  return new Set();
}

/** The customers (or suppliers) a list of open documents names, by lower-case name. */
async function contactsByName(db: Db, companyId: string, kind: 'open-invoices' | 'open-bills'): Promise<Map<string, string>> {
  const { rows } = await db.query(
    `SELECT id, lower(name) AS n FROM contacts WHERE company_id = $1 AND status = 'active' AND ${kind === 'open-invoices' ? 'is_customer' : 'is_supplier'}`,
    [companyId]);
  return new Map(rows.map((r) => [r.n as string, r.id as string]));
}


// ------------------------------------------------------------------ past documents and payments (0120)
interface HistoryContext {
  open: boolean; goLiveDate: string | null;
  accounts: Map<string, { id: string; type: string; ccr: boolean }>;
  customers: Map<string, string>; suppliers: Map<string, string>;
  /** Issued invoices and bills by lower-case number: who they belong to and what is still due. */
  docs: Map<string, { id: string; type: string; contactId: string; due: bigint }>;
  inFile: Set<string>;
  banks: Map<string, string>;
}
async function historyContext(db: Db, companyId: string, kind: ImportKind): Promise<HistoryContext> {
  const g = (await db.query(`SELECT status, go_live_date::text AS d FROM go_live WHERE company_id = $1`, [companyId])).rows[0];
  const accounts = new Map((await db.query('SELECT code, id, type, cost_centre_required AS ccr FROM accounts WHERE company_id = $1', [companyId])).rows.map((r) => [r.code as string, { id: r.id as string, type: r.type as string, ccr: !!r.ccr }]));
  const people = async (col: string) => new Map((await db.query(`SELECT id, lower(name) AS n FROM contacts WHERE company_id = $1 AND status = 'active' AND ${col}`, [companyId])).rows.map((r) => [r.n as string, r.id as string]));
  const docs = new Map<string, { id: string; type: string; contactId: string; due: bigint }>();
  if (kind === 'history-payments') {
    for (const r of (await db.query(
      `SELECT id, type, lower(number) AS n, contact_id, document_amount_due(id)::numeric(18,2)::text AS due FROM documents
       WHERE company_id = $1 AND status = 'issued' AND type IN ('invoice', 'bill')`, [companyId])).rows) {
      docs.set(`${r.type}:${r.n}`, { id: r.id, type: r.type, contactId: r.contact_id, due: amount(r.due) ?? 0n });
    }
  } else if (kind === 'history-invoices' || kind === 'history-bills') {
    for (const r of (await db.query(`SELECT id, type, lower(number) AS n, contact_id FROM documents WHERE company_id = $1 AND status = 'issued' AND type IN ('invoice', 'bill')`, [companyId])).rows) {
      docs.set(`${r.type}:${r.n}`, { id: r.id, type: r.type, contactId: r.contact_id, due: 0n });
    }
  }
  return { open: g?.status === 'migrating', goLiveDate: g?.d ?? null, accounts, customers: await people('is_customer'), suppliers: await people('is_supplier'), docs, inFile: new Set(),
    banks: new Map((await db.query(`SELECT a.code, b.id FROM bank_accounts b JOIN accounts a ON a.id = b.account_id WHERE b.company_id = $1 AND b.status = 'active'`, [companyId])).rows.map((r) => [r.code as string, r.id as string])) };
}

/** Checks against the books for one history row. Rows are read in file order, so what an earlier row brings in counts for a later one. */
function historyProblems(h: HistoryContext, kind: ImportKind, v: Record<string, string>): string[] {
  const out: string[] = [];
  if (!h.open) out.push('imp.p.notMigrating');
  const dateOf = (kind === 'history-payments' || kind === 'history-journals' || kind === 'history-bank' ? v.date : v.issueDate)?.trim() ?? '';
  if (h.goLiveDate && /^\d{4}-\d{2}-\d{2}$/.test(dateOf) && dateOf >= h.goLiveDate) out.push('imp.p.afterGoLive');
  const acct = (code: string | undefined, ok: (t: string) => boolean) => {
    if (!code || !/^[1-9]\d{3}$/.test(code)) return;
    const a = h.accounts.get(code);
    if (!a) out.push('imp.p.noAccount'); else if (!ok(a.type)) out.push('imp.p.wrongAccountType');
  };
  if (kind === 'history-invoices') acct(v.accountCode, (t) => t === 'income');
  if (kind === 'history-bills') acct(v.accountCode, (t) => t === 'expense' || t === 'asset');
  if (kind === 'history-expenses') { acct(v.accountCode, (t) => t === 'expense' || t === 'asset'); acct(v.paidFromCode, (t) => t === 'asset'); }
  if (kind === 'history-payments') acct(v.bankCode, (t) => t === 'asset');
  if (kind === 'history-journals') {
    acct(v.code, () => true);
    // Receivables and payables belong to the invoices, bills and payments, so a journal cannot move them.
    if (v.code === SYSTEM_ACCOUNTS.receivables || v.code === SYSTEM_ACCOUNTS.payables) out.push('imp.p.controlAccount');
  }
  if (kind === 'history-bank' && /^[1-9]\d{3}$/.test(v.bankCode ?? '') && !h.banks.has(v.bankCode!)) out.push('imp.p.noBankAccount');
  if (kind === 'history-invoices' || kind === 'history-bills') {
    const sales = kind === 'history-invoices';
    const contactId = (sales ? h.customers : h.suppliers).get((v.contact ?? '').trim().toLowerCase());
    if (v.contact && !contactId) out.push('imp.p.noContact');
    const t = historyType(kind, v.docType ?? '');
    const num = (v.number ?? '').trim().toLowerCase();
    if (t === 'credit_note' || t === 'supplier_credit') {
      const o = h.docs.get(`${sales ? 'invoice' : 'bill'}:${(v.originalNumber ?? '').trim().toLowerCase()}`);
      if ((v.originalNumber ?? '').trim() && (!o || (contactId && o.contactId !== contactId))) out.push('imp.p.noOriginal');
    } else if (num) h.docs.set(`${sales ? 'invoice' : 'bill'}:${num}`, { id: '', type: sales ? 'invoice' : 'bill', contactId: contactId ?? '', due: 0n });
    // Already paid in the old books: a date and the bank or cash account it went through, together, and never on a credit note.
    const paidDate = (v.paidDate ?? '').trim(), paidFrom = (v.paidFromCode ?? '').trim();
    if (paidDate || paidFrom) {
      if (t === 'credit_note' || t === 'supplier_credit') out.push('imp.p.paidCredit');
      else if (!/^\d{4}-\d{2}-\d{2}$/.test(paidDate) || paidDate < (v.issueDate ?? '').trim()) out.push('imp.p.paidDate');
      else if (h.goLiveDate && paidDate >= h.goLiveDate) out.push('imp.p.afterGoLive');
      if (paidDate && !paidFrom) out.push('imp.p.paidAccount');
      else if (paidFrom) acct(paidFrom, (x) => x === 'asset');
    }
  }
  if (kind === 'history-payments') {
    const received = paymentDirection(v.type ?? '') === 'received';
    const contactId = (received ? h.customers : h.suppliers).get((v.contact ?? '').trim().toLowerCase());
    if (v.contact && !contactId) out.push('imp.p.noContact');
    const dn = (v.documentNumber ?? '').trim().toLowerCase();
    if (dn) {
      const d = h.docs.get(`${received ? 'invoice' : 'bill'}:${dn}`);
      const a = amount(v.amount ?? '');
      if (!d || (contactId && d.contactId !== contactId)) out.push('imp.p.noDocument');
      else if (a !== null && a > d.due) out.push('imp.p.overSettles');
      else if (a !== null) d.due -= a;
    }
  }
  return out;
}

const METHODS: Record<string, string> = { banktransfer: 'bank_transfer', cash: 'cash', cheque: 'cheque', check: 'cheque', card: 'card', other: 'other' };

/** What an import run created, kept so a run that can be taken back is taken back exactly (customers, suppliers and items only). */
interface Created { table: 'contacts' | 'items' | null; ids: string[] }

/** Runs the import, then writes it into the import history (what, which file, how many, who) so it can be looked at and, where it is clean, undone. */
export async function run(db: Db, companyId: string, kind: ImportKind, rows: unknown, o: Options = {}) {
  const created: Created = { table: null, ids: [] };
  const out = await runRows(db, companyId, kind, rows, o, created);
  const runId = (await db.query('SELECT record_import_run($1, $2, $3, $4, $5, $6, $7, $8::uuid[]) AS id',
    [companyId, kind, typeof o.fileName === 'string' ? o.fileName : null, out.imported, out.skipped, out.entryId, created.table, created.ids])).rows[0].id as string;
  return { ...out, runId };
}

async function runRows(db: Db, companyId: string, kind: ImportKind, rows: unknown, o: Options, created: Created) {
  const started = Date.now();
  const part = runRowLimit(kind);
  // A page from before this change sends the whole file in one request: say so plainly instead of running for minutes.
  if (part !== null && Array.isArray(rows) && rows.length > part + 20) bad(`Send up to ${part} rows at a time. Reload the page and import again: it sends a big file in parts for you.`, 'err.importRunTooMany', [String(part)]);
  // One import of a kind at a time per company: the same file sent twice at once (a double click, two tabs) must not add everything twice.
  // The lock lasts to the end of this request's transaction, so the second one waits, then sees what the first added and adds nothing.
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`import:${companyId}:${kind}`]);
  const p = await preview(db, companyId, kind, rows, o);
  if (p.missing.length) bad('Some required columns are missing.', 'err.importColumns', p.missing);
  const ccs = await costCentres(db, companyId);
  const runCc = runCostCentre(ccs, o);
  if (kind === 'opening') {
    if (p.counts.error) bad('Fix the rows with problems first; opening balances are imported all together.', 'err.importRows');
    if (p.opening!.problems.length) bad('The opening balances cannot be posted yet.', 'err.importOpening', p.opening!.problems);
    const acct = new Map((await db.query('SELECT code, id, cost_centre_required AS ccr FROM accounts WHERE company_id = $1', [companyId])).rows.map((r) => [r.code as string, { id: r.id as string, ccr: !!r.ccr }]));
    // An account that needs a cost centre carries the row's, the run's, or Head office; the others stay untagged.
    const lines: { accountId: string; debit?: string; credit?: string; costCentreId?: string }[] = p.rows
      .map((r) => ({ a: acct.get(r.values.code!)!, debit: fromMinor(amount(r.values.debit ?? '') ?? 0n), credit: fromMinor(amount(r.values.credit ?? '') ?? 0n), cc: r.values.costCentre }))
      .filter((l) => l.debit !== '0.00' || l.credit !== '0.00')
      .map((l) => {
        const costCentreId = l.a.ccr ? rowCostCentre(ccs, runCc, l.cc) ?? undefined : undefined;
        return l.debit !== '0.00' ? { accountId: l.a.id, debit: l.debit, costCentreId } : { accountId: l.a.id, credit: l.credit, costCentreId };
      });
    const diff = amount(p.opening!.difference)!;
    if (diff !== 0n) {
      const eq = acct.get(SYSTEM_ACCOUNTS.openingEquity)?.id ?? bad('This client has no owner\'s equity account (3000) for the difference.', 'err.chart');
      lines.push(diff > 0n ? { accountId: eq, credit: fromMinor(diff) } : { accountId: eq, debit: fromMinor(-diff) });
    }
    const entryId = await postEntry(db, { companyId, entryDate: p.opening!.date!, memo: 'Opening balances (imported)', lines });
    return { imported: lines.length, skipped: 0, entryId };
  }
  if (kind === 'reference-tb') {
    if (p.counts.error) bad('Fix the rows with problems first; the reference trial balance is imported all together.', 'err.importRows');
    if (!p.rows.length) bad('There is nothing new to import.', 'err.importNothing');
    const rows = p.rows.map((r) => ({ code: r.values.code, debit: fromMinor(amount(r.values.debit ?? '') ?? 0n), credit: fromMinor(amount(r.values.credit ?? '') ?? 0n) }));
    try { await db.query('SELECT go_live_set_reference($1, $2)', [companyId, JSON.stringify(rows)]); }
    catch (e) { throw new HttpError(400, e instanceof Error ? e.message.replace(/^error: /i, '') : 'The migration is not open for changes.', 'err.goLiveClosed'); }
    return { imported: rows.length, skipped: 0, entryId: null };
  }
  if (kind === 'history-journals') {
    if (p.counts.error) bad('Fix the rows with problems first; journals are imported whole, never in part.', 'err.importRows');
    const h = await historyContext(db, companyId, kind);
    const byNumber = new Map<string, PreviewRow[]>();
    for (const r of p.rows.filter((x) => x.status === 'new')) byNumber.set(r.values.number!.trim(), [...(byNumber.get(r.values.number!.trim()) ?? []), r]);
    if (!byNumber.size) bad('There is nothing new to import.', 'err.importNothing');
    for (const [number, rs] of byNumber) {
      if (overBudget(started)) tooSlow();
      const date = rs[0]!.values.date!.trim();
      if (rs.some((x) => x.values.date!.trim() !== date)) bad(`Journal ${number} has more than one date.`, 'err.historyJournalDate');
      await postEntry(db, { companyId, entryDate: date, memo: `${number} · ${rs.find((x) => x.values.description)?.values.description ?? 'Imported from previous system'}`, sourceType: 'manual',
        // Income and expense lines (and any account that needs one) carry a cost centre: the row's, the run's, or Head office.
        lines: rs.map((x) => {
          const a = h.accounts.get(x.values.code!)!;
          const costCentreId = a.ccr || a.type === 'income' || a.type === 'expense' ? rowCostCentre(ccs, runCc, x.values.costCentre) ?? undefined : undefined;
          return { accountId: a.id, costCentreId, debit: fromMinor(amount(x.values.debit ?? '') ?? 0n), credit: fromMinor(amount(x.values.credit ?? '') ?? 0n) };
        }).map((l) => (l.debit !== '0.00' ? { accountId: l.accountId, costCentreId: l.costCentreId, debit: l.debit } : { accountId: l.accountId, costCentreId: l.costCentreId, credit: l.credit })) });
    }
    return { imported: byNumber.size, skipped: p.counts.exists, entryId: null };
  }
  if (kind === 'history-bank') {
    if (p.counts.error) bad('Fix the rows with problems first; a statement is imported whole.', 'err.importRows');
    const h = await historyContext(db, companyId, kind);
    const byBank = new Map<string, PreviewRow[]>();
    for (const r of p.rows) byBank.set(r.values.bankCode!, [...(byBank.get(r.values.bankCode!) ?? []), r]);
    let imported = 0, skipped = 0;
    for (const [code, rs] of byBank) {
      const res = await importStatement(db, h.banks.get(code)!, { fileName: 'History import', lines: rs.map((x) => ({ date: x.values.date!.trim(), description: x.values.description!, reference: x.values.reference || null,
        amount: fromMinor(amount(x.values.amount!)!), balance: x.values.balance ? fromMinor(amount(x.values.balance)!) : null })) });
      // The old books already reconciled these, so they start as ignored instead of filling the to-do list.
      await db.query(`UPDATE bank_statement_lines SET status = 'ignored' WHERE import_id = $1 AND status = 'open'`, [res.importId]);
      imported += res.imported; skipped += res.skipped;
    }
    if (!imported) bad('There is nothing new to import.', 'err.importNothing');
    return { imported, skipped, entryId: null };
  }
  const todo = p.rows.filter((r) => r.status === 'new');
  const hist = isHistory(kind) ? await historyContext(db, companyId, kind) : null;
  if (!todo.length) bad('There is nothing new to import.', 'err.importNothing');
  const contacts = isOpenDocs(kind) ? await contactsByName(db, companyId, kind) : new Map<string, string>();
  for (const r of todo) {
    if (overBudget(started)) tooSlow();
    const v = r.values;
    if (kind === 'customers' || kind === 'suppliers') {
      created.table = 'contacts';
      created.ids.push(await saveContact(db, companyId, { isCustomer: kind === 'customers', isSupplier: kind === 'suppliers', name: v.name, nameAr: v.nameAr, vatNumber: v.vatNumber, crNumber: v.crNumber,
        email: v.email, phone: v.phone, address: v.address, city: v.city, country: v.country?.toUpperCase() || undefined, paymentTermsDays: v.paymentTermsDays || null,
        buildingNumber: v.buildingNumber, district: v.district, postalCode: v.postalCode }));
    } else if (isOpenDocs(kind)) {
      // Each row is one already-open document from the previous system, kept with its own number and dates.
      await addOpeningDocument(db, companyId, { type: kind === 'open-invoices' ? 'invoice' : 'bill',
        contactId: contacts.get(v.contact!.trim().toLowerCase())!, number: v.number!.trim(),
        issueDate: v.issueDate!.trim(), dueDate: v.dueDate?.trim() || undefined, amount: fromMinor(amount(v.amount!)!) });
    } else if (kind === 'history-invoices' || kind === 'history-bills' || kind === 'history-expenses') {
      const t = historyType(kind, v.docType ?? '')!;
      const a = hist!.accounts;
      const contactId = kind === 'history-expenses' ? undefined : (kind === 'history-invoices' ? hist!.customers : hist!.suppliers).get(v.contact!.trim().toLowerCase())!;
      const docId = await addHistoryDocument(db, companyId, { type: t, contactId, payee: v.payee, number: v.number!.trim(), issueDate: v.issueDate!.trim(),
        dueDate: v.dueDate?.trim() || undefined, net: fromMinor(amount(v.net!)!), vat: fromMinor(amount(v.vat ?? '') ?? 0n), accountId: a.get(v.accountCode!)!.id,
        paidFromAccountId: kind === 'history-expenses' ? a.get(v.paidFromCode!)!.id : undefined, originalNumber: v.originalNumber?.trim(),
        costCentreId: rowCostCentre(ccs, runCc, v.costCentre) });
      // Already settled in the old books: record the payment now, in full, on the date and through the account the row names.
      if (kind !== 'history-expenses' && v.paidDate?.trim() && (t === 'invoice' || t === 'bill')) {
        const gross = fromMinor(amount(v.net!)! + (amount(v.vat ?? '') ?? 0n));
        await recordPayment(db, companyId, { direction: t === 'invoice' ? 'received' : 'made', contactId: contactId!, date: v.paidDate.trim(), amount: gross,
          accountId: a.get(v.paidFromCode!)!.id, method: 'bank_transfer', reference: `Imported · paid · ${v.number!.trim()}`, allocations: [{ documentId: docId, amount: gross }] });
      }
    } else if (kind === 'history-payments') {
      const received = paymentDirection(v.type!) === 'received';
      const contactId = (received ? hist!.customers : hist!.suppliers).get(v.contact!.trim().toLowerCase())!;
      const doc = v.documentNumber?.trim()
        ? (await db.query(`SELECT id FROM documents WHERE company_id = $1 AND type = $2 AND lower(number) = lower($3) AND status = 'issued' AND contact_id = $4`,
            [companyId, received ? 'invoice' : 'bill', v.documentNumber.trim(), contactId])).rows[0]?.id ?? bad('That invoice or bill is not in the books.', 'err.historyOriginal')
        : null;
      const amt = fromMinor(amount(v.amount!)!);
      await recordPayment(db, companyId, { direction: received ? 'received' : 'made', contactId, date: v.date!.trim(), amount: amt, accountId: hist!.accounts.get(v.bankCode!)!.id,
        method: METHODS[(v.method ?? 'bank_transfer').toLowerCase().replace(/[\s_-]/g, '')] ?? 'bank_transfer', reference: `Imported · ${v.number!.trim()}`,
        allocations: doc ? [{ documentId: doc, amount: amt }] : [] });
    } else if (kind === 'assets') {
      // The old purchase date and ONE accumulated figure: depreciation after go-live carries on from where it stands (depreciation_due in 0012).
      const acct = (await db.query('SELECT id FROM accounts WHERE company_id = $1 AND code = $2', [companyId, v.accountCode])).rows[0] ?? bad('That account is not in the chart.', 'err.chart');
      await saveAsset(db, companyId, { name: v.name, nameAr: v.nameAr, assetAccountId: acct.id, purchaseDate: v.purchaseDate!.trim(), cost: fromMinor(amount(v.cost!)!),
        costCentreId: rowCostCentre(ccs, runCc, v.costCentre),
        residualValue: fromMinor(amount(v.residualValue ?? '') ?? 0n), usefulLifeMonths: Number(v.usefulLifeMonths), openingDepreciation: fromMinor(amount(v.accumulated!)!),
        serialNo: v.serialNo, location: v.location, reference: 'Imported at migration' });
    } else if (kind === 'items') {
      const price = v.salePrice ? fromMinor(amount(v.salePrice)!) : null;
      created.table = 'items';
      created.ids.push(await saveItem(db, companyId, { sku: v.sku, name: v.name, nameAr: v.nameAr, unit: v.unit || 'pcs', salePrice: price, reorderLevel: v.reorderLevel || null }));
    } else {
      await saveAccount(db, companyId, { code: v.code, name: v.name, nameAr: v.nameAr, type: ACCOUNT_TYPE_WORDS[(v.type ?? '').toLowerCase().trim()], costCentreRequired: isYes(v.costCentreRequired ?? '') });
    }
  }
  return { imported: todo.length, skipped: p.counts.exists + p.counts.error, entryId: null };
}

// ---------------------------------------------------------------- history and undo
export interface RunRow { id: string; kind: string; fileName: string | null; imported: number; skipped: number; by: string | null; at: string; undone: boolean; undoneAt: string | null; undoReason: string | null; undoable: boolean }
export const UNDOABLE_KINDS = ['customers', 'suppliers', 'items', 'opening'];

/** The imports of a company, newest first, and which of them can still be taken back. */
export async function history(db: Db, companyId: string): Promise<RunRow[]> {
  const rows = (await db.query(`SELECT r.id, r.kind, r.file_name AS "fileName", r.imported, r.skipped, person_name(r.created_by) AS by, r.created_at AS at,
      u.id IS NOT NULL AS undone, u.undone_at AS "undoneAt", u.reason AS "undoReason"
    FROM import_runs r LEFT JOIN import_run_undos u ON u.run_id = r.id WHERE r.company_id = $1 ORDER BY r.created_at DESC LIMIT 100`, [companyId])).rows;
  return rows.map((r) => ({ ...r, undoable: !r.undone && UNDOABLE_KINDS.includes(r.kind) }));
}

/** Takes an import back: customers, suppliers and items that nothing uses yet are removed; opening balances are reversed. Anything else was posted. */
export async function undo(db: Db, runId: string, reason: unknown, date?: unknown) {
  const why = typeof reason === 'string' ? reason.trim() : '';
  if (!why) bad('Say why the import is undone.', 'err.importUndoReason');
  const d = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : new Date().toISOString().slice(0, 10);
  try { await db.query('SELECT undo_import_run($1, $2, $3::date)', [runId, why, d]); }
  catch (e) {
    const m = e instanceof Error ? e.message.replace(/^error: /i, '') : 'This import cannot be undone.';
    if (/already used/.test(m)) throw new HttpError(400, m, 'err.importUndoUsed');
    if (/already undone/.test(m)) throw new HttpError(400, m, 'err.importUndoDone');
    if (/posted to the books/.test(m)) throw new HttpError(400, m, 'err.importUndoPosted');
    if (/cannot undo an import/.test(m)) throw new HttpError(403, m, 'err.importUndoRole');
    if (/Import not found/.test(m)) throw new HttpError(404, m, 'err.notFound');
    throw e;
  }
  return { ok: true };
}
