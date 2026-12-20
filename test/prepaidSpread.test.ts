// Spreading a bill's cost over months (db/migrations/0177, src/books/prepaid.ts, src/books/prepaidService.ts): a bill, expense or supplier credit line
// can say "spread over N months from month M". On issue the net amount goes to Prepaid expenses (an asset) except the share of the bill's own month
// (and of any earlier month), which is expensed at once; the VAT and the payable post exactly as they always did. Each later month's share moves
// from Prepaid expenses to the expense account when that month is released (month-end closing). VAT is read from the bill, so it never moves.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, addPeriod, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as R from '../src/books/reportsService.js';
import * as P from '../src/books/prepaidService.js';
import * as C from '../src/books/reviewService.js';
import { planSpread, spreadFromMonth } from '../src/books/prepaid.js';
import { toMinor, fromMinor } from '../src/money.js';

let f: Fixture, supplier: string, supplierB: string, prepaid: string, prepaidB: string;

beforeAll(async () => {
  f = await seed();
  await owner.query('UPDATE accounts SET is_bank = true WHERE id = $1', [f.a.cash]);
  for (const [c, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability'], ['2100', 'Output VAT', 'liability'], ['3000', 'Opening balances', 'equity']])
    for (const co of [f.a.id, f.b.id]) await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [co, c, name, type]);
  prepaid = (await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, '1210', 'Prepaid expenses', 'asset') RETURNING id`, [f.a.id])).rows[0].id;
  prepaidB = (await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, '1210', 'Prepaid expenses', 'asset') RETURNING id`, [f.b.id])).rows[0].id;
  supplier = await as(f.partner, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Landlord Co' }));
  supplierB = await as(f.partner, (db) => S.saveContact(db, f.b.id, { isSupplier: true, name: 'B Landlord' }));
});

const bill = async (issueDate: string, price: string, spread: { months: string; from: string } | null, extra: Record<string, unknown> = {}, issue = true) => {
  const id = await as(f.partner, (db) => S.saveDraft(db, f.a.id, { type: 'bill', contactId: supplier, issueDate, dueDate: issueDate,
    lines: [{ description: 'Office rent', quantity: '1', unitPrice: price, accountId: f.a.rent, vatCode: 'standard', ...(spread ? { spreadMonths: spread.months, spreadFrom: spread.from } : {}), ...extra }] } as never));
  if (issue) await as(f.partner, (db) => S.issueDocument(db, id));
  return id;
};
/** What a document's own entry posted, by account id: [debit, credit]. */
const entry = async (doc: string) => {
  const rows = (await owner.query(`SELECT l.account_id AS a, sum(l.debit)::text AS dr, sum(l.credit)::text AS cr FROM documents d JOIN journal_lines l ON l.entry_id = d.journal_entry_id
    WHERE d.id = $1 GROUP BY l.account_id`, [doc])).rows;
  return new Map<string, [string, string]>(rows.map((r) => [r.a, [r.dr, r.cr]]));
};
const balance = async (account: string, to = '2099-12-31') => (await owner.query(
  `SELECT coalesce(sum(l.debit - l.credit), 0)::text AS v FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE l.account_id = $1 AND e.entry_date <= $2`, [account, to])).rows[0].v as string;
const expenseIn = async (account: string, from: string, to: string) => (await owner.query(
  `SELECT coalesce(sum(l.debit - l.credit), 0)::text AS v FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE l.account_id = $1 AND e.entry_date BETWEEN $2 AND $3`, [account, from, to])).rows[0].v as string;
const schedule = async (doc: string) => (await owner.query(
  `SELECT month::text AS month, amount::text AS amount, (released_at IS NOT NULL) AS released FROM prepaid_schedule WHERE document_id = $1 ORDER BY month`, [doc])).rows;

describe('Planning the shares (pure)', () => {
  it('splits exactly, the odd halalas going to the last months', () => {
    const p = planSpread(toMinor('10000.00'), 3, '2026-03-01', '2026-03-01');
    expect(p.rows.map((r) => [r.month, r.amount])).toEqual([['2026-03-01', 333333n], ['2026-04-01', 333333n], ['2026-05-01', 333334n]]);
  });
  it('adds up to the net, whatever the number of months', () => {
    for (const [net, n] of [['1000.00', 7], ['0.07', 3], ['12345.67', 12], ['100.00', 60], ['99999999.99', 11]] as const) {
      const p = planSpread(toMinor(net), n, '2026-01-01', '2026-01-01');
      expect(p.rows.reduce((s, r) => s + r.amount, 0n)).toBe(toMinor(net));
      expect(p.rows).toHaveLength(n);
    }
  });
  it('expenses at once the share of the bill\'s own month and of every earlier month', () => {
    expect(planSpread(toMinor('900.00'), 3, '2026-03-01', '2026-03-01').immediate).toBe(toMinor('300.00'));
    expect(planSpread(toMinor('900.00'), 3, '2026-01-01', '2026-03-01').immediate).toBe(toMinor('900.00'));    // January to March, paid in March
    expect(planSpread(toMinor('900.00'), 3, '2026-02-01', '2026-03-01').immediate).toBe(toMinor('600.00'));
    expect(planSpread(toMinor('900.00'), 3, '2026-05-01', '2026-03-01').immediate).toBe(0n);                   // starts after the bill's month
  });
  it('reads the first month as YYYY-MM or a date and always returns the first of the month', () => {
    expect(spreadFromMonth('2026-03')).toBe('2026-03-01');
    expect(spreadFromMonth('2026-03-17')).toBe('2026-03-01');
    expect(() => spreadFromMonth('March')).toThrow();
  });
});

describe('A bill spread over three months', () => {
  let id: string;
  it('posts the net to Prepaid expenses except its own month\'s share; the VAT and the payable post as always', async () => {
    id = await bill('2026-03-10', '10000.00', { months: '3', from: '2026-03' });
    const e = await entry(id);
    expect(e.get(f.a.rent)).toEqual(['3333.33', '0.00']);
    expect(e.get(prepaid)).toEqual(['6666.67', '0.00']);
    expect(await schedule(id)).toEqual([
      { month: '2026-03-01', amount: '3333.33', released: true }, { month: '2026-04-01', amount: '3333.33', released: false }, { month: '2026-05-01', amount: '3333.34', released: false }]);
    expect(await balance(prepaid)).toBe('6666.67');
  });
  it('leaves the VAT return exactly as for any bill: the whole net and VAT in March, nothing later', async () => {
    const march = await as(f.partner, (db) => R.vatReturn(db, f.a.id, '2026-03-01', '2026-03-31'));
    expect(march.purchases.standard).toMatchObject({ net: '10000.00', vat: '1500.00' });
    expect(march.agreesWithBooks).toBe(true);
    const april = await as(f.partner, (db) => R.vatReturn(db, f.a.id, '2026-04-01', '2026-04-30'));
    expect(april.purchases.standard).toMatchObject({ net: '0.00', vat: '0.00' });
    expect(april.agreesWithBooks).toBe(true);
  });
  it('does not touch the payment: it is made on the day, for the whole bill', async () => {
    await as(f.partner, (db) => S.recordPayment(db, f.a.id, { direction: 'made', contactId: supplier, date: '2026-03-10', amount: '11500.00', accountId: f.a.cash, allocations: [{ documentId: id, amount: '11500.00' }] }));
    expect(Number((await as(f.partner, (db) => S.getDocument(db, id))).amountDue)).toBe(0);
  });
  it('shows what is waiting to be released, and what is already expensed', async () => {
    const o = await as(f.partner, (db) => P.overview(db, f.a.id));
    expect(o.remaining).toBe('6666.67');
    expect(o.ledgerBalance).toBe('6666.67');
    expect(o.agrees).toBe(true);
    expect(o.pending.map((r: { month: string; amount: string }) => [r.month, r.amount])).toEqual([['2026-04-01', '3333.33'], ['2026-05-01', '3333.34']]);
  });
  it('releases a month as one entry, once; releasing again does nothing', async () => {
    const r = await as(f.partner, (db) => P.release(db, f.a.id, '2026-04-30'));
    expect(r.released).toBe('3333.33');
    expect(await expenseIn(f.a.rent, '2026-04-01', '2026-04-30')).toBe('3333.33');
    expect(await balance(prepaid)).toBe('3333.34');
    const again = await as(f.partner, (db) => P.release(db, f.a.id, '2026-04-30'));
    expect(again.released).toBe('0.00');
    expect(await expenseIn(f.a.rent, '2026-04-01', '2026-04-30')).toBe('3333.33');
  });
  it('ends with the whole net expensed, a share a month, and nothing left in Prepaid expenses', async () => {
    await as(f.partner, (db) => P.release(db, f.a.id, '2026-05-31'));
    expect(await expenseIn(f.a.rent, '2026-05-01', '2026-05-31')).toBe('3333.34');
    expect(await expenseIn(f.a.rent, '2026-03-01', '2026-05-31')).toBe('10000.00');
    expect(await balance(prepaid)).toBe('0.00');
    expect((await schedule(id)).every((r: { released: boolean }) => r.released)).toBe(true);
    const o = await as(f.partner, (db) => P.overview(db, f.a.id));
    expect(o.pending).toHaveLength(0);
  });
  it('refuses to release a month that has not ended, or a date that is not a month end', async () => {
    await expect(as(f.partner, (db) => P.release(db, f.a.id, '2099-01-31'))).rejects.toThrow(/future|not ended/i);
    await expect(as(f.partner, (db) => P.release(db, f.a.id, '2026-04-15'))).rejects.toThrow(/end of a month|month end/i);
  });
});

describe('Where the first month falls', () => {
  it('rent for January to March paid in March: all of it is expensed in March, nothing is left to release', async () => {
    const id = await bill('2026-06-10', '9000.00', { months: '3', from: '2026-04' });    // April to June, paid in June
    const e = await entry(id);
    expect(e.get(f.a.rent)).toEqual(['9000.00', '0.00']);
    expect(e.get(prepaid)).toBeUndefined();
    expect((await schedule(id)).every((r: { released: boolean }) => r.released)).toBe(true);
  });
  it('a bill for months that start later keeps everything in Prepaid expenses until the first month is released', async () => {
    const id = await bill('2026-07-10', '6000.00', { months: '2', from: '2026-09' });
    const e = await entry(id);
    expect(e.get(f.a.rent)).toBeUndefined();
    expect(e.get(prepaid)).toEqual(['6000.00', '0.00']);
    await as(f.partner, (db) => P.release(db, f.a.id, '2026-08-31'));
    expect(await balance(prepaid, '2026-08-31')).toBe('6000.00');       // August has no share
    await as(f.partner, (db) => P.release(db, f.a.id, '2026-09-30'));
    expect(await expenseIn(f.a.rent, '2026-09-01', '2026-09-30')).toBe('3000.00');
  });
  it('carries the line\'s cost centre onto the Prepaid expenses line and onto each release', async () => {
    const id = await bill('2026-10-05', '1200.00', { months: '2', from: '2026-10' }, { costCentreId: f.a.branch1 });
    const lines = (await owner.query(`SELECT a.id AS acc, l.cost_centre_id AS cc FROM documents d JOIN journal_lines l ON l.entry_id = d.journal_entry_id JOIN accounts a ON a.id = l.account_id
      WHERE d.id = $1 AND a.id IN ($2, $3)`, [id, f.a.rent, prepaid])).rows;
    expect(lines.every((l: { cc: string }) => l.cc === f.a.branch1)).toBe(true);
    await as(f.partner, (db) => P.release(db, f.a.id, '2026-11-30'));
    const rel = (await owner.query(`SELECT l.cost_centre_id AS cc FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id WHERE e.company_id = $1 AND e.source_type = 'prepaid_release'
      AND e.entry_date = '2026-11-30' AND l.cost_centre_id IS NOT NULL`, [f.a.id])).rows;
    expect(rel.length).toBeGreaterThan(0);
    expect(rel.every((l: { cc: string }) => l.cc === f.a.branch1)).toBe(true);
  });
});

describe('A credit note on a spread bill', () => {
  it('mirrors the bill\'s months, so the expense ends at the net less the credit and nothing is left in Prepaid expenses', async () => {
    const before = await balance(prepaid), rent0 = await expenseIn(f.a.rent, '2026-01-01', '2026-03-31');
    const b = await bill('2026-01-10', '10000.00', { months: '3', from: '2026-01' });       // January, February, March
    const cn = await as(f.partner, (db) => S.saveDraft(db, f.a.id, { type: 'supplier_credit', contactId: supplier, originalId: b, issueDate: '2026-02-05',
      lines: [{ description: 'Rent credit', quantity: '1', unitPrice: '3000.00', accountId: f.a.rent, vatCode: 'standard', spreadMonths: '3', spreadFrom: '2026-01' }] } as never));
    await as(f.partner, (db) => S.issueDocument(db, cn));
    // January and February's shares of the credit come off the expense at once; March's stays in Prepaid expenses
    expect((await entry(cn)).get(f.a.rent)).toEqual(['0.00', '2000.00']);
    expect((await entry(cn)).get(prepaid)).toEqual(['0.00', '1000.00']);
    await as(f.partner, (db) => P.release(db, f.a.id, '2026-03-31'));
    expect(fromMinor(toMinor(await expenseIn(f.a.rent, '2026-01-01', '2026-03-31')) - toMinor(rent0))).toBe('7000.00');
    expect(await balance(prepaid)).toBe(before);
  });
  it('copies a bill\'s spread onto the credit note made from it', async () => {
    const b = await bill('2026-02-01', '600.00', { months: '2', from: '2026-02' });
    const cn = await as(f.partner, (db) => S.createCredit(db, b));
    const line = (await as(f.partner, (db) => S.getDocument(db, cn))).lines[0];
    expect(line).toMatchObject({ spreadMonths: '2', spreadFrom: '2026-02-01' });
  });
});

describe('Other documents', () => {
  it('spreads an expense paid from the bank: Dr expense for this month, Dr Prepaid expenses for the rest, Dr input VAT, Cr the bank', async () => {
    const id = await as(f.partner, (db) => S.saveDraft(db, f.a.id, { type: 'expense', payee: 'Insurance Co', paidFromAccountId: f.a.cash, issueDate: '2026-09-15', dueDate: null,
      lines: [{ description: 'Annual insurance', quantity: '1', unitPrice: '1200.00', accountId: f.a.rent, vatCode: 'standard', spreadMonths: '12', spreadFrom: '2026-09' }] } as never));
    await as(f.partner, (db) => S.issueDocument(db, id));
    const e = await entry(id);
    expect(e.get(f.a.rent)).toEqual(['100.00', '0.00']);
    expect(e.get(prepaid)).toEqual(['1100.00', '0.00']);
    expect(e.get(f.a.cash)).toEqual(['0.00', '1380.00']);
    expect((await schedule(id)).length).toBe(12);
  });
  it('spreads a bill in another currency by what it is worth in the company\'s currency, to the halala', async () => {
    const id = await as(f.partner, (db) => S.saveDraft(db, f.a.id, { type: 'bill', contactId: supplier, issueDate: '2026-09-20', dueDate: '2026-09-20', currency: 'USD', fxRate: '3.75',
      lines: [{ description: 'Hosting', quantity: '1', unitPrice: '1000.00', accountId: f.a.rent, vatCode: 'standard', spreadMonths: '3', spreadFrom: '2026-09' }] } as never));
    await as(f.partner, (db) => S.issueDocument(db, id));
    expect((await schedule(id)).map((r: { amount: string }) => r.amount)).toEqual(['1250.00', '1250.00', '1250.00']);
    expect((await entry(id)).get(prepaid)).toEqual(['2500.00', '0.00']);
  });
  it('cannot spread an employee claim', async () => {
    await expect(as(f.partner, (db) => S.saveDraft(db, f.a.id, { type: 'claim', contactId: supplier, issueDate: '2026-09-20', dueDate: null,
      lines: [{ description: 'Travel', quantity: '1', unitPrice: '100.00', accountId: f.a.rent, vatCode: 'standard', spreadMonths: '3', spreadFrom: '2026-09' }] } as never))).rejects.toThrow(/bill, an expense or a supplier credit/i);
  });
});

describe('What is refused', () => {
  const draft = (over: Record<string, unknown>, type = 'bill') => as(f.partner, (db) => S.saveDraft(db, f.a.id, { type, contactId: supplier, issueDate: '2026-03-10', dueDate: '2026-03-10',
    lines: [{ description: 'Rent', quantity: '1', unitPrice: '100.00', accountId: f.a.rent, vatCode: 'standard', ...over }] } as never));
  it('needs both the number of months and the first month, or neither', async () => {
    await expect(draft({ spreadMonths: '3' })).rejects.toThrow(/first month/i);
    await expect(draft({ spreadFrom: '2026-03' })).rejects.toThrow(/months/i);
  });
  it('keeps the number of months between 2 and 60, whole', async () => {
    for (const m of ['1', '61', '0', '2.5', 'abc']) await expect(draft({ spreadMonths: m, spreadFrom: '2026-03' })).rejects.toThrow(/2 and 60|whole/i);
    await expect(draft({ spreadMonths: '60', spreadFrom: '2026-03' })).resolves.toBeTruthy();
  });
  it('is only for expense lines on a bill, an expense or a supplier credit', async () => {
    await expect(draft({ spreadMonths: '3', spreadFrom: '2026-03', accountId: f.a.sales })).rejects.toThrow(/expense/i);
    await expect(draft({ spreadMonths: '3', spreadFrom: '2026-03', accountId: f.a.sales }, 'invoice')).rejects.toThrow(/bill|expense|purchase/i);
  });
  it('refuses to issue when the chart has no Prepaid expenses account, rather than posting the cost to the wrong place', async () => {
    await owner.query('UPDATE accounts SET name = $2 WHERE id = $1', [prepaidB, 'Something else']);
    const id = await as(f.partner, (db) => S.saveDraft(db, f.b.id, { type: 'bill', contactId: supplierB, issueDate: '2026-03-10', dueDate: '2026-03-10',
      lines: [{ description: 'Rent', quantity: '1', unitPrice: '100.00', accountId: f.b.rent, vatCode: 'standard', spreadMonths: '3', spreadFrom: '2026-03' }] } as never));
    await expect(as(f.partner, (db) => S.issueDocument(db, id))).rejects.toThrow(/Prepaid expenses/i);
    await owner.query('UPDATE accounts SET name = $2 WHERE id = $1', [prepaidB, 'Prepaid expenses']);
  });
  it('will not release into a locked month', async () => {
    const id = await bill('2026-12-02', '300.00', { months: '3', from: '2026-12' });      // December, January, February: the next two are pending
    expect((await schedule(id)).filter((r: { released: boolean }) => !r.released)).toHaveLength(2);
    await addPeriod(f.a.id, '2026-12-01', '2026-12-31', true);
    await expect(as(f.partner, (db) => P.release(db, f.a.id, '2026-12-31'))).rejects.toThrow(/lock|closed/i);
  });
});

describe('The schedule is a record', () => {
  it('is never edited or deleted, and is separate for each company', async () => {
    const id = await bill('2026-03-20', '500.00', { months: '2', from: '2026-03' });
    await expect(owner.query(`UPDATE prepaid_schedule SET amount = 1 WHERE document_id = $1`, [id])).rejects.toThrow(/never|released/i);
    await expect(owner.query(`DELETE FROM prepaid_schedule WHERE document_id = $1`, [id])).rejects.toThrow(/never|deleted/i);
    const idB = await as(f.partner, (db) => S.saveDraft(db, f.b.id, { type: 'bill', contactId: supplierB, issueDate: '2026-03-20', dueDate: '2026-03-20',
      lines: [{ description: 'Rent', quantity: '1', unitPrice: '500.00', accountId: f.b.rent, vatCode: 'standard', spreadMonths: '2', spreadFrom: '2026-03' }] } as never));
    await as(f.partner, (db) => S.issueDocument(db, idB));
    const count = (user: string, co: string) => as(user, async (db) => (await db.query('SELECT count(*)::int AS n FROM prepaid_schedule WHERE company_id = $1', [co])).rows[0].n as number);
    expect(await count(f.staff, f.a.id)).toBeGreaterThan(0);     // staff is assigned to company A only
    expect(await count(f.staff, f.b.id)).toBe(0);
    expect(await count(f.partner, f.b.id)).toBe(2);
  });
});

describe('Month-end closing', () => {
  it('asks whether prepaid expenses are released, only for a company that spreads costs, and ticks itself once they are', async () => {
    const co = await as(f.partner, (db) => C.checklist(db, f.a.id, '2026-03-31'));
    const item = co.items.find((i: { item: string }) => i.item === 'prepaid_released');
    expect(item).toBeTruthy();
    const g = await seed();      // a company that never spread a cost is not asked
    const none = await as(g.partner, (db) => C.checklist(db, g.a.id, '2026-03-31'));
    expect(none.items.find((i: { item: string }) => i.item === 'prepaid_released')).toBeUndefined();
    await as(f.partner, (db) => P.release(db, f.a.id, '2026-03-31'));
    const after = await as(f.partner, (db) => C.checklist(db, f.a.id, '2026-03-31'));
    expect(after.items.find((i: { item: string }) => i.item === 'prepaid_released')).toMatchObject({ auto: true });
  });
});

describe('Trying to break it', () => {
  let g: Fixture, sup: string, pre: string;
  beforeAll(async () => {
    g = await seed();
    for (const [c, name, type] of [['1100', 'Receivables', 'asset'], ['1200', 'Input VAT', 'asset'], ['2000', 'Payables', 'liability'], ['2100', 'Output VAT', 'liability'], ['3000', 'Opening balances', 'equity']])
      await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [g.a.id, c, name, type]);
    pre = (await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, '1210', 'Prepaid expenses', 'asset') RETURNING id`, [g.a.id])).rows[0].id;
    sup = await as(g.partner, (db) => S.saveContact(db, g.a.id, { isSupplier: true, name: 'Long Lease Co' }));
  });
  const spreadBill = async (issueDate: string, price: string, months: string, from: string) => {
    const id = await as(g.partner, (db) => S.saveDraft(db, g.a.id, { type: 'bill', contactId: sup, issueDate, dueDate: issueDate,
      lines: [{ description: 'Lease', quantity: '1', unitPrice: price, accountId: g.a.rent, vatCode: 'standard', spreadMonths: months, spreadFrom: from }] } as never));
    await as(g.partner, (db) => S.issueDocument(db, id));
    return id;
  };

  it('releases a month once, even when two people press the button at the same moment', async () => {
    await spreadBill('2024-01-10', '3000.00', '3', '2024-01');
    const [a, b] = await Promise.allSettled([
      as(g.partner, (db) => P.release(db, g.a.id, '2024-02-29')),
      as(g.partner, (db) => P.release(db, g.a.id, '2024-02-29')),
    ]);
    const got = [a, b].filter((r) => r.status === 'fulfilled').map((r) => (r as PromiseFulfilledResult<{ released: string }>).value.released).sort();
    expect(got.includes('1000.00')).toBe(true);                       // one of them released February's share
    for (const r of [a, b]) if (r.status === 'fulfilled') expect(['0.00', '1000.00']).toContain((r as PromiseFulfilledResult<{ released: string }>).value.released);
    const n = (await owner.query(`SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1 AND source_type = 'prepaid_release'`, [g.a.id])).rows[0].n;
    expect(n).toBe(1);                                                // posted once, never twice
    const rel = (await owner.query(`SELECT count(*)::int AS n FROM prepaid_schedule WHERE company_id = $1 AND released_at IS NOT NULL`, [g.a.id])).rows[0].n;
    expect(rel).toBe(2);                                              // January (with the bill) and February
  });

  it('spreads over the longest allowed span and releases it all in one go, to the cent', async () => {
    const id = await spreadBill('2019-12-20', '12345.67', '60', '2020-01');
    expect((await schedule(id))).toHaveLength(60);
    const r = await as(g.partner, (db) => P.release(db, g.a.id, '2024-12-31'));
    const open = (await owner.query(`SELECT coalesce(sum(amount),0)::numeric(18,2)::text AS v FROM prepaid_schedule WHERE document_id = $1 AND released_at IS NULL`, [id])).rows[0].v;
    expect(open).toBe('0.00');
    expect(await expenseIn(g.a.rent, '2019-01-01', '2024-12-31')).toBe(fromMinor(toMinor('12345.67') + toMinor('3000.00')));   // both bills, whole
    expect(toMinor(r.released)).toBeGreaterThan(0n);
  });

  it('keeps the books in balance: every entry and the whole company, and Prepaid expenses ends at nothing', async () => {
    const bad = (await owner.query(`SELECT count(*)::int AS n FROM (SELECT entry_id FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE e.company_id = $1 GROUP BY entry_id HAVING sum(debit) <> sum(credit)) x`, [g.a.id])).rows[0].n;
    expect(bad).toBe(0);
    const tb = (await owner.query(`SELECT sum(debit)::text AS d, sum(credit)::text AS c FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE e.company_id = $1`, [g.a.id])).rows[0];
    expect(tb.d).toBe(tb.c);
    expect(await balance(pre)).toBe('0.00');                          // everything up to December 2024 is released, so nothing is left waiting
  });
});
