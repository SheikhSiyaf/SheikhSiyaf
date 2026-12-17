// The sidebar shows each module's main pages; the rest stay reachable (More links, search, addresses). Pages that belong
// to the owner reports disappear for a job title without that access.
import { describe, it, expect } from 'vitest';
import { NAV, moduleOf, menuSubs, moreSubs, subsFor, hiddenFor, navFor } from './nav.ts';

const keys = (m: string, perms?: Record<string, string> | null, fn = menuSubs) => fn(moduleOf(m), perms).map((s) => s.key);

describe('Sidebar', () => {
  it('Manpower has no payroll or reports of its own: they are in HRM and Reports', () => {
    expect(keys('Manpower')).not.toContain('mp-outputs');
    expect(keys('Manpower')).not.toContain('mp-reports');
    expect(keys('Manpower', null, moreSubs)).not.toContain('mp-outputs');
    expect(keys('Reports', null, moreSubs)).toContain('manpower-reports');
    expect(keys('Reports', { Manpower: 'none' }, moreSubs)).not.toContain('manpower-reports');
  });
  it('the Portal menu shows only for a company that has the Portal module (an extra paid module)', () => {
    expect(navFor(['Inventory']).map((m) => m.key)).not.toContain('Portal');
    expect(navFor(['Inventory', 'Portal']).map((m) => m.key)).toContain('Portal');
  });
  it('Sales shows exactly Overview, Customers, Quotations, Invoices, Credit notes, Debit notes and Payments received', () => {
    expect(keys('Sales')).toEqual(['overview', 'customers', 'quotations', 'invoices', 'credit-notes', 'debit-notes', 'payments-received']);
  });
  it('Sales lists nothing under More: recurring invoices, commissions and write-offs have a button on Invoices, statements and reminders are in Reports, the e-invoicing pages and online payments are not listed for clients', () => {
    expect(keys('Sales', null, moreSubs)).toEqual([]);
    expect(NAV.find((m) => m.key === 'Sales')!.subs.filter((x) => x.quiet).map((x) => x.key)).toEqual(['recurring-invoices', 'commissions', 'write-offs', 'online-payments']);
  });
  it('customer and supplier statements are in the Reports menu, and the email log is in Settings', () => {
    expect(keys('Reports', null, moreSubs)).toEqual(expect.arrayContaining(['customer-statements', 'supplier-statements']));
    expect(keys('Settings', null, moreSubs)).toEqual(['email-log']);
  });
  it('no page is lost: every page is either in the menu or in More', () => {
    for (const m of NAV) expect([...menuSubs(m, null), ...moreSubs(m, null)].map((s) => s.key).sort()).toEqual(m.subs.filter((s) => !s.quiet).map((s) => s.key).sort());
  });
  it('every module that has pages has at least one in the menu, and the first page is one you can open', () => {
    for (const m of NAV.filter((x) => x.subs.length)) { expect(menuSubs(m, null).length, m.key).toBeGreaterThan(0); expect(menuSubs(m, null)[0], m.key).toBe(m.subs[0]); }
  });
  it('the menu is short: no module lists more than 8 main pages', () => {
    for (const m of NAV) expect(menuSubs(m, null).length, m.key).toBeLessThanOrEqual(8);
  });
});

describe('Owner reports in the menu', () => {
  const without = { Reports: 'edit', OwnerReports: 'none' };
  it('are listed for a title that has them and for no title (full access)', () => {
    expect(keys('Reports', { Reports: 'edit', OwnerReports: 'view' })).toEqual(expect.arrayContaining(['owner-summary', 'profit-and-loss', 'balance-sheet', 'cash-flow']));
    expect(keys('Reports', null)).toEqual(expect.arrayContaining(['owner-summary', 'profit-and-loss']));
  });
  it('are left out for a title without them, and the first page is then a finance report', () => {
    for (const k of ['owner-summary', 'profit-and-loss', 'balance-sheet', 'cash-flow']) expect(keys('Reports', without)).not.toContain(k);
    expect(keys('Reports', without, subsFor)).not.toContain('owner-summary');
    expect(keys('Reports', without)).toEqual(expect.arrayContaining(['trial-balance', 'vat-return', 'aged-receivables']));
    expect(menuSubs(moduleOf('Reports'), without)[0]!.key).toBe('trial-balance');
  });
});

describe('A company that runs its own books', () => {
  it('has no accounting-firm modules in its menu', () => {
    expect(hiddenFor('company')).toEqual(expect.arrayContaining(['Portal', 'Review']));
    expect(navFor(['Inventory'], null, hiddenFor('company')).map((m) => m.key)).not.toEqual(expect.arrayContaining(['Review']));
    expect(hiddenFor('firm')).toEqual([]);
  });
});

describe('Pages the server hides for a company', () => {
  const hide = ['Sales/online-payments', 'Ledger/go-live'];
  it('online payments and the finished migration leave the menu, the More links and search', () => {
    expect(moreSubs(moduleOf('Sales'), null, hide).map((s) => s.key)).not.toContain('online-payments');
    expect(menuSubs(moduleOf('Ledger'), null, hide).map((s) => s.key)).not.toContain('go-live');
    expect(subsFor(moduleOf('Ledger'), null, hide).map((s) => s.key)).not.toContain('go-live');
  });
  it('nothing else changes, and with nothing hidden the pages are all there', () => {
    expect(subsFor(moduleOf('Sales'), null, hide).length).toBe(subsFor(moduleOf('Sales'), null).length - 1);
    expect(subsFor(moduleOf('Ledger'), null).map((s) => s.key)).toContain('go-live');
  });
});
