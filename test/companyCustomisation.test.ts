// Customising a company (db/migrations/0114): defaults for new document lines, and the modules left out of the menu.
// Only the company administrator writes; another company reads nothing; an account or cost centre of another company is refused.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as D from '../src/books/companyDocsService.js';

let f: Fixture;
const admin = <T>(fn: (db: Parameters<Parameters<typeof as>[1]>[0]) => Promise<T>) => as(f.partner, fn);
const viewer = <T>(fn: (db: Parameters<Parameters<typeof as>[1]>[0]) => Promise<T>) => as(f.a.clientViewer, fn);
const typeOf = async (t: string) => (await admin((db) => D.getDocSettings(db, f.a.id))).types.find((x) => x.docType === t)!;

beforeAll(async () => { f = await seed(); });

describe('defaults for a new document line', () => {
  it('start empty, then keep the account, cost centre and VAT treatment chosen; other settings of the type are kept', async () => {
    expect(await typeOf('tax_invoice')).toMatchObject({ defaultAccountId: null, defaultCostCentreId: null, defaultVatCode: null });
    await admin((db) => D.saveDocSetting(db, f.a.id, 'tax_invoice', { paymentTermsDays: 15, notesEn: 'Thanks', defaultAccountId: f.a.sales, defaultCostCentreId: f.a.headOffice, defaultVatCode: 'zero' }));
    expect(await typeOf('tax_invoice')).toMatchObject({ paymentTermsDays: 15, notesEn: 'Thanks', defaultAccountId: f.a.sales, defaultCostCentreId: f.a.headOffice, defaultVatCode: 'zero' });
    // a later save that does not mention them leaves them alone; null clears one
    await admin((db) => D.saveDocSetting(db, f.a.id, 'tax_invoice', { paymentTermsDays: 15, notesEn: 'Thanks' }));
    expect(await typeOf('tax_invoice')).toMatchObject({ defaultAccountId: f.a.sales, defaultVatCode: 'zero' });
    await admin((db) => D.saveDocSetting(db, f.a.id, 'tax_invoice', { defaultCostCentreId: null, defaultVatCode: '' }));
    expect(await typeOf('tax_invoice')).toMatchObject({ defaultAccountId: f.a.sales, defaultCostCentreId: null, defaultVatCode: null });
  });
  it('refuse a made-up VAT treatment, a text that is not an id, and another company\'s account or cost centre', async () => {
    await expect(admin((db) => D.saveDocSetting(db, f.a.id, 'purchase_order', { defaultVatCode: 'free' }))).rejects.toThrow(/VAT treatment/);
    await expect(admin((db) => D.saveDocSetting(db, f.a.id, 'purchase_order', { defaultAccountId: 'rent' }))).rejects.toThrow(/Choose from the list/);
    await expect(admin((db) => D.saveDocSetting(db, f.a.id, 'purchase_order', { defaultAccountId: f.b.sales }))).rejects.toThrow();
    await expect(admin((db) => D.saveDocSetting(db, f.a.id, 'purchase_order', { defaultCostCentreId: f.b.headOffice }))).rejects.toThrow();
    expect(await typeOf('purchase_order')).toMatchObject({ defaultAccountId: null, defaultCostCentreId: null });
  });
  it('the database refuses another company\'s account even when written directly', async () => {
    await expect(owner.query(`INSERT INTO company_document_settings (company_id, doc_type, default_account_id) VALUES ($1, 'quotation', $2)`, [f.a.id, f.b.sales])).rejects.toThrow(/different company/);
  });
  it('only the administrator saves them', async () => {
    await expect(viewer((db) => D.saveDocSetting(db, f.a.id, 'tax_invoice', { defaultVatCode: 'standard' }))).rejects.toThrow();
    await expect(as(f.b.clientAccountant, (db) => D.saveDocSetting(db, f.a.id, 'tax_invoice', { defaultVatCode: 'standard' }))).rejects.toThrow();
    expect((await typeOf('tax_invoice')).defaultVatCode).toBeNull();
  });
});

describe('the modules left out of the menu', () => {
  it('start with none; the administrator picks some; duplicates collapse; picking none brings them back', async () => {
    expect((await admin((db) => D.getMenu(db, f.a.id))).hiddenModules).toEqual([]);
    await admin((db) => D.saveMenu(db, f.a.id, { hiddenModules: ['CRM', 'Rooms', 'CRM'] }));
    expect((await admin((db) => D.getMenu(db, f.a.id))).hiddenModules).toEqual(['CRM', 'Rooms']);
    await admin((db) => D.saveMenu(db, f.a.id, { hiddenModules: [] }));
    expect((await admin((db) => D.getMenu(db, f.a.id))).hiddenModules).toEqual([]);
  });
  it('lists the core modules always, and an optional module only when the company has switched it on; what was hidden stays hidden', async () => {
    const was = (await owner.query('SELECT modules FROM companies WHERE id = $1', [f.a.id])).rows[0].modules as string[];
    try {
      await owner.query(`UPDATE companies SET modules = array_remove(array_remove(modules, 'Logistics'), 'Rentals') WHERE id = $1`, [f.a.id]);
      let menu = await admin((db) => D.getMenu(db, f.a.id));
      expect(menu.hideable).toContain('Sales');                                   // core: always
      expect(menu.hideable).toContain('Reports');
      expect(menu.hideable).not.toContain('Logistics');                           // not bought: not offered
      expect(menu.hideable).not.toContain('Rentals');
      await owner.query(`UPDATE companies SET modules = array_append(modules, 'Logistics') WHERE id = $1`, [f.a.id]);
      menu = await admin((db) => D.getMenu(db, f.a.id));
      expect(menu.hideable).toContain('Logistics');
      expect(menu.hideable).not.toContain('Rentals');
      // a module hidden earlier is kept in the stored list even while it is not offered
      await admin((db) => D.saveMenu(db, f.a.id, { hiddenModules: ['Rentals'] }));
      expect((await admin((db) => D.getMenu(db, f.a.id))).hiddenModules).toEqual(['Rentals']);
      await admin((db) => D.saveMenu(db, f.a.id, { hiddenModules: [] }));
    } finally {
      await owner.query('UPDATE companies SET modules = $2 WHERE id = $1', [f.a.id, was]);
    }
  });
  it('Home and Settings can never be left out, and a made-up module is refused', async () => {
    await expect(admin((db) => D.saveMenu(db, f.a.id, { hiddenModules: ['Settings'] }))).rejects.toThrow(/Choose from the list/);
    await expect(admin((db) => D.saveMenu(db, f.a.id, { hiddenModules: ['Home'] }))).rejects.toThrow(/Choose from the list/);
    await expect(admin((db) => D.saveMenu(db, f.a.id, { hiddenModules: ['Nonsense'] }))).rejects.toThrow(/Choose from the list/);
    await expect(admin((db) => D.saveMenu(db, f.a.id, { hiddenModules: 'CRM' }))).rejects.toThrow(/Choose from the list/);
    await expect(owner.query(`INSERT INTO company_menu (company_id, hidden_modules) VALUES ($1, ARRAY['Settings'])`, [f.b.id])).rejects.toThrow();   // the database says the same
  });
  it('only the administrator saves it; another company cannot read it; the change is in the audit log', async () => {
    await expect(viewer((db) => D.saveMenu(db, f.a.id, { hiddenModules: ['CRM'] }))).rejects.toThrow();
    await expect(as(f.b.clientAccountant, (db) => D.saveMenu(db, f.a.id, { hiddenModules: ['CRM'] }))).rejects.toThrow();
    await admin((db) => D.saveMenu(db, f.a.id, { hiddenModules: ['Manpower'] }));
    expect((await as(f.b.clientAccountant, (db) => D.getMenu(db, f.a.id))).hiddenModules).toEqual([]);   // row-level security: not theirs
    expect((await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE table_name = 'company_menu' AND company_id = $1`, [f.a.id])).rows[0].n).toBeGreaterThan(0);
  });
});
