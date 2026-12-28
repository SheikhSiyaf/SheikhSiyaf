// Retail (db/migrations/0190): the shop counter as an optional module of its own, apart from Inventory's warehouse. It needs Inventory (it sells goods out of stock), it is not for sale
// or billed yet (the platform owner switches it on), and the standard job titles carry a Retail setting.
import { describe, it, expect, beforeAll } from 'vitest';
import { owner, seed, type Fixture } from './helpers.js';
import { DEFAULT_MODULES, OPTIONAL_MODULES, ROLE_MODULES, SELLABLE_MODULES, cleanModules } from '../src/books/modules.js';

let f: Fixture;
beforeAll(async () => { f = await seed(); });

describe('the module in code', () => {
  it('is optional and given a role setting, is not for sale, and a Retail shop starts with it next to Inventory', () => {
    expect(OPTIONAL_MODULES).toContain('Retail');
    expect(ROLE_MODULES).toContain('Retail');
    expect(SELLABLE_MODULES).not.toContain('Retail');                       // the buy panel and the website's order do not offer it
    expect(DEFAULT_MODULES.retail).toEqual(['Inventory', 'Retail', 'Assets', 'HRM', 'CRM']);
    expect(DEFAULT_MODULES.trading).not.toContain('Retail');                // the other industries are unchanged
  });
  it('choosing Retail brings Inventory with it', () => {
    expect(cleanModules(['Retail'])).toEqual(['Inventory', 'Retail']);
    expect(cleanModules(['Retail', 'Inventory', 'Nonsense'])).toEqual(['Inventory', 'Retail']);
  });
});

describe('the database', () => {
  it('accepts Retail with Inventory, refuses it without, and Inventory cannot be dropped while Retail is on', async () => {
    await owner.query(`UPDATE companies SET modules = ARRAY['Inventory', 'Retail'] WHERE id = $1`, [f.b.id]);
    expect((await owner.query('SELECT modules FROM companies WHERE id = $1', [f.b.id])).rows[0].modules).toEqual(['Inventory', 'Retail']);
    await expect(owner.query(`UPDATE companies SET modules = ARRAY['Retail'] WHERE id = $1`, [f.b.id])).rejects.toThrow();
    await expect(owner.query(`UPDATE companies SET modules = ARRAY['Retail', 'Logistics'] WHERE id = $1`, [f.b.id])).rejects.toThrow();
    await expect(owner.query(`UPDATE companies SET modules = ARRAY['Inventory', 'Nonsense'] WHERE id = $1`, [f.b.id])).rejects.toThrow();
    await owner.query(`UPDATE companies SET modules = '{}' WHERE id = $1`, [f.b.id]);
  });
  it('a job title may need the Retail module', async () => {
    await expect(owner.query(`INSERT INTO client_roles (firm_id, name, permissions, requires_module) VALUES ($1, $2, '{}'::jsonb, 'Retail')`, [f.firmId, `Till ${Date.now()}`])).resolves.toBeTruthy();
  });
  it('a job title may set Retail access, and an unknown key is still refused', async () => {
    await expect(owner.query(`INSERT INTO client_roles (firm_id, name, permissions) VALUES ($1, $2, '{"Retail":"edit"}'::jsonb)`, [f.firmId, `Shop ${Date.now()}`])).resolves.toBeTruthy();
    await expect(owner.query(`INSERT INTO client_roles (firm_id, name, permissions) VALUES ($1, $2, '{"Shopfront":"edit"}'::jsonb)`, [f.firmId, `Shop ${Date.now()}x`])).rejects.toThrow();
  });
  it('Retail is not billed: it is left out of the billing counts the other optional modules are in', async () => {
    const def = (await owner.query(`SELECT pg_get_functiondef('billing_modules_raw(uuid)'::regprocedure) AS d`)).rows[0].d as string;
    expect(def).not.toContain('Retail');
    expect(def).toContain('Production');
  });
});

describe('the standard job titles', () => {
  const role = async (name: string) => (await owner.query(`SELECT permissions, requires_module, pos_mode FROM client_roles WHERE firm_id = $1 AND name = $2`, [f.firmId, name])).rows[0];
  it('the accountant edits Retail; management, the Owner and Finance look; Sales, Operations and HR have none', async () => {
    await owner.query('SELECT add_default_client_roles($1)', [f.firmId]);
    expect((await role('Client accountant')).permissions.Retail).toBe('edit');
    for (const n of ['Client management', 'Owner', 'Finance']) expect((await role(n)).permissions.Retail, n).toBe('view');
    for (const n of ['HR', 'Sales', 'Operations', 'Storekeeper', 'Security']) expect((await role(n)).permissions.Retail, n).toBe('none');
  });
  it('the Retail storekeeper keeps the till and the warehouse desk, the new Retail cashier has the till only; both need Retail and are counter titles', async () => {
    const keeper = await role('Retail storekeeper'), cashier = await role('Retail cashier');
    expect(keeper).toMatchObject({ requires_module: 'Retail', pos_mode: true });
    expect(keeper.permissions).toMatchObject({ Inventory: 'edit', Retail: 'edit', Sales: 'edit' });
    expect(cashier).toMatchObject({ requires_module: 'Retail', pos_mode: true });
    expect(cashier.permissions).toMatchObject({ Retail: 'edit', Sales: 'edit', Inventory: 'none', Purchases: 'none', Reports: 'none' });
  });
  it('adding the standard titles twice changes nothing', async () => {
    const n = async () => (await owner.query(`SELECT count(*)::int AS n FROM client_roles WHERE firm_id = $1 AND name = 'Retail cashier'`, [f.firmId])).rows[0].n;
    expect(await n()).toBe(1);
    await owner.query('SELECT add_default_client_roles($1)', [f.firmId]);
    expect(await n()).toBe(1);
  });
});
