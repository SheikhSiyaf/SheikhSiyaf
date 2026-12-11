// Invoice fixes found in use: (1) Arabic is not optional on a Saudi tax document: ZATCA requires the visible text in Arabic, so a line with no Arabic gets the
// offline suggestion at issue (what a person typed is never touched); (2) a built-in B2C customer ("walk-in", no VAT number, so a simplified invoice) that every
// company has without creating a contact; companies outside Saudi Arabia and old opening documents are not touched.
import { describe, it, expect, beforeAll } from 'vitest';
import { owner, seed, as, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import { kindFor } from '../src/einvoice/zatca/ubl.js';
import * as E from '../src/books/einvoiceService.js';

let f: Fixture;
let sales: string;
beforeAll(async () => {
  f = await seed();
  // the fixture's chart is small: add the accounts an invoice and a bill post to
  for (const [code, name, type] of [['1000', 'Cash in bank', 'asset'], ['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability'], ['2100', 'Output VAT', 'liability'], ['4000', 'Sales', 'income'], ['5000', 'Rent', 'expense']])
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [f.a.id, code, name, type]);
  sales = (await owner.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '4000'`, [f.a.id])).rows[0].id as string;
});
const AR = /[؀-ۿ]/;
/** A small UAE company the staff member can use (the fixture's own UAE company has no chart). */
async function madeAe(): Promise<string> {
  const c = await owner.connect();
  let co: string;
  try {
    await c.query('BEGIN');
    co = (await c.query(`INSERT INTO companies (firm_id, name, legal_form, address, city, country, currency, timezone, vat_status, vat_rate, cr_number, vat_number, industry, fy_end_month, fy_end_day)
       VALUES ($1, $2, 'LLC', 'Street 1', 'Dubai', 'AE', 'AED', 'Asia/Dubai', 'registered', 5, $3, $4, 'trading', 12, 31) RETURNING id`,
      [f.firmId, `Gulf ${Math.random().toString(36).slice(2, 8)}`, `C${Date.now()}`, `1002${String(Date.now()).slice(-11)}`])).rows[0].id as string;
    const u = (await c.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', 'Client user', $2, 'x') RETURNING id`, [f.firmId, `u-${Math.random().toString(36).slice(2)}@example.com`])).rows[0].id;
    await c.query(`INSERT INTO memberships (user_id, company_id, role) VALUES ($1, $2, 'client_accountant')`, [u, co]);
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  for (const [code, name, type] of [['1000', 'Cash in bank', 'asset'], ['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability'], ['2100', 'Output VAT', 'liability'], ['4000', 'Sales', 'income']])
    await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4)`, [co, code, name, type]);
  await owner.query(`INSERT INTO memberships (user_id, company_id, role) VALUES ($1, $2, 'staff_accountant')`, [f.staff, co]);
  return co;
}
const line = (description: string, descriptionAr?: string) => ({ description, ...(descriptionAr !== undefined ? { descriptionAr } : {}), quantity: '1', unitPrice: '100.00', accountId: sales, vatCode: 'standard' as const });
const arabicOf = async (docId: string, db: { query: (s: string, p?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> } = owner) => (await db.query(`SELECT description_ar FROM document_lines WHERE document_id = $1 ORDER BY line_no`, [docId])).rows.map((r) => r.description_ar as string | null);
const customer = async (name = `Buyer ${Math.random().toString(36).slice(2, 8)}`) => as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name }));

describe('Arabic on a tax document', () => {
  // Saving a draft already suggests Arabic for a line without it. These tests blank the Arabic in the database to stand for any other way a line can arrive
  // empty (an old draft, an API caller, a copy of an old document), then issue: the system must still not let a Saudi tax document out without Arabic.
  const draftThenBlank = async (type: 'invoice' | 'bill', lines: unknown[], blank: (string | null)[]) => {
    const c = type === 'invoice' ? await customer() : await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: `Supplier ${Math.random().toString(36).slice(2, 7)}` }));
    const id = await as(f.staff, (db) => S.saveDraft(db, f.a.id, { type, contactId: c, issueDate: '2026-03-10', lines } as never));
    for (const [i, v] of blank.entries()) await owner.query(`UPDATE document_lines SET description_ar = $3 WHERE document_id = $1 AND line_no = $2`, [id, i + 1, v]);
    return { id, c };
  };
  it('a line with no Arabic gets the suggestion when the invoice is issued, and what a person typed is kept', async () => {
    const { id } = await draftThenBlank('invoice', [line('Steel beams supply and installation'), line('Transport', 'نقل بالشاحنات')], [null, 'نقل بالشاحنات']);
    expect(await arabicOf(id)).toEqual([null, 'نقل بالشاحنات']);            // the draft has a hole
    await as(f.staff, (db) => S.issueDocument(db, id));
    const ar = await arabicOf(id);
    expect(ar[0]).toMatch(AR);                     // filled in
    expect(ar[1]).toBe('نقل بالشاحنات');           // kept exactly
  });
  it('a spaces-only Arabic box counts as no Arabic', async () => {
    const { id } = await draftThenBlank('invoice', [line('Cement bags')], ['   ']);
    await as(f.staff, (db) => S.issueDocument(db, id));
    expect((await arabicOf(id))[0]).toMatch(AR);
  });
  it('a description that is only a number or a code is kept as it is, never left blank', async () => {
    const { id } = await draftThenBlank('invoice', [line('10-2345')], [null]);
    await as(f.staff, (db) => S.issueDocument(db, id));
    const ar = (await arabicOf(id))[0];
    expect(ar && ar.trim().length).toBeGreaterThan(0);
  });
  it('a credit note gets it too', async () => {
    const { id: inv, c } = await draftThenBlank('invoice', [line('Paint buckets')], ['x']);
    await as(f.staff, (db) => S.issueDocument(db, inv));
    const cn = await as(f.staff, (db) => S.saveDraft(db, f.a.id, { type: 'credit_note', contactId: c, originalId: inv, issueDate: '2026-03-12', lines: [line('Paint buckets returned')] } as never));
    await owner.query(`UPDATE document_lines SET description_ar = NULL WHERE document_id = $1`, [cn]);
    await as(f.staff, (db) => S.issueDocument(db, cn));
    expect((await arabicOf(cn))[0]).toMatch(AR);
  });
  it('a bill is not a tax document of ours: its lines are left alone', async () => {
    const exp = (await owner.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '5000'`, [f.a.id])).rows[0].id as string;
    const { id } = await draftThenBlank('bill', [{ description: 'Office rent', quantity: '1', unitPrice: '100.00', accountId: exp, vatCode: 'standard' }], [null]);
    await as(f.staff, (db) => S.issueDocument(db, id));
    expect(await arabicOf(id)).toEqual([null]);
  });
  it('a company outside Saudi Arabia is not touched: its invoice is issued with the Arabic left as it was', async () => {
    const co = await madeAe();
    const sales2 = (await owner.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '4000'`, [co])).rows[0].id as string;
    const c = await as(f.staff, (db) => S.saveContact(db, co, { isCustomer: true, name: 'Dubai buyer' }));
    const id = await as(f.staff, (db) => S.saveDraft(db, co, { type: 'invoice', contactId: c, issueDate: '2026-03-10', lines: [{ description: 'Goods', quantity: '1', unitPrice: '100.00', accountId: sales2, vatCode: 'standard' }] } as never));
    await owner.query(`UPDATE document_lines SET description_ar = NULL WHERE document_id = $1`, [id]);
    await as(f.staff, (db) => S.issueDocument(db, id));
    expect(await arabicOf(id)).toEqual([null]);
  });
});

describe('the built-in B2C customer', () => {
  it('every company gets one walk-in customer on demand, and asking again returns the same one', async () => {
    const a = await as(f.staff, (db) => S.walkInCustomer(db, f.a.id));
    const b = await as(f.staff, (db) => S.walkInCustomer(db, f.a.id));
    expect(b).toBe(a);
    const row = (await owner.query(`SELECT is_customer, is_supplier, vat_number, name, name_ar, is_walk_in, status FROM contacts WHERE id = $1`, [a])).rows[0];
    expect(row).toMatchObject({ is_customer: true, is_supplier: false, vat_number: null, is_walk_in: true, status: 'active' });
    expect(row.name_ar).toMatch(AR);
  });
  it('is one per company and is separate for another company', async () => {
    const a = await as(f.staff, (db) => S.walkInCustomer(db, f.a.id));
    const b = await as(f.partner, (db) => S.walkInCustomer(db, f.b.id));
    expect(b).not.toBe(a);
    expect((await owner.query(`SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND is_walk_in`, [f.a.id])).rows[0].n).toBe(1);
    await expect(owner.query(`INSERT INTO contacts (company_id, is_customer, name, is_walk_in) VALUES ($1, true, 'Second', true)`, [f.a.id])).rejects.toThrow();   // the database allows one
  });
  it('can never carry a VAT number, because a number would turn its invoice into a standard (B2B) one', async () => {
    const a = await as(f.staff, (db) => S.walkInCustomer(db, f.a.id));
    await expect(owner.query(`UPDATE contacts SET vat_number = '300000000000003' WHERE id = $1`, [a])).rejects.toThrow();
  });
  it('an invoice to it is issued with VAT, needs no customer address, and is a simplified invoice for ZATCA', async () => {
    const a = await as(f.staff, (db) => S.walkInCustomer(db, f.a.id));
    const inv = await as(f.staff, async (db) => {
      const d = await S.saveDraft(db, f.a.id, { type: 'invoice', contactId: a, issueDate: '2026-03-10', lines: [line('Retail sale')] });
      await S.issueDocument(db, d);
      return d;
    });
    const r = (await owner.query(`SELECT status, vat_total::text AS vat, gross_total::text AS gross FROM documents WHERE id = $1`, [inv])).rows[0];
    expect(r).toEqual({ status: 'issued', vat: '15.00', gross: '115.00' });
    expect(kindFor(null)).toBe('simplified');
    expect(kindFor({ name: 'x', vatNumber: null } as never)).toBe('simplified');
    // what is really reported: no buyer at all, even when the customer has been renamed
    await owner.query(`UPDATE contacts SET name = 'Retail customers', name_ar = 'عملاء التجزئة' WHERE id = $1`, [a]);
    const data = (await as(f.staff, (db) => E.invoiceData(db, inv, '00000000-0000-4000-8000-000000000001'))).data;
    expect(data.buyer).toBeNull();
    expect(kindFor(data.buyer)).toBe('simplified');
  });
  it('is found again even after it has been archived (it is reactivated, never duplicated)', async () => {
    const a = await as(f.staff, (db) => S.walkInCustomer(db, f.a.id));
    await owner.query(`UPDATE contacts SET status = 'archived' WHERE id = $1`, [a]);
    const again = await as(f.staff, (db) => S.walkInCustomer(db, f.a.id));
    expect(again).toBe(a);
    expect((await owner.query(`SELECT status FROM contacts WHERE id = $1`, [a])).rows[0].status).toBe('active');
  });
});
