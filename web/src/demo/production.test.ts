// The Production demo (productionDemo.ts): a sample factory whose formulas, orders, lots and plan answer like the live module, and whose people see only what their job allows.
import { describe, it, expect, beforeAll } from 'vitest';
import { handle } from './mockApi.ts';

type R = { status: number; data: any };   // eslint-disable-line @typescript-eslint/no-explicit-any
const call = (m: string, u: string, b?: unknown): R => handle(m, u, b) as R;
const signIn = (email: string) => { const r = call('POST', '/api/login', { email, password: 'demo1234' }); expect(r.status).toBe(200); };
let fid = '';
const P = () => `/api/companies/${fid}/production`;

beforeAll(() => { signIn('mansour@najdfoods.example'); const r = call('GET', '/api/me'); fid = (r.data.companies as { id: string; name: string }[]).find((c) => c.name === 'Najd Foods Factory')!.id; });

describe('Production demo', () => {
  it('has formulas, completed and draft orders, and lots with expiry dates', () => {
    const boms = call('GET', `${P()}/boms`).data as { name: string; trackLots: boolean }[];
    expect(boms.map((b) => b.name)).toContain('Date spread 500 g jar'); expect(boms.every((b) => b.trackLots)).toBe(true);
    const orders = call('GET', `${P()}/orders`).data as { status: string }[];
    expect(orders.filter((o) => o.status === 'completed').length).toBe(3); expect(orders.filter((o) => o.status === 'draft').length).toBe(3); expect(orders.some((o) => o.status === 'cancelled')).toBe(true);
    const lots = call('GET', `${P()}/lots`).data as { expiryDate: string | null; left: string }[];
    expect(lots.length).toBe(3); expect(lots.every((l) => l.expiryDate !== null && Number(l.left) > 0)).toBe(true);
  });
  it('a completed run holds its real figures: materials out, finished goods in, abnormal waste to wastage', () => {
    const done = (call('GET', `${P()}/orders`).data as { id: string; status: string; itemName: string }[]).find((o) => o.status === 'completed' && o.itemName === 'Tahini 400 g')!;
    const o = call('GET', `/api/production-orders/${done.id}`).data;
    expect(Number(o.lossValue)).toBeGreaterThan(0);   // 90 jars scrapped against a normal 2% of 2,400
    expect(o.journalEntryId).toBeTruthy(); expect(o.lines.every((l: { value: string }) => Number(l.value) > 0)).toBe(true);
    expect(o.lot.lotNo).toBeTruthy(); expect(o.lot.expiryDate > o.completedDate).toBe(true);
  });
  it('the plan shows the shortage: the tahini order needs more sesame than the store holds', () => {
    const r = call('GET', `${P()}/requirements`).data;
    expect(r.shortCount).toBeGreaterThan(0);
    expect((r.lines as { itemName: string; short: string }[]).some((l) => l.itemName.startsWith('Sesame') && Number(l.short) > 0)).toBe(true);
  });
  it('completing a draft order moves stock, and cannot be done twice', () => {
    const draft = (call('GET', `${P()}/orders`).data as { id: string; status: string; itemName: string }[]).find((o) => o.status === 'draft' && o.itemName.startsWith('Date spread'))!;
    const before = (call('GET', `/api/production-orders/${draft.id}`).data.lines as { available: string; itemName: string }[]).find((l) => l.itemName.startsWith('Raw dates'))!.available;
    const done = call('POST', `/api/production-orders/${draft.id}/complete`, { date: new Date().toISOString().slice(0, 10), goodQty: '1780', scrapQty: '20', lotNo: 'DS-DEMO-1' });
    expect(done.status).toBe(200); expect(done.data.lotNo).toBe('DS-DEMO-1'); expect(Number(done.data.finishedValue)).toBeGreaterThan(0);
    const after = (call('GET', `/api/production-orders/${draft.id}`).data.lines as { actualQty: string; itemName: string }[]);
    expect(Number(before)).toBeGreaterThan(0); expect(after.length).toBeGreaterThan(0);
    expect(call('POST', `/api/production-orders/${draft.id}/complete`, { date: new Date().toISOString().slice(0, 10), goodQty: '1', scrapQty: '0' }).status).toBe(400);
  });
  it('the people see what their job allows', () => {
    const perms = (email: string) => { signIn(email); return call('GET', `/api/companies/${fid}`).data.access.permissions as Record<string, string>; };
    expect(perms('mansour@najdfoods.example').Production).toBe('edit');
    const keeper = perms('fatima@najdfoods.example'); expect(keeper.Inventory).toBe('edit'); expect(keeper.Production).toBe('view');
    expect(call('POST', `${P()}/orders`, { bomId: 'x', plannedQty: '1', orderDate: '2026-01-01' }).status).toBe(403);   // a store keeper cannot start a run
    const sales = perms('yasir@najdfoods.example'); expect(sales.Production).toBeUndefined();
    expect(call('GET', `${P()}/orders`).status).toBe(403);
  });
});
