// Saudization page (db/migrations/0119, src/books/saudizationService.ts): the company's own target against the active employees' nationality.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as Z from '../src/books/saudizationService.js';

let f: Fixture;
const staff = <T>(fn: (db: Parameters<Parameters<typeof as>[1]>[0]) => Promise<T>) => as(f.staff, fn);
const person = async (companyId: string, name: string, nationality: string | null, o: { leaving?: string; archived?: boolean } = {}) => {
  const id = (await owner.query(`INSERT INTO contacts (company_id, is_employee, name, status) VALUES ($1, true, $2, $3) RETURNING id`, [companyId, name, o.archived ? 'archived' : 'active'])).rows[0].id;
  if (nationality || o.leaving) {
    await owner.query(`INSERT INTO employee_profiles (contact_id, company_id, nationality, join_date, basic, leaving_date, leaving_reason) VALUES ($1, $2, $3, '2024-01-01', 5000, $4, $5)`,
      [id, companyId, nationality ?? 'IN', o.leaving ?? null, o.leaving ? 'resignation' : null]);
  }
  return id;
};

beforeAll(async () => {
  f = await seed();
  await person(f.a.id, 'Saudi One', 'SA'); await person(f.a.id, 'Saudi Two', 'SA');
  for (const n of ['Indian One', 'Indian Two', 'Egyptian One']) await person(f.a.id, n, n.startsWith('Egy') ? 'EG' : 'IN');
  await person(f.a.id, 'No Details Yet', null);
  await person(f.a.id, 'Left Saudi', 'SA', { leaving: '2025-01-31' });
  await person(f.a.id, 'Archived Saudi', 'SA', { archived: true });
  await person(f.b.id, 'Other Company Saudi', 'SA');
});

describe('the Saudization page', () => {
  it('before a target is entered it still counts the active staff, and gives no verdict', async () => {
    const r = await staff((db) => Z.getSaudization(db, f.a.id));
    expect(r.setting).toBeNull(); expect(r.result).toBeNull();
    expect(r.counts).toEqual({ saudi: 2, nonSaudi: 4, noNationality: 1, total: 6 });   // the one who left and the archived one are not counted
    expect(r.staff[0]!.name).toBe('No Details Yet');   // missing nationality listed first
  });
  it('works out extra or short from the typed target', async () => {
    await staff((db) => Z.saveSaudization(db, f.a.id, { requiredPercent: '40', bandLabel: 'Medium green', certificateDate: '2026-11-01', note: 'From the Qiwa certificate' }));
    const r = await staff((db) => Z.getSaudization(db, f.a.id));
    expect(r.setting).toMatchObject({ requiredPercent: '40.00', bandLabel: 'Medium green', certificateDate: '2026-11-01' });
    expect(r.result).toMatchObject({ saudi: 2, total: 6, currentPercent: '33.33', requiredPercent: '40.00', requiredSaudis: 3, difference: -1, meets: false, saudisToAdd: 1 })   // 3 of 7 is 42.86%;
  });
  it('a lower target shows the Saudis extra and the room for non-Saudis', async () => {
    await staff((db) => Z.saveSaudization(db, f.a.id, { requiredPercent: '25' }));
    const r = await staff((db) => Z.getSaudization(db, f.a.id));
    expect(r.result).toMatchObject({ requiredSaudis: 2, difference: 0, meets: true, nonSaudisCanAdd: 2 });
    expect(r.setting!.bandLabel).toBeNull();
  });
  it('refuses a percentage that is not 0 to 100 with up to 2 decimals', async () => {
    for (const v of ['', 'abc', '-5', '101', '30.555']) await expect(staff((db) => Z.saveSaudization(db, f.a.id, { requiredPercent: v }))).rejects.toThrow(/percentage/);
    await expect(staff((db) => Z.saveSaudization(db, f.a.id, { requiredPercent: '30', certificateDate: 'tomorrow' }))).rejects.toThrow(/date/i);
  });
  it('the database refuses a target outside 0 to 100 even if the code were bypassed', async () => {
    await expect(owner.query(`UPDATE company_saudization SET required_percent = 101 WHERE company_id = $1`, [f.a.id])).rejects.toThrow(/check/);
  });
  it('a view-only client user can read it but not change it', async () => {
    const r = await as(f.a.clientViewer, (db) => Z.getSaudization(db, f.a.id));
    expect(r.setting!.requiredPercent).toBe('25.00');
    await expect(as(f.a.clientViewer, (db) => Z.saveSaudization(db, f.a.id, { requiredPercent: '50' }))).rejects.toThrow(/access/);
  });
  it('companies are kept apart', async () => {
    const b = await as(f.b.clientAccountant, (db) => Z.getSaudization(db, f.b.id));
    expect(b.setting).toBeNull(); expect(b.counts.total).toBe(1);
    expect((await as(f.b.clientAccountant, (db) => Z.getSaudization(db, f.a.id))).setting).toBeNull();   // another company's rows are not visible
    await expect(as(f.b.clientAccountant, (db) => Z.saveSaudization(db, f.a.id, { requiredPercent: '50' }))).rejects.toThrow();
  });
  it('every change is in the audit log', async () => {
    expect((await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE table_name = 'company_saudization'`)).rows[0].n).toBeGreaterThanOrEqual(2);
  });
});
