// ZATCA Production for every Saudi company at once (db/migrations/0115). Only the platform owner; allowing is only the second gate (the host switch and the
// company's own device connection remain); nothing here calls ZATCA.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as E from '../src/books/einvoiceService.js';

let f: Fixture;
const allowedOf = async (id: string) => (await owner.query('SELECT production_allowed AS p FROM einvoice_settings WHERE company_id = $1', [id])).rows[0]?.p ?? false;
beforeAll(async () => { f = await seed(); });

describe('allow Production for all Saudi companies', () => {
  it('everyone starts without it; the owner allows all with one action; the counts show it', async () => {
    const before = await as(f.platformOwner, (db) => E.productionOverview(db));
    expect(before.allowed).toBe(0);
    expect(before.companies).toBeGreaterThan(0);
    const n = await as(f.platformOwner, (db) => E.setProductionAllowedForAll(db, true));
    expect(n).toBe(before.companies);
    expect(await allowedOf(f.a.id)).toBe(true);
    expect(await allowedOf(f.b.id)).toBe(true);
    expect((await as(f.platformOwner, (db) => E.productionOverview(db))).allowed).toBe(before.companies);
  });
  it('it can be stopped for all, or for one company, and a second run changes nothing more', async () => {
    await as(f.platformOwner, (db) => E.setProductionAllowedForAll(db, false));
    expect(await allowedOf(f.a.id)).toBe(false);
    await as(f.platformOwner, (db) => E.setProductionAllowed(db, f.a.id, true));
    expect(await allowedOf(f.a.id)).toBe(true);
    expect(await allowedOf(f.b.id)).toBe(false);
    await as(f.platformOwner, (db) => E.setProductionAllowedForAll(db, false));
    expect(await allowedOf(f.a.id)).toBe(false);
  });
  it('the host switch still decides: with it off, an allowed company still cannot connect to Production', async () => {
    await as(f.platformOwner, (db) => E.setProductionAllowedForAll(db, true));
    expect(E.productionAllowed()).toBe(false);     // the test host has ZATCA_PRODUCTION off
    expect(await as(f.partner, (db) => E.productionAllowedFor(db, f.a.id))).toBe(false);
    await as(f.platformOwner, (db) => E.setProductionAllowedForAll(db, false));
  });
  it('nobody else can do it, and the changes are in the audit log', async () => {
    for (const who of [f.partner, f.staff, f.a.clientAccountant, f.a.clientViewer]) {
      await expect(as(who, (db) => E.setProductionAllowedForAll(db, true))).rejects.toThrow(/platform owner/);
      await expect(as(who, (db) => E.productionOverview(db))).rejects.toThrow(/platform owner/);
    }
    expect(await allowedOf(f.a.id)).toBe(false);
    expect((await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE table_name = 'einvoice_settings' AND company_id = $1`, [f.a.id])).rows[0].n).toBeGreaterThan(0);
  });
});
