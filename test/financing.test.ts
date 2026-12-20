// Leases and financed purchases (db/migrations/0178, src/books/financing.ts, src/books/financingService.ts). A financing is a schedule of instalments.
// Starting it posts the asset (a right-of-use asset for a lease, the ordinary asset account for a purchase) against the liability, and anything paid at
// the start against the bank. Paying an instalment posts the principal against the liability and the interest to "Bank interest and finance costs".
// The schedule can be edited while it is a draft; once started it never changes. A payment reversed in the Journal makes its instalment due again.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, addPeriod, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as F from '../src/books/financingService.js';
import * as A from '../src/books/assetsService.js';
import { postEntry, reverseEntry } from '../src/ledger/ledger.js';
import { toMinor, fromMinor } from '../src/money.js';

let f: Fixture, supplier: string;
let rou: string, leaseLiab: string, finLiab: string, interest: string, vehicles: string, rouB: string, leaseB: string, interestB: string;

const account = async (company: string, code: string, name: string, type: string) =>
  (await owner.query('INSERT INTO accounts (company_id, code, name, type) VALUES ($1,$2,$3,$4) RETURNING id', [company, code, name, type])).rows[0].id as string;

beforeAll(async () => {
  f = await seed();
  await owner.query('UPDATE accounts SET is_bank = true WHERE id = $1', [f.a.cash]);
  rou = await account(f.a.id, '1540', 'Right-of-use assets', 'asset');
  leaseLiab = await account(f.a.id, '2300', 'Lease liabilities', 'liability');
  finLiab = await account(f.a.id, '2310', 'Financing liabilities', 'liability');
  interest = await account(f.a.id, '5460', 'Bank interest and finance costs', 'expense');
  vehicles = await account(f.a.id, '1510', 'Vehicles', 'asset');
  rouB = await account(f.b.id, '1540', 'Right-of-use assets', 'asset');
  leaseB = await account(f.b.id, '2300', 'Lease liabilities', 'liability');
  interestB = await account(f.b.id, '5460', 'Bank interest and finance costs', 'expense');
  await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, '5050', 'Depreciation', 'expense'), ($1, '1590', 'Accumulated depreciation', 'asset') ON CONFLICT DO NOTHING`, [f.a.id]);
  supplier = await as(f.partner, (db) => S.saveContact(db, f.a.id, { isSupplier: true, name: 'Fleet Finance Co' }));
});

const lease = (over: Record<string, unknown> = {}) => ({
  kind: 'lease', name: 'Warehouse forklift', startDate: '2026-01-01', termMonths: 12, frequency: 'monthly', annualRatePct: '6', amountFinanced: '12000.00',
  contactId: supplier, bankAccountId: f.a.cash, ...over,
});
const balance = async (account: string, to = '2099-12-31') => (await owner.query(
  `SELECT coalesce(sum(l.debit - l.credit), 0)::text AS v FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE l.account_id = $1 AND e.entry_date <= $2`, [account, to])).rows[0].v as string;
const entryLines = async (entry: string) => new Map<string, [string, string]>((await owner.query(
  `SELECT account_id AS a, sum(debit)::text AS dr, sum(credit)::text AS cr FROM journal_lines WHERE entry_id = $1 GROUP BY account_id`, [entry])).rows.map((r) => [r.a, [r.dr, r.cr]]));
const make = async (over: Record<string, unknown> = {}) => as(f.partner, (db) => F.create(db, f.a.id, lease(over)));
const started = async (over: Record<string, unknown> = {}) => { const id = await make(over); const s = await as(f.partner, (db) => F.start(db, f.a.id, id)); return { id, ...s }; };
const get = (id: string, today = '2026-12-31') => as(f.partner, (db) => F.get(db, f.a.id, id, today));

describe('The preview', () => {
  it('builds the schedule without saving anything', async () => {
    const before = (await owner.query('SELECT count(*)::int AS n FROM financings WHERE company_id = $1', [f.a.id])).rows[0].n;
    const p = await as(f.partner, (db) => F.preview(db, f.a.id, lease()));
    expect(p.rows).toHaveLength(12);
    expect(p.financed).toBe('12000.00');
    expect(p.rows[0]).toMatchObject({ no: 1, dueDate: '2026-02-01', interest: '60.00' });                 // 12,000 x 6% / 12
    expect(p.rows[11]!.balance).toBe('0.00');
    expect(toMinor(p.totals.principal)).toBe(toMinor('12000.00'));
    expect(toMinor(p.totals.payments)).toBe(toMinor(p.totals.principal) + toMinor(p.totals.interest));
    expect((await owner.query('SELECT count(*)::int AS n FROM financings WHERE company_id = $1', [f.a.id])).rows[0].n).toBe(before);
  });
  it('works the amount financed out of the instalment', async () => {
    const p = await as(f.partner, (db) => F.preview(db, f.a.id, lease({ amountFinanced: null, payment: '1000.00' })));
    expect(toMinor(p.financed) > toMinor('11000.00') && toMinor(p.financed) < toMinor('12000.00')).toBe(true);   // 12 x 1,000 less the interest
    expect(p.rows[11]!.balance).toBe('0.00');
  });
  it('refuses a term that is not a whole number of periods, a bad rate, and missing amounts', async () => {
    await expect(as(f.partner, (db) => F.preview(db, f.a.id, lease({ termMonths: 10, frequency: 'quarterly' })))).rejects.toThrow(/whole number of instalment periods/);
    await expect(as(f.partner, (db) => F.preview(db, f.a.id, lease({ annualRatePct: '-3' })))).rejects.toThrow(/yearly rate/);
    await expect(as(f.partner, (db) => F.preview(db, f.a.id, lease({ amountFinanced: null })))).rejects.toThrow(/either the amount financed or the instalment/);
    await expect(as(f.partner, (db) => F.preview(db, f.a.id, lease({ kind: 'rental' })))).rejects.toThrow(/lease or a purchase/);
    await expect(as(f.partner, (db) => F.preview(db, f.a.id, lease({ name: '  ' })))).rejects.toThrow(/what is being financed/);
  });
});

describe('Starting a lease', () => {
  it('posts the right-of-use asset against the lease liability, and the first payment against the bank', async () => {
    const id = await make({ paidAtStart: '500.00' });
    const cashBefore = await balance(f.a.cash);
    const { entryId } = await as(f.partner, (db) => F.start(db, f.a.id, id));
    const e = await entryLines(entryId);
    expect(e.get(rou)).toEqual(['12500.00', '0.00']);                      // the asset: what is financed plus what was paid at the start
    expect(e.get(leaseLiab)).toEqual(['0.00', '12000.00']);                // the liability: what is financed
    expect(e.get(f.a.cash)).toEqual(['0.00', '500.00']);
    expect(fromMinor(toMinor(await balance(f.a.cash)) - toMinor(cashBefore))).toBe('-500.00');
    const row = (await owner.query('SELECT status, start_entry_id, source_type FROM financings x JOIN journal_entries e ON e.id = x.start_entry_id WHERE x.id = $1', [id])).rows[0];
    expect(row.status).toBe('active'); expect(row.source_type).toBe('financing_start');
  });
  it('a financed purchase goes to the asset account of the asset and to the financing liability', async () => {
    const id = await make({ kind: 'purchase', name: 'Delivery van', assetAccountId: vehicles, amountFinanced: '60000.00', termMonths: 60 });
    const { entryId } = await as(f.partner, (db) => F.start(db, f.a.id, id));
    const e = await entryLines(entryId);
    expect(e.get(vehicles)).toEqual(['60000.00', '0.00']);
    expect(e.get(finLiab)).toEqual(['0.00', '60000.00']);
    expect(e.has(rou)).toBe(false);
  });
  it('a purchase needs its asset account chosen, and a payment at the start needs a bank account', async () => {
    await expect(as(f.partner, (db) => F.create(db, f.a.id, lease({ kind: 'purchase' })))).rejects.toThrow(/asset account/);
    const id = await make({ paidAtStart: '100.00', bankAccountId: null });
    await expect(as(f.partner, (db) => F.start(db, f.a.id, id))).rejects.toThrow(/bank or cash account/);
    await expect(as(f.partner, (db) => F.start(db, f.a.id, id, { bankAccountId: f.a.sales }))).rejects.toThrow(/bank or cash account/);   // an income account is not a bank
  });
  it('starts only once', async () => {
    const { id } = await started();
    await expect(as(f.partner, (db) => F.start(db, f.a.id, id))).rejects.toThrow(/already started/);
  });
  it('cannot be dated in a locked period', async () => {
    await addPeriod(f.a.id, '2027-06-01', '2027-06-30', true);
    const id = await make({ startDate: '2027-06-10' });
    await expect(as(f.partner, (db) => F.start(db, f.a.id, id))).rejects.toThrow(/locked|closed/i);
    expect((await owner.query('SELECT status FROM financings WHERE id = $1', [id])).rows[0].status).toBe('draft');
  });
});

describe('Paying the instalments', () => {
  it('posts the principal against the liability and the interest to bank interest, from the bank', async () => {
    const { id } = await started();
    const g = await get(id);
    const first = g.instalments[0]!;
    const { entryId } = await as(f.partner, (db) => F.payInstalment(db, f.a.id, id, 1));
    const e = await entryLines(entryId);
    expect(e.get(leaseLiab)![0]).toBe(first.principal);
    expect(e.get(interest)![0]).toBe(first.interest);
    expect(e.get(f.a.cash)![1]).toBe(first.payment);
    expect(first.interest).toBe('60.00');
    const entry = (await owner.query('SELECT entry_date::text AS d, source_type FROM journal_entries WHERE id = $1', [entryId])).rows[0];
    expect(entry).toEqual({ d: '2026-02-01', source_type: 'financing_payment' });                 // dated its due date unless told otherwise
  });
  it('the liability always equals what the schedule says is still owed, and clears to nothing with the last instalment', async () => {
    const { id } = await started({ name: 'Full life', startDate: '2026-03-01' });
    const total = (await get(id)).instalments.length;
    for (let n = 1; n <= total; n++) {
      await as(f.partner, (db) => F.payInstalment(db, f.a.id, id, n));
      const g = await get(id);
      expect(g.agrees).toBe(true);
      expect(g.outstanding).toBe(g.instalments[n - 1]!.balance);                                    // the closing balance of the instalment just paid
    }
    const g = await get(id);
    expect(g.outstanding).toBe('0.00');
    expect(g.instalments.every((i: { state: string }) => i.state === 'paid')).toBe(true);
    // what went to interest over the whole life is exactly the schedule's interest
    const interestPosted = (await owner.query(
      `SELECT coalesce(sum(l.debit), 0)::text AS v FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
       WHERE l.account_id = $1 AND e.source_type = 'financing_payment' AND e.source_id IN (SELECT id FROM financing_instalments WHERE financing_id = $2)`, [interest, id])).rows[0].v;
    expect(interestPosted).toBe(fromMinor(g.instalments.reduce((s: bigint, i: { interest: string }) => s + toMinor(i.interest), 0n)));
  });
  it('are paid in order, and only once', async () => {
    const { id } = await started({ name: 'In order' });
    await expect(as(f.partner, (db) => F.payInstalment(db, f.a.id, id, 2))).rejects.toThrow(/Pay instalment 1 first/);
    await as(f.partner, (db) => F.payInstalment(db, f.a.id, id, 1, { date: '2026-02-03' }));
    await expect(as(f.partner, (db) => F.payInstalment(db, f.a.id, id, 1))).rejects.toThrow(/already paid/);
    expect((await get(id)).instalments[0]!.paidOn).toBe('2026-02-03');
  });
  it('need the financing to have started, a real date, and a bank account', async () => {
    const draft = await make({ name: 'Not started' });
    await expect(as(f.partner, (db) => F.payInstalment(db, f.a.id, draft, 1))).rejects.toThrow(/Start the financing first/);
    const { id } = await started({ name: 'Bad pay', bankAccountId: null });
    await expect(as(f.partner, (db) => F.payInstalment(db, f.a.id, id, 1))).rejects.toThrow(/bank or cash account/);
    await expect(as(f.partner, (db) => F.payInstalment(db, f.a.id, id, 1, { bankAccountId: f.a.cash, date: '2025-01-01' }))).rejects.toThrow(/before the financing started/);
    await expect(as(f.partner, (db) => F.payInstalment(db, f.a.id, id, 1, { bankAccountId: f.a.cash, date: 'tomorrow' }))).rejects.toThrow(/payment date/);
  });
  it('shows what is due, what is paid and what is to come', async () => {
    const { id } = await started({ name: 'States', startDate: '2026-05-01' });
    await as(f.partner, (db) => F.payInstalment(db, f.a.id, id, 1));
    const g = await get(id, '2026-07-15');                                   // due dates 1 Jun, 1 Jul, 1 Aug ...
    expect(g.instalments.map((i: { state: string }) => i.state).slice(0, 4)).toEqual(['paid', 'due', 'upcoming', 'upcoming']);
    const list = (await as(f.partner, (db) => F.list(db, f.a.id, '2026-07-15'))).find((r) => r.id === id)!;
    expect(list).toMatchObject({ paid: 1, due: 1, instalments: 12, status: 'active' });
    expect(list.nextDue).toBe('2026-07-01');
  });
});

describe('Editing the schedule to match the bank', () => {
  it('a draft accepts figures that still clear the amount financed, and the principal follows', async () => {
    const p = await as(f.partner, (db) => F.preview(db, f.a.id, lease()));
    const rows = p.rows.map((r) => ({ dueDate: r.dueDate, payment: r.payment, interest: r.interest }));
    rows[0] = { ...rows[0]!, interest: fromMinor(toMinor(rows[0]!.interest) + 10n) };                        // 0.10 more interest, 0.10 less principal
    rows[11] = { ...rows[11]!, payment: fromMinor(toMinor(rows[11]!.payment) + 10n) };                       // and 0.10 more on the last instalment
    const id = await make({ instalments: rows });
    const g = await get(id);
    expect(g.instalments[0]!.interest).toBe(fromMinor(toMinor(p.rows[0]!.interest) + 10n));
    expect(toMinor(g.instalments[0]!.principal)).toBe(toMinor(p.rows[0]!.principal) - 10n);
    expect(g.instalments[11]!.balance).toBe('0.00');
  });
  it('refuses a schedule that does not clear the amount, goes below nothing, or has the wrong number of instalments', async () => {
    const p = await as(f.partner, (db) => F.preview(db, f.a.id, lease()));
    const rows = p.rows.map((r) => ({ dueDate: r.dueDate, payment: r.payment, interest: r.interest }));
    const short = rows.map((r, i) => (i === 4 ? { ...r, payment: fromMinor(toMinor(r.payment) + toMinor('1.00')) } : r));
    await expect(as(f.partner, (db) => F.create(db, f.a.id, lease({ instalments: short })))).rejects.toThrow(/add up to the amount financed/);
    await expect(as(f.partner, (db) => F.create(db, f.a.id, lease({ instalments: rows.slice(0, 11) })))).rejects.toThrow(/needs 12 instalments/);
    const high = rows.map((r, i) => (i === 2 ? { ...r, interest: fromMinor(toMinor(r.payment) + 1n) } : r));
    await expect(as(f.partner, (db) => F.create(db, f.a.id, lease({ instalments: high })))).rejects.toThrow(/cannot be more than the instalment/);
    await expect(as(f.partner, (db) => F.create(db, f.a.id, lease({ instalments: rows, amountFinanced: null })))).rejects.toThrow(/amount financed/);
  });
  it('a draft can be changed and deleted; one that has started never', async () => {
    const id = await make({ name: 'Draft one' });
    await as(f.partner, (db) => F.update(db, f.a.id, id, lease({ name: 'Draft two', termMonths: 24, amountFinanced: '24000.00' })));
    const g = await get(id);
    expect(g.name).toBe('Draft two'); expect(g.instalments).toHaveLength(24); expect(g.financed).toBe('24000.00');
    await as(f.partner, (db) => F.remove(db, f.a.id, id));
    expect((await owner.query('SELECT count(*)::int AS n FROM financings WHERE id = $1', [id])).rows[0].n).toBe(0);
    const s = await started({ name: 'Started' });
    await expect(as(f.partner, (db) => F.update(db, f.a.id, s.id, lease()))).rejects.toThrow(/has started cannot be changed/);
    await expect(as(f.partner, (db) => F.remove(db, f.a.id, s.id))).rejects.toThrow(/never deleted/);
  });
});

describe('What the database refuses, whatever the screen does', () => {
  it('will not change the schedule or the terms of a financing that has started, even directly', async () => {
    const { id } = await started({ name: 'Locked down' });
    await expect(owner.query(`UPDATE financing_instalments SET interest = interest + 1, principal = principal - 1 WHERE financing_id = $1 AND no = 1`, [id])).rejects.toThrow(/does not change/);
    await expect(owner.query(`UPDATE financings SET financed = financed + 1 WHERE id = $1`, [id])).rejects.toThrow(/does not change/);
    await expect(owner.query(`DELETE FROM financing_instalments WHERE financing_id = $1`, [id])).rejects.toThrow(/never deleted/);
    await expect(owner.query(`DELETE FROM financings WHERE id = $1`, [id])).rejects.toThrow(/never deleted/);
    await expect(owner.query(`UPDATE financings SET status = 'draft', start_entry_id = NULL WHERE id = $1`, [id])).rejects.toThrow();
    await owner.query(`UPDATE financings SET notes = 'a note' WHERE id = $1`, [id]);              // a name or a note is harmless
  });
  it('will not accept a payment that is not from an entry made for it, or one that skips an instalment', async () => {
    const { id } = await started({ name: 'Own entries' });
    const inst = (await owner.query('SELECT id FROM financing_instalments WHERE financing_id = $1 AND no = 1', [id])).rows[0].id;
    const other = await as(f.partner, (db) => postEntry(db, { companyId: f.a.id, entryDate: '2026-02-01', memo: 'a hand entry', lines: [{ accountId: f.a.cash, debit: '10.00' }, { accountId: leaseLiab, credit: '10.00' }] }));
    await expect(owner.query('UPDATE financing_instalments SET entry_id = $2, paid_on = $3 WHERE id = $1', [inst, other, '2026-02-01'])).rejects.toThrow(/own entry/);
    // an entry made for the second instalment cannot be attached while the first is unpaid
    const inst2 = (await owner.query('SELECT id FROM financing_instalments WHERE financing_id = $1 AND no = 2', [id])).rows[0].id;
    const forTwo = await as(f.partner, (db) => postEntry(db, { companyId: f.a.id, entryDate: '2026-03-01', memo: 'x', sourceType: 'financing_payment', sourceId: inst2,
      lines: [{ accountId: f.a.cash, credit: '10.00' }, { accountId: leaseLiab, debit: '10.00' }] }));
    await expect(owner.query('UPDATE financing_instalments SET entry_id = $2, paid_on = $3 WHERE id = $1', [inst2, forTwo, '2026-03-01'])).rejects.toThrow(/earlier instalments first/);
  });
  it('will not start a schedule that does not clear the amount financed', async () => {
    const id = await make({ name: 'Broken schedule' });
    await owner.query(`ALTER TABLE financing_instalments DISABLE TRIGGER financing_instalments_before_change`);
    try {
      await owner.query(`UPDATE financing_instalments SET payment = payment + 5, principal = principal + 5, balance = 0 WHERE financing_id = $1 AND no = 3`, [id]);
    } finally { await owner.query(`ALTER TABLE financing_instalments ENABLE TRIGGER financing_instalments_before_change`); }
    await expect(as(f.partner, (db) => F.start(db, f.a.id, id))).rejects.toThrow(/clear the amount financed/);
  });
  it('keeps every account, supplier and cost centre inside the company', async () => {
    await expect(as(f.partner, (db) => F.create(db, f.a.id, lease({ liabilityAccountId: leaseB })))).rejects.toThrow(/own company/);
    await expect(as(f.partner, (db) => F.create(db, f.a.id, lease({ liabilityAccountId: f.a.sales })))).rejects.toThrow(/liability account/);
    await expect(as(f.partner, (db) => F.create(db, f.a.id, lease({ costCentreId: f.b.headOffice })))).rejects.toThrow(/different company/);
  });
});

describe('A payment that was a mistake', () => {
  it('reversed in the Journal, its instalment is due again and can be paid again', async () => {
    const { id } = await started({ name: 'Reversed pay' });
    const { entryId } = await as(f.partner, (db) => F.payInstalment(db, f.a.id, id, 1));
    expect((await get(id)).instalments[0]!.state).toBe('paid');
    await as(f.partner, (db) => reverseEntry(db, entryId, '2026-02-02'));
    const g = await get(id);
    expect(g.instalments[0]!.paid).toBe(false);
    expect(g.agrees).toBe(true);                                                       // the reversal put the liability back, and the schedule says the same
    await as(f.partner, (db) => F.payInstalment(db, f.a.id, id, 1, { date: '2026-02-03' }));
    const again = await get(id);
    expect(again.instalments[0]!.paid).toBe(true);
    expect(again.agrees).toBe(true);
  });
  it('shows when the books and the schedule no longer agree (the start entry was reversed)', async () => {
    const { id, entryId } = await started({ name: 'Reversed start' });
    await as(f.partner, (db) => reverseEntry(db, entryId, '2026-01-02'));
    expect((await get(id)).agrees).toBe(false);
  });
});

describe('The asset register', () => {
  it('adds the asset to the register so month-end depreciation looks after it, when the company uses Assets', async () => {
    await owner.query(`UPDATE companies SET modules = array_append(modules, 'Assets') WHERE id = $1 AND NOT ('Assets' = ANY (modules))`, [f.a.id]);
    const { id } = await started({ name: 'Registered forklift', paidAtStart: '500.00', registerAsset: true, usefulLifeMonths: 60 });
    const g = await get(id);
    expect(g.fixedAssetId).not.toBeNull();
    const asset = await as(f.partner, (db) => A.getAsset(db, g.fixedAssetId!));
    expect(asset).toMatchObject({ name: 'Registered forklift', cost: '12500.00', usefulLifeMonths: 60, assetAccountId: rou, reference: g.number });
    expect(asset.purchaseDate).toBe('2026-01-01');
  });
  it('a lease defaults the life to the term; a purchase has to say', async () => {
    const { id } = await started({ name: 'Lease life', registerAsset: true });
    const fa = (await owner.query('SELECT useful_life_months AS m FROM fixed_assets WHERE id = (SELECT fixed_asset_id FROM financings WHERE id = $1)', [id])).rows[0];
    expect(fa.m).toBe(12);
    await expect(as(f.partner, (db) => F.create(db, f.a.id, lease({ kind: 'purchase', assetAccountId: vehicles, registerAsset: true })))).rejects.toThrow(/useful life/);
  });
  it('is refused when the company does not use Assets', async () => {
    await owner.query(`UPDATE companies SET modules = array_remove(modules, 'Assets') WHERE id = $1`, [f.b.id]);
    await expect(as(f.partner, (db) => F.create(db, f.b.id, { kind: 'lease', name: 'No assets', startDate: '2026-01-01', termMonths: 12, frequency: 'monthly', annualRatePct: '0', amountFinanced: '1200.00', registerAsset: true, assetAccountId: rouB, liabilityAccountId: leaseB, interestAccountId: interestB })))
      .rejects.toThrow(/does not use the Assets module/);
  });
});

describe('Who can see and use it', () => {
  it('keeps one company\'s financings from another', async () => {
    const { id } = await started({ name: 'Private' });
    expect(await as(f.b.clientAccountant, (db) => F.list(db, f.a.id, '2026-12-31'))).toEqual([]);
    await expect(as(f.b.clientAccountant, (db) => F.get(db, f.a.id, id, '2026-12-31'))).rejects.toThrow(/Not found/);
    await expect(as(f.b.clientAccountant, (db) => F.payInstalment(db, f.a.id, id, 1))).rejects.toThrow();
  });
  it('a viewer reads but cannot create, start or pay', async () => {
    const { id } = await started({ name: 'View only' });
    expect((await as(f.a.clientViewer, (db) => F.list(db, f.a.id, '2026-12-31'))).length).toBeGreaterThan(0);
    await expect(as(f.a.clientViewer, (db) => F.create(db, f.a.id, lease()))).rejects.toThrow();
    await expect(as(f.a.clientViewer, (db) => F.payInstalment(db, f.a.id, id, 1))).rejects.toThrow();
  });
  it('writes every change to the audit log', async () => {
    const { id } = await started({ name: 'Audited' });
    await as(f.partner, (db) => F.payInstalment(db, f.a.id, id, 1));
    const n = (await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE table_name IN ('financings', 'financing_instalments') AND company_id = $1`, [f.a.id])).rows[0].n;
    expect(n).toBeGreaterThan(3);
  });
});
