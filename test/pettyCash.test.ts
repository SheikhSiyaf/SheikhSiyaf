// Petty cash (imprest funds, db/migrations/0196): the rules, a fund end to end (float, voucher, replenishment, cash count, closing), who may do what, and the PDF.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as S from '../src/books/documentsService.js';
import * as P from '../src/books/pettyCashService.js';
import * as SU from '../src/books/setupService.js';
import { countDifference, denominationsTotal, replenishAmount, voucherProblem } from '../src/books/pettyCashRules.js';
import { pettyCashBookPdf } from '../src/books/documentPdf.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString('base64');

describe('the rules', () => {
  it('a replenishment pays in what was spent, never below zero', () => {
    expect(replenishAmount(200000n, 137550n)).toBe(62450n);
    expect(replenishAmount(200000n, 200000n)).toBe(0n);
    expect(replenishAmount(200000n, 250000n)).toBe(0n);
  });
  it('a count difference is the cash counted minus the books', () => {
    expect(countDifference(9950n, 10000n)).toBe(-50n);
    expect(countDifference(10025n, 10000n)).toBe(25n);
  });
  it('counts the cash by note and coin, exactly', () => {
    expect(denominationsTotal([{ value: '100', count: 3 }, { value: '0.5', count: 3 }, { value: '50', count: 0 }])).toEqual({ total: 30150n, rows: [{ value: '100.00', count: 3 }, { value: '0.50', count: 3 }] });
    expect(() => denominationsTotal([{ value: '100', count: 1.5 }])).toThrow(/whole number/);
    expect(() => denominationsTotal([{ value: '0', count: 1 }])).toThrow(/face value/);
    expect(() => denominationsTotal('x')).toThrow(/Count the cash/);
  });
  it('says why a voucher is refused, in the order that matters', () => {
    const ok = { amount: 5000n, balance: 100000n, voucherLimit: 20000n, receiptAbove: 10000n, hasReceipt: false, fundClosed: false, isCustodian: true, isApprover: false };
    expect(voucherProblem(ok)).toBeNull();
    expect(voucherProblem({ ...ok, fundClosed: true })?.key).toBe('err.pettyClosed');
    expect(voucherProblem({ ...ok, isCustodian: false })?.key).toBe('err.pettyNotCustodian');
    expect(voucherProblem({ ...ok, isCustodian: false, isApprover: true })).toBeNull();
    expect(voucherProblem({ ...ok, amount: 25000n })?.key).toBe('err.pettyOverLimit');
    expect(voucherProblem({ ...ok, amount: 25000n, isApprover: true, hasReceipt: true })).toBeNull();
    expect(voucherProblem({ ...ok, amount: 150000n, isApprover: true, voucherLimit: 200000n, hasReceipt: true })?.key).toBe('err.pettyNotEnough');
    expect(voucherProblem({ ...ok, amount: 10001n })?.key).toBe('err.pettyReceipt');
    expect(voucherProblem({ ...ok, amount: 10001n, hasReceipt: true })).toBeNull();
    expect(voucherProblem({ ...ok, amount: 10001n, receiptAbove: null })).toBeNull();
  });
});

let f: Fixture, bankAcct: string, fundId: string, fundAcct: string;
const custodian = () => f.a.clientAccountant;

const balance = async (account: string) => (await owner.query(`SELECT coalesce(sum(debit - credit), 0)::text AS b FROM journal_lines WHERE account_id = $1`, [account])).rows[0].b as string;
const voucher = (user: string, amount: string, payee = 'Taxi', date = '2026-03-10') => as(user, async (db) => {
  const id = await S.saveDraft(db, f.a.id, { type: 'expense', payee, issueDate: date, paidFromAccountId: fundAcct, lines: [{ description: 'Local transport', quantity: '1', unitPrice: amount, accountId: f.a.rent, vatCode: 'out_of_scope' }] } as never);
  return id;
});

beforeAll(async () => {
  f = await seed();
  await owner.query('UPDATE accounts SET is_bank = true WHERE id = $1', [f.a.cash]);
  bankAcct = f.a.cash;
  // The custodian holds a title that edits Expenses and cannot approve (the default client titles can approve, which would make them an approver of every fund).
  const title = (await owner.query(`INSERT INTO client_roles (firm_id, name, permissions, can_approve) VALUES ($1, 'Petty cash custodian', '{"Expenses":"edit"}'::jsonb, false) RETURNING id`, [f.firmId])).rows[0].id;
  await owner.query('UPDATE memberships SET client_role_id = $1 WHERE user_id = $2 AND company_id = $3', [title, f.a.clientAccountant, f.a.id]);
  await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, '5075', 'Cash over and short', 'expense') ON CONFLICT DO NOTHING`, [f.a.id]);
  await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, '1200', 'Input VAT', 'asset') ON CONFLICT DO NOTHING`, [f.a.id]);
  await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, '2000', 'Payables', 'liability') ON CONFLICT DO NOTHING`, [f.a.id]);
  await owner.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, '1100', 'Receivables', 'asset') ON CONFLICT DO NOTHING`, [f.a.id]);
});

describe('a petty cash fund', () => {
  it('only the Administrator creates a fund', async () => {
    const body = { name: 'Petty cash – Riyadh', custodianId: custodian(), floatAmount: '2000', voucherLimit: '500', receiptAbove: '100' };
    await expect(as(f.staff, (db) => P.createFund(db, f.a.id, body))).rejects.toThrow(/administrator/i);
    await expect(as(custodian(), (db) => P.createFund(db, f.a.id, body))).rejects.toThrow(/administrator/i);
  });

  it('is created with its own cash account and the first float paid in from the bank', async () => {
    fundId = await as(f.partner, (db) => P.createFund(db, f.a.id, { name: 'Petty cash – Riyadh', nameAr: 'عهدة نثرية - الرياض', custodianId: custodian(), floatAmount: '2000', voucherLimit: '500', receiptAbove: '100', fundFromAccountId: bankAcct, date: '2026-03-01' }));
    const g = await as(f.partner, (db) => P.getFund(db, fundId));
    fundAcct = g.fund.accountId as string;
    expect(g.fund).toMatchObject({ name: 'Petty cash – Riyadh', floatAmount: '2000.00', voucherLimit: '500.00', receiptAbove: '100.00', status: 'active', balance: '2000.00', spent: '0.00', toReplenish: '0.00' });
    expect(g.entries).toHaveLength(1);
    expect(g.entries[0]).toMatchObject({ kind: 'fund', amount: '2000.00' });
    expect(await balance(fundAcct)).toBe('2000.00');
    expect(await balance(bankAcct)).toBe('-2000.00');
  });

  it('a limit above the float is refused', async () => {
    await expect(as(f.partner, (db) => P.createFund(db, f.a.id, { name: 'Bad', custodianId: custodian(), floatAmount: '100', voucherLimit: '500' }))).rejects.toThrow(/not more than the float/);
  });

  it('the custodian sees their own fund, someone else sees none, the accountant sees all', async () => {
    expect((await as(custodian(), (db) => P.listFunds(db, f.a.id))).funds).toHaveLength(1);
    expect((await as(f.a.clientViewer, (db) => P.listFunds(db, f.a.id))).funds).toHaveLength(0);
    await expect(as(f.a.clientViewer, (db) => P.getFund(db, fundId))).rejects.toThrow(/Not found/);
    const all = await as(f.staff, (db) => P.listFunds(db, f.a.id));
    expect(all.funds).toHaveLength(1);
    expect(all.canManage).toBe(false);
    expect(all.canTopUp).toBe(true);
  });
});

describe('vouchers', () => {
  it('the custodian issues a voucher within the limit, and the fund is paid out', async () => {
    const id = await voucher(custodian(), '80.00');
    await as(custodian(), (db) => S.issueDocument(db, id));
    expect(await balance(fundAcct)).toBe('1920.00');
    const g = await as(custodian(), (db) => P.getFund(db, fundId));
    expect(g.fund).toMatchObject({ balance: '1920.00', spent: '80.00', toReplenish: '80.00' });
  });

  it('a receipt is required above the receipt amount', async () => {
    const id = await voucher(custodian(), '150.00', 'Stationery');
    await expect(as(custodian(), (db) => S.issueDocument(db, id))).rejects.toThrow(/Attach the receipt/);
    await as(custodian(), (db) => SU.addAttachment(db, { documentId: id }, { fileName: 'receipt.png', contentType: 'image/png', data: PNG } as never));
    await as(custodian(), (db) => S.issueDocument(db, id));
    expect(await balance(fundAcct)).toBe('1770.00');
  });

  it('a voucher above the limit is for an approver, not the custodian', async () => {
    const id = await voucher(custodian(), '600.00', 'Repairs');
    await as(custodian(), (db) => SU.addAttachment(db, { documentId: id }, { fileName: 'r.png', contentType: 'image/png', data: PNG } as never));
    await expect(as(custodian(), (db) => S.issueDocument(db, id))).rejects.toThrow(/above the limit/);
    await as(f.partner, (db) => S.issueDocument(db, id));
    expect(await balance(fundAcct)).toBe('1170.00');
  });

  it('someone who is not the custodian cannot spend from the fund', async () => {
    const id = await voucher(f.staff, '10.00');
    await expect(as(f.staff, (db) => S.issueDocument(db, id))).rejects.toThrow(/custodian/);
  });

  it('a voucher cannot take the fund below zero', async () => {
    const id = await voucher(f.partner, '1500.00', 'Big', '2026-03-12');
    await owner.query(`UPDATE petty_cash_funds SET voucher_limit = 2000 WHERE id = $1`, [fundId]);
    await as(f.partner, (db) => SU.addAttachment(db, { documentId: id }, { fileName: 'big.png', contentType: 'image/png', data: PNG } as never));
    await expect(as(f.partner, (db) => S.issueDocument(db, id))).rejects.toThrow(/not enough cash/);
    await owner.query(`UPDATE petty_cash_funds SET voucher_limit = 500 WHERE id = $1`, [fundId]);
  });

  it('an expense paid from an ordinary account is not touched by any of this', async () => {
    const id = await as(f.staff, (db) => S.saveDraft(db, f.a.id, { type: 'expense', payee: 'Utilities', issueDate: '2026-03-10', paidFromAccountId: bankAcct,
      lines: [{ description: 'Water', quantity: '1', unitPrice: '5000.00', accountId: f.a.rent, vatCode: 'out_of_scope' }] } as never));
    await as(f.staff, (db) => S.issueDocument(db, id));
    expect(await balance(fundAcct)).toBe('1170.00');
  });
});

describe('replenishment', () => {
  it('pays in exactly what was spent, in one entry, and the custodian cannot do it', async () => {
    await expect(as(custodian(), (db) => P.move(db, fundId, 'replenish', { fromAccountId: bankAcct, date: '2026-03-20' }))).rejects.toThrow(/tops up/);
    const g0 = await as(f.staff, (db) => P.getFund(db, fundId));
    expect(g0.fund.toReplenish).toBe('830.00');
    await as(f.staff, (db) => P.move(db, fundId, 'replenish', { fromAccountId: bankAcct, date: '2026-03-20' }));
    expect(await balance(fundAcct)).toBe('2000.00');
    expect(await balance(bankAcct)).toBe('-7830.00');   // 2,000 first float + 5,000 utilities paid from the bank + 830 replenishment
    const g = await as(f.staff, (db) => P.getFund(db, fundId));
    expect(g.fund).toMatchObject({ balance: '2000.00', toReplenish: '0.00', lastTopUp: '2026-03-20' });
  });
  it('there is nothing to replenish once the fund is at its float', async () => {
    await expect(as(f.staff, (db) => P.move(db, fundId, 'replenish', { fromAccountId: bankAcct, date: '2026-03-21' }))).rejects.toThrow(/already at its float/);
  });
  it('the fund cannot be paid from its own account or from another fund', async () => {
    await expect(as(f.staff, (db) => P.move(db, fundId, 'fund', { fromAccountId: fundAcct, date: '2026-03-21', amount: '10' }))).rejects.toThrow(/Choose the bank account/);
  });
});

describe('cash count', () => {
  it('a count that agrees posts nothing', async () => {
    const before = (await owner.query('SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1', [f.a.id])).rows[0].n;
    const r = await as(custodian(), (db) => P.countCash(db, fundId, { date: '2026-03-25', denominations: [{ value: '500', count: 3 }, { value: '100', count: 5 }] }));
    expect(r.difference).toBe('0.00');
    expect((await owner.query('SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1', [f.a.id])).rows[0].n).toBe(before);
  });
  it('a shortage goes to 5075 Cash over and short and takes the cash down', async () => {
    const r = await as(custodian(), (db) => P.countCash(db, fundId, { date: '2026-03-26', counted: '1995.50', note: 'Coins missing' }));
    expect(r.difference).toBe('-4.50');
    expect(await balance(fundAcct)).toBe('1995.50');
    const os = (await owner.query(`SELECT coalesce(sum(l.debit - l.credit), 0)::text AS b FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.company_id = $1 AND a.code = '5075'`, [f.a.id])).rows[0].b;
    expect(os).toBe('4.50');
  });
  it('an overage is credited to 5075', async () => {
    const r = await as(custodian(), (db) => P.countCash(db, fundId, { date: '2026-03-27', counted: '2000.00' }));
    expect(r.difference).toBe('4.50');
    expect(await balance(fundAcct)).toBe('2000.00');
  });
  it('someone else cannot count the fund', async () => {
    await expect(as(f.a.clientViewer, (db) => P.countCash(db, fundId, { date: '2026-03-27', counted: '1' }))).rejects.toThrow(/Not found/);
  });
});

describe('the book and the PDF', () => {
  it('lists the movements with a running balance that ends at the books', async () => {
    const b = await as(f.staff, (db) => P.book(db, fundId, '2026-03-01', '2026-03-31'));
    expect(b.opening).toBe('0.00');
    expect(b.closing).toBe('2000.00');
    expect(b.closing).toBe(b.lines[b.lines.length - 1]!.balance);
    expect(b.lines.some((l: any) => l.payee === 'Taxi')).toBe(true);
  });
  it('is a bilingual PDF with the custodian and the closing balance', async () => {
    const r = await as(f.staff, (db) => pettyCashBookPdf(db, fundId, '2026-03-01', '2026-03-31'));
    expect(r.fileName).toMatch(/^petty-cash-book-.*-2026-03-01-2026-03-31\.pdf$/);
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const doc = await pdfjs.getDocument({ data: new Uint8Array(r.bytes), useSystemFonts: false, isEvalSupported: false }).promise;
    let t = '';
    for (let i = 1; i <= doc.numPages; i++) t += (await (await doc.getPage(i)).getTextContent()).items.map((it: any) => it.str).join(' ') + ' ';
    expect(t).toMatch(/petty cash book/i); expect(t).toMatch(/[\u0600-\u06FF]{3,}/); expect(t).toContain('2,000.00'); expect(t).toContain('Taxi');
  });
});

describe('closing a fund', () => {
  it('needs a zero balance, and only the Administrator closes it', async () => {
    await expect(as(f.partner, (db) => P.saveFund(db, fundId, { status: 'closed' }))).rejects.toThrow(/zero balance/);
    await expect(as(f.staff, (db) => P.saveFund(db, fundId, { floatAmount: '3000' }))).rejects.toThrow(/administrator/i);
    await as(f.partner, (db) => P.saveFund(db, fundId, { floatAmount: '2500', voucherLimit: '600' }));
    expect((await as(f.partner, (db) => P.getFund(db, fundId))).fund).toMatchObject({ floatAmount: '2500.00', voucherLimit: '600.00', toReplenish: '500.00' });
  });
  it('movements are never changed or removed', async () => {
    await expect(owner.query(`UPDATE petty_cash_entries SET note = 'x' WHERE fund_id = $1`, [fundId])).rejects.toThrow(/never changed/);
    await expect(owner.query(`DELETE FROM petty_cash_funds WHERE id = $1`, [fundId])).rejects.toThrow(/never deleted|closed/);
  });
});
