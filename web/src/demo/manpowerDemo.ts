// The Manpower rental module in the browser-only demo (never touches a database). It answers the same routes as the live module (rules, contracts, rate
// cards, assignments, reminders, charge types) and ALSO the parts not built in the live software yet: timesheets with approval, the payroll and invoice
// outputs, advance salary, pass-through charges and the reports. Those last pages are marked "Demo preview" on screen. All numbers come from the real
// rules in src/manpower/rules.ts and src/books/payroll.ts, so what the client sees adds up.
import * as R from '../../../src/manpower/rules.js';
import * as Pay from '../../../src/books/payroll.js';
import { fromMinor, toMinor } from '../../../src/money.js';

type Body = Record<string, unknown> | undefined;
type Route = [string, RegExp, (m: RegExpMatchArray, b: Body, q: URLSearchParams) => unknown];
export interface H {
  fail: (status: number, message: string, key?: string) => never;
  inCo: (id: string) => string;
  canPost: (companyId: string) => void;
  today: () => string;
  uid: () => string;
  userName: () => string;
  /** Adds a person to the demo's contacts and HRM; returns the contact id. */
  addWorker: (companyId: string, w: { name: string; nameAr: string; no: string; nationality: string; basic: bigint; housing: bigint; transport: bigint; joinDate: string; jobTitle: string; iban: string }) => string;
  addCustomer: (companyId: string, c: { name: string; nameAr: string; vat: string; terms: number }) => string;
  addHrDoc: (companyId: string, contactId: string, kind: string, number: string, expiry: string) => void;
  contactName: (id: string) => { name: string; nameAr: string | null } | null;
  profile: (contactId: string) => { basic: bigint; housing: bigint; transport: bigint; other: bigint; joinDate: string; nationality: string; registeredOn: string | null } | null;
  hrDocs: (companyId: string) => { id: string; contactId: string; kind: string; expiryDate: string | null }[];
  country: (companyId: string) => string;
}

const s = fromMinor, m = toMinor;
const money = (b: bigint) => s(b);
const half = (n: bigint, d: bigint) => (n >= 0n ? (n * 2n + d) / (2n * d) : -((-n * 2n + d) / (2n * d)));
const vat15 = (net: bigint) => half(net * 15n, 100n);
const hrs = (h: number) => (h / 100).toFixed(2);

// ------------------------------------------------------------------ the demo's data
interface Rate { id: string; role: string; per: 'hour' | 'day' | 'month'; rate: string; effectiveFrom: string; effectiveTo: string | null }
interface Ctr { id: string; companyId: string; number: string; customerId: string; reference: string | null; startDate: string; endDate: string | null; billingCycle: string; cutOffDay: number;
  paymentTermsDays: number; otMult: number; restDayMult: number; holidayMult: number; minGuaranteedHours: string; retentionPct: string; vatCode: string; costCentreId: string | null;
  passThrough: boolean; status: string; notes: string | null; rates: Rate[] }
interface Asg { id: string; companyId: string; contractId: string; workerId: string; role: string; site: string | null; startDate: string; endDate: string | null; billRate: string; billPer: 'hour' | 'day' | 'month';
  shiftPattern: string | null; status: string; replacesId: string | null; allowOverlap: boolean; viaAjeer: boolean; ajeerNo: string | null; ajeerFrom: string | null; ajeerTo: string | null; ajeerStatus: string | null; payRate: string | null }
type TsStatus = 'draft' | 'submitted' | 'customer_approved' | 'internally_approved' | 'locked' | 'disputed';
interface Ts { id: string; companyId: string; assignmentId: string; month: string; status: TsStatus; rows: R.DayRow[]; reasons: Record<string, string>; events: { at: string; by: string; text: string }[];
  customer?: { by: string; on: string; stamp: boolean }; disputed?: { date: string; note: string }[] }
interface Adv { id: string; companyId: string; workerId: string; number: string; requestedOn: string; amount: bigint; reason: string; status: 'requested' | 'approved' | 'paid' | 'cleared' | 'rejected';
  approvedBy: string | null; paidOn: string | null; method: 'bank' | 'cash' | null; plan: { kind: 'fixed' | 'percent'; value: string }; recovered: { month: string; amount: bigint }[]; consent: { name: string; on: string } | null; overrideReason: string | null }
interface Chg { id: string; companyId: string; contractId: string; typeCode: string; description: string; workerId: string | null; cost: bigint; month: string }
interface ChgType { id: string; companyId: string; code: string; name: string; nameAr: string | null; markupPct: string; billable: boolean; status: string }
interface Credit { id: string; number: string; invoiceKey: string; customerName: string; on: string; total: bigint; reason: string }

const accrued = new Set<string>();   // the month-end entries posted in the demo: company + month + kind
const store = { ctrs: [] as Ctr[], asgs: [] as Asg[], ts: [] as Ts[], advs: [] as Adv[], chgs: [] as Chg[], types: [] as ChgType[], credits: [] as Credit[],
  settings: { rules: {} as Record<string, unknown>, reviews: {} as Record<string, { reviewed: string; status: string }> },
  posted: new Map<string, { number: string; on: string }>(), payrollAdj: [] as { tsId: string; workerId: string; month: string; note: string; amount: bigint }[],
  customers: new Map<string, string>(), seq: 0, creditSeq: 0, advSeq: 0 };

export const manpowerStore = store;

function rules(): R.Rules { return { ...R.RULE_DEFAULTS, ...(store.settings.rules as Partial<R.Rules>) }; }

// ------------------------------------------------------------------ calculations (the real rules)
const dayBuckets = (rows: R.DayRow[]) => R.perDayBuckets(rows, rules());
const sumB = R.sumBuckets;
const ctrOf = (id: string) => store.ctrs.find((c) => c.id === id)!;
const asgOf = (id: string) => store.asgs.find((a) => a.id === id)!;
const isApproved = (t: Ts) => t.status === 'internally_approved' || t.status === 'locked';
function rateOn(c: Ctr, role: string, day: string, fallback: { rate: string; per: 'hour' | 'day' | 'month' }) {
  const r = c.rates.find((x) => x.role.toLowerCase() === role.toLowerCase() && x.effectiveFrom <= day && (!x.effectiveTo || x.effectiveTo >= day));
  return r ? { rate: r.rate, per: r.per } : fallback;
}

export interface InvLine { workerId: string; worker: string; role: string; label: string; kind: string; hours: number; rate: string; amount: bigint; tsId: string }
export interface Invoice { key: string; contractId: string; contractNumber: string; customer: string; reference: string | null; supplyFrom: string; supplyTo: string; lines: InvLine[]; charges: { description: string; net: bigint }[];
  subtotal: bigint; vat: bigint; total: bigint; retention: bigint; status: 'draft' | 'posted'; number: string; postedOn: string | null; dueOn: string; tsIds: string[]; creditNote: string | null }

/** Draft invoices from the approved timesheets of a month: one per customer contract and billing period (so a cut-off day splits the month correctly). */
export function invoices(companyId: string, month?: string): Invoice[] {
  const r = rules(), groups = new Map<string, Invoice>();
  for (const t of store.ts.filter((x) => x.companyId === companyId && isApproved(x) && (!month || x.month === month))) {
    const a = asgOf(t.assignmentId), c = ctrOf(a.contractId), w = H0.contactName(a.workerId)?.name ?? '';
    const perDay = dayBuckets(t.rows), byPeriod = new Map<string, { from: string; to: string; days: { date: string; b: R.Buckets }[] }>();
    for (const d of perDay) { const p = R.billingPeriod(d.date, c.cutOffDay); const g = byPeriod.get(p.from) ?? { from: p.from, to: p.to, days: [] }; g.days.push(d); byPeriod.set(p.from, g); }
    const biggest = [...byPeriod.values()].sort((x, y) => y.days.length - x.days.length)[0]?.from;
    for (const g of byPeriod.values()) {
      const key = `${c.id}|${g.from}`;
      const inv = groups.get(key) ?? { key, contractId: c.id, contractNumber: c.number, customer: H0.contactName(c.customerId)?.name ?? '', reference: c.reference, supplyFrom: g.from, supplyTo: g.to, lines: [], charges: [], subtotal: 0n, vat: 0n, total: 0n,
        retention: 0n, status: 'draft' as const, number: '', postedOn: null, dueOn: R.addDays(g.to, c.paymentTermsDays), tsIds: [], creditNote: null };
      const first = g.days[0]!.date, last = g.days.at(-1)!.date;
      const rt = rateOn(c, a.role, last, { rate: a.billRate, per: a.billPer });
      const terms: R.BillTerms = { billRate: m(rt.rate), per: rt.per, otMult: c.otMult, restDayMult: c.restDayMult, holidayMult: c.holidayMult, minGuaranteedHours: g.from === biggest ? Math.round(Number(c.minGuaranteedHours) * 100) : 0 };
      const lines = R.billLines(sumB(g.days.map((d) => d.b)), terms, r);
      const nice: Record<string, string> = { regular: 'Regular hours', overtime: 'Overtime', restDay: 'Rest-day work', holiday: 'Public-holiday work', minimum: 'Minimum guaranteed hours (shortfall)' };
      for (const l of lines) inv.lines.push({ workerId: a.workerId, worker: w, role: a.role, label: nice[l.key]!, kind: l.key, hours: l.hours, rate: s(l.rate), amount: l.amount, tsId: t.id });
      void first;
      if (!inv.tsIds.includes(t.id)) inv.tsIds.push(t.id);
      groups.set(key, inv);
    }
  }
  const out: Invoice[] = [];
  for (const inv of groups.values()) {
    const c = ctrOf(inv.contractId), mo = inv.supplyTo.slice(0, 7);
    // pass-through charges: only for contracts that agreed to them; billable ones with their mark-up, absorbed ones stay a cost
    if (c.passThrough) for (const ch of store.chgs.filter((x) => x.contractId === c.id && x.month === inv.supplyTo.slice(0, 7))) {
      const ty = store.types.find((x) => x.code === ch.typeCode);
      if (ty?.billable) inv.charges.push({ description: `${ty.name}${ch.description ? ': ' + ch.description : ''}`, net: ch.cost + half(ch.cost * BigInt(Math.round(Number(ty.markupPct) * 100)), 10000n) });
    }
    void mo;
    inv.subtotal = inv.lines.reduce((a, l) => a + l.amount, 0n) + inv.charges.reduce((a, l) => a + l.net, 0n);
    inv.vat = inv.lines.reduce((a, l) => a + vat15(l.amount), 0n) + inv.charges.reduce((a, l) => a + vat15(l.net), 0n);
    inv.total = inv.subtotal + inv.vat;
    inv.retention = half(inv.subtotal * BigInt(Math.round(Number(c.retentionPct) * 100)), 10000n);
    const p = store.posted.get(inv.key);
    if (p) { inv.status = 'posted'; inv.number = p.number; inv.postedOn = p.on; inv.creditNote = store.credits.find((x) => x.invoiceKey === inv.key)?.number ?? null; } else inv.number = `DRAFT-${c.number.slice(-3)}-${inv.supplyTo.slice(5, 7)}${inv.supplyTo.slice(8, 10)}`;
    out.push(inv);
  }
  return out.sort((a, b) => a.contractNumber.localeCompare(b.contractNumber) || a.supplyFrom.localeCompare(b.supplyFrom));
}

export interface PayRow { tsId: string; workerId: string; worker: string; customer: string; role: string; status: TsStatus; regular: number; overtime: number; restDay: number; holiday: number; sickHours: number; absenceDays: number;
  basic: bigint; allowances: bigint; extra: bigint; gross: bigint; absence: bigint; insuranceEmployee: bigint; insuranceEmployer: bigint; advance: bigint; otherDeductions: bigint; net: bigint; deductionPct: number; warn: boolean;
  eosAccrual: bigint; leaveAccrual: bigint; adjustment: bigint }
/** The payroll input for a month, from the approved timesheets, with the advance recovery that month and the 50% deduction warning. */
export function payrollRows(companyId: string, month: string): PayRow[] {
  const r = rules(), pe = R.monthEnd(`${month}-01`), out: PayRow[] = [];
  for (const t of store.ts.filter((x) => x.companyId === companyId && x.month === month && isApproved(x))) {
    const a = asgOf(t.assignmentId), c = ctrOf(a.contractId), pr = H0.profile(a.workerId);
    if (!pr) continue;
    const b = sumB(dayBuckets(t.rows).map((d) => d.b)), pay: Pay.PayStructure = { basic: pr.basic, housing: pr.housing, transport: pr.transport, other: pr.other }, wage = Pay.monthlyWage(pay);
    const extraHundredths = b.overtime + b.restDay + b.holiday, unpaid = Math.round(R.unpaidDays(b, r)), sickH = b.sick;
    const natl = pr.nationality === H0.country(companyId);
    const advance = advanceDue(a.workerId, month, wage);
    const line = Pay.payLine({ country: H0.country(companyId) as Pay.Country, national: natl, registeredOn: pr.registeredOn, pay, periodEnd: pe, joinDate: pr.joinDate, endDate: null, unpaidLeaveDays: unpaid, absentDays: 0,
      sickUnpaidHundredths: 0, overtimeHundredths: extraHundredths, bonus: 0n, otherDeductions: 0n, loanDeduction: advance });
    const adj = store.payrollAdj.filter((x) => x.workerId === a.workerId && x.month === month).reduce((acc, x) => acc + x.amount, 0n);
    const ded = line.absence + line.sick + line.insuranceEmployee + advance + line.otherDeductions;
    const chk = R.deductionCheck(ded, wage, r.deductionWarnPct);
    const w = { country: H0.country(companyId) as 'SA' | 'AE', joinDate: pr.joinDate, basic: pr.basic, housing: pr.housing, transport: pr.transport, other: pr.other };
    void c;
    out.push({ tsId: t.id, workerId: a.workerId, worker: H0.contactName(a.workerId)?.name ?? '', customer: H0.contactName(c.customerId)?.name ?? '', role: a.role, status: t.status, regular: b.regular, overtime: b.overtime, restDay: b.restDay,
      holiday: b.holiday, sickHours: sickH, absenceDays: unpaid, basic: line.basic, allowances: line.housing + line.transport + line.other, extra: line.overtime, gross: line.gross + adj, absence: line.absence, insuranceEmployee: line.insuranceEmployee,
      insuranceEmployer: line.insuranceEmployer, advance, otherDeductions: line.otherDeductions, net: line.net + adj, deductionPct: chk.pct, warn: chk.warn, eosAccrual: R.eosAccrual(w, pe), leaveAccrual: R.leaveAccrual(w, pe).amount, adjustment: adj });
  }
  return out.sort((x, y) => x.worker.localeCompare(y.worker));
}
/** What an advance takes from this month's pay (the plan, capped at the monthly cap and at the balance). */
function advanceDue(workerId: string, month: string, wage: bigint): bigint {
  let total = 0n;
  for (const a of store.advs.filter((x) => x.workerId === workerId && x.status === 'paid')) {
    if (a.recovered.some((x) => x.month === month)) { total += a.recovered.find((x) => x.month === month)!.amount; continue; }
    if (a.paidOn && a.paidOn.slice(0, 7) > month) continue;
    const bal = a.amount - a.recovered.reduce((acc, x) => acc + x.amount, 0n);
    const net = wage;   // a clean base for the cap: the wage
    total += R.recoveryFor(bal, net, a.plan.kind === 'fixed' ? { kind: 'fixed', value: m(a.plan.value) } : { kind: 'percent', value: Number(a.plan.value) }, rules().advanceRecoveryCapPct);
  }
  return total;
}
const balanceOf = (a: Adv) => a.amount - a.recovered.reduce((x, r) => x + r.amount, 0n);

// ------------------------------------------------------------------ seeding
let H0: H;
const WEEKEND = [5, 6];   // Friday and Saturday
const dow = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay();
function lastMonth(today: string) { const y = +today.slice(0, 4), mo = +today.slice(5, 7); const d = mo === 1 ? [y - 1, 12] : [y, mo - 1]; return `${d[0]}-${String(d[1]).padStart(2, '0')}`; }
function genRows(idx: number, month: string, from: string, to: string | null): R.DayRow[] {
  const rows: R.DayRow[] = [], end = R.monthEnd(`${month}-01`);
  let d = `${month}-01`;
  let fri = 0, sick = 0, abs = 0;
  while (d <= end) {
    if (d >= from && (!to || d <= to)) {
      const wd = dow(d);
      if (!WEEKEND.includes(wd)) {
        const day = +d.slice(8, 10);
        let type: R.DayType = 'regular', h = 8;
        if (idx % 3 === 0 && (wd === 1 || wd === 3)) h = 10;                                   // overtime on Monday and Wednesday
        if (idx % 7 === 0 && day >= 9 && sick < 1 && wd === 2) { type = 'sick'; h = 8; sick++; }
        if (idx % 11 === 0 && day >= 14 && abs < 2 && wd === 4) { type = 'absent'; h = 8; abs++; }
        rows.push({ date: d, type, hours: h * 100 });
      } else if (wd === 5 && idx % 5 === 0 && fri < 1 && +d.slice(8, 10) > 15) { rows.push({ date: d, type: 'rest_day', hours: 800 }); fri++; }
    }
    d = R.addDays(d, 1);
  }
  return rows;
}

export function seedManpower(h: H, companyId: string) {
  H0 = h;
  const today = h.today(), month = lastMonth(today), mFirst = `${month}-01`, mEnd = R.monthEnd(mFirst), yearStart = `${today.slice(0, 4)}-01-01`;
  const yesterday = R.addDays(today, -1);
  const cust = (name: string, nameAr: string, vat: string, terms: number) => { const id = h.addCustomer(companyId, { name, nameAr, vat, terms }); store.customers.set(id, name); return id; };
  const c1 = cust('Al Faisal Contracting', 'الفيصل للمقاولات', '300555111200003', 30), c2 = cust('Najd Facilities Management', 'نجد لإدارة المرافق', '300555222300003', 45), c3 = cust('Red Sea Logistics', 'البحر الأحمر للخدمات اللوجستية', '300555333400003', 30);
  const mkC = (number: string, customerId: string, reference: string, cut: number, extra: Partial<Ctr>, rates: [string, 'hour' | 'day' | 'month', string, string, string | null][]): Ctr => {
    const c: Ctr = { id: h.uid(), companyId, number, customerId, reference, startDate: yearStart, endDate: null, billingCycle: 'monthly', cutOffDay: cut, paymentTermsDays: 30, otMult: 150, restDayMult: 150, holidayMult: 150,
      minGuaranteedHours: '0', retentionPct: '0', vatCode: 'standard', costCentreId: null, passThrough: false, status: 'active', notes: null, rates: [], ...extra };
    c.rates = rates.map(([role, per, rate, from, to]) => ({ id: h.uid(), role, per, rate, effectiveFrom: from, effectiveTo: to }));
    store.ctrs.push(c); return c;
  };
  const stepDay = `${today.slice(0, 7)}-01`;   // the Electrician rate rises from the first of this month
  const k1 = mkC('MP-2026-001', c1, 'PO-77120', 25, { retentionPct: '5', passThrough: true, paymentTermsDays: 30, notes: 'Site electricians and helpers, Riyadh Metro depot' },
    [['Electrician', 'hour', '45.00', yearStart, R.addDays(stepDay, -1)], ['Electrician', 'hour', '48.00', stepDay, null], ['Helper', 'hour', '28.00', yearStart, null]]);
  const k2 = mkC('MP-2026-002', c2, 'FM-2026-14', 0, { minGuaranteedHours: '176', paymentTermsDays: 45, notes: 'Housekeeping for the tower, monthly rate, 176 hours guaranteed' },
    [['Housekeeper', 'month', '3900.00', yearStart, null]]);
  const k3 = mkC('MP-2026-003', c3, 'RSL-5521', 20, { holidayMult: 200, restDayMult: 200, endDate: R.addDays(today, 24), notes: 'Drivers through Ajeer, helpers for the yard' },
    [['Driver', 'month', '4300.00', yearStart, null], ['Helper', 'hour', '30.00', yearStart, null]]);
  store.types.push(
    { id: h.uid(), companyId, code: 'MOB', name: 'Mobilisation', nameAr: 'تجهيز ونقل العمالة', markupPct: '10.00', billable: true, status: 'active' },
    { id: h.uid(), companyId, code: 'UNIF', name: 'Uniform and safety kit', nameAr: 'الزي ومعدات السلامة', markupPct: '10.00', billable: true, status: 'active' },
    { id: h.uid(), companyId, code: 'ACCOM', name: 'Accommodation', nameAr: 'السكن', markupPct: '5.00', billable: true, status: 'active' },
    { id: h.uid(), companyId, code: 'TRANS', name: 'Transport', nameAr: 'النقل', markupPct: '0.00', billable: true, status: 'active' },
    { id: h.uid(), companyId, code: 'IQAMA', name: 'Iqama and visa fees', nameAr: 'رسوم الإقامة والتأشيرة', markupPct: '0.00', billable: true, status: 'active' },
    { id: h.uid(), companyId, code: 'INS', name: 'Medical insurance', nameAr: 'التأمين الطبي', markupPct: '0.00', billable: true, status: 'active' },
    { id: h.uid(), companyId, code: 'TRAIN', name: 'Training', nameAr: 'التدريب', markupPct: '0.00', billable: false, status: 'active' });

  // 25 workers
  const roleWage: Record<string, [bigint, bigint, bigint]> = { Electrician: [240000n, 60000n, 24000n], Helper: [150000n, 37500n, 15000n], Housekeeper: [140000n, 35000n, 14000n], Driver: [200000n, 50000n, 20000n] };
  const people: [string, string, string, string][] = [
    ['Ravi Kumar', 'رافي كومار', 'IN', 'Electrician'], ['Imran Khan', 'عمران خان', 'PK', 'Electrician'], ['Sandeep Singh', 'ساندييب سينغ', 'IN', 'Electrician'], ['Mohammad Rahim', 'محمد رحيم', 'BD', 'Electrician'],
    ['Joseph Santos', 'جوزيف سانتوس', 'PH', 'Electrician'], ['Anil Sharma', 'أنيل شارما', 'IN', 'Electrician'], ['Faisal Ahmed', 'فيصل أحمد', 'PK', 'Electrician'], ['Kamal Hossain', 'كمال حسين', 'BD', 'Electrician'],
    ['Ali Raza', 'علي رضا', 'PK', 'Helper'], ['Suresh Nair', 'سوريش نير', 'IN', 'Helper'], ['Md. Jahid', 'جاهد', 'BD', 'Helper'], ['Rafiq Islam', 'رفيق إسلام', 'BD', 'Helper'],
    ['Noman Tariq', 'نعمان طارق', 'PK', 'Helper'], ['Prakash Rao', 'براكاش راو', 'IN', 'Helper'], ['Arjun Das', 'أرجون داس', 'IN', 'Helper'],
    ['Maria Lopez', 'ماريا لوبيز', 'PH', 'Housekeeper'], ['Grace Dela Cruz', 'غريس ديلا كروز', 'PH', 'Housekeeper'], ['Anita Devi', 'أنيتا ديفي', 'IN', 'Housekeeper'], ['Sunita Rai', 'سونيتا راي', 'NP', 'Housekeeper'],
    ['Rosa Mendoza', 'روزا مينديزا', 'PH', 'Housekeeper'], ['Lakshmi Pillai', 'لاكشمي بيلاي', 'IN', 'Housekeeper'],
    ['Ahmed Mostafa', 'أحمد مصطفى', 'EG', 'Driver'], ['Tariq Mahmood', 'طارق محمود', 'PK', 'Driver'], ['Vijay Menon', 'فيجاي مينون', 'IN', 'Driver'], ['Hassan Ali', 'حسن علي', 'EG', 'Driver'],
  ];
  const ids: Record<string, string> = {};
  people.forEach(([name, nameAr, nat, role], i) => {
    const [b, hs, tr] = roleWage[role]!;
    ids[name] = h.addWorker(companyId, { name, nameAr, no: `W-${String(i + 1).padStart(3, '0')}`, nationality: nat, basic: b, housing: hs, transport: tr, joinDate: `2025-${String((i % 9) + 1).padStart(2, '0')}-01`, jobTitle: role,
      iban: `SA03800000006080101${String(60000 + i).padStart(5, '0')}` });
  });
  // documents: an iqama ending in 18 days, a passport that has already expired, a medical insurance in 25 days
  h.addHrDoc(companyId, ids['Imran Khan']!, 'iqama', '2300000011', R.addDays(today, 18));
  h.addHrDoc(companyId, ids['Maria Lopez']!, 'passport', 'P5512390', R.addDays(today, -6));
  h.addHrDoc(companyId, ids['Ali Raza']!, 'medical_insurance', 'MI-77120', R.addDays(today, 25));
  for (const p of people) h.addHrDoc(companyId, ids[p[0]]!, 'iqama', '23000' + Math.abs([...p[0]].reduce((x, c2) => x * 31 + c2.charCodeAt(0), 7)).toString().slice(0, 5), R.addDays(today, 200));

  // assignments
  const asg = (name: string, c: Ctr, role: string, from: string, to: string | null, rate: string, per: 'hour' | 'day' | 'month', extra: Partial<Asg> = {}) => {
    const a: Asg = { id: h.uid(), companyId, contractId: c.id, workerId: ids[name]!, role, site: c === k1 ? 'Metro depot, Riyadh' : c === k2 ? 'Najd Tower, Olaya' : 'Jeddah yard', startDate: from, endDate: to, billRate: rate, billPer: per,
      shiftPattern: per === 'month' ? 'Sun–Thu 8h' : 'Sun–Thu 8h, overtime as required', status: to && to < today ? 'ended' : 'active', replacesId: null, allowOverlap: false, viaAjeer: false, ajeerNo: null, ajeerFrom: null, ajeerTo: null, ajeerStatus: null, payRate: null, ...extra };
    store.asgs.push(a); return a;
  };
  const rep = R.addDays(mFirst, 15);   // the 16th of last month: Sandeep leaves, Joseph is placed in his stead
  const A: Record<string, Asg> = {};
  for (const n of ['Ravi Kumar', 'Imran Khan', 'Mohammad Rahim', 'Anil Sharma', 'Faisal Ahmed', 'Kamal Hossain']) A[n] = asg(n, k1, 'Electrician', yearStart, null, '45.00', 'hour');
  A['Sandeep Singh'] = asg('Sandeep Singh', k1, 'Electrician', yearStart, R.addDays(rep, -1), '45.00', 'hour');
  A['Joseph Santos'] = asg('Joseph Santos', k1, 'Electrician', rep, null, '45.00', 'hour', { replacesId: A['Sandeep Singh']!.id });
  for (const n of ['Ali Raza', 'Suresh Nair', 'Md. Jahid', 'Rafiq Islam']) A[n] = asg(n, k1, 'Helper', yearStart, null, '28.00', 'hour');
  for (const n of ['Maria Lopez', 'Grace Dela Cruz', 'Anita Devi', 'Sunita Rai', 'Rosa Mendoza', 'Lakshmi Pillai']) A[n] = asg(n, k2, 'Housekeeper', yearStart, null, '3900.00', 'month');
  for (const n of ['Noman Tariq', 'Prakash Rao']) A[n] = asg(n, k3, 'Helper', yearStart, null, '30.00', 'hour');
  for (const [n, aj] of [['Ahmed Mostafa', 'AJ-77101'], ['Tariq Mahmood', 'AJ-77120'], ['Vijay Menon', 'AJ-77133'], ['Hassan Ali', 'AJ-77140']] as const)
    A[n] = asg(n, k3, 'Driver', yearStart, null, '4300.00', 'month', { viaAjeer: true, ajeerNo: aj, ajeerFrom: yearStart, ajeerTo: n === 'Tariq Mahmood' ? R.addDays(today, 12) : R.addDays(today, 150), ajeerStatus: 'active' });
  A['Joseph Santos']!.payRate = '21.00';

  // timesheets for last month
  const st: Record<string, TsStatus> = { 'Ravi Kumar': 'internally_approved', 'Imran Khan': 'internally_approved', 'Mohammad Rahim': 'customer_approved', 'Anil Sharma': 'submitted', 'Faisal Ahmed': 'disputed', 'Kamal Hossain': 'draft',
    'Sandeep Singh': 'internally_approved', 'Joseph Santos': 'internally_approved', 'Ali Raza': 'internally_approved', 'Suresh Nair': 'internally_approved', 'Md. Jahid': 'submitted', 'Rafiq Islam': 'customer_approved',
    'Lakshmi Pillai': 'locked', 'Noman Tariq': 'submitted', 'Prakash Rao': 'submitted' };
  let idx = 0;
  for (const [name, a] of Object.entries(A)) {
    idx++;
    const status: TsStatus = st[name] ?? 'internally_approved';
    const rows = genRows(idx, month, a.startDate, a.endDate);
    if (name === 'Anita Devi') for (let i = 0; i < 12; i++) { const r = rows.filter((x) => x.type === 'regular')[i]; if (r) r.type = 'absent'; }   // a short month: the customer's minimum hours apply
    const t: Ts = { id: h.uid(), companyId, assignmentId: a.id, month, status, rows, reasons: {}, events: [{ at: `${month}-01`, by: 'Site supervisor', text: 'Created' }] };
    const ev = (text: string, by: string) => t.events.push({ at: R.addDays(mEnd, 1), by, text });
    if (status !== 'draft') ev('Submitted', 'Site supervisor');
    if (status === 'customer_approved' || status === 'internally_approved' || status === 'locked') { ev('Approved by the customer', 'Customer representative'); t.customer = { by: 'Customer representative', on: R.addDays(mEnd, 2), stamp: name === 'Ravi Kumar' }; }
    if (status === 'internally_approved' || status === 'locked') ev('Approved internally', 'Payroll supervisor');
    if (status === 'locked') ev('Locked with payroll', 'Payroll supervisor');
    if (status === 'disputed') { const d = rows.filter((x) => x.type === 'regular').slice(-3).map((x) => ({ date: x.date, note: 'Worker not on site (gate log)' })); t.disputed = d; ev('Disputed by the customer: 3 days', 'Customer representative'); }
    store.ts.push(t);
  }
  // one paid-not-billed case: the customer disputed Faisal's hours but payroll still pays them (shows in the reconciliation)
  asgOf(A['Faisal Ahmed']!.id);
  // a charge or two
  store.chgs.push({ id: h.uid(), companyId, contractId: k1.id, typeCode: 'UNIF', description: 'Safety kit, Joseph Santos', workerId: ids['Joseph Santos']!, cost: 38000n, month }, { id: h.uid(), companyId, contractId: k1.id, typeCode: 'MOB', description: 'Replacement mobilisation', workerId: ids['Joseph Santos']!, cost: 120000n, month },
    { id: h.uid(), companyId, contractId: k1.id, typeCode: 'TRAIN', description: 'Working at height course (absorbed)', workerId: null, cost: 90000n, month });
  // advances: one being recovered, one waiting for approval
  const adv = (name: string, amount: bigint, on: string, status: Adv['status'], plan: Adv['plan'], extra: Partial<Adv> = {}) => store.advs.push({ id: h.uid(), companyId, workerId: ids[name]!, number: `ADV-${String(++store.advSeq).padStart(4, '0')}`, requestedOn: on, amount, reason: 'Family emergency', status,
    approvedBy: status === 'requested' ? null : 'Finance manager', paidOn: status === 'paid' ? R.addDays(on, 2) : null, method: status === 'paid' ? 'bank' : null, plan, recovered: [], consent: { name, on }, overrideReason: null, ...extra });
  adv('Imran Khan', 300000n, R.addDays(mFirst, -40), 'paid', { kind: 'fixed', value: '500.00' }, { recovered: [{ month: lastMonth(R.addDays(mFirst, -1)), amount: 50000n }] });
  adv('Anil Sharma', 150000n, R.addDays(today, -2), 'requested', { kind: 'percent', value: '20' });
  adv('Anita Devi', 90000n, R.addDays(mFirst, -20), 'paid', { kind: 'fixed', value: '600.00' });   // plus her absences: the deductions warning shows
  void yesterday;
}

// ------------------------------------------------------------------ the routes
export function manpowerRoutes(h: H): Route[] {
  H0 = h;
  const co = (id: string) => h.inCo(id);
  const nameOf = (id: string) => h.contactName(id)?.name ?? '';
  const custOf = (c: Ctr) => ({ name: nameOf(c.customerId), nameAr: h.contactName(c.customerId)?.nameAr ?? null });
  const ctrRow = (c: Ctr) => ({ id: c.id, number: c.number, customerId: c.customerId, customerName: custOf(c).name, customerNameAr: custOf(c).nameAr, reference: c.reference, startDate: c.startDate, endDate: c.endDate, billingCycle: c.billingCycle,
    cutOffDay: c.cutOffDay, paymentTermsDays: c.paymentTermsDays, otMult: c.otMult, restDayMult: c.restDayMult, holidayMult: c.holidayMult, minGuaranteedHours: Number(c.minGuaranteedHours).toFixed(2), retentionPct: Number(c.retentionPct).toFixed(2),
    vatCode: c.vatCode, costCentreId: c.costCentreId, passThrough: c.passThrough, status: c.status, notes: c.notes, companyId: c.companyId, activeAssignments: store.asgs.filter((a) => a.contractId === c.id && a.status === 'active').length });
  const asgRow = (a: Asg) => { const c = ctrOf(a.contractId); return { id: a.id, contractId: a.contractId, contractNumber: c.number, customerId: c.customerId, customerName: nameOf(c.customerId), workerId: a.workerId, workerName: nameOf(a.workerId),
    workerNameAr: h.contactName(a.workerId)?.nameAr ?? null, role: a.role, site: a.site, startDate: a.startDate, endDate: a.endDate, billRate: a.billRate, billPer: a.billPer, shiftPattern: a.shiftPattern, status: a.status,
    replacesId: a.replacesId, allowOverlap: a.allowOverlap, viaAjeer: a.viaAjeer, ajeerNo: a.ajeerNo, ajeerFrom: a.ajeerFrom, ajeerTo: a.ajeerTo, ajeerStatus: a.ajeerStatus, companyId: a.companyId }; };
  const dateOk = (v: unknown, what: string) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : h.fail(400, `Enter the ${what}.`, 'err.date'));
  const ts = (id: string) => store.ts.find((t) => t.id === id) ?? h.fail(404, 'Not found.', 'err.notFound');
  const log = (t: Ts, text: string) => t.events.push({ at: h.today(), by: h.userName(), text });
  const tsRow = (t: Ts) => { const a = asgOf(t.assignmentId), c = ctrOf(a.contractId), b = sumB(dayBuckets(t.rows).map((d) => d.b)), cl = R.classify(t.rows, rules());
    return { id: t.id, workerId: a.workerId, worker: nameOf(a.workerId), customer: nameOf(c.customerId), contractId: c.id, contract: c.number, role: a.role, status: t.status, month: t.month, regular: b.regular, overtime: b.overtime, restDay: b.restDay, holiday: b.holiday,
      absent: b.absent + b.unpaidLeave, sick: b.sick, warnings: cl.warnings.filter((w) => !t.reasons[w.date]).length, cutOff: c.cutOffDay }; };
  const companyTs = (cid: string, month?: string | null) => store.ts.filter((t) => t.companyId === cid && (!month || t.month === month));
  const defaultMonth = () => lastMonth(h.today());
  const flow: Record<string, TsStatus[]> = { submit: ['draft', 'disputed'], customer: ['submitted'], approve: ['customer_approved', 'submitted'], lock: ['internally_approved'] };

  const routes: Route[] = [
    // ---- rules
    ['GET', /^\/api\/companies\/([\w-]+)\/manpower\/rules$/, (mm) => { co(mm[1]!); return R.RULE_META.map((x) => { const rev = store.settings.reviews[x.key];
      return { key: x.key, value: (store.settings.rules as Record<string, unknown>)[x.key] ?? R.RULE_DEFAULTS[x.key], default: R.RULE_DEFAULTS[x.key], changed: x.key in store.settings.rules, source: x.source, reviewed: rev?.reviewed ?? x.reviewed, status: rev?.status ?? x.status, note: x.note ?? null }; }); }],
    ['POST', /^\/api\/companies\/([\w-]+)\/manpower\/rules$/, (mm, b) => { h.canPost(co(mm[1]!));
      for (const [k, v] of Object.entries((b?.values ?? {}) as Record<string, unknown>)) { if (!(k in R.RULE_DEFAULTS)) h.fail(400, 'Unknown rule.', 'err.mpRule'); (store.settings.rules as Record<string, unknown>)[k] = Array.isArray(R.RULE_DEFAULTS[k as keyof R.Rules]) ? (Array.isArray(v) ? v : String(v).split(',').map((x) => Number(x.trim())).filter(Boolean)) : typeof R.RULE_DEFAULTS[k as keyof R.Rules] === 'number' ? Number(v) : v; store.settings.reviews[k] = { reviewed: h.today(), status: 'to_confirm' }; }
      for (const [k, v] of Object.entries((b?.reviews ?? {}) as Record<string, string>)) store.settings.reviews[k] = { reviewed: h.today(), status: v === 'confirmed' ? 'confirmed' : 'to_confirm' };
      return { ok: true }; }],
    ['GET', /^\/api\/companies\/([\w-]+)\/manpower\/pick$/, (mm) => { const id = co(mm[1]!); return { workers: store.asgs.filter((a) => a.companyId === id).map((a) => a.workerId).filter((x, i, l) => l.indexOf(x) === i).map((x) => ({ id: x, name: nameOf(x) })),
      customers: [...store.customers.entries()].map(([id2, name]) => ({ id: id2, name })), costCentres: [] }; }],
    // ---- contracts
    ['GET', /^\/api\/companies\/([\w-]+)\/manpower\/contracts$/, (mm) => { const id = co(mm[1]!); return store.ctrs.filter((c) => c.companyId === id).map(ctrRow); }],
    ['POST', /^\/api\/companies\/([\w-]+)\/manpower\/contracts$/, (mm, b) => { const id = co(mm[1]!); h.canPost(id);
      const number = String(b?.number ?? '').trim() || h.fail(400, 'Give the contract a number.', 'err.mpNumberReq');
      if (store.ctrs.some((c) => c.companyId === id && c.number === number)) h.fail(400, 'Another contract has this number.', 'err.mpNumberTaken');
      if (!b?.customerId || !store.customers.has(String(b.customerId))) h.fail(400, 'Choose one of your customers.', 'err.contact');
      const c: Ctr = { id: h.uid(), companyId: id, number, customerId: String(b.customerId), reference: String(b.reference ?? '') || null, startDate: dateOk(b.startDate, 'start date'), endDate: b.endDate ? dateOk(b.endDate, 'end date') : null, billingCycle: 'monthly',
        cutOffDay: Number(b.cutOffDay ?? 0), paymentTermsDays: Number(b.paymentTermsDays ?? 30), otMult: Number(b.otMult ?? 150), restDayMult: Number(b.restDayMult ?? 150), holidayMult: Number(b.holidayMult ?? 150), minGuaranteedHours: String(b.minGuaranteedHours ?? 0),
        retentionPct: String(b.retentionPct ?? 0), vatCode: 'standard', costCentreId: null, passThrough: b.passThrough === true, status: String(b.status ?? 'draft'), notes: null, rates: [] };
      if (c.endDate && c.endDate < c.startDate) h.fail(400, 'The contract ends before it starts.', 'err.date');
      store.ctrs.push(c); return { id: c.id }; }],
    ['GET', /^\/api\/manpower-contracts\/([\w-]+)$/, (mm) => { const c = store.ctrs.find((x) => x.id === mm[1]) ?? h.fail(404, 'Not found.', 'err.notFound'); co(c.companyId); return { ...ctrRow(c), rates: c.rates }; }],
    ['POST', /^\/api\/manpower-contracts\/([\w-]+)\/rates$/, (mm, b) => { const c = store.ctrs.find((x) => x.id === mm[1]) ?? h.fail(404, 'Not found.', 'err.notFound'); h.canPost(c.companyId);
      const from = dateOk(b?.effectiveFrom, 'start date'), role = String(b?.role ?? '').trim() || h.fail(400, 'Enter the role.', 'err.mpRole');
      if (c.rates.some((r) => r.role.toLowerCase() === role.toLowerCase() && (!r.effectiveTo || r.effectiveTo >= from))) h.fail(400, 'This role already has a rate for these dates. End the old rate first.', 'err.invalid');
      const rate: Rate = { id: h.uid(), role, per: (['hour', 'day', 'month'].includes(String(b?.per)) ? b!.per : 'hour') as Rate['per'], rate: Number(String(b?.rate ?? '').replace(/,/g, '')).toFixed(2), effectiveFrom: from, effectiveTo: null };
      if (!(Number(rate.rate) > 0)) h.fail(400, 'Enter the rate as an amount above 0.', 'err.mpAmount');
      c.rates.push(rate); return { id: rate.id }; }],
    ['POST', /^\/api\/manpower-rates\/([\w-]+)\/end$/, (mm, b) => { for (const c of store.ctrs) { const r = c.rates.find((x) => x.id === mm[1]); if (r) { h.canPost(c.companyId); r.effectiveTo = dateOk(b?.on, 'date'); return { ok: true }; } } return h.fail(404, 'Not found.', 'err.notFound'); }],
    // ---- assignments
    ['GET', /^\/api\/companies\/([\w-]+)\/manpower\/assignments$/, (mm, _b, q) => { const id = co(mm[1]!); return store.asgs.filter((a) => a.companyId === id && (!q.get('workerId') || a.workerId === q.get('workerId')) && (!q.get('status') || a.status === q.get('status'))).map(asgRow); }],
    ['POST', /^\/api\/companies\/([\w-]+)\/manpower\/assignments$/, (mm, b) => { const id = co(mm[1]!); h.canPost(id);
      const c = store.ctrs.find((x) => x.id === b?.contractId) ?? h.fail(400, 'Choose the contract.', 'err.mpContract');
      if (!b?.workerId || !h.contactName(String(b.workerId))) h.fail(400, 'Choose the worker.', 'err.mpWorker');
      const start = dateOk(b.startDate, 'start date'), end = b.endDate ? dateOk(b.endDate, 'end date') : null, status = String(b.status ?? 'planned');
      if (end && end < start) h.fail(400, 'The assignment ends before it starts.', 'err.date');
      const via = b.viaAjeer === true;
      if (via && (!String(b.ajeerNo ?? '').trim() || !b.ajeerTo)) h.fail(400, 'Enter the Ajeer number and the date the permit ends.', 'err.mpAjeer');
      if (via && status === 'active' && String(b.ajeerTo) < h.today()) h.fail(400, 'The Ajeer permit has expired: the assignment cannot be active.', 'err.invalid');
      if (!b.allowOverlap && ['planned', 'active'].includes(status) && store.asgs.some((a) => a.workerId === b.workerId && ['planned', 'active'].includes(a.status) && a.startDate <= (end ?? '9999-12-31') && (a.endDate ?? '9999-12-31') >= start))
        h.fail(400, 'The worker already has an assignment in these dates. Allow overlap on the assignment if that is meant.', 'err.invalid');
      const a: Asg = { id: h.uid(), companyId: id, contractId: c.id, workerId: String(b.workerId), role: String(b.role ?? '').trim() || h.fail(400, 'Enter the role.', 'err.mpRole'), site: String(b.site ?? '') || null, startDate: start, endDate: end,
        billRate: Number(String(b.billRate ?? '').replace(/,/g, '')).toFixed(2), billPer: (['hour', 'day', 'month'].includes(String(b.billPer)) ? b.billPer : 'hour') as Asg['billPer'], shiftPattern: null, status, replacesId: null, allowOverlap: b.allowOverlap === true,
        viaAjeer: via, ajeerNo: via ? String(b.ajeerNo) : null, ajeerFrom: via && b.ajeerFrom ? String(b.ajeerFrom) : null, ajeerTo: via ? String(b.ajeerTo) : null, ajeerStatus: via ? 'active' : null, payRate: null };
      if (!(Number(a.billRate) > 0)) h.fail(400, 'Enter the bill rate as an amount above 0.', 'err.mpAmount');
      store.asgs.push(a); return { id: a.id }; }],
    ['GET', /^\/api\/manpower-assignments\/([\w-]+)$/, (mm) => { const a = store.asgs.find((x) => x.id === mm[1]) ?? h.fail(404, 'Not found.', 'err.notFound'); co(a.companyId); return asgRow(a); }],
    ['GET', /^\/api\/manpower-assignments\/([\w-]+)\/pay$/, (mm) => { const a = store.asgs.find((x) => x.id === mm[1]) ?? h.fail(404, 'Not found.', 'err.notFound'); co(a.companyId); return a.payRate ? { payRate: a.payRate, payPer: 'hour' } : { payRate: null, payPer: 'hour' }; }],
    ['GET', /^\/api\/companies\/([\w-]+)\/manpower\/alerts$/, (mm, _b, q) => { const id = co(mm[1]!), day = q.get('day') || h.today(), r = rules(), out: { kind: string; label: string; subjectId: string; subject: string; on: string; tier: number | 'expired' }[] = [];
      const push = (kind: string, subjectId: string, subject: string, on: string | null) => { if (!on) return; const tier = R.expiryTier(on, day, r.alertDays); if (tier !== null) out.push({ kind, label: kind, subjectId, subject, on, tier }); };
      const placed = new Set(store.asgs.filter((a) => a.companyId === id && ['planned', 'active'].includes(a.status)).map((a) => a.workerId));
      for (const d of h.hrDocs(id)) if (placed.has(d.contactId) && ['iqama', 'passport', 'work_permit', 'medical_insurance', 'contract', 'visa'].includes(d.kind)) push(d.kind, d.id, nameOf(d.contactId), d.expiryDate);
      for (const a of store.asgs.filter((x) => x.companyId === id && x.viaAjeer && ['planned', 'active'].includes(x.status))) push('ajeer', a.id, `${nameOf(a.workerId)} (${a.ajeerNo})`, a.ajeerTo);
      for (const c of store.ctrs.filter((x) => x.companyId === id && x.status === 'active')) push('contract_end', c.id, c.number, c.endDate);
      for (const a of store.asgs.filter((x) => x.companyId === id && x.status === 'active')) push('assignment_end', a.id, nameOf(a.workerId), a.endDate);
      return out.sort((x, y) => x.on.localeCompare(y.on)); }],
    ['GET', /^\/api\/companies\/([\w-]+)\/manpower\/charge-types$/, (mm) => { const id = co(mm[1]!); return store.types.filter((t) => t.companyId === id); }],

    // ================== demo preview: not in the live software yet ==================
    ['GET', /^\/api\/companies\/([\w-]+)\/manpower\/overview$/, (mm, _b, q) => { const id = co(mm[1]!), mo = q.get('month') || defaultMonth(), list = companyTs(id, mo), inv = invoices(id, mo), pr = payrollRows(id, mo);
      const placed = new Set(store.asgs.filter((a) => a.companyId === id && a.status === 'active').map((a) => a.workerId));
      const all = new Set(store.asgs.filter((a) => a.companyId === id).map((a) => a.workerId));
      const bench = [...all].filter((x) => !placed.has(x));
      const unbilled = inv.filter((i) => i.status === 'draft').reduce((a, i) => a + i.subtotal, 0n);
      const status = (st: TsStatus) => list.filter((t) => t.status === st).length;
      return { month: mo, placed: placed.size, bench: bench.length, workers: all.size, timesheets: { total: list.length, draft: status('draft'), submitted: status('submitted'), customer_approved: status('customer_approved'), internally_approved: status('internally_approved'), locked: status('locked'), disputed: status('disputed') },
        approvedHours: hrs(pr.reduce((a, r) => a + r.regular + r.overtime + r.restDay + r.holiday, 0)), unbilled: money(unbilled), invoiceDrafts: inv.filter((i) => i.status === 'draft').length, invoicesPosted: inv.filter((i) => i.status === 'posted').length,
        billed: money(inv.reduce((a, i) => a + i.subtotal, 0n)), payrollNet: money(pr.reduce((a, r) => a + r.net, 0n)), advancesOpen: money(store.advs.filter((a) => a.companyId === id && a.status === 'paid').reduce((a, x) => a + balanceOf(x), 0n)),
        advancesWaiting: store.advs.filter((a) => a.companyId === id && a.status === 'requested').length, deductionWarnings: pr.filter((r) => r.warn).length }; }],
    ['GET', /^\/api\/companies\/([\w-]+)\/manpower\/timesheets$/, (mm, _b, q) => { const id = co(mm[1]!); return companyTs(id, q.get('month') || defaultMonth()).map(tsRow).sort((a, b) => a.contract.localeCompare(b.contract) || a.worker.localeCompare(b.worker)); }],
    ['GET', /^\/api\/companies\/([\w-]+)\/manpower\/timesheet-grid$/, (mm, _b, q) => { const id = co(mm[1]!), mo = q.get('month') || defaultMonth(), days: string[] = []; for (let d = `${mo}-01`; d <= R.monthEnd(`${mo}-01`); d = R.addDays(d, 1)) days.push(d);
      return { month: mo, days, rows: companyTs(id, mo).map((t) => ({ ...tsRow(t), cells: Object.fromEntries(t.rows.map((r) => [r.date, { type: r.type, hours: r.hours }])) })).sort((a, b) => a.contract.localeCompare(b.contract) || a.worker.localeCompare(b.worker)) }; }],
    ['POST', /^\/api\/companies\/([\w-]+)\/manpower\/timesheets\/create-month$/, (mm) => { co(mm[1]!); return { created: 0 }; }],
    // a check of lines before they are written, and a stand-in for the photo reader (the demo never sends a file anywhere)
    ['POST', /^\/api\/companies\/([\w-]+)\/manpower\/timesheets\/import-preview$/, (mm, b) => { const id = co(mm[1]!), mo = String(b?.month ?? defaultMonth());
      const rows = String(b?.text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((line, i) => {
        const c = line.split(',').map((x) => x.trim()); const [who, d, type, hh, why] = c.length >= 4 ? c : [c[0], c[1], 'regular', c[2], c[3]];
        const ty = (type || 'regular').toLowerCase().replace(/[- ]/g, '_');
        const t = companyTs(id, mo).find((x) => nameOf(asgOf(x.assignmentId).workerId).toLowerCase() === (who ?? '').toLowerCase());
        const open = t && ['draft', 'disputed'].includes(t.status);
        const error = !t ? `Unknown worker "${who}".` : !open ? `${nameOf(asgOf(t.assignmentId).workerId)} has no open timesheet for ${mo}.` : !/^\d{4}-\d{2}-\d{2}$/.test(d ?? '') || !d!.startsWith(mo) ? `The date must be in ${mo}.`
          : !R.DAY_TYPES.includes(ty as R.DayType) ? `Unknown type "${type}".` : !(Number(hh) > 0 && Number(hh) <= 24) ? 'Hours are above 0 and at most 24.' : null;
        return { line: i + 1, who: who ?? '', worker: t ? nameOf(asgOf(t.assignmentId).workerId) : null, date: d ?? '', type: ty, hours: hh ?? '', reason: why ?? '', error };
      });
      return { rows, ok: rows.length > 0 && rows.every((r) => !r.error) }; }],
    ['POST', /^\/api\/companies\/([\w-]+)\/manpower\/timesheets\/extract$/, (mm, b) => { const id = co(mm[1]!), mo = String(b?.month ?? defaultMonth());
      if (b?.consent !== true) h.fail(400, 'Please confirm that we may send this file to our AI reader.', 'err.extractConsent');
      const open = companyTs(id, mo).filter((x) => ['draft', 'disputed'].includes(x.status)).slice(0, 3);
      if (!open.length) h.fail(400, 'Nothing that looks like a timesheet could be read from this file. Try a clearer photo, or an Excel or CSV file.', 'err.extractFailed');
      const lines = open.flatMap((t, k) => [2, 3, 4, 5, 6, 9, 10].map((day) => `${nameOf(asgOf(t.assignmentId).workerId)},${mo}-${String(day).padStart(2, '0')},${k === 1 && day === 10 ? 'overtime' : 'regular'},${k === 1 && day === 10 ? 3 : 8},`));
      return { csv: lines.join('\n'), lines: lines.length, dropped: 0, demo: true }; }],
    ['POST', /^\/api\/companies\/([\w-]+)\/manpower\/timesheets\/import$/, (mm, b) => { const id = co(mm[1]!), mo = String(b?.month ?? defaultMonth()), errors: { line: number; message: string }[] = []; let n = 0;
      String(b?.text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).forEach((line, i) => {
        const c = line.split(',').map((x) => x.trim()); const [who, d, type, hh] = c.length >= 4 ? c : [c[0], c[1], 'regular', c[2]];
        const t = companyTs(id, mo).find((x) => nameOf(asgOf(x.assignmentId).workerId).toLowerCase() === (who ?? '').toLowerCase() && ['draft', 'disputed'].includes(x.status));
        if (!t) return void errors.push({ line: i + 1, message: `No open timesheet for "${who}".` });
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d ?? '') || !d!.startsWith(mo)) return void errors.push({ line: i + 1, message: `The date must be in ${mo}.` });
        if (!R.DAY_TYPES.includes((type || 'regular') as R.DayType) || !(Number(hh) > 0 && Number(hh) <= 24)) return void errors.push({ line: i + 1, message: 'Check the type and the hours.' });
        t.rows = t.rows.filter((r) => r.date !== d); t.rows.push({ date: d!, type: (type || 'regular') as R.DayType, hours: Math.round(Number(hh) * 100) }); n++;
      });
      return { lines: n, errors }; }],
    ['POST', /^\/api\/manpower-contracts\/([\w-]+)\/approval-links$/, (mm, b) => { const c = store.ctrs.find((x) => x.id === mm[1]) ?? h.fail(404, 'Not found.', 'err.notFound'); h.canPost(c.companyId);
      const exp = new Date(); exp.setDate(exp.getDate() + rules().approvalLinkDays); return { token: 'demo', path: `/approve/${c.number.toLowerCase()}-${String(b?.month ?? '').replace('-', '')}-demo-link-not-active`, expiresAt: exp.toISOString(), days: rules().approvalLinkDays }; }],
    ['GET', /^\/api\/manpower-timesheets\/([\w-]+)$/, (mm) => { const t = ts(mm[1]!); co(t.companyId); const a = asgOf(t.assignmentId), c = ctrOf(a.contractId), cl = R.classify(t.rows, rules());
      return { ...tsRow(t), rows: [...t.rows].sort((x, y) => x.date.localeCompare(y.date)), reasons: t.reasons, events: t.events, warnings: cl.warnings, customerApproval: t.customer ?? null, disputed: t.disputed ?? [], billPeriods: R.splitByPeriods(t.rows, c.cutOffDay).map((g) => ({ payrollMonth: g.payrollMonth, from: g.billFrom, to: g.billTo, days: g.rows.length })), linkDays: rules().approvalLinkDays,
        invoice: invoices(t.companyId).filter((i) => i.tsIds.includes(t.id)).map((i) => ({ key: i.key, number: i.number, status: i.status, supplyFrom: i.supplyFrom, supplyTo: i.supplyTo })), assignment: asgRow(a) }; }],
    ['POST', /^\/api\/manpower-timesheets\/([\w-]+)\/day$/, (mm, b) => { const t = ts(mm[1]!); h.canPost(t.companyId);
      if (!['draft', 'submitted', 'disputed'].includes(t.status)) h.fail(400, 'This timesheet is approved: re-open it first.', 'err.invalid');
      const date = dateOk(b?.date, 'date'); if (!date.startsWith(t.month)) h.fail(400, 'The day is outside this timesheet.', 'err.date');
      const type = String(b?.type ?? 'regular') as R.DayType, hoursN = Math.round(Number(b?.hours ?? 0) * 100);
      if (!R.DAY_TYPES.includes(type) || !(hoursN >= 0 && hoursN <= 2400)) h.fail(400, 'Check the hours and the type.', 'err.mpNumber');
      t.rows = t.rows.filter((r) => r.date !== date); if (hoursN > 0) t.rows.push({ date, type, hours: hoursN });
      const day = R.classify(t.rows.filter((r) => r.date === date), rules()); if (day.warnings.length && !String(b?.reason ?? '').trim()) { t.rows = t.rows.filter((r) => r.date !== date); h.fail(400, 'More hours than the legal maximum: say why.', 'err.mpReason'); }
      if (String(b?.reason ?? '').trim()) t.reasons[date] = String(b!.reason);
      log(t, `Edited ${date}: ${type} ${hrs(hoursN)} h`); return { ok: true }; }],
    ['POST', /^\/api\/manpower-timesheets\/([\w-]+)\/bulk$/, (mm, b) => { const t = ts(mm[1]!); h.canPost(t.companyId);
      if (!['draft', 'submitted', 'disputed'].includes(t.status)) h.fail(400, 'This timesheet is approved: re-open it first.', 'err.invalid');
      const from = dateOk(b?.from, 'first day'), to = dateOk(b?.to, 'last day'), hoursN = Math.round(Number(b?.hours ?? 8) * 100); let n = 0;
      for (let d = from; d <= to; d = R.addDays(d, 1)) { if (!d.startsWith(t.month) || WEEKEND.includes(dow(d))) continue; t.rows = t.rows.filter((r) => r.date !== d); t.rows.push({ date: d, type: 'regular', hours: hoursN }); n++; }
      log(t, `Bulk entry: ${n} days of ${hrs(hoursN)} h`); return { days: n }; }],
    ['POST', /^\/api\/manpower-timesheets\/([\w-]+)\/(submit|customer|approve|lock|reopen)$/, (mm, b) => { const t = ts(mm[1]!); h.canPost(t.companyId); const act = mm[2]!;
      if (act === 'reopen') {
        if (t.status === 'locked') { const pr = payrollRows(t.companyId, t.month).find((x) => x.tsId === t.id); store.payrollAdj.push({ tsId: t.id, workerId: asgOf(t.assignmentId).workerId, month: lastMonth(`${t.month}-28`.replace(/-\d\d$/, '-28')) === t.month ? t.month : t.month, note: 'Reversal of locked hours', amount: -(pr?.gross ?? 0n) });
          t.status = 'draft'; log(t, 'Re-opened after payroll lock: a payroll adjustment line is added to the next payroll'); }
        else if (isApproved(t)) { for (const inv of invoices(t.companyId).filter((i) => i.tsIds.includes(t.id) && i.status === 'posted')) { const cn = { id: h.uid(), number: `CN-MP-${String(++store.creditSeq).padStart(4, '0')}`, invoiceKey: inv.key, customerName: inv.customer, on: h.today(), total: inv.total, reason: `Timesheet of ${nameOf(asgOf(t.assignmentId).workerId)} re-opened` }; store.credits.push(cn); }
          t.status = 'draft'; log(t, 'Re-opened: the draft invoice lines and the payroll input are removed; a posted invoice gets a credit note'); }
        else h.fail(400, 'Only an approved timesheet is re-opened.', 'err.invalid');
        return { ok: true };
      }
      if (act === 'lock') { if (t.status !== 'internally_approved') h.fail(400, 'Approve the timesheet first.', 'err.invalid'); t.status = 'locked'; log(t, 'Locked with payroll'); return { ok: true }; }
      if (!flow[act]!.includes(t.status)) h.fail(400, 'This step does not fit the timesheet\'s status.', 'err.invalid');
      if (act === 'submit') { if (!t.rows.length) h.fail(400, 'There are no hours to submit.', 'err.invalid'); t.status = 'submitted'; log(t, 'Submitted'); }
      if (act === 'customer') { const decision = String(b?.decision ?? 'approve'), name = String(b?.name ?? '').trim(); if (!name) h.fail(400, 'Enter the name of the person approving.', 'err.invalid');
        if (decision === 'dispute') { t.status = 'disputed'; t.disputed = (Array.isArray(b?.days) ? b.days as string[] : []).map((d) => ({ date: d, note: String(b?.note ?? 'Disputed') })); log(t, `Disputed by the customer (${name})`); }
        else { t.status = 'customer_approved'; t.customer = { by: name, on: h.today(), stamp: b?.stamp === true }; log(t, `Approved by the customer (${name})`); } }
      if (act === 'approve') { if (R.classify(t.rows, rules()).warnings.some((w) => !t.reasons[w.date])) h.fail(400, 'Some days are above the legal maximum: add a reason to each first.', 'err.mpReason'); t.status = 'internally_approved'; log(t, 'Approved internally: payroll input and draft invoice lines created'); }
      return { ok: true, status: t.status }; }],
    ['GET', /^\/api\/companies\/([\w-]+)\/manpower\/outputs\/payroll$/, (mm, _b, q) => { const id = co(mm[1]!), mo = q.get('month') || defaultMonth(); return { month: mo, rows: payrollRows(id, mo).map((r) => ({ ...r, basic: money(r.basic), allowances: money(r.allowances), extra: money(r.extra), gross: money(r.gross), absence: money(r.absence),
      insuranceEmployee: money(r.insuranceEmployee), insuranceEmployer: money(r.insuranceEmployer), advance: money(r.advance), otherDeductions: money(r.otherDeductions), net: money(r.net), eosAccrual: money(r.eosAccrual), leaveAccrual: money(r.leaveAccrual), adjustment: money(r.adjustment) })),
      adjustments: store.payrollAdj.filter((x) => x.month === mo).map((x) => ({ ...x, amount: money(x.amount), worker: nameOf(x.workerId) })) }; }],
    ['GET', /^\/api\/companies\/([\w-]+)\/manpower\/outputs\/invoices$/, (mm, _b, q) => { const id = co(mm[1]!); const mo = q.get('month') || defaultMonth();
      const list = invoices(id).filter((i) => i.supplyTo.slice(0, 7) === mo || i.supplyFrom.slice(0, 7) === mo || store.ts.some((t) => i.tsIds.includes(t.id) && t.month === mo));
      return { month: mo, invoices: list.map((i) => ({ ...i, lines: i.lines.map((l) => ({ ...l, amount: money(l.amount), hours: hrs(l.hours) })), charges: i.charges.map((c2) => ({ ...c2, net: money(c2.net) })), subtotal: money(i.subtotal), vat: money(i.vat), total: money(i.total), retention: money(i.retention),
        words: undefined })), credits: store.credits.map((c2) => ({ ...c2, total: money(c2.total) })) }; }],
    ['POST', /^\/api\/manpower-invoices\/([^/]+)\/post$/, (mm) => { const key = decodeURIComponent(mm[1]!), inv = store.ctrs.flatMap((c) => invoices(c.companyId)).find((i) => i.key === key) ?? h.fail(404, 'Not found.', 'err.notFound'); h.canPost(ctrOf(inv.contractId).companyId);
      if (inv.status === 'posted') return { number: inv.number };
      const number = `INV-MP-${String(++store.seq).padStart(4, '0')}`; store.posted.set(key, { number, on: h.today() }); return { number }; }],
    // ---- advances
    ['GET', /^\/api\/companies\/([\w-]+)\/manpower\/advances$/, (mm) => { const id = co(mm[1]!), r = rules(); return store.advs.filter((a) => a.companyId === id).map((a) => { const pr = h.profile(a.workerId), wage = pr ? pr.basic + pr.housing + pr.transport + pr.other : 0n;
      return { id: a.id, number: a.number, workerId: a.workerId, worker: nameOf(a.workerId), requestedOn: a.requestedOn, amount: money(a.amount), reason: a.reason, status: a.status, approvedBy: a.approvedBy, paidOn: a.paidOn, method: a.method, plan: a.plan, recovered: money(a.recovered.reduce((x, y) => x + y.amount, 0n)),
        balance: money(balanceOf(a)), wage: money(wage), maxAllowed: money(R.maxAdvance(wage, r.advanceMaxPct)), consent: a.consent, overrideReason: a.overrideReason,
        schedule: (() => { const out: { month: string; amount: string }[] = []; let bal = balanceOf(a); let mo = h.today().slice(0, 7); let n = 0; while (a.status === 'paid' && bal > 0n && n++ < 24) { const take = R.recoveryFor(bal, wage, a.plan.kind === 'fixed' ? { kind: 'fixed', value: m(a.plan.value) } : { kind: 'percent', value: Number(a.plan.value) }, r.advanceRecoveryCapPct); if (take <= 0n) break; out.push({ month: mo, amount: money(take) }); bal -= take; const y = +mo.slice(0, 4), mn = +mo.slice(5); mo = mn === 12 ? `${y + 1}-01` : `${y}-${String(mn + 1).padStart(2, '0')}`; } return out; })() }; }); }],
    ['POST', /^\/api\/companies\/([\w-]+)\/manpower\/advances$/, (mm, b) => { const id = co(mm[1]!); h.canPost(id); const wid = String(b?.workerId ?? ''); const pr = h.profile(wid) ?? h.fail(400, 'Choose the worker.', 'err.mpWorker'); const wage = pr.basic + pr.housing + pr.transport + pr.other;
      let amount: bigint; try { amount = m(String(b?.amount ?? '').replace(/,/g, '')); } catch { amount = 0n; } if (amount <= 0n) h.fail(400, 'Enter the amount as an amount above 0.', 'err.mpAmount');
      const open = store.advs.filter((a) => a.workerId === wid && ['requested', 'approved', 'paid'].includes(a.status)).reduce((x, a) => x + balanceOf(a), 0n);
      const ok = R.advanceAllowed({ amount, wage, openBalance: open, maxPct: rules().advanceMaxPct, overrideReason: String(b?.overrideReason ?? '') });
      if (!ok.ok) h.fail(400, ok.why === 'above_max' ? `An advance cannot be more than ${rules().advanceMaxPct}% of the monthly wage (${money(R.maxAdvance(wage, rules().advanceMaxPct))}).` : 'This worker still owes an earlier advance. Give a reason to override.', ok.why === 'above_max' ? 'err.mpAdvMax' : 'err.mpAdvOpen');
      if (!String(b?.consentName ?? '').trim()) h.fail(400, 'The signed request is needed: enter the name of the worker who signed it.', 'err.mpConsent');
      const a: Adv = { id: h.uid(), companyId: id, workerId: wid, number: `ADV-${String(++store.advSeq).padStart(4, '0')}`, requestedOn: h.today(), amount, reason: String(b?.reason ?? ''), status: 'requested', approvedBy: null, paidOn: null, method: null,
        plan: { kind: b?.planKind === 'percent' ? 'percent' : 'fixed', value: String(b?.planValue || '500') }, recovered: [], consent: { name: String(b?.consentName), on: h.today() }, overrideReason: String(b?.overrideReason ?? '') || null };
      store.advs.push(a); return { id: a.id }; }],
    ['POST', /^\/api\/manpower-advances\/([\w-]+)\/(approve|reject|pay)$/, (mm, b) => { const a = store.advs.find((x) => x.id === mm[1]) ?? h.fail(404, 'Not found.', 'err.notFound'); h.canPost(a.companyId);
      if (mm[2] === 'pay') { if (a.status !== 'approved') h.fail(400, 'Approve the advance first.', 'err.invalid'); a.status = 'paid'; a.paidOn = h.today(); a.method = b?.method === 'cash' ? 'cash' : 'bank'; return { ok: true }; }
      if (a.status !== 'requested') h.fail(400, 'This advance has already been decided.', 'err.invalid'); a.status = mm[2] === 'approve' ? 'approved' : 'rejected'; a.approvedBy = h.userName(); return { ok: true }; }],
    // ---- charges
    ['GET', /^\/api\/companies\/([\w-]+)\/manpower\/charges$/, (mm) => { const id = co(mm[1]!); return store.chgs.filter((c) => c.companyId === id).map((c) => { const ty = store.types.find((t) => t.code === c.typeCode)!, k = ctrOf(c.contractId);
      const bill = ty.billable && k.passThrough ? c.cost + half(c.cost * BigInt(Math.round(Number(ty.markupPct) * 100)), 10000n) : 0n; return { id: c.id, contractNumber: k.number, customer: nameOf(k.customerId), type: ty.name, typeAr: ty.nameAr, description: c.description, worker: c.workerId ? nameOf(c.workerId) : null, cost: money(c.cost), markupPct: ty.markupPct,
        billed: money(bill), absorbed: bill === 0n, why: !ty.billable ? 'absorbed' : !k.passThrough ? 'notAgreed' : 'billed', month: c.month }; }); }],
    ['POST', /^\/api\/companies\/([\w-]+)\/manpower\/charges$/, (mm, b) => { const id = co(mm[1]!); h.canPost(id); const k = store.ctrs.find((c) => c.id === b?.contractId) ?? h.fail(400, 'Choose the contract.', 'err.mpContract'); const ty = store.types.find((t) => t.code === b?.typeCode) ?? h.fail(400, 'Choose the charge.', 'err.mpCode');
      let cost: bigint; try { cost = m(String(b?.cost ?? '').replace(/,/g, '')); } catch { cost = 0n; } if (cost <= 0n) h.fail(400, 'Enter the cost as an amount above 0.', 'err.mpAmount');
      store.chgs.push({ id: h.uid(), companyId: id, contractId: k.id, typeCode: ty.code, description: String(b?.description ?? ''), workerId: b?.workerId ? String(b.workerId) : null, cost, month: String(b?.month || defaultMonth()) }); return { ok: true }; }],
    // ---- reports
    ['GET', /^\/api\/companies\/([\w-]+)\/manpower\/reports\/margin$/, (mm, _b, q) => { const id = co(mm[1]!), mo = q.get('month') || defaultMonth(), pr = payrollRows(id, mo), inv = invoices(id, mo);
      const rows = pr.map((p) => { const rev = inv.flatMap((i) => i.lines).filter((l) => l.workerId === p.workerId).reduce((a, l) => a + l.amount, 0n); const cost = p.gross - p.adjustment + p.insuranceEmployer + p.eosAccrual + p.leaveAccrual; const marginN = rev - cost;
        return { worker: p.worker, customer: p.customer, contract: ctrOf(asgOf(store.ts.find((t) => t.id === p.tsId)!.assignmentId).contractId).number, revenue: money(rev), pay: money(p.gross - p.adjustment), insurance: money(p.insuranceEmployer), eos: money(p.eosAccrual), leave: money(p.leaveAccrual), cost: money(cost), margin: money(marginN), pct: rev > 0n ? Number((marginN * 10000n) / rev) / 100 : 0 }; });
      const group = (key: 'worker' | 'customer' | 'contract') => { const mp = new Map<string, { revenue: bigint; cost: bigint }>(); for (const r of rows) { const k = r[key], x = mp.get(k) ?? { revenue: 0n, cost: 0n }; x.revenue += m(r.revenue); x.cost += m(r.cost); mp.set(k, x); }
        return [...mp.entries()].map(([name, x]) => ({ name, revenue: money(x.revenue), cost: money(x.cost), margin: money(x.revenue - x.cost), pct: x.revenue > 0n ? Number(((x.revenue - x.cost) * 10000n) / x.revenue) / 100 : 0 })).sort((a, b) => a.name.localeCompare(b.name)); };
      return { month: mo, byWorker: group('worker'), byCustomer: group('customer'), byContract: group('contract') }; }],
    ['GET', /^\/api\/companies\/([\w-]+)\/manpower\/reports\/unbilled$/, (mm, _b, q) => { const id = co(mm[1]!), mo = q.get('month') || defaultMonth(); const list = invoices(id, mo).filter((i) => i.status === 'draft');
      return { month: mo, rows: list.map((i) => ({ customer: i.customer, contract: i.contractNumber, from: i.supplyFrom, to: i.supplyTo, hours: hrs(i.lines.reduce((a, l) => a + l.hours, 0)), net: money(i.subtotal), key: i.key })), total: money(list.reduce((a, i) => a + i.subtotal, 0n)),
        accrual: { debit: '1170 Unbilled revenue', credit: '4110 Manpower rental revenue', amount: money(list.reduce((a, i) => a + i.subtotal, 0n)) } }; }],
    ['GET', /^\/api\/companies\/([\w-]+)\/manpower\/reports\/utilisation$/, (mm) => { const id = co(mm[1]!), r = rules(), today = h.today();
      const placed = new Set(store.asgs.filter((a) => a.companyId === id && a.status === 'active').map((a) => a.workerId)); const everyone = [...new Set(store.asgs.filter((a) => a.companyId === id).map((a) => a.workerId))];
      const bench = everyone.filter((w) => !placed.has(w)).map((w) => { const p = h.profile(w)!; const wage = p.basic + p.housing + p.transport + p.other; const ins = Pay.socialInsurance({ country: h.country(id) as Pay.Country, national: p.nationality === h.country(id), registeredOn: p.registeredOn, pay: { basic: p.basic, housing: p.housing, transport: p.transport, other: p.other }, asOf: today });
        const last = store.asgs.filter((a) => a.workerId === w).sort((a, b) => (b.endDate ?? '').localeCompare(a.endDate ?? ''))[0]; return { worker: nameOf(w), since: last?.endDate ? R.addDays(last.endDate, 1) : null, monthlyCost: money(wage + ins.employer) }; });
      const ending = store.asgs.filter((a) => a.companyId === id && a.status === 'active' && a.endDate && a.endDate <= R.addDays(today, 30)).map((a) => ({ worker: nameOf(a.workerId), customer: nameOf(ctrOf(a.contractId).customerId), on: a.endDate! }));
      const endingC = store.ctrs.filter((c) => c.companyId === id && c.status === 'active' && c.endDate && c.endDate <= R.addDays(today, 30)).map((c) => ({ worker: `${c.number} (${store.asgs.filter((a) => a.contractId === c.id && a.status === 'active').length})`, customer: nameOf(c.customerId), on: c.endDate! }));
      void r; return { workers: everyone.length, placed: placed.size, utilisation: everyone.length ? Math.round((placed.size / everyone.length) * 1000) / 10 : 0, bench, benchCost: money(bench.reduce((a, x) => a + m(x.monthlyCost), 0n)), ending: [...ending, ...endingC] }; }],
    ['GET', /^\/api\/companies\/([\w-]+)\/manpower\/reports\/reconciliation$/, (mm, _b, q) => { const id = co(mm[1]!), mo = q.get('month') || defaultMonth(), pr = payrollRows(id, mo), inv = invoices(id, mo);
      const rows = companyTs(id, mo).map((t) => { const a = asgOf(t.assignmentId), c = ctrOf(a.contractId), p = pr.find((x) => x.tsId === t.id), paidH = p ? p.regular + p.overtime + p.restDay + p.holiday : 0, billedH = inv.flatMap((i) => i.lines).filter((l) => l.tsId === t.id && l.label !== 'Minimum guaranteed hours (shortfall)').reduce((x, l) => x + l.hours, 0);
        const b = sumB(dayBuckets(t.rows).map((d) => d.b)), workedH = b.regular + b.overtime + b.restDay + b.holiday; const disputedH = t.status === 'disputed' ? (t.disputed?.length ?? 0) * 800 : 0;
        const paid = isApproved(t) ? paidH : t.status === 'disputed' ? workedH : 0; const flag = paid !== billedH ? (billedH < paid ? 'paidNotBilled' : 'billedNotPaid') : 'ok';
        return { worker: nameOf(a.workerId), customer: nameOf(c.customerId), status: t.status, paid: hrs(paid), billed: hrs(billedH), difference: hrs(paid - billedH), flag, note: disputedH ? `${hrs(disputedH)} h disputed by the customer` : null }; }).filter((r) => r.paid !== '0.00' || r.billed !== '0.00');
      return { month: mo, rows, mismatches: rows.filter((r) => r.flag !== 'ok').length, payrollCost: money(pr.reduce((a, r) => a + r.gross, 0n)), invoiced: money(inv.reduce((a, i) => a + i.subtotal, 0n)) }; }],
    ['GET', /^\/api\/companies\/([\w-]+)\/manpower\/reports\/deductions$/, (mm, _b, q) => { const id = co(mm[1]!), mo = q.get('month') || defaultMonth(), pr = payrollRows(id, mo);
      return { month: mo, limit: rules().deductionWarnPct, rows: pr.map((r) => ({ worker: r.worker, gross: money(r.gross), insurance: money(r.insuranceEmployee), absence: money(r.absence), advance: money(r.advance), total: money(r.insuranceEmployee + r.absence + r.advance + r.otherDeductions), pct: r.deductionPct, warn: r.warn })).sort((a, b) => b.pct - a.pct), note: 'review' }; }],
    // ---- month end
    ['GET', /^\/api\/companies\/([\w-]+)\/manpower\/accruals$/, (mm, _b, q) => { const id = co(mm[1]!), mo = q.get('month') || defaultMonth(), pr = payrollRows(id, mo), inv = invoices(id, mo);
      const amt = { leave: pr.reduce((a, r) => a + r.leaveAccrual, 0n), unbilled: inv.filter((i) => i.status === 'draft').reduce((a, i) => a + i.subtotal, 0n), labour: pr.reduce((a, r) => a + r.gross - r.adjustment + r.insuranceEmployer, 0n) };
      return { month: mo, accruals: (['leave', 'unbilled', 'labour'] as const).map((kind) => ({ kind, posted: accrued.has(`${id}${mo}${kind}`), amount: money(amt[kind]), entryId: null, reversalEntryId: null, reverses: kind === 'unbilled', ready: kind !== 'labour' || pr.length > 0 })) }; }],
    ['POST', /^\/api\/companies\/([\w-]+)\/manpower\/accruals$/, (mm, b) => { const id = co(mm[1]!); h.canPost(id); const key = `${id}${String(b?.month ?? '')}${String(b?.kind ?? '')}`;
      if (accrued.has(key)) h.fail(400, 'This accrual is already posted for the month.', 'err.mpAccrualDone'); accrued.add(key); return { entryId: null, amount: '0.00' }; }],
    ['GET', /^\/api\/companies\/([\w-]+)\/manpower\/payment-file$/, (mm, _b, q) => { const id = co(mm[1]!), mo = q.get('month') || defaultMonth(), pr = payrollRows(id, mo);
      if (!pr.length) h.fail(400, 'There is no payroll for these workers this month yet.', 'err.mpNoPayroll');
      return { fileName: `manpower-payment-${mo}.csv`, contentType: 'text/csv; charset=utf-8', content: ['Employee no,Name,IBAN,Amount,Reference', ...pr.map((r, i) => `DEMO-${String(i + 1).padStart(3, '0')},${r.worker},SA0380000000608010167519,${money(r.net)},SAL-${mo}`)].join('\r\n') + '\r\n' }; }],
  ];
  return routes;
}
