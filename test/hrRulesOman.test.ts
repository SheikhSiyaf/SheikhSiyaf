// HR rules entered by a company in Oman (0189): payroll, end of service, sick pay, overtime and social protection run on what the Administrator typed, nothing
// is preset, and a Saudi company keeps the Saudi rules. The numbers below are TEST numbers chosen to check the arithmetic; they are not Omani law.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, saCr, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as H from '../src/books/hrmService.js';
import * as P from '../src/books/payroll.js';
import { parseHrRules, hrRulesToForm, SAUDI_RULES, RulesProblem } from '../src/books/hrRules.js';
import { hiddenPages } from '../src/books/hiddenFeatures.js';

const FORM = {
  dayDivisor: 30,
  overtime: { hoursPerMonth: 240, premiumPct: '25', premiumOn: 'wage' },
  sickTiers: [{ upToDay: 10, unpaidPct: 0 }, { upToDay: 20, unpaidPct: 25 }],
  eos: { applies: 'expatriates', basisOn: 'basic', firstYears: 3, firstDaysPerYear: 15, laterDaysPerYear: 30,
    resignation: [{ fromYears: 0, num: 0, den: 1 }, { fromYears: 3, num: 1, den: 2 }, { fromYears: 5, num: 1, den: 1 }] },
  insurance: { kind: 'rates', label: 'Social protection', baseOn: 'basic_housing', cap: '', national: { employeePct: '8', employerPct: '10.5' }, expatriate: { employeePct: '0', employerPct: '2' } },
  annualLeaveDays: 30,
};
const rules = () => parseHrRules(FORM);
const pay = (basic: string, housing = '0.00'): P.PayStructure => ({ basic: BigInt(basic.replace('.', '')), housing: BigInt(housing.replace('.', '')), transport: 0n, other: 0n });

describe('The rules a company types are checked field by field', () => {
  const problem = (form: unknown) => { try { parseHrRules(form); } catch (e) { return e as RulesProblem; } return null; };
  it('accepts a complete set and gives the same form back', () => {
    expect(hrRulesToForm(rules())).toEqual({ ...FORM, eos: FORM.eos, insurance: { ...FORM.insurance } });
  });
  it('refuses anything missing or outside its range: nothing is assumed', () => {
    expect(problem({})?.field).toBe('overtime.hoursPerMonth');
    expect(problem({ ...FORM, dayDivisor: 5 })?.field).toBe('dayDivisor');
    expect(problem({ ...FORM, overtime: { ...FORM.overtime, premiumPct: 'abc' } })?.field).toBe('overtime.premiumPct');
    expect(problem({ ...FORM, sickTiers: [{ upToDay: 20, unpaidPct: 0 }, { upToDay: 10, unpaidPct: 50 }] })?.key).toBe('err.hrRulesOrder');
    expect(problem({ ...FORM, eos: { ...FORM.eos, resignation: [{ fromYears: 2, num: 1, den: 2 }] } })?.key).toBe('err.hrRulesResignation');
    expect(problem({ ...FORM, eos: { ...FORM.eos, applies: undefined } })?.field).toBe('eos.applies');
    expect(problem({ ...FORM, insurance: { ...FORM.insurance, label: '' } })?.key).toBe('err.hrRulesLabel');
    expect(problem({ ...FORM, insurance: { ...FORM.insurance, national: { employeePct: '80', employerPct: '1' } } })?.field).toBe('insurance.national.employeePct');
  });
  it('sick leave bands may be empty (every sick day unpaid) and end of service may be off', () => {
    expect(parseHrRules({ ...FORM, sickTiers: [], eos: { ...FORM.eos, applies: 'none', resignation: [] }, insurance: { kind: 'none' }, annualLeaveDays: '' }).sickTiers).toEqual([]);
  });
});

describe('The arithmetic follows the rules it is given, and Saudi Arabia is unchanged', () => {
  const r = rules();
  it('overtime: an hour of wage plus the typed premium on the typed basis', () => {
    // wage 1,200 over 240 hours = 5.00 an hour, plus 25% of 5.00 = 1.25: 6.25 an hour, 10 hours = 62.50
    expect(P.overtimePay('OM', pay('1000.00', '200.00'), 1000, r)).toBe(6250n);
    // the same hours on the Saudi rules (50% of basic): (5.00 + 2.083...) x 10 = 70.83
    expect(P.overtimePay('SA', pay('1000.00', '200.00'), 1000)).toBe(7083n);
    expect(P.overtimePay('SA', pay('1000.00', '200.00'), 1000, SAUDI_RULES)).toBe(7083n);
  });
  it('sick leave: the typed bands, and a day past the last band is fully unpaid', () => {
    expect(P.sickUnpaidHundredths('OM', 5, 10, r)).toBe(5 * 25);     // days 6-10 free, days 11-15 at 25% unpaid
    expect(P.sickUnpaidHundredths('OM', 18, 5, r)).toBe(2 * 25 + 3 * 100);
    expect(P.sickUnpaidHundredths('OM', 0, 3, { ...r, sickTiers: [] })).toBe(300);
  });
  it('end of service: expatriates only, days a year before and after the typed years, the typed share on resignation', () => {
    const base = { country: 'OM', pay: pay('1000.00', '200.00'), national: false, rules: r, joinDate: '2020-01-01' };
    // 5 years on a basic of 1,000: 3 years at half a month + 2 years at a month = 3.5 months
    expect(P.endOfService({ ...base, endDate: '2025-01-01', reason: 'termination' }).amount).toBe(350000n);
    expect(P.endOfService({ ...base, endDate: '2025-01-01', reason: 'resignation' }).amount).toBe(350000n);              // from year 5 the whole of it
    expect(P.endOfService({ ...base, endDate: '2024-01-01', reason: 'resignation' })).toMatchObject({ share: '1/2', amount: 125000n }); // 4 years: 2.5 months, half
    expect(P.endOfService({ ...base, endDate: '2022-06-01', reason: 'resignation' })).toMatchObject({ share: '0', amount: 0n });
    expect(P.endOfService({ ...base, national: true, endDate: '2025-01-01', reason: 'termination' }).amount).toBe(0n);   // a national gets none under these rules
    expect(P.endOfService({ ...base, endDate: '2025-01-01', reason: 'termination', rules: { ...r, eos: { ...r.eos, applies: 'none' } } }).amount).toBe(0n);
  });
  it('leave pay: a day is the wage over the typed divisor', () => {
    expect(P.leaveDaysPay('OM', pay('1000.00', '200.00'), 1000, r)).toBe(40000n);                    // 10 days of 1,200 / 30
    expect(P.leaveDaysPay('OM', pay('1000.00', '200.00'), 1000, { ...r, dayDivisor: 26 })).toBe(46154n);
  });
  it('social protection: rates for nationals and expatriates on the typed base, up to the typed ceiling', () => {
    const at = (national: boolean, rr = r) => P.socialInsurance({ country: 'OM', national, registeredOn: null, pay: pay('1000.00', '200.00'), asOf: '2026-10-31', rules: rr });
    expect(at(true)).toMatchObject({ scheme: 'rates', base: 120000n, employee: 9600n, employer: 12600n });
    expect(at(false)).toMatchObject({ employee: 0n, employer: 2400n });
    expect(at(true, { ...r, insurance: { ...(r.insurance as Extract<typeof r.insurance, { kind: 'rates' }>), cap: 100000n } })).toMatchObject({ base: 100000n, employee: 8000n });
    expect(at(true, { ...r, insurance: { kind: 'none' } })).toMatchObject({ scheme: 'none', employee: 0n, employer: 0n });
  });
});

let f: Fixture, national: string, expat: string;
beforeAll(async () => {
  f = await seed();
  // a CR number of its own: another test file converts a company to Oman in the same database at the same time
  await owner.query(`UPDATE companies SET country = 'OM', currency = 'OMR', vat_rate = 5, vat_number = $2, cr_number = $3, city = 'Muscat' WHERE id = $1`, [f.a.id, `OM${saCr().slice(0, 7)}`, saCr()]);
  await owner.query(`UPDATE accounts SET is_bank = true WHERE id = $1`, [f.a.cash]);
  for (const [c, name, type, cc] of [['1150', 'Employee loans and advances', 'asset', false], ['2210', 'Salaries payable', 'liability', false], ['2220', 'Social insurance payable', 'liability', false],
    ['2230', 'End of service provision', 'liability', false], ['5200', 'Salaries', 'expense', true], ['5210', 'Social insurance', 'expense', false], ['5220', 'End of service benefits', 'expense', false]] as const)
    await owner.query(`INSERT INTO accounts (company_id, code, name, type, cost_centre_required) VALUES ($1,$2,$3,$4,$5)`, [f.a.id, c, name, type, cc]);
  national = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name: 'Khalid Al Balushi', employeeNo: 'E-001', jobTitle: 'Accountant', defaultCostCentreId: f.a.headOffice }));
  expat = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name: 'Ahmed Mostafa', employeeNo: 'E-002', jobTitle: 'Storekeeper', defaultCostCentreId: f.a.headOffice }));
  await as(f.staff, (db) => H.saveProfile(db, national, { nationality: 'OM', joinDate: '2020-01-01', basic: '1000.00', housing: '200.00', idNumber: '12345678' }));
  await as(f.staff, (db) => H.saveProfile(db, expat, { nationality: 'EG', joinDate: '2025-06-01', basic: '800.00', housing: '200.00', idNumber: '87654321' }));
});

describe('An Omani company runs payroll on the rules its Administrator entered', () => {
  it('payroll and end of service are offered, loans and Saudization are not; nothing runs before the rules are entered', async () => {
    const hidden = await as(f.staff, (db) => hiddenPages(db, f.a.id));
    expect(hidden).toEqual(expect.arrayContaining(['HRM/loans', 'HRM/saudization', 'Settings/zatca-integration']));
    expect(hidden).not.toContain('HRM/payroll'); expect(hidden).not.toContain('HRM/end-of-service');
    await expect(as(f.staff, (db) => H.prepareRun(db, f.a.id, '2026-10-31'))).rejects.toThrow(/Enter the HR rules first/);
    await expect(as(f.staff, (db) => H.eosSummary(db, f.a.id, '2026-10-31'))).rejects.toThrow(/Enter the HR rules first/);
    expect(await as(f.staff, (db) => H.hrRulesForm(db, f.a.id))).toMatchObject({ country: 'OM', applies: true, saved: false, rules: null });
  });
  it('only the Administrator saves the rules; the books team reads them', async () => {
    await expect(as(f.staff, (db) => H.saveHrRules(db, f.a.id, FORM))).rejects.toThrow();
    await expect(as(f.partner, (db) => H.saveHrRules(db, f.a.id, { ...FORM, dayDivisor: 99 }))).rejects.toThrow(/whole number from 20 to 31/);
    await as(f.partner, (db) => H.saveHrRules(db, f.a.id, FORM));
    const seen = await as(f.staff, (db) => H.hrRulesForm(db, f.a.id));
    expect(seen).toMatchObject({ saved: true, insuranceLabel: 'Social protection' });
    expect(seen.rules).toEqual(FORM);
  });
  it('a payroll month uses the typed social protection rates, for a national and an expatriate', async () => {
    const run = await as(f.staff, (db) => H.prepareRun(db, f.a.id, '2026-10-31'));
    const r = await as(f.staff, (db) => H.getRun(db, run));
    const line = (id: string) => r.lines.find((l: { contactId: string }) => l.contactId === id) as Record<string, string>;
    expect(line(national)).toMatchObject({ insuranceEmployee: '96.00', insuranceEmployer: '126.00' });      // 8% and 10.5% of basic + housing 1,200
    expect(line(expat)).toMatchObject({ insuranceEmployee: '0.00', insuranceEmployer: '20.00' });           // 0% and 2% of 1,000
    expect(await as(f.staff, (db) => H.postRun(db, run))).toBeTruthy();
  });
  it('end of service applies to the expatriate only, and resignation follows the typed bands', async () => {
    const s = await as(f.staff, (db) => H.eosSummary(db, f.a.id, '2026-10-31'));
    const row = (id: string) => s.rows.find((x: { contactId: string }) => x.contactId === id) as unknown as Record<string, string>;
    expect(row(national)).toMatchObject({ full: '0.00', onResignation: '0.00' });
    expect(Number(row(expat).full)).toBeGreaterThan(0);
    expect(row(expat).onResignation).toBe('0.00');                                                           // under 3 years: nothing on resignation
  });
  it('leave: the company default days a year applies when a contract gives none', async () => {
    const b = await as(f.staff, (db) => H.leaveBalances(db, f.a.id, '2026-10-31'));
    expect((b as { perYear: number; name: string }[]).find((x) => x.name === 'Ahmed Mostafa')?.perYear).toBe(30);
  });
});

describe('Other countries are untouched', () => {
  it('a Saudi company (the second company here) cannot have HR rules, in the service or the database, and keeps its own', async () => {
    await expect(as(f.partner, (db) => H.saveHrRules(db, f.b.id, FORM))).rejects.toThrow(/companies in Oman/);
    await expect(owner.query(`INSERT INTO company_hr_rules (company_id, rules) VALUES ($1, '{}'::jsonb)`, [f.b.id])).rejects.toThrow(/only for companies in Oman/);
    expect(await as(f.partner, (db) => H.companyHrRules(db, f.b.id))).toEqual(SAUDI_RULES);
    expect(await as(f.partner, (db) => H.hrRulesForm(db, f.b.id))).toMatchObject({ country: 'SA', applies: false, saved: false, insuranceLabel: 'GOSI' });
  });
  it('a company in another country (the UAE) is still refused payroll and has no rules', async () => {
    await owner.query(`UPDATE companies SET country = 'AE', currency = 'AED', vat_status = 'unregistered', vat_number = NULL, vat_rate = 0 WHERE id = $1`, [f.b.id]);
    await expect(as(f.partner, (db) => H.prepareRun(db, f.b.id, '2026-10-31'))).rejects.toThrow(/Saudi companies/);
    await expect(owner.query(`INSERT INTO company_hr_rules (company_id, rules) VALUES ($1, '{}'::jsonb)`, [f.b.id])).rejects.toThrow(/only for companies in Oman/);
    expect(await as(f.partner, (db) => H.companyHrRules(db, f.b.id))).toBeNull();
  });
  it('loans stay Saudi-only for an Omani company', async () => {
    await expect(as(f.staff, (db) => H.listLoans(db, f.a.id))).rejects.toThrow(/Saudi companies/);
  });
});
