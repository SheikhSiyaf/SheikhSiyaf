// Logistics, step L1 (db/migrations/0149): locations, drivers, vehicles, customer price lists and jobs, and the "Job completed" step.
// Step L2 (0150): each vehicle has a cost centre of its own, and a vehicle cost is entered once and posted as an ordinary expense on it.
// Logistics stands alone: it reads only the always-on core (customers and suppliers are contacts, costs are the Expenses documents, vehicles have a
// cost centre). It never reads Human resources, CRM, Assets or Inventory, so a company that bought none of them still has all of this. Every function refuses a company
// that does not have the module (the server enforces it; the menu only hides it).
import type { Db } from '../db/session.js';
import { HttpError } from '../api/errors.js';
import { fromMinor, toMinor } from '../money.js';
import { BASES, jobAmount, isMissing, type Basis } from '../logistics/pricing.js';
import { saveDraft, issueDocument } from './documentsService.js';
import { VAT_CODES } from './documents.js';

const bad = (message: string, key?: string): never => { throw new HttpError(400, message, key); };
const notFound = (): never => { throw new HttpError(404, 'Not found.', 'err.notFound'); };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const txt = (v: unknown, max = 200) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const need = (v: unknown, what: string, max = 200): string => txt(v, max) ?? bad(`Enter the ${what}.`, 'err.lgRequired');
const optDate = (v: unknown, what = 'date'): string | null => (v === undefined || v === null || v === '' ? null : DATE.test(String(v)) ? String(v) : bad(`Enter the ${what} as a date.`, 'err.date'));
const optId = (v: unknown): string | null => (v === undefined || v === null || v === '' ? null : UUID.test(String(v)) ? String(v) : bad('Choose from the list.', 'err.lgChoose'));
const pick = <T extends string>(v: unknown, list: readonly T[], dflt: T): T => (v === undefined || v === null || v === '' ? dflt : (list as readonly string[]).includes(String(v)) ? (v as T) : bad('Choose from the list.', 'err.lgChoose'));
/** A non-negative number with at most `dp` decimals, as text for the database; empty is null. */
function num(v: unknown, what: string, dp: number, max = 1e9): string | null {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).replace(/,/g, '').trim();
  if (!new RegExp(`^\\d+(\\.\\d{1,${dp}})?$`).test(s) || Number(s) > max) return bad(`Enter the ${what} as a number${dp ? ` with at most ${dp} decimals` : ''}.`, 'err.lgNumber');
  return s;
}
const money = (v: unknown, what: string): string => {
  const s = String(v ?? '').replace(/,/g, '').trim();
  try { return fromMinor(toMinor(s === '' ? '0' : s)); } catch { return bad(`Enter the ${what} as an amount.`, 'err.lgAmount'); }
};

export const uid = async (db: Db): Promise<string> => (await db.query('SELECT app_user_id() AS id')).rows[0].id ?? bad('Sign in first.', 'err.auth');

/** The company must exist for this person AND have the Logistics module: otherwise it answers as if there were nothing here. */
export async function requireModule(db: Db, companyId: string): Promise<void> {
  const r = (await db.query(`SELECT 'Logistics' = ANY (modules) AS on FROM companies WHERE id = $1`, [companyId])).rows[0];
  if (!r) notFound();
  if (!r.on) throw new HttpError(403, 'This company does not use Logistics.', 'err.lgOff');
}
async function companyOfRow(db: Db, table: string, id: string): Promise<string> {
  const r = (await db.query(`SELECT company_id FROM ${table} WHERE id = $1`, [id])).rows[0];
  if (!r) return notFound();
  await requireModule(db, r.company_id);
  return r.company_id as string;
}
const unique = (e: unknown, key: string, message: string): never => {
  if ((e as { code?: string })?.code === '23505') return bad(message, key);
  throw e;
};

// ------------------------------------------------------------------ lists for the forms
export async function pickLists(db: Db, companyId: string) {
  await requireModule(db, companyId);
  const customers = (await db.query(`SELECT id, name, name_ar AS "nameAr" FROM contacts WHERE company_id = $1 AND is_customer AND status = 'active' ORDER BY name`, [companyId])).rows;
  const locations = (await db.query(`SELECT id, name, name_ar AS "nameAr", city FROM logistics_locations WHERE company_id = $1 AND status = 'active' ORDER BY name`, [companyId])).rows;
  const drivers = (await db.query(`SELECT id, name, name_ar AS "nameAr" FROM logistics_drivers WHERE company_id = $1 AND status = 'active' ORDER BY name`, [companyId])).rows;
  const vehicles = (await db.query(`SELECT id, plate_no AS "plateNo", name, vehicle_type AS "vehicleType" FROM logistics_vehicles WHERE company_id = $1 AND status = 'active' ORDER BY plate_no`, [companyId])).rows;
  const suppliers = (await db.query(`SELECT id, name, name_ar AS "nameAr" FROM contacts WHERE company_id = $1 AND is_supplier AND status = 'active' ORDER BY name`, [companyId])).rows;
  const bankAccounts = (await db.query(`SELECT id, code, name, name_ar AS "nameAr" FROM accounts WHERE company_id = $1 AND is_bank ORDER BY code`, [companyId])).rows;
  const expenseAccounts = (await db.query(`SELECT id, code, name, name_ar AS "nameAr" FROM accounts WHERE company_id = $1 AND type = 'expense' ORDER BY code`, [companyId])).rows;
  const jobs = (await db.query(`SELECT id, number FROM logistics_jobs WHERE company_id = $1 AND status IN ('assigned','in_transit','delivered') ORDER BY number DESC LIMIT 200`, [companyId])).rows;
  // employees of the company, only to link a driver to one (empty unless the company keeps employees in Human resources)
  const hrm = (await db.query('SELECT permissions FROM app_client_role($1)', [companyId])).rows[0]?.permissions?.HRM;   // a title without Human resources does not see the people
  const employees = hrm !== undefined && hrm !== 'view' && hrm !== 'edit' ? [] : (await db.query(`SELECT c.id, c.name, c.name_ar AS "nameAr" FROM contacts c JOIN employee_profiles p ON p.contact_id = c.id WHERE c.company_id = $1 AND c.status = 'active' AND p.leaving_date IS NULL ORDER BY c.name`, [companyId])).rows;
  return { customers, locations, drivers, vehicles, suppliers, bankAccounts, expenseAccounts, jobs, employees, bases: BASES, costKinds: COST_KINDS };
}

// ------------------------------------------------------------------ locations
export interface LocationInput { name?: string; nameAr?: string | null; kind?: string; city?: string | null; address?: string | null; notes?: string | null; status?: string }
const LOC_KINDS = ['depot', 'customer_site', 'port', 'other'] as const;
const LOC_COLS = `id, name, name_ar AS "nameAr", kind, city, address, notes, status`;
export async function listLocations(db: Db, companyId: string) {
  await requireModule(db, companyId);
  return (await db.query(`SELECT ${LOC_COLS} FROM logistics_locations WHERE company_id = $1 ORDER BY status, name`, [companyId])).rows;
}
export async function saveLocation(db: Db, companyId: string, userId: string, i: LocationInput, id?: string): Promise<string> {
  await requireModule(db, companyId);
  const v = [need(i.name, 'name'), txt(i.nameAr), pick(i.kind, LOC_KINDS, 'other'), txt(i.city, 100), txt(i.address, 300), txt(i.notes, 1000), pick(i.status, ['active', 'archived'] as const, 'active')];
  try {
    if (!id) return (await db.query(`INSERT INTO logistics_locations (company_id, name, name_ar, kind, city, address, notes, status, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`, [companyId, ...v, userId])).rows[0].id;
    const r = await db.query(`UPDATE logistics_locations SET name = $3, name_ar = $4, kind = $5, city = $6, address = $7, notes = $8, status = $9 WHERE id = $1 AND company_id = $2 RETURNING id`, [id, companyId, ...v]);
    return r.rows[0]?.id ?? notFound();
  } catch (e) { return unique(e, 'err.lgLocationExists', 'A location with this name already exists.'); }
}

// ------------------------------------------------------------------ drivers
export interface DriverInput { name?: string; nameAr?: string | null; phone?: string | null; idNumber?: string | null; licenceNo?: string | null; licenceExpiry?: string | null; status?: string; notes?: string | null; employeeContactId?: string | null }
const DRV_COLS = `id, name, name_ar AS "nameAr", phone, id_number AS "idNumber", licence_no AS "licenceNo", licence_expiry::text AS "licenceExpiry", status, notes, employee_contact_id AS "employeeContactId"`;
export async function listDrivers(db: Db, companyId: string) {
  await requireModule(db, companyId);
  return (await db.query(`SELECT ${DRV_COLS} FROM logistics_drivers WHERE company_id = $1 ORDER BY status, name`, [companyId])).rows;
}
export async function saveDriver(db: Db, companyId: string, userId: string, i: DriverInput, id?: string): Promise<string> {
  await requireModule(db, companyId);
  // Linked to an employee: the name and the Iqama or ID number come from the employee when they are left blank, so the person is not typed twice. Pay stays in payroll.
  const emp = optId(i.employeeContactId);
  const fromEmp = emp ? (await db.query(`SELECT c.name, c.name_ar AS "nameAr", p.id_number AS "idNumber" FROM contacts c JOIN employee_profiles p ON p.contact_id = c.id WHERE c.id = $1 AND c.company_id = $2`, [emp, companyId])).rows[0] : null;
  if (emp && !fromEmp) bad('Choose an employee of this company.', 'err.lgEmployee');
  if (emp && (await db.query(`SELECT 1 FROM logistics_drivers WHERE company_id = $1 AND employee_contact_id = $2 AND ($3::uuid IS NULL OR id <> $3)`, [companyId, emp, id ?? null])).rows[0]) bad('This employee is already a driver.', 'err.lgEmployeeLinked');
  const v = [need(txt(i.name) ?? fromEmp?.name, 'driver name'), txt(i.nameAr) ?? fromEmp?.nameAr ?? null, txt(i.phone, 30), txt(i.idNumber, 30) ?? fromEmp?.idNumber ?? null, txt(i.licenceNo, 40), optDate(i.licenceExpiry, 'licence expiry'), pick(i.status, ['active', 'inactive'] as const, 'active'), txt(i.notes, 1000), emp];
  try {
    if (!id) return (await db.query(`INSERT INTO logistics_drivers (company_id, name, name_ar, phone, id_number, licence_no, licence_expiry, status, notes, employee_contact_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`, [companyId, ...v, userId])).rows[0].id;
    const r = await db.query(`UPDATE logistics_drivers SET name = $3, name_ar = $4, phone = $5, id_number = $6, licence_no = $7, licence_expiry = $8, status = $9, notes = $10, employee_contact_id = $11 WHERE id = $1 AND company_id = $2 RETURNING id`, [id, companyId, ...v]);
    return r.rows[0]?.id ?? notFound();
  } catch (e) { return unique(e, 'err.lgLicenceExists', 'Another driver has this licence number.'); }
}

// ------------------------------------------------------------------ vehicles
export interface VehicleInput { plateNo?: string; name?: string | null; vehicleType?: string; capacityKg?: string | number | null; make?: string | null; model?: string | null;
  modelYear?: number | string | null; registrationExpiry?: string | null; insuranceExpiry?: string | null; inspectionExpiry?: string | null; status?: string; notes?: string | null }
const VEH_TYPES = ['truck', 'trailer', 'van', 'pickup', 'car', 'other'] as const;
const VEH_COLS = `id, plate_no AS "plateNo", name, vehicle_type AS "vehicleType", capacity_kg::text AS "capacityKg", make, model, model_year AS "modelYear",
  registration_expiry::text AS "registrationExpiry", insurance_expiry::text AS "insuranceExpiry", inspection_expiry::text AS "inspectionExpiry", cost_centre_id AS "costCentreId", status, notes`;
export async function listVehicles(db: Db, companyId: string) {
  await requireModule(db, companyId);
  return (await db.query(`SELECT ${VEH_COLS} FROM logistics_vehicles WHERE company_id = $1 ORDER BY status, plate_no`, [companyId])).rows;
}
export async function saveVehicle(db: Db, companyId: string, userId: string, i: VehicleInput, id?: string): Promise<string> {
  await requireModule(db, companyId);
  const year = i.modelYear === undefined || i.modelYear === null || i.modelYear === '' ? null : Number(i.modelYear);
  if (year !== null && (!Number.isInteger(year) || year < 1950 || year > 2100)) bad('Enter the model year.', 'err.lgNumber');
  const v = [need(i.plateNo, 'plate number', 30), txt(i.name, 100), pick(i.vehicleType, VEH_TYPES, 'truck'), num(i.capacityKg, 'capacity in kg', 2, 1e8), txt(i.make, 60), txt(i.model, 60), year,
    optDate(i.registrationExpiry, 'registration expiry'), optDate(i.insuranceExpiry, 'insurance expiry'), optDate(i.inspectionExpiry, 'inspection expiry'),
    pick(i.status, ['active', 'inactive', 'sold'] as const, 'active'), txt(i.notes, 1000)];
  try {
    let saved: string;
    if (!id) saved = (await db.query(`INSERT INTO logistics_vehicles (company_id, plate_no, name, vehicle_type, capacity_kg, make, model, model_year, registration_expiry, insurance_expiry, inspection_expiry, status, notes, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`, [companyId, ...v, userId])).rows[0].id;
    else {
      const r = await db.query(`UPDATE logistics_vehicles SET plate_no = $3, name = $4, vehicle_type = $5, capacity_kg = $6, make = $7, model = $8, model_year = $9, registration_expiry = $10,
        insurance_expiry = $11, inspection_expiry = $12, status = $13, notes = $14 WHERE id = $1 AND company_id = $2 RETURNING id`, [id, companyId, ...v]);
      saved = r.rows[0]?.id ?? notFound();
    }
    await ensureVehicleCostCentre(db, companyId, saved);
    return saved;
  } catch (e) {
    return unique(e, 'err.lgPlateExists', 'A vehicle with this plate number already exists.');
  }
}

/** Every vehicle has a cost centre of its own (kind "vehicle"), named after it, so what the vehicle costs is one number in any report by cost centre.
 *  A vehicle that already has one keeps it (renamed with the vehicle when it is one this step made); one without gets it the first time it is saved or costed. */
async function ensureVehicleCostCentre(db: Db, companyId: string, vehicleId: string): Promise<string> {
  const v = (await db.query(`SELECT plate_no AS plate, name, cost_centre_id AS cc FROM logistics_vehicles WHERE id = $1 AND company_id = $2`, [vehicleId, companyId])).rows[0] ?? notFound();
  const label = (v.name ? `${v.plate} – ${v.name}` : v.plate) as string;
  if (v.cc) {
    await db.query(`UPDATE cost_centres SET name = $2, name_ar = $2 WHERE id = $1 AND company_id = $3 AND kind = 'vehicle'`, [v.cc, label, companyId]);
    return v.cc as string;
  }
  const cc = (await db.query(`INSERT INTO cost_centres (company_id, kind, name, name_ar) VALUES ($1, 'vehicle', $2, $2) RETURNING id`, [companyId, label])).rows[0].id as string;
  await db.query(`UPDATE logistics_vehicles SET cost_centre_id = $2 WHERE id = $1 AND company_id = $3`, [vehicleId, cc, companyId]);
  return cc;
}

// ------------------------------------------------------------------ vehicle costs (step L2)
/** What a cost is for. The first four post to the accounts Logistics adds (5310 to 5340); "other" posts to any expense account the person chooses. */
export const COST_KINDS = ['fuel', 'maintenance', 'tolls', 'allowance', 'other'] as const;
const COST_ACCOUNT: Record<string, string> = { fuel: '5310', maintenance: '5320', tolls: '5330', allowance: '5340' };
const COST_LABEL: Record<string, [string, string]> = { fuel: ['Fuel', 'وقود'], maintenance: ['Maintenance and tyres', 'صيانة وإطارات'], tolls: ['Tolls and permits', 'رسوم الطرق والتصاريح'],
  allowance: ['Driver trip allowance', 'بدل رحلة للسائق'], other: ['Vehicle cost', 'تكلفة مركبة'] };
const realDate = (v: unknown, what: string): string => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!DATE.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`)) || new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) !== s) return bad(`Enter the ${what}.`, 'err.date');
  return s;
};
export interface CostInput { vehicleId?: string; kind?: string; costDate?: string; amount?: string | number; vatCode?: string; payee?: string | null; supplierId?: string | null;
  paidFromAccountId?: string | null; accountId?: string | null; jobId?: string | null; odometerKm?: string | number | null; litres?: string | number | null; reference?: string | null; notes?: string | null }

/** Records a vehicle cost: one expense (paid from a bank or cash account, with its VAT) on the vehicle's cost centre, and the cost row that ties it to the vehicle.
 *  It is all one step: if the month is locked or anything is refused, no expense and no cost row is left behind. */
export async function recordVehicleCost(db: Db, companyId: string, userId: string, i: CostInput): Promise<string> {
  await requireModule(db, companyId);
  if (!i.kind) bad('Choose the kind of cost.', 'err.lgChoose');
  const kind = pick(i.kind, COST_KINDS, 'fuel');
  const vehicleId = optId(i.vehicleId) ?? bad('Choose the vehicle.', 'err.lgChoose');
  const v = (await db.query(`SELECT plate_no AS plate FROM logistics_vehicles WHERE id = $1 AND company_id = $2`, [vehicleId, companyId])).rows[0] ?? notFound();
  const costDate = realDate(i.costDate, 'date');
  const amount = money(i.amount, 'amount');
  if (toMinor(amount) <= 0n) bad('Enter an amount greater than zero.', 'err.lgAmount');
  if (toMinor(amount) > 10_000_000_000n) bad('Enter a smaller amount.', 'err.lgAmount');
  const vatCode = pick(i.vatCode, VAT_CODES, kind === 'allowance' ? 'out_of_scope' : 'standard');
  const litres = num(i.litres, 'litres', 2, 1e6), odometerKm = num(i.odometerKm, 'odometer reading', 1, 1e8);
  const jobId = optId(i.jobId);
  if (jobId && !(await db.query(`SELECT 1 FROM logistics_jobs WHERE id = $1 AND company_id = $2`, [jobId, companyId])).rows[0]) bad('Choose a job of this company.', 'err.lgChoose');
  let accountId: string;
  if (kind === 'other') {
    const chosen = optId(i.accountId) ?? bad('Choose the expense account.', 'err.lgChoose');
    const a = (await db.query(`SELECT type::text AS type FROM accounts WHERE id = $1 AND company_id = $2`, [chosen, companyId])).rows[0];
    if (!a || a.type !== 'expense') bad('Choose an expense account of this company.', 'err.lgExpenseAccount');
    accountId = chosen;
  } else {
    accountId = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = $2`, [companyId, COST_ACCOUNT[kind]])).rows[0]?.id ?? bad(`The account ${COST_ACCOUNT[kind]} is missing from the chart of accounts.`, 'err.lgNoAccount');
  }
  const supplierId = optId(i.supplierId);
  const costCentreId = await ensureVehicleCostCentre(db, companyId, vehicleId);
  const [en, ar] = COST_LABEL[kind]!;
  const docId = await saveDraft(db, companyId, {
    type: 'expense', contactId: supplierId, payee: txt(i.payee, 150), paidFromAccountId: optId(i.paidFromAccountId), issueDate: costDate, reference: txt(i.reference, 100), notes: txt(i.notes, 500),
    lines: [{ description: `${en} – ${v.plate}`, descriptionAr: `${ar} – ${v.plate}`, quantity: '1', unitPrice: amount, accountId, costCentreId, vatCode }],
  });
  await issueDocument(db, docId);
  return (await db.query(
    `INSERT INTO logistics_vehicle_costs (company_id, vehicle_id, job_id, kind, cost_date, document_id, odometer_km, litres, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`, [companyId, vehicleId, jobId, kind, costDate, docId, odometerKm, litres, txt(i.notes, 500), userId])).rows[0].id;
}

/** The costs, newest first, with the figures from their expense. A voided expense stays in the list, marked voided. Amount fields are named so a role with amounts hidden gets them empty. */
export async function listVehicleCosts(db: Db, companyId: string, q: { vehicleId?: string; from?: string; to?: string } = {}) {
  await requireModule(db, companyId);
  return (await db.query(
    `SELECT c.id, c.vehicle_id AS "vehicleId", v.plate_no AS "plateNo", c.kind, c.cost_date::text AS "costDate", c.document_id AS "documentId", d.status::text AS status, d.reference,
            coalesce(s.name, d.payee) AS "payeeName", d.net_total::text AS "netAmount", d.vat_total::text AS "vatAmount", d.gross_total::text AS "totalAmount",
            c.job_id AS "jobId", j.number AS "jobNumber", c.odometer_km::text AS "odometerKm", c.litres::text AS litres, c.notes
     FROM logistics_vehicle_costs c JOIN logistics_vehicles v ON v.id = c.vehicle_id JOIN documents d ON d.id = c.document_id
          LEFT JOIN contacts s ON s.id = d.contact_id LEFT JOIN logistics_jobs j ON j.id = c.job_id
     WHERE c.company_id = $1 AND ($2::uuid IS NULL OR c.vehicle_id = $2) AND ($3::date IS NULL OR c.cost_date >= $3) AND ($4::date IS NULL OR c.cost_date <= $4)
     ORDER BY c.cost_date DESC, c.created_at DESC LIMIT 500`,
    [companyId, optId(q.vehicleId), optDate(q.from, 'from date'), optDate(q.to, 'to date')])).rows;
}

// ------------------------------------------------------------------ price lists
export interface RateInput { customerId?: string | null; name?: string; basis?: string; unitPrice?: string | number; originId?: string | null; destinationId?: string | null; waitingHourRate?: string | number;
  extraStopRate?: string | number; fuelSurchargeRatePct?: string | number; vatCode?: string; validFrom?: string | null; validTo?: string | null; status?: string }
const RATE_COLS = `r.id, r.customer_id AS "customerId", c.name AS "customerName", r.name, r.basis, r.unit_price::text AS "unitPrice", r.origin_id AS "originId", o.name AS "originName",
  r.destination_id AS "destinationId", d.name AS "destinationName", r.waiting_hour_rate::text AS "waitingHourRate", r.extra_stop_rate::text AS "extraStopRate",
  r.fuel_surcharge_rate_pct::text AS "fuelSurchargeRatePct", r.vat_code AS "vatCode", r.valid_from::text AS "validFrom", r.valid_to::text AS "validTo", r.status`;
const RATE_FROM = `FROM logistics_rates r LEFT JOIN contacts c ON c.id = r.customer_id LEFT JOIN logistics_locations o ON o.id = r.origin_id LEFT JOIN logistics_locations d ON d.id = r.destination_id`;
export async function listRates(db: Db, companyId: string, q: { customerId?: string } = {}) {
  await requireModule(db, companyId);
  return (await db.query(`SELECT ${RATE_COLS} ${RATE_FROM} WHERE r.company_id = $1 AND ($2::uuid IS NULL OR r.customer_id = $2 OR r.customer_id IS NULL) ORDER BY r.status, c.name NULLS FIRST, r.name`, [companyId, optId(q.customerId)])).rows;
}
export async function saveRate(db: Db, companyId: string, userId: string, i: RateInput, id?: string): Promise<string> {
  await requireModule(db, companyId);
  const pct = num(i.fuelSurchargeRatePct, 'fuel surcharge percentage', 2, 100) ?? '0';
  const v = [optId(i.customerId), need(i.name, 'price list name'), pick(i.basis, BASES, 'trip'), money(i.unitPrice, 'price'), optId(i.originId), optId(i.destinationId), money(i.waitingHourRate, 'waiting hour rate'),
    money(i.extraStopRate, 'extra stop rate'), pct, pick(i.vatCode, ['standard', 'zero', 'exempt', 'out_of_scope'] as const, 'standard'), optDate(i.validFrom, 'start date') ?? new Date().toISOString().slice(0, 10),
    optDate(i.validTo, 'end date'), pick(i.status, ['active', 'archived'] as const, 'active')];
  if (v[11] && String(v[11]) < String(v[10])) bad('The end date is before the start date.', 'err.lgDates');
  try {
    if (!id) return (await db.query(`INSERT INTO logistics_rates (company_id, customer_id, name, basis, unit_price, origin_id, destination_id, waiting_hour_rate, extra_stop_rate, fuel_surcharge_rate_pct, vat_code, valid_from, valid_to, status, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`, [companyId, ...v, userId])).rows[0].id;
    const r = await db.query(`UPDATE logistics_rates SET customer_id = $3, name = $4, basis = $5, unit_price = $6, origin_id = $7, destination_id = $8, waiting_hour_rate = $9, extra_stop_rate = $10,
      fuel_surcharge_rate_pct = $11, vat_code = $12, valid_from = $13, valid_to = $14, status = $15 WHERE id = $1 AND company_id = $2 RETURNING id`, [id, companyId, ...v]);
    return r.rows[0]?.id ?? notFound();
  } catch (e) {
    const code = (e as { code?: string })?.code;
    if (code === '23514' || code === '23503') return bad('Choose a customer and places of this company.', 'err.lgChoose');
    throw e;
  }
}

// ------------------------------------------------------------------ jobs
export interface JobInput { customerId?: string; pickupLocationId?: string | null; pickupText?: string | null; deliveryLocationId?: string | null; deliveryText?: string | null;
  pickupAt?: string | null; deliveryDue?: string | null; cargoDescription?: string | null; weightKg?: string | number | null; quantity?: string | number | null; distanceKm?: string | number | null;
  waitingHours?: string | number | null; extraStops?: number | string | null; vehicleId?: string | null; driverId?: string | null; rateId?: string | null; agreedAmount?: string | number | null;
  transportDocNo?: string | null; customerReference?: string | null; notes?: string | null; international?: boolean }
const JOB_COLS = `j.id, j.number, j.customer_id AS "customerId", cu.name AS "customerName", cu.name_ar AS "customerNameAr", j.status, j.pickup_location_id AS "pickupLocationId", pl.name AS "pickupName",
  j.pickup_text AS "pickupText", j.delivery_location_id AS "deliveryLocationId", dl.name AS "deliveryName", j.delivery_text AS "deliveryText", j.pickup_at AS "pickupAt", j.delivery_due::text AS "deliveryDue",
  j.cargo_description AS "cargoDescription", j.weight_kg::text AS "weightKg", j.quantity::text AS "quantity", j.distance_km::text AS "distanceKm", j.waiting_hours::text AS "waitingHours",
  j.extra_stops AS "extraStops", j.vehicle_id AS "vehicleId", v.plate_no AS "plateNo", j.driver_id AS "driverId", dr.name AS "driverName", j.rate_id AS "rateId", j.agreed_amount::text AS "agreedAmount",
  j.international, j.transport_doc_no AS "transportDocNo", j.customer_reference AS "customerReference", j.notes, j.completed_at AS "completedAt", j.document_id AS "documentId", j.company_id AS "companyId"`;
const JOB_FROM = `FROM logistics_jobs j JOIN contacts cu ON cu.id = j.customer_id LEFT JOIN logistics_locations pl ON pl.id = j.pickup_location_id LEFT JOIN logistics_locations dl ON dl.id = j.delivery_location_id
  LEFT JOIN logistics_vehicles v ON v.id = j.vehicle_id LEFT JOIN logistics_drivers dr ON dr.id = j.driver_id`;
export async function listJobs(db: Db, companyId: string, q: { status?: string; q?: string } = {}) {
  await requireModule(db, companyId);
  const status = q.status ? pick(q.status, ['draft', 'assigned', 'in_transit', 'delivered', 'invoiced', 'cancelled'] as const, 'draft') : null;
  const like = txt(q.q, 80) ? `%${txt(q.q, 80)!.replace(/[%_\\]/g, '\\$&')}%` : null;
  return (await db.query(`SELECT ${JOB_COLS} ${JOB_FROM} WHERE j.company_id = $1 AND ($2::text IS NULL OR j.status = $2)
    AND ($3::text IS NULL OR j.number ILIKE $3 OR cu.name ILIKE $3 OR v.plate_no ILIKE $3 OR j.customer_reference ILIKE $3) ORDER BY j.created_at DESC, j.number DESC LIMIT 500`, [companyId, status, like])).rows;
}
export async function getJob(db: Db, id: string) {
  await companyOfRow(db, 'logistics_jobs', id);
  const j = (await db.query(`SELECT ${JOB_COLS} ${JOB_FROM} WHERE j.id = $1`, [id])).rows[0] ?? notFound();
  return { ...j, price: await priceOf(db, j) };
}
/** The price list's amount for a job: what it comes to, or what is still missing. Null when the job has no price list. */
async function priceOf(db: Db, j: { rateId: string | null; weightKg: string | null; quantity: string | null; distanceKm: string | null; waitingHours: string; extraStops: number }) {
  if (!j.rateId) return null;
  const r = (await db.query(`SELECT basis, unit_price::text AS "unitPrice", waiting_hour_rate::text AS "waitingHourRate", extra_stop_rate::text AS "extraStopRate", fuel_surcharge_rate_pct::text AS "fuelSurchargeRatePct" FROM logistics_rates WHERE id = $1`, [j.rateId])).rows[0];
  if (!r) return null;
  const p = jobAmount({ ...r, basis: r.basis as Basis }, j);
  return isMissing(p) ? { missing: p.missing } : p;
}
async function nextNumber(db: Db, companyId: string): Promise<string> {
  await db.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`lgjob:${companyId}`]);
  const r = (await db.query(`SELECT coalesce(max(substring(number FROM '^LJ-(\\d+)$')::int), 0) + 1 AS n FROM logistics_jobs WHERE company_id = $1`, [companyId])).rows[0];
  return `LJ-${String(r.n).padStart(4, '0')}`;
}
export async function saveJob(db: Db, companyId: string, userId: string, i: JobInput, id?: string): Promise<string> {
  await requireModule(db, companyId);
  const stops = i.extraStops === undefined || i.extraStops === null || i.extraStops === '' ? 0 : Number(i.extraStops);
  if (!Number.isInteger(stops) || stops < 0 || stops > 100) bad('Enter the extra stops as a whole number.', 'err.lgNumber');
  const pickupAt = i.pickupAt ? (Number.isNaN(Date.parse(String(i.pickupAt))) ? bad('Enter the pickup time.', 'err.date') : new Date(String(i.pickupAt)).toISOString()) : null;
  const v = [optId(i.customerId) ?? bad('Choose the customer.', 'err.lgRequired'), optId(i.pickupLocationId), txt(i.pickupText, 300), optId(i.deliveryLocationId), txt(i.deliveryText, 300), pickupAt,
    optDate(i.deliveryDue, 'delivery date'), txt(i.cargoDescription, 500), num(i.weightKg, 'weight in kg', 2, 1e8), num(i.quantity, 'quantity', 3, 1e9), num(i.distanceKm, 'distance in km', 1, 1e6),
    num(i.waitingHours, 'waiting hours', 2, 1000) ?? '0', stops, optId(i.vehicleId), optId(i.driverId), optId(i.rateId), i.agreedAmount === undefined || i.agreedAmount === null || i.agreedAmount === '' ? null : money(i.agreedAmount, 'agreed amount'),
    txt(i.transportDocNo, 60), txt(i.customerReference, 100), txt(i.notes, 1000), i.international === true];
  try {
    if (!id) {
      const number = await nextNumber(db, companyId);
      return (await db.query(`INSERT INTO logistics_jobs (company_id, number, customer_id, pickup_location_id, pickup_text, delivery_location_id, delivery_text, pickup_at, delivery_due, cargo_description, weight_kg, quantity,
        distance_km, waiting_hours, extra_stops, vehicle_id, driver_id, rate_id, agreed_amount, transport_doc_no, customer_reference, notes, international, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24) RETURNING id`, [companyId, number, ...v, userId])).rows[0].id;
    }
    const cur = (await db.query(`SELECT status FROM logistics_jobs WHERE id = $1 AND company_id = $2`, [id, companyId])).rows[0] ?? notFound();
    if (!['draft', 'assigned', 'in_transit'].includes(cur.status)) bad('A job that is delivered, invoiced or cancelled can no longer be edited.', 'err.lgJobLocked');
    const r = await db.query(`UPDATE logistics_jobs SET customer_id = $3, pickup_location_id = $4, pickup_text = $5, delivery_location_id = $6, delivery_text = $7, pickup_at = $8, delivery_due = $9, cargo_description = $10,
      weight_kg = $11, quantity = $12, distance_km = $13, waiting_hours = $14, extra_stops = $15, vehicle_id = $16, driver_id = $17, rate_id = $18, agreed_amount = $19, transport_doc_no = $20,
      customer_reference = $21, notes = $22, international = $23 WHERE id = $1 AND company_id = $2 RETURNING id`, [id, companyId, ...v]);
    return r.rows[0]?.id ?? notFound();
  } catch (e) {
    const code = (e as { code?: string })?.code;
    if (code === '23514' || code === '23503') return bad('Choose a customer, places, vehicle, driver and price list of this company.', 'err.lgChoose');
    throw e;
  }
}

export const JOB_ACTIONS = ['assign', 'start', 'complete', 'reopen', 'unassign', 'cancel'] as const;
export type JobAction = (typeof JOB_ACTIONS)[number];
/** The buttons on a job. "complete" is what the operations team presses when the cargo is delivered: the job then waits for the accountant to invoice it. */
export async function moveJob(db: Db, id: string, action: unknown): Promise<{ status: string }> {
  const a = pick(action, JOB_ACTIONS, 'assign' as JobAction);
  if (action === undefined || action === null || action === '') bad('Choose what to do.', 'err.lgChoose');
  await companyOfRow(db, 'logistics_jobs', id);
  const j = (await db.query(`SELECT status, vehicle_id, driver_id FROM logistics_jobs WHERE id = $1`, [id])).rows[0] ?? notFound();
  const to: Record<JobAction, [string[], string]> = {
    assign: [['draft'], 'assigned'], start: [['assigned'], 'in_transit'], complete: [['in_transit'], 'delivered'],
    reopen: [['delivered'], 'in_transit'], unassign: [['assigned'], 'draft'], cancel: [['draft', 'assigned', 'in_transit'], 'cancelled'],
  };
  const [from, next] = to[a];
  if (!from.includes(j.status)) bad(`A job that is ${String(j.status).replace('_', ' ')} cannot do that.`, 'err.lgJobStep');
  if ((a === 'assign' || a === 'start') && !j.vehicle_id) bad('Choose the vehicle first.', 'err.lgNeedVehicle');
  if (a === 'start' && !j.driver_id) bad('Choose the driver first.', 'err.lgNeedDriver');
  await db.query(`UPDATE logistics_jobs SET status = $2 WHERE id = $1`, [id, next]);
  return { status: next };
}

// ------------------------------------------------------------------ reminders: what expires soon
/** Licences, registrations, insurance and inspections that expire within `days` of `day` (or already have). */
export async function alerts(db: Db, companyId: string, day: string, days = 30) {
  await requireModule(db, companyId);
  const rows = (await db.query(
    `SELECT 'licence' AS kind, d.id, d.name AS label, d.licence_expiry::text AS "expiresOn" FROM logistics_drivers d WHERE d.company_id = $1 AND d.status = 'active' AND d.licence_expiry IS NOT NULL AND d.licence_expiry <= $2::date + $3::int
     UNION ALL SELECT 'registration', v.id, v.plate_no, v.registration_expiry::text FROM logistics_vehicles v WHERE v.company_id = $1 AND v.status = 'active' AND v.registration_expiry IS NOT NULL AND v.registration_expiry <= $2::date + $3::int
     UNION ALL SELECT 'insurance', v.id, v.plate_no, v.insurance_expiry::text FROM logistics_vehicles v WHERE v.company_id = $1 AND v.status = 'active' AND v.insurance_expiry IS NOT NULL AND v.insurance_expiry <= $2::date + $3::int
     UNION ALL SELECT 'inspection', v.id, v.plate_no, v.inspection_expiry::text FROM logistics_vehicles v WHERE v.company_id = $1 AND v.status = 'active' AND v.inspection_expiry IS NOT NULL AND v.inspection_expiry <= $2::date + $3::int
     ORDER BY 4`, [companyId, day, days])).rows as { kind: string; id: string; label: string; expiresOn: string }[];
  return rows.map((r) => ({ ...r, overdue: r.expiresOn < day }));
}
