// Oman e-invoicing in the books (0188): settings, checking, sending, retrying, the pay-as-you-use count, and proof that Saudi and ZATCA are untouched.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { as, owner, seed, type Fixture, type Company } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as O from '../src/books/omanService.js';
import { TestProvider } from '../src/einvoice/oman/provider.js';
import { isUuidV4or5, isUuidV5 } from '../src/einvoice/oman/uuid.js';

let f: Fixture;
let customer: string;
const A = () => f.a.id;

async function need(co: Company, code: string, name: string, type: string) {
  const found = await owner.query('SELECT id FROM accounts WHERE company_id = $1 AND code = $2', [co.id, code]);
  if (found.rows[0]) return found.rows[0].id as string;
  return (await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) RETURNING id', [co.id, code, name, type])).rows[0].id as string;
}
const issued = (date: string, unitPrice = '10.00', quantity = '2') => as(f.staff, async (db) => {
  const id = await S.saveDraft(db, A(), { type: 'invoice', contactId: customer, issueDate: date, dueDate: date,
    lines: [{ description: 'Packing tape', quantity, unitPrice, accountId: f.a.sales, vatCode: 'standard' as const }] as never });
  await S.issueDocument(db, id);
  return id;
});
/** The company with and without a VAT number (the books refuse a registered company with none, so it is unregistered at 0% in between). */
const setVat = (on: boolean) => owner.query(on ? `UPDATE companies SET vat_status = 'registered', vat_number = 'OM1234567', vat_rate = 5 WHERE id = $1`
  : `UPDATE companies SET vat_status = 'unregistered', vat_number = NULL, vat_rate = 0 WHERE id = $1`, [A()]);
const rowOf = async (docId: string) => (await owner.query('SELECT * FROM oman_einvoices WHERE document_id = $1', [docId])).rows[0];

beforeAll(async () => {
  f = await seed();
  await need(f.a, '1100', 'Accounts receivable', 'asset');
  await need(f.a, '1200', 'Input VAT', 'asset');
  await need(f.a, '2000', 'Accounts payable', 'liability');
  await need(f.a, '4951', 'Realised exchange gains and losses', 'income');
  await need(f.a, '3000', "Owner's equity", 'equity');
  await owner.query(`UPDATE companies SET country = 'OM', currency = 'OMR', vat_rate = 5, vat_number = 'OM1234567', cr_number = '1234567', city = 'Muscat' WHERE id = $1`, [A()]);
  customer = await as(f.staff, (db) => S.saveContact(db, A(), { isCustomer: true, name: 'Gulf Supplies SAOC', country: 'OM', vatNumber: 'OM7654321', paymentTermsDays: 0 }));
});
afterAll(() => { O.setProvider(new TestProvider()); O.setClock(() => new Date()); });

describe('Oman settings', () => {
  it('a Saudi company cannot use it, in the service or in the database', async () => {
    await expect(as(f.partner, (db) => O.saveSettings(db, f.b.id, { enabled: true }))).rejects.toThrow(/only for companies in Oman/);
    await expect(owner.query('INSERT INTO oman_einvoice_settings (company_id, enabled) VALUES ($1, true)', [f.b.id])).rejects.toThrow(/only for companies in Oman/);
    expect((await as(f.partner, (db) => O.getSettings(db, f.b.id))).isOman).toBe(false);
  });
  it('only the Administrator (the partner) changes them, and the books team reads them', async () => {
    await expect(as(f.staff, (db) => O.saveSettings(db, A(), { enabled: true }))).rejects.toThrow();
    expect((await as(f.staff, (db) => O.getSettings(db, A()))).enabled).toBe(false);
  });
  it('switching on needs the VAT number; a real mode is refused until a provider is connected; the seller UUID is made once', async () => {
    await setVat(false);
    await expect(as(f.partner, (db) => O.saveSettings(db, A(), { enabled: true }))).rejects.toThrow(/VAT number/);
    await setVat(true);
    await expect(as(f.partner, (db) => O.saveSettings(db, A(), { enabled: true, mode: 'production' }))).rejects.toThrow(/only test mode/);
    await expect(as(f.partner, (db) => O.saveSettings(db, A(), { peppolScheme: '0000' }))).rejects.toThrow(/both the Peppol scheme and the Peppol id/);
    const s = await as(f.partner, (db) => O.saveSettings(db, A(), { enabled: true, startDate: '2026-01-01', peppolScheme: '0000', peppolId: 'OM1234567' }));
    expect(s.enabled).toBe(true); expect(isUuidV4or5(s.sellerUuid!)).toBe(true); expect(s.startDate).toBe('2026-01-01');
    const again = await as(f.partner, (db) => O.saveSettings(db, A(), { peppolId: 'OM1234568' }));
    expect(again.sellerUuid).toBe(s.sellerUuid);
  });
  it('a company switched on with no start date gets today (Muscat), so nothing issued before go-live is sent', async () => {
    O.setClock(() => new Date('2026-06-15T21:30:00Z'));      // 01:30 on the 16th in Muscat
    await owner.query('DELETE FROM oman_einvoice_settings WHERE company_id = $1', [A()]);
    const s = await as(f.partner, (db) => O.saveSettings(db, A(), { enabled: true, startDate: null, peppolScheme: '0000', peppolId: 'OM1234567' }));
    O.setClock(() => new Date());
    expect(s.startDate).toBe('2026-06-16');
    await owner.query(`UPDATE oman_einvoice_settings SET start_date = '2026-01-01' WHERE company_id = $1`, [A()]);
  });
  it('sending before it is switched on is refused', async () => {
    await owner.query('UPDATE oman_einvoice_settings SET enabled = false WHERE company_id = $1', [A()]);
    const id = await issued('2026-03-10');
    await expect(as(f.staff, (db) => O.submitDocument(db, A(), id))).rejects.toThrow(/switched off/);
    await owner.query('UPDATE oman_einvoice_settings SET enabled = true WHERE company_id = $1', [A()]);
  });
});

describe('Oman sending', () => {
  it('checks, builds in Muscat time, sends, and is accepted by the test provider; the file totals agree with the books', async () => {
    const id = await issued('2026-03-11');
    const r = await as(f.staff, (db) => O.submitDocument(db, A(), id));
    expect(r.status).toBe('accepted'); expect(r.attempts).toBe(1); expect(isUuidV5(r.uuid)).toBe(true); expect(r.submittedAt).not.toBeNull();
    const row = await rowOf(id);
    expect(row.xml).toContain('urn:peppol:pint:billing-1@om-1');
    const books = (await owner.query('SELECT gross_total::text AS g, issued_at FROM documents WHERE id = $1', [id])).rows[0];
    expect(row.xml).toContain(`<cbc:PayableAmount currencyID="OMR">${books.g}</cbc:PayableAmount>`);   // 20.00 + 5% = 21.00
    const t = new Date(new Date(books.issued_at).getTime() + 4 * 3600_000).toISOString().slice(11, 19);
    expect(row.xml).toContain(`<cbc:IssueTime>${t}</cbc:IssueTime>`);
  });
  it('sending again does not make a second record or a second attempt', async () => {
    const id = await issued('2026-03-12');
    const a = await as(f.staff, (db) => O.submitDocument(db, A(), id));
    const b = await as(f.staff, (db) => O.submitDocument(db, A(), id));
    expect(b.id).toBe(a.id); expect(b.attempts).toBe(1);
    expect((await owner.query('SELECT count(*)::int AS n FROM oman_einvoices WHERE document_id = $1', [id])).rows[0].n).toBe(1);
  });
  it('an invoice dated before the start date is not sent', async () => {
    const id = await issued('2025-12-20');
    await expect(as(f.staff, (db) => O.submitDocument(db, A(), id))).rejects.toThrow(/before the Oman e-invoicing start date/);
    expect(await rowOf(id)).toBeUndefined();
  });
  it('a provider that cannot be reached is retried from the stored file, then accepted', async () => {
    const id = await issued('2026-03-13');
    O.setProvider(new TestProvider({ unreachable: true }));
    const r = await as(f.staff, (db) => O.submitDocument(db, A(), id));
    expect(r.status).toBe('unreachable'); expect(r.attempts).toBe(1); expect(r.nextAttemptAt).not.toBeNull();
    O.setProvider(new TestProvider());
    expect((await as(f.staff, (db) => O.retryDue(db, A()))).tried).toBe(0);            // not due yet
    O.setClock(() => new Date(Date.now() + 3600_000));
    const t = await as(f.staff, (db) => O.retryDue(db, A()));
    O.setClock(() => new Date());
    expect(t.accepted).toBeGreaterThanOrEqual(1);
    expect((await rowOf(id)).status).toBe('accepted'); expect((await rowOf(id)).attempts).toBe(2);
  });
  it('a refusal is kept with the provider\'s words, and nothing is lost', async () => {
    const id = await issued('2026-03-14');
    const num = (await owner.query('SELECT number FROM documents WHERE id = $1', [id])).rows[0].number as string;
    O.setProvider(new TestProvider({ reject: [num] }));
    const r = await as(f.staff, (db) => O.submitDocument(db, A(), id));
    O.setProvider(new TestProvider());
    expect(r.status).toBe('rejected'); expect(r.lastError).toMatch(/Refused on purpose/); expect(r.messages.length).toBeGreaterThan(0);
  });
  it('when our own checks find an error nothing is sent and the findings are written down', async () => {
    const id = await issued('2026-03-15');
    await setVat(false);
    let r; try { r = await as(f.staff, (db) => O.submitDocument(db, A(), id)); } finally { await setVat(true); }
    expect(r.status).toBe('rejected'); expect(r.attempts).toBe(0); expect(r.submittedAt).toBeNull();
    expect(r.findings.some((x) => x.rule === 'IBR-005' && x.fix.length > 5)).toBe(true);
    const fixed = await as(f.staff, (db) => O.submitDocument(db, A(), id));              // the VAT number is back: fix and send again
    expect(fixed.status).toBe('accepted'); expect(fixed.id).toBe(r.id);
  });
  it('send-pending sends the invoices that have no record, once', async () => {
    const id = await issued('2026-03-16');
    const r = await as(f.staff, (db) => O.sendPending(db, A()));
    expect(r.accepted).toBeGreaterThanOrEqual(1);
    expect((await rowOf(id)).status).toBe('accepted');
    expect((await as(f.staff, (db) => O.sendPending(db, A()))).sent).toBe(0);
  });
  it('only the books team sends; a reviewer is refused', async () => {
    const id = await issued('2026-03-17');
    await expect(as(f.reviewer, (db) => O.submitDocument(db, A(), id))).rejects.toThrow(/books team/);
  });
  it('another company\'s document cannot be sent through this one', async () => {
    const id = await issued('2026-03-18');
    await expect(as(f.partner, (db) => O.submitDocument(db, f.b.id, id))).rejects.toThrow();
    expect(await as(f.partner, (db) => O.list(db, f.b.id))).toEqual([]);
  });
});

describe('Oman test invoice and pay-as-you-use count', () => {
  it('the Administrator sends a private test invoice that is not counted for billing and is no document', async () => {
    const before = (await as(f.partner, (db) => O.overview(db, A()))).usage.reduce((n, u) => n + u.n, 0);
    const t = await as(f.partner, (db) => O.sendTest(db, A()));
    expect(t.isTest).toBe(true); expect(t.documentId).toBeNull(); expect(t.status).toBe('accepted'); expect(t.number).toMatch(/^TEST-\d{4}$/);
    const o = await as(f.partner, (db) => O.overview(db, A()));
    expect(o.usage.reduce((n, u) => n + u.n, 0)).toBe(before);
    expect(o.tests[0]!.number).toBe(t.number);
    expect((await as(f.staff, (db) => O.list(db, A()))).every((r) => !r.isTest)).toBe(true);
  });
  it('the count is invoices ACCEPTED, per month and mode, and the status numbers add up', async () => {
    const o = await as(f.partner, (db) => O.overview(db, A()));
    const acceptedNow = (await owner.query(`SELECT count(*)::int AS n FROM oman_einvoices WHERE company_id = $1 AND NOT is_test AND status = 'accepted'`, [A()])).rows[0].n;
    expect(o.usage.reduce((n, u) => n + u.n, 0)).toBe(acceptedNow);
    expect(o.usage.every((u) => u.mode === 'test' && /^\d{4}-\d{2}$/.test(u.month))).toBe(true);
    expect(o.counts.accepted).toBe(acceptedNow);
  });
  it('an accepted record can be neither deleted nor changed, and its identity is fixed', async () => {
    const r = (await owner.query(`SELECT id FROM oman_einvoices WHERE company_id = $1 AND status = 'accepted' AND NOT is_test LIMIT 1`, [A()])).rows[0];
    await expect(owner.query('DELETE FROM oman_einvoices WHERE id = $1', [r.id])).rejects.toThrow(/cannot be deleted/);
    await expect(owner.query(`UPDATE oman_einvoices SET status = 'rejected' WHERE id = $1`, [r.id])).rejects.toThrow(/stays accepted/);
    await expect(owner.query(`UPDATE oman_einvoices SET number = 'X' WHERE id = $1`, [r.id])).rejects.toThrow(/cannot be changed/);
  });
});

describe('Saudi and ZATCA are untouched', () => {
  it('nothing Oman did created a ZATCA record or setting', async () => {
    expect((await owner.query('SELECT count(*)::int AS n FROM einvoices WHERE company_id = $1', [A()])).rows[0].n).toBe(0);
    expect((await owner.query('SELECT count(*)::int AS n FROM einvoice_devices WHERE company_id = $1', [A()])).rows[0].n).toBe(0);
    expect((await owner.query('SELECT count(*)::int AS n FROM einvoice_settings WHERE company_id = $1', [A()])).rows[0].n).toBe(0);
  });
  it('a Saudi company has no Oman record at all, and cannot get one', async () => {
    expect((await owner.query('SELECT count(*)::int AS n FROM oman_einvoices WHERE company_id = $1', [f.b.id])).rows[0].n).toBe(0);
    expect((await owner.query('SELECT count(*)::int AS n FROM oman_einvoice_settings WHERE company_id = $1', [f.b.id])).rows[0].n).toBe(0);
    await expect(as(f.partner, (db) => O.sendTest(db, f.b.id))).rejects.toThrow(/only for companies in Oman/);
  });
  it('no ZATCA or books file imports the Oman code, and issuing does not call it', () => {
    for (const file of ['src/books/einvoiceService.ts', 'src/api/einvoice.ts', 'src/books/documentsService.ts', 'src/books/einvoiceMonitor.ts', 'src/einvoice/zatca/ubl.ts', 'src/einvoice/zatca/xml.ts', 'src/einvoice/zatca/api.ts', 'src/einvoice/zatca/crypto.ts']) {
      expect(/from '[^']*oman/i.test(readFileSync(file, 'utf8')), file).toBe(false);
    }
    expect(/oman/i.test(readFileSync('src/einvoice/zatca/ubl.ts', 'utf8'))).toBe(false);
  });
  it('the Oman code reads ZATCA code only through the read-only invoice loader and the shared XML helpers', () => {
    const imports = [...readFileSync('src/books/omanService.ts', 'utf8').matchAll(/from '([^']*einvoice[^']*)'/g)].map((m) => m[1]);
    expect(imports.filter((i) => /einvoiceService/.test(i!))).toHaveLength(1);
    expect(readFileSync('src/books/omanService.ts', 'utf8')).toMatch(/import \{ invoiceData \} from '\.\/einvoiceService\.js'/);
  });
});
