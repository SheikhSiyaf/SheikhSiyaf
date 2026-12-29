// The Production module in the browser-only demo (never touches a database). It answers the same routes as the live module (src/api/production.ts): formulas
// (bills of materials), production orders with "Complete production", the lots with their expiry dates, the plan (what the draft orders need against the stock held)
// and the calendar. The arithmetic is the real rules of src/production/rules.ts, so the quantities and costs the client sees add up exactly as they do in the app:
// materials come out of stock at the average cost, the finished goods go in at that cost plus the conversion costs, and only abnormal waste is written off.
// Stock is held per item for the company here (the demo has no warehouse tables); the two warehouses only name where a run takes from and puts to.
import { requiredQty, maxMakeable, runFigures, absorbedCost, unitCost, splitJointCost, COST_SPLITS, COST_KINDS, FIXED_KINDS, type CostKind } from '../../../src/production/rules.js';
import { divRoundHalfUp, fromMinor, toMinor } from '../../../src/money.js';
import { milliToString } from '../../../src/books/documents.js';

type Body = Record<string, unknown> | undefined;
type Route = [string, RegExp, (m: RegExpMatchArray, b: Body, q: URLSearchParams) => unknown];

/** A stock item as the demo keeps it: quantity in thousandths, value in halalas. These are the live objects of the demo's inventory, so a run moves the real stock. */
export interface PStock { id: string; companyId: string; sku: string; name: string; nameAr: string | null; unit: string; q: bigint; v: bigint; status: string }
export interface PH {
  fail: (status: number, message: string, key?: string) => never;
  inCo: (id: string) => string;
  /** The signed-in person's right to Production in this company (the routes that carry no company in their path check it themselves). */
  can: (companyId: string, write: boolean) => void;
  moduleOn: (companyId: string) => boolean;
  today: () => string;
  uid: () => string;
  stock: (companyId: string) => PStock[];
  addItem: (companyId: string, i: { sku: string; name: string; nameAr: string; unit: string; salePrice: string | null; reorderLevel: string | null; q: bigint; v: bigint }) => string;
  /** Posts a journal entry (the books of the demo). Lines name an account by id or by code. `seed` posts as the company's own accountant while the demo is being built. */
  post: (companyId: string, date: string, memo: string, lines: { accountId?: string; code?: string; debit?: bigint; credit?: bigint }[], seed: boolean) => string;
  costCentres: (companyId: string) => { id: string; name: string }[];
  expenseAccounts: (companyId: string) => { id: string; code: string; name: string; nameAr: string | null }[];
  suppliers: (companyId: string) => { id: string; name: string; nameAr: string | null }[];
  customer: (companyId: string, id: string) => { name: string; nameAr: string | null } | null;
}

interface Wh { companyId: string; id: string; name: string; nameAr: string; isDefault: boolean }
interface BomLine { id: string; itemId: string; quantity: string; wastagePct: string }
interface Bom { id: string; companyId: string; name: string; itemId: string; batchQty: string; normalScrapPct: string; notes: string | null; status: 'active' | 'archived'; trackLots: boolean; shelfLifeDays: number | null; lines: BomLine[]; costSplit?: string; mainUnitPrice?: string | null; mainSharePct?: string | null; coProducts?: { itemId: string; unitPrice: string | null; sharePct: string | null }[] }
interface OCo { id: string; itemId: string; unitPrice: string | null; sharePct: string | null; quantity: string; value: string | null }
interface OLine { id: string; itemId: string; plannedQty: string; actualQty: string; stdQty: string; wastagePct: string; value: string | null }
interface OCost { id: string; kind: CostKind; description: string | null; accountId: string; poolAmount: string; normalCapacity: string | null; amount: string | null; billId: string | null }
interface Lot { id: string; companyId: string; orderId: string; itemId: string; lotNo: string; producedQty: string; usedQty: string; producedDate: string; expiryDate: string | null; warehouseId: string }
interface Order {
  id: string; companyId: string; number: string; bomId: string; itemId: string; plannedQty: string; batchQty: string; normalScrapPct: string; orderDate: string; warehouseId: string; outputWarehouseId: string;
  costCentreId: string | null; status: 'draft' | 'completed' | 'cancelled'; notes: string | null; plannedStart: string | null; plannedEnd: string | null; trackLots: boolean; shelfLifeDays: number | null;
  completedDate: string | null; goodQty: string | null; scrapQty: string | null; materialValue: string | null; finishedValue: string | null; lossValue: string | null; conversionValue: string | null;
  excessValue: string | null; abnormalScrapValue: string | null; recoveredValue: string | null; journalEntryId: string | null; lines: OLine[]; costs: OCost[];
  costSplit?: string; mainUnitPrice?: string | null; mainSharePct?: string | null; co?: OCo[];
}

interface WasteLog { id: string; companyId: string; date: string; action: 'dispose' | 'scrap' | 'sell'; itemId: string; qty: string; value: string; reason: string | null; contactId: string | null; number: string }
const st = { warehouses: [] as Wh[], boms: [] as Bom[], orders: [] as Order[], lots: [] as Lot[], seq: new Map<string, number>(), waste: new Map<string, string>(), wasteLog: [] as WasteLog[], wasteSeq: 0 };
export const productionStore = st;

const toQ = (q: string) => { const [w, f = ''] = q.split('.'); return BigInt(w!) * 1000n + BigInt(f.padEnd(3, '0').slice(0, 3)); };
const addDays = (iso: string, d: number) => { const x = new Date(`${iso}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + d); return x.toISOString().slice(0, 10); };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const EXCLUDED = ['5000', '5070', '5230', '5360'];   // never moved into stock (IAS 2.16), as src/books/productionService.ts

export function seedProduction(h: PH, companyId: string) {
  const today = h.today();
  const main: Wh = { companyId, id: h.uid(), name: 'Main factory store', nameAr: 'مخزن المصنع الرئيسي', isDefault: true }, fg: Wh = { companyId, id: h.uid(), name: 'Finished goods store', nameAr: 'مخزن المنتجات التامة', isDefault: false };
  st.warehouses.push(main, fg);
  const item = (sku: string, name: string, nameAr: string, unit: string, price: string | null, qty: string, cost: string | null, reorder: string | null = null) =>
    h.addItem(companyId, { sku, name, nameAr, unit, salePrice: price, reorderLevel: reorder, q: toQ(qty), v: cost ? divRoundHalfUp(toMinor(cost) * toQ(qty), 1000n) : 0n });
  // Materials, with the stock the plant holds today and what it paid for it
  const dates = item('RM-DATES', 'Raw dates (Sukkari)', 'تمور سكري خام', 'kg', null, '2400', '6.50', '400');
  const sesame = item('RM-SESAME', 'Sesame seeds, hulled', 'سمسم مقشور', 'kg', null, '1800', '9.80', '300');
  const sugar = item('RM-SUGAR', 'White sugar', 'سكر أبيض', 'kg', null, '900', '2.60', '150');
  const oil = item('RM-OIL', 'Vegetable oil', 'زيت نباتي', 'L', null, '100', '5.40', '40');
  const jar5 = item('PK-JAR500', 'Glass jar 500 g with lid', 'برطمان زجاج 500 جم بغطاء', 'pcs', null, '12000', '0.85', '2000');
  const jar4 = item('PK-JAR400', 'Glass jar 400 g with lid', 'برطمان زجاج 400 جم بغطاء', 'pcs', null, '9000', '0.80', '2000');
  const label = item('PK-LABEL', 'Printed label', 'ملصق مطبوع', 'pcs', null, '25000', '0.06', '4000');
  const carton = item('PK-CARTON', 'Shipping carton (12 jars)', 'كرتون شحن (12 برطمان)', 'pcs', null, '1800', '1.40', '300');
  const box = item('PK-BARBOX', 'Printed bar box', 'علبة ألواح مطبوعة', 'pcs', null, '4000', '0.95', '500');
  // Finished goods start empty: the completed orders below put them into stock
  const fgDate = item('FG-DATE500', 'Date spread 500 g', 'معجون التمر 500 جم', 'jar', '14.50', '0', null, '600');
  const fgTah = item('FG-TAH400', 'Tahini 400 g', 'طحينة 400 جم', 'jar', '12.00', '0', null, '600');
  const fgBar = item('FG-BAR24', 'Sesame and date bars, box of 24', 'ألواح السمسم والتمر، علبة 24', 'box', '28.00', '0', null, '100');
  // Reusable waste: by-products the runs keep in stock, to be used again until someone says they cannot be (then they are disposed of, scrapped or sold)
  const pits = item('WS-PITS', 'Date pits (kept by-product)', 'نوى التمر (منتج ثانوي محفوظ)', 'kg', null, '140', '0.35');
  const hulls = item('WS-HULLS', 'Sesame hulls (kept by-product)', 'قشور السمسم (منتج ثانوي محفوظ)', 'kg', null, '95', '0.20');

  // The books agree with the store: the stock the plant holds was bought before the demo starts, and the labour and power of the packing run were paid in cash.
  const opening = h.stock(companyId).reduce((a, i) => a + i.v, 0n);
  if (opening > 0n) h.post(companyId, addDays(today, -40), 'Opening stock', [{ code: '1300', debit: opening }, { code: '3000', credit: opening }], true);
  h.post(companyId, addDays(today, -12), 'Packing line labour and cooking line power', [{ code: '5200', debit: 180000n }, { code: '5300', debit: 45000n }, { code: '1000', credit: 225000n }], true);

  const bom = (name: string, itemId: string, batch: string, scrap: string, lots: boolean, shelf: number | null, notes: string, lines: [string, string, string][]) => {
    const b: Bom = { id: h.uid(), companyId, name, itemId, batchQty: batch, normalScrapPct: scrap, notes, status: 'active', trackLots: lots, shelfLifeDays: shelf,
      lines: lines.map(([i, q, w]) => ({ id: h.uid(), itemId: i, quantity: q, wastagePct: w })) };
    st.boms.push(b); return b.id;
  };
  const bDate = bom('Date spread 500 g jar', fgDate, '120', '2', true, 365, 'One batch fills 120 jars. Dates are pitted and cooked down with a little sugar and oil.',
    [[dates, '54', '3'], [sugar, '4.8', '0'], [oil, '3', '0'], [jar5, '120', '1'], [label, '120', '2'], [carton, '10', '0']]);
  const bTah = bom('Tahini 400 g jar', fgTah, '120', '2', true, 270, 'One batch fills 120 jars. Sesame is roasted, milled and filled warm.',
    [[sesame, '52', '2'], [oil, '1.2', '0'], [jar4, '120', '1'], [label, '120', '2'], [carton, '10', '0']]);
  const bBar = bom('Sesame and date bars, box of 24', fgBar, '50', '1', true, 180, 'One batch makes 50 boxes of 24 bars.',
    [[sesame, '12', '2'], [dates, '15', '3'], [sugar, '6', '0'], [label, '50', '2'], [box, '50', '1']]);

  let n = 0;
  const order = (b: string, qty: string, daysAgoDate: number, status: Order['status'], extra: Partial<Order> = {}): Order => {
    const bm = st.boms.find((x) => x.id === b)!;
    const o: Order = { id: h.uid(), companyId, number: `PRD-${String(++n).padStart(4, '0')}`, bomId: b, itemId: bm.itemId, plannedQty: qty, batchQty: bm.batchQty, normalScrapPct: bm.normalScrapPct,
      orderDate: addDays(today, daysAgoDate), warehouseId: main.id, outputWarehouseId: fg.id, costCentreId: null, status: 'draft', notes: null, plannedStart: null, plannedEnd: null,
      trackLots: bm.trackLots, shelfLifeDays: bm.shelfLifeDays, completedDate: null, goodQty: null, scrapQty: null, materialValue: null, finishedValue: null, lossValue: null, conversionValue: null,
      excessValue: null, abnormalScrapValue: null, recoveredValue: null, journalEntryId: null, costs: [],
      lines: bm.lines.map((l) => { const need = requiredQty(l.quantity, l.wastagePct, qty, bm.batchQty); return { id: h.uid(), itemId: l.itemId, plannedQty: need, actualQty: need, stdQty: l.quantity, wastagePct: l.wastagePct, value: null }; }),
      ...extra };
    st.seq.set(companyId, n);
    st.orders.push(o);
    if (status === 'cancelled') o.status = 'cancelled';
    return o;
  };
  const labour = h.expenseAccounts(companyId).find((a) => a.code === '5200'), power = h.expenseAccounts(companyId).find((a) => a.code === '5300');
  // Three completed runs (the real completion arithmetic runs on the stock above), one cancelled, three still to make
  const o1 = order(bDate, '1200', -26, 'draft'); completeOrder(h, o1, { date: addDays(today, -25), goodQty: '1170', scrapQty: '18' }, true);
  const o2 = order(bTah, '2400', -19, 'draft'); completeOrder(h, o2, { date: addDays(today, -18), goodQty: '2310', scrapQty: '90' }, true);   // 90 scrapped is more than the normal 2%
  st.waste.set(pits, o1.number); st.waste.set(hulls, o2.number);
  const o3 = order(bBar, '500', -11, 'draft');
  completeOrder(h, o3, { date: addDays(today, -10), goodQty: '495', scrapQty: '5', costs: [
    ...(labour ? [{ kind: 'labour', description: 'Packing line, 10 days', accountId: labour.id, amount: '1800.00' }] : []),
    ...(power ? [{ kind: 'variable_overhead', description: 'Cooking line electricity', accountId: power.id, amount: '450.00' }] : [])] }, true);
  order(bDate, '600', -8, 'cancelled', { notes: 'Cancelled: the customer moved the order to next month.' });
  order(bDate, '1800', -2, 'draft', { plannedStart: addDays(today, 2), plannedEnd: addDays(today, 3), notes: 'Ramadan gift boxes for Al Rajhi Hypermarkets.' });
  order(bTah, '3000', -1, 'draft', { plannedStart: addDays(today, 2), plannedEnd: addDays(today, 4), notes: 'Needs more sesame than the store holds: order it before the start date.' });
  order(bBar, '400', -1, 'draft', { plannedStart: addDays(today, 3), plannedEnd: addDays(today, 3) });
}

/** A garnet abrasives plant (Gulf Garnet Abrasives): raw garnet, and used garnet bought back, are washed, dried and screened into grades. One run makes several grades from one feed, the cost is shared
 *  between them by weight, the fines and the magnetite are kept as reusable waste, and the loss above the normal rate is written off. The arithmetic is the same as the live module. */
export function seedGarnet(h: PH, companyId: string) {
  const today = h.today();
  const yard: Wh = { companyId, id: h.uid(), name: 'Raw material yard', nameAr: 'ساحة المواد الخام', isDefault: true }, fg: Wh = { companyId, id: h.uid(), name: 'Graded garnet store', nameAr: 'مخزن الجارنت المصنّف', isDefault: false };
  st.warehouses.push(yard, fg);
  const item = (sku: string, name: string, nameAr: string, unit: string, price: string | null, qty: string, cost: string | null, reorder: string | null = null) =>
    h.addItem(companyId, { sku, name, nameAr, unit, salePrice: price, reorderLevel: reorder, q: toQ(qty), v: cost ? divRoundHalfUp(toMinor(cost) * toQ(qty), 1000n) : 0n });
  // What the plant buys: raw garnet as it arrives, and used garnet bought back from the blasting yards
  const raw = item('GR-RAW', 'Raw garnet (as received)', 'جارنت خام (كما وصل)', 'kg', null, '60000', '0.85', '10000');
  const used = item('GR-USED', 'Used garnet (bought back)', 'جارنت مستعمل (مُعاد شراؤه)', 'kg', null, '24000', '0.22', '4000');
  const bag25 = item('PK-BAG25', 'Woven bag, 25 kg', 'كيس منسوج 25 كجم', 'pcs', null, '4000', '0.95', '800');
  const jumbo = item('PK-JUMBO', 'Jumbo bag, 1 tonne', 'كيس كبير 1 طن', 'pcs', null, '120', '14.00', '30');
  // What it sells: each grade is its own item, so each has its own stock, price and lot
  const g3060 = item('GG-3060', 'Garnet 30/60 mesh', 'جارنت 30/60 مش', 'kg', '1.60', '0', null, '3000');
  const g30100 = item('GG-30100', 'Garnet 30/100 mesh', 'جارنت 30/100 مش', 'kg', '1.45', '0', null, '3000');
  const g80 = item('GG-80', 'Garnet 80 mesh (waterjet)', 'جارنت 80 مش (القطع بالماء)', 'kg', '1.75', '0', null, '2000');
  const r3060 = item('RG-3060', 'Re-screened garnet 30/60 mesh', 'جارنت معاد غربلته 30/60 مش', 'kg', '0.95', '0', null, '2000');
  const r30100 = item('RG-30100', 'Re-screened garnet 30/100 mesh', 'جارنت معاد غربلته 30/100 مش', 'kg', '0.85', '0', null, '2000');
  // Reusable waste: what the screens kept back. It stays in stock for the next run until someone says it cannot be used (then it is disposed of, scrapped or sold)
  const fines = item('WS-FINES', 'Garnet fines, finer than 100 mesh (kept)', 'ناعم الجارنت أدق من 100 مش (محفوظ)', 'kg', null, '3200', '0.12');
  const heavy = item('WS-MAGNETITE', 'Magnetite and heavy sand (kept)', 'المغنتيت والرمل الثقيل (محفوظ)', 'kg', null, '1500', '0.05');

  const opening = h.stock(companyId).reduce((a, i) => a + i.v, 0n);
  if (opening > 0n) h.post(companyId, addDays(today, -40), 'Opening stock', [{ code: '1300', debit: opening }, { code: '3000', credit: opening }], true);
  h.post(companyId, addDays(today, -12), 'Plant labour and washing and drying power', [{ code: '5200', debit: 520000n }, { code: '5300', debit: 410000n }, { code: '1000', credit: 930000n }], true);

  const bom = (name: string, itemId: string, scrapPct: string, notes: string, feed: string, grades: string[]) => {
    const b: Bom = { id: h.uid(), companyId, name, itemId, batchQty: '1000', normalScrapPct: scrapPct, notes, status: 'active', trackLots: true, shelfLifeDays: null,
      lines: [{ id: h.uid(), itemId: feed, quantity: '1000', wastagePct: '0' }], costSplit: 'weight', mainUnitPrice: null, mainSharePct: null, coProducts: grades.map((g) => ({ itemId: g, unitPrice: null, sharePct: null })) };
    st.boms.push(b); return b.id;
  };
  const fRaw = bom('Raw garnet to grades 30/60, 30/100 and 80', g3060, '6', 'Crush, wash, dry and screen. One feed makes three grades; the cost is shared by weight. Fines above 6% are written off.', raw, [g30100, g80]);
  const fUsed = bom('Used garnet, re-screened to 30/60 and 30/100', r3060, '15', 'Used garnet from the blasting yards is dedusted, washed and re-screened. Breakage up to 15% is normal.', used, [r30100]);

  let n = 0;
  const order = (b: string, qty: string, daysAgoDate: number, extra: Partial<Order> = {}): Order => {
    const bm = st.boms.find((x) => x.id === b)!;
    const o: Order = { id: h.uid(), companyId, number: `PRD-${String(++n).padStart(4, '0')}`, bomId: b, itemId: bm.itemId, plannedQty: qty, batchQty: bm.batchQty, normalScrapPct: bm.normalScrapPct,
      orderDate: addDays(today, daysAgoDate), warehouseId: yard.id, outputWarehouseId: fg.id, costCentreId: null, status: 'draft', notes: null, plannedStart: null, plannedEnd: null,
      trackLots: bm.trackLots, shelfLifeDays: bm.shelfLifeDays, completedDate: null, goodQty: null, scrapQty: null, materialValue: null, finishedValue: null, lossValue: null, conversionValue: null,
      excessValue: null, abnormalScrapValue: null, recoveredValue: null, journalEntryId: null, costs: [],
      lines: bm.lines.map((l) => { const need = requiredQty(l.quantity, l.wastagePct, qty, bm.batchQty); return { id: h.uid(), itemId: l.itemId, plannedQty: need, actualQty: need, stdQty: l.quantity, wastagePct: l.wastagePct, value: null }; }),
      costSplit: bm.costSplit ?? 'weight', mainUnitPrice: null, mainSharePct: null,
      co: (bm.coProducts ?? []).map((g) => ({ id: h.uid(), itemId: g.itemId, unitPrice: null, sharePct: null, quantity: '0.000', value: null })), ...extra };
    st.seq.set(companyId, n); st.orders.push(o); return o;
  };
  const labour = h.expenseAccounts(companyId).find((a) => a.code === '5200'), power = h.expenseAccounts(companyId).find((a) => a.code === '5300');
  const costs = (l: string, p: string, note: string) => [
    ...(labour ? [{ kind: 'labour', description: `Plant crew, ${note}`, accountId: labour.id, amount: l }] : []),
    ...(power ? [{ kind: 'variable_overhead', description: `Washing and drying power, ${note}`, accountId: power.id, amount: p }] : [])];
  // 20,000 kg of raw garnet: 9,500 + 6,200 + 2,800 kg of grades and 1,500 kg lost on the screens (the normal rate allows 1,200 kg, so 300 kg is written off)
  const o1 = order(fRaw, '20000', -22);
  completeOrder(h, o1, { date: addDays(today, -21), goodQty: '9500', scrapQty: '1500', coProducts: [{ id: o1.co![0]!.id, quantity: '6200' }, { id: o1.co![1]!.id, quantity: '2800' }], lotNo: 'GG-B-0415', costs: costs('2400.00', '1800.00', '3 days') }, true);
  // 8,000 kg of used garnet: 4,100 + 2,750 kg of grades and 1,150 kg of breakage, inside the normal 15%
  const o2 = order(fUsed, '8000', -14);
  completeOrder(h, o2, { date: addDays(today, -13), goodQty: '4100', scrapQty: '1150', coProducts: [{ id: o2.co![0]!.id, quantity: '2750' }], lotNo: 'RG-B-0112', costs: costs('640.00', '520.00', '2 days') }, true);
  st.waste.set(fines, o1.number); st.waste.set(heavy, o1.number);
  order(fRaw, '15000', -2, { plannedStart: addDays(today, 2), plannedEnd: addDays(today, 4), notes: 'Waterjet customers have asked for 80 mesh: screen it finer.' });
  order(fUsed, '20000', -1, { plannedStart: addDays(today, 3), plannedEnd: addDays(today, 6), notes: 'More than the yard holds: the used garnet from the second customer is still to arrive.' });
  void [bag25, jumbo];
}

// ------------------------------------------------------------------ the routes
export function productionRoutes(h: PH): Route[] {
  const fail = h.fail;
  const nf = (): never => fail(404, 'Not found.', 'err.notFound');
  const on = (cid: string) => { if (!h.moduleOn(cid)) fail(403, 'This company does not use Production.', 'err.prodOff'); };
  const item = (cid: string, id: string) => h.stock(cid).find((i) => i.id === id);
  const itemOf = (cid: string, id: string) => item(cid, id) ?? nf();
  const wh = (id: string) => st.warehouses.find((w) => w.id === id);
  const bomOf = (id: string) => { const b = st.boms.find((x) => x.id === id) ?? nf(); h.inCo(b.companyId); on(b.companyId); h.can(b.companyId, false); return b; };
  const orderOf = (id: string) => { const o = st.orders.find((x) => x.id === id) ?? nf(); h.inCo(o.companyId); on(o.companyId); h.can(o.companyId, false); return o; };
  const text = (v: unknown, max = 200) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
  const qty = (v: unknown, key: string, message: string, allowZero = false): string => {
    const s = String(v ?? '').replace(/,/g, '').trim();
    if (!/^\d+(\.\d{1,3})?$/.test(s) || Number(s) > 1e12 || (!allowZero && Number(s) === 0)) return fail(400, message, key);
    return s;
  };
  const co = (m: RegExpMatchArray) => { const id = h.inCo(m[1]!); on(id); return id; };
  const B = '^\\/api\\/companies\\/([\\w-]+)\\/production';
  const R = (re: string) => new RegExp(`${B}${re}$`);

  // ---- reusable waste (the same rules as src/books/productionService.ts: the stock goes out at average cost; disposed and scrapped go to 5360, sold goes to cost of sales)
  const mainStore = (cid: string) => st.warehouses.find((w) => w.companyId === cid && w.isDefault) ?? st.warehouses.find((w) => w.companyId === cid)!;
  const wasteView = (id: string) => {
    const stock = [...st.waste.entries()].filter(([itemId]) => item(id, itemId)).map(([itemId, lastOrder]) => ({ it: itemOf(id, itemId), lastOrder })).filter(({ it }) => it.q > 0n).sort((a, b) => a.it.name.localeCompare(b.it.name))
      .map(({ it, lastOrder }) => { const o = st.orders.find((x) => x.number === lastOrder); return { itemId: it.id, itemName: it.name, itemNameAr: it.nameAr, sku: it.sku, unit: it.unit, warehouseId: mainStore(id).id, warehouseName: mainStore(id).name,
        warehouseNameAr: mainStore(id).nameAr, qty: milliToString(it.q), value: fromMinor(it.v), lastOrder, lastDate: o?.completedDate ?? null }; });
    const history = st.wasteLog.filter((w) => w.companyId === id).slice().reverse().map((w) => { const it = itemOf(id, w.itemId), c = w.contactId ? h.customer(id, w.contactId) : null;
      return { id: w.id, date: w.date, action: w.action, qty: w.qty, value: w.value, reason: w.reason, itemName: it.name, itemNameAr: it.nameAr, unit: it.unit, warehouseName: mainStore(id).name, warehouseNameAr: mainStore(id).nameAr,
        contactName: c?.name ?? null, contactNameAr: c?.nameAr ?? null, noteNumber: w.number, noteId: w.id }; });
    return { stock, history, totalValue: fromMinor(stock.reduce((t, r) => t + toMinor(r.value), 0n)) };
  };
  const recordWaste = (id: string, b: Record<string, unknown>) => {
    const action = ['dispose', 'scrap', 'sell'].includes(String(b.action)) ? (b.action as 'dispose' | 'scrap' | 'sell') : fail(400, 'Choose what became of the waste: dispose, scrap or sell.', 'err.wasteAction');
    const it = typeof b.itemId === 'string' && st.waste.has(b.itemId) ? itemOf(id, b.itemId) : nf();
    const date = typeof b.date === 'string' && DATE.test(b.date) ? b.date : fail(400, 'Enter the date.', 'err.wasteDate');
    const q = qty(b.quantity, 'err.wasteQty', 'Enter the quantity as a number above 0 (up to 3 decimals).');
    const buyer = action === 'sell' ? (typeof b.contactId === 'string' && h.customer(id, b.contactId) ? b.contactId : fail(400, 'Choose the buyer.', 'err.wasteBuyer')) : null;
    const want = toQ(q);
    if (it.q < want) fail(400, `There is only ${milliToString(it.q)} of this waste in the warehouse.`, 'err.wasteStock');
    const cost = want === it.q ? it.v : divRoundHalfUp(it.v * want, it.q);
    const label = action === 'dispose' ? 'disposed of' : action === 'scrap' ? 'scrapped' : 'sold';
    const number = `GDN-W${String(++st.wasteSeq).padStart(3, '0')}`;
    if (cost > 0n) h.post(id, date, `${number} · production waste ${label}`, [{ code: action === 'sell' ? '5000' : '5360', debit: cost }, { code: '1300', credit: cost }], false);
    it.q -= want; it.v -= cost;
    const reason = text(b.reason);
    const row: WasteLog = { id: h.uid(), companyId: id, date, action, itemId: it.id, qty: q, value: fromMinor(cost), reason, contactId: buyer, number };
    st.wasteLog.push(row);
    return { id: row.id, noteId: row.id, number, value: row.value };
  };
  // ---- the monthly summary, from the completed runs of the month (the same figures and the same tie-out as the live module)
  const summary = (id: string, month: string | null) => {
    const done = st.orders.filter((o) => o.companyId === id && o.status === 'completed' && o.completedDate);
    const m = month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month) ? month : (done.map((o) => o.completedDate!).sort().pop() ?? h.today()).slice(0, 7);
    const from = `${m}-01`, to = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).toISOString().slice(0, 10);
    const os = done.filter((o) => o.completedDate! >= from && o.completedDate! <= to);
    const sum = (f: (o: Order) => string | null) => os.reduce((t, o) => t + toMinor(f(o) ?? '0'), 0n);
    const sumQ = (f: (o: Order) => string | null) => os.reduce((t, o) => t + toQ(f(o) ?? '0'), 0n);
    const coQ = (o: Order) => (o.co ?? []).reduce((t, k) => t + toQ(k.quantity), 0n);
    const good = os.reduce((t, o) => t + toQ(o.goodQty ?? '0') + coQ(o), 0n), scrap = sumQ((o) => o.scrapQty);
    const material = sum((o) => o.materialValue), finished = sum((o) => o.finishedValue), recovered = sum((o) => o.recoveredValue), conversion = sum((o) => o.conversionValue), loss = sum((o) => o.lossValue);
    const madeBy = new Map<string, { q: bigint; v: bigint; n: number }>();
    for (const o of os) {
      const coV = (o.co ?? []).reduce((t, k) => t + toMinor(k.value ?? '0'), 0n);
      const add = (itemId: string, q: bigint, v: bigint) => { const c = madeBy.get(itemId) ?? { q: 0n, v: 0n, n: 0 }; madeBy.set(itemId, { q: c.q + q, v: c.v + v, n: c.n + 1 }); };
      if (toQ(o.goodQty ?? '0') > 0n) add(o.itemId, toQ(o.goodQty ?? '0'), toMinor(o.finishedValue ?? '0') - coV);
      for (const k of o.co ?? []) if (toQ(k.quantity) > 0n) add(k.itemId, toQ(k.quantity), toMinor(k.value ?? '0'));
    }
    const made = [...madeBy.entries()].map(([itemId, c]) => { const it = itemOf(id, itemId);
      return { itemId, itemName: it.name, itemNameAr: it.nameAr, sku: it.sku, unit: it.unit, qty: milliToString(c.q), value: fromMinor(c.v), orders: c.n, unitCost: c.q > 0n ? fromMinor(divRoundHalfUp(c.v * 1000n, c.q)) : null }; })
      .sort((a, b) => a.itemName.localeCompare(b.itemName));
    const matBy = new Map<string, { p: bigint; u: bigint; v: bigint }>();
    for (const o of os) for (const l of o.lines) { const c = matBy.get(l.itemId) ?? { p: 0n, u: 0n, v: 0n }; matBy.set(l.itemId, { p: c.p + toQ(l.plannedQty), u: c.u + toQ(l.actualQty), v: c.v + toMinor(l.value ?? '0') }); }
    const materials = [...matBy.entries()].map(([itemId, c]) => { const it = itemOf(id, itemId);
      return { itemId, itemName: it.name, itemNameAr: it.nameAr, sku: it.sku, unit: it.unit, planned: milliToString(c.p), used: milliToString(c.u), value: fromMinor(c.v), difference: milliToString(c.u - c.p) }; })
      .sort((a, b) => toMinor(b.value) > toMinor(a.value) ? 1 : toMinor(b.value) < toMinor(a.value) ? -1 : a.itemName.localeCompare(b.itemName));
    const kinds = new Map<string, bigint>();
    for (const o of os) for (const k of o.costs) kinds.set(k.kind, (kinds.get(k.kind) ?? 0n) + toMinor(k.amount ?? '0'));
    const costs = [...kinds.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([kind, v]) => ({ kind, amount: fromMinor(v) }));
    const wl = st.wasteLog.filter((w) => w.companyId === id && w.date >= from && w.date <= to);
    const waste = ['dispose', 'scrap', 'sell'].flatMap((action) => { const by = new Map<string, { q: bigint; v: bigint }>();
      for (const w of wl.filter((x) => x.action === action)) { const c = by.get(w.itemId) ?? { q: 0n, v: 0n }; by.set(w.itemId, { q: c.q + toQ(w.qty), v: c.v + toMinor(w.value) }); }
      return [...by.entries()].map(([itemId, c]) => { const it = itemOf(id, itemId); return { action, itemId, itemName: it.name, itemNameAr: it.nameAr, unit: it.unit, qty: milliToString(c.q), value: fromMinor(c.v) }; }); });
    const tot = (act: string) => wl.filter((w) => w.action === act).reduce((t, w) => t + toMinor(w.value), 0n);
    const still = wasteView(id);
    const change = finished + recovered - material, ledger = conversion - loss;
    return {
      month: m, from, to,
      totals: { orders: os.length, material: fromMinor(material), conversion: fromMinor(conversion), finished: fromMinor(finished), loss: fromMinor(loss), excess: fromMinor(sum((o) => o.excessValue)), abnormalScrap: fromMinor(sum((o) => o.abnormalScrapValue)),
        recovered: fromMinor(recovered), scrapQty: milliToString(scrap), goodQty: milliToString(good), yieldPct: good + scrap > 0n ? (Number((good * 10000n) / (good + scrap)) / 100).toFixed(2) : null },
      made, materials, costs, kept: [], waste,
      wasteTotals: { disposed: fromMinor(tot('dispose')), scrapped: fromMinor(tot('scrap')), sold: fromMinor(tot('sell')) },
      stillReusable: { value: still.totalValue, items: still.stock.length },
      inventory: { stockOut: fromMinor(material), stockIn: fromMinor(finished + recovered), change: fromMinor(change), ledgerMovement: fromMinor(ledger), conversion: fromMinor(conversion), lossWrittenOff: fromMinor(loss), agrees: change === ledger },
      wastage: { fromRuns: fromMinor(loss), disposedScrapped: fromMinor(tot('dispose') + tot('scrap')), books: fromMinor(loss + tot('dispose') + tot('scrap')), other: '0.00' },
    };
  };

  const bomRow = (b: Bom) => { const it = itemOf(b.companyId, b.itemId); return { id: b.id, name: b.name, itemId: b.itemId, itemName: it.name, itemSku: it.sku, unit: it.unit, batchQty: b.batchQty, normalScrapPct: b.normalScrapPct,
    notes: b.notes, status: b.status, trackLots: b.trackLots, shelfLifeDays: b.shelfLifeDays, lineCount: b.lines.length, coCount: (b.coProducts ?? []).length, costSplit: b.costSplit ?? 'weight', mainUnitPrice: b.mainUnitPrice ?? null, mainSharePct: b.mainSharePct ?? null }; };
  const lotOf = (o: Order) => st.lots.find((l) => l.orderId === o.id) ?? null;
  const orderRow = (o: Order) => { const it = itemOf(o.companyId, o.itemId), b = st.boms.find((x) => x.id === o.bomId)!;
    return { id: o.id, number: o.number, bomId: o.bomId, bomName: b.name, itemId: o.itemId, itemName: it.name, itemSku: it.sku, unit: it.unit, plannedQty: o.plannedQty, orderDate: o.orderDate,
      warehouseId: o.warehouseId, outputWarehouseId: o.outputWarehouseId, warehouseName: wh(o.warehouseId)?.name ?? '', costCentreId: o.costCentreId, status: o.status, notes: o.notes, plannedStart: o.plannedStart,
      plannedEnd: o.plannedEnd, processorId: null, processorName: null, trackLots: o.trackLots, shelfLifeDays: o.shelfLifeDays, completedDate: o.completedDate, goodQty: o.goodQty, scrapQty: o.scrapQty,
      materialValue: o.materialValue, finishedValue: o.finishedValue, lossValue: o.lossValue, conversionValue: o.conversionValue, excessValue: o.excessValue, abnormalScrapValue: o.abnormalScrapValue,
      recoveredValue: o.recoveredValue, normalScrapPct: o.normalScrapPct, batchQty: o.batchQty, journalEntryId: o.journalEntryId }; };
  const orderFull = (o: Order) => {
    const lines = o.lines.map((l) => { const it = itemOf(o.companyId, l.itemId);
      return { id: l.id, itemId: l.itemId, itemName: it.name, itemSku: it.sku, unit: it.unit, plannedQty: l.plannedQty, actualQty: l.actualQty, value: l.value, available: milliToString(it.q),
        short: o.status === 'draft' ? toQ(l.actualQty) > it.q : false }; });
    const accounts = h.expenseAccounts(o.companyId);
    const costs = o.costs.map((k) => { const a = accounts.find((x) => x.id === k.accountId); return { id: k.id, kind: k.kind, description: k.description, accountId: k.accountId, accountCode: a?.code ?? '', accountName: a?.name ?? '',
      poolAmount: k.poolAmount, normalCapacity: k.normalCapacity, amount: k.amount, billId: k.billId, billNumber: null }; });
    const lot = lotOf(o);
    const lots = st.lots.filter((l) => l.orderId === o.id).map((l) => ({ id: l.id, itemId: l.itemId, itemName: itemOf(o.companyId, l.itemId).name, lotNo: l.lotNo, producedQty: l.producedQty, usedQty: l.usedQty, producedDate: l.producedDate, expiryDate: l.expiryDate }));
    const coProducts = (o.co ?? []).map((k) => { const it = itemOf(o.companyId, k.itemId);
      return { id: k.id, itemId: k.itemId, itemName: it.name, itemSku: it.sku, unit: it.unit, warehouseId: o.outputWarehouseId, warehouseName: wh(o.outputWarehouseId)?.name ?? '', unitPrice: k.unitPrice, sharePct: k.sharePct, quantity: k.quantity, value: k.value }; });
    const mainValue = o.status === 'completed' ? fromMinor(toMinor(o.finishedValue ?? '0') - (o.co ?? []).reduce((t, k) => t + toMinor(k.value ?? '0'), 0n)) : null;
    return { ...orderRow(o), costSplit: o.costSplit ?? 'weight', mainUnitPrice: o.mainUnitPrice ?? null, mainSharePct: o.mainSharePct ?? null, coProducts, mainValue, lots, lines, costs, outputs: [], lot: lot ? { id: lot.id, lotNo: lot.lotNo, producedQty: lot.producedQty, usedQty: lot.usedQty, producedDate: lot.producedDate, expiryDate: lot.expiryDate } : null,
      lotUses: [], anyShort: o.status === 'draft' && lines.some((l) => l.short) };
  };

  /** What each draft order still needs of each material against the stock held (as the real plan: quantities only). */
  type Need = { orderId: string; number: string; itemId: string; itemName: string; unit: string | null; warehouseId: string; warehouseName: string; qty: string; available: string };
  const draftNeeds = (cid: string, ids: string[] | null, from: string | null, to: string | null) => {
    const orders = st.orders.filter((o) => o.companyId === cid && o.status === 'draft' && (!ids || ids.includes(o.id)) && (!from || (o.plannedStart !== null && o.plannedStart >= from)) && (!to || (o.plannedStart !== null && o.plannedStart <= to)))
      .sort((a, b) => (a.plannedStart ?? '9999').localeCompare(b.plannedStart ?? '9999') || a.number.localeCompare(b.number));
    const needs: Need[] = orders.flatMap((o) => o.lines.map((l) => { const it = itemOf(cid, l.itemId); return { orderId: o.id, number: o.number, itemId: l.itemId, itemName: it.name, unit: it.unit, warehouseId: o.warehouseId,
      warehouseName: wh(o.warehouseId)?.name ?? '', qty: l.actualQty, available: milliToString(it.q) }; }));
    return { orders, needs };
  };
  const addUp = (needs: Need[]) => {
    const groups = new Map<string, Need[]>();
    for (const n of needs) groups.set(`${n.itemId}|${n.warehouseId}`, [...(groups.get(`${n.itemId}|${n.warehouseId}`) ?? []), n]);
    return [...groups.values()].map((g) => { const g0 = g[0]!; const total = g.reduce((a, n) => a + toQ(n.qty), 0n), avail = toQ(g0.available); const short = total > avail ? total - avail : 0n;
      return { itemId: g0.itemId, itemName: g0.itemName, unit: g0.unit, warehouseName: g0.warehouseName, needed: milliToString(total), available: milliToString(avail), short: milliToString(short),
        clash: g.length >= 2 && total > avail && g.every((n) => toQ(n.qty) <= avail), orders: g.map((n) => ({ id: n.orderId, number: n.number, needed: n.qty })) }; });
  };

  return [
    ['GET', R('\\/pick'), (m) => { const id = co(m);
      return { items: h.stock(id).filter((i) => i.status === 'active').sort((a, b) => a.name.localeCompare(b.name)).map((i) => ({ id: i.id, sku: i.sku, name: i.name, nameAr: i.nameAr, unit: i.unit })),
        warehouses: st.warehouses.filter((w) => w.companyId === id).map((w) => ({ id: w.id, name: w.name, nameAr: w.nameAr, isDefault: w.isDefault })), costCentres: h.costCentres(id),
        expenseAccounts: h.expenseAccounts(id).filter((a) => !EXCLUDED.includes(a.code)), suppliers: h.suppliers(id) }; }],
    ['GET', R('\\/boms'), (m) => { const id = co(m); return st.boms.filter((b) => b.companyId === id).sort((a, b) => Number(a.status === 'archived') - Number(b.status === 'archived') || a.name.localeCompare(b.name)).map(bomRow); }],
    ['POST', R('\\/boms'), (m, b) => { const id = co(m); h.can(id, true); return { id: saveBom(id, b ?? {}) }; }],
    ['GET', /^\/api\/boms\/([\w-]+)$/, (m) => { const b = bomOf(m[1]!);
      return { ...bomRow(b), coProducts: (b.coProducts ?? []).map((g) => { const it = itemOf(b.companyId, g.itemId); return { id: g.itemId, itemId: g.itemId, unitPrice: g.unitPrice, sharePct: g.sharePct, itemName: it.name, itemSku: it.sku, unit: it.unit }; }), lines: b.lines.map((l) => { const it = itemOf(b.companyId, l.itemId); return { id: l.id, itemId: l.itemId, quantity: l.quantity, wastagePct: l.wastagePct, itemName: it.name, itemSku: it.sku, unit: it.unit }; }) }; }],
    ['POST', /^\/api\/boms\/([\w-]+)$/, (m, b) => { const x = bomOf(m[1]!); h.can(x.companyId, true); saveBom(x.companyId, b ?? {}, x.id); return { id: x.id }; }],
    ['GET', R('\\/availability'), (m, _b, q) => { const id = co(m);
      const bm = st.boms.find((x) => x.id === q.get('bomId') && x.companyId === id) ?? nf();
      const want = qty(q.get('qty'), 'err.orderQty', 'Enter how many units to make (more than 0, up to 3 decimals).');
      const rows = bm.lines.map((l) => ({ l, it: itemOf(id, l.itemId) }));
      const lines = rows.map(({ l, it }) => { const needed = requiredQty(l.quantity, l.wastagePct, want, bm.batchQty); const short = toQ(needed) > it.q ? toQ(needed) - it.q : 0n;
        return { itemId: l.itemId, itemName: it.name, unit: it.unit, needed, available: milliToString(it.q), short: milliToString(short) }; });
      const maxQty = maxMakeable(rows.map(({ l, it }) => ({ quantity: l.quantity, wastagePct: l.wastagePct, available: milliToString(it.q) })), bm.batchQty);
      return { bomId: bm.id, bomName: bm.name, itemName: itemOf(id, bm.itemId).name, qty: want, canMake: lines.length > 0 && lines.every((l) => l.short === '0.000'), maxQty, lines }; }],
    ['GET', R('\\/requirements'), (m, _b, q) => { const id = co(m);
      const raw = q.get('orderIds'); const ids = raw === null ? null : raw.split(',').filter(Boolean);
      const from = q.get('from') && DATE.test(q.get('from')!) ? q.get('from')! : null, to = q.get('to') && DATE.test(q.get('to')!) ? q.get('to')! : null;
      const { orders, needs } = draftNeeds(id, ids, from, to); const lines = addUp(needs);
      return { orders: orders.map((o) => ({ id: o.id, number: o.number, itemName: itemOf(id, o.itemId).name, plannedQty: o.plannedQty, plannedStart: o.plannedStart, plannedEnd: o.plannedEnd, warehouseName: wh(o.warehouseId)?.name ?? '' })),
        lines, clashes: lines.filter((l) => l.clash).length, shortCount: lines.filter((l) => l.short !== '0.000').length }; }],
    ['GET', R('\\/calendar'), (m, _b, q) => { const id = co(m);
      const mm = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(q.get('month') ?? '')) ?? fail(400, 'Choose a month as YYYY-MM.', 'err.month');
      const first = `${mm[1]}-${mm[2]}-01`, last = new Date(Date.UTC(Number(mm[1]), Number(mm[2]), 0)).toISOString().slice(0, 10);
      const { orders, needs } = draftNeeds(id, null, null, last);
      const inMonth = orders.filter((o) => o.plannedStart && (o.plannedEnd ?? o.plannedStart) >= first);
      const short = new Set(addUp(needs).flatMap((l) => (l.short !== '0.000' ? l.orders.map((o) => o.id) : [])));
      const days = new Map<string, Order[]>();
      for (const o of inMonth) for (let d = o.plannedStart!; d <= (o.plannedEnd ?? o.plannedStart!); d = addDays(d, 1)) if (d >= first && d <= last) days.set(d, [...(days.get(d) ?? []), o]);
      return { month: `${mm[1]}-${mm[2]}`, days: [...days.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([date, os]) => { const ids = new Set(os.map((o) => o.id));
        const clashing = addUp(needs.filter((n) => ids.has(n.orderId))).filter((l) => l.clash);
        return { date, clash: clashing.length > 0, clashItems: clashing.map((l) => l.itemName),
          orders: os.map((o) => ({ id: o.id, number: o.number, itemName: itemOf(id, o.itemId).name, plannedQty: o.plannedQty, plannedStart: o.plannedStart, plannedEnd: o.plannedEnd, short: short.has(o.id) })) }; }) }; }],
    ['GET', R('\\/lots'), (m, _b, q) => { const id = co(m);
      const days = q.get('days') !== null && /^\d{1,5}$/.test(q.get('days')!) ? Number(q.get('days')) : null; const asOf = q.get('asOf') && DATE.test(q.get('asOf')!) ? q.get('asOf')! : h.today();
      return st.lots.filter((l) => l.companyId === id && (days === null || (l.expiryDate !== null && l.expiryDate <= addDays(asOf, days) && toQ(l.producedQty) > toQ(l.usedQty))))
        .sort((a, b) => (a.expiryDate ?? '9999').localeCompare(b.expiryDate ?? '9999') || b.producedDate.localeCompare(a.producedDate) || a.lotNo.localeCompare(b.lotNo))
        .map((l) => { const it = itemOf(id, l.itemId), o = st.orders.find((x) => x.id === l.orderId)!;
          return { id: l.id, lotNo: l.lotNo, itemId: l.itemId, itemName: it.name, itemSku: it.sku, unit: it.unit, warehouseName: wh(l.warehouseId)?.name ?? '', orderNumber: o.number, orderId: o.id, producedQty: l.producedQty, usedQty: l.usedQty,
            left: milliToString(toQ(l.producedQty) - toQ(l.usedQty)), producedDate: l.producedDate, expiryDate: l.expiryDate,
            daysLeft: l.expiryDate ? Math.round((Date.parse(l.expiryDate) - Date.parse(asOf)) / 86_400_000) : null }; }); }],
    ['GET', R('\/waste'), (m) => { const id = co(m); return wasteView(id); }],
    ['POST', R('\/waste'), (m, b) => { const id = co(m); h.can(id, true); return recordWaste(id, b ?? {}); }],
    ['GET', R('\/summary'), (m, _b, q) => { const id = co(m); return summary(id, q.get('month')); }],
    ['GET', R('\\/processor-bills'), (m) => { co(m); return []; }],
    ['GET', R('\\/orders'), (m, _b, q) => { const id = co(m); const t = (q.get('q') ?? '').trim().toLowerCase();
      return st.orders.filter((o) => o.companyId === id).map(orderRow).filter((r) => !t || r.number.toLowerCase().includes(t) || r.itemName.toLowerCase().includes(t) || r.bomName.toLowerCase().includes(t))
        .sort((a, b) => Number(a.status !== 'draft') - Number(b.status !== 'draft') || b.orderDate.localeCompare(a.orderDate)); }],
    ['POST', R('\\/orders'), (m, b) => { const id = co(m); h.can(id, true); return { id: saveOrder(id, b ?? {}) }; }],
    ['GET', /^\/api\/production-orders\/([\w-]+)$/, (m) => orderFull(orderOf(m[1]!))],
    ['POST', /^\/api\/production-orders\/([\w-]+)$/, (m, b) => { const o = orderOf(m[1]!); h.can(o.companyId, true); saveOrder(o.companyId, b ?? {}, o.id); return { id: o.id }; }],
    ['POST', /^\/api\/production-orders\/([\w-]+)\/complete$/, (m, b) => { const o = orderOf(m[1]!); h.can(o.companyId, true); return completeOrder(h, o, b ?? {}, false); }],
    ['POST', /^\/api\/production-orders\/([\w-]+)\/cancel$/, (m) => { const o = orderOf(m[1]!); h.can(o.companyId, true);
      if (o.status !== 'draft') fail(400, 'Only a draft order can be cancelled.', 'err.orderNotDraft'); o.status = 'cancelled'; return { ok: true }; }],
  ];

  function saveBom(companyId: string, i: Record<string, unknown>, id?: string): string {
    const name = text(i.name, 120) ?? fail(400, 'Enter the name of the formula.', 'err.bomName');
    if (!i.itemId) fail(400, 'Choose the item this formula makes.', 'err.bomItem');
    const itemId = String(i.itemId); itemOf(companyId, itemId);
    const batch = qty(i.batchQty, 'err.bomBatch', 'Enter how many units one batch makes (more than 0, up to 3 decimals).');
    const scrap = String(i.normalScrapPct ?? '0').replace(/,/g, '').trim() || '0';
    if (!/^\d+(\.\d{1,2})?$/.test(scrap) || Number(scrap) > 100) fail(400, 'The normal scrap rate is a percentage from 0 to 100.', 'err.bomScrapPct');
    const trackLots = i.trackLots === true; const rawShelf = String(i.shelfLifeDays ?? '').trim(); let shelf: number | null = null;
    if (rawShelf !== '') {
      if (!/^\d{1,5}$/.test(rawShelf) || Number(rawShelf) === 0) fail(400, 'The shelf life is a whole number of days, more than 0.', 'err.shelfLife');
      if (!trackLots) fail(400, 'Turn on lots to give a shelf life.', 'err.shelfLifeNeedsLots');
      shelf = Number(rawShelf);
    }
    const raw = Array.isArray(i.lines) ? (i.lines as Record<string, unknown>[]) : [];
    if (raw.length === 0) fail(400, 'Add at least one material.', 'err.bomNoLines');
    const seen = new Set<string>(); const lines: BomLine[] = [];
    for (const l of raw) {
      const q = qty(l.quantity, 'err.bomLineQty', 'Enter the quantity of each material (more than 0, up to 3 decimals).');
      const w = String(l.wastagePct ?? '0').replace(/,/g, '').trim() || '0';
      if (!/^\d+(\.\d{1,2})?$/.test(w) || Number(w) > 100) fail(400, 'Wastage is a percentage from 0 to 100.', 'err.bomWastage');
      const lid = String(l.itemId ?? ''); itemOf(companyId, lid);
      if (lid === itemId) fail(400, 'A formula cannot use the item it makes as a material.', 'err.bomSelf');
      if (seen.has(lid)) fail(400, 'Each material can be listed once.', 'err.bomDuplicate');
      seen.add(lid); lines.push({ id: h.uid(), itemId: lid, quantity: q, wastagePct: w });
    }
    // the other grades of the run and how the cost is shared (as src/books/productionService.ts cleanGrades)
    const split = (COST_SPLITS as readonly string[]).includes(String(i.costSplit ?? 'weight')) ? String(i.costSplit ?? 'weight') : fail(400, 'Choose how the cost is shared: by weight, by selling value or by percentage.', 'err.bomSplit');
    const money = (v: unknown) => { const t = String(v ?? '').replace(/,/g, '').trim(); if (t === '') return null; if (!/^\d+(\.\d{1,2})?$/.test(t) || Number(t) <= 0) fail(400, 'Enter the selling price per unit as an amount more than 0.', 'err.bomGradePrice'); return t; };
    const pctOf = (v: unknown) => { const t = String(v ?? '').replace(/,/g, '').trim(); if (t === '') return null; if (!/^\d+(\.\d{1,2})?$/.test(t) || Number(t) <= 0 || Number(t) > 100) fail(400, 'A share is a percentage more than 0 and up to 100.', 'err.bomSharePct'); return t; };
    const gradeSeen = new Set<string>(); const grades: { itemId: string; unitPrice: string | null; sharePct: string | null }[] = [];
    for (const g of (Array.isArray(i.coProducts) ? (i.coProducts as Record<string, unknown>[]) : [])) {
      const gid = String(g.itemId ?? ''); if (!gid) fail(400, 'Choose the item of each grade.', 'err.bomGradeItem');
      const gi = itemOf(companyId, gid);
      if (gid === itemId) fail(400, 'A grade cannot be the item the formula already makes.', 'err.bomGradeSelf');
      if (gradeSeen.has(gid)) fail(400, 'Each grade can be listed once.', 'err.bomGradeDuplicate');
      if (seen.has(gid)) fail(400, 'A grade of the run cannot also be one of its materials.', 'err.bomGradeMaterial');
      if (gi.unit !== itemOf(companyId, itemId).unit) fail(400, 'The grades of one run must use the same unit as the main item.', 'err.bomGradeUnit');
      gradeSeen.add(gid); grades.push({ itemId: gid, unitPrice: split === 'value' ? money(g.unitPrice) : null, sharePct: split === 'percent' ? pctOf(g.sharePct) : null });
    }
    const mainPrice = split === 'value' ? money(i.mainUnitPrice) : null, mainPct = split === 'percent' ? pctOf(i.mainSharePct) : null;
    if (grades.length > 0 && split === 'value' && (!mainPrice || grades.some((g) => !g.unitPrice))) fail(400, 'To share the cost by selling value, give every grade, the main item included, its selling price.', 'err.bomSplitPrices');
    if (grades.length > 0 && split === 'percent') {
      if (!mainPct || grades.some((g) => !g.sharePct)) fail(400, 'To share the cost by percentage, give every grade, the main item included, its share.', 'err.bomSplitShares');
      if (grades.reduce((t, g) => t + Math.round(Number(g.sharePct) * 100), Math.round(Number(mainPct) * 100)) !== 10000) fail(400, 'The shares must add up to 100%.', 'err.bomSplitTotal');
    }
    if (st.boms.some((b) => b.companyId === companyId && b.id !== id && b.name.toLowerCase() === name.toLowerCase())) fail(400, 'A formula with this name already exists.', 'err.bomDuplicateName');
    const v = { name, itemId, batchQty: batch, normalScrapPct: scrap, notes: text(i.notes, 1000), status: (i.status === 'archived' ? 'archived' : 'active') as Bom['status'], trackLots, shelfLifeDays: shelf, lines,
      costSplit: grades.length ? split : 'weight', mainUnitPrice: mainPrice, mainSharePct: mainPct, coProducts: grades };
    if (id) { Object.assign(st.boms.find((b) => b.id === id) ?? nf(), v); return id; }
    const nid = h.uid(); st.boms.push({ id: nid, companyId, ...v }); return nid;
  }

  function saveOrder(companyId: string, i: Record<string, unknown>, id?: string): string {
    const bm = st.boms.find((b) => b.id === i.bomId && b.companyId === companyId) ?? nf();
    if (bm.status !== 'active') fail(400, 'This formula is archived. Choose another, or make it active again.', 'err.orderBomArchived');
    const planned = qty(i.plannedQty, 'err.orderQty', 'Enter how many units to make (more than 0, up to 3 decimals).');
    const date = i.orderDate && DATE.test(String(i.orderDate)) ? String(i.orderDate) : fail(400, 'Enter the date of the order.', 'err.orderDate');
    const whId = typeof i.warehouseId === 'string' && i.warehouseId ? i.warehouseId : mainStore(companyId).id;
    const outId = typeof i.outputWarehouseId === 'string' && i.outputWarehouseId ? i.outputWarehouseId : whId;
    if (!wh(whId) || !wh(outId)) nf();
    const day = (v: unknown): string | null => (v === undefined || v === null || v === '' ? null : typeof v === 'string' && DATE.test(v) && !Number.isNaN(Date.parse(v)) ? v : fail(400, 'Enter the planned dates as dates, the end not before the start.', 'err.orderPlanDates'));
    const ps = day(i.plannedStart), pe = day(i.plannedEnd);
    if (pe && (!ps || pe < ps)) fail(400, 'Enter the planned dates as dates, the end not before the start.', 'err.orderPlanDates');
    const lines: OLine[] = bm.lines.map((l) => { const need = requiredQty(l.quantity, l.wastagePct, planned, bm.batchQty); return { id: h.uid(), itemId: l.itemId, plannedQty: need, actualQty: need, stdQty: l.quantity, wastagePct: l.wastagePct, value: null }; });
    const costs = i.costs === undefined ? undefined : cleanCosts(companyId, i.costs as Record<string, unknown>[]);
    const v = { bomId: bm.id, itemId: bm.itemId, plannedQty: planned, batchQty: bm.batchQty, normalScrapPct: bm.normalScrapPct, orderDate: date, warehouseId: whId, outputWarehouseId: outId,
      costCentreId: typeof i.costCentreId === 'string' && i.costCentreId ? i.costCentreId : null, notes: text(i.notes, 1000), plannedStart: ps, plannedEnd: pe, trackLots: bm.trackLots, shelfLifeDays: bm.shelfLifeDays, lines,
      costSplit: bm.costSplit ?? 'weight', mainUnitPrice: bm.mainUnitPrice ?? null, mainSharePct: bm.mainSharePct ?? null,
      co: (bm.coProducts ?? []).map((g) => ({ id: h.uid(), itemId: g.itemId, unitPrice: g.unitPrice, sharePct: g.sharePct, quantity: '0.000', value: null })) };
    if (id) {
      const cur = st.orders.find((o) => o.id === id) ?? nf();
      if (cur.status !== 'draft') fail(400, 'Only a draft order can be changed.', 'err.orderNotDraft');
      Object.assign(cur, v); if (costs) cur.costs = costs; return id;
    }
    const n = (st.seq.get(companyId) ?? 0) + 1; st.seq.set(companyId, n);
    const o: Order = { id: h.uid(), companyId, number: `PRD-${String(n).padStart(4, '0')}`, status: 'draft', completedDate: null, goodQty: null, scrapQty: null, materialValue: null, finishedValue: null, lossValue: null,
      conversionValue: null, excessValue: null, abnormalScrapValue: null, recoveredValue: null, journalEntryId: null, costs: costs ?? [], ...v };
    st.orders.push(o); return o.id;
  }

  function cleanCosts(companyId: string, raw: Record<string, unknown>[] | undefined): OCost[] {
    const out: OCost[] = [];
    for (const c of raw ?? []) {
      const kind = (COST_KINDS as readonly string[]).includes(String(c.kind)) ? (c.kind as CostKind) : fail(400, 'Choose what kind of cost this is.', 'err.costKind');
      const amount = String(c.amount ?? '').replace(/,/g, '').trim();
      if (!/^\d+(\.\d{1,2})?$/.test(amount) || Number(amount) === 0) fail(400, 'Enter each cost as an amount more than 0.', 'err.costAmount');
      let cap: string | null = null;
      if ((FIXED_KINDS as readonly string[]).includes(kind)) cap = qty(c.normalCapacity, 'err.costCapacity', 'A fixed overhead or depreciation needs the normal capacity of the plant, in units for the same period as the amount.');
      const a = h.expenseAccounts(companyId).find((x) => x.id === c.accountId);
      if (!a || EXCLUDED.includes(a.code)) fail(400, 'Only a production cost can be moved into the cost of stock: not selling, administration or storage costs.', 'err.costAccount');
      out.push({ id: h.uid(), kind, description: text(c.description, 200), accountId: a!.id, poolAmount: amount, normalCapacity: cap, amount: null, billId: null });
    }
    return out;
  }
}

/** Complete production, as src/books/productionService.ts: materials out at the average cost, finished goods in at that cost plus the conversion costs, abnormal waste written off. */
function completeOrder(h: PH, o: Order, c: Record<string, unknown>, seed: boolean) {
  const fail = h.fail;
  if (o.status !== 'draft') fail(400, 'Only a draft order can be completed.', 'err.orderNotDraft');
  const date = c.date && DATE.test(String(c.date)) ? String(c.date) : fail(400, 'Enter the date the production was completed.', 'err.orderDate');
  const stock = h.stock(o.companyId);
  const fgItem = stock.find((i) => i.id === o.itemId)!;
  const lotNo = o.trackLots ? text(c.lotNo) ?? o.number : null;
  let expiry: string | null = null;
  if (o.trackLots) {
    if (c.expiryDate) { if (!DATE.test(String(c.expiryDate)) || String(c.expiryDate) < date) fail(400, 'The expiry date cannot be before the day of production.', 'err.lotExpiry'); expiry = String(c.expiryDate); }
    else if (o.shelfLifeDays) expiry = addDays(date, o.shelfLifeDays);
    if (st.lots.some((l) => l.companyId === o.companyId && l.itemId === o.itemId && l.lotNo === lotNo)) fail(400, 'That lot number is already used for this item.', 'err.lotDuplicate');
  }
  const qtyIn = (v: unknown) => { const s = String(v ?? '0').replace(/,/g, '').trim() || '0'; return /^\d+(\.\d{1,3})?$/.test(s) ? s : fail(400, 'Enter the good quantity and the scrapped quantity as numbers (up to 3 decimals).', 'err.prodOutput'); };
  const good = qtyIn(c.goodQty), scrap = qtyIn(c.scrapQty);
  // the good quantity of each other grade counts as good output with the main grade's
  for (const g of (c.coProducts as { id?: string; quantity?: unknown }[] | undefined) ?? []) {
    const k = (o.co ?? []).find((x) => x.id === g.id) ?? fail(404, 'Not found.', 'err.notFound');
    k.quantity = qtyIn(g.quantity);
  }
  const made = (o.co ?? []).filter((k) => toQ(k.quantity) > 0n);
  const totalGood = milliToString(made.reduce((t, k) => t + toQ(k.quantity), toQ(good)));
  if (toQ(totalGood) + toQ(scrap) === 0n) fail(400, 'Enter the good quantity or the scrapped quantity.', 'err.prodOutput');
  for (const l of (c.lines as { id?: string; actualQty?: unknown }[] | undefined) ?? []) {
    const line = o.lines.find((x) => x.id === l.id) ?? fail(404, 'Not found.', 'err.notFound');
    const a = String(l.actualQty ?? '0').replace(/,/g, '').trim();
    if (!/^\d+(\.\d{1,3})?$/.test(a)) fail(400, 'Enter the quantity used as a number (up to 3 decimals).', 'err.prodLineQty');
    line.actualQty = a;
  }
  // The conversion costs of the run, shared out on the units made (good and scrapped) as the database function does
  const units = milliToString(toQ(totalGood) + toQ(scrap));
  const rawCosts = c.costs as Record<string, unknown>[] | undefined;
  const costs: OCost[] = rawCosts === undefined ? o.costs : rawCosts.map((k) => {
    const kind = (COST_KINDS as readonly string[]).includes(String(k.kind)) ? (k.kind as CostKind) : fail(400, 'Choose what kind of cost this is.', 'err.costKind');
    const amount = String(k.amount ?? '').replace(/,/g, '').trim();
    if (!/^\d+(\.\d{1,2})?$/.test(amount) || Number(amount) === 0) fail(400, 'Enter each cost as an amount more than 0.', 'err.costAmount');
    const cap = (FIXED_KINDS as readonly string[]).includes(kind) ? qtyIn(k.normalCapacity) : null;
    const acc = h.expenseAccounts(o.companyId).find((x) => x.id === k.accountId);
    if (!acc || EXCLUDED.includes(acc.code)) fail(400, 'Only a production cost can be moved into the cost of stock: not selling, administration or storage costs.', 'err.costAccount');
    return { id: h.uid(), kind, description: text(k.description), accountId: acc!.id, poolAmount: amount, normalCapacity: cap, amount: null, billId: null };
  });
  for (const k of costs) k.amount = absorbedCost(k.kind, k.poolAmount, k.normalCapacity, units);

  // The value of each material at the average cost of what the store holds; refused when the store holds less than the run uses
  const used = o.lines.map((l) => { const it = stock.find((i) => i.id === l.itemId)!; const q = toQ(l.actualQty);
    if (q > it.q) fail(400, `Not enough stock of ${it.name}: the run uses ${l.actualQty} and the store holds ${milliToString(it.q)}.`, 'err.prodNotEnough');
    return { l, it, q, value: it.q === 0n ? 0n : divRoundHalfUp(it.v * q, it.q) }; });
  const f = runFigures({ lines: used.map((u) => ({ value: fromMinor(u.value), actualQty: u.l.actualQty, allowedQty: u.l.plannedQty })), costs: costs.map((k) => ({ absorbed: k.amount! })),
    goodQty: totalGood, scrapQty: scrap, normalScrapPct: o.normalScrapPct, recovered: '0' });

  // The books: the conversion costs move into stock, and the abnormal loss goes to Production wastage. Materials and finished goods are both on Inventory.
  let entryId: string | null = null;
  const conversion = toMinor(f.conversion), loss = toMinor(f.loss);
  if (conversion > 0n || loss > 0n) {
    const lines: { accountId?: string; code?: string; debit?: bigint; credit?: bigint }[] = [];
    if (conversion > 0n) { lines.push({ code: '1300', debit: conversion }); for (const k of costs) lines.push({ accountId: k.accountId, credit: toMinor(k.amount!) }); }
    if (loss > 0n) lines.push({ code: '5360', debit: loss }, { code: '1300', credit: loss });
    entryId = h.post(o.companyId, date, `${o.number} · production`, lines, seed);
  }
  for (const u of used) { u.it.q -= u.q; u.it.v -= u.value; u.l.value = fromMinor(u.value); }
  // share the cost of the run among the grades (the same rule as the database), each grade into stock at its own share
  const shares = toQ(totalGood) > 0n ? splitJointCost(f.finished, (o.costSplit ?? 'weight') as 'weight' | 'value' | 'percent', [{ key: 'main', qty: good, unitPrice: o.mainUnitPrice, sharePct: o.mainSharePct },
    ...made.map((k) => ({ key: k.id, qty: k.quantity, unitPrice: k.unitPrice, sharePct: k.sharePct }))]) : [{ key: 'main', qty: good, value: '0.00', unitCost: null }];
  const mainShare = shares[0]!.value;
  fgItem.q += toQ(good); fgItem.v += toMinor(mainShare);
  for (const k of made) { const it = stock.find((i) => i.id === k.itemId)!; const sh = shares.find((x) => x.key === k.id)!; k.value = sh.value; it.q += toQ(k.quantity); it.v += toMinor(sh.value); }
  Object.assign(o, { status: 'completed' as const, completedDate: date, goodQty: good, scrapQty: scrap, materialValue: f.material, finishedValue: f.finished, lossValue: f.loss, conversionValue: f.conversion,
    excessValue: f.excess, abnormalScrapValue: f.abnormalScrap, recoveredValue: f.recovered, journalEntryId: entryId, costs });
  if (o.trackLots) for (const k of made) st.lots.push({ id: h.uid(), companyId: o.companyId, orderId: o.id, itemId: k.itemId, lotNo: lotNo!, producedQty: k.quantity, usedQty: '0.000', producedDate: date, expiryDate: expiry, warehouseId: o.outputWarehouseId });
  if (o.trackLots && toQ(good) > 0n) st.lots.push({ id: h.uid(), companyId: o.companyId, orderId: o.id, itemId: o.itemId, lotNo: lotNo!, producedQty: good, usedQty: '0.000', producedDate: date, expiryDate: expiry, warehouseId: o.outputWarehouseId });
  return { materialValue: f.material, conversionValue: f.conversion, excessValue: f.excess, abnormalScrapValue: f.abnormalScrap, lossValue: f.loss, recoveredValue: f.recovered, finishedValue: f.finished,
    unitCost: shares[0]!.unitCost, grades: shares.map((x) => ({ itemId: x.key === 'main' ? o.itemId : (o.co ?? []).find((k) => k.id === x.key)!.itemId, qty: x.qty, value: x.value, unitCost: x.unitCost })), journalEntryId: entryId, lotNo: o.trackLots && toQ(good) > 0n ? lotNo : null, expiryDate: o.trackLots && toQ(good) > 0n ? expiry : null, expiredLots: [] as string[] };

  function text(v: unknown, max = 200) { return typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null; }
}
