// The audit log screen's service (src/books/auditTrailService.ts): each change is told as one plain event, with no amounts,
// only the Administrator and titles with Reports access can read it, and one company never sees another's.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import { describe as describeRow, trail, canSeeAudit, type RawRow } from '../src/books/auditTrailService.js';

let f: Fixture, customer: string, invoiceId: string, lowTitleUser: string, reportsTitleUser: string;
const row = (over: Partial<RawRow>): RawRow => ({ id: '1', at: '2026-12-01T10:00:00Z', user_id: 'u1', table_name: 'documents', row_id: 'd1', action: 'insert', detail: {}, ...over });

beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability']])
    await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [f.a.id, code, name, type]);
  customer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Steel' }));
  invoiceId = await as(f.staff, (db) => S.saveDraft(db, f.a.id, { type: 'invoice', contactId: customer, issueDate: '2026-12-01', lines: [{ description: 'Steel beams', quantity: '1', unitPrice: '12345.67', accountId: f.a.sales, vatCode: 'standard' }] } as never));
  await as(f.staff, (db) => S.issueDocument(db, invoiceId));
  const firm = (await owner.query('SELECT firm_id FROM companies WHERE id = $1', [f.a.id])).rows[0].firm_id;
  const mk = async (name: string, perms: object) => {
    const role = (await owner.query(`INSERT INTO client_roles (firm_id, name, permissions) VALUES ($1, $2, $3) RETURNING id`, [firm, name, JSON.stringify(perms)])).rows[0].id;
    const user = (await owner.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', $2, $3, 'x') RETURNING id`, [firm, name, `${name.replace(/\s/g, '.')}.${Date.now()}@example.com`])).rows[0].id;
    await owner.query(`INSERT INTO memberships (user_id, company_id, role, client_role_id) VALUES ($1, $2, 'client_viewer', $3)`, [user, f.a.id, role]);
    return user as string;
  };
  lowTitleUser = await mk('Store hand', { Inventory: 'edit' });
  reportsTitleUser = await mk('Finance reader', { Reports: 'view' });
});

describe('Telling a change in plain words', () => {
  it('a new draft is created, and issuing it is told as issued', () => {
    expect(describeRow(row({ detail: { row: { type: 'invoice', number: null } } }))).toMatchObject({ kind: 'documents', action: 'created', subject: 'invoice' });
    const e = describeRow(row({ action: 'update', detail: { before: { type: 'invoice', number: 'INV-1', issued_at: null }, after: { type: 'invoice', number: 'INV-1', issued_at: '2026-12-01' } } }));
    expect(e).toMatchObject({ kind: 'documents', action: 'issued', subject: 'invoice', number: 'INV-1' });
  });
  it('a voided credit note and a reversed journal are told as such, and a plain edit says nothing', () => {
    expect(describeRow(row({ action: 'update', detail: { before: { type: 'credit_note', voided_at: null }, after: { type: 'credit_note', voided_at: '2026-12-02' } } }))).toMatchObject({ action: 'voided', subject: 'credit_note' });
    expect(describeRow(row({ table_name: 'journal_entries', action: 'reverse', detail: { after: { memo: 'Wrong month' } } }))).toMatchObject({ kind: 'journals', action: 'reversed', detail: 'Wrong month' });
    expect(describeRow(row({ action: 'update', detail: { before: { type: 'invoice', notes: 'a', issued_at: '2026-12-01' }, after: { type: 'invoice', notes: 'b', issued_at: '2026-12-01' } } }))).toBeNull();
  });
  it('reads the names the audit trigger really writes: issue for a document gaining a status, void for a payment update', () => {
    expect(describeRow(row({ action: 'issue', detail: { before: { type: 'invoice', status: 'draft', issued_at: null }, after: { type: 'invoice', status: 'issued', number: 'INV-7', issued_at: '2026-12-01' } } })))
      .toMatchObject({ kind: 'documents', action: 'issued', subject: 'invoice', number: 'INV-7' });
    expect(describeRow(row({ table_name: 'payments', action: 'void', detail: { before: { direction: 'received', voided_at: null }, after: { direction: 'received', voided_at: '2026-12-03' } } })))
      .toMatchObject({ kind: 'payments', action: 'voided', subject: 'payment_received' });
    expect(describeRow(row({ table_name: 'payments', action: 'void', detail: { before: { direction: 'made', voided_at: null }, after: { direction: 'made', voided_at: null } } }))).toBeNull();
  });
  it('never carries an amount', () => {
    const e = describeRow(row({ action: 'update', detail: { before: { type: 'invoice', total: '1.00', issued_at: null }, after: { type: 'invoice', total: '99999.99', gross: '99999.99', issued_at: '2026-12-01' } } }));
    expect(JSON.stringify(e)).not.toMatch(/99999|total|gross/);
  });
});

describe('The trail from the database', () => {
  it('shows who issued the invoice, for which customer, with its number and no amount', async () => {
    const r = await as(f.staff, (db) => trail(db, f.a.id, { kind: 'documents', action: 'issued' }));
    const e = r.events.find((x) => x.subject === 'invoice' && x.partyId === customer || x.party === 'Gulf Steel');
    expect(e).toBeTruthy();
    expect(e!.userId).toBe(f.staff);
    expect(e!.userName).toBeTruthy();
    expect(e!.number).toBeTruthy();
    expect(JSON.stringify(r)).not.toMatch(/12345/);
  });
  it('filters by person and by date', async () => {
    expect((await as(f.staff, (db) => trail(db, f.a.id, { userId: f.staff }))).events.length).toBeGreaterThan(0);
    expect((await as(f.staff, (db) => trail(db, f.a.id, { from: '2999-01-01' }))).events).toEqual([]);
    await expect(as(f.staff, (db) => trail(db, f.a.id, { from: 'yesterday' }))).rejects.toMatchObject({ status: 400 });
    await expect(as(f.staff, (db) => trail(db, f.a.id, { kind: 'nothing' }))).rejects.toMatchObject({ status: 400 });
  });
  it('another company\'s staff cannot read it', async () => {
    await expect(as(f.staff, (db) => trail(db, f.b.id, {}))).rejects.toMatchObject({ status: 404 });
    // Nothing of company A shows in company B's trail.
    const b = await as(f.partner, (db) => trail(db, f.b.id, {}));
    expect(b.events.some((x) => x.party === 'Gulf Steel')).toBe(false);
  });
});

describe('Who may open it', () => {
  it('the Administrator and a title with Reports access can; another title cannot', async () => {
    expect(await as(f.partner, (db) => canSeeAudit(db, f.a.id))).toBe(true);
    expect(await as(reportsTitleUser, (db) => canSeeAudit(db, f.a.id))).toBe(true);
    expect(await as(lowTitleUser, (db) => canSeeAudit(db, f.a.id))).toBe(false);
    await expect(as(lowTitleUser, (db) => trail(db, f.a.id, {}))).rejects.toMatchObject({ status: 403, key: 'err.auditNoAccess' });
  });
});
