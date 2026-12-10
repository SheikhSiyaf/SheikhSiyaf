// Multi-country, step M4: people and pay outside Saudi Arabia. Saudi labour-law features (loans, end of service, Saudization, vacation pay with its air-ticket and
// leave provisions, GOSI and WPS details, the 21-day legal leave) are off for a company in another country; what stays is simple: the staff list, documents,
// attendance and leave counted in days from the days a year the company gives each person. A Saudi company must not change at all.
import { describe, it, expect, beforeAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { owner, seed, as, type Fixture } from './helpers.js';
import { companyValues, companyCurrency } from '../src/api/admin.js';
import * as H from '../src/books/hrmService.js';
import * as S from '../src/books/documentsService.js';
import * as SZ from '../src/books/saudizationService.js';
import { checklist } from '../src/books/reviewService.js';

let f: Fixture;
let ae: string, aeStaff: string, saStaff: string;
const reg = () => `T${randomUUID().replace(/-/g, '').slice(0, 10)}`;
const base = { name: 'Gulf Trading', legalForm: 'LLC', address: 'Street 1', city: 'Dubai', crNumber: '', industry: 'trading', vatStatus: 'registered', vatNumber: '100200300400003', vatRate: '5', timezone: 'Asia/Dubai', currency: 'AED' };
const fail = async (p: unknown, code: string) => { await expect(Promise.resolve().then(() => p)).rejects.toMatchObject({ key: code }); };

async function makeCompany(country: string, input: Record<string, unknown>): Promise<string> {
  const v = companyValues(input, country) as Record<string, unknown>;
  const currency = companyCurrency(input, country);
  const c = await owner.connect();
  try {
    await c.query('BEGIN');
    const cols = Object.keys(v);
    const id = (await c.query(`INSERT INTO companies (firm_id, country, currency, ${cols.join(', ')}) VALUES ($1, $2, $3, ${cols.map((_, i) => `$${i + 4}`).join(', ')}) RETURNING id`,
      [f.firmId, country, currency, ...Object.values(v)])).rows[0].id as string;
    const u = (await c.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', 'Client user', $2, 'x') RETURNING id`, [f.firmId, `u-${randomUUID()}@example.com`])).rows[0].id;
    await c.query(`INSERT INTO memberships (user_id, company_id, role) VALUES ($1, $2, 'client_accountant')`, [u, id]);
    await c.query('COMMIT');
    return id;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}

beforeAll(async () => {
  f = await seed();
  ae = await makeCompany('AE', { ...base, name: `Gulf HR ${reg()}`, crNumber: reg(), vatNumber: reg() });
  for (const [u, role] of [[f.staff, 'staff_accountant'], [f.partner, 'partner']]) await owner.query(`INSERT INTO memberships (user_id, company_id, role) VALUES ($1, $2, $3)`, [u, ae, role]);
  await owner.query(`UPDATE companies SET modules = ARRAY['HRM'] WHERE id = ANY ($1)`, [[ae, f.a.id]]);
  aeStaff = await as(f.staff, (db) => S.saveContact(db, ae, { isEmployee: true, name: 'Priya Nair', employeeNo: 'D-001', jobTitle: 'Accountant' }));
  saStaff = await as(f.staff, (db) => S.saveContact(db, f.a.id, { isEmployee: true, name: 'Faisal Al Harbi', employeeNo: 'M4-001', jobTitle: 'Sales manager' }));
});

describe('Saudi labour-law features are off for a company outside Saudi Arabia', () => {
  it('refuses loans, end of service and Saudization', async () => {
    await as(f.staff, async (db) => {
      await fail(H.listLoans(db, ae), 'err.saudiOnly');
      await fail(H.issueLoan(db, ae, { contactId: aeStaff, date: '2026-03-01', amount: '1000.00', installment: '100.00' }), 'err.saudiOnly');
      await fail(H.eosSummary(db, ae), 'err.saudiOnly');
      await fail(H.listSettlements(db, ae), 'err.saudiOnly');
      await fail(H.settlementPreview(db, aeStaff, { leavingDate: '2026-03-31', reason: 'resignation' }), 'err.saudiOnly');
      await fail(H.settle(db, aeStaff, { leavingDate: '2026-03-31', reason: 'resignation' }), 'err.saudiOnly');
      await fail(SZ.getSaudization(db, ae), 'err.saudiOnly');
      await fail(SZ.saveSaudization(db, ae, { requiredPercent: '10' }), 'err.saudiOnly');
    });
  });
  it('refuses the vacation workflow (vacation pay, air tickets, approval steps) but keeps plain leave in days', async () => {
    await as(f.staff, async (db) => {
      await fail(H.requestVacation(db, ae, { contactId: aeStaff, startDate: '2026-04-01', endDate: '2026-04-10' }), 'err.saudiOnly');
      await fail(H.recordVacation(db, ae, { contactId: aeStaff, startDate: '2026-04-01', endDate: '2026-04-10' }), 'err.saudiOnly');
      await fail(H.saveVacationSteps(db, ae, []), 'err.saudiOnly');
      await fail(H.listVacations(db, ae), 'err.saudiOnly');
      await fail(H.listVacationRequests(db, ae), 'err.saudiOnly');
      expect(await H.vacationsToDecide(db, ae)).toBe(0);
      await H.saveProfile(db, aeStaff, { nationality: 'IN', joinDate: '2024-01-01', basic: '8000.00', annualLeaveDays: 24 });
      const id = await H.saveLeave(db, ae, { contactId: aeStaff, kind: 'annual', startDate: '2026-04-01', endDate: '2026-04-05', reason: 'Family', approve: true });
      expect(id).toBeTruthy();
    });
  });
  it('a Saudi company is unchanged: it still reaches all of them', async () => {
    await as(f.staff, async (db) => {
      expect(await H.listLoans(db, f.a.id)).toBeTruthy();
      expect(await H.eosSummary(db, f.a.id)).toBeTruthy();
      expect(await SZ.getSaudization(db, f.a.id)).toBeDefined();
      expect(await H.listVacations(db, f.a.id)).toBeTruthy();
      expect(await H.listVacationRequests(db, f.a.id)).toBeTruthy();
    });
  });
});

describe('the staff details stay simple outside Saudi Arabia', () => {
  it('keeps no insurance, WPS, ticket, family or end-of-service details, whatever is sent', async () => {
    await as(f.staff, async (db) => {
      await H.saveProfile(db, aeStaff, { nationality: 'IN', joinDate: '2024-01-01', basic: '8000.00', annualLeaveDays: 24, insuranceNo: 'X1', insuranceRegistered: '2024-01-01',
        wpsPersonId: 'W1', bankRouting: 'R1', openingEos: '5000.00', leaveCycleMonths: 18, leaveCycleDays: 45, ticketCycleMonths: 18, ticketAmount: '1500.00',
        ticketFamily: true, family: [{ name: 'Spouse', relation: 'spouse', ticketAmount: '1500.00' }] });
      const e = await H.employee(db, aeStaff);
      expect(e).toMatchObject({ insuranceNo: null, insuranceRegistered: null, wpsPersonId: null, bankRouting: null, openingEos: '0.00', leaveCycleMonths: null, leaveCycleDays: null,
        ticketCycleMonths: null, ticketAmount: '0.00', ticketFamily: false, family: [], annualLeaveDays: 24, basic: '8000.00' });
    });
  });
  it('a Saudi company still keeps all of them', async () => {
    await as(f.staff, async (db) => {
      await H.saveProfile(db, saStaff, { nationality: 'SA', joinDate: '2020-01-01', basic: '10000.00', insuranceNo: 'G1', insuranceRegistered: '2020-01-01', openingEos: '5000.00',
        leaveCycleMonths: 18, leaveCycleDays: 45, ticketCycleMonths: 18, ticketAmount: '1500.00' });
      const e = await H.employee(db, saStaff);
      expect(e).toMatchObject({ insuranceNo: 'G1', openingEos: '5000.00', leaveCycleMonths: 18, leaveCycleDays: 45, ticketAmount: '1500.00' });
    });
  });
});

describe('leave outside Saudi Arabia is only what the company gives', () => {
  it('earns the days a year typed for the person and nothing from the Saudi 21 or 30 days', () => {
    const basis = { joinDate: '2024-01-01', leavingDate: null, openingLeaveDays: '0', openingAsOf: null, country: 'AE' as never };
    // 24 days a year for exactly two years
    expect(H.leaveBalanceFrom({ ...basis, annualLeaveDays: 24 }, '2025-12-31', []).earned).toBe(48);
    // nothing typed: nothing earned (a Saudi company would get 21 a year by law)
    expect(H.leaveBalanceFrom({ ...basis, annualLeaveDays: null }, '2025-12-31', []).earned).toBe(0);
    expect(H.leaveBalanceFrom({ ...basis, annualLeaveDays: null, country: 'SA' }, '2025-12-31', []).earned).toBe(42);
  });
  it('a contract cycle never lifts leave outside Saudi Arabia, and subtracts approved days', () => {
    const basis = { joinDate: '2024-01-01', leavingDate: null, openingLeaveDays: '0', openingAsOf: null, country: 'AE' as never, annualLeaveDays: 24, leaveCycleMonths: 12, leaveCycleDays: 60 };
    expect(H.leaveBalanceFrom(basis, '2024-12-31', [{ start: '2024-06-01', end: '2024-06-05' }])).toMatchObject({ earned: 24, taken: 5, balance: 19 });
  });
  it('shows the balance in the company leave list, with no Saudi default', async () => {
    const rows = await as(f.staff, (db) => H.leaveBalances(db, ae, '2026-12-31'));
    const r = rows.find((x) => x.contactId === aeStaff)!;
    expect(r).toMatchObject({ perYear: 24, earned: 72, taken: 5, balance: 67 });
  });
});

describe('the month-end checklist does not ask about Saudi payroll outside Saudi Arabia', () => {
  it('drops "payroll posted" for a company in another country and keeps it for a Saudi one', async () => {
    const aeItems = (await as(f.staff, (db) => checklist(db, ae, '2026-03-31'))).items.map((i) => i.item);
    expect(aeItems).not.toContain('payroll_posted');
    const saItems = (await as(f.staff, (db) => checklist(db, f.a.id, '2026-03-31'))).items.map((i) => i.item);
    expect(saItems).toContain('payroll_posted');
  });
});
