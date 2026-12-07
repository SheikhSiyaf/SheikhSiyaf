// The customer portal is an extra module a company can buy: the website's order hand-over accepts it, the menu shows it only to a company that has it,
// and every company that existed before keeps it (migration 0127).
import { describe, it, expect } from 'vitest';
import { cleanSelection } from '../src/books/orderIntent.js';
import { OPTIONAL_MODULES, SELLABLE_MODULES } from '../src/books/modules.js';
import { owner } from './helpers.js';
import { navFor } from '../web/src/books/nav.ts';

describe('Portal as an extra module', () => {
  it('is optional and for sale, and the website order hand-over keeps it', () => {
    expect(OPTIONAL_MODULES).toContain('Portal');
    expect(SELLABLE_MODULES).toContain('Portal');
    expect(cleanSelection({ modules: 'Inventory,Portal,Manpower,Warehouse' }).modules).toEqual(['Inventory', 'Manpower', 'Portal']);
  });
  it('the menu lists Portal only for a company that has it', () => {
    expect(navFor(['Inventory']).map((m) => m.key)).not.toContain('Portal');
    expect(navFor(['Inventory', 'Portal']).map((m) => m.key)).toContain('Portal');
  });
  it('the database accepts Portal in a company\'s modules', async () => {
    const id = (await owner.query(`SELECT id FROM companies LIMIT 1`)).rows[0]?.id;
    if (!id) return;
    const before = (await owner.query(`SELECT modules FROM companies WHERE id = $1`, [id])).rows[0].modules as string[];
    await owner.query(`UPDATE companies SET modules = array_append(array_remove(modules, 'Portal'), 'Portal') WHERE id = $1`, [id]);
    await owner.query(`UPDATE companies SET modules = $2 WHERE id = $1`, [id, before]);
  });
});
