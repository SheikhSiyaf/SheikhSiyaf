// "Nothing to import": a company with no customers, no opening balances or no unpaid documents says so on the import step and moves ahead.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as G from '../src/books/goLiveService.js';

let f: Fixture;
beforeAll(async () => {
  f = await seed();
  await as(f.staff, (db) => G.start(db, f.a.id, { goLiveDate: '2026-02-01' }));
});
const step = async (key: string) => (await as(f.staff, (db) => G.status(db, f.a.id))).steps.find((x) => x.key === key)!;

describe('Marking an import step as having no data', () => {
  it('the import steps can be skipped, and a step with no data is not done until the person says so', async () => {
    for (const k of ['contacts', 'opening', 'open_documents']) expect(await step(k)).toMatchObject({ canSkip: true, skipped: false });
    expect((await step('opening')).done).toBe(false);
    expect((await step('chart')).canSkip).toBeUndefined();
  });
  it('"no data" makes the step done, records who and when, and can be undone', async () => {
    await as(f.staff, (db) => G.tick(db, f.a.id, 'no_contacts', true));
    expect(await step('contacts')).toMatchObject({ done: true, skipped: true });
    expect((await step('contacts')).doneAt).toBeTruthy();
    await as(f.staff, (db) => G.tick(db, f.a.id, 'no_contacts', false));
    expect(await step('contacts')).toMatchObject({ done: false, skipped: false });
    expect((await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE company_id = $1 AND table_name = 'go_live_ticks'`, [f.a.id])).rows[0].n).toBeGreaterThanOrEqual(2);
  });
  it('real data wins: once customers exist the step is done by the books, not marked as skipped', async () => {
    await as(f.staff, (db) => G.tick(db, f.a.id, 'no_contacts', true));
    await owner.query(`INSERT INTO contacts (company_id, name, is_customer) VALUES ($1, 'First customer', true)`, [f.a.id]);
    expect(await step('contacts')).toMatchObject({ done: true, skipped: false });
  });
  it('opening balances: with none and "no data", the Migration Report no longer asks for them; without it, it still does', async () => {
    expect((await as(f.staff, (db) => G.report(db, f.a.id))).problems).toContain('golive.p.noOpening');
    await as(f.staff, (db) => G.tick(db, f.a.id, 'no_opening', true));
    expect((await as(f.staff, (db) => G.report(db, f.a.id))).problems).not.toContain('golive.p.noOpening');
    await as(f.staff, (db) => G.tick(db, f.a.id, 'no_opening', false));
    expect((await as(f.staff, (db) => G.report(db, f.a.id))).problems).toContain('golive.p.noOpening');
  });
  it('a viewer cannot mark it, and an unknown key is still refused', async () => {
    await expect(as(f.a.clientViewer, (db) => G.tick(db, f.a.id, 'no_opening', true))).rejects.toThrow();
    await expect(as(f.staff, (db) => G.tick(db, f.a.id, 'no_assets', true))).rejects.toThrow();
  });
});
