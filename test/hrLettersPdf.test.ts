// The salary certificate and the end-of-service settlement statement as server-made PDFs (src/pdf/hrLetters.ts, src/books/documentPdf.ts).
import { describe, it, expect, beforeAll } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as H from '../src/books/hrmService.js';
import * as S from '../src/books/documentsService.js';
import { salaryCertificatePdf, settlementStatementPdf } from '../src/books/documentPdf.js';

async function texts(bytes: Uint8Array): Promise<string[]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, isEvalSupported: false }).promise;
  const out: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) out.push((await (await doc.getPage(i)).getTextContent()).items.map((it: any) => it.str).join(' ').replace(/\s+/g, ' '));
  return out;
}

let f: Fixture, faisal: string, ahmed: string, nobody: string;

beforeAll(async () => {
  f = await seed();
  await owner.query(`UPDATE accounts SET is_bank = true WHERE id = $1`, [f.a.cash]);
  for (const [c, name, type, cc] of [['1150', 'Employee loans and advances', 'asset', false], ['2210', 'Salaries payable', 'liability', false], ['2220', 'Social insurance payable', 'liability', false],
    ['2230', 'End of service provision', 'liability', false], ['5200', 'Salaries', 'expense', true], ['5210', 'Social insurance', 'expense', false], ['5220', 'End of service benefits', 'expense', false]] as const)
    await owner.query(`INSERT INTO accounts (company_id, code, name, type, cost_centre_required) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [f.a.id, c, name, type, cc]);
  faisal = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name: 'Faisal Al Harbi', employeeNo: 'E-001', jobTitle: 'Sales manager', defaultCostCentreId: f.a.headOffice }));
  ahmed = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name: 'Ahmed Mostafa', employeeNo: 'E-002', jobTitle: 'Storekeeper', defaultCostCentreId: f.a.branch1 }));
  nobody = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name: 'No Profile', employeeNo: 'E-003' }));
  await as(f.staff, (db) => H.saveProfile(db, faisal, { nationality: 'SA', joinDate: '2020-01-01', basic: '10000.00', housing: '2500.00', transport: '500.00', insuranceRegistered: '2015-01-01', idNumber: '1012345678' }));
  await as(f.staff, (db) => H.saveProfile(db, ahmed, { nationality: 'EG', joinDate: '2025-06-01', basic: '6000.00', housing: '1500.00', idNumber: '2412345678' }));
});

describe('salary certificate', () => {
  it('names the person, the job, the joining date and the monthly pay', async () => {
    const r = await as(f.staff, (db) => salaryCertificatePdf(db, faisal, 'Al Rajhi Bank'));
    expect(r.fileName).toBe('salary-certificate-Faisal_Al_Harbi.pdf');
    expect((await PDFDocument.load(r.bytes)).getPageCount()).toBe(1);
    const t = (await texts(r.bytes)).join(' ');
    expect(t).toContain('Salary Certificate'); expect(t).toMatch(/[\u0600-\u06FF]{3,}/); expect(t).toContain('Faisal Al Harbi'); expect(t).toContain('Sales manager'); expect(t).toContain('2020-01-01');
    expect(t).toContain('is employed at'); expect(t).toMatch(/to: al rajhi bank/i);
    expect(t).toContain('10,000.00'); expect(t).toContain('2,500.00'); expect(t).toContain('500.00'); expect(t).toContain('13,000.00'); expect(t).toContain('1012345678');
  });
  it('a line of pay that is zero is left out, and the letter is "to whom it may concern" without an addressee', async () => {
    const t = (await texts((await as(f.staff, (db) => salaryCertificatePdf(db, ahmed))).bytes)).join(' ');
    expect(t).toMatch(/to whom it may concern/i); expect(t).toContain('7,500.00'); expect(t).not.toContain('Transport allowance');
  });
  it('refuses a person with no HR details', async () => {
    await expect(as(f.staff, (db) => salaryCertificatePdf(db, nobody))).rejects.toThrow(/HR details first/);
  });
});

describe('end of service settlement statement', () => {
  it('refuses until the settlement has been made', async () => {
    await expect(as(f.staff, (db) => settlementStatementPdf(db, ahmed))).rejects.toThrow(/has not been made yet/);
  });
  it('shows the benefit, the leave pay and the amount due, as posted', async () => {
    await as(f.staff, (db) => H.settle(db, ahmed, { leavingDate: '2026-12-01', reason: 'termination' }));
    const r = await as(f.staff, (db) => settlementStatementPdf(db, ahmed));
    expect(r.fileName).toBe('end-of-service-settlement-Ahmed_Mostafa.pdf');
    expect((await PDFDocument.load(r.bytes)).getPageCount()).toBe(1);
    const t = (await texts(r.bytes)).join(' ');
    expect(t).toContain('End of Service Settlement'); expect(t).toMatch(/[\u0600-\u06FF]{3,}/); expect(t).toContain('Ahmed Mostafa'); expect(t).toContain('2026-12-01');
    expect(t).toContain('End of service benefit'); expect(t).toContain('Amount due to the employee'); expect(t).toContain('Termination by the company'); expect(t).toMatch(/received my dues in full/);
    const row = (await owner.query(`SELECT total_due::text AS d FROM eos_settlements WHERE contact_id = $1`, [ahmed])).rows[0];
    expect(t).toContain(Number(row.d).toLocaleString('en-US', { minimumFractionDigits: 2 }));
  });
  it('a salary certificate for the person who has left says they worked there until the last day', async () => {
    const t = (await texts((await as(f.staff, (db) => salaryCertificatePdf(db, ahmed))).bytes)).join(' ');
    expect(t).toContain('worked at'); expect(t).toContain('until 2026-12-01');
  });
});
