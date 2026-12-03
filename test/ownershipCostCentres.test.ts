// Ownership by cost centre (db/migrations/0112, src/books/ownershipService.ts): an owner can hold a different percentage in
// each cost centre; profit and dividends can be shared cost centre by cost centre. Company A is the Saudi fixture company.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as O from '../src/books/ownershipService.js';
import { postEntry } from '../src/ledger/ledger.js';

let f: Fixture;
const form = (v: string) => owner.query('UPDATE companies SET legal_form = $2 WHERE id = $1', [f.a.id, v]);
const clean = async () => {
  const c = await owner.connect();
  try {
    await c.query("SET session_replication_role = 'replica'");
    for (const t of ['owner_transactions', 'ownership_cc_holdings', 'ownership_holdings', 'owners']) await c.query(`DELETE FROM ${t} WHERE company_id = $1`, [f.a.id]);
    await c.query("SET session_replication_role = 'origin'");
  } finally { c.release(); }
};
const person = (name: string) => as(f.staff, (db) => O.saveOwner(db, f.a.id, { name, nameAr: `${name} ع` }));
const hold = (date: string, rows: { ownerId: string; percent: string }[]) => as(f.staff, (db) => O.setHoldings(db, f.a.id, { effectiveFrom: date, holdings: rows }));
const ccHold = (cc: string, date: string, rows: { ownerId: string; percent: string }[]) =>
  as(f.staff, (db) => O.setCostCentreHoldings(db, f.a.id, { costCentreId: cc, effectiveFrom: date, holdings: rows }));
const cents = (v: string) => Math.round(Number(v) * 100);
/** What each owner has been credited in total, from the owner movements of one entry. */
const byOwner = async (entryId: string) => Object.fromEntries((await owner.query(
  `SELECT owner_id, sum(amount)::text AS v FROM owner_transactions WHERE journal_entry_id = $1 GROUP BY owner_id`, [entryId])).rows.map((r) => [r.owner_id, r.v])) as Record<string, string>;
const earn = (date: string, cc: string | null, amount: string) => as(f.staff, (db) => postEntry(db, { companyId: f.a.id, entryDate: date, memo: 'Test income',
  lines: [{ accountId: f.a.cash, debit: amount }, { accountId: f.a.sales, credit: amount, costCentreId: cc }] }));

beforeAll(async () => {
  f = await seed();
  await owner.query('UPDATE accounts SET is_bank = true WHERE id = $1', [f.a.cash]);
});

describe('Setting the percentages of a cost centre', () => {
  it('must total exactly 100, are kept by date, and a cost centre can go back to the company-wide percentages', async () => {
    await clean(); await form('Partnership');
    const a = await person('CC One'), b = await person('CC Two');
    await hold('2027-01-01', [{ ownerId: a, percent: '50' }, { ownerId: b, percent: '50' }]);
    await expect(ccHold(f.a.headOffice, '2027-01-01', [{ ownerId: a, percent: '80' }, { ownerId: b, percent: '19.9999' }])).rejects.toThrow(/100/);
    await ccHold(f.a.headOffice, '2027-01-01', [{ ownerId: a, percent: '80' }, { ownerId: b, percent: '20' }]);
    await ccHold(f.a.headOffice, '2027-07-01', [{ ownerId: a, percent: '10' }, { ownerId: b, percent: '90' }]);
    const at = async (d: string) => (await as(f.staff, (db) => O.overview(db, f.a.id, d))).costCentres.find((c) => c.id === f.a.headOffice)!;
    expect((await at('2027-03-01')).own).toBe(true);
    expect((await at('2027-03-01')).holdings.map((h) => h.percent)).toEqual(['80.0000', '20.0000']);
    expect((await at('2027-08-01')).holdings.map((h) => h.percent)).toEqual(['10.0000', '90.0000']);
    expect((await at('2026-06-01')).own).toBe(false);   // before it was set, the company-wide percentages apply
    // Going back to the company-wide percentages from a date.
    await as(f.staff, (db) => O.setCostCentreHoldings(db, f.a.id, { costCentreId: f.a.headOffice, effectiveFrom: '2028-01-01', useCompanyWide: true }));
    expect((await at('2028-02-01')).own).toBe(false);
    expect((await at('2027-08-01')).own).toBe(true);   // earlier dates keep what applied then
    // The cost centre that has none shows no own percentages.
    const other = (await as(f.staff, (db) => O.overview(db, f.a.id, '2027-08-01'))).costCentres.find((c) => c.id === f.a.branch1)!;
    expect(other.own).toBe(false);
  });

  it('refuses a cost centre or owner of another company, a sole establishment, and a mix-up of owners', async () => {
    await clean(); await form('Partnership');
    const a = await person('Own A'), b = await person('Own B');
    await hold('2027-01-01', [{ ownerId: a, percent: '50' }, { ownerId: b, percent: '50' }]);
    await expect(ccHold(f.b.headOffice, '2027-01-01', [{ ownerId: a, percent: '100' }])).rejects.toThrow();
    await expect(ccHold(f.a.headOffice, '2027-01-01', [{ ownerId: f.b.clientAccountant, percent: '100' }])).rejects.toThrow(/owners of this company/i);
    await expect(ccHold(f.a.headOffice, '2027-01-01', [{ ownerId: a, percent: '50' }, { ownerId: a, percent: '50' }])).rejects.toThrow();
    await expect(ccHold(f.a.headOffice, '2027-01-01', [])).rejects.toThrow();
    await form('Sole establishment');
    await expect(ccHold(f.a.headOffice, '2027-01-01', [{ ownerId: a, percent: '100' }])).rejects.toThrow(/sole/i);
  });
});

describe('Sharing a profit by cost centre', () => {
  it('each cost centre is shared by its own percentages, the rest by the company-wide ones, and it adds up to the halala', async () => {
    await clean(); await form('Partnership');
    const a = await person('Share A'), b = await person('Share B');
    await hold('2027-01-01', [{ ownerId: a, percent: '50' }, { ownerId: b, percent: '50' }]);
    await ccHold(f.a.headOffice, '2027-01-01', [{ ownerId: a, percent: '80' }, { ownerId: b, percent: '20' }]);
    const r = await as(f.staff, (db) => O.allocateProfit(db, f.a.id, { date: '2027-12-31', memo: 'By cost centre', costCentres: [
      { costCentreId: f.a.headOffice, amount: '1000.00' },   // 800 / 200 by its own percentages
      { costCentreId: f.a.branch1, amount: '600.00' },       // no own percentages: 300 / 300
      { costCentreId: null, amount: '100.00' },              // not in any cost centre: 50 / 50
    ] }));
    const tot = await byOwner(r.entryId);
    expect(tot[a]).toBe('1150.00'); expect(tot[b]).toBe('550.00');
    expect(r.parts.map((p) => cents(p.amount)).reduce((x, y) => x + y, 0)).toBe(170000);
    // One balanced entry: retained earnings debited 1,700.00, each owner's current account credited, lines carry the cost centre.
    const l = (await owner.query(`SELECT a.code, l.cost_centre_id, l.debit::text AS d, l.credit::text AS c FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = $1`, [r.entryId])).rows;
    expect(l.reduce((s, x) => s + cents(x.d), 0)).toBe(170000);
    expect(l.reduce((s, x) => s + cents(x.c), 0)).toBe(170000);
    expect(l.filter((x) => x.code === '3100').reduce((s, x) => s + cents(x.d), 0)).toBe(170000);
    expect(l.filter((x) => x.code === '3100' && x.cost_centre_id === f.a.headOffice).reduce((s, x) => s + cents(x.d), 0)).toBe(100000);
    // The movements say which cost centre they came from.
    const m = (await owner.query(`SELECT owner_id, cost_centre_id, amount::text AS v FROM owner_transactions WHERE journal_entry_id = $1`, [r.entryId])).rows;
    expect(m.filter((x) => x.cost_centre_id === f.a.headOffice).map((x) => [x.owner_id, x.v]).sort()).toEqual([[a, '800.00'], [b, '200.00']].sort());
    expect(m.filter((x) => x.cost_centre_id === null)).toHaveLength(2);
    const ov = await as(f.staff, (db) => O.overview(db, f.a.id, '2027-12-31'));
    expect(ov.owners.find((o) => o.id === a)!.current).toBe('1150.00');
  });

  it('uses the percentages of each cost centre on the date of the split', async () => {
    await clean(); await form('Partnership');
    const a = await person('Date A'), b = await person('Date B');
    await hold('2027-01-01', [{ ownerId: a, percent: '50' }, { ownerId: b, percent: '50' }]);
    await ccHold(f.a.headOffice, '2027-01-01', [{ ownerId: a, percent: '100' }, { ownerId: b, percent: '0' }]);
    await ccHold(f.a.headOffice, '2028-01-01', [{ ownerId: a, percent: '0' }, { ownerId: b, percent: '100' }]);
    const early = await as(f.staff, (db) => O.allocateProfit(db, f.a.id, { date: '2027-12-31', costCentres: [{ costCentreId: f.a.headOffice, amount: '10.00' }] }));
    const late = await as(f.staff, (db) => O.allocateProfit(db, f.a.id, { date: '2028-03-31', costCentres: [{ costCentreId: f.a.headOffice, amount: '10.00' }] }));
    expect(await byOwner(early.entryId)).toEqual({ [a]: '10.00' });
    expect(await byOwner(late.entryId)).toEqual({ [b]: '10.00' });
  });

  it('refuses nothing to share, an amount of zero or below, a cost centre twice or of another company, and a company with shares', async () => {
    await clean(); await form('Partnership');
    const a = await person('Bad A');
    await hold('2027-01-01', [{ ownerId: a, percent: '100' }]);
    const go = (costCentres: { costCentreId: string | null; amount: string }[]) => as(f.staff, (db) => O.allocateProfit(db, f.a.id, { date: '2027-12-31', costCentres }));
    await expect(go([])).rejects.toThrow();
    await expect(go([{ costCentreId: f.a.headOffice, amount: '0.00' }])).rejects.toThrow(/above 0/i);
    await expect(go([{ costCentreId: f.a.headOffice, amount: '-5.00' }])).rejects.toThrow();
    await expect(go([{ costCentreId: f.a.headOffice, amount: '1.00' }, { costCentreId: f.a.headOffice, amount: '2.00' }])).rejects.toThrow(/once/i);
    await expect(go([{ costCentreId: f.b.headOffice, amount: '1.00' }])).rejects.toThrow(/cost centre/i);
    await form('Private company');
    await expect(go([{ costCentreId: f.a.headOffice, amount: '1.00' }])).rejects.toThrow(/dividend/i);
  });

  it('an odd amount over three owners still adds up exactly in every cost centre', async () => {
    await clean(); await form('Partnership');
    const a = await person('Odd A'), b = await person('Odd B'), c = await person('Odd C');
    await hold('2027-01-01', [{ ownerId: a, percent: '33.3333' }, { ownerId: b, percent: '33.3333' }, { ownerId: c, percent: '33.3334' }]);
    await ccHold(f.a.branch1, '2027-01-01', [{ ownerId: a, percent: '10' }, { ownerId: b, percent: '45' }, { ownerId: c, percent: '45' }]);
    const r = await as(f.staff, (db) => O.allocateProfit(db, f.a.id, { date: '2027-12-31', costCentres: [
      { costCentreId: f.a.branch1, amount: '1000.01' }, { costCentreId: f.a.headOffice, amount: '1000.01' }] }));
    const per = (cc: string) => r.parts.filter((p) => p.costCentreId === cc).reduce((s, p) => s + cents(p.amount), 0);
    expect(per(f.a.branch1)).toBe(100001);
    expect(per(f.a.headOffice)).toBe(100001);
  });
});

describe('Dividends by cost centre', () => {
  it('are shared the same way into dividends payable, and paying never goes over what is owed to each owner', async () => {
    await clean(); await form('Private company');
    const a = await person('Div A'), b = await person('Div B');
    await as(f.staff, (db) => O.setHoldings(db, f.a.id, { effectiveFrom: '2027-01-01', holdings: [{ ownerId: a, shares: '60' }, { ownerId: b, shares: '40' }] }));
    await ccHold(f.a.branch1, '2027-01-01', [{ ownerId: a, percent: '10' }, { ownerId: b, percent: '90' }]);
    const r = await as(f.staff, (db) => O.declareDividend(db, f.a.id, { date: '2027-12-31', costCentres: [
      { costCentreId: f.a.headOffice, amount: '1000.00' }, { costCentreId: f.a.branch1, amount: '1000.00' }] }));
    expect(await byOwner(r.entryId)).toEqual({ [a]: '700.00', [b]: '1300.00' });   // 600 + 100, and 400 + 900
    const ov = await as(f.staff, (db) => O.overview(db, f.a.id, '2027-12-31'));
    expect(ov.owners.find((o) => o.id === a)!.dividendsPayable).toBe('700.00');
    await expect(as(f.staff, (db) => O.record(db, f.a.id, { kind: 'dividend_paid', ownerId: a, date: '2028-01-05', amount: '700.01', accountId: f.a.cash }))).rejects.toThrow(/more than/i);
    await as(f.staff, (db) => O.record(db, f.a.id, { kind: 'dividend_paid', ownerId: a, date: '2028-01-05', amount: '700.00', accountId: f.a.cash }));
  });
});

describe('Corrections, reports and the books', () => {
  it('a reversal undoes the whole split, cost centre rows included, once only', async () => {
    await clean(); await form('Partnership');
    const a = await person('Rev A'), b = await person('Rev B');
    await hold('2027-01-01', [{ ownerId: a, percent: '50' }, { ownerId: b, percent: '50' }]);
    await ccHold(f.a.headOffice, '2027-01-01', [{ ownerId: a, percent: '70' }, { ownerId: b, percent: '30' }]);
    const r = await as(f.staff, (db) => O.allocateProfit(db, f.a.id, { date: '2027-12-31', costCentres: [{ costCentreId: f.a.headOffice, amount: '100.00' }, { costCentreId: null, amount: '50.00' }] }));
    await as(f.staff, (db) => O.reverse(db, r.parts[0]!.id, { date: '2028-01-02', memo: 'Wrong period' }));
    const ov = await as(f.staff, (db) => O.overview(db, f.a.id, '2028-01-02'));
    expect(ov.owners.map((o) => o.current)).toEqual(['0.00', '0.00']);
    await expect(as(f.staff, (db) => O.reverse(db, r.parts[1]!.id, {}))).rejects.toThrow(/already/i);
    const rows = (await owner.query(`SELECT count(*)::int AS n FROM owner_transactions WHERE company_id = $1 AND reverses_id IS NOT NULL AND cost_centre_id IS NOT NULL`, [f.a.id])).rows[0].n;
    expect(rows).toBe(2);
  });

  it('suggests the profit of each cost centre from the books, and they add up to the company profit', async () => {
    await clean(); await form('Partnership');
    await earn('2029-03-01', f.a.headOffice, '500.00');
    await earn('2029-03-02', f.a.branch1, '300.25');
    await earn('2029-03-03', null, '40.00');
    await as(f.staff, (db) => postEntry(db, { companyId: f.a.id, entryDate: '2029-03-04', memo: 'Rent', lines: [{ accountId: f.a.rent, debit: '100.00', costCentreId: f.a.headOffice }, { accountId: f.a.cash, credit: '100.00' }] }));
    const s = await as(f.staff, (db) => O.profitSuggestion(db, f.a.id, '2029-01-01', '2029-12-31'));
    const get = (cc: string | null) => s.byCostCentre.find((x) => x.costCentreId === cc)?.profit;
    expect(get(f.a.headOffice)).toBe('400.00');
    expect(get(f.a.branch1)).toBe('300.25');
    expect(get(null)).toBe('40.00');
    expect(s.byCostCentre.reduce((x, y) => x + cents(y.profit), 0)).toBe(cents(s.netProfit));
    expect(s.netProfit).toBe('740.25');
  });

  it('the equity statement shows each owner\'s profit share and dividends by cost centre, and they add up to its totals', async () => {
    await clean(); await form('Partnership');
    const a = await person('Stmt A'), b = await person('Stmt B');
    await hold('2027-01-01', [{ ownerId: a, percent: '50' }, { ownerId: b, percent: '50' }]);
    await ccHold(f.a.headOffice, '2027-01-01', [{ ownerId: a, percent: '75' }, { ownerId: b, percent: '25' }]);
    await as(f.staff, (db) => O.allocateProfit(db, f.a.id, { date: '2027-12-31', costCentres: [{ costCentreId: f.a.headOffice, amount: '400.00' }, { costCentreId: f.a.branch1, amount: '200.00' }] }));
    await as(f.staff, (db) => O.allocateProfit(db, f.a.id, { date: '2027-12-31', amount: '100.00' }));   // the old way, no cost centre
    const st = await as(f.staff, (db) => O.equityStatement(db, f.a.id, '2027-01-01', '2027-12-31'));
    const sum = (rows: { profit: string }[]) => rows.reduce((s, r) => s + cents(r.profit), 0);
    expect(sum(st.byCostCentre)).toBe(cents(st.totals.profit));
    expect(st.byCostCentre.find((r) => r.ownerId === a && r.costCentreId === f.a.headOffice)!.profit).toBe('300.00');
    expect(st.byCostCentre.find((r) => r.ownerId === b && r.costCentreId === f.a.branch1)!.profit).toBe('100.00');
    expect(st.byCostCentre.find((r) => r.ownerId === a && r.costCentreId === null)!.profit).toBe('50.00');
  });

  it('the books stay balanced and retained earnings fall by exactly what was shared', async () => {
    await clean(); await form('Partnership');
    const a = await person('Bal A'), b = await person('Bal B');
    await hold('2027-01-01', [{ ownerId: a, percent: '62.5' }, { ownerId: b, percent: '37.5' }]);
    await ccHold(f.a.branch1, '2027-01-01', [{ ownerId: a, percent: '12.3456' }, { ownerId: b, percent: '87.6544' }]);
    const before = (await owner.query(`SELECT coalesce(sum(debit - credit), 0)::text AS v FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE e.company_id = $1`, [f.a.id])).rows[0].v;
    await as(f.staff, (db) => O.allocateProfit(db, f.a.id, { date: '2027-12-31', costCentres: [{ costCentreId: f.a.branch1, amount: '12345.67' }, { costCentreId: f.a.headOffice, amount: '0.03' }] }));
    const after = (await owner.query(`SELECT coalesce(sum(debit - credit), 0)::text AS v, coalesce(sum(debit),0)::text AS d, coalesce(sum(credit),0)::text AS c FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE e.company_id = $1`, [f.a.id])).rows[0];
    expect(after.v).toBe(before);   // equity credits equal retained-earnings debits
    expect(after.d).toBe(after.c);
  });
});

describe('Separation and access', () => {
  it('another company cannot see or set them, a viewer cannot write, and the audit log has them', async () => {
    await clean(); await form('Partnership');
    const a = await person('Sep A');
    await hold('2027-01-01', [{ ownerId: a, percent: '100' }]);
    await ccHold(f.a.headOffice, '2027-01-01', [{ ownerId: a, percent: '100' }]);
    expect((await as(f.b.clientAccountant, (db) => db.query('SELECT 1 FROM ownership_cc_holdings WHERE company_id = $1', [f.a.id]))).rows).toEqual([]);
    await expect(as(f.b.clientAccountant, (db) => O.setCostCentreHoldings(db, f.a.id, { costCentreId: f.a.headOffice, effectiveFrom: '2027-01-01', holdings: [{ ownerId: a, percent: '100' }] }))).rejects.toThrow();
    await expect(as(f.a.clientViewer, (db) => O.setCostCentreHoldings(db, f.a.id, { costCentreId: f.a.headOffice, effectiveFrom: '2027-02-01', holdings: [{ ownerId: a, percent: '100' }] }))).rejects.toThrow();
    await expect(as(f.a.clientViewer, (db) => O.allocateProfit(db, f.a.id, { date: '2027-12-31', costCentres: [{ costCentreId: f.a.headOffice, amount: '1.00' }] }))).rejects.toThrow();
    // A cost centre of company B cannot be forced in directly either.
    await expect(owner.query(`INSERT INTO ownership_cc_holdings (company_id, owner_id, cost_centre_id, effective_from, percent) VALUES ($1, $2, $3, '2027-01-01', 100)`, [f.a.id, a, f.b.headOffice])).rejects.toThrow(/different company/);
    const n = (await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE table_name = 'ownership_cc_holdings'`)).rows[0].n;
    expect(n).toBeGreaterThan(0);
  });
});
