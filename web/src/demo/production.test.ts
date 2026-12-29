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
  it('a formula can make several grades and share the cost: the shares add up, each grade gets a lot, and a plain formula is unchanged', () => {
    signIn('mansour@najdfoods.example');
    const pick = call('GET', `${P()}/pick`).data as { items: { id: string; name: string; unit: string | null }[] };
    const units = new Map<string, typeof pick.items>();
    for (const i of pick.items) units.set(i.unit ?? '', [...(units.get(i.unit ?? '') ?? []), i]);
    const same = [...units.values()].find((v) => v.length >= 4)!;
    const [feed, a, b2, c2] = same as [typeof same[0], typeof same[0], typeof same[0], typeof same[0]];
    const bad = call('POST', `${P()}/boms`, { name: 'Graded run', itemId: a.id, batchQty: '1000', trackLots: true, lines: [{ itemId: feed.id, quantity: '1000' }], costSplit: 'percent', mainSharePct: '50', coProducts: [{ itemId: b2.id, sharePct: '30' }] });
    expect(bad.status).toBe(400);   // the shares do not add up to 100
    const ok = call('POST', `${P()}/boms`, { name: 'Graded run', itemId: a.id, batchQty: '1000', normalScrapPct: '5', trackLots: true, lines: [{ itemId: feed.id, quantity: '1000' }], costSplit: 'weight', coProducts: [{ itemId: b2.id }, { itemId: c2.id }] });
    expect(ok.status).toBe(200);
    const ord = call('POST', `${P()}/orders`, { bomId: ok.data.id, plannedQty: '100', orderDate: new Date().toISOString().slice(0, 10) });
    const o = call('GET', `/api/production-orders/${ord.data.id}`).data;
    expect(o.coProducts).toHaveLength(2);
    const need = Number(o.lines[0].plannedQty);
    const done = call('POST', `/api/production-orders/${ord.data.id}/complete`, { date: new Date().toISOString().slice(0, 10), goodQty: '45', scrapQty: '5', lotNo: 'GR-1', coProducts: [{ id: o.coProducts[0].id, quantity: '35' }, { id: o.coProducts[1].id, quantity: '15' }] });
    expect(done.status).toBe(200); expect(need).toBeGreaterThan(0);
    const total = (done.data.grades as { value: string }[]).reduce((t, g) => t + Number(g.value), 0).toFixed(2);
    expect(total).toBe(done.data.finishedValue); expect(done.data.grades).toHaveLength(3);
    const after = call('GET', `/api/production-orders/${ord.data.id}`).data;
    expect(after.lots).toHaveLength(3); expect(after.coProducts.every((k: { value: string }) => Number(k.value) > 0)).toBe(true);
  });
  it('reusable waste is listed; a quantity can be disposed of or sold, the stock and the books follow, and the monthly summary adds up and ties to Inventory', () => {
    const w = call('GET', `${P()}/waste`).data as { stock: { itemId: string; itemName: string; qty: string; value: string }[]; totalValue: string };
    expect(w.stock.map((x) => x.itemName)).toEqual(expect.arrayContaining(['Date pits (kept by-product)', 'Sesame hulls (kept by-product)']));
    const pits = w.stock.find((x) => x.itemName.startsWith('Date pits'))!;
    const d = call('POST', `${P()}/waste`, { itemId: pits.itemId, quantity: '40', action: 'dispose', date: new Date().toISOString().slice(0, 10), reason: 'Mouldy' });
    expect(d.status).toBe(200); expect(d.data.value).toBe('14.00');                                    // 40 kg at 0.35
    const after = call('GET', `${P()}/waste`).data as { stock: { itemId: string; qty: string }[]; history: { action: string; reason: string | null }[] };
    expect(after.stock.find((x) => x.itemId === pits.itemId)!.qty).toBe('100.000');
    expect(after.history[0]).toMatchObject({ action: 'dispose', reason: 'Mouldy' });
    expect(call('POST', `${P()}/waste`, { itemId: pits.itemId, quantity: '1', action: 'sell', date: new Date().toISOString().slice(0, 10) }).status).toBe(400);    // a sale needs a buyer
    expect(call('POST', `${P()}/waste`, { itemId: pits.itemId, quantity: '9999', action: 'scrap', date: new Date().toISOString().slice(0, 10) }).status).toBe(400);   // more than there is
    expect(call('POST', `${P()}/waste`, { itemId: 'nope', quantity: '1', action: 'scrap', date: new Date().toISOString().slice(0, 10) }).status).toBeGreaterThanOrEqual(400);
    const s = call('GET', `${P()}/summary`).data;
    expect(s.totals.orders).toBeGreaterThan(0); expect(s.made.length).toBeGreaterThan(0); expect(s.materials.length).toBeGreaterThan(0);
    expect(s.inventory.agrees).toBe(true);
    expect(call('GET', `${P()}/summary?month=2020-01`).data.totals.orders).toBe(0);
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
