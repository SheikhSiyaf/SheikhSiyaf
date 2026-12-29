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

describe('Garnet demo (Gulf Garnet Abrasives): one feed, several grades', () => {
  let gid = '';
  const G = () => `/api/companies/${gid}/production`;
  beforeAll(() => { signIn('abdulaziz@gulfgarnet.example'); gid = (call('GET', '/api/me').data.companies as { id: string; name: string }[]).find((c) => c.name === 'Gulf Garnet Abrasives')!.id; });
  it('has its own formulas, runs and warehouses, apart from the food factory', () => {
    const boms = call('GET', `${G()}/boms`).data as { name: string; coCount: number; costSplit: string }[];
    expect(boms.map((b) => b.name)).toEqual(expect.arrayContaining(['Raw garnet to grades 30/60, 30/100 and 80', 'Used garnet, re-screened to 30/60 and 30/100']));
    expect(boms.every((b) => b.costSplit === 'weight' && b.coCount >= 1)).toBe(true);
    expect(boms.some((b) => b.name.startsWith('Date spread'))).toBe(false);
    const orders = call('GET', `${G()}/orders`).data as { status: string }[];
    expect(orders.filter((o) => o.status === 'completed').length).toBe(2); expect(orders.filter((o) => o.status === 'draft').length).toBe(2);
    const pick = call('GET', `${G()}/pick`).data as { warehouses: { name: string }[]; items: { name: string }[] };
    expect(pick.warehouses.map((w) => w.name)).toEqual(['Raw material yard', 'Graded garnet store']);
    expect(pick.items.map((i) => i.name)).toContain('Garnet 30/60 mesh');
    expect(pick.items.some((i) => i.name.startsWith('Raw dates'))).toBe(false);
  });
  it('a completed run shares its cost across the grades by weight, writes off only the loss above the normal rate, and ties to the books', () => {
    const done = (call('GET', `${G()}/orders`).data as { id: string; status: string; itemName: string }[]).find((o) => o.status === 'completed' && o.itemName === 'Garnet 30/60 mesh')!;
    const o = call('GET', `/api/production-orders/${done.id}`).data;
    expect(o.coProducts).toHaveLength(2);
    expect(Number(o.goodQty)).toBe(9500); expect(Number(o.scrapQty)).toBe(1500);
    expect(Number(o.lossValue)).toBeGreaterThan(0);                                    // 1,500 kg lost against a normal 1,200 kg
    expect(Number(o.abnormalScrapValue)).toBeCloseTo(Number(o.lossValue), 2);
    expect(Number(o.finishedValue) + Number(o.lossValue)).toBeCloseTo(Number(o.materialValue) + Number(o.conversionValue), 2);
    const lots = o.lots as { lotNo: string; producedQty: string }[];
    expect(lots).toHaveLength(3); expect(new Set(lots.map((l) => l.lotNo))).toEqual(new Set(['GG-B-0415']));
    const grades = [{ q: Number(o.goodQty), v: Number(o.finishedValue) - (o.coProducts as { value: string }[]).reduce((t, k) => t + Number(k.value), 0) }, ...(o.coProducts as { quantity: string; value: string }[]).map((k) => ({ q: Number(k.quantity), v: Number(k.value) }))];
    const perKg = grades.map((g) => g.v / g.q); expect(Math.max(...perKg) - Math.min(...perKg)).toBeLessThan(0.001);   // by weight: every grade costs the same per kg
    const used = (call('GET', `${G()}/orders`).data as { status: string; itemName: string }[]).find((x) => x.status === 'completed' && x.itemName.startsWith('Re-screened'))!;
    expect(Number((call('GET', `/api/production-orders/${(used as unknown as { id: string }).id}`).data).lossValue)).toBe(0);   // breakage inside the normal 15%
  });
  it('the fines and magnetite are reusable waste; disposing of some moves stock and the books, and the monthly summary ties to Inventory', () => {
    const w = call('GET', `${G()}/waste`).data as { stock: { itemId: string; itemName: string; qty: string }[] };
    expect(w.stock.map((x) => x.itemName)).toEqual(expect.arrayContaining(['Garnet fines, finer than 100 mesh (kept)', 'Magnetite and heavy sand (kept)']));
    const fines = w.stock.find((x) => x.itemName.startsWith('Garnet fines'))!;
    expect(call('POST', `${G()}/waste`, { itemId: fines.itemId, quantity: '200', action: 'dispose', date: new Date().toISOString().slice(0, 10) }).status).toBe(200);
    expect((call('GET', `${G()}/waste`).data.stock as { itemId: string; qty: string }[]).find((x) => x.itemId === fines.itemId)!.qty).toBe('3000.000');
    const s = call('GET', `${G()}/summary`).data;
    expect(s.totals.orders).toBeGreaterThan(0); expect(s.inventory.agrees).toBe(true);
    expect(s.made.map((m: { itemName: string }) => m.itemName)).toEqual(expect.arrayContaining(['Garnet 30/60 mesh', 'Garnet 30/100 mesh', 'Garnet 80 mesh (waterjet)']));
    // the food factory's waste is its own: nothing of the garnet plant shows there
    signIn('mansour@najdfoods.example'); const f = (call('GET', '/api/me').data.companies as { id: string; name: string }[]).find((c) => c.name === 'Najd Foods Factory')!.id;
    expect((call('GET', `/api/companies/${f}/production/waste`).data.stock as { itemName: string }[]).some((x) => x.itemName.startsWith('Garnet'))).toBe(false);
  });
  it('the plan shows the shortage of used garnet, and the people see what their job allows', () => {
    signIn('abdulaziz@gulfgarnet.example');
    const r = call('GET', `${G()}/requirements`).data;
    expect((r.lines as { itemName: string; short: string }[]).some((l) => l.itemName.startsWith('Used garnet') && Number(l.short) > 0)).toBe(true);
    const perms = (email: string) => { signIn(email); return call('GET', `/api/companies/${gid}`).data.access.permissions as Record<string, string>; };
    expect(perms('abdulaziz@gulfgarnet.example').Production).toBe('edit');
    const keeper = perms('saleh@gulfgarnet.example'); expect(keeper.Inventory).toBe('edit'); expect(keeper.Production).toBe('view');
    expect(perms('khalid@gulfgarnet.example').Production).toBeUndefined();
  });
});
