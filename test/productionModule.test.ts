// Production, step P1 (db/migrations/0160_production.sql): the optional module, its account (only while the module is on), the job titles'
// starting access, and the one dependency the owner accepted: Production needs Inventory (its materials and finished goods are stock items) and
// nothing else. No Human resources, CRM, Assets or Logistics table may be needed by it.
import { describe, it, expect, beforeAll } from 'vitest';
import { owner, seed, type Fixture } from './helpers.js';
import { DEFAULT_MODULES, OPTIONAL_MODULES, ROLE_MODULES, SELLABLE_MODULES } from '../src/books/modules.js';

let f: Fixture;
beforeAll(async () => { f = await seed(); });
const has = async (companyId: string) => (await owner.query(`SELECT code FROM accounts WHERE company_id = $1 AND code = '5360'`, [companyId])).rows.length === 1;

describe('the module in code', () => {
  it('Production is an optional module, for sale, with role access, and Manufacturing starts with it next to Inventory', () => {
    expect(OPTIONAL_MODULES).toContain('Production');
    expect(SELLABLE_MODULES).toContain('Production');
    expect(ROLE_MODULES).toContain('Production');
    expect(DEFAULT_MODULES.manufacturing).toContain('Production');
    expect(DEFAULT_MODULES.manufacturing).toContain('Inventory');
    expect(DEFAULT_MODULES.logistics).toEqual(['Logistics']);                     // the other industries are unchanged
  });
});

describe('the database', () => {
  it('accepts Production together with Inventory, refuses it without Inventory, and still refuses an unknown module', async () => {
    await owner.query(`UPDATE companies SET modules = ARRAY['Inventory', 'Production'] WHERE id = $1`, [f.b.id]);
    expect((await owner.query('SELECT modules FROM companies WHERE id = $1', [f.b.id])).rows[0].modules).toEqual(['Inventory', 'Production']);
    await expect(owner.query(`UPDATE companies SET modules = ARRAY['Production'] WHERE id = $1`, [f.b.id])).rejects.toThrow();
    await expect(owner.query(`UPDATE companies SET modules = ARRAY['Production', 'Logistics'] WHERE id = $1`, [f.b.id])).rejects.toThrow();
    await expect(owner.query(`UPDATE companies SET modules = ARRAY['Inventory', 'Nonsense'] WHERE id = $1`, [f.b.id])).rejects.toThrow();
    await owner.query(`UPDATE companies SET modules = '{}' WHERE id = $1`, [f.b.id]);
  });
  it('Inventory cannot be switched off while Production is on', async () => {
    await owner.query(`UPDATE companies SET modules = ARRAY['Inventory', 'Production'] WHERE id = $1`, [f.b.id]);
    await expect(owner.query(`UPDATE companies SET modules = ARRAY['Production'] WHERE id = $1`, [f.b.id])).rejects.toThrow();
    await owner.query(`UPDATE companies SET modules = '{}' WHERE id = $1`, [f.b.id]);
  });
  it('a company without Production has no wastage account; switching it on adds it, bilingual; it stays when switched off; nothing is added twice', async () => {
    expect(await has(f.a.id)).toBe(false);
    await owner.query(`UPDATE companies SET modules = modules || ARRAY['Inventory', 'Production'] WHERE id = $1 AND NOT ('Inventory' = ANY (modules))`, [f.a.id]);
    await owner.query(`UPDATE companies SET modules = modules || ARRAY['Production'] WHERE id = $1 AND NOT ('Production' = ANY (modules))`, [f.a.id]);
    expect(await has(f.a.id)).toBe(true);
    const r = (await owner.query(`SELECT name, name_ar, type::text AS type, cost_centre_required AS cc FROM accounts WHERE company_id = $1 AND code = '5360'`, [f.a.id])).rows[0];
    expect(r).toMatchObject({ name: 'Production wastage', type: 'expense', cc: false });
    expect(r.name_ar).toBeTruthy();
    expect(await has(f.b.id)).toBe(true);                                         // company B had it switched on above and kept the account
    await owner.query(`UPDATE companies SET modules = array_remove(modules, 'Production') WHERE id = $1`, [f.a.id]);
    expect(await has(f.a.id)).toBe(true);
    await owner.query(`UPDATE companies SET modules = modules || ARRAY['Production'] WHERE id = $1`, [f.a.id]);
    expect((await owner.query(`SELECT count(*)::int AS n FROM accounts WHERE company_id = $1 AND code = '5360'`, [f.a.id])).rows[0].n).toBe(1);
  });
});

describe('job titles', () => {
  it('the standard titles start with a sensible level on Production; Operations works in it but sees no amounts', async () => {
    await owner.query('SELECT add_default_client_roles($1)', [f.firmId]);
    const role = async (name: string) => (await owner.query(`SELECT permissions, limits FROM client_roles WHERE firm_id = $1 AND name = $2`, [f.firmId, name])).rows[0];
    expect((await role('Client accountant')).permissions.Production).toBe('edit');
    expect((await role('Client management')).permissions.Production).toBe('view');
    expect((await role('Owner')).permissions.Production).toBe('view');
    expect((await role('Finance')).permissions.Production).toBe('view');
    const ops = await role('Operations');
    expect(ops.permissions.Production).toBe('edit');
    expect(ops.limits.hideAmounts).toContain('Production');
    expect((await role('HR')).permissions.Production).toBe('none');
    expect((await role('Sales')).permissions.Production).toBe('none');
  });
  it('a job title that needs the Production module is accepted', async () => {
    await expect(owner.query(
      `INSERT INTO client_roles (firm_id, name, permissions, requires_module) VALUES ($1, $2, '{}'::jsonb, 'Production')`, [f.firmId, `Plant ${Date.now()}`])).resolves.toBeTruthy();
  });
});

describe('Production needs Inventory and nothing else', () => {
  // Its tables may point at the always-on core, at Inventory (items, warehouses), at the ledger entry a loss posts, and at each other.
  // P4 adds two optional references: the outside processor (a contact, which is core data) and the issued bill its charge comes from
  // (a document). Both are optional: a company without Purchases has no bills, the picker is empty, and everything else still works.
  // The reusable-waste log (0194) points at the goods-delivered note (stock_notes, an Inventory table) that took the waste out of stock.
  const ALLOWED = new Set(['companies', 'users', 'cost_centres', 'accounts', 'journal_entries', 'items', 'warehouses', 'contacts', 'documents', 'stock_notes']);
  it('its tables exist, and each points only at those or at another Production table', async () => {
    const tables = (await owner.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'production\\_%' OR tablename = 'boms' OR tablename = 'bom_lines' OR tablename = 'bom_co_products' ORDER BY 1`)).rows.map((r) => r.tablename as string);
    for (const t of ['boms', 'bom_lines', 'bom_co_products', 'production_orders', 'production_order_lines']) expect(tables).toContain(t);
    const fks = (await owner.query(
      `SELECT c.conrelid::regclass::text AS from_table, c.confrelid::regclass::text AS to_table FROM pg_constraint c
       WHERE c.contype = 'f' AND (c.conrelid::regclass::text IN ('boms', 'bom_lines', 'bom_co_products') OR c.conrelid::regclass::text LIKE 'production\\_%')`)).rows;
    expect(fks.length).toBeGreaterThan(0);
    const own = (t: string) => t === 'boms' || t === 'bom_lines' || t === 'bom_co_products' || t.startsWith('production_');
    expect(fks.filter((r) => !ALLOWED.has(r.to_table) && !own(r.to_table))).toEqual([]);
  });
  it('no other module\'s table points at a Production table', async () => {
    const fks = (await owner.query(
      `SELECT c.conrelid::regclass::text AS from_table FROM pg_constraint c
       WHERE c.contype = 'f' AND (c.confrelid::regclass::text IN ('boms', 'bom_lines', 'bom_co_products') OR c.confrelid::regclass::text LIKE 'production\\_%')
         AND c.conrelid::regclass::text NOT IN ('boms', 'bom_lines', 'bom_co_products') AND c.conrelid::regclass::text NOT LIKE 'production\\_%'`)).rows;
    expect(fks).toEqual([]);
  });
});
