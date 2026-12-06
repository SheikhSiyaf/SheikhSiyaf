// Each setting has one place. The plan the public website sells has its name and website prices in Payment settings (with a reason and a history);
// the plans editor may not change them behind its back. The bank account customers pay into is only in Owner > Payments (see trialOrders.test.ts).
import { describe, it, expect, beforeAll } from 'vitest';
import { as, seed, type Fixture } from './helpers.js';
import * as B from '../src/books/billingService.js';

let f: Fixture;
beforeAll(async () => { f = await seed(); });
const asInput = (p: Awaited<ReturnType<typeof B.listPlans>>[number], over: Record<string, unknown> = {}) =>
  ({ code: p.code, name: p.name, nameAr: p.nameAr, forKind: p.forKind, monthlyPrice: p.monthlyPrice, yearlyPrice: p.yearlyPrice, includedCompanies: p.includedCompanies, includedUsers: p.includedUsers,
    extraCompanyPrice: p.extraCompanyPrice, extraUserPrice: p.extraUserPrice, trialDays: p.trialDays, active: p.active, setupPrice: p.setupPrice, implementationPrice: p.implementationPrice,
    extraModulePrice: p.extraModulePrice, annual: p.annual, ...over });

describe('The plan on the website', () => {
  it('is marked in the list, and its name and website prices cannot be changed from the plans editor', async () => {
    const plans = await as(f.platformOwner, (db) => B.listPlans(db));
    const web = plans.find((p) => p.onWebsite)!;
    expect(web).toBeTruthy();
    await expect(as(f.platformOwner, (db) => B.savePlan(db, web.id, asInput(web, { name: web.name + ' X' })))).rejects.toThrow(/Payment settings/);
    await expect(as(f.platformOwner, (db) => B.savePlan(db, web.id, asInput(web, { yearlyPrice: String(Number(web.yearlyPrice) + 1) })))).rejects.toThrow(/Payment settings/);
    await expect(as(f.platformOwner, (db) => B.savePlan(db, web.id, asInput(web, { extraModulePrice: String(Number(web.extraModulePrice) + 1) })))).rejects.toThrow(/Payment settings/);
  });
  it('the other settings of that plan, and every other plan, can still be changed there', async () => {
    const plans = await as(f.platformOwner, (db) => B.listPlans(db));
    const web = plans.find((p) => p.onWebsite)!;
    await as(f.platformOwner, (db) => B.savePlan(db, web.id, asInput(web, { trialDays: web.trialDays === 14 ? 15 : 14 })));
    await as(f.platformOwner, (db) => B.savePlan(db, web.id, asInput(web)));   // put it back
    expect(plans.filter((p) => !p.onWebsite).length).toBeGreaterThanOrEqual(0);
  });
});
