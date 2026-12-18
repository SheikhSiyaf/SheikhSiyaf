// Reversing many journal entries at once (the Journal's "Reverse several"): the same rules as reversing one, checked for every entry before any is reversed,
// each reversal its own posted entry, nothing deleted, locked months refused, and a company never reaches another company's entries.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import { postEntry } from '../src/ledger/ledger.js';
import { MAX_PART, reversibleEntries, reverseMany } from '../src/books/journalReverseMany.js';

let f: Fixture;
let ar: string, cash: string, eq: string;
const acct = async (id: string, code: string, name: string, type: string) =>
  (await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4) ON CONFLICT (company_id, code) DO UPDATE SET name = accounts.name RETURNING id`, [id, code, name, type])).rows[0].id as string;

beforeAll(async () => {
  f = await seed();
  ar = await acct(f.a.id, '1100', 'Receivables', 'asset');
  cash = await acct(f.a.id, '1000', 'Cash', 'asset');
  eq = await acct(f.a.id, '3000', 'Opening balances', 'equity');
});

let n = 0;
/** The month row of a date (a company only has the periods something has needed), locked or not. */
const setLock = async (date: string, locked: boolean) => {
  await owner.query(`INSERT INTO periods (company_id, start_date, end_date) SELECT $1, date_trunc('month', $2::date)::date, (date_trunc('month', $2::date) + interval '1 month - 1 day')::date
    WHERE NOT EXISTS (SELECT 1 FROM periods WHERE company_id = $1 AND $2::date BETWEEN start_date AND end_date)`, [f.a.id, date]);
  const r = await owner.query(`UPDATE periods SET locked_at = CASE WHEN $3 THEN now() END WHERE company_id = $1 AND $2::date BETWEEN start_date AND end_date`, [f.a.id, date, locked]);
  expect(r.rowCount).toBeGreaterThan(0);
};
/** An entry in the other company (the UAE one), made the proper way by a person who works there. */
const postB = () => as(f.partner, (db) => postEntry(db, { companyId: f.b.id, entryDate: '2026-10-23', memo: `Other company #${++n}`, sourceType: 'manual', lines: [{ accountId: f.b.cash, debit: '3.00' }, { accountId: f.b.sales, credit: '3.00' }] }));
const post = (date: string, memo: string, amount = '10.00', sourceType = 'manual') =>
  as(f.staff, (db) => postEntry(db, {
    companyId: f.a.id, entryDate: date, memo: `${memo} #${++n}`, sourceType,
    lines: [{ accountId: cash, debit: amount }, { accountId: eq, credit: amount }],
  }));
const net = async (ids: string[]) => (await owner.query(
  `SELECT coalesce(sum(l.debit - l.credit), 0)::text AS n FROM journal_lines l WHERE l.account_id = $1 AND l.entry_id = ANY($2::uuid[])`, [cash, ids])).rows[0].n as string;
const reverse = (ids: string[], o: Record<string, unknown> = {}) =>
  as(f.staff, (db) => reverseMany(db, f.a.id, { ids, date: '2026-12-11', reason: 'Typed as journals by mistake', ...o }));
const reversalsOf = async (id: string) => (await owner.query('SELECT id, entry_date::text AS date, memo, source_type FROM journal_entries WHERE reverses_entry_id = $1', [id])).rows;

describe('which entries can be reversed together', () => {
  it('lists the entries typed by hand, newest last, and leaves out everything that cannot be reversed from the Journal', async () => {
    const typed = await post('2026-01-31', 'January sales journal');
    const blank = await as(f.staff, (db) => postEntry(db, { companyId: f.a.id, entryDate: '2026-01-30', memo: `No source #${++n}`, lines: [{ accountId: cash, debit: '5.00' }, { accountId: eq, credit: '5.00' }] }));
    const invoice = await post('2026-01-31', 'Invoice entry', '10.00', 'invoice');
    const payment = await post('2026-01-31', 'Payment entry', '10.00', 'payment');
    const opening = await as(f.staff, (db) => postEntry(db, { companyId: f.a.id, entryDate: '2026-01-01', memo: 'Opening balances (imported)', lines: [{ accountId: cash, debit: '9.00' }, { accountId: eq, credit: '9.00' }] }));
    const wizard = await as(f.staff, (db) => postEntry(db, { companyId: f.a.id, entryDate: '2026-01-01', memo: 'Opening balances · fixed assets', lines: [{ accountId: cash, debit: '8.00' }, { accountId: eq, credit: '8.00' }] }));
    const single = await as(f.staff, (db) => postEntry(db, { companyId: f.a.id, entryDate: '2026-01-01', memo: 'Opening balance', lines: [{ accountId: cash, debit: '7.00' }, { accountId: eq, credit: '7.00' }] }));
    const done = await post('2026-02-01', 'Already reversed');
    const rev = (await reverse([done])).ids[0]!;

    const ids = (await as(f.staff, (db) => reversibleEntries(db, f.a.id, {}))).entries.map((e) => e.id);
    expect(ids).toContain(typed);
    expect(ids).toContain(blank);
    for (const no of [invoice, payment, opening, wizard, single, done, rev]) expect(ids).not.toContain(no);
  });

  it('narrows by date and by words in the description, and says when there are more than fit', async () => {
    const a = await post('2026-04-10', 'April sales Al Quoz');
    const b = await post('2026-05-10', 'May sales Al Quoz');
    const c = await post('2026-05-11', 'May sales Sonapur');
    const may = (await as(f.staff, (db) => reversibleEntries(db, f.a.id, { from: '2026-05-01', to: '2026-05-31' }))).entries.map((e) => e.id);
    expect(may).toEqual(expect.arrayContaining([b, c]));
    expect(may).not.toContain(a);
    const sona = (await as(f.staff, (db) => reversibleEntries(db, f.a.id, { q: 'sonapur' }))).entries.map((e) => e.id);
    expect(sona).toEqual([c]);
    const small = await as(f.staff, (db) => reversibleEntries(db, f.a.id, { from: '2026-04-01', to: '2026-05-31' }, 2));
    expect(small.entries).toHaveLength(2);
    expect(small.more).toBe(true);
    // The percent sign is a character in the search, not a wildcard.
    expect((await as(f.staff, (db) => reversibleEntries(db, f.a.id, { q: '%' }))).entries).toEqual([]);
  });

  it('marks an entry whose month is locked, so the screen can say so before anything is tried', async () => {
    const id = await post('2026-06-15', 'June sales');
    const before = (await as(f.staff, (db) => reversibleEntries(db, f.a.id, { from: '2026-06-01', to: '2026-06-30' }))).entries.find((e) => e.id === id)!;
    expect(before.locked).toBe(false);
    await setLock('2026-06-15', true);
    try {
      const after = (await as(f.staff, (db) => reversibleEntries(db, f.a.id, { from: '2026-06-01', to: '2026-06-30' }))).entries.find((e) => e.id === id)!;
      expect(after.locked).toBe(true);
    } finally { await setLock('2026-06-15', false); }
  });
});

describe('reversing many at once', () => {
  it('reverses each entry as its own posted entry on one date, with the reason in its description, and the books net to zero', async () => {
    const ids = [await post('2026-07-31', 'July sales'), await post('2026-08-31', 'August sales'), await post('2026-09-30', 'September sales', '25.50')];
    const out = await reverse(ids);
    expect(out.reversed).toBe(3);
    expect(out.ids).toHaveLength(3);
    for (const id of ids) {
      const rows = await reversalsOf(id);
      expect(rows).toHaveLength(1);
      expect(rows[0].date).toBe('2026-12-11');
      expect(rows[0].memo).toContain('Reversal of');
      expect(rows[0].memo).toContain('Typed as journals by mistake');
      expect(rows[0].source_type).toBe('manual');
    }
    expect(await net([...ids, ...out.ids])).toBe('0.00');
    // Nothing was deleted: the originals are still there.
    expect((await owner.query('SELECT count(*)::int AS c FROM journal_entries WHERE id = ANY($1::uuid[])', [ids])).rows[0].c).toBe(3);
  });

  it('can date each reversal on the day of its own entry, so every month stays clean', async () => {
    const a = await post('2026-02-14', 'February sales');
    const b = await post('2026-03-14', 'March sales');
    await reverse([a, b], { sameDate: true, date: undefined });
    expect((await reversalsOf(a))[0].date).toBe('2026-02-14');
    expect((await reversalsOf(b))[0].date).toBe('2026-03-14');
  });

  it('is written to the audit log as reversals, one per entry, by the person who did it', async () => {
    const a = await post('2026-10-05', 'October sales');
    const b = await post('2026-10-06', 'October sales again');
    const out = await reverse([a, b]);
    const { rows } = await owner.query(`SELECT count(*)::int AS c FROM audit_log WHERE table_name = 'journal_entries' AND action = 'reverse' AND row_id = ANY($1::text[]) AND user_id = $2`, [out.ids, f.staff]);
    expect(rows[0].c).toBe(2);
  });

  it('checks every entry first: one that cannot be reversed stops the whole part, and nothing is reversed', async () => {
    const ok = await post('2026-11-01', 'Fine to reverse');
    const system = await post('2026-11-02', 'Invoice entry', '10.00', 'invoice');
    await expect(reverse([ok, system])).rejects.toMatchObject({ status: 400, key: 'err.reverseManyProblems', details: [`${system}|err.reverseSystemEntry`] });
    expect(await reversalsOf(ok)).toHaveLength(0);
  });

  it('names the reason for each entry it refuses', async () => {
    const done = await post('2026-11-03', 'Reversed already');
    const rev = (await reverse([done])).ids[0]!;
    const opening = await as(f.staff, (db) => postEntry(db, { companyId: f.a.id, entryDate: '2026-11-04', memo: 'Opening balances (imported)', lines: [{ accountId: cash, debit: '1.00' }, { accountId: eq, credit: '1.00' }] }));
    const otherId = await postB();
    const wizard = await as(f.staff, (db) => postEntry(db, { companyId: f.a.id, entryDate: '2026-11-04', memo: 'Opening balances · end of service provision', lines: [{ accountId: cash, debit: '2.00' }, { accountId: eq, credit: '2.00' }] }));
    const check = await reverse([done, rev, opening, wizard, otherId], { check: true });
    expect(check.ok).toBe(false);
    expect(Object.fromEntries(check.problems.map((p) => [p.id, p.key]))).toEqual({
      [done]: 'err.reverseManyAlready', [rev]: 'err.reverseManyIsReversal', [opening]: 'err.reverseManyOpening', [wizard]: 'err.reverseManyOpening', [otherId]: 'err.notFound',
    });
  });

  it('refuses a reversal dated before its entry, in the future, or in a locked month', async () => {
    const id = await post('2026-09-10', 'September journal');
    expect((await reverse([id], { check: true, date: '2026-09-01' })).problems).toEqual([{ id, key: 'err.reverseManyBefore' }]);
    await expect(reverse([id], { date: '2099-01-01' })).rejects.toMatchObject({ status: 400, key: 'err.reverseManyFuture' });
    await setLock('2026-12-11', true);
    try {
      expect((await reverse([id], { check: true })).problems).toEqual([{ id, key: 'err.reverseManyLocked' }]);
      await expect(reverse([id])).rejects.toMatchObject({ key: 'err.reverseManyProblems' });
      expect(await reversalsOf(id)).toHaveLength(0);
    } finally { await setLock('2026-12-11', false); }
  });

  it('check mode reverses nothing and says all is well when it is', async () => {
    const id = await post('2026-10-20', 'To be checked');
    expect(await reverse([id], { check: true })).toMatchObject({ ok: true, problems: [], reversed: 0 });
    expect(await reversalsOf(id)).toHaveLength(0);
  });

  it('needs a reason, a sensible number of entries and a real date', async () => {
    const id = await post('2026-10-21', 'Input check');
    await expect(reverse([id], { reason: '   ' })).rejects.toMatchObject({ key: 'err.reverseManyReason' });
    await expect(reverse([id], { reason: 'x'.repeat(201) })).rejects.toMatchObject({ key: 'err.reverseManyReason' });
    await expect(reverse([])).rejects.toMatchObject({ key: 'err.reverseManyCount' });
    await expect(reverse(Array.from({ length: MAX_PART + 1 }, () => id))).rejects.toMatchObject({ key: 'err.reverseManyCount' });
    await expect(reverse(['not-an-id'] as string[])).rejects.toMatchObject({ status: 400 });
    await expect(reverse([id], { date: '2026-13-45' })).rejects.toMatchObject({ key: 'err.date' });
    await expect(reverse([id], { date: undefined })).rejects.toMatchObject({ key: 'err.date' });
    expect(await reversalsOf(id)).toHaveLength(0);
  });

  it('counts an entry that is sent twice only once', async () => {
    const id = await post('2026-10-22', 'Sent twice');
    const out = await reverse([id, id]);
    expect(out.reversed).toBe(1);
    expect(await reversalsOf(id)).toHaveLength(1);
  });

  it('never reaches another company: its entries are not found, even by a person who works in both', async () => {
    const mine = await post('2026-10-23', 'Mine');
    const theirs = await postB();
    const out = await as(f.partner, (db) => reverseMany(db, f.a.id, { ids: [mine, theirs], date: '2026-12-11', reason: 'Cross-company try', check: true }));
    expect(out.problems).toEqual([{ id: theirs, key: 'err.notFound' }]);
  });
});
