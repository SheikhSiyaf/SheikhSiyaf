// After an import the books check themselves: plain database checks, no AI. Each check says whether it is fine, how many records need a look,
// and names the first few, so the client knows exactly where to go. Nothing here changes any data.
import type { Db } from '../db/session.js';
import { type ImportKind } from './importRules.js';

export interface HealthCheck { key: string; ok: boolean; count: number; examples: string[]; where?: [string, string] }
const EXAMPLES = 5;

async function list(db: Db, sql: string, params: unknown[]): Promise<{ count: number; examples: string[] }> {
  const r = (await db.query(`SELECT label, count(*) OVER ()::int AS n FROM (${sql}) q ORDER BY label LIMIT ${EXAMPLES}`, params)).rows;
  return { count: r[0]?.n ?? 0, examples: r.map((x) => String(x.label)) };
}
const check = (key: string, found: { count: number; examples: string[] }, where?: [string, string]): HealthCheck => ({ key, ok: found.count === 0, count: found.count, examples: found.examples, where });

export async function health(db: Db, companyId: string, kind: ImportKind): Promise<{ checks: HealthCheck[] }> {
  const out: HealthCheck[] = [];
  // Always: the books balance (every entry's debits equal its credits).
  const off = await list(db, `SELECT e.id::text AS label FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id
    WHERE e.company_id = $1 GROUP BY e.id HAVING sum(l.debit) <> sum(l.credit)`, [companyId]);
  out.push(check('imp.h.balanced', off, ['Reports', 'trial-balance']));
  if (kind === 'customers' || kind === 'suppliers') {
    const side = kind === 'customers' ? 'is_customer' : 'is_supplier';
    const page: [string, string] = kind === 'customers' ? ['Sales', 'customers'] : ['Purchases', 'suppliers'];
    out.push(check('imp.h.dupVat', await list(db, `SELECT name || ' (' || vat_number || ')' AS label FROM contacts c WHERE company_id = $1 AND ${side} AND status = 'active'
      AND coalesce(vat_number, '') <> '' AND (SELECT count(*) FROM contacts d WHERE d.company_id = c.company_id AND d.vat_number = c.vat_number AND d.${side} AND d.status = 'active') > 1`, [companyId]), page));
    out.push(check('imp.h.noName', await list(db, `SELECT 'row' AS label FROM contacts WHERE company_id = $1 AND ${side} AND btrim(name) = ''`, [companyId]), page));
  } else if (kind === 'items') {
    out.push(check('imp.h.noPrice', await list(db, `SELECT sku || ' · ' || name AS label FROM items WHERE company_id = $1 AND status = 'active' AND coalesce(sale_price, 0) = 0`, [companyId]), ['Inventory', 'items']));
    out.push(check('imp.h.dupItem', await list(db, `SELECT name AS label FROM items i WHERE company_id = $1 AND status = 'active'
      AND (SELECT count(*) FROM items j WHERE j.company_id = i.company_id AND lower(j.name) = lower(i.name) AND j.status = 'active') > 1`, [companyId]), ['Inventory', 'items']));
  } else if (kind === 'open-invoices' || kind === 'open-bills' || kind.startsWith('history-') && (kind === 'history-invoices' || kind === 'history-bills')) {
    const sales = kind === 'open-invoices' || kind === 'history-invoices';
    const types = sales ? ['invoice', 'credit_note'] : ['bill', 'supplier_credit'];
    const page: [string, string] = sales ? ['Sales', 'invoices'] : ['Purchases', 'bills'];
    const hist = kind.startsWith('history-');
    out.push(check('imp.h.vatOff', await list(db, `SELECT number AS label FROM documents WHERE company_id = $1 AND type = ANY($2) AND ${hist ? 'is_history' : 'is_opening'}
      AND vat_total <> 0 AND abs(vat_total - round(net_total * 0.15, 2)) > 0.02`, [companyId, types]), page));
    out.push(check('imp.h.noContact', await list(db, `SELECT number AS label FROM documents WHERE company_id = $1 AND type = ANY($2) AND ${hist ? 'is_history' : 'is_opening'} AND contact_id IS NULL`, [companyId, types]), page));
    out.push(check('imp.h.zeroAmount', await list(db, `SELECT number AS label FROM documents WHERE company_id = $1 AND type = ANY($2) AND ${hist ? 'is_history' : 'is_opening'} AND gross_total = 0`, [companyId, types]), page));
  }
  return { checks: out };
}
