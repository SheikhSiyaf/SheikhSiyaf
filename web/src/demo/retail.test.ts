// The Retail demo (Al Waha Mini-Market): a shop with a till, a fortnight of counter sales, and people whose job decides what they reach.
import { describe, it, expect, beforeAll } from 'vitest';
import { handle } from './mockApi.ts';

type R = { status: number; data: any };   // eslint-disable-line @typescript-eslint/no-explicit-any
const call = (m: string, u: string, b?: unknown): R => handle(m, u, b) as R;
const signIn = (email: string) => { const r = call('POST', '/api/login', { email, password: 'demo1234' }); expect(r.status).toBe(200); };
let shop = '';
const C = () => `/api/companies/${shop}`;
const day = (ago = 0) => { const d = new Date(); d.setDate(d.getDate() - ago); return d.toISOString().slice(0, 10); };

beforeAll(() => { signIn('salma@alwaha.example'); shop = (call('GET', '/api/me').data.companies as { id: string; name: string }[]).find((c) => c.name === 'Al Waha Mini-Market')!.id; });

describe('Retail demo', () => {
  it('is a retail company with Inventory and Retail, groceries on sale and a fortnight of counter sales', () => {
    const co = call('GET', C()).data.company as { modules: string[] };
    expect(co.modules).toEqual(expect.arrayContaining(['Inventory', 'Retail']));
    const items = call('GET', `${C()}/items`).data as { sku: string; salePrice: string; qtyOnHand: string }[];
    expect(items.length).toBe(10); expect(items.every((i) => Number(i.salePrice) > 0 && Number(i.qtyOnHand) > 0)).toBe(true);
    const sales = call('GET', `${C()}/counter/sales?from=${day(14)}&to=${day(0)}`).data.sales as { paid: boolean; grossTotal: string; contactName: string }[];
    expect(sales.length).toBe(14); expect(sales.every((x) => x.paid && x.contactName === 'Walk-in customer' && Number(x.grossTotal) > 0)).toBe(true);
  });
  it('the till sells to the walk-in customer when paid now, and takes the goods out of stock', () => {
    const items = call('GET', `${C()}/items`).data as { id: string; sku: string; qtyOnHand: string }[];
    const rice = items.find((i) => i.sku === 'RC-01')!; const cash = (call('GET', `${C()}/bank-accounts`).data as { accountId: string; name: string }[]).find((b) => /cash/i.test(b.name))!;
    const r = call('POST', `${C()}/counter/sale`, { date: day(0), paidToAccountId: cash.accountId, method: 'cash', lines: [{ itemId: rice.id, quantity: '2' }] });
    expect(r.status).toBe(200); expect(r.data.invoice.total).toBe('73.60');    // 2 x 32.00 + 15% VAT
    const after = (call('GET', `${C()}/items`).data as { sku: string; qtyOnHand: string }[]).find((i) => i.sku === 'RC-01')!;
    expect(Number(after.qtyOnHand)).toBe(Number(rice.qtyOnHand) - 2);
    expect(call('POST', `${C()}/counter/sale`, { date: day(0), lines: [{ itemId: rice.id, quantity: '1' }] }).status).toBe(400);   // not paid now: a customer is needed
  });
  it('the shop manager reaches stock and the till; the cashier only the till; the storekeeper both', () => {
    signIn('aisha@alwaha.example');
    expect(call('GET', `${C()}/items`).status).toBe(200);
    expect(call('GET', `${C()}/counter/sales?from=${day(0)}&to=${day(0)}`).status).toBe(200);
    expect(call('GET', `${C()}/stock-value`).status).toBe(403);
    expect(call('POST', `${C()}/items`, { sku: 'X-1', name: 'New item' }).status).toBe(403);
    signIn('nawaf@alwaha.example');
    expect(call('GET', `${C()}/stock-value`).status).toBe(200);
    expect(call('GET', `${C()}/counter/sales?from=${day(0)}&to=${day(0)}`).status).toBe(200);
    signIn('salma@alwaha.example');
    expect(call('GET', `${C()}/stock-value`).status).toBe(200);
  });
  it('a person of another company cannot read the shop', () => {
    signIn('mansour@najdfoods.example');
    expect(call('GET', `${C()}/counter/sales?from=${day(0)}&to=${day(0)}`).status).toBeGreaterThanOrEqual(400);
  });
});
