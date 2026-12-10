// Logistics, step L1 (db/migrations/0149_logistics.sql): the industry and the optional module, its accounts (only while the module is on), the
// job titles' starting access, and the rule the owner set: Logistics is not connected to any other optional module. A customer may buy it
// without HRM, CRM, Assets or Inventory, so nothing of Logistics may need them.
import { describe, it, expect, beforeAll } from 'vitest';
import { owner, seed, type Fixture } from './helpers.js';
import { DEFAULT_MODULES, INDUSTRIES, OPTIONAL_MODULES, ROLE_MODULES, SELLABLE_MODULES, isIndustry } from '../src/books/modules.js';

let f: Fixture;
const LG_CODES = ['4130', '5310', '5320', '5330', '5340', '5350'];
const codes = async (companyId: string) => (await owner.query('SELECT code FROM accounts WHERE company_id = $1 AND code = ANY($2)', [companyId, LG_CODES])).rows.map((r) => r.code as string).sort();

beforeAll(async () => { f = await seed(); });

describe('the industry and the module in code', () => {
  it('Logistics is an industry that starts with the Logistics module alone, and a module that is for sale and has role access', () => {
    expect(isIndustry('logistics')).toBe(true);
    expect(INDUSTRIES).toContain('logistics');
    expect(DEFAULT_MODULES.logistics).toEqual(['Logistics']);            // no Assets, HRM, CRM or Inventory: a company adds what it buys
    expect(OPTIONAL_MODULES).toContain('Logistics');
    expect(SELLABLE_MODULES).toContain('Logistics');
    expect(ROLE_MODULES).toContain('Logistics');
    for (const i of INDUSTRIES) expect(DEFAULT_MODULES[i], i).toBeTruthy();
  });
});

describe('the database', () => {
  it('accepts the industry and the module, and still refuses an unknown industry or module', async () => {
    await owner.query(`UPDATE companies SET industry = 'logistics', modules = ARRAY['Logistics'] WHERE id = $1`, [f.b.id]);
    expect((await owner.query('SELECT industry, modules FROM companies WHERE id = $1', [f.b.id])).rows[0]).toEqual({ industry: 'logistics', modules: ['Logistics'] });
    await expect(owner.query(`UPDATE companies SET industry = 'nonsense' WHERE id = $1`, [f.b.id])).rejects.toThrow();
    await expect(owner.query(`UPDATE companies SET modules = ARRAY['Nonsense'] WHERE id = $1`, [f.b.id])).rejects.toThrow();
    await owner.query(`UPDATE companies SET industry = 'services', modules = '{}' WHERE id = $1`, [f.b.id]);
  });
  it('a company without Logistics has none of its accounts; switching it on adds exactly those, bilingual, cost centre required on the costs', async () => {
    const bBefore = await codes(f.b.id);                                 // the test above switched Logistics on and off for company B; its accounts stay, as they may hold postings
    expect(await codes(f.a.id)).toEqual([]);
    await owner.query(`UPDATE companies SET modules = modules || ARRAY['Logistics'] WHERE id = $1`, [f.a.id]);
    expect(await codes(f.a.id)).toEqual([...LG_CODES].sort());
    expect(await codes(f.b.id)).toEqual(bBefore);                        // another company is untouched
    const rows = (await owner.query(`SELECT code, name_ar, type::text AS type, cost_centre_required AS cc FROM accounts WHERE company_id = $1 AND code = ANY($2) ORDER BY code`, [f.a.id, LG_CODES])).rows;
    expect(rows.every((r) => r.name_ar)).toBe(true);
    expect(rows.find((r) => r.code === '4130')).toMatchObject({ type: 'income', cc: false });
    expect(rows.filter((r) => r.code !== '4130').every((r) => r.type === 'expense' && r.cc === true)).toBe(true);
  });
  it('switching Logistics off removes nothing, and switching it on again adds nothing twice', async () => {
    await owner.query(`UPDATE companies SET modules = array_remove(modules, 'Logistics') WHERE id = $1`, [f.a.id]);
    expect((await codes(f.a.id)).length).toBe(LG_CODES.length);
    await owner.query(`UPDATE companies SET modules = modules || ARRAY['Logistics'] WHERE id = $1`, [f.a.id]);
    expect((await codes(f.a.id)).length).toBe(LG_CODES.length);
  });
});

describe('job titles', () => {
  it('the standard titles start with a sensible level on Logistics; Operations works in it but sees no amounts', async () => {
    await owner.query('SELECT add_default_client_roles($1)', [f.firmId]);
    const role = async (name: string) => (await owner.query(`SELECT permissions, limits FROM client_roles WHERE firm_id = $1 AND name = $2`, [f.firmId, name])).rows[0];
    expect((await role('Client accountant')).permissions.Logistics).toBe('edit');
    expect((await role('Client management')).permissions.Logistics).toBe('view');
    expect((await role('Owner')).permissions.Logistics).toBe('view');
    expect((await role('Finance')).permissions.Logistics).toBe('view');
    const ops = await role('Operations');
    expect(ops.permissions.Logistics).toBe('edit');
    expect(ops.limits.hideAmounts).toContain('Logistics');
    expect((await role('HR')).permissions.Logistics).toBe('none');
    expect((await role('Sales')).permissions.Logistics).toBe('none');
  });
  it('a job title may be given the Logistics key, and an unknown key is still refused', async () => {
    const id = (await owner.query(`SELECT id FROM client_roles WHERE firm_id = $1 AND name = 'Operations'`, [f.firmId])).rows[0].id;
    await owner.query(`UPDATE client_roles SET description = description WHERE id = $1`, [id]);
    await expect(owner.query(`UPDATE client_roles SET permissions = permissions || '{"Nonsense":"edit"}'::jsonb WHERE id = $1`, [id])).rejects.toThrow();
  });
});

describe('Logistics is not connected to the other optional modules', () => {
  // Every table Logistics owns may point only at the always-on core (companies, users, contacts, cost centres, documents, accounts) and at its own tables.
  // A pointer at Human resources, CRM, Assets, Inventory, Manpower, Rentals, Rooms or Restaurant data would make Logistics need them.
  const ALLOWED = new Set(['companies', 'users', 'contacts', 'cost_centres', 'documents', 'accounts']);
  it('its tables exist, and each points only at the core or at another Logistics table', async () => {
    const tables = (await owner.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'logistics\\_%' ORDER BY 1`)).rows.map((r) => r.tablename as string);
    for (const t of ['logistics_locations', 'logistics_drivers', 'logistics_vehicles', 'logistics_rates', 'logistics_jobs']) expect(tables).toContain(t);
    const fks = (await owner.query(
      `SELECT c.conrelid::regclass::text AS from_table, c.confrelid::regclass::text AS to_table FROM pg_constraint c
       WHERE c.contype = 'f' AND c.conrelid::regclass::text LIKE 'logistics\\_%'`)).rows;
    expect(fks.length).toBeGreaterThan(0);
    const bad = fks.filter((r) => !ALLOWED.has(r.to_table) && !String(r.to_table).startsWith('logistics_'));
    expect(bad).toEqual([]);
  });
  it('no other module\'s table points at a Logistics table', async () => {
    const fks = (await owner.query(
      `SELECT c.conrelid::regclass::text AS from_table FROM pg_constraint c
       WHERE c.contype = 'f' AND c.confrelid::regclass::text LIKE 'logistics\\_%' AND c.conrelid::regclass::text NOT LIKE 'logistics\\_%'`)).rows;
    expect(fks).toEqual([]);
  });
});
