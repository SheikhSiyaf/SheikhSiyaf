// The automatic check after an import: it finds what is wrong and names it, changes nothing, and other companies' data is never looked at.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import { health } from '../src/books/importHealth.js';
import * as S from '../src/books/documentsService.js';
import * as I from '../src/books/inventoryService.js';

let f: Fixture;
beforeAll(async () => {
  f = await seed();
  await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Twin One', country: 'SA', vatNumber: '300000000000003' }));
  await owner.query(`INSERT INTO contacts (company_id, is_customer, name, country, vat_number, status) VALUES ($1, true, 'Twin Two', 'SA', '300000000000003', 'active')`, [f.a.id]);
  await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'NOPRICE-1', name: 'Priceless', unit: 'pcs' } as never));
  await as(f.b.clientAccountant, (db) => S.saveContact(db, f.b.id, { isCustomer: true, name: 'Other Co Twin', country: 'SA', vatNumber: '311111111100003' }));
});

type C = { key: string; ok: boolean; count: number; examples: string[] };
const get = (checks: C[], key: string) => checks.find((c) => c.key === key)!;

describe('import health check', () => {
  it('customers: names the duplicated VAT number, and says the books balance', async () => {
    const { checks } = await as(f.a.clientAccountant, (db) => health(db, f.a.id, 'customers'));
    expect(get(checks, 'imp.h.balanced').ok).toBe(true);
    const dup = get(checks, 'imp.h.dupVat');
    expect(dup.ok).toBe(false);
    expect(dup.examples.join('|')).toContain('Twin One');
    expect(dup.examples.join('|')).toContain('Twin Two');
    expect(dup.examples.join('|')).not.toContain('Other Co');
  });
  it('items: names an item with no price', async () => {
    const { checks } = await as(f.a.clientAccountant, (db) => health(db, f.a.id, 'items'));
    expect(get(checks, 'imp.h.noPrice').examples.join('|')).toContain('Priceless');
  });
  it('a clean company shows every check fine', async () => {
    const { checks } = await as(f.b.clientAccountant, (db) => health(db, f.b.id, 'customers'));
    expect(checks.every((c) => c.ok)).toBe(true);
  });
});
