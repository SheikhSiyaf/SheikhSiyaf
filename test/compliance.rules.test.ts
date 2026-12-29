// Compliance calendar rules (src/books/compliance.ts): which deadlines a client has and when they fall due.
// Dates worked by hand from the rules in that file (to be confirmed with ZATCA, the FTA and GOSI).
import { describe, it, expect } from 'vitest';
import * as C from '../src/books/compliance.js';

const sa: C.ComplianceCompany = { country: 'SA', vatStatus: 'registered', vatRegistrationDate: null, fyEndMonth: 12, fyEndDay: 31, crExpiry: null, modules: [] };
const due = (list: C.Deadline[], kind: C.DeadlineKind) => list.filter((d) => d.kind === kind).map((d) => `${d.periodEnd ?? ''}>${d.due}`);

describe('VAT returns', () => {
  it('Saudi quarterly: due the last day of the month after the quarter', () => {
    const l = C.deadlinesBetween(sa, C.defaultSettings(sa), '2026-01-01', '2026-12-31');
    expect(due(l, 'vat_return')).toEqual(['2025-12-31>2026-01-31', '2026-03-31>2026-04-30', '2026-06-30>2026-07-31', '2026-09-30>2026-10-31']);
  });
  it('Saudi monthly: every month, due the end of the next month', () => {
    const l = C.deadlinesBetween(sa, { ...C.defaultSettings(sa), vatFrequency: 'monthly' }, '2026-02-01', '2026-04-30');
    expect(due(l, 'vat_return')).toEqual(['2026-01-31>2026-02-28', '2026-02-28>2026-03-31', '2026-03-31>2026-04-30']);
  });
  it('the first period starts on the VAT registration date; none before it and none when unregistered', () => {
    const l = C.deadlinesBetween({ ...sa, vatRegistrationDate: '2026-05-10' }, C.defaultSettings(sa), '2026-01-01', '2026-12-31');
    expect(l.filter((d) => d.kind === 'vat_return').map((d) => `${d.periodStart}..${d.periodEnd}`)).toEqual(['2026-05-10..2026-06-30', '2026-07-01..2026-09-30']);
    expect(C.deadlinesBetween({ ...sa, vatStatus: 'unregistered' }, C.defaultSettings(sa), '2026-01-01', '2026-12-31').filter((d) => d.kind === 'vat_return')).toEqual([]);
  });
  it('quarters are three months long and end in the chosen month', () => {
    expect(C.vatPeriods({ ...C.defaultSettings(sa), vatQuarterEndMonth: 1 }, '2026-01-01', '2026-07-31', null))
      .toEqual([{ start: '2025-11-01', end: '2026-01-31' }, { start: '2026-02-01', end: '2026-04-30' }, { start: '2026-05-01', end: '2026-07-31' }]);
  });
});

describe('Oman VAT returns', () => {
  const om: C.ComplianceCompany = { ...sa, country: 'OM' };
  it('quarterly: due the 30th of the month after the quarter, and the last day when that month is shorter; no Saudi dates', () => {
    const l = C.deadlinesBetween(om, C.defaultSettings(om), '2026-01-01', '2026-12-31');
    expect(due(l, 'vat_return')).toEqual(['2025-12-31>2026-01-30', '2026-03-31>2026-04-30', '2026-06-30>2026-07-30', '2026-09-30>2026-10-30']);
    expect(l.filter((d) => d.kind !== 'vat_return')).toEqual([]);
    expect(due(C.deadlinesBetween(om, { ...C.defaultSettings(om), vatFrequency: 'monthly' }, '2026-02-01', '2026-03-31'), 'vat_return'))
      .toEqual(['2026-01-31>2026-02-28', '2026-02-28>2026-03-30']);
  });
  it('an unregistered Omani company has no return, and Saudi dates do not change', () => {
    expect(C.deadlinesBetween({ ...om, vatStatus: 'unregistered' }, C.defaultSettings(om), '2026-01-01', '2026-12-31')).toEqual([]);
    expect(C.vatDue('SA', '2026-03-31')).toBe('2026-04-30');
    expect(C.vatDue('SA', '2026-01-31')).toBe('2026-02-28');
  });
});

describe('Payroll deadlines (only with HRM)', () => {
  it('Saudi: GOSI by the 15th of the next month', () => {
    const co = { ...sa, modules: ['HRM'] };
    expect(due(C.deadlinesBetween(co, C.defaultSettings(co), '2026-10-01', '2026-11-30'), 'social_insurance')).toEqual(['2026-09-30>2026-10-15', '2026-10-31>2026-11-15']);
    expect(C.deadlinesBetween(sa, C.defaultSettings(sa), '2026-10-01', '2026-11-30').some((d) => d.kind === 'social_insurance')).toBe(false);
  });
});

describe('Yearly deadlines', () => {
  it('Saudi zakat: 120 days after the financial year end', () => {
    expect(due(C.deadlinesBetween(sa, C.defaultSettings(sa), '2026-01-01', '2026-12-31'), 'zakat')).toEqual(['2025-12-31>2026-04-30']);
    const june = { ...sa, fyEndMonth: 6, fyEndDay: 30 };
    expect(due(C.deadlinesBetween(june, C.defaultSettings(june), '2026-01-01', '2026-12-31'), 'zakat')).toEqual(['2026-06-30>2026-10-28']);
  });
  it('the CR or trade licence expiry is a deadline', () => {
    const l = C.deadlinesBetween({ ...sa, crExpiry: '2026-12-20' }, C.defaultSettings(sa), '2026-11-01', '2026-12-31');
    expect(l.filter((d) => d.kind === 'cr_renewal')).toEqual([{ key: 'cr:2026-12-20', kind: 'cr_renewal', due: '2026-12-20' }]);
  });
});

describe('Documents and your own deadlines', () => {
  it('employee documents expiring in the window, keyed by document and date', () => {
    const l = C.deadlinesBetween(sa, C.defaultSettings(sa), '2026-11-01', '2026-11-30', {
      documents: [{ id: 'd1', kind: 'iqama', label: 'Rahul Menon', expiry: '2026-11-20' }, { id: 'd2', kind: 'passport', label: 'Ahmed', expiry: '2027-03-01' }],
    });
    expect(l.filter((d) => d.kind === 'document_expiry')).toEqual([{ key: 'doc:d1:2026-11-20', kind: 'document_expiry', due: '2026-11-20', ref: 'd1', docKind: 'iqama', label: 'Rahul Menon' }]);
  });
  it('repeating deadlines keep their day, falling back to the month end', () => {
    expect(C.occurrences('2026-01-31', 'monthly', '2026-01-01', '2026-04-30')).toEqual(['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30']);
    expect(C.occurrences('2025-05-15', 'quarterly', '2026-01-01', '2026-12-31')).toEqual(['2026-02-15', '2026-05-15', '2026-08-15', '2026-11-15']);
    expect(C.occurrences('2024-02-29', 'yearly', '2025-01-01', '2028-12-31')).toEqual(['2025-02-28', '2026-02-28', '2027-02-28', '2028-02-29']);
    expect(C.occurrences('2026-06-01', 'none', '2026-01-01', '2026-12-31')).toEqual(['2026-06-01']);
    expect(C.occurrences('2027-06-01', 'none', '2026-01-01', '2026-12-31')).toEqual([]);
  });
  it('custom deadlines appear with their own key; the list is sorted by date', () => {
    const l = C.deadlinesBetween(sa, C.defaultSettings(sa), '2026-10-01', '2026-11-30', { custom: [{ id: 'c1', title: 'Municipality licence', firstDue: '2026-11-05', repeat: 'yearly' }] });
    expect(l.map((d) => d.key)).toEqual(['vat:2026-09-30', 'custom:c1:2026-11-05']);
    expect(l[1]).toMatchObject({ kind: 'custom', label: 'Municipality licence', ref: 'c1' });
  });
});

describe('Status', () => {
  it('done, overdue, due within 14 days, or later', () => {
    expect(C.statusOf('2026-11-01', false, '2026-11-03')).toBe('overdue');
    expect(C.statusOf('2026-11-01', true, '2026-11-03')).toBe('done');
    expect(C.statusOf('2026-11-03', false, '2026-11-03')).toBe('soon');
    expect(C.statusOf('2026-11-17', false, '2026-11-03')).toBe('soon');
    expect(C.statusOf('2026-11-18', false, '2026-11-03')).toBe('later');
  });
});
