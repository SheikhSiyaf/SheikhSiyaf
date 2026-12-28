// HRM: HR details, attendance, leave, loans, payroll, end of service and HR documents.
// Amounts come from src/books/payroll.ts; db/migrations/0017_hrm.sql checks lines add up and postings match.
import { randomUUID } from 'node:crypto';
import type { Db } from '../db/session.js';
import { postEntry } from '../ledger/ledger.js';
import { fromMinor, toMinor, type Minor } from '../money.js';
import { HttpError, listOf } from '../api/errors.js';
import { SYSTEM_ACCOUNTS } from './chartTemplate.js';
import { nextNumber } from './documentsService.js';
import { monthEnd } from './assets.js';
import * as P from './payroll.js';
import * as LT from './leaveTerms.js';
import { SAUDI_RULES, parseHrRules, hrRulesToForm, RulesProblem, type HrRules } from './hrRules.js';
import { accessTo } from './modules.js';
import * as MA from './manpowerAdvances.js';
import { rules as manpowerRules } from './manpowerService.js';

const bad = (message: string, key?: string, details?: string[]): never => { throw new HttpError(400, message, key, details); };
const notFound = (): never => { throw new HttpError(404, 'Not found.', 'err.notFound'); };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const today = () => new Date().toISOString().slice(0, 10);
const money = (v: unknown, label = 'err.amountFormat'): Minor => {
  const s = String(v ?? '').replace(/,/g, '').trim();
  if (!s) return 0n;
  try { const m = toMinor(s); if (m < 0n) bad('Amounts cannot be negative.', 'err.amount'); return m; } catch (e) { if (e instanceof HttpError) throw e; return bad('Amounts have at most 2 decimals.', label); }
};
const t = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const dateOrNull = (v: unknown) => (typeof v === 'string' && DATE.test(v) ? v : null);
const prevDay = (d: string) => new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10) - 1)).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10) + n)).toISOString().slice(0, 10);

async function accountByCode(db: Db, companyId: string, code: string): Promise<string> {
  const { rows } = await db.query('SELECT id FROM accounts WHERE company_id = $1 AND code = $2', [companyId, code]);
  return rows[0]?.id ?? bad(`This client's chart of accounts has no account ${code}.`, 'err.chart');
}
async function companyCountry(db: Db, companyId: string): Promise<P.Country> {
  const r = (await db.query('SELECT country FROM companies WHERE id = $1', [companyId])).rows[0] ?? notFound();
  return r.country;
}
/** Saudi labour-law features (loans, end of service, Saudization, vacation pay with its ticket and leave provisions) are for Saudi companies only; in another country staff pay and vacations are entered by hand. */
export async function saudiOnly(db: Db, companyId: string): Promise<void> {
  // Only a company the person can see and that is outside Saudi Arabia is refused; a company they cannot see keeps answering as before (row-level security shows them nothing).
  const row = (await db.query('SELECT country FROM companies WHERE id = $1', [companyId])).rows[0];
  if (row && row.country !== 'SA') bad('This is for Saudi companies. In another country, leave is kept in days and staff pay is entered by hand.', 'err.saudiOnly');
}

/** Payroll, end of service, vacation pay and air tickets run for Saudi Arabia (the rules in the code) and for Oman (the rules its Administrator entered). */
const HR_COUNTRIES = ['SA', 'OM'];
export async function hrCountry(db: Db, companyId: string): Promise<void> {
  const row = (await db.query('SELECT country FROM companies WHERE id = $1', [companyId])).rows[0];
  if (row && !HR_COUNTRIES.includes(row.country)) bad('This is for Saudi companies. In another country, leave is kept in days and staff pay is entered by hand.', 'err.saudiOnly');
}
/** The rules a company's payroll uses: Saudi Arabia's, or the ones an Omani company entered. Null when an Omani company has not entered them yet. */
export async function companyHrRules(db: Db, companyId: string): Promise<HrRules | null> {
  const country = await companyCountry(db, companyId);
  if (country === 'SA') return SAUDI_RULES;
  if (country !== 'OM') return null;
  const row = (await db.query('SELECT rules FROM company_hr_rules WHERE company_id = $1', [companyId])).rows[0];
  if (!row) return null;
  try { return parseHrRules(row.rules); } catch { return null; }
}
/** The rules for a calculation: refuses another country, and an Omani company that has not entered its rules (nothing is assumed for it). */
export async function hrRulesFor(db: Db, companyId: string): Promise<HrRules> {
  await hrCountry(db, companyId);
  return (await companyHrRules(db, companyId)) ?? bad('Enter the HR rules first: the company Administrator does this under HR rules.', 'err.hrRulesMissing');
}
/** What the Administrator's HR rules tab shows: the entered rules (null until saved) and whether the company is in Oman. */
export async function hrRulesForm(db: Db, companyId: string) {
  const country = await companyCountry(db, companyId);
  const rules = await companyHrRules(db, companyId);
  return { country, applies: country === 'OM', saved: country === 'OM' && rules !== null, rules: country === 'OM' && rules ? hrRulesToForm(rules) : null,
    insuranceLabel: rules?.insurance.kind === 'rates' ? rules.insurance.label : country === 'SA' ? 'GOSI' : null };
}
/** The Administrator saves the company's HR rules (Oman only). Every field is checked; nothing is preset. */
export async function saveHrRules(db: Db, companyId: string, input: unknown): Promise<void> {
  if ((await companyCountry(db, companyId)) !== 'OM') bad('HR rules are for companies in Oman. A Saudi company uses the Saudi rules.', 'err.hrRulesOman');
  let rules: HrRules;
  try { rules = parseHrRules(input); } catch (e) { if (e instanceof RulesProblem) throw new HttpError(400, e.message, e.key, [e.field]); throw e; }
  await db.query(`INSERT INTO company_hr_rules (company_id, rules) VALUES ($1, $2::jsonb) ON CONFLICT (company_id) DO UPDATE SET rules = EXCLUDED.rules`, [companyId, JSON.stringify(hrRulesToForm(rules))]);
}
async function bankAccount(db: Db, companyId: string, id: unknown) {
  if (!id || !(await db.query('SELECT 1 FROM accounts WHERE id = $1 AND company_id = $2 AND is_bank', [id, companyId])).rows[0])
    bad('Choose the bank or cash account the money is paid from.', 'err.bankAccount');
  return String(id);
}

// ------------------------------------------------------------------ employees and their HR details
export interface FamilyMember { name: string; relation: string; ticketAmount: string }
export interface Emp {
  id: string; companyId: string; name: string; nameAr: string | null; employeeNo: string | null; jobTitle: string | null; status: string;
  costCentreId: string | null; hasProfile: boolean; nationality: string | null; national: boolean; idNumber: string | null; passportNo: string | null;
  dateOfBirth: string | null; joinDate: string | null; contractType: string | null; contractEnd: string | null;
  basic: string; housing: string; transport: string; otherAllowance: string; wage: string;
  iban: string | null; bankRouting: string | null; wpsPersonId: string | null; insuranceNo: string | null; insuranceRegistered: string | null;
  annualLeaveDays: number | null; openingLeaveDays: string; openingAsOf: string | null; openingEos: string;
  /** Leave and ticket provisions already built up in the old books (they come in with the opening balances). */
  openingLeaveProvision: string; openingTicketProvision: string;
  leaveCycleMonths: number | null; leaveCycleDays: number | null; ticketCycleMonths: number | null; ticketAmount: string;
  ticketFamily: boolean; familyTickets: string; family: FamilyMember[];
  leavingDate: string | null; leavingReason: string | null; settled: boolean; country: P.Country;
}
const EMP_SQL = `SELECT c.id, c.company_id AS "companyId", c.name, c.name_ar AS "nameAr", c.employee_no AS "employeeNo", c.job_title AS "jobTitle", c.status,
    c.default_cost_centre_id AS "costCentreId", p.contact_id IS NOT NULL AS "hasProfile", p.nationality, co.country,
    p.id_number AS "idNumber", p.passport_no AS "passportNo", p.date_of_birth::text AS "dateOfBirth", p.join_date::text AS "joinDate",
    p.contract_type AS "contractType", p.contract_end::text AS "contractEnd",
    coalesce(p.basic, 0)::text AS basic, coalesce(p.housing, 0)::text AS housing, coalesce(p.transport, 0)::text AS transport, coalesce(p.other_allowance, 0)::text AS "otherAllowance",
    p.iban, p.bank_routing AS "bankRouting", p.wps_person_id AS "wpsPersonId", p.insurance_no AS "insuranceNo", p.insurance_registered::text AS "insuranceRegistered",
    p.annual_leave_days AS "annualLeaveDays", coalesce(p.opening_leave_days, 0)::text AS "openingLeaveDays", p.opening_as_of::text AS "openingAsOf",
    coalesce(p.opening_eos, 0)::text AS "openingEos", coalesce(p.opening_leave_provision, 0)::text AS "openingLeaveProvision", coalesce(p.opening_ticket_provision, 0)::text AS "openingTicketProvision",
    p.leave_cycle_months AS "leaveCycleMonths", p.leave_cycle_days AS "leaveCycleDays", p.ticket_cycle_months AS "ticketCycleMonths", coalesce(p.ticket_amount, 0)::text AS "ticketAmount", coalesce(p.ticket_family, false) AS "ticketFamily",
    coalesce((SELECT sum(f.ticket_amount) FROM employee_family_tickets f WHERE f.contact_id = c.id), 0)::numeric(18,2)::text AS "familyTickets",
    coalesce((SELECT json_agg(json_build_object('name', f.name, 'relation', f.relation, 'ticketAmount', f.ticket_amount::text) ORDER BY f.position, f.id) FROM employee_family_tickets f WHERE f.contact_id = c.id), '[]'::json) AS family,
    p.leaving_date::text AS "leavingDate", p.leaving_reason AS "leavingReason",
    EXISTS (SELECT 1 FROM eos_settlements s WHERE s.contact_id = c.id) AS settled
  FROM contacts c JOIN companies co ON co.id = c.company_id LEFT JOIN employee_profiles p ON p.contact_id = c.id`;
const shape = (r: Record<string, unknown>): Emp => {
  const e = r as unknown as Emp;
  return { ...e, national: e.nationality === e.country, wage: fromMinor(toMinor(e.basic) + toMinor(e.housing) + toMinor(e.transport) + toMinor(e.otherAllowance)) };
};
const payOf = (e: Emp): P.PayStructure => ({ basic: toMinor(e.basic), housing: toMinor(e.housing), transport: toMinor(e.transport), other: toMinor(e.otherAllowance) });

export async function employees(db: Db, companyId: string): Promise<Emp[]> {
  return (await db.query(`${EMP_SQL} WHERE c.company_id = $1 AND c.is_employee ORDER BY c.name`, [companyId])).rows.map(shape);
}
export async function employee(db: Db, id: string): Promise<Emp> {
  const r = (await db.query(`${EMP_SQL} WHERE c.id = $1 AND c.is_employee`, [id])).rows[0] ?? notFound();
  return shape(r);
}

export interface ProfileInput {
  nationality?: string | null; idNumber?: string | null; passportNo?: string | null; dateOfBirth?: string | null; joinDate?: string | null; contractType?: string | null; contractEnd?: string | null;
  basic?: string | null; housing?: string | null; transport?: string | null; otherAllowance?: string | null; iban?: string | null; bankRouting?: string | null; wpsPersonId?: string | null;
  insuranceNo?: string | null; insuranceRegistered?: string | null; annualLeaveDays?: string | number | null; openingLeaveDays?: string | null; openingAsOf?: string | null; openingEos?: string | null; openingLeaveProvision?: string | null; openingTicketProvision?: string | null;
  leaveCycleMonths?: string | number | null; leaveCycleDays?: string | number | null; ticketCycleMonths?: string | number | null; ticketAmount?: string | null;
  ticketFamily?: boolean; family?: { name?: string; relation?: string; ticketAmount?: string | null }[];
}

export async function saveProfile(db: Db, contactId: string, p: ProfileInput): Promise<void> {
  const e = await employee(db, contactId);
  // Outside Saudi Arabia the staff details stay simple: no insurance (GOSI), WPS, end-of-service, contract vacation cycle, air ticket or family ticket details are kept.
  if (e.country !== 'SA' && e.country !== 'OM') p = { ...p, insuranceNo: null, insuranceRegistered: null, wpsPersonId: null, bankRouting: null, openingEos: '0', leaveCycleMonths: null, leaveCycleDays: null,
    ticketCycleMonths: null, ticketAmount: '0', ticketFamily: false, family: [], openingLeaveProvision: '0', openingTicketProvision: '0' } as ProfileInput;
  const nationality = String(p.nationality ?? '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(nationality)) bad('Choose the nationality.', 'err.nationality');
  const join = dateOrNull(p.joinDate) ?? bad('Enter the join date.', 'err.joinDate');
  const basic = money(p.basic);
  if (basic <= 0n) bad('Enter the basic salary.', 'err.basicSalary');
  const iban = t(p.iban)?.replace(/\s+/g, '').toUpperCase() ?? null;
  if (iban && !/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(iban)) bad('Check the IBAN.', 'err.iban');
  const leaveDays = p.annualLeaveDays === '' || p.annualLeaveDays == null ? null : Number(p.annualLeaveDays);
  if (leaveDays !== null && (!Number.isInteger(leaveDays) || leaveDays < 0 || leaveDays > 60)) bad('Annual leave is 0 to 60 days a year.', 'err.leaveDays');
  const whole = (v: unknown) => (v === '' || v == null ? null : Number(v));
  const cycleMonths = whole(p.leaveCycleMonths), cycleDays = whole(p.leaveCycleDays), ticketMonths = whole(p.ticketCycleMonths), ticketAmount = money(p.ticketAmount);
  const problem = LT.leaveTermsProblem(cycleMonths, cycleDays);
  if (problem === 'both') bad('Enter both how often the vacation is due and how many days it is.', 'err.leaveTermsBoth');
  if (problem === 'range') bad('A vacation is due every 6 to 60 months and lasts 1 to 120 days.', 'err.leaveTermsRange');
  if (problem === 'law' && e.country === 'SA') bad(`The contract cannot give less than the law: at least ${LT.legalMinDays(cycleMonths!)} days every ${cycleMonths} months (21 days a year).`, 'err.leaveTermsLaw');
  if (ticketMonths !== null && (!Number.isInteger(ticketMonths) || ticketMonths < 6 || ticketMonths > LT.MAX_CYCLE_MONTHS)) bad('An air ticket is due every 6 to 60 months.', 'err.ticketTermsRange');
  if (ticketAmount < 0n) bad('The ticket value cannot be negative.', 'err.amount');
  if (ticketAmount > 0n && ticketMonths === null) bad('Enter how often the air ticket is due.', 'err.ticketTermsRange');
  const family = p.ticketFamily ? (Array.isArray(p.family) ? p.family : []).map((m) => {
    const name = String(m?.name ?? '').trim(), relation = String(m?.relation ?? '');
    if (!name || name.length > 120) bad('Enter the name of each family member.', 'err.familyName');
    if (!['spouse', 'child', 'parent', 'other'].includes(relation)) bad('Choose how each family member is related.', 'err.familyRelation');
    const amount = money(m?.ticketAmount);
    if (amount < 0n) bad('The ticket value cannot be negative.', 'err.amount');
    return { name, relation, amount };
  }) : [];
  if (family.length > 20) bad('A contract lists at most 20 family members.', 'err.familyCount');
  const opening = String(p.openingLeaveDays ?? '').trim() || '0';
  if (!/^-?\d+(\.\d{1,2})?$/.test(opening)) bad('Leave days have at most 2 decimals.', 'err.leaveDays');
  const v = [contactId, e.companyId, nationality, t(p.idNumber), t(p.passportNo), dateOrNull(p.dateOfBirth), join, p.contractType === 'limited' ? 'limited' : 'unlimited',
    dateOrNull(p.contractEnd), fromMinor(basic), fromMinor(money(p.housing)), fromMinor(money(p.transport)), fromMinor(money(p.otherAllowance)), iban,
    t(p.bankRouting), t(p.wpsPersonId), t(p.insuranceNo), dateOrNull(p.insuranceRegistered), leaveDays, opening, dateOrNull(p.openingAsOf), fromMinor(money(p.openingEos)),
    cycleMonths, cycleDays, ticketMonths, fromMinor(ticketAmount), !!p.ticketFamily, fromMinor(money(p.openingLeaveProvision)), fromMinor(money(p.openingTicketProvision))];
  await db.query(
    `INSERT INTO employee_profiles (contact_id, company_id, nationality, id_number, passport_no, date_of_birth, join_date, contract_type, contract_end,
       basic, housing, transport, other_allowance, iban, bank_routing, wps_person_id, insurance_no, insurance_registered, annual_leave_days,
       opening_leave_days, opening_as_of, opening_eos, leave_cycle_months, leave_cycle_days, ticket_cycle_months, ticket_amount, ticket_family, opening_leave_provision, opening_ticket_provision)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29)
     ON CONFLICT (contact_id) DO UPDATE SET nationality=$3, id_number=$4, passport_no=$5, date_of_birth=$6, join_date=$7, contract_type=$8, contract_end=$9,
       basic=$10, housing=$11, transport=$12, other_allowance=$13, iban=$14, bank_routing=$15, wps_person_id=$16, insurance_no=$17, insurance_registered=$18,
       annual_leave_days=$19, opening_leave_days=$20, opening_as_of=$21, opening_eos=$22,
       leave_cycle_months=$23, leave_cycle_days=$24, ticket_cycle_months=$25, ticket_amount=$26, ticket_family=$27, opening_leave_provision=$28, opening_ticket_provision=$29`, v);
  // the family on the contract: the list sent replaces the list kept (the provision uses their total; it is not a posted record)
  await db.query('DELETE FROM employee_family_tickets WHERE contact_id = $1', [contactId]);
  for (const [i, m] of family.entries()) await db.query('INSERT INTO employee_family_tickets (company_id, contact_id, name, relation, ticket_amount, position) VALUES ($1,$2,$3,$4,$5,$6)', [e.companyId, contactId, m.name, m.relation, fromMinor(m.amount), i]);
}

export async function hrSettings(db: Db, companyId: string) {
  const r = (await db.query(`SELECT employer_id AS "employerId", bank_routing AS "bankRouting", insurance_no AS "insuranceNo" FROM company_hr_settings WHERE company_id = $1`, [companyId])).rows[0];
  return r ?? { employerId: null, bankRouting: null, insuranceNo: null };
}
export async function saveHrSettings(db: Db, companyId: string, s: { employerId?: string; bankRouting?: string; insuranceNo?: string }) {
  await db.query(`INSERT INTO company_hr_settings (company_id, employer_id, bank_routing, insurance_no) VALUES ($1,$2,$3,$4)
    ON CONFLICT (company_id) DO UPDATE SET employer_id=$2, bank_routing=$3, insurance_no=$4`, [companyId, t(s.employerId), t(s.bankRouting), t(s.insuranceNo)]);
}

// ------------------------------------------------------------------ leave
export interface LeaveRow { id: string; contactId: string; name: string; nameAr: string | null; kind: string; startDate: string; endDate: string; days: number; reason: string | null;
  status: string; createdBy: string | null; decidedBy: string | null }
async function leaves(db: Db, companyId: string, where = '', args: unknown[] = []): Promise<LeaveRow[]> {
  return (await db.query(
    `SELECT l.id, l.contact_id AS "contactId", c.name, c.name_ar AS "nameAr", l.kind, l.start_date::text AS "startDate", l.end_date::text AS "endDate", l.days,
            l.reason, l.status, person_name(l.created_by) AS "createdBy", person_name(l.decided_by) AS "decidedBy"
     FROM leave_requests l JOIN contacts c ON c.id = l.contact_id WHERE l.company_id = $1 ${where} ORDER BY l.start_date DESC`, [companyId, ...args])).rows;
}
export const listLeave = (db: Db, companyId: string, status = '') =>
  leaves(db, companyId, status ? 'AND l.status = $2' : '', status ? [status] : []);

export async function saveLeave(db: Db, companyId: string, x: { contactId?: string; kind?: string; startDate?: string; endDate?: string; reason?: string; approve?: boolean }): Promise<string> {
  if (!x.contactId) bad('Choose the employee.', 'err.employee');
  const kind = ['annual', 'sick', 'unpaid', 'other_paid'].includes(String(x.kind)) ? String(x.kind) : bad('Choose the type of leave.', 'err.leaveKind');
  const start = dateOrNull(x.startDate) ?? bad('Enter the dates.', 'err.date');
  const end = dateOrNull(x.endDate) ?? start;
  if (end < start) bad('The last day is before the first day.', 'err.leaveDates');
  const e = await employee(db, x.contactId!);
  if (e.joinDate && start < e.joinDate) bad('The leave starts before the person joined.', 'err.leaveBeforeJoin');
  return (await db.query(
    `INSERT INTO leave_requests (company_id, contact_id, kind, start_date, end_date, days, reason, status, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8, app_user_id()) RETURNING id`,
    [companyId, x.contactId, kind, start, end, P.daysBetween(start, end), t(x.reason), x.approve ? 'approved' : 'requested'])).rows[0].id;
}
export async function decideLeave(db: Db, id: string, status: string): Promise<void> {
  if (!['approved', 'rejected', 'cancelled'].includes(status)) bad('Choose approve, reject or cancel.', 'err.leaveStatus');
  if (status !== 'approved' && (await db.query('SELECT 1 FROM employee_vacations WHERE leave_id = $1', [id])).rows.length)
    bad('This leave is a recorded vacation with its air ticket posted, so it is not cancelled here.', 'err.vacationRecorded');
  const { rowCount } = await db.query('UPDATE leave_requests SET status = $2 WHERE id = $1', [id, status]);
  if (!rowCount) notFound();
}

/** What the leave balance needs of a person: the same fields whether it is read in HR or on the employee's own page. */
export interface LeaveBasis { joinDate: string | null; leavingDate: string | null; annualLeaveDays: number | null; openingLeaveDays: string; openingAsOf: string | null; country: P.Country;
  leaveCycleMonths?: number | null; leaveCycleDays?: number | null }
const dayNo = (iso: string) => Math.floor(Date.parse(`${iso}T00:00:00Z`) / 86_400_000);
/** Annual leave: earned to the date (by law or the person's own days a year), plus the opening balance, less approved annual leave. `approved` are the days of approved annual leave, each a first and last day. */
export function leaveBalanceFrom(e: LeaveBasis, asOf: string, approved: { start: string; end: string }[]): { earned: number; opening: number; taken: number; balance: number } {
  if (!e.joinDate) return { earned: 0, opening: 0, taken: 0, balance: 0 };
  const from = e.openingAsOf && e.openingAsOf > e.joinDate ? addDays(e.openingAsOf, 1) : e.joinDate;
  const until = e.leavingDate && e.leavingDate < asOf ? e.leavingDate : asOf;
  const terms = { leaveCycleMonths: e.leaveCycleMonths ?? null, leaveCycleDays: e.leaveCycleDays ?? null };    // the contract, never below the law
  // Saudi Arabia: the law's 21 / 30 days is the floor and the contract cycle can raise it. Elsewhere: only the days a year the company gives this person (none typed = none earned).
  const earnedTo = (to: string) => (e.country === 'SA' ? LT.earnedWithTerms(e.joinDate!, to, e.annualLeaveDays, terms) : e.annualLeaveDays ? P.leaveEarnedHundredths('SA', e.joinDate!, to, e.annualLeaveDays) : 0);
  const earnedAll = earnedTo(until);
  const earnedBefore = from > e.joinDate ? earnedTo(prevDay(from)) : 0;
  const earned = Math.max(earnedAll - earnedBefore, 0);
  const opening = Math.round(Number(e.openingLeaveDays) * 100);
  let days = 0;
  for (const r of approved) if (r.end >= from && r.start <= until) days += dayNo(r.end < until ? r.end : until) - dayNo(r.start > from ? r.start : from) + 1;
  const taken = days * 100;
  return { earned: earned / 100, opening: opening / 100, taken: taken / 100, balance: (earned + opening - taken) / 100 };
}
export async function leaveBalance(db: Db, e: Emp, asOf: string): Promise<{ earned: number; opening: number; taken: number; balance: number }> {
  const approved = (await db.query<{ start: string; end: string }>(
    `SELECT start_date::text AS start, end_date::text AS "end" FROM leave_requests WHERE contact_id = $1 AND kind = 'annual' AND status = 'approved'`, [e.id])).rows;
  // Oman: when a person's own contract gives no days a year, the company's default from its HR rules applies.
  const eff = e.country === 'OM' && e.annualLeaveDays == null ? { ...e, annualLeaveDays: (await companyHrRules(db, e.companyId))?.annualLeaveDays ?? null } : e;
  return leaveBalanceFrom(eff, asOf, approved);
}
export async function leaveBalances(db: Db, companyId: string, asOf = today()) {
  const out = [];
  const companyDays = (await companyHrRules(db, companyId))?.annualLeaveDays ?? 0;       // Oman: the company's default days a year
  for (const e of (await employees(db, companyId)).filter((x) => x.hasProfile && !x.settled)) {
    out.push({ contactId: e.id, name: e.name, nameAr: e.nameAr, employeeNo: e.employeeNo, perYear: e.annualLeaveDays ?? (e.country === 'SA' ? P.annualLeaveDays(e.country, e.joinDate!, asOf) : companyDays), ...(await leaveBalance(db, e, asOf)),
      leaveCycleMonths: e.leaveCycleMonths, leaveCycleDays: e.leaveCycleDays, ticketAmount: fromMinor(ticketTotal(e)), ticketCycleMonths: e.ticketCycleMonths, wage: e.wage, ...(await vacationOutlook(db, e, asOf)) });
  }
  return out;
}

/** Days of approved leave of a kind inside the month. */
async function leaveDaysIn(db: Db, contactId: string, kind: string, from: string, to: string): Promise<number> {
  return (await db.query(
    `SELECT coalesce(sum(least(end_date, $4::date) - greatest(start_date, $3::date) + 1), 0)::int AS d FROM leave_requests
     WHERE contact_id = $1 AND kind = $2 AND status = 'approved' AND end_date >= $3 AND start_date <= $4`, [contactId, kind, from, to])).rows[0].d;
}

// ------------------------------------------------------------------ attendance (monthly sheet)
const monthStartOf = (periodEnd: string) => `${periodEnd.slice(0, 7)}-01`;
const checkMonth = (periodEnd: unknown): string => {
  const p = String(periodEnd ?? '');
  if (!DATE.test(p) || monthEnd(p) !== p) bad('Choose the month.', 'err.date');
  return p;
};
/** Employees on the books in a month: joined by its end, not settled before it starts. */
const inMonth = (e: Emp, periodEnd: string) => e.hasProfile && e.joinDate! <= periodEnd && (!e.leavingDate || e.leavingDate >= monthStartOf(periodEnd));

export async function attendance(db: Db, companyId: string, periodEnd: string) {
  checkMonth(periodEnd);
  const sheet = new Map((await db.query(`SELECT contact_id, absent_days, overtime_hours::text AS ot, notes FROM hr_attendance WHERE company_id = $1 AND period_end = $2`,
    [companyId, periodEnd])).rows.map((r) => [r.contact_id, r]));
  const posted = (await db.query(`SELECT 1 FROM payroll_runs WHERE company_id = $1 AND period_end = $2 AND status <> 'draft'`, [companyId, periodEnd])).rows.length > 0;
  const rows = [];
  for (const e of (await employees(db, companyId)).filter((x) => inMonth(x, periodEnd))) {
    const a = sheet.get(e.id);
    const from = monthStartOf(periodEnd);
    const fromClock = (await db.query('SELECT has_days FROM attendance_month_totals($1, $2)', [e.id, periodEnd])).rows[0].has_days as boolean;
    rows.push({ contactId: e.id, fromClock, name: e.name, nameAr: e.nameAr, employeeNo: e.employeeNo, absentDays: a?.absent_days ?? 0, overtimeHours: a?.ot ?? '0.00', notes: a?.notes ?? '',
      annualLeave: await leaveDaysIn(db, e.id, 'annual', from, periodEnd), sickLeave: await leaveDaysIn(db, e.id, 'sick', from, periodEnd),
      unpaidLeave: await leaveDaysIn(db, e.id, 'unpaid', from, periodEnd), otherLeave: await leaveDaysIn(db, e.id, 'other_paid', from, periodEnd) });
  }
  return { periodEnd, posted, rows };
}

export async function saveAttendance(db: Db, companyId: string, periodEnd: string, rows: { contactId?: string; employeeNo?: string; absentDays?: unknown; overtimeHours?: unknown; notes?: string }[]) {
  checkMonth(periodEnd);
  const staff = await employees(db, companyId);
  const problems: string[] = [];
  // A string is iterable, so a mistyped body would otherwise be walked character by character and reported as a list
  // of unknown employee numbers. Say the shape is wrong instead.
  rows = listOf(rows, 'attendance rows');
  for (const r of rows) {
    const e = staff.find((x) => (r.contactId && x.id === r.contactId) || (r.employeeNo && x.employeeNo === String(r.employeeNo).trim()));
    if (!e) { problems.push(String(r.employeeNo ?? r.contactId ?? '?')); continue; }
    const absent = Number(String(r.absentDays ?? '0').trim() || 0);
    if (!Number.isInteger(absent) || absent < 0 || absent > 31) bad(`Absent days for ${e.name} must be a whole number of days.`, 'err.absentDays', [e.name]);
    let ot: number;
    try { ot = P.hoursToHundredths(String(r.overtimeHours ?? '0')); } catch { return bad(`Overtime hours for ${e.name} have at most 2 decimals.`, 'err.overtimeHours', [e.name]); }
    // A month that comes from the time clock keeps its numbers; only the notes change here.
    const clock = (await db.query('SELECT has_days, absent, overtime::text FROM attendance_month_totals($1, $2)', [e.id, periodEnd])).rows[0];
    if (clock.has_days) {
      await db.query(`UPDATE hr_attendance SET notes = $3 WHERE contact_id = $1 AND period_end = $2`, [e.id, periodEnd, t(r.notes)]);
      continue;
    }
    await db.query(`INSERT INTO hr_attendance (company_id, contact_id, period_end, absent_days, overtime_hours, notes) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (contact_id, period_end) DO UPDATE SET absent_days = $4, overtime_hours = $5, notes = $6`, [companyId, e.id, periodEnd, absent, (ot / 100).toFixed(2), t(r.notes)]);
  }
  if (problems.length) bad('Some employee numbers were not found.', 'err.attendanceUnknown', problems);
  return { saved: rows.length };
}

/** Attendance file: employee number, absent days, overtime hours (comma, semicolon or tab separated; a header line is skipped). */
export function parseAttendanceCsv(text: string) {
  return String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    .map((l) => l.split(/[,;\t]/).map((c) => c.trim().replace(/^"|"$/g, '')))
    .filter((c) => c.length >= 2 && /\d/.test(c[1] ?? ''))
    .map(([employeeNo, absentDays, overtimeHours]) => ({ employeeNo, absentDays, overtimeHours: overtimeHours ?? '0' }));
}

// ------------------------------------------------------------------ loans and advances
export async function listLoans(db: Db, companyId: string) {
  await saudiOnly(db, companyId);
  return (await db.query(
    `SELECT l.id, l.number, l.contact_id AS "contactId", c.name, c.name_ar AS "nameAr", l.issue_date::text AS "issueDate", l.amount::text, l.installment::text,
            loan_balance(l.id)::numeric(18,2)::text AS balance, l.notes, l.entry_id AS "entryId"
     FROM employee_loans l JOIN contacts c ON c.id = l.contact_id WHERE l.company_id = $1 ORDER BY l.issue_date DESC, l.number DESC`, [companyId])).rows;
}
async function openLoan(db: Db, contactId: string): Promise<{ id: string; installment: Minor; balance: Minor } | null> {
  const r = (await db.query(
    `SELECT id, installment::text, loan_balance(id)::text AS balance FROM employee_loans WHERE contact_id = $1 AND loan_balance(id) > 0 ORDER BY issue_date LIMIT 1`, [contactId])).rows[0];
  return r ? { id: r.id, installment: toMinor(r.installment), balance: toMinor(r.balance) } : null;
}
export async function issueLoan(db: Db, companyId: string, x: { contactId?: string; date?: string; amount?: string; installment?: string; bankAccountId?: string; notes?: string }): Promise<string> {
  await saudiOnly(db, companyId);
  if (!x.contactId) bad('Choose the employee.', 'err.employee');
  const e = await employee(db, x.contactId!);
  if (e.companyId !== companyId) notFound();
  if (e.settled) bad('This person has left.', 'err.employeeLeft');
  if (await openLoan(db, e.id)) bad('This person still has a loan being repaid. Finish it first.', 'err.loanOpen');
  const date = dateOrNull(x.date) ?? bad('Enter the date.', 'err.date');
  const amount = money(x.amount), installment = money(x.installment) || amount;
  if (amount <= 0n) bad('Enter the amount.', 'err.amount');
  if (installment > amount) bad('The monthly repayment cannot be more than the loan.', 'err.loanInstallment');
  const bank = await bankAccount(db, companyId, x.bankAccountId);
  const id = randomUUID();
  const number = await nextNumber(db, companyId, 'loan', 'LN-');
  const entryId = await postEntry(db, { companyId, entryDate: date, memo: `${number} · ${e.name}`, sourceType: 'employee_loan', sourceId: id,
    lines: [{ accountId: await accountByCode(db, companyId, SYSTEM_ACCOUNTS.employeeLoans), debit: fromMinor(amount) }, { accountId: bank, credit: fromMinor(amount) }] });
  await db.query(`INSERT INTO employee_loans (id, company_id, contact_id, number, issue_date, amount, installment, paid_from, entry_id, notes, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, app_user_id())`, [id, companyId, e.id, number, date, fromMinor(amount), fromMinor(installment), bank, entryId, t(x.notes)]);
  return id;
}

// ------------------------------------------------------------------ end of service
async function provisionHeld(db: Db, e: Emp): Promise<Minor> {
  const r = (await db.query(`SELECT coalesce(sum(l.eos_accrual), 0)::text AS v FROM payroll_lines l JOIN payroll_runs r ON r.id = l.run_id
    WHERE l.contact_id = $1 AND r.status <> 'draft'`, [e.id])).rows[0].v;
  return toMinor(e.openingEos) + toMinor(r);
}

// ------------------------------------------------------------------ leave and air-ticket provisions, vacations (0138)
/** Only people whose contract gives terms have these provisions; with none, nothing is booked and the books already posted do not move. */
const hasLeaveTerms = (e: Emp) => e.leaveCycleMonths != null && e.leaveCycleDays != null;
/** What one round of tickets is worth under the contract: the employee's, plus the family's when the contract includes them. */
const ticketTotal = (e: Emp): Minor => toMinor(e.ticketAmount) + (e.ticketFamily ? toMinor(e.familyTickets) : 0n);
const hasTicketTerms = (e: Emp) => ticketTotal(e) > 0n && e.ticketCycleMonths != null;
const postedSum = async (db: Db, col: 'leave_accrual' | 'ticket_accrual', contactId: string): Promise<Minor> =>
  toMinor((await db.query(`SELECT coalesce(sum(l.${col}), 0)::text AS v FROM payroll_lines l JOIN payroll_runs r ON r.id = l.run_id WHERE l.contact_id = $1 AND r.status <> 'draft'`, [contactId])).rows[0].v);
async function leaveProvisionHeld(db: Db, e: Emp): Promise<Minor> {
  const used = toMinor((await db.query(`SELECT coalesce(sum(pay_from_provision), 0)::text AS v FROM live_vacations WHERE contact_id = $1`, [e.id])).rows[0].v);
  return toMinor(e.openingLeaveProvision) + (await postedSum(db, 'leave_accrual', e.id)) - used;
}
/** Days of recorded vacation after a date (still to come): their pay has already left the provision, so the balance the provision follows is taken down by them now. */
async function vacationDaysAfter(db: Db, contactId: string, asOf: string): Promise<number> {
  return (await db.query(`SELECT coalesce(sum(end_date - greatest(start_date - 1, $2::date)), 0)::int AS d FROM live_vacations WHERE contact_id = $1 AND end_date > $2::date`, [contactId, asOf])).rows[0].d;
}
/** Days of recorded vacation inside a month. The salary for them is not paid in the month: the vacation pay was paid when the vacation was recorded. */
async function vacationDaysIn(db: Db, contactId: string, from: string, to: string): Promise<number> {
  return (await db.query(`SELECT coalesce(sum(least(end_date, $3::date) - greatest(start_date, $2::date) + 1), 0)::int AS d FROM live_vacations WHERE contact_id = $1 AND start_date <= $3::date AND end_date >= $2::date`, [contactId, from, to])).rows[0].d;
}
async function ticketProvisionHeld(db: Db, e: Emp): Promise<Minor> {
  const used = toMinor((await db.query(`SELECT coalesce(sum(ticket_from_provision), 0)::text AS v FROM live_vacations WHERE contact_id = $1`, [e.id])).rows[0].v);
  return toMinor(e.openingTicketProvision) + (await postedSum(db, 'ticket_accrual', e.id)) - used;
}
/** The vacation last taken (first and last day), or null. */
async function lastVacation(db: Db, contactId: string): Promise<{ start: string; end: string } | null> {
  return (await db.query(`SELECT start_date::text AS start, end_date::text AS "end" FROM live_vacations WHERE contact_id = $1 ORDER BY start_date DESC LIMIT 1`, [contactId])).rows[0] ?? null;
}
/** What a payroll month books for one person: each provision's target at the month end less what is already held (negative releases it). */
async function provisionAccruals(db: Db, e: Emp, periodEnd: string): Promise<{ leave: Minor; ticket: Minor }> {
  if (e.settled || !e.joinDate) return { leave: 0n, ticket: 0n };
  const end = e.leavingDate && e.leavingDate < periodEnd ? e.leavingDate : periodEnd;
  let leave = 0n, ticket = 0n;
  if (hasLeaveTerms(e)) {
    const bal = await leaveBalance(db, e, end);
    const owed = Math.round(bal.balance * 100) - (await vacationDaysAfter(db, e.id, end)) * 100;
    leave = LT.leaveTarget(owed, toMinor(e.wage)) - await leaveProvisionHeld(db, e);
  }
  if (hasTicketTerms(e)) {
    const last = await lastVacation(db, e.id);
    ticket = LT.ticketTarget(ticketTotal(e), e.ticketCycleMonths!, last && last.start >= e.joinDate ? last.start : e.joinDate, end) - await ticketProvisionHeld(db, e);
  }
  return { leave, ticket };
}

/** When each person's next vacation is due: a cycle after the join date or after the return from the last one. Only for people with contract terms. */
export async function vacationOutlook(db: Db, e: Emp, asOf: string) {
  if (!e.joinDate || !hasLeaveTerms(e)) return { nextDue: null as string | null, dueInDays: null as number | null, lastStart: null as string | null, lastEnd: null as string | null };
  const last = await lastVacation(db, e.id);
  const nextDue = LT.nextVacationDue(e.joinDate, last?.end ?? null, e.leaveCycleMonths!);
  return { nextDue, dueInDays: P.daysBetween(asOf, nextDue) - 1, lastStart: last?.start ?? null, lastEnd: last?.end ?? null };
}

export interface VacationInput { contactId?: string; startDate?: string; endDate?: string; ticketCost?: string | null; bankAccountId?: string; ticketDate?: string; note?: string }
/** The checks a vacation needs, with the days, the air ticket and the vacation pay worked out. Used when it is asked for and again when it is posted. */
async function prepareVacation(db: Db, companyId: string, x: VacationInput) {
  const e = x.contactId ? await employee(db, x.contactId) : bad('Choose the employee.', 'err.employee');
  if (e.companyId !== companyId) notFound();
  if (!e.hasProfile || !e.joinDate) bad('Enter this person\'s HR details first.', 'err.noProfile');
  if (e.settled) bad('This person\'s final settlement is already done.', 'err.settled');
  const start = dateOrNull(x.startDate) ?? bad('Enter the dates.', 'err.date');
  const end = dateOrNull(x.endDate) ?? bad('Enter the dates.', 'err.date');
  const days = end < start ? bad('The last day is before the first day.', 'err.leaveDates') : P.daysBetween(start, end);
  const cost = x.ticketCost === undefined || x.ticketCost === null || x.ticketCost === '' ? ticketTotal(e) : money(x.ticketCost);
  if (cost < 0n) bad('The ticket cannot cost less than nothing.', 'err.amount');
  const pay = P.leaveDaysPay(e.country, payOf(e), days * 100, await hrRulesFor(db, e.companyId));
  return { e, start, end, days, cost, pay };
}

/** Posts a vacation: the annual leave is approved for those days; the vacation pay (the days at a day's pay of the full wage) is paid now, out of the leave provision first;
 *  the air ticket (the employee and any family on the contract) is posted as an expense, out of the ticket provision first. The salary stops for the vacation days and
 *  starts again on the return day: payroll takes those days off the month. This is the last step: people reach it only through the two approvals (decideVacationRequest). */
export async function recordVacation(db: Db, companyId: string, x: VacationInput): Promise<string> {
  await hrCountry(db, companyId);
  const { e, start, end, days, cost, pay } = await prepareVacation(db, companyId, x);
  const leaveId = await saveLeave(db, companyId, { contactId: e.id, kind: 'annual', startDate: start, endDate: end, approve: true, reason: 'Vacation' });
  const id = randomUUID();
  let entryId: string | null = null, payFromProvision = 0n, ticketFromProvision = 0n, bank: string | null = null;
  if (pay + cost > 0n) {
    bank = await bankAccount(db, companyId, x.bankAccountId);
    const heldLeave = await leaveProvisionHeld(db, e), heldTicket = await ticketProvisionHeld(db, e);
    payFromProvision = heldLeave > 0n ? (heldLeave < pay ? heldLeave : pay) : 0n;
    ticketFromProvision = heldTicket > 0n ? (heldTicket < cost ? heldTicket : cost) : 0n;
    const acc = (code: string) => accountByCode(db, companyId, code);
    const lines = [
      ...(payFromProvision > 0n ? [{ accountId: await acc(SYSTEM_ACCOUNTS.leaveProvision), debit: fromMinor(payFromProvision) }] : []),
      ...(pay - payFromProvision > 0n ? [{ accountId: await acc(SYSTEM_ACCOUNTS.leaveExpense), costCentreId: e.costCentreId, debit: fromMinor(pay - payFromProvision) }] : []),
      ...(ticketFromProvision > 0n ? [{ accountId: await acc(SYSTEM_ACCOUNTS.ticketProvision), debit: fromMinor(ticketFromProvision) }] : []),
      ...(cost - ticketFromProvision > 0n ? [{ accountId: await acc(SYSTEM_ACCOUNTS.ticketExpense), costCentreId: e.costCentreId, debit: fromMinor(cost - ticketFromProvision) }] : []),
      { accountId: bank, credit: fromMinor(pay + cost) },
    ];
    entryId = await postEntry(db, { companyId, entryDate: dateOrNull(x.ticketDate) ?? today(), memo: `Vacation pay and air ticket · ${e.name}`, sourceType: 'employee_vacation', sourceId: id, lines });
  }
  await db.query(`INSERT INTO employee_vacations (id, company_id, contact_id, leave_id, start_date, end_date, days, ticket_cost, ticket_from_provision, vacation_pay, pay_from_provision, paid_from, entry_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`, [id, companyId, e.id, leaveId, start, end, days, fromMinor(cost), fromMinor(ticketFromProvision), fromMinor(pay), fromMinor(payFromProvision), bank, entryId]);
  return id;
}

// ------------------------------------------------------------------ vacation requests: HR asks, then the company's own approval steps, then it is posted (0141)
/** Who is asked, step by step, to approve a vacation; set under Approvals > Rules by people who can approve. `people` are who can be chosen (members who can post). */
export async function vacationSteps(db: Db, companyId: string) {
  await hrCountry(db, companyId);
  const canEdit = (await db.query('SELECT app_can_approve($1) AS a', [companyId])).rows[0].a as boolean;
  const steps = (await db.query(`SELECT s.position, s.label, coalesce(json_agg(json_build_object('userId', a.user_id, 'name', person_name(a.user_id)) ORDER BY person_name(a.user_id)) FILTER (WHERE a.user_id IS NOT NULL), '[]') AS approvers
    FROM vacation_approval_steps s LEFT JOIN vacation_step_approvers a ON a.company_id = s.company_id AND a.position = s.position
    WHERE s.company_id = $1 GROUP BY s.position, s.label ORDER BY s.position`, [companyId])).rows;
  const people = (await db.query(`SELECT user_id AS "userId", name, role FROM vacation_candidates($1) ORDER BY name`, [companyId])).rows;
  return { canEdit, steps, people };
}
export async function saveVacationSteps(db: Db, companyId: string, input: unknown): Promise<void> {
  await hrCountry(db, companyId);
  if (!(await db.query('SELECT app_can_approve($1) AS a', [companyId])).rows[0].a) throw new HttpError(403, 'Your role does not allow approving.', 'err.roleNoApprove');
  const list = Array.isArray(input) ? input as { label?: unknown; userIds?: unknown }[] : bad('Add the steps.', 'err.format');
  if (list.length > 5) bad('A vacation can have at most 5 approval steps.', 'err.vacationSteps');
  const steps = list.map((x, i) => {
    const ids = Array.isArray(x?.userIds) ? [...new Set((x.userIds as unknown[]).filter((v): v is string => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v)))] : [];
    if (!ids.length) bad('Choose at least one person for each step.', 'err.vacationStepPeople');
    const label = typeof x?.label === 'string' && x.label.trim() ? x.label.trim().slice(0, 60) : `Step ${i + 1}`;
    return { position: i + 1, label, ids };
  });
  const ok = new Set((await db.query('SELECT user_id FROM vacation_candidates($1)', [companyId])).rows.map((x) => x.user_id as string));
  if (steps.some((st) => st.ids.some((id) => !ok.has(id)))) bad('Choose people of this company who can post entries.', 'err.vacationApprover');
  await db.query('DELETE FROM vacation_step_approvers WHERE company_id = $1', [companyId]);
  await db.query('DELETE FROM vacation_approval_steps WHERE company_id = $1', [companyId]);
  for (const st of steps) {
    await db.query('INSERT INTO vacation_approval_steps (company_id, position, label) VALUES ($1,$2,$3)', [companyId, st.position, st.label]);
    for (const id of st.ids) {
      await db.query('INSERT INTO vacation_step_approvers (company_id, position, user_id) VALUES ($1,$2,$3)', [companyId, st.position, id]);
    }
  }
}

/** What the signed-in person may do about vacations: ask for one (HRM edit), see the list (HRM access, or being one of the approvers). */
export async function vacationAccess(db: Db, companyId: string) {
  const role = (await db.query('SELECT permissions FROM app_client_role($1)', [companyId])).rows[0];
  const hrm = role ? accessTo(role.permissions, 'HRM') : 'edit';
  const approver = !!(await db.query('SELECT 1 FROM vacation_step_approvers WHERE company_id = $1 AND user_id = app_user_id() LIMIT 1', [companyId])).rows[0];
  return { approver, mayRequest: hrm === 'edit', maySee: hrm !== 'none' || approver };
}

export async function requestVacation(db: Db, companyId: string, x: VacationInput): Promise<string> {
  await hrCountry(db, companyId);
  const { e, start, end, days, cost } = await prepareVacation(db, companyId, x);
  const bank = await bankAccount(db, companyId, x.bankAccountId);
  const note = typeof x.note === 'string' && x.note.trim() ? x.note.trim().slice(0, 300) : null;
  return (await db.query(`INSERT INTO vacation_requests (company_id, contact_id, start_date, end_date, days, ticket_cost, paid_from, pay_date, note, requested_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,app_user_id()) RETURNING id`, [companyId, e.id, start, end, days, fromMinor(cost), bank, dateOrNull(x.ticketDate) ?? today(), note])).rows[0].id;
}

/** Asks for a vacation. Approval is never mandatory: when the company has set approval steps (Approvals > Rules) the request waits for them; when it has set none,
 *  the vacation is recorded straight away, exactly as it was before approval steps existed (the owner's decision of 2026-12-10). */
export async function submitVacation(db: Db, companyId: string, x: VacationInput): Promise<{ id: string; posted: boolean }> {
  await hrCountry(db, companyId);
  const steps = (await db.query('SELECT count(*)::int AS n FROM vacation_approval_steps WHERE company_id = $1', [companyId])).rows[0].n as number;
  if (steps === 0) return { id: await recordVacation(db, companyId, x), posted: true };
  return { id: await requestVacation(db, companyId, x), posted: false };
}

const REQUEST_COLS = `r.id, r.company_id AS "companyId", r.contact_id AS "contactId", c.name, c.name_ar AS "nameAr", r.start_date::text AS "startDate", r.end_date::text AS "endDate", r.days,
  r.ticket_cost::text AS "ticketCost", r.paid_from AS "paidFrom", r.pay_date::text AS "payDate", r.note, r.status, r.reason, r.current_step AS "currentStep",
  r.requested_by = app_user_id() AS mine, r.vacation_id AS "vacationId", r.requested_at::text AS "requestedAt", r.rejected_at::text AS "rejectedAt",
  person_name(r.requested_by) AS "requestedByName", person_name(r.rejected_by) AS "rejectedByName",
  (SELECT coalesce(json_agg(json_build_object('position', s.position, 'label', s.label, 'approvedAt', s.approved_at::text,
      'approvedBy', person_name(s.approved_by),
      'approvers', (SELECT coalesce(json_agg(person_name(x) ORDER BY person_name(x)), '[]'::json) FROM unnest(s.approver_ids) x),
      'mayApprove', app_user_id() = ANY (s.approver_ids)) ORDER BY s.position), '[]'::json) FROM vacation_request_steps s WHERE s.request_id = r.id) AS steps,
  (SELECT count(*) FROM vacation_request_steps s WHERE s.request_id = r.id AND s.approved_by = app_user_id())::int AS "myApprovals"`;
type StepRow = { position: number; label: string; approvedAt: string | null; approvedBy: string | null; approvers: string[]; mayApprove: boolean };

function withRights<T extends { status: string; mine: boolean; currentStep: number; steps: StepRow[]; myApprovals: number }>(r: T) {
  const open = r.status === 'requested';
  const cur = r.steps.find((s) => s.position === r.currentStep);
  const canDecide = open && !!cur?.mayApprove && !r.mine && r.myApprovals === 0;
  const canReject = open && !!cur?.mayApprove;
  return { ...r, canDecide, canReject, canCancel: open && r.mine, waitingFor: open && cur ? { label: cur.label, names: cur.approvers } : null };
}

export async function listVacationRequests(db: Db, companyId: string) {
  await hrCountry(db, companyId);
  const a = await vacationAccess(db, companyId);
  if (!a.maySee) throw new HttpError(403, 'Your role does not allow this.', 'err.roleNoAccess');
  const rows = (await db.query(`SELECT ${REQUEST_COLS} FROM vacation_requests r JOIN contacts c ON c.id = r.contact_id WHERE r.company_id = $1 ORDER BY r.requested_at DESC`, [companyId])).rows;
  const posted = new Map((await db.query(`SELECT r.id, r.vacation_id AS "vacationId", x.reason AS "cancelReason" FROM vacation_requests r
    LEFT JOIN vacation_cancellations x ON x.vacation_id = r.vacation_id WHERE r.company_id = $1 AND r.vacation_id IS NOT NULL`, [companyId])).rows.map((x) => [x.id as string, x]));
  const out = [];
  for (const r of rows) {
    let vacationPay: string | null = null;
    if (r.status === 'requested') { try { const e = await employee(db, String(r.contactId)); vacationPay = fromMinor(P.leaveDaysPay(e.country, payOf(e), Number(r.days) * 100, await hrRulesFor(db, e.companyId))); } catch { vacationPay = null; } }
    const p = posted.get(String(r.id));
    out.push({ ...withRights(r), vacationPay, vacationId: p?.vacationId ?? null, vacationCancelReason: p?.cancelReason ?? null });
  }
  return { mayRequest: a.mayRequest, approver: a.approver, requests: out };
}
/** How many vacation requests wait for this person's approval. */
export async function vacationsToDecide(db: Db, companyId: string): Promise<number> {
  const co = (await db.query('SELECT country FROM companies WHERE id = $1', [companyId])).rows[0];
  if (co && co.country !== 'SA') return 0;
  return (await db.query(`SELECT count(*)::int AS n FROM vacation_requests r JOIN vacation_request_steps s ON s.request_id = r.id AND s.position = r.current_step
    WHERE r.company_id = $1 AND r.status = 'requested' AND app_user_id() = ANY (s.approver_ids) AND r.requested_by <> app_user_id()
      AND NOT EXISTS (SELECT 1 FROM vacation_request_steps p WHERE p.request_id = r.id AND p.approved_by = app_user_id())`, [companyId])).rows[0].n;
}

/** One decision on a request: approve (the person's own step; the last approval posts the vacation), reject (with a reason) or cancel (only the person who asked). */
export async function decideVacationRequest(db: Db, id: string, action: string, reason?: string): Promise<{ companyId: string; moved: boolean }> {
  const r = (await db.query(`SELECT r.*, start_date::text AS start_text, end_date::text AS end_text, pay_date::text AS pay_text, ticket_cost::text AS cost_text
    FROM vacation_requests r WHERE id = $1 FOR UPDATE`, [id])).rows[0];
  if (!r) notFound();
  if (!['approve', 'reject', 'cancel'].includes(action)) bad('Choose approve, reject or cancel.', 'err.vacationAction');
  const why = typeof reason === 'string' ? reason.trim().slice(0, 300) : '';
  if (action === 'reject' && !why) bad('Say why it is rejected.', 'err.vacationReason');
  if (r.status !== 'requested') bad('This vacation request is closed.', 'err.vacationClosed');
  const out = { companyId: r.company_id as string, moved: false };
  if (action === 'cancel') { await db.query(`UPDATE vacation_requests SET status = 'cancelled' WHERE id = $1`, [id]); return out; }
  if (action === 'reject') { await db.query(`UPDATE vacation_requests SET status = 'rejected', reason = $2 WHERE id = $1`, [id, why]); return out; }
  const steps = (await db.query('SELECT position, approver_ids, approved_by FROM vacation_request_steps WHERE request_id = $1 ORDER BY position', [id])).rows as { position: number; approver_ids: string[]; approved_by: string | null }[];
  const me = (await db.query('SELECT app_user_id() AS me')).rows[0].me as string;
  const cur = steps.find((s) => s.position === r.current_step);
  if (!cur || !cur.approver_ids.includes(me)) throw new HttpError(403, 'You are not one of the people who approve this step.', 'err.vacationNotApprover');
  if (me === r.requested_by) throw new HttpError(403, 'You cannot approve your own request.', 'err.vacationOwnRequest');
  if (steps.some((s) => s.approved_by === me)) throw new HttpError(403, 'You already approved an earlier step of this request; another person approves this step.', 'err.vacationSamePerson');
  if (r.current_step < steps.length) {
    await db.query(`UPDATE vacation_requests SET current_step = current_step + 1 WHERE id = $1`, [id]);
    return { ...out, moved: true };
  }
  // the last approval: post the vacation and close the request in the same transaction
  const vacationId = await recordVacation(db, r.company_id, { contactId: r.contact_id, startDate: r.start_text, endDate: r.end_text, ticketCost: r.cost_text, bankAccountId: r.paid_from, ticketDate: r.pay_text });
  await db.query(`UPDATE vacation_requests SET status = 'approved', vacation_id = $2 WHERE id = $1`, [id, vacationId]);
  return out;
}
export async function listVacations(db: Db, companyId: string) {
  await hrCountry(db, companyId);
  return (await db.query(`SELECT v.id, v.contact_id AS "contactId", c.name, c.name_ar AS "nameAr", v.start_date::text AS "startDate", v.end_date::text AS "endDate", v.days,
      v.vacation_pay::text AS "vacationPay", v.pay_from_provision::text AS "payFromProvision", v.ticket_cost::text AS "ticketCost", v.ticket_from_provision::text AS "ticketFromProvision", v.entry_id AS "entryId",
      x.reason AS "cancelReason", x.cancelled_at AS "cancelledAt", person_name(x.cancelled_by) AS "cancelledBy"
    FROM employee_vacations v JOIN contacts c ON c.id = v.contact_id
    LEFT JOIN vacation_cancellations x ON x.vacation_id = v.id WHERE v.company_id = $1 ORDER BY v.start_date DESC`, [companyId])).rows;
}

/** Cancels a recorded vacation: the vacation pay and air ticket entry is reversed on the date given (today by default), the leave is cancelled,
 *  and the salary for those days is paid by payroll again. The record itself stays, with the reason. A locked month refuses the reversal. */
export async function cancelVacation(db: Db, companyId: string, id: string, x: { reason?: string; date?: string }): Promise<void> {
  await hrCountry(db, companyId);
  const reason = String(x.reason ?? '').trim();
  if (!reason) bad('Say why the vacation is cancelled.', 'err.vacationCancelReason');
  if (reason.length > 300) bad('The reason can be at most 300 characters.', 'err.format');
  const v = (await db.query('SELECT company_id FROM employee_vacations WHERE id = $1', [id])).rows[0] ?? notFound();
  if (v.company_id !== companyId) notFound();
  try { await db.query('SELECT cancel_vacation($1, $2, $3)', [id, reason, dateOrNull(x.date) ?? today()]); }
  catch (e) {
    const m = String((e as Error)?.message ?? '');
    if (/already cancelled/.test(m)) throw new HttpError(400, m, 'err.vacationCancelled');
    if (/cannot cancel a vacation/.test(m)) throw new HttpError(403, m, 'err.vacationCancelRole');
    if (/Payroll is posted for these dates/.test(m)) throw new HttpError(400, 'Payroll is already posted for these days, so this vacation can no longer be cancelled here.', 'err.vacationCancelPayroll');
    throw e;
  }
}

/** End of service for everyone: what the law gives today (and on resignation) next to the provision in the books. */
export async function eosSummary(db: Db, companyId: string, asOf = today()) {
  const rules = await hrRulesFor(db, companyId);
  const rows = [];
  for (const e of (await employees(db, companyId)).filter((x) => x.hasProfile && !x.settled && x.joinDate! <= asOf)) {
    const pay = payOf(e);
    const full = P.endOfService({ country: e.country, joinDate: e.joinDate!, endDate: asOf, pay, reason: 'termination', national: e.national, rules });
    const resign = P.endOfService({ country: e.country, joinDate: e.joinDate!, endDate: asOf, pay, reason: 'resignation', national: e.national, rules });
    const accrued = P.endOfService({ country: e.country, joinDate: e.joinDate!, endDate: asOf, pay, reason: 'termination', national: e.national, rules }, true);
    rows.push({ contactId: e.id, name: e.name, nameAr: e.nameAr, employeeNo: e.employeeNo, joinDate: e.joinDate, serviceDays: full.serviceDays,
      basis: fromMinor(full.basis), full: fromMinor(full.amount), onResignation: fromMinor(resign.amount), accrued: fromMinor(accrued.amount), provision: fromMinor(await provisionHeld(db, e)) });
  }
  const books = (await db.query(`SELECT coalesce(sum(l.credit - l.debit), 0)::numeric(18,2)::text AS v FROM journal_lines l JOIN accounts a ON a.id = l.account_id
    WHERE a.company_id = $1 AND a.code = $2`, [companyId, SYSTEM_ACCOUNTS.eosProvision])).rows[0].v;
  return { asOf, rows, books };
}

/** What a final settlement would pay: end of service by the reason, unused leave, less a loan still open. */
export async function settlementPreview(db: Db, contactId: string, x: { leavingDate?: string; reason?: string }) {
  const e = await employee(db, contactId);
  const rules = await hrRulesFor(db, e.companyId);
  if (!e.hasProfile) bad('Enter this person\'s HR details first.', 'err.noProfile');
  if (e.settled) bad('This person\'s final settlement is already done.', 'err.settled');
  const leavingDate = dateOrNull(x.leavingDate) ?? bad('Enter the leaving date.', 'err.date');
  if (leavingDate < e.joinDate!) bad('The leaving date is before the join date.', 'err.leavingDate');
  const reason = P.LEAVING_REASONS.includes(x.reason as P.LeavingReason) ? (x.reason as P.LeavingReason) : bad('Choose why the person is leaving.', 'err.leavingReason');
  const pay = payOf(e);
  const eos = P.endOfService({ country: e.country, joinDate: e.joinDate!, endDate: leavingDate, pay, reason, national: e.national, rules });
  const leave = await leaveBalance(db, { ...e, leavingDate }, leavingDate);
  const leaveHundredths = Math.max(Math.round(leave.balance * 100), 0);
  const leavePay = P.leaveDaysPay(e.country, pay, leaveHundredths, rules);
  const loan = await openLoan(db, e.id);
  const loanRecovered = loan ? (loan.balance < eos.amount + leavePay ? loan.balance : eos.amount + leavePay) : 0n;
  const provision = await provisionHeld(db, e);
  const adv = await MA.forSettlement(db, e.companyId, e.id, eos.amount + leavePay - loanRecovered);   // advance salary still owed (0101)
  return { contactId: e.id, name: e.name, leavingDate, reason, serviceDays: eos.serviceDays, basis: fromMinor(eos.basis), share: eos.share, eosFull: fromMinor(eos.full),
    eosAmount: fromMinor(eos.amount), leaveDays: (leaveHundredths / 100).toFixed(2), leavePay: fromMinor(leavePay), loanId: loan?.id ?? null, loanBalance: fromMinor(loan?.balance ?? 0n),
    loanRecovered: fromMinor(loanRecovered), provision: fromMinor(provision), totalDue: fromMinor(eos.amount + leavePay - loanRecovered - adv.take), costCentreId: e.costCentreId,
    advanceBalance: fromMinor(adv.owed), advanceRecovered: fromMinor(adv.take), advanceLeft: fromMinor(adv.left), advanceWarn: adv.warn, advancePct: adv.pct, advanceLimit: adv.limit };
}

/** Records the final settlement and posts it; the amount due waits in 2210 Salaries payable until paid. */
export async function settle(db: Db, contactId: string, x: { leavingDate?: string; reason?: string }): Promise<string> {
  const s = await settlementPreview(db, contactId, x);
  const e = await employee(db, contactId);
  const id = randomUUID();
  const acc = (code: string) => accountByCode(db, e.companyId, code);
  const eos = toMinor(s.eosAmount), provision = toMinor(s.provision), leavePay = toMinor(s.leavePay), loan = toMinor(s.loanRecovered), advance = toMinor(s.advanceRecovered), due = toMinor(s.totalDue);
  const lines = [
    ...(provision > 0n ? [{ accountId: await acc(SYSTEM_ACCOUNTS.eosProvision), debit: fromMinor(provision) }] : provision < 0n ? [{ accountId: await acc(SYSTEM_ACCOUNTS.eosProvision), credit: fromMinor(-provision) }] : []),
    ...(eos - provision > 0n ? [{ accountId: await acc(SYSTEM_ACCOUNTS.eosExpense), costCentreId: e.costCentreId, debit: fromMinor(eos - provision) }]
      : eos - provision < 0n ? [{ accountId: await acc(SYSTEM_ACCOUNTS.eosExpense), costCentreId: e.costCentreId, credit: fromMinor(provision - eos) }] : []),
    ...(leavePay > 0n ? [{ accountId: await acc(SYSTEM_ACCOUNTS.salaries), costCentreId: e.costCentreId, debit: fromMinor(leavePay) }] : []),
    ...(loan > 0n ? [{ accountId: await acc(SYSTEM_ACCOUNTS.employeeLoans), credit: fromMinor(loan) }] : []),
    ...(advance > 0n ? [{ accountId: await acc('1155'), credit: fromMinor(advance) }] : []),
    ...(due > 0n ? [{ accountId: await acc(SYSTEM_ACCOUNTS.salariesPayable), credit: fromMinor(due) }] : []),
  ];
  // the leave and air-ticket provisions held for this person are released now (0138): the leave pay above is charged to salaries, so the provision comes back to the accrual expense
  for (const [held, prov, exp] of [[await leaveProvisionHeld(db, e), SYSTEM_ACCOUNTS.leaveProvision, SYSTEM_ACCOUNTS.leaveExpense], [await ticketProvisionHeld(db, e), SYSTEM_ACCOUNTS.ticketProvision, SYSTEM_ACCOUNTS.ticketExpense]] as const) {
    if (held === 0n) continue;
    const mag = fromMinor(held < 0n ? -held : held), [p, x] = [await acc(prov), await acc(exp)];
    lines.push(held > 0n ? { accountId: p, debit: mag } : { accountId: p, credit: mag }, held > 0n ? { accountId: x, costCentreId: e.costCentreId, credit: mag } : { accountId: x, costCentreId: e.costCentreId, debit: mag });
  }
  if (lines.length < 2) bad('There is nothing to settle for this person.', 'err.nothingToSettle');
  const entryId = await postEntry(db, { companyId: e.companyId, entryDate: s.leavingDate, memo: `Final settlement · ${e.name}`, sourceType: 'eos_settlement', sourceId: id, lines });
  await db.query(`INSERT INTO eos_settlements (id, company_id, contact_id, leaving_date, reason, service_days, eos_amount, provision, leave_days, leave_pay, loan_id,
      loan_recovered, advance_recovered, total_due, entry_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15, app_user_id())`,
    [id, e.companyId, e.id, s.leavingDate, s.reason, s.serviceDays, s.eosAmount, s.provision, s.leaveDays, s.leavePay, loan > 0n ? s.loanId : null, s.loanRecovered, s.advanceRecovered, s.totalDue, entryId]);
  if (advance > 0n) await MA.recordSettlement(db, e.companyId, e.id, id, s.leavingDate, advance);
  return id;
}
export async function listSettlements(db: Db, companyId: string) {
  await hrCountry(db, companyId);
  return (await db.query(`SELECT s.id, s.contact_id AS "contactId", c.name, c.name_ar AS "nameAr", s.leaving_date::text AS "leavingDate", s.reason, s.service_days AS "serviceDays",
      s.eos_amount::text AS "eosAmount", s.leave_days::text AS "leaveDays", s.leave_pay::text AS "leavePay", s.loan_recovered::text AS "loanRecovered", s.total_due::text AS "totalDue", s.entry_id AS "entryId"
    FROM eos_settlements s JOIN contacts c ON c.id = s.contact_id WHERE s.company_id = $1 ORDER BY s.leaving_date DESC`, [companyId])).rows;
}

// ------------------------------------------------------------------ payroll
const LINE_COLS = `l.id, l.contact_id AS "contactId", c.name, c.name_ar AS "nameAr", c.employee_no AS "employeeNo", c.job_title AS "jobTitle", l.cost_centre_id AS "costCentreId",
  l.unpaid_days AS "unpaidDays", l.absent_days AS "absentDays", l.sick_unpaid AS "sickUnpaid", l.overtime_hours::text AS "overtimeHours", l.loan_id AS "loanId", l.note,
  l.basic::text, l.housing::text, l.transport::text, l.other_allowance::text AS "otherAllowance", l.overtime::text, l.bonus::text, l.gross::text, l.absence::text, l.sick::text,
  l.insurance_employee::text AS "insuranceEmployee", l.insurance_employer::text AS "insuranceEmployer", l.loan::text, l.advance::text, l.other_deductions::text AS "otherDeductions",
  l.net::text, l.eos_accrual::text AS "eosAccrual", l.leave_accrual::text AS "leaveAccrual", l.ticket_accrual::text AS "ticketAccrual", l.vacation_days AS "vacationDays"`;
const RUN_COLS = `r.id, r.period_end::text AS "periodEnd", r.status, r.total_gross::text AS "totalGross", r.total_net::text AS "totalNet", r.total_employer::text AS "totalEmployer",
  r.entry_id AS "entryId", r.payment_entry_id AS "paymentEntryId", r.paid_on::text AS "paidOn", person_name(r.created_by) AS "createdBy", person_name(r.posted_by) AS "postedBy",
  (SELECT count(*) FROM payroll_lines l WHERE l.run_id = r.id)::int AS people`;

export const listRuns = async (db: Db, companyId: string) =>
  (await db.query(`SELECT ${RUN_COLS} FROM payroll_runs r WHERE r.company_id = $1 ORDER BY r.period_end DESC`, [companyId])).rows;

export async function getRun(db: Db, id: string) {
  const run = (await db.query(`SELECT ${RUN_COLS}, r.company_id AS "companyId" FROM payroll_runs r WHERE r.id = $1`, [id])).rows[0] ?? notFound();
  const lines = (await db.query(`SELECT ${LINE_COLS} FROM payroll_lines l JOIN contacts c ON c.id = l.contact_id WHERE l.run_id = $1 ORDER BY c.name`, [id])).rows;
  for (const l of lines as Record<string, string>[]) l.advanceBalance = fromMinor(await MA.balanceAfter(db, l.contactId!, run.status, toMinor(l.advance!)));
  const sum = (k: string) => fromMinor(lines.reduce((s: Minor, l: Record<string, string>) => s + toMinor(l[k]!), 0n));
  const totals = Object.fromEntries(['basic', 'housing', 'transport', 'otherAllowance', 'overtime', 'bonus', 'gross', 'absence', 'sick', 'insuranceEmployee', 'insuranceEmployer',
    'loan', 'advance', 'otherDeductions', 'net', 'eosAccrual', 'leaveAccrual', 'ticketAccrual'].map((k) => [k, sum(k)]));
  const missing = (await employees(db, run.companyId)).filter((e) => !e.hasProfile && e.status === 'active').map((e) => e.name);
  return { ...run, lines, totals, missingDetails: missing };
}

/** One person's month from their HR details, leave, attendance and loan; kept bonus, other deductions and note. */
async function computeLine(db: Db, e: Emp, periodEnd: string, kept: { bonus: Minor; otherDeductions: Minor; note: string | null }, runId: string | null = null) {
  const from = monthStartOf(periodEnd);
  const att = (await db.query(`SELECT absent_days, overtime_hours::text AS ot FROM hr_attendance WHERE contact_id = $1 AND period_end = $2`, [e.id, periodEnd])).rows[0];
  // Manpower rental (0100): the hours of approved timesheets add to overtime and unpaid days; changes after an earlier payroll was posted come as adjustments
  const mp = (await db.query(`SELECT coalesce(sum(extra_hours), 0)::text AS ot, coalesce(sum(unpaid_days), 0)::int AS days FROM manpower_payroll_inputs
    WHERE contact_id = $1 AND month = $2::date AND status = 'active' AND NOT late`, [e.id, from])).rows[0];
  const adj = toMinor((await db.query(`SELECT coalesce(sum(amount), 0)::text AS a FROM manpower_payroll_adjustments
    WHERE contact_id = $1 AND applied_run_id IS NULL AND month < $2::date AND (draft_run_id IS NULL OR draft_run_id = $3)`, [e.id, from, runId])).rows[0].a);
  const unpaid = await leaveDaysIn(db, e.id, 'unpaid', from, periodEnd);
  const vacation = await vacationDaysIn(db, e.id, from, periodEnd);          // paid when the vacation was recorded, so not paid again in the salary
  const sickNow = await leaveDaysIn(db, e.id, 'sick', from, periodEnd);
  const yearAgo = addDays(from, -365);
  const sickBefore = await leaveDaysIn(db, e.id, 'sick', yearAgo, prevDay(from));
  const loan = e.settled ? null : await openLoan(db, e.id);
  const pay = payOf(e);
  const rules = await hrRulesFor(db, e.companyId);
  const base: P.PayLineInput = { rules, country: e.country, national: e.national, registeredOn: e.insuranceRegistered, pay, periodEnd, joinDate: e.joinDate!, endDate: e.leavingDate,
    unpaidLeaveDays: unpaid + vacation, absentDays: (att?.absent_days ?? 0) + mp.days, sickUnpaidHundredths: P.sickUnpaidHundredths(e.country, sickBefore, sickNow, rules),
    overtimeHundredths: P.hoursToHundredths(att?.ot ?? '0') + P.hoursToHundredths(mp.ot), bonus: kept.bonus + (adj > 0n ? adj : 0n), otherDeductions: kept.otherDeductions + (adj < 0n ? -adj : 0n), loanDeduction: 0n };
  const before = P.payLine(base);
  const loanDeduction = loan ? [loan.installment, loan.balance, before.net > 0n ? before.net : 0n].reduce((a, b) => (a < b ? a : b)) : 0n;
  const l = P.payLine({ ...base, loanDeduction });
  if (l.net < 0n) bad(`Deductions for ${e.name} are more than the pay this month. Lower the other deductions.`, 'err.payrollNegative', [e.name]);
  // advance salary (0101): taken back from what is left, by the plan, within the monthly cap
  const advance = (await MA.dueForPayroll(db, e.id, periodEnd, l.net, (await manpowerRules(db, e.companyId)).advanceRecoveryCapPct)).total;
  let eos = 0n;
  if (!e.settled) {
    const end = e.leavingDate && e.leavingDate < periodEnd ? e.leavingDate : periodEnd;
    const target = P.endOfService({ country: e.country, joinDate: e.joinDate!, endDate: end, pay, reason: 'termination', national: e.national, rules }, true).amount;
    eos = target - await provisionHeld(db, e);
  }
  const prov = await provisionAccruals(db, e, periodEnd);                    // leave and air ticket: booked by payroll, never on the payslip
  return { l, advance, netFinal: l.net - advance, loanId: loanDeduction > 0n ? loan!.id : null, unpaid, absent: base.absentDays, sickUnpaid: base.sickUnpaidHundredths, ot: (base.overtimeHundredths / 100).toFixed(2), eos,
    leaveAcc: prov.leave, ticketAcc: prov.ticket, vacation, ...kept };
}

/** What the manpower adjustments already counted in this draft added to a person's bonus or took off (so a recalculation never counts them twice). */
async function countedAdjustment(db: Db, runId: string, contactId: string): Promise<Minor> {
  return toMinor((await db.query(`SELECT coalesce(sum(amount), 0)::text AS a FROM manpower_payroll_adjustments WHERE draft_run_id = $1 AND contact_id = $2 AND applied_run_id IS NULL`, [runId, contactId])).rows[0].a);
}
async function writeLines(db: Db, runId: string, companyId: string, periodEnd: string) {
  const kept = new Map<string, { bonus: Minor; otherDeductions: Minor; note: string | null }>();
  for (const r of (await db.query(`SELECT contact_id, bonus::text, other_deductions::text AS od, note FROM payroll_lines WHERE run_id = $1`, [runId])).rows) {
    const counted = await countedAdjustment(db, runId, r.contact_id);
    const bonus = toMinor(r.bonus) - (counted > 0n ? counted : 0n), od = toMinor(r.od) - (counted < 0n ? -counted : 0n);
    kept.set(r.contact_id, { bonus: bonus > 0n ? bonus : 0n, otherDeductions: od > 0n ? od : 0n, note: r.note as string | null });
  }
  await db.query('UPDATE manpower_payroll_adjustments SET draft_run_id = NULL WHERE draft_run_id = $1 AND applied_run_id IS NULL', [runId]);
  await db.query('DELETE FROM payroll_lines WHERE run_id = $1', [runId]);
  for (const e of (await employees(db, companyId)).filter((x) => inMonth(x, periodEnd) && x.status === 'active')) {
    const c = await computeLine(db, e, periodEnd, kept.get(e.id) ?? { bonus: 0n, otherDeductions: 0n, note: null }, runId);
    await db.query(`UPDATE manpower_payroll_adjustments SET draft_run_id = $1 WHERE contact_id = $2 AND applied_run_id IS NULL AND month < $3::date AND (draft_run_id IS NULL OR draft_run_id = $1)`, [runId, e.id, monthStartOf(periodEnd)]);
    const l = c.l;
    await db.query(`INSERT INTO payroll_lines (company_id, run_id, contact_id, cost_centre_id, unpaid_days, absent_days, sick_unpaid, overtime_hours, loan_id, note,
        basic, housing, transport, other_allowance, overtime, bonus, gross, absence, sick, insurance_employee, insurance_employer, loan, advance, other_deductions, net, eos_accrual,
        leave_accrual, ticket_accrual, vacation_days)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29)`,
      [companyId, runId, e.id, e.costCentreId, c.unpaid, c.absent, c.sickUnpaid, c.ot, c.loanId, c.note, ...[l.basic, l.housing, l.transport, l.other, l.overtime, l.bonus, l.gross,
        l.absence, l.sick, l.insuranceEmployee, l.insuranceEmployer, l.loan, c.advance, l.otherDeductions, c.netFinal, c.eos, c.leaveAcc, c.ticketAcc].map(fromMinor), c.vacation]);
  }
}

/** Prepares (or brings up to date) the draft payroll for a month. */
export async function prepareRun(db: Db, companyId: string, periodEnd: string): Promise<string> {
  // Payroll runs on the Saudi rules (GOSI, end of service, the labour-law tiers) for a Saudi company, and on the rules its Administrator entered for an Omani one.
  await hrRulesFor(db, companyId);
  checkMonth(periodEnd);
  if (periodEnd > monthEnd(today())) bad('Payroll cannot be prepared for a future month.', 'err.payrollFuture');
  const existing = (await db.query('SELECT id, status FROM payroll_runs WHERE company_id = $1 AND period_end = $2', [companyId, periodEnd])).rows[0];
  if (existing && existing.status !== 'draft') bad('Payroll for this month is already posted.', 'err.payrollPosted');
  const id = existing?.id ?? (await db.query('INSERT INTO payroll_runs (company_id, period_end, created_by) VALUES ($1, $2, app_user_id()) RETURNING id', [companyId, periodEnd])).rows[0].id;
  await writeLines(db, id, companyId, periodEnd);
  return id;
}

/** Changes a person's bonus, other deductions or note on a draft payroll and works the line out again. */
export async function updateLine(db: Db, lineId: string, x: { bonus?: string; otherDeductions?: string; note?: string }) {
  const r = (await db.query(`SELECT l.run_id, l.contact_id, r.period_end::text AS pe, r.status, r.company_id FROM payroll_lines l JOIN payroll_runs r ON r.id = l.run_id WHERE l.id = $1`, [lineId])).rows[0] ?? notFound();
  if (r.status !== 'draft') bad('Posted payroll never changes. Correct it in a later month.', 'err.payrollPosted');
  const e = await employee(db, r.contact_id);
  const counted = await countedAdjustment(db, r.run_id, r.contact_id);      // the screen shows bonus and deductions with the manpower adjustment in them
  const take = (v: Minor, c: Minor) => (v > c ? v - c : 0n);
  const c = await computeLine(db, e, r.pe, { bonus: take(money(x.bonus), counted > 0n ? counted : 0n), otherDeductions: take(money(x.otherDeductions), counted < 0n ? -counted : 0n), note: t(x.note) }, r.run_id);
  const l = c.l;
  await db.query(`UPDATE payroll_lines SET unpaid_days=$2, absent_days=$3, sick_unpaid=$4, overtime_hours=$5, loan_id=$6, note=$7, basic=$8, housing=$9, transport=$10,
      other_allowance=$11, overtime=$12, bonus=$13, gross=$14, absence=$15, sick=$16, insurance_employee=$17, insurance_employer=$18, loan=$19, advance=$20, other_deductions=$21, net=$22, eos_accrual=$23,
      leave_accrual=$24, ticket_accrual=$25, vacation_days=$26
    WHERE id = $1`, [lineId, c.unpaid, c.absent, c.sickUnpaid, c.ot, c.loanId, c.note, ...[l.basic, l.housing, l.transport, l.other, l.overtime, l.bonus, l.gross, l.absence, l.sick,
      l.insuranceEmployee, l.insuranceEmployer, l.loan, c.advance, l.otherDeductions, c.netFinal, c.eos, c.leaveAcc, c.ticketAcc].map(fromMinor), c.vacation]);
}

export async function deleteDraft(db: Db, id: string) {
  const { rowCount } = await db.query(`DELETE FROM payroll_runs WHERE id = $1 AND status = 'draft'`, [id]);
  if (!rowCount) bad('Only a draft payroll can be removed.', 'err.payrollPosted');
}

/** Brings the draft up to date, then posts it as one journal entry. */
export async function postRun(db: Db, id: string): Promise<string> {
  const run0 = (await db.query('SELECT company_id, period_end::text AS pe, status FROM payroll_runs WHERE id = $1', [id])).rows[0] ?? notFound();
  if (run0.status !== 'draft') bad('Payroll for this month is already posted.', 'err.payrollPosted');
  const companyId: string = run0.company_id, periodEnd: string = run0.pe;
  await writeLines(db, id, companyId, periodEnd);
  const run = await getRun(db, id);
  if (!run.lines.length) bad('There is nobody to pay in this payroll.', 'err.payrollEmpty');
  const acc = (code: string) => accountByCode(db, companyId, code);
  const salaries = await acc(SYSTEM_ACCOUNTS.salaries);
  if ((await db.query('SELECT cost_centre_required FROM accounts WHERE id = $1', [salaries])).rows[0].cost_centre_required) {
    const none = run.lines.filter((l: { costCentreId: string | null }) => !l.costCentreId).map((l: { name: string }) => l.name);
    if (none.length) bad('Salaries need a cost centre. Give these employees a cost centre first.', 'err.payrollCostCentre', none);
  }
  type G = { cc: string | null; salary: Minor; employer: Minor; eos: Minor; leave: Minor; ticket: Minor };
  const groups = new Map<string, G>();
  let insurance = 0n, loans = 0n, advances = 0n, net = 0n, eos = 0n, leaveTotal = 0n, ticketTotal = 0n;
  for (const l of run.lines as Record<string, string>[]) {
    const k = l.costCentreId ?? '';
    const g = groups.get(k) ?? { cc: l.costCentreId ?? null, salary: 0n, employer: 0n, eos: 0n, leave: 0n, ticket: 0n };
    g.salary += toMinor(l.gross!) - toMinor(l.absence!) - toMinor(l.sick!) - toMinor(l.otherDeductions!);
    g.employer += toMinor(l.insuranceEmployer!); g.eos += toMinor(l.eosAccrual!);
    g.leave += toMinor(l.leaveAccrual!); g.ticket += toMinor(l.ticketAccrual!); leaveTotal += toMinor(l.leaveAccrual!); ticketTotal += toMinor(l.ticketAccrual!);
    groups.set(k, g);
    insurance += toMinor(l.insuranceEmployee!) + toMinor(l.insuranceEmployer!); loans += toMinor(l.loan!); advances += toMinor(l.advance!); net += toMinor(l.net!); eos += toMinor(l.eosAccrual!);
  }
  const side = (accountId: string, v: Minor, cc?: string | null) => (v > 0n ? [{ accountId, costCentreId: cc ?? null, debit: fromMinor(v) }] : v < 0n ? [{ accountId, costCentreId: cc ?? null, credit: fromMinor(-v) }] : []);
  const [ins, eosExp, eosProv, loanAcc, payable] = [await acc(SYSTEM_ACCOUNTS.insuranceExpense), await acc(SYSTEM_ACCOUNTS.eosExpense), await acc(SYSTEM_ACCOUNTS.eosProvision),
    await acc(SYSTEM_ACCOUNTS.employeeLoans), await acc(SYSTEM_ACCOUNTS.salariesPayable)];
  // leave and air-ticket provisions (0138): the accounts are only looked up when something is booked, so a company with no contract terms needs neither
  const anyLeave = [...groups.values()].some((g) => g.leave !== 0n), anyTicket = [...groups.values()].some((g) => g.ticket !== 0n);
  const [leaveExp, leaveProv] = anyLeave ? [await acc(SYSTEM_ACCOUNTS.leaveExpense), await acc(SYSTEM_ACCOUNTS.leaveProvision)] : ['', ''];
  const [ticketExp, ticketProv] = anyTicket ? [await acc(SYSTEM_ACCOUNTS.ticketExpense), await acc(SYSTEM_ACCOUNTS.ticketProvision)] : ['', ''];
  for (const [accountId, needs] of [[leaveExp, anyLeave], [ticketExp, anyTicket]] as const) {
    if (needs && (await db.query('SELECT cost_centre_required FROM accounts WHERE id = $1', [accountId])).rows[0].cost_centre_required && [...groups.values()].some((g) => !g.cc))
      bad('Leave and ticket expenses need a cost centre. Give these employees a cost centre first.', 'err.payrollCostCentre', run.lines.filter((l: { costCentreId: string | null }) => !l.costCentreId).map((l: { name: string }) => l.name));
  }
  const lines = [
    ...[...groups.values()].flatMap((g) => [...side(salaries, g.salary, g.cc), ...side(ins, g.employer, g.cc), ...side(eosExp, g.eos, g.cc), ...side(leaveExp, g.leave, g.cc), ...side(ticketExp, g.ticket, g.cc)]),
    ...side(eosProv, -eos), ...side(leaveProv, -leaveTotal), ...side(ticketProv, -ticketTotal), ...side(await acc(SYSTEM_ACCOUNTS.insurancePayable), -insurance), ...side(loanAcc, -loans), ...(advances > 0n ? side(await acc('1155'), -advances) : []), ...side(payable, -net),
  ];
  const entryId = await postEntry(db, { companyId, entryDate: periodEnd, memo: `Payroll ${periodEnd.slice(0, 7)}`, sourceType: 'payroll', sourceId: id, lines });
  await db.query(`UPDATE payroll_runs SET status = 'posted', entry_id = $2, total_gross = $3, total_net = $4, total_employer = $5 WHERE id = $1`,
    [id, entryId, run.totals.gross, run.totals.net, run.totals.insuranceEmployer]);
  await db.query('UPDATE manpower_payroll_adjustments SET applied_run_id = $1 WHERE draft_run_id = $1 AND applied_run_id IS NULL', [id]);
  await MA.recordRecoveries(db, id, companyId, periodEnd);
  return entryId;
}

/** Pays the net salaries from a bank account: Dr 2210 / Cr bank. */
export async function payRun(db: Db, id: string, x: { bankAccountId?: string; date?: string }): Promise<string> {
  const r = (await db.query('SELECT company_id, period_end::text AS pe, status, total_net::text AS net FROM payroll_runs WHERE id = $1', [id])).rows[0] ?? notFound();
  if (r.status === 'draft') bad('Post the payroll before paying it.', 'err.payrollNotPosted');
  if (r.status === 'paid') bad('This payroll is already paid.', 'err.payrollPaid');
  const bank = await bankAccount(db, r.company_id, x.bankAccountId);
  const date = dateOrNull(x.date) ?? bad('Enter the date.', 'err.date');
  if (date < monthStartOf(r.pe)) bad('Salaries are paid in or after their month.', 'err.payDate');
  const entryId = await postEntry(db, { companyId: r.company_id, entryDate: date, memo: `Salaries paid ${r.pe.slice(0, 7)}`, sourceType: 'payroll_payment', sourceId: id,
    lines: [{ accountId: await accountByCode(db, r.company_id, SYSTEM_ACCOUNTS.salariesPayable), debit: r.net }, { accountId: bank, credit: r.net }] });
  await db.query(`UPDATE payroll_runs SET status = 'paid', paid_from = $2, paid_on = $3, payment_entry_id = $4 WHERE id = $1`, [id, bank, date, entryId]);
  return entryId;
}

/** The salary transfer file: the Saudi payroll file for Mudad or the bank. */
export async function wpsFile(db: Db, id: string): Promise<{ fileName: string; contentType: string; content: string }> {
  const run = await getRun(db, id);
  if (run.status === 'draft') bad('Post the payroll before making the salary file.', 'err.payrollNotPosted');
  const staff = new Map((await employees(db, run.companyId)).map((e) => [e.id, e]));
  const missing: string[] = [];
  const rows: P.WpsRow[] = (run.lines as Record<string, string>[]).map((l) => {
    const e = staff.get(l.contactId!)!;
    if (!e.iban) missing.push(e.name);
    // Variable pay is overtime and bonus; fixed pay is the rest of what is paid, so fixed + variable = net.
    const extra = toMinor(l.overtime!) + toMinor(l.bonus!), netPay = toMinor(l.net!);
    const variable = extra < netPay ? extra : netPay, fixed = netPay - variable;
    const deductions = toMinor(l.absence!) + toMinor(l.sick!) + toMinor(l.insuranceEmployee!) + toMinor(l.loan!) + toMinor(l.otherDeductions!);
    return { personId: e.wpsPersonId ?? '', routing: e.bankRouting ?? '', iban: e.iban ?? '', name: e.name, employeeNo: e.employeeNo ?? '', idNumber: e.idNumber ?? '',
      fixed, variable, deductions, net: toMinor(l.net!), leaveDays: 0,
      basic: toMinor(l.basic!), housing: toMinor(l.housing!), otherAllowances: toMinor(l.transport!) + toMinor(l.otherAllowance!) + toMinor(l.overtime!) + toMinor(l.bonus!) };
  });
  if (missing.length) bad('The salary file needs an IBAN for everyone.', 'err.wpsMissing', missing);
  const month = run.periodEnd.slice(0, 7);
  return { fileName: `payroll-${month}.csv`, contentType: 'text/csv', content: P.saudiPayrollCsv(rows) };
}

// ------------------------------------------------------------------ HR documents
const DOC_KINDS = ['national_id', 'iqama', 'passport', 'visa', 'work_permit', 'contract', 'medical_insurance', 'driving_licence', 'other'];
export async function listDocuments(db: Db, companyId: string, contactId?: string) {
  return (await db.query(
    `SELECT d.id, d.contact_id AS "contactId", c.name, c.name_ar AS "nameAr", d.kind, d.number, d.issue_date::text AS "issueDate", d.expiry_date::text AS "expiryDate", d.notes,
            (d.expiry_date - current_date)::int AS "daysLeft", (SELECT count(*) FROM attachments a WHERE a.employee_document_id = d.id)::int AS files
     FROM employee_documents d JOIN contacts c ON c.id = d.contact_id WHERE d.company_id = $1 AND ($2::uuid IS NULL OR d.contact_id = $2)
     ORDER BY d.expiry_date NULLS LAST, c.name`, [companyId, contactId ?? null])).rows;
}
export async function saveDocument(db: Db, companyId: string, x: { contactId?: string; kind?: string; number?: string; issueDate?: string; expiryDate?: string; notes?: string }, id?: string): Promise<string> {
  if (!x.contactId) bad('Choose the employee.', 'err.employee');
  if (!DOC_KINDS.includes(String(x.kind))) bad('Choose the type of document.', 'err.docKind');
  const issue = dateOrNull(x.issueDate), expiry = dateOrNull(x.expiryDate);
  if (issue && expiry && expiry < issue) bad('The expiry date is before the issue date.', 'err.docDates');
  const v = [x.contactId, x.kind, t(x.number), issue, expiry, t(x.notes)];
  if (id) {
    const { rowCount } = await db.query('UPDATE employee_documents SET contact_id=$2, kind=$3, number=$4, issue_date=$5, expiry_date=$6, notes=$7 WHERE id = $1', [id, ...v]);
    if (!rowCount) notFound();
    return id;
  }
  return (await db.query('INSERT INTO employee_documents (company_id, contact_id, kind, number, issue_date, expiry_date, notes) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id', [companyId, ...v])).rows[0].id;
}
export async function deleteDocument(db: Db, id: string) {
  const { rowCount } = await db.query('DELETE FROM employee_documents WHERE id = $1', [id]);
  if (!rowCount) notFound();
}

// ------------------------------------------------------------------ overview
export async function overview(db: Db, companyId: string) {
  const staff = await employees(db, companyId);
  const active = staff.filter((e) => e.status === 'active' && !e.settled);
  const withDetails = active.filter((e) => e.hasProfile);
  const runs = await listRuns(db, companyId);
  const docs = (await listDocuments(db, companyId)).filter((d: { daysLeft: number | null }) => d.daysLeft !== null && d.daysLeft <= 60);
  const pendingLeave = (await listLeave(db, companyId, 'requested')).length;
  const nationals = withDetails.filter((e) => e.national).length;
  const today_ = today();
  const onLeave = (await db.query(`SELECT count(DISTINCT contact_id)::int AS n FROM leave_requests WHERE company_id = $1 AND status = 'approved' AND $2 BETWEEN start_date AND end_date`, [companyId, today_])).rows[0].n;
  return {
    headcount: active.length, withoutDetails: active.length - withDetails.length, nationals, monthlyWages: fromMinor(withDetails.reduce((s, e) => s + toMinor(e.wage), 0n)),
    lastRun: runs[0] ?? null, expiring: docs.slice(0, 8), pendingLeave, onLeave,
  };
}
