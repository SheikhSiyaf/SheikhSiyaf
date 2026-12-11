// An import must never run for minutes inside one request: the host's front door answers 502 for a request that takes too long, and the person
// cannot tell whether it was saved. The server refuses a request with too many rows, stops a run that goes over its time and keeps nothing from
// it, and the screen sends a big file in parts. (A 502 was seen while importing.)
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as Imp from '../src/books/importService.js';
import { runRowLimit, IMPORT_KINDS } from '../src/books/importRules.js';

let f: Fixture;
beforeAll(async () => { f = await seed(); });
afterAll(() => { Imp.setRunBudget(Imp.RUN_BUDGET_MS); });

const people = (n: number, tag: string) => [['Name'], ...Array.from({ length: n }, (_, i) => [`${tag} ${i}`])];
const count = async (tag: string) => Number((await owner.query(`SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND name LIKE $2`, [f.a.id, `${tag}%`])).rows[0].n);
const run = (kind: string, rows: string[][]) => as(f.a.clientAccountant, (db) => Imp.run(db, f.a.id, kind as never, rows));

describe('Rows per request', () => {
  it('the kinds added row by row have a limit, and the ones posted whole do not', () => {
    for (const k of ['customers', 'suppliers', 'items', 'accounts', 'assets', 'open-invoices', 'open-bills', 'history-invoices', 'history-bills', 'history-expenses', 'history-payments'] as const)
      expect(runRowLimit(k), k).toBeGreaterThan(0);
    for (const k of ['opening', 'history-journals', 'history-bank', 'reference-tb'] as const) expect(runRowLimit(k), k).toBeNull();
    for (const k of IMPORT_KINDS) expect(runRowLimit(k) === null || runRowLimit(k)! <= 500).toBe(true);
  });
  it('a request with more rows than the limit is refused with a plain message, and nothing is added', async () => {
    const limit = runRowLimit('customers')!;
    await expect(run('customers', people(limit + 30, 'Over'))).rejects.toMatchObject({ status: 400, key: 'err.importRunTooMany' });
    expect(await count('Over ')).toBe(0);
  });
  it('a request at the limit is accepted', async () => {
    const limit = runRowLimit('customers')!;
    const r = await run('customers', people(limit, 'Part'));
    expect(r.imported).toBe(limit);
    expect(await count('Part ')).toBe(limit);
  });
  it('the same file sent again in parts adds nothing twice (rows already there are skipped)', async () => {
    const all = people(40, 'Twice');
    const header = all[0]!;
    const first = await run('customers', [header, ...all.slice(1, 21)]);
    const second = await run('customers', [header, ...all.slice(1, 41)]);   // an overlapping part, as a retry after a stop would be
    expect(first.imported).toBe(20);
    expect(second.imported).toBe(20);
    expect(second.skipped).toBe(20);
    expect(await count('Twice ')).toBe(40);
  });
});

describe('Time budget', () => {
  it('a run that goes over its time is stopped and keeps nothing', async () => {
    Imp.setRunBudget(-1);
    try { await expect(run('customers', people(5, 'Slow'))).rejects.toMatchObject({ status: 400, key: 'err.importTooSlow' }); }
    finally { Imp.setRunBudget(Imp.RUN_BUDGET_MS); }
    expect(await count('Slow ')).toBe(0);
    expect(Number((await owner.query(`SELECT count(*)::int AS n FROM import_runs WHERE company_id = $1 AND file_name IS NULL AND imported = 5`, [f.a.id])).rows[0].n)).toBe(0);
  });
  it('the normal budget lets an ordinary run finish', async () => {
    const r = await run('customers', people(5, 'Quick'));
    expect(r.imported).toBe(5);
  });
});
