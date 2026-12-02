// Sub-accounts in reports (db/migrations/0107): a report lists its accounts as a tree. A parent's line carries the total with everything under it
// (exact, in minor units, one figure per column); a parent that has nothing of its own, or is not in the report, still appears as a heading so its
// sub-accounts have a place. Totals of a whole report are never taken from this tree: they stay the flat sums the server worked out.
export interface TreeAccount { id: string; parentId?: string | null }
export interface TreeRow { id: string; level: number; hasChildren: boolean; own: bigint[]; total: bigint[]; parentId: string | null; heading?: true }

export function treeRows(ids: string[], accounts: TreeAccount[], amountOf: (id: string) => bigint[]): TreeRow[] {
  const parent = new Map(accounts.map((a) => [a.id, a.parentId ?? null]));
  const have = new Set(ids);
  const included = new Set(ids);
  for (const id of ids) for (let up = parent.get(id) ?? null, n = 0; up && n < 10; up = parent.get(up) ?? null, n++) included.add(up);
  const top = (id: string) => { let cur = id; for (let n = 0; n < 10; n++) { const p = parent.get(cur) ?? null; if (!p || !included.has(p)) break; cur = p; } return cur; };
  const roots: string[] = [];
  for (const id of ids) { const t = top(id); if (!roots.includes(t)) roots.push(t); }
  const kids = new Map<string, string[]>();
  for (const id of included) { const p = parent.get(id) ?? null; if (p && included.has(p)) kids.set(p, [...(kids.get(p) ?? []), id]); }
  const order = new Map(ids.map((id, i) => [id, i]));
  const width = ids.length ? amountOf(ids[0]!).length : 0;
  const zero = () => Array<bigint>(width).fill(0n);
  const out: TreeRow[] = [];
  const walk = (id: string, level: number): bigint[] => {
    const at = out.length;
    const own = have.has(id) ? amountOf(id) : zero();
    out.push({ id, level, hasChildren: false, own, total: own, parentId: parent.get(id) ?? null, ...(have.has(id) ? {} : { heading: true as const }) });
    const children = (kids.get(id) ?? []).sort((a, b) => (order.get(a) ?? 1e9) - (order.get(b) ?? 1e9));
    let total = own;
    for (const c of children) { const ct = walk(c, level + 1); total = total.map((v, i) => v + (ct[i] ?? 0n)); }
    out[at]!.hasChildren = children.length > 0;
    out[at]!.total = total;
    return total;
  };
  for (const r of roots) walk(r, 0);
  return out;
}

/** The rows to draw when some parents are collapsed: everything under a collapsed parent is left out. */
export function visibleRows(rows: TreeRow[], collapsed: ReadonlySet<string>): TreeRow[] {
  const out: TreeRow[] = []; let hideBelow = Infinity;
  for (const r of rows) {
    if (r.level > hideBelow) continue;
    hideBelow = Infinity;
    out.push(r);
    if (collapsed.has(r.id)) hideBelow = r.level;
  }
  return out;
}
