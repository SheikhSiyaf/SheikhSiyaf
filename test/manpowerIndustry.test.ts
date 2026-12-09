// Manpower rental is an industry: the list, its starting modules, and the database check.
import { describe, it, expect, beforeAll } from 'vitest';
import { owner, seed, type Fixture } from './helpers.js';
import { DEFAULT_MODULES, INDUSTRIES, OPTIONAL_MODULES, isIndustry } from '../src/books/modules.js';

let f: Fixture;
beforeAll(async () => { f = await seed(); });

describe('Manpower rental industry', () => {
  it('is a known industry that starts with the Manpower, HR, CRM and Assets modules', () => {
    expect(isIndustry('manpower')).toBe(true);
    expect(INDUSTRIES).toContain('manpower');
    expect(DEFAULT_MODULES.manpower).toEqual(['Manpower', 'HRM', 'CRM', 'Assets']);
    for (const m of DEFAULT_MODULES.manpower) expect(OPTIONAL_MODULES as readonly string[]).toContain(m);
    for (const i of INDUSTRIES) expect(DEFAULT_MODULES[i], i).toBeTruthy();   // every industry has its starting modules
  });
  it('the database accepts it and still refuses an unknown industry', async () => {
    await owner.query(`UPDATE companies SET industry = 'manpower', modules = $2 WHERE id = $1`, [f.a.id, DEFAULT_MODULES.manpower]);
    expect((await owner.query('SELECT industry FROM companies WHERE id = $1', [f.a.id])).rows[0].industry).toBe('manpower');
    await expect(owner.query(`UPDATE companies SET industry = 'logistics' WHERE id = $1`, [f.a.id])).rejects.toThrow();
  });
});
