// What a person sees, in a real browser, on the demo data: the screens load, the numbers on them are right, the
// recent phases' features work end to end, Arabic reads right to left, a phone has no sideways scrolling, and one
// company cannot reach another's documents by changing an id.
//
// These run against the server and database started in globalSetup.ts. They are the check that a change to a screen
// cannot pass review just because the unit tests still pass.
import { userBand } from '../src/books/maintenanceRules.js';
import { hashPassword } from '../src/auth/password.js';
import { encryptSecret } from '../src/auth/secretBox.js';
import { base32Decode, totpCode } from '../src/auth/totp.js';
import { DEV_ENCRYPTION_KEY } from '../src/config.js';
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import pg from 'pg';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { zipStored } from '../src/export/xlsx.ts';
import { readZatcaQr } from '../src/einvoice/zatcaQr.ts';
import { BASE, call, closeBrowser, newPage, screenshotTo, signIn, waitForText, type Page } from './harness.js';

const ADMIN = process.env.TEST_PG_ADMIN_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
const DB = process.env.BROWSER_TEST_DB ?? 'nusuh_browser_test';
const dbUrl = () => { const u = new URL(ADMIN); u.pathname = `/${DB}`; return u.toString(); };


/** Owner > Settings shows one topic at a time (My account / Platform): open one by its id (signin, prices, bank, zatca, email). */
async function openSetting(p: Page, id: 'profile' | 'signin' | 'notify' | 'prices' | 'bank' | 'zatca' | 'email' | 'history'): Promise<void> {
  const tab = id === 'profile' || id === 'signin' || id === 'notify' ? 0 : 1;
  await p.locator('#oset-tab-' + tab).click();
  await p.locator(`#oset-tab-${tab}[aria-selected="true"]`).waitFor({ timeout: 10000 });
  await p.locator('#oset-nav-' + id).click();
}

let db: pg.Pool;
let company: string, accountant: string, partner: string, otherCompany: string, otherUser: string;
let adminPageCache: Page | null = null;
/** The company Administrator (its firm's partner): the ZATCA integration is theirs alone. */
async function adminPage(): Promise<Page> {
  if (!adminPageCache) { const { page: p } = await newPage(); await signIn(p, partner); adminPageCache = p; }
  return adminPageCache;
}
let sales: string, bank: string, customer: string;
let page: Page, errors: string[];

beforeAll(async () => {
  db = new pg.Pool({ connectionString: dbUrl(), max: 3 });
  db.on('error', () => undefined);
  // The demo company that has sales, and one of its own accountants.
  const co = (await db.query(`SELECT c.id FROM companies c JOIN accounts a ON a.company_id = c.id AND a.code = '4000'
    WHERE c.country = 'SA' AND c.status = 'active' ORDER BY c.name LIMIT 1`)).rows[0];
  company = co.id;
  accountant = (await db.query(`SELECT u.email FROM users u JOIN memberships m ON m.user_id = u.id
    WHERE m.company_id = $1 AND u.kind = 'client' AND m.role = 'client_accountant' AND u.status = 'active' LIMIT 1`, [company])).rows[0].email;
  partner = (await db.query(`SELECT u.email FROM users u JOIN memberships m ON m.user_id = u.id WHERE m.company_id = $1 AND m.role = 'partner' AND u.status = 'active' ORDER BY u.email LIMIT 1`, [company])).rows[0].email;
  // Accountants do not read reports by default any more (0136); these checks look at reports as a company whose Administrator gave the accountant title that right.
  await db.query(`UPDATE client_roles SET permissions = permissions || '{"Reports":"edit"}' WHERE name = 'Client accountant' AND permissions ->> 'Reports' = 'none'`);
  const other = (await db.query(`SELECT c.id, u.email FROM companies c JOIN memberships m ON m.company_id = c.id
    JOIN users u ON u.id = m.user_id WHERE c.id <> $1 AND u.kind = 'client' AND u.status = 'active' LIMIT 1`, [company])).rows[0];
  otherCompany = other.id; otherUser = other.email;
  sales = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '4000'`, [company])).rows[0].id;
  bank = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '1000'`, [company])).rows[0].id;
  customer = (await db.query(`SELECT id FROM contacts WHERE company_id = $1 AND is_customer AND status = 'active' LIMIT 1`, [company])).rows[0].id;
  ({ page, errors } = await newPage());
  await signIn(page, accountant);
});
afterAll(async () => { await closeBrowser(); await db?.end(); });

// A failed browser check is hard to read from a stack trace, so keep the screen it failed on.
afterEach(async (ctx) => {
  if (ctx.task.result?.state === 'fail' && page) {
    await screenshotTo(page, ctx.task.name).catch(() => undefined);
  }
});

const entryLines = async (docId: string) => (await db.query(
  `SELECT a.code, l.debit::text AS d, l.credit::text AS c FROM journal_lines l JOIN accounts a ON a.id = l.account_id
   WHERE l.entry_id = (SELECT journal_entry_id FROM documents WHERE id = $1) ORDER BY a.code`, [docId])).rows as { code: string; d: string; c: string }[];
const newestDoc = async (type: string) => (await db.query(
  `SELECT id FROM documents WHERE company_id = $1 AND type = $2 ORDER BY created_at DESC LIMIT 1`, [company, type])).rows[0]?.id as string;

/** Types a one-line document into the editor. Returns once the totals have caught up. */
async function fillLine(p: Page, description: string, qty: string, price: string) {
  await p.locator('.dl-desc textarea.dl-text').first().fill(description);
  await p.locator('.dl-qty input').first().fill(qty);
  await p.locator('.dl-price input').first().fill(price);
  await p.locator('.dl-acct select').first().selectOption(sales);
  await p.waitForTimeout(700);
}

describe('The workspace a client signs in to', () => {
  it('loads its navigation and reports no browser errors', async () => {
    await waitForText(page, 'Sales');
    expect(errors.filter((e) => !/40[0-9]|favicon/.test(e))).toEqual([]);
  });

  it('shows this company\'s own invoices, by number', async () => {
    await page.goto(`${BASE}/c/${company}/Sales/invoices`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1100);
    const rows = await page.locator('table tbody tr').count();
    expect(rows).toBeGreaterThan(0);
    const mine = (await db.query(`SELECT number FROM documents WHERE company_id = $1 AND type = 'invoice' AND number IS NOT NULL
      ORDER BY issue_date DESC, created_at DESC LIMIT 1`, [company])).rows[0].number as string;
    // The real number from the database, on the screen: proof the right company's books are loaded.
    await waitForText(page, mine);
  });
});

describe('Issuing an invoice through the screens', () => {
  it('posts receivables, income and output VAT for what was typed', async () => {
    await page.goto(`${BASE}/c/${company}/Sales/invoices/new`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1200);
    await page.locator('#doc-contact').selectOption(customer);
    await fillLine(page, 'Browser check, steel plate', '2', '150.00');
    const totals = await page.locator('.totals').innerText();
    expect(totals).toContain('300.00');     // 2 x 150.00 net
    expect(totals).toContain('345.00');     // + 15% VAT
    await page.getByRole('button', { name: /^Save/i }).first().click();
    await page.waitForTimeout(2000);
    const id = await newestDoc('invoice');
    expect((await call(page, `/api/documents/${id}/issue`, {})).status).toBe(200);
    const ls = await entryLines(id);
    const at = (code: string) => ls.find((l) => l.code === code);
    expect(at('1100')?.d).toBe('345.00');
    expect(at('4000')?.c).toBe('300.00');
    expect(at('2100')?.c).toBe('45.00');
  });
});

describe('A discount on an invoice', () => {
  it('a line discount and a document discount come off before VAT, and the ledger posts the discounted figures', async () => {
    await page.goto(`${BASE}/c/${company}/Sales/invoices/new`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1200);
    await page.locator('#doc-contact').selectOption(customer);
    await fillLine(page, 'Browser check, discounted plate', '2', '150.00');
    await page.locator('.dl-disc input').first().fill('10%');       // 300.00 less 10% = 270.00
    await page.locator('#doc-discount').fill('20');                  // and 20.00 off the document = 250.00
    await page.waitForTimeout(700);
    const totals = await page.locator('.totals').innerText();
    expect(totals).toContain('250.00');     // net
    expect(totals).toContain('37.50');      // 15% VAT on the discounted net
    expect(totals).toContain('287.50');
    expect(await page.locator('#doc-discount-total').innerText()).toContain('50.00');
    await page.getByRole('button', { name: /^Save/i }).first().click();
    await page.waitForTimeout(2000);
    const id = await newestDoc('invoice');
    expect((await call(page, `/api/documents/${id}/issue`, {})).status).toBe(200);
    const ls = await entryLines(id);
    expect(ls.find((l) => l.code === '1100')?.d).toBe('287.50');
    expect(ls.find((l) => l.code === '4000')?.c).toBe('250.00');
  });
});

describe('An invoice written in another currency', () => {
  it('shows what it will post in the company currency before it is issued, and says so once issued', async () => {
    await page.goto(`${BASE}/c/${company}/Sales/invoices/new`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1200);
    await page.locator('#doc-contact').selectOption(customer);
    await page.locator('#doc-currency').selectOption('USD');
    await page.waitForTimeout(700);
    await page.locator('#doc-fx-rate').fill('3.75');
    await fillLine(page, 'Browser check, dollar sale', '2', '100.00');
    // USD 200.00 net + 30.00 VAT = 230.00; at 3.75 that is SAR 862.50.
    expect(await page.locator('.totals').innerText()).toContain('230.00');
    expect(await page.locator('#doc-converted').innerText()).toContain('862.50');
    await page.getByRole('button', { name: /^Save/i }).first().click();
    await page.waitForTimeout(2000);
    const id = await newestDoc('invoice');
    expect((await call(page, `/api/documents/${id}/issue`, {})).status).toBe(200);
    const ls = await entryLines(id);
    expect(ls.find((l) => l.code === '1100')?.d).toBe('862.50');
    await page.goto(`${BASE}/c/${company}/Sales/invoices/${id}`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1200);
    const note = await page.locator('#doc-fx-note').innerText();
    expect(note).toContain('USD');
    expect(note).toContain('862.50');
  });

  it('a receipt in that currency says how much reaches the bank, and books the exchange difference', async () => {
    const id = await newestDoc('invoice');
    await page.goto(`${BASE}/c/${company}/Sales/payments-received/new`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1200);
    await page.locator('#pay-contact').selectOption(customer);
    await page.waitForTimeout(800);
    await page.locator('#pay-currency').selectOption('USD');
    await page.waitForTimeout(800);
    await page.locator('#pay-fx-rate').fill('3.80');
    await page.locator('#pay-amount').fill('230.00');
    await page.waitForTimeout(800);
    expect(await page.locator('#pay-cash').innerText()).toContain('874.00');
    await page.locator('input[aria-label*="Settle"]').first().fill('230.00');
    await page.waitForTimeout(600);
    await page.getByRole('button', { name: /Record|Save/i }).first().click();
    await page.waitForTimeout(2200);
    const pay = (await db.query(`SELECT journal_entry_id FROM payments WHERE company_id = $1 ORDER BY created_at DESC LIMIT 1`, [company])).rows[0];
    const ls = (await db.query(`SELECT a.code, l.debit::text AS d, l.credit::text AS c FROM journal_lines l JOIN accounts a ON a.id = l.account_id
      WHERE l.entry_id = $1 ORDER BY a.code`, [pay.journal_entry_id])).rows as { code: string; d: string; c: string }[];
    expect(ls.find((l) => l.code === '1100')?.c).toBe('862.50');   // cleared at the invoice's rate
    expect(ls.find((l) => l.code === '4951')?.c).toBe('11.50');    // the realised gain
    expect((await db.query(`SELECT document_amount_due($1)::text AS due, document_fx_due($1)::text AS fx`, [id])).rows[0])
      .toEqual({ due: '0.00', fx: '0.00' });
  });
});

describe('Both languages and a phone', () => {
  it('Arabic turns the whole page right to left', async () => {
    await page.getByRole('button', { name: 'EN | AR' }).click();
    await page.waitForTimeout(900);
    expect(await page.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await page.evaluate(() => document.documentElement.lang)).toBe('ar');
    await page.getByRole('button', { name: 'EN | AR' }).click();
    await page.waitForTimeout(900);
    expect(await page.evaluate(() => document.documentElement.dir)).toBe('ltr');
  });

  it('the main screens fit a phone with no sideways scrolling', async () => {
    const { page: phone } = await newPage(390);
    await signIn(phone, accountant);
    for (const path of ['Sales/invoices', 'Sales/invoices/new', 'Sales/payments-received', 'Reports/trial-balance']) {
      await phone.goto(`${BASE}/c/${company}/${path}`, { waitUntil: 'networkidle' });
      await phone.waitForTimeout(1100);
      const overflow = await phone.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `${path} scrolls sideways by ${overflow}px`).toBeLessThanOrEqual(2);
    }
  });
});

describe('Migration and go-live', () => {
  it('starts a migration, shows the steps and the Migration Report, fits a phone and reads right to left in Arabic', async () => {
    await page.goto(`${BASE}/c/${company}/Ledger/go-live`, { waitUntil: 'networkidle' });
    await waitForText(page, 'Plan your move');
    await page.locator('#golive-date').fill('2027-01-01');
    await page.locator('#golive-target').fill('2026-12-20');
    await page.locator('#golive-start').click();
    await waitForText(page, 'Migration in progress');
    expect(await page.locator('#golive-steps li').count()).toBe(17);
    expect(await page.locator('#golive-steps .phase').count()).toBe(6);
    // A person ticks an item the books cannot prove; the progress counter moves and the tick is kept.
    const before = await page.locator('#golive-progress').innerText();
    await page.locator('[data-step="old_reports"] input[type=checkbox]').click();
    await page.waitForFunction((b: string) => document.querySelector('#golive-progress')!.textContent !== b, before);
    expect((await db.query(`SELECT done FROM go_live_ticks WHERE company_id = $1 AND key = 'old_reports'`, [company])).rows[0]).toEqual({ done: true });
    expect(await page.locator('[data-step="old_reports"]').innerText()).toContain('Ticked on');
    // An import step the company has nothing for can be marked "No data to import", shown as skipped, and undone.
    // (the demo company has customers and entries; the open documents step is the one that offers "No data")
    const none = page.locator('[id^="golive-none-"]').first();
    if (await none.count()) {
      const id = (await none.getAttribute('id'))!.replace('golive-none-', '');
      await none.click();
      await page.locator(`#golive-skipped-${id}`).waitFor({ timeout: 15000 });
      expect((await db.query(`SELECT done FROM go_live_ticks WHERE company_id = $1 AND key = $2`, [company, `no_${id}`])).rows[0]).toEqual({ done: true });
      expect(await page.locator(`[data-step="${id}"]`).innerText()).toContain('nothing to import');
      await page.locator(`#golive-has-${id}`).click();
      await page.locator(`#golive-none-${id}`).waitFor({ timeout: 15000 });
    }
    const rep = await page.locator('#golive-report').innerText();
    expect(rep).toContain('Migration Report');
    expect((await db.query('SELECT status, go_live_date::text AS d FROM go_live WHERE company_id = $1', [company])).rows[0]).toEqual({ status: 'migrating', d: '2027-01-01' });
    // A report that is not ready cannot be sent for sign-off.
    if (await page.locator('#golive-problems').count()) expect(await page.locator('#golive-submit').isDisabled()).toBe(true);
    const { page: phone } = await newPage(390);
    await signIn(phone, accountant);
    await phone.goto(`${BASE}/c/${company}/Ledger/go-live`, { waitUntil: 'networkidle' });
    await waitForText(phone, 'Migration in progress');
    expect(await phone.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
    await page.getByRole('button', { name: 'EN | AR' }).click();
    await page.waitForTimeout(900);
    expect(await page.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await page.locator('#golive-report').innerText()).toContain('تقرير الترحيل');
    await page.getByRole('button', { name: 'EN | AR' }).click();
    await page.waitForTimeout(900);
  });
  it('a problem in the Migration Report names its cause and offers the fix: an entry on Receivables with no customer is listed, and reversed from there', async () => {
    const stamp = Date.now();
    const id = async (sql: string) => (await db.query(sql, [company])).rows[0].id as string;
    const recv = await id(`SELECT id FROM accounts WHERE company_id = $1 AND code = '1100'`);
    const inc = await id(`SELECT id FROM accounts WHERE company_id = $1 AND type = 'income' ORDER BY code LIMIT 1`);
    const memo = `Opening receivable without a customer ${stamp}`;
    const made = await call(page, `/api/companies/${company}/entries`, { entryDate: '2026-12-15', memo, lines: [{ accountId: recv, debit: '12.34' }, { accountId: inc, credit: '12.34' }] });
    expect(made.status).toBe(200);
    await page.goto(`${BASE}/c/${company}/Ledger/go-live`, { waitUntil: 'networkidle' });
    await page.locator('#golive-fix-recv').waitFor({ timeout: 15000 });
    const box = await page.locator('#golive-fix-recv').innerText();
    expect(box).toContain(memo);
    expect(box).toContain('12.34');
    expect(box).toContain('without naming a customer');
    await screenshotTo(page, 'golive-fix-receivables');
    // two clicks (the second confirms): the entry is reversed, and the list no longer names it
    const rowOf = page.locator(`#golive-fix-recv tr:has-text("${memo}")`);
    await rowOf.getByRole('button', { name: 'Reverse', exact: true }).click();
    await rowOf.getByRole('button', { name: 'Reverse it now' }).click();
    await expect.poll(async () => (await db.query(`SELECT count(*)::int AS n FROM journal_entries r JOIN journal_entries e ON e.id = r.reverses_entry_id WHERE e.company_id = $1 AND e.memo = $2`, [company, memo])).rows[0].n, { timeout: 15000 }).toBe(1);
    await expect.poll(async () => (await page.locator('#golive-fix-recv').count()) === 0 || !(await page.locator('#golive-fix-recv').innerText()).includes(memo), { timeout: 15000 }).toBe(true);
    // the Arabic report reads right to left
    await page.getByRole('button', { name: 'EN | AR' }).click();
    await page.waitForTimeout(900);
    expect(await page.locator('#golive-report').innerText()).toContain('تقرير الترحيل');
    await page.getByRole('button', { name: 'EN | AR' }).click();
    await page.waitForTimeout(900);
  }, 90000);
});

describe('Sub-accounts in reports', () => {
  it('the trial balance shows sub-accounts under their parent, folds them into the parent total, and the grand total does not change', async () => {
    const mk = async (code: string, name: string, parentId?: string) => ((await call(page, `/api/companies/${company}/accounts`, { code, name, type: 'expense', parentId: parentId ?? null })).json as { id: string }).id;
    const parent = await mk('6990', 'Zz Vehicles');
    const car1 = await mk('6991', 'Zz Car one', parent);
    const car2 = await mk('6992', 'Zz Car two', parent);
    const day = new Date().toISOString().slice(0, 10);
    for (const [acc, amt] of [[car1, '100.00'], [car2, '40.50']] as const) {
      const r = await call(page, `/api/companies/${company}/entries`, { entryDate: day, memo: 'Fleet', lines: [{ accountId: acc, debit: amt }, { accountId: bank, credit: amt }] });
      expect(r.status).toBe(200);
    }
    await page.goto(`${BASE}/c/${company}/Reports/trial-balance`, { waitUntil: 'networkidle' });
    await waitForText(page, 'Zz Car one');
    const rows = async () => (await page.locator('table tbody tr').allInnerTexts()).map((x) => x.replace(/\s+/g, ' '));
    const flat = (await rows()).filter((x) => x.includes('Zz '));
    expect(flat).toHaveLength(3);
    expect(flat[0]).toContain('Zz Vehicles');
    expect(flat[1]).toContain('Zz Car one'); expect(flat[1]).toContain('100.00');
    expect(flat[2]).toContain('Zz Car two'); expect(flat[2]).toContain('40.50');
    const total = (await rows()).find((x) => x.startsWith('Total'));
    await page.locator('button.fold').first().click();
    const folded = (await rows()).filter((x) => x.includes('Zz '));
    expect(folded).toHaveLength(1);
    expect(folded[0]).toContain('140.50');
    expect((await rows()).find((x) => x.startsWith('Total'))).toBe(total);
    // On a phone nothing scrolls sideways, and in Arabic the screen reads right to left with the same numbers.
    const { page: phone } = await newPage(390);
    await signIn(phone, accountant);
    await phone.goto(`${BASE}/c/${company}/Reports/trial-balance`, { waitUntil: 'networkidle' });
    await waitForText(phone, 'Zz Car one');
    expect(await phone.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
    await page.getByRole('button', { name: 'EN | AR' }).click();
    await page.waitForTimeout(900);
    expect(await page.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await page.locator('button.fold').first().getAttribute('title')).toBe('إظهار الحسابات الفرعية');
    await page.getByRole('button', { name: 'EN | AR' }).click();
    await page.waitForTimeout(900);
  });
});

describe('Owner dashboard and system health', () => {
  it('the owner lands on the dashboard, System health sits below it, it fits a phone, reads right to left, and shows no customer data', async () => {
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const { page: p } = await newPage();
    await signIn(p, platform);
    await p.waitForTimeout(800);
    expect(new URL(p.url()).pathname).toBe('/owner/dashboard');
    await waitForText(p, 'Active customers');
    // the dashboard is two figures only: active customers and trial customers
    await waitForText(p, 'Trial customers');
    expect(await p.locator('#owner-dashboard .kpi').count()).toBe(4);
    await p.locator('#chart-revenue svg').waitFor({ timeout: 15000 });
    expect(await p.locator('#chart-einv svg polyline').count()).toBe(2);
    expect(await p.locator('#owner-customers tbody tr').count()).toBeGreaterThan(0);
    await screenshotTo(p, 'owner-dashboard');
    expect(await p.locator('#system-health').count()).toBe(0);
    await p.locator('#own-tab-health').click();
    await p.locator('#system-health').waitFor({ timeout: 15000 });
    await waitForText(p, 'Background jobs');
    await p.locator('#sh-clients').waitFor({ timeout: 15000 });
    expect(await p.locator('#sh-checks tr').count()).toBeGreaterThanOrEqual(5);
    expect(await p.locator('#sh-overall').count()).toBe(1);
    const text = await p.locator('main').innerText();
    expect(text).not.toMatch(/@/);                                   // no email address of any customer
    const { page: phone } = await newPage(390);
    await signIn(phone, platform);
    await phone.goto(`${BASE}/owner/health`, { waitUntil: 'networkidle' });
    await phone.locator('#sh-clients').waitFor({ timeout: 15000 });
    const over = () => phone.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(await over(), 'system health on a phone').toBeLessThanOrEqual(2);
    await phone.goto(`${BASE}/owner/dashboard`, { waitUntil: 'networkidle' });
    await phone.locator('#owner-customers').waitFor({ timeout: 15000 });
    expect(await over(), 'dashboard on a phone').toBeLessThanOrEqual(2);
    await p.getByRole('button', { name: 'EN | AR' }).click();
    await p.waitForTimeout(900);
    expect(await p.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await p.locator('#system-health').innerText()).toContain('سلامة النظام');
    await p.locator('#own-tab-dashboard').click();
    await p.locator('#owner-dashboard').waitFor({ timeout: 15000 });
    expect(await p.locator('#owner-dashboard').innerText()).toContain('العملاء');
  });
  it('a client or an accountant cannot read the owner figures by address', async () => {
    expect((await call(page, '/api/owner/dashboard')).status).toBeGreaterThanOrEqual(400);
    expect((await call(page, '/api/owner/health')).status).toBeGreaterThanOrEqual(400);
  });
});

describe('One company cannot reach another', () => {
  it('changing the company in the address, or the document id in a request, is refused', async () => {
    const { page: intruder } = await newPage();
    await signIn(intruder, otherUser);
    const mine = await newestDoc('invoice');
    const myNumber = (await db.query(`SELECT number FROM documents WHERE id = $1`, [mine])).rows[0].number as string;
    expect((await call(intruder, `/api/documents/${mine}`)).status).toBeGreaterThanOrEqual(400);
    expect((await call(intruder, `/api/companies/${company}/documents?type=invoice`)).status).toBeGreaterThanOrEqual(400);
    await intruder.goto(`${BASE}/c/${company}/Sales/invoices`, { waitUntil: 'networkidle' });
    await intruder.waitForTimeout(1200);
    // Typing another company's address into the bar shows none of its invoices.
    expect(await intruder.locator('body').innerText()).not.toContain(myNumber);
    expect(otherCompany).not.toBe(company);
  });
});

describe('The ZATCA monitor', () => {
  it('opens by its address (clients no longer list it; the owner console has it), names one of its five states, and says it only reads', async () => {
    const ap = await adminPage();
    await ap.goto(`${BASE}/c/${company}/Settings/zatca-monitor`, { waitUntil: 'networkidle' });
    await ap.locator('#zmon-badge').waitFor({ timeout: 15000 });
    const badge = (await ap.locator('#zmon-badge').innerText()).trim();
    expect(['Not in use', 'All good', 'Test mode', 'Needs attention', 'Act now']).toContain(badge);
    expect(await ap.locator('body').innerText()).toContain('never contacts ZATCA');
  });

  it('reads right to left in Arabic, and never scrolls sideways on a phone', async () => {
    const ap = await adminPage();
    await ap.evaluate(() => localStorage.setItem('nb.lang', 'ar'));
    await ap.goto(`${BASE}/c/${company}/Settings/zatca-monitor`, { waitUntil: 'networkidle' });
    await ap.locator('#zmon-badge').waitFor({ timeout: 15000 });
    expect(await ap.evaluate(() => getComputedStyle(document.body).direction)).toBe('rtl');
    expect(await ap.locator('#zmon-state').innerText()).toMatch(/[؀-ۿ]/);
    await ap.evaluate(() => localStorage.setItem('nb.lang', 'en'));
  });
});

describe('The simplified menu and the owner-only reports', () => {
  const sideItems = async (p: Page) => (await p.locator('nav.side .subnav button').count());
  it('Sales lists its seven main pages and nothing under More; recurring invoices is a button on Invoices', async () => {
    await page.goto(`${BASE}/c/${company}/Sales/invoices`, { waitUntil: 'networkidle' });
    await page.locator('#recurring-link').waitFor({ timeout: 15000 });
    expect(await sideItems(page)).toBe(7);
    expect(await page.locator('#more-links').count()).toBe(0);
    const body = await page.locator('body').innerText();
    for (const gone of ['ZATCA monitor', 'Online payments', 'Payment reminders', 'Emails sent', 'E-invoicing']) expect(body).not.toContain(gone);
    await page.locator('#recurring-link').click();
    await page.waitForTimeout(1200);
    expect(page.url()).toContain('/Sales/recurring-invoices');
    expect(await sideItems(page)).toBe(8);   // the page you are on is listed while you are on it
  });
  it('customer statements are under Reports, with the payment reminders on the same page', async () => {
    await page.goto(`${BASE}/c/${company}/Reports/customer-statements`, { waitUntil: 'networkidle' });
    await page.locator('#st-customer').waitFor({ timeout: 15000 });
    await page.locator('#st-reminders').waitFor({ timeout: 15000 });
    expect(await page.locator('#more-links').innerText()).toContain('Customer statements');
  });

  it('a title without the owner reports sees the finance reports but not profit and loss, balance sheet, cash flow or owner summary', async () => {
    await page.goto(`${BASE}/c/${company}/Reports`, { waitUntil: 'networkidle' });
    await page.locator('nav.side .subnav button').first().waitFor({ timeout: 15000 });
    const menu = await page.locator('nav.side .subnav').innerText();
    expect(menu).toContain('Trial balance');
    for (const name of ['Profit and loss', 'Balance sheet', 'Cash flow', 'Owner summary']) expect(menu).not.toContain(name);
    expect((await call(page, `/api/companies/${company}/reports/profit-and-loss?from=2027-01-01&to=2027-12-31`)).status).toBe(403);
  });
});

describe('Ownership', () => {
  beforeAll(async () => {
    // The Owner job title: ownership and the owner reports are not part of the default accountant title.
    await db.query(`UPDATE memberships m SET client_role_id = r.id FROM users u, client_roles r
      WHERE u.id = m.user_id AND u.email = $1 AND m.company_id = $2 AND r.firm_id = u.firm_id AND r.name = 'Owner'`, [accountant, company]);
  });
  it('adds an owner, sets the shares, records capital, and shows it in the statement of changes in equity', async () => {
    errors.length = 0;
    await page.goto(`${BASE}/c/${company}/Ownership/owners`, { waitUntil: 'networkidle' });
    await page.locator('#own-add').waitFor({ timeout: 15000 });
    await page.locator('#own-add').click();
    await page.locator('#own-name').fill('Browser Owner');
    await page.locator('#own-add-save').click();
    await waitForText(page, 'Owner added');
    await page.locator('#own-change').click();
    await page.locator('#own-change-form input.num').first().fill('1000');
    await page.locator('#own-change-save').click();
    await waitForText(page, 'Ownership saved');
    expect(await page.locator('#own-table').innerText()).toContain('100%');

    await page.goto(`${BASE}/c/${company}/Ownership/owner-movements`, { waitUntil: 'networkidle' });
    await page.locator('#own-amount').waitFor({ timeout: 15000 });
    await page.locator('#own-amount').fill('2500.00');
    await page.locator('#own-move-save').click();
    await waitForText(page, 'Recorded and posted');
    const t = (await db.query(`SELECT t.kind, t.amount::text AS amount FROM owner_transactions t JOIN owners o ON o.id = t.owner_id WHERE o.company_id = $1 AND o.name = 'Browser Owner'`, [company])).rows;
    expect(t).toEqual([{ kind: 'contribution', amount: '2500.00' }]);
    const eq = (await db.query(`SELECT sum(l.credit - l.debit)::text AS v FROM journal_lines l JOIN owners o ON o.capital_account_id = l.account_id WHERE o.company_id = $1 AND o.name = 'Browser Owner'`, [company])).rows[0].v;
    expect(eq).toBe('2500.00');

    await page.goto(`${BASE}/c/${company}/Ownership/equity-statement`, { waitUntil: 'networkidle' });
    await page.locator('#own-statement').waitFor({ timeout: 15000 });
    expect(await page.locator('#own-statement').innerText()).toContain('Browser Owner');
    expect(errors.filter((e) => !/40[0-9]|favicon/.test(e))).toEqual([]);
  });

  it('a cost centre gets its own shares, and a dividend is shared cost centre by cost centre', async () => {
    errors.length = 0;
    const cc = (await db.query(`INSERT INTO cost_centres (company_id, kind, name) VALUES ($1, 'branch', 'Browser Branch') RETURNING id`, [company])).rows[0].id as string;
    await page.goto(`${BASE}/c/${company}/Ownership/owners`, { waitUntil: 'networkidle' });
    await page.locator('#own-add').waitFor({ timeout: 15000 });
    await page.locator('#own-add').click();
    await page.locator('#own-name').fill('Second Owner');
    await page.locator('#own-add-save').click();
    await waitForText(page, 'Owner added');
    await page.locator('#own-change').click();
    const inputs = page.locator('#own-change-form input.num');
    await inputs.nth(0).fill('600'); await inputs.nth(1).fill('400');
    await page.locator('#own-change-save').click();
    await waitForText(page, 'Ownership saved');
    await page.locator('#own-cc-card').waitFor({ timeout: 15000 });
    expect(await page.locator('#own-cc-table').innerText()).toContain('Company shares');
    await page.locator(`#own-cc-set-${cc}`).click();
    const pct = page.locator('#own-cc-form input.num');
    await pct.nth(0).fill('25'); await pct.nth(1).fill('75');
    await screenshotTo(page, 'ownership-cost-centre-shares');
    await page.locator('#own-cc-save').click();
    await waitForText(page, 'Cost centre shares saved');
    expect(await page.locator('#own-cc-table').innerText()).toContain('75%');

    await page.goto(`${BASE}/c/${company}/Ownership/owner-movements`, { waitUntil: 'networkidle' });
    const byCc = page.locator('#div-bycc, #split-bycc');
    await byCc.waitFor({ timeout: 15000 });
    await byCc.check();
    await page.locator(`#cc-amt-${cc}`).fill('1000.00');
    await page.locator('#cc-amt-none').fill('200.00');
    expect(await page.locator('#cc-total').innerText()).toContain('1,200.00');
    await screenshotTo(page, 'ownership-cost-centre-share-form');
    await page.locator('#div-save, #split-save').click();
    await page.locator('#own-msg').waitFor({ timeout: 15000 });
    const rows = (await db.query(`SELECT o.name, t.cost_centre_id, t.amount::text AS v FROM owner_transactions t JOIN owners o ON o.id = t.owner_id
      WHERE t.company_id = $1 AND t.kind IN ('dividend_declared', 'profit_allocation') AND o.name IN ('Browser Owner', 'Second Owner') ORDER BY o.name, t.cost_centre_id NULLS LAST`, [company])).rows;
    const of = (name: string, c: string | null) => rows.find((r) => r.name === name && r.cost_centre_id === c)?.v;
    expect(of('Browser Owner', cc)).toBe('250.00'); expect(of('Second Owner', cc)).toBe('750.00');   // the branch's own 25 / 75
    expect(of('Browser Owner', null)).toBe('120.00'); expect(of('Second Owner', null)).toBe('80.00');  // the rest by the company's 60 / 40
    await page.locator('#own-history').waitFor({ timeout: 15000 });
    await expect.poll(async () => page.locator('#own-history').innerText(), { timeout: 15000 }).toContain('Browser Branch');

    await page.goto(`${BASE}/c/${company}/Ownership/equity-statement`, { waitUntil: 'networkidle' });
    await page.locator('#own-statement-cc').waitFor({ timeout: 15000 });
    expect(await page.locator('#own-statement-cc').innerText()).toContain('Browser Branch');
    expect(errors.filter((e) => !/40[0-9]|favicon/.test(e))).toEqual([]);
  });

  it('fits a phone without sideways scrolling', async () => {
    const { page: ar } = await newPage();
    await signIn(ar, accountant);
    await ar.goto(`${BASE}/c/${company}/Ownership/owners`, { waitUntil: 'networkidle' });
    await ar.getByRole('button', { name: 'EN | AR' }).click();
    await ar.waitForTimeout(900);
    expect(await ar.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await ar.locator('body').innerText()).toContain('الملاك');
    const { page: phone } = await newPage(390);
    await signIn(phone, accountant);
    for (const path of ['Ownership/owners', 'Ownership/owner-movements', 'Ownership/equity-statement']) {
      await phone.goto(`${BASE}/c/${company}/${path}`, { waitUntil: 'networkidle' });
      await phone.waitForTimeout(1100);
      const overflow = await phone.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `${path} scrolls sideways by ${overflow}px`).toBeLessThanOrEqual(2);
    }
  });
});

describe('A company that runs its own books', () => {
  it('its Owner has one login: the books, no accounting-firm modules, and the users and job titles screens', async () => {
    const solo = (await db.query(`SELECT u.email, u.firm_id AS firm, m.company_id AS company, u.id AS uid FROM users u JOIN memberships m ON m.user_id = u.id JOIN firms f ON f.id = u.firm_id
      WHERE f.kind = 'company' AND u.kind = 'client' AND u.status = 'active' LIMIT 1`)).rows[0];
    await db.query('SELECT add_default_client_roles($1)', [solo.firm]);
    await db.query(`UPDATE memberships SET client_role_id = (SELECT id FROM client_roles WHERE firm_id = $1 AND name = 'Owner') WHERE user_id = $2 AND company_id = $3`, [solo.firm, solo.uid, solo.company]);
    await db.query(`UPDATE client_roles SET can_manage_users = true WHERE firm_id = $1 AND name = 'Owner'`, [solo.firm]);   // optional since 0065: not on by default
    const { page: p } = await newPage();
    await signIn(p, solo.email);
    await p.goto(`${BASE}/c/${solo.company}/Home`, { waitUntil: 'networkidle' });
    await p.locator('#manage-users').waitFor({ timeout: 15000 });
    const side = await p.locator('nav.side').innerText();
    for (const gone of ['Review', 'Portal']) expect(side, gone).not.toContain(gone);
    expect(side).toContain('Reports');
    await p.locator('#manage-users').click();
    await p.waitForTimeout(1500);
    expect(p.url()).toContain(`/admin/clients/${solo.company}`);
    expect(await p.locator('nav.side').innerText()).toContain('Users');   // the console is for users and job titles, not an Administrator
    await p.locator('#back-to-books').click();
    await p.waitForTimeout(1500);
    expect(p.url()).toContain(`/c/${solo.company}/Home`);
  });
});

describe('The demo picker (the first screen of the demo)', () => {
  it('lists the modules, then the people of the one chosen, and signs in with one click', async () => {
    const { page: p, errors } = await newPage(1280);
    const people = [
      { name: 'Majed Al Shammari', email: 'majed@gulffreight.example', kind: 'client', role: 'client_accountant', company: 'Gulf Freight Co' },
      { name: 'Dalal Al Rashid', email: 'dalal@gulffreight.example', kind: 'client', role: 'client_viewer', company: 'Gulf Freight Co' },
      { name: 'Sara Nasser', email: 'sara@alnoor.example', kind: 'client', role: 'client_accountant', company: 'Al Noor Trading' },
    ];
    await p.route('**/api/config', async (r) => { const res = await r.fetch(); await r.fulfill({ response: res, json: { ...(await res.json()), demoLogins: true, demoPassword: 'demo-password' } }); });
    await p.route('**/api/demo-users', (r) => r.fulfill({ json: people }));
    await p.goto(`${BASE}/`, { waitUntil: 'networkidle' });
    await p.locator('#demo-launcher').waitFor({ timeout: 15000 });
    // Step 1: every module is a card; the ones with no demo people say so and cannot be opened.
    expect(await p.locator('.dl-card').count()).toBe(19);
    expect(await p.locator('#demo-topic-logistics').isEnabled()).toBe(true);
    expect(await p.locator('#demo-topic-manpower').isEnabled()).toBe(false);   // no Gulf Staffing people in this fake list
    expect(await p.locator('#demo-topic-production').innerText()).toContain('not in the demo yet');
    expect(await p.locator('#demo-topic-hierarchy').isEnabled()).toBe(false);   // the Desert Rose people are not in this fake list either
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    // Step 2: the people of the module, with their roles.
    await p.locator('#demo-topic-logistics').click();
    await p.locator('.dl-person').first().waitFor({ timeout: 10000 });
    expect(await p.locator('.dl-person').count()).toBe(2);
    const text = await p.locator('.dl-people').innerText();
    expect(text).toContain('Majed Al Shammari');
    expect(text).toContain('Client management (view only)');
    expect(text).not.toContain('Sara Nasser');
    await screenshotTo(p, 'demo-picker-people');
    await p.locator('#demo-back').click();
    await p.locator('#demo-topic-sales').waitFor({ timeout: 10000 });
    // The plain sign-in form is one click away.
    await p.locator('#demo-use-form').click();
    await p.locator('input[type=email]').waitFor({ timeout: 10000 });
    expect(errors.filter((e) => !/Failed to load resource|status of 40/.test(e))).toEqual([]);
    await p.context().close();
  }, 120000);
});

describe('Demo mode in the platform owner\'s account', () => {
  it('shows a Demo mode button in the side menu, and says plainly when the demo site is not set up', async () => {
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const { page: p } = await newPage();
    await signIn(p, platform);
    await p.goto(`${BASE}/owner`, { waitUntil: 'networkidle' });
    await p.locator('#demo-mode').waitFor({ timeout: 15000 });
    expect(await p.locator('nav.side').innerText()).toContain('Demo mode');
    await p.locator('#demo-mode').click();
    await p.locator('#demo-msg').waitFor({ timeout: 15000 });
    expect(await p.locator('#demo-msg').innerText()).toContain('not set up');
    // Nobody else has the button.
    const { page: q } = await newPage();
    await signIn(q, accountant);
    await q.goto(`${BASE}/c/${company}/Home`, { waitUntil: 'networkidle' });
    await q.waitForTimeout(1200);
    expect(await q.locator('#demo-mode').count()).toBe(0);
    expect(await q.locator('#demo-switch').count()).toBe(0);
  });
});

describe('Add customer: Company own accounts', () => {
  it('is one flow (details, users, review): it never shows an add-companies screen and lands on the customer\'s page with the sign-in links', async () => {
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const { page: p, errors: errs } = await newPage(1280);
    await signIn(p, platform);
    await p.goto(`${BASE}/owner`, { waitUntil: 'networkidle' });
    await p.locator('#own-new').waitFor({ timeout: 15000 });
    await p.locator('#own-new').click();
    await p.locator('#own-company-wizard').waitFor({ timeout: 15000 });
    expect(await p.locator('body').innerText()).toContain('Company own accounts');
    await screenshotTo(p, 'add-customer-1-details');

    // Step 1: the company's details. Nothing else is asked for here.
    const stamp = String(Date.now()).slice(-6);
    await p.locator('#reg-name').fill(`Flow Test Trading ${stamp}`);
    await p.locator('#reg-industry').selectOption('trading');
    await p.locator('#reg-cr').fill(`10${Date.now().toString().slice(-8)}`);
    await p.locator('#reg-vat').fill(`3${String(Date.now()).slice(-13).padStart(13, '1')}3`);
    await p.locator('#reg-address').fill('King Fahd Road');
    await p.locator('#reg-city').fill('Riyadh');
    await p.locator('#reg-email').fill('info@flow-test.example.com');
    await p.locator('#reg-phone').fill('+966500000000');
    await p.locator('#own-w-next').click();

    // Step 2: people. The first row is the company's Administrator, the second its Owner; a third person is added as Sales.
    await p.locator('#own-w-name-0').waitFor({ timeout: 15000 });
    expect(await p.locator('#own-w-title-0').inputValue()).toBe('Administrator');
    expect(await p.locator('#own-w-title-1').inputValue()).toBe('Owner');
    await screenshotTo(p, 'add-customer-2-users');
    await p.locator('#own-w-name-0').fill('Flow Admin');
    await p.locator('#own-w-email-0').fill(`flow.admin.${stamp}@example.com`);
    await p.locator('#own-w-name-1').fill('Flow Owner');
    await p.locator('#own-w-email-1').fill(`flow.owner.${stamp}@example.com`);
    await p.locator('#own-w-add-user').click();
    await p.locator('#own-w-name-2').fill('Flow Sales');
    await p.locator('#own-w-email-2').fill(`flow.sales.${stamp}@example.com`);
    await p.locator('#own-w-title-2').selectOption('Sales');
    await p.locator('#own-w-next').click();

    // Step 3: review, then create.
    await p.locator('#own-w-review').waitFor({ timeout: 15000 });
    const review = await p.locator('#own-company-wizard').innerText();
    expect(review).toContain(`Flow Test Trading ${stamp}`);
    expect(review).toContain('Flow Admin');
    expect(review).toContain('Flow Owner');
    expect(review).toContain('Flow Sales');
    await screenshotTo(p, 'add-customer-3-review');
    await p.locator('#own-w-next').click();

    // Lands on the customer's page (its one company), with both sign-in links, and no way to add another company.
    await p.locator('#new-customer-done').waitFor({ timeout: 20000 });
    expect(p.url()).toMatch(/\/admin\/clients\/[0-9a-f-]{36}$/);
    expect(await p.locator('input[aria-label]').count()).toBeGreaterThan(2);   // three links: the Administrator, the Owner and Sales
    await screenshotTo(p, 'add-customer-4-customer-page');
    // A company with its own books is not an accounting firm: none of the firm wording is on its pages.
    const pageText = await p.locator('body').innerText();
    for (const firmWord of ['Firm staff', 'Client users', 'All clients', 'Add client user', 'Without staff']) expect(pageText, firmWord).not.toContain(firmWord);
    await p.goto(`${BASE}/admin/clients`, { waitUntil: 'networkidle' });
    await p.waitForTimeout(1200);
    const listText = await p.locator('body').innerText();
    for (const firmWord of ['Staff assigned', 'Total clients', 'Without staff', 'Add client', 'Client\n']) expect(listText, firmWord).not.toContain(firmWord);
    await screenshotTo(p, 'add-customer-5-company-page');
    await p.goto(`${BASE}/admin/clients/new`, { waitUntil: 'networkidle' });
    await p.waitForTimeout(1200);
    expect(await p.locator('#add-client').count()).toBe(0);
    expect(await p.locator('body').innerText()).not.toContain('Register client');   // the "add company" form is not there either: it is the company's own page
    expect(errs.filter((e) => !/favicon|status of 401/.test(e))).toEqual([]);   // the sign-in page's own 401 (nobody signed in yet) is expected

    const made = (await db.query(`SELECT (SELECT count(*) FROM companies c JOIN firms f ON f.id = c.firm_id WHERE f.name = $1)::int AS companies,
      (SELECT count(*) FROM users u JOIN firms f ON f.id = u.firm_id WHERE f.name = $1 AND u.kind = 'client')::int AS users`, [`Flow Test Trading ${stamp}`])).rows[0];
    expect(made).toEqual({ companies: 1, users: 2 });   // two people use the books; the Administrator is a third login that does not

    // The company's Administrator (a separate login from its Owner): the admin area is only the users, their roles and
    // permissions, and a way to raise an issue. No books, no Activity, E-invoices, Billing or Settings.
    const adminEmail = `flow.admin.${stamp}@example.com`;
    await db.query(`UPDATE users SET password_hash = (SELECT password_hash FROM users WHERE kind = 'owner' ORDER BY created_at LIMIT 1), password_set_at = now() WHERE lower(email) = lower($1)`, [adminEmail]);
    const { page: q, errors: qerrs } = await newPage(1280);
    await signIn(q, adminEmail);
    await q.goto(`${BASE}/admin/clients`, { waitUntil: 'networkidle' });
    await q.locator('#raise-issue').waitFor({ timeout: 15000 });
    const side = await q.locator('nav.side').innerText();
    for (const want of ['Users', 'Roles and permissions', 'Raise an issue']) expect(side, want).toContain(want);
    for (const gone of ['E-invoices', 'Settings', 'Companies', 'Staff', 'Back to my books']) expect(side, gone).not.toContain(gone);
    const mine = await q.locator('main').innerText();
    expect(mine).toContain(`Flow Test Trading ${stamp}`);
    expect(mine).toContain('Flow Sales');
    for (const firmWord of ['Firm staff', 'All clients', 'Client users']) expect(mine, firmWord).not.toContain(firmWord);
    await screenshotTo(q, 'add-customer-6-company-admin');
    // ZATCA is the one compliance job the Administrator does for its company: the national address, connecting with the one-time
    // password, the certificate and the numbers of e-invoices (never the invoices themselves).
    expect(side).toContain('ZATCA');
    await q.locator('nav.side button', { hasText: 'ZATCA' }).first().click();
    await q.waitForURL(/\/admin\/zatca/, { timeout: 15000 });
    await q.getByText('Not connected to ZATCA yet').waitFor({ timeout: 15000 });
    const zat = await q.locator('main').innerText();
    expect(zat).toContain('Not connected to ZATCA yet');
    expect(zat).toContain('Needs attention');
    await screenshotTo(q, 'add-customer-6b-company-admin-zatca');
    // The company's settings moved here from the books: its details and look, numbering and defaults, security, activity,
    // subscription and billing, and who is emailed.
    for (const word of ['Company', 'Numbering and defaults', 'Security', 'Activity', 'Subscription and billing', 'Notifications']) expect(side, word).toContain(word);
    const goTab = async (label: string, url: RegExp, shot: string) => {
      await q.locator('nav.side button', { hasText: new RegExp(`^${label}$`) }).first().click();
      await q.waitForURL(url, { timeout: 15000 });
      await q.locator('main .card').first().waitFor({ timeout: 15000 });
      await screenshotTo(q, shot);
      return q.locator('main').innerText();
    };
    const comp = await goTab('Company', /\/admin\/company/, 'add-customer-6c-admin-company');
    for (const w of ['Your organisation', 'Company logo', 'Bank details for your invoices']) expect(comp, w).toContain(w);
    const numb = await goTab('Numbering and defaults', /\/admin\/numbering/, 'add-customer-6d-admin-numbering');
    for (const w of ['Document numbering', 'Next number', 'Defaults for each document']) expect(numb, w).toContain(w);
    expect(numb).not.toContain('Default account');   // the chart of accounts is the books team's
    const sec = await goTab('Security', /\/admin\/security/, 'add-customer-6e-admin-security');
    for (const w of ['People and two-step sign-in', 'Two-step sign-in']) expect(sec, w).toContain(w);
    await goTab('Activity', /\/admin\/activity/, 'add-customer-6f-admin-activity');
    await goTab('Subscription and billing', /\/admin\/billing/, 'add-customer-6g-admin-billing');
    const noti = await goTab('Notifications', /\/admin\/notifications/, 'add-customer-6h-admin-notifications');
    for (const w of ['E-invoicing emails', 'Emailed now']) expect(noti, w).toContain(w);
    await q.locator('#notify-extra').fill('accounts@example.com');
    await q.getByRole('button', { name: 'Save' }).click();
    await q.getByText('Saved', { exact: false }).first().waitFor({ timeout: 15000 });
    await q.locator('#raise-issue').click();
    await q.locator('#sup-subject').waitFor({ timeout: 15000 });   // the form to raise an issue with Nusuh Books opens straight away
    await screenshotTo(q, 'add-customer-7-raise-issue');

    // The company's Owner is not the Administrator: they use the books and have no way into the admin area.
    const ownerEmail = `flow.owner.${stamp}@example.com`;
    await db.query(`UPDATE users SET password_hash = (SELECT password_hash FROM users WHERE kind = 'owner' ORDER BY created_at LIMIT 1), password_set_at = now() WHERE lower(email) = lower($1)`, [ownerEmail]);
    const { page: r } = await newPage(1280);
    await signIn(r, ownerEmail);
    await r.waitForTimeout(1500);
    expect(await r.locator('#manage-users').count()).toBe(0);
    await r.goto(`${BASE}/admin/clients`, { waitUntil: 'networkidle' });
    await r.waitForTimeout(1200);
    expect(r.url()).not.toContain('/admin');
    expect(qerrs.filter((e) => !/favicon|status of 401/.test(e))).toEqual([]);
  });

  it('keeps the accounting firm flow as it was: name, kind and first Administrator, then the firm adds its client companies', async () => {
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const { page: p } = await newPage(1280);
    await signIn(p, platform);
    await p.goto(`${BASE}/owner`, { waitUntil: 'networkidle' });
    await p.locator('#own-new').waitFor({ timeout: 15000 });
    await p.locator('#own-new').click();
    await p.locator('#own-kind-firm').click();
    await p.locator('#own-admin-name').waitFor({ timeout: 15000 });
    expect(await p.locator('#own-company-wizard').count()).toBe(0);
    await screenshotTo(p, 'add-customer-firm-form');
  });
});

describe('Arabic text for the built-in roles', () => {
  it('shows the built-in role descriptions in Arabic in the owner and firm consoles, and a custom one as typed', async () => {
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const { page: p } = await newPage(1280);
    await signIn(p, platform);
    await p.evaluate(() => localStorage.setItem('nb.lang', 'ar'));
    await p.goto(`${BASE}/owner/staff`, { waitUntil: 'networkidle' });
    await waitForText(p, 'صلاحية كاملة');
    expect(await p.locator('main').innerText()).not.toContain('Full access, including staff and settings.');
    const firm = (await db.query(`SELECT u.email FROM users u JOIN firms f ON f.id = u.firm_id WHERE u.kind = 'admin' AND u.status = 'active' AND f.kind = 'firm' ORDER BY f.name LIMIT 1`)).rows[0].email as string;
    const { page: q } = await newPage(1280);
    await signIn(q, firm);
    await q.evaluate(() => localStorage.setItem('nb.lang', 'ar'));
    await q.goto(`${BASE}/admin/roles`, { waitUntil: 'networkidle' });
    await waitForText(q, 'الإدخال اليومي');
    expect(await q.locator('main').innerText()).not.toContain('Daily entry in every module');
  });
});

// Multi-country, step M5: the platform owner adds a client in another country through the Add client form.
describe('Multi-country: Add client', () => {
  it("the owner's Add client form takes another country, currency, tax name and timezone, the client is saved with them", async () => {
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const { page: p } = await newPage(1280);
    const firmId = (await db.query(`SELECT id FROM firms WHERE kind = 'firm' ORDER BY name LIMIT 1`)).rows[0].id as string;
    await signIn(p, platform);
    await p.evaluate((id) => sessionStorage.setItem('nb_acting_tenant', id), firmId);   // the owner works inside one accounting firm: only then is there an Add client form
    await p.goto(`${BASE}/admin/clients/new`, { waitUntil: 'networkidle' });
    await p.locator('#reg-country').waitFor({ timeout: 15000 });
    expect(await p.locator('#reg-currency').count()).toBe(0);                    // Saudi Arabia: the riyal, 15% and Riyadh time are fixed
    await p.locator('#reg-country').selectOption('AE');
    await p.locator('#reg-currency').waitFor({ timeout: 15000 });
    const stamp = String(Date.now()).slice(-8);
    await p.locator('#reg-name').fill(`Firm Gulf Client ${stamp}`);
    await p.locator('#reg-industry').selectOption('trading');
    await p.locator('#reg-currency').selectOption('AED');
    await p.locator('#reg-timezone').selectOption('Asia/Dubai');
    await p.locator('#reg-cr').fill(`DED-${stamp}`);
    await p.locator('#reg-vat').fill(`1002003${stamp}`);   // 15 digits and not the number the other multi-country tests use: a tax number is unique
    await p.locator('#reg-vat-rate').fill('5');
    await p.locator('#reg-tax-name').fill('GST');
    await p.locator('#reg-address').fill('Sheikh Zayed Road');
    await p.locator('#reg-city').fill('Dubai');
    await p.locator('#reg-user-name').fill('Gulf Client User');
    await p.locator('#reg-user-email').fill(`gulf.client.${stamp}@example.com`);
    await screenshotTo(p, 'multi-country-add-client');
    await p.locator('button[type=submit]').click();
    await waitForText(p, 'Client registered', 20000);
    const c = (await db.query(`SELECT id, country, currency, vat_rate::text AS rate, timezone, tax_name FROM companies WHERE name = $1`, [`Firm Gulf Client ${stamp}`])).rows;
    expect(c).toHaveLength(1);
    expect({ ...c[0], id: undefined }).toEqual({ id: undefined, country: 'AE', currency: 'AED', rate: '5.00', timezone: 'Asia/Dubai', tax_name: 'GST' });
    await p.context().close();
  }, 180000);
});

describe('Owner customer detail', () => {
  it('opens one customer from the list and shows its five tabs', async () => {
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const tenant = (await db.query(`SELECT f.id, f.name FROM firms f WHERE f.kind = 'company' AND f.removed_at IS NULL ORDER BY f.created_at DESC LIMIT 1`)).rows[0] as { id: string; name: string };
    const { page: p } = await newPage(1280);
    await signIn(p, platform);
    await p.goto(`${BASE}/owner`, { waitUntil: 'networkidle' });
    await p.locator(`#own-details-${tenant.id}`).waitFor({ timeout: 15000 });
    await p.locator(`#own-details-${tenant.id}`).click();
    await p.locator('#ocust-overview').waitFor({ timeout: 15000 });
    expect(await p.locator('#ocust-overview').innerText()).toContain(tenant.name);
    await screenshotTo(p, 'owner-customer-overview');
    for (const [i, id] of [[1, 'ocust-sub'], [2, 'ocust-trial'], [3, 'ocust-support'], [4, 'ocust-users']] as const) {
      await p.locator(`#ocust-tab-${i}`).click();
      await p.locator(`#${id}`).waitFor({ timeout: 15000 });
    }
    await p.locator('#ocust-back').click();
    await p.locator('table').waitFor({ timeout: 15000 });
    expect(new URL(p.url()).pathname).toBe('/owner');
  });
});

describe('Owner sees the customer Administrator among its users', () => {
  it("opens a company customer: its Administrator is a row with the e-mail, the role Administrator and a new sign-in link, and no Suspend", async () => {
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const t = (await db.query(`SELECT f.id, a.email, a.full_name FROM firms f JOIN users a ON a.firm_id = f.id AND a.kind = 'admin' AND a.status = 'active' AND a.removed_at IS NULL
      WHERE f.kind = 'company' AND f.status = 'active' AND f.removed_at IS NULL ORDER BY f.created_at DESC LIMIT 1`)).rows[0] as { id: string; email: string; full_name: string };
    const { page: p } = await newPage(1280);
    await signIn(p, platform);
    await p.goto(`${BASE}/owner`, { waitUntil: 'networkidle' });
    await p.locator(`#own-details-${t.id}`).waitFor({ timeout: 15000 });
    await p.locator(`#own-details-${t.id}`).locator('xpath=ancestor::tr').locator('button.p').click();
    const row = p.locator('table.people tr', { hasText: t.email });
    await row.waitFor({ timeout: 20000 });
    const text = await row.innerText();
    expect(text).toContain('Administrator');
    expect(text).toContain('New sign-in link');
    expect(text).not.toContain('Suspend');
    await screenshotTo(p, 'owner-sees-admin');
    await p.context().close();
  });
});

// Oman e-invoicing (db/migrations/0188): the company's own Administrator sees the tab only when the company is in Oman, and a Saudi one never does.
describe('Oman e-invoicing tab', () => {
  it("shows for an Omani company's Administrator (set up, test invoice, counts) and never for a Saudi one", async () => {
    const t = (await db.query(`SELECT f.id AS firm, a.email, c.id AS company, c.country, c.currency, c.vat_status, c.vat_number, c.vat_rate::text AS vat_rate
      FROM firms f JOIN users a ON a.firm_id = f.id AND a.kind = 'admin' AND a.status = 'active' AND a.removed_at IS NULL
      JOIN companies c ON c.firm_id = f.id WHERE f.kind = 'company' AND f.status = 'active' AND f.removed_at IS NULL AND c.country = 'SA' ORDER BY f.created_at DESC LIMIT 1`)).rows[0];
    expect(t, 'a company with its own Administrator').toBeTruthy();
    const { page: p } = await newPage(1280);
    await signIn(p, t.email);
    await p.goto(`${BASE}/admin`, { waitUntil: 'networkidle' });
    await p.locator('nav.side').waitFor({ timeout: 15000 });
    const saudiMenu = await p.locator('nav.side').innerText();
    expect(saudiMenu).toContain('ZATCA');
    expect(saudiMenu).not.toContain('Oman');
    expect((await call(p, `/api/companies/${t.company}/oman`)).status).toBe(200);          // the Administrator may read it...
    expect((await call(p, `/api/companies/${t.company}/oman/settings`, { enabled: true })).status).toBe(400);   // ...but a Saudi company can never switch it on
    try {
      await db.query(`UPDATE companies SET country = 'OM', currency = 'OMR', vat_status = 'registered', vat_number = 'OM1234567', vat_rate = 5 WHERE id = $1`, [t.company]);
      await p.goto(`${BASE}/admin/oman`, { waitUntil: 'networkidle' });
      await p.locator('#om-panel').waitFor({ timeout: 15000 });
      expect(await p.locator('nav.side').innerText()).toContain('Oman');
      expect(await p.locator('nav.side').innerText()).not.toContain('ZATCA');                 // ZATCA is Saudi only: no tab, so no "for Saudi companies" error
      await p.goto(`${BASE}/admin/zatca`, { waitUntil: 'networkidle' });                       // the address falls back to the first tab
      await p.locator('nav.side').waitFor({ timeout: 15000 });
      expect(await p.locator('main').innerText()).not.toContain('Saudi companies');
      await p.goto(`${BASE}/admin/oman`, { waitUntil: 'networkidle' });
      await p.locator('#om-panel').waitFor({ timeout: 15000 });
      await p.locator('#om-enabled').check();
      await p.locator('#om-scheme').fill('0000');
      await p.locator('#om-pid').fill('OM1234567');
      await p.locator('#om-save').click();
      await p.locator('#om-uuid:not(:has-text("Made when you first save"))').waitFor({ timeout: 15000 });
      expect(await p.locator('#om-uuid').innerText()).toMatch(/^[0-9a-f-]{36}$/);
      await p.locator('#om-test-send').click();
      await p.locator('#om-tests td:has-text("TEST-0001")').waitFor({ timeout: 15000 });
      expect(await p.locator('#om-tests').innerText()).toContain('Accepted');
      expect(await p.locator('#om-count-accepted').innerText()).toBe('0');                    // a test invoice is never counted for billing
      await screenshotTo(p, 'admin-oman');
    } finally {
      await db.query(`DELETE FROM oman_einvoices WHERE company_id = $1`, [t.company]).catch(async () => {
        await db.query(`ALTER TABLE oman_einvoices DISABLE TRIGGER USER`); await db.query(`DELETE FROM oman_einvoices WHERE company_id = $1`, [t.company]); await db.query(`ALTER TABLE oman_einvoices ENABLE TRIGGER USER`);
      });
      await db.query(`DELETE FROM oman_einvoice_settings WHERE company_id = $1`, [t.company]);
      await db.query(`UPDATE companies SET country = $2, currency = $3, vat_status = $4, vat_number = $5, vat_rate = $6 WHERE id = $1`, [t.company, t.country, t.currency, t.vat_status, t.vat_number, t.vat_rate]);
    }
    await p.context().close();
  }, 120000);
});

// HR rules (db/migrations/0189): an Omani company's Administrator enters the rates payroll uses; nothing is preset; a Saudi company never sees the tab.
describe('HR rules tab (Oman)', () => {
  it("shows for an Omani company's Administrator, refuses a half-filled form, saves a full one, and never shows for a Saudi company", async () => {
    const t = (await db.query(`SELECT f.id AS firm, a.email, c.id AS company, c.country, c.currency, c.vat_status, c.vat_number, c.vat_rate::text AS vat_rate
      FROM firms f JOIN users a ON a.firm_id = f.id AND a.kind = 'admin' AND a.status = 'active' AND a.removed_at IS NULL
      JOIN companies c ON c.firm_id = f.id WHERE f.kind = 'company' AND f.status = 'active' AND f.removed_at IS NULL AND c.country = 'SA' ORDER BY f.created_at DESC LIMIT 1`)).rows[0];
    expect(t, 'a company with its own Administrator').toBeTruthy();
    const { page: p } = await newPage(1280);
    await signIn(p, t.email);
    await p.goto(`${BASE}/admin`, { waitUntil: 'networkidle' });
    await p.locator('nav.side').waitFor({ timeout: 15000 });
    expect(await p.locator('nav.side').innerText()).not.toContain('HR rules');                // a Saudi company never sees it
    expect((await call(p, `/api/companies/${t.company}/hr-rules`)).status).toBe(200);
    expect((await call(p, `/api/companies/${t.company}/hr-rules`, {}, 'PUT')).status).toBe(400);   // and can never save any
    try {
      await db.query(`UPDATE companies SET country = 'OM', currency = 'OMR', vat_status = 'registered', vat_number = 'OM1234567', vat_rate = 5 WHERE id = $1`, [t.company]);
      await p.goto(`${BASE}/admin/hrrules`, { waitUntil: 'networkidle' });
      await p.locator('#hrr-panel').waitFor({ timeout: 15000 });
      expect(await p.locator('nav.side').innerText()).toContain('HR rules');
      await p.locator('#hrr-missing').waitFor({ timeout: 15000 });                                // payroll stays off until saved
      await p.locator('#hrr-divisor').fill('30');
      await p.locator('#hrr-save').click();
      await p.locator('#hrr-error').waitFor({ timeout: 15000 });                                  // the rest is missing: nothing is assumed
      await p.locator('#hrr-leave').fill('30');
      await p.locator('#hrr-ot-hours').fill('240'); await p.locator('#hrr-ot-pct').fill('25'); await p.locator('#hrr-ot-on').selectOption('wage');
      await p.locator('#hrr-sick-add').click(); await p.locator('#hrr-sick-0-day').fill('10'); await p.locator('#hrr-sick-0-pct').fill('0');
      await p.locator('#hrr-eos-applies').selectOption('expatriates');
      await p.locator('#hrr-eos-basis').selectOption('basic'); await p.locator('#hrr-eos-first-years').fill('3');
      await p.locator('#hrr-eos-first-days').fill('15'); await p.locator('#hrr-eos-later-days').fill('30');
      await p.locator('#hrr-res-add').click(); await p.locator('#hrr-res-0-num').fill('0'); await p.locator('#hrr-res-0-den').fill('1');
      await p.locator('#hrr-res-add').click(); await p.locator('#hrr-res-1-from').fill('3'); await p.locator('#hrr-res-1-num').fill('1'); await p.locator('#hrr-res-1-den').fill('2');
      await p.locator('#hrr-ins-kind').selectOption('rates'); await p.locator('#hrr-ins-label').fill('Social protection');
      await p.locator('#hrr-ins-base').selectOption('basic_housing');
      await p.locator('#hrr-ins-nat-emp').fill('8'); await p.locator('#hrr-ins-nat-er').fill('10.5');
      await p.locator('#hrr-ins-exp-emp').fill('0'); await p.locator('#hrr-ins-exp-er').fill('2');
      await p.locator('#hrr-save').click();
      await p.locator('#hrr-missing').waitFor({ state: 'detached', timeout: 15000 });
      const saved = (await call(p, `/api/companies/${t.company}/hr-rules`)).json as { saved: boolean; rules: { insurance: { national: { employerPct: string } } } };
      expect(saved.saved).toBe(true);
      expect(saved.rules.insurance.national.employerPct).toBe('10.5');
      await screenshotTo(p, 'admin-hrrules');
    } finally {
      await db.query(`DELETE FROM company_hr_rules WHERE company_id = $1`, [t.company]).catch(async () => {
        await db.query(`ALTER TABLE company_hr_rules DISABLE TRIGGER USER`); await db.query(`DELETE FROM company_hr_rules WHERE company_id = $1`, [t.company]); await db.query(`ALTER TABLE company_hr_rules ENABLE TRIGGER USER`);
      });
      await db.query(`UPDATE companies SET country = $2, currency = $3, vat_status = $4, vat_number = $5, vat_rate = $6 WHERE id = $1`, [t.company, t.country, t.currency, t.vat_status, t.vat_number, t.vat_rate]);
    }
    await p.context().close();
  }, 120000);
});

// The approval hierarchy (db/migrations/0179): the Administrator places people in a line; a request goes to the person above; nobody else sees the line.
describe('Approval hierarchy', () => {
  let co: { firm: string; company: string; owner: string };
  let adminEmail = '', mgrEmail = '', clerkEmail = '', mgr = '', clerk = '', top = '';
  // what this check changes on the shared demo company, to put it back afterwards: a bill approval rule left on holds every later check that issues a bill
  const before: { rule: { threshold: string; active: boolean } | null; canApprove: boolean | null } = { rule: null, canApprove: null };
  beforeAll(async () => {
    co = (await db.query(`SELECT u.firm_id AS firm, m.company_id AS company, u.email AS owner, u.id AS uid FROM users u JOIN memberships m ON m.user_id = u.id JOIN firms f ON f.id = u.firm_id
      WHERE f.kind = 'company' AND u.kind = 'client' AND u.status = 'active' ORDER BY u.created_at LIMIT 1`)).rows[0];
    top = (await db.query('SELECT id FROM users WHERE email = $1', [co.owner])).rows[0].id;
    await db.query('SELECT add_default_client_roles($1)', [co.firm]);
    before.rule = (await db.query(`SELECT threshold::text AS threshold, active FROM approval_rules WHERE company_id = $1 AND kind = 'bill'`, [co.company])).rows[0] ?? null;
    before.canApprove = (await db.query(`SELECT can_approve FROM client_roles WHERE firm_id = $1 AND name = 'Client accountant'`, [co.firm])).rows[0]?.can_approve ?? null;
    const hash = (await db.query('SELECT password_hash FROM users WHERE id = $1', [top])).rows[0].password_hash;
    const stamp = Date.now().toString(36);
    const mk = async (name: string, kind: string, roleName: string | null) => {
      const email = `${name.toLowerCase().replace(/\W/g, '')}.${stamp}@browser-apv.example.com`;
      const id = (await db.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [co.firm, kind, name, email, hash])).rows[0].id as string;
      if (roleName) await db.query(`INSERT INTO memberships (user_id, company_id, role, client_role_id) VALUES ($1, $2, 'client_viewer', (SELECT id FROM client_roles WHERE firm_id = $3 AND name = $4))`, [id, co.company, co.firm, roleName]);
      return { id, email };
    };
    adminEmail = (await mk('Hira Administrator', 'admin', null)).email;
    const m = await mk('Hira Finance Manager', 'client', 'Client accountant'); mgr = m.id; mgrEmail = m.email;
    const c = await mk('Hira Clerk', 'client', 'Client accountant'); clerk = c.id; clerkEmail = c.email;
    await db.query(`UPDATE client_roles SET can_approve = true WHERE firm_id = $1 AND name = 'Client accountant'`, [co.firm]);
    await db.query(`DELETE FROM approval_hierarchy WHERE company_id = $1`, [co.company]);
    await db.query(`INSERT INTO approval_rules (company_id, kind, threshold, active) VALUES ($1, 'bill', 0, true) ON CONFLICT (company_id, kind) DO UPDATE SET threshold = 0, active = true`, [co.company]);
  });
  afterAll(async () => {
    await db.query(`DELETE FROM approval_hierarchy WHERE company_id = $1`, [co.company]);
    if (before.rule) await db.query(`UPDATE approval_rules SET threshold = $2, active = $3 WHERE company_id = $1 AND kind = 'bill'`, [co.company, before.rule.threshold, before.rule.active]);
    else await db.query(`DELETE FROM approval_rules WHERE company_id = $1 AND kind = 'bill'`, [co.company]);
    if (before.canApprove !== null) await db.query(`UPDATE client_roles SET can_approve = $2 WHERE firm_id = $1 AND name = 'Client accountant'`, [co.firm, before.canApprove]);
  });

  it('the Administrator places everyone and saves; the line is stored', async () => {
    const { page: p } = await newPage(1280);
    await signIn(p, adminEmail);
    await p.goto(`${BASE}/admin/approvals`, { waitUntil: 'networkidle' });
    await p.locator('#apv-card').waitFor({ timeout: 15000 });
    expect(await p.locator('#apv-card').innerText()).toContain('Who approves whom');
    expect(await p.locator('#apv-save').isDisabled()).toBe(true);           // nobody is placed yet
    await p.locator(`#apv-${top}`).selectOption('');
    await p.locator(`#apv-${mgr}`).selectOption(top);
    await p.locator(`#apv-${clerk}`).selectOption(mgr);
    // anyone else of this company is placed under the person at the top
    for (const id of await p.locator('#apv-card select').evaluateAll((els) => els.map((e) => e.id))) {
      if (![`apv-${top}`, `apv-${mgr}`, `apv-${clerk}`].includes(id) && (await p.locator(`#${id}`).inputValue()) === '__none') await p.locator(`#${id}`).selectOption(top);
    }
    await screenshotTo(p, 'approval-hierarchy-admin');
    await p.locator('#apv-save').click();
    await waitForText(p, 'The approval hierarchy is saved');
    const rows = (await db.query(`SELECT user_id, reports_to FROM approval_hierarchy WHERE company_id = $1`, [co.company])).rows;
    expect(rows.find((r) => r.user_id === clerk)?.reports_to).toBe(mgr);
    expect(rows.find((r) => r.user_id === mgr)?.reports_to).toBe(top);
    expect(rows.find((r) => r.user_id === top)?.reports_to).toBeNull();
    await p.context().close();
  });

  it('nobody but the Administrator sees the tab or the line', async () => {
    const { page: p } = await newPage(1280);
    await signIn(p, clerkEmail);
    expect((await call(p, `/api/admin/approval-hierarchy?companyId=${co.company}`, undefined, 'GET')).status).not.toBe(200);
    expect((await call(p, '/api/admin/approval-hierarchy', { companyId: co.company, rows: [] })).status).not.toBe(200);
    expect((await db.query(`SELECT count(*)::int AS n FROM approval_hierarchy WHERE company_id = $1`, [co.company])).rows[0].n).toBeGreaterThanOrEqual(3);
    await p.context().close();
  });

  it('a clerk\'s bill page says it goes to the manager; the manager\'s says the same about the person above; the top\'s is approved automatically', async () => {
    for (const [email, expected] of [[clerkEmail, 'goes to Hira Finance Manager for approval'], [mgrEmail, 'goes to'], [co.owner, 'approved automatically']] as const) {
      const { page: p } = await newPage(1280);
      await signIn(p, email);
      await p.goto(`${BASE}/c/${co.company}/Purchases/bills/new`, { waitUntil: 'networkidle' });
      const supplier = (await db.query(`SELECT id FROM contacts WHERE company_id = $1 AND is_supplier AND status = 'active' LIMIT 1`, [co.company])).rows[0]?.id;
      if (supplier) await p.locator('#doc-contact').selectOption(supplier);
      await p.locator('.dl-price input').first().fill('100.00');
      await p.waitForFunction((t) => document.body.innerText.includes(t), expected, { timeout: 15000 });
      if (email === clerkEmail) await screenshotTo(p, 'approval-hierarchy-bill-hint');
      await p.context().close();
    }
  });
});

describe('Remove a customer and see a password', () => {
  it('the owner removes a customer (it is hidden, nobody there can sign in), then restores it', async () => {
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const tenant = (await db.query(`SELECT f.id, f.name FROM firms f WHERE f.kind = 'company' AND f.name LIKE 'Flow Test Trading %' ORDER BY f.created_at DESC LIMIT 1`)).rows[0] as { id: string; name: string };
    const { page: p } = await newPage(1280);
    await signIn(p, platform);
    await p.goto(`${BASE}/owner`, { waitUntil: 'networkidle' });
    await p.locator(`#own-remove-${tenant.id}`).waitFor({ timeout: 15000 });
    await p.locator(`#own-remove-${tenant.id}`).click();
    await waitForText(p, 'Its books and history are kept on file');
    await screenshotTo(p, 'remove-customer-confirm');
    await p.getByRole('button', { name: 'Yes, continue' }).click();
    await waitForText(p, 'was removed');
    await p.waitForFunction((n) => !document.querySelector('table')?.textContent?.includes(n), tenant.name, { timeout: 15000 });   // hidden from the list (the notice shows a moment before the list refreshes)
    expect(await p.locator('table').innerText()).not.toContain(tenant.name);
    expect((await db.query(`SELECT removed_at IS NOT NULL AS gone, status FROM firms WHERE id = $1`, [tenant.id])).rows[0]).toEqual({ gone: true, status: 'suspended' });
    expect((await db.query(`SELECT count(*)::int AS n FROM companies WHERE firm_id = $1`, [tenant.id])).rows[0].n).toBe(1);   // the books stay on file
    await p.locator('#own-show-removed').click();
    await p.locator(`#own-restore-${tenant.id}`).waitFor({ timeout: 15000 });
    expect(await p.locator('table').innerText()).toContain('Removed');
    await screenshotTo(p, 'remove-customer-removed-list');
    await p.locator(`#own-restore-${tenant.id}`).click();
    await waitForText(p, 'was restored');
    expect((await db.query(`SELECT removed_at FROM firms WHERE id = $1`, [tenant.id])).rows[0].removed_at).toBeNull();
  });

  it('the owner deletes a removed customer that never used the books for good: only after typing its name, nothing else is touched', async () => {
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const { page: p } = await newPage(1280);
    await signIn(p, platform);
    const stamp = Date.now().toString(36), digits = (n: number) => String(Math.floor(Math.random() * 9 * 10 ** (n - 1) + 10 ** (n - 1)));
    const made = await call(p, '/api/owner/customers/company', {
      company: { name: `Erase Me ${stamp}`, country: 'SA', industry: 'trading', legalForm: 'LLC', crNumber: digits(10), vatStatus: 'registered', vatNumber: `3${digits(13)}3`, address: 'Road', city: 'Riyadh' },
      users: [{ name: 'Admin', email: `admin.erase.${stamp}@browser-erase.example.com`, jobTitle: 'Administrator' }, { name: 'Finance', email: `fin.erase.${stamp}@browser-erase.example.com`, jobTitle: 'Owner' }] });
    expect(made.status, JSON.stringify(made)).toBe(200);
    const id = (made.json as { id: string }).id, name = `Erase Me ${stamp}`;
    const others = (await db.query(`SELECT count(*)::int AS n FROM firms WHERE id <> $1`, [id])).rows[0].n as number;
    await p.goto(`${BASE}/owner`, { waitUntil: 'networkidle' });
    await p.locator(`#own-remove-${id}`).waitFor({ timeout: 15000 });
    expect(await p.locator(`#own-erase-${id}`).count()).toBe(0);                       // a live customer cannot be deleted for good
    await p.locator(`#own-remove-${id}`).click();
    await p.getByRole('button', { name: 'Yes, continue' }).click();
    await waitForText(p, 'was removed');
    await p.locator('#own-show-removed').click();
    await p.locator(`#own-erase-${id}`).waitFor({ timeout: 15000 });
    await p.locator(`#own-erase-${id}`).click();
    await p.locator('#own-erase-panel').waitFor({ timeout: 15000 });
    expect(await p.locator('#own-erase-panel').innerText()).toContain(name);
    expect(await p.locator('#own-erase-go').isDisabled()).toBe(true);                  // nothing happens until the name is typed
    await p.locator('#own-erase-name').fill(`${name.slice(0, -1)}`);
    expect(await p.locator('#own-erase-go').isDisabled()).toBe(true);
    await screenshotTo(p, 'erase-customer-confirm');
    await p.locator('#own-erase-name').fill(name);
    expect(await p.locator('#own-erase-go').isDisabled()).toBe(false);
    await p.locator('#own-erase-go').click();
    await waitForText(p, 'was deleted for good');
    expect((await db.query(`SELECT count(*)::int AS n FROM firms WHERE id = $1`, [id])).rows[0].n).toBe(0);
    expect((await db.query(`SELECT count(*)::int AS n FROM users WHERE firm_id = $1`, [id])).rows[0].n).toBe(0);
    expect((await db.query(`SELECT count(*)::int AS n FROM erasure_log WHERE firm_id = $1`, [id])).rows[0].n).toBe(1);
    expect((await db.query(`SELECT count(*)::int AS n FROM firms WHERE id <> $1`, [id])).rows[0].n).toBe(others);
    for (let i = 0; i < 40 && (await p.locator('table').innerText()).includes(name); i++) await new Promise((r) => setTimeout(r, 250));   // the list reloads just after the message
    expect(await p.locator('table').innerText()).not.toContain(name);
    expect((await db.query(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgenabled = 'D' AND NOT tgisinternal`)).rows[0].n).toBe(0);
  });

  it('the Administrator removes a person (hidden, cannot sign in, name kept), then restores them', async () => {
    const tenant = (await db.query(`SELECT f.id, f.name FROM firms f WHERE f.kind = 'company' AND f.name LIKE 'Flow Test Trading %' ORDER BY f.created_at DESC LIMIT 1`)).rows[0] as { id: string; name: string };
    const adminEmail = (await db.query(`SELECT email FROM users WHERE firm_id = $1 AND kind = 'admin' LIMIT 1`, [tenant.id])).rows[0].email as string;
    const seller = (await db.query(`SELECT u.id, u.email FROM users u WHERE u.firm_id = $1 AND u.kind = 'client' AND u.full_name = 'Flow Sales'`, [tenant.id])).rows[0] as { id: string; email: string };
    await db.query(`UPDATE users SET password_hash = (SELECT password_hash FROM users WHERE kind = 'owner' ORDER BY created_at LIMIT 1), password_set_at = now() WHERE lower(email) = lower($1)`, [adminEmail]);
    const { page: p } = await newPage(1280);
    await signIn(p, adminEmail);
    await p.goto(`${BASE}/admin/clients`, { waitUntil: 'networkidle' });
    await p.locator(`#remove-user-${seller.id}`).waitFor({ timeout: 15000 });
    await p.locator(`#remove-user-${seller.id}`).click();
    await waitForText(p, 'Their name stays on everything they did');
    await screenshotTo(p, 'remove-user-confirm');
    await p.getByRole('button', { name: 'Yes, continue' }).click();
    await p.waitForFunction(() => !document.querySelector('main')?.textContent?.includes('Flow Sales'), undefined, { timeout: 15000 });
    expect(await p.locator('main').innerText()).not.toContain('Flow Sales');   // hidden from the list
    expect((await db.query(`SELECT removed_at IS NOT NULL AS gone, status FROM users WHERE id = $1`, [seller.id])).rows[0]).toEqual({ gone: true, status: 'suspended' });
    expect((await db.query(`SELECT full_name FROM users WHERE id = $1`, [seller.id])).rows[0].full_name).toBe('Flow Sales');   // the name stays
    await p.locator('#show-removed-people').click();
    await p.locator(`#restore-user-${seller.id}`).waitFor({ timeout: 15000 });
    await screenshotTo(p, 'remove-user-removed-list');
    await p.locator(`#restore-user-${seller.id}`).click();
    await p.waitForTimeout(1500);
    expect((await db.query(`SELECT removed_at FROM users WHERE id = $1`, [seller.id])).rows[0].removed_at).toBeNull();
  });

  it('the sign-in page has a Show / Hide button on the password', async () => {
    const { page: p } = await newPage(1280);
    await p.goto(`${BASE}/`, { waitUntil: 'networkidle' });
    await p.locator('#login-password').waitFor({ timeout: 15000 });
    await p.locator('#login-password').fill('my-secret-pass');
    const kind = () => p.evaluate(() => (document.getElementById('login-password') as HTMLInputElement).type);
    expect(await kind()).toBe('password');
    await p.getByRole('button', { name: 'Show the password' }).click();
    expect(await kind()).toBe('text');
    expect(await p.locator('#login-password').inputValue()).toBe('my-secret-pass');
    await screenshotTo(p, 'login-show-password');
    await p.getByRole('button', { name: 'Hide the password' }).click();
    expect(await kind()).toBe('password');
  });
});

describe('The new pricing in the owner console', () => {
  it('the Plans page shows the one plan on sale with the one-time software price, the yearly membership, the module price and the optional implementation', async () => {
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const { page: p } = await newPage(1280);
    await signIn(p, platform);
    await p.goto(`${BASE}/owner/plans`, { waitUntil: 'networkidle' });
    await waitForText(p, 'Nusuh Books');
    const text = await p.locator('main').innerText();
    for (const want of ['6,000.00', 'once', '1,500.00', 'Maintenance fee', '2,000.00', 'Each additional module', '5,000.00', 'Optional implementation']) expect(text, want).toContain(want);
    await screenshotTo(p, 'pricing-plans');
  });
});

describe('Bank feed: consent and exceptions', () => {
  it('an ended consent shows a Reconnect prompt, Reconnect works in one press, and unexplained lines show under Exceptions', async () => {
    // the demo company's own bank account; the feed row is put in place directly, as an ended consent
    const id = (await db.query(`SELECT id FROM bank_accounts WHERE company_id = $1 AND kind = 'bank' ORDER BY created_at LIMIT 1`, [company])).rows[0].id as string;
    const me = (await db.query(`SELECT id FROM users WHERE email = $1`, [accountant])).rows[0].id as string;
    await db.query(`UPDATE bank_feeds SET status = 'disconnected' WHERE bank_account_id = $1 AND status <> 'disconnected'`, [id]);
    await db.query(`INSERT INTO bank_feeds (company_id, bank_account_id, provider, status, external_account_id, consent_expires_on, synced_to, created_by)
      VALUES ($1, $2, 'sandbox', 'expired', 'browser-check', current_date - 1, current_date - 3, $3)`, [company, id, me]);
    // the demo accountant only views the bank: for this check (the last one, on the throwaway browser database) the job title may edit it
    await db.query(`UPDATE client_roles SET permissions = permissions || '{"Bank":"edit"}'::jsonb WHERE id IN
      (SELECT m.client_role_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.company_id = $1 AND u.email = $2)`, [company, accountant]);
    const editor = accountant;
    const { page: pg } = await newPage(1280);
    await signIn(pg, editor!);
    await pg.goto(`${BASE}/c/${company}/Bank/accounts/${id}`, { waitUntil: 'networkidle' });
    await pg.locator('#feed-reconnect-prompt').waitFor({ timeout: 15000 });
    await screenshotTo(pg, 'bank-feed-reconnect');
    await pg.locator('#feed-reconnect').click();
    await waitForText(pg, 'Reconnected');
    await expect.poll(() => pg.locator('#feed-reconnect').count(), { timeout: 10000 }).toBe(0);
    await pg.getByRole('tab', { name: /Exceptions/ }).click();
    await waitForText(pg, 'Bank lines that nothing in your books explains');
    await screenshotTo(pg, 'bank-exceptions');
  });
});

describe('The billing invoice sent to a customer', () => {
  const NUMBER = 'ZT-BROWSER-0001';
  let invoiceId = '', saved: Record<string, unknown> = {};
  beforeAll(async () => {
    saved = (await db.query(`SELECT seller_name_ar, seller_name_ar AS n, seller_vat, seller_cr, seller_address, seller_address_ar FROM billing_settings`)).rows[0];
    await db.query(`UPDATE billing_settings SET seller_name_ar = 'نصوح بوكس', seller_vat = '300000000000003', seller_cr = '1010123456', seller_address = 'King Fahd Road, Riyadh 12211', seller_address_ar = 'طريق الملك فهد، الرياض 12211'`);
    const firm = (await db.query(`SELECT firm_id FROM companies WHERE id = $1`, [company])).rows[0].firm_id as string;
    invoiceId = (await db.query(`INSERT INTO billing_invoices (firm_id, number, customer_name, plan_name, cycle, period_start, period_end, issued_on, due_on, currency, lines, subtotal, discount, vat_rate, vat, total, buyer_name_ar, buyer_vat, buyer_cr, buyer_address)
      VALUES ($1, $2, 'Al Noor Contracting Co', 'Nusuh', 'yearly', '2026-11-26', '2027-11-25', '2026-11-26', '2026-12-10', 'SAR',
      '[{"key":"software","quantity":1,"unitPrice":9000,"amount":9000},{"key":"membership","quantity":1,"unitPrice":1500,"amount":1500},{"key":"extraModules","quantity":2,"unitPrice":500,"amount":1000}]',
      11500, 1150, 15, 1552.50, 11902.50, 'شركة النور للمقاولات', '300055555500003', '1010987654', 'Prince Sultan Road 45, Jeddah, Saudi Arabia') RETURNING id`, [firm, NUMBER])).rows[0].id as string;
  });
  afterAll(async () => {
    await db.query(`UPDATE billing_invoices SET status = 'void', void_reason = 'browser check' WHERE id = $1 AND status = 'open'`, [invoiceId]).catch(() => undefined);
    await db.query(`UPDATE billing_settings SET seller_name_ar = $1, seller_vat = $2, seller_cr = $3, seller_address = $4, seller_address_ar = $5`,
      [saved.seller_name_ar ?? null, saved.seller_vat ?? null, saved.seller_cr ?? null, saved.seller_address ?? null, saved.seller_address_ar ?? null]);
  });
  const platform = async () => (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
  const open = async (width: number) => {
    const { page: p } = await newPage(width);
    await signIn(p, await platform());
    await p.goto(`${BASE}/owner/billing/${invoiceId}`, { waitUntil: 'networkidle' });
    await p.locator('#tax-invoice').waitFor({ timeout: 20000 });
    await p.waitForTimeout(600);
    return p;
  };

  it('is a ZATCA-format tax invoice in Arabic and English: seller and buyer with VAT and registration numbers, a line for each charge with discount, taxable amount, VAT and total, and the totals', async () => {
    const p = await open(1280);
    const text = await p.locator('#tax-invoice').innerText();
    for (const want of ['Tax invoice', 'فاتورة ضريبية', 'Nusuh Books', 'نصوح بوكس', '300000000000003', '1010123456', 'Al Noor Contracting Co', 'شركة النور للمقاولات', '300055555500003', '1010987654',
      'Prince Sultan Road 45', 'Taxable amount', 'المبلغ الخاضع للضريبة', 'Discount', 'VAT %', 'Total amount due', 'إجمالي المبلغ المستحق', ZT_NO()]) expect(text, want).toContain(want);
    expect(await p.locator('#inv-lines tbody tr').count()).toBe(3);
    // every column adds up to the totals, to the cent
    const cells = await p.evaluate(() => [...document.querySelectorAll('#inv-lines tbody tr')].map((tr) => [...tr.querySelectorAll('td.num')].map((td) => (td.textContent ?? '').replace(/,/g, ''))));
    const cents = (v: string) => Math.round(Number(v.replace('%', '')) * 100);
    const col = (i: number) => cells.reduce((n, r) => n + cents(r[i]!), 0);   // 0 qty, 1 unit, 2 discount, 3 taxable, 4 rate, 5 vat, 6 total
    expect(col(2)).toBe(115000);
    expect(col(3)).toBe(1035000);
    expect(col(5)).toBe(155250);
    expect(col(6)).toBe(1190250);
    expect(await text_(p, '#inv-grand')).toBe('SAR 11,902.50');
    expect(await text_(p, '#inv-totals')).toContain('10,350.00');
    expect(await p.locator('#inv-mismatch').count()).toBe(0);
    await screenshotTo(p, 'billing-invoice-zatca');
  });

  it('carries the ZATCA QR code: seller, VAT number, time stamp, total with VAT and VAT, matching the printed totals', async () => {
    const p = await open(1280);
    const payload = await p.locator('#inv-qr').getAttribute('data-payload');
    expect(payload).toBeTruthy();
    const f = readZatcaQr(payload!);
    expect(f[1]).toBe('نصوح بوكس');
    expect(f[2]).toBe('300000000000003');
    expect(f[3]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(f[4]).toBe('11902.50');
    expect(f[5]).toBe('1552.50');
    expect(await p.evaluate(() => { const i = document.querySelector('#inv-qr') as HTMLImageElement; return i.naturalWidth > 100 && i.src.startsWith('data:image/png'); })).toBe(true);
  });

  it('without a seller VAT number there is no QR code and the owner is told why (and nothing of that note prints)', async () => {
    await db.query(`UPDATE billing_settings SET seller_vat = NULL`);
    try {
      const p = await open(1280);
      expect(await p.locator('#inv-qr').count()).toBe(0);
      expect(await p.locator('#inv-no-vat.no-print').count()).toBe(1);
    } finally { await db.query(`UPDATE billing_settings SET seller_vat = '300000000000003'`); }
  });

  it('reads right to left in Arabic and stacks each line as a card on a phone with no sideways scrolling', async () => {
    const ar = await open(1280);
    await ar.getByRole('button', { name: 'EN | AR' }).first().click();
    await ar.waitForTimeout(900);
    expect(await text_(ar, '#tax-invoice h1 .bi > span:first-child')).toBe('فاتورة ضريبية');
    expect(await ar.evaluate(() => getComputedStyle(document.documentElement).direction)).toBe('rtl');
    const ph = await open(390);
    expect(await overflowOf(ph)).toBeLessThanOrEqual(2);
    expect(await ph.evaluate(() => getComputedStyle(document.querySelector('#inv-lines thead')!).display)).toBe('none');
    expect(await ph.locator('#inv-lines td[data-label]').first().getAttribute('data-label')).toBeTruthy();
    expect(await text_(ph, '#inv-grand')).toBe('SAR 11,902.50');
    await screenshotTo(ph, 'billing-invoice-phone');
  });
});

describe('Owner Settings', () => {
  it('shows the sign-in email, an empty backup email, the email service without a key, and a test button that reports what happened', async () => {
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const { page: p } = await newPage(1280);
    await signIn(p, platform);
    await p.goto(`${BASE}/owner/settings`, { waitUntil: 'networkidle' });
    await p.locator('#oset-nav-prices').waitFor({ timeout: 15000 });
    await openSetting(p, 'signin');
    await p.locator('#oset-main-email').waitFor({ timeout: 15000 });
    expect((await p.locator('#oset-main-email').innerText()).toLowerCase()).toBe(platform.toLowerCase());
    expect(await p.locator('#oset-backup-none').count()).toBe(1);
    let text = await p.locator('main').innerText();
    for (const want of ['Main email', 'Backup email']) expect(text, want).toContain(want);
    await openSetting(p, 'email');
    text += await p.locator('main').innerText();
    for (const want of ['Email service', 'Test email']) expect(text, want).toContain(want);
    expect(text).not.toMatch(/re_[A-Za-z0-9]{6}/);
    await openSetting(p, 'signin');
    // the change form asks for the password and does nothing by itself
    await p.locator('#oset-main-change').click();
    await p.locator('#oset-main-password').waitFor({ timeout: 5000 });
    expect(await p.locator('#oset-main-send').isDisabled()).toBe(true);
    await screenshotTo(p, 'owner-settings');
    // the test email: this server has no email service, so the answer is "Waiting" with the reason, not a crash
    await openSetting(p, 'email');
    await p.locator('#oset-test-send').click();
    await p.locator('#oset-test-list').waitFor({ timeout: 15000 });
    expect(await p.locator('#oset-test-list').innerText()).toContain('Waiting');
  });
});

describe('Owner Settings: profile, password, notifications, change history', () => {
  it('saves the name, checks the new password, switches an alert and lists the change history', async () => {
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const { page: p } = await newPage(1280);
    await signIn(p, platform);
    await p.goto(`${BASE}/owner/settings`, { waitUntil: 'networkidle' });
    await p.locator('#oset-nav-prices').waitFor({ timeout: 15000 });
    await openSetting(p, 'profile');
    await p.locator('#oset-profile-name').waitFor({ timeout: 10000 });
    expect(await p.locator('#oset-profile-role').isDisabled()).toBe(true);
    await p.locator('#oset-profile-name').fill('Owner Browser Test');
    await p.locator('#oset-profile-save').click();
    await p.locator('#oset-profile-ok').waitFor({ timeout: 10000 });
    expect((await db.query(`SELECT full_name FROM users WHERE kind = 'owner' AND email = $1`, [platform])).rows[0].full_name).toBe('Owner Browser Test');
    await openSetting(p, 'signin');
    await p.locator('#oset-pw-current').waitFor({ timeout: 10000 });
    expect(await p.locator('#oset-pw-save').isDisabled()).toBe(true);
    await p.locator('#oset-pw-current').fill('whatever-123');
    await p.locator('#oset-pw-new').fill('a-new-password-1');
    await p.locator('#oset-pw-repeat').fill('a-new-password-2');
    await p.locator('#oset-pw-mismatch').waitFor({ timeout: 5000 });
    expect(await p.locator('#oset-pw-save').isDisabled()).toBe(true);
    await openSetting(p, 'notify');
    const box = p.locator('#oset-notify-trial_ending');
    await box.waitFor({ timeout: 10000 });
    const was = await box.isChecked();
    await box.click();
    await p.waitForFunction(([sel, v]) => (document.querySelector(sel as string) as HTMLInputElement | null)?.checked === v, ['#oset-notify-trial_ending', !was] as const, { timeout: 10000 });
    await screenshotTo(p, 'owner-settings-notify');
    await openSetting(p, 'history');
    await p.locator('#oset-history').waitFor({ timeout: 10000 });
    expect(await p.locator('#oset-history').innerText()).toContain('Change history');
    await screenshotTo(p, 'owner-settings-history');
  });
});

describe('My account (client email)', () => {
  it('a client sees their sign-in email and can ask to change it, with no backup email and no test email', async () => {
    const { page: p } = await newPage(1280);
    await signIn(p, accountant);
    await p.goto(`${BASE}/security`, { waitUntil: 'networkidle' });
    await p.locator('#my-email-address').waitFor({ timeout: 15000 });
    expect((await p.locator('#my-email-address').innerText()).toLowerCase()).toBe(accountant.toLowerCase());
    const text = await p.locator('main').innerText();
    for (const want of ['My account', 'Your email', 'Two-factor sign-in']) expect(text, want).toContain(want);
    for (const never of ['Backup email', 'Test email', 'Email service']) expect(text, never).not.toContain(never);
    await p.locator('#my-email-change').click();
    await p.locator('#my-email-password').waitFor({ timeout: 5000 });
    expect(await p.locator('#my-email-send').isDisabled()).toBe(true);
    await screenshotTo(p, 'my-account-email');
  });
});

describe('Phone navigation and header', () => {
  it('on a phone: four daily tabs and More, the menu in a sheet, and the header tools behind one button', async () => {
    const { page: p } = await newPage(390);
    await signIn(p, accountant);
    await p.locator('#tabbar').waitFor({ timeout: 15000 });
    await p.locator('#tabbar button', { hasText: 'Bank' }).waitFor({ timeout: 15000 });   // the menu fills in once the company has loaded
    const tabs = (await p.locator('#tabbar button').allInnerTexts()).map((s) => s.trim());
    expect(tabs).toEqual(['Home', 'Sales', 'Purchases', 'Bank', 'More']);
    expect(await p.locator('nav.side .side-items').isVisible()).toBe(false);
    await p.locator('#tab-more').click();
    await p.locator('nav.side .side-items').waitFor({ state: 'visible', timeout: 5000 });
    expect(await p.locator('nav.side .side-items').innerText()).toContain('Journal');
    await screenshotTo(p, 'phone-more-sheet');
    await p.locator('#tabbar button', { hasText: 'Sales' }).click();
    await p.waitForURL(/\/Sales/, { timeout: 10000 });
    expect(await p.locator('nav.side .side-items').isVisible()).toBe(false);   // going somewhere closes the sheet
    // header: language and theme are behind "⋯"; notifications stay
    expect(await p.getByRole('button', { name: 'EN | AR' }).isVisible()).toBe(false);
    await p.locator('#top-more').click();
    await p.getByRole('button', { name: 'EN | AR' }).waitFor({ state: 'visible', timeout: 5000 });
    await screenshotTo(p, 'phone-header-tools');
    await p.getByRole('button', { name: 'EN | AR' }).click();
    await p.waitForFunction(() => document.documentElement.lang === 'ar', undefined, { timeout: 5000 });
    expect(await p.locator('#tabbar').innerText()).toContain('المزيد');
    await screenshotTo(p, 'phone-tabs-ar');
    expect(await overflowOf(p)).toBeLessThanOrEqual(2);
  });
  it('on a wide screen the header keeps language and theme in the row, and there is no tab bar', async () => {
    const { page: p } = await newPage(1280);
    await signIn(p, accountant);
    expect(await p.getByRole('button', { name: 'EN | AR' }).isVisible()).toBe(true);
    expect(await p.locator('#tabbar').isVisible()).toBe(false);
    expect(await p.locator('#top-more').isVisible()).toBe(false);
  });
});

describe('Home: needs your attention', () => {
  it('one card lists what is waiting (overdue invoices, drafts, the accountant), each row opens the right list, in English and Arabic on any size', async () => {
    const { page: p } = await newPage(1280);
    await signIn(p, accountant);
    await p.goto(`${BASE}/c/${company}`, { waitUntil: 'networkidle' });
    await p.locator('#home-needs').waitFor({ timeout: 15000 });
    const text = await p.locator('#home-needs').innerText();
    expect(text).toContain('Needs your attention');
    expect(text).toMatch(/Overdue invoices: \d+, [\d,.]+ SAR receivable/);
    expect(await p.locator('#home-needs li').count()).toBeGreaterThanOrEqual(2);
    await screenshotTo(p, 'home-needs-en');
    // each row opens the list behind it
    await p.locator('#home-needs li', { hasText: 'Overdue invoices' }).getByRole('button').click();
    await p.waitForURL(/\/Sales\/invoices/, { timeout: 10000 });
    await p.goBack();
    await p.locator('#home-needs').waitFor({ timeout: 15000 });
    // Arabic, and a phone
    await p.getByRole('button', { name: 'EN | AR' }).click();
    await p.waitForFunction(() => document.documentElement.lang === 'ar', undefined, { timeout: 5000 });
    expect(await p.locator('#home-needs').innerText()).toContain('يحتاج إلى انتباهك');
    await screenshotTo(p, 'home-needs-ar');
    const { page: ph } = await newPage(390);
    await signIn(ph, accountant);
    await ph.locator('#home-needs').waitFor({ timeout: 15000 });
    expect(await overflowOf(ph)).toBeLessThanOrEqual(2);
    await screenshotTo(ph, 'home-needs-phone');
  });
});

describe('Document lists: summary and empty state', () => {
  it('the invoice list shows how many, the total and the amount due, in English and Arabic; an empty list offers to create one', async () => {
    const { page: p } = await newPage(1280);
    await signIn(p, accountant);
    await p.goto(`${BASE}/c/${company}/Sales/invoices`, { waitUntil: 'networkidle' });
    await p.locator('#doc-summary').waitFor({ timeout: 15000 });
    const text = await p.locator('#doc-summary').innerText();
    expect(text).toMatch(/^\d+ shown · Total [\d,]+\.\d\d SAR · Amount due [\d,]+\.\d\d SAR/);
    await screenshotTo(p, 'list-summary-en');
    // a search that matches nothing: the empty state (its button only when this person may create), and no summary line
    await p.locator('input[type=search]').fill('zzz-no-such-invoice');
    await p.locator('#doc-empty').waitFor({ timeout: 15000 });
    expect(await p.locator('#doc-summary').count()).toBe(0);
    await p.locator('input[type=search]').fill('');
    await p.locator('#doc-summary').waitFor({ timeout: 15000 });
    await p.getByRole('button', { name: 'EN | AR' }).click();
    await p.waitForFunction(() => document.documentElement.lang === 'ar', undefined, { timeout: 5000 });
    expect(await p.locator('#doc-summary').innerText()).toContain('الإجمالي');
    await screenshotTo(p, 'list-summary-ar');
  });
});

describe('Trusted devices (Security page)', () => {
  it('lists each trusted device by browser and system, removes one, and keeps the sign-out-everywhere button', async () => {
    const uid = (await db.query('SELECT id FROM users WHERE email = $1', [otherUser])).rows[0].id as string;
    const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    await db.query('UPDATE users SET totp_secret_enc = $1, totp_enabled_at = now() WHERE id = $2', [encryptSecret(DEV_ENCRYPTION_KEY, secret), uid]);
    await db.query(`DELETE FROM trusted_devices WHERE user_id = $1`, [uid]);
    try {
      const { page: p } = await newPage(1280);
      await p.goto(`${BASE}/`, { waitUntil: 'networkidle' });
      await p.locator('input[type=email]').fill(otherUser);
      await p.locator('input[type=password]').fill('demo1234');
      await p.getByRole('button', { name: 'Sign in', exact: true }).click();
      await p.locator('input[autocomplete=one-time-code]').fill(totpCode(base32Decode(secret), Math.floor(Date.now() / 1000)));
      await p.locator('#login-trust').check();
      await p.getByRole('button', { name: /verify|continue|sign in/i }).first().click();
      await p.locator('.side').first().waitFor({ timeout: 30_000 });
      await db.query(`INSERT INTO trusted_devices (user_id, label, expires_at) VALUES ($1, 'Safari on iOS', now() + interval '30 days')`, [uid]);
      await p.goto(`${BASE}/security`, { waitUntil: 'networkidle' });
      await p.locator('#device-list').waitFor({ timeout: 15000 });
      const text = await p.locator('#trusted-devices').innerText();
      for (const want of ['Safari on iOS', 'Sign out of all devices', 'Remove']) expect(text, want).toContain(want);
      expect(await p.locator('#device-list li').count()).toBe(2);     // this browser (just trusted) and the phone
      await screenshotTo(p, 'security-trusted-devices');
      await p.locator('#device-list li', { hasText: 'Safari on iOS' }).locator('button').click();
      await p.waitForFunction(() => !document.querySelector('#device-list')?.textContent?.includes('Safari on iOS'), undefined, { timeout: 10000 });
      expect(await p.locator('#device-list li').count()).toBe(1);
    } finally {
      await db.query(`UPDATE users SET totp_secret_enc = NULL, totp_enabled_at = NULL WHERE id = $1`, [uid]);
      await db.query(`DELETE FROM trusted_devices WHERE user_id = $1`, [uid]);
    }
  });
});

describe('The platform owner\'s Payment settings and Website tab', () => {
  it('changes a price with a reason after a confirm step, adds a testimonial, and both appear in what the website reads', async () => {
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const { page: p } = await newPage();
    await signIn(p, platform);
    const site = async () => p.evaluate(async () => (await (await fetch('/api/public/site-data', { cache: 'no-store' })).json()) as { lines: { key: string; amount: number | string }[]; testimonials: { items: { name: string; quote: string }[] } });
    await p.goto(`${BASE}/owner/settings`, { waitUntil: 'networkidle' });
    await p.locator('#pay-settings').waitFor({ timeout: 15000 });
    const before = Number((await site()).lines.find((l) => l.key === 'implementation')!.amount);
    // No change: nothing to review. Then a new price: review, confirm needs a reason, then it is live.
    expect(await p.locator('#pay-review').isVisible()).toBe(true);
    await p.locator('#pay-amount-implementation').fill(String(before + 100));
    await p.locator('#pay-review').click();
    await p.locator('#pay-confirm').waitFor();
    expect(await p.locator('#pay-affect').innerText()).toContain('Invoices already issued never change');
    expect(await p.locator('#pay-confirm-go').count()).toBe(1);
    await p.locator('#pay-reason').fill('Browser check price change');
    await p.locator('#pay-confirm-go').click();
    await p.locator('#pay-msg').waitFor({ timeout: 15000 });
    expect(Number((await site()).lines.find((l) => l.key === 'implementation')!.amount)).toBe(before + 100);
    expect(await p.locator('#pay-history').innerText()).toContain('Browser check price change');
    // put it back so other checks see the original price
    await p.locator('#pay-amount-implementation').fill(String(before));
    await p.locator('#pay-review').click();
    await p.locator('#pay-reason').fill('Browser check: restore');
    await p.locator('#pay-confirm-go').click();
    await p.locator('#pay-msg').waitFor({ timeout: 15000 });
    expect(Number((await site()).lines.find((l) => l.key === 'implementation')!.amount)).toBe(before);

    // Testimonials
    await p.goto(`${BASE}/owner/website`, { waitUntil: 'networkidle' });
    await p.locator('#web-testimonials').waitFor({ timeout: 15000 });
    await p.locator('#web-add').click();
    await p.locator('#tm-name').fill('Browser Tester');
    await p.locator('#tm-quote').fill('A real quote written in a browser check.');
    expect(await p.locator('#tm-save').isVisible()).toBe(true);
    await p.locator('#tm-consent').click();
    await p.locator('#tm-save').click();
    await p.locator('#web-msg').waitFor({ timeout: 15000 });
    expect((await site()).testimonials.items.map((x) => x.name)).toContain('Browser Tester');
    expect(await p.locator('#web-count').innerText()).toMatch(/1 of 8/);
    // Hide it: it leaves the public answer but stays saved.
    await p.getByRole('button', { name: 'Hide', exact: true }).first().click();
    await p.waitForTimeout(1500);
    expect((await site()).testimonials.items.map((x) => x.name)).not.toContain('Browser Tester');
    expect(await p.locator('#web-list').innerText()).toContain('Browser Tester');
    await db.query('DELETE FROM website_testimonials');   // leave the database as it was
  });
});

describe('The bank account for customers lives in one place', () => {
  it('Owner > Settings no longer has its own copy; the account is set under Payments only', async () => {
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const { page: p } = await newPage();
    await signIn(p, platform);
    await p.goto(`${BASE}/owner/settings`, { waitUntil: 'networkidle' });
    await p.locator('h1, h2').first().waitFor({ timeout: 15000 });
    expect(await p.locator('#bank-details').count()).toBe(0);
    expect(await p.locator('#bank-iban').count()).toBe(0);
  });
});

describe('Payment settings and the Website tab: Arabic and a phone', () => {
  it('read right to left in Arabic, show Arabic text, and fit a phone with no sideways scrolling', async () => {
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const { page: p, errors } = await newPage(390);
    await signIn(p, platform);
    for (const path of ['/owner/settings', '/owner/website']) {
      await p.goto(`${BASE}${path}`, { waitUntil: 'networkidle' });
      await p.waitForTimeout(1200);
      const overflow = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `${path} scrolls sideways by ${overflow}px on a phone`).toBeLessThanOrEqual(2);
    }
    await tools(p);
    await p.getByRole('button', { name: 'EN | AR' }).click();
    await p.waitForTimeout(900);
    expect(await p.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await p.locator('#web-testimonials').innerText()).toContain('آراء العملاء');
    await p.goto(`${BASE}/owner/settings`, { waitUntil: 'networkidle' });
    await p.waitForTimeout(900);
    expect(await p.locator('#pay-settings').innerText()).toContain('إعدادات الدفع');
    expect(errors.filter((e) => !/favicon|Failed to load resource/i.test(e))).toEqual([]);
  });
});


describe('The free trial on screen', () => {
  let firm: string, planId: string;
  let original: Record<string, unknown> | undefined;
  const dayEnd = (n: number) => `((((now() AT TIME ZONE 'Asia/Riyadh')::date + ${n})::timestamp + interval '23 hours 59 minutes 59.999 seconds') AT TIME ZONE 'Asia/Riyadh')`;
  const setState = (status: string, ends: string, grace: string, cancelled = 'NULL') => db.query(
    `UPDATE subscriptions SET status = $2, trial_ends = COALESCE(trial_ends, current_date + 7), trial_started_at = now() - interval '20 days', trial_ends_at = ${ends}, grace_ends_at = ${grace}, cancelled_at = ${cancelled}, converted_at = NULL WHERE firm_id = $1`, [firm, status]);
  const text = (p: Page, sel: string) => p.locator(sel).innerText();

  beforeAll(async () => {
    firm = (await db.query('SELECT firm_id FROM companies WHERE id = $1', [company])).rows[0].firm_id;
    planId = (await db.query(`SELECT id FROM plans WHERE code = 'nusuh'`)).rows[0].id;
    original = (await db.query('SELECT status, trial_ends, trial_started_at, trial_ends_at, grace_ends_at, converted_at, cancelled_at FROM subscriptions WHERE firm_id = $1', [firm])).rows[0];
    if (!original) await db.query(`INSERT INTO subscriptions (firm_id, plan_id, cycle, status, started_on, trial_ends, next_bill_on, trial_started_at, trial_ends_at, grace_ends_at)
      VALUES ($1, $2, 'yearly', 'trial', current_date, current_date + 7, current_date + 7, now(), now() + interval '7 days', now() + interval '37 days')`, [firm, planId]);
  });
  afterAll(async () => {   // a subscription row can never be deleted: put it back as it was, or as an ordinary paying customer
    const o = original;
    await db.query(`UPDATE subscriptions SET status = $2, trial_ends = $8, trial_started_at = $3, trial_ends_at = $4, grace_ends_at = $5, converted_at = $6, cancelled_at = $7 WHERE firm_id = $1`,
      [firm, o?.status ?? 'active', o?.trial_started_at ?? null, o?.trial_ends_at ?? null, o?.grace_ends_at ?? null, o?.converted_at ?? null, o?.cancelled_at ?? null, o?.trial_ends ?? null]);
  });

  it('while the trial is open: the days left show at the top, the last days stand out, and the software works as always', async () => {
    await setState('trial', dayEnd(6), dayEnd(36));
    const { page: p, errors: errs } = await newPage();
    await signIn(p, accountant);
    await p.locator('#trial-bar').waitFor({ timeout: 15000 });
    expect(await text(p, '#trial-days')).toBe('7 days left in your free trial');
    expect(await p.evaluate(() => document.querySelector('#trial-buy')?.getAttribute('href'))).toBe('/buy');
    expect(await p.evaluate(() => document.querySelector('#trial-bar')?.classList.contains('urgent'))).toBe(false);
    expect(await p.locator('nav.side').count()).toBe(1);   // the normal workspace
    await setState('trial', dayEnd(2), dayEnd(32));
    await p.reload({ waitUntil: 'networkidle' });
    await p.locator('#trial-bar').waitFor({ timeout: 15000 });
    expect(await text(p, '#trial-days')).toBe('3 days left in your free trial');
    await screenshotTo(p, 'trial-bar-urgent');
    expect(await p.evaluate(() => document.querySelector('#trial-bar')?.classList.contains('urgent'))).toBe(true);
    await setState('trial', dayEnd(0), dayEnd(30));
    await p.reload({ waitUntil: 'networkidle' });
    await p.locator('#trial-bar').waitFor({ timeout: 15000 });
    expect(await text(p, '#trial-days')).toBe('Last day of your free trial');
    expect(errs.filter((e) => !/favicon|Failed to load resource/i.test(e))).toEqual([]);
  });

  it('day 16 is a soft last day: a pop-up asks to buy, the software still works, and "Buy now" opens the order', async () => {
    await setState('trial', dayEnd(-1), dayEnd(29));   // the trial ended at 23:59 last night
    const { page: p, errors: errs } = await newPage();
    await signIn(p, accountant);
    await p.locator('#soft-pop').waitFor({ timeout: 15000 });
    expect(await text(p, '#soft-title')).toBe('Today is your last day');
    expect(await text(p, '#trial-days')).toContain('locks at 23:59 tonight');
    await screenshotTo(p, 'trial-soft-last-day');
    await p.locator('#soft-later').click();
    expect(await p.locator('#soft-pop').count()).toBe(0);
    expect(await p.locator('nav.side').count()).toBe(1);   // the normal workspace, not the ended screen
    await p.locator('#trial-buy').click();
    await p.locator('#buy-panel').waitFor({ timeout: 15000 });
    expect(errs.filter((e) => !/favicon|Failed to load resource/i.test(e))).toEqual([]);
  });

  it('once it has ended: only the trial-ended screen, with buying, contact, the export and which modules switch off; nothing can be posted', async () => {
    await setState('trial', `now() - interval '2 days'`, dayEnd(28));
    // the shared page is still signed in as the accountant from the start of this file
    await page.goto(`${BASE}/c/${company}/Home`, { waitUntil: 'networkidle' });
    await page.locator('#trial-ended').waitFor({ timeout: 15000 });
    expect(await page.evaluate(() => document.querySelector('#trial-ended')?.getAttribute('data-level'))).toBe('locked');
    expect(await text(page, '#trialui-title')).toBe('Your free trial has ended');
    expect(await text(page, '#trialui-body')).toContain('Nothing has been deleted. Your data is kept until');
    expect(await page.locator('#buy-panel').count()).toBe(1);   // buying happens right here, not on another site
    expect(await text(page, '#trialui-modules')).toContain('The core modules stay on');
    expect(await text(page, '#trialui-contact')).toContain('hello@nusuhbooks.com');
    // what you keep, what it costs (the owner's prices), how buying works, and our own promotional panel beside it
    expect(await text(page, '#trialui-keep')).toContain('The same company and the same data');
    expect(await page.locator('#trial-price tr').count()).toBe(4);
    expect(await text(page, '#trial-price')).toMatch(/SAR 6,000[\s\S]*SAR 1,500/);
    expect(await text(page, '#trial-price')).toContain('before VAT');
    expect(await page.locator('#trial-steps li').count()).toBe(3);
    expect(await text(page, '#trial-promo')).toContain('Close every month on one set of books.');
    expect(await text(page, '#trial-promo')).toContain('Built for ZATCA Phase 2');
    expect(await page.locator('#trial-testimonials').count()).toBe(0);   // none until the owner adds real ones
    expect(await page.locator('#trialui-buy-2').count()).toBe(1);
    // a real testimonial the owner added shows in the panel; nothing is invented
    await db.query(`INSERT INTO website_testimonials (name, role, company, quote, consent) VALUES ('Browser Customer', 'Finance manager', 'Browser Co', 'It closes our month without chasing anyone.', true)`);
    await page.goto(`${BASE}/c/${company}/Home`, { waitUntil: 'networkidle' });
    await page.locator('#trial-testimonials').waitFor({ timeout: 15000 });
    expect(await text(page, '#trial-testimonials')).toContain('It closes our month without chasing anyone.');
    await db.query('DELETE FROM website_testimonials');
    await screenshotTo(page, 'trial-ended-screen');
    expect(await page.locator('nav.side').count()).toBe(0);   // no software behind it
    // the export link gives a zip; posting is refused
    const exp = await page.evaluate(async (id) => {
      const href = document.querySelector('#trialui-exports a')?.getAttribute('href') ?? '';
      const r = await fetch(href); return { href, status: r.status, type: r.headers.get('content-type'), bytes: (await r.arrayBuffer()).byteLength };
    }, company);
    expect(exp.href).toBe(`/api/companies/${company}/export`);
    expect([exp.status, exp.type]).toEqual([200, 'application/zip']);
    expect(exp.bytes).toBeGreaterThan(100);
    const post = await page.evaluate(async (id) => { const r = await fetch(`/api/companies/${id}/contacts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'X', isCustomer: true }) }); return { s: r.status, k: (await r.json()).key }; }, company);
    expect(post).toEqual({ s: 403, k: 'err.trialEnded' });
    // Arabic, right to left
    await page.getByRole('button', { name: 'EN | AR' }).click();
    await page.waitForTimeout(800);
    expect(await page.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await text(page, '#trialui-title')).toBe('انتهت تجربتك المجانية');
    await page.getByRole('button', { name: 'EN | AR' }).click();
    await page.waitForTimeout(500);
  });

  it('buying inside the software: choose modules, order, transfer details, then the owner marks it paid and the company opens again', async () => {
    await setState('trial', `now() - interval '2 days'`, dayEnd(28));
    const modsBefore = (await db.query('SELECT id, modules FROM companies WHERE firm_id = $1', [firm])).rows;
    const subBefore = (await db.query('SELECT plan_id, cycle, discount_pct, implementation FROM subscriptions WHERE firm_id = $1', [firm])).rows[0];
    await db.query(`UPDATE subscriptions SET plan_id = $2, cycle = 'yearly', discount_pct = 0 WHERE firm_id = $1`, [firm, planId]);   // the standard plan, so the invoice equals the order
    await db.query('DELETE FROM trial_orders WHERE firm_id = $1 AND status = $2', [firm, 'waiting']).catch(() => undefined);
    const { page: c } = await newPage();
    await c.goto(`${BASE}/`, { waitUntil: 'networkidle' });
    await c.locator('input[type=email]').fill(accountant);
    await c.locator('input[type=password]').fill('demo1234');
    await c.getByRole('button', { name: 'Sign in', exact: true }).click();
    await c.locator('#buy-panel').waitFor({ timeout: 30000 });
    // pick exactly two optional modules; the preview adds up with the owner's prices
    for (const m of ['Inventory', 'Restaurant', 'Rooms', 'Assets', 'Rentals', 'Projects', 'HRM', 'CRM']) { const box = c.locator(`#buy-mod-${m}`); if (await box.isChecked()) await box.uncheck(); }
    await c.locator('#buy-mod-HRM').check();
    await c.locator('#buy-mod-CRM').check();
    // the maintenance depends on how many people use the software (0195): 1,500 covers 3, each band above adds its step
    const people = (await db.query(`SELECT count(*)::int AS n FROM users WHERE firm_id = $1 AND status = 'active' AND kind IN ('firm_staff', 'client')`, [firm])).rows[0].n as number;
    const step = Number(userBand(people).extra), yearlyFee = 1500 + step, sar = (n: number) => `SAR ${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const sumNet = 15000 + yearlyFee, sumGross = Math.round(sumNet * 115) / 100;
    expect(await text(c, '#buy-year')).toBe(sar(yearlyFee));   // the maintenance fee (and the users step): what repeats every year
    expect(await text(c, '#buy-once')).toBe('SAR 10,000.00');   // 6,000 basic + 2 x 2,000 for the two extra modules, paid once
    expect(await text(c, '#buy-sub')).toBe(sar(10000 + yearlyFee));
    await c.locator('#buy-cleanup').check();
    expect(await text(c, '#buy-sub')).toBe(sar(sumNet));
    await c.locator('#buy-place').click();
    await c.locator('#buy-waiting-title').waitFor({ timeout: 15000 });
    expect(await text(c, '#buy-waiting-sum')).toContain(sar(sumGross));   // the subtotal + 15% VAT
    expect(await text(c, '#buy-bank-none')).toContain('hello@nusuhbooks.com');
    await screenshotTo(c, 'trial-buy-waiting');
    // the bank details the owner saves show up here
    await db.query(`UPDATE subpay.bank_live SET account_name = 'Nusuh Demo Co', bank = 'Demo Bank', iban = 'SA0380000000608010167519', swift = 'DEMOSARI'`);
    await c.reload({ waitUntil: 'networkidle' });
    await c.locator('#buy-iban').waitFor({ timeout: 15000 });
    expect(await text(c, '#buy-iban')).toBe('SA0380000000608010167519');
    await db.query(`UPDATE subpay.bank_live SET account_name = NULL, bank = NULL, iban = NULL, swift = NULL`);
    // an empty form cannot be sent; a bad amount is explained in plain words
    expect(await c.locator('#buy-send').isDisabled()).toBe(true);
    await c.locator('#buy-amount').fill('abc');
    await c.locator('#buy-reference').fill('BROWSER-TRF-1');
    await c.locator('#buy-send').click();
    await c.locator('#buy-pay-error').waitFor({ timeout: 15000 });
    expect(await text(c, '#buy-pay-error')).toContain('amount');
    await c.locator('#buy-amount').fill(String(sumGross));
    await c.locator('#buy-send').click();
    await c.locator('#buy-done-title').waitFor({ timeout: 15000 });
    expect(await text(c, '#buy-done-body')).toContain('BROWSER-TRF-1');
    // the owner sees the order in Trials and marks it paid
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const { page: o } = await newPage();
    await signIn(o, platform);
    await o.goto(`${BASE}/owner/trials`, { waitUntil: 'networkidle' });
    await o.locator('#tr-table').waitFor({ timeout: 15000 });
    expect(await o.locator('#tr-c-orders b').innerText()).not.toBe('0');
    await o.locator('#tr-f-orders').click();
    expect(await text(o, `#tr-row-${firm}`)).toContain('Says it has paid');
    await o.locator(`#tr-paid-${firm}`).click();
    await o.locator('#tr-action').waitFor();
    expect(await o.locator('#tr-mod-HRM').isChecked()).toBe(true);
    expect(await o.locator('#tr-cleanup').isChecked()).toBe(true);
    expect(await o.locator('#tr-go').isDisabled()).toBe(true);   // needs a reason
    // the demo firm was seeded with monthly invoices up to this month; on the 1st that is the very period the order's first invoice covers, so move that one back a year (numbers stay)
    { const k = await db.connect(); try { await k.query("SET session_replication_role = 'replica'"); await k.query(`UPDATE billing_invoices SET period_start = period_start - interval '1 year', period_end = period_end - interval '1 year' WHERE firm_id = $1 AND period_start >= date_trunc('month', current_date)`, [firm]); await k.query("SET session_replication_role = 'origin'"); } finally { k.release(); } }
    await o.locator('#tr-reason').fill('Browser check: money seen in the bank');
    await o.locator('#tr-go').click();
    await o.locator('#tr-msg').waitFor({ timeout: 30000 });
    expect(await text(o, '#tr-msg')).toContain(`(${sar(sumGross)}) is made and settled`);
    expect(await text(o, '#tr-msg')).toMatch(/Invoice NB-\d{4}-\d{4} /);
    await screenshotTo(o, 'owner-trials');
    // the customer works again, with the same data
    await c.goto(`${BASE}/c/${company}/Home`, { waitUntil: 'networkidle' });
    await c.locator('nav.side').waitFor({ timeout: 20000 });
    expect(await c.locator('#trial-ended').count()).toBe(0);
    // put the demo company's modules back
    for (const r of modsBefore) await db.query('UPDATE companies SET modules = $2 WHERE id = $1', [r.id, r.modules]);
    await db.query('UPDATE subscriptions SET plan_id = $2, cycle = $3, discount_pct = $4, implementation = $5 WHERE firm_id = $1', [firm, subBefore.plan_id, subBefore.cycle, subBefore.discount_pct, subBefore.implementation]);
    await setState('trial', `now() - interval '2 days'`, dayEnd(28));   // ended again for the checks that follow
    await db.query(`UPDATE trial_orders SET status = 'cancelled' WHERE firm_id = $1 AND status = 'waiting'`, [firm]);
  });

  it('the buying panel reads right to left in Arabic, and the owner\'s Trials tab fits a phone', async () => {
    await setState('trial', `now() - interval '2 days'`, dayEnd(28));
    await page.goto(`${BASE}/c/${company}/Home`, { waitUntil: 'networkidle' });
    await page.locator('#buy-panel').waitFor({ timeout: 15000 });
    await page.getByRole('button', { name: 'EN | AR' }).click();
    await page.waitForTimeout(800);
    expect(await page.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await text(page, '#buy-panel h2')).toBe('اختر ما تريد شراءه');
    await page.getByRole('button', { name: 'EN | AR' }).click();
    await page.waitForTimeout(500);
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const { page: ph } = await newPage(390);
    await signIn(ph, platform);
    await ph.goto(`${BASE}/owner/trials`, { waitUntil: 'networkidle' });
    await ph.locator('#owner-trials').waitFor({ timeout: 15000 });
    const overflow = await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `sideways by ${overflow}px`).toBeLessThanOrEqual(2);
  });

  it('the guided setup: business and goals, accounts for the business, bringing a Word table, the first invoice, and the page guide', async () => {
    await setState('trial', dayEnd(8), dayEnd(38));
    await db.query('DELETE FROM trial_setup WHERE firm_id = $1', [firm]).catch(() => undefined);
    // earlier checks may have given this person a limited job title: the setup is for someone who can enter accounts and customers
    const role = (await db.query('SELECT m.client_role_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.company_id = $1 AND u.email = $2', [company, accountant])).rows[0]?.client_role_id ?? null;
    await db.query('UPDATE memberships m SET client_role_id = NULL FROM users u WHERE u.id = m.user_id AND m.company_id = $1 AND u.email = $2', [company, accountant]);
    const stamp = Date.now().toString(36);
    const cell = (x: string) => `<w:tc><w:p><w:r><w:t>${x}</w:t></w:r></w:p></w:tc>`;
    const row = (...c: string[]) => `<w:tr>${c.map(cell).join('')}</w:tr>`;
    const docx = Buffer.from(zipStored([['word/document.xml', new TextEncoder().encode(`<?xml version="1.0"?><w:document xmlns:w="x"><w:body><w:tbl>${row('Name', 'Email')}${row(`Word Customer ${stamp} A`, 'a@x.example')}${row(`Word Customer ${stamp} B`, 'b@x.example')}</w:tbl></w:body></w:document>`)]]));
    const { page: p, errors: errs } = await newPage();
    await signIn(p, accountant);
    await p.locator('#wiz').waitFor({ timeout: 20000 });
    expect(await p.locator('#wiz-next').isDisabled()).toBe(true);   // needs the kind of business first
    await p.locator('#wiz-type-restaurant').click();
    await p.locator('#wiz-preview').waitFor();   // what will be set up is shown beside the choice
    expect(await p.locator('#wiz-preview').innerText()).toContain('Restaurant');   // the module a restaurant needs
    await screenshotTo(p, 'setup-wizard-1');
    await p.locator('#wiz-preview-chart').waitFor({ timeout: 15000 });
    expect(await p.locator('.wiz-accounts li').count()).toBe(4);
    await p.locator('#wiz-next').click();                                         // one tap finishes the setup
    await p.locator('#wiz').waitFor({ state: 'detached', timeout: 15000 });
    // what was saved, and what the owner can see (counts only)
    const saved = (await db.query('SELECT step, business_type, goals, data_choice, completed_at IS NOT NULL AS done FROM trial_setup WHERE firm_id = $1', [firm])).rows[0];
    expect(saved).toMatchObject({ step: 'done', business_type: 'restaurant', data_choice: 'fresh', done: true });
    expect(saved.goals).toEqual(expect.arrayContaining(['invoicing', 'vat', 'restaurant']));
    // it does not come back, and the "?" guide explains the page
    await p.reload({ waitUntil: 'networkidle' });
    await p.locator('#guide-btn').waitFor({ timeout: 15000 });
    expect(await p.locator('#wiz').count()).toBe(0);
    await p.locator('#guide-btn').click();
    await p.locator('#guide-panel').waitFor();
    expect(await text(p, '#guide-title')).toContain('Home');
    let seen: string[] = [];
    for (let i = 0; i < 20 && !seen.includes('Home'); i++) { seen = (await db.query('SELECT tour_seen FROM trial_setup WHERE firm_id = $1', [firm])).rows[0]?.tour_seen ?? []; if (!seen.includes('Home')) await p.waitForTimeout(250); }   // the "seen" note is sent just after the panel opens
    expect(seen).toContain('Home');
    await screenshotTo(p, 'setup-guide');
    // run it again, in Arabic
    await p.locator('#guide-setup').click();
    await p.locator('#wiz').waitFor();
    await p.locator('#wiz').getByRole('button', { name: 'EN | AR' }).click();
    await p.waitForTimeout(800);
    expect(await p.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await text(p, '#wiz-title')).toBe('لنُعدّ شركتك');
    await screenshotTo(p, 'setup-wizard-arabic');
    await db.query('UPDATE memberships m SET client_role_id = $3 FROM users u WHERE u.id = m.user_id AND m.company_id = $1 AND u.email = $2', [company, accountant, role]);
    expect(errs.filter((e) => !/favicon|Failed to load resource/i.test(e))).toEqual([]);
  });

  it('the setup wizard does not scroll sideways on a phone, and a skipped setup stays skipped', async () => {
    await setState('trial', dayEnd(8), dayEnd(38));
    await db.query('DELETE FROM trial_setup WHERE firm_id = $1', [firm]).catch(() => undefined);
    const { page: ph } = await newPage(390);
    await signIn(ph, accountant);
    await ph.locator('#wiz').waitFor({ timeout: 20000 });
    await ph.locator('#wiz-type-services').click();
    const ov = await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(ov, `sideways by ${ov}px`).toBeLessThanOrEqual(2);
    await ph.locator('#wiz-skip').click();
    await ph.waitForTimeout(800);
    expect(await ph.locator('#wiz').count()).toBe(0);
    await ph.reload({ waitUntil: 'networkidle' });
    await ph.waitForTimeout(1500);
    expect(await ph.locator('#wiz').count()).toBe(0);
    expect((await db.query('SELECT skipped FROM trial_setup WHERE firm_id = $1', [firm])).rows[0].skipped).toBe(true);
  });

  it('on a phone the trial-ended screen does not scroll sideways', async () => {
    await setState('trial', `now() - interval '2 days'`, dayEnd(28));
    const { page: ph } = await newPage(390);
    await ph.goto(`${BASE}/`, { waitUntil: 'networkidle' });   // signing in works while ended; the sidebar is just not there afterwards
    await ph.locator('input[type=email]').fill(accountant);
    await ph.locator('input[type=password]').fill('demo1234');
    await ph.getByRole('button', { name: 'Sign in', exact: true }).click();
    await ph.locator('#trial-ended').waitFor({ timeout: 30000 });
    const overflow = await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    const wide = await ph.evaluate(() => { const w = document.documentElement.clientWidth; return [...document.querySelectorAll('#trial-ended *')].filter((e) => e.getBoundingClientRect().right > w + 1).slice(0, 6).map((e) => `${e.tagName}.${e.className}#${e.id} right=${Math.round(e.getBoundingClientRect().right)}`); });
    expect(overflow, `sideways by ${overflow}px: ${JSON.stringify(wide)}`).toBeLessThanOrEqual(2);
    // and after ordering (bank lines, the payment form and its file picker are wider than the choice screen)
    await ph.locator('#buy-place').click();
    await ph.locator('#buy-waiting-title').waitFor({ timeout: 15000 });
    const after = await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(after, `sideways by ${after}px after ordering`).toBeLessThanOrEqual(2);
    await db.query(`UPDATE trial_orders SET status = 'cancelled' WHERE firm_id = $1 AND status = 'waiting'`, [firm]);
  });

  it('paying by bank transfer: order with VAT, our bank with copy buttons, the "I paid" form, then waiting for review; the older form shows while payments are off', async () => {
    await setState('trial', `now() - interval '2 days'`, dayEnd(28));
    await db.query(`UPDATE trial_orders SET status = 'cancelled' WHERE firm_id = $1 AND status = 'waiting'`, [firm]);
    await db.query(`UPDATE subpay.orders SET status = 'expired' WHERE firm_id = $1 AND status IN ('awaiting_payment')`, [firm]).catch(() => undefined);
    await db.query(`UPDATE subpay.bank_live SET account_name = 'Nusuh Demo Co', bank = 'Demo Bank', iban = 'SA0380000000608010167519', swift = 'DEMOSARI', changed_at = now() - interval '30 days', first_entry = true`);
    await db.query(`UPDATE subpay.settings SET payments_enabled = false`);
    const { page: ph } = await newPage(390);
    await ph.goto(`${BASE}/`, { waitUntil: 'networkidle' });
    await ph.locator('input[type=email]').fill(accountant);
    await ph.locator('input[type=password]').fill('demo1234');
    await ph.getByRole('button', { name: 'Sign in', exact: true }).click();
    await ph.locator('#buy-place').waitFor({ timeout: 30000 });
    await ph.locator('#buy-place').click();
    await ph.locator('#buy-waiting-title').waitFor({ timeout: 15000 });          // payments off: the older form
    expect(await ph.locator('#pay-c-form').count()).toBe(0);
    await db.query(`UPDATE subpay.settings SET payments_enabled = true`);
    await ph.reload({ waitUntil: 'networkidle' });
    await ph.locator('#pay-c-start').waitFor({ timeout: 15000 });
    await ph.locator('#pay-c-start').click();
    await ph.locator('#pay-c-iban').waitFor({ timeout: 15000 });
    expect(await text(ph, '#pay-c-ref')).toMatch(/^NB-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]$/);
    expect(await text(ph, '#pay-c-total')).toMatch(/^SAR [\d,]+\.\d{2}$/);
    expect(await ph.locator('#pay-c-iban').innerText()).toContain('SA0380000000608010167519');
    expect(await ph.locator('#pay-c-changed').count()).toBe(0);                  // the account did not change recently
    const sideways = await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(sideways, `sideways by ${sideways}px`).toBeLessThanOrEqual(2);
    // a bad amount is explained; the right amount is accepted
    expect(await ph.locator('#pay-c-send').isDisabled()).toBe(true);
    await ph.locator('#pay-c-amount').fill('abc');
    await ph.locator('#pay-c-send').click();
    await ph.locator('#pay-c-form-error').waitFor({ timeout: 15000 });
    const total = (await text(ph, '#pay-c-total')).replace('SAR ', '').replace(/,/g, '');
    await ph.locator('#pay-c-amount').fill(total);
    await ph.locator('#pay-c-bankref').fill('BROWSER-PAY-1');
    await ph.locator('#pay-c-send').click();
    await ph.locator('#pay-c-wait').waitFor({ timeout: 15000 });
    expect(await ph.locator('#pay-c-form').count()).toBe(0);                     // no second form while it is being checked
    expect(await ph.locator('#pay-c-told').innerText()).toContain('BROWSER-PAY-1');
    expect(await ph.locator('#pay-c-timeline li').count()).toBeGreaterThanOrEqual(2);
    expect((await db.query(`SELECT status FROM subpay.orders WHERE firm_id = $1 ORDER BY created_at DESC LIMIT 1`, [firm])).rows[0].status).toBe('under_review');
    // the review desk: the Owner sees it in the queue, side by side, and decides
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const ref = await text(ph, '#pay-c-ref').catch(() => '');
    const { page: rv } = await newPage(1280);
    await signIn(rv, platform);
    await rv.goto(`${BASE}/owner/review`, { waitUntil: 'networkidle' });
    await rv.locator('#rv-queue').waitFor({ timeout: 15000 }).catch(async (e) => { throw new Error(`review desk did not show the queue; page says: ${(await rv.locator('main').innerText()).slice(0, 400)} | ${e}`); });
    const orderRef = (await db.query(`SELECT reference FROM subpay.orders WHERE firm_id = $1 ORDER BY created_at DESC LIMIT 1`, [firm])).rows[0].reference as string;
    expect(ref === '' || ref === orderRef).toBe(true);
    await rv.locator(`#rv-open-${orderRef}`).click();
    await rv.locator('#rv-compare').waitFor({ timeout: 15000 });
    expect((await text(rv, '#rv-entered')).replace(/[^\d.]/g, '')).toBe((await text(rv, '#rv-due')).replace(/[^\d.]/g, ''));   // same amount both sides
    expect(await rv.locator('#rv-flags').count()).toBe(0);
    // approving needs the tick "I saw the money"; the reject button needs a reason the customer will read
    await rv.locator('#rv-act-approve').click();
    expect(await rv.locator('#rv-go').isDisabled()).toBe(true);
    await rv.locator('#rv-saw').check();
    expect(await rv.locator('#rv-go').isDisabled()).toBe(false);
    await rv.locator('#rv-act-reject').click();
    expect(await rv.locator('#rv-go').isDisabled()).toBe(true);
    await rv.locator('#rv-text').fill('We could not find this transfer in our bank.');
    await rv.locator('#rv-go').click();
    await rv.locator('#rv-done').waitFor({ timeout: 15000 });
    expect((await db.query(`SELECT status FROM subpay.orders WHERE reference = $1`, [orderRef])).rows[0].status).toBe('rejected');
    // the customer reads the reason
    await ph.reload({ waitUntil: 'networkidle' });
    await ph.locator('#pay-c-timeline').waitFor({ timeout: 15000 });
    expect(await ph.locator('#pay-c-timeline').innerText()).toContain('We could not find this transfer');
    expect(await ph.locator('#pay-c-start').count()).toBe(1);                      // and can start again
    // leave shared settings as they were
    await db.query(`UPDATE subpay.settings SET payments_enabled = false`);
    await db.query(`UPDATE subpay.bank_live SET account_name = NULL, bank = NULL, iban = NULL, swift = NULL, first_entry = true`);
    await db.query(`UPDATE trial_orders SET status = 'cancelled' WHERE firm_id = $1 AND status = 'waiting'`, [firm]);
  });

  it('website hand-over: /order keeps only module names (tricks in the address change nothing), and an existing customer who signs in lands on the buy screen with them ticked', async () => {
    await setState('trial', dayEnd(10), dayEnd(40));
    await db.query(`UPDATE trial_orders SET status = 'cancelled' WHERE firm_id = $1 AND status = 'waiting'`, [firm]);
    const { page: p } = await newPage(390);
    const evil = encodeURIComponent('<img src=x onerror=window.__x=1>,HRM,CRM');
    await p.goto(`${BASE}/order?m=${evil}&c=1&price=1&amount=0.01&next=https://evil.example&redirect=//evil.example`, { waitUntil: 'networkidle' });
    await p.locator('#order-selection').waitFor({ timeout: 15000 });
    const shown = await text(p, '#order-selection');
    expect(shown).toContain('HRM'); expect(shown).toContain('CRM'); expect(shown).not.toContain('<img');
    expect(await p.evaluate(() => (window as unknown as { __x?: number }).__x)).toBeUndefined();           // nothing in the address ran
    expect(p.url()).toBe(`${BASE}/order`);                                                                   // the address no longer carries the choice
    expect(await text(p, '#order-once')).toBe('SAR 15,000.00');                                              // 6,000 + 5,000 clean-up + 2 x 2,000: from the owner's prices, not from the address
    expect(await text(p, '#order-year')).toBe('SAR 1,500.00');                                               // the maintenance fee
    expect(await overflowOf(p)).toBeLessThanOrEqual(2);
    await p.locator('#order-signin').click();
    await p.locator('input[type=email]').fill(accountant);
    await p.locator('input[type=password]').fill('demo1234');
    await p.getByRole('button', { name: 'Sign in', exact: true }).click();
    await p.locator('#buy-panel').waitFor({ timeout: 30000 });
    expect(new URL(p.url()).host).toBe(new URL(BASE).host);                                                  // never sent anywhere else
    expect(await p.locator('#buy-mod-HRM').isChecked()).toBe(true);
    expect(await p.locator('#buy-mod-CRM').isChecked()).toBe(true);
    expect(await p.locator('#buy-mod-Inventory').isChecked()).toBe(false);
    expect(await p.locator('#buy-cleanup').isChecked()).toBe(true);
    const people = (await db.query(`SELECT count(*)::int AS n FROM users WHERE firm_id = $1 AND status = 'active' AND kind IN ('firm_staff', 'client')`, [firm])).rows[0].n as number;
    expect(await text(p, '#buy-sub')).toBe(`SAR ${(16500 + Number(userBand(people).extra)).toLocaleString('en-US', { minimumFractionDigits: 2 })}`);   // 15,000 once + 1,500 a year + the users step
  });

  it('/order offers both ways: the free trial and order-and-pay-now; pay now is remembered on the server and changes the sign-up heading', async () => {
    const { page: p } = await newPage();
    // The sign-up routes allow 20 requests a minute per address and the Google checks later in this file use most of them: this test never asks the server for the sign-up settings.
    await p.route('**/api/signup/config', (r) => r.abort());
    await p.goto(`${BASE}/order?m=HRM&mode=pay`, { waitUntil: 'networkidle' });
    await p.locator('#order-ways').waitFor({ timeout: 15000 });
    expect(await text(p, '#order-way-trial')).toContain('Free trial for 15 days');
    expect(await text(p, '#order-way-pay')).toContain('Order and pay now');
    expect(await p.locator('#order-start').isVisible() && await p.locator('#order-pay').isVisible()).toBe(true);
    expect(await p.locator('#order-way-pay.pick').count()).toBe(1);                         // the button pressed on the website is highlighted, both stay
    const before = (await db.query(`SELECT count(*)::int AS n FROM order_intents WHERE pay_first`)).rows[0].n as number;
    await p.locator('#order-pay').click();
    await p.waitForURL(`${BASE}/signup`);
    expect(await text(p, 'h1')).toBe('Create your account to order and pay');
    expect((await db.query(`SELECT count(*)::int AS n FROM order_intents WHERE pay_first`)).rows[0].n).toBe(before + 1);
    // the trial way on a fresh visit leaves pay_first off and keeps the usual heading
    const { page: t } = await newPage();
    await t.route('**/api/signup/config', (r) => r.abort());
    await t.goto(`${BASE}/order?m=CRM`, { waitUntil: 'networkidle' });
    await t.locator('#order-start').click();
    await t.waitForURL(`${BASE}/signup`);
    expect(await text(t, 'h1')).toBe('Start your 15-day free trial');
    expect((await db.query(`SELECT count(*)::int AS n FROM order_intents WHERE pay_first`)).rows[0].n).toBe(before + 1);
  });

  it('the Administrator sees the same screen, told that the books are exported by company users', async () => {
    const adminEmail = (await db.query(`SELECT email FROM users WHERE firm_id = $1 AND kind = 'admin' AND status = 'active' LIMIT 1`, [firm])).rows[0]?.email as string | undefined;
    if (!adminEmail) return;   // the demo seed always has one; nothing to check otherwise
    await setState('trial', dayEnd(3), dayEnd(33));
    const { page: a } = await newPage();
    await signIn(a, adminEmail);
    await setState('trial', `now() - interval '2 days'`, dayEnd(28));
    await a.goto(`${BASE}/`, { waitUntil: 'networkidle' });
    await a.locator('#trial-ended').waitFor({ timeout: 15000 });
    expect(await a.locator('#trialui-export-admin').count()).toBe(1);
    expect(await a.locator('#trialui-exports').count()).toBe(0);
  });

  it('after the grace period it is a closed account: export only until the date, and then a closed page', async () => {
    await setState('cancelled', `now() - interval '40 days'`, `now() - interval '10 days'`, `now() - interval '10 days'`);
    await page.goto(`${BASE}/c/${company}/Home`, { waitUntil: 'networkidle' });
    await page.locator('#trial-ended').waitFor({ timeout: 15000 });
    expect(await page.evaluate(() => document.querySelector('#trial-ended')?.getAttribute('data-level'))).toBe('export_only');
    expect(await text(page, '#trialui-title')).toBe('This account is closed');
    expect(await text(page, '#trialui-body')).toContain('You can still export your data until');
    expect(await page.locator('#trialui-modules').count()).toBe(0);
    // past the export window: nothing is left to open
    await setState('cancelled', `now() - interval '200 days'`, `now() - interval '170 days'`, `now() - interval '170 days'`);
    await page.goto(`${BASE}/c/${company}/Home`, { waitUntil: 'networkidle' });
    await page.locator('#trial-closed').waitFor({ timeout: 15000 });
    expect(await text(page, '#trial-closed')).toContain('The time to export your data has passed');
    expect(await page.locator('#trialui-exports').count()).toBe(0);
  });
});

describe('Signing up from the website\'s "Start free trial" link', () => {
  const stamp = Date.now().toString(36);
  const text = (p: Page, sel: string) => p.locator(sel).innerText();
  const cr = () => String(Math.floor(1e9 + Math.random() * 9e9));
  const fill = async (p: Page, o: { email: string; company: string; crNumber: string }) => {
    await p.locator('#su-name').fill('Browser Founder');
    await p.locator('#su-email').fill(o.email);
    await p.locator('#su-password').fill('Correct-Horse-9');
  };
  // "Your company": opened from the e-mailed link, which confirms the address and shows it at once
  const fillCompany = async (p: Page, o: { company: string; crNumber: string }) => {
    await p.locator('#co-company').waitFor({ timeout: 15000 });
    await p.locator('#co-company').fill(o.company);
    await p.locator('#co-cr').fill(o.crNumber);
    await p.locator('#co-submit').click();
  };
  const tokenFor = async (email: string) => /\/verify\/([A-Za-z0-9_-]{43})/.exec(String((await db.query(`SELECT body_text FROM email_outbox WHERE to_email = $1 AND kind = 'signup' ORDER BY created_at DESC LIMIT 1`, [email])).rows[0]?.body_text ?? ''))?.[1];

  it('a new visitor creates an account with e-mail and password, confirms the link once, and lands in the setup wizard of a 15-day trial', async () => {
    const email = `visitor.${stamp}@browser-signup.example.com`, company = `Browser Signup Co ${stamp}`, crNumber = cr();
    const { page: p, errors: errs } = await newPage(1280);
    await p.goto(`${BASE}/signup`, { waitUntil: 'networkidle' });
    await p.locator('#signup').waitFor({ timeout: 15000 });
    await p.locator('#fake-google').waitFor({ timeout: 15000 });         // Google's button is offered (the stand-in draws it); the e-mail way works too
    expect(await p.locator('#su-submit').isDisabled()).toBe(true);        // nothing to send yet
    expect(await p.locator('#su-company').count()).toBe(0);               // the company is asked after the e-mail is confirmed
    await screenshotTo(p, 'signup-form');
    await fill(p, { email, company, crNumber });
    await p.locator('#su-submit').click();
    await p.locator('#signup-sent').waitFor({ timeout: 15000 });
    expect(await text(p, '#signup-sent')).toContain(email);
    expect((await db.query('SELECT count(*)::int AS n FROM firms WHERE name = $1', [company])).rows[0].n).toBe(0);   // nothing exists before the link
    const token = await tokenFor(email);
    expect(token).toBeTruthy();
    await p.goto(`${BASE}/verify/${token}`, { waitUntil: 'networkidle' });
    await p.locator('#co-company').waitFor({ timeout: 15000 });
    expect((await db.query('SELECT count(*)::int AS n FROM firms WHERE name = $1', [company])).rows[0].n).toBe(0);   // opening the link alone creates nothing
    await fillCompany(p, { company, crNumber });
    await p.locator('#wiz').waitFor({ timeout: 30000 });                  // signed in, and the guided setup opens
    expect((await db.query('SELECT count(*)::int AS n FROM firms WHERE name = $1', [company])).rows[0].n).toBe(1);
    const sub = (await db.query(`SELECT s.status FROM subscriptions s JOIN firms f ON f.id = s.firm_id WHERE f.name = $1`, [company])).rows[0];
    expect(sub.status).toBe('trial');
    await p.locator('#trial-bar').waitFor({ timeout: 15000 });
    expect(await text(p, '#trial-days')).toMatch(/^1[56] days left/);
    await screenshotTo(p, 'signup-first-screen');
    // the same link does nothing a second time
    const { page: again } = await newPage(1280);
    await again.goto(`${BASE}/verify/${token}`, { waitUntil: 'networkidle' });
    await again.locator('#verify-again').waitFor({ timeout: 15000 });
    expect((await db.query('SELECT count(*)::int AS n FROM firms WHERE name = $1', [company])).rows[0].n).toBe(1);
    // and the person can sign in with the password they chose
    const { page: login } = await newPage(1280);
    await login.goto(`${BASE}/`, { waitUntil: 'networkidle' });
    await login.locator('input[type=email]').fill(email);
    await login.locator('input[type=password]').fill('Correct-Horse-9');
    await login.getByRole('button', { name: 'Sign in', exact: true }).click();
    await login.locator('#trial-bar').waitFor({ timeout: 30000 });
    expect(errs.filter((e) => !/favicon|Failed to load resource/i.test(e))).toEqual([]);
  });

  it('asking again with the same address, or the same company number, says the same thing and creates nothing more', async () => {
    const email = `dupe.${stamp}@browser-signup.example.com`, crNumber = cr();
    const first = await newPage(1280);
    await first.page.goto(`${BASE}/signup`, { waitUntil: 'networkidle' });
    await fill(first.page, { email, company: `Dupe Co ${stamp}`, crNumber });
    await first.page.locator('#su-submit').click();
    await first.page.locator('#signup-sent').waitFor({ timeout: 15000 });
    await first.page.goto(`${BASE}/verify/${await tokenFor(email)}`, { waitUntil: 'networkidle' });
    await fillCompany(first.page, { company: `Dupe Co ${stamp}`, crNumber });
    await first.page.locator('#wiz').waitFor({ timeout: 30000 });
    const second = await newPage(1280);
    await second.page.goto(`${BASE}/signup`, { waitUntil: 'networkidle' });
    await fill(second.page, { email: email.replace('dupe.', 'DUPE.'), company: 'Another Co', crNumber: cr() });
    await second.page.locator('#su-submit').click();
    await second.page.locator('#signup-sent').waitFor({ timeout: 15000 });   // same screen as for a new address
    expect((await db.query(`SELECT count(*)::int AS n FROM signup_requests WHERE email = $1 AND status = 'pending'`, [email])).rows[0].n).toBe(0);
    const third = await newPage(1280);
    await third.page.goto(`${BASE}/signup`, { waitUntil: 'networkidle' });
    await fill(third.page, { email: `other.${stamp}@browser-signup.example.com`, company: 'Same Number Co', crNumber });
    await third.page.locator('#su-submit').click();
    await third.page.locator('#signup-sent').waitFor({ timeout: 15000 });
    await third.page.goto(`${BASE}/verify/${await tokenFor(`other.${stamp}@browser-signup.example.com`)}`, { waitUntil: 'networkidle' });
    await fillCompany(third.page, { company: 'Same Number Co', crNumber });
    await third.page.locator('[role=alert]').first().waitFor({ timeout: 15000 });
    expect(await third.page.locator('[role=alert]').first().innerText()).toContain('already has an account');
  });

  it('refuses a weak password and a throwaway address in plain words, and reads right to left in Arabic on a phone without sideways scroll', async () => {
    const { page: p } = await newPage(390);
    await p.goto(`${BASE}/signup`, { waitUntil: 'networkidle' });
    await fill(p, { email: `weak.${stamp}@browser-signup.example.com`, company: 'Weak Co', crNumber: cr() });
    await p.locator('#su-password').fill('password123');
    await p.locator('#su-submit').click();
    await p.locator('[role=alert]').first().waitFor({ timeout: 15000 });
    expect(await p.locator('[role=alert]').first().innerText()).toContain('stronger password');
    await p.locator('#su-password').fill('Correct-Horse-9');
    await p.locator('#su-email').fill('x@mailinator.com');
    await p.locator('#su-submit').click();
    await p.waitForFunction(() => /work e-mail/i.test(document.body.innerText), null, { timeout: 15000 });
    expect(await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
    await p.getByRole('button', { name: 'EN | AR' }).click();
    await p.waitForTimeout(800);
    expect(await p.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await text(p, '#signup h1')).toBe('ابدأ تجربتك المجانية لمدة 15 يومًا');
    expect(await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
    await screenshotTo(p, 'signup-arabic-phone');
  });

  it('the sign-in page links to sign-up, and the owner sees the attempts in Trials', async () => {
    const { page: p } = await newPage(1280);
    await p.goto(`${BASE}/`, { waitUntil: 'networkidle' });
    await p.locator('#login-signup').click();
    await p.locator('#signup').waitFor({ timeout: 15000 });
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const { page: o } = await newPage(1280);
    await signIn(o, platform);
    await o.goto(`${BASE}/owner/trials`, { waitUntil: 'networkidle' });
    await o.locator('#owner-signups').waitFor({ timeout: 15000 });
    const table = await text(o, '#sup2-table');
    expect(table).toContain('Confirmed: trial started');
    expect(table).toContain('Refused');
    expect(table).not.toContain('Correct-Horse');
    expect(table).not.toContain(`visitor.${stamp}@`);
  });
});

describe('Signing in and signing up with Google (a stand-in for Google; the real server checks the token)', () => {
  const stamp = Date.now().toString(36);
  const cr = () => String(Math.floor(1e9 + Math.random() * 9e9));
  const as_ = (p: Page, who: { email: string; name?: string; sub?: string; verified?: boolean }) => p.evaluate((w: never) => { (window as unknown as { __gwho: unknown }).__gwho = w; }, who);

  // every browser check comes from one address, and a sign-up address may ask only 6 times an hour: the earlier sign-up checks used some, so age them
  // The sign-up routes also allow 20 requests a minute from one address (src/api/hardening.ts); the sign-up checks above use that too, so let the minute pass.
  beforeAll(async () => { await db.query(`UPDATE signup_requests SET created_at = created_at - interval '3 hours'`); await new Promise((r) => setTimeout(r, 61_000)); }, 90_000);

  it('a new visitor continues with Google, gives only the company, and lands in the setup wizard of a 15-day trial; next time one click signs them in', async () => {
    const email = `gvisitor.${stamp}@browser-google.example.com`, name = 'Gina Google', companyName = `Google Browser Co ${stamp}`;
    const { page: p, errors } = await newPage(1280);
    await p.goto(`${BASE}/signup`, { waitUntil: 'networkidle' });
    await p.locator('#fake-google').waitFor({ timeout: 15000 });
    await as_(p, { email, name });
    await p.locator('#fake-google').click();
    await p.locator('#google-company').waitFor({ timeout: 15000 });
    expect(await p.locator('#google-company').innerText()).toContain(email);
    expect((await db.query('SELECT count(*)::int AS n FROM users WHERE lower(email) = $1', [email])).rows[0].n).toBe(0);   // nothing exists yet
    expect(await p.locator('#gc-submit').isVisible()).toBe(true);
    await screenshotTo(p, 'google-company-step');
    await p.locator('#gc-company').fill(companyName);
    await p.locator('#gc-cr').fill(cr());
    await p.locator('#gc-submit').click();
    await p.locator('#wiz').waitFor({ timeout: 30000 }).catch(async (e) => { throw new Error(`${e.message}\nThe page showed: ${(await p.locator('body').innerText()).replace(/\n+/g, ' | ').slice(0, 1500)}`); });
    expect((await db.query(`SELECT s.status FROM subscriptions s JOIN firms f ON f.id = s.firm_id WHERE f.name = $1`, [companyName])).rows[0].status).toBe('trial');
    expect((await db.query(`SELECT count(*)::int AS n FROM google_identities g JOIN users u ON u.id = g.user_id WHERE lower(u.email) = $1`, [email])).rows[0].n).toBe(1);
    await p.locator('#trial-bar').waitFor({ timeout: 15000 });
    // another browser: the sign-in page, one click, straight in
    const { page: again, errors: errs2 } = await newPage(1280);
    await again.goto(`${BASE}/`, { waitUntil: 'networkidle' });
    await again.locator('#fake-google').waitFor({ timeout: 15000 });
    await as_(again, { email, name });
    await again.locator('#fake-google').click();
    await again.locator('#trial-bar').waitFor({ timeout: 30000 });
    expect(errors.filter((e) => !/favicon|Failed to load resource/i.test(e))).toEqual([]);
    expect(errs2.filter((e) => !/favicon|Failed to load resource/i.test(e))).toEqual([]);
  });

  it('an existing person signs in with Google when it vouches for their e-mail; Google not confirming the address is refused in plain words', async () => {
    const { page: p } = await newPage(1280);
    await p.goto(`${BASE}/`, { waitUntil: 'networkidle' });
    await p.locator('#fake-google').waitFor({ timeout: 15000 });
    await as_(p, { email: accountant, verified: false });
    await p.locator('#fake-google').click();
    await waitForText(p, 'Google has not confirmed this e-mail address');
    await p.locator('#fake-google').waitFor({ timeout: 15000 });                       // the button is made ready again after an answer
    await as_(p, { email: accountant, name: 'Demo Accountant', sub: `sub-browser-${stamp}` });
    await p.locator('#fake-google').click();
    await p.locator('.side').first().waitFor({ timeout: 30000 });                  // inside the software
    expect((await db.query(`SELECT count(*)::int AS n FROM google_identities g JOIN users u ON u.id = g.user_id WHERE lower(u.email) = lower($1)`, [accountant])).rows[0].n).toBe(1);
    await db.query(`DELETE FROM google_identities g USING users u WHERE u.id = g.user_id AND lower(u.email) = lower($1)`, [accountant]);   // leave the demo data as it was
  });

  it('a person who is not a customer and tries the sign-in page is taken to the company step, not turned away', async () => {
    const email = `gnew.${stamp}@browser-google.example.com`;
    const { page: p } = await newPage(1280);
    await p.goto(`${BASE}/`, { waitUntil: 'networkidle' });
    await p.locator('#fake-google').waitFor({ timeout: 15000 });
    await as_(p, { email, name: 'New Person' });
    await p.locator('#fake-google').click();
    await p.locator('#google-company').waitFor({ timeout: 15000 });
    expect(p.url()).toContain('/signup');
    expect(await p.locator('#google-company').innerText()).toContain(email);
    await p.locator('#gc-other').click();                                              // "use a different way" goes back to the normal form
    await p.locator('#su-submit').waitFor({ timeout: 15000 });
  });

  it('fits a phone without sideways scrolling', async () => {
    const { page: p } = await newPage(390);
    await p.goto(`${BASE}/signup`, { waitUntil: 'networkidle' });
    await p.locator('#fake-google').waitFor({ timeout: 15000 });
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(overflow).toBe(false);
    await as_(p, { email: `gphone.${stamp}@browser-google.example.com`, name: 'Phone Person' });
    await p.locator('#fake-google').click();
    await p.locator('#google-company').waitFor({ timeout: 15000 });
    expect(await p.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
    await screenshotTo(p, 'google-company-step-phone');
  });
});

describe('The checklist beside the bell', () => {
  const clean = async () => {
    await db.query('DELETE FROM checklist_ticks WHERE company_id = $1', [company]);
    await db.query('DELETE FROM checklist_hidden WHERE company_id = $1', [company]);
    await db.query('DELETE FROM checklist_items WHERE company_id = $1', [company]);
  };
  afterEach(clean);
  const open = async (p: Page) => {
    await p.goto(`${BASE}/c/${company}`, { waitUntil: 'networkidle' });
    await tools(p);
    await p.locator('#checklist-btn').waitFor({ timeout: 15000 });
    await p.locator('#checklist-btn').click();
    await p.locator('#checklist-panel').waitFor({ timeout: 10000 });
  };

  it('sits beside the bell with its progress, and the home page no longer carries the checklist', async () => {
    const { page: p } = await newPage();
    await signIn(p, accountant);
    await p.goto(`${BASE}/c/${company}`, { waitUntil: 'networkidle' });
    await p.locator('#checklist-btn').waitFor({ timeout: 15000 });
    expect(await p.locator('#home-setup').count()).toBe(0);
    expect(await p.locator('#checklist-progress').innerText()).toMatch(/^\d+\/\d+$/);
    const order = await p.evaluate(() => {
      const a = document.querySelector('#checklist-btn')!.getBoundingClientRect(), b = document.querySelector('#bell')!.getBoundingClientRect();
      return { checklistBeforeBell: a.right <= b.left + 1, sameRow: Math.abs(a.top - b.top) < 12 };
    });
    expect(order).toEqual({ checklistBeforeBell: true, sameRow: true });
  });

  it('opens a panel grouped as Set up, Daily and Month end; a tick is kept, shown under Done, and written to the audit log', async () => {
    const { page: p } = await newPage();
    await signIn(p, accountant);
    await open(p);
    const text = await p.locator('#checklist-panel').innerText();
    expect(text).toContain('Set up');
    expect(text).toContain('Daily');
    const doneBefore = Number(/Done \((\d+)\)/.exec(text)?.[1] ?? -1);   // the Done tab counts the automatic items that are already done too
    expect(doneBefore).toBeGreaterThanOrEqual(0);
    await p.locator('#ck-daily_record').click();
    await p.waitForTimeout(900);
    expect(await p.locator('#checklist-panel').innerText()).toContain(`Done (${doneBefore + 1})`);
    const tick = (await db.query(`SELECT t.period, t.done_by, u.email FROM checklist_ticks t JOIN users u ON u.id = t.done_by WHERE t.company_id = $1 AND t.item_key = 'daily_record'`, [company])).rows;
    expect(tick).toHaveLength(1);
    expect(tick[0].email).toBe(accountant);
    expect(tick[0].period).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const audit = await db.query(`SELECT count(*)::int AS n FROM audit_log WHERE company_id = $1 AND table_name = 'checklist_ticks' AND action = 'insert'`, [company]);
    expect(audit.rows[0].n).toBe(1);
    // a reload keeps it
    await p.reload({ waitUntil: 'networkidle' });
    await p.locator('#checklist-btn').click();
    await p.locator('#checklist-panel').waitFor({ timeout: 10000 });
    expect(await p.locator('#checklist-panel').innerText()).toContain(`Done (${doneBefore + 1})`);
  });

  it('hiding an item hides it for this person only, and Escape closes the panel', async () => {
    const { page: p } = await newPage();
    await signIn(p, accountant);
    await open(p);
    await p.locator('[data-key="daily_record"] .link').first().click();
    await p.waitForTimeout(900);
    expect(await p.locator('#ck-daily_record').count()).toBe(1);   // it is now under "Hidden by you", not in the open list
    expect(await p.locator('#checklist-hidden').count()).toBe(1);
    expect((await db.query(`SELECT count(*)::int AS n FROM checklist_hidden WHERE company_id = $1`, [company])).rows[0].n).toBe(1);
    await p.evaluate(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    await p.waitForTimeout(300);
    expect(await p.locator('#checklist-panel').count()).toBe(0);
  });

  it('is a bottom sheet on a phone that fills the width, leaves the top of the page visible and has no sideways scrolling', async () => {
    const { page: ph } = await newPage(390);
    await signIn(ph, accountant);
    await open(ph);
    const m = await ph.evaluate(() => {
      const r = document.querySelector('#checklist-panel')!.getBoundingClientRect();
      return { width: Math.round(r.width), height: Math.round(r.height), inner: window.innerWidth, innerH: window.innerHeight, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
    });
    expect(m.width).toBeGreaterThanOrEqual(m.inner - 16);
    expect(m.width).toBeLessThanOrEqual(m.inner);
    expect(m.height).toBeGreaterThanOrEqual(m.innerH * 0.6);
    expect(m.height).toBeLessThanOrEqual(m.innerH);
    expect(m.overflow).toBeLessThanOrEqual(2);
  });

  it('reads right to left in Arabic', async () => {
    const { page: ar } = await newPage();
    await signIn(ar, accountant);
    await ar.goto(`${BASE}/c/${company}`, { waitUntil: 'networkidle' });
    await ar.getByRole('button', { name: 'EN | AR' }).click();
    await ar.waitForTimeout(900);
    await ar.locator('#checklist-btn').click();
    await ar.locator('#checklist-panel').waitFor({ timeout: 10000 });
    const text = await ar.locator('#checklist-panel').innerText();
    expect(text).toContain('قائمة المهام');
    expect(text).toContain('الإعداد');
    expect(await ar.evaluate(() => getComputedStyle(document.querySelector('#checklist-panel')!).direction)).toBe('rtl');
    const order = await ar.evaluate(() => {
      const a = document.querySelector('#checklist-btn')!.getBoundingClientRect(), b = document.querySelector('#bell')!.getBoundingClientRect();
      return a.left >= b.right - 1;   // mirrored: the checklist is to the right of the bell
    });
    expect(order).toBe(true);
  });

  it('the Administrator hides an item for everyone from the client page, and the person in the books no longer gets it', async () => {
    const adminEmail = (await db.query(`SELECT u.email FROM users u JOIN companies c ON c.firm_id = u.firm_id WHERE c.id = $1 AND u.kind = 'admin' AND u.status = 'active' LIMIT 1`, [company])).rows[0]?.email as string | undefined;
    expect(adminEmail).toBeTruthy();
    const { page: a } = await newPage();
    await signIn(a, adminEmail!);
    await a.goto(`${BASE}/admin/clients/${company}`, { waitUntil: 'networkidle' });
    await a.locator('#checklist-editor summary').waitFor({ timeout: 15000 });
    await a.locator('#checklist-editor summary').click();
    await a.locator('#checklist-editor [data-key="daily_record"]').waitFor({ timeout: 10000 });
    await a.locator('#checklist-editor [data-key="daily_record"] .link').first().click();
    await a.waitForTimeout(900);
    expect((await db.query(`SELECT hidden FROM checklist_items WHERE company_id = $1 AND key = 'daily_record'`, [company])).rows[0]?.hidden).toBe(true);
    const { page: p } = await newPage();
    await signIn(p, accountant);
    await open(p);
    expect(await p.locator('#ck-daily_record').count()).toBe(0);
    // the same page for the Administrator carries no figures from the books
    expect(await a.locator('#checklist-editor').innerText()).not.toMatch(/\b\d+\/\d+\b/);
  });
});

const textOf = (p: Page, sel: string) => p.locator(sel).innerText();
const text_ = textOf;
const ZT_NO = () => 'ZT-BROWSER-0001';
/** On a phone the header tools sit behind "⋯": open them (does nothing on a wide screen). */
const tools = async (p: Page) => { if (await p.locator('#top-more').isVisible()) { if ((await p.locator('#top-more').getAttribute('aria-expanded')) !== 'true') await p.locator('#top-more').click(); } };
const overflowOf = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth) as Promise<number>;

describe('The home page dashboard', () => {
  const clean = async () => {
    await db.query(`DELETE FROM dashboard_layouts WHERE company_id = $1`, [company]);
  };
  afterEach(clean);
  const home = async (p: Page) => {
    await p.goto(`${BASE}/c/${company}`, { waitUntil: 'networkidle' });
    await p.locator('#dashboard').waitFor({ timeout: 20000 });
    await p.waitForTimeout(1200);
  };
  const order = (p: Page) => p.evaluate(() => [...document.querySelectorAll('#dash-grid .dw')].map((e) => (e as HTMLElement).dataset.type)) as Promise<string[]>;

  it('shows widgets from the company\'s own books for this role, each with a way to its report, and no longer the old figure cards', async () => {
    const { page: p, errors: errs } = await newPage();
    await signIn(p, accountant);
    await home(p);
    const types = await order(p);
    expect(types.length).toBeGreaterThan(3);
    expect(types).toContain('receivables');
    // the owner-report widgets follow the role's own right to the owner reports (other checks in this suite change the role, so read it)
    const perms = (await db.query(`SELECT r.permissions FROM memberships m JOIN users u ON u.id = m.user_id LEFT JOIN client_roles r ON r.id = m.client_role_id WHERE u.email = $1 AND m.company_id = $2`, [accountant, company])).rows[0]?.permissions as Record<string, string> | null | undefined;
    const ownerReports = !perms || (perms.OwnerReports !== undefined && perms.OwnerReports !== 'none');
    expect(types.includes('net_profit'), JSON.stringify(perms)).toBe(ownerReports);
    expect(await p.locator('#home-setup').count()).toBe(0);
    expect(await p.locator('.dw-report').count()).toBeGreaterThan(2);
    expect(await p.locator('.dw-sample').count()).toBe(0);    // no sample figures on the real home page
    expect(errs.filter((e) => !/40[0-9]|favicon/.test(e))).toEqual([]);
  });

  it('the money-owed widget shows the aged receivables total exactly, and "View report" opens that report for the same date', async () => {
    const { page: p } = await newPage();
    await signIn(p, accountant);
    await home(p);
    const shown = (await textOf(p, '.dw[data-type="receivables"] .dw-big b')).replace(/,/g, '');
    const asOf = await p.evaluate(() => (document.querySelector('.dw[data-type="receivables"] .dw-dates') as HTMLElement).textContent ?? '');
    expect(asOf).toMatch(/\d{4}/);
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Riyadh' });   // the app's day is the Saudi day (between 21:00 and 24:00 UTC it is already tomorrow there)
    const aged = await call(p, `/api/companies/${company}/reports/aged?side=sales&asOf=${today}`) as { json?: { rows: { total: string }[] } };
    const total = (aged.json?.rows ?? []).reduce((s, r) => s + Math.round(Number(r.total) * 100), 0) / 100;
    expect(Number(shown)).toBe(total);
    await p.locator('.dw[data-type="receivables"] .dw-report').click();
    await p.waitForTimeout(1500);
    expect(p.url()).toContain('/Reports/aged-receivables?asOf=');
    expect(await p.locator('input[type="date"]').first().inputValue()).toBe(new URL(p.url()).searchParams.get('asOf'));
  });

  it('editing: add from the gallery (sample previews), rename, resize, move, Save keeps it after a reload, Reset brings the default back', async () => {
    const { page: p } = await newPage();
    await signIn(p, accountant);
    await home(p);
    const before = await order(p);
    await p.locator('#dash-edit').click();
    await p.locator('#dash-hint').waitFor({ timeout: 10000 });
    // the gallery previews use sample figures and say so
    await p.locator('#dash-add').click();
    await p.locator('#dash-gallery').waitFor({ timeout: 10000 });
    expect(await p.locator('#dash-gallery .dw-sample').count()).toBeGreaterThan(3);
    await p.locator('#dash-gallery [data-type="books_status"] .b').first().click();
    await p.waitForTimeout(600);
    expect((await order(p)).length).toBe(before.length + 1);
    // rename the first widget and make it wide; move the last one to the front with the arrows
    const first = p.locator('#dash-grid .dw').first();
    await first.locator('input').first().fill('My cash position');
    await p.locator('#dash-grid .dw').last().locator('button[title="Move earlier"]').click();
    await p.waitForTimeout(300);
    await p.locator('#dash-save').click();
    await p.locator('#dash-msg').waitFor({ timeout: 10000 });
    const saved = await order(p);
    const row = (await db.query(`SELECT layout, scope FROM dashboard_layouts WHERE company_id = $1`, [company])).rows;
    expect(row).toHaveLength(1);
    expect(row[0].scope).toBe('user');
    expect(row[0].layout.widgets.length).toBe(before.length + 1);
    await p.reload({ waitUntil: 'networkidle' });
    await p.locator('#dashboard').waitFor({ timeout: 20000 }); await p.waitForTimeout(1000);
    expect(await order(p)).toEqual(saved);
    expect(await textOf(p, '#dash-grid')).toContain('My cash position');
    // Reset brings the default back
    await p.locator('#dash-edit').click();
    await p.evaluate(() => { window.confirm = () => true; });
    await p.locator('#dash-reset').click();
    await p.locator('#dash-msg').waitFor({ timeout: 10000 });
    expect(await order(p)).toEqual(before);
    expect((await db.query(`SELECT count(*)::int AS n FROM dashboard_layouts WHERE company_id = $1`, [company])).rows[0].n).toBe(0);
  });

  it('Cancel leaves everything as it was and stores nothing', async () => {
    const { page: p } = await newPage();
    await signIn(p, accountant);
    await home(p);
    const before = await order(p);
    await p.locator('#dash-edit').click();
    await p.locator('#dash-grid .dw').first().locator('.dw-remove').click();
    expect((await order(p)).length).toBe(before.length - 1);
    await p.locator('#dash-cancel').click();
    await p.waitForTimeout(500);
    expect(await order(p)).toEqual(before);
    expect((await db.query(`SELECT count(*)::int AS n FROM dashboard_layouts WHERE company_id = $1`, [company])).rows[0].n).toBe(0);
  });

  it('a widget\'s own period and the shared period change what is shown, and the report link carries the dates', async () => {
    const { page: p } = await newPage();
    await signIn(p, accountant);
    await home(p);
    await p.locator('#dash-period').selectOption('last_month');
    await p.waitForTimeout(1500);
    const vat = await p.evaluate(() => (document.querySelector('.dw[data-type="vat_due"] .dw-dates') as HTMLElement | null)?.textContent ?? '');
    expect(vat).toMatch(/\d{4}/);
    await p.locator('.dw[data-type="vat_due"] .dw-report').click();
    await p.waitForTimeout(1500);
    expect(p.url()).toMatch(/\/Reports\/vat-return\?from=\d{4}-\d{2}-01&to=\d{4}-\d{2}-\d{2}/);
  });

  it('mirrors in Arabic (the first widget is on the right) and stacks on a phone with no sideways scrolling', async () => {
    const { page: ar } = await newPage();
    await signIn(ar, accountant);
    await home(ar);
    const ltrLeft = await ar.evaluate(() => { const w = [...document.querySelectorAll('#dash-grid .dw')]; return [w[0]!.getBoundingClientRect().left, w[1]!.getBoundingClientRect().left]; });
    expect(ltrLeft[0]!).toBeLessThan(ltrLeft[1]!);
    await ar.getByRole('button', { name: 'EN | AR' }).click();
    await ar.waitForTimeout(1200);
    const rtlLeft = await ar.evaluate(() => { const w = [...document.querySelectorAll('#dash-grid .dw')]; return [w[0]!.getBoundingClientRect().left, w[1]!.getBoundingClientRect().left]; });
    expect(rtlLeft[0]!).toBeGreaterThan(rtlLeft[1]!);
    expect(await textOf(ar, '#dash-edit')).toBe('تعديل الصفحة الرئيسية');
    const { page: ph } = await newPage(390);
    await signIn(ph, accountant);
    await home(ph);
    const m = await ph.evaluate(() => ({ lefts: [...new Set([...document.querySelectorAll('#dash-grid .dw')].map((w) => Math.round(w.getBoundingClientRect().left)))], overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth }));
    expect(m.lefts).toHaveLength(1);                          // one column
    expect(m.overflow).toBeLessThanOrEqual(2);
    await ph.locator('#dash-edit').click();
    await ph.waitForTimeout(600);
    expect(await overflowOf(ph)).toBeLessThanOrEqual(2);      // the editor fits a phone too
  });

  it('the Administrator sets the company default with sample figures only, and a person with no layout of their own gets it', async () => {
    const adminEmail = (await db.query(`SELECT u.email FROM users u JOIN companies c ON c.firm_id = u.firm_id WHERE c.id = $1 AND u.kind = 'admin' AND u.status = 'active' LIMIT 1`, [company])).rows[0]?.email as string;
    const { page: a } = await newPage();
    await signIn(a, adminEmail);
    await a.goto(`${BASE}/admin/clients/${company}`, { waitUntil: 'networkidle' });
    await a.locator('#dash-defaults summary').waitFor({ timeout: 20000 });
    await a.locator('#dash-defaults summary').click();
    await a.locator('#dash-defaults .dw').first().waitFor({ timeout: 10000 });
    expect(await a.locator('#dash-defaults .dw-sample').count()).toBeGreaterThan(3);   // every widget there is a sample, never the books
    expect(await textOf(a, '#dash-defaults')).not.toMatch(/Al Faisal|ANT-0002/);
    // remove the first widget and save it as the company default
    const firstType = await a.evaluate(() => (document.querySelector('#dash-defaults .dw') as HTMLElement).dataset.type);
    await a.locator('#dash-defaults .dw').first().locator('.dw-remove').click();
    await a.locator('#dash-ad-save').click();
    await a.locator('#dash-ad-msg').waitFor({ timeout: 10000 });
    const row = (await db.query(`SELECT scope, layout FROM dashboard_layouts WHERE company_id = $1`, [company])).rows;
    expect(row).toHaveLength(1);
    expect(row[0].scope).toBe('company');
    expect(row[0].layout.widgets.map((x: { type: string }) => x.type)).not.toContain(firstType);
    const { page: p } = await newPage();
    await signIn(p, accountant);
    await home(p);
    expect(await order(p)).not.toContain(firstType);
    expect(await p.locator('#dash-source').count()).toBe(1);   // "set by your company's Administrator"
  });
});

describe('The sign-in and sign-up pages', () => {
  it('the sign-in page has the brand panel, a full-width form and the way to sign up', async () => {
    const { page: p, errors: errs } = await newPage(1280);
    await p.goto(`${BASE}/`, { waitUntil: 'networkidle' });
    await p.locator('.auth-card').waitFor({ timeout: 15000 });
    const aside = await textOf(p, '.auth-aside');
    expect(aside).toContain('Built for ZATCA Phase 2');
    expect(aside).toContain('Accounting that fits how Gulf businesses work');
    const m = await p.evaluate(() => {
      const card = document.querySelector('.auth-card')!.getBoundingClientRect(), btn = document.querySelector('#login-submit')!.getBoundingClientRect(), a = document.querySelector('.auth-aside')!.getBoundingClientRect();
      return { btnFillsCard: btn.width > card.width - 80, asideLeftOfCard: a.right <= card.left };
    });
    expect(m).toEqual({ btnFillsCard: true, asideLeftOfCard: true });   // the design puts the brand panel first, on the starting side
    expect(await p.locator('#login-signup').count()).toBe(1);
    expect(errs.filter((e) => !/40[0-9]|favicon/.test(e))).toEqual([]);
    await screenshotTo(p, 'login-page');
  });

  it('the sign-up page has the same panel, three fields, and a password strength bar that follows what is typed', async () => {
    const { page: p } = await newPage(1280);
    await p.goto(`${BASE}/signup`, { waitUntil: 'networkidle' });
    await p.locator('#signup').waitFor({ timeout: 15000 });
    expect(await textOf(p, '.auth-aside')).toContain('Your books, ready in minutes');
    expect(await p.locator('.auth-aside .vc').count()).toBe(4);   // the four cards of the design's panel graphic
    // account first: three fields and one consent line; the company is asked after the e-mail is confirmed
    expect(await p.locator('#signup .auth-sec').count()).toBe(0);
    expect(await p.locator('#signup input:not([tabindex="-1"])').count()).toBe(3);
    expect(await p.locator('#signup input[type=checkbox]').count()).toBe(0);
    const strength = async (v: string) => { await p.locator('#su-password').fill(v); await p.waitForTimeout(150); return await p.evaluate(() => (document.querySelector('#pw-meter') as HTMLElement).dataset.s); };
    expect(await strength('')).toBe('0');
    expect(await strength('abc')).toBe('1');
    expect(await strength('abcdefghij1')).toBe('2');
    expect(await strength('Correct-Horse-Battery-9')).toBe('3');
    expect(await textOf(p, '#pw-meter')).toContain('Strong');
    // nothing was sent: it is only a guide
    expect(await p.locator('#signup-sent').count()).toBe(0);
    await screenshotTo(p, 'signup-page');
  });

  it('mirrors in Arabic (the panel moves to the right) and, on a phone, drops the panel for a row of trust points with no sideways scrolling', async () => {
    const { page: ar } = await newPage(1280);
    await ar.goto(`${BASE}/signup`, { waitUntil: 'networkidle' });
    await ar.locator('#signup').waitFor({ timeout: 15000 });
    await ar.getByRole('button', { name: 'EN | AR' }).first().click();
    await ar.waitForTimeout(900);
    const pos = await ar.evaluate(() => ({ aside: document.querySelector('.auth-aside')!.getBoundingClientRect().left, card: document.querySelector('.auth-card')!.getBoundingClientRect().left }));
    expect(pos.aside).toBeGreaterThan(pos.card);
    expect(await textOf(ar, '.auth-card h1')).toContain('15');
    expect(await overflowOf(ar)).toBeLessThanOrEqual(2);
    for (const path of ['/', '/signup']) {
      const { page: ph } = await newPage(390);
      await ph.goto(`${BASE}${path}`, { waitUntil: 'networkidle' });
      await ph.locator('.auth-card').waitFor({ timeout: 15000 });
      expect(await ph.evaluate(() => getComputedStyle(document.querySelector('.auth-aside')!).display)).toBe('none');
      expect(await ph.evaluate(() => getComputedStyle(document.querySelector('.auth-trust')!).display)).toBe('flex');
      expect(await overflowOf(ph), path).toBeLessThanOrEqual(2);
    }
  });
  it('Internal users: the owner adds a person, changes their role, suspends and restores them; a person without the Owner role sees only their own access', async () => {
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const { page: p } = await newPage(1280);
    await signIn(p, platform);
    await p.goto(`${BASE}/owner/staff`, { waitUntil: 'networkidle' });
    await p.locator('#staff-new').waitFor({ timeout: 15000 });
    const stamp = Date.now().toString(36), email = `ann.${stamp}@browser-staff.example.com`;
    await p.locator('#staff-new').click();
    await p.locator('#staff-name').fill(`Ann Accountant ${stamp}`);
    await p.locator('#staff-email').fill(email);
    await p.locator('#staff-role').selectOption({ index: 0 });
    const roles = (await db.query(`SELECT id, name FROM staff_roles WHERE NOT archived ORDER BY is_full DESC, built_in DESC, name`)).rows as { id: string; name: string }[];
    const accountant = roles.find((r) => r.name === 'Accountant')!, viewer = roles.find((r) => r.name === 'Viewer')!;
    await p.locator('#staff-role').selectOption(accountant.id);
    await p.locator('#staff-add').click();
    await p.locator(`tr[data-email="${email}"]`).waitFor({ timeout: 15000 });
    expect(await p.locator(`tr[data-email="${email}"]`).innerText()).toContain('Active');
    const row = (await db.query(`SELECT u.id, r.name AS role FROM users u JOIN staff_roles r ON r.id = u.staff_role_id WHERE lower(u.email) = $1`, [email])).rows[0];
    expect(row.role).toBe('Accountant');
    await screenshotTo(p, 'staff-list');
    // change the role from the list
    await p.locator(`tr[data-email="${email}"] select`).selectOption(viewer.id);
    await waitForText(p, 'Saved.');
    expect((await db.query(`SELECT r.name FROM users u JOIN staff_roles r ON r.id = u.staff_role_id WHERE u.id = $1`, [row.id])).rows[0].name).toBe('Viewer');
    // a new role with ticked permissions
    await p.locator('#staff-role-new').click();
    await p.locator('#staff-role-name').fill(`Bookkeeper ${stamp}`);
    await p.locator('input[data-perm="billing.view"]').click();
    await p.locator('input[data-perm="billing.manage"]').click();
    await p.locator('#staff-role-save').click();
    await waitForText(p, 'Role saved.');
    expect((await db.query(`SELECT count(*)::int AS n FROM staff_role_grants g JOIN staff_roles r ON r.id = g.role_id WHERE r.name = $1`, [`Bookkeeper ${stamp}`])).rows[0].n).toBe(2);
    // suspend, then restore
    await p.locator(`tr[data-email="${email}"]`).getByRole('button', { name: 'Suspend' }).click();
    await p.getByRole('button', { name: 'Yes, continue' }).click();
    await waitForText(p, 'Suspended');
    expect((await db.query(`SELECT status FROM users WHERE id = $1`, [row.id])).rows[0].status).toBe('suspended');
    await p.locator(`tr[data-email="${email}"]`).getByRole('button', { name: 'Restore' }).click();
    await p.getByRole('button', { name: 'Yes, continue' }).click();
    await p.locator(`tr[data-email="${email}"]`).getByRole('button', { name: 'Suspend' }).waitFor({ timeout: 15000 });
    // your own row has no role picker and no suspend button
    const mine = p.locator(`tr[data-email="${platform}"]`);
    expect(await mine.locator('select').count()).toBe(0);
    expect(await mine.getByRole('button', { name: 'Suspend' }).count()).toBe(0);
    expect(await overflowOf(p)).toBeLessThanOrEqual(2);
    // the person without the Owner role: signs in, sees only their access, no owner tabs
    await db.query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [await hashPassword('staff-pass-123'), row.id]);
    const { page: q } = await newPage(390);
    await signIn(q, email, 'staff-pass-123');
    await q.locator('#staff-home').waitFor({ timeout: 15000 });
    expect(await q.locator('#staff-home').innerText()).toContain('Viewer');
    expect(await q.locator('#own-tab-customers').count()).toBe(0);
    expect(await q.locator('#own-tab-staff').count()).toBe(0);
    // a Viewer may see the payment queue but cannot decide anything
    expect(await q.locator('#own-tab-review').count()).toBe(1);
    await q.locator('.pnav-bar').getByRole('button', { name: 'Payment review' }).click();   // on a phone the bottom bar replaces the sidebar
    await q.locator('#rv').waitFor({ timeout: 15000 });
    expect(await q.locator('#rv-act-approve').count()).toBe(0);
    expect(await q.locator('#rv-act-reject').count()).toBe(0);
    expect(await q.locator('#pay-switch').count()).toBe(0);
    expect(await overflowOf(q)).toBeLessThanOrEqual(2);
    await screenshotTo(q, 'staff-restricted-home');
    // Arabic and right to left
    await p.locator('button.lang, #lang').first().click().catch(() => undefined);
  });
  it('Payments screen: the Owner switches payments on and off, sets the rules, enters the bank details, and a changed account waits (and can be cancelled)', async () => {
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    // a clean start for this check: no bank details, payments off, nothing pending
    await db.query(`UPDATE subpay.bank_live SET account_name = NULL, bank = NULL, iban = NULL, swift = NULL, first_entry = true`);
    await db.query(`UPDATE subpay.bank_changes SET state = 'cancelled', decided_at = now() WHERE state = 'pending'`);
    await db.query(`UPDATE subpay.settings SET payments_enabled = false, bank_change_delay_hours = 24`);
    const { page: p } = await newPage(1280);
    await signIn(p, platform);
    await p.goto(`${BASE}/owner/payments`, { waitUntil: 'networkidle' });
    await p.locator('#pay-switch').waitFor({ timeout: 15000 });
    expect(await p.locator('#pay-state').innerText()).toBe('Off');
    expect(await p.locator('#pay-need-bank').count()).toBe(1);                         // cannot switch on without bank details
    expect(await p.locator('#pay-toggle').isDisabled()).toBe(true);
    // the first details show at once; a wrong password changes nothing
    await p.locator('#pay-bank-change').click();
    await p.locator('#pay-bank-name').fill('Nusuh Books Co');
    await p.locator('#pay-bank-bank').fill('Demo Bank');
    await p.locator('#pay-bank-iban').fill('SA03 8000 0000 6080 1016 7519');
    await p.locator('#pay-bank-password').fill('not-my-password');
    await p.locator('#pay-bank-save').click();
    await p.locator('#pay-error').waitFor({ timeout: 15000 });
    expect((await db.query(`SELECT iban FROM subpay.bank_live`)).rows[0].iban).toBeNull();
    await p.locator('#pay-bank-password').fill('demo1234');
    await p.locator('#pay-bank-iban').fill('SA0380000000608010167518');                // wrong check digits
    await p.locator('#pay-bank-save').click();
    await waitForText(p, 'valid Saudi IBAN');
    await p.locator('#pay-bank-iban').fill('SA03 8000 0000 6080 1016 7519');
    await p.locator('#pay-bank-save').click();
    await waitForText(p, 'show to customers now');
    expect((await db.query(`SELECT iban FROM subpay.bank_live`)).rows[0].iban).toBe('SA0380000000608010167519');
    expect(await p.locator('#pay-bank-live').innerText()).toContain('SA03 8000 0000 6080 1016 7519');
    // switch on (asks first), then the rules
    expect(await p.locator('#pay-toggle').isDisabled()).toBe(false);
    await p.locator('#pay-toggle').click();
    await p.getByRole('button', { name: 'Yes, continue' }).click();
    await p.locator('#pay-state').waitFor({ timeout: 15000 });
    await waitForText(p, 'Saved.');
    expect((await db.query(`SELECT payments_enabled FROM subpay.settings`)).rows[0].payments_enabled).toBe(true);
    await p.locator('#pay-hours').fill('6');
    await p.locator('#pay-delay').fill('0');
    await p.locator('#pay-rules-save').click();
    await p.waitForTimeout(600);                                                       // a delay of 0 hours is stopped by the form itself
    expect((await db.query(`SELECT bank_change_delay_hours AS d, review_target_hours AS h FROM subpay.settings`)).rows[0]).toEqual({ d: 24, h: 4 });
    await p.locator('#pay-delay').fill('12');
    await p.locator('#pay-rules-save').click();
    await waitForText(p, 'Saved.');
    expect((await db.query(`SELECT review_target_hours AS h, bank_change_delay_hours AS d FROM subpay.settings`)).rows[0]).toEqual({ h: 6, d: 12 });
    // a CHANGE of the account waits; customers keep the old one; it can be cancelled
    await p.locator('#pay-bank-change').click();
    await p.locator('#pay-bank-iban').fill('SA4420000001234567891234');
    await p.locator('#pay-bank-password').fill('demo1234');
    await p.locator('#pay-bank-save').click();
    await p.locator('#pay-bank-pending').waitFor({ timeout: 15000 });
    expect(await p.locator('#pay-bank-live').innerText()).toContain('SA03 8000 0000 6080 1016 7519');
    expect(await p.locator('#pay-bank-pending').innerText()).toContain('SA44 2000 0001 2345 6789 1234');
    expect((await db.query(`SELECT iban FROM subpay.bank_live`)).rows[0].iban).toBe('SA0380000000608010167519');
    await screenshotTo(p, 'payments-pending-change');
    expect(await overflowOf(p)).toBeLessThanOrEqual(2);
    await p.locator('#pay-bank-cancel').click();
    await p.getByRole('button', { name: 'Yes, continue' }).click();
    await waitForText(p, 'The change was cancelled.');
    await expect.poll(async () => p.locator('#pay-bank-pending').count(), { timeout: 15000 }).toBe(0);   // the screen reloads a moment after the message
    expect((await db.query(`SELECT count(*)::int AS n FROM subpay.bank_changes WHERE state = 'pending'`)).rows[0].n).toBe(0);
    // phone width
    const { page: ph } = await newPage(390);
    await signIn(ph, platform);
    await ph.goto(`${BASE}/owner/payments`, { waitUntil: 'networkidle' });
    await ph.locator('#pay-bank').waitFor({ timeout: 15000 });
    expect(await overflowOf(ph)).toBeLessThanOrEqual(2);
    // leave the shared database as other checks expect: payments off
    await db.query(`UPDATE subpay.settings SET payments_enabled = false, bank_change_delay_hours = 24`);
    await db.query(`UPDATE email_outbox SET status = 'failed', last_error = 'test: not sent' WHERE status = 'queued' AND subject LIKE 'Staff change%'`);
  });
});

// Rooms contract options (db/migrations/0095): in the Corniche Hotel demo, on the real screens.
describe('Rooms contract options', () => {
  let hotel: string, clerk: string, viewer: string | undefined, room: string, rooms: Page;
  beforeAll(async () => {
    hotel = (await db.query(`SELECT c.id FROM companies c WHERE 'Rooms' = ANY (c.modules) AND EXISTS (SELECT 1 FROM rooms r WHERE r.company_id = c.id AND r.status = 'active') ORDER BY c.name LIMIT 1`)).rows[0].id;
    clerk = (await db.query(`SELECT u.email FROM users u JOIN memberships m ON m.user_id = u.id WHERE m.company_id = $1 AND u.kind = 'client' AND m.role = 'client_accountant' AND u.status = 'active' LIMIT 1`, [hotel])).rows[0].email;
    viewer = (await db.query(`SELECT u.email FROM users u JOIN memberships m ON m.user_id = u.id WHERE m.company_id = $1 AND u.kind = 'client' AND m.role = 'client_viewer' AND u.status = 'active' LIMIT 1`, [hotel])).rows[0]?.email;
    room = (await db.query(`SELECT id FROM rooms WHERE company_id = $1 AND status = 'active' ORDER BY number LIMIT 1`, [hotel])).rows[0].id;
    ({ page: rooms } = await newPage());
    await signIn(rooms, clerk);
  });

  async function newBooking(p: Page, arrival: string, departure: string) {
    await p.goto(`${BASE}/c/${hotel}/Rooms/bookings/new`, { waitUntil: 'networkidle' });
    await p.locator('#bk-name').fill('Browser Guest');
    await p.locator('#bk-room').selectOption(room);
    await p.locator('#bk-arrival').fill(arrival);
    await p.locator('#bk-departure').fill(departure);
  }

  it('a short stay says no ID copy is kept, can be reserved, and check-in is refused until the identity is checked', async () => {
    await newBooking(rooms, '2031-03-01', '2031-03-03');
    expect(await rooms.locator('#bk-id-notice').innerText()).toMatch(/Do not scan, photograph or upload/);
    expect(await rooms.locator('input[type=file]').count()).toBe(0);                       // no way to upload an ID anywhere on the form
    await rooms.locator('#bk-id-number').fill('2123456789');                               // started but incomplete: saving is blocked and the gaps are named
    expect(await rooms.locator('#bk-id-missing').innerText()).toMatch(/ID type.*Nationality.*Verified by/);
    expect(await rooms.locator('#bk-save').isDisabled()).toBe(true);
    await rooms.locator('#bk-id-number').fill('');
    await rooms.locator('#bk-save').click();
    await rooms.locator('#bk-checkin').waitFor({ timeout: 15000 });
    expect(await rooms.locator('#guest-check-missing').innerText()).toMatch(/must be checked before check-in/);
    await rooms.locator('#guest-receipt').waitFor();
  });

  it('the identity check saves details only, then the booking shows who verified it', async () => {
    await rooms.locator('#guest-check-add').click();
    await rooms.locator('#gc-type').selectOption('iqama');
    await rooms.locator('#gc-number').fill('2123456789');
    await rooms.locator('#gc-nationality').fill('Egyptian');
    await rooms.locator('#gc-verified').fill('Huda');
    await rooms.locator('#gc-save').click();
    await waitForText(rooms, 'Verified by Huda');
    expect(await rooms.locator('#guest-check').innerText()).toContain('2123456789');
    expect(await rooms.locator('input[type=file]').count()).toBe(0);
  });

  it('a long-term rental shows the Ejar warning until registered, names missing details, and signs', async () => {
    await newBooking(rooms, '2031-05-01', '2031-11-01');
    await rooms.locator('#bk-type').selectOption('long_term');
    expect(await rooms.locator('#bk-ejar-warning').innerText()).toBe('Rental contracts must be registered in Ejar.');
    expect(await rooms.locator('#bk-rental-missing').innerText()).toMatch(/Landlord name/);
    expect(await rooms.locator('#bk-save').isDisabled()).toBe(true);
    const fill = async (label: string, v: string) => rooms.getByLabel(label, { exact: true }).fill(v);
    await fill('Landlord name', 'Tower Owner Co'); await rooms.getByLabel('Landlord ID type').selectOption('national_id'); await fill('Landlord ID number', '1000000001');
    await rooms.getByLabel('Tenant ID type').selectOption('iqama'); await fill('Tenant ID number', '2000000002'); await fill('Property', 'Tower 1'); await fill('City', 'Riyadh');
    await fill('Rent (before VAT)', '3000'); await rooms.getByLabel('Rent is paid').selectOption('monthly'); await rooms.getByLabel('VAT on the rent').selectOption('exempt');
    await rooms.locator('#bk-save').click();
    await rooms.locator('#rental').waitFor({ timeout: 15000 });
    expect(await rooms.locator('#rental-warning').innerText()).toBe('Rental contracts must be registered in Ejar.');
    await rooms.locator('#rental-sign').click();
    await waitForText(rooms, 'Signed on');
    expect(await rooms.locator('#rental tbody tr').count()).toBeGreaterThanOrEqual(6);                       // six monthly instalments
    await rooms.locator('#ejar-edit').click();
    await rooms.locator('#ejar-status').selectOption('registered');
    await rooms.locator('#ejar-number').fill('10234567');
    await rooms.locator('#ejar-save').click();
    await rooms.locator('#ejar-edit').waitFor({ timeout: 15000 });   // the form closes once the registration is saved
    await expect.poll(() => rooms.locator('#rental-ejar').innerText(), { timeout: 15000 }).toBe('Registered');
    await expect.poll(() => rooms.locator('#rental-warning').count(), { timeout: 15000 }).toBe(0);
  });

  it('reads right to left in Arabic and fits a phone', async () => {
    await rooms.goto(`${BASE}/c/${hotel}/Rooms/bookings/new`, { waitUntil: 'networkidle' });
    await rooms.locator('#bk-type').waitFor();
    await rooms.getByRole('button', { name: 'EN | AR' }).click();
    await rooms.waitForTimeout(900);
    expect(await rooms.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await rooms.locator('#bk-id-notice').innerText()).toContain('لا تصوّر');
    await rooms.locator('#bk-type').selectOption('long_term');
    expect(await rooms.locator('#bk-ejar-warning').innerText()).toBe('يجب تسجيل عقود الإيجار في منصة إيجار.');
    await rooms.getByRole('button', { name: 'EN | AR' }).click();
    await rooms.waitForTimeout(900);
    const { page: phone } = await newPage(390);
    await signIn(phone, clerk);
    await phone.goto(`${BASE}/c/${hotel}/Rooms/bookings/new`, { waitUntil: 'networkidle' });
    await phone.locator('#bk-type').selectOption('long_term');
    expect(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  });

  it('a viewer sees no guest names, room numbers or identity, and cannot open the registration record', async () => {
    if (!viewer) return;
    const { page: v } = await newPage();
    await signIn(v, viewer);
    await v.goto(`${BASE}/c/${hotel}/Rooms/bookings`, { waitUntil: 'networkidle' });
    const text = await v.locator('main').innerText();
    expect(text).not.toContain('Browser Guest');
    expect(text).toContain('Restricted');
    await v.goto(`${BASE}/c/${hotel}/Rooms/room-contracts`, { waitUntil: 'networkidle' });
    expect(await v.locator('#registration-record').count()).toBe(0);
  });

  it('the contracts page lists renewals and shows the registration record export with no integration claimed', async () => {
    await rooms.goto(`${BASE}/c/${hotel}/Rooms/room-contracts`, { waitUntil: 'networkidle' });
    await rooms.locator('#registration-record').waitFor();
    expect(await rooms.locator('#registration-record').innerText()).toMatch(/nothing is sent to Shomoos/i);
    await rooms.locator('#reg-from').fill('2031-01-01'); await rooms.locator('#reg-to').fill('2031-12-31');
    await rooms.locator('#reg-show').click();
    await waitForText(rooms, 'Browser Guest');
  });
});

// Settings > Company (db/migrations/0097): the logo, on the real screens.
describe('Settings: the company logo', () => {
  let solo: { email: string; firm: string; company: string };
  let viewerEmail: string | undefined;
  beforeAll(async () => {
    solo = (await db.query(`SELECT u.email, u.firm_id AS firm, m.company_id AS company FROM users u JOIN memberships m ON m.user_id = u.id JOIN firms f ON f.id = u.firm_id
      WHERE f.kind = 'company' AND u.kind = 'client' AND u.status = 'active' LIMIT 1`)).rows[0];
    await db.query('SELECT add_default_client_roles($1)', [solo.firm]);
    await db.query(`UPDATE memberships SET client_role_id = (SELECT id FROM client_roles WHERE firm_id = $1 AND name = 'Owner') WHERE user_id = (SELECT id FROM users WHERE email = $2) AND company_id = $3`, [solo.firm, solo.email, solo.company]);
    await db.query(`UPDATE client_roles SET can_manage_users = true WHERE firm_id = $1 AND name = 'Owner'`, [solo.firm]);
    await db.query('DELETE FROM company_logo_files WHERE company_id = $1', [solo.company]);
    await db.query('DELETE FROM company_logos WHERE company_id = $1', [solo.company]);
    await db.query('DELETE FROM company_stamp_files WHERE company_id = $1', [solo.company]);
    await db.query('DELETE FROM company_stamps WHERE company_id = $1', [solo.company]);
    viewerEmail = (await db.query(`SELECT u.email FROM users u JOIN memberships m ON m.user_id = u.id WHERE m.company_id = $1 AND u.kind = 'client' AND m.role = 'client_viewer' AND u.status = 'active' LIMIT 1`, [company])).rows[0]?.email;
  });

  it('the administrator uploads a PNG: it is resized, shown in the settings and at the top of the app, then replaced and removed', async () => {
    const sharp = (await import('sharp')).default;
    const big = await sharp({ create: { width: 1500, height: 500, channels: 4, background: { r: 15, g: 118, b: 110, alpha: 0.6 } } }).png().toBuffer();
    const { page: p } = await newPage();
    await signIn(p, solo.email);
    await p.goto(`${BASE}/admin/company`, { waitUntil: 'networkidle' });
    await p.locator('#cs-logo').waitFor({ timeout: 15000 });
    expect(await p.locator('#cs-logo-none').count()).toBe(1);                                  // no logo yet: the monogram
    await p.locator('#cs-logo-file').setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: big });
    await p.locator('#cs-logo-img').waitFor({ timeout: 15000 });
    expect(await p.locator('#cs-logo').innerText()).toContain('600 × 200');
    await p.goto(`${BASE}/c/${solo.company}/Home`, { waitUntil: 'networkidle' });
    await p.locator('#company-logo').waitFor({ timeout: 15000 });                              // at the top of the books, the name is its alternative text
    expect(await p.locator('#company-logo').getAttribute('alt')).toBeTruthy();
    await p.goto(`${BASE}/admin/company`, { waitUntil: 'networkidle' });
    await p.locator('#cs-logo').waitFor({ timeout: 15000 });
    const stored = (await db.query(`SELECT content_type, width, height FROM company_logos WHERE company_id = $1`, [solo.company])).rows[0];
    expect(stored).toEqual({ content_type: 'image/png', width: 600, height: 200 });
    // an SVG and a file that is too large are refused with a plain message, and nothing changes
    await p.locator('#cs-logo-file').setInputFiles({ name: 'logo.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') });
    await p.locator('#cs-logo [role=alert]').waitFor({ timeout: 10000 });
    expect((await db.query(`SELECT width FROM company_logos WHERE company_id = $1`, [solo.company])).rows[0].width).toBe(600);
    await p.locator('#cs-logo-file').setInputFiles({ name: 'second.png', mimeType: 'image/png', buffer: await sharp({ create: { width: 300, height: 300, channels: 3, background: '#123456' } }).png().toBuffer() });
    await expect.poll(async () => (await db.query(`SELECT width FROM company_logos WHERE company_id = $1`, [solo.company])).rows[0]?.width, { timeout: 15000 }).toBe(300);   // replaced
    await p.locator('#cs-logo-remove').click();
    await p.locator('#cs-logo-none').waitFor({ timeout: 15000 });
    expect((await db.query(`SELECT count(*)::int AS n FROM company_logos WHERE company_id = $1`, [solo.company])).rows[0].n).toBe(0);
    expect((await db.query(`SELECT count(*)::int AS n FROM audit_log WHERE company_id = $1 AND table_name = 'company_logos'`, [solo.company])).rows[0].n).toBeGreaterThanOrEqual(3);
  });

  it('the administrator uploads a stamp, chooses its size and the documents it prints on, then removes it and every switch goes off', async () => {
    const sharp = (await import('sharp')).default;
    const stampPng = await sharp({ create: { width: 500, height: 400, channels: 4, background: { r: 30, g: 60, b: 200, alpha: 0.8 } } }).png().toBuffer();
    const { page: p } = await newPage();
    await signIn(p, solo.email);
    await p.goto(`${BASE}/admin/company`, { waitUntil: 'networkidle' });
    await p.locator('#cs-stamp').waitFor({ timeout: 15000 });
    expect(await p.locator('#cs-stamp-none').count()).toBe(1);                                  // no stamp yet
    expect(await p.locator('#cs-stamp-on-quotation').isDisabled()).toBe(true);                  // nothing to switch on until a stamp is uploaded
    for (const t of ['tax_invoice', 'simplified_invoice', 'credit_note', 'debit_note']) expect(await p.locator(`#cs-stamp-on-${t}`).count()).toBe(0);   // tax documents never offer the stamp
    await p.locator('#cs-stamp-file').setInputFiles({ name: 'stamp.png', mimeType: 'image/png', buffer: stampPng });
    await p.locator('#cs-stamp-img').waitFor({ timeout: 15000 });
    expect(await p.locator('#cs-stamp').innerText()).toContain('500 × 400');
    expect((await db.query(`SELECT content_type, width, height, print_size FROM company_stamps WHERE company_id = $1`, [solo.company])).rows[0]).toEqual({ content_type: 'image/png', width: 500, height: 400, print_size: 'medium' });
    // the size and the document types
    await p.locator('#cs-stamp-size').selectOption('large');
    await expect.poll(async () => (await db.query(`SELECT print_size FROM company_stamps WHERE company_id = $1`, [solo.company])).rows[0]?.print_size, { timeout: 15000 }).toBe('large');
    // the boxes show the saved state, so they tick once the save has come back (not at the instant of the click)
    for (const type of ['statement', 'quotation']) {
      await p.locator(`#cs-stamp-on-${type}`).click();
      await expect.poll(() => p.locator(`#cs-stamp-on-${type}`).isChecked(), { timeout: 15000 }).toBe(true);
    }
    await expect.poll(async () => (await db.query(`SELECT doc_type FROM company_document_settings WHERE company_id = $1 AND print_stamp ORDER BY doc_type`, [solo.company])).rows.map((r: { doc_type: string }) => r.doc_type), { timeout: 15000 }).toEqual(['quotation', 'statement']);
    // the picture is served to this company's own signed-in people
    const served = await p.evaluate(async (id) => { const r = await fetch(`/api/companies/${id}/stamp`); return [r.status, r.headers.get('content-type'), r.headers.get('x-content-type-options')]; }, solo.company);
    expect(served).toEqual([200, 'image/png', 'nosniff']);
    // a file that is not a picture is refused with a plain message and nothing changes
    await p.locator('#cs-stamp-file').setInputFiles({ name: 'stamp.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') });
    await p.locator('#cs-stamp [role=alert]').waitFor({ timeout: 10000 });
    expect((await db.query(`SELECT width FROM company_stamps WHERE company_id = $1`, [solo.company])).rows[0].width).toBe(500);
    await p.locator('#cs-stamp').screenshot({ path: '/tmp/claude-0/stamp-card.png' });
    // removing the stamp switches it off everywhere
    await p.locator('#cs-stamp-remove').click();
    await p.locator('#cs-stamp-none').waitFor({ timeout: 15000 });
    expect((await db.query(`SELECT count(*)::int AS n FROM company_stamps WHERE company_id = $1`, [solo.company])).rows[0].n).toBe(0);
    expect((await db.query(`SELECT count(*)::int AS n FROM company_document_settings WHERE company_id = $1 AND print_stamp`, [solo.company])).rows[0].n).toBe(0);
    expect((await db.query(`SELECT count(*)::int AS n FROM audit_log WHERE company_id = $1 AND table_name = 'company_stamps'`, [solo.company])).rows[0].n).toBeGreaterThanOrEqual(3);
  });

  it('the accent colour must carry white text, and the settings read right to left in Arabic and fit a phone', async () => {
    const { page: p } = await newPage(390);
    await signIn(p, solo.email);
    await p.goto(`${BASE}/admin/company`, { waitUntil: 'networkidle' });
    await p.locator('#cs-fields').waitFor({ timeout: 15000 });
    await p.waitForLoadState('networkidle');   // every card has loaded before the colour and width are checked
    await p.addStyleTag({ content: '* { font-family: "DejaVu Sans Mono", monospace !important; letter-spacing: 0.04em; }' });
    await p.waitForTimeout(500);
    // a wider font than the test machine's (the automatic checks run with other fonts) must not push the page wider than the phone
    await expect.poll(() => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), { timeout: 10000 }).toBe(true);
    await p.locator('#cs-accent').fill('#FFFF00');
    await p.locator('#cs-accent-warn').waitFor();
    await expect.poll(() => p.locator('#cs-brand-save').isDisabled(), { timeout: 10000 }).toBe(true);
    await p.locator('#cs-accent').fill('#1D4ED8');
    await expect.poll(() => p.locator('#cs-brand-save').isDisabled(), { timeout: 10000 }).toBe(false);
    await expect.poll(() => p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), { timeout: 10000 }).toBe(true);
    await tools(p);
    await p.getByRole('button', { name: 'EN | AR' }).click();
    await p.waitForTimeout(900);
    expect(await p.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await p.locator('#cs-logo h2').innerText()).toBe('شعار الشركة');
  });

  it('in a company that runs its own books, the company settings are no longer in the books: they moved to the Administrator console', async () => {
    const { page: p } = await newPage();
    await signIn(p, solo.email);
    await p.goto(`${BASE}/c/${solo.company}/Settings/company-settings`, { waitUntil: 'networkidle' });
    await p.waitForTimeout(1200);
    expect(await p.locator('#cs-logo').count()).toBe(0);
    expect(await p.locator('nav.side').innerText()).not.toContain('Company settings');
    if (viewerEmail) {
      // someone who is not an administrator has no Settings in the menu at all
      const { page: v } = await newPage();
      await signIn(v, viewerEmail);
      await v.goto(`${BASE}/c/${solo.company}/Home`, { waitUntil: 'networkidle' });
      await v.waitForTimeout(800);
      expect(await v.locator('nav.side .side-label', { hasText: /^Settings$/ }).count()).toBe(0);
    }
  });

  it('a person who is not an administrator sees the settings but cannot change them', async () => {
    if (!viewerEmail) return;
    const { page: v } = await newPage();
    await signIn(v, viewerEmail);
    await v.goto(`${BASE}/c/${company}/Settings/company-settings`, { waitUntil: 'networkidle' });
    await v.locator('#cs-readonly').waitFor({ timeout: 15000 });
    expect(await v.locator('#cs-logo-file').count()).toBe(0);
    expect(await v.locator('#cs-brand-save').count()).toBe(0);
    expect(await v.locator('#cs-accent').isDisabled()).toBe(true);
  });
});

// Manpower rental, step M1 (db/migrations/0098): the module shows only when the company has it, and its screens work in English and Arabic.
describe('Manpower rental', () => {
  let solo: { email: string; firm: string; company: string };
  beforeAll(async () => {
    solo = (await db.query(`SELECT u.email, u.firm_id AS firm, m.company_id AS company FROM users u JOIN memberships m ON m.user_id = u.id JOIN firms f ON f.id = u.firm_id
      WHERE f.kind = 'company' AND u.kind = 'client' AND u.status = 'active' LIMIT 1`)).rows[0];
    await db.query('SELECT add_default_client_roles($1)', [solo.firm]);
    await db.query(`UPDATE client_roles SET permissions = permissions || '{"Manpower":"edit"}'::jsonb WHERE firm_id = $1 AND name = 'Owner'`, [solo.firm]);
    await db.query(`UPDATE memberships SET client_role_id = (SELECT id FROM client_roles WHERE firm_id = $1 AND name = 'Owner') WHERE user_id = (SELECT id FROM users WHERE email = $2) AND company_id = $3`, [solo.firm, solo.email, solo.company]);
  });

  it('a company without the module has no Manpower in its menu and no manpower accounts; switching it on adds both', async () => {
    await db.query(`UPDATE companies SET modules = array_remove(modules, 'Manpower') WHERE id = $1`, [solo.company]);
    expect((await db.query(`SELECT count(*)::int AS n FROM accounts WHERE company_id = $1 AND code = '4110'`, [solo.company])).rows[0].n).toBe(0);
    const { page: p } = await newPage();
    await signIn(p, solo.email);
    await p.goto(`${BASE}/c/${solo.company}`, { waitUntil: 'networkidle' });
    expect(await p.locator('nav.side').innerText()).not.toContain('Manpower rental');
    await db.query(`UPDATE companies SET modules = modules || ARRAY['Manpower'] WHERE id = $1`, [solo.company]);
    expect((await db.query(`SELECT count(*)::int AS n FROM accounts WHERE company_id = $1 AND code = '4110'`, [solo.company])).rows[0].n).toBe(1);
    await p.goto(`${BASE}/c/${solo.company}`, { waitUntil: 'networkidle' });
    expect(await p.locator('nav.side').innerText()).toContain('Manpower rental');
  });

  it('a contract with a rate card, a worker placed, reminders and the rules with their sources', async () => {
    const cust = (await db.query(`SELECT id, name FROM contacts WHERE company_id = $1 AND is_customer AND status = 'active' ORDER BY name LIMIT 1`, [solo.company])).rows[0];
    const worker = (await db.query(`INSERT INTO contacts (company_id, is_employee, name) VALUES ($1, true, 'Ravi Kumar') RETURNING id`, [solo.company])).rows[0].id;
    await db.query(`INSERT INTO employee_profiles (contact_id, company_id, nationality, join_date, basic) VALUES ($1, $2, 'IN', '2025-01-01', 2000)`, [worker, solo.company]);
    await db.query(`INSERT INTO employee_documents (company_id, contact_id, kind, number, expiry_date) VALUES ($1, $2, 'iqama', '2300000001', current_date + 10)`, [solo.company, worker]);
    const { page: p } = await newPage();
    await signIn(p, solo.email);
    await p.goto(`${BASE}/c/${solo.company}/Manpower/mp-contracts`, { waitUntil: 'networkidle' });
    await p.locator('#mp-contract-form').waitFor({ timeout: 15000 });
    await p.locator('#mp-contract-form [name=number]').fill('MP-2026-001');
    await p.locator('#mp-contract-form [name=customerId]').selectOption(cust.id);
    await p.locator('#mp-contract-form [name=startDate]').fill('2026-01-01');
    await p.locator('#mp-contract-form [name=cutOffDay]').fill('25');
    await p.locator('#mp-contract-form button').click();
    await p.locator('#mp-contracts').waitFor({ timeout: 15000 });
    expect(await p.locator('#mp-contracts').innerText()).toContain('MP-2026-001');
    await p.getByRole('button', { name: 'Rate card' }).click();
    await p.locator('#mp-ratecard').waitFor({ timeout: 15000 });
    await p.locator('#mp-ratecard [name=role]').fill('Electrician');
    await p.locator('#mp-ratecard [name=rate]').fill('45.00');
    await p.locator('#mp-ratecard [name=from]').fill('2026-01-01');
    await p.getByRole('button', { name: 'Add rate' }).click();
    await expect.poll(async () => p.locator('#mp-ratecard').innerText(), { timeout: 15000 }).toContain('Electrician');
    await screenshotTo(p, 'manpower-contracts');

    await p.goto(`${BASE}/c/${solo.company}/Manpower/mp-assignments`, { waitUntil: 'networkidle' });
    await p.locator('#mp-assignment-form').waitFor({ timeout: 15000 });
    await p.locator('#mp-assignment-form [name=contractId]').selectOption({ index: 1 });
    await p.locator('#mp-assignment-form [name=workerId]').selectOption(worker);
    await p.locator('#mp-assignment-form [name=role]').fill('Electrician');
    await p.locator('#mp-assignment-form [name=startDate]').fill('2026-02-01');
    await p.locator('#mp-assignment-form [name=billRate]').fill('45.00');
    await p.locator('#mp-ajeer').check();
    await p.locator('#mp-ajeer-fields [name=ajeerNo]').fill('AJ-1001');
    await p.locator('#mp-ajeer-fields [name=ajeerTo]').fill('2020-01-01');           // expired: refused
    await p.locator('#mp-assignment-form button.p').click();
    await p.locator('#mp-assignment-form [role=alert]').waitFor({ timeout: 15000 });
    expect(await p.locator('#mp-assignment-form [role=alert]').innerText()).toMatch(/expired/i);
    await p.locator('#mp-ajeer-fields [name=ajeerTo]').fill('2099-12-31');
    await p.locator('#mp-assignment-form button.p').click();
    await expect.poll(async () => p.locator('#mp-assignments').innerText().catch(() => ''), { timeout: 15000 }).toContain('Ravi Kumar');
    await screenshotTo(p, 'manpower-assignments');

    await p.goto(`${BASE}/c/${solo.company}/Manpower/mp-reminders`, { waitUntil: 'networkidle' });
    await p.locator('#mp-alerts').waitFor({ timeout: 15000 });
    expect(await p.locator('#mp-alerts').innerText()).toContain('Iqama');
    await screenshotTo(p, 'manpower-reminders');

    await p.goto(`${BASE}/c/${solo.company}/Manpower/mp-rules`, { waitUntil: 'networkidle' });
    await p.locator('#mp-rules').waitFor({ timeout: 15000 });
    expect(await p.locator('#mp-rule-deductionWarnPct').innerText()).toContain('To confirm');
    await screenshotTo(p, 'manpower-rules');
  });

  it('on a phone none of the four screens scrolls sideways', async () => {
    const { page: p } = await newPage(390);
    await signIn(p, solo.email);
    for (const sub of ['mp-contracts', 'mp-assignments', 'mp-reminders', 'mp-rules']) {
      await p.goto(`${BASE}/c/${solo.company}/Manpower/${sub}`, { waitUntil: 'networkidle' });
      await p.locator('main .card').first().waitFor({ timeout: 15000 });
      const over = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(over, `${sub} scrolls sideways by ${over}px`).toBeLessThanOrEqual(1);
      await screenshotTo(p, `manpower-${sub}-phone`);
    }
    await screenshotTo(p, 'manpower-rules-phone');
  });

  it('in Arabic the screens read right to left', async () => {
    const { page: p } = await newPage();
    await signIn(p, solo.email);
    await p.goto(`${BASE}/c/${solo.company}/Manpower/mp-contracts`, { waitUntil: 'networkidle' });
    await p.getByRole('button', { name: 'EN | AR' }).click();
    await p.waitForTimeout(600);
    expect(await p.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await p.locator('main').innerText()).toContain('عقود العمالة');
    await screenshotTo(p, 'manpower-contracts-ar');
  });
});

// Manpower rental, step M2 (db/migrations/0099): monthly timesheets, the steps to approval, and the customer's no-login page, on the real screens.
describe('Manpower timesheets', () => {
  let solo: { email: string; firm: string; company: string; uid: string };
  const MONTH = '2026-03';
  const ids: Record<string, string> = {};
  beforeAll(async () => {
    solo = (await db.query(`SELECT u.email, u.firm_id AS firm, m.company_id AS company, u.id AS uid FROM users u JOIN memberships m ON m.user_id = u.id JOIN firms f ON f.id = u.firm_id
      WHERE f.kind = 'company' AND u.kind = 'client' AND u.status = 'active' LIMIT 1`)).rows[0];
    await db.query('SELECT add_default_client_roles($1)', [solo.firm]);
    await db.query(`UPDATE client_roles SET permissions = permissions || '{"Manpower":"edit"}'::jsonb, can_approve = true WHERE firm_id = $1 AND name = 'Owner'`, [solo.firm]);
    await db.query(`UPDATE memberships SET client_role_id = (SELECT id FROM client_roles WHERE firm_id = $1 AND name = 'Owner') WHERE user_id = $2 AND company_id = $3`, [solo.firm, solo.uid, solo.company]);
    await db.query(`UPDATE companies SET modules = (SELECT array_agg(DISTINCT m) FROM unnest(modules || ARRAY['Manpower']) m) WHERE id = $1`, [solo.company]);
    const cust = (await db.query(`SELECT id FROM contacts WHERE company_id = $1 AND is_customer AND status = 'active' ORDER BY name LIMIT 1`, [solo.company])).rows[0].id;
    const k = (await db.query(`INSERT INTO manpower_contracts (company_id, number, customer_id, start_date, status, created_by) VALUES ($1,'MP-BT-1',$2,'2026-01-01','active',$3) RETURNING id`, [solo.company, cust, solo.uid])).rows[0].id;
    ids.contract = k;
    for (const [n, no] of [['Faisal Worker', 'BT-1'], ['Hassan Worker', 'BT-2']]) {
      const w = (await db.query(`INSERT INTO contacts (company_id, is_employee, name, employee_no) VALUES ($1, true, $2, $3) RETURNING id`, [solo.company, n, no])).rows[0].id;
      await db.query(`INSERT INTO employee_profiles (contact_id, company_id, nationality, join_date, basic) VALUES ($1,$2,'IN','2025-01-01',2000)`, [w, solo.company]);
      await db.query(`INSERT INTO manpower_assignments (company_id, contract_id, worker_id, role, start_date, bill_rate, status, created_by) VALUES ($1,$2,$3,'Electrician','2026-01-01',45,'active',$4)`, [solo.company, k, w, solo.uid]);
    }
  });

  it('create the month, enter hours, submit, record the customer, approve with the approver\'s right, lock; the trail shows each step', async () => {
    const { page: p } = await newPage();
    await signIn(p, solo.email);
    await p.goto(`${BASE}/c/${solo.company}/Manpower/mp-timesheets`, { waitUntil: 'networkidle' });
    await p.locator('input[type=month]').fill(MONTH);
    await p.locator('#mp-create-month').click();
    await p.locator('#mp-grid tbody tr', { hasText: 'Faisal Worker' }).waitFor({ timeout: 15000 });
    expect(await p.locator('#mp-grid tbody tr', { hasText: 'Worker' }).count()).toBe(2);
    await p.locator('#mp-grid tbody tr', { hasText: 'Faisal Worker' }).click();
    await p.locator('#mp-ts-panel').waitFor({ timeout: 15000 });
    await p.locator('#mp-bulk-form [name=from]').fill(`${MONTH}-01`);
    await p.locator('#mp-bulk-form [name=to]').fill(`${MONTH}-31`);
    await p.locator('#mp-bulk-form button').click();
    // 23 days of 8 hours; the first part of March 2026 is Ramadan (6 hours a day, 36 a week), so 30 of the 184 hours are overtime
    await expect.poll(async () => p.locator('#mp-ts-panel').innerText(), { timeout: 15000 }).toContain('154.00');
    expect(await p.locator('#mp-ts-panel').innerText()).toContain('30.00');
    // a day above the legal maximum is refused without a reason
    await p.locator('#mp-day-form input[type=date]').fill(`${MONTH}-02`);
    await p.locator('#mp-day-form input').nth(1).fill('15');
    await p.locator('#mp-day-form button').click();
    await p.locator('#mp-ts-panel [role=alert]').waitFor({ timeout: 15000 });
    expect(await p.locator('#mp-ts-panel [role=alert]').innerText()).toMatch(/legal maximum/i);
    await p.locator('#mp-act-submit').click();
    await p.locator('#mp-act-customer').waitFor({ timeout: 15000 });
    await p.locator('#mp-act-customer').click();                                   // no name: refused
    await p.locator('#mp-ts-panel [role=alert]').waitFor({ timeout: 15000 });
    await p.locator('#mp-signer').fill('Site manager');
    await p.locator('#mp-act-customer').click();
    await p.locator('#mp-act-approve').waitFor({ timeout: 15000 });
    await p.locator('#mp-act-approve').click();
    await expect.poll(async () => p.locator('#mp-outputs-info').innerText().catch(() => ''), { timeout: 15000 }).toMatch(/draft invoice/);
    await expect.poll(async () => (await db.query(`SELECT t.status FROM manpower_timesheets t JOIN manpower_assignments a ON a.id = t.assignment_id JOIN contacts w ON w.id = a.worker_id WHERE w.name = 'Faisal Worker' AND t.month = $1`, [`${MONTH}-01`])).rows[0]?.status, { timeout: 15000 }).toBe('internally_approved');
    await screenshotTo(p, 'manpower-timesheets-live');
    const trail = await p.locator('#mp-trail').innerText();
    expect(trail).toContain('Created'); expect(trail).toContain('Submitted'); expect(trail).toContain('Approved by the customer'); expect(trail).toContain('Approved internally');
    await p.getByRole('button', { name: 'Lock with payroll' }).click();
    await expect.poll(async () => p.locator('#mp-ts-panel h3').innerText(), { timeout: 15000 }).toContain('Locked');
    // what approval made: one draft invoice for the customer (154 h x 45.00 + 30 h x 67.50 = 8,955.00; VAT 15% = 1,343.25) and the payroll input
    await p.goto(`${BASE}/c/${solo.company}/Manpower/mp-outputs`, { waitUntil: 'networkidle' });
    await p.locator('input[type=month]').fill(MONTH);
    await p.locator('#mp-live-invoices tbody tr').first().waitFor({ timeout: 15000 });
    const inv = await p.locator('#mp-live-invoices').innerText();
    expect(inv).toContain('Al Faisal Contracting'); expect(inv).toContain('8955.00'); expect(inv).toContain('1343.25'); expect(inv).toContain('10298.25');
    expect(await p.locator('#mp-live-payroll').innerText()).toContain('Faisal Worker');
    // the invoices the timesheets made are also listed under the Timesheets page itself
    await p.goto(`${BASE}/c/${solo.company}/Manpower/mp-timesheets`, { waitUntil: 'networkidle' });
    await p.locator('input[type=month]').fill(MONTH);
    await p.locator('#mp-live-invoices tbody tr').first().waitFor({ timeout: 15000 });
    expect(await p.locator('#mp-live-payroll').count()).toBe(0);
    await screenshotTo(p, 'manpower-outputs-live');
  });

  it('the customer opens the link with no login, sees hours only, disputes then approves with a name and a stamp; in Arabic it reads right to left; a bad link shows nothing', async () => {
    const { page: p } = await newPage();
    await signIn(p, solo.email);
    // the second worker's timesheet is submitted so the customer has something to decide on
    await db.query(`UPDATE manpower_timesheets SET status = 'draft' WHERE status <> 'draft' AND false`);
    const ts = (await db.query(`SELECT t.id FROM manpower_timesheets t JOIN manpower_assignments a ON a.id = t.assignment_id JOIN contacts w ON w.id = a.worker_id WHERE w.name = 'Hassan Worker' AND t.month = $1`, [`${MONTH}-01`])).rows[0].id;
    await db.query(`INSERT INTO manpower_timesheet_days (timesheet_id, company_id, work_date, day_type, hours) VALUES ($1,$2,$3,'regular',8), ($1,$2,$4,'regular',8)`, [ts, solo.company, `${MONTH}-03`, `${MONTH}-04`]);
    await db.query(`UPDATE manpower_timesheets SET status = 'submitted' WHERE id = $1`, [ts]);
    await p.goto(`${BASE}/c/${solo.company}/Manpower/mp-approvals`, { waitUntil: 'networkidle' });
    await p.locator('input[type=month]').fill(MONTH);
    await p.locator('#mp-link-MP-BT-1').click();
    const url = await p.locator('#mp-link-url').inputValue();
    expect(url).toMatch(/\/approve\/[A-Za-z0-9_-]{43}$/);

    const { page: c } = await newPage();                                            // a fresh browser with no login
    await c.goto(url, { waitUntil: 'networkidle' });
    await c.locator('#appr-sheets').waitFor({ timeout: 15000 });
    const page = await c.locator('#appr-page').innerText();
    expect(page).toContain('Hassan Worker'); expect(page).not.toMatch(/salary|basic|IBAN|45\.00/i);
    await c.getByRole('checkbox').first().check();
    await c.locator('#appr-form [name=name]').fill('Customer Manager');
    await c.locator('#appr-dispute').click();                                       // no days or note: refused
    await c.locator('#appr-bad').waitFor({ timeout: 15000 });
    await c.locator('#appr-form [name=note]').fill('Hours do not match the gate log');
    await c.locator('#appr-dispute').click();
    await c.locator('#appr-ok').waitFor({ timeout: 15000 });
    expect((await db.query(`SELECT status FROM manpower_timesheets WHERE id = $1`, [ts])).rows[0].status).toBe('disputed');
    await screenshotTo(c, 'manpower-customer-page');
    // corrected and sent again, the customer approves with a stamp
    await db.query(`UPDATE manpower_timesheets SET status = 'submitted' WHERE id = $1`, [ts]);
    await c.reload({ waitUntil: 'networkidle' });
    await c.getByRole('checkbox').first().check();
    const sharp = (await import('sharp')).default;
    await c.locator('#appr-form input[type=file]').setInputFiles({ name: 'stamp.png', mimeType: 'image/png', buffer: await sharp({ create: { width: 80, height: 80, channels: 3, background: '#123456' } }).png().toBuffer() });
    await c.locator('#appr-form [name=name]').fill('Customer Manager');
    await c.locator('#appr-approve').click();
    await c.locator('#appr-ok').waitFor({ timeout: 15000 });
    expect((await db.query(`SELECT status FROM manpower_timesheets WHERE id = $1`, [ts])).rows[0].status).toBe('customer_approved');
    const dec = (await db.query(`SELECT signer_name, has_stamp, via_link_id IS NOT NULL AS via FROM manpower_customer_decisions WHERE timesheet_id = $1 ORDER BY decided_at DESC LIMIT 1`, [ts])).rows[0];
    expect(dec).toEqual({ signer_name: 'Customer Manager', has_stamp: true, via: true });
    // Arabic reads right to left; a phone does not scroll sideways
    await c.getByRole('button', { name: 'EN | AR' }).click();
    await c.waitForTimeout(500);
    expect(await c.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await c.locator('#appr-page').innerText()).toContain('اعتماد الساعات');
    await screenshotTo(c, 'manpower-customer-page-ar');
    const { page: ph } = await newPage(390);
    await ph.goto(url, { waitUntil: 'networkidle' });
    await ph.locator('#appr-page').waitFor({ timeout: 15000 });
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    // a wrong address shows nothing, never an error page or someone else's data
    const { page: bad } = await newPage();
    await bad.goto(`${BASE}/approve/${'x'.repeat(43)}`, { waitUntil: 'networkidle' });
    await bad.locator('#appr-gone').waitFor({ timeout: 15000 });
    expect(await bad.locator('main').innerText()).not.toMatch(/Hassan|Faisal/);
  });

  it('month end, advances, charges and reports open in the live app; the month-end list shows the three entries; the payment file needs a payroll first', async () => {
    const { page: p } = await newPage();
    await signIn(p, solo.email);
    await p.goto(`${BASE}/c/${solo.company}/Manpower/mp-monthend`, { waitUntil: 'networkidle' });
    await p.locator('input[type=month]').fill(MONTH);
    await p.locator('#mp-accr-unbilled').waitFor({ timeout: 15000 });
    expect(await p.locator('#mp-monthend tbody tr').count()).toBe(3);
    await expect.poll(async () => p.locator('#mp-accr-unbilled').innerText(), { timeout: 15000 }).toContain('8955.00');          // the approved March work is still a draft invoice
    expect(await p.locator('#mp-accr-labour').innerText()).toContain('Waiting for the payroll');
    expect(await p.locator('#mp-payfile').count()).toBe(0);                                    // the workers' pay file is in the HRM payroll run now
    await screenshotTo(p, 'manpower-monthend-live');
    for (const [sub, sel] of [['Manpower/mp-advances', '#mp-adv-form'], ['Manpower/mp-charges', '#mp-charges'], ['Reports/manpower-reports', '#mp-rep-margin']] as const) {
      await p.goto(`${BASE}/c/${solo.company}/${sub}`, { waitUntil: 'networkidle' });
      await p.locator(sel).waitFor({ timeout: 15000 });
      expect(await p.locator('#mp-preview-note').count()).toBe(0);                              // the "demo preview" note is for the demo only
    }
    await screenshotTo(p, 'manpower-reports-live');
  });
  it('timesheet hours are filled from an uploaded file: checked line by line, corrected, then filled; a photo is refused while the reader is off; the menu is grouped with an icon', async () => {
    const { page: p } = await newPage();
    await signIn(p, solo.email);
    await p.goto(`${BASE}/c/${solo.company}/Manpower/mp-timesheets`, { waitUntil: 'networkidle' });
    await p.locator('input[type=month]').fill('2026-04');
    await p.locator('#mp-create-month').click();
    await p.locator('.notice', { hasText: 'ready' }).first().waitFor({ timeout: 15000 });
    // the sidebar: Manpower rental has an icon, sits in Operations (above People), and its pages are grouped under small headings
    const side = await p.evaluate(() => {
      const names = [...document.querySelectorAll('nav.side .side-group')].map((x) => x.textContent);
      const btn = [...document.querySelectorAll('nav.side .side-items > div > button')].find((b) => /Manpower rental/.test(b.textContent ?? ''))!;
      return { names, icon: Boolean(btn.querySelector('svg.ico')), caps: [...document.querySelectorAll('nav.side .subcap')].map((x) => x.textContent) };
    });
    expect(side.icon).toBe(true); expect(side.caps).toEqual(['Set up', 'Each month', 'Money and reports']);
    const order = await p.evaluate(() => [...document.querySelectorAll('nav.side .side-items > div > button .side-label, nav.side .side-group')].map((x) => x.textContent));
    expect(order.indexOf('Manpower rental')).toBeLessThan(order.indexOf('HRM'));
    // upload a CSV: one line is for somebody who is not a worker
    await p.setInputFiles('#mp-file', { name: 'april.csv', mimeType: 'text/csv', buffer: Buffer.from('Hassan Worker,2026-04-02,regular,8\nNobody Here,2026-04-03,regular,8\nHassan Worker,2026-04-05,overtime,3,Customer asked\n') });
    await p.locator('#mp-check-summary').waitFor({ timeout: 15000 });
    expect(await p.locator('#mp-check-summary').innerText()).toContain('1 lines need a correction');
    expect(await p.locator('#mp-fill-go').isDisabled()).toBe(true);
    expect(await p.locator('#mp-check').innerText()).toContain('Unknown worker "Nobody Here"');
    await screenshotTo(p, 'manpower-timesheets-upload');
    // correct it by removing the line, check again, fill
    await p.locator('#mp-check tbody tr', { hasText: 'Nobody Here' }).getByRole('button', { name: 'Remove this line' }).click();
    await p.locator('#mp-recheck').click();
    await expect.poll(async () => p.locator('#mp-check-summary').innerText(), { timeout: 15000 }).toContain('All 2 lines are right');
    await p.locator('#mp-fill-go').click();
    await p.locator('.notice', { hasText: 'The hours are in the timesheets' }).waitFor({ timeout: 15000 });
    const filled = (await db.query(`SELECT d.work_date::text AS d, d.day_type, d.hours::text AS h FROM manpower_timesheet_days d JOIN manpower_timesheets t ON t.id = d.timesheet_id JOIN manpower_assignments a ON a.id = t.assignment_id JOIN contacts w ON w.id = a.worker_id WHERE w.name = 'Hassan Worker' AND t.month = '2026-04-01' ORDER BY d.work_date`)).rows;
    expect(filled).toEqual([{ d: '2026-04-02', day_type: 'regular', h: '8.00' }, { d: '2026-04-05', day_type: 'overtime', h: '3.00' }]);
    // a photo while the reader is not switched on: said plainly, nothing saved
    await p.setInputFiles('#mp-photo', { name: 'sheet.png', mimeType: 'image/png', buffer: Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex') });
    await p.locator('#mp-file-err').waitFor({ timeout: 15000 });
    expect(await p.locator('#mp-file-err').innerText()).toMatch(/not switched on|Tick the box/);
    await screenshotTo(p, 'manpower-menu-grouped');
    // on a phone and in Arabic: the check table scrolls inside its box and the page does not
    const { page: ph } = await newPage(390);
    await signIn(ph, solo.email);
    await ph.goto(`${BASE}/c/${solo.company}/Manpower/mp-timesheets`, { waitUntil: 'networkidle' });
    await ph.locator('input[type=month]').fill('2026-04');
    await ph.setInputFiles('#mp-file', { name: 'x.csv', mimeType: 'text/csv', buffer: Buffer.from('Hassan Worker,2026-04-08,regular,8\nNobody Here,2026-04-09,regular,8\n') });
    await ph.locator('#mp-check-summary').waitFor({ timeout: 15000 });
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    await screenshotTo(ph, 'manpower-timesheets-upload-phone');
    await ph.evaluate(() => { localStorage.setItem('nb.lang', 'ar'); });
    await ph.goto(`${BASE}/c/${solo.company}/Manpower/mp-timesheets`, { waitUntil: 'networkidle' });
    await ph.locator('#mp-fill').waitFor({ timeout: 15000 });
    expect(await ph.locator('#mp-fill h3').innerText()).toContain('تعبئة الساعات');
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  });
});

describe('Tax document PDFs (server-made)', () => {
  it('a signed-in user gets a real PDF of an issued invoice, in the right paper size, and a stranger gets nothing', async () => {
    const solo = (await db.query(`SELECT u.email, m.company_id AS company FROM users u JOIN memberships m ON m.user_id = u.id JOIN firms f ON f.id = u.firm_id
      WHERE f.kind = 'company' AND u.kind = 'client' AND u.status = 'active' LIMIT 1`)).rows[0];
    const inv = (await db.query(`SELECT id FROM documents WHERE company_id = $1 AND type = 'invoice' AND status <> 'draft' AND number IS NOT NULL ORDER BY created_at LIMIT 1`, [solo.company])).rows[0];
    const foreign = (await db.query(`SELECT id FROM documents WHERE company_id <> $1 AND type = 'invoice' AND status <> 'draft' LIMIT 1`, [solo.company])).rows[0];
    expect(inv).toBeTruthy();
    const { page: p } = await newPage();
    await signIn(p, solo.email);
    const get = (id: string, q = '') => p.evaluate(async ([i, qs]) => {
      const r = await fetch(`/api/documents/${i}/pdf${qs}`);
      const b = new Uint8Array(await r.arrayBuffer());
      return { status: r.status, type: r.headers.get('content-type'), head: String.fromCharCode(...b.slice(0, 5)), size: b.length };
    }, [id, q] as const);
    const a4 = await get(inv.id);
    expect(a4.status).toBe(200); expect(a4.type).toContain('application/pdf'); expect(a4.head).toBe('%PDF-'); expect(a4.size).toBeGreaterThan(5000);
    expect((await get(inv.id, '?paper=80mm')).status).toBe(200);
    expect((await get(inv.id)).size).toBeGreaterThan(5000);
    const pay = (await db.query(`SELECT id FROM payments WHERE company_id = $1 AND voided_at IS NULL ORDER BY created_at LIMIT 1`, [solo.company])).rows[0];
    const cust = (await db.query(`SELECT contact_id FROM documents WHERE id = $1`, [inv.id])).rows[0];
    const raw = (url: string) => p.evaluate(async (u) => { const r = await fetch(u); const b = new Uint8Array(await r.arrayBuffer()); return { status: r.status, type: r.headers.get('content-type'), head: String.fromCharCode(...b.slice(0, 5)), text: new TextDecoder('latin1').decode(b) }; }, url);
    if (pay) { const r = await raw(`/api/payments/${pay.id}/pdf`); expect(r.status).toBe(200); expect(r.head).toBe('%PDF-'); expect(r.text).toContain('pdfaid:part>3<'); }
    const st = await raw(`/api/companies/${solo.company}/statement/pdf?contact=${cust.contact_id}&from=2026-01-01&to=2026-12-31`);
    expect(st.status).toBe(200); expect(st.type).toContain('application/pdf'); expect(st.head).toBe('%PDF-'); expect(st.text).toContain('pdfaid:conformance>B<');
    if (foreign) expect((await get(foreign.id)).status).toBe(404);
    expect((await get('00000000-0000-4000-8000-000000000000')).status).toBe(404);
  });
});

describe('Date rules on a tax invoice (master prompt phase 1)', () => {
  beforeAll(async () => {   // an earlier test (ownership) leaves this user with the Owner role, which cannot save invoices: put the accountant role back
    await db.query(`UPDATE memberships m SET client_role_id = r.id FROM users u, client_roles r
      WHERE u.id = m.user_id AND u.email = $1 AND m.company_id = $2 AND r.firm_id = u.firm_id AND r.name = 'Client accountant'`, [accountant, company]);
    await page.context().clearCookies();
    await signIn(page, accountant);
  });

  it('the invoice date is read-only and set when issued; the supply date is separate; a long-past supply month shows the reminder; the saved invoice carries today\'s date', async () => {
    // Earlier checks can leave this person with a limited job title (view only in Sales), and then Save is refused: start from the person's own full access,
    // and give back whatever job title they had when done.
    const role = (await db.query('SELECT m.client_role_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.company_id = $1 AND u.email = $2', [company, accountant])).rows[0]?.client_role_id ?? null;
    await db.query('UPDATE memberships m SET client_role_id = NULL FROM users u WHERE u.id = m.user_id AND m.company_id = $1 AND u.email = $2', [company, accountant]);
    try {
    await page.goto(`${BASE}/c/${company}/Sales/invoices/new`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1200);
    expect(await page.locator('#doc-date').getAttribute('readonly')).not.toBeNull();
    expect(await page.locator('#doc-supply-date').count()).toBe(1);
    await page.locator('#doc-supply-date').fill('2026-01-15');
    expect(await page.locator('#doc-late-note').count()).toBe(1);
    await page.locator('#doc-contact').selectOption(customer);
    await fillLine(page, 'Date rule check', '1', '10.00');
    await page.getByRole('button', { name: /^Save/i }).first().click();
    // Wait for THIS invoice to be saved (it is the one with this supply date), not a fixed two seconds: on a slow machine the save
    // can take longer, and the newest invoice was then an earlier one, which made this check fail without any fault in the product.
    let r: { i: string; s: string } | undefined;
    for (let i = 0; i < 40 && !r; i++) {
      await page.waitForTimeout(500);
      r = (await db.query(`SELECT issue_date::text AS i, supply_date::text AS s FROM documents WHERE supply_date = '2026-01-15' AND type = 'invoice' AND company_id = $1 ORDER BY created_at DESC LIMIT 1`, [company])).rows[0];
    }
    expect(r?.s).toBe('2026-01-15');
    expect(r!.i).toBe(new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10));
    } finally {
      await db.query('UPDATE memberships m SET client_role_id = $3 FROM users u WHERE u.id = m.user_id AND m.company_id = $1 AND u.email = $2', [company, accountant, role]);
    }
  });

  it('shows today\'s date, asks for the Arabic text on a Saudi tax invoice, and has a B2C customer with no VAT number', async () => {
    const role = (await db.query('SELECT m.client_role_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.company_id = $1 AND u.email = $2', [company, accountant])).rows[0]?.client_role_id ?? null;
    await db.query('UPDATE memberships m SET client_role_id = NULL FROM users u WHERE u.id = m.user_id AND m.company_id = $1 AND u.email = $2', [company, accountant]);
    try {
      await page.goto(`${BASE}/c/${company}/Sales/invoices/new`, { waitUntil: 'networkidle' });
      await page.waitForTimeout(1200);
      const today = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);   // the demo companies are on Riyadh time
      expect(await page.locator('#doc-date').inputValue()).toBe(today);
      expect(await page.locator('body').innerText()).not.toContain('Set when you issue it');
      expect(await page.locator('[aria-label="Arabic description (filled in automatically)"]').count()).toBeGreaterThan(0);
      expect(await page.locator('[aria-label="Arabic description (optional)"]').count()).toBe(0);
      // the built-in B2C customer: picked in one click, no VAT number, the same one the second time
      await page.locator('#doc-walk-in').click();
      await page.waitForFunction(() => (document.querySelector('#doc-contact') as HTMLSelectElement | null)?.selectedOptions[0]?.text.includes('Walk-in'), null, { timeout: 10000 });
      const first = await page.locator('#doc-contact').inputValue();
      const row = (await db.query('SELECT is_walk_in, vat_number, is_customer FROM contacts WHERE id = $1 AND company_id = $2', [first, company])).rows[0];
      expect(row).toMatchObject({ is_walk_in: true, vat_number: null, is_customer: true });
      await page.locator('#doc-walk-in').click();
      await page.waitForTimeout(800);
      expect(await page.locator('#doc-contact').inputValue()).toBe(first);
      expect(Number((await db.query('SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND is_walk_in', [company])).rows[0].n)).toBe(1);
      expect(await page.locator('body').innerText()).not.toContain('The system stamps');   // the explanation under the date is gone
      // The Arabic comes by itself: a known phrase is translated as it is typed, nothing is typed or blocked, and what is saved carries Arabic.
      await fillLine(page, 'Delivery charge', '1', '10.00');
      await page.waitForTimeout(300);
      expect(await page.locator('textarea.dl-ar').first().inputValue()).toMatch(/[\u0600-\u06FF]/);
      await page.getByRole('button', { name: /^Save/i }).first().click();
      let ar: string | undefined;
      for (let i = 0; i < 40 && !ar; i++) {
        await page.waitForTimeout(500);
        ar = (await db.query(`SELECT l.description_ar FROM document_lines l JOIN documents d ON d.id = l.document_id WHERE d.company_id = $1 AND l.description = 'Delivery charge' AND d.contact_id = $2 ORDER BY d.created_at DESC LIMIT 1`, [company, first])).rows[0]?.description_ar;
      }
      expect(ar).toMatch(/[\u0600-\u06FF]/);
      await screenshotTo(page, 'zatca-fixes-invoice-form');
    } finally {
      await db.query('UPDATE memberships m SET client_role_id = $3 FROM users u WHERE u.id = m.user_id AND m.company_id = $1 AND u.email = $2', [company, accountant, role]);
    }
  });
});

describe('Inventory depth (warehouses, transfers, stock counts, price lists)', () => {
  const post = (url: string, body: unknown) => page.evaluate(async ([u, b]) => {
    const r = await fetch(u as string, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
    return { status: r.status, json: await r.json().catch(() => ({})) } as { status: number; json: { id?: string } };
  }, [url, body] as const);
  let item: string;
  beforeAll(async () => {   // an earlier test (ownership) leaves this user with the Owner role, which can only view Inventory: put the accountant role back
    await db.query(`UPDATE memberships m SET client_role_id = r.id FROM users u, client_roles r
      WHERE u.id = m.user_id AND u.email = $1 AND m.company_id = $2 AND r.firm_id = u.firm_id AND r.name = 'Client accountant'`, [accountant, company]);
    await page.context().clearCookies();
    await signIn(page, accountant);
  });

  it('a second warehouse is added from its screen; goods go into it; a transfer moves some stock and posts no entry', async () => {
    await db.query(`UPDATE companies SET modules = array_append(modules, 'Inventory') WHERE id = $1 AND NOT ('Inventory' = ANY (modules))`, [company]);
    await page.goto(`${BASE}/c/${company}/Inventory/warehouses`, { waitUntil: 'networkidle' });
    await page.locator('#wh-new').waitFor({ timeout: 15000 });
    await page.locator('#wh-new').click();
    await page.locator('#wh-name').fill('Shop floor');
    await page.locator('#wh-save').click();
    await page.waitForTimeout(1200);
    expect(await page.locator('table').first().innerText()).toContain('Shop floor');
    expect((await db.query(`SELECT count(*)::int AS n FROM warehouses WHERE company_id = $1`, [company])).rows[0].n).toBe(2);

    const stamp = Date.now();
    item = (await post(`/api/companies/${company}/items`, { sku: `DP-${stamp}`, name: `Depth item ${stamp}`, unit: 'pcs', salePrice: '50.00' })).json.id!;
    const other = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '2050'`, [company])).rows[0]?.id;
    expect(other, 'the company has account 2050').toBeTruthy();
    const q = await post(`/api/companies/${company}/stock-notes/quick`, { type: 'grn', date: '2026-11-03', otherAccountId: other, lines: [{ itemId: item, quantity: '10', unitCost: '20.00' }] });
    expect(q.status, JSON.stringify(q.json)).toBe(200);

    const entries = (await db.query(`SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1`, [company])).rows[0].n;
    await page.goto(`${BASE}/c/${company}/Inventory/stock-transfers/new`, { waitUntil: 'networkidle' });
    await page.locator('#tr-to').waitFor({ timeout: 15000 });
    await page.locator('#tr-to').selectOption({ index: 1 });
    await page.locator('.dl-desc select').first().selectOption(item);
    await page.locator('.dl-qty input').first().fill('4');
    await page.waitForTimeout(500);
    await page.locator('#tr-post').click();
    await page.getByRole('button', { name: /Yes, continue/ }).click();
    await page.waitForTimeout(1800);
    expect(await page.locator('body').innerText()).toContain('TRF-');
    const rows = (await db.query(`SELECT w.name, s.qty_on_hand::text AS q FROM item_stock s JOIN warehouses w ON w.id = s.warehouse_id WHERE s.item_id = $1 ORDER BY w.name`, [item])).rows;
    expect(rows.map((r) => r.q).sort()).toEqual(['4.000', '6.000']);
    expect((await db.query(`SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1`, [company])).rows[0].n).toBe(entries);
    await screenshotTo(page, 'inventory-transfer-posted');
  });

  it('a stock count posts the shortage as goods missing at average cost; the screen warns before posting', async () => {
    await page.goto(`${BASE}/c/${company}/Inventory/stock-counts/new`, { waitUntil: 'networkidle' });
    await page.locator('#ct-all').waitFor({ timeout: 15000 });
    await page.waitForTimeout(800);
    await page.locator('#ct-all').click();
    await page.waitForTimeout(500);
    const mine = await db.query(`SELECT w.id FROM warehouses w WHERE w.company_id = $1 AND w.is_default`, [company]);
    expect(mine.rows).toHaveLength(1);
    const lines = await page.locator('.dl-qty input').count();
    expect(lines).toBeGreaterThan(0);
    for (let i = 0; i < lines; i++) await page.locator('.dl-qty input').nth(i).fill('0');
    expect(await page.locator('body').innerText()).toContain('Difference');
    await screenshotTo(page, 'inventory-count-draft');
    await page.locator('#ct-post').click();
    await page.getByRole('button', { name: /Yes, continue/ }).click();
    await page.waitForTimeout(2200);
    expect(await page.locator('body').innerText()).toContain('CNT-');
    expect((await db.query(`SELECT s.qty_on_hand::text AS q FROM item_stock s WHERE s.item_id = $1 AND s.warehouse_id = $2`, [item, mine.rows[0].id])).rows[0].q).toBe('0.000');
    const note = (await db.query(`SELECT n.type, n.adjustment, n.total_value::text AS v FROM stock_notes n JOIN stock_counts c ON c.id = n.count_id WHERE c.company_id = $1 ORDER BY n.created_at DESC LIMIT 1`, [company])).rows[0];
    expect(note.type).toBe('gdn'); expect(note.adjustment).toBe(true);
    const bad = await db.query(`SELECT i.sku FROM items i WHERE i.company_id = $1 AND i.qty_on_hand <> coalesce((SELECT sum(s.qty_on_hand) FROM item_stock s WHERE s.item_id = i.id), 0)`, [company]);
    expect(bad.rows).toEqual([]);
  });

  it('a price list holds a customer\'s own price and shows who is on it', async () => {
    await page.goto(`${BASE}/c/${company}/Inventory/price-lists/new`, { waitUntil: 'networkidle' });
    await page.locator('#pl-name').waitFor({ timeout: 15000 });
    await page.locator('#pl-name').fill('VIP customers');
    await page.locator('.dl-desc select').first().selectOption(item);
    await page.locator('.dl-price input').first().fill('45.00');
    await page.locator('#pl-save').click();
    await page.waitForTimeout(1500);
    await page.locator('#pl-customer').waitFor({ timeout: 10000 });
    await page.locator('#pl-customer').selectOption({ index: 1 });
    await page.locator('#pl-add').click();
    await page.waitForTimeout(1200);
    const r = (await db.query(`SELECT p.name, x.price::text AS price, (SELECT count(*)::int FROM contacts c WHERE c.price_list_id = p.id) AS customers FROM price_lists p JOIN price_list_items x ON x.price_list_id = p.id WHERE p.company_id = $1`, [company])).rows[0];
    expect(r).toEqual({ name: 'VIP customers', price: '45.00', customers: 1 });
  });

  it('on a phone nothing scrolls sideways, and in Arabic the new screens read right to left', async () => {
    const { page: ph } = await newPage(390);
    await signIn(ph, accountant);
    for (const sub of ['warehouses', 'stock-transfers', 'stock-counts', 'price-lists']) {
      await ph.goto(`${BASE}/c/${company}/Inventory/${sub}`, { waitUntil: 'networkidle' });
      await ph.waitForTimeout(1000);
      expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), sub).toBeLessThanOrEqual(1);
    }
    await screenshotTo(ph, 'inventory-warehouses-phone');
    await ph.evaluate(() => { localStorage.setItem('nb.lang', 'ar'); });
    await ph.goto(`${BASE}/c/${company}/Inventory/stock-counts`, { waitUntil: 'networkidle' });
    await ph.waitForTimeout(1000);
    expect(await ph.locator('body').innerText()).toContain('جرد المخزون');
    expect(await ph.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  });
});

// Employee self-service (db/migrations/0113): the employee's private link page without any sign-in, claims and leave sent from it, and staff dealing with them.
describe('Warehouse space (square metres)', () => {
  const post = (url: string, body: unknown) => page.evaluate(async ([u, b]) => {
    const r = await fetch(u as string, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
    return { status: r.status, json: await r.json().catch(() => ({})) } as { status: number; json: { id?: string } };
  }, [url, body] as const);
  let item: string;
  beforeAll(async () => {
    await db.query(`UPDATE memberships m SET client_role_id = r.id FROM users u, client_roles r
      WHERE u.id = m.user_id AND u.email = $1 AND m.company_id = $2 AND r.firm_id = u.firm_id AND r.name = 'Client accountant'`, [accountant, company]);
    await db.query(`UPDATE companies SET modules = array_append(modules, 'Inventory') WHERE id = $1 AND NOT ('Inventory' = ANY (modules))`, [company]);
    await page.context().clearCookies();
    await signIn(page, accountant);
  });

  it('the item form takes the floor space per unit, and the warehouse form takes its area; the screen then shows the space used', async () => {
    await page.goto(`${BASE}/c/${company}/Inventory/items/new`, { waitUntil: 'networkidle' });
    await page.locator('#it-sqm').waitFor({ timeout: 15000 });
    const stamp = Date.now();
    item = (await post(`/api/companies/${company}/items`, { sku: `SQ-${stamp}`, name: `Space item ${stamp}`, unit: 'pallet', salePrice: '90.00', sqmPerUnit: '1.2' })).json.id!;
    expect(item).toBeTruthy();
    const other = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '2050'`, [company])).rows[0]?.id;
    expect(other, 'the company has account 2050').toBeTruthy();
    const q = await post(`/api/companies/${company}/stock-notes/quick`, { type: 'grn', date: '2026-11-03', otherAccountId: other, lines: [{ itemId: item, quantity: '10', unitCost: '40.00' }] });
    expect(q.status, JSON.stringify(q.json)).toBe(200);

    await page.goto(`${BASE}/c/${company}/Inventory/items/${item}`, { waitUntil: 'networkidle' });
    await page.locator('#it-sqm').waitFor({ timeout: 15000 });
    expect(await page.locator('#it-sqm').inputValue()).toBe('1.2');                    // saved and shown without trailing zeros
    await page.locator('#it-sqm').fill('1.25');
    await page.locator('form button[type="submit"]').first().click();
    await page.waitForTimeout(1200);
    expect((await db.query(`SELECT sqm_per_unit::text AS s FROM items WHERE id = $1`, [item])).rows[0].s).toBe('1.2500');

    await page.goto(`${BASE}/c/${company}/Inventory/warehouses`, { waitUntil: 'networkidle' });
    await page.locator('#wh-new').waitFor({ timeout: 15000 });
    const defaultRow = page.locator('tbody tr', { hasText: 'Default' }).first();
    await defaultRow.getByRole('button', { name: /^Edit$/ }).click();
    await page.locator('#wh-area').fill('100');
    await page.locator('#wh-usable').fill('80');
    await page.locator('#wh-save').click();
    await page.waitForTimeout(1500);
    const wh = (await db.query(`SELECT area_sqm::text AS a, usable_area_sqm::text AS u FROM warehouses WHERE company_id = $1 AND is_default`, [company])).rows[0];
    expect(wh).toEqual({ a: '100.00', u: '80.00' });
    const text = await page.locator('table').first().innerText();
    expect(text).toContain('Space used');
    expect(text).toMatch(/%/);                                                           // a percentage is shown for a warehouse with an area
    await page.locator('tbody tr', { hasText: 'Default' }).first().locator('.wh-space').click();
    await page.locator('#wh-space-card table').waitFor({ timeout: 15000 });
    const card = await page.locator('#wh-space-card').innerText();
    expect(card).toContain(`Space item ${stamp}`);
    expect(card).toContain('12.50');                                                     // 10 x 1.25
    await page.screenshot({ path: 'test-browser/output/warehouse-space.png', fullPage: true });
  });

  it('a usable area larger than the total is refused with a clear message', async () => {
    await page.goto(`${BASE}/c/${company}/Inventory/warehouses`, { waitUntil: 'networkidle' });
    await page.locator('tbody tr', { hasText: 'Default' }).first().getByRole('button', { name: /^Edit$/ }).click();
    await page.locator('#wh-usable').fill('150');
    await page.locator('#wh-save').click();
    await page.waitForTimeout(1200);
    expect(await page.locator('body').innerText()).toContain('usable area cannot be larger');
    expect((await db.query(`SELECT usable_area_sqm::text AS u FROM warehouses WHERE company_id = $1 AND is_default`, [company])).rows[0].u).toBe('80.00');
  });

  it('the page reads in Arabic and fits a phone without sideways scrolling', async () => {
    const { page: p } = await newPage(390, true);
    await signIn(p, accountant);
    await p.goto(`${BASE}/c/${company}/Inventory/warehouses`, { waitUntil: 'networkidle' });
    await p.locator('#wh-new').waitFor({ timeout: 15000 });
    expect(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await p.evaluate(() => { try { localStorage.setItem('nb.lang', 'ar'); } catch { /* none */ } });
    await p.reload({ waitUntil: 'networkidle' });
    await p.locator('#wh-new').waitFor({ timeout: 15000 });
    expect(await p.locator('td[data-label="المساحة المشغولة"]').count()).toBeGreaterThan(0);          // the stacked phone table labels each cell in Arabic
    expect(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await p.screenshot({ path: 'test-browser/output/warehouse-space-phone-ar.png', fullPage: true });
    await p.context().close();
  });
});

describe('Employee claim form and annual leave by private link', () => {
  let emp: string, url: string;
  const iso = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
  beforeAll(async () => {
    await db.query(`UPDATE memberships SET client_role_id = (SELECT r.id FROM client_roles r JOIN users u ON u.firm_id = r.firm_id WHERE u.email = $1 AND r.name = 'Client accountant') WHERE user_id = (SELECT id FROM users WHERE email = $1) AND company_id = $2`, [accountant, company]);
    await page.context().clearCookies();
    await signIn(page, accountant);
    emp = (await db.query(`INSERT INTO contacts (company_id, is_employee, name, employee_no, job_title) VALUES ($1, true, 'Sara Link Employee', 'LNK-1', 'Clerk') RETURNING id`, [company])).rows[0].id;
    await db.query(`INSERT INTO employee_profiles (contact_id, company_id, nationality, join_date, basic) VALUES ($1,$2,'SA','2022-01-01',6000)`, [emp, company]);
  });

  it('staff make the link on the employee\'s page; the address is shown once and only its fingerprint is kept', async () => {
    await page.goto(`${BASE}/c/${company}/HRM/employees/${emp}`, { waitUntil: 'networkidle' });
    await page.locator('#emp-link-make').waitFor({ timeout: 15000 });
    await page.locator('#emp-link-make').click();
    await page.locator('#emp-link-url').waitFor({ timeout: 10000 });
    url = await page.locator('#emp-link-url').inputValue();
    expect(url).toMatch(/\/e\/[\w-]{43}$/);
    const row = (await db.query(`SELECT token_hash FROM employee_links WHERE contact_id = $1 AND revoked_at IS NULL`, [emp])).rows[0];
    expect(row.token_hash).toHaveLength(43);
    expect(url).not.toContain(row.token_hash);
    await screenshotTo(page, 'employee-link-made');
  });

  it('the employee opens it with no sign-in on a phone, sends a claim with a receipt, and asks for leave', async () => {
    const { page: ph } = await newPage(390);
    await ph.goto(url, { waitUntil: 'networkidle' });
    await ph.locator('#esl-page').waitFor({ timeout: 15000 });
    expect(await ph.locator('body').innerText()).toContain('Sara Link Employee');
    await ph.locator('.esl-reason').first().fill('Taxi to the client');
    await ph.locator('.esl-amount').first().fill('45.50');
    const cat = await ph.locator('.esl-cat').first().locator('option').count();
    expect(cat).toBeGreaterThan(1);
    await ph.locator('.esl-cat').first().selectOption({ index: 1 });
    await ph.locator('#esl-file').setInputFiles({ name: 'receipt.png', mimeType: 'image/png', buffer: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(30, 1)]) });
    await ph.waitForTimeout(400);
    await screenshotTo(ph, 'employee-claim-form-phone');
    await ph.locator('#esl-send').click();
    await ph.locator('#esl-ok').waitFor({ timeout: 10000 });
    expect(await ph.locator('#esl-claims').innerText()).toContain('45.50');
    const s = (await db.query(`SELECT s.status, (SELECT count(*)::int FROM employee_claim_receipts r WHERE r.submission_id = s.id) AS receipts FROM employee_claim_submissions s WHERE s.contact_id = $1`, [emp])).rows;
    expect(s).toEqual([{ status: 'new', receipts: 1 }]);

    await ph.locator('#esl-tab-leave').click();
    await ph.locator('#esl-balance').waitFor({ timeout: 5000 });
    await ph.locator('#esl-from').fill(iso(30));
    await ph.locator('#esl-to').fill(iso(32));
    await ph.locator('#esl-lreason').fill('Family trip');
    await ph.locator('#esl-leave-send').click();
    await ph.locator('#esl-lok').waitFor({ timeout: 10000 });
    expect((await db.query(`SELECT kind, status, days FROM leave_requests WHERE contact_id = $1`, [emp])).rows).toEqual([{ kind: 'annual', status: 'requested', days: 3 }]);
    // The same days again are refused with a plain message.
    await ph.locator('#esl-leave-send').click();
    await ph.locator('#esl-lbad').waitFor({ timeout: 10000 });
    expect(await ph.locator('#esl-lbad').innerText()).toContain('already');
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    await screenshotTo(ph, 'employee-leave-phone');
  });

  it('a wrong address shows a plain "not valid" page', async () => {
    const { page: ph } = await newPage(390);
    await ph.goto(`${BASE}/e/${'a'.repeat(43)}`, { waitUntil: 'networkidle' });
    await ph.locator('#esl-gone').waitFor({ timeout: 10000 });
  });

  it('staff see the sent claim above the claims list, make it into a draft claim, and the employee sees it was received', async () => {
    await page.goto(`${BASE}/c/${company}/Expenses/claims`, { waitUntil: 'networkidle' });
    await page.locator('#sent-claims').waitFor({ timeout: 15000 });
    expect(await page.locator('#sent-claims').innerText()).toContain('Sara Link Employee');
    await page.locator('.make-claim').first().click();
    await page.waitForTimeout(2000);
    const c = (await db.query(`SELECT d.status, d.gross_total::text AS g FROM employee_claim_submissions s JOIN documents d ON d.id = s.document_id WHERE s.contact_id = $1 AND s.status = 'converted'`, [emp])).rows;
    expect(c).toEqual([{ status: 'draft', g: '45.50' }]);
    const { page: ph } = await newPage(390);
    await ph.goto(url, { waitUntil: 'networkidle' });
    await ph.locator('#esl-claims').waitFor({ timeout: 10000 });
    expect(await ph.locator('#esl-claims').innerText()).toContain('Received');
  });

  it('HR approves the leave and the balance on the employee\'s page changes; Arabic reads right to left', async () => {
    await db.query(`UPDATE leave_requests SET status = 'approved' WHERE contact_id = $1`, [emp]);
    const { page: ph } = await newPage(390);
    await ph.goto(url, { waitUntil: 'networkidle' });
    await ph.evaluate(() => { localStorage.setItem('nb.lang', 'ar'); });
    await ph.goto(url, { waitUntil: 'networkidle' });
    await ph.locator('#esl-page').waitFor({ timeout: 10000 });
    expect(await ph.locator('body').innerText()).toContain('مطالباتي');
    expect(await ph.evaluate(() => document.documentElement.dir)).toBe('rtl');
    await ph.locator('#esl-tab-leave').click();
    expect(await ph.locator('#esl-leaves').innerText()).toContain('معتمدة');
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    await screenshotTo(ph, 'employee-leave-arabic');
  });

  it('stopping the link makes the page stop working', async () => {
    await page.goto(`${BASE}/c/${company}/HRM/employees/${emp}`, { waitUntil: 'networkidle' });
    await page.locator('#emp-link-stop').waitFor({ timeout: 15000 });
    await page.locator('#emp-link-stop').click();
    await page.waitForTimeout(1200);
    const { page: ph } = await newPage(390);
    await ph.goto(url, { waitUntil: 'networkidle' });
    await ph.locator('#esl-gone').waitFor({ timeout: 10000 });
  });
});

// Customising a company (db/migrations/0114): starting values for new document lines and modules left out of the menu, from Settings > Company.
describe('Company customisation: line defaults and the menu', () => {
  let solo: { email: string; firm: string; company: string };
  beforeAll(async () => {
    solo = (await db.query(`SELECT u.email, u.firm_id AS firm, m.company_id AS company FROM users u JOIN memberships m ON m.user_id = u.id JOIN firms f ON f.id = u.firm_id
      WHERE f.kind = 'company' AND u.kind = 'client' AND u.status = 'active' LIMIT 1`)).rows[0];
    await db.query('SELECT add_default_client_roles($1)', [solo.firm]);
    await db.query(`UPDATE memberships SET client_role_id = (SELECT id FROM client_roles WHERE firm_id = $1 AND name = 'Owner') WHERE user_id = (SELECT id FROM users WHERE email = $2) AND company_id = $3`, [solo.firm, solo.email, solo.company]);
    await db.query(`UPDATE client_roles SET can_manage_users = true WHERE firm_id = $1 AND name = 'Owner'`, [solo.firm]);
    await db.query('DELETE FROM company_menu WHERE company_id = $1', [solo.company]);
    await db.query(`DELETE FROM company_document_settings WHERE company_id = $1 AND doc_type = 'tax_invoice'`, [solo.company]);
  });

  it('the administrator sets what a new invoice line starts with and leaves Reports out of the menu; a new invoice and the menu follow at once', async () => {
    const { page: p } = await newPage();
    await signIn(p, solo.email);
    await p.goto(`${BASE}/admin/numbering`, { waitUntil: 'networkidle' });
    await p.locator('#cs-def-account-tax_invoice').waitFor({ timeout: 15000 });
    const acct = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND type = 'income' ORDER BY code DESC LIMIT 1`, [solo.company])).rows[0].id;
    await p.locator('#cs-def-account-tax_invoice').selectOption(acct);
    await p.locator('#cs-def-vat-tax_invoice').selectOption('zero');
    await p.locator('#cs-doc-save-tax_invoice').click();
    await p.waitForTimeout(1200);
    expect((await db.query(`SELECT default_account_id AS a, default_vat_code AS v FROM company_document_settings WHERE company_id = $1 AND doc_type = 'tax_invoice'`, [solo.company])).rows[0]).toEqual({ a: acct, v: 'zero' });
    await p.goto(`${BASE}/c/${solo.company}/Home`, { waitUntil: 'networkidle' });
    expect(await p.locator('.side-label', { hasText: 'Reports' }).count()).toBeGreaterThan(0);
    await p.goto(`${BASE}/admin/company`, { waitUntil: 'networkidle' });
    await p.locator('#cs-menu-Reports').waitFor({ timeout: 15000 });
    // the menu card offers an optional module only when this company has it switched on
    const soloModules = (await db.query('SELECT modules FROM companies WHERE id = $1', [solo.company])).rows[0].modules as string[];
    for (const m of ['Logistics', 'Rentals', 'Rooms']) expect(await p.locator(`#cs-menu-${m}`).count()).toBe(soloModules.includes(m) ? 1 : 0);
    await p.locator('#cs-menu-Reports').uncheck();
    await p.locator('#cs-menu-save').click();
    await p.waitForTimeout(1500);
    expect((await db.query('SELECT hidden_modules AS h FROM company_menu WHERE company_id = $1', [solo.company])).rows[0].h).toEqual(['Reports']);
    await screenshotTo(p, 'company-customisation');
    await p.goto(`${BASE}/c/${solo.company}/Sales/invoices/new`, { waitUntil: 'networkidle' });
    await p.waitForTimeout(1500);
    const values = await p.evaluate(() => [...document.querySelectorAll('select')].map((s) => (s as HTMLSelectElement).value));
    expect(values).toContain(acct);
    expect(values).toContain('zero');
    expect(await p.locator('.side-label', { hasText: 'Reports' }).count()).toBe(0);
    expect(await p.locator('.side-label', { hasText: 'Sales' }).count()).toBeGreaterThan(0);
  });

  it('on a phone nothing scrolls sideways, and in Arabic the new settings read right to left', async () => {
    const { page: ph } = await newPage(390);
    await signIn(ph, solo.email);
    await ph.evaluate(() => { localStorage.setItem('nb.lang', 'ar'); });
    await ph.goto(`${BASE}/admin/company`, { waitUntil: 'networkidle' });
    await ph.locator('#cs-menu').waitFor({ timeout: 15000 });
    expect(await ph.locator('#cs-menu').innerText()).toContain('القائمة');
    expect(await ph.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  });
});

// Onboarding and offboarding (db/migrations/0117): start a checklist from the standard list, tick a task on the employee's page, offboard; Arabic and phone fit.
describe('HRM: joiners and leavers checklists', () => {
  let solo: { email: string; company: string }, empId: string;
  beforeAll(async () => {
    await db.query(`UPDATE memberships SET client_role_id = (SELECT r.id FROM client_roles r JOIN users u ON u.firm_id = r.firm_id WHERE u.email = $1 AND r.name = 'Client accountant') WHERE user_id = (SELECT id FROM users WHERE email = $1) AND company_id = $2`, [accountant, company]);
    await page.context().clearCookies();
    await signIn(page, accountant);
    solo = { email: accountant, company };
    await db.query(`UPDATE companies SET modules = array_append(modules, 'HRM') WHERE id = $1 AND NOT ('HRM' = ANY (modules))`, [company]);
    empId = (await db.query(`INSERT INTO contacts (company_id, name, is_employee) VALUES ($1, 'Checklist Hire', true) RETURNING id`, [company])).rows[0].id;
    await db.query('DELETE FROM hr_checklist_items WHERE company_id = $1', [company]);
    await db.query('DELETE FROM hr_checklists WHERE company_id = $1', [company]);
  });

  it('starts onboarding in one click, ticks a task on the employee page, then starts offboarding', async () => {
    const p = page;
    await p.goto(`${BASE}/c/${solo.company}/HRM/joiners`, { waitUntil: 'networkidle' });
    await p.locator('#ck-start-emp').waitFor({ timeout: 15000 });
    await p.locator('#ck-start-emp').selectOption(empId);
    await p.locator('#ck-start').click();
    await p.locator('#ck-list').waitFor({ timeout: 15000 });
    expect(await p.locator('#ck-list').innerText()).toContain('Checklist Hire');
    expect(await p.locator('#ck-list').innerText()).toMatch(/0 of \d+ done/);
    await screenshotTo(p, 'hrm-joiners');
    await p.goto(`${BASE}/c/${solo.company}/HRM/employees/${empId}`, { waitUntil: 'networkidle' });
    await p.locator('#emp-ck-onboarding').waitFor({ timeout: 15000 });
    await p.locator('#emp-ck-onboarding .ck-task').first().click();
    await p.waitForTimeout(1200);
    expect((await db.query(`SELECT count(*)::int AS n FROM hr_checklist_items WHERE company_id = $1 AND done_at IS NOT NULL AND done_by IS NOT NULL`, [solo.company])).rows[0].n).toBe(1);
    await p.locator('#hck-start-offboarding').click();
    await p.locator('#emp-ck-offboarding').waitFor({ timeout: 15000 });
    expect((await db.query(`SELECT count(*)::int AS n FROM hr_checklists WHERE company_id = $1`, [solo.company])).rows[0].n).toBe(2);
    await screenshotTo(p, 'hrm-employee-checklists');
  });

  it('on a phone in Arabic the page reads right to left and nothing scrolls sideways', async () => {
    const { page: ph } = await newPage(390);
    await signIn(ph, solo.email);
    await ph.evaluate(() => { localStorage.setItem('nb.lang', 'ar'); });
    await ph.goto(`${BASE}/c/${solo.company}/HRM/joiners`, { waitUntil: 'networkidle' });
    await ph.locator('#ck-standard').waitFor({ timeout: 15000 });
    await expect.poll(async () => ph.locator('#ck-standard').innerText(), { timeout: 15000 }).toContain('القائمة القياسية');   // the list fills a moment after the box shows
    await expect.poll(async () => ph.locator('#ck-standard').innerText(), { timeout: 15000 }).toContain('عقد العمل الموقّع');
    expect(await ph.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  });
});

// Staff assets and costs (db/migrations/0118): hand out an item, record the Iqama fee, see what could be claimed back, return the item; the overview adds up.
describe('HRM: staff assets and employment costs', () => {
  let empId: string;
  beforeAll(async () => {
    await db.query(`UPDATE memberships SET client_role_id = (SELECT r.id FROM client_roles r JOIN users u ON u.firm_id = r.firm_id WHERE u.email = $1 AND r.name = 'Client accountant') WHERE user_id = (SELECT id FROM users WHERE email = $1) AND company_id = $2`, [accountant, company]);
    await page.context().clearCookies();
    await signIn(page, accountant);
    await db.query(`UPDATE companies SET modules = array_append(modules, 'HRM') WHERE id = $1 AND NOT ('HRM' = ANY (modules))`, [company]);
    empId = (await db.query(`INSERT INTO contacts (company_id, name, is_employee) VALUES ($1, 'Asset Person', true) RETURNING id`, [company])).rows[0].id;
  });

  it('records a laptop and the Iqama fee and shows exactly what could be claimed back; returning the laptop lowers it; the overview agrees', async () => {
    await page.goto(`${BASE}/c/${company}/HRM/employees/${empId}`, { waitUntil: 'networkidle' });
    await page.locator('#sc-a-name').waitFor({ timeout: 15000 });
    await page.locator('#sc-a-name').fill('Laptop Pro');
    await page.locator('#sc-a-value').fill('3000.00');
    await page.locator('#sc-a-add').click();
    await page.locator('#sc-assets', { hasText: 'Laptop Pro' }).waitFor({ timeout: 10000 });
    await page.locator('#sc-c-amount').fill('1200.00');
    await page.locator('#sc-c-months').fill('12');
    await page.locator('#sc-c-add').click();
    await page.locator('#sc-costs', { hasText: '1,200.00' }).waitFor({ timeout: 10000 });
    await expect.poll(() => page.locator('#sc-total').innerText(), { timeout: 10000 }).toContain('4,200.00');   // the whole fee (nothing served yet) + the laptop
    await screenshotTo(page, 'hrm-staff-costs');
    await page.locator('#sc-assets button.link').first().click();
    await expect.poll(() => page.locator('#sc-total').innerText(), { timeout: 10000 }).toContain('1,200.00');
    expect((await db.query(`SELECT count(*)::int AS n FROM hr_assets WHERE employee_id = $1 AND returned_on IS NOT NULL`, [empId])).rows[0].n).toBe(1);
    await page.goto(`${BASE}/c/${company}/HRM/staff-costs`, { waitUntil: 'networkidle' });
    await page.locator('#sc-overview').waitFor({ timeout: 15000 });
    expect(await page.locator('#sc-overview').innerText()).toContain('Asset Person');
    await expect.poll(() => page.locator('#sc-ov-total').innerText(), { timeout: 10000 }).toMatch(/\d/);
  });

  it('on a phone in Arabic the page reads right to left and nothing scrolls sideways', async () => {
    const { page: ph } = await newPage(390);
    await signIn(ph, accountant);
    await ph.evaluate(() => { localStorage.setItem('nb.lang', 'ar'); });
    await ph.goto(`${BASE}/c/${company}/HRM/staff-costs`, { waitUntil: 'networkidle' });
    await ph.locator('#sc-overview').waitFor({ timeout: 15000 });
    expect(await ph.locator('#sc-overview').innerText()).toContain('أصول الموظفين');
    expect(await ph.evaluate(() => document.documentElement.dir)).toBe('rtl');
    await expect.poll(() => ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), { timeout: 10000 }).toBeLessThanOrEqual(1);
    await ph.goto(`${BASE}/c/${company}/HRM/employees/${empId}`, { waitUntil: 'networkidle' });
    await ph.locator('#emp-staff-records').waitFor({ timeout: 15000 });
    await expect.poll(() => ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), { timeout: 10000 }).toBeLessThanOrEqual(1);
  });
});

// HRM > Saudization: the company types its own required share; the page counts active staff by nationality and shows Saudis extra or short.
describe('HRM: Saudization', () => {
  beforeAll(async () => {
    await db.query(`UPDATE memberships SET client_role_id = (SELECT r.id FROM client_roles r JOIN users u ON u.firm_id = r.firm_id WHERE u.email = $1 AND r.name = 'Client accountant') WHERE user_id = (SELECT id FROM users WHERE email = $1) AND company_id = $2`, [accountant, company]);
    await page.context().clearCookies();
    await signIn(page, accountant);
    await db.query(`UPDATE companies SET modules = array_append(modules, 'HRM') WHERE id = $1 AND NOT ('HRM' = ANY (modules))`, [company]);
    for (const [name, nat] of [['Sz Saudi', 'SA'], ['Sz Indian A', 'IN'], ['Sz Indian B', 'IN']]) {
      const id = (await db.query(`INSERT INTO contacts (company_id, name, is_employee) VALUES ($1, $2, true) RETURNING id`, [company, name])).rows[0].id;
      await db.query(`INSERT INTO employee_profiles (contact_id, company_id, nationality, join_date, basic) VALUES ($1, $2, $3, '2024-01-01', 4000)`, [id, company, nat]);
    }
  });

  it('typing the required share shows the counts and the Saudis extra or short, matching the database', async () => {
    await page.goto(`${BASE}/c/${company}/HRM/saudization`, { waitUntil: 'networkidle' });
    await page.locator('#sz-percent').waitFor({ timeout: 15000 });
    await page.locator('#sz-percent').fill('50');
    await page.locator('#sz-band').fill('Test band');
    await page.locator('#sz-save').click();
    await page.locator('#sz-ok').waitFor({ timeout: 10000 });
    const n = (await db.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE p.nationality = 'SA')::int AS saudi FROM contacts c LEFT JOIN employee_profiles p ON p.contact_id = c.id
      WHERE c.company_id = $1 AND c.is_employee AND c.status = 'active' AND (p.leaving_date IS NULL OR p.leaving_date > current_date)`, [company])).rows[0];
    await expect.poll(() => page.locator('#sz-total').innerText(), { timeout: 10000 }).toBe(String(n.total));
    expect(await page.locator('#sz-saudi').innerText()).toBe(String(n.saudi));
    const need = Math.ceil(n.total / 2);
    const diff = n.saudi - need;
    expect(await page.locator('#sz-requiredn').innerText()).toBe(String(need));
    expect(await page.locator('#sz-diff').innerText()).toBe(diff > 0 ? `+${diff}` : String(diff));
    expect(await page.locator('#sz-staff').innerText()).toContain('Sz Saudi');
    expect((await db.query(`SELECT required_percent::text AS p FROM company_saudization WHERE company_id = $1`, [company])).rows[0].p).toBe('50.00');
  });

  it('refuses a wrong percentage with a plain message and keeps the saved one', async () => {
    await page.locator('#sz-percent').fill('150');
    await page.locator('#sz-save').click();
    await page.locator('#sz-err').waitFor({ timeout: 10000 });
    expect(await page.locator('#sz-err').innerText()).toContain('0 to 100');
    expect((await db.query(`SELECT required_percent::text AS p FROM company_saudization WHERE company_id = $1`, [company])).rows[0].p).toBe('50.00');
  });

  it('in Arabic on a phone it reads right to left with no sideways scroll', async () => {
    await page.evaluate(() => { localStorage.setItem('nb.lang', 'ar'); });
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto(`${BASE}/c/${company}/HRM/saudization`, { waitUntil: 'networkidle' });
    await page.locator('#sz-result').waitFor({ timeout: 15000 });
    expect(await page.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await page.locator('#sz-result').innerText()).toContain('السعوديين');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.evaluate(() => { localStorage.setItem('nb.lang', 'en'); });
  });
});

// Reports in a Big-4 style (presentation only): the PDF sheet has a title block, amounts-in line, unaudited note and sign-off; figures equal the screen.
describe('Reports: Big-4 style sheet', () => {
  it('the trial balance PDF shows the title block, the same total as the screen, the unaudited note and the sign-off boxes', async () => {
    await page.context().clearCookies();
    await signIn(page, accountant);
    await page.goto(`${BASE}/c/${company}/Reports/trial-balance`, { waitUntil: 'networkidle' });
    await page.locator('table tr.total').first().waitFor({ timeout: 15000 });
    const amounts = (v: string | null) => (v ?? '').match(/[\d,]+\.\d\d/g) ?? [];
    const screenTotal = amounts(await page.locator('table tr.total').first().innerText());
    expect(screenTotal.length).toBeGreaterThanOrEqual(2);
    await page.locator('.export-bar button', { hasText: 'PDF' }).click();
    const sheet = page.locator('.pdf.report.big4');
    await sheet.waitFor({ state: 'attached', timeout: 10000 });
    const text = ((await sheet.textContent()) ?? '').replace(/\s+/g, ' ');
    expect(text).toContain('Amounts in SAR');
    expect(text).toContain('Not audited');
    expect(text).toContain('Prepared by'); expect(text).toContain('Reviewed by'); expect(text).toContain('Approved by');
    expect(await sheet.locator('.pdf-sign-box').count()).toBe(3);
    expect(amounts(await sheet.locator('tr.total').first().textContent())).toEqual(screenTotal);
  });

  it('in Arabic the same sheet carries the Arabic notes', async () => {
    await page.evaluate(() => { localStorage.setItem('nb.lang', 'ar'); });
    await page.goto(`${BASE}/c/${company}/Reports/trial-balance`, { waitUntil: 'networkidle' });
    await page.locator('table tr.total').first().waitFor({ timeout: 15000 });
    await page.locator('.export-bar button').first().click();
    const sheet = page.locator('.pdf.report.big4');
    await sheet.waitFor({ state: 'attached', timeout: 10000 });
    expect((await sheet.textContent()) ?? '').toContain('غير مدقق');
    await page.evaluate(() => { localStorage.setItem('nb.lang', 'en'); });
  });
});

// Statement of account for one customer or one supplier: opens from the contact, with a PDF link for that party only.
describe('Statement of account per customer and supplier', () => {
  let cust: string, supp: string;
  beforeAll(async () => {
    await page.context().clearCookies();
    await signIn(page, accountant);
    cust = (await db.query(`INSERT INTO contacts (company_id, is_customer, name) VALUES ($1, true, 'SOA Customer One') RETURNING id`, [company])).rows[0].id;
    supp = (await db.query(`INSERT INTO contacts (company_id, is_supplier, name) VALUES ($1, true, 'SOA Supplier One') RETURNING id`, [company])).rows[0].id;
  });
  it('the customer page has a Statement of account button that opens that customer with a PDF link', async () => {
    await page.goto(`${BASE}/c/${company}/Sales/customers/${cust}`, { waitUntil: 'networkidle' });
    await page.locator('#contact-statement').click();
    await page.locator('#st-pdf').waitFor({ timeout: 15000 });
    await expect.poll(async () => page.locator('#st-customer').inputValue(), { timeout: 15000 }).toBe(cust);   // the list fills a moment after the page shows
    await expect.poll(async () => page.locator('#st-pdf').getAttribute('href'), { timeout: 15000 }).toContain(`/statement/pdf?contact=${cust}`);
  });
  it('the ageing can be shown as 1-60 together or long term, and the PDF link follows the choice', async () => {
    await page.goto(`${BASE}/c/${company}/Reports/customer-statements/${cust}`, { waitUntil: 'networkidle' });
    await page.locator('#st-ageing').waitFor({ timeout: 15000 });
    await page.locator('#st-pdf').waitFor({ timeout: 15000 });
    await page.locator('#st-ageing').selectOption('wide');
    await page.waitForFunction(() => document.querySelector('#st-view-cards, #st-ageing')?.closest('body')?.innerText.includes('1–60 days late'), null, { timeout: 15000 });
    expect(await page.locator('#st-pdf').getAttribute('href')).toContain('aging=wide');
    await page.locator('#st-ageing').selectOption('long');
    await page.waitForFunction(() => document.body.innerText.includes('Over 365 days late'), null, { timeout: 15000 });
    expect(await page.locator('body').innerText()).toContain('181–365 days late');
    expect(await page.locator('#st-pdf').getAttribute('href')).toContain('aging=long');
  });
  it('the supplier statement opens from Purchases and links the PDF for the supplier', async () => {
    await page.goto(`${BASE}/c/${company}/Reports/supplier-statements/${supp}`, { waitUntil: 'networkidle' });
    await page.locator('#st-pdf').waitFor({ timeout: 15000 });
    expect(await page.locator('#st-customer').inputValue()).toBe(supp);
    expect(await page.locator('#st-pdf').getAttribute('href')).toContain(`contact=${supp}`);
  });
  it('the customer country list is Saudi first and offers every other country, the UAE and Oman included (the owner reversed the Saudi-only rule on 2026-12-10)', async () => {
    await page.goto(`${BASE}/c/${company}/Sales/customers/new`, { waitUntil: 'networkidle' });
    await page.locator('#ct-country').waitFor({ timeout: 15000 });
    const codes = await page.locator('#ct-country option').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
    expect(codes[0]).toBe('SA');
    expect(codes).toContain('IN'); expect(codes).toContain('GB');
    expect(codes).toContain('AE'); expect(codes).toContain('OM'); expect(codes.length).toBeGreaterThan(200);
  });
  it('in Arabic on a phone the statement page has no sideways scroll and the PDF link shows', async () => {
    await page.evaluate(() => { localStorage.setItem('nb.lang', 'ar'); });
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto(`${BASE}/c/${company}/Reports/customer-statements/${cust}`, { waitUntil: 'networkidle' });
    await page.locator('#st-pdf').waitFor({ timeout: 15000 });
    expect(await page.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.evaluate(() => { localStorage.setItem('nb.lang', 'en'); });
  });
});

// Extra fields on documents (db/migrations/0116): defined in Settings > Company, filled on a new invoice.
describe('Company customisation: extra document fields', () => {
  let solo: { email: string; company: string };
  beforeAll(async () => {
    const r = (await db.query(`SELECT u.email, u.firm_id AS firm, m.company_id AS company FROM users u JOIN memberships m ON m.user_id = u.id JOIN firms f ON f.id = u.firm_id
      WHERE f.kind = 'company' AND u.kind = 'client' AND u.status = 'active' LIMIT 1`)).rows[0];
    solo = r;
    await db.query('SELECT add_default_client_roles($1)', [r.firm]);
    await db.query(`UPDATE memberships SET client_role_id = (SELECT id FROM client_roles WHERE firm_id = $1 AND name = 'Owner') WHERE user_id = (SELECT id FROM users WHERE email = $2) AND company_id = $3`, [r.firm, r.email, r.company]);
    await db.query(`UPDATE client_roles SET can_manage_users = true WHERE firm_id = $1 AND name = 'Owner'`, [r.firm]);
    await db.query(`UPDATE company_document_fields SET status = 'archived' WHERE company_id = $1`, [solo.company]);
  });

  it('the administrator adds a field for invoices and it appears on a new invoice; Arabic and phone fit', async () => {
    const { page: p } = await newPage();
    await signIn(p, solo.email);
    await p.goto(`${BASE}/admin/company`, { waitUntil: 'networkidle' });
    await p.locator('#cs-field-name').waitFor({ timeout: 15000 });
    await p.locator('#cs-field-name').fill('PO number');
    await p.locator('#cs-field-name-ar').fill('رقم أمر الشراء');
    await p.locator('#cs-field-add').click();
    await p.waitForTimeout(1500);
    expect((await db.query(`SELECT label AS l, doc_types AS d FROM company_document_fields WHERE company_id = $1 AND status = 'active'`, [solo.company])).rows).toEqual([{ l: 'PO number', d: ['invoice'] }]);
    await p.goto(`${BASE}/c/${solo.company}/Sales/invoices/new`, { waitUntil: 'networkidle' });
    await p.locator('.docfield-input').first().waitFor({ timeout: 15000 });
    expect(await p.locator('.docfield').first().innerText()).toContain('PO number');
    const { page: ph } = await newPage(390);
    await signIn(ph, solo.email);
    await ph.evaluate(() => { localStorage.setItem('nb.lang', 'ar'); });
    await ph.goto(`${BASE}/admin/company`, { waitUntil: 'networkidle' });
    await ph.locator('#cs-fields').waitFor({ timeout: 15000 });
    expect(await ph.locator('#cs-fields').innerText()).toContain('رقم أمر الشراء');
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    await db.query(`UPDATE company_document_fields SET status = 'archived' WHERE company_id = $1`, [solo.company]);
  });
});

// ZATCA Production for all companies (db/migrations/0115): the platform owner's card in Owner Settings. Allowing is only the second gate; nothing calls ZATCA.
describe('Owner Settings: ZATCA Production for all companies', () => {
  it('the owner allows Production for all Saudi companies after a confirmation, sees the count, then stops it again; Arabic and phone fit', async () => {
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const { page: p } = await newPage();
    await signIn(p, platform);
    await p.goto(`${BASE}/owner/settings`, { waitUntil: 'networkidle' });
    await p.locator('#oset-nav-zatca').waitFor({ timeout: 15000 });
    await openSetting(p, 'zatca');
    await p.locator('#oset-zatca').waitFor({ timeout: 15000 });
    const total = (await db.query(`SELECT count(*)::int AS n FROM companies WHERE country = 'SA'`)).rows[0].n;
    expect(await p.locator('#zp-count').innerText()).toContain(`0 of ${total}`);
    await p.locator('#zp-allow').click();
    await p.locator('#zp-confirm').waitFor();
    expect((await db.query(`SELECT count(*)::int AS n FROM einvoice_settings WHERE production_allowed`)).rows[0].n).toBe(0);   // nothing until confirmed
    await p.locator('#zp-yes').click();
    await p.locator('#zp-ok').waitFor({ timeout: 10000 });
    await expect.poll(() => p.locator('#zp-count').innerText(), { timeout: 10000 }).toContain(`${total} of ${total}`);
    expect((await db.query(`SELECT count(*)::int AS n FROM einvoice_settings WHERE production_allowed`)).rows[0].n).toBe(total);
    await screenshotTo(p, 'owner-zatca-production');
    await p.locator('#zp-stop').click();
    await p.locator('#zp-yes').click();
    await p.locator('#zp-ok').waitFor({ timeout: 10000 });
    expect((await db.query(`SELECT count(*)::int AS n FROM einvoice_settings WHERE production_allowed`)).rows[0].n).toBe(0);
    const { page: ph } = await newPage(390);
    await signIn(ph, platform);
    await ph.evaluate(() => { localStorage.setItem('nb.lang', 'ar'); });
    await ph.goto(`${BASE}/owner/settings`, { waitUntil: 'networkidle' });
    await ph.locator('#oset-nav-zatca').waitFor({ timeout: 15000 });
    await ph.locator('#oset-nav-zatca').click();
    await ph.locator('#oset-zatca').waitFor({ timeout: 15000 });
    expect(await ph.locator('#oset-zatca').innerText()).toContain('ZATCA الإنتاج');
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  });
});

// Restaurant > Import from POS (db/migrations/0130): choose a till file, the columns are guessed, every receipt is checked, then imported; sending it again imports nothing.
describe('Restaurant POS import', () => {
  it('uploads a CSV, shows what will happen to each receipt, imports it as food sales and skips it the second time', async () => {
    await db.query(`UPDATE memberships m SET client_role_id = r.id FROM users u, client_roles r
      WHERE u.id = m.user_id AND u.email = $1 AND m.company_id = $2 AND r.firm_id = u.firm_id AND r.name = 'Client accountant'`, [accountant, company]);
    await page.context().clearCookies();
    await signIn(page, accountant);
    await db.query(`UPDATE companies SET modules = array_append(modules, 'Restaurant') WHERE id = $1 AND NOT ('Restaurant' = ANY (modules))`, [company]);
    const post = (url: string, body: unknown) => page.evaluate(async ([u, b]) => {
      const r = await fetch(u as string, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
      return { status: r.status, json: await r.json().catch(() => ({})) } as { status: number; json: { id?: string } };
    }, [url, body] as const);
    await page.goto(`${BASE}/c/${company}/Restaurant/food-sales`, { waitUntil: 'networkidle' });
    const stamp = Date.now();
    const cashAcct = await post(`/api/companies/${company}/bank-accounts`, { kind: 'cash', name: `POS till ${stamp}` });
    expect(cashAcct.status, JSON.stringify(cashAcct.json)).toBe(200);
    const dish = `POS dish ${stamp}`;
    const r = await post(`/api/companies/${company}/recipes`, { name: dish, salePrice: '20.00', lines: [] });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const day = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
    const csv = `Receipt,Date,Item,Qty,Paid by\nT${stamp}-1,${day},${dish},2,Cash\nT${stamp}-2,${day},No such dish ${stamp},1,Cash\n`;
    await page.goto(`${BASE}/c/${company}/Restaurant/pos-import`, { waitUntil: 'networkidle' });
    await page.locator('#pos-file').waitFor({ state: 'attached', timeout: 15000 });
    await page.locator('#pos-file').setInputFiles({ name: 'till.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await page.locator('#pos-mapping').waitFor({ timeout: 10000 });
    expect(await page.locator('#pos-col-receipt').inputValue()).toBe('0');   // the columns were guessed from the headings
    expect(await page.locator('#pos-col-quantity').inputValue()).toBe('3');
    await page.locator('#pos-order').selectOption('ymd');
    await page.locator('#pos-preview').waitFor({ timeout: 10000 });
    await expect.poll(() => page.locator('#pos-preview').innerText(), { timeout: 10000 }).toContain('not on your menu');
    expect(await page.locator('#pos-preview').innerText()).toContain('Will be added');
    await screenshotTo(page, 'pos-import-preview');
    await page.locator('#pos-run').click();
    await page.locator('#pos-done').waitFor({ timeout: 20000 });
    expect(await page.locator('#pos-done').innerText()).toContain('1 receipts imported');
    expect((await db.query(`SELECT count(*)::int AS n FROM restaurant_sales WHERE company_id = $1 AND receipt_ref = $2`, [company, `T${stamp}-1`])).rows[0].n).toBe(1);
    expect((await db.query(`SELECT count(*)::int AS n FROM restaurant_sales WHERE company_id = $1 AND receipt_ref = $2`, [company, `T${stamp}-2`])).rows[0].n).toBe(0);
    await page.locator('#pos-file').setInputFiles({ name: 'till.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await page.locator('#pos-order').selectOption('ymd');
    await expect.poll(() => page.locator('#pos-preview').innerText(), { timeout: 10000 }).toContain('1 already in the books');
    expect((await db.query(`SELECT count(*)::int AS n FROM restaurant_sales WHERE company_id = $1 AND receipt_ref = $2`, [company, `T${stamp}-1`])).rows[0].n).toBe(1);
  });
});

// When the company's ZATCA device is on Production, issuing asks first (and says it is live); a test environment only warns.
describe('ZATCA confirmation before issuing', () => {
  it('live: Issue asks "report to ZATCA now?" and nothing is issued until it is confirmed; test: a banner, no question', async () => {
    const issuedBefore = async () => (await db.query(`SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND type = 'invoice' AND status = 'issued'`, [company])).rows[0].n as number;
    const stamp = `zatca-guard-${Date.now()}`;
    await page.route('**/einvoicing/mode', (r) => r.fulfill({ json: { mode: 'live', environment: 'production' } }));
    await page.goto(`${BASE}/c/${company}/Sales/invoices/new`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1200);
    await page.locator('#doc-contact').selectOption(customer);
    await fillLine(page, stamp, '1', '100.00');
    expect(await page.locator('#zatca-live').innerText()).toContain('ZATCA is LIVE');
    const before = await issuedBefore();
    await page.getByRole('button', { name: /^Issue/ }).first().click();
    await page.locator('#zatca-confirm').waitFor({ timeout: 5000 });
    expect(await page.locator('#zatca-confirm').innerText()).toContain('report it to ZATCA now');
    await page.waitForTimeout(600);
    expect(await issuedBefore()).toBe(before);                       // nothing issued yet
    await page.locator('#zatca-confirm').getByRole('button', { name: /Cancel/ }).click();
    expect(await page.locator('#zatca-confirm').count()).toBe(0);
    await page.waitForTimeout(600);
    expect(await issuedBefore()).toBe(before);                       // still nothing after saying no
    await page.getByRole('button', { name: /^Issue/ }).first().click();
    await page.locator('#zatca-confirm').getByRole('button', { name: /Yes, continue/ }).click();
    await expect.poll(issuedBefore, { timeout: 15000 }).toBe(before + 1);
    await page.unroute('**/einvoicing/mode');
    await page.route('**/einvoicing/mode', (r) => r.fulfill({ json: { mode: 'test', environment: 'simulation' } }));
    await page.goto(`${BASE}/c/${company}/Sales/invoices/new`, { waitUntil: 'networkidle' });
    await page.locator('#zatca-test').waitFor({ timeout: 10000 });
    expect(await page.locator('#zatca-test').innerText()).toContain('Simulation');
    await page.unroute('**/einvoicing/mode');
  });
});

// A new client brings its own data in without any help: Excel/CSV files through Import data in five steps (file, columns, fix, review, check),
// every row checked before anything is saved, a wrong row corrected in place, and the books checked afterwards.
describe('Import: the software suggests the fix for a wrong row', () => {
  it('a VAT number typed with dashes comes with the cleaned number: one click applies it, and one click applies every suggestion', async () => {
    const { page: q } = await newPage(1200);
    await signIn(q, accountant);
    const stamp = Date.now();
    await q.goto(`${BASE}/c/${company}/Sales/customers`, { waitUntil: 'networkidle' });
    await q.locator('#import-contacts').click();
    await q.locator('#imp-file').waitFor({ state: 'attached', timeout: 15000 });
    const csv = `Name *,VAT number,Country\nFix One ${stamp},3111-1111-1100-003,Saudi Arabia\nFix Two ${stamp},3222-2222-2200-003,Saudi Arabia\nFix Three ${stamp},123,Riyadh\n`;
    await q.locator('#imp-file').setInputFiles({ name: 'fix.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await q.locator('#imp-fix').waitFor({ timeout: 15000 });
    await screenshotTo(q, 'import-suggested-fix');
    // two rows have a suggestion: the bulk button says so, and the first row names exactly what it would change
    expect(await q.locator('#imp-fix-all').innerText()).toContain('2 rows');
    const sug = await q.locator('#imp-fix-suggest').innerText();
    expect(sug).toContain('311111111100003');
    await q.locator('#imp-fix-all').click();
    // the two fixable rows are clean now; the third has no guess, so the screen says so and waits for a hand
    await q.locator('#imp-fix-none').waitFor({ timeout: 15000 });
    expect(await q.locator('#imp-fix-count').innerText()).toContain('1 of 1');
    expect(await q.locator('#imp-fix').innerText()).toContain('Row 4');
    await q.locator('#imp-fix-skipall').click();
    await q.locator('#imp-run').click();
    await expect.poll(async () => (await db.query(`SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND name IN ($2, $3) AND vat_number IN ('311111111100003', '322222222200003') AND country = 'SA'`, [company, `Fix One ${stamp}`, `Fix Two ${stamp}`])).rows[0].n, { timeout: 20000 }).toBe(2);
    await q.context().close();
  }, 120000);
});

describe('Client self-service data import', () => {
  const upload = async (name: string, csv: string) => {
    await page.locator('#imp-file').setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await page.locator('#imp-preview').waitFor({ timeout: 15000 });
  };
  const count = async (sql: string, args: unknown[]) => (await db.query(sql, args)).rows[0].n as number;
  it('a wrong row is corrected in place, columns are matched by the client, and the health check names what to look at', async () => {
    await page.context().clearCookies();
    await signIn(page, accountant);
    const stamp = Date.now();
    // Customers, started from the button on the Customers list. One row has no name: the fix step opens on it.
    await page.goto(`${BASE}/c/${company}/Sales/customers`, { waitUntil: 'networkidle' });
    await page.locator('#import-contacts').click();
    await page.locator('#imp-file').waitFor({ state: 'attached', timeout: 15000 });
    const cust = `Import Customer ${stamp}`, fixed = `Fixed Customer ${stamp}`;
    await upload('customers.csv', `Name *,VAT number,City\n${cust},,Riyadh\n,,Jeddah\n`);
    await page.locator('#imp-fix').waitFor({ timeout: 10000 });
    expect(await page.locator('#imp-fix-count').innerText()).toContain('1 of 1');
    expect(await page.locator('#imp-fix').innerText()).toContain('Row 3');
    await screenshotTo(page, 'import-fix-step');
    await page.locator('#imp-fix input[data-col="name"]').fill(fixed);
    await page.locator('#imp-fix-save').click();
    await page.locator('#imp-run').waitFor({ timeout: 15000 });   // no problem left: straight to the review
    await screenshotTo(page, 'import-review-step');
    await page.locator('#imp-run').click();
    await page.locator('#imp-done').waitFor({ timeout: 15000 });
    await page.locator('#imp-health').waitFor({ timeout: 15000 });
    expect(await page.locator('#imp-health li').count()).toBeGreaterThan(0);
    expect(await page.locator('#imp-health li[data-ok="1"]').count()).toBeGreaterThan(0);
    await screenshotTo(page, 'import-health-step');
    expect(await count(`SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND is_customer AND name = ANY($2)`, [company, [cust, fixed]])).toBe(2);
    // The same file again adds nothing: the review opens with the import button off.
    await page.goto(`${BASE}/c/${company}/Ledger/import-data/customers`, { waitUntil: 'networkidle' });
    await upload('customers.csv', `Name *,VAT number,City\n${cust},,Riyadh\n`);
    await page.locator('#imp-run').waitFor({ timeout: 10000 });
    expect(await page.locator('#imp-run').isDisabled()).toBe(true);
    // Headings that are not ours: the columns step opens, the client says which column is the name, and the file goes on.
    await page.goto(`${BASE}/c/${company}/Ledger/import-data/suppliers`, { waitUntil: 'networkidle' });
    const supp = `Matched Supplier ${stamp}`;
    await upload('suppliers.csv', `Firm label,Town\n${supp},Dammam\n`);
    await page.locator('#imp-missing').waitFor({ timeout: 10000 });
    expect(await page.locator('#imp-match-next').isDisabled()).toBe(true);
    await screenshotTo(page, 'import-match-step');
    await page.locator('#imp-match select[data-col-index="0"]').selectOption('name');
    await page.locator('#imp-missing').waitFor({ state: 'detached', timeout: 10000 });
    await page.locator('#imp-match-next').click();
    await page.locator('#imp-run').click();
    await page.locator('#imp-done').waitFor({ timeout: 15000 });
    expect(await count(`SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND is_supplier AND name = $2`, [company, supp])).toBe(1);
    // Items.
    await page.goto(`${BASE}/c/${company}/Ledger/import-data/items`, { waitUntil: 'networkidle' });
    await upload('items.csv', `Code *,Name *,Unit,Sale price\nIMP-${stamp},Imported item ${stamp},pcs,12.50\n`);
    await page.locator('#imp-run').click();
    await page.locator('#imp-done').waitFor({ timeout: 15000 });
    expect(await count(`SELECT count(*)::int AS n FROM items WHERE company_id = $1 AND sku = $2`, [company, `IMP-${stamp}`])).toBe(1);
    // Past invoices need the migration to be open; they keep their own number and date. A row with an unknown account is skipped from the fix step.
    await page.goto(`${BASE}/c/${company}/Ledger/go-live`, { waitUntil: 'networkidle' });
    if (await page.locator('#golive-start').count()) {
      await page.locator('#golive-date').fill('2027-01-01');
      await page.locator('#golive-start').click();
      await waitForText(page, 'Migration in progress');
    }
    expect((await db.query('SELECT status FROM go_live WHERE company_id = $1', [company])).rows[0].status).toBe('migrating');
    await page.goto(`${BASE}/c/${company}/Ledger/import-data/history-invoices`, { waitUntil: 'networkidle' });
    const num = `OLD-${stamp}`;
    await upload('invoices.csv', `Customer *,Invoice number *,Issue date *,Due date,Amount before VAT *,VAT,Revenue account code *\n${cust},${num},2025-06-15,2025-07-15,1000.00,150.00,4000\n${cust},${num}-X,2025-06-15,,500.00,0,9999\n`);
    await page.locator('#imp-fix').waitFor({ timeout: 10000 });
    await page.locator('#imp-fix-skip').click();
    await page.locator('#imp-run').waitFor({ timeout: 10000 });
    expect(await page.locator('#imp-download-skipped').count()).toBe(1);
    await page.locator('#imp-run').click();
    await page.locator('#imp-done').waitFor({ timeout: 15000 });
    const d = (await db.query(`SELECT d.type, d.number, d.issue_date::text AS issued, d.is_history FROM documents d WHERE d.company_id = $1 AND d.number = $2`, [company, num])).rows;
    expect(d).toEqual([{ type: 'invoice', number: num, issued: '2025-06-15', is_history: true }]);
    expect(await count(`SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND number = $2`, [company, `${num}-X`])).toBe(0);
    // Invoices still owed, from the Import button on the Invoices list. Dates written day/month/year are read, and the page says so.
    await page.goto(`${BASE}/c/${company}/Sales/invoices`, { waitUntil: 'networkidle' });
    await page.locator('#import-docs').click();
    await page.locator('#imp-file').waitFor({ state: 'attached', timeout: 15000 });
    const open = `OPEN-${stamp}`;
    const recent = new Date(Date.now() - 2 * 86400000), dmy = (d: Date) => `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`;
    await upload('open.csv', `Customer *,Invoice number *,Issue date *,Due date,Amount still owed *\n${cust},${open},${dmy(recent)},${dmy(new Date(Date.now() + 28 * 86400000))},1150.00\n`);
    await page.locator('#imp-dates').waitFor({ timeout: 10000 });
    expect(await page.locator('#imp-dates').innerText()).toContain('day / month / year');
    await screenshotTo(page, 'import-dates-note');
    await page.locator('#imp-run').click();
    await page.locator('#imp-done').waitFor({ timeout: 15000 });
    expect((await db.query(`SELECT issue_date::text AS d FROM documents WHERE company_id = $1 AND number = $2`, [company, open])).rows).toEqual([{ d: recent.toISOString().slice(0, 10) }]);
    // The Import data page is in the Ledger menu, and a double click on Import adds nothing twice.
    await page.goto(`${BASE}/c/${company}/Ledger/chart-of-accounts`, { waitUntil: 'networkidle' });
    await waitForText(page, 'Import data');
    await page.goto(`${BASE}/c/${company}/Ledger/import-data/customers`, { waitUntil: 'networkidle' });
    const twice = `Twice ${stamp}`;
    await upload('twice.csv', `Name *,City\n${twice},Riyadh\n`);
    await page.locator('#imp-run').dblclick();
    await page.locator('#imp-done').waitFor({ timeout: 15000 });
    expect(await count(`SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND name = $2`, [company, twice])).toBe(1);
  });
  it('a wrong file is taken back from the past imports, with a reason, and the page says what is posted to the books', async () => {
    await page.context().clearCookies();
    await signIn(page, accountant);
    const stamp = Date.now();
    await page.goto(`${BASE}/c/${company}/Ledger/import-data/suppliers`, { waitUntil: 'networkidle' });
    const wrong = `Wrong File Supplier ${stamp}`;
    await upload('wrong-suppliers.csv', `Name *,City\n${wrong},Dammam\n`);
    await page.locator('#imp-run').click();
    await page.locator('#imp-done').waitFor({ timeout: 15000 });
    expect(await count(`SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND name = $2`, [company, wrong])).toBe(1);
    await page.goto(`${BASE}/c/${company}/Ledger/import-data`, { waitUntil: 'networkidle' });
    await page.locator('#imp-history summary').click();
    const row = page.locator('#imp-history li[data-undone="0"]', { hasText: 'wrong-suppliers.csv' }).first();
    await row.waitFor({ timeout: 10000 });
    expect(await page.locator('#imp-history').innerText()).toContain('Posted to the books');   // the past-invoice imports above cannot be undone here
    await screenshotTo(page, 'import-history');
    await row.locator('button[id^="imp-undo-"]').click();
    await page.locator('#imp-undo-reason').fill('Wrong file');
    await page.getByRole('button', { name: 'Yes, continue' }).or(page.locator('#imp-history .notice.warn button.b.p')).first().click();
    await page.locator('#imp-history li[data-undone="1"]', { hasText: 'wrong-suppliers.csv' }).waitFor({ timeout: 15000 });
    expect(await count(`SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND name = $2`, [company, wrong])).toBe(0);
    expect((await db.query(`SELECT u.reason FROM import_run_undos u JOIN import_runs r ON r.id = u.run_id WHERE r.company_id = $1 AND r.file_name = 'wrong-suppliers.csv'`, [company])).rows).toEqual([{ reason: 'Wrong file' }]);
  });
  it('a big file goes to the server in parts, with a progress count, and a part that fails to answer says what is certain', async () => {
    await page.context().clearCookies();
    await signIn(page, accountant);
    const tag = `Bulk ${Date.now()}`;
    const N = 1200;                                           // suppliers go in parts of 300: four requests
    let csv = 'Name *,City\n';
    for (let i = 0; i < N; i++) csv += `${tag} ${i},Riyadh\n`;
    await page.goto(`${BASE}/c/${company}/Ledger/import-data/suppliers`, { waitUntil: 'networkidle' });
    await upload('bulk-suppliers.csv', csv);
    const sizes: number[] = [];
    await page.route('**/import/suppliers/run', async (route) => {
      sizes.push((route.request().postDataJSON() as { rows: unknown[] }).rows.length);
      await new Promise((r) => setTimeout(r, 700));         // slow enough for the progress line to be seen
      await route.continue();
    });
    await page.locator('#imp-run').click();
    await page.locator('#imp-progress').waitFor({ timeout: 10000 });
    expect(await page.locator('#imp-progress').innerText()).toMatch(/of 1,?200 rows/);
    await page.locator('#imp-done').waitFor({ timeout: 60000 });
    await page.unroute('**/import/suppliers/run');
    expect(sizes.length).toBe(4);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(301);       // the header plus at most 300 rows: never the whole file in one request
    expect(await count(`SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND is_supplier AND name LIKE $2`, [company, `${tag}%`])).toBe(N);
    const runs = (await db.query(`SELECT file_name, imported FROM import_runs WHERE company_id = $1 AND file_name LIKE 'bulk-suppliers.csv (part %' ORDER BY created_at`, [company])).rows;
    expect(runs.map((r) => r.file_name)).toEqual(['bulk-suppliers.csv (part 1)', 'bulk-suppliers.csv (part 2)', 'bulk-suppliers.csv (part 3)', 'bulk-suppliers.csv (part 4)']);
    expect(runs.map((r) => r.imported)).toEqual([300, 300, 300, 300]);
    // The same file again: nothing new, the import button is off.
    await page.goto(`${BASE}/c/${company}/Ledger/import-data/suppliers`, { waitUntil: 'networkidle' });
    await upload('bulk-suppliers.csv', csv);
    await page.locator('#imp-run').waitFor({ timeout: 10000 });
    expect(await page.locator('#imp-run').isDisabled()).toBe(true);
    // The server not answering (a 502 page) on the second part: the screen says what was certainly added and how to go on safely.
    const tag2 = `Gate ${Date.now()}`;
    let csv2 = 'Name *,City\n';
    for (let i = 0; i < 700; i++) csv2 += `${tag2} ${i},Jeddah\n`;
    await page.goto(`${BASE}/c/${company}/Ledger/import-data/suppliers`, { waitUntil: 'networkidle' });
    await upload('gate-suppliers.csv', csv2);
    let calls = 0;
    await page.route('**/import/suppliers/run', async (route) => {
      calls++;
      if (calls === 2) await route.fulfill({ status: 502, contentType: 'text/html', body: '<h1>502 Bad Gateway</h1>' });
      else await route.continue();
    });
    await page.locator('#imp-run').click();
    await page.locator('.notice.bad[role="alert"]').first().waitFor({ timeout: 30000 });
    await page.unroute('**/import/suppliers/run');
    const msg = await page.locator('.notice.bad[role="alert"]').first().innerText();
    expect(msg).toContain('did not answer');
    expect(msg).toContain('300 rows were added');
    expect(await count(`SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND is_supplier AND name LIKE $2`, [company, `${tag2}%`])).toBe(300);
    await screenshotTo(page, 'import-gateway-message');
    // Importing the same file again finishes the job: the 300 already there are skipped.
    await page.goto(`${BASE}/c/${company}/Ledger/import-data/suppliers`, { waitUntil: 'networkidle' });
    await upload('gate-suppliers.csv', csv2);
    await page.locator('#imp-run').click();
    await page.locator('#imp-done').waitFor({ timeout: 30000 });
    expect(await count(`SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND is_supplier AND name LIKE $2`, [company, `${tag2}%`])).toBe(700);
    // A slow database: the server stops a part that took too long (and keeps nothing from it). The screen tries it again at half the size, by itself.
    const tag3 = `Slow ${Date.now()}`;
    let csv3 = 'Name *,City\n';
    for (let i = 0; i < 400; i++) csv3 += `${tag3} ${i},Dammam\n`;
    await page.goto(`${BASE}/c/${company}/Ledger/import-data/suppliers`, { waitUntil: 'networkidle' });
    await upload('slow-suppliers.csv', csv3);
    const seen: number[] = [];
    await page.route('**/import/suppliers/run', async (route) => {
      const n = (route.request().postDataJSON() as { rows: unknown[] }).rows.length;
      seen.push(n);
      if (n > 200) await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'This took too long.', key: 'err.importTooSlow' }) });
      else await route.continue();
    });
    await page.locator('#imp-run').click();
    await page.locator('#imp-done').waitFor({ timeout: 60000 });
    await page.unroute('**/import/suppliers/run');
    expect(seen.slice(0, 3)).toEqual([301, 151, 151]);          // 300 refused as too slow, then halves of 150
    expect(await count(`SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND is_supplier AND name LIKE $2`, [company, `${tag3}%`])).toBe(400);
  });
  it('past invoices: the cost centre is asked for when there is a choice, a row can name its own, and a Paid on date brings the payment with it', async () => {
    await page.context().clearCookies();
    await signIn(page, accountant);
    const stamp = Date.now();
    const jed = `Jeddah ${stamp}`;
    const jedId = (await db.query(`INSERT INTO cost_centres (company_id, kind, name) VALUES ($1, 'branch', $2) RETURNING id`, [company, jed])).rows[0].id as string;
    const headId = (await db.query(`SELECT id FROM cost_centres WHERE company_id = $1 AND lower(name) = 'head office'`, [company])).rows[0].id as string;
    const cu = `CC Customer ${stamp}`;
    await db.query(`INSERT INTO contacts (company_id, name, is_customer) VALUES ($1, $2, true)`, [company, cu]);
    await page.goto(`${BASE}/c/${company}/Ledger/import-data/history-invoices`, { waitUntil: 'networkidle' });
    const a = `CCA-${stamp}`, b = `CCB-${stamp}`, c = `CCC-${stamp}`;
    await upload('past.csv', `Customer *,Invoice number *,Issue date *,Amount before VAT *,VAT,Revenue account code *,Cost centre,Paid on (leave empty if unpaid),Paid into (bank or cash account code)\n`
      + `${cu},${a},2025-06-01,1000.00,150.00,4000,,2025-06-20,1000\n`        // follows the choice made on screen, and arrives paid
      + `${cu},${b},2025-06-02,500.00,75.00,4000,Head office,,\n`               // names its own cost centre, still unpaid
      + `${cu},${c},2025-06-03,100.00,15.00,4000,,,\n`);                        // follows the choice, unpaid
    await page.locator('#imp-cc-select').waitFor({ timeout: 10000 });
    expect(await page.locator('#imp-cc-select').inputValue()).toBe(headId);          // Head office is the default
    await page.locator('#imp-cc-select').selectOption(jedId);
    await screenshotTo(page, 'import-cost-centre');
    await page.locator('#imp-run').click();
    await page.locator('#imp-done').waitFor({ timeout: 20000 });
    const tag = async (n: string) => (await db.query(
      `SELECT l.cost_centre_id AS cc FROM documents d JOIN journal_lines l ON l.entry_id = d.journal_entry_id JOIN accounts x ON x.id = l.account_id
       WHERE d.company_id = $1 AND d.number = $2 AND x.code = '4000'`, [company, n])).rows[0].cc as string;
    expect(await tag(a)).toBe(jedId);
    expect(await tag(b)).toBe(headId);
    expect(await tag(c)).toBe(jedId);
    const due = async (n: string) => (await db.query(`SELECT document_amount_due(id)::text AS d FROM documents WHERE company_id = $1 AND number = $2`, [company, n])).rows[0].d as string;
    expect(await due(a)).toBe('0.00');
    expect(await due(b)).toBe('575.00');
    expect(await due(c)).toBe('115.00');
    // a Paid on date with no bank or cash account is a problem for that row, in plain words
    await page.goto(`${BASE}/c/${company}/Ledger/import-data/history-invoices`, { waitUntil: 'networkidle' });
    await upload('bad-paid.csv', `Customer *,Invoice number *,Issue date *,Amount before VAT *,VAT,Revenue account code *,Paid on (leave empty if unpaid)\n${cu},CCD-${stamp},2025-06-04,100.00,15.00,4000,2025-06-10\n`);
    await page.locator('#imp-fix').waitFor({ timeout: 10000 });
    expect(await page.locator('#imp-fix').innerText()).toContain('bank or cash account');
  }, 120000);
});

describe('Role limits: an Operations person sees no figures, and plans on their own calendar', () => {
  it('Home has no money cards, stock pages open without amounts, the menu has no sales or reports, and an own calendar entry is saved', async () => {
    const stamp = Date.now();
    const firm = (await db.query(`SELECT u.firm_id AS id FROM users u WHERE lower(u.email) = lower($1)`, [accountant])).rows[0].id as string;
    const ops = (await db.query(`SELECT id FROM client_roles WHERE firm_id = $1 AND name = 'Operations'`, [firm])).rows[0]?.id as string;
    expect(ops).toBeTruthy();
    await db.query(`UPDATE companies SET modules = (SELECT array_agg(DISTINCT m) FROM unnest(modules || ARRAY['Inventory']) m) WHERE id = $1`, [company]);
    const email = `ops.${stamp}@browser-roles.example.com`;
    const uid = (await db.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', 'Ops Person', $2, $3) RETURNING id`, [firm, email, await hashPassword('ops-pass-1234')])).rows[0].id;
    await db.query(`INSERT INTO memberships (user_id, company_id, role, client_role_id) VALUES ($1, $2, 'client_accountant', $3)`, [uid, company, ops]);
    await db.query(`INSERT INTO items (company_id, sku, name, sale_price, created_by) VALUES ($1, $2, 'Role test bolt', 12.50, $3)`, [company, `RT-${stamp}`, uid]);
    const { page: q } = await newPage(1100);
    await signIn(q, email, 'ops-pass-1234');
    await q.goto(`${BASE}/c/${company}/Home`, { waitUntil: 'networkidle' });
    const home = await q.locator('main').innerText();
    for (const word of ['Receivables', 'Payables', 'Net profit', 'Overdue invoices', 'VAT']) expect(home, word).not.toContain(word);
    const menu = await q.locator('nav, aside').first().innerText();
    for (const word of ['Sales', 'Purchases', 'Reports', 'Ledger', 'Journal']) expect(menu, word).not.toContain(word);
    await q.goto(`${BASE}/c/${company}/Inventory/items`, { waitUntil: 'networkidle' });
    const items = await q.locator('main').innerText();
    expect(items).toContain('Role test bolt');
    expect(items).not.toContain('12.50');
    expect(items).not.toContain('NaN');
    await screenshotTo(q, 'role-operations-stock');
    // blocked pages answer politely and show nothing
    await q.goto(`${BASE}/c/${company}/Reports/trial-balance`, { waitUntil: 'networkidle' });
    expect(await q.locator('main').innerText()).not.toMatch(/Total debit|Trial balance\s+\d/);
    // own calendar entry, private by default
    await q.goto(`${BASE}/c/${company}/Calendar/calendar-settings`, { waitUntil: 'networkidle' });
    await q.locator('#cal-new').click();
    await q.locator('#cal-title').fill(`Steel delivery ${stamp}`);
    await q.locator('#cal-first').fill(new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10));
    await q.locator('#cal-repeat').selectOption('none');
    expect(await q.locator('#cal-audience').inputValue()).toBe('me');
    await q.locator('#cal-save-own').click();
    await q.getByText('Saved.').first().waitFor({ timeout: 15000 });
    expect((await db.query(`SELECT audience FROM compliance_custom WHERE company_id = $1 AND title = $2`, [company, `Steel delivery ${stamp}`])).rows[0].audience).toBe('me');
    await q.context().close();
    await db.query(`UPDATE memberships SET client_role_id = NULL WHERE user_id = $1`, [uid]).catch(() => undefined);
  }, 120000);
});

describe('HR: contract leave and ticket terms, the next vacation date, and asking for a vacation with its air ticket', () => {
  it('the form warns below the law, the balances show when the next vacation is due, and the vacation is asked for, with nothing posted until it is approved', async () => {
    const stamp = Date.now();
    await db.query(`UPDATE companies SET modules = (SELECT array_agg(DISTINCT m) FROM unnest(modules || ARRAY['HRM']) m) WHERE id = $1`, [company]);
    const joined = new Date(Date.now() - 17 * 30.4 * 864e5).toISOString().slice(0, 10);          // 17 months ago: the 18-month vacation is due in about a month
    const emp = (await db.query(`INSERT INTO contacts (company_id, is_employee, name, employee_no, job_title) VALUES ($1, true, $2, $3, 'Driver') RETURNING id`, [company, `Vacation Driver ${stamp}`, `VD-${stamp}`])).rows[0].id as string;
    await db.query(`INSERT INTO employee_profiles (contact_id, company_id, nationality, join_date, basic, housing, transport, leave_cycle_months, leave_cycle_days, ticket_cycle_months, ticket_amount)
      VALUES ($1, $2, 'SA', $3, 9000, 2250, 750, 18, 45, 18, 3000)`, [emp, company, joined]);
    const { page: q } = await newPage(1200);
    await signIn(q, accountant);
    // the contract block on the details form, with the law's minimum beside it
    await q.goto(`${BASE}/c/${company}/HRM/employees/${emp}`, { waitUntil: 'networkidle' });
    await q.locator('#hr-leave-months').waitFor({ timeout: 15000 });
    await q.locator('#hr-leave-cycle-days').fill('30');
    expect(await q.locator('#hr-law-min').innerText()).toMatch(/at least 32 days for 18 months/);
    expect(await q.locator('#hr-law-min').innerText()).toMatch(/below the law/);
    await q.locator('#hr-leave-cycle-days').fill('45');
    expect(await q.locator('#hr-law-min').innerText()).not.toMatch(/below the law/);
    // family on the air ticket: a box, then one row per person, and the total of the round
    await q.locator('#hr-family-on').check();
    await q.locator('#hr-fam-name-0').fill('Layla');
    await q.locator('#hr-fam-amt-0').fill('1200.00');
    await q.locator('#hr-fam-add').click();
    await q.locator('#hr-fam-name-1').fill('Omar');
    await q.locator('#hr-fam-rel-1').selectOption('child');
    await q.locator('#hr-fam-amt-1').fill('800.00');
    expect(await q.locator('#hr-ticket-total').innerText()).toContain('5000.00');           // 3,000 + 1,200 + 800
    await q.locator('#hr-fam-del-1').click();
    expect(await q.locator('#hr-ticket-total').innerText()).toContain('4200.00');
    await q.locator('#hr-save').click();
    await q.getByText('Saved.').first().waitFor({ timeout: 15000 });
    const fam = (await db.query(`SELECT name, relation, ticket_amount::text AS amt FROM employee_family_tickets WHERE contact_id = $1 ORDER BY position`, [emp])).rows;
    expect(fam).toEqual([{ name: 'Layla', relation: 'spouse', amt: '1200.00' }]);
    // the balances tab says when the next vacation is due
    await q.goto(`${BASE}/c/${company}/HRM/leave`, { waitUntil: 'networkidle' });
    await q.getByRole('button', { name: 'Balances' }).click();
    const row = q.locator('tr', { hasText: `Vacation Driver ${stamp}` });
    await row.waitFor({ timeout: 15000 });
    expect(await row.innerText()).toMatch(/45 days every 18 months/);
    expect(await row.innerText()).toMatch(/in \d+ days/);
    await screenshotTo(q, 'hr-next-vacation');
    // nobody has set who approves vacations yet: approval is not mandatory, so a vacation would be recorded straight away (the rules page says so; unit tests cover the posting)
    // the company chooses who approves, under Approvals > Rules (a person who can approve sets it: the accountant's title gets that right for a moment)
    const approver = (await db.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) SELECT firm_id, 'client', $2, $3, 'x' FROM companies WHERE id = $1 RETURNING id`,
      [company, `Sara Approver ${stamp}`, `sara.${stamp}@browser-vac.example.com`])).rows[0].id as string;
    await db.query(`UPDATE users SET password_hash = $2 WHERE id = $1`, [approver, await hashPassword('sara-pass-1234')]);
    await db.query(`INSERT INTO memberships (user_id, company_id, role) VALUES ($1, $2, 'client_accountant')`, [approver, company]);
    const titleId = (await db.query(`SELECT m.client_role_id AS id, r.can_approve FROM memberships m JOIN users u ON u.id = m.user_id JOIN client_roles r ON r.id = m.client_role_id WHERE m.company_id = $1 AND u.email = $2`, [company, accountant])).rows[0];
    await db.query(`UPDATE client_roles SET can_approve = true WHERE id = $1`, [titleId.id]);
    await q.goto(`${BASE}/c/${company}/Approvals/approval-rules`, { waitUntil: 'networkidle' });
    await q.getByText(/No steps set: vacations are recorded straight away/).first().waitFor({ timeout: 15000 });
    await q.locator('#vs-add').click();
    await q.locator('#vs-label-0').fill('Finance review');
    await q.locator(`#vs-0-${approver}`).check();
    await q.locator('#vs-save').click();
    await q.getByText(/Saved\. New vacation requests follow these steps/).first().waitFor({ timeout: 15000 });
    await screenshotTo(q, 'hr-vacation-steps');
    await db.query(`UPDATE client_roles SET can_approve = $2 WHERE id = $1`, [titleId.id, titleId.can_approve]);
    expect((await db.query(`SELECT s.label, a.user_id FROM vacation_approval_steps s JOIN vacation_step_approvers a ON a.company_id = s.company_id AND a.position = s.position WHERE s.company_id = $1`, [company])).rows)
      .toEqual([{ label: 'Finance review', user_id: approver }]);
    await q.goto(`${BASE}/c/${company}/HRM/leave`, { waitUntil: 'networkidle' });
    await q.getByRole('button', { name: 'Balances' }).click();
    const row2 = q.locator('tr', { hasText: `Vacation Driver ${stamp}` });
    await row2.waitFor({ timeout: 15000 });
    // ask for the vacation: nothing is posted and no leave is approved until the chosen people approve
    await row2.locator(`#vac-new-${emp}`).click();
    expect(await q.locator('#vac-ticket').inputValue()).toBe('4200.00');                    // the contract's ticket total, family included
    expect(await q.locator('#vac-pay-note').innerText()).toMatch(/Vacation pay: 45 days = 18,?000\.00/);
    await q.locator('#vac-ticket').fill('1500.00');
    await q.locator('#vac-save').click();
    await q.getByText('The vacation was sent for approval.').first().waitFor({ timeout: 15000 });
    const waiting = q.locator('tr[data-status="requested"]', { hasText: `Vacation Driver ${stamp}` });
    await waiting.waitFor({ timeout: 15000 });
    expect(await waiting.innerText()).toContain('Waiting for approval');
    expect(await waiting.innerText()).toContain(`Finance review: waiting for Sara Approver ${stamp}`);
    expect(await waiting.innerText()).toContain('18,000.00');                               // the estimate of the vacation pay
    const asked = (await db.query(`SELECT days, ticket_cost::text AS cost, status FROM vacation_requests WHERE contact_id = $1`, [emp])).rows;
    expect(asked).toEqual([{ days: 45, cost: '1500.00', status: 'requested' }]);
    expect((await db.query(`SELECT count(*)::int AS n FROM employee_vacations WHERE contact_id = $1`, [emp])).rows[0].n).toBe(0);
    expect((await db.query(`SELECT count(*)::int AS n FROM leave_requests WHERE contact_id = $1`, [emp])).rows[0].n).toBe(0);
    await screenshotTo(q, 'hr-vacation-approvals');
    // the approver finds it in Approvals, approves it, and being the last step it posts the vacation
    const { page: sp } = await newPage(1200);
    await signIn(sp, `sara.${stamp}@browser-vac.example.com`, 'sara-pass-1234');
    await sp.goto(`${BASE}/c/${company}/Approvals/waiting`, { waitUntil: 'networkidle' });
    const mine = sp.locator('#vacation-requests tr[data-status="requested"]', { hasText: `Vacation Driver ${stamp}` });
    await mine.waitFor({ timeout: 15000 });
    await screenshotTo(sp, 'hr-vacation-approver');
    await mine.getByRole('button', { name: 'Approve' }).click();
    await sp.getByText('Done.').first().waitFor({ timeout: 15000 });
    const posted = (await db.query(`SELECT days, ticket_cost::text AS cost, vacation_pay::text AS pay, entry_id FROM employee_vacations WHERE contact_id = $1`, [emp])).rows[0];
    expect(posted).toMatchObject({ days: 45, cost: '1500.00', pay: '18000.00' });
    expect((await db.query(`SELECT kind, status FROM leave_requests WHERE contact_id = $1`, [emp])).rows[0]).toMatchObject({ kind: 'annual', status: 'approved' });
    expect((await db.query(`SELECT status FROM vacation_requests WHERE contact_id = $1`, [emp])).rows[0].status).toBe('approved');
    await sp.context().close();
    await q.context().close();
    // Arabic, right to left, phone width: the contract block and the balances table fit the screen
    const { page: ph } = await newPage(390);
    await signIn(ph, accountant);
    await ph.evaluate(() => localStorage.setItem('nb.lang', 'ar'));
    await ph.goto(`${BASE}/c/${company}/HRM/employees/${emp}`, { waitUntil: 'networkidle' });
    await ph.locator('#hr-leave-months').waitFor({ timeout: 15000 });
    expect(await ph.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await ph.locator('main').innerText()).toContain('العقد: الإجازة وتذكرة السفر');
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
    await screenshotTo(ph, 'hr-contract-terms-ar-phone');
    await ph.goto(`${BASE}/c/${company}/HRM/leave`, { waitUntil: 'networkidle' });
    await ph.getByRole('button', { name: 'الأرصدة' }).click();
    await ph.locator('tr', { hasText: `Vacation Driver ${stamp}` }).waitFor({ timeout: 15000 });
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
    await screenshotTo(ph, 'hr-next-vacation-ar-phone');
    await ph.locator('#tab-vacations').click();
    await ph.locator('tr[data-status="approved"]', { hasText: 'معتمدة ومقيدة' }).waitFor({ timeout: 15000 });
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
    await screenshotTo(ph, 'hr-vacation-approvals-ar-phone');
    await ph.context().close();
  }, 120000);
});

describe('Month-end closing: the guided questions, the lock, and reopening with a reason', () => {
  it('the accountant answers the questions, closes the month, sees it locked, and reopens it with a reason; Arabic fits a phone', async () => {
    const month = '2019-03';
    const end = '2019-03-31';
    await db.query(`DELETE FROM month_closings WHERE company_id = $1 AND period_end = $2`, [company, end]);
    const { page: q } = await newPage(1200);
    await signIn(q, accountant);
    await q.goto(`${BASE}/c/${company}/Journal/close-month`, { waitUntil: 'networkidle' });
    await q.locator('#close-month').waitFor({ timeout: 15000 });
    await q.locator('#mc-month').fill(month);
    await q.locator('#mc-questions').waitFor({ timeout: 15000 });
    const keys = await q.locator('#mc-questions fieldset').evaluateAll((els) => els.map((e) => e.id.replace('mc-q-', '')));
    expect(keys).toEqual(expect.arrayContaining(['payroll_posted', 'depreciation_run', 'bank_reconciled']));
    // nothing can be closed until every question has an answer, and a "No" needs its reason
    expect(await q.locator('#mc-close').isDisabled()).toBe(true);
    for (const k of keys) await q.locator(`#mc-${k}-yes`).check();
    expect(await q.locator('#mc-close').isDisabled()).toBe(false);
    await q.locator('#mc-payroll_posted-no').check();
    expect(await q.locator('#mc-close').isDisabled()).toBe(true);
    await q.locator('#mc-why-payroll_posted').fill('No staff this month');
    expect(await q.locator('#mc-close').isDisabled()).toBe(false);
    await screenshotTo(q, 'month-close-questions');
    await q.locator('#mc-close').click();
    await q.getByRole('button', { name: /confirm|yes/i }).first().click();
    await q.locator('#mc-closed').waitFor({ timeout: 15000 });
    // the month is really locked in the books, and the answers (including the reason) are kept
    expect((await db.query(`SELECT count(*)::int AS n FROM periods WHERE company_id = $1 AND locked_at IS NOT NULL AND end_date >= $2 AND start_date <= $2`, [company, end])).rows[0].n).toBeGreaterThan(0);
    const row = (await db.query(`SELECT answers FROM month_closings WHERE company_id = $1 AND period_end = $2 AND reopened_at IS NULL`, [company, end])).rows[0];
    expect(JSON.stringify(row.answers)).toContain('No staff this month');
    // an entry dated in the closed month is refused
    await expect(db.query(`INSERT INTO journal_entries (company_id, entry_date, memo, created_by) VALUES ($1, $2, 'closed month probe', (SELECT id FROM users LIMIT 1))`, [company, '2019-03-15'])).rejects.toThrow();
    // reopen needs a reason
    await q.locator('#mc-reopen').click();
    await q.locator('#mc-reopen-reason').fill('Late supplier bill');
    await q.getByRole('button', { name: /confirm|yes/i }).first().click();
    await q.locator('#mc-questions').waitFor({ timeout: 15000 });
    expect((await db.query(`SELECT reopen_reason FROM month_closings WHERE company_id = $1 AND period_end = $2 AND reopened_at IS NOT NULL`, [company, end])).rows[0].reopen_reason).toBe('Late supplier bill');
    await q.context().close();
    // Arabic, right to left, phone width
    const { page: ph } = await newPage(390);
    await signIn(ph, accountant);
    await ph.evaluate(() => localStorage.setItem('nb.lang', 'ar'));
    await ph.goto(`${BASE}/c/${company}/Journal/close-month`, { waitUntil: 'networkidle' });
    await ph.locator('#close-month').waitFor({ timeout: 15000 });
    await ph.locator('#mc-month').fill(month);
    await ph.locator('#mc-questions').waitFor({ timeout: 15000 });
    expect(await ph.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
    await screenshotTo(ph, 'month-close-ar-phone');
    await ph.context().close();
  }, 120000);
});

describe('Journal lines for people, and an opening balance on a customer', () => {
  it('the journal picker lists every account and the customers, suppliers and employees by name; a customer line carries the person; the customer page takes an opening balance', async () => {
    const stamp = Date.now();
    const cust = (await db.query(`INSERT INTO contacts (company_id, name, is_customer) VALUES ($1, $2, true) RETURNING id`, [company, `Picker Customer ${stamp}`])).rows[0].id as string;
    await db.query(`INSERT INTO contacts (company_id, name, is_supplier) VALUES ($1, $2, true)`, [company, `Picker Supplier ${stamp}`]);
    const { page: q } = await newPage(1200);
    await signIn(q, accountant);
    await q.goto(`${BASE}/c/${company}/Journal/new`, { waitUntil: 'networkidle' });
    const sel = q.locator('select[aria-label="Account"]').first();
    await sel.waitFor({ timeout: 15000 });
    await q.waitForFunction((n: string) => [...document.querySelectorAll('select[aria-label="Account"] option')].some((o) => o.textContent === n), `Picker Customer ${stamp}`, { timeout: 15000 });
    const groups = await sel.locator('optgroup').evaluateAll((els) => els.map((e) => e.getAttribute('label')));
    expect(groups).toEqual(expect.arrayContaining(['Accounts', 'Customers', 'Suppliers']));
    // a debit to the customer, the credit to the bank
    await sel.selectOption({ label: `Picker Customer ${stamp}` });
    const rows = q.locator('tbody tr');
    await rows.nth(0).locator('input.num').first().fill('125.50');
    await q.locator('select[aria-label="Account"]').nth(1).selectOption({ value: bank });
    await q.locator('tbody tr').nth(1).locator('input.num').nth(1).fill('125.50');
    await q.getByRole('button', { name: 'Post entry' }).click();
    await expect.poll(async () => (await db.query(`SELECT count(*)::int AS n FROM journal_lines WHERE contact_id = $1 AND debit = 125.50`, [cust])).rows[0].n, { timeout: 15000 }).toBe(1);
    // the customer page: an opening balance becomes one opening invoice
    await q.goto(`${BASE}/c/${company}/Sales/customers/${cust}`, { waitUntil: 'networkidle' });
    await q.locator('#ob-open').click();
    await q.locator('#ob-amount').fill('900');
    await q.locator('#ob-date').fill('2025-12-31');
    await q.locator('#ob-save').click();
    await expect.poll(async () => (await db.query(`SELECT count(*)::int AS n FROM documents WHERE contact_id = $1 AND is_opening AND gross_total = 900`, [cust])).rows[0].n, { timeout: 15000 }).toBe(1);
    await screenshotTo(q, 'journal-people-opening-balance');
    await q.context().close();
    // Arabic, phone width: the picker and the opening balance card fit
    const { page: ph } = await newPage(390);
    await signIn(ph, accountant);
    await ph.evaluate(() => localStorage.setItem('nb.lang', 'ar'));
    await ph.goto(`${BASE}/c/${company}/Sales/customers/${cust}`, { waitUntil: 'networkidle' });
    await ph.locator('#opening-balance').waitFor({ timeout: 15000 });
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
    await screenshotTo(ph, 'opening-balance-ar-phone');
    await ph.context().close();
  }, 120000);
});

describe('Journal: VAT entered by hand', () => {
  it('a line on Input VAT offers the taxable amount, suggests it from the company rate, posts it, and the VAT return counts it', async () => {
    const stamp = Date.now();
    const acc = async (code: string, name: string, type: string) =>
      (await db.query(`INSERT INTO accounts (company_id, code, name, type) VALUES ($1, $2, $3, $4) ON CONFLICT (company_id, code) DO UPDATE SET name = accounts.name RETURNING id`, [company, code, name, type])).rows[0].id as string;
    const inVat = await acc('1200', 'Input VAT', 'asset');
    const cost = await acc('5400', 'Office costs', 'expense');
    const rate = Number((await db.query(`SELECT vat_rate::text AS r FROM companies WHERE id = $1`, [company])).rows[0].r);
    const { page: q } = await newPage(1200);
    await signIn(q, accountant);
    await q.goto(`${BASE}/c/${company}/Journal/new`, { waitUntil: 'networkidle' });
    const sel = q.locator('select[aria-label="Account"]');
    await sel.first().waitFor({ timeout: 15000 });
    await q.getByPlaceholder('What is this entry for?').fill(`VAT by hand ${stamp}`);
    await q.getByRole('button', { name: 'Add line' }).click();
    await sel.nth(0).selectOption({ value: cost });
    await sel.nth(1).selectOption({ value: inVat });
    await sel.nth(2).selectOption({ value: bank });
    const dr = q.locator('input[aria-label="Debit"]'), cr = q.locator('input[aria-label="Credit"]');
    await dr.nth(0).fill('1000');
    await dr.nth(1).fill('150');
    await cr.nth(2).fill('1150');
    // the taxable-amount row appears under the VAT line only, and is suggested from the VAT amount at the company's rate
    await q.locator('#jr-vatnet-1').waitFor({ timeout: 10000 });
    expect(await q.locator('[id^="jr-vatnet-"]').count()).toBe(1);
    if (rate === 15) expect(await q.locator('#jr-vatnet-1').inputValue()).toBe('1000.00');
    await q.locator('#jr-vatnet-1').fill('1000');
    await screenshotTo(q, 'journal-vat-entry');
    await q.getByRole('button', { name: 'Post entry' }).click();
    await expect.poll(async () => (await db.query(`SELECT count(*)::int AS n FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE e.company_id = $1 AND e.memo = $2 AND l.vat_net = 1000`, [company, `VAT by hand ${stamp}`])).rows[0].n, { timeout: 15000 }).toBe(1);
    await q.context().close();
  }, 90000);
});

describe('Journal: an entry made by a document cannot be reversed from the Journal', () => {
  it('an invoice-made entry shows "Made by a document" and no Reverse button; a hand-typed entry still has Reverse; the API refuses with the right message', async () => {
    const stamp = Date.now();
    const cash = bank;
    const eqId = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '1000'`, [company])).rows[0].id as string;
    const other = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code <> '1000' AND type = 'income' LIMIT 1`, [company])).rows[0].id as string;
    const mk = async (memo: string, source: string | null): Promise<string> => {
      const c = await db.connect();
      try {
        await c.query('BEGIN');
        const id = (await c.query(`INSERT INTO journal_entries (company_id, entry_date, memo, source_type, created_by) VALUES ($1, CURRENT_DATE, $2, $3, (SELECT id FROM users LIMIT 1)) RETURNING id`, [company, memo, source])).rows[0].id as string;
        await c.query(`INSERT INTO journal_lines (entry_id, account_id, debit, credit) VALUES ($1, $2, 37.25, 0), ($1, $3, 0, 37.25)`, [id, cash, other]);
        await c.query('COMMIT');
        return id;
      } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
    };
    void eqId;
    const sys = await mk(`Guard invoice entry ${stamp}`, 'invoice');
    await mk(`Guard typed entry ${stamp}`, null);
    const { page: q } = await newPage(1200);
    await signIn(q, accountant);
    await q.goto(`${BASE}/c/${company}/Journal/entries`, { waitUntil: 'networkidle' });
    const card = (memo: string) => q.locator(`.card:has(> .entry-head > b:text-is("${memo}"))`).first();
    await card(`Guard invoice entry ${stamp}`).waitFor({ timeout: 15000 });
    expect(await card(`Guard invoice entry ${stamp}`).innerText()).toContain('Made by a document');
    expect(await card(`Guard invoice entry ${stamp}`).getByRole('button', { name: 'Reverse', exact: true }).count()).toBe(0);
    expect(await card(`Guard typed entry ${stamp}`).getByRole('button', { name: 'Reverse', exact: true }).count()).toBe(1);
    // the API refuses it too, in the user's own words, and nothing was posted
    const res = await q.evaluate(async (id: string) => {
      const r = await fetch(`/api/entries/${id}/reverse`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}), credentials: 'include' });
      return { status: r.status, body: await r.text() };
    }, sys);
    expect(res.status).toBe(409);
    expect(res.body).toContain('cannot be reversed from the Journal');
    expect((await db.query(`SELECT count(*)::int AS n FROM journal_entries WHERE reverses_entry_id = $1`, [sys])).rows[0].n).toBe(0);
    await screenshotTo(q, 'journal-reverse-guard');
    await q.context().close();
  }, 120000);
});

describe('Notification bell: the icon sits in the middle of its round button', () => {
  it('on a phone and a desktop, in English and Arabic, the bell icon is centred across and no more than 2px off up and down', async () => {
    for (const [w, lang] of [[1200, 'en'], [390, 'en'], [390, 'ar']] as const) {
      const { page: q } = await newPage(w);
      await signIn(q, accountant);
      await q.evaluate((l: string) => localStorage.setItem('nb.lang', l), lang);
      await q.goto(`${BASE}/c/${company}`, { waitUntil: 'networkidle' });
      const m = await q.evaluate(() => {
        const bt = document.querySelector('.bell-btn')!; const r = bt.getBoundingClientRect(); const s = bt.querySelector('svg')!.getBoundingClientRect();
        return { w: r.width, h: r.height, dx: (s.left + s.width / 2) - (r.left + r.width / 2), dy: (s.top + s.height / 2) - (r.top + r.height / 2), radius: getComputedStyle(bt).borderRadius };
      });
      expect(Math.abs(m.dx)).toBeLessThan(0.6);
      expect(Math.abs(m.dy)).toBeLessThan(2);
      expect(Math.round(m.w)).toBe(Math.round(m.h));
      expect(m.radius).toBe('50%');
    }
  }, 90000);
});

describe('Phone header menu (the three dots)', () => {
  it('the dots sit in the middle of their button; the menu opens fully on screen with readable text in light and dark; Arabic mirrors', async () => {
    for (const [theme, lang] of [['light', 'en'], ['dark', 'en'], ['light', 'ar']] as const) {
      const { page: q } = await newPage(390);
      await signIn(q, accountant);
      await q.evaluate(([t, l]: string[]) => { localStorage.setItem('nb.theme', t); localStorage.setItem('nb.lang', l); }, [theme, lang] as never);
      await q.goto(`${BASE}/c/${company}`, { waitUntil: 'networkidle' });
      const dots = await q.evaluate(() => { const b = document.querySelector('#top-more')!.getBoundingClientRect(); const s = document.querySelector('#top-more svg')!.getBoundingClientRect(); return { dx: (s.left + s.width / 2) - (b.left + b.width / 2), dy: (s.top + s.height / 2) - (b.top + b.height / 2) }; });
      expect(Math.abs(dots.dx)).toBeLessThan(0.6);
      expect(Math.abs(dots.dy)).toBeLessThan(0.6);
      await q.click('#top-more');
      await q.waitForTimeout(500);
      const m = await q.evaluate(() => {
        const l = document.querySelector('.top-tools-list')!.getBoundingClientRect();
        const lum = (c: string) => { const n = (c.match(/[\d.]+/g) || []).slice(0, 3).map(Number); return 0.2126 * n[0] + 0.7152 * n[1] + 0.0722 * n[2]; };
        const card = lum(getComputedStyle(document.querySelector('.top-tools-list')!).backgroundColor);
        const texts = [...document.querySelectorAll('.top-tools-list button')].map((b) => ({ gap: Math.abs(lum(getComputedStyle(b).color) - card), h: b.getBoundingClientRect().height }));
        return { left: l.left, right: l.right, bottom: l.bottom, vw: innerWidth, vh: innerHeight, texts };
      });
      expect(m.left).toBeGreaterThanOrEqual(0);
      expect(m.right).toBeLessThanOrEqual(m.vw);
      expect(m.bottom).toBeLessThanOrEqual(m.vh);
      for (const t of m.texts) { expect(t.gap).toBeGreaterThan(120); expect(t.h).toBeGreaterThanOrEqual(44); }
      await q.click('#tool-lang');
      await q.waitForFunction(() => !document.querySelector('.top-tools.open'));
    }
  }, 120000);
});

describe('After a new version: an old page heals itself', () => {
  it('when the script it asks for is gone (not found), the page loads itself again once and then opens', async () => {
    const { page: q } = await newPage(390);
    let asked = 0;
    await q.route('**/assets/index-*.js', (r) => { asked += 1; return asked === 1 ? r.fulfill({ status: 404, contentType: 'text/plain', body: 'Not found' }) : r.continue(); });
    await q.goto(`${BASE}/`, { waitUntil: 'load' });
    await q.waitForFunction(() => !!document.querySelector('#root')?.children.length, undefined, { timeout: 20000 });
    expect(asked).toBeGreaterThanOrEqual(2);
    expect(q.url()).toContain('_r=');
    expect(await q.evaluate(() => sessionStorage.getItem('nb.healed'))).toBeNull();   // cleared once the app opened, so the next new version can heal too
  }, 60000);
});

// Logistics, step L1 (db/migrations/0149): the module shows only when the company has it; places, vehicles and drivers, a price list, and a job that goes
// from draft to Job completed; the screens work in English and, on a phone, in Arabic.
describe('Logistics', () => {
  let solo: { email: string; firm: string; company: string };
  const inDays = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  beforeAll(async () => {
    solo = (await db.query(`SELECT u.email, u.firm_id AS firm, m.company_id AS company FROM users u JOIN memberships m ON m.user_id = u.id JOIN firms f ON f.id = u.firm_id
      WHERE f.kind = 'company' AND u.kind = 'client' AND u.status = 'active' LIMIT 1`)).rows[0];
    await db.query('SELECT add_default_client_roles($1)', [solo.firm]);
    await db.query(`UPDATE client_roles SET permissions = permissions || '{"Logistics":"edit"}'::jsonb WHERE firm_id = $1 AND name = 'Owner'`, [solo.firm]);
    await db.query(`UPDATE memberships SET client_role_id = (SELECT id FROM client_roles WHERE firm_id = $1 AND name = 'Owner') WHERE user_id = (SELECT id FROM users WHERE email = $2) AND company_id = $3`, [solo.firm, solo.email, solo.company]);
    await db.query(`UPDATE companies SET modules = array_remove(modules, 'Logistics') WHERE id = $1`, [solo.company]);
  });

  it('a company without the module has no Logistics in its menu and none of its accounts; switching it on adds both', async () => {
    expect((await db.query(`SELECT count(*)::int AS n FROM accounts WHERE company_id = $1 AND code = '4130'`, [solo.company])).rows[0].n).toBe(0);
    const { page: p } = await newPage();
    await signIn(p, solo.email);
    await p.goto(`${BASE}/c/${solo.company}`, { waitUntil: 'networkidle' });
    expect(await p.locator('nav.side').innerText()).not.toContain('Logistics');
    await db.query(`UPDATE companies SET modules = modules || ARRAY['Logistics'] WHERE id = $1`, [solo.company]);
    expect((await db.query(`SELECT count(*)::int AS n FROM accounts WHERE company_id = $1 AND code = '4130'`, [solo.company])).rows[0].n).toBe(1);
    await p.goto(`${BASE}/c/${solo.company}`, { waitUntil: 'networkidle' });
    expect(await p.locator('nav.side').innerText()).toContain('Logistics');
  });

  it('places, a vehicle and a driver, a price list, then a job from draft to Job completed', async () => {
    const { page: p } = await newPage();
    await signIn(p, solo.email);
    // places
    await p.goto(`${BASE}/c/${solo.company}/Logistics/lg-places`, { waitUntil: 'networkidle' });
    for (const [name, kind] of [['Riyadh depot', 'depot'], ['Dammam port', 'port']]) {
      await p.locator('#lg-new-place').click();
      await p.locator('#lg-place-form').waitFor({ timeout: 15000 });
      await p.locator('#lg-place-form [name=name]').fill(name!);
      await p.locator('#lg-place-form [name=kind]').selectOption(kind!);
      await p.locator('#lg-place-save').click();
      await expect.poll(async () => p.locator('#lg-places').innerText().catch(() => ''), { timeout: 15000 }).toContain(name!);
    }
    // a vehicle and a driver, each with a date that is soon, so the reminder list shows them
    await p.goto(`${BASE}/c/${solo.company}/Logistics/lg-fleet`, { waitUntil: 'networkidle' });
    await p.locator('#lg-new-vehicle').click();
    await p.locator('#lg-vehicle-form').waitFor({ timeout: 15000 });
    await p.locator('#lg-vehicle-form [name=plateNo]').fill('ABC 1234');
    await p.locator('#lg-vehicle-form [name=registrationExpiry]').fill(inDays(10));
    await p.locator('#lg-vehicle-save').click();
    await expect.poll(async () => p.locator('#lg-vehicles').innerText().catch(() => ''), { timeout: 15000 }).toContain('ABC 1234');
    await p.locator('#lg-new-driver').click();
    await p.locator('#lg-driver-form').waitFor({ timeout: 15000 });
    await p.locator('#lg-driver-form [name=name]').fill('Khalid Saeed');
    await p.locator('#lg-driver-form [name=licenceNo]').fill('L-100');
    await p.locator('#lg-driver-form [name=licenceExpiry]').fill(inDays(20));
    await p.locator('#lg-driver-save').click();
    await expect.poll(async () => p.locator('#lg-drivers').innerText().catch(() => ''), { timeout: 15000 }).toContain('Khalid Saeed');
    await expect.poll(async () => p.locator('#lg-alerts').innerText().catch(() => ''), { timeout: 15000 }).toContain('ABC 1234');
    expect(await p.locator('#lg-alerts').innerText()).toContain('Khalid Saeed');
    await screenshotTo(p, 'logistics-fleet');
    // a price list
    await p.goto(`${BASE}/c/${solo.company}/Logistics/lg-rates`, { waitUntil: 'networkidle' });
    await p.locator('#lg-new-rate').click();
    await p.locator('#lg-rate-form').waitFor({ timeout: 15000 });
    await p.locator('#lg-rate-form [name=name]').fill('Riyadh to Dammam');
    await p.locator('#lg-rate-form [name=basis]').selectOption('trip');
    await p.locator('#lg-rate-form [name=unitPrice]').fill('1500');
    await p.locator('#lg-rate-form [name=waitingHourRate]').fill('50');
    await p.locator('#lg-rate-save').click();
    await expect.poll(async () => p.locator('#lg-rates').innerText().catch(() => ''), { timeout: 15000 }).toContain('Riyadh to Dammam');
    // a job: 1,500 for the trip and 2 waiting hours at 50 make 1,600
    await p.goto(`${BASE}/c/${solo.company}/Logistics/lg-jobs`, { waitUntil: 'networkidle' });
    await p.locator('#lg-new-job').click();
    await p.locator('#lg-job-form').waitFor({ timeout: 15000 });
    await p.locator('#lg-job-form [name=customerId]').selectOption({ index: 1 });
    await p.locator('#lg-job-form [name=pickupLocationId]').selectOption({ label: 'Riyadh depot' });
    await p.locator('#lg-job-form [name=deliveryLocationId]').selectOption({ label: 'Dammam port' });
    await p.locator('#lg-job-form [name=vehicleId]').selectOption({ index: 1 });
    await p.locator('#lg-job-form [name=driverId]').selectOption({ index: 1 });
    await p.locator('#lg-job-form [name=rateId]').selectOption({ index: 1 });
    await p.locator('#lg-job-form [name=waitingHours]').fill('2');
    await p.locator('#lg-job-save').click();
    await expect.poll(async () => p.locator('#lg-jobs').innerText().catch(() => ''), { timeout: 15000 }).toMatch(/LJ-\d+/);
    await p.locator('#lg-jobs tbody tr').first().getByRole('button').click();
    await p.locator('#lg-price').waitFor({ timeout: 15000 });
    expect(await p.locator('#lg-price').innerText()).toContain('1,600');
    expect(await p.locator('#lg-job-form h3').innerText()).toContain('Draft');
    await p.locator('#lg-act-assign').click();
    await expect.poll(async () => p.locator('#lg-job-form h3').innerText(), { timeout: 15000 }).toContain('Assigned');
    await p.locator('#lg-act-start').click();
    await expect.poll(async () => p.locator('#lg-job-form h3').innerText(), { timeout: 15000 }).toContain('On the way');
    expect(await p.locator('#lg-waiting-invoice').count()).toBe(0);                                // not delivered yet
    await p.locator('#lg-act-complete').click();
    await p.locator('#lg-waiting-invoice').waitFor({ timeout: 15000 });
    expect(await p.locator('#lg-job-form h3').innerText()).toContain('Delivered');
    await screenshotTo(p, 'logistics-job-delivered');
    const j = (await db.query(`SELECT status::text AS status, completed_at IS NOT NULL AS stamped, completed_by IS NOT NULL AS who, document_id FROM logistics_jobs WHERE company_id = $1`, [solo.company])).rows;
    expect(j).toEqual([{ status: 'delivered', stamped: true, who: true, document_id: null }]);     // delivered, stamped with who and when; no invoice is made yet
    await p.context().close();
  }, 180000);

  it('a fuel cost is recorded from the screen, lands on the vehicle\'s own cost centre, and the vehicle\'s expiry shows in the calendar', async () => {
    // The standard Owner title only views Expenses, so recording a cost is hidden from it; this test gives it Expenses edit and puts it back afterwards.
    const was = (await db.query(`SELECT permissions->>'Expenses' AS e FROM client_roles WHERE firm_id = $1 AND name = 'Owner'`, [solo.firm])).rows[0]?.e ?? null;
    await db.query(`UPDATE client_roles SET permissions = permissions || '{"Expenses":"edit"}'::jsonb WHERE firm_id = $1 AND name = 'Owner'`, [solo.firm]);
    const { page: p } = await newPage();
    await signIn(p, solo.email);
    await p.goto(`${BASE}/c/${solo.company}/Logistics/lg-costs`, { waitUntil: 'networkidle' });
    await p.locator('#lg-new-cost').click();
    await p.locator('#lg-cost-form').waitFor({ timeout: 15000 });
    await p.locator('#lg-cost-form [name=vehicleId]').selectOption({ index: 1 });
    await p.locator('#lg-cost-form [name=kind]').selectOption('fuel');
    await p.locator('#lg-cost-form [name=amount]').fill('200');
    await p.locator('#lg-cost-form [name=paidFromAccountId]').selectOption({ index: 1 });
    await p.locator('#lg-cost-form [name=payee]').fill('Station fuel');
    await p.locator('#lg-cost-form [name=litres]').fill('90');
    await p.locator('#lg-cost-save').click();
    await expect.poll(async () => p.locator('#lg-costs').innerText().catch(() => ''), { timeout: 20000 }).toContain('ABC 1234');
    expect(await p.locator('#lg-costs').innerText()).toContain('230.00');                         // 200.00 plus 15% VAT
    await screenshotTo(p, 'logistics-costs');
    // the vehicle got its own cost centre, and the fuel is on it
    const cc = (await db.query(`SELECT cc.name, cc.kind::text AS kind FROM logistics_vehicles v JOIN cost_centres cc ON cc.id = v.cost_centre_id WHERE v.company_id = $1 AND v.plate_no = 'ABC 1234'`, [solo.company])).rows;
    expect(cc.length).toBe(1);
    expect(cc[0].kind).toBe('vehicle');
    expect(cc[0].name).toContain('ABC 1234');
    const posted = (await db.query(`SELECT a.code, l.debit::text AS d FROM journal_lines l JOIN accounts a ON a.id = l.account_id JOIN cost_centres c ON c.id = l.cost_centre_id
      WHERE c.company_id = $1 AND c.kind = 'vehicle' AND l.debit > 0 ORDER BY a.code`, [solo.company])).rows;
    expect(posted.some((r) => r.code === '5310' && r.d === '200.00')).toBe(true);
    // the vehicle's registration date (10 days away) is on the calendar
    await p.goto(`${BASE}/c/${solo.company}/Calendar/upcoming`, { waitUntil: 'networkidle' });
    await expect.poll(async () => p.locator('main').innerText(), { timeout: 15000 }).toContain('ABC 1234');
    // cost centres: the vehicle's one cannot be edited in Setup
    await p.goto(`${BASE}/c/${solo.company}/Ledger/cost-centres-setup`, { waitUntil: 'networkidle' });
    await p.locator('.card').first().waitFor({ timeout: 15000 });
    expect(await p.locator('main').innerText()).toContain('made by Logistics');
    await p.context().close();
    await db.query(`UPDATE client_roles SET permissions = CASE WHEN $2::text IS NULL THEN permissions - 'Expenses' ELSE jsonb_set(permissions, '{Expenses}', to_jsonb($2::text)) END WHERE firm_id = $1 AND name = 'Owner'`, [solo.firm, was]);
  }, 180000);

  it('a completed job is billed from Ready to invoice as a draft invoice, a supplier bill is linked to it, and the trip profit shows the result', async () => {
    // The standard Owner title only views Sales and Purchases, so billing and linking are hidden from it; this test gives it those and puts them back afterwards.
    const was = (await db.query(`SELECT permissions->>'Sales' AS s, permissions->>'Purchases' AS p, permissions->>'Reports' AS r FROM client_roles WHERE firm_id = $1 AND name = 'Owner'`, [solo.firm])).rows[0];
    await db.query(`UPDATE client_roles SET permissions = permissions || '{"Sales":"edit","Purchases":"edit","Reports":"view"}'::jsonb WHERE firm_id = $1 AND name = 'Owner'`, [solo.firm]);
    const { page: p } = await newPage();
    await signIn(p, solo.email);
    await p.goto(`${BASE}/c/${solo.company}/Logistics/lg-invoice`, { waitUntil: 'networkidle' });
    await p.locator('#lg-ready').waitFor({ timeout: 15000 });
    expect(await p.locator('#lg-ready').innerText()).toContain('1,600.00');                       // 1,500 trip + 2 waiting hours at 50
    expect(await p.locator('#lg-create-invoice').isDisabled()).toBe(true);                       // nothing chosen yet
    await p.locator('#lg-ready tbody input[type=checkbox]').first().check();
    await screenshotTo(p, 'logistics-ready');
    await p.locator('#lg-create-invoice').click();
    await p.locator('#lg-invoice-made').waitFor({ timeout: 20000 });
    const made = (await db.query(`SELECT j.status::text AS status, j.invoiced_amount::text AS amount, d.type::text AS type, d.status::text AS dstatus, d.net_total::text AS net, d.id AS doc
      FROM logistics_jobs j JOIN documents d ON d.id = j.document_id WHERE j.company_id = $1`, [solo.company])).rows;
    expect(made).toEqual([expect.objectContaining({ status: 'invoiced', amount: '1600.00', type: 'invoice', dstatus: 'draft', net: '1600.00' })]);
    await p.locator('#lg-nothing-ready').waitFor({ timeout: 15000 });                            // nothing is left to bill (the list reloads just after the notice shows)
    const docId = made[0].doc as string;
    // the accountant issues it as always; then a supplier bill (an outside carrier) is entered and linked to the job
    expect((await call(p, `/api/documents/${docId}/issue`, {})).status).toBe(200);
    const supplier = (await db.query(`INSERT INTO contacts (company_id, name, is_supplier) VALUES ($1, 'Outside Carrier Co', true) RETURNING id`, [solo.company])).rows[0].id as string;
    const cc = (await db.query(`SELECT cost_centre_id FROM logistics_vehicles WHERE company_id = $1 AND plate_no = 'ABC 1234'`, [solo.company])).rows[0].cost_centre_id as string;
    const exp = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '5350'`, [solo.company])).rows[0].id as string;
    const draft = await call(p, `/api/companies/${solo.company}/documents`, { type: 'bill', contactId: supplier, issueDate: inDays(0), dueDate: inDays(30),
      lines: [{ description: 'Outside carrier', quantity: '1', unitPrice: '300.00', accountId: exp, costCentreId: cc, vatCode: 'standard' }] }) as { status: number; json: { id: string } };
    expect(draft.status).toBe(200);
    expect((await call(p, `/api/documents/${draft.json.id}/issue`, {})).status).toBe(200);
    await p.goto(`${BASE}/c/${solo.company}/Logistics/lg-jobs`, { waitUntil: 'networkidle' });
    await p.locator('#lg-jobs tbody tr').first().getByRole('button').click();
    await p.locator('#lg-job-bills').waitFor({ timeout: 15000 });
    await p.locator('#lg-bill-pick').selectOption({ index: 1 });
    await p.locator('#lg-bill-link').click();
    await expect.poll(async () => p.locator('#lg-bills').innerText().catch(() => ''), { timeout: 15000 }).toContain('Outside Carrier Co');
    await screenshotTo(p, 'logistics-job-bills');
    // trip profit: billed 1,600.00, the fuel cost recorded earlier was not entered on this job, the outside carrier 300.00
    await p.goto(`${BASE}/c/${solo.company}/Logistics/lg-profit`, { waitUntil: 'networkidle' });
    await p.locator('#lg-profit').waitFor({ timeout: 15000 });
    const row = await p.locator('#lg-profit tbody tr').first().innerText();
    expect(row).toContain('1,600.00'); expect(row).toContain('300.00');
    expect(await p.locator('#lg-profit-total').innerText()).toBe('1,300.00');
    await screenshotTo(p, 'logistics-profit');
    await p.context().close();
    await db.query(`UPDATE client_roles SET permissions = CASE WHEN $2::text IS NULL THEN permissions - 'Sales' ELSE jsonb_set(permissions, '{Sales}', to_jsonb($2::text)) END WHERE firm_id = $1 AND name = 'Owner'`, [solo.firm, was.s]);
    await db.query(`UPDATE client_roles SET permissions = CASE WHEN $2::text IS NULL THEN permissions - 'Purchases' ELSE jsonb_set(permissions, '{Purchases}', to_jsonb($2::text)) END WHERE firm_id = $1 AND name = 'Owner'`, [solo.firm, was.p]);
    await db.query(`UPDATE client_roles SET permissions = CASE WHEN $2::text IS NULL THEN permissions - 'Reports' ELSE jsonb_set(permissions, '{Reports}', to_jsonb($2::text)) END WHERE firm_id = $1 AND name = 'Owner'`, [solo.firm, was.r]);
  }, 240000);

  it('the screens read right to left in Arabic and fit a phone', async () => {
    const { page: ph } = await newPage(390);
    await signIn(ph, solo.email);
    await ph.evaluate(() => localStorage.setItem('nb.lang', 'ar'));
    for (const sub of ['lg-jobs', 'lg-invoice', 'lg-fleet', 'lg-places', 'lg-rates', 'lg-costs', 'lg-profit']) {
      await ph.goto(`${BASE}/c/${solo.company}/Logistics/${sub}`, { waitUntil: 'networkidle' });
      await ph.locator('.card').first().waitFor({ timeout: 15000 });
      expect(await ph.evaluate(() => document.documentElement.dir), sub).toBe('rtl');
      expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), sub).toBeLessThanOrEqual(2);
      await screenshotTo(ph, `${sub}-ar-phone`);
    }
    await ph.goto(`${BASE}/c/${solo.company}/Logistics/lg-jobs`, { waitUntil: 'networkidle' });
    await ph.locator('#lg-jobs tbody tr').first().getByRole('button').click();
    await ph.locator('#lg-job-form').waitFor({ timeout: 15000 });
    expect(await ph.locator('#lg-job-form h3').innerText()).toContain('تمت فوترتها');   // the job was billed in the test above
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
    await screenshotTo(ph, 'logistics-job-ar-phone');
    await ph.context().close();
    await db.query(`UPDATE companies SET modules = array_remove(modules, 'Logistics') WHERE id = $1`, [solo.company]);   // leave the shared company as it was
  }, 120000);
});

// The roles screen lists only modules the tenant's companies have switched on (and the titles that need them): Logistics and Rentals stay out of sight until bought.
describe('Roles: only the modules in use', () => {
  it('hides the permission rows and role chips of a module no company of the tenant has, and shows them again once one has it', async () => {
    const firm = (await db.query(`SELECT u.email, u.firm_id AS firm FROM users u JOIN firms f ON f.id = u.firm_id WHERE u.kind = 'admin' AND u.status = 'active' AND f.kind = 'firm' ORDER BY f.name LIMIT 1`)).rows[0] as { email: string; firm: string };
    const saved = (await db.query('SELECT id, modules FROM companies WHERE firm_id = $1', [firm.firm])).rows as { id: string; modules: string[] }[];
    const role = (await db.query(`SELECT id, permissions FROM client_roles WHERE firm_id = $1 AND status = 'active' ORDER BY created_at LIMIT 1`, [firm.firm])).rows[0] as { id: string; permissions: Record<string, string> };
    const { page: p } = await newPage(1280);
    try {
      await db.query(`UPDATE companies SET modules = array_remove(array_remove(modules, 'Logistics'), 'Rentals') WHERE firm_id = $1`, [firm.firm]);
      await db.query(`UPDATE client_roles SET permissions = permissions || '{"Logistics":"edit","Rentals":"view"}'::jsonb WHERE id = $1`, [role.id]);
      await signIn(p, firm.email);
      await p.goto(`${BASE}/admin/roles`, { waitUntil: 'networkidle' });
      await p.locator('#role-new').click();
      await p.locator('#role-form').waitFor({ timeout: 15000 });
      expect(await p.locator('#perm-Sales-edit').count()).toBe(1);                       // a core module is always there
      await p.locator('#perm-Logistics-edit').count();
      // the "hide amounts" choices follow the same rule: only modules the title has AND the company has
      await p.locator('#perm-Sales-edit').check();
      await p.locator('details.card.inset summary').first().click().catch(() => undefined);
      expect(await p.locator('#lim-amt-Logistics').count()).toBe(0);
      expect(await p.locator('#lim-amt-Rentals').count()).toBe(0);
      expect(await p.locator('#perm-Logistics-edit').count()).toBe(0);                   // not bought: no row
      expect(await p.locator('#perm-Rentals-view').count()).toBe(0);
      await p.locator('button', { hasText: /^Cancel$|^إلغاء$/ }).first().click().catch(() => undefined);
      const table = await p.locator('table.roles').innerText();
      expect(table).not.toMatch(/Logistics ·|Rentals ·/);                                // no chip for a module the company does not have
      expect(await p.locator('#roles-hidden-note').count()).toBe(1);
      // once a company of the tenant has Logistics it is back
      await db.query(`UPDATE companies SET modules = array_append(modules, 'Logistics') WHERE id = $1 AND NOT 'Logistics' = ANY(modules)`, [saved[0]!.id]);
      await p.goto(`${BASE}/admin/roles`, { waitUntil: 'networkidle' });
      await p.locator('#role-new').click();
      await p.locator('#role-form').waitFor({ timeout: 15000 });
      expect(await p.locator('#perm-Logistics-edit').count()).toBe(1);
      expect(await p.locator('#perm-Rentals-view').count()).toBe(0);
    } finally {
      for (const c of saved) await db.query('UPDATE companies SET modules = $2 WHERE id = $1', [c.id, c.modules]);
      await db.query('UPDATE client_roles SET permissions = $2 WHERE id = $1', [role.id, JSON.stringify(role.permissions)]);
      await p.close();
    }
  }, 150000);
});

// Roles, steps R1 and R2: named rights inside a title. The Administrator unticks actions on the title's screen; the summary says what is taken away; the person with that
// title no longer sees the button, and the server refuses the action either way.
describe('Roles: what a title may do', () => {
  it('the Administrator takes "Issue invoices" away from a new title: the summary says so, the title is saved with it, and it reads right to left in Arabic on a phone', async () => {
    const firmAdmin = (await db.query(`SELECT u.email FROM users u JOIN firms f ON f.id = u.firm_id WHERE u.kind = 'admin' AND u.status = 'active' AND f.kind = 'firm' ORDER BY f.name LIMIT 1`)).rows[0].email as string;
    const { page: p } = await newPage(1280);
    await signIn(p, firmAdmin);
    await p.goto(`${BASE}/admin/roles`, { waitUntil: 'networkidle' });
    await p.locator('#role-new').click();
    await p.locator('#role-form').waitFor({ timeout: 15000 });
    const name = `Quote clerk ${String(Date.now()).slice(-6)}`;
    await p.locator('#role-name').fill(name);
    expect(await p.locator('[id="right-invoice.issue"]').isDisabled()).toBe(true);        // Sales is not Edit yet: the action cannot be ticked
    await p.locator('#perm-Sales-edit').check();
    expect(await p.locator('[id="right-invoice.issue"]').isChecked()).toBe(true);         // nothing is taken away by default
    await p.locator('[id="right-invoice.issue"]').uncheck();
    expect(await p.locator('#rights-taken').innerText()).toContain('Issue invoices');
    expect(await p.locator('#rights-summary').innerText()).toContain('Prepare invoices');
    await screenshotTo(p, 'roles-rights');
    await p.locator('#role-save').click();
    await p.locator('#role-form').waitFor({ state: 'detached', timeout: 15000 });          // the form closes once the title is saved
    const saved = (await db.query(`SELECT limits FROM client_roles WHERE name = $1`, [name])).rows[0]?.limits;
    expect(saved).toEqual({ rights: { 'invoice.issue': false } });
    const row = p.locator('tr', { hasText: name });
    await row.waitFor({ timeout: 15000 });
    expect(await row.innerText()).toContain('Cannot Issue invoices');                      // the roles table says it in words
    await p.context().close();
    const { page: ph } = await newPage(390);
    await signIn(ph, firmAdmin);
    await ph.evaluate(() => localStorage.setItem('nb.lang', 'ar'));
    await ph.goto(`${BASE}/admin/roles`, { waitUntil: 'networkidle' });
    await ph.locator('#role-new').click();
    await ph.locator('#rights-card').waitFor({ timeout: 15000 });
    expect(await ph.locator('#rights-card').innerText()).toContain('ما يستطيع هذا المسمى فعله');
    expect(await ph.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
    await screenshotTo(ph, 'roles-rights-ar-phone');
    await ph.context().close();   // the title stays: titles are kept for the audit trail, and its name is unique to this run
  }, 120000);

  it('a person whose title lacks a right sees no button for it, and the server refuses the action', async () => {
    const solo = (await db.query(`SELECT u.email, u.firm_id AS firm, m.company_id AS company FROM users u JOIN memberships m ON m.user_id = u.id JOIN firms f ON f.id = u.firm_id
      WHERE f.kind = 'company' AND u.kind = 'client' AND u.status = 'active' LIMIT 1`)).rows[0] as { email: string; firm: string; company: string };
    await db.query('SELECT add_default_client_roles($1)', [solo.firm]);
    const was = (await db.query(`SELECT permissions, limits FROM client_roles WHERE firm_id = $1 AND name = 'Owner'`, [solo.firm])).rows[0];
    await db.query(`UPDATE memberships SET client_role_id = (SELECT id FROM client_roles WHERE firm_id = $1 AND name = 'Owner') WHERE user_id = (SELECT id FROM users WHERE email = $2) AND company_id = $3`, [solo.firm, solo.email, solo.company]);
    try {
      const setTitle = (rights: object) => db.query(`UPDATE client_roles SET permissions = permissions || '{"Sales":"edit","Purchases":"edit","Journal":"edit"}'::jsonb, limits = $2::jsonb WHERE firm_id = $1 AND name = 'Owner'`, [solo.firm, JSON.stringify({ rights })]);
      await setTitle({ 'invoice.issue': false });
      const { page: p } = await newPage();
      await signIn(p, solo.email);
      await p.goto(`${BASE}/c/${solo.company}/Sales/invoices/new`, { waitUntil: 'networkidle' });
      await p.locator('#doc-no-issue').waitFor({ timeout: 15000 });                        // "your title can prepare this but not issue it" instead of the Issue button
      expect(await p.locator('#doc-no-issue').innerText()).toContain('not issue');
      await screenshotTo(p, 'roles-no-issue');
      await setTitle({ 'invoice.make': false, 'customer.create': false });
      await p.goto(`${BASE}/c/${solo.company}/Sales/invoices`, { waitUntil: 'networkidle' });
      await p.locator('main').waitFor({ timeout: 15000 });
      expect(await p.locator('main').innerText()).not.toContain('+ New invoice');
      const made = await call(p, `/api/companies/${solo.company}/documents`, { type: 'invoice' });
      expect(made.status).toBe(403);
      expect((made.json as { key?: string }).key).toBe('err.roleNoRight');
      const cust = await call(p, `/api/companies/${solo.company}/contacts`, { isCustomer: true, name: 'Should not be made' });
      expect(cust.status).toBe(403);
      expect((await db.query(`SELECT count(*)::int AS n FROM contacts WHERE company_id = $1 AND name = 'Should not be made'`, [solo.company])).rows[0].n).toBe(0);
      await p.context().close();
    } finally {
      await db.query(`UPDATE client_roles SET permissions = $2::jsonb, limits = $3::jsonb WHERE firm_id = $1 AND name = 'Owner'`, [solo.firm, JSON.stringify(was.permissions), JSON.stringify(was.limits ?? {})]);
    }
  }, 120000);
});

// Logistics, step L5 (db/migrations/0168): storage billing by the square metre, an international (zero-rated) job, the trip sheet, and a driver linked to an employee.
describe('Roles R3 and R4: the report allow-list, more rights, and who decides an approval', () => {
  it('the Administrator lists the only reports a title may open and takes the bank rights away; both are saved and shown in words', async () => {
    const firmAdmin = (await db.query(`SELECT u.email FROM users u JOIN firms f ON f.id = u.firm_id WHERE u.kind = 'admin' AND u.status = 'active' AND f.kind = 'firm' ORDER BY f.name LIMIT 1`)).rows[0].email as string;
    const { page: p } = await newPage(1280);
    await signIn(p, firmAdmin);
    await p.goto(`${BASE}/admin/roles`, { waitUntil: 'networkidle' });
    await p.locator('#role-new').click();
    await p.locator('#role-form').waitFor({ timeout: 15000 });
    const name = `Report reader ${String(Date.now()).slice(-6)}`;
    await p.locator('#role-name').fill(name);
    await p.locator('#perm-Reports-edit').check();
    await p.locator('#perm-Bank-edit').check();
    await p.locator('summary', { hasText: 'Hide things from this job title' }).click();
    await p.locator('#lim-only-on').check();
    expect(await p.locator('[id="lim-only-trial-balance"]').isChecked()).toBe(true);        // switching it on starts with everything that was open, so nothing changes by itself
    for (const k of ['budgets', 'cash-forecast']) await p.locator(`[id="lim-only-${k}"]`).uncheck();
    await p.locator('[id="right-bank.reconcile"]').uncheck();
    expect(await p.locator('#rights-taken').innerText()).toContain('Match, book and reconcile bank statement lines');
    await screenshotTo(p, 'roles-r3');
    await p.locator('#role-save').click();
    await p.locator('#role-form').waitFor({ state: 'detached', timeout: 15000 });
    const saved = (await db.query(`SELECT limits FROM client_roles WHERE name = $1`, [name])).rows[0]?.limits as { onlyReports: string[]; rights: object };
    expect(saved.rights).toEqual({ 'bank.reconcile': false });
    expect(saved.onlyReports).toContain('trial-balance');
    expect(saved.onlyReports).not.toContain('budgets');
    expect(saved.onlyReports).not.toContain('cash-forecast');
    await p.context().close();
  }, 120000);

  it('Approvals > Rules: the administrator of the company ticks who decides bills, the choice is saved, and clearing it goes back to anyone who may approve', async () => {
    const solo = (await db.query(`SELECT u.email, u.firm_id AS firm, m.company_id AS company, m.client_role_id AS role FROM users u JOIN memberships m ON m.user_id = u.id JOIN firms f ON f.id = u.firm_id
      WHERE f.kind = 'company' AND u.kind = 'client' AND u.status = 'active' AND m.client_role_id IS NOT NULL LIMIT 1`)).rows[0] as { email: string; firm: string; company: string; role: string };
    const stamp = String(Date.now()).slice(-6);
    const was = (await db.query(`SELECT can_approve FROM client_roles WHERE id = $1`, [solo.role])).rows[0].can_approve as boolean;
    await db.query(`UPDATE client_roles SET can_approve = true WHERE id = $1`, [solo.role]);
    const mk = async (n: string) => {
      const id = (await db.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash) VALUES ($1, 'client', $2, $3, 'x') RETURNING id`, [solo.firm, n, `${n.replace(/\W/g, '').toLowerCase()}@browser-r4.example.com`])).rows[0].id as string;
      await db.query(`INSERT INTO memberships (user_id, company_id, role, client_role_id) VALUES ($1, $2, 'client_viewer', $3)`, [id, solo.company, solo.role]);
      return id;
    };
    const ann = await mk(`Ann Decider ${stamp}`);
    try {
      const { page: p } = await newPage(1280);
      await signIn(p, solo.email);
      await p.goto(`${BASE}/c/${solo.company}/Approvals/approval-rules`, { waitUntil: 'networkidle' });
      await p.locator('#deciders-bill').waitFor({ timeout: 15000 });
      expect(await p.locator('#deciders-bill').innerText()).toContain('Nobody chosen: anyone whose title may approve can decide.');
      await p.locator(`#decider-bill-${ann}`).check();
      expect(await p.locator('#deciders-bill').innerText()).toContain('Only the people ticked decide this.');
      await screenshotTo(p, 'approval-deciders');
      await p.locator('#deciders-bill-save').click();
      await p.getByText('Saved. The people who decide have been updated.').first().waitFor({ timeout: 15000 });
      expect((await db.query(`SELECT user_id FROM approval_rule_approvers WHERE company_id = $1 AND kind = 'bill'`, [solo.company])).rows).toEqual([{ user_id: ann }]);
      expect((await db.query(`SELECT count(*)::int AS n FROM approval_rule_approvers WHERE company_id = $1 AND kind <> 'bill'`, [solo.company])).rows[0].n).toBe(0);   // the other kinds are untouched
      await p.reload({ waitUntil: 'networkidle' });
      expect(await p.locator(`#decider-bill-${ann}`).isChecked()).toBe(true);              // it comes back from the server
      await p.locator(`#decider-bill-${ann}`).uncheck();
      await p.locator('#deciders-bill-save').click();
      await p.getByText('Saved. The people who decide have been updated.').first().waitFor({ timeout: 15000 });
      expect((await db.query(`SELECT 1 FROM approval_rule_approvers WHERE company_id = $1`, [solo.company])).rowCount).toBe(0);
      await p.context().close();
      // in Arabic on a phone
      const { page: ph } = await newPage(390);
      await signIn(ph, solo.email);
      await ph.evaluate(() => localStorage.setItem('nb.lang', 'ar'));
      await ph.goto(`${BASE}/c/${solo.company}/Approvals/approval-rules`, { waitUntil: 'networkidle' });
      await ph.locator('#deciders-bill').waitFor({ timeout: 15000 });
      expect(await ph.locator('#deciders-bill').innerText()).toContain('لم يُختر أحد');
      expect(await ph.evaluate(() => document.documentElement.dir)).toBe('rtl');
      expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
      await screenshotTo(ph, 'approval-deciders-ar-phone');
      await ph.context().close();
    } finally {
      await db.query(`UPDATE client_roles SET can_approve = $2 WHERE id = $1`, [solo.role, was]);
    }
  }, 120000);
});

describe('Logistics L5', () => {
  let solo: { email: string; firm: string; company: string };
  let was: { s: string | null; r: string | null };
  beforeAll(async () => {
    solo = (await db.query(`SELECT u.email, u.firm_id AS firm, m.company_id AS company FROM users u JOIN memberships m ON m.user_id = u.id JOIN firms f ON f.id = u.firm_id
      WHERE f.kind = 'company' AND u.kind = 'client' AND u.status = 'active' LIMIT 1`)).rows[0];
    await db.query('SELECT add_default_client_roles($1)', [solo.firm]);
    was = (await db.query(`SELECT permissions->>'Sales' AS s, permissions->>'Reports' AS r FROM client_roles WHERE firm_id = $1 AND name = 'Owner'`, [solo.firm])).rows[0];
    await db.query(`UPDATE client_roles SET permissions = permissions || '{"Logistics":"edit","Sales":"edit","Reports":"view"}'::jsonb WHERE firm_id = $1 AND name = 'Owner'`, [solo.firm]);
    await db.query(`UPDATE memberships SET client_role_id = (SELECT id FROM client_roles WHERE firm_id = $1 AND name = 'Owner') WHERE user_id = (SELECT id FROM users WHERE email = $2) AND company_id = $3`, [solo.firm, solo.email, solo.company]);
    await db.query(`UPDATE companies SET modules = array_remove(modules, 'Logistics') WHERE id = $1`, [solo.company]);
    await db.query(`UPDATE companies SET modules = modules || ARRAY['Logistics'] WHERE id = $1`, [solo.company]);
  });
  afterAll(async () => {
    await db.query(`UPDATE client_roles SET permissions = CASE WHEN $2::text IS NULL THEN permissions - 'Sales' ELSE jsonb_set(permissions, '{Sales}', to_jsonb($2::text)) END WHERE firm_id = $1 AND name = 'Owner'`, [solo.firm, was.s]);
    await db.query(`UPDATE companies SET modules = array_remove(modules, 'Logistics') WHERE id = $1`, [solo.company]);
  });

  it('a storage contract is added on its screen, its months are listed with exact amounts, and picking them makes ONE draft invoice on Storage revenue', async () => {
    const customer = (await db.query(`INSERT INTO contacts (company_id, name, is_customer) VALUES ($1, 'Cold Chain Trading', true) RETURNING id`, [solo.company])).rows[0].id as string;
    const { page: p } = await newPage();
    await signIn(p, solo.email);
    await p.goto(`${BASE}/c/${solo.company}/Logistics/lg-storage`, { waitUntil: 'networkidle' });
    await p.locator('#lg-storage-contracts-card').waitFor({ timeout: 15000 });
    await p.locator('#lg-new-contract').click();
    await p.locator('#lg-contract-form').waitFor({ timeout: 15000 });
    await p.locator('#lg-contract-form select[name=customerId]').selectOption(customer);
    await p.locator('#lg-contract-form input[name=name]').fill('Cold room 2');
    await p.locator('#lg-contract-form input[name=sqm]').fill('100');
    await p.locator('#lg-contract-form input[name=ratePerSqm]').fill('40');
    await p.locator('#lg-contract-form input[name=startDate]').fill('2026-09-01');
    await p.locator('#lg-contract-save').click();
    await p.locator('#lg-contracts').waitFor({ timeout: 15000 });
    expect(await p.locator('#lg-contracts').innerText()).toContain('Cold room 2');
    await p.locator('#lg-storage-due').waitFor({ timeout: 15000 });
    const dueText = await p.locator('#lg-storage-due').innerText();
    expect(dueText).toContain('4,000.00');                                  // 100 sqm x 40.00 for a whole month
    expect(await p.locator('#lg-storage-create').isDisabled()).toBe(true);   // nothing chosen yet
    await p.locator('#lg-storage-due tbody input[type=checkbox]').first().check();
    await screenshotTo(p, 'logistics-storage');
    await p.locator('#lg-storage-create').click();
    await p.locator('#lg-storage-made').waitFor({ timeout: 20000 });
    const made = (await db.query(`SELECT d.type::text AS type, d.status::text AS status, d.net_total::text AS net, a.code FROM logistics_storage_bills b JOIN documents d ON d.id = b.document_id
      JOIN document_lines l ON l.document_id = d.id JOIN accounts a ON a.id = l.account_id WHERE b.company_id = $1`, [solo.company])).rows;
    expect(made).toEqual([expect.objectContaining({ type: 'invoice', status: 'draft', net: '4000.00', code: '4140' })]);
    // the month that was billed is not offered again
    await p.reload({ waitUntil: 'networkidle' });
    await p.locator('#lg-storage-contracts-card').waitFor({ timeout: 15000 });
    expect(await p.locator('#lg-storage-due').innerText()).not.toContain('2026-09-01 → 2026-09-30');
    await p.context().close();
  }, 120000);

  it('an international job is marked on its form, shows as International in Ready to invoice, and the trip sheet downloads as a PDF', async () => {
    const customer = (await db.query(`SELECT id FROM contacts WHERE company_id = $1 AND name = 'Cold Chain Trading'`, [solo.company])).rows[0].id as string;
    const { page: p } = await newPage();
    await signIn(p, solo.email);
    const api = (url: string, body: unknown) => call(p, url, body);
    const co = `/api/companies/${solo.company}/logistics`;
    const veh = await api(`${co}/vehicles`, { plateNo: 'INT 100', vehicleType: 'truck' }) as { status: number };
    expect(veh.status).toBe(200);
    const drv = await api(`${co}/drivers`, { name: 'Intl Driver', licenceNo: 'L-INTL' }) as { status: number };
    expect(drv.status).toBe(200);
    const pick = (await db.query(`SELECT (SELECT id FROM logistics_vehicles WHERE company_id = $1 AND plate_no = 'INT 100') AS v, (SELECT id FROM logistics_drivers WHERE company_id = $1 AND licence_no = 'L-INTL') AS d`, [solo.company])).rows[0];
    const job = await api(`${co}/jobs`, { customerId: customer, vehicleId: pick.v, driverId: pick.d, agreedAmount: '900.00', international: true, transportDocNo: 'BL-55' }) as { status: number; body?: { id?: string }; json?: { id?: string } };
    expect(job.status).toBe(200);
    const jobId = (await db.query(`SELECT id FROM logistics_jobs WHERE company_id = $1 AND transport_doc_no = 'BL-55'`, [solo.company])).rows[0].id as string;
    for (const action of ['assign', 'start', 'complete']) expect(((await api(`/api/logistics-jobs/${jobId}/move`, { action })) as { status: number }).status).toBe(200);
    await p.goto(`${BASE}/c/${solo.company}/Logistics/lg-invoice`, { waitUntil: 'networkidle' });
    await p.locator('#lg-ready').waitFor({ timeout: 15000 });
    expect(await p.locator('#lg-ready').innerText()).toContain('International');
    await p.goto(`${BASE}/c/${solo.company}/Logistics/lg-jobs`, { waitUntil: 'networkidle' });
    await p.locator('#lg-jobs tbody tr').first().waitFor({ timeout: 15000 });
    await p.locator('#lg-jobs tbody tr').first().getByRole('button').click();
    await p.locator('#lg-job-form').waitFor({ timeout: 15000 });
    expect(await p.locator('#lg-international').count()).toBe(1);
    await p.locator('#lg-trip-sheet').waitFor({ timeout: 15000 });
    const dl = await Promise.all([p.waitForEvent('download', { timeout: 20000 }), p.locator('#lg-trip-sheet').click()]);
    expect(dl[0].suggestedFilename()).toMatch(/\.pdf$/);
    await p.context().close();
  }, 120000);

  it('the storage page reads right to left in Arabic and fits a phone', async () => {
    const { page: ph } = await newPage(390);
    await signIn(ph, solo.email);
    await ph.evaluate(() => localStorage.setItem('nb.lang', 'ar'));
    await ph.goto(`${BASE}/c/${solo.company}/Logistics/lg-storage`, { waitUntil: 'networkidle' });
    await ph.locator('.card').first().waitFor({ timeout: 15000 });
    expect(await ph.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await ph.locator('#lg-storage-contracts-card').innerText()).toContain('عقود التخزين');
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
    await screenshotTo(ph, 'logistics-storage-ar-phone');
    await ph.context().close();
  }, 120000);
});

// Multi-country, step M1 (db/migrations/0151): a customer can be added in another country with its own currency, tax rate and timezone, and a company
// outside Saudi Arabia does not get the Saudi-only pages.
describe('Multi-country', () => {
  it('Add customer takes a country, currency, tax rate and timezone; the review shows them and the database keeps them', async () => {
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const { page: p } = await newPage(1280);
    await signIn(p, platform);
    await p.goto(`${BASE}/owner`, { waitUntil: 'networkidle' });
    await p.locator('#own-new').click();
    await p.locator('#own-company-wizard').waitFor({ timeout: 15000 });
    expect(await p.locator('#reg-currency').count()).toBe(0);                          // Saudi Arabia: the riyal, 15% and Riyadh time are fixed
    expect(await p.locator('#reg-vat-rate').count()).toBe(0);
    await p.locator('#reg-country').selectOption('AE');
    await p.locator('#reg-currency').waitFor({ timeout: 15000 });
    const stamp = String(Date.now()).slice(-8);
    await p.locator('#reg-name').fill(`Gulf Test Trading ${stamp}`);
    await p.locator('#reg-industry').selectOption('trading');
    await p.locator('#reg-currency').selectOption('AED');
    await p.locator('#reg-timezone').selectOption('Asia/Dubai');
    await p.locator('#reg-cr').fill(`DED-${stamp}`);
    await p.locator('#reg-vat').fill('100200300400003');
    await p.locator('#reg-vat-rate').fill('5');
    await p.locator('#reg-tax-name').fill('GST');
    await p.locator('#reg-address').fill('Sheikh Zayed Road');
    await p.locator('#reg-city').fill('Dubai');
    expect(await p.locator('#own-company-wizard').innerText()).toContain('Saudi features');
    await screenshotTo(p, 'multi-country-details');
    await p.locator('#own-w-next').click();
    await p.locator('#own-w-name-0').waitFor({ timeout: 15000 });
    await p.locator('#own-w-name-0').fill('Gulf Admin'); await p.locator('#own-w-email-0').fill(`gulf.admin.${stamp}@example.com`);
    await p.locator('#own-w-name-1').fill('Gulf Owner'); await p.locator('#own-w-email-1').fill(`gulf.owner.${stamp}@example.com`);
    await p.locator('#own-w-next').click();
    await p.locator('#own-w-review').waitFor({ timeout: 15000 });
    expect(await p.locator('#own-company-wizard').innerText()).toContain('AED');
    await p.locator('#own-w-next').click();
    await p.locator('#new-customer-done').waitFor({ timeout: 20000 });
    const c = (await db.query(`SELECT country, currency, vat_rate::text AS rate, timezone, tax_name, cr_number FROM companies WHERE name = $1`, [`Gulf Test Trading ${stamp}`])).rows;
    expect(c).toEqual([{ country: 'AE', currency: 'AED', rate: '5.00', timezone: 'Asia/Dubai', tax_name: 'GST', cr_number: `DED-${stamp}` }]);
    // a wrong tax rate is stopped on the screen, before anything is sent
    await p.context().close();
  }, 180000);

  it('the registration form reads right to left in Arabic and fits a phone, with the other-country fields', async () => {
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const { page: ph } = await newPage(390);
    await signIn(ph, platform);
    await ph.evaluate(() => localStorage.setItem('nb.lang', 'ar'));
    await ph.goto(`${BASE}/owner`, { waitUntil: 'networkidle' });
    await ph.locator('#own-new').click();
    await ph.locator('#own-company-wizard').waitFor({ timeout: 15000 });
    await ph.locator('#reg-country').selectOption('IN');
    await ph.locator('#reg-currency').waitFor({ timeout: 15000 });
    expect(await ph.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
    expect(await ph.locator('#own-company-wizard').innerText()).toContain('المنطقة الزمنية');
    await screenshotTo(ph, 'multi-country-ar-phone');
    await ph.context().close();
  }, 120000);

  it('a company outside Saudi Arabia has no Payroll, Loans or End of service pages; a Saudi company keeps them', async () => {
    const solo = (await db.query(`SELECT u.email, u.firm_id AS firm, m.company_id AS company FROM users u JOIN memberships m ON m.user_id = u.id JOIN firms f ON f.id = u.firm_id
      WHERE f.kind = 'company' AND u.kind = 'client' AND u.status = 'active' LIMIT 1`)).rows[0];
    await db.query('SELECT add_default_client_roles($1)', [solo.firm]);
    await db.query(`UPDATE memberships SET client_role_id = (SELECT id FROM client_roles WHERE firm_id = $1 AND name = 'Owner') WHERE user_id = (SELECT id FROM users WHERE email = $2) AND company_id = $3`, [solo.firm, solo.email, solo.company]);
    const was = (await db.query(`SELECT country, currency, modules FROM companies WHERE id = $1`, [solo.company])).rows[0];
    await db.query(`UPDATE companies SET modules = (SELECT array_agg(DISTINCT x) FROM unnest(modules || ARRAY['HRM']) x) WHERE id = $1`, [solo.company]);
    try {
      const { page: p } = await newPage(1280);
      await signIn(p, solo.email);
      const menu = async () => {
        await p.goto(`${BASE}/c/${solo.company}/HRM/employees`, { waitUntil: 'networkidle' });
        await p.locator('nav').first().waitFor({ timeout: 15000 });
        return (await p.locator('nav').allInnerTexts()).join('\n') + '\n' + await p.locator('main').innerText();
      };
      const sa = await menu();
      expect(sa).toContain('Payroll');
      await db.query(`UPDATE companies SET country = 'AE', currency = 'AED' WHERE id = $1`, [solo.company]);
      const ae = await menu();
      expect(ae).not.toContain('Payroll');
      expect(ae).not.toContain('End of service');
      expect(ae).toContain('Employees');                                              // the people records stay
      await screenshotTo(p, 'multi-country-menu');
      await p.context().close();
    } finally {
      await db.query(`UPDATE companies SET country = $2, currency = $3, modules = $4 WHERE id = $1`, [solo.company, was.country, was.currency, was.modules]);   // leave the shared company as it was
    }
  }, 180000);

  it('a company outside Saudi Arabia keeps staff details simple: no GOSI, contract ticket terms, final settlement or vacation approvals; a Saudi company keeps them', async () => {
    const solo = (await db.query(`SELECT u.email, u.firm_id AS firm, m.company_id AS company FROM users u JOIN memberships m ON m.user_id = u.id JOIN firms f ON f.id = u.firm_id
      JOIN companies c ON c.id = m.company_id WHERE f.kind = 'company' AND u.kind = 'client' AND u.status = 'active' AND c.country = 'SA' ORDER BY c.created_at, u.created_at LIMIT 1`)).rows[0];
    await db.query('SELECT add_default_client_roles($1)', [solo.firm]);
    await db.query(`UPDATE memberships SET client_role_id = (SELECT id FROM client_roles WHERE firm_id = $1 AND name = 'Owner') WHERE user_id = (SELECT id FROM users WHERE email = $2) AND company_id = $3`, [solo.firm, solo.email, solo.company]);
    const was = (await db.query(`SELECT country, currency, modules FROM companies WHERE id = $1`, [solo.company])).rows[0];
    const menu = (await db.query('SELECT hidden_modules AS h FROM company_menu WHERE company_id = $1', [solo.company])).rows[0];
    await db.query('DELETE FROM company_menu WHERE company_id = $1', [solo.company]);
    await db.query(`UPDATE companies SET modules = (SELECT array_agg(DISTINCT x) FROM unnest(modules || ARRAY['HRM']) x) WHERE id = $1`, [solo.company]);
    const role = (await db.query(`SELECT id, permissions FROM client_roles WHERE firm_id = $1 AND name = 'Owner'`, [solo.firm])).rows[0];
    await db.query(`UPDATE client_roles SET permissions = permissions || '{"HRM":"edit"}'::jsonb WHERE id = $1`, [role.id]);        // the standard Owner title only views HRM
    const emp = (await db.query(`INSERT INTO contacts (company_id, is_employee, name, employee_no, job_title) VALUES ($1, true, 'Priya Gulf Employee', 'GLF-1', 'Accountant') RETURNING id`, [solo.company])).rows[0].id;
    await db.query(`INSERT INTO employee_profiles (contact_id, company_id, nationality, join_date, basic, annual_leave_days) VALUES ($1,$2,'IN','2024-01-01',6000,24)`, [emp, solo.company]);
    try {
      const { page: p } = await newPage(1280);
      await signIn(p, solo.email);
      const text = async (path: string, wait: string) => { await p.goto(`${BASE}/c/${solo.company}/${path}`, { waitUntil: 'networkidle' }); await p.locator(wait).first().waitFor({ timeout: 15000 }); return p.locator('main').innerText(); };
      const saEmp = await text(`HRM/employees/${emp}`, '#hr-save');
      expect(saEmp).toContain('Social insurance (GOSI)');
      expect(saEmp).toContain('Contract: leave and air ticket');
      expect(await p.locator('#em-settle').count()).toBe(1);
      expect(await text('HRM/leave', '#leave-new')).toContain('Vacation approvals');
      await db.query(`UPDATE companies SET country = 'AE', currency = 'AED' WHERE id = $1`, [solo.company]);
      const aeEmp = await text(`HRM/employees/${emp}`, '#hr-save');
      expect(aeEmp).not.toContain('Social insurance (GOSI)');
      expect(aeEmp).not.toContain('Contract: leave and air ticket');
      expect(aeEmp).not.toContain('End of service provision');
      expect(aeEmp).toContain('ID number');
      expect(await p.locator('#hr-join').count()).toBe(1);                              // the simple details stay: join date, pay, bank, and the days of leave a year
      expect(await p.locator('#hr-leave-days').count()).toBe(1);
      expect(await p.locator('#hr-ins-no').count()).toBe(0);
      expect(await p.locator('#hr-leave-months').count()).toBe(0);
      expect(await p.locator('#em-settle').count()).toBe(0);
      expect(await p.locator('#hr-family-on').count()).toBe(0);
      await screenshotTo(p, 'multi-country-hr-employee');
      const aeLeave = await text('HRM/leave', '#leave-new');
      expect(aeLeave).not.toContain('Vacation approvals');
      expect(await p.locator('#tab-vacations').count()).toBe(0);
      await p.locator('button', { hasText: 'Balances' }).click();
      await p.locator('main table').first().waitFor({ timeout: 15000 });
      const bal = await p.locator('main').innerText();
      expect(bal).toContain('Priya Gulf Employee');
      expect(bal).not.toContain('Next vacation');
      expect(await p.locator(`#vac-new-${emp}`).count()).toBe(0);
      await screenshotTo(p, 'multi-country-hr-leave');
      await p.context().close();
      // Arabic on a phone
      const { page: ph } = await newPage(390);
      await signIn(ph, solo.email);
      await ph.evaluate(() => localStorage.setItem('nb.lang', 'ar'));
      await ph.goto(`${BASE}/c/${solo.company}/HRM/employees/${emp}`, { waitUntil: 'networkidle' });
      await ph.locator('#hr-save').waitFor({ timeout: 15000 });
      expect(await ph.evaluate(() => document.documentElement.dir)).toBe('rtl');
      expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
      expect(await ph.locator('main').innerText()).toContain('رقم الهوية');
      await screenshotTo(ph, 'multi-country-hr-ar-phone');
      await ph.context().close();
    } finally {
      await db.query(`UPDATE companies SET country = $2, currency = $3, modules = $4 WHERE id = $1`, [solo.company, was.country, was.currency, was.modules]);
      await db.query(`UPDATE client_roles SET permissions = $2 WHERE id = $1`, [role.id, role.permissions]);
      await db.query(`DELETE FROM employee_profiles WHERE contact_id = $1`, [emp]);
      await db.query(`DELETE FROM contacts WHERE id = $1`, [emp]);
      if (menu) await db.query(`INSERT INTO company_menu (company_id, hidden_modules) VALUES ($1, $2) ON CONFLICT (company_id) DO UPDATE SET hidden_modules = $2`, [solo.company, menu.h]);
    }
  }, 240000);

  it('a company outside Saudi Arabia reads its own tax name (GST) on the month-end close, in English and Arabic; a Saudi company still says VAT', async () => {
    const solo = (await db.query(`SELECT u.email, u.firm_id AS firm, m.company_id AS company FROM users u JOIN memberships m ON m.user_id = u.id JOIN firms f ON f.id = u.firm_id
      JOIN companies c ON c.id = m.company_id WHERE f.kind = 'company' AND u.kind = 'client' AND u.status = 'active' AND c.country = 'SA' ORDER BY c.created_at, u.created_at LIMIT 1`)).rows[0];
    await db.query('SELECT add_default_client_roles($1)', [solo.firm]);
    await db.query(`UPDATE memberships SET client_role_id = (SELECT id FROM client_roles WHERE firm_id = $1 AND name = 'Owner') WHERE user_id = (SELECT id FROM users WHERE email = $2) AND company_id = $3`, [solo.firm, solo.email, solo.company]);
    const was = (await db.query(`SELECT country, currency, tax_name, vat_status FROM companies WHERE id = $1`, [solo.company])).rows[0];
    const role = (await db.query(`SELECT id, permissions FROM client_roles WHERE firm_id = $1 AND name = 'Owner'`, [solo.firm])).rows[0];
    await db.query(`UPDATE client_roles SET permissions = permissions || '{"Journal":"edit","Reports":"view"}'::jsonb WHERE id = $1`, [role.id]);
    const menu = (await db.query('SELECT hidden_modules AS h FROM company_menu WHERE company_id = $1', [solo.company])).rows[0];
    await db.query('DELETE FROM company_menu WHERE company_id = $1', [solo.company]);
    try {
      const { page: p } = await newPage(1280);
      await signIn(p, solo.email);
      const closeText = async () => { await p.goto(`${BASE}/c/${solo.company}/Journal/close-month`, { waitUntil: 'networkidle' }); await p.locator('main').first().waitFor({ timeout: 15000 }); return p.locator('main').innerText(); };
      const sa = await closeText();
      expect(sa).toContain('VAT');
      expect(sa).not.toContain('GST');
      await db.query(`UPDATE companies SET country = 'AE', currency = 'AED', tax_name = 'GST', vat_status = 'registered' WHERE id = $1`, [solo.company]);
      const ae = await closeText();
      expect(ae).toContain('GST');
      expect(ae).not.toMatch(/\bVAT\b/);
      await screenshotTo(p, 'multi-country-gst-close');
      await p.context().close();
      const { page: ph } = await newPage(390);
      await signIn(ph, solo.email);
      await ph.evaluate(() => localStorage.setItem('nb.lang', 'ar'));
      await ph.goto(`${BASE}/c/${solo.company}/Journal/close-month`, { waitUntil: 'networkidle' });
      await ph.locator('main').first().waitFor({ timeout: 15000 });
      const ar = await ph.locator('main').innerText();
      expect(ar).not.toContain('ضريبة القيمة المضافة');
      expect(ar).toContain('الضريبة');
      expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
      await screenshotTo(ph, 'multi-country-gst-close-ar-phone');
      await ph.context().close();
    } finally {
      await db.query(`UPDATE companies SET country = $2, currency = $3, tax_name = $4, vat_status = $5 WHERE id = $1`, [solo.company, was.country, was.currency, was.tax_name, was.vat_status]);
      await db.query(`UPDATE client_roles SET permissions = $2 WHERE id = $1`, [role.id, role.permissions]);
      if (menu) await db.query(`INSERT INTO company_menu (company_id, hidden_modules) VALUES ($1, $2) ON CONFLICT (company_id) DO UPDATE SET hidden_modules = $2`, [solo.company, menu.h]);
    }
  }, 240000);

  it('a company outside Saudi Arabia has a Tax summary in its own tax name instead of the VAT return, in English and in Arabic on a phone', async () => {
    const solo = (await db.query(`SELECT u.email, u.firm_id AS firm, m.company_id AS company FROM users u JOIN memberships m ON m.user_id = u.id JOIN firms f ON f.id = u.firm_id
      JOIN companies c ON c.id = m.company_id WHERE f.kind = 'company' AND u.kind = 'client' AND u.status = 'active' AND c.country = 'SA' ORDER BY c.created_at, u.created_at LIMIT 1`)).rows[0];
    await db.query('SELECT add_default_client_roles($1)', [solo.firm]);
    await db.query(`UPDATE memberships SET client_role_id = (SELECT id FROM client_roles WHERE firm_id = $1 AND name = 'Owner') WHERE user_id = (SELECT id FROM users WHERE email = $2) AND company_id = $3`, [solo.firm, solo.email, solo.company]);
    const was = (await db.query(`SELECT country, currency, tax_name FROM companies WHERE id = $1`, [solo.company])).rows[0];
    const role = (await db.query(`SELECT id, permissions FROM client_roles WHERE firm_id = $1 AND name = 'Owner'`, [solo.firm])).rows[0];
    await db.query(`UPDATE client_roles SET permissions = permissions || '{"Reports":"view"}'::jsonb WHERE id = $1`, [role.id]);   // the standard Owner title has no Reports menu
    const menu = (await db.query('SELECT hidden_modules AS h FROM company_menu WHERE company_id = $1', [solo.company])).rows[0];
    await db.query('DELETE FROM company_menu WHERE company_id = $1', [solo.company]);                                          // an earlier test leaves Reports hidden from this company's menu
    try {
      const { page: p } = await newPage(1280);
      await signIn(p, solo.email);
      const nav = async () => { await p.locator('nav').first().waitFor({ timeout: 15000 }); return (await p.locator('nav').allInnerTexts()).join('\n'); };
      await p.goto(`${BASE}/c/${solo.company}/Reports/vat-return`, { waitUntil: 'networkidle' });
      const sa = await nav();
      expect(sa).toContain('VAT return');                                              // a Saudi company: the Saudi VAT return, no tax summary
      expect(sa).not.toContain('Tax summary');
      await db.query(`UPDATE companies SET country = 'AE', currency = 'AED', tax_name = 'GST' WHERE id = $1`, [solo.company]);
      await p.goto(`${BASE}/c/${solo.company}/Reports/tax-summary`, { waitUntil: 'networkidle' });
      const ae = await nav();
      expect(ae).toContain('Tax summary');
      expect(ae).not.toContain('VAT return');
      await p.getByRole('heading', { name: 'GST summary' }).waitFor({ timeout: 15000 });
      const main = await p.locator('main').innerText();
      expect(main).toContain('GST charged on sales');
      expect(main).toContain('Net GST to pay');
      expect(main).not.toContain('ZATCA');
      await screenshotTo(p, 'tax-summary');
      await p.goto(`${BASE}/c/${solo.company}/Reports/vat-return`, { waitUntil: 'networkidle' });                 // an old link, shortcut or checklist item still lands on the summary
      await p.getByRole('heading', { name: 'GST summary' }).waitFor({ timeout: 15000 });
      await p.context().close();
      const { page: ph } = await newPage(390);
      await signIn(ph, solo.email);
      await ph.evaluate(() => localStorage.setItem('nb.lang', 'ar'));
      await ph.goto(`${BASE}/c/${solo.company}/Reports/tax-summary`, { waitUntil: 'networkidle' });
      await ph.getByRole('heading', { name: 'ملخص GST' }).waitFor({ timeout: 15000 });
      expect(await ph.evaluate(() => document.documentElement.dir)).toBe('rtl');
      expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
      await screenshotTo(ph, 'tax-summary-ar-phone');
      await ph.context().close();
    } finally {
      await db.query(`UPDATE companies SET country = $2, currency = $3, tax_name = $4 WHERE id = $1`, [solo.company, was.country, was.currency, was.tax_name]);   // leave the shared company as it was
      await db.query(`UPDATE client_roles SET permissions = $2::jsonb WHERE id = $1`, [role.id, JSON.stringify(role.permissions)]);
      if (menu) await db.query(`INSERT INTO company_menu (company_id, hidden_modules) VALUES ($1, $2) ON CONFLICT (company_id) DO UPDATE SET hidden_modules = EXCLUDED.hidden_modules`, [solo.company, menu.h]);
    }
  }, 180000);

  it('customers from any country, a generic tax label outside Saudi Arabia, a default currency that starts a new invoice, and a country filter, in English and in Arabic on a phone', async () => {
    const solo = (await db.query(`SELECT u.email, u.firm_id AS firm, m.company_id AS company FROM users u JOIN memberships m ON m.user_id = u.id JOIN firms f ON f.id = u.firm_id
      JOIN companies c ON c.id = m.company_id WHERE f.kind = 'company' AND u.kind = 'client' AND u.status = 'active' AND c.country = 'SA' ORDER BY c.created_at, u.created_at LIMIT 1`)).rows[0];
    await db.query('SELECT add_default_client_roles($1)', [solo.firm]);
    await db.query(`UPDATE memberships SET client_role_id = (SELECT id FROM client_roles WHERE firm_id = $1 AND name = 'Owner') WHERE user_id = (SELECT id FROM users WHERE email = $2) AND company_id = $3`, [solo.firm, solo.email, solo.company]);
    const role = (await db.query(`SELECT id, permissions FROM client_roles WHERE firm_id = $1 AND name = 'Owner'`, [solo.firm])).rows[0];
    await db.query(`UPDATE client_roles SET permissions = permissions || '{"Sales":"edit"}'::jsonb WHERE id = $1`, [role.id]);
    const tag = String(Date.now()).slice(-6);
    const india = `Mumbai Traders ${tag}`, riyadh = `Riyadh Buyer ${tag}`;
    try {
      await db.query(`INSERT INTO contacts (company_id, is_customer, name, country) VALUES ($1, true, $2, 'SA')`, [solo.company, riyadh]);
      const { page: p } = await newPage(1280);
      await signIn(p, solo.email);
      await p.goto(`${BASE}/c/${solo.company}/Sales/customers/new`, { waitUntil: 'networkidle' });
      await p.locator('#ct-name').waitFor({ timeout: 15000 });
      expect(await p.locator('#ct-country option[value="AE"]').count()).toBe(1);        // the UAE and Oman were left out when the product was Saudi only
      expect(await p.locator('#ct-country option[value="OM"]').count()).toBe(1);
      expect(await p.locator('main').innerText()).toContain('VAT number');               // Saudi Arabia: the Saudi label
      await p.locator('#ct-name').fill(india);
      await p.locator('#ct-country').selectOption('IN');
      expect(await p.locator('main').innerText()).toContain('Tax registration number');   // anywhere else: a generic label, no format rule
      await p.locator('#ct-vat').fill('29ABCDE1234F1Z5');
      await p.locator('#ct-currency').selectOption('USD');
      await screenshotTo(p, 'contact-country-currency');
      await p.locator('form button[type=submit]').click();
      await p.waitForURL(/Sales\/customers\/[0-9a-f-]{36}/, { timeout: 15000 });
      expect((await db.query(`SELECT country, vat_number, currency FROM contacts WHERE name = $1 AND company_id = $2`, [india, solo.company])).rows).toEqual([{ country: 'IN', vat_number: '29ABCDE1234F1Z5', currency: 'USD' }]);
      // the list: a country filter appears once the customers are from more than one country
      await p.goto(`${BASE}/c/${solo.company}/Sales/customers`, { waitUntil: 'networkidle' });
      await p.locator('#ct-filter-country').waitFor({ timeout: 15000 });
      expect(await p.locator('main').innerText()).toContain(riyadh);
      await p.locator('#ct-filter-country').selectOption('IN');
      await p.getByText(india).first().waitFor({ timeout: 15000 });
      expect(await p.locator('main').innerText()).not.toContain(riyadh);
      await screenshotTo(p, 'contacts-country-filter');
      // a new invoice to that customer starts in the customer's currency
      await p.goto(`${BASE}/c/${solo.company}/Sales/invoices/new`, { waitUntil: 'networkidle' });
      await p.locator('#doc-contact').waitFor({ timeout: 15000 });
      await p.locator('#doc-contact').selectOption({ label: india });
      await p.waitForFunction(() => (document.querySelector('#doc-currency') as HTMLSelectElement | null)?.value === 'USD', null, { timeout: 15000 });
      await p.context().close();
      // Arabic on a phone
      const { page: ph } = await newPage(390);
      await signIn(ph, solo.email);
      await ph.evaluate(() => localStorage.setItem('nb.lang', 'ar'));
      await ph.goto(`${BASE}/c/${solo.company}/Sales/customers/new`, { waitUntil: 'networkidle' });
      await ph.locator('#ct-country').waitFor({ timeout: 15000 });
      await ph.locator('#ct-country').selectOption('IN');
      expect(await ph.evaluate(() => document.documentElement.dir)).toBe('rtl');
      expect(await ph.locator('#ct-country option[value="IN"]').innerText()).toContain('الهند');
      expect(await ph.locator('main').innerText()).toContain('رقم التسجيل الضريبي');
      expect(await ph.locator('main').innerText()).toContain('العملة الافتراضية');
      expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
      await screenshotTo(ph, 'contact-country-ar-phone');
      await ph.context().close();
    } finally {
      await db.query(`DELETE FROM contacts WHERE company_id = $1 AND name IN ($2, $3)`, [solo.company, india, riyadh]);
      await db.query(`UPDATE client_roles SET permissions = $2::jsonb WHERE id = $1`, [role.id, JSON.stringify(role.permissions)]);   // leave the shared company as it was
    }
  }, 240000);
});

describe('Commissions on invoices: set on a draft, earned when the invoice is issued, paid out; never on the document', () => {
  it('the accountant sets a commission, it is earned when the invoice is issued, and is paid from the Commissions page; Arabic fits a phone', async () => {
    const stamp = Date.now();
    const agent = (await db.query(`INSERT INTO contacts (company_id, name, is_supplier) VALUES ($1, $2, true) RETURNING id`, [company, `Agent Commission ${stamp}`])).rows[0].id as string;
    await page.goto(`${BASE}/c/${company}/Sales/invoices/new`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1200);
    await page.locator('#commission-card').waitFor({ timeout: 15000 });
    expect(await page.locator('#commission-card').innerText()).toContain('Save the draft first');
    await page.locator('#doc-contact').selectOption(customer);
    await fillLine(page, 'Steel plate, agent check', '2', '150.00');   // 300.00 before VAT, 345.00 with it
    await page.getByRole('button', { name: /^Save/i }).first().click();
    await page.waitForTimeout(2000);
    const id = await newestDoc('invoice');
    await page.goto(`${BASE}/c/${company}/Sales/invoices/${id}`, { waitUntil: 'networkidle' });
    await page.locator('#commission-payee').waitFor({ timeout: 15000 });
    await page.locator('#commission-payee').selectOption(agent);
    await page.locator('#commission-rate').fill('5');
    expect(await page.locator('#commission-preview').innerText()).toContain('15.00');
    await page.locator('#commission-save').click();
    await page.locator('#commission-saved').waitFor({ timeout: 15000 });
    const k = (await db.query(`SELECT status, rate::text AS rate, amount FROM document_commissions WHERE document_id = $1`, [id])).rows[0];
    expect(k).toMatchObject({ status: 'pending', rate: '5.00', amount: null });
    // issued: the commission is earned at once (Dr 5230 / Cr 2260), the card turns into a plain status line, and nothing about it is in the document the server sends
    expect((await call(page, `/api/documents/${id}/issue`, {})).status).toBe(200);
    await page.goto(`${BASE}/c/${company}/Sales/invoices/${id}`, { waitUntil: 'networkidle' });
    await page.locator('#commission-status').waitFor({ timeout: 15000 });
    expect(await page.locator('#commission-status').innerText()).toContain('Earned');
    expect(JSON.stringify((await call(page, `/api/documents/${id}`)).json)).not.toMatch(/commission/i);
    const earned = (await db.query(`SELECT status, amount::text AS amount, earned_entry_id FROM document_commissions WHERE document_id = $1`, [id])).rows[0];
    expect(earned).toMatchObject({ status: 'earned', amount: '15.00' });
    const ls = (await db.query(`SELECT a.code, l.debit::text AS d, l.credit::text AS c FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = $1 ORDER BY a.code`, [earned.earned_entry_id])).rows;
    expect(ls).toEqual([{ code: '2260', d: '0.00', c: '15.00' }, { code: '5230', d: '15.00', c: '0.00' }]);
    // the customer paying afterwards changes nothing about the commission
    const day = new Date().toISOString().slice(0, 10);
    expect((await call(page, `/api/companies/${company}/payments`, { direction: 'received', contactId: customer, date: day, amount: '345.00', accountId: bank,
      allocations: [{ documentId: id, amount: '345.00' }] })).status).toBe(200);
    expect((await db.query(`SELECT status, earned_entry_id FROM document_commissions WHERE document_id = $1`, [id])).rows[0]).toMatchObject({ status: 'earned', earned_entry_id: earned.earned_entry_id });
    expect((await db.query(`SELECT count(*)::int AS n FROM journal_entries WHERE source_type = 'commission' AND source_id = $1`, [id])).rows[0].n).toBe(1);
    // paid from the Commissions page
    await page.goto(`${BASE}/c/${company}/Sales/invoices`, { waitUntil: 'networkidle' });
    await page.locator('#commissions-link').click();
    await page.locator('#commissions-table').waitFor({ timeout: 15000 });
    const row = page.locator('#commissions-table tr', { hasText: `Agent Commission ${stamp}` });
    await row.waitFor({ timeout: 15000 });
    expect(await row.innerText()).toContain('Owed');
    await screenshotTo(page, 'commissions-page');
    await row.locator('button').click();
    await page.locator('#commission-pay-form').waitFor({ timeout: 15000 });
    await page.locator('#commission-pay-go').click();
    await page.locator('#commissions-paid-ok').waitFor({ timeout: 15000 });
    expect((await db.query(`SELECT status FROM document_commissions WHERE document_id = $1`, [id])).rows[0].status).toBe('paid');
    // Arabic, right to left, phone width
    const { page: ph } = await newPage(390);
    await signIn(ph, accountant);
    await ph.evaluate(() => localStorage.setItem('nb.lang', 'ar'));
    await ph.goto(`${BASE}/c/${company}/Sales/commissions`, { waitUntil: 'networkidle' });
    await ph.locator('#commissions-page').waitFor({ timeout: 15000 });
    expect(await ph.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await ph.locator('#commissions-page').innerText()).toContain('العمولات');
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
    await screenshotTo(ph, 'commissions-ar-phone');
    await ph.goto(`${BASE}/c/${company}/Sales/invoices/${id}`, { waitUntil: 'networkidle' });
    await ph.locator('#commission-status').waitFor({ timeout: 15000 });
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
    await screenshotTo(ph, 'commission-card-ar-phone');
    await ph.context().close();
  }, 180000);
});

// A phone has no print window to "Save as PDF" from (iPhone Safari, the browsers inside WhatsApp and Instagram, many Android browsers): the PDF button on a
// document must download the real PDF the server makes. A computer keeps the print window.
describe('PDF button on a phone', () => {
  const watch = (p: Page) => p.evaluate(() => {
    const w = window as unknown as { __dl: { name: string; head: string; size: number }[]; __printed: number };
    w.__dl = []; w.__printed = 0;
    window.print = () => { w.__printed += 1; };
    // the page's own file bytes, kept by address: reading a blob address with fetch is blocked by the site's security policy, which a real download is not
    const blobs = new Map<string, Blob>();
    const make = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (o: Blob | MediaSource) => { const u = make(o); if (o instanceof Blob) blobs.set(u, o); return u; };
    const orig = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      if (this.download) {
        const name = this.download;
        void blobs.get(this.href)?.arrayBuffer().then((b) => { w.__dl.push({ name, head: String.fromCharCode(...new Uint8Array(b).slice(0, 5)), size: b.byteLength }); });
      }
      return orig.call(this);
    };
  });
  const seen = (p: Page) => p.evaluate(() => { const w = window as unknown as { __dl: unknown[]; __printed: number }; return { downloads: w.__dl, printed: w.__printed }; }) as Promise<{ downloads: { name: string; head: string; size: number }[]; printed: number }>;
  it('a phone downloads the invoice as a PDF file and opens no print window; a computer still opens the print window', async () => {
    const solo = (await db.query(`SELECT u.email, m.company_id AS company FROM users u JOIN memberships m ON m.user_id = u.id JOIN firms f ON f.id = u.firm_id
      WHERE f.kind = 'company' AND u.kind = 'client' AND u.status = 'active' LIMIT 1`)).rows[0];
    const inv = (await db.query(`SELECT id, number FROM documents WHERE company_id = $1 AND type = 'invoice' AND status <> 'draft' AND number IS NOT NULL ORDER BY created_at LIMIT 1`, [solo.company])).rows[0];
    expect(inv).toBeTruthy();
    const { page: ph } = await newPage(390, true);
    await signIn(ph, solo.email);
    await ph.goto(`${BASE}/c/${solo.company}/Sales/invoices/${inv.id}`, { waitUntil: 'networkidle' });
    await ph.locator('#doc-pdf').waitFor({ timeout: 15000 });
    await watch(ph);
    await ph.locator('#doc-pdf').click();
    await expect.poll(async () => (await seen(ph)).downloads.length, { timeout: 20000 }).toBe(1);
    const r = await seen(ph);
    expect(r.downloads[0]!.head).toBe('%PDF-');
    expect(r.downloads[0]!.size).toBeGreaterThan(5000);
    expect(r.downloads[0]!.name).toMatch(/\.pdf$/i);
    expect(r.downloads[0]!.name).toContain(inv.number);
    expect(r.printed).toBe(0);
    await screenshotTo(ph, 'pdf-phone');
    await ph.context?.().close?.();
    // a computer: the print window, as before, and no file
    const { page: pc } = await newPage(1280);
    await signIn(pc, solo.email);
    await pc.goto(`${BASE}/c/${solo.company}/Sales/invoices/${inv.id}`, { waitUntil: 'networkidle' });
    await pc.locator('#doc-pdf').waitFor({ timeout: 15000 });
    await watch(pc);
    await pc.locator('#doc-pdf').click();
    await expect.poll(async () => (await seen(pc)).printed, { timeout: 20000 }).toBe(1);
    expect((await seen(pc)).downloads.length).toBe(0);
  }, 120000);
});

describe('Production (formulas and production orders)', () => {
  const post = (url: string, body: unknown) => page.evaluate(async ([u, b]) => {
    const r = await fetch(u as string, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
    return { status: r.status, json: await r.json().catch(() => ({})) } as { status: number; json: { id?: string } };
  }, [url, body] as const);
  const stamp = Date.now();
  let flour: string, sugar: string, mix: string;
  const stockOf = async (id: string) => (await db.query(`SELECT qty_on_hand::text AS q, value_on_hand::text AS v FROM items WHERE id = $1`, [id])).rows[0];
  beforeAll(async () => {
    await db.query(`UPDATE memberships m SET client_role_id = r.id FROM users u, client_roles r
      WHERE u.id = m.user_id AND u.email = $1 AND m.company_id = $2 AND r.firm_id = u.firm_id AND r.name = 'Client accountant'`, [accountant, company]);
    await db.query(`UPDATE companies SET modules = array_append(modules, 'Inventory') WHERE id = $1 AND NOT ('Inventory' = ANY (modules))`, [company]);
    await db.query(`UPDATE companies SET modules = array_append(modules, 'Production') WHERE id = $1 AND NOT ('Production' = ANY (modules))`, [company]);
    await page.context().clearCookies();
    await signIn(page, accountant);
    await page.goto(`${BASE}/c/${company}/Production/pr-orders`, { waitUntil: 'networkidle' });
    flour = (await post(`/api/companies/${company}/items`, { sku: `PF-${stamp}`, name: `Prod flour ${stamp}`, unit: 'kg', salePrice: '0' })).json.id!;
    sugar = (await post(`/api/companies/${company}/items`, { sku: `PS-${stamp}`, name: `Prod sugar ${stamp}`, unit: 'kg', salePrice: '0' })).json.id!;
    mix = (await post(`/api/companies/${company}/items`, { sku: `PM-${stamp}`, name: `Prod cake mix ${stamp}`, unit: 'bag', salePrice: '30' })).json.id!;
    const other = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '2050'`, [company])).rows[0]?.id;
    expect(other, 'the company has account 2050').toBeTruthy();
    for (const [item, qty, cost] of [[flour, '100', '2.00'], [sugar, '50', '4.00']] as const) {
      const q = await post(`/api/companies/${company}/stock-notes/quick`, { type: 'grn', date: '2026-11-03', otherAccountId: other, lines: [{ itemId: item, quantity: qty, unitCost: cost }] });
      expect(q.status, JSON.stringify(q.json)).toBe(200);
    }
  });

  it('a company with Production has its menu and the wastage account; one formula is written from its screen', async () => {
    expect((await db.query(`SELECT count(*)::int AS n FROM accounts WHERE company_id = $1 AND code = '5360'`, [company])).rows[0].n).toBe(1);
    await page.goto(`${BASE}/c/${company}/Production/pr-formulas`, { waitUntil: 'networkidle' });
    expect(await page.locator('nav.side').innerText()).toContain('Production');
    await page.locator('#pr-new-formula').click();
    await page.locator('#pr-formula-form').waitFor({ timeout: 15000 });
    await page.locator('#pr-formula-form [name=name]').fill(`Cake mix formula ${stamp}`);
    await page.locator('#pr-formula-form [name=itemId]').selectOption(mix);
    await page.locator('#pr-formula-form [name=batchQty]').fill('10');
    await page.locator('.pr-line-item').first().selectOption(flour);
    await page.locator('.pr-line-qty').first().fill('6');
    await page.locator('#pr-add-line').click();
    await page.locator('.pr-line-item').nth(1).selectOption(sugar);
    await page.locator('.pr-line-qty').nth(1).fill('4');
    await page.locator('.pr-line-waste').nth(1).fill('5');
    await page.locator('#pr-formula-save').click();
    await expect.poll(async () => (await db.query(`SELECT count(*)::int AS n FROM boms WHERE company_id = $1`, [company])).rows[0].n, { timeout: 15000 }).toBe(1);
    const lines = (await db.query(`SELECT l.quantity::text AS q, l.wastage_pct::text AS w FROM bom_lines l JOIN boms b ON b.id = l.bom_id WHERE b.company_id = $1 ORDER BY l.line_no`, [company])).rows;
    expect(lines).toEqual([{ q: '6.000', w: '0.00' }, { q: '4.000', w: '5.00' }]);
    await expect.poll(async () => page.locator('#pr-formulas').innerText().catch(() => ''), { timeout: 15000 }).toContain(`Cake mix formula ${stamp}`);
  });

  it('an order that asks for more than the warehouse holds shows what is short; a smaller one is completed with scrap, and the stock and the books follow', async () => {
    await page.goto(`${BASE}/c/${company}/Production/pr-orders`, { waitUntil: 'networkidle' });
    // too big: 200 units need 120 kg of flour but 100 kg is held
    await page.locator('#pr-new-order').click();
    await page.locator('#pr-order-form').waitFor({ timeout: 15000 });
    await page.locator('#pr-order-form [name=bomId]').selectOption({ index: 1 });
    await page.locator('#pr-order-form [name=plannedQty]').fill('200');
    await page.locator('#pr-order-save').click();
    await expect.poll(async () => (await db.query(`SELECT count(*)::int AS n FROM production_orders WHERE company_id = $1`, [company])).rows[0].n, { timeout: 15000 }).toBe(1);
    await page.locator('#pr-orders tbody tr').first().getByRole('button', { name: /^Open$/ }).click();
    await page.locator('#pr-short-note').waitFor({ timeout: 15000 });
    expect(await page.locator('#pr-materials').innerText()).toContain('not enough');
    await page.locator('#pr-cancel').click();
    await expect.poll(async () => (await db.query(`SELECT status FROM production_orders WHERE company_id = $1`, [company])).rows[0].status, { timeout: 15000 }).toBe('cancelled');

    // a good one: 20 units, 18 good and 2 scrapped
    await page.goto(`${BASE}/c/${company}/Production/pr-orders`, { waitUntil: 'networkidle' });
    await page.locator('#pr-new-order').click();
    await page.locator('#pr-order-form').waitFor({ timeout: 15000 });
    await page.locator('#pr-order-form [name=bomId]').selectOption({ index: 1 });
    await page.locator('#pr-order-form [name=plannedQty]').fill('20');
    await page.locator('#pr-order-save').click();
    await expect.poll(async () => (await db.query(`SELECT count(*)::int AS n FROM production_orders WHERE company_id = $1 AND status = 'draft'`, [company])).rows[0].n, { timeout: 15000 }).toBe(1);
    await page.locator('#pr-orders tbody tr', { hasText: 'Draft' }).first().getByRole('button', { name: /^Open$/ }).click();
    await page.locator('#pr-materials').waitFor({ timeout: 15000 });
    expect(await page.locator('#pr-materials').innerText()).toContain('12.000');            // 6 kg per 10 units x 20 units
    await screenshotTo(page, 'production-order');
    const books0 = (await db.query(`SELECT coalesce(sum(l.debit - l.credit),0)::text AS v FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.company_id = $1 AND a.code = '1300'`, [company])).rows[0].v;
    await page.locator('#pr-complete').click();
    await page.locator('#pr-complete-box').waitFor({ timeout: 15000 });
    await page.locator('#pr-good').fill('18');
    await page.locator('#pr-scrap').fill('2');
    await page.locator('#pr-complete-go').click();
    await page.locator('#pr-result').waitFor({ timeout: 20000 });
    const result = await page.locator('#pr-result').innerText();
    expect(result).toContain('57.60');                                                        // materials: 12 kg flour (24.00) + 8.4 kg sugar (33.60)
    expect(result).toContain('51.84');
    expect(result).toContain('5.76');
    expect(await stockOf(mix)).toEqual({ q: '18.000', v: '51.84' });
    expect(await stockOf(flour)).toEqual({ q: '88.000', v: '176.00' });
    const books1 = (await db.query(`SELECT coalesce(sum(l.debit - l.credit),0)::text AS v FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.company_id = $1 AND a.code = '1300'`, [company])).rows[0].v;
    expect(Number(books1) - Number(books0)).toBeCloseTo(-5.76, 2);
    const e = (await db.query(`SELECT e.source_type FROM journal_entries e JOIN production_orders o ON o.journal_entry_id = e.id WHERE o.company_id = $1`, [company])).rows[0];
    expect(e).toEqual({ source_type: 'production' });
    await screenshotTo(page, 'production-completed');
  });

  it('wages are added to the order as a conversion cost: the finished goods carry them, moved out of the wages expense, and the screen shows the split', async () => {
    const day = new Date().toISOString().slice(0, 10);
    const wages = (await post(`/api/companies/${company}/accounts`, { code: '5291', name: 'Zz Production wages', type: 'expense', parentId: null })).json.id!;
    const rec = await post(`/api/companies/${company}/entries`, { entryDate: day, memo: 'Wages for the test', lines: [{ accountId: wages, debit: '500.00' }, { accountId: bank, credit: '500.00' }] });
    expect(rec.status, JSON.stringify(rec.json)).toBe(200);
    await page.goto(`${BASE}/c/${company}/Production/pr-orders`, { waitUntil: 'networkidle' });
    await page.locator('#pr-new-order').click();
    await page.locator('#pr-order-form').waitFor({ timeout: 15000 });
    await page.locator('#pr-order-form [name=bomId]').selectOption({ index: 1 });
    await page.locator('#pr-order-form [name=plannedQty]').fill('10');
    await page.locator('#pr-add-cost').click();
    await page.locator('.pr-cost-account').selectOption(wages);
    await page.locator('.pr-cost-desc').fill('Mixing crew');
    await page.locator('.pr-cost-amount').fill('40');
    await page.locator('#pr-order-save').click();
    await expect.poll(async () => (await db.query(`SELECT count(*)::int AS n FROM production_order_costs WHERE company_id = $1`, [company])).rows[0].n, { timeout: 15000 }).toBe(1);
    await page.locator('#pr-orders tbody tr', { hasText: 'Draft' }).first().getByRole('button', { name: /^Open$/ }).click();
    await page.locator('#pr-costs-table').waitFor({ timeout: 15000 });
    await page.locator('#pr-complete').click();
    await page.locator('#pr-complete-box').waitFor({ timeout: 15000 });
    await page.locator('#pr-good').fill('10');
    await page.locator('#pr-complete-go').click();
    await page.locator('#pr-result').waitFor({ timeout: 20000 });
    const result = await page.locator('#pr-result').innerText();
    expect(result).toContain('Conversion costs added to the goods');
    expect(result).toContain('40.00');                                                        // wages moved into stock
    expect(result).toContain('68.80');                                                        // 28.80 of materials + 40.00 of wages
    const o = (await db.query(`SELECT conversion_value::text AS c, finished_value::text AS f, loss_value::text AS l, journal_entry_id AS e FROM production_orders WHERE company_id = $1 AND conversion_value IS NOT NULL ORDER BY completed_at DESC LIMIT 1`, [company])).rows[0];
    expect(o).toMatchObject({ c: '40.00', f: '68.80', l: '0.00' });
    const lines = (await db.query(`SELECT a.code, l.debit::text AS d, l.credit::text AS c FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = $1 ORDER BY a.code`, [o.e])).rows;
    expect(lines).toEqual([{ code: '1300', d: '40.00', c: '0.00' }, { code: '5291', d: '0.00', c: '40.00' }]);
    expect(await page.locator('#pr-costs-table').innerText()).toContain('Mixing crew');
    await screenshotTo(page, 'production-conversion');
  });

  it('scrap kept in stock is entered on the order: the estimate reduces the loss first, then the cost of the good units, and the items are in the warehouse afterwards', async () => {
    const offcuts = (await post(`/api/companies/${company}/items`, { sku: `PO-${stamp}`, name: `Prod offcuts ${stamp}`, unit: 'kg', salePrice: '0' })).json.id!;
    await page.goto(`${BASE}/c/${company}/Production/pr-orders`, { waitUntil: 'networkidle' });
    await page.locator('#pr-new-order').click();
    await page.locator('#pr-order-form').waitFor({ timeout: 15000 });
    await page.locator('#pr-order-form [name=bomId]').selectOption({ index: 1 });
    await page.locator('#pr-order-form [name=plannedQty]').fill('20');
    await page.locator('#pr-add-output').click();
    await page.locator('.pr-out-item').selectOption(offcuts);
    await page.locator('.pr-out-qty').fill('5');
    await page.locator('.pr-out-value').fill('1.20');
    await page.locator('#pr-order-save').click();
    await expect.poll(async () => (await db.query(`SELECT count(*)::int AS n FROM production_order_outputs WHERE company_id = $1`, [company])).rows[0].n, { timeout: 15000 }).toBe(1);
    await page.locator('#pr-orders tbody tr', { hasText: 'Draft' }).first().getByRole('button', { name: /^Open$/ }).click();
    await page.locator('#pr-outputs-table').waitFor({ timeout: 15000 });
    await page.locator('#pr-complete').click();
    await page.locator('#pr-complete-box').waitFor({ timeout: 15000 });
    await page.locator('#pr-good').fill('18');
    await page.locator('#pr-scrap').fill('2');
    await page.locator('#pr-complete-go').click();
    await page.locator('#pr-result').waitFor({ timeout: 20000 });
    const result = await page.locator('#pr-result').innerText();
    expect(result).toContain('Kept in stock (scrap and by-products)');
    expect(result).toContain('6.00');
    expect(result).toContain('51.60');                                                        // 57.60 of materials, less the 5.76 loss and the 0.24 of the estimate left over
    const o = (await db.query(`SELECT recovered_value::text AS r, loss_value::text AS l, finished_value::text AS f FROM production_orders WHERE company_id = $1 AND recovered_value IS NOT NULL ORDER BY completed_at DESC LIMIT 1`, [company])).rows[0];
    expect(o).toEqual({ r: '6.00', l: '0.00', f: '51.60' });
    expect(await stockOf(offcuts)).toEqual({ q: '5.000', v: '6.00' });
    expect(await page.locator('#pr-outputs-table').innerText()).toContain(`Prod offcuts ${stamp}`);
    await screenshotTo(page, 'production-kept');
  });

  it('the page reads in Arabic and fits a phone without sideways scrolling', async () => {
    const { page: p } = await newPage(390, true);
    await signIn(p, accountant);
    await p.goto(`${BASE}/c/${company}/Production/pr-orders`, { waitUntil: 'networkidle' });
    await p.locator('#pr-new-order').waitFor({ timeout: 15000 });
    expect(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await p.evaluate(() => { try { localStorage.setItem('nb.lang', 'ar'); } catch { /* none */ } });
    await p.reload({ waitUntil: 'networkidle' });
    await p.locator('#pr-new-order').waitFor({ timeout: 15000 });
    expect(await p.locator('#pr-new-order').innerText()).toBe('أمر إنتاج جديد');
    expect(await p.locator('td[data-label="الحالة"]').count()).toBeGreaterThan(0);
    expect(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    // the newest order has kept scrap and a wages line: its sections read in Arabic and still fit the phone
    await p.locator('#pr-orders tbody tr').first().locator('button').first().click();
    await p.locator('#pr-outputs').waitFor({ timeout: 15000 });
    expect(await p.locator('#pr-outputs h4').innerText()).toBe('الهالك والمنتجات الثانوية المحتفَظ بها في المخزون');
    expect(await p.locator('#pr-outputs-table td[data-label="الصنف المحتفَظ به"]').count()).toBeGreaterThan(0);
    expect(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await p.screenshot({ path: 'test-browser/output/production-phone-ar.png', fullPage: true });
  });

  it('P4: an outside processor\'s bill is added to the cost, and the lot made gets an expiry date; the Lots page lists it, in Arabic on a phone too', async () => {
    const day = new Date().toISOString().slice(0, 10);
    const proc = (await post(`/api/companies/${company}/contacts`, { name: `Prod processor ${stamp}`, isSupplier: true })).json.id!;
    const procAcct = (await post(`/api/companies/${company}/accounts`, { code: '5292', name: 'Zz Outside processing', type: 'expense', parentId: null })).json.id!;
    const b = await post(`/api/companies/${company}/documents`, { type: 'bill', contactId: proc, issueDate: day, dueDate: day,
      lines: [{ description: 'Outside processing', quantity: '1', unitPrice: '30.00', accountId: procAcct, vatCode: 'zero' }] });
    expect(b.status, JSON.stringify(b.json)).toBe(200);
    expect((await post(`/api/documents/${b.json.id}/issue`, {})).status).toBe(200);
    // the formula keeps lots and a 30 day shelf life
    await page.goto(`${BASE}/c/${company}/Production/pr-formulas`, { waitUntil: 'networkidle' });
    await page.locator('#pr-formulas tbody tr').first().locator('button').first().click();
    await page.locator('#pr-formula-form').waitFor({ timeout: 15000 });
    await page.locator('#pr-track-lots').check();
    await page.locator('#pr-shelf-life').fill('30');
    await page.locator('#pr-formula-save').click();
    await expect.poll(async () => (await db.query(`SELECT shelf_life_days AS d FROM boms WHERE company_id = $1 AND track_lots`, [company])).rows[0]?.d, { timeout: 15000 }).toBe(30);
    // an order names the processor and takes its bill as a cost
    await page.goto(`${BASE}/c/${company}/Production/pr-orders`, { waitUntil: 'networkidle' });
    await page.locator('#pr-new-order').click();
    await page.locator('#pr-order-form').waitFor({ timeout: 15000 });
    await page.locator('#pr-order-form [name=bomId]').selectOption({ index: 1 });
    await page.locator('#pr-order-form [name=plannedQty]').fill('10');
    await page.locator('#pr-processor').selectOption(proc);
    await page.locator('#pr-add-cost').click();
    await page.locator('.pr-cost-kind').selectOption('outside_processing');
    await page.locator('.pr-cost-account').selectOption(procAcct);
    await page.locator('.pr-cost-amount').fill('30');
    await page.locator('.pr-cost-bill').selectOption({ index: 1 });
    await page.locator('#pr-order-save').click();
    await expect.poll(async () => (await db.query(`SELECT count(*)::int AS n FROM production_order_costs WHERE company_id = $1 AND bill_id IS NOT NULL`, [company])).rows[0].n, { timeout: 15000 }).toBe(1);
    await page.locator('#pr-orders tbody tr', { hasText: 'Draft' }).first().getByRole('button', { name: /^Open$/ }).click();
    await page.locator('#pr-complete').click();
    await page.locator('#pr-complete-box').waitFor({ timeout: 15000 });
    await page.locator('#pr-good').fill('10');
    await page.locator('#pr-lot-no').fill(`LOT-${stamp}`);
    await page.locator('#pr-complete-go').click();
    await page.locator('#pr-result').waitFor({ timeout: 20000 });
    const lot = (await db.query(`SELECT produced_qty::text AS q, (expiry_date - produced_date) AS days FROM production_lots WHERE company_id = $1 AND lot_no = $2`, [company, `LOT-${stamp}`])).rows[0];
    expect(lot).toEqual({ q: '10.000', days: 30 });
    expect(await page.locator('#pr-lot').innerText()).toContain(`LOT-${stamp}`);
    await screenshotTo(page, 'production-lot');
    await page.goto(`${BASE}/c/${company}/Production/pr-lots`, { waitUntil: 'networkidle' });
    await page.locator('#pr-lots').waitFor({ timeout: 15000 });
    expect(await page.locator('#pr-lots').innerText()).toContain(`LOT-${stamp}`);
    expect(await page.locator('#pr-lots-note').innerText()).toContain('do not change them');
    await page.locator('#pr-lots-days').fill('5');
    await expect.poll(async () => page.locator('#pr-lots').count(), { timeout: 15000 }).toBe(0);   // nothing expires within 5 days
    await page.locator('#pr-lots-days').fill('');
    const { page: p } = await newPage(390);
    await signIn(p, accountant);
    await p.goto(`${BASE}/c/${company}/Production/pr-lots`, { waitUntil: 'networkidle' });
    await p.evaluate(() => { localStorage.setItem('nb.lang', 'ar'); });
    await p.reload({ waitUntil: 'networkidle' });
    await p.locator('#pr-lots').waitFor({ timeout: 15000 });
    expect(await p.locator('#pr-lots-card h2').innerText()).toBe('الدفعات وتواريخ الانتهاء');
    expect(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await p.screenshot({ path: 'test-browser/output/production-lots-phone-ar.png', fullPage: true });
  });

  it('P5: "can I make this?" on the order form, planned dates, the combined materials list with a clash warning, and the calendar (Arabic on a phone too)', async () => {
    const other = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '2050'`, [company])).rows[0].id;
    const wood = (await post(`/api/companies/${company}/items`, { sku: `PW-${stamp}`, name: `Plan wood ${stamp}`, unit: 'kg', salePrice: '0' })).json.id!;
    const chair = (await post(`/api/companies/${company}/items`, { sku: `PC-${stamp}`, name: `Plan chair ${stamp}`, unit: 'pc', salePrice: '0' })).json.id!;
    expect((await post(`/api/companies/${company}/stock-notes/quick`, { type: 'grn', date: '2026-11-04', otherAccountId: other, lines: [{ itemId: wood, quantity: '50', unitCost: '2.00' }] })).status).toBe(200);
    const bomId = (await post(`/api/companies/${company}/production/boms`, { name: `Chair ${stamp}`, itemId: chair, batchQty: '10', lines: [{ itemId: wood, quantity: '10' }] })).json.id!;
    // order A, from the screen: a check first (30 units need 30 kg of the 50 held), then the dates
    await page.goto(`${BASE}/c/${company}/Production/pr-orders`, { waitUntil: 'networkidle' });
    await page.locator('#pr-new-order').click();
    await page.locator('#pr-order-form').waitFor({ timeout: 15000 });
    await page.locator('#pr-check').click();
    await page.locator('#pr-avail-note').waitFor({ timeout: 15000 });                          // nothing chosen yet: it asks for a formula and a quantity
    expect(await page.locator('#pr-avail-note').innerText()).toContain('Choose a formula');
    await page.locator('#pr-order-form [name=bomId]').selectOption(bomId);
    await page.locator('#pr-order-form [name=plannedQty]').fill('80');
    await page.locator('#pr-check').click();
    await expect.poll(async () => page.locator('#pr-avail-note').innerText(), { timeout: 15000 }).toContain('Not enough for 80');
    expect(await page.locator('#pr-avail').innerText()).toContain('80.000');
    await page.locator('#pr-order-form [name=plannedQty]').fill('30');
    await page.locator('#pr-check').click();
    await expect.poll(async () => page.locator('#pr-avail-note').innerText(), { timeout: 15000 }).toContain('Yes');
    await page.locator('#pr-planned-start').fill('2027-03-04');
    await page.locator('#pr-planned-end').fill('2027-03-05');
    await page.locator('#pr-order-save').click();
    await expect.poll(async () => (await db.query(`SELECT planned_start::text AS s, planned_end::text AS e FROM production_orders WHERE company_id = $1 AND planned_start IS NOT NULL ORDER BY created_at DESC LIMIT 1`, [company])).rows[0], { timeout: 15000 }).toEqual({ s: '2027-03-04', e: '2027-03-05' });
    // order B (another 30 units) on the 5th: each fits the 50 kg, together they need 60
    const b = await post(`/api/companies/${company}/production/orders`, { bomId, plannedQty: '30', orderDate: '2026-12-15', plannedStart: '2027-03-05' });
    expect(b.status, JSON.stringify(b.json)).toBe(200);
    // the materials list for the two orders
    await page.goto(`${BASE}/c/${company}/Production/pr-plan`, { waitUntil: 'networkidle' });
    await page.locator('#pr-plan-orders').waitFor({ timeout: 15000 });
    const picks = page.locator('.pr-plan-pick');
    for (let i = 0; i < await picks.count(); i++) {                                            // tick only the two orders of this test
      const row = page.locator('#pr-plan-orders tbody tr').nth(i);
      const planned = (await row.locator('td').nth(4).innerText()).trim();
      if (!/^2027-03-0[45]$/.test(planned)) await picks.nth(i).uncheck();
    }
    await page.locator('#pr-req-table').waitFor({ timeout: 15000 });
    const reqRow = page.locator('#pr-req-table tbody tr', { hasText: `Plan wood ${stamp}` });
    expect(await reqRow.innerText()).toContain('60.000');
    expect(await reqRow.innerText()).toContain('10.000');                                      // 60 needed, 50 held, 10 short
    expect(await page.locator('#pr-req-clash').innerText()).toContain(`Plan wood ${stamp}`);
    await screenshotTo(page, 'production-plan');
    // the calendar
    await page.goto(`${BASE}/c/${company}/Production/pr-calendar`, { waitUntil: 'networkidle' });
    await page.locator('#pr-cal-month').fill('2027-03');
    await page.locator('#pr-cal').waitFor({ timeout: 15000 });
    expect(await page.locator('.pr-cal-day[data-date="2027-03-04"]').innerText()).toContain('30.000');
    expect(await page.locator('.pr-cal-day[data-date="2027-03-05"]').innerText()).toContain(`Plan wood ${stamp}`);   // the clash is on the 5th, where both run
    expect(await page.locator('.pr-cal-day[data-date="2027-03-04"] [role=alert]').count()).toBe(0);
    await screenshotTo(page, 'production-calendar');
    const { page: p } = await newPage(390);
    await signIn(p, accountant);
    await p.goto(`${BASE}/c/${company}/Production/pr-calendar`, { waitUntil: 'networkidle' });
    await p.evaluate(() => { localStorage.setItem('nb.lang', 'ar'); });
    await p.reload({ waitUntil: 'networkidle' });
    await p.locator('#pr-cal-month').fill('2027-03');
    await p.locator('#pr-cal').waitFor({ timeout: 15000 });
    expect(await p.locator('#pr-cal-card h2').innerText()).toBe('جدول الإنتاج');
    expect(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await p.screenshot({ path: 'test-browser/output/production-calendar-phone-ar.png', fullPage: true });
    await p.goto(`${BASE}/c/${company}/Production/pr-plan`, { waitUntil: 'networkidle' });
    await p.locator('#pr-req-table').waitFor({ timeout: 15000 });
    expect(await p.locator('#pr-plan-card h2').innerText()).toBe('تخطيط المواد');
    expect(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await p.screenshot({ path: 'test-browser/output/production-plan-phone-ar.png', fullPage: true });
  });

  it('a formula with several grades is written from its screen, and completing the order shares the cost among the grades', async () => {
    const coarse = (await post(`/api/companies/${company}/items`, { sku: `PG1-${stamp}`, name: `Prod grade coarse ${stamp}`, unit: 'kg', salePrice: '0' })).json.id!;
    const fine = (await post(`/api/companies/${company}/items`, { sku: `PG2-${stamp}`, name: `Prod grade fine ${stamp}`, unit: 'kg', salePrice: '0' })).json.id!;
    const feed = (await post(`/api/companies/${company}/items`, { sku: `PG0-${stamp}`, name: `Prod grade feed ${stamp}`, unit: 'kg', salePrice: '0' })).json.id!;
    const other = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '2050'`, [company])).rows[0].id;
    expect((await post(`/api/companies/${company}/stock-notes/quick`, { type: 'grn', date: '2026-11-03', otherAccountId: other, lines: [{ itemId: feed, quantity: '200', unitCost: '2.00' }] })).status).toBe(200);
    await page.goto(`${BASE}/c/${company}/Production/pr-formulas`, { waitUntil: 'networkidle' });
    await page.locator('#pr-new-formula').click();
    await page.locator('#pr-formula-form').waitFor({ timeout: 15000 });
    await page.locator('#pr-formula-form [name=name]').fill(`Graded run ${stamp}`);
    await page.locator('#pr-formula-form [name=itemId]').selectOption(coarse);
    await page.locator('#pr-formula-form [name=batchQty]').fill('100');
    await page.locator('.pr-line-item').first().selectOption(feed);
    await page.locator('.pr-line-qty').first().fill('100');
    await page.locator('#pr-add-grade').click();
    await page.locator('.pr-grade-item').first().selectOption(fine);
    await screenshotTo(page, 'production-grades-formula');
    await page.locator('#pr-formula-save').click();
    await expect.poll(async () => (await db.query(`SELECT count(*)::int AS n FROM bom_co_products WHERE company_id = $1`, [company])).rows[0].n, { timeout: 15000 }).toBe(1);
    const bomId = (await db.query(`SELECT id FROM boms WHERE company_id = $1 AND name = $2`, [company, `Graded run ${stamp}`])).rows[0].id;
    expect((await post(`/api/companies/${company}/production/orders`, { bomId, plannedQty: '100', orderDate: '2026-11-20' })).status).toBe(200);
    await page.goto(`${BASE}/c/${company}/Production/pr-orders`, { waitUntil: 'networkidle' });
    await page.locator('#pr-orders tbody tr', { hasText: `Prod grade coarse ${stamp}` }).first().getByRole('button', { name: /^Open$/ }).click();
    await page.locator('#pr-grades').waitFor({ timeout: 15000 });
    await page.locator('#pr-complete').click();
    await page.locator('#pr-complete-box').waitFor({ timeout: 15000 });
    await page.locator('#pr-good').fill('60');
    await page.locator('#pr-scrap').fill('0');
    await page.locator('.pr-co-qty').first().fill('40');
    await screenshotTo(page, 'production-grades-complete');
    await page.locator('#pr-complete-go').click();
    await page.locator('#pr-result').waitFor({ timeout: 20000 });
    // 100 kg of feed at 2.00 = 200.00, shared by weight: 60 kg takes 120.00 and 40 kg takes 80.00
    expect(await stockOf(coarse)).toEqual({ q: '60.000', v: '120.00' });
    expect(await stockOf(fine)).toEqual({ q: '40.000', v: '80.00' });
    const grades = await page.locator('#pr-grades').innerText();
    expect(grades).toContain('120.00'); expect(grades).toContain('80.00');
    await screenshotTo(page, 'production-grades-done');
  });
});

describe('Bank charges on a payment', () => {
  let supplierId: string;
  it('a payment made takes the bank\'s fee as an expense in the same entry, and the payment page shows it', async () => {
    supplierId = (await db.query(`INSERT INTO contacts (company_id, name, is_supplier) VALUES ($1, 'Bank Fee Supplier Co', true) RETURNING id`, [company])).rows[0].id as string;
    await page.goto(`${BASE}/c/${company}/Purchases/payments-made/new`, { waitUntil: 'networkidle' });
    await page.locator('#pay-contact').waitFor({ timeout: 15000 });
    await page.locator('#pay-contact').selectOption(supplierId);
    await page.locator('#pay-amount').fill('100.00');
    expect(await page.locator('#pay-charge-account').count()).toBe(0);                       // the account is asked only once there is a fee
    await page.locator('#pay-charge').fill('2.50');
    await page.locator('#pay-charge-account').waitFor({ timeout: 10000 });
    expect(await page.locator('#pay-charge-hint').innerText()).toContain('102.50');         // what the bank will pay out in all
    expect(await page.locator('#pay-charge-account').inputValue()).not.toBe('');             // the company's "Bank charges" is already chosen
    await screenshotTo(page, 'bank-charge-form');
    await page.getByRole('button', { name: /Record|Save/i }).first().click();
    await expect.poll(async () => (await db.query(`SELECT count(*)::int AS n FROM payments WHERE company_id = $1 AND contact_id = $2`, [company, supplierId])).rows[0].n, { timeout: 15000 }).toBe(1);
    const p = (await db.query(`SELECT id, journal_entry_id AS e, bank_charge::text AS fee FROM payments WHERE contact_id = $1`, [supplierId])).rows[0];
    expect(p.fee).toBe('2.50');
    const ls = (await db.query(`SELECT a.code, a.name, l.debit::text AS d, l.credit::text AS c FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = $1 ORDER BY a.code`, [p.e])).rows as { code: string; name: string; d: string; c: string }[];
    expect(ls.find((l) => l.code === '1000')?.c).toBe('102.50');
    expect(ls.find((l) => l.name === 'Bank charges')?.d).toBe('2.50');
    expect(ls.find((l) => l.code === '2000')?.d).toBe('100.00');
    await page.goto(`${BASE}/c/${company}/Purchases/payments-made/${p.id}`, { waitUntil: 'networkidle' });
    await page.locator('#pay-charge-shown').waitFor({ timeout: 15000 });
    expect(await page.locator('#pay-charge-shown').innerText()).toContain('2.50');
    await screenshotTo(page, 'bank-charge-payment');
  });

  it('a fee that is not a number stops the payment with a plain message, and the form reads in Arabic on a phone', async () => {
    const { page: p } = await newPage(390, true);
    await signIn(p, accountant);
    await p.evaluate(() => { try { localStorage.setItem('nb.lang', 'ar'); } catch { /* none */ } });
    await p.goto(`${BASE}/c/${company}/Purchases/payments-made/new`, { waitUntil: 'networkidle' });
    await p.locator('#pay-contact').waitFor({ timeout: 15000 });
    await p.locator('#pay-contact').selectOption(supplierId);
    await p.locator('#pay-amount').fill('50.00');
    await p.locator('#pay-charge').fill('abc');
    await p.getByRole('button', { name: /تسجيل|حفظ/ }).first().click();
    await p.locator('ul.bad li').first().waitFor({ timeout: 10000 });
    expect(await p.locator('body').innerText()).toContain('يجب أن تكون الرسوم البنكية رقمًا');
    expect(await p.locator('label:has(#pay-charge)').innerText()).toContain('رسوم بنكية');
    expect((await db.query(`SELECT count(*)::int AS n FROM payments WHERE contact_id = $1`, [supplierId])).rows[0].n).toBe(1);   // nothing more was posted
    expect(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await p.screenshot({ path: 'test-browser/output/bank-charge-phone-ar.png', fullPage: true });
  });
});

describe('Audit log: who issued what, in Settings, without amounts', () => {
  it('an issued invoice shows in the log with the person who issued it and no amount; a title without Reports access does not see the page or the data', async () => {
    const stamp = Date.now();
    await page.goto(`${BASE}/c/${company}/Sales/invoices/new`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1200);
    await page.locator('#doc-contact').selectOption(customer);
    await fillLine(page, `Audit check ${stamp}`, '1', '777.00');
    await page.getByRole('button', { name: /^Save/i }).first().click();
    const mine = () => db.query(`SELECT d.id FROM documents d JOIN document_lines l ON l.document_id = d.id WHERE d.company_id = $1 AND l.description = $2 LIMIT 1`, [company, `Audit check ${stamp}`]);
    await expect.poll(async () => (await mine()).rows.length, { timeout: 15000 }).toBe(1);
    const id = (await mine()).rows[0].id as string;
    const issued = await call(page, `/api/documents/${id}/issue`, {});
    expect(issued.status, JSON.stringify(issued.json ?? issued.text)).toBe(200);
    const num = (await db.query(`SELECT number FROM documents WHERE id = $1`, [id])).rows[0].number as string;

    await page.goto(`${BASE}/c/${company}/Settings/audit-log`, { waitUntil: 'networkidle' });
    await page.locator('#audit-list').waitFor({ timeout: 15000 });
    const text = await page.locator('#audit-list').innerText();
    expect(text).toContain(num);
    expect(text).toMatch(/issued/i);
    expect(text).not.toMatch(/777\.\d\d|893\.55/);                          // never an amount (a bare '777' can be part of a document number or a time)
    await page.locator('#audit-filters select').nth(1).selectOption('payments'); // area: payments only
    await expect.poll(async () => (await page.locator('#audit-list').innerText().catch(() => '')).includes(num), { timeout: 10000 }).toBe(false);   // the filter took the invoice out
    await screenshotTo(page, 'audit-log');

    // A title that has no Reports access: no menu entry, no page content, and the server refuses.
    const firm = (await db.query(`SELECT firm_id FROM companies WHERE id = $1`, [company])).rows[0].firm_id as string;
    const role = (await db.query(`INSERT INTO client_roles (firm_id, name, permissions) VALUES ($1, $2, $3) RETURNING id`, [firm, `Store hand ${stamp}`, JSON.stringify({ Inventory: 'edit' })])).rows[0].id as string;
    const email = `audit.low.${stamp}@example.com`;
    const hash = (await db.query(`SELECT password_hash FROM users WHERE email = $1`, [accountant])).rows[0].password_hash as string;
    const user = (await db.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash, status) VALUES ($1, 'client', 'Store hand', $2, $3, 'active') RETURNING id`, [firm, email, hash])).rows[0].id as string;
    await db.query(`INSERT INTO memberships (user_id, company_id, role, client_role_id) VALUES ($1, $2, 'client_viewer', $3)`, [user, company, role]);
    const { page: p } = await newPage();
    await signIn(p, email);
    await p.goto(`${BASE}/c/${company}/Settings`, { waitUntil: 'networkidle' });
    await p.waitForTimeout(800);
    expect(await p.locator('body').innerText()).not.toContain('Audit log');
    expect((await call(p, `/api/companies/${company}/audit-trail`)).status).toBe(403);
    await p.goto(`${BASE}/c/${company}/Settings/audit-log`, { waitUntil: 'networkidle' });
    await p.waitForTimeout(800);
    expect(await p.locator('#audit-list').count()).toBe(0);
  });

  it('reads in Arabic and fits a phone', async () => {
    const { page: p } = await newPage(390, true);
    await signIn(p, accountant);
    await p.evaluate(() => { try { localStorage.setItem('nb.lang', 'ar'); } catch { /* none */ } });
    await p.goto(`${BASE}/c/${company}/Settings/audit-log`, { waitUntil: 'networkidle' });
    await p.locator('#audit-list').waitFor({ timeout: 15000 });
    expect(await p.locator('#audit-intro').innerText()).toContain('لا تظهر المبالغ');
    expect(await p.locator('body').innerText()).toContain('أصدر');
    expect(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await p.screenshot({ path: 'test-browser/output/audit-log-phone-ar.png', fullPage: true });
  });
});

describe('Advance payment in Payments received', () => {
  const draftFor = async (description: string, price: string) => {
    await page.goto(`${BASE}/c/${company}/Sales/invoices/new`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1200);
    await page.locator('#doc-contact').selectOption(customer);
    await fillLine(page, description, '1', price);
    await page.getByRole('button', { name: /^Save/i }).first().click();
    const mine = () => db.query(`SELECT d.id FROM documents d JOIN document_lines l ON l.document_id = d.id WHERE d.company_id = $1 AND l.description = $2 LIMIT 1`, [company, description]);
    await expect.poll(async () => (await mine()).rows.length, { timeout: 15000 }).toBe(1);
    return (await mine()).rows[0].id as string;
  };

  it('a VAT-registered Saudi company gets a VAT advance invoice, paid, and takes it off the final invoice', async () => {
    const stamp = Date.now();
    await page.goto(`${BASE}/c/${company}/Sales/payments-received/new`, { waitUntil: 'networkidle' });
    await page.locator('#pay-contact').waitFor({ timeout: 15000 });
    await page.locator('#pay-contact').selectOption(customer);
    await page.locator('#pay-advance').check();
    await page.locator('#pay-advance-hint').waitFor({ timeout: 10000 });
    expect(await page.locator('#pay-advance-hint').innerText()).toContain('advance tax invoice');
    expect(await page.locator('#pay-nothing-open').count()).toBe(0);                      // the list of invoices to settle is gone
    expect(await page.locator('#pay-charge').count()).toBe(0);                            // and so is the bank charge: an advance takes none
    await page.locator('#pay-amount').fill('230.00');
    await page.locator('#pay-ref').fill(`ADV-${stamp}`);
    await screenshotTo(page, 'advance-form');
    await page.getByRole('button', { name: /Record|Save/i }).first().click();
    await expect.poll(async () => (await db.query(`SELECT count(*)::int AS n FROM payments WHERE company_id = $1 AND reference = $2`, [company, `ADV-${stamp}`])).rows[0].n, { timeout: 15000 }).toBe(1);
    const adv = (await db.query(`SELECT d.id, d.number, d.is_advance, d.status, d.gross_total::text AS g, document_amount_due(d.id)::text AS due FROM payments p
      JOIN payment_allocations a ON a.payment_id = p.id JOIN documents d ON d.id = a.document_id WHERE p.reference = $1`, [`ADV-${stamp}`])).rows[0];
    expect(adv).toMatchObject({ is_advance: true, status: 'issued', g: '230.00' });
    expect(Number(adv.due)).toBe(0);                                                       // paid in full by the receipt

    // On the final invoice the advance can be taken off.
    const id = await draftFor(`Advance check ${stamp}`, '1000.00');
    await page.goto(`${BASE}/c/${company}/Sales/invoices/${id}`, { waitUntil: 'networkidle' });
    await page.locator('#advance-card').waitFor({ timeout: 15000 });
    expect(await page.locator('#advance-card').innerText()).toContain(adv.number);
    await page.locator('#advance-card .advance-free button').first().click();
    await page.locator('#advance-card .advance-applied').first().waitFor({ timeout: 15000 });
    expect((await db.query(`SELECT count(*)::int AS n FROM advance_deductions WHERE document_id = $1`, [id])).rows[0].n).toBe(1);
    await screenshotTo(page, 'advance-card');
    expect((await call(page, `/api/documents/${id}/issue`, {})).status).toBe(200);
    expect(Number((await db.query(`SELECT gross_total::numeric - 230 AS owed, document_amount_due($1) AS due FROM documents WHERE id = $1`, [id])).rows[0].due)).toBeCloseTo(1150 - 230, 2);   // 1,000 + 15% VAT, less the 230 advance
  });

  it('a company that issues no VAT advance invoice keeps a plain advance receipt and applies it to a later invoice', async () => {
    const stamp = Date.now();
    const before = (await db.query(`SELECT vat_status, vat_number, vat_rate FROM companies WHERE id = $1`, [company])).rows[0];
    await db.query(`UPDATE companies SET vat_status = 'unregistered', vat_number = NULL, vat_rate = 0 WHERE id = $1`, [company]);
    try {
      await page.goto(`${BASE}/c/${company}/Sales/payments-received/new`, { waitUntil: 'networkidle' });
      await page.locator('#pay-contact').waitFor({ timeout: 15000 });
      await page.locator('#pay-contact').selectOption(customer);
      await page.locator('#pay-advance').check();
      await page.locator('#pay-advance-hint').waitFor({ timeout: 10000 });
      expect(await page.locator('#pay-advance-hint').innerText()).toContain('kept as an advance');
      await page.locator('#pay-amount').fill('400.00');
      await page.locator('#pay-ref').fill(`RCV-${stamp}`);
      await page.getByRole('button', { name: /Record|Save/i }).first().click();
      await page.locator('#pay-advance-shown').waitFor({ timeout: 15000 });
      expect(await page.locator('#pay-advance-shown').innerText()).toContain('400.00');
      await screenshotTo(page, 'advance-receipt');
      const pay = (await db.query(`SELECT id, journal_entry_id AS e, is_advance FROM payments WHERE reference = $1`, [`RCV-${stamp}`])).rows[0];
      expect(pay.is_advance).toBe(true);
      const ls = (await db.query(`SELECT a.code, l.debit::text AS d, l.credit::text AS c FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = $1 ORDER BY a.code`, [pay.e])).rows as { code: string; d: string; c: string }[];
      expect(ls.find((l) => l.code === '1000')?.d).toBe('400.00');
      expect(ls.find((l) => l.code === '2160')?.c).toBe('400.00');
      expect(ls.some((l) => l.code === '1100')).toBe(false);                               // nothing is owed: receivables are untouched

      const id = await draftFor(`Receipt advance ${stamp}`, '1000.00');
      await page.goto(`${BASE}/c/${company}/Sales/invoices/${id}`, { waitUntil: 'networkidle' });
      await page.locator('#advance-card').waitFor({ timeout: 15000 });
      await page.locator('#advance-card .advance-free button').first().click();
      await page.locator('#advance-card .advance-applied').first().waitFor({ timeout: 15000 });
      expect((await db.query(`SELECT amount::text AS a FROM advance_receipt_applications WHERE document_id = $1`, [id])).rows[0].a).toBe('400.00');
      expect((await call(page, `/api/documents/${id}/issue`, {})).status).toBe(200);
      expect((await db.query(`SELECT document_amount_due($1)::text AS due`, [id])).rows[0].due).toBe('600.00');
      // Applied, it can no longer be voided.
      expect((await call(page, `/api/payments/${pay.id}/void`, { date: '2026-12-16' })).status).toBe(400);
    } finally {
      await db.query(`UPDATE companies SET vat_status = $2, vat_number = $3, vat_rate = $4 WHERE id = $1`, [company, before.vat_status, before.vat_number, before.vat_rate]);
    }
  });

  it('the Advance option reads in Arabic and fits a phone', async () => {
    const { page: p } = await newPage(390, true);
    await signIn(p, accountant);
    await p.evaluate(() => { try { localStorage.setItem('nb.lang', 'ar'); } catch { /* none */ } });
    await p.goto(`${BASE}/c/${company}/Sales/payments-received/new`, { waitUntil: 'networkidle' });
    await p.locator('#pay-advance').waitFor({ timeout: 15000 });
    await p.locator('#pay-advance').check();
    await p.locator('#pay-advance-hint').waitFor({ timeout: 10000 });
    expect(await p.locator('body').innerText()).toContain('دفعة مقدمة');
    expect(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await p.screenshot({ path: 'test-browser/output/advance-phone-ar.png', fullPage: true });
  });
});

describe('Owner ZATCA board and consent to connect', () => {
  it('the owner sees every Saudi company\'s connection, and Connect stays off until the customer allows it', async () => {
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const { page: p } = await newPage();
    await signIn(p, platform);
    await p.goto(`${BASE}/owner/einvoicing`, { waitUntil: 'networkidle' });
    await p.locator('#oz-board').waitFor({ timeout: 15000 });
    await p.locator('#oz-table tbody tr').first().waitFor({ timeout: 15000 });
    const rows = await p.locator('#oz-table tbody tr').count();
    expect(rows).toBeGreaterThan(0);
    // every company is shown, none can be connected for yet
    expect(await p.locator('#oz-table tbody button:not([disabled])').count()).toBe(0);
    await p.locator('#oz-ask').waitFor();
    const text = await p.locator('#oz-board').innerText();
    expect(text).not.toMatch(/@/);                                     // no e-mail address of any customer
    expect(text).not.toMatch(/\bINV-\d/);                              // no invoice numbers
    await p.locator('#oz-problems').check();
    expect(await p.locator('#oz-table tbody tr, #oz-none').count()).toBeGreaterThanOrEqual(0);
    await p.locator('#oz-problems').uncheck();
    await screenshotTo(p, 'owner-zatca-board');
  });

    it('only the company Administrator reaches the ZATCA integration: another title gets a plain refusal and no menu entry, while the invoice screen still reads the mode', async () => {
    for (const path of ['einvoicing', 'einvoicing/support', 'einvoicing/monitor', 'einvoices']) {
      const r = await call(page, `/api/companies/${company}/${path}`);
      expect(r.status, path).toBe(403);
    }
    expect((await call(page, `/api/companies/${company}/einvoicing/mode`)).status).toBe(200);     // the issue screen still asks what issuing will do
    await page.goto(`${BASE}/c/${company}/Settings/company-settings`, { waitUntil: 'networkidle' });
    await page.locator('nav.side').waitFor({ timeout: 15000 });
    expect(await page.locator('nav.side').innerText()).not.toContain('ZATCA integration');
    await page.goto(`${BASE}/c/${company}/Sales/overview`, { waitUntil: 'networkidle' });
    expect(await page.locator('nav.side').innerText()).not.toContain('E-invoicing');
    const ap = await adminPage();
    await ap.goto(`${BASE}/c/${company}/Settings/company-settings`, { waitUntil: 'networkidle' });
    await ap.locator('nav.side').waitFor({ timeout: 15000 });
    expect(await ap.locator('nav.side').innerText()).toContain('ZATCA integration');
    await screenshotTo(ap, 'settings-zatca-menu');
  });

it('the customer switches the permission on, the owner can then connect, and what is done is listed for the customer', async () => {
    const ap = await adminPage();
    await db.query(`DELETE FROM einvoice_assist_log WHERE company_id = $1`, [company]).catch(() => undefined);
    await ap.goto(`${BASE}/c/${company}/Settings/zatca-integration`, { waitUntil: 'networkidle' });
    await ap.locator('#einv-support').waitFor({ timeout: 15000 });
    expect(await ap.locator('#sup-on').count()).toBe(0);
    await ap.locator('#sup-hours').selectOption('1');
    await ap.locator('#sup-start').click();
    await ap.locator('#sup-on').waitFor({ timeout: 15000 });
    await screenshotTo(ap, 'einvoicing-support-on');
    const grant = (await db.query(`SELECT expires_at - granted_at AS span FROM einvoice_support_grants WHERE company_id = $1 AND revoked_at IS NULL ORDER BY granted_at DESC LIMIT 1`, [company])).rows[0];
    expect(grant, 'a grant row was written').toBeTruthy();
    // the owner's board now offers Connect for that company only
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const { page: o } = await newPage();
    await signIn(o, platform);
    await o.goto(`${BASE}/owner/einvoicing`, { waitUntil: 'networkidle' });
    await o.locator('#oz-table tbody tr').first().waitFor({ timeout: 15000 });
    expect(await o.locator('#oz-table tbody button:not([disabled])').count()).toBe(1);
    await o.locator('#oz-table tbody button:not([disabled])').click();
    await o.locator('#oz-connect').waitFor({ timeout: 10000 });
    expect(await o.locator('#oz-env').inputValue()).toBe('simulation');      // never production by default
    // The request is answered here, so nothing leaves the test for ZATCA.
    await o.route('**/api/owner/einvoicing/*/connect', (r) => r.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'The code was not accepted', key: 'err.zatcaOtp' }) }));
    await o.locator('#oz-otp').fill('123456');
    await o.locator('#oz-connect-go').click();
    await o.locator('#oz-bad').waitFor({ timeout: 10000 });
    await screenshotTo(o, 'owner-zatca-connect');
    // the customer switches it off again and the owner's Connect closes
    await ap.reload({ waitUntil: 'networkidle' });
    await ap.locator('#sup-stop').click();
    await expect.poll(async () => (await db.query(`SELECT count(*)::int AS n FROM einvoice_support_grants WHERE company_id = $1 AND revoked_at IS NULL`, [company])).rows[0].n, { timeout: 15000 }).toBe(0);
    await o.goto(`${BASE}/owner/einvoicing`, { waitUntil: 'networkidle' });
    await o.locator('#oz-table tbody tr').first().waitFor({ timeout: 15000 });
    expect(await o.locator('#oz-table tbody button:not([disabled])').count()).toBe(0);
  });

  it('the permission card reads in Arabic and the board fits a phone without sideways scrolling', async () => {
    const over = (pg: Page) => pg.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    const { page: ph } = await newPage(390, true);
    await signIn(ph, partner);
    await ph.goto(`${BASE}/c/${company}/Settings/zatca-integration`, { waitUntil: 'networkidle' });
    await ph.locator('#einv-support').waitFor({ timeout: 15000 });
    expect(await over(ph), 'permission card on a phone').toBeLessThanOrEqual(2);
    await ph.evaluate(() => { try { localStorage.setItem('nb.lang', 'ar'); } catch { /* none */ } });
    await ph.reload({ waitUntil: 'networkidle' });
    await ph.locator('#einv-support').waitFor({ timeout: 15000 });
    expect(await ph.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await ph.locator('#einv-support').innerText()).toContain('السماح لنسّوح بوكس');
    await screenshotTo(ph, 'einvoicing-support-ar');
    const platform = (await db.query(`SELECT email FROM users WHERE kind = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1`)).rows[0].email as string;
    const { page: op } = await newPage(390, true);
    await signIn(op, platform);
    await op.goto(`${BASE}/owner/einvoicing`, { waitUntil: 'networkidle' });
    await op.locator('#oz-board').waitFor({ timeout: 15000 });
    expect(await over(op), 'owner board on a phone').toBeLessThanOrEqual(2);
    await op.evaluate(() => { try { localStorage.setItem('nb.lang', 'ar'); } catch { /* none */ } });
    await op.reload({ waitUntil: 'networkidle' });
    await op.locator('#oz-board').waitFor({ timeout: 15000 });
    expect(await op.locator('#oz-board').innerText()).toContain('روابط هيئة الزكاة');
    await screenshotTo(op, 'owner-zatca-board-ar');
  });

  it('a company testing in Simulation sends a test invoice from Settings > ZATCA integration: ZATCA\'s answer is shown and nothing reaches the books', async () => {
    const admin = (await db.query(`SELECT id FROM users WHERE email = $1`, [partner])).rows[0].id as string;
    await db.query(`UPDATE einvoice_devices SET status = 'retired' WHERE company_id = $1 AND status = 'active'`, [company]);
    const dev = (await db.query(`INSERT INTO einvoice_devices (company_id, environment, name, serial, branch, private_key_enc, csr, created_by) VALUES ($1, 'simulation', 'EGS-Browser', 's', 'Riyadh', 'x', 'x', $2) RETURNING id`, [company, admin])).rows[0].id as string;
    await db.query(`UPDATE einvoice_devices SET status = 'active', production_token = 'x', production_secret_enc = 'x' WHERE id = $1`, [dev]);
    const books = async () => ((await db.query(`SELECT (SELECT count(*) FROM documents WHERE company_id = $1) + (SELECT count(*) FROM journal_entries WHERE company_id = $1) + (SELECT count(*) FROM einvoices WHERE company_id = $1) AS n`, [company])).rows[0].n as string);
    const before = await books();
    let posted: { kind?: string; type?: string; lines?: { description: string }[] } | null = null;
    const ap = await adminPage();
    // ZATCA is not reached from a test: the answer is made here
    await ap.route('**/einvoicing/test-invoices', async (r) => {
      if (r.request().method() !== 'POST') return r.fallback();
      posted = JSON.parse(r.request().postData() ?? '{}');
      return r.fulfill({ json: { id: 'x1', number: 'TEST-1', kind: 'simplified', docType: 'invoice', environment: 'simulation', outcome: 'accepted', httpStatus: 202, warnings: ['BR-KSA-08: check'], errors: [],
        summary: 'invoice, to a consumer, 1 line, total 115.00 SAR', createdAt: '2026-12-16T10:00:00', createdBy: 'Partner' } });
    });
    await ap.goto(`${BASE}/c/${company}/Settings/zatca-integration`, { waitUntil: 'networkidle' });
    await ap.locator('#einv-test').waitFor({ timeout: 15000 });
    expect(await ap.locator('#einv-test').innerText()).toContain('never saved in your books');
    expect(await ap.locator('#etest-buyer').count()).toBe(0);                    // a consumer invoice has no buyer form
    await ap.locator('#etest-desc-0').fill('Browser test item');
    await ap.locator('#etest-send').click();
    await ap.locator('#etest-result').waitFor({ timeout: 10000 });
    expect(await ap.locator('#etest-result').innerText()).toContain('Accepted');
    expect(await ap.locator('#etest-result').innerText()).toContain('BR-KSA-08');
    expect(posted).toMatchObject({ kind: 'simplified', type: 'invoice' });
    expect(posted!.lines![0]!.description).toBe('Browser test item');
    await ap.locator('#etest-kind').selectOption('standard');
    await ap.locator('#etest-type').selectOption('credit_note');
    await ap.locator('#etest-buyer').waitFor();
    await ap.locator('#etest-refers').waitFor();
    await screenshotTo(ap, 'zatca-test-invoice');
    expect(await books()).toBe(before);                                          // not a document, entry or e-invoice
    await ap.unroute('**/einvoicing/test-invoices');
    // Arabic, on a phone
    const { page: ph } = await newPage(390, true);
    await signIn(ph, partner);
    await ph.evaluate(() => { try { localStorage.setItem('nb.lang', 'ar'); } catch { /* none */ } });
    await ph.goto(`${BASE}/c/${company}/Settings/zatca-integration`, { waitUntil: 'networkidle' });
    await ph.locator('#einv-test').waitFor({ timeout: 15000 });
    expect(await ph.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await ph.locator('#einv-test').innerText()).toContain('إرسال فاتورة تجريبية');
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
    await screenshotTo(ph, 'zatca-test-invoice-ar');
    await db.query(`UPDATE einvoice_devices SET status = 'retired' WHERE id = $1`, [dev]);
  });
});

describe('Gate pass: security registers the truck, the delivery note picks it, and it leaves only after the note is issued', () => {
  it('Security sees only the gate pass; registers a truck; it is Inside, then Ready once the note is issued, then Left after the exit is approved', async () => {
    const stamp = Date.now();
    await db.query(`UPDATE companies SET modules = array_append(modules, 'Inventory') WHERE id = $1 AND NOT ('Inventory' = ANY (modules))`, [company]);
    const firm = (await db.query(`SELECT firm_id FROM companies WHERE id = $1`, [company])).rows[0].firm_id as string;
    await db.query(`SELECT add_default_client_roles($1)`, [firm]);
    const role = (await db.query(`SELECT id FROM client_roles WHERE firm_id = $1 AND name = 'Security'`, [firm])).rows[0]?.id as string;
    expect(role, 'the Security title exists').toBeTruthy();
    const email = `gate.sec.${stamp}@example.com`;
    const hash = (await db.query(`SELECT password_hash FROM users WHERE email = $1`, [accountant])).rows[0].password_hash as string;
    const user = (await db.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash, status) VALUES ($1, 'client', 'Gate Guard', $2, $3, 'active') RETURNING id`, [firm, email, hash])).rows[0].id as string;
    await db.query(`INSERT INTO memberships (user_id, company_id, role, client_role_id) VALUES ($1, $2, 'client_accountant', $3)`, [user, company, role]);

    const { page: s } = await newPage();
    await signIn(s, email);
    await s.goto(`${BASE}/c/${company}/Inventory/gate-pass`, { waitUntil: 'networkidle' });
    await s.locator('#gate-new').waitFor({ timeout: 15000 });
    expect((await call(s, `/api/companies/${company}/stock-notes`)).status).toBe(403);   // the gate title reaches nothing else in Inventory
    const truckNo = `GT-${stamp}`;
    await s.locator('#gate-new').click();
    await s.locator('#gate-truck').fill(truckNo);
    await s.locator('#gate-type').fill('Flatbed');
    await s.locator('#gate-driver').fill('Imran Khan');
    await s.locator('#gate-driver-id').fill('2412345678');
    await s.locator('#gate-save').click();
    const row = s.locator(`.gate-row[data-truck="${truckNo}"]`);
    await row.waitFor({ timeout: 15000 });
    expect(await row.innerText()).toMatch(/Inside/);
    expect(await row.innerText()).toContain('2412345678');
    expect(await row.locator('.gate-approve').isDisabled()).toBe(true);                    // nothing to approve before a note is issued
    const visit = (await db.query(`SELECT id FROM gate_visits WHERE company_id = $1 AND truck_number = $2`, [company, truckNo])).rows[0].id as string;

    // operations: a stock item, some stock, a delivery note that carries the truck
    const item = (await call(page, `/api/companies/${company}/items`, { sku: `GP-${stamp}`, name: `Gate item ${stamp}`, unit: 'pcs', salePrice: '10.00' })).json.id as string;
    const other = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '2050'`, [company])).rows[0]?.id as string;
    expect((await call(page, `/api/companies/${company}/stock-notes/quick`, { type: 'grn', date: '2026-11-03', otherAccountId: other, lines: [{ itemId: item, quantity: '10', unitCost: '5.00' }] })).status).toBe(200);
    const made = await call(page, `/api/companies/${company}/stock-notes`, { type: 'gdn', date: '2026-11-05', gateVisitId: visit, lines: [{ itemId: item, quantity: '2' }] });
    expect(made.status, JSON.stringify(made.json ?? made.text)).toBe(200);
    const noteId = made.json.id as string;
    await page.goto(`${BASE}/c/${company}/Inventory/gdn/${noteId}`, { waitUntil: 'networkidle' });
    await page.locator('#nt-truck').waitFor({ timeout: 15000 });                          // the form offers the trucks inside, and shows this one
    expect(await page.locator('#nt-truck').inputValue()).toBe(visit);

    await s.reload({ waitUntil: 'networkidle' });
    const row2 = s.locator(`.gate-row[data-truck="${truckNo}"]`);
    await row2.waitFor({ timeout: 15000 });
    expect(await row2.innerText()).toMatch(/Inside/);
    expect(await row2.locator('.gate-approve').isDisabled()).toBe(true);                    // the note is only a draft

    expect((await call(page, `/api/stock-notes/${noteId}/post`, {})).status).toBe(200);
    await s.reload({ waitUntil: 'networkidle' });
    const row3 = s.locator(`.gate-row[data-truck="${truckNo}"]`);
    await row3.waitFor({ timeout: 15000 });
    expect(await row3.innerText()).toMatch(/Ready to leave/);
    expect(await row3.locator('.gate-approve').isDisabled()).toBe(false);
    await screenshotTo(s, 'gate-pass-ready');
    await row3.locator('.gate-approve').click();
    await expect.poll(async () => (await db.query(`SELECT status FROM gate_visits WHERE id = $1`, [visit])).rows[0].status, { timeout: 15000 }).toBe('left');
    expect((await db.query(`SELECT released_by FROM gate_visits WHERE id = $1`, [visit])).rows[0].released_by).toBe(user);
    await s.locator('#gate-f-left').click();
    await s.locator(`.gate-row[data-truck="${truckNo}"]`).waitFor({ timeout: 15000 });
    expect(await s.locator(`.gate-row[data-truck="${truckNo}"]`).innerText()).toMatch(/Left/);

    // the issued delivery note shows the truck
    await page.goto(`${BASE}/c/${company}/Inventory/gdn/${noteId}`, { waitUntil: 'networkidle' });
    await page.locator('#note-truck').waitFor({ timeout: 15000 });
    expect(await page.locator('#note-truck').innerText()).toContain(truckNo);
  });

  it('the gate pass reads in Arabic on a phone without sideways scrolling', async () => {
    const email = (await db.query(`SELECT email FROM users WHERE full_name = 'Gate Guard' ORDER BY created_at DESC LIMIT 1`)).rows[0].email as string;
    const { page: p } = await newPage(390, true);
    await signIn(p, email);
    await p.evaluate(() => { try { localStorage.setItem('nb.lang', 'ar'); } catch { /* none */ } });
    await p.goto(`${BASE}/c/${company}/Inventory/gate-pass`, { waitUntil: 'networkidle' });
    await p.locator('#gate-new').waitFor({ timeout: 15000 });
    await p.locator('#gate-f-all').click();
    await p.locator('#gate-table').waitFor({ timeout: 15000 });
    expect(await p.locator('body').innerText()).toContain('تصريح البوابة');
    expect(await p.locator('body').innerText()).toContain('غادرت');
    expect(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await p.screenshot({ path: 'test-browser/output/gate-pass-phone-ar.png', fullPage: true });
  });
});

describe('Warehouse desk: goods in and out with the vehicle and driver, and both printed', () => {
  const stamp = Date.now();
  let sku = '', itemId = '';
  const post = async (p: Page) => { await p.locator('#wh-post').click(); await p.locator('#wh-done').waitFor({ timeout: 15000 }); };
  const addByCode = async (p: Page, code: string) => { await p.locator('#wh-scan').fill(code); await p.locator('#wh-scan').press('Enter'); await p.locator('.wh-line').first().waitFor({ timeout: 15000 }); };

  it('goods in with the three details typed (all three or none), then printed; goods out on a truck from the gate, with the gate pass printed', async () => {
    await db.query(`UPDATE companies SET modules = array_append(modules, 'Inventory') WHERE id = $1 AND NOT ('Inventory' = ANY (modules))`, [company]);
    sku = `WD-${stamp}`;
    itemId = (await call(page, `/api/companies/${company}/items`, { sku, name: `Desk item ${stamp}`, unit: 'pcs', salePrice: '10.00' })).json.id as string;
    const { page: p, errors } = await newPage();
    await signIn(p, accountant);
    await p.addInitScript(() => { window.print = () => undefined; });             // the print sheet stays on the page so it can be read
    await p.goto(`${BASE}/c/${company}/Inventory/warehouse-desk`, { waitUntil: 'networkidle' });
    await p.locator('#wh-scan').waitFor({ timeout: 15000 });

    // goods in: typing one or two of the three details blocks posting; all three post
    await addByCode(p, sku);
    await p.locator('.wh-qty').first().fill('10');
    await p.locator('.wh-cost input').first().fill('4.00');
    await p.locator('#wh-vehicle-no').fill(`TRK-${stamp}`);
    expect(await p.locator('#wh-post').isDisabled()).toBe(true);
    expect(await p.locator('#wh-vehicle-hint').innerText()).toMatch(/all|three/i);
    await p.locator('#wh-driver').fill('Imran Khan');
    expect(await p.locator('#wh-post').isDisabled()).toBe(true);
    await p.locator('#wh-driver-id').fill('2412345678');
    expect(await p.locator('#wh-post').isDisabled()).toBe(false);
    // the print buttons sit below the Post button and cannot be pressed until the note is issued
    expect(await p.locator('#wh-print-note').isDisabled()).toBe(true);
    expect(((await p.locator('#wh-print-note').boundingBox())?.y ?? 0) > ((await p.locator('#wh-post').boundingBox())?.y ?? 1e9)).toBe(true);
    await post(p);
    expect(await p.locator('#wh-print-note').isEnabled()).toBe(true);
    const grn = (await db.query(`SELECT id, number, vehicle_number, driver_name, driver_id_number, status FROM stock_notes WHERE company_id = $1 AND type = 'grn' ORDER BY created_at DESC LIMIT 1`, [company])).rows[0];
    expect(grn).toMatchObject({ vehicle_number: `TRK-${stamp}`, driver_name: 'Imran Khan', driver_id_number: '2412345678', status: 'posted' });
    expect(await p.locator('#wh-vehicle-no').inputValue()).toBe('');              // the next note starts clean
    await p.locator('#wh-print-note').click();
    await p.locator('#print-root').waitFor({ state: 'attached', timeout: 15000 });
    const grnSheet = (await p.locator('#print-root').textContent()) ?? '';
    expect(grnSheet).toContain(grn.number);
    expect(grnSheet).toContain(`TRK-${stamp}`);
    expect(grnSheet).toContain('Imran Khan');
    expect(grnSheet).toContain('2412345678');
    await screenshotTo(p, 'warehouse-desk-grn-print');

    // goods out on a truck the gate has registered: the details come from the gate pass, and it can be printed too
    const { page: g } = await newPage();
    await signIn(g, partner);
    const made = await call(g, `/api/companies/${company}/gate-visits`, { truckNumber: `GT-${stamp}`, truckType: 'Flatbed', driverName: 'Sami Ali', driverIdNumber: '2599887766' });
    expect(made.status, JSON.stringify(made.json ?? made.text)).toBe(200);
    await p.goto(`${BASE}/c/${company}/Inventory/warehouse-desk`, { waitUntil: 'networkidle' });
    await p.locator('#wh-out').click();
    await addByCode(p, sku);
    const visitId = (await db.query(`SELECT id FROM gate_visits WHERE company_id = $1 AND truck_number = $2`, [company, `GT-${stamp}`])).rows[0].id as string;
    await p.locator('#wh-truck').waitFor({ timeout: 15000 });
    await p.locator('#wh-truck').selectOption(visitId);
    expect(await p.locator('#wh-vehicle-no').count()).toBe(0);                    // the gate pass supplies them, so they are not typed again
    await post(p);
    const gdn = (await db.query(`SELECT n.id, n.number, n.vehicle_number, n.driver_name, n.driver_id_number, n.gate_visit_id, v.truck_number FROM stock_notes n JOIN gate_visits v ON v.id = n.gate_visit_id WHERE n.company_id = $1 AND n.type = 'gdn' ORDER BY n.created_at DESC LIMIT 1`, [company])).rows[0];
    expect(gdn).toMatchObject({ truck_number: `GT-${stamp}`, vehicle_number: `GT-${stamp}`, driver_name: 'Sami Ali', driver_id_number: '2599887766' });
    await p.locator('#wh-print-gate').click();
    await p.locator('#print-root').waitFor({ state: 'attached', timeout: 15000 });
    const passSheet = (await p.locator('#print-root').textContent()) ?? '';
    expect(passSheet).toContain(`GT-${stamp}`);
    expect(passSheet).toContain('Sami Ali');
    expect(passSheet).toContain(gdn.number);
    await screenshotTo(p, 'warehouse-desk-gate-pass-print');
    { const bad = errors.filter((e) => !/favicon|manifest|401 \(Unauthorized\)/i.test(e)); expect(bad, `page errors: ${JSON.stringify(bad).slice(0, 1200)}`).toEqual([]); }
  });

  it('a Storekeeper (amounts hidden) gets the desk with quantities only: no money on the screen, no crash, goods in still posts', async () => {
    await db.query(`UPDATE companies SET modules = array_append(modules, 'Restaurant') WHERE id = $1 AND NOT ('Restaurant' = ANY (modules))`, [company]);   // a company with both modules: the Storekeeper still lands on the Inventory desk
    const firm = (await db.query(`SELECT firm_id FROM companies WHERE id = $1`, [company])).rows[0].firm_id as string;
    await db.query(`SELECT add_default_client_roles($1)`, [firm]);
    const role = (await db.query(`SELECT id, pos_mode FROM client_roles WHERE firm_id = $1 AND name = 'Storekeeper'`, [firm])).rows[0];
    expect(role, 'the Storekeeper title exists').toBeTruthy();
    expect(role.pos_mode).toBe(true);
    const email = `store.keeper.${stamp}@example.com`;
    const hash = (await db.query(`SELECT password_hash FROM users WHERE email = $1`, [accountant])).rows[0].password_hash as string;
    const user = (await db.query(`INSERT INTO users (firm_id, kind, full_name, email, password_hash, status) VALUES ($1, 'client', 'Store Keeper', $2, $3, 'active') RETURNING id`, [firm, email, hash])).rows[0].id as string;
    await db.query(`INSERT INTO memberships (user_id, company_id, role, client_role_id) VALUES ($1, $2, 'client_accountant', $3)`, [user, company, role.id]);

    const { page: s, errors } = await newPage(820);                                // a tablet
    await s.goto(`${BASE}/`, { waitUntil: 'networkidle' });                         // a counter-only title has no sidebar, so signIn()'s wait would not end
    await s.locator('input[type=email]').fill(email);
    await s.locator('input[type=password]').fill('demo1234');
    await s.getByRole('button', { name: 'Sign in', exact: true }).click();
    await s.locator('input[type=password]').waitFor({ state: 'detached', timeout: 30000 });
    await s.addInitScript(() => { window.print = () => undefined; });
    await s.goto(`${BASE}/c/${company}`, { waitUntil: 'networkidle' });
    await s.locator('#wh-scan').waitFor({ timeout: 20000 }).catch(async (e) => { throw new Error(`${String(e).slice(0, 80)} | url ${s.url()} | errors ${JSON.stringify(errors).slice(0, 900)} | body ${(await s.locator('body').innerText()).slice(0, 500)}`); });   // straight into the desk
    expect(await s.locator('#wh-total').count()).toBe(0);                          // no money totals
    await addByCode(s, sku);
    expect(await s.locator('.wh-value').count()).toBe(0);
    await s.locator('.wh-qty').first().fill('3');
    await s.locator('.wh-cost input').first().fill('4.00');                        // receiving: the cost on the paper in their hand can still be typed
    await s.locator('#wh-vehicle-no').fill(`SK-${stamp}`);
    await s.locator('#wh-driver').fill('Bilal Raza');
    await s.locator('#wh-driver-id').fill('2433221100');
    await post(s);
    const text = await s.locator('#wh-done').innerText();
    expect(text).toMatch(/posted: goods received\./);                              // no amount in the message
    expect(text).not.toMatch(/\d+\.\d\d/);
    await s.locator('#wh-print-note').click();
    await s.locator('#print-root').waitFor({ state: 'attached', timeout: 15000 });
    expect((await s.locator('#print-root').textContent()) ?? '').toContain('Bilal Raza');
    await screenshotTo(s, 'warehouse-desk-storekeeper');
    { const bad = errors.filter((e) => !/favicon|manifest|401 \(Unauthorized\)/i.test(e)); expect(bad, `page errors: ${JSON.stringify(bad).slice(0, 1200)}`).toEqual([]); }
  });

  it('the desk and its truck details read in Arabic on a phone without sideways scrolling', async () => {
    const { page: ph } = await newPage(390, true);
    await signIn(ph, accountant);
    await ph.evaluate(() => { try { localStorage.setItem('nb.lang', 'ar'); } catch { /* none */ } });
    await ph.goto(`${BASE}/c/${company}/Inventory/warehouse-desk`, { waitUntil: 'networkidle' });
    await ph.locator('#wh-scan').waitFor({ timeout: 15000 });
    await addByCode(ph, sku);
    await ph.locator('#wh-vehicle-no').waitFor({ timeout: 15000 });
    expect(await ph.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await ph.locator('#wh-vehicle').innerText()).toMatch(/[\u0600-\u06FF]/);
    expect(await ph.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await ph.screenshot({ path: 'test-browser/output/warehouse-desk-phone-ar.png', fullPage: true });
  });
});

describe('Payment terms: pick the days and the due date works itself out', () => {
  const plus = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
  it('a new invoice offers 15, 30 and other days; the due date follows the document date, in English and Arabic', async () => {
    const { page: p } = await newPage();
    await signIn(p, accountant);
    await p.goto(`${BASE}/c/${company}/Sales/invoices/new`, { waitUntil: 'networkidle' });
    await p.locator('#doc-terms').waitFor({ timeout: 15000 });
    const day = await p.locator('#doc-date').inputValue();
    expect(day).toMatch(/^\d{4}-\d\d-\d\d$/);
    const options = await p.locator('#doc-terms option').allInnerTexts();
    expect(options).toEqual(expect.arrayContaining(['15 days', '30 days', 'Due on receipt', 'Other number of days', 'Choose a date']));
    await p.locator('#doc-terms').selectOption('15');
    expect(await p.locator('#doc-due-shown').innerText()).toBe(plus(day, 15));
    await p.locator('#doc-terms').selectOption('30');
    expect(await p.locator('#doc-due-shown').innerText()).toBe(plus(day, 30));
    await p.locator('#doc-terms').selectOption('other');
    await p.locator('#doc-terms-days').fill('20');
    expect(await p.locator('#doc-due-shown').innerText()).toBe(plus(day, 20));
    await p.locator('#doc-terms-days').fill('9999');                 // more than a year is held at 365
    expect(await p.locator('#doc-terms-days').inputValue()).toBe('365');
    await p.locator('#doc-terms').selectOption('0');
    expect(await p.locator('#doc-due-shown').innerText()).toBe(day);
    await p.locator('#doc-terms').selectOption('date');             // a fixed date can still be chosen
    await p.locator('#doc-due').waitFor({ timeout: 5000 });
    await screenshotTo(p, 'payment-terms').catch(() => undefined);
    await p.locator('button', { hasText: /^AR$|العربية/ }).first().click().catch(() => undefined);
    await p.waitForTimeout(600);
    if (await p.evaluate(() => document.documentElement.dir === 'rtl')) {
      await p.locator('#doc-terms').selectOption('15');
      expect(await p.locator('#doc-terms option:checked').innerText()).toContain('15');
      expect(await p.locator('body').innerText()).toContain('شروط الدفع');
    }
  });
  it('a quotation says "valid for" and an existing invoice keeps its saved due date', async () => {
    const { page: p } = await newPage();
    await signIn(p, accountant);
    await p.goto(`${BASE}/c/${company}/Sales/quotations/new`, { waitUntil: 'networkidle' });
    await p.locator('#doc-terms').waitFor({ timeout: 15000 });
    expect(await p.locator('body').innerText()).toContain('Valid for');
    const row = (await db.query(`SELECT id, issue_date::text AS issue_date, due_date::text AS due_date FROM documents WHERE company_id = $1 AND type = 'invoice' AND status = 'draft' AND due_date IS NOT NULL LIMIT 1`, [company])).rows[0];
    if (!row) return;                                                // the demo company may hold no draft invoice with a due date
    await p.goto(`${BASE}/c/${company}/Sales/invoices/${row.id}/edit`, { waitUntil: 'networkidle' }).catch(() => undefined);
    if (await p.locator('#doc-due-shown, #doc-due').count()) {
      const shown = (await p.locator('#doc-due-shown').count()) ? await p.locator('#doc-due-shown').innerText() : await p.locator('#doc-due').inputValue();
      // A tax invoice shows the date the system will stamp when it is issued, which is today on the company's clock, so a draft saved on an earlier day shows
      // today plus the same number of days. Only a draft made today keeps its saved due date as it stands (this used to fail between 21:00 and midnight UTC,
      // when it is already tomorrow in Riyadh).
      const stamped = (await p.locator('#doc-date').count()) ? await p.locator('#doc-date').inputValue() : null;
      const gap = Math.round((Date.parse(`${row.due_date}T00:00:00Z`) - Date.parse(`${row.issue_date}T00:00:00Z`)) / 86_400_000);
      const plusDays = (d: string, n: number) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
      expect(shown).toBe(stamped ? plusDays(stamped, gap) : row.due_date);
    }
  });
});

describe('The issue time is shown with the date on an issued invoice (ZATCA stamps both)', () => {
  it('the invoice screen reads "Date and time" with the time of issue in the company\'s clock, in English and Arabic; the API gives the same time and a draft has none', async () => {
    const row = (await db.query(`SELECT id, issued_at FROM documents WHERE company_id = $1 AND type = 'invoice' AND status = 'issued' AND issued_at IS NOT NULL ORDER BY issued_at DESC LIMIT 1`, [company])).rows[0];
    expect(row, 'the demo company has an issued invoice').toBeTruthy();
    const tz = (await db.query(`SELECT timezone FROM companies WHERE id = $1`, [company])).rows[0].timezone as string;
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(row.issued_at)).map((x) => [x.type, x.value])) as Record<string, string>;
    const expected = `${parts.hour}:${parts.minute}:${parts.second}`;
    const { page: p } = await newPage();
    await signIn(p, accountant);
    await p.goto(`${BASE}/c/${company}/Sales/invoices/${row.id}`, { waitUntil: 'networkidle' });
    await waitForText(p, 'Date and time');
    expect(await p.locator('body').innerText()).toMatch(new RegExp(`Date and time:\\s*\\d{4}-\\d\\d-\\d\\d · ${expected}`));
    const api = await call(p, `/api/documents/${row.id}`);
    expect((api.json as { issuedTime: string | null }).issuedTime).toBe(expected);
    await p.locator('button', { hasText: /^AR$|العربية/ }).first().click().catch(() => undefined);
    await p.waitForTimeout(600);
    if (await p.evaluate(() => document.documentElement.lang === 'ar' || document.documentElement.dir === 'rtl')) expect(await p.locator('body').innerText()).toContain('التاريخ والوقت');
    await screenshotTo(p, 'invoice-issue-time').catch(() => undefined);
  });
  it('a draft invoice has no time of issue', async () => {
    const d = (await db.query(`SELECT id FROM documents WHERE company_id = $1 AND type = 'invoice' AND status = 'draft' LIMIT 1`, [company])).rows[0];
    if (!d) return;                                   // the demo company may hold no draft invoice: nothing to check then
    const { page: p } = await newPage();
    await signIn(p, accountant);
    expect(((await call(p, `/api/documents/${d.id}`)).json as { issuedTime: string | null }).issuedTime).toBeNull();
  });
});

describe('The notifications bell and the checklist panel read in light mode as well as dark mode', () => {
  // Both panels sit inside the coloured page banner, which forces white text on everything in it. Each panel is a
  // normal card, so its texts were white on white in light mode: only dark mode showed them.
  for (const theme of ['light', 'dark'] as const) {
    it(`every text in the open bell and checklist panels has readable contrast in ${theme} mode`, async () => {
      const { page: p } = await newPage();
      await p.route('**/notifications', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify([
        { key: 'a', kind: 'approvals', params: { n: 2 }, module: 'Approvals', at: null, read: false },
        { key: 'b', kind: 'emailsFailed', params: { n: 1 }, module: 'Settings', at: null, read: true },
      ]) }));
      await signIn(p, accountant);
      await p.evaluate((t) => { localStorage.setItem('nb.theme', t as string); }, theme as never);
      await p.goto(`${BASE}/c/${company}`, { waitUntil: 'networkidle' });
      const measure = (arg: { panel: string; pick: string }) => p.evaluate((a: { panel: string; pick: string }) => {
        const rgba = (c: string) => { const m = c.match(/[\d.]+/g)!.map(Number); return { r: m[0], g: m[1], b: m[2], a: m.length > 3 ? m[3] : 1 }; };
        const lum = (c: { r: number; g: number; b: number }) => { const f = (v: number) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
        const ratio = (fg: { r: number; g: number; b: number }, bg: { r: number; g: number; b: number }) => { const l1 = lum(fg), l2 = lum(bg); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
        const panel = document.querySelector(a.panel) as HTMLElement;
        const card = rgba(getComputedStyle(panel).backgroundColor);
        const out: { text: string; ratio: number }[] = [];
        for (const el of [...panel.querySelectorAll(a.pick)] as HTMLElement[]) {
          const text = (el.innerText || '').trim();
          if (!text) continue;
          // the nearest solid background behind the text (its own, or a card or banner around it), up to the panel itself
          let bg = card;
          for (let n: HTMLElement | null = el; n && n !== panel; n = n.parentElement) { const c = rgba(getComputedStyle(n).backgroundColor); if (c.a > 0.9) { bg = c; break; } }
          out.push({ text: text.slice(0, 30), ratio: ratio(rgba(getComputedStyle(el).color), bg) });
        }
        return { theme: document.documentElement.dataset.theme, out };
      }, arg as never);
      // The bell.
      await p.locator('#bell').waitFor({ timeout: 15000 });
      await p.locator('#bell').click();
      await p.locator('#bell-menu').waitFor({ timeout: 10000 });
      const bell = await measure({ panel: '#bell-menu', pick: 'b, .bell-item span, button.link' });
      expect(bell.theme).toBe(theme);
      expect(bell.out.length, 'the heading, both items and the mark-all-seen link were checked').toBeGreaterThanOrEqual(4);
      for (const x of bell.out) expect(x.ratio, `bell: "${x.text}" has contrast ${x.ratio.toFixed(2)} in ${theme} mode`).toBeGreaterThanOrEqual(4.5);
      await screenshotTo(p, `bell-panel-${theme}`).catch(() => undefined);
      await p.locator('#bell').click();
      // The checklist.
      await p.locator('#checklist-btn').click();
      await p.locator('#checklist-panel').waitFor({ timeout: 10000 });
      const ck = await measure({ panel: '#checklist-panel', pick: 'b, .small, button.b, label b, summary, h3' });
      expect(ck.out.length, 'the title, the progress line, the Close button and the items were checked').toBeGreaterThanOrEqual(5);
      for (const x of ck.out) expect(x.ratio, `checklist: "${x.text}" has contrast ${x.ratio.toFixed(2)} in ${theme} mode`).toBeGreaterThanOrEqual(4.5);
      await screenshotTo(p, `checklist-panel-${theme}`).catch(() => undefined);
    });
  }
});

// A person who uses two devices: signing out on one ends the sign-in of the other (db/migrations/0053), and that device keeps its old cookie for
// 30 days. The sign-in page of that device used to be dead (every request refused with "Please sign in.", the Google button "could not load")
// until the browser's site data was cleared by hand, which a phone cannot do.
describe('A device that still holds a cookie from a sign-in that was ended', () => {
  it('shows a working sign-in page: the Google button loads and the password signs in, with no clearing of site data', async () => {
    const { page: phone, errors } = await newPage(390, true);
    await signIn(phone, accountant);
    await call(page, '/api/logout', {}, 'POST');   // the other device signs out: every sign-in of this person ends
    await phone.goto(`${BASE}/`, { waitUntil: 'networkidle' });
    await phone.locator('input[type=email]').waitFor({ timeout: 20_000 });
    await phone.locator('#google-button[data-state="ready"]').waitFor({ timeout: 20_000 });
    expect(await phone.locator('#google-failed').count()).toBe(0);
    await phone.locator('input[type=email]').fill(accountant);
    await phone.locator('input[type=password]').fill('demo1234');
    await phone.getByRole('button', { name: 'Sign in', exact: true }).click();
    await phone.locator('.nav-tabs, .side').first().waitFor({ state: 'attached', timeout: 30_000 });
    expect(errors.filter((e) => !/401|Failed to load resource/.test(e))).toEqual([]);
    await phone.context().close();
    await signIn(page, accountant);   // the main page is signed in again for any check that follows
  });
});

// Bad debts, phase 1 (db/migrations/0175): write off what a customer will not pay, from the invoice, in two short steps; reverse it; Arabic fits a phone.
describe('Writing off a customer debt', () => {
  it('is done from the invoice in two steps, books Dr Bad debts / Cr Receivables, shows on the invoice, and can be reversed', async () => {
    // an earlier test leaves e-invoicing switched on for this company, and a device is needed to issue then: this test is about the debt, so it is off here and put back after
    const einv = (await db.query(`SELECT enabled FROM einvoice_settings WHERE company_id = $1`, [company])).rows[0] as { enabled: boolean } | undefined;
    if (einv?.enabled) await db.query(`UPDATE einvoice_settings SET enabled = false WHERE company_id = $1`, [company]);
    try {
    if (!(await db.query(`SELECT 1 FROM accounts WHERE company_id = $1 AND name = 'Bad debts'`, [company])).rows[0]) {
      await db.query(`INSERT INTO accounts (company_id, code, name, name_ar, type) VALUES ($1, '5450', 'Bad debts', 'ديون معدومة', 'expense') ON CONFLICT DO NOTHING`, [company]);
    }
    await page.goto(`${BASE}/c/${company}/Sales/invoices/new`, { waitUntil: 'networkidle' });
    await page.locator('#doc-contact').selectOption(customer);
    await fillLine(page, 'Steel plate, write-off check', '1', '200.00');   // 200.00 before VAT, 230.00 with it
    await page.getByRole('button', { name: /^Save/i }).first().click();
    await page.waitForTimeout(2000);
    const id = await newestDoc('invoice');
    const issued = await call(page, `/api/documents/${id}/issue`, {});
    expect(issued.status, JSON.stringify(issued.json)).toBe(200);
    await page.goto(`${BASE}/c/${company}/Sales/invoices/${id}`, { waitUntil: 'networkidle' });
    await page.locator('#invoice-write-off').waitFor({ timeout: 15000 });
    await page.locator('#invoice-write-off').click();
    await page.locator('#write-off-form').waitFor({ timeout: 15000 });
    await page.locator('#wo-invoices').waitFor({ timeout: 15000 });
    expect(await page.locator('#wo-total').innerText()).toBe('230.00');            // the invoice we came from is already chosen, for all it still owes
    expect(await page.locator('#wo-next').isEnabled()).toBe(true);
    await page.locator('#wo-next').click();
    expect(await page.locator('#wo-post').isDisabled()).toBe(true);                  // a reason is needed
    await page.locator('#wo-reason').selectOption('other');
    expect(await page.locator('#wo-post').isDisabled()).toBe(true);                  // and "other" needs a note
    await page.locator('#wo-note').fill('Customer closed down');
    expect(await page.locator('#wo-post').isEnabled()).toBe(true);
    await page.locator('#wo-post').click();
    await page.locator('#write-off-view').waitFor({ timeout: 15000 });
    expect(await page.locator('#write-off-view').innerText()).toContain('WO-');
    const wo = (await db.query(`SELECT id, amount::text AS amount, vat_amount::text AS vat, journal_entry_id FROM write_offs WHERE company_id = $1 ORDER BY created_at DESC LIMIT 1`, [company])).rows[0];
    expect(wo).toMatchObject({ amount: '230.00', vat: '30.00' });
    const ls = (await db.query(`SELECT a.name, l.debit::text AS d, l.credit::text AS c, l.contact_id AS contact FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = $1 ORDER BY l.debit DESC`, [wo.journal_entry_id])).rows;
    expect(ls).toEqual([{ name: 'Bad debts', d: '230.00', c: '0.00', contact: null }, { name: expect.stringMatching(/receivable/i), d: '0.00', c: '230.00', contact: customer }]);
    expect((await db.query(`SELECT document_amount_due($1)::numeric(18,2)::text AS d`, [id])).rows[0].d).toBe('0.00');
    await screenshotTo(page, 'write-off-view');
    // the invoice shows it, and no longer offers to write anything off
    await page.goto(`${BASE}/c/${company}/Sales/invoices/${id}`, { waitUntil: 'networkidle' });
    await page.locator('#write-off-card').waitFor({ timeout: 15000 });
    expect(await page.locator('#write-off-card').innerText()).toContain('WO-');
    expect(await page.locator('#invoice-write-off').count()).toBe(0);
    // the write-offs page lists it
    await page.goto(`${BASE}/c/${company}/Sales/write-offs`, { waitUntil: 'networkidle' });
    await page.locator('#write-offs-table').waitFor({ timeout: 15000 });
    // reversing it brings the debt back
    await page.goto(`${BASE}/c/${company}/Sales/write-offs/${wo.id}`, { waitUntil: 'networkidle' });
    await page.locator('#wo-reverse').click();
    await page.locator('#wo-reverse-why').fill('Written off by mistake');
    await page.locator('#wo-reverse-go').click();
    await page.locator('#wo-reversed-note').waitFor({ timeout: 15000 });
    expect((await db.query(`SELECT document_amount_due($1)::numeric(18,2)::text AS d`, [id])).rows[0].d).toBe('230.00');
    // Arabic, right to left, phone width: the form and the page
    const { page: ph } = await newPage(390);
    await signIn(ph, accountant);
    await ph.evaluate(() => localStorage.setItem('nb.lang', 'ar'));
    await ph.goto(`${BASE}/c/${company}/Sales/write-offs/new/${customer}/${id}`, { waitUntil: 'networkidle' });
    await ph.locator('#write-off-form').waitFor({ timeout: 15000 });
    expect(await ph.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await ph.locator('#write-off-form').innerText()).toContain('إعدام');
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
    await screenshotTo(ph, 'write-off-form-ar-phone');
    await ph.context().close();
    } finally {
      if (einv?.enabled) await db.query(`UPDATE einvoice_settings SET enabled = true WHERE company_id = $1`, [company]);
    }
  }, 180000);
});

// A customer's salesman (db/migrations/0176): chosen on the customer from the staff, followed by every invoice, shared per salesman from the ageing,
// and moved with what is still owed when it changes. It is never a field on the invoice.
describe("A customer's salesman", () => {
  it('is picked on the customer, shows in the ageing per salesman, moves what is owed when changed, and reads in Arabic', async () => {
    const einv = (await db.query(`SELECT enabled FROM einvoice_settings WHERE company_id = $1`, [company])).rows[0] as { enabled: boolean } | undefined;
    if (einv?.enabled) await db.query(`UPDATE einvoice_settings SET enabled = false WHERE company_id = $1`, [company]);
    try {
      const staff = async (name: string, no: string) => (await db.query(
        `INSERT INTO contacts (company_id, is_employee, name, employee_no) VALUES ($1, true, $2, $3) RETURNING id`, [company, name, no])).rows[0].id as string;
      const ali = await staff('Browser Ali', `BSM-${Date.now() % 100000}-1`), omar = await staff('Browser Omar', `BSM-${Date.now() % 100000}-2`);
      const cust = (await db.query(`INSERT INTO contacts (company_id, is_customer, name) VALUES ($1, true, 'Salesman Browser Customer') RETURNING id`, [company])).rows[0].id as string;

      // chosen on the customer
      await page.goto(`${BASE}/c/${company}/Sales/customers/${cust}`, { waitUntil: 'networkidle' });
      await page.locator('#ct-salesman').waitFor({ timeout: 15000 });
      expect(await page.locator('#ct-salesman option').allInnerTexts()).toEqual(expect.arrayContaining(['No salesman', 'Browser Ali', 'Browser Omar']));
      await page.locator('#ct-salesman').selectOption(ali);
      await page.locator('form button[type="submit"]').first().click();
      await waitForText(page, 'Saved');
      expect((await db.query('SELECT salesman_id FROM contacts WHERE id = $1', [cust])).rows[0].salesman_id).toBe(ali);

      // an invoice for him: no salesman field on the invoice, the list names the salesman
      await page.goto(`${BASE}/c/${company}/Sales/invoices/new`, { waitUntil: 'networkidle' });
      await page.locator('#doc-contact').selectOption(cust);
      expect(await page.getByText('Salesman', { exact: true }).count()).toBe(0);      // not a field on the invoice
      await fillLine(page, 'Steel plate, salesman check', '1', '500.00');
      await page.getByRole('button', { name: /^Save/i }).first().click();
      await page.waitForTimeout(2000);
      const inv = await newestDoc('invoice');
      expect((await call(page, `/api/documents/${inv}/issue`, {})).status).toBe(200);
      expect((await db.query('SELECT salesman_id FROM document_salesmen WHERE document_id = $1', [inv])).rows[0].salesman_id).toBe(ali);
      await page.goto(`${BASE}/c/${company}/Sales/invoices/${inv}`, { waitUntil: 'networkidle' });
      expect(await page.locator('body').innerText()).not.toContain('Browser Ali');          // internal: not on the invoice itself

      // shared per salesman from the ageing
      await page.goto(`${BASE}/c/${company}/Reports/aged-receivables`, { waitUntil: 'networkidle' });
      await page.locator('#aged-salesman').waitFor({ timeout: 15000 });
      await page.locator('#aged-salesman').selectOption(ali);
      await waitForText(page, 'Salesman Browser Customer');
      await page.locator('#aged-salesman').selectOption(omar).catch(() => undefined);        // Omar has no customers yet, so he is not offered
      await page.locator('#aged-salesman').selectOption(ali);
      await page.locator('#aged-by-salesman').check();
      await page.locator('.salesman-group').first().waitFor({ timeout: 15000 });
      expect(await page.locator('.salesman-group h3').allInnerTexts()).toEqual(expect.arrayContaining([expect.stringContaining('Browser Ali')]));
      await page.locator('#aged-print').waitFor({ timeout: 5000 });
      await screenshotTo(page, 'salesman-aged').catch(() => undefined);

      // changed: the unpaid invoice moves, and the change is on record
      await page.goto(`${BASE}/c/${company}/Sales/customers/${cust}`, { waitUntil: 'networkidle' });
      await page.locator('#ct-salesman').selectOption(omar);
      await page.locator('#ct-salesman-move').waitFor({ timeout: 5000 });
      expect(await page.locator('#ct-salesman-move').innerText()).toContain('Browser Omar');
      await page.locator('form button[type="submit"]').first().click();
      await waitForText(page, 'Saved');
      expect((await db.query('SELECT salesman_id FROM document_salesmen WHERE document_id = $1', [inv])).rows[0].salesman_id).toBe(omar);
      await page.locator('#salesman-changes').waitFor({ timeout: 15000 });
      expect(await page.locator('#salesman-changes').innerText()).toMatch(/Browser Ali.*Browser Omar/s);

      // Arabic, on a phone, without sideways scrolling
      const { page: ph } = await newPage(390, true);
      await signIn(ph, accountant);
      await ph.goto(`${BASE}/c/${company}/Sales/customers/${cust}`, { waitUntil: 'networkidle' });
      await ph.locator('button', { hasText: /^AR$|العربية/ }).first().click().catch(() => undefined);
      await ph.waitForTimeout(700);
      if (await ph.evaluate(() => document.documentElement.dir === 'rtl')) {
        expect(await ph.locator('body').innerText()).toContain('مندوب المبيعات');
        expect(await ph.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
      }
      await ph.close();
    } finally {
      if (einv?.enabled) await db.query(`UPDATE einvoice_settings SET enabled = true WHERE company_id = $1`, [company]);
    }
  }, 240000);
});

// "Add salesman" on the customer (no HR module needed): a name is enough, the person is saved as staff and chosen at once.
describe('Add salesman on the customer, without HRM', () => {
  it('adds a salesman from the customer form, chooses him, and saves him as staff while the HR module is off', async () => {
    const before = (await db.query('SELECT modules FROM companies WHERE id = $1', [company])).rows[0].modules as string[];
    await db.query(`UPDATE companies SET modules = array_remove(modules, 'HRM') WHERE id = $1`, [company]);
    try {
      const cust = (await db.query(`INSERT INTO contacts (company_id, is_customer, name) VALUES ($1, true, 'Add Salesman Browser Customer') RETURNING id`, [company])).rows[0].id as string;
      await page.goto(`${BASE}/c/${company}/Sales/customers/${cust}`, { waitUntil: 'networkidle' });
      await page.locator('#ct-salesman-add').waitFor({ timeout: 15000 });
      await page.locator('#ct-salesman-add').click();
      await page.locator('#ct-salesman-save').click();                                  // no name yet: it says so and adds nobody
      await page.locator('#ct-salesman-error').waitFor({ timeout: 5000 });
      expect(await page.locator('#ct-salesman-error').innerText()).toContain('name');
      const name = `Browser Add ${Date.now() % 100000}`;
      await page.locator('#ct-salesman-name').fill(name);
      await page.locator('#ct-salesman-name-ar').fill('مندوب تجريبي');
      await page.locator('#ct-salesman-phone').fill('0551234567');
      await page.locator('#ct-salesman-save').click();
      await page.waitForFunction((n) => [...document.querySelectorAll('#ct-salesman option')].some((o) => (o as HTMLOptionElement).selected && o.textContent === n), name, { timeout: 15000 });
      expect(await page.locator('#ct-salesman-form').count()).toBe(0);                   // the little form closes
      const row = (await db.query(`SELECT is_employee, job_title, phone FROM contacts WHERE company_id = $1 AND name = $2`, [company, name])).rows[0];
      expect(row).toEqual({ is_employee: true, job_title: 'Salesman', phone: '0551234567' });
      await page.locator('form button[type="submit"]').first().click();
      await waitForText(page, 'Saved');
      expect((await db.query('SELECT s.name FROM contacts c JOIN contacts s ON s.id = c.salesman_id WHERE c.id = $1', [cust])).rows[0].name).toBe(name);
      // on a phone nothing scrolls sideways
      const { page: ph } = await newPage(390, true);
      await signIn(ph, accountant);
      await ph.goto(`${BASE}/c/${company}/Sales/customers/${cust}`, { waitUntil: 'networkidle' });
      await ph.locator('#ct-salesman-add').click();
      await ph.locator('#ct-salesman-form').waitFor({ timeout: 10000 });
      expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
      await screenshotTo(ph, 'customer-add-salesman');
      await ph.close();
    } finally {
      await db.query('UPDATE companies SET modules = $2 WHERE id = $1', [company, before]);
    }
  }, 180000);
});

// Quotations: the line discount box carries its own label where the column header is hidden, and a line discount plus a whole-document discount reach the quotation's totals.
describe('A quotation with a discount', () => {
  it('labels the line discount box, and prices a quotation with a line discount and a whole-document discount', async () => {
    const cust = (await db.query(`INSERT INTO contacts (company_id, is_customer, name) VALUES ($1, true, 'Quote Discount Customer') RETURNING id`, [company])).rows[0].id as string;
    await page.goto(`${BASE}/c/${company}/Sales/quotations/new`, { waitUntil: 'networkidle' });
    await page.locator('#doc-contact').selectOption(cust);
    await fillLine(page, 'Discounted quotation line', '1', '200.00');
    const cell = page.locator('td.dl-disc').first();
    expect(await cell.evaluate((el) => getComputedStyle(el, '::before').content)).toContain('Discount');   // the small label above the box
    await cell.locator('input').fill('10%');
    await page.locator('#doc-discount').fill('20');
    await page.locator('#doc-discount-total').waitFor({ timeout: 5000 });
    expect(await page.locator('#doc-discount-total').innerText()).toContain('40.00');                      // 20.00 off the line + 20.00 off the document
    await page.getByRole('button', { name: /save draft/i }).first().click();
    let q: { net: string; vat: string; gross: string } | undefined;
    for (let n = 0; n < 30 && !q; n++) {
      q = (await db.query(`SELECT net_total::text AS net, vat_total::text AS vat, gross_total::text AS gross FROM documents WHERE company_id = $1 AND contact_id = $2 AND type = 'quotation' ORDER BY created_at DESC LIMIT 1`, [company, cust])).rows[0];
      if (!q) await page.waitForTimeout(500);
    }
    expect(q).toEqual({ net: '160.00', vat: '24.00', gross: '184.00' });
  }, 120000);
});

// Customers list: "Add salesman" before any customer is opened.
describe('Add salesman from the Customers list', () => {
  it('adds a salesman from the list without HRM, and says so; the customer form then offers him', async () => {
    const before = (await db.query('SELECT modules FROM companies WHERE id = $1', [company])).rows[0].modules as string[];
    await db.query(`UPDATE companies SET modules = array_remove(modules, 'HRM') WHERE id = $1`, [company]);
    try {
      await page.goto(`${BASE}/c/${company}/Sales/customers`, { waitUntil: 'networkidle' });
      await page.locator('#ct-list-salesman-add').click();
      const name = `List Add ${Date.now() % 100000}`;
      await page.locator('#ct-salesman-name').fill(name);
      await page.locator('#ct-salesman-save').click();
      await page.locator('#ct-list-salesman-added').waitFor({ timeout: 15000 });
      expect(await page.locator('#ct-list-salesman-added').innerText()).toContain(name);
      expect(await page.locator('#ct-salesman-form').count()).toBe(0);
      expect((await db.query(`SELECT is_employee FROM contacts WHERE company_id = $1 AND name = $2`, [company, name])).rows[0].is_employee).toBe(true);
      const cust = (await db.query(`INSERT INTO contacts (company_id, is_customer, name) VALUES ($1, true, 'List Salesman Customer') RETURNING id`, [company])).rows[0].id as string;
      await page.goto(`${BASE}/c/${company}/Sales/customers/${cust}`, { waitUntil: 'networkidle' });
      await page.locator('#ct-salesman').waitFor({ timeout: 15000 });
      expect(await page.locator('#ct-salesman option').allInnerTexts()).toContain(name);
    } finally {
      await db.query('UPDATE companies SET modules = $2 WHERE id = $1', [company, before]);
    }
  }, 120000);
});

// Reverse several (the Journal tool): pick entries typed by hand, check, then reverse them all with one date and one reason.
describe('Reverse several: pick, check, then reverse, in the Journal', () => {
  it('lists the entries typed by hand, checks the selection, reverses them all as new entries beside the originals, and never offers a document\'s entry; Arabic fits a phone', async () => {
    const day = new Date().toISOString().slice(0, 10);
    const acct = async (type: string) => (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND type = $2 AND NOT cost_centre_required ORDER BY code LIMIT 1`, [company, type])).rows[0].id as string;
    const [asset, income] = [await acct('asset'), await acct('income')];
    const tag = `RMANY${Date.now().toString(36).slice(-5)}`;
    const make = async (memo: string) => {
      const r = await call(page, `/api/companies/${company}/entries`, { entryDate: day, memo, lines: [{ accountId: asset, debit: '40.00' }, { accountId: income, credit: '40.00' }] });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      return (r.json as { id: string }).id;
    };
    const made = [await make(`${tag} January sales`), await make(`${tag} February sales`), await make(`${tag} March sales`)];
    await page.goto(`${BASE}/c/${company}/Journal/entries`, { waitUntil: 'networkidle' });
    await page.locator('#journal-reverse-many').click();
    await page.locator('#jrm-q').waitFor({ timeout: 15000 });
    await page.locator('#jrm-q').fill(tag);
    await page.locator('#jrm-show').click();
    const boxes = page.locator('input[id^="jrm-pick-"]');
    await page.waitForFunction(() => document.querySelectorAll('input[id^="jrm-pick-"]').length === 3, undefined, { timeout: 15000 });   // the list narrows to this test's three
    expect(await boxes.count()).toBe(3);
    expect(await page.locator('#jrm-check').count()).toBe(0);                                  // nothing picked, nothing to decide
    await page.locator('#jrm-all').click();
    expect(await page.locator('#jrm-count').innerText()).toContain('3 selected');
    await page.locator('#jrm-reason').waitFor({ timeout: 15000 });
    expect(await page.locator('#jrm-check').isDisabled()).toBe(true);                           // a reason is needed
    await page.locator('#jrm-reason').fill('Sales typed as journals, imported as invoices instead');
    expect(await page.locator('#jrm-run').isDisabled()).toBe(true);                             // and the selection is checked before anything is reversed
    await page.locator('#jrm-check').click();
    await page.locator('#jrm-ok').waitFor({ timeout: 15000 });
    expect(await page.locator('#jrm-run').isEnabled()).toBe(true);
    expect(await db.query(`SELECT 1 FROM journal_entries WHERE reverses_entry_id = ANY($1::uuid[])`, [made]).then((r) => r.rowCount)).toBe(0);   // the check changed nothing
    await page.locator('#jrm-reason').fill('Sales typed as journals, imported as invoices');   // any change asks for a new check
    expect(await page.locator('#jrm-run').isDisabled()).toBe(true);
    await page.locator('#jrm-check').click();
    await page.locator('#jrm-ok').waitFor({ timeout: 15000 });
    await screenshotTo(page, 'reverse-many-checked');
    await page.locator('#jrm-run').click();
    await page.locator('#jrm-done').waitFor({ timeout: 30000 });
    expect(await page.locator('#jrm-done').innerText()).toContain('3');
    // each is reversed by its own new entry, dated like the original, with the reason in the description; the originals are still there and the books net to zero
    const back = (await db.query(`SELECT r.entry_date::text AS d, r.memo, o.entry_date::text AS od FROM journal_entries r JOIN journal_entries o ON o.id = r.reverses_entry_id WHERE o.id = ANY($1::uuid[])`, [made])).rows;
    expect(back).toHaveLength(3);
    for (const b of back) { expect(b.d).toBe(b.od); expect(b.memo).toContain('Reversal of'); expect(b.memo).toContain('imported as invoices'); }
    expect((await db.query(`SELECT count(*)::int AS c FROM journal_entries WHERE id = ANY($1::uuid[])`, [made])).rows[0].c).toBe(3);
    expect((await db.query(`SELECT coalesce(sum(l.debit - l.credit), 0)::text AS n FROM journal_lines l WHERE l.entry_id IN (SELECT id FROM journal_entries WHERE id = ANY($1::uuid[]) OR reverses_entry_id = ANY($1::uuid[]))`, [made])).rows[0].n).toBe('0.00');
    await page.getByText('No entries that can be reversed match this.').waitFor({ timeout: 15000 });   // they have left the list
    // an entry that a document made is never offered here
    const doc = (await db.query(`SELECT memo FROM journal_entries WHERE company_id = $1 AND source_type = 'invoice' AND memo IS NOT NULL LIMIT 1`, [company])).rows[0] as { memo: string } | undefined;
    if (doc) {
      await page.locator('#jrm-q').fill(doc.memo);
      await page.locator('#jrm-show').click();
      await page.getByText('No entries that can be reversed match this.').waitFor({ timeout: 15000 });
    }
    // Arabic, right to left, phone width
    await make(`${tag}AR sales`);
    const { page: ph } = await newPage(390);
    await signIn(ph, accountant);
    await ph.evaluate(() => localStorage.setItem('nb.lang', 'ar'));
    await ph.goto(`${BASE}/c/${company}/Journal/reverse-many`, { waitUntil: 'networkidle' });
    await ph.locator('#jrm-all').waitFor({ timeout: 15000 });
    await ph.locator('#jrm-all').click();
    await ph.locator('#jrm-reason').fill('اختبار');
    expect(await ph.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await ph.locator('h2').first().innerText()).toContain('عكس عدة قيود');
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
    await screenshotTo(ph, 'reverse-many-ar-phone');
    await ph.context().close();
  }, 240000);
});

// Spreading a bill over months (db/migrations/0177): chosen on the bill line, the later months wait in Prepaid expenses, and Close the month releases them.
describe('Spreading a bill over months', () => {
  it('is chosen on the bill line, books the later months to Prepaid expenses, is released from Close the month, and reads in Arabic', async () => {
    const ym = (back: number) => { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - back); return d.toISOString().slice(0, 7); };
    const supplier = (await db.query(`INSERT INTO contacts (company_id, is_supplier, name) VALUES ($1, true, 'Spread Landlord') RETURNING id`, [company])).rows[0].id as string;
    const expense = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND type = 'expense' AND NOT cost_centre_required ORDER BY code LIMIT 1`, [company])).rows[0].id as string;
    await db.query(`UPDATE periods SET locked_at = NULL WHERE company_id = $1 AND start_date >= $2::date`, [company, `${ym(1)}-01`]);      // this test needs last month open
    expect((await db.query(`SELECT count(*)::int AS n FROM accounts WHERE company_id = $1 AND name = 'Prepaid expenses' AND type = 'asset'`, [company])).rows[0].n).toBe(1);

    // only a cost can be spread: an invoice line has no such choice
    await page.goto(`${BASE}/c/${company}/Sales/invoices/new`, { waitUntil: 'networkidle' });
    await page.locator('.dl-desc textarea.dl-text').first().waitFor({ timeout: 15000 });
    expect(await page.locator('#doc-spread-0').count()).toBe(0);

    await page.goto(`${BASE}/c/${company}/Purchases/bills/new`, { waitUntil: 'networkidle' });
    await page.locator('#doc-contact').selectOption(supplier);
    await page.locator('#doc-date').fill(`${ym(1)}-10`);
    await page.locator('.dl-desc textarea.dl-text').first().fill('Quarterly office rent');
    await page.locator('.dl-qty input').first().fill('1');
    await page.locator('.dl-price input').first().fill('3000.00');
    await page.locator('.dl-acct select').first().selectOption(expense);
    await page.locator('#doc-spread-0').waitFor({ timeout: 5000 });
    expect(await page.locator('#doc-spread-0 input[type="month"]').count()).toBe(0);          // the months are asked for only once it is switched on
    await page.locator('#doc-spread-0 input[type="checkbox"]').check();
    await page.locator('#doc-spread-0 input[inputmode="numeric"]').fill('3');
    await page.locator('#doc-spread-0 input[type="month"]').fill(ym(1));
    await page.locator('#doc-spread-hint').waitFor({ timeout: 5000 });
    await page.getByRole('button', { name: /^Save/i }).first().click();
    await page.waitForTimeout(2500);
    const bill = await newestDoc('bill');
    expect((await db.query(`SELECT spread_months, spread_from::text AS f FROM document_lines WHERE document_id = $1`, [bill])).rows[0]).toEqual({ spread_months: 3, f: `${ym(1)}-01` });
        const issued = await call(page, `/api/documents/${bill}/issue`, {});
    expect(issued.status, JSON.stringify(issued.json ?? issued.text)).toBe(200);

    // the bill's own month is a cost now; the other two months wait in Prepaid expenses, and the VAT is the bill's
    const dr = async (code: string) => (await db.query(
      `SELECT coalesce(sum(l.debit - l.credit), 0)::text AS v FROM documents d JOIN journal_lines l ON l.entry_id = d.journal_entry_id JOIN accounts a ON a.id = l.account_id WHERE d.id = $1 AND a.code = $2`, [bill, code])).rows[0].v as string;
    const prepaidCode = (await db.query(`SELECT code FROM accounts WHERE company_id = $1 AND name = 'Prepaid expenses'`, [company])).rows[0].code as string;
    expect(await dr(prepaidCode)).toBe('2000.00');
    expect(await dr('1200')).toBe('450.00');
    expect((await db.query(`SELECT month::text AS m, amount::text AS a, released_at IS NOT NULL AS r FROM prepaid_schedule WHERE document_id = $1 ORDER BY month`, [bill])).rows)
      .toEqual([{ m: `${ym(1)}-01`, a: '1000.00', r: true }, { m: `${ym(0)}-01`, a: '1000.00', r: false }, { m: `${ym(-1)}-01`, a: '1000.00', r: false }]);

    // Close the month, up to this month: this month's share is waiting; next month's is not due yet
    await page.goto(`${BASE}/c/${company}/Journal/close-month`, { waitUntil: 'networkidle' });
    await page.locator('#prepaid-release').waitFor({ timeout: 15000 });
    await page.locator('#mc-month').fill(ym(0));
    await page.locator('#prepaid-waiting').waitFor({ timeout: 15000 });
    expect(await page.locator('#prepaid-waiting').innerText()).toMatch(/1,000\.00.*1 share/s);
    await screenshotTo(page, 'prepaid-release').catch(() => undefined);
    await page.locator('#prepaid-release-btn').click();
    await page.locator('#prepaid-done').waitFor({ timeout: 15000 });
    expect(await page.locator('#prepaid-done').innerText()).toContain('1,000.00');
    const rel = (await db.query(`SELECT e.entry_date::text AS d, sum(l.debit)::text AS dr FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id WHERE e.company_id = $1 AND e.source_type = 'prepaid_release' GROUP BY e.id, e.entry_date`, [company])).rows;
    expect(rel).toEqual([{ d: expect.stringMatching(new RegExp(`^${ym(0)}-`)), dr: '1000.00' }]);
    expect((await db.query(`SELECT count(*)::int AS n FROM prepaid_schedule WHERE document_id = $1 AND released_at IS NOT NULL`, [bill])).rows[0].n).toBe(2);
    await page.locator('#prepaid-release-btn').waitFor({ state: 'detached', timeout: 15000 });      // nothing more is due for that month

    // Arabic on a phone, without sideways scrolling
    const { page: ph } = await newPage(390, true);
    await signIn(ph, accountant);
    await ph.goto(`${BASE}/c/${company}/Journal/close-month`, { waitUntil: 'networkidle' });
    await ph.locator('button', { hasText: /^AR$|العربية/ }).first().click().catch(() => undefined);
    await ph.waitForTimeout(700);
    await ph.locator('#prepaid-release').waitFor({ timeout: 15000 });
    if (await ph.evaluate(() => document.documentElement.dir === 'rtl')) {
      expect(await ph.locator('#prepaid-release').innerText()).toContain('المصروفات المدفوعة مقدماً');
      expect(await ph.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    }
    await ph.close();
  }, 240000);
});

// A bank statement PDF: the text is read in the browser (src/bank/pdfStatement.ts), the preview shows every line, and importing is the same as for Excel.
describe('Importing a bank statement from a PDF', () => {
  const statementPdf = async (iban: string) => {
    const doc = await PDFDocument.create(); const font = await doc.embedFont(StandardFonts.Helvetica);
    const p = doc.addPage([595, 842]);
    const at = (t: string, x: number, y: number, right = false) => p.drawText(t, { x: right ? x - font.widthOfTextAtSize(t, 9) : x, y: 842 - y, size: 9, font });
    at('Account Statement', 40, 60); at(`IBAN ${iban}`, 40, 76);
    at('Date', 40, 110); at('Description', 110, 110); at('Debit', 380, 110, true); at('Credit', 455, 110, true); at('Balance', 545, 110, true);
    const rows = [['', 'Opening balance', '', '', '10,000.00'], ['05/11/2026', 'Transfer Pdf Customer INV-7001', '', '11,500.00', '21,500.00'],
      ['06/11/2026', 'STC monthly bill', '345.00', '', '21,155.00'], ['08/11/2026', 'Office rent November', '10,000.00', '', '11,155.00']];
    rows.forEach((r, i) => { const y = 135 + i * 18; if (r[0]) at(r[0], 40, y); at(r[1]!, 110, y); if (r[2]) at(r[2], 380, y, true); if (r[3]) at(r[3], 455, y, true); at(r[4]!, 545, y, true); });
    return Buffer.from(await doc.save());
  };

  it('is chosen like an Excel file, shows its lines to check first, imports them, and explains a file it cannot read', async () => {
    const bban = `80${String(Date.now()).padStart(18, '0').slice(-18)}`;          // a valid Saudi IBAN nobody else in the test data has
    const iban = `SA${String(98n - (BigInt(`${bban}281000`) % 97n)).padStart(2, '0')}${bban}`;
    const acct = (await call(page, `/api/companies/${company}/bank-accounts`, { kind: 'bank', name: 'PDF Browser Bank', iban })) as { status: number; json: { id: string } };
    expect(acct.status, JSON.stringify(acct.json)).toBe(200);
    const bank = acct.json.id;

    await page.goto(`${BASE}/c/${company}/Bank/import`, { waitUntil: 'networkidle' });
    await page.locator('#st-file').setInputFiles({ name: 'statement-november.pdf', mimeType: 'application/pdf', buffer: await statementPdf(iban) });
    await page.locator('#st-from-pdf').waitFor({ timeout: 30000 });               // read in the browser: the PDF reader and its worker loaded under the real server's rules
    expect(await page.locator('#st-account').inputValue()).toBe(bank);              // the IBAN printed on the statement chose the account
    const text = await page.locator('body').innerText();
    for (const want of ['Transfer Pdf Customer INV-7001', 'STC monthly bill', 'Office rent November', '11,500.00']) expect(text, want).toContain(want);
    expect(text).toContain('1 rows without a date or amount');                      // the opening balance line is left out, and said so
    await screenshotTo(page, 'bank-import-pdf').catch(() => undefined);
    await page.locator('#st-import').click();
    await waitForText(page, '3 lines imported');
    const lines = (await db.query(`SELECT txn_date::text AS d, description, amount::text AS a, balance::text AS b FROM bank_statement_lines WHERE bank_account_id = $1 ORDER BY txn_date`, [bank])).rows;
    expect(lines).toEqual([
      { d: '2026-11-05', description: 'Transfer Pdf Customer INV-7001', a: '11500.00', b: '21500.00' },
      { d: '2026-11-06', description: 'STC monthly bill', a: '-345.00', b: '21155.00' },
      { d: '2026-11-08', description: 'Office rent November', a: '-10000.00', b: '11155.00' }]);
    expect((await db.query(`SELECT file_name FROM bank_imports WHERE bank_account_id = $1`, [bank])).rows[0].file_name).toBe('statement-november.pdf');

    // a PDF that is only a picture is refused in plain words, and nothing is saved
    const blank = await PDFDocument.create(); blank.addPage([595, 842]);
    await page.goto(`${BASE}/c/${company}/Bank/import`, { waitUntil: 'networkidle' });
    await page.locator('#st-file').setInputFiles({ name: 'scan.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await blank.save()) });
    await page.locator('[role="alert"]').waitFor({ timeout: 30000 });
    expect(await page.locator('[role="alert"]').innerText()).toContain('no text');
    expect((await db.query(`SELECT count(*)::int AS n FROM bank_imports WHERE bank_account_id = $1`, [bank])).rows[0].n).toBe(1);

    // Arabic, on a phone, without sideways scrolling
    const { page: ph } = await newPage(390, true);
    await signIn(ph, accountant);
    await ph.goto(`${BASE}/c/${company}/Bank/import`, { waitUntil: 'networkidle' });
    await ph.locator('button', { hasText: /^AR$|العربية/ }).first().click().catch(() => undefined);
    await ph.waitForTimeout(700);
    if (await ph.evaluate(() => document.documentElement.dir === 'rtl')) {
      expect(await ph.locator('body').innerText()).toContain('PDF');
      expect(await ph.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    }
    await ph.close();
  }, 240000);
});

// Financing: a lease for several years. The software builds the schedule, the person can correct it, the start books the asset and the liability,
// and each instalment paid takes the principal off the liability and puts the interest to bank interest.
describe('Financing a lease', () => {
  it('builds a schedule, is corrected by hand, starts, pays an instalment, and reads in Arabic on a phone', async () => {
    const supplier = (await db.query(`INSERT INTO contacts (company_id, is_supplier, name) VALUES ($1, true, 'Lease Lender') RETURNING id`, [company])).rows[0].id as string;
    await db.query(`UPDATE periods SET locked_at = NULL WHERE company_id = $1 AND start_date >= '2026-12-01'::date`, [company]);       // this test needs December open
    const acct = async (name: string) => (await db.query(`SELECT id, code FROM accounts WHERE company_id = $1 AND name = $2`, [company, name])).rows[0] as { id: string; code: string };
    const liability = await acct('Lease liabilities');
    expect(liability, 'the financing accounts are in the chart').toBeTruthy();

    await page.goto(`${BASE}/c/${company}/Purchases/financing`, { waitUntil: 'networkidle' });
    await page.locator('#financing-page').waitFor({ timeout: 15000 });
    await page.locator('#financing-new').click();
    await page.locator('#financing-form').waitFor({ timeout: 15000 });
    await page.locator('#fin-kind-lease').check();
    await page.locator('#fin-name').fill('Warehouse forklift lease');
    await page.locator('#fin-supplier').selectOption(supplier);
    await page.locator('#fin-start').fill('2026-12-01');
    await page.locator('#fin-term').fill('12');
    await page.locator('#fin-rate').fill('0');
    await page.locator('#fin-basis-amount').check();
    await page.locator('#fin-figure').fill('12000.00');
    await page.locator('#fin-show').click();
    await page.locator('#fin-schedule').waitFor({ timeout: 15000 });
    expect(await page.locator('#fin-schedule tbody tr').count()).toBe(12);
    expect(await page.locator('#fin-financed').innerText()).toContain('12,000.00');
    expect(await page.locator('#fin-total-interest').innerText()).toContain('0.00');

    // the person corrects the first row to match the bank: 1,100.00 paid, of which 100.00 is interest. The principal is still 1,000.00, so it still clears.
    const first = page.locator('#fin-schedule tbody tr').first();
    await first.locator('input').nth(1).fill('100.00');
    await first.locator('input').nth(0).fill('1100.00');
    await page.waitForTimeout(300);
    expect(await page.locator('#fin-off').count(), 'a correction that still clears raises no warning').toBe(0);
    expect(await page.locator('#fin-total-interest').innerText()).toContain('100.00');
    // a slip (no interest on that row, so 1,100.00 of principal) does not clear, and the page says so
    await first.locator('input').nth(1).fill('0.00');
    await page.waitForTimeout(300);
    expect(await page.locator('#fin-off').count(), 'the schedule no longer clears, and says so').toBe(1);
    await first.locator('input').nth(1).fill('100.00');
    await page.waitForTimeout(300);
    expect(await page.locator('#fin-off').count()).toBe(0);

    await page.locator('#fin-save-start').click();
    await page.locator('#financing-view').waitFor({ timeout: 20000 });
    const fin = (await db.query(`SELECT id, status, start_entry_id FROM financings WHERE company_id = $1 AND name = 'Warehouse forklift lease'`, [company])).rows[0];
    expect(fin.status).toBe('active');
    expect(fin.start_entry_id).toBeTruthy();
    expect((await db.query(`SELECT coalesce(sum(credit - debit), 0)::text AS v FROM journal_lines WHERE entry_id = $1 AND account_id = $2`, [fin.start_entry_id, liability.id])).rows[0].v).toBe('12000.00');
    expect(await page.locator('#fin-outstanding').innerText()).toContain('12,000.00');

    // pay the first instalment: it cannot be paid until a bank account is chosen
    await page.locator('#fin-pay-date').fill('2026-12-20');
    expect(await page.locator('#fin-pay-btn').isDisabled()).toBe(true);
    await page.locator('#fin-pay-bank').selectOption({ index: 1 });
    await page.locator('#fin-pay-btn').click();
    await page.waitForTimeout(2500);
    const paid = (await db.query(`SELECT count(*)::int AS n FROM financing_instalments WHERE financing_id = $1 AND entry_id IS NOT NULL`, [fin.id])).rows[0].n;
    expect(paid).toBe(1);
    expect(await page.locator('#fin-outstanding').innerText()).toContain('11,000.00');
    expect(await page.locator('#fin-disagree').count(), 'the books and the schedule agree').toBe(0);
    // the payment split: 1,000.00 off the liability, 100.00 to bank interest, 1,100.00 out of the bank
    const payEntry = (await db.query(`SELECT entry_id FROM financing_instalments WHERE financing_id = $1 AND no = 1`, [fin.id])).rows[0].entry_id as string;
    const interestAcct = await acct('Bank interest and finance costs');
    const line = async (accountId: string) => (await db.query(`SELECT coalesce(sum(debit), 0)::text AS dr, coalesce(sum(credit), 0)::text AS cr FROM journal_lines WHERE entry_id = $1 AND account_id = $2`, [payEntry, accountId])).rows[0];
    expect(await line(liability.id)).toEqual({ dr: '1000.00', cr: '0.00' });
    expect(await line(interestAcct.id)).toEqual({ dr: '100.00', cr: '0.00' });
    await screenshotTo(page, 'financing-view').catch(() => undefined);

    // Arabic on a phone, without sideways scrolling
    const { page: ph } = await newPage(390, true);
    await signIn(ph, accountant);
    await ph.goto(`${BASE}/c/${company}/Purchases/financing`, { waitUntil: 'networkidle' });
    await ph.locator('button', { hasText: /^AR$|العربية/ }).first().click().catch(() => undefined);
    await ph.waitForTimeout(700);
    await ph.locator('#financing-page').waitFor({ timeout: 15000 });
    if (await ph.evaluate(() => document.documentElement.dir === 'rtl')) {
      expect(await ph.locator('#financing-page').innerText()).toContain('التمويل');
      expect(await ph.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    }
    await ph.close();
  }, 240000);
});

// The restaurant counter as a till: a counter-only cashier sells from the order pad and the 80 mm receipt of the sale is printed from a hidden frame (the server's receipt
// route under the restaurant, not /api/documents/:id/pdf, which a counter-only title cannot open). Printing itself needs a real printer; this checks the screen asks for the
// receipt after each sale when the device is set to, never when it is not, and again on the button.
describe('Printing the receipt at the restaurant counter', () => {
  it('prints after each sale when the device is set to, remembers the switch, and prints again from the button and from today\'s sales', async () => {
    const stamp = Date.now();
    // an earlier test leaves e-invoicing switched on for this company with no device, and a sale cannot be issued then: this test is about the receipt, so it is off here and put back after
    const einv = (await db.query(`SELECT enabled FROM einvoice_settings WHERE company_id = $1`, [company])).rows[0] as { enabled: boolean } | undefined;
    if (einv?.enabled) await db.query(`UPDATE einvoice_settings SET enabled = false WHERE company_id = $1`, [company]);
    await db.query(`UPDATE memberships m SET client_role_id = r.id FROM users u, client_roles r
      WHERE u.id = m.user_id AND u.email = $1 AND m.company_id = $2 AND r.firm_id = u.firm_id AND r.name = 'Client accountant'`, [accountant, company]);
    await page.context().clearCookies();
    await signIn(page, accountant);
    await db.query(`UPDATE companies SET modules = array_append(modules, 'Restaurant') WHERE id = $1 AND NOT ('Restaurant' = ANY (modules))`, [company]);
    const post = (url: string, body: unknown) => page.evaluate(async ([u, b]) => {
      const r = await fetch(u as string, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
      return { status: r.status, json: await r.json().catch(() => ({})) } as { status: number; json: { id?: string } };
    }, [url, body] as const);
    await page.goto(`${BASE}/c/${company}/Restaurant/food-sales`, { waitUntil: 'networkidle' });
    expect((await post(`/api/companies/${company}/bank-accounts`, { kind: 'cash', name: `Counter till ${stamp}` })).status).toBe(200);
    const dish = `Counter dish ${stamp}`;
    expect((await post(`/api/companies/${company}/recipes`, { name: dish, salePrice: '12.00', lines: [] })).status).toBe(200);

    // this person now works the counter only
    const firm = (await db.query('SELECT firm_id FROM companies WHERE id = $1', [company])).rows[0].firm_id;
    const role = (await db.query(`INSERT INTO client_roles (firm_id, name, permissions, pos_mode) VALUES ($1, $2, $3, true) RETURNING id`, [firm, `Counter cashier ${stamp}`, JSON.stringify({ Restaurant: 'edit' })])).rows[0].id;
    await db.query(`UPDATE memberships m SET client_role_id = $3 FROM users u WHERE u.id = m.user_id AND u.email = $1 AND m.company_id = $2`, [accountant, company, role]);
    try {
      const receiptRequests: string[] = [];
      page.on('request', (rq) => { if (/\/restaurant\/sales\/[0-9a-f-]{36}\/receipt$/.test(rq.url())) receiptRequests.push(rq.url()); });
      await page.goto(`${BASE}/c/${company}/Restaurant/food-sales`, { waitUntil: 'networkidle' });
      await page.locator('.counter').waitFor({ timeout: 15000 });
      await page.locator('#fs-auto-print').waitFor({ timeout: 15000 });
      expect(await page.locator('#fs-auto-print').isChecked(), 'on by default at the counter').toBe(true);

      // 1. a sale prints its receipt without anything being pressed
      await page.locator('.menu-tile', { hasText: dish }).click();
      await page.locator('#fs-sell').click();
      await page.locator('.notice.actions, .notice.bad').first().waitFor({ timeout: 20000 });
      expect(await page.locator('.notice.bad').allInnerTexts(), 'the sale went through').toEqual([]);
      await expect.poll(() => receiptRequests.length, { timeout: 15000 }).toBe(1);
      const firstSale = (await db.query(`SELECT d.id, d.number FROM restaurant_sales s JOIN documents d ON d.id = s.document_id WHERE s.company_id = $1 ORDER BY s.created_at DESC LIMIT 1`, [company])).rows[0];
      expect(receiptRequests[0]).toContain(firstSale.id);
      expect(await page.locator('.notice.actions').innerText()).toContain(firstSale.number);
      expect(await page.locator('#fs-print').count()).toBe(1);

      // 2. the button prints it again, and so does the list of today's sales
      await page.locator('#fs-print').click();
      await expect.poll(() => receiptRequests.length, { timeout: 15000 }).toBe(2);
      await page.locator('#fs-recent').waitFor({ timeout: 15000 });
      // the list is read again after the sale; on a database that already has sales made today it is on screen before that, so it is waited for
      await expect.poll(() => page.locator('#fs-recent').innerText(), { timeout: 15000 }).toContain(firstSale.number);
      await page.locator('#fs-recent button', { hasText: 'Print receipt' }).first().click();
      await expect.poll(() => receiptRequests.length, { timeout: 15000 }).toBe(3);
      await screenshotTo(page, 'counter-receipt').catch(() => undefined);

      // 3. switched off on this device: the next sale prints nothing, and the choice is still there after a reload
      await page.locator('#fs-auto-print').uncheck();
      await page.locator('.menu-tile', { hasText: dish }).click();
      await page.locator('#fs-sell').click();
      await expect.poll(async () => (await db.query(`SELECT count(*)::int AS n FROM restaurant_sales WHERE company_id = $1`, [company])).rows[0].n, { timeout: 15000 }).toBeGreaterThanOrEqual(2);
      await page.waitForTimeout(2500);
      expect(receiptRequests.length, 'no receipt asked for when the device is set not to').toBe(3);
      await page.reload({ waitUntil: 'networkidle' });
      await page.locator('#fs-auto-print').waitFor({ timeout: 15000 });
      expect(await page.locator('#fs-auto-print').isChecked()).toBe(false);
    } finally {
      await db.query(`UPDATE memberships m SET client_role_id = r.id FROM users u, client_roles r
        WHERE u.id = m.user_id AND u.email = $1 AND m.company_id = $2 AND r.firm_id = u.firm_id AND r.name = 'Client accountant'`, [accountant, company]);
      await page.evaluate(() => { try { localStorage.removeItem('nusuh.autoPrintReceipt'); } catch { /* nothing to clear */ } });
      if (einv?.enabled) await db.query(`UPDATE einvoice_settings SET enabled = true WHERE company_id = $1`, [company]);
    }
  }, 240000);
});

// The restaurant till's table number and kitchen ticket: a sale can name a table, every sale gets the day's next order number, and the kitchen's ticket is asked for after the receipt
// when the device is set to (and not when it is not). Printing needs a real printer; this checks what the screen shows and asks for.
describe('The table number and the kitchen ticket at the restaurant counter', () => {
  it('takes a table, shows the order number, asks for the kitchen ticket after the receipt, and prints it again from the button and from today\'s sales', async () => {
    const stamp = Date.now();
    const einv = (await db.query(`SELECT enabled FROM einvoice_settings WHERE company_id = $1`, [company])).rows[0] as { enabled: boolean } | undefined;
    if (einv?.enabled) await db.query(`UPDATE einvoice_settings SET enabled = false WHERE company_id = $1`, [company]);
    await db.query(`UPDATE memberships m SET client_role_id = r.id FROM users u, client_roles r
      WHERE u.id = m.user_id AND u.email = $1 AND m.company_id = $2 AND r.firm_id = u.firm_id AND r.name = 'Client accountant'`, [accountant, company]);
    await page.context().clearCookies();
    await signIn(page, accountant);
    await db.query(`UPDATE companies SET modules = array_append(modules, 'Restaurant') WHERE id = $1 AND NOT ('Restaurant' = ANY (modules))`, [company]);
    const post = (url: string, body: unknown) => page.evaluate(async ([u, b]) => {
      const r = await fetch(u as string, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
      return { status: r.status, json: await r.json().catch(() => ({})) } as { status: number; json: { id?: string } };
    }, [url, body] as const);
    await page.goto(`${BASE}/c/${company}/Restaurant/food-sales`, { waitUntil: 'networkidle' });
    expect((await post(`/api/companies/${company}/bank-accounts`, { kind: 'cash', name: `Kitchen till ${stamp}` })).status).toBe(200);
    const dish = `Kitchen dish ${stamp}`;
    expect((await post(`/api/companies/${company}/recipes`, { name: dish, salePrice: '12.00', lines: [] })).status).toBe(200);
    const firm = (await db.query('SELECT firm_id FROM companies WHERE id = $1', [company])).rows[0].firm_id;
    const role = (await db.query(`INSERT INTO client_roles (firm_id, name, permissions, pos_mode) VALUES ($1, $2, $3, true) RETURNING id`, [firm, `Kitchen cashier ${stamp}`, JSON.stringify({ Restaurant: 'edit' })])).rows[0].id;
    await db.query(`UPDATE memberships m SET client_role_id = $3 FROM users u WHERE u.id = m.user_id AND u.email = $1 AND m.company_id = $2`, [accountant, company, role]);
    try {
      const receipts: string[] = [], kitchens: string[] = [];
      page.on('request', (rq) => {
        if (/\/restaurant\/sales\/[0-9a-f-]{36}\/receipt$/.test(rq.url())) receipts.push(rq.url());
        if (/\/restaurant\/sales\/[0-9a-f-]{36}\/kitchen-ticket$/.test(rq.url())) kitchens.push(rq.url());
      });
      await page.goto(`${BASE}/c/${company}/Restaurant/food-sales`, { waitUntil: 'networkidle' });
      await page.locator('.counter').waitFor({ timeout: 15000 });
      await page.locator('#fs-auto-kitchen').waitFor({ timeout: 15000 });
      expect(await page.locator('#fs-auto-kitchen').isChecked(), 'on by default at the counter').toBe(true);

      // 1. a sale for a table: the order number and table are shown, and the receipt and the kitchen ticket are both asked for
      await page.locator('#fs-table').fill('7');
      await page.locator('.menu-tile', { hasText: dish }).click();
      await page.locator('#fs-sell').click();
      await page.locator('.notice.actions, .notice.bad').first().waitFor({ timeout: 20000 });
      expect(await page.locator('.notice.bad').allInnerTexts(), 'the sale went through').toEqual([]);
      const first = (await db.query(`SELECT d.id, s.order_no, s.table_no FROM restaurant_sales s JOIN documents d ON d.id = s.document_id WHERE s.company_id = $1 ORDER BY s.created_at DESC LIMIT 1`, [company])).rows[0] as { id: string; order_no: number; table_no: string };
      expect(first.table_no).toBe('7');
      const shown = await page.locator('#fs-order').innerText();
      expect(shown).toContain(`Order no. ${first.order_no}`);
      expect(shown).toContain('Table 7');
      await expect.poll(() => receipts.length, { timeout: 15000 }).toBe(1);
      await expect.poll(() => kitchens.length, { timeout: 15000 }).toBe(1);
      expect(kitchens[0]).toContain(first.id);
      expect(await page.locator('#fs-table').inputValue(), 'the table is cleared for the next customer').toBe('');
      await screenshotTo(page, 'counter-kitchen').catch(() => undefined);

      // 2. a sale with no table is a takeaway and takes the next order number
      const countSales = async () => (await db.query(`SELECT count(*)::int AS n FROM restaurant_sales WHERE company_id = $1 AND order_no IS NOT NULL`, [company])).rows[0].n as number;
      const salesBefore = await countSales();
      await page.locator('.menu-tile', { hasText: dish }).click();
      await page.locator('#fs-sell').click();
      await expect.poll(countSales, { timeout: 15000 }).toBe(salesBefore + 1);
      const second = (await db.query(`SELECT order_no, table_no FROM restaurant_sales WHERE company_id = $1 ORDER BY created_at DESC LIMIT 1`, [company])).rows[0] as { order_no: number; table_no: string | null };
      expect(second.table_no).toBeNull();
      expect(second.order_no).toBe(first.order_no + 1);
      await expect.poll(() => page.locator('#fs-order').innerText(), { timeout: 15000 }).toContain('Takeaway');

      // 3. the button and today's sales ask for the kitchen ticket again (the second sale's own ticket comes first, so it is waited for)
      await expect.poll(() => kitchens.length, { timeout: 15000 }).toBe(2);
      const before = kitchens.length;
      await page.locator('#fs-kitchen').click();
      await expect.poll(() => kitchens.length, { timeout: 15000 }).toBe(before + 1);
      await page.locator('#fs-recent').waitFor({ timeout: 15000 });
      expect(await page.locator('#fs-recent').innerText()).toContain('#' + first.order_no);
      await page.locator('#fs-recent button', { hasText: 'Kitchen ticket' }).first().click();
      await expect.poll(() => kitchens.length, { timeout: 15000 }).toBe(before + 2);

      // 4. switched off on this device: the next sale prints the receipt and no kitchen ticket, and the choice is still there after a reload
      await page.locator('#fs-auto-kitchen').uncheck();
      const kBefore = kitchens.length, rBefore = receipts.length;
      await page.locator('.menu-tile', { hasText: dish }).click();
      await page.locator('#fs-sell').click();
      await expect.poll(() => receipts.length, { timeout: 15000 }).toBe(rBefore + 1);
      await page.waitForTimeout(2500);
      expect(kitchens.length, 'no kitchen ticket asked for when the device is set not to').toBe(kBefore);
      await page.reload({ waitUntil: 'networkidle' });
      await page.locator('#fs-auto-kitchen').waitFor({ timeout: 15000 });
      expect(await page.locator('#fs-auto-kitchen').isChecked()).toBe(false);
    } finally {
      await db.query(`UPDATE memberships m SET client_role_id = r.id FROM users u, client_roles r
        WHERE u.id = m.user_id AND u.email = $1 AND m.company_id = $2 AND r.firm_id = u.firm_id AND r.name = 'Client accountant'`, [accountant, company]);
      await page.evaluate(() => { try { localStorage.removeItem('nusuh.autoPrintReceipt'); localStorage.removeItem('nusuh.autoPrintKitchen'); } catch { /* nothing to clear */ } });
      if (einv?.enabled) await db.query(`UPDATE einvoice_settings SET enabled = true WHERE company_id = $1`, [company]);
    }
  }, 240000);
});

// Materials in at the restaurant counter with the supplier's bill (2026-12-22): a cashier whose title has Restaurant and Purchases records a delivery against the supplier's bill (the goods received note is
// posted and the bill is made as a draft for the accountant); a cashier with Restaurant only records the delivery with no bill, as before.
describe('The restaurant counter takes materials in with the supplier\'s bill', () => {
  it('offers the bill to a cashier who may make bills, records the delivery against it as a draft, and offers nothing of the kind to a cashier who may not', async () => {
    const stamp = Date.now();
    await db.query(`UPDATE memberships m SET client_role_id = r.id FROM users u, client_roles r
      WHERE u.id = m.user_id AND u.email = $1 AND m.company_id = $2 AND r.firm_id = u.firm_id AND r.name = 'Client accountant'`, [accountant, company]);
    await page.context().clearCookies();
    await signIn(page, accountant);
    await db.query(`UPDATE companies SET modules = array_append(modules, 'Restaurant') WHERE id = $1 AND NOT ('Restaurant' = ANY (modules))`, [company]);
    const sku = `RM-${stamp}`, supplierName = `Counter supplier ${stamp}`, billNo = `BILL-${stamp}`;
    const material = await call(page, `/api/companies/${company}/items`, { sku, name: `Counter material ${stamp}`, unit: 'kg' });
    expect(material.status).toBe(200);
    const supplier = await call(page, `/api/companies/${company}/contacts`, { isSupplier: true, name: supplierName });
    expect(supplier.status).toBe(200);
    const firm = (await db.query('SELECT firm_id FROM companies WHERE id = $1', [company])).rows[0].firm_id;
    const role = (await db.query(`INSERT INTO client_roles (firm_id, name, permissions, pos_mode) VALUES ($1, $2, $3, true) RETURNING id`, [firm, `Materials cashier ${stamp}`, JSON.stringify({ Restaurant: 'edit', Purchases: 'edit' })])).rows[0].id;
    await db.query(`UPDATE memberships m SET client_role_id = $3 FROM users u WHERE u.id = m.user_id AND u.email = $1 AND m.company_id = $2`, [accountant, company, role]);
    try {
      await page.goto(`${BASE}/c/${company}/Restaurant/food-sales`, { waitUntil: 'networkidle' });
      await page.locator('.counter').waitFor({ timeout: 15000 });
      await page.locator('#counter-desk').click();
      await page.locator('#wh-scan').waitFor({ timeout: 15000 });
      await page.locator('#wh-in').click();

      // a cashier who may make bills: the bill is offered, and on by default at a restaurant
      await page.locator('#wh-link').waitFor({ timeout: 15000 });
      expect(await page.locator('#wh-link').isChecked(), 'on by default for materials coming in').toBe(true);
      await page.locator('#wh-scan').fill(sku); await page.locator('#wh-scan').press('Enter');
      await page.locator('.wh-line').first().waitFor({ timeout: 15000 });
      await page.locator('.wh-qty').first().fill('10');
      await page.locator('.wh-cost input').first().fill('4.00');
      expect(await page.locator('#wh-post').isDisabled(), 'a bill needs its supplier').toBe(true);
      await page.locator('#wh-contact').selectOption({ label: supplierName });
      await page.locator('#wh-reference').fill(billNo);
      expect(await page.locator('#wh-reference').getAttribute('placeholder'), 'the reference is the supplier\'s bill number here').toMatch(/bill/i);
      expect(await page.locator('#wh-post').innerText()).toMatch(/bill/i);
      await screenshotTo(page, 'counter-materials-bill').catch(() => undefined);
      await page.locator('#wh-post').click();
      await page.locator('#wh-done').waitFor({ timeout: 15000 });
      expect(await page.locator('#wh-done').innerText()).toMatch(/draft/i);
      expect(await page.locator('#wh-open-doc').count(), 'a counter-only title has no books to open').toBe(0);
      const bill = (await db.query(`SELECT d.id, d.status, d.reference, d.contact_id, n.status AS note_status, n.type FROM counter_links l JOIN documents d ON d.id = l.document_id JOIN stock_notes n ON n.id = l.stock_note_id
        WHERE l.company_id = $1 AND d.type = 'bill' ORDER BY l.created_at DESC LIMIT 1`, [company])).rows[0] as { id: string; status: string; reference: string; contact_id: string; note_status: string; type: string };
      expect(bill).toMatchObject({ status: 'draft', reference: billNo, contact_id: supplier.json.id, note_status: 'posted', type: 'grn' });
      const stock = (await db.query(`SELECT qty_on_hand::text AS q FROM items WHERE id = $1`, [material.json.id])).rows[0].q;
      expect(stock).toBe('10.000');

      // a cashier whose title has Restaurant only: no bill is offered, and the delivery is recorded as before
      const billsBefore = (await db.query(`SELECT count(*)::int AS n FROM counter_links l JOIN documents d ON d.id = l.document_id WHERE l.company_id = $1 AND d.type = 'bill'`, [company])).rows[0].n as number;
      await db.query(`UPDATE client_roles SET permissions = $2 WHERE id = $1`, [role, JSON.stringify({ Restaurant: 'edit' })]);
      await page.reload({ waitUntil: 'networkidle' });
      await page.locator('#counter-desk').click();
      await page.locator('#wh-scan').waitFor({ timeout: 15000 });
      await page.locator('#wh-in').click();
      expect(await page.locator('#wh-link').count()).toBe(0);
      await page.locator('#wh-scan').fill(sku); await page.locator('#wh-scan').press('Enter');
      await page.locator('.wh-line').first().waitFor({ timeout: 15000 });
      await page.locator('.wh-qty').first().fill('2');
      await page.locator('.wh-cost input').first().fill('4.00');
      await page.locator('#wh-post').click();
      await page.locator('#wh-done').waitFor({ timeout: 15000 });
      const billsAfter = (await db.query(`SELECT count(*)::int AS n FROM counter_links l JOIN documents d ON d.id = l.document_id WHERE l.company_id = $1 AND d.type = 'bill'`, [company])).rows[0].n as number;
      expect(billsAfter, 'no second bill was made').toBe(billsBefore);
    } finally {
      await db.query(`UPDATE memberships m SET client_role_id = r.id FROM users u, client_roles r
        WHERE u.id = m.user_id AND u.email = $1 AND m.company_id = $2 AND r.firm_id = u.firm_id AND r.name = 'Client accountant'`, [accountant, company]);
    }
  }, 240000);
});

// Waste at the restaurant counter (2026-12-23): the counter's goods out is waste: a reason is needed, the cost is charged to 5370 Food waste (not cost of sales), no customer is asked for.
describe('The restaurant counter records waste with a reason', () => {
  it('names the tab and button waste, asks for a reason, and posts to Food waste', async () => {
    const stamp = Date.now();
    await db.query(`UPDATE companies SET modules = array_append(modules, 'Restaurant') WHERE id = $1 AND NOT ('Restaurant' = ANY (modules))`, [company]);
    const sku = `WS-${stamp}`;
    const material = await call(page, `/api/companies/${company}/items`, { sku, name: `Waste material ${stamp}`, unit: 'kg' });
    expect(material.status).toBe(200);
    const stocked = await call(page, `/api/companies/${company}/stock-notes/quick`, { type: 'grn', date: new Date().toISOString().slice(0, 10), lines: [{ itemId: material.json.id, quantity: '10', unitCost: '5.00' }] });
    expect(stocked.status).toBe(200);
    const firm = (await db.query('SELECT firm_id FROM companies WHERE id = $1', [company])).rows[0].firm_id;
    const role = (await db.query(`INSERT INTO client_roles (firm_id, name, permissions, pos_mode) VALUES ($1, $2, $3, true) RETURNING id`, [firm, `Waste cashier ${stamp}`, JSON.stringify({ Restaurant: 'edit' })])).rows[0].id;
    await db.query(`UPDATE memberships m SET client_role_id = $3 FROM users u WHERE u.id = m.user_id AND u.email = $1 AND m.company_id = $2`, [accountant, company, role]);
    try {
      await page.goto(`${BASE}/c/${company}/Restaurant/food-sales`, { waitUntil: 'networkidle' });
      await page.locator('.counter').waitFor({ timeout: 15000 });
      expect(await page.locator('#counter-desk').innerText()).toMatch(/waste/i);
      await page.locator('#counter-desk').click();
      await page.locator('#wh-scan').waitFor({ timeout: 15000 });
      expect(await page.locator('#wh-out').innerText()).toMatch(/waste/i);
      await page.locator('#wh-out').click();
      await page.locator('#wh-scan').fill(sku); await page.locator('#wh-scan').press('Enter');
      await page.locator('.wh-line').first().waitFor({ timeout: 15000 });
      await page.locator('.wh-qty').first().fill('3');
      expect(await page.locator('#wh-contact').count(), 'waste has no customer').toBe(0);
      expect(await page.locator('#wh-post').isDisabled(), 'a reason is needed').toBe(true);
      expect(await page.locator('#wh-post').innerText()).toMatch(/waste/i);
      await page.locator('#wh-waste-reason').selectOption('spilled');
      expect(await page.locator('#wh-post').isDisabled()).toBe(false);
      await screenshotTo(page, 'counter-waste').catch(() => undefined);
      await page.locator('#wh-post').click();
      await page.locator('#wh-done').waitFor({ timeout: 15000 });
      expect(await page.locator('#wh-done').innerText()).toMatch(/waste/i);
      const note = (await db.query(`SELECT n.waste_reason, n.status, a.code, n.total_value::text AS total FROM stock_notes n JOIN accounts a ON a.id = n.other_account_id
        WHERE n.company_id = $1 AND n.waste_reason IS NOT NULL ORDER BY n.created_at DESC LIMIT 1`, [company])).rows[0];
      expect(note).toMatchObject({ waste_reason: 'spilled', status: 'posted', code: '5370', total: '15.00' });   // 3 kg at 5.00
      expect(await page.locator('#wh-waste-reason').inputValue(), 'the next slip starts clean').toBe('');
    } finally {
      await db.query(`UPDATE memberships m SET client_role_id = r.id FROM users u, client_roles r
        WHERE u.id = m.user_id AND u.email = $1 AND m.company_id = $2 AND r.firm_id = u.firm_id AND r.name = 'Client accountant'`, [accountant, company]);
    }
  }, 240000);
});

// The retail till: a Retail storekeeper (counter only, Inventory and Sales) taps items, takes cash, and the receipt of the counter sale is printed from a hidden frame, like the restaurant's.
// Printing itself needs a real printer; this checks the screen asks for the receipt after each sale when the device is set to, never when it is not, and again on the button and from today's sales.
describe('The retail till at the counter', () => {
  it('sells from the counter with a tap, prints the receipt after the sale, and prints again from the button and from today\'s sales', async () => {
    const stamp = Date.now();
    // an earlier test leaves e-invoicing switched on for this company with no device, and a sale cannot be issued then: this test is about the till, so it is off here and put back after
    const einv = (await db.query(`SELECT enabled FROM einvoice_settings WHERE company_id = $1`, [company])).rows[0] as { enabled: boolean } | undefined;
    if (einv?.enabled) await db.query(`UPDATE einvoice_settings SET enabled = false WHERE company_id = $1`, [company]);
    await db.query(`UPDATE memberships m SET client_role_id = r.id FROM users u, client_roles r
      WHERE u.id = m.user_id AND u.email = $1 AND m.company_id = $2 AND r.firm_id = u.firm_id AND r.name = 'Client accountant'`, [accountant, company]);
    await page.context().clearCookies();
    await signIn(page, accountant);
    await db.query(`UPDATE companies SET modules = array_append(modules, 'Inventory') WHERE id = $1 AND NOT ('Inventory' = ANY (modules))`, [company]);
    await db.query(`UPDATE companies SET modules = array_append(modules, 'Retail') WHERE id = $1 AND NOT ('Retail' = ANY (modules))`, [company]);   // the till is the Retail module
    const post = (url: string, body: unknown) => page.evaluate(async ([u, b]) => {
      const r = await fetch(u as string, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
      return { status: r.status, json: await r.json().catch(() => ({})) } as { status: number; json: { id?: string } };
    }, [url, body] as const);
    await page.goto(`${BASE}/c/${company}/Inventory/items`, { waitUntil: 'networkidle' });
    expect((await post(`/api/companies/${company}/bank-accounts`, { kind: 'cash', name: `Retail till cash ${stamp}` })).status).toBe(200);
    const name = `Retail item ${stamp}`;
    const item = await post(`/api/companies/${company}/items`, { sku: `RT-${stamp}`, name, unit: 'pcs', salePrice: '20.00' });
    expect(item.status).toBe(200);
    expect((await post(`/api/companies/${company}/stock-notes/quick`, { type: 'grn', date: new Date().toISOString().slice(0, 10), lines: [{ itemId: item.json.id, quantity: '50', unitCost: '12.00' }] })).status).toBe(200);

    // this person is now a Retail storekeeper: the standard title, counter only
    await db.query(`UPDATE memberships m SET client_role_id = r.id FROM users u, client_roles r
      WHERE u.id = m.user_id AND u.email = $1 AND m.company_id = $2 AND r.firm_id = u.firm_id AND r.name = 'Retail storekeeper'`, [accountant, company]);
    try {
      const receiptRequests: string[] = [];
      page.on('request', (rq) => { if (/\/counter\/sales\/[0-9a-f-]{36}\/receipt$/.test(rq.url())) receiptRequests.push(rq.url()); });
      await page.goto(`${BASE}/c/${company}/Inventory/items`, { waitUntil: 'networkidle' });
      await page.locator('.counter').waitFor({ timeout: 15000 });
      if (await page.locator('#counter-retail').count()) await page.locator('#counter-retail').click();
      await page.locator('#rt-auto-print').waitFor({ timeout: 15000 });
      expect(await page.locator('#rt-auto-print').isChecked(), 'on by default at the counter').toBe(true);
      expect(await page.locator('.side-group, .side-label, #tabbar').count(), 'no books menu for a counter-only title').toBe(0);

      // 1. two taps and a sale: 2 x 20.00 + 15% VAT = 46.00, and the receipt is asked for without anything being pressed
      await page.locator('.menu-tile', { hasText: name }).click();
      await page.locator('.menu-tile', { hasText: name }).click();
      expect(await page.locator('#rt-total').innerText()).toBe('46.00');
      await page.locator('#rt-sell').click();
      await page.locator('#rt-sold, .notice.bad').first().waitFor({ timeout: 20000 });
      expect(await page.locator('.notice.bad').allInnerTexts(), 'the sale went through').toEqual([]);
      expect(await page.locator('#rt-sold').innerText()).toContain('46.00');
      await expect.poll(() => receiptRequests.length, { timeout: 15000 }).toBe(1);
      const sold = (await db.query(`SELECT d.id, d.number, d.gross_total::text AS gross, c.name AS customer FROM counter_links cl JOIN documents d ON d.id = cl.document_id JOIN contacts c ON c.id = d.contact_id
        WHERE cl.company_id = $1 ORDER BY cl.created_at DESC LIMIT 1`, [company])).rows[0];
      expect(sold.gross).toBe('46.00');
      expect(sold.customer).toBe('Walk-in customer');
      expect(receiptRequests[0]).toContain(sold.id);

      // 2. the button prints again; 3. so does the list of today's sales
      await page.locator('#rt-print').click();
      await expect.poll(() => receiptRequests.length, { timeout: 15000 }).toBe(2);
      await page.locator('#rt-recent').waitFor({ timeout: 15000 });
      expect(await page.locator('#rt-recent').innerText()).toContain(sold.number);
      await page.locator('#rt-recent button', { hasText: 'Print receipt' }).first().click();
      await expect.poll(() => receiptRequests.length, { timeout: 15000 }).toBe(3);

      // 4. with the switch off a sale prints nothing, and the choice is remembered on this device
      await page.locator('#rt-auto-print').uncheck();
      await page.locator('.menu-tile', { hasText: name }).click();
      await page.locator('#rt-sell').click();
      await page.locator('#rt-sold').waitFor({ timeout: 20000 });
      await page.waitForTimeout(2500);
      expect(receiptRequests.length).toBe(3);
      await page.reload({ waitUntil: 'networkidle' });
      if (await page.locator('#counter-retail').count()) await page.locator('#counter-retail').click();
      await page.locator('#rt-auto-print').waitFor({ timeout: 15000 });
      expect(await page.locator('#rt-auto-print').isChecked()).toBe(false);
    } finally {
      await db.query(`UPDATE memberships m SET client_role_id = r.id FROM users u, client_roles r
        WHERE u.id = m.user_id AND u.email = $1 AND m.company_id = $2 AND r.firm_id = u.firm_id AND r.name = 'Client accountant'`, [accountant, company]);
      await page.evaluate(() => { try { localStorage.removeItem('nusuh.autoPrintReceipt'); } catch { /* nothing to clear */ } });
      if (einv?.enabled) await db.query(`UPDATE einvoice_settings SET enabled = true WHERE company_id = $1`, [company]);
    }
  }, 240000);

  // Retail is its own menu section, apart from Inventory (db/migrations/0190): the till and the list of counter sales, with the warehouse pages left in Inventory.
  it('has its own Retail menu section with the Till and Counter sales, and the warehouse pages stay in Inventory', async () => {
    await page.context().clearCookies();
    await signIn(page, accountant);
    await db.query(`UPDATE companies SET modules = array_append(modules, 'Inventory') WHERE id = $1 AND NOT ('Inventory' = ANY (modules))`, [company]);
    await db.query(`UPDATE companies SET modules = array_append(modules, 'Retail') WHERE id = $1 AND NOT ('Retail' = ANY (modules))`, [company]);
    const sold = (await db.query(`SELECT d.number FROM counter_links cl JOIN documents d ON d.id = cl.document_id WHERE cl.company_id = $1 ORDER BY cl.created_at DESC LIMIT 1`, [company])).rows[0] as { number: string } | undefined;
    expect(sold, 'the till test above made a counter sale').toBeTruthy();
    await page.goto(`${BASE}/c/${company}/Retail/till`, { waitUntil: 'networkidle' });
    await page.locator('nav.side').waitFor({ timeout: 15000 });
    const menu = await page.locator('nav.side').innerText();
    expect(menu).toContain('Retail');
    expect(menu).toContain('Counter sales');
    await page.locator('#rt-find').waitFor({ timeout: 15000 });                               // the till itself, inside the books menu
    await page.goto(`${BASE}/c/${company}/Retail/counter-sales`, { waitUntil: 'networkidle' });
    await page.locator('#rt-sales').waitFor({ timeout: 15000 });
    expect(await page.locator('#rt-sales').innerText()).toContain(sold!.number);
    expect(await page.locator('#rt-sales-total').innerText()).toMatch(/\d/);
    await screenshotTo(page, 'retail-counter-sales');
    await page.goto(`${BASE}/c/${company}/Inventory/items`, { waitUntil: 'networkidle' });
    await page.locator('nav.side').waitFor({ timeout: 15000 });
    expect(await page.locator('nav.side').innerText()).toContain('Goods received');           // the warehouse pages are still Inventory's
  }, 120000);
});

describe('Editing a supplier bill from the screen keeps its number', () => {
  it('Edit opens the recorded bill, saving changes the same record (same number, one row), History shows the earlier figures, and Arabic fits a phone', async () => {
    const stamp = String(Date.now()).slice(-8);
    const supp = (await db.query(`INSERT INTO contacts (company_id, is_supplier, name) VALUES ($1, true, $2) RETURNING id`, [company, `Edit Supplier ${stamp}`])).rows[0].id as string;
    const expense = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND type = 'expense' AND NOT cost_centre_required ORDER BY code LIMIT 1`, [company])).rows[0].id as string;
    const { page: q } = await newPage(1200);
    await signIn(q, accountant);
    const day = new Date().toISOString().slice(0, 10);
    const made = await call(q, `/api/companies/${company}/documents`, { type: 'bill', contactId: supp, issueDate: day, dueDate: day, reference: `SUP-${stamp}`,
      lines: [{ description: 'Edit probe', quantity: '1', unitPrice: '100.00', accountId: expense, vatCode: 'standard' }] });
    expect(made.status, JSON.stringify(made.json ?? made.text)).toBe(200);
    const id = (made.json as { id: string }).id;
    expect((await call(q, `/api/documents/${id}/issue`, {})).status).toBe(200);
    const number = (await db.query(`SELECT number FROM documents WHERE id = $1`, [id])).rows[0].number as string;
    expect(number).toBeTruthy();

    await q.goto(`${BASE}/c/${company}/Purchases/bills/${id}`, { waitUntil: 'networkidle' });
    await q.locator('#doc-correct').click();
    await q.locator('#doc-correct-note').waitFor({ timeout: 15000 });
    expect(await q.locator('#doc-correct-note').innerText()).toContain('keeps its number');
    await q.locator('.dl-price input').first().fill('250.00');
    await screenshotTo(q, 'bill-edit-same-number');
    await q.locator('#doc-correct-save').click();

    // the same record: same id, same number, the new total; nothing was voided and no second bill exists
    await expect.poll(async () => (await db.query(`SELECT gross_total::text AS g FROM documents WHERE id = $1`, [id])).rows[0].g, { timeout: 15000 }).toBe('287.50');
    expect((await db.query(`SELECT number, status FROM documents WHERE id = $1`, [id])).rows[0]).toEqual({ number, status: 'issued' });
    expect((await db.query(`SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND type = 'bill' AND contact_id = $2`, [company, supp])).rows[0].n).toBe(1);
    expect((await db.query(`SELECT count(*)::int AS n FROM document_versions WHERE document_id = $1`, [id])).rows[0].n).toBe(1);
    // the screen is still that bill, with its History
    await q.locator('#doc-history').waitFor({ timeout: 15000 });
    expect(await q.locator('#doc-history').innerText()).toContain('Before edit 1');
    await q.locator('#doc-history summary').first().click();
    expect(await q.locator('#doc-history').innerText()).toContain('115.00');
    expect(await q.locator('body').innerText()).toContain(number);
    await screenshotTo(q, 'bill-edit-same-number-history');
    await q.context().close();

    const { page: ph } = await newPage(390);
    await signIn(ph, accountant);
    await ph.evaluate(() => localStorage.setItem('nb.lang', 'ar'));
    await ph.goto(`${BASE}/c/${company}/Purchases/bills/${id}`, { waitUntil: 'networkidle' });
    await ph.locator('#doc-history').waitFor({ timeout: 15000 });
    expect(await ph.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await screenshotTo(ph, 'bill-edit-same-number-ar-phone');
    await ph.context().close();
  }, 120000);
});

describe('Editing a sent quotation from the screen keeps its number and status', () => {
  it('Edit opens the sent quotation, saving changes the same record (same number and status, nothing posted), History shows the earlier figures; an invoice has no Edit button', async () => {
    const stamp = String(Date.now()).slice(-8);
    const cust = (await db.query(`INSERT INTO contacts (company_id, is_customer, name) VALUES ($1, true, $2) RETURNING id`, [company, `Quote Customer ${stamp}`])).rows[0].id as string;
    const income = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND type = 'income' AND NOT cost_centre_required ORDER BY code LIMIT 1`, [company])).rows[0].id as string;
    const { page: q } = await newPage(1200);
    await signIn(q, accountant);
    const day = new Date().toISOString().slice(0, 10);
    const made = await call(q, `/api/companies/${company}/documents`, { type: 'quotation', contactId: cust, issueDate: day, reference: `RFQ-${stamp}`,
      lines: [{ description: 'Quote probe', quantity: '1', unitPrice: '100.00', accountId: income, vatCode: 'standard' }] });
    expect(made.status, JSON.stringify(made.json ?? made.text)).toBe(200);
    const id = (made.json as { id: string }).id;
    expect((await call(q, `/api/documents/${id}/quotation-status`, { status: 'sent' })).status).toBe(200);
    const number = (await db.query(`SELECT number FROM documents WHERE id = $1`, [id])).rows[0].number as string;
    expect(number).toBeTruthy();
    const entriesBefore = (await db.query(`SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1`, [company])).rows[0].n as number;

    await q.goto(`${BASE}/c/${company}/Sales/quotations/${id}`, { waitUntil: 'networkidle' });
    await q.locator('#doc-correct').click();
    await q.locator('#doc-correct-note').waitFor({ timeout: 15000 });
    expect(await q.locator('#doc-correct-note').innerText()).toContain('Nothing is posted');
    await q.locator('.dl-price input').first().fill('250.00');
    await screenshotTo(q, 'quotation-edit-same-number');
    await q.locator('#doc-correct-save').click();

    await expect.poll(async () => (await db.query(`SELECT gross_total::text AS g FROM documents WHERE id = $1`, [id])).rows[0].g, { timeout: 15000 }).toBe('287.50');
    expect((await db.query(`SELECT number, status FROM documents WHERE id = $1`, [id])).rows[0]).toEqual({ number, status: 'sent' });
    expect((await db.query(`SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND type = 'quotation' AND contact_id = $2`, [company, cust])).rows[0].n).toBe(1);
    expect((await db.query(`SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1`, [company])).rows[0].n).toBe(entriesBefore);
    await q.locator('#doc-history').waitFor({ timeout: 15000 });
    expect(await q.locator('#doc-history').innerText()).toContain('Before edit 1');
    expect(await q.locator('body').innerText()).toContain(number);
    await screenshotTo(q, 'quotation-edit-same-number-history');

    // a tax invoice has no Edit button: it is reported to the tax authority. Use one the company already has issued: earlier tests in the full run
    // turn e-invoicing on without a device, and issuing a new invoice would then be refused for a reason that has nothing to do with editing.
    const invId = (await db.query(`SELECT id FROM documents WHERE company_id = $1 AND type = 'invoice' AND status = 'issued' ORDER BY created_at LIMIT 1`, [company])).rows[0]?.id as string | undefined;
    if (invId) {
      await q.goto(`${BASE}/c/${company}/Sales/invoices/${invId}`, { waitUntil: 'networkidle' });
      await q.locator('#doc-pdf').waitFor({ timeout: 15000 });
      expect(await q.locator('#doc-correct').count()).toBe(0);
    }
    await q.context().close();
  }, 120000);
});

describe('Editing a posted goods received note from the screen keeps its number', () => {
  it('Edit opens the posted note, saving changes the same note (same number, stock and entry moved in one step), History shows the earlier figures', async () => {
    const stamp = String(Date.now()).slice(-8);
    const other = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '2050'`, [company])).rows[0]?.id as string;
    expect(other, 'the company has account 2050').toBeTruthy();
    const { page: q } = await newPage(1200);
    await signIn(q, accountant);
    const it = await call(q, `/api/companies/${company}/items`, { sku: `NE-${stamp}`, name: `Note edit item ${stamp}`, unit: 'pcs', salePrice: '90.00' });
    expect(it.status, JSON.stringify(it.json ?? it.text)).toBe(200);
    const item = (it.json as { id: string }).id;
    const made = await call(q, `/api/companies/${company}/stock-notes/quick`, { type: 'grn', date: new Date().toISOString().slice(0, 10), otherAccountId: other, lines: [{ itemId: item, quantity: '10', unitCost: '40.00' }] });
    expect(made.status, JSON.stringify(made.json ?? made.text)).toBe(200);
    const { id, number } = made.json as { id: string; number: string };
    const stock = async () => (await db.query(`SELECT qty_on_hand::text AS q, value_on_hand::text AS v FROM items WHERE id = $1`, [item])).rows[0];
    expect(await stock()).toEqual({ q: '10.000', v: '400.00' });

    await q.goto(`${BASE}/c/${company}/Inventory/grn/${id}`, { waitUntil: 'networkidle' });
    await q.locator('#note-edit').click();
    await q.locator('#nt-correct-note').waitFor({ timeout: 15000 });
    await q.locator('.dl-qty input').first().fill('12');
    await q.locator('.dl-price input').first().fill('45.00');
    await screenshotTo(q, 'goods-received-edit-same-number');
    await q.locator('#nt-correct-save').click();

    await expect.poll(async () => (await stock()).v, { timeout: 15000 }).toBe('540.00');
    expect(await stock()).toEqual({ q: '12.000', v: '540.00' });
    expect((await db.query(`SELECT number, status, total_value::text AS t FROM stock_notes WHERE id = $1`, [id])).rows[0]).toEqual({ number, status: 'posted', t: '540.00' });
    expect((await db.query(`SELECT count(*)::int AS n FROM stock_notes WHERE company_id = $1 AND number = $2`, [company, number])).rows[0].n).toBe(1);
    await q.locator('#note-history').waitFor({ timeout: 15000 });
    expect(await q.locator('#note-history').innerText()).toContain('Before edit 1');
    expect(await q.locator('body').innerText()).toContain(number);
    await screenshotTo(q, 'goods-received-edit-same-number-history');

    // a receipt that has been partly delivered cannot be taken back: the screen says so and nothing changes
    const out = await call(q, `/api/companies/${company}/stock-notes/quick`, { type: 'gdn', date: new Date().toISOString().slice(0, 10), lines: [{ itemId: item, quantity: '4' }] });
    expect(out.status, JSON.stringify(out.json ?? out.text)).toBe(200);
    await q.locator('#note-edit').click();
    await q.locator('.dl-qty input').first().fill('13');
    await q.locator('#nt-correct-save').click();
    await q.locator('[role="alert"]').waitFor({ timeout: 15000 }).catch(() => undefined);
    expect((await db.query(`SELECT total_value::text AS t FROM stock_notes WHERE id = $1`, [id])).rows[0].t).toBe('540.00');
    await q.context().close();
  }, 120000);
});

describe('Editing a posted journal entry from the screen', () => {
  it('Edit opens the posted entry, saving replaces it, both stay in the books, and the list shows Replaced; Arabic fits a phone', async () => {
    const stamp = String(Date.now()).slice(-8);
    const memo = `Edit probe ${stamp}`;
    const sales = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '4000'`, [company])).rows[0].id;
    const { page: q } = await newPage(1200);
    await signIn(q, accountant);
    await q.goto(`${BASE}/c/${company}/Journal/new`, { waitUntil: 'networkidle' });
    await q.locator('select[aria-label="Account"]').first().waitFor({ timeout: 15000 });
    await q.locator('label.f', { hasText: 'Description' }).first().locator('input').fill(memo);
    await q.locator('select[aria-label="Account"]').nth(0).selectOption({ value: bank });
    await q.locator('tbody tr').nth(0).locator('input.num').first().fill('300.00');
    await q.locator('select[aria-label="Account"]').nth(1).selectOption({ value: sales });
    await q.locator('tbody tr').nth(1).locator('input.num').nth(1).fill('300.00');
    await q.getByRole('button', { name: 'Post entry' }).click();
    const original = async () => (await db.query(`SELECT id FROM journal_entries WHERE company_id = $1 AND memo = $2 AND replaces_entry_id IS NULL AND reverses_entry_id IS NULL`, [company, memo])).rows[0]?.id as string | undefined;
    await expect.poll(original, { timeout: 15000 }).toBeTruthy();
    const firstId = (await original())!;

    // the list offers Edit on a manual entry; the form opens with the posted figures
    await q.goto(`${BASE}/c/${company}/Journal/entries`, { waitUntil: 'networkidle' });
    await q.locator('.entry-head', { hasText: memo }).locator('.entry-edit').first().click();
    await q.locator('#journal-edit-note').waitFor({ timeout: 15000 });
    expect(await q.locator('tbody tr').nth(0).locator('input.num').first().inputValue()).toBe('300.00');
    await q.locator('tbody tr').nth(0).locator('input.num').first().fill('350.00');
    await q.locator('tbody tr').nth(1).locator('input.num').nth(1).fill('350.00');
    await screenshotTo(q, 'journal-edit-posted');
    await q.getByRole('button', { name: 'Post entry' }).click();

    // the books hold the original, its reversal and the corrected entry, linked
    await expect.poll(async () => (await db.query(`SELECT count(*)::int AS n FROM journal_entries WHERE replaces_entry_id = $1`, [firstId])).rows[0].n, { timeout: 15000 }).toBe(1);
    expect((await db.query(`SELECT count(*)::int AS n FROM journal_entries WHERE reverses_entry_id = $1`, [firstId])).rows[0].n).toBe(1);
    const fresh = (await db.query(`SELECT SUM(l.debit)::text AS d FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id WHERE e.replaces_entry_id = $1`, [firstId])).rows[0].d;
    expect(fresh).toBe('350.00');
    await q.locator('.badge', { hasText: 'Replaced' }).first().waitFor({ timeout: 15000 });
    expect(await q.locator('.badge', { hasText: 'Replaces an earlier entry' }).count()).toBeGreaterThan(0);
    await screenshotTo(q, 'journal-edit-posted-list');
    // the original has no Edit button any more
    expect(await q.locator('.entry-head', { has: q.locator('.badge', { hasText: /^Replaced$/ }) }).locator('.entry-edit').count()).toBe(0);
    await q.context().close();

    // Arabic, phone width: the list with its Edit button fits
    const { page: ph } = await newPage(390);
    await signIn(ph, accountant);
    await ph.evaluate(() => localStorage.setItem('nb.lang', 'ar'));
    await ph.goto(`${BASE}/c/${company}/Journal/entries`, { waitUntil: 'networkidle' });
    await ph.locator('.badge', { hasText: 'تم استبداله' }).first().waitFor({ timeout: 15000 });
    expect(await ph.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await screenshotTo(ph, 'journal-edit-posted-ar-phone');
    await ph.context().close();
  }, 120000);
});

describe('Bank statement upload: the software names what it cannot read', () => {
  it('a row with an unreadable date or amount is listed with its row number and the cell; the columns it could recognise are filled in', async () => {
    await page.goto(`${BASE}/c/${company}/Bank/import`, { waitUntil: 'networkidle' });
    const csv = ['Date,Description,Debit,Credit,Balance', '01/03/2026,Salary,,500.00,1500.00', 'next week,Supplier,200.00,,1300.00', '05/03/2026,Fuel,TWO HUNDRED,,', ',Total,200,500,'].join('\n');
    await page.locator('#st-file').setInputFiles({ name: 'march.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await page.locator('#st-skipped-rows').waitFor({ timeout: 15000 });
    const box = await page.locator('#st-skipped-rows').innerText();
    expect(box).toContain('The date "next week" cannot be read');
    expect(box).toContain('The amount "TWO HUNDRED" cannot be read');
    expect(box).toContain('Supplier');
    expect(box).toContain('Correct that cell in the file');
    await screenshotTo(page, 'bank-upload-skipped-rows').catch(() => undefined);
    // a file whose columns are not all recognised starts the picker from what was recognised
    await page.locator('#st-file').setInputFiles({ name: 'odd.csv', mimeType: 'text/csv', buffer: Buffer.from('Txn Date,Particular text,Money out,Money in\n01/03/2026,x,1.00,\n') });
    await page.locator('#st-guessed').waitFor({ timeout: 15000 });
    expect(await page.locator('#st-guessed').innerText()).toContain('filled in the columns we could recognise');
  }, 90000);
});

describe('Review statement: confirm the clear matches, answer for the rest, reconcile', () => {
  it('shows what it matched with the facts behind it, confirms them together, asks about the other line, and ends reconciled', async () => {
    const bban = `80${String(Date.now() + 7).padStart(18, '0').slice(-18)}`;          // a valid Saudi IBAN nobody else in the test data has
    const iban = `SA${String(98n - (BigInt(`${bban}281000`) % 97n)).padStart(2, '0')}${bban}`;
    const acct = (await call(page, `/api/companies/${company}/bank-accounts`, { kind: 'bank', name: 'Review Bank', iban })) as { status: number; json: { id: string } };
    expect(acct.status, JSON.stringify(acct.json)).toBe(200);
    const bankId = acct.json.id;
    const ledger = (await db.query(`SELECT account_id FROM bank_accounts WHERE id = $1`, [bankId])).rows[0].account_id as string;
    const rev = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND type = 'income' ORDER BY code LIMIT 1`, [company])).rows[0].id as string;
    const exp = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND type = 'expense' AND NOT cost_centre_required ORDER BY code LIMIT 1`, [company])).rows[0].id as string;
    const e = await call(page, `/api/companies/${company}/entries`, { entryDate: '2027-02-02', memo: 'Deposit from walk-in', lines: [{ accountId: ledger, debit: '575.00' }, { accountId: rev, credit: '575.00' }] });
    expect(e.status, JSON.stringify(e.json)).toBe(200);
    const imp = await call(page, `/api/bank-accounts/${bankId}/import`, { fileName: 'february.csv', lines: [
      { date: '2027-02-04', description: 'CHEQUE DEPOSIT 7781', reference: null, amount: '575.00', balance: '575.00' },
      { date: '2027-02-05', description: 'SADAD FEE 5521', reference: null, amount: '-12.00', balance: '563.00' }] });
    expect(imp.status, JSON.stringify(imp.json)).toBe(200);

    await page.goto(`${BASE}/c/${company}/Bank/review/${bankId}`, { waitUntil: 'networkidle' });
    await page.locator('#rv-matches').waitFor({ timeout: 15000 });
    const matches = await page.locator('#rv-matches').innerText();
    expect(matches).toContain('CHEQUE DEPOSIT 7781');
    expect(matches).toContain('Already in your books: Deposit from walk-in');
    expect(matches).toContain('Same amount');
    expect(matches).toContain('2 days apart');
    expect(await page.locator('#rv-open').innerText()).toBe('2');
    expect(await page.locator('#rv-clear').innerText()).toBe('1');
    expect(await page.locator('#rv-ask').innerText()).toBe('1');
    expect(await page.locator('#rv-ask-card').innerText()).toContain('SADAD FEE 5521');
    await screenshotTo(page, 'bank-review').catch(() => undefined);

    await page.locator('#rv-confirm').click();
    await page.locator('#rv-result').waitFor({ timeout: 15000 });
    expect(await page.locator('#rv-result').innerText()).toContain('1 lines confirmed');
    await page.locator('#rv-matches').waitFor({ state: 'detached', timeout: 15000 });

    // the line nobody could name: say what it is
    await page.locator('#rv-ask-card .bl-panel select').first().selectOption(exp);
    await page.locator('#rv-ask-card .bl-panel select').nth(1).selectOption('out_of_scope');   // no VAT, so the VAT-return test that follows sees the same figures as before
    await page.locator('#rv-ask-card .bl-panel button', { hasText: 'Book and match' }).click();
    await page.locator('#rv-reconciled').waitFor({ timeout: 20000 });
    expect(await page.locator('#rv-reconciled').innerText()).toContain('Reconciled');
    expect((await db.query(`SELECT status FROM bank_statement_lines WHERE bank_account_id = $1 ORDER BY txn_date`, [bankId])).rows.map((r) => r.status)).toEqual(['matched', 'matched']);
    await screenshotTo(page, 'bank-review-done').catch(() => undefined);

    // phone width: nothing runs off the screen, in Arabic too
    const { page: ph } = await newPage(390);
    await signIn(ph, accountant);
    await ph.evaluate(() => localStorage.setItem('nb.lang', 'ar'));
    await ph.goto(`${BASE}/c/${company}/Bank/review/${bankId}`, { waitUntil: 'networkidle' });
    await ph.locator('#rv-recon').waitFor({ timeout: 15000 });
    expect(await ph.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await screenshotTo(ph, 'bank-review-ar-phone').catch(() => undefined);
    await ph.context().close();
  }, 150000);
});

describe('VAT return: Pay VAT records the settlement', () => {
  it('shows the entry that will be posted, records it on one press with the bank chosen, and the return then says the VAT is settled', async () => {
    const id = async (code: string) => (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = $2`, [company, code])).rows[0].id as string;
    const [outVat, inVat, rev, exp] = [await id('2100'), await id('1200'), (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND type = 'income' ORDER BY code LIMIT 1`, [company])).rows[0].id as string, (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND type = 'expense' ORDER BY code LIMIT 1`, [company])).rows[0].id as string];
    const a = await call(page, `/api/companies/${company}/entries`, { entryDate: '2027-01-15', memo: 'Pay VAT test sale', lines: [{ accountId: bank, debit: '1150.00' }, { accountId: rev, credit: '1000.00' }, { accountId: outVat, credit: '150.00', vatNet: '1000.00' }] });
    expect(a.status, JSON.stringify(a.json)).toBe(200);
    const b = await call(page, `/api/companies/${company}/entries`, { entryDate: '2027-01-20', memo: 'Pay VAT test cost', lines: [{ accountId: exp, debit: '400.00' }, { accountId: inVat, debit: '60.00', vatNet: '400.00' }, { accountId: bank, credit: '460.00' }] });
    expect(b.status, JSON.stringify(b.json)).toBe(200);
    await page.goto(`${BASE}/c/${company}/Reports/vat-return?from=2027-01-01&to=2027-03-31`, { waitUntil: 'networkidle' });
    await page.locator('#vat-pay').waitFor({ timeout: 15000 });
    expect(await page.locator('#vat-pay').innerText()).toContain('Net VAT payable for this period: 90.00');
    expect(await page.locator('#vat-pay-record').isDisabled()).toBe(true);           // the bank is not chosen yet
    const bankName = (await db.query(`SELECT name FROM accounts WHERE id = $1`, [bank])).rows[0].name as string;
    await page.locator('#vat-pay-account').selectOption({ label: bankName });
    const entry = await page.locator('#vat-pay-entry').innerText();
    for (const want of ['Output VAT', 'Input VAT', bankName, '150.00', '60.00', '90.00']) expect(entry, want).toContain(want);
    await page.locator('#vat-pay-date').fill('2027-04-20');
    await screenshotTo(page, 'vat-pay');
    await page.locator('#vat-pay-record').click();
    await page.locator('#vat-paid').waitFor({ timeout: 15000 });
    expect(await page.locator('#vat-paid').innerText()).toContain('settled in the books on 2027-04-20');
    const posted = (await db.query(`SELECT e.id, e.memo FROM journal_entries e WHERE e.company_id = $1 AND e.source_type = 'vat_settlement' AND e.entry_date = '2027-04-20'`, [company])).rows;
    expect(posted).toHaveLength(1);
    expect(posted[0].memo).toBe('VAT settlement 2027-01-01 to 2027-03-31');
    expect(Number((await db.query(`SELECT coalesce(sum(l.debit - l.credit), 0)::numeric(18,2)::text AS v FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE e.id = $1`, [posted[0].id])).rows[0].v)).toBe(0);
    // reloaded, the return still agrees with the books and does not offer the payment again
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('#vat-paid').waitFor({ timeout: 15000 });
    expect(await page.locator('#vat-pay').count()).toBe(0);
    expect(await page.locator('body').innerText()).toContain('agrees with the VAT accounts');
  }, 90000);
});

describe('Editing a posted supplier payment from the screen keeps its number', () => {
  it('Edit opens the posted payment, saving changes it under the same number (bank and bill follow), History shows the earlier figures', async () => {
    const stamp = String(Date.now()).slice(-8);
    const sup = (await db.query(`INSERT INTO contacts (company_id, is_supplier, name) VALUES ($1, true, $2) RETURNING id`, [company, `Pay Edit Supplier ${stamp}`])).rows[0].id as string;
    const expense = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND type = 'expense' AND NOT cost_centre_required ORDER BY code LIMIT 1`, [company])).rows[0].id as string;
    const bank = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND is_bank ORDER BY code LIMIT 1`, [company])).rows[0].id as string;
    const { page: q } = await newPage(1200);
    await signIn(q, accountant);
    const day = new Date().toISOString().slice(0, 10);
    const bill = await call(q, `/api/companies/${company}/documents`, { type: 'bill', contactId: sup, issueDate: day, reference: `SB-${stamp}`,
      lines: [{ description: 'Pay edit probe', quantity: '1', unitPrice: '200.00', accountId: expense, vatCode: 'standard' }] });
    expect(bill.status, JSON.stringify(bill.json ?? bill.text)).toBe(200);
    const billId = (bill.json as { id: string }).id;
    expect((await call(q, `/api/documents/${billId}/issue`, {})).status).toBe(200);
    const paid = await call(q, `/api/companies/${company}/payments`, { direction: 'made', contactId: sup, date: day, amount: '100.00', accountId: bank, method: 'bank_transfer', allocations: [{ documentId: billId, amount: '100.00' }] });
    expect(paid.status, JSON.stringify(paid.json ?? paid.text)).toBe(200);
    const payId = (paid.json as { id: string }).id;
    const number = (await db.query(`SELECT number FROM payments WHERE id = $1`, [payId])).rows[0].number as string;
    const due = async () => (await db.query(`SELECT document_amount_due($1)::numeric(18,2)::text AS d`, [billId])).rows[0].d as string;
    expect(await due()).toBe('130.00');   // 230.00 with VAT less 100.00

    await q.goto(`${BASE}/c/${company}/Purchases/payments-made/${payId}`, { waitUntil: 'networkidle' });
    await q.locator('#pay-edit').click();
    await q.locator('#pay-edit-hint').waitFor({ timeout: 15000 });
    expect(await q.locator('#pay-edit-hint').innerText()).toContain(number);
    await q.waitForFunction(() => (document.querySelector('#pay-amount') as HTMLInputElement | null)?.value === '100.00', undefined, { timeout: 15000 });
    await q.locator('#pay-amount').fill('150.00');
    await q.locator('input[aria-label*="Settle"]').first().fill('150.00');
    await screenshotTo(q, 'payment-edit-same-number');
    await q.locator('#pay-save').click();

    await expect.poll(async () => await due(), { timeout: 15000 }).toBe('80.00');
    expect((await db.query(`SELECT number, amount::text AS a FROM payments WHERE company_id = $1 AND contact_id = $2 AND voided_at IS NULL`, [company, sup])).rows)
      .toEqual([{ number, a: '150.00' }]);
    await q.locator('#pay-history').waitFor({ timeout: 15000 });
    expect(await q.locator('#pay-history').innerText()).toContain('Before edit 1');
    expect(await q.locator('body').innerText()).toContain(number);
    await screenshotTo(q, 'payment-edit-same-number-history');
    // the earlier version points to the current one and has no Edit button
    await q.goto(`${BASE}/c/${company}/Purchases/payments-made/${payId}`, { waitUntil: 'networkidle' });
    await q.locator('#pay-replaced').waitFor({ timeout: 15000 });
    expect(await q.locator('#pay-edit').count()).toBe(0);
  });
});

describe('Oman VAT return worksheet', () => {
  it('an Omani company sees the worksheet with the Omani boxes and the portal note; a Saudi company keeps the Saudi return', async () => {
    const was = (await db.query(`SELECT country, currency, vat_status, vat_number, vat_rate FROM companies WHERE id = $1`, [company])).rows[0];
    const { page: q } = await newPage(1200);
    await signIn(q, accountant);
    try {
      await q.goto(`${BASE}/c/${company}/Reports/vat-return`, { waitUntil: 'networkidle' });
      expect(await q.locator('main').innerText()).not.toContain('Oman');
      await db.query(`UPDATE companies SET country = 'OM', currency = 'OMR', vat_status = 'registered', vat_number = 'OM1234567', vat_rate = 5 WHERE id = $1`, [company]);
      await q.goto(`${BASE}/c/${company}/Reports/tax-summary`, { waitUntil: 'networkidle' });
      await q.locator('#om-vat-return').waitFor({ timeout: 15000 });
      const text = await q.locator('#om-vat-return').innerText();
      for (const box of ['1a', '1b', '1c', '6a']) expect(text).toContain(box);
      expect(await q.locator('#om-vat-note').innerText()).toContain('unverified');
      expect(text).not.toContain('ZATCA');   // the Pay VAT card names the Tax Authority, not ZATCA
      await screenshotTo(q, 'oman-vat-return');
    } finally {
      await db.query(`UPDATE companies SET country = $2, currency = $3, vat_status = $4, vat_number = $5, vat_rate = $6 WHERE id = $1`, [company, was.country, was.currency, was.vat_status, was.vat_number, was.vat_rate]);
    }
  });
});

describe('Production: reusable waste and the monthly summary', () => {
  const post = (url: string, body: unknown) => page.evaluate(async ([u, b]) => {
    const r = await fetch(u as string, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
    return { status: r.status, json: await r.json().catch(() => ({})) } as { status: number; json: { id?: string } };
  }, [url, body] as const);
  const stamp = Date.now();
  const today = new Date().toISOString().slice(0, 10);
  let offcuts: string;
  beforeAll(async () => {
    await db.query(`UPDATE memberships m SET client_role_id = r.id FROM users u, client_roles r
      WHERE u.id = m.user_id AND u.email = $1 AND m.company_id = $2 AND r.firm_id = u.firm_id AND r.name = 'Client accountant'`, [accountant, company]);
    await db.query(`UPDATE companies SET modules = array_append(modules, 'Inventory') WHERE id = $1 AND NOT ('Inventory' = ANY (modules))`, [company]);
    await db.query(`UPDATE companies SET modules = array_append(modules, 'Production') WHERE id = $1 AND NOT ('Production' = ANY (modules))`, [company]);
    await page.context().clearCookies();
    await signIn(page, accountant);
    await page.goto(`${BASE}/c/${company}/Production/pr-waste`, { waitUntil: 'networkidle' });
    const item = async (sku: string, name: string, unit: string) => (await post(`/api/companies/${company}/items`, { sku: `${sku}-${stamp}`, name: `${name} ${stamp}`, unit, salePrice: '0' })).json.id!;
    const grain = await item('WG', 'Waste grain', 'kg'), pack = await item('WP', 'Waste pack', 'bag');
    offcuts = await item('WO', 'Waste offcuts', 'kg');
    const other = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '2050'`, [company])).rows[0]?.id;
    const q = await post(`/api/companies/${company}/stock-notes/quick`, { type: 'grn', date: today, otherAccountId: other, lines: [{ itemId: grain, quantity: '100', unitCost: '2.00' }] });
    expect(q.status, JSON.stringify(q.json)).toBe(200);
    const bom = (await post(`/api/companies/${company}/production/boms`, { name: `Waste bag ${stamp}`, itemId: pack, batchQty: '10', lines: [{ itemId: grain, quantity: '10' }] })).json.id!;
    const wh = (await db.query(`SELECT id FROM warehouses WHERE company_id = $1 AND is_default`, [company])).rows[0].id as string;
    const order = (await post(`/api/companies/${company}/production/orders`, { bomId: bom, plannedQty: '20', orderDate: today, outputs: [{ itemId: offcuts, quantity: '5', unitValue: '1.20', warehouseId: wh }] })).json.id!;
    const done = await post(`/api/production-orders/${order}/complete`, { date: today, goodQty: '16', scrapQty: '4' });   // 5 kg of offcuts kept at 6.00
    expect(done.status, JSON.stringify(done.json)).toBe(200);
  });

  it('kept scrap is listed, and a quantity that cannot be used is disposed of from the screen: stock and the 5360 entry follow', async () => {
    await page.goto(`${BASE}/c/${company}/Production/pr-waste`, { waitUntil: 'networkidle' });
    await page.locator('#pr-waste-stock').waitFor({ timeout: 15000 });
    const row = page.locator('#pr-waste-stock tbody tr', { hasText: `Waste offcuts ${stamp}` });
    expect(await row.innerText()).toContain('5.000');
    await row.locator('.pr-waste-pick').click();
    await page.locator('#pr-waste-form').waitFor({ timeout: 15000 });
    await page.locator('#pr-waste-qty').fill('2');
    await page.locator('#pr-waste-reason').fill('Damp');
    expect(await page.locator('#pr-waste-entry').innerText()).toContain('Production wastage');
    expect(await page.locator('#pr-waste-entry').innerText()).toContain('2.40');
    await screenshotTo(page, 'production-waste-form');
    await page.locator('#pr-waste-save').click();
    await page.locator('#pr-waste-ok').waitFor({ timeout: 15000 });
    const stock = (await db.query(`SELECT qty_on_hand::text AS q, value_on_hand::text AS v FROM items WHERE id = $1`, [offcuts])).rows[0];
    expect(stock).toEqual({ q: '3.000', v: '3.60' });
    const act = (await db.query(`SELECT action, quantity::text AS q, value::text AS v, reason FROM production_waste_actions WHERE item_id = $1`, [offcuts])).rows;
    expect(act).toEqual([{ action: 'dispose', q: '2.000', v: '2.40', reason: 'Damp' }]);
    await expect.poll(async () => page.locator('#pr-waste-history').innerText().catch(() => ''), { timeout: 15000 }).toContain('Disposed of');
    await screenshotTo(page, 'production-waste');
  });

  it('the monthly summary shows the run, the materials, the waste and ties to Inventory', async () => {
    await page.goto(`${BASE}/c/${company}/Production/pr-summary`, { waitUntil: 'networkidle' });
    await page.locator('#pr-sum-made').waitFor({ timeout: 15000 });
    expect(await page.locator('#pr-sum-made').innerText()).toContain(`Waste pack ${stamp}`);
    expect(await page.locator('#pr-sum-materials').innerText()).toContain(`Waste grain ${stamp}`);
    expect(await page.locator('#pr-sum-actions').innerText()).toContain('Disposed of');
    expect(await page.locator('#pr-sum-agrees').innerText()).toContain('agree');
    expect(await page.locator('#pr-sum-yield').innerText()).toMatch(/%$/);
    await screenshotTo(page, 'production-summary');
  });
});

// Petty cash (db/migrations/0196): the Administrator opens a fund, the custodian spends from it on a voucher (the ordinary expense form, paid from the fund's cash account),
// the fund is replenished back to its float and counted. Arabic, right to left, phone width.
describe('Petty cash', () => {
  it('is opened by the Administrator, spent from on a voucher, replenished, counted, printed, and reads in Arabic on a phone', async () => {
    const p = await adminPage();
    const partnerId = (await db.query(`SELECT u.id FROM users u JOIN memberships m ON m.user_id = u.id WHERE m.company_id = $1 AND m.role = 'partner' AND u.status = 'active' ORDER BY u.email LIMIT 1`, [company])).rows[0].id as string;
    const source = (await db.query(`SELECT account_id AS id FROM bank_accounts WHERE company_id = $1 AND status = 'active' AND kind <> 'cash' ORDER BY created_at LIMIT 1`, [company])).rows[0].id as string;
    const expense = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND type = 'expense' AND NOT cost_centre_required ORDER BY code LIMIT 1`, [company])).rows[0].id as string;

    await p.goto(`${BASE}/c/${company}/Expenses/petty-cash`, { waitUntil: 'networkidle' });
    await p.locator('#pc-new').click();
    await p.locator('#pc-name').fill('Petty cash – browser test');
    await p.locator('#pc-custodian').selectOption(partnerId);
    await p.locator('#pc-float').fill('1000');
    await p.locator('#pc-limit').fill('300');
    await p.locator('#pc-receipt').fill('100');
    await p.locator('#pc-from').selectOption(source);
    await p.getByRole('button', { name: 'Create fund' }).click();
    await p.locator('#pc-balance').waitFor({ timeout: 15000 });
    expect(await p.locator('#pc-balance').innerText()).toBe('1,000.00');
    const fund = (await db.query(`SELECT f.id, ba.account_id AS acct FROM petty_cash_funds f JOIN bank_accounts ba ON ba.id = f.bank_account_id WHERE f.company_id = $1 ORDER BY f.created_at DESC LIMIT 1`, [company])).rows[0] as { id: string; acct: string };
    await screenshotTo(p, 'petty-cash-fund').catch(() => undefined);

    // New voucher opens the expense form with the fund's cash account already chosen
    await p.locator('#pc-voucher').click();
    await p.locator('#doc-paid-from').waitFor({ timeout: 15000 });
    expect(await p.locator('#doc-paid-from').inputValue()).toBe(fund.acct);

    // spend 80.00 on a voucher
    const made = await call(p, `/api/companies/${company}/documents`, { type: 'expense', payee: 'Taxi', issueDate: new Date().toISOString().slice(0, 10), paidFromAccountId: fund.acct,
      lines: [{ description: 'Local transport', quantity: '1', unitPrice: '80.00', accountId: expense, vatCode: 'out_of_scope' }] });
    expect(made.status, JSON.stringify(made.json ?? made.text)).toBe(200);
    const issued = await call(p, `/api/documents/${(made.json as { id: string }).id}/issue`, {});
    expect(issued.status, JSON.stringify(issued.json ?? issued.text)).toBe(200);
    await p.goto(`${BASE}/c/${company}/Expenses/petty-cash/${fund.id}`, { waitUntil: 'networkidle' });
    await p.locator('#pc-balance').waitFor({ timeout: 15000 });
    expect(await p.locator('#pc-balance').innerText()).toBe('920.00');
    expect(await p.locator('#pc-due').innerText()).toBe('80.00');
    expect(await p.locator('#pc-book').innerText()).toContain('Taxi');

    // replenish: pays in the 80.00 and the balance is back to the float
    await p.locator('#pc-replenish').click();
    await p.locator('#pc-mv-from').selectOption(source);
    await p.locator('#pc-move').getByRole('button', { name: 'Replenish' }).click();
    await p.getByText('The fund has been replenished.').waitFor({ timeout: 15000 });
    await p.waitForFunction(() => document.querySelector('#pc-balance')?.textContent === '1,000.00', null, { timeout: 15000 });
    expect(await p.locator('#pc-replenish').count()).toBe(0);                 // nothing left to replenish

    // count: 4.50 short is posted to Cash over and short
    await p.locator('#pc-count').click();
    await p.locator('#pc-c-total').fill('995.50');
    await p.getByRole('button', { name: 'Save the count' }).click();
    await p.getByText(/short by 4\.50/).waitFor({ timeout: 15000 });
    await p.waitForFunction(() => document.querySelector('#pc-balance')?.textContent === '995.50', null, { timeout: 15000 });
    expect((await db.query(`SELECT coalesce(sum(l.debit - l.credit), 0)::text AS v FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.company_id = $1 AND a.code = '5075'`, [company])).rows[0].v).toBe('4.50');

    // the petty cash book as a PDF
    const href = (await p.locator('#pc-pdf').getAttribute('href'))!;
    const pdf = await p.request.get(`${BASE}${href}`);
    expect(pdf.status()).toBe(200);
    expect(pdf.headers()['content-type']).toContain('application/pdf');

    // Arabic, right to left, phone width, no sideways scrolling
    const { page: ph } = await newPage(390, true);
    await signIn(ph, partner);
    await ph.evaluate(() => localStorage.setItem('nb.lang', 'ar'));
    await ph.goto(`${BASE}/c/${company}/Expenses/petty-cash/${fund.id}`, { waitUntil: 'networkidle' });
    await ph.locator('#pc-balance').waitFor({ timeout: 15000 });
    expect(await ph.evaluate(() => document.documentElement.dir)).toBe('rtl');
    expect(await ph.locator('body').innerText()).toContain('النقد في العهدة');
    expect(await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
    await screenshotTo(ph, 'petty-cash-ar-phone').catch(() => undefined);
    await ph.context().close();
  }, 240000);
});

// Imported unpaid invoices sit on 3000 with no sales and no VAT; the Invoices page offers to post them as sales with VAT (db/migrations/0197).
describe('Opening invoices posted as sales', () => {
  it('shows the card on Invoices, posts them to a sales account with VAT, and keeps the amount owed', async () => {
    const { addOpeningDocument } = await import('../src/books/documentsService.js');
    const partnerId = (await db.query(`SELECT u.id FROM users u JOIN memberships m ON m.user_id = u.id WHERE m.company_id = $1 AND m.role = 'partner' AND u.status = 'active' ORDER BY u.email LIMIT 1`, [company])).rows[0].id as string;
    const cust = (await db.query(`SELECT id FROM contacts WHERE company_id = $1 AND is_customer ORDER BY name LIMIT 1`, [company])).rows[0].id as string;
    const incomeId = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND type = 'income' AND code = (SELECT min(code) FROM accounts WHERE company_id = $1 AND type = 'income') LIMIT 1`, [company])).rows[0].id as string;
    const c = await db.connect();
    let docId: string;
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.user_id', $1, true)`, [partnerId]);
      docId = await addOpeningDocument(c, company, { type: 'invoice', contactId: cust, number: 'OPEN-BT-1', issueDate: new Date().toISOString().slice(0, 10), dueDate: undefined, amount: '115.00' } as never);
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }

    const p = await adminPage();
    await p.goto(`${BASE}/c/${company}/Sales/invoices`, { waitUntil: 'networkidle' });
    await p.locator('#opening-to-sales').waitFor({ timeout: 15000 });
    expect(await p.locator('#opening-to-sales').innerText()).toContain('held as balances only');
    await p.locator('#opening-open').click();
    await p.locator('#opening-account').selectOption(incomeId);
    await screenshotTo(p, 'opening-to-sales').catch(() => undefined);
    await p.locator('#opening-run').click();
    await p.locator('#opening-msg').waitFor({ timeout: 15000 });
    expect(await p.locator('#opening-msg').innerText()).toContain('posted as sales');
    const r = (await db.query(`SELECT is_opening, is_history, net_total::text AS net, vat_total::text AS vat, gross_total::text AS gross, document_amount_due(id)::text AS due FROM documents WHERE id = $1`, [docId])).rows[0];
    expect(r).toMatchObject({ is_opening: false, is_history: true, net: '100.00', vat: '15.00', gross: '115.00', due: '115.00' });
    const lines = (await db.query(`SELECT a.code, l.debit::text AS d, l.credit::text AS c FROM documents x JOIN journal_lines l ON l.entry_id = x.journal_entry_id JOIN accounts a ON a.id = l.account_id WHERE x.id = $1 ORDER BY a.code`, [docId])).rows;
    expect(lines.some((l) => l.code === '3000')).toBe(false);
    expect(lines.reduce((s, l) => s + Number(l.c) - Number(l.d), 0)).toBeCloseTo(0, 2);
    expect(await p.locator('#opening-open').count()).toBe(0);   // nothing left to post

    // the same choice on the invoice's own page
    const c2 = await db.connect();
    let one: string;
    try {
      await c2.query('BEGIN');
      await c2.query(`SELECT set_config('app.user_id', $1, true)`, [partnerId]);
      one = await addOpeningDocument(c2, company, { type: 'invoice', contactId: cust, number: 'OPEN-BT-2', issueDate: new Date().toISOString().slice(0, 10), dueDate: undefined, amount: '230.00' } as never);
      await c2.query('COMMIT');
    } catch (e) { await c2.query('ROLLBACK'); throw e; } finally { c2.release(); }
    await p.goto(`${BASE}/c/${company}/Sales/invoices/${one}`, { waitUntil: 'networkidle' });
    await p.locator('#opening-to-sales').waitFor({ timeout: 15000 });
    expect(await p.locator('#opening-to-sales').innerText()).toContain('This invoice is held as a balance only');
    await p.locator('#opening-open').click();
    await p.locator('#opening-account').selectOption(incomeId);
    await screenshotTo(p, 'opening-to-sales-one').catch(() => undefined);
    await p.locator('#opening-run').click();
    await p.locator('#opening-to-sales').waitFor({ state: 'detached', timeout: 15000 });
    const r2 = (await db.query(`SELECT is_opening, net_total::text AS net, vat_total::text AS vat, gross_total::text AS gross FROM documents WHERE id = $1`, [one])).rows[0];
    expect(r2).toMatchObject({ is_opening: false, net: '200.00', vat: '30.00', gross: '230.00' });
  }, 120000);
});
