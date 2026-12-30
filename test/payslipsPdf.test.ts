// The payslips of a payroll run as a server-made PDF (src/pdf/workDocuments.ts renderPayslips, src/books/documentPdf.ts payslipsPdf): one A4 page per person,
// earnings, deductions and net pay, English and Arabic, so a phone can save them.
import { describe, it, expect, beforeAll } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as H from '../src/books/hrmService.js';
import * as S from '../src/books/documentsService.js';
import { payslipsPdf } from '../src/books/documentPdf.js';

async function texts(bytes: Uint8Array): Promise<string[]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, isEvalSupported: false }).promise;
  const out: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) out.push((await (await doc.getPage(i)).getTextContent()).items.map((it: any) => it.str).join(' ').replace(/\s+/g, ' '));
  return out;
}

let f: Fixture, saudi: string, egyptian: string, run: string;

beforeAll(async () => {
  f = await seed();
  await owner.query(`UPDATE accounts SET is_bank = true WHERE id = $1`, [f.a.cash]);
  for (const [c, name, type, cc] of [['1150', 'Employee loans and advances', 'asset', false], ['2210', 'Salaries payable', 'liability', false], ['2220', 'Social insurance payable', 'liability', false],
    ['2230', 'End of service provision', 'liability', false], ['5200', 'Salaries', 'expense', true], ['5210', 'Social insurance', 'expense', false], ['5220', 'End of service benefits', 'expense', false]] as const)
    await owner.query(`INSERT INTO accounts (company_id, code, name, type, cost_centre_required) VALUES ($1,$2,$3,$4,$5)`, [f.a.id, c, name, type, cc]);
  saudi = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name: 'Faisal Al Harbi', employeeNo: 'E-001', jobTitle: 'Sales manager', defaultCostCentreId: f.a.headOffice }));
  egyptian = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name: 'Ahmed Mostafa', employeeNo: 'E-002', jobTitle: 'Storekeeper', defaultCostCentreId: f.a.branch1 }));
  await as(f.staff, (db) => H.saveProfile(db, saudi, { nationality: 'SA', joinDate: '2020-01-01', basic: '10000.00', housing: '2500.00', transport: '500.00', insuranceRegistered: '2015-01-01', idNumber: '1012345678' }));
  await as(f.staff, (db) => H.saveProfile(db, egyptian, { nationality: 'EG', joinDate: '2025-06-01', basic: '6000.00', housing: '1500.00', idNumber: '2412345678' }));
  run = await as(f.staff, (db) => H.prepareRun(db, f.a.id, '2026-10-31'));
});

describe('payslips', () => {
  it('one page for each person in the run, with their pay and the totals', async () => {
    const r = await as(f.staff, (db) => payslipsPdf(db, run));
    expect(r.fileName).toBe('payslips-2026-10.pdf');
    expect((await PDFDocument.load(r.bytes)).getPageCount()).toBe(2);
    const pages = await texts(r.bytes);
    const both = pages.join(' ');
    expect(both).toContain('Faisal Al Harbi'); expect(both).toContain('Ahmed Mostafa');
    const t = pages.join(' ');
    expect(t).toContain('Payslip'); expect(t).toMatch(/[\u0600-\u06FF]{3,}/); expect(t).toContain('October 2026');
    expect(t).toContain('Basic salary'); expect(t).toContain('10,000.00'); expect(t).toContain('6,000.00'); expect(t).toContain('1012345678'); expect(t).toContain('Net pay'); expect(t).toContain('Total deductions');
  });
  it('one person only, when a line is named', async () => {
    const line = ((await as(f.staff, (db) => H.getRun(db, run))).lines as { id: string; contactId: string }[]).find((l) => l.contactId === egyptian)!;
    const r = await as(f.staff, (db) => payslipsPdf(db, run, line.id));
    expect(r.fileName).toContain('Ahmed_Mostafa');
    expect((await PDFDocument.load(r.bytes)).getPageCount()).toBe(1);
    const t = (await texts(r.bytes)).join(' ');
    expect(t).toContain('Ahmed Mostafa'); expect(t).not.toContain('Faisal Al Harbi');
  });
  it('a line that is not in the run is not found', async () => {
    await expect(as(f.staff, (db) => payslipsPdf(db, run, '00000000-0000-4000-8000-000000000000'))).rejects.toThrow(/Not found/);
  });
});
