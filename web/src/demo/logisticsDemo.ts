// The Logistics module in the browser-only demo (never touches a database). It answers the same routes as the live module (src/api/logistics.ts):
// jobs and the "Job completed" step, fleet, drivers, places, customer price lists, vehicle costs, Ready to invoice, storage by the square metre and
// the trip profit. Prices come from the real rules in src/logistics/pricing.ts, so what the client sees adds up.
import { jobAmount, isMissing, type Basis } from '../../../src/logistics/pricing.js';

type Body = Record<string, unknown> | undefined;
type Route = [string, RegExp, (m: RegExpMatchArray, b: Body, q: URLSearchParams) => unknown];
export interface LH {
  fail: (status: number, message: string, key?: string) => never;
  inCo: (id: string) => string;
  today: () => string;
  uid: () => string;
  addCustomer: (companyId: string, c: { name: string; nameAr: string; vat: string; terms: number }) => string;
  contactName: (id: string) => { name: string; nameAr: string | null } | null;
}

interface Place { id: string; name: string; nameAr: string | null; kind: string; city: string | null; address: string | null; status: string }
interface Vehicle { id: string; plateNo: string; name: string | null; vehicleType: string; capacityKg: string | null; make: string | null; model: string | null; modelYear: number | null;
  registrationExpiry: string | null; insuranceExpiry: string | null; inspectionExpiry: string | null; status: string; notes: string | null }
interface Driver { id: string; name: string; employeeContactId: string | null; phone: string | null; idNumber: string | null; licenceNo: string | null; licenceExpiry: string | null; status: string; notes: string | null }
interface Rate { id: string; customerId: string | null; customerName: string | null; name: string; basis: string; unitPrice: string | null; originId: string | null; destinationId: string | null;
  waitingHourRate: string | null; extraStopRate: string | null; fuelSurchargeRatePct: string | null; validFrom: string; validTo: string | null; status: string }
interface Job { id: string; number: string; customerId: string; status: string; pickupLocationId: string | null; pickupText: string | null; deliveryLocationId: string | null; deliveryText: string | null;
  pickupAt: string | null; deliveryDue: string | null; cargoDescription: string | null; weightKg: string | null; quantity: string | null; distanceKm: string | null; waitingHours: string; extraStops: number;
  vehicleId: string | null; driverId: string | null; rateId: string | null; agreedAmount: string | null; transportDocNo: string | null; customerReference: string | null; notes: string | null;
  completedAt: string | null; international: boolean; invoiceNumber?: string; invoiceDate?: string; supplierCost?: string }
interface Cost { id: string; vehicleId: string; kind: string; costDate: string; documentId: string; status: string; reference: string | null; payeeName: string | null; net: number; jobId: string | null;
  odometerKm: string | null; litres: string | null; notes: string | null }
interface Contract { id: string; customerId: string; name: string; nameAr: string | null; sqm: string; ratePerSqm: string; vatCode: string; startDate: string; endDate: string | null; status: string; notes: string | null; monthsBilled: number; billedTo: string | null }

const st = {
  places: [] as Place[], vehicles: [] as Vehicle[], drivers: [] as Driver[], rates: [] as Rate[], jobs: [] as Job[], costs: [] as Cost[], contracts: [] as Contract[],
  customers: [] as { id: string; name: string }[], seq: 0,
};
export const logisticsStore = st;

const money = (n: number) => n.toFixed(2);
const addDays = (iso: string, d: number) => { const x = new Date(`${iso}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + d); return x.toISOString().slice(0, 10); };
const upsert = <T extends { id: string }>(list: T[], id: unknown, make: () => T): T => { const hit = typeof id === 'string' ? list.find((x) => x.id === id) : undefined; if (hit) return hit; const n = make(); list.push(n); return n; };
const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : String(v));

export function seedLogistics(h: LH, companyId: string) {
  const today = h.today(), id = () => h.uid();
  const cust = (name: string, nameAr: string, vat: string, terms: number) => { const cid = h.addCustomer(companyId, { name, nameAr, vat, terms }); st.customers.push({ id: cid, name }); return cid; };
  const c1 = cust('Saudi Beverage Distribution', 'السعودية لتوزيع المشروبات', '300777111100003', 30), c2 = cust('Al Rajhi Building Materials', 'الراجحي لمواد البناء', '300777222200003', 45),
    c3 = cust('Eastern Pharma Supplies', 'الشرقية للمستلزمات الدوائية', '300777333300003', 30), c4 = cust('Jazan Fresh Produce', 'جازان للمنتجات الطازجة', '300777444400003', 15);
  const place = (name: string, nameAr: string, kind: string, city: string, address: string) => { const p: Place = { id: id(), name, nameAr, kind, city, address, status: 'active' }; st.places.push(p); return p.id; };
  const riyadh = place('Riyadh dry port', 'الميناء الجاف بالرياض', 'port', 'Riyadh', 'Dry Port Road'), jeddah = place('Jeddah Islamic Port', 'ميناء جدة الإسلامي', 'port', 'Jeddah', 'South Container Terminal'),
    dammam = place('Dammam warehouse', 'مستودع الدمام', 'depot', 'Dammam', '2nd Industrial City'), khobar = place('Khobar distribution centre', 'مركز التوزيع بالخبر', 'customer_site', 'Al Khobar', 'Prince Turki Street'),
    madinah = place('Madinah customer yard', 'ساحة العميل بالمدينة', 'customer_site', 'Madinah', 'Al Khalidiyah');
  const veh = (plate: string, name: string, type: string, cap: string, make: string, model: string, year: number, reg: number, ins: number, insp: number): string => {
    const v: Vehicle = { id: id(), plateNo: plate, name, vehicleType: type, capacityKg: cap, make, model, modelYear: year, registrationExpiry: addDays(today, reg), insuranceExpiry: addDays(today, ins),
      inspectionExpiry: addDays(today, insp), status: 'active', notes: null }; st.vehicles.push(v); return v.id;
  };
  const v1 = veh('ABC 1234', 'Truck 1', 'truck', '24000', 'Volvo', 'FH 460', 2022, 140, 96, 200), v2 = veh('KSA 5821', 'Truck 2', 'truck', '18000', 'Isuzu', 'FVR', 2021, 21, 210, 75),
    v3 = veh('RYD 9047', 'Trailer 1', 'trailer', '30000', 'Mercedes-Benz', 'Actros', 2023, 300, 280, 330), v4 = veh('JED 2210', 'Van 1', 'van', '1500', 'Toyota', 'Hiace', 2020, 8, 120, 60);
  const drv = (name: string, phone: string, idNo: string, lic: string, exp: number): string => { const d: Driver = { id: id(), name, employeeContactId: null, phone, idNumber: idNo, licenceNo: lic, licenceExpiry: addDays(today, exp), status: 'active', notes: null }; st.drivers.push(d); return d.id; };
  const d1 = drv('Mohammed Al Qahtani', '0551234567', '1098765432', 'L-4455120', 400), d2 = drv('Imran Khan', '0557654321', '2341267890', 'L-7781203', 38), d3 = drv('Saleh Al Mutairi', '0509988776', '1022334455', 'L-3029911', 520);
  const rate = (cu: string | null, name: string, basis: Basis, price: string, o: string | null, d: string | null, wait: string, stop: string, fuel: string): string => {
    const r: Rate = { id: id(), customerId: cu, customerName: cu ? st.customers.find((x) => x.id === cu)?.name ?? null : null, name, basis, unitPrice: price, originId: o, destinationId: d, waitingHourRate: wait, extraStopRate: stop,
      fuelSurchargeRatePct: fuel, validFrom: addDays(today, -200), validTo: null, status: 'active' }; st.rates.push(r); return r.id;
  };
  const r1 = rate(c1, 'Riyadh to Dammam, per trip', 'trip', '2400.00', riyadh, dammam, '120.00', '150.00', '3.00'), r2 = rate(c2, 'Jeddah port to Madinah, per ton', 'ton', '95.00', jeddah, madinah, '110.00', '140.00', '3.00'),
    r3 = rate(c3, 'Dammam to Khobar, per pallet', 'pallet', '38.00', dammam, khobar, '90.00', '100.00', '0.00'), r4 = rate(c4, 'Jazan produce, per km', 'km', '5.20', null, null, '100.00', '130.00', '2.00');
  const job = (cu: string, status: string, from: string, to: string, extra: Partial<Job>): Job => {
    const j: Job = { id: id(), number: `JOB-${String(++st.seq).padStart(4, '0')}`, customerId: cu, status, pickupLocationId: from, pickupText: null, deliveryLocationId: to, deliveryText: null, pickupAt: null, deliveryDue: null,
      cargoDescription: null, weightKg: null, quantity: null, distanceKm: null, waitingHours: '0', extraStops: 0, vehicleId: null, driverId: null, rateId: null, agreedAmount: null, transportDocNo: null,
      customerReference: null, notes: null, completedAt: null, international: false, ...extra }; st.jobs.push(j); return j;
  };
  const at = (d: number, hh = '08:00') => `${addDays(today, d)}T${hh}`;
  // delivered and invoiced (they feed the trip profit)
  job(c1, 'invoiced', riyadh, dammam, { cargoDescription: 'Bottled water, 22 pallets', quantity: '1', vehicleId: v1, driverId: d1, rateId: r1, pickupAt: at(-24), completedAt: at(-23, '17:40'), invoiceNumber: 'GF-0041', invoiceDate: addDays(today, -21), supplierCost: '0.00', customerReference: 'PO-77310' });
  job(c2, 'invoiced', jeddah, madinah, { cargoDescription: 'Steel rebar, 18 tons', weightKg: '18000', vehicleId: v2, driverId: d2, rateId: r2, pickupAt: at(-18), completedAt: at(-17, '19:10'), invoiceNumber: 'GF-0044', invoiceDate: addDays(today, -15), supplierCost: '0.00', customerReference: 'BM-2231' });
  job(c3, 'invoiced', dammam, khobar, { cargoDescription: 'Medical supplies, 26 pallets', quantity: '26', vehicleId: v4, driverId: d3, rateId: r3, pickupAt: at(-12), completedAt: at(-12, '15:20'), invoiceNumber: 'GF-0047', invoiceDate: addDays(today, -9), supplierCost: '180.00' });
  // delivered, waiting to be invoiced
  job(c1, 'delivered', riyadh, dammam, { cargoDescription: 'Soft drinks, 24 pallets', quantity: '1', vehicleId: v1, driverId: d1, rateId: r1, waitingHours: '2', extraStops: 1, pickupAt: at(-3), completedAt: at(-2, '16:30'), customerReference: 'PO-77402', transportDocNo: 'CMR-20841' });
  job(c2, 'delivered', jeddah, madinah, { cargoDescription: 'Cement bags, 22 tons', weightKg: '22000', vehicleId: v2, driverId: d2, rateId: r2, pickupAt: at(-2), completedAt: at(-1, '18:05'), customerReference: 'BM-2290' });
  job(c4, 'delivered', jeddah, madinah, { cargoDescription: 'Fresh produce', vehicleId: v4, driverId: d3, rateId: r4, pickupAt: at(-1), completedAt: at(-1, '11:45'), notes: 'Distance still to be entered by dispatch.' });
  // on the road, assigned and draft
  job(c3, 'in_transit', dammam, khobar, { cargoDescription: 'Cold-chain vaccines, 12 pallets', quantity: '12', vehicleId: v4, driverId: d3, rateId: r3, pickupAt: at(0, '06:30'), deliveryDue: addDays(today, 0) });
  job(c1, 'assigned', riyadh, dammam, { cargoDescription: 'Juice cartons, 20 pallets', quantity: '1', vehicleId: v1, driverId: d1, rateId: r1, pickupAt: at(1, '07:00'), deliveryDue: addDays(today, 1) });
  job(c2, 'draft', jeddah, madinah, { cargoDescription: 'Tiles, 20 tons', weightKg: '20000', rateId: r2, pickupAt: at(2, '09:00'), deliveryDue: addDays(today, 3) });
  // vehicle costs
  const cost = (vehicleId: string, kind: string, d: number, net: number, payee: string, jobId: string | null, extra: Partial<Cost> = {}) => st.costs.push({ id: id(), vehicleId, kind, costDate: addDays(today, d), documentId: id(), status: 'posted',
    reference: null, payeeName: payee, net, jobId, odometerKm: null, litres: null, notes: null, ...extra });
  cost(v1, 'fuel', -23, 640, 'Petromin', st.jobs[0]!.id, { litres: '290', odometerKm: '118420' }); cost(v1, 'tolls', -23, 40, 'Road tolls', st.jobs[0]!.id);
  cost(v2, 'fuel', -17, 510, 'Aldrees', st.jobs[1]!.id, { litres: '230' }); cost(v2, 'allowance', -17, 150, 'Driver trip allowance', st.jobs[1]!.id);
  cost(v4, 'fuel', -12, 95, 'Petromin', st.jobs[2]!.id, { litres: '43' }); cost(v3, 'maintenance', -30, 1850, 'Gulf Truck Service', null, { notes: 'Tyres and brake service' });
  cost(v1, 'fuel', -3, 705, 'Petromin', st.jobs[3]!.id, { litres: '318' });
  // storage by the square metre
  st.contracts.push({ id: id(), customerId: c3, name: 'Cold store, bays 4 to 6', nameAr: 'المخزن المبرد، الأحواض 4 إلى 6', sqm: '320.00', ratePerSqm: '28.00', vatCode: 'standard', startDate: addDays(today, -120), endDate: null, status: 'active',
    notes: null, monthsBilled: 3, billedTo: addDays(today, -35) }, { id: id(), customerId: c1, name: 'Dry store, hall B', nameAr: 'المخزن الجاف، القاعة ب', sqm: '650.00', ratePerSqm: '14.50', vatCode: 'standard', startDate: addDays(today, -80),
    endDate: null, status: 'active', notes: null, monthsBilled: 1, billedTo: addDays(today, -50) });
}

export function logisticsRoutes(h: LH): Route[] {
  const cname = (cid: string | null) => (cid ? h.contactName(cid)?.name ?? '' : '');
  const place = (pid: string | null) => st.places.find((p) => p.id === pid) ?? null;
  const vehOf = (vid: string | null) => st.vehicles.find((v) => v.id === vid) ?? null;
  const drvOf = (did: string | null) => st.drivers.find((d) => d.id === did) ?? null;
  const priceOf = (j: Job) => {
    const r = st.rates.find((x) => x.id === j.rateId); if (!r) return null;
    const res = jobAmount({ basis: r.basis as Basis, unitPrice: r.unitPrice ?? '0', waitingHourRate: r.waitingHourRate ?? '0', extraStopRate: r.extraStopRate ?? '0', fuelSurchargeRatePct: r.fuelSurchargeRatePct ?? '0' },
      { weightKg: j.weightKg, quantity: j.quantity, distanceKm: j.distanceKm, waitingHours: j.waitingHours, extraStops: j.extraStops });
    return res;
  };
  const jobRow = (j: Job) => ({ ...j, customerName: cname(j.customerId), pickupName: place(j.pickupLocationId)?.name ?? null, deliveryName: place(j.deliveryLocationId)?.name ?? null,
    plateNo: vehOf(j.vehicleId)?.plateNo ?? null, driverName: drvOf(j.driverId)?.name ?? null, price: j.agreedAmount ? null : priceOf(j) });
  const route = (j: Job) => `${place(j.pickupLocationId)?.name ?? j.pickupText ?? '—'} → ${place(j.deliveryLocationId)?.name ?? j.deliveryText ?? '—'}`;
  const job = (id: string) => st.jobs.find((j) => j.id === id) ?? h.fail(404, 'Not found.', 'err.notFound');
  const net = (j: Job): number | null => { if (j.agreedAmount) return Number(j.agreedAmount); const p = priceOf(j); return p && !isMissing(p) ? Number(p.total) : null; };
  const costOf = (jobId: string) => st.costs.filter((c) => c.jobId === jobId).reduce((a, c) => a + c.net, 0);
  const co = (m: RegExpMatchArray) => h.inCo(m[1]!);
  const B = '^\\/api\\/companies\\/([\\w-]+)\\/logistics';
  const R = (re: string) => new RegExp(`${B}${re}$`);
  const merge = <T extends object>(row: T, b: Body, keys: (keyof T)[]) => { for (const k of keys) if (b && k in b) (row as Record<string, unknown>)[k as string] = b[k as string] === '' ? null : b[k as string]; };
  return [
    ['GET', R('\\/pick'), (m) => { co(m); return { customers: st.customers, locations: st.places.filter((p) => p.status === 'active').map((p) => ({ id: p.id, name: p.name })),
      drivers: st.drivers.map((d) => ({ id: d.id, name: d.name })), vehicles: st.vehicles.map((v) => ({ id: v.id, plateNo: v.plateNo, name: v.name })), suppliers: [], bankAccounts: [], expenseAccounts: [],
      jobs: st.jobs.map((j) => ({ id: j.id, number: j.number })), employees: [], bases: ['trip', 'km', 'ton', 'container', 'pallet', 'day'], costKinds: ['fuel', 'maintenance', 'tolls', 'allowance', 'other'] }; }],
    ['GET', R('\\/alerts'), (m) => { co(m); const soon = addDays(h.today(), 60); const out: { kind: string; id: string; label: string; expiresOn: string; overdue: boolean }[] = [];
      for (const v of st.vehicles) for (const [k, d] of [['registration', v.registrationExpiry], ['insurance', v.insuranceExpiry], ['inspection', v.inspectionExpiry]] as const) if (d && d <= soon) out.push({ kind: k, id: v.id, label: v.plateNo, expiresOn: d, overdue: d < h.today() });
      for (const d of st.drivers) if (d.licenceExpiry && d.licenceExpiry <= soon) out.push({ kind: 'licence', id: d.id, label: d.name, expiresOn: d.licenceExpiry, overdue: d.licenceExpiry < h.today() });
      return out.sort((a, b) => a.expiresOn.localeCompare(b.expiresOn)); }],
    ['GET', R('\\/locations'), (m) => { co(m); return st.places; }],
    ['POST', R('\\/locations'), (m, b) => { co(m); const p = upsert(st.places, b?.id, () => ({ id: h.uid(), name: '', nameAr: null, kind: 'other', city: null, address: null, status: 'active' }));
      merge(p, b, ['name', 'nameAr', 'kind', 'city', 'address', 'status']); return { id: p.id }; }],
    ['GET', R('\\/vehicles'), (m) => { co(m); return st.vehicles; }],
    ['POST', R('\\/vehicles'), (m, b) => { co(m); const v = upsert(st.vehicles, b?.id, () => ({ id: h.uid(), plateNo: '', name: null, vehicleType: 'truck', capacityKg: null, make: null, model: null,
      modelYear: null, registrationExpiry: null, insuranceExpiry: null, inspectionExpiry: null, status: 'active', notes: null })); merge(v, b, ['plateNo', 'name', 'vehicleType', 'capacityKg', 'make', 'model', 'modelYear', 'registrationExpiry', 'insuranceExpiry', 'inspectionExpiry', 'status', 'notes']); return { id: v.id }; }],
    ['GET', R('\\/drivers'), (m) => { co(m); return st.drivers; }],
    ['POST', R('\\/drivers'), (m, b) => { co(m); const d = upsert(st.drivers, b?.id, () => ({ id: h.uid(), name: '', employeeContactId: null, phone: null, idNumber: null, licenceNo: null,
      licenceExpiry: null, status: 'active', notes: null })); merge(d, b, ['name', 'phone', 'idNumber', 'licenceNo', 'licenceExpiry', 'status', 'notes']); return { id: d.id }; }],
    ['GET', R('\\/rates'), (m) => { co(m); return st.rates; }],
    ['POST', R('\\/rates'), (m, b) => { co(m); const r = upsert(st.rates, b?.id, () => ({ id: h.uid(), customerId: null, customerName: null, name: '', basis: 'trip', unitPrice: '0.00', originId: null,
      destinationId: null, waitingHourRate: null, extraStopRate: null, fuelSurchargeRatePct: null, validFrom: h.today(), validTo: null, status: 'active' }));
      merge(r, b, ['customerId', 'name', 'basis', 'unitPrice', 'originId', 'destinationId', 'waitingHourRate', 'extraStopRate', 'fuelSurchargeRatePct', 'validFrom', 'validTo', 'status']); r.customerName = r.customerId ? cname(r.customerId) : null; return { id: r.id }; }],
    ['GET', R('\\/vehicle-costs'), (m, _b, q) => { co(m); const vid = q.get('vehicleId'); return st.costs.filter((c) => !vid || c.vehicleId === vid).sort((a, b) => b.costDate.localeCompare(a.costDate)).map((c) => {
      const v = vehOf(c.vehicleId); const vat = c.kind === 'tolls' ? 0 : c.net * 0.15; return { id: c.id, vehicleId: c.vehicleId, plateNo: v?.plateNo ?? '', kind: c.kind, costDate: c.costDate, documentId: c.documentId, status: c.status, reference: c.reference,
        payeeName: c.payeeName, netAmount: money(c.net), vatAmount: money(vat), totalAmount: money(c.net + vat), jobId: c.jobId, jobNumber: st.jobs.find((j) => j.id === c.jobId)?.number ?? null, odometerKm: c.odometerKm, litres: c.litres, notes: c.notes }; }); }],
    ['POST', R('\\/vehicle-costs'), (m, b) => { co(m); st.costs.push({ id: h.uid(), vehicleId: String(b?.vehicleId ?? ''), kind: String(b?.kind ?? 'other'), costDate: String(b?.costDate || h.today()), documentId: h.uid(), status: 'posted', reference: num(b?.reference),
      payeeName: num(b?.payeeName), net: Number(b?.amount ?? 0), jobId: num(b?.jobId), odometerKm: num(b?.odometerKm), litres: num(b?.litres), notes: num(b?.notes) }); return { id: st.costs[st.costs.length - 1]!.id }; }],
    ['GET', R('\\/jobs'), (m, _b, q) => { co(m); const s = q.get('status'), t = (q.get('q') ?? '').toLowerCase(); return st.jobs.filter((j) => (!s || j.status === s) && (!t || `${j.number} ${cname(j.customerId)} ${j.cargoDescription ?? ''}`.toLowerCase().includes(t)))
      .sort((a, b) => b.number.localeCompare(a.number)).map(jobRow); }],
    ['POST', R('\\/jobs'), (m, b) => { co(m); const j: Job = { id: h.uid(), number: `JOB-${String(++st.seq).padStart(4, '0')}`, customerId: String(b?.customerId ?? ''), status: 'draft', pickupLocationId: null, pickupText: null, deliveryLocationId: null, deliveryText: null,
      pickupAt: null, deliveryDue: null, cargoDescription: null, weightKg: null, quantity: null, distanceKm: null, waitingHours: '0', extraStops: 0, vehicleId: null, driverId: null, rateId: null, agreedAmount: null, transportDocNo: null,
      customerReference: null, notes: null, completedAt: null, international: false };
      merge(j, b, ['pickupLocationId', 'pickupText', 'deliveryLocationId', 'deliveryText', 'pickupAt', 'deliveryDue', 'weightKg', 'quantity', 'distanceKm', 'vehicleId', 'driverId', 'rateId', 'agreedAmount', 'transportDocNo', 'customerReference', 'notes', 'international']);
      j.cargoDescription = num(b?.cargoDescription); st.jobs.push(j); return { id: j.id }; }],
    ['GET', /^\/api\/logistics-jobs\/([\w-]+)$/, (m) => jobRow(job(m[1]!))],
    ['POST', /^\/api\/logistics-jobs\/([\w-]+)$/, (m, b) => { const j = job(m[1]!); merge(j, b, ['customerId', 'pickupLocationId', 'pickupText', 'deliveryLocationId', 'deliveryText', 'pickupAt', 'deliveryDue', 'weightKg', 'quantity', 'distanceKm', 'waitingHours',
      'extraStops', 'vehicleId', 'driverId', 'rateId', 'agreedAmount', 'transportDocNo', 'customerReference', 'notes', 'international']); j.cargoDescription = num(b?.cargoDescription) ?? j.cargoDescription; return { id: j.id }; }],
    ['POST', /^\/api\/logistics-jobs\/([\w-]+)\/move$/, (m, b) => { const j = job(m[1]!); const a = String(b?.action ?? '');
      const next: Record<string, [string[], string]> = { assign: [['draft'], 'assigned'], unassign: [['assigned'], 'draft'], start: [['assigned'], 'in_transit'], complete: [['in_transit'], 'delivered'], reopen: [['delivered'], 'in_transit'], cancel: [['draft', 'assigned', 'in_transit'], 'cancelled'] };
      const rule = next[a]; if (!rule || !rule[0].includes(j.status)) h.fail(400, 'This step is not possible now.', 'err.lgMove');
      if (a === 'assign' && (!j.vehicleId || !j.driverId)) h.fail(400, 'Choose a vehicle and a driver first.', 'err.lgAssign');
      j.status = rule![1]; j.completedAt = a === 'complete' ? new Date().toISOString().slice(0, 16) : a === 'reopen' ? null : j.completedAt; return { id: j.id, status: j.status }; }],
    ['GET', /^\/api\/logistics-jobs\/([\w-]+)\/bills$/, () => []],
    ['GET', R('\\/linkable-bills'), () => []],
    ['GET', R('\\/ready-to-invoice'), (m) => { co(m); return st.jobs.filter((j) => j.status === 'delivered').map((j) => { const p = priceOf(j); const n = net(j);
      return { id: j.id, number: j.number, international: j.international, customerId: j.customerId, customerName: cname(j.customerId), route: route(j), completedAt: j.completedAt, customerReference: j.customerReference,
        source: j.agreedAmount ? 'agreed' : st.rates.find((r) => r.id === j.rateId)?.name ?? null, missing: !j.agreedAmount && !j.rateId ? 'rate' : p && isMissing(p) ? p.missing : null, netAmount: n === null ? null : money(n) }; }); }],
    ['POST', R('\\/invoice-jobs'), (m, b) => { co(m); const ids = Array.isArray(b?.jobIds) ? (b!.jobIds as string[]) : []; let n = 0;
      for (const j of st.jobs) if (ids.includes(j.id) && j.status === 'delivered') { j.status = 'invoiced'; j.invoiceNumber = `GF-${String(48 + n).padStart(4, '0')}`; j.invoiceDate = h.today(); j.supplierCost = '0.00'; n++; }
      return { documentId: h.uid(), jobs: n }; }],
    ['GET', R('\\/trip-profit'), (m, _b, q) => { co(m); const from = q.get('from') || '', to = q.get('to') || ''; const rows = st.jobs.filter((j) => j.status === 'invoiced' && (!from || (j.invoiceDate ?? '') >= from) && (!to || (j.invoiceDate ?? '') <= to)).map((j) => {
      const rev = net(j) ?? 0, vc = costOf(j.id), sc = Number(j.supplierCost ?? 0); return { id: j.id, number: j.number, customerName: cname(j.customerId), plateNo: vehOf(j.vehicleId)?.plateNo ?? null, invoiceNumber: j.invoiceNumber ?? '', invoiceDate: j.invoiceDate ?? '',
        revenue: money(rev), vehicleCost: money(vc), supplierCost: money(sc), profit: money(rev - vc - sc), _v: j.vehicleId, _r: rev, _vc: vc, _sc: sc }; });
      const by = new Map<string | null, { jobs: number; r: number; vc: number; sc: number }>();
      for (const r of rows) { const a = by.get(r._v) ?? { jobs: 0, r: 0, vc: 0, sc: 0 }; a.jobs++; a.r += r._r; a.vc += r._vc; a.sc += r._sc; by.set(r._v, a); }
      const T = rows.reduce((a, r) => ({ r: a.r + r._r, vc: a.vc + r._vc, sc: a.sc + r._sc }), { r: 0, vc: 0, sc: 0 });
      return { rows: rows.map(({ _v, _r, _vc, _sc, ...x }) => x), byVehicle: [...by].map(([vid, a]) => ({ vehicleId: vid, plateNo: vehOf(vid)?.plateNo ?? null, jobs: a.jobs, revenue: money(a.r), vehicleCost: money(a.vc), supplierCost: money(a.sc), profit: money(a.r - a.vc - a.sc) })),
        totals: { jobs: rows.length, revenue: money(T.r), vehicleCost: money(T.vc), supplierCost: money(T.sc), profit: money(T.r - T.vc - T.sc) },
        unbilled: (() => { const u = st.jobs.filter((j) => (j.status === 'delivered' || j.status === 'in_transit') && costOf(j.id) + Number(j.supplierCost ?? 0) > 0).map((j) => { const vc = costOf(j.id), sc = Number(j.supplierCost ?? 0);
          return { id: j.id, number: j.number, customerName: cname(j.customerId), plateNo: vehOf(j.vehicleId)?.plateNo ?? null, status: j.status, deliveredOn: j.completedAt ? j.completedAt.slice(0, 10) : null, vehicleCost: money(vc), supplierCost: money(sc), cost: money(vc + sc), _vc: vc, _sc: sc }; });
          const V = u.reduce((x, r) => x + r._vc, 0), Sx = u.reduce((x, r) => x + r._sc, 0);
          return { rows: u.map(({ _vc, _sc, ...x }) => x), totals: { jobs: u.length, vehicleCost: money(V), supplierCost: money(Sx), cost: money(V + Sx) } }; })() }; }],
    ['GET', R('\\/storage\\/contracts'), (m) => { co(m); return st.contracts.map((c) => ({ ...c, customerName: cname(c.customerId) })); }],
    ['POST', R('\\/storage\\/contracts'), (m, b) => { co(m); const c = upsert(st.contracts, b?.id, () => ({ id: h.uid(), customerId: '', name: '', nameAr: null, sqm: '0', ratePerSqm: '0',
      vatCode: 'standard', startDate: h.today(), endDate: null, status: 'active', notes: null, monthsBilled: 0, billedTo: null })); merge(c, b, ['customerId', 'name', 'nameAr', 'sqm', 'ratePerSqm', 'vatCode', 'startDate', 'endDate', 'status', 'notes']); return { id: c.id }; }],
    ['GET', R('\\/storage\\/due'), (m) => { co(m); const today = h.today(); return st.contracts.filter((c) => c.status === 'active').map((c) => { const from = addDays(c.billedTo ?? c.startDate, c.billedTo ? 1 : 0), end = addDays(from, 29);
      const days = 30, amt = Number(c.sqm) * Number(c.ratePerSqm); return end <= today ? { contractId: c.id, customerId: c.customerId, customerName: cname(c.customerId), name: c.name, sqm: c.sqm, ratePerSqm: c.ratePerSqm, periodStart: from, periodEnd: end, days, monthDays: 30, amount: money(amt) } : null; })
      .filter(Boolean); }],
    ['POST', R('\\/storage\\/invoice'), (m, b) => { co(m); const items = Array.isArray(b?.items) ? (b!.items as { contractId: string }[]) : []; let n = 0;
      for (const it of items) { const c = st.contracts.find((x) => x.id === it.contractId); if (c) { c.monthsBilled++; c.billedTo = addDays(c.billedTo ?? c.startDate, 30); n++; } } return { documentId: h.uid(), months: n }; }],
  ];
}
