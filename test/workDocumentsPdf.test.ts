// The working documents as server-made PDFs (src/pdf/workDocuments.ts, src/books/documentPdf.ts): a supplier bill, a goods received note, a goods delivered
// note and a gate pass, English and Arabic on one page, so a phone can save them.
import { describe, it, expect, beforeAll } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as I from '../src/books/inventoryService.js';
import * as G from '../src/books/gateService.js';
import { purchaseDocumentPdf, stockNotePdf, gatePassPdf } from '../src/books/documentPdf.js';

async function texts(bytes: Uint8Array): Promise<string[]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, isEvalSupported: false }).promise;
  const out: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) out.push((await (await doc.getPage(i)).getTextContent()).items.map((it: any) => it.str).join(' ').replace(/\s+/g, ' '));
  return out;
}

let f: Fixture, security: string, supplier: string, customer: string, steel: string, bill: string, draftBill: string, grn: string, gdn: string, visit: string;

beforeAll(async () => {
  f = await seed();
  for (const [code, name, type] of [['1200', 'Input VAT', 'asset'], ['1300', 'Inventory', 'asset'], ['2000', 'Payables', 'liability'], ['2050', 'Goods received not yet billed', 'liability'],
    ['3000', 'Owner', 'equity'], ['1100', 'Receivables', 'asset']] as const) await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [f.a.id, code, name, type]);
  steel = await as(f.staff, (db) => I.saveItem(db, f.a.id, { sku: 'ST-12', name: 'Steel beam 12m', unit: 'pcs', salePrice: '650.00' }));
  supplier = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Najd Wholesale', vatNumber: '300055555500003' }));
  customer = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isCustomer: true, name: 'Gulf Steel' }));
  const mkBill = () => as(f.a.clientAccountant, (db) => S.saveDraft(db, f.a.id, { type: 'bill', contactId: supplier, issueDate: '2026-11-01', dueDate: '2026-11-30', reference: 'SUP-8841',
    lines: [{ description: 'Office rent, November', quantity: '1', unitPrice: '2000.00', accountId: f.a.rent, vatCode: 'standard' }] }));
  bill = await mkBill(); await as(f.a.clientAccountant, (db) => S.issueDocument(db, bill));
  draftBill = await mkBill();
  await as(f.a.clientAccountant, async (db) => { const id = await I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-03-01', contactId: supplier, lines: [{ itemId: steel, quantity: '50', unitCost: '400.00' }] }); await I.postNote(db, id); });
  // the truck is registered at the gate: a user with the Security title
  await owner.query('SELECT add_default_client_roles($1)', [f.firmId]);
  const secRole = (await owner.query(`SELECT id FROM client_roles WHERE firm_id = $1 AND name = 'Security'`, [f.firmId])).rows[0].id as string;
  security = (await owner.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', 'Gate Security', $2, 'x') RETURNING id`, [f.firmId, `gate.security.${Date.now()}@example.com`])).rows[0].id as string;
  await owner.query(`INSERT INTO memberships (user_id, company_id, role, client_role_id) VALUES ($1, $2, 'client_accountant', $3)`, [security, f.a.id, secRole]);
  visit = await as(security, (db) => G.registerVisit(db, f.a.id, { truckNumber: 'SK 1234', truckType: 'Flatbed', driverName: 'Imran Khan', driverIdNumber: '2412345678', driverPhone: '0501234567', transporter: 'Najd Transport' }));
  grn = await as(f.a.clientAccountant, async (db) => { const id = await I.saveNoteDraft(db, f.a.id, { type: 'grn', date: '2026-03-10', contactId: supplier, gateVisitId: visit, lines: [{ itemId: steel, quantity: '5', unitCost: '400.00' }] }); await I.postNote(db, id); return id; });
  gdn = await as(f.a.clientAccountant, async (db) => { const id = await I.saveNoteDraft(db, f.a.id, { type: 'gdn', date: '2026-03-11', contactId: customer, lines: [{ itemId: steel, quantity: '2' }] }); await I.postNote(db, id); return id; });
});

describe('a supplier bill', () => {
  it('carries the supplier, their invoice number, the line and the totals with VAT', async () => {
    const r = await as(f.a.clientAccountant, (db) => purchaseDocumentPdf(db, bill));
    expect(r.fileName).toMatch(/^bill-.*\.pdf$/);
    const t = (await texts(r.bytes)).join(' ');
    expect(t).toContain('Supplier Bill'); expect(t).toMatch(/[\u0600-\u06FF]{3,}/); expect(t).toContain('Najd Wholesale'); expect(t).toContain('SUP-8841');
    expect(t).toContain('Office rent, November'); expect(t).toContain('2,000.00'); expect(t).toContain('300.00'); expect(t).toContain('2,300.00'); expect(t).toContain('Amount due');
  });
  it('a draft prints too, marked as a draft', async () => {
    const r = await as(f.a.clientAccountant, (db) => purchaseDocumentPdf(db, draftBill));
    const t = (await texts(r.bytes)).join(' ');
    expect(t).toContain('DRAFT');
    expect((await PDFDocument.load(r.bytes)).getPageCount()).toBe(1);
  });
  it('a sales document is not a purchase document', async () => {
    const sale = await as(f.staff, async (db) => { const id = await S.saveDraft(db, f.a.id, { type: 'invoice', contactId: customer, issueDate: '2026-11-03', lines: [{ description: 'Service', quantity: '1', unitPrice: '100.00', accountId: f.a.sales, vatCode: 'standard' }] }); return id; });
    await expect(as(f.staff, (db) => purchaseDocumentPdf(db, sale))).rejects.toThrow(/own PDF/);
  });
});

describe('goods notes', () => {
  it('the goods received note has the supplier, the gate pass, the unit cost and the value', async () => {
    const r = await as(f.a.clientAccountant, (db) => stockNotePdf(db, grn));
    const t = (await texts(r.bytes)).join(' ');
    expect(t).toContain('Goods Received Note'); expect(t).toMatch(/[\u0600-\u06FF]{3,}/); expect(t).toContain('Najd Wholesale'); expect(t).toContain('ST-12'); expect(t).toContain('Steel beam 12m');
    expect(t).toContain('400.00'); expect(t).toContain('2,000.00'); expect(t).toContain('SK 1234'); expect(t).toContain('Imran Khan');
  });
  it('the goods delivered note has no unit cost column, and a restaurant calls its receipt Materials Received', async () => {
    const r = await as(f.a.clientAccountant, (db) => stockNotePdf(db, gdn));
    const t = (await texts(r.bytes)).join(' ');
    expect(t).toContain('Goods Delivery Note'); expect(t).toContain('Gulf Steel'); expect(t).not.toContain('Unit cost');
    const m = await as(f.a.clientAccountant, (db) => stockNotePdf(db, grn, { restaurant: true }));
    expect((await texts(m.bytes)).join(' ')).toContain('Materials Received');
  });
});

describe('the gate pass', () => {
  it('names the truck and driver, the state and the goods notes on the visit', async () => {
    const r = await as(f.a.clientAccountant, (db) => gatePassPdf(db, visit));
    const t = (await texts(r.bytes)).join(' ');
    expect(t).toContain('Gate Pass'); expect(t).toMatch(/[\u0600-\u06FF]{3,}/); expect(t).toContain('SK 1234'); expect(t).toContain('Imran Khan'); expect(t).toContain('2412345678'); expect(t).toContain('Najd Transport');
    expect(t).toContain('Goods Received Note'); expect(t).toContain('Inside');
    expect((await PDFDocument.load(r.bytes)).getPageCount()).toBe(1);
  });
});
