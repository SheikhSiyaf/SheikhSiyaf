// Reports show sub-accounts under their parent: the parent line carries the total with everything under it, exactly; flat totals never change.
import { describe, it, expect } from 'vitest';
import { treeRows, visibleRows } from './accountTree.ts';

const accounts = [
  { id: 'bank', parentId: null }, { id: 'a', parentId: 'bank' }, { id: 'b', parentId: 'bank' }, { id: 'a1', parentId: 'a' },
  { id: 'rent', parentId: null },
];
const amounts: Record<string, bigint[]> = { bank: [1000n, 5n], a: [10010n, 0n], b: [25005n, 7n], a1: [1n, 1n], rent: [300n, 300n] };
const rows = (ids: string[]) => treeRows(ids, accounts, (id) => amounts[id] ?? [0n, 0n]);

describe('Tree rows for a report', () => {
  it('puts each account under its parent, with level, and a total that includes everything beneath, per column', () => {
    const r = rows(['bank', 'a', 'b', 'a1', 'rent']);
    expect(r.map((x) => [x.id, x.level, x.hasChildren])).toEqual([['bank', 0, true], ['a', 1, true], ['a1', 2, false], ['b', 1, false], ['rent', 0, false]]);
    expect(r.find((x) => x.id === 'bank')).toMatchObject({ own: [1000n, 5n], total: [36016n, 13n] });
    expect(r.find((x) => x.id === 'a')).toMatchObject({ total: [10011n, 1n] });
  });
  it('a parent with no amount of its own, or missing from the report, still appears as a heading above its sub-accounts', () => {
    const r = rows(['a', 'b']);                                  // "bank" has nothing to show, but its sub-accounts do
    expect(r.map((x) => [x.id, x.level, x.heading ?? false])).toEqual([['bank', 0, true], ['a', 1, false], ['b', 1, false]]);
    expect(r[0]!.total).toEqual([35015n, 7n]);
  });
  it('the sum of the top-level totals equals the sum of every account once: nothing is counted twice', () => {
    const r = rows(['bank', 'a', 'b', 'a1', 'rent']);
    const top = r.filter((x) => x.level === 0).reduce((s, x) => s + x.total[0]!, 0n);
    const flat = ['bank', 'a', 'b', 'a1', 'rent'].reduce((s, id) => s + amounts[id]![0]!, 0n);
    expect(top).toBe(flat);
  });
  it('collapsing a parent hides everything under it, and only that', () => {
    const r = rows(['bank', 'a', 'b', 'a1', 'rent']);
    expect(visibleRows(r, new Set(['bank'])).map((x) => x.id)).toEqual(['bank', 'rent']);
    expect(visibleRows(r, new Set(['a'])).map((x) => x.id)).toEqual(['bank', 'a', 'b', 'rent']);
    expect(visibleRows(r, new Set()).length).toBe(5);
  });
  it('accounts that are not in the tree list (no parent information) stay as they are, in the order given', () => {
    expect(treeRows(['x', 'y'], [], () => [1n]).map((x) => [x.id, x.level])).toEqual([['x', 0], ['y', 0]]);
  });
});
