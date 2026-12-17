// Logistics (step L1): jobs with the "Job completed" step, vehicles and drivers (with what expires soon), places, and customer price lists.
// Steps L3 and L4: the Ready to invoice list (a draft invoice from delivered jobs), supplier bills linked to a job, and the trip profit.
// It stands alone: customers are the usual customers, and nothing here needs HR, CRM, Assets or Inventory.
import { useState, type FormEvent, type ReactNode } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { ErrorNote, Loading, errorText } from '../ui.tsx';
import { fmt } from '../money.ts';
import { downloadServerPdf } from '../print/Print.tsx';

interface Pick { customers: { id: string; name: string }[]; locations: { id: string; name: string }[]; drivers: { id: string; name: string }[];
  vehicles: { id: string; plateNo: string; name: string | null }[]; suppliers: { id: string; name: string }[]; bankAccounts: { id: string; code: string; name: string }[];
  expenseAccounts: { id: string; code: string; name: string }[]; jobs: { id: string; number: string }[]; employees: { id: string; name: string }[]; bases: string[]; costKinds: string[] }
interface Cost { id: string; vehicleId: string; plateNo: string; kind: string; costDate: string; documentId: string; status: string; reference: string | null; payeeName: string | null;
  netAmount?: string; vatAmount?: string; totalAmount?: string; jobId: string | null; jobNumber: string | null; odometerKm: string | null; litres: string | null; notes: string | null }
interface Priced { base: string; waiting: string; extraStops: string; surcharge: string; total: string }
interface Job { id: string; number: string; customerId: string; customerName: string; status: string; pickupLocationId: string | null; pickupName: string | null; pickupText: string | null;
  deliveryLocationId: string | null; deliveryName: string | null; deliveryText: string | null; pickupAt: string | null; deliveryDue: string | null; cargoDescription: string | null;
  weightKg: string | null; quantity: string | null; distanceKm: string | null; waitingHours: string; extraStops: number; vehicleId: string | null; plateNo: string | null; driverId: string | null;
  driverName: string | null; rateId: string | null; agreedAmount: string | null; transportDocNo: string | null; customerReference: string | null; notes: string | null;
  completedAt: string | null; international: boolean; price?: Priced | { missing: string } | null }
interface Vehicle { id: string; plateNo: string; name: string | null; vehicleType: string; capacityKg: string | null; make: string | null; model: string | null; modelYear: number | null;
  registrationExpiry: string | null; insuranceExpiry: string | null; inspectionExpiry: string | null; status: string; notes: string | null }
interface Driver { id: string; name: string; employeeContactId: string | null; phone: string | null; idNumber: string | null; licenceNo: string | null; licenceExpiry: string | null; status: string; notes: string | null }
interface Place { id: string; name: string; nameAr: string | null; kind: string; city: string | null; address: string | null; status: string }
interface Rate { id: string; customerId: string | null; customerName: string | null; name: string; basis: string; unitPrice: string | null; originId: string | null; destinationId: string | null;
  waitingHourRate: string | null; extraStopRate: string | null; fuelSurchargeRatePct: string | null; validFrom: string; validTo: string | null; status: string }
interface Alert { kind: string; id: string; label: string; expiresOn: string; overdue: boolean }

function useAction() {
  const { t, has } = useI18n();
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, ok?: string, after?: () => void) => {
    setBusy(true); setMsg({});
    try { await fn(); if (ok) setMsg({ ok }); after?.(); } catch (e) { setMsg({ bad: errorText(t, has, e) }); } finally { setBusy(false); }
  };
  return { run, busy, note: <>{msg.ok && <div className="notice">{msg.ok}</div>}{msg.bad && <div className="notice bad" role="alert">{msg.bad}</div>}</> };
}
const val = (e: FormEvent<HTMLFormElement>, name: string) => String(new FormData(e.currentTarget).get(name) ?? '');
const dash = (v: string | null | undefined) => (v === null || v === undefined || v === '' ? '—' : v);
const Opts = ({ rows, label }: { rows: { id: string; name: string }[]; label?: (r: never) => string }) => <>{rows.map((r) => <option key={r.id} value={r.id}>{label ? label(r as never) : r.name}</option>)}</>;

export function Logistics({ books, sub }: { books: CompanyBooks; sub?: string }) {
  if (sub === 'lg-fleet') return <Fleet books={books} />;
  if (sub === 'lg-places') return <Places books={books} />;
  if (sub === 'lg-rates') return <Rates books={books} />;
  if (sub === 'lg-costs') return <Costs books={books} />;
  if (sub === 'lg-invoice') return <ReadyToInvoice books={books} />;
  if (sub === 'lg-storage') return <Storage books={books} />;
  if (sub === 'lg-profit') return <TripProfit books={books} />;
  return <Jobs books={books} />;
}

const STATUSES = ['draft', 'assigned', 'in_transit', 'delivered', 'invoiced', 'cancelled'] as const;
const ACTIONS: Record<string, { action: string; label: Key; primary?: boolean }[]> = {
  draft: [{ action: 'assign', label: 'lg.act.assign', primary: true }, { action: 'cancel', label: 'lg.act.cancel' }],
  assigned: [{ action: 'start', label: 'lg.act.start', primary: true }, { action: 'unassign', label: 'lg.act.unassign' }, { action: 'cancel', label: 'lg.act.cancel' }],
  in_transit: [{ action: 'complete', label: 'lg.act.complete', primary: true }, { action: 'cancel', label: 'lg.act.cancel' }],
  delivered: [{ action: 'reopen', label: 'lg.act.reopen' }],
};

// ------------------------------------------------------------------ jobs
function Jobs({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const base = `/api/companies/${books.company.id}/logistics`;
  const [status, setStatus] = useState(''), [q, setQ] = useState(''), [open, setOpen] = useState<string | null>(null);
  const list = useApi<Job[]>(`${base}/jobs?status=${status}&q=${encodeURIComponent(q)}`);
  const pick = useApi<Pick>(`${base}/pick`);
  if (list.error) return <ErrorNote error={list.error} onRetry={list.reload} />;
  if (!list.data || !pick.data) return <Loading />;
  const route = (j: Job) => `${dash(j.pickupName ?? j.pickupText)} → ${dash(j.deliveryName ?? j.deliveryText)}`;
  return (
    <>
      <div className="card" id="lg-jobs-card">
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0 }}>{t('lg.jobs')}</h2>
          <button className="b p" id="lg-new-job" onClick={() => setOpen('new')}>{t('lg.newJob')}</button>
        </div>
        <div className="grid2" style={{ marginTop: 8 }}>
          <label className="f">{t('lg.status')}<select id="lg-filter-status" value={status} onChange={(e) => setStatus(e.target.value)}><option value="">{t('lg.allStatuses')}</option>
            {STATUSES.map((s) => <option key={s} value={s}>{t(`lg.st.${s}` as Key)}</option>)}</select></label>
          <label className="f">{t('lg.search')}<input id="lg-search" value={q} onChange={(e) => setQ(e.target.value)} /></label>
        </div>
        {list.data.length === 0 ? <p className="muted" id="lg-no-jobs">{t('lg.noJobs')}</p> : (
          <div className="wrap"><table className="stack" id="lg-jobs"><thead><tr><th>{t('lg.number')}</th><th>{t('lg.customer')}</th><th>{t('lg.route')}</th><th>{t('lg.vehicle')}</th><th>{t('lg.status')}</th><th /></tr></thead>
            <tbody>{list.data.map((j) => (<tr key={j.id}><td data-label={t('lg.number')}>{j.number}</td><td data-label={t('lg.customer')}>{j.customerName}</td><td data-label={t('lg.route')}>{route(j)}</td>
              <td data-label={t('lg.vehicle')}>{dash(j.plateNo)}</td><td data-label={t('lg.status')}><span className={`chip st-${j.status}`}>{t(`lg.st.${j.status}` as Key)}</span></td>
              <td><button className="b small" onClick={() => setOpen(j.id)}>{t('lg.open')}</button></td></tr>))}</tbody></table></div>)}
      </div>
      {open && <JobForm key={open} base={base} id={open} pick={pick.data} books={books} onClose={() => setOpen(null)} onChange={list.reload} />}
    </>
  );
}

function JobForm({ base, id, pick, books, onClose, onChange }: { base: string; id: string; pick: Pick; books: CompanyBooks; onClose: () => void; onChange: () => void }) {
  const { t } = useI18n();
  const isNew = id === 'new';
  const one = useApi<Job>(isNew ? `${base}/pick` : `/api/logistics-jobs/${id}`);
  const rates = useApi<Rate[]>(`${base}/rates`);
  const { run, busy, note } = useAction();
  if (one.error) return <ErrorNote error={one.error} onRetry={one.reload} />;
  if (!one.data || !rates.data) return <Loading />;
  const j = isNew ? null : one.data;
  const editable = !j || ['draft', 'assigned', 'in_transit'].includes(j.status);
  const body = (e: FormEvent<HTMLFormElement>) => ({
    customerId: val(e, 'customerId'), pickupLocationId: val(e, 'pickupLocationId') || null, pickupText: val(e, 'pickupText') || null, deliveryLocationId: val(e, 'deliveryLocationId') || null,
    deliveryText: val(e, 'deliveryText') || null, pickupAt: val(e, 'pickupAt') || null, deliveryDue: val(e, 'deliveryDue') || null, cargoDescription: val(e, 'cargo') || null,
    weightKg: val(e, 'weightKg') || null, quantity: val(e, 'quantity') || null, distanceKm: val(e, 'distanceKm') || null, waitingHours: val(e, 'waitingHours') || null,
    extraStops: val(e, 'extraStops') || 0, vehicleId: val(e, 'vehicleId') || null, driverId: val(e, 'driverId') || null, rateId: val(e, 'rateId') || null,
    agreedAmount: val(e, 'agreedAmount') || null, international: val(e, 'international') === 'on', transportDocNo: val(e, 'transportDocNo') || null, customerReference: val(e, 'customerReference') || null, notes: val(e, 'notes') || null,
  });
  const save = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void run(() => api(isNew ? `${base}/jobs` : `/api/logistics-jobs/${id}`, { body: body(e) }), t('lg.saved'), () => { onChange(); if (isNew) onClose(); else one.reload(); });
  };
  const move = (action: string) => void run(() => api(`/api/logistics-jobs/${id}/move`, { body: { action } }), t('lg.saved'), () => { onChange(); one.reload(); });
  const price = j?.price;
  return (
    <form className="card" id="lg-job-form" onSubmit={save}>
      <h3>{j ? `${j.number} · ${t(`lg.st.${j.status}` as Key)}` : t('lg.newJob')}</h3>
      {note}
      {j?.status === 'delivered' && <div className="notice" id="lg-waiting-invoice">{t('lg.waitingInvoice')}</div>}
      <fieldset disabled={!editable || busy} style={{ border: 0, padding: 0, margin: 0 }}>
        <div className="grid2">
          <label className="f">{t('lg.customer')}<select name="customerId" defaultValue={j?.customerId ?? ''} required><option value="">—</option><Opts rows={pick.customers} /></select></label>
          <label className="f">{t('lg.customerRef')}<input name="customerReference" defaultValue={j?.customerReference ?? ''} /></label>
          <label className="f">{t('lg.pickup')}<select name="pickupLocationId" defaultValue={j?.pickupLocationId ?? ''}><option value="">—</option><Opts rows={pick.locations} /></select></label>
          <label className="f">{t('lg.pickupText')}<input name="pickupText" defaultValue={j?.pickupText ?? ''} /></label>
          <label className="f">{t('lg.delivery')}<select name="deliveryLocationId" defaultValue={j?.deliveryLocationId ?? ''}><option value="">—</option><Opts rows={pick.locations} /></select></label>
          <label className="f">{t('lg.deliveryText')}<input name="deliveryText" defaultValue={j?.deliveryText ?? ''} /></label>
          <label className="f">{t('lg.pickupAt')}<input name="pickupAt" type="datetime-local" dir="ltr" defaultValue={j?.pickupAt ? j.pickupAt.slice(0, 16) : ''} /></label>
          <label className="f">{t('lg.deliveryDue')}<input name="deliveryDue" type="date" dir="ltr" defaultValue={j?.deliveryDue ?? ''} /></label>
          <label className="f">{t('lg.cargo')}<input name="cargo" defaultValue={j?.cargoDescription ?? ''} /></label>
          <label className="f">{t('lg.weightKg')}<input name="weightKg" inputMode="decimal" dir="ltr" defaultValue={j?.weightKg ?? ''} /></label>
          <label className="f">{t('lg.quantity')}<input name="quantity" inputMode="decimal" dir="ltr" defaultValue={j?.quantity ?? ''} /></label>
          <label className="f">{t('lg.distanceKm')}<input name="distanceKm" inputMode="decimal" dir="ltr" defaultValue={j?.distanceKm ?? ''} /></label>
          <label className="f">{t('lg.vehicle')}<select name="vehicleId" defaultValue={j?.vehicleId ?? ''}><option value="">—</option><Opts rows={pick.vehicles.map((v) => ({ id: v.id, name: v.plateNo }))} /></select></label>
          <label className="f">{t('lg.driver')}<select name="driverId" defaultValue={j?.driverId ?? ''}><option value="">—</option><Opts rows={pick.drivers} /></select></label>
          <label className="f">{t('lg.priceList')}<select name="rateId" defaultValue={j?.rateId ?? ''}><option value="">—</option>
            <Opts rows={rates.data.filter((r) => r.status === 'active')} label={(r: Rate) => `${r.name}${r.customerName ? ` · ${r.customerName}` : ''}`} /></select></label>
          <label className="f">{t('lg.agreedAmount')}<input name="agreedAmount" inputMode="decimal" dir="ltr" defaultValue={j?.agreedAmount ?? ''} placeholder={t('lg.agreedHint')} /></label>
          <label className="f">{t('lg.waitingHours')}<input name="waitingHours" inputMode="decimal" dir="ltr" defaultValue={j?.waitingHours ?? ''} /></label>
          <label className="f">{t('lg.extraStops')}<input name="extraStops" inputMode="numeric" dir="ltr" defaultValue={j?.extraStops ?? 0} /></label>
          <label className="f">{t('lg.transportDoc')}<input name="transportDocNo" dir="ltr" defaultValue={j?.transportDocNo ?? ''} /></label>
          <label className="f check"><input type="checkbox" name="international" id="lg-international" defaultChecked={j?.international ?? false} /> {t('lg.international')}<span className="muted small"> {t('lg.internationalHint')}</span></label>
          <label className="f">{t('lg.notes')}<input name="notes" defaultValue={j?.notes ?? ''} /></label>
        </div>
      </fieldset>
      {price && ('missing' in price
        ? <p className="muted" id="lg-price-missing">{t('lg.priceNeeds')} {t(`lg.need.${price.missing}` as Key)}</p>
        : <table className="stack" id="lg-price"><tbody>
            <tr><td>{t('lg.p.base')}</td><td dir="ltr">{fmt(price.base)}</td></tr><tr><td>{t('lg.p.waiting')}</td><td dir="ltr">{fmt(price.waiting)}</td></tr>
            <tr><td>{t('lg.p.stops')}</td><td dir="ltr">{fmt(price.extraStops)}</td></tr><tr><td>{t('lg.p.surcharge')}</td><td dir="ltr">{fmt(price.surcharge)}</td></tr>
            <tr><td><b>{t('lg.p.total')}</b></td><td dir="ltr"><b>{fmt(price.total)}</b></td></tr></tbody></table>)}
      {j && <JobBills jobId={j.id} books={books} />}
      <div className="actions">
        {editable && <button className="b p" id="lg-job-save" disabled={busy}>{t('save')}</button>}
        {j && (ACTIONS[j.status] ?? []).map((a) => <button type="button" key={a.action} id={`lg-act-${a.action}`} className={a.primary ? 'b p' : 'b'} disabled={busy} onClick={() => move(a.action)}>{t(a.label)}</button>)}
        {j && <button type="button" className="b" id="lg-trip-sheet" disabled={busy} onClick={() => void run(async () => { if (!(await downloadServerPdf(`/api/logistics-jobs/${j.id}/trip-sheet.pdf`, 'trip-sheet.pdf'))) throw new Error('trip sheet'); })}>{t('lg.tripSheet')}</button>}
        <button type="button" className="b" onClick={onClose}>{t('lg.close')}</button>
      </div>
    </form>
  );
}

// ------------------------------------------------------------------ vehicles and drivers
function Fleet({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const base = `/api/companies/${books.company.id}/logistics`;
  const vehicles = useApi<Vehicle[]>(`${base}/vehicles`), drivers = useApi<Driver[]>(`${base}/drivers`), alerts = useApi<Alert[]>(`${base}/alerts`), pick = useApi<Pick>(`${base}/pick`);
  const [v, setV] = useState<Vehicle | 'new' | null>(null), [d, setD] = useState<Driver | 'new' | null>(null);
  const { run, busy, note } = useAction();
  for (const x of [vehicles, drivers, alerts, pick]) if (x.error) return <ErrorNote error={x.error} onRetry={x.reload} />;
  if (!vehicles.data || !drivers.data || !alerts.data || !pick.data) return <Loading />;
  const saveV = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void run(() => api(`${base}/vehicles`, { body: { id: v !== 'new' && v ? v.id : undefined, plateNo: val(e, 'plateNo'), name: val(e, 'name') || null, vehicleType: val(e, 'vehicleType'), capacityKg: val(e, 'capacityKg') || null,
      make: val(e, 'make') || null, model: val(e, 'model') || null, modelYear: val(e, 'modelYear') || null, registrationExpiry: val(e, 'registrationExpiry') || null, insuranceExpiry: val(e, 'insuranceExpiry') || null,
      inspectionExpiry: val(e, 'inspectionExpiry') || null, status: val(e, 'status') } }), t('lg.saved'), () => { setV(null); vehicles.reload(); alerts.reload(); });
  };
  const saveD = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void run(() => api(`${base}/drivers`, { body: { id: d !== 'new' && d ? d.id : undefined, name: val(e, 'name'), phone: val(e, 'phone') || null, idNumber: val(e, 'idNumber') || null, licenceNo: val(e, 'licenceNo') || null,
      licenceExpiry: val(e, 'licenceExpiry') || null, employeeContactId: val(e, 'employeeContactId') || null, status: val(e, 'status') } }), t('lg.saved'), () => { setD(null); drivers.reload(); alerts.reload(); });
  };
  const cv = v && v !== 'new' ? v : null, cd = d && d !== 'new' ? d : null;
  return (
    <>
      {alerts.data.length > 0 && (
        <div className="card" id="lg-alerts"><h2>{t('lg.expiring')}</h2>
          <ul>{alerts.data.map((a) => <li key={`${a.kind}-${a.id}`} className={a.overdue ? 'bad' : ''}>{t(`lg.al.${a.kind}` as Key)} · {a.label} · <span dir="ltr">{a.expiresOn}</span>{a.overdue ? ` · ${t('lg.expired')}` : ''}</li>)}</ul></div>)}
      {note}
      <div className="card" id="lg-vehicles-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}><h2 style={{ margin: 0 }}>{t('lg.vehicles')}</h2><button className="b p" id="lg-new-vehicle" onClick={() => setV('new')}>{t('lg.newVehicle')}</button></div>
        {vehicles.data.length === 0 ? <p className="muted">{t('lg.noVehicles')}</p> : (
          <div className="wrap"><table className="stack" id="lg-vehicles"><thead><tr><th>{t('lg.plate')}</th><th>{t('lg.vehicleName')}</th><th>{t('lg.type')}</th><th>{t('lg.capacity')}</th><th>{t('lg.registration')}</th><th>{t('lg.status')}</th><th /></tr></thead>
            <tbody>{vehicles.data.map((x) => (<tr key={x.id}><td data-label={t('lg.plate')}>{x.plateNo}</td><td data-label={t('lg.vehicleName')}>{dash(x.name)}</td><td data-label={t('lg.type')}>{t(`lg.vt.${x.vehicleType}` as Key)}</td>
              <td data-label={t('lg.capacity')} dir="ltr">{dash(x.capacityKg)}</td><td data-label={t('lg.registration')} dir="ltr">{dash(x.registrationExpiry)}</td><td data-label={t('lg.status')}>{t(`lg.vs.${x.status}` as Key)}</td>
              <td><button className="b small" onClick={() => setV(x)}>{t('lg.edit')}</button></td></tr>))}</tbody></table></div>)}
      </div>
      {v && (
        <form className="card" id="lg-vehicle-form" key={cv?.id ?? 'new'} onSubmit={saveV}><h3>{cv ? cv.plateNo : t('lg.newVehicle')}</h3>
          <div className="grid2">
            <label className="f">{t('lg.plate')}<input name="plateNo" defaultValue={cv?.plateNo ?? ''} required dir="ltr" /></label>
            <label className="f">{t('lg.vehicleName')}<input name="name" defaultValue={cv?.name ?? ''} /></label>
            <label className="f">{t('lg.type')}<select name="vehicleType" defaultValue={cv?.vehicleType ?? 'truck'}>{['truck', 'trailer', 'van', 'pickup', 'car', 'other'].map((k) => <option key={k} value={k}>{t(`lg.vt.${k}` as Key)}</option>)}</select></label>
            <label className="f">{t('lg.capacity')}<input name="capacityKg" inputMode="decimal" dir="ltr" defaultValue={cv?.capacityKg ?? ''} /></label>
            <label className="f">{t('lg.make')}<input name="make" defaultValue={cv?.make ?? ''} /></label>
            <label className="f">{t('lg.model')}<input name="model" defaultValue={cv?.model ?? ''} /></label>
            <label className="f">{t('lg.modelYear')}<input name="modelYear" inputMode="numeric" dir="ltr" defaultValue={cv?.modelYear ?? ''} /></label>
            <label className="f">{t('lg.registration')}<input name="registrationExpiry" type="date" dir="ltr" defaultValue={cv?.registrationExpiry ?? ''} /></label>
            <label className="f">{t('lg.insurance')}<input name="insuranceExpiry" type="date" dir="ltr" defaultValue={cv?.insuranceExpiry ?? ''} /></label>
            <label className="f">{t('lg.inspection')}<input name="inspectionExpiry" type="date" dir="ltr" defaultValue={cv?.inspectionExpiry ?? ''} /></label>
            <label className="f">{t('lg.status')}<select name="status" defaultValue={cv?.status ?? 'active'}>{['active', 'inactive', 'sold'].map((k) => <option key={k} value={k}>{t(`lg.vs.${k}` as Key)}</option>)}</select></label>
          </div>
          <p className="muted small">{t('lg.vehicleCostCentre')}</p>
          <div className="actions"><button className="b p" id="lg-vehicle-save" disabled={busy}>{t('save')}</button><button type="button" className="b" onClick={() => setV(null)}>{t('lg.close')}</button></div>
        </form>)}
      <div className="card" id="lg-drivers-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}><h2 style={{ margin: 0 }}>{t('lg.drivers')}</h2><button className="b p" id="lg-new-driver" onClick={() => setD('new')}>{t('lg.newDriver')}</button></div>
        {drivers.data.length === 0 ? <p className="muted">{t('lg.noDrivers')}</p> : (
          <div className="wrap"><table className="stack" id="lg-drivers"><thead><tr><th>{t('lg.driverName')}</th><th>{t('lg.phone')}</th><th>{t('lg.licenceNo')}</th><th>{t('lg.licenceExpiry')}</th><th>{t('lg.status')}</th><th /></tr></thead>
            <tbody>{drivers.data.map((x) => (<tr key={x.id}><td data-label={t('lg.driverName')}>{x.name}</td><td data-label={t('lg.phone')} dir="ltr">{dash(x.phone)}</td><td data-label={t('lg.licenceNo')} dir="ltr">{dash(x.licenceNo)}</td>
              <td data-label={t('lg.licenceExpiry')} dir="ltr">{dash(x.licenceExpiry)}</td><td data-label={t('lg.status')}>{t(`lg.ds.${x.status}` as Key)}</td><td><button className="b small" onClick={() => setD(x)}>{t('lg.edit')}</button></td></tr>))}</tbody></table></div>)}
      </div>
      {d && (
        <form className="card" id="lg-driver-form" key={cd?.id ?? 'new'} onSubmit={saveD}><h3>{cd ? cd.name : t('lg.newDriver')}</h3>
          <div className="grid2">
            {(pick.data.employees.length > 0 || cd?.employeeContactId) && <label className="f">{t('lg.employee')}<select name="employeeContactId" id="lg-driver-employee" defaultValue={cd?.employeeContactId ?? ''}><option value="">—</option><Opts rows={pick.data.employees} /></select><span className="muted small">{t('lg.employeeHint')}</span></label>}
            <label className="f">{t('lg.driverName')}<input name="name" defaultValue={cd?.name ?? ''} /></label>
            <label className="f">{t('lg.phone')}<input name="phone" dir="ltr" defaultValue={cd?.phone ?? ''} /></label>
            <label className="f">{t('lg.idNumber')}<input name="idNumber" dir="ltr" defaultValue={cd?.idNumber ?? ''} /></label>
            <label className="f">{t('lg.licenceNo')}<input name="licenceNo" dir="ltr" defaultValue={cd?.licenceNo ?? ''} /></label>
            <label className="f">{t('lg.licenceExpiry')}<input name="licenceExpiry" type="date" dir="ltr" defaultValue={cd?.licenceExpiry ?? ''} /></label>
            <label className="f">{t('lg.status')}<select name="status" defaultValue={cd?.status ?? 'active'}>{['active', 'inactive'].map((k) => <option key={k} value={k}>{t(`lg.ds.${k}` as Key)}</option>)}</select></label>
          </div>
          <div className="actions"><button className="b p" id="lg-driver-save" disabled={busy}>{t('save')}</button><button type="button" className="b" onClick={() => setD(null)}>{t('lg.close')}</button></div>
        </form>)}
    </>
  );
}

// ------------------------------------------------------------------ vehicle costs
const VAT_CODES = ['standard', 'zero', 'exempt', 'out_of_scope'] as const;
function Costs({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const base = `/api/companies/${books.company.id}/logistics`;
  const [vehicleId, setVehicleId] = useState(''), [open, setOpen] = useState(false), [kind, setKind] = useState('fuel');
  const costs = useApi<Cost[]>(`${base}/vehicle-costs${vehicleId ? `?vehicleId=${vehicleId}` : ''}`), pick = useApi<Pick>(`${base}/pick`);
  const { run, busy, note } = useAction();
  // Whoever can edit Logistics records a vehicle cost, Operations included (the server checks this too; here it only hides the button).
  const perms = books.access?.permissions;
  const canRecord = !books.access || perms?.Logistics === 'edit';
  for (const x of [costs, pick]) if (x.error) return <ErrorNote error={x.error} onRetry={x.reload} />;
  if (!costs.data || !pick.data) return <Loading />;
  const save = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void run(() => api(`${base}/vehicle-costs`, { body: { vehicleId: val(e, 'vehicleId'), kind: val(e, 'kind'), costDate: val(e, 'costDate'), amount: val(e, 'amount'), vatCode: val(e, 'vatCode'),
      payee: val(e, 'payee') || null, supplierId: val(e, 'supplierId') || null, paidFromAccountId: val(e, 'paidFromAccountId') || null, accountId: val(e, 'accountId') || null, jobId: val(e, 'jobId') || null,
      odometerKm: val(e, 'odometerKm') || null, litres: val(e, 'litres') || null, reference: val(e, 'reference') || null, notes: val(e, 'notes') || null } }),
      t('lg.saved'), () => { setOpen(false); costs.reload(); });
  };
  const today = new Date().toISOString().slice(0, 10);
  return (
    <>
      {note}
      <div className="card" id="lg-costs-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <h2 style={{ margin: 0 }}>{t('lg.costsTitle')}</h2>
          <span style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <select aria-label={t('lg.costVehicle')} id="lg-cost-filter" value={vehicleId} onChange={(e) => setVehicleId(e.target.value)}><option value="">{t('lg.allVehicles')}</option>{pick.data.vehicles.map((v) => <option key={v.id} value={v.id}>{v.plateNo}</option>)}</select>
            {canRecord && <button className="b p" id="lg-new-cost" onClick={() => setOpen(true)}>{t('lg.newCost')}</button>}
          </span>
        </div>
        <p className="muted small">{t('lg.costHelp')}</p>
        {!canRecord && <p className="muted small">{t('lg.costNeedExpenses')}</p>}
        {costs.data.length === 0 ? <p className="muted">{t('lg.noCosts')}</p> : (
          <div className="wrap"><table className="stack" id="lg-costs"><thead><tr><th>{t('lg.costDate')}</th><th>{t('lg.costVehicle')}</th><th>{t('lg.costKind')}</th><th>{t('lg.costPayee')}</th><th>{t('lg.costJob')}</th>
            {costs.data[0]?.totalAmount !== undefined && <th className="num">{t('lg.costTotal')}</th>}<th>{t('lg.costStatus')}</th></tr></thead>
            <tbody>{costs.data.map((x) => (<tr key={x.id}><td data-label={t('lg.costDate')} dir="ltr">{x.costDate}</td><td data-label={t('lg.costVehicle')}>{x.plateNo}</td><td data-label={t('lg.costKind')}>{t(`lg.ck.${x.kind}` as Key)}</td>
              <td data-label={t('lg.costPayee')}>{dash(x.payeeName)}</td><td data-label={t('lg.costJob')} dir="ltr">{dash(x.jobNumber)}</td>
              {x.totalAmount !== undefined && <td className="num" data-label={t('lg.costTotal')}>{fmt(x.totalAmount)}</td>}
              <td data-label={t('lg.costStatus')}>{t(x.status === 'void' ? 'lg.cs.void' : 'lg.cs.issued')}</td></tr>))}</tbody></table></div>)}
      </div>
      {open && canRecord && (
        <form className="card" id="lg-cost-form" onSubmit={save}><h3>{t('lg.newCost')}</h3>
          <div className="grid2">
            <label className="f">{t('lg.costVehicle')}<select name="vehicleId" defaultValue={vehicleId} required><option value="" />{pick.data.vehicles.map((v) => <option key={v.id} value={v.id}>{v.plateNo}{v.name ? ` · ${v.name}` : ''}</option>)}</select></label>
            <label className="f">{t('lg.costKind')}<select name="kind" value={kind} onChange={(e) => setKind(e.target.value)}>{pick.data.costKinds.map((k) => <option key={k} value={k}>{t(`lg.ck.${k}` as Key)}</option>)}</select></label>
            <label className="f">{t('lg.costDate')}<input name="costDate" type="date" dir="ltr" defaultValue={today} required /></label>
            <label className="f">{t('lg.costAmount')}<input name="amount" inputMode="decimal" dir="ltr" required /></label>
            <label className="f">{t('lg.costVat')}<select name="vatCode" defaultValue={kind === 'allowance' ? 'out_of_scope' : 'standard'} key={kind}>{VAT_CODES.map((c) => <option key={c} value={c}>{t(`vat.${c}` as Key, { rate: 15 })}</option>)}</select></label>
            <label className="f">{t('lg.costPaidFrom')}<select name="paidFromAccountId" required><option value="" />{pick.data.bankAccounts.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</select></label>
            <label className="f">{t('lg.costPayee')}<input name="payee" /></label>
            <label className="f">{t('lg.costSupplier')}<select name="supplierId" defaultValue=""><option value="">—</option><Opts rows={pick.data.suppliers} /></select></label>
            {kind === 'other' && <label className="f">{t('lg.costAccount')}<select name="accountId" required><option value="" />{pick.data.expenseAccounts.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</select></label>}
            <label className="f">{t('lg.costJob')}<select name="jobId" defaultValue=""><option value="">—</option>{pick.data.jobs.map((j) => <option key={j.id} value={j.id}>{j.number}</option>)}</select></label>
            {kind === 'fuel' && <label className="f">{t('lg.costLitres')}<input name="litres" inputMode="decimal" dir="ltr" /></label>}
            <label className="f">{t('lg.costOdometer')}<input name="odometerKm" inputMode="decimal" dir="ltr" /></label>
            <label className="f">{t('lg.costRef')}<input name="reference" dir="ltr" /></label>
            <label className="f">{t('lg.costNotes')}<input name="notes" /></label>
          </div>
          <div className="actions"><button className="b p" id="lg-cost-save" disabled={busy}>{t('lg.costRecord')}</button><button type="button" className="b" onClick={() => setOpen(false)}>{t('lg.close')}</button></div>
        </form>)}
    </>
  );
}

// ------------------------------------------------------------------ places
function Places({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const base = `/api/companies/${books.company.id}/logistics`;
  const list = useApi<Place[]>(`${base}/locations`);
  const [open, setOpen] = useState<Place | 'new' | null>(null);
  const { run, busy, note } = useAction();
  if (list.error) return <ErrorNote error={list.error} onRetry={list.reload} />;
  if (!list.data) return <Loading />;
  const cur = open && open !== 'new' ? open : null;
  const save = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void run(() => api(`${base}/locations`, { body: { id: cur?.id, name: val(e, 'name'), nameAr: val(e, 'nameAr') || null, kind: val(e, 'kind'), city: val(e, 'city') || null, address: val(e, 'address') || null, status: val(e, 'status') } }),
      t('lg.saved'), () => { setOpen(null); list.reload(); });
  };
  return (
    <>
      {note}
      <div className="card" id="lg-places-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}><h2 style={{ margin: 0 }}>{t('lg.places')}</h2><button className="b p" id="lg-new-place" onClick={() => setOpen('new')}>{t('lg.newPlace')}</button></div>
        {list.data.length === 0 ? <p className="muted">{t('lg.noPlaces')}</p> : (
          <div className="wrap"><table className="stack" id="lg-places"><thead><tr><th>{t('lg.placeName')}</th><th>{t('lg.kind')}</th><th>{t('lg.city')}</th><th>{t('lg.status')}</th><th /></tr></thead>
            <tbody>{list.data.map((x) => (<tr key={x.id}><td data-label={t('lg.placeName')}>{x.name}</td><td data-label={t('lg.kind')}>{t(`lg.pk.${x.kind}` as Key)}</td><td data-label={t('lg.city')}>{dash(x.city)}</td>
              <td data-label={t('lg.status')}>{t(`lg.ps.${x.status}` as Key)}</td><td><button className="b small" onClick={() => setOpen(x)}>{t('lg.edit')}</button></td></tr>))}</tbody></table></div>)}
      </div>
      {open && (
        <form className="card" id="lg-place-form" key={cur?.id ?? 'new'} onSubmit={save}><h3>{cur ? cur.name : t('lg.newPlace')}</h3>
          <div className="grid2">
            <label className="f">{t('lg.placeName')}<input name="name" defaultValue={cur?.name ?? ''} required /></label>
            <label className="f">{t('lg.placeNameAr')}<input name="nameAr" dir="rtl" defaultValue={cur?.nameAr ?? ''} /></label>
            <label className="f">{t('lg.kind')}<select name="kind" defaultValue={cur?.kind ?? 'other'}>{['depot', 'customer_site', 'port', 'other'].map((k) => <option key={k} value={k}>{t(`lg.pk.${k}` as Key)}</option>)}</select></label>
            <label className="f">{t('lg.city')}<input name="city" defaultValue={cur?.city ?? ''} /></label>
            <label className="f">{t('lg.address')}<input name="address" defaultValue={cur?.address ?? ''} /></label>
            <label className="f">{t('lg.status')}<select name="status" defaultValue={cur?.status ?? 'active'}>{['active', 'archived'].map((k) => <option key={k} value={k}>{t(`lg.ps.${k}` as Key)}</option>)}</select></label>
          </div>
          <div className="actions"><button className="b p" id="lg-place-save" disabled={busy}>{t('save')}</button><button type="button" className="b" onClick={() => setOpen(null)}>{t('lg.close')}</button></div>
        </form>)}
    </>
  );
}

// ------------------------------------------------------------------ price lists
function Rates({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const base = `/api/companies/${books.company.id}/logistics`;
  const list = useApi<Rate[]>(`${base}/rates`), pick = useApi<Pick>(`${base}/pick`);
  const [open, setOpen] = useState<Rate | 'new' | null>(null);
  const { run, busy, note } = useAction();
  if (list.error) return <ErrorNote error={list.error} onRetry={list.reload} />;
  if (!list.data || !pick.data) return <Loading />;
  const cur = open && open !== 'new' ? open : null;
  const save = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void run(() => api(`${base}/rates`, { body: { id: cur?.id, customerId: val(e, 'customerId') || null, name: val(e, 'name'), basis: val(e, 'basis'), unitPrice: val(e, 'unitPrice'), originId: val(e, 'originId') || null,
      destinationId: val(e, 'destinationId') || null, waitingHourRate: val(e, 'waitingHourRate') || 0, extraStopRate: val(e, 'extraStopRate') || 0, fuelSurchargeRatePct: val(e, 'fuelSurchargeRatePct') || 0,
      validFrom: val(e, 'validFrom') || null, validTo: val(e, 'validTo') || null, status: val(e, 'status') } }), t('lg.saved'), () => { setOpen(null); list.reload(); });
  };
  return (
    <>
      {note}
      <div className="card" id="lg-rates-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}><h2 style={{ margin: 0 }}>{t('lg.priceLists')}</h2><button className="b p" id="lg-new-rate" onClick={() => setOpen('new')}>{t('lg.newRate')}</button></div>
        <p className="small mut">{t('lg.ratesHint')}</p>
        {list.data.length === 0 ? <p className="muted">{t('lg.noRates')}</p> : (
          <div className="wrap"><table className="stack" id="lg-rates"><thead><tr><th>{t('lg.rateName')}</th><th>{t('lg.customer')}</th><th>{t('lg.basis')}</th><th>{t('lg.unitPrice')}</th><th>{t('lg.status')}</th><th /></tr></thead>
            <tbody>{list.data.map((x) => (<tr key={x.id}><td data-label={t('lg.rateName')}>{x.name}</td><td data-label={t('lg.customer')}>{x.customerName ?? t('lg.everyone')}</td><td data-label={t('lg.basis')}>{t(`lg.b.${x.basis}` as Key)}</td>
              <td data-label={t('lg.unitPrice')} dir="ltr">{x.unitPrice === null ? '—' : fmt(x.unitPrice)}</td><td data-label={t('lg.status')}>{t(`lg.ps.${x.status}` as Key)}</td><td><button className="b small" onClick={() => setOpen(x)}>{t('lg.edit')}</button></td></tr>))}</tbody></table></div>)}
      </div>
      {open && (
        <form className="card" id="lg-rate-form" key={cur?.id ?? 'new'} onSubmit={save}><h3>{cur ? cur.name : t('lg.newRate')}</h3>
          <div className="grid2">
            <label className="f">{t('lg.rateName')}<input name="name" defaultValue={cur?.name ?? ''} required /></label>
            <label className="f">{t('lg.customer')}<select name="customerId" defaultValue={cur?.customerId ?? ''}><option value="">{t('lg.everyone')}</option><Opts rows={pick.data.customers} /></select></label>
            <label className="f">{t('lg.basis')}<select name="basis" defaultValue={cur?.basis ?? 'trip'}>{pick.data.bases.map((k) => <option key={k} value={k}>{t(`lg.b.${k}` as Key)}</option>)}</select></label>
            <label className="f">{t('lg.unitPrice')}<input name="unitPrice" inputMode="decimal" dir="ltr" defaultValue={cur?.unitPrice ?? ''} required /></label>
            <label className="f">{t('lg.from')}<select name="originId" defaultValue={cur?.originId ?? ''}><option value="">—</option><Opts rows={pick.data.locations} /></select></label>
            <label className="f">{t('lg.to')}<select name="destinationId" defaultValue={cur?.destinationId ?? ''}><option value="">—</option><Opts rows={pick.data.locations} /></select></label>
            <label className="f">{t('lg.waitingRate')}<input name="waitingHourRate" inputMode="decimal" dir="ltr" defaultValue={cur?.waitingHourRate ?? ''} /></label>
            <label className="f">{t('lg.extraStopRate')}<input name="extraStopRate" inputMode="decimal" dir="ltr" defaultValue={cur?.extraStopRate ?? ''} /></label>
            <label className="f">{t('lg.fuelPct')}<input name="fuelSurchargeRatePct" inputMode="decimal" dir="ltr" defaultValue={cur?.fuelSurchargeRatePct ?? ''} /></label>
            <label className="f">{t('lg.validFrom')}<input name="validFrom" type="date" dir="ltr" defaultValue={cur?.validFrom ?? ''} /></label>
            <label className="f">{t('lg.validTo')}<input name="validTo" type="date" dir="ltr" defaultValue={cur?.validTo ?? ''} /></label>
            <label className="f">{t('lg.status')}<select name="status" defaultValue={cur?.status ?? 'active'}>{['active', 'archived'].map((k) => <option key={k} value={k}>{t(`lg.ps.${k}` as Key)}</option>)}</select></label>
          </div>
          <div className="actions"><button className="b p" id="lg-rate-save" disabled={busy}>{t('save')}</button><button type="button" className="b" onClick={() => setOpen(null)}>{t('lg.close')}</button></div>
        </form>)}
    </>
  );
}

// ------------------------------------------------------------------ L4: Ready to invoice
interface Ready { id: string; number: string; international: boolean; customerId: string; customerName: string; route: string; completedAt: string | null; customerReference: string | null; source: string | null; missing: string | null; netAmount: string | null }
function ReadyToInvoice({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const base = `/api/companies/${books.company.id}/logistics`;
  const list = useApi<Ready[]>(`${base}/ready-to-invoice`);
  const [chosen, setChosen] = useState<string[]>([]);
  const [made, setMade] = useState<{ documentId: string; jobs: number } | null>(null);
  const { run, busy, note } = useAction();
  const perms = books.access?.permissions, docTypes = books.access?.limits?.docTypes;
  const canBill = !books.access || (perms?.Logistics === 'edit' && perms?.Sales === 'edit' && (!docTypes || docTypes.includes('invoice')));
  if (list.error) return <ErrorNote error={list.error} onRetry={list.reload} />;
  if (!list.data) return <Loading />;
  const first = chosen.length ? list.data.find((r) => r.id === chosen[0]) : undefined;
  const customer = first?.customerId ?? null;
  const toggle = (r: Ready) => setChosen((c) => (c.includes(r.id) ? c.filter((x) => x !== r.id) : [...c, r.id]));
  const create = () => void run(async () => { setMade(await api<{ documentId: string; jobs: number }>(`${base}/invoice-jobs`, { body: { jobIds: chosen } })); setChosen([]); }, undefined, list.reload);
  return (
    <div className="card" id="lg-invoice-card">
      <h2 style={{ marginTop: 0 }}>{t('lg.readyToInvoice')}</h2>
      <p className="small mut">{t('lg.readyHint')}</p>
      {note}
      {made && <div className="notice" id="lg-invoice-made">{t('lg.invoiceMade', { n: made.jobs })} <a href={`/c/${books.company.id}/Sales/invoices/${made.documentId}`} id="lg-open-invoice">{t('lg.openInvoice')}</a></div>}
      {list.data.length === 0 ? <p className="muted" id="lg-nothing-ready">{t('lg.nothingReady')}</p> : (
        <div className="wrap"><table className="stack" id="lg-ready"><thead><tr>{canBill && <th />}<th>{t('lg.number')}</th><th>{t('lg.customer')}</th><th>{t('lg.route')}</th><th>{t('lg.completedOn')}</th><th>{t('lg.netAmount')}</th></tr></thead>
          <tbody>{list.data.map((r) => {
            const blocked = !!r.missing || (customer !== null && customer !== r.customerId) || (first !== undefined && first.international !== r.international);
            return (<tr key={r.id}>{canBill && <td><input type="checkbox" aria-label={r.number} id={`lg-pick-${r.number}`} checked={chosen.includes(r.id)} disabled={blocked} onChange={() => toggle(r)} /></td>}
              <td data-label={t('lg.number')}>{r.number}{r.international && <span className="chip" id={`lg-intl-${r.number}`}> {t('lg.internationalChip')}</span>}</td><td data-label={t('lg.customer')}>{r.customerName}</td><td data-label={t('lg.route')}>{r.route}</td>
              <td data-label={t('lg.completedOn')} dir="ltr">{r.completedAt ? r.completedAt.slice(0, 10) : '—'}</td>
              <td data-label={t('lg.netAmount')} dir="ltr">{r.missing ? <span className="chip">{r.missing === 'price' ? t('lg.noPriceYet') : t('lg.priceNeeds')} {r.missing === 'price' ? '' : t(`lg.need.${r.missing}` as Key)}</span> : r.netAmount === null ? '—' : fmt(r.netAmount)}</td></tr>);
          })}</tbody></table></div>)}
      {canBill && <div className="actions"><button className="b p" id="lg-create-invoice" disabled={busy || chosen.length === 0} onClick={create}>{t('lg.createDraft', { n: chosen.length })}</button></div>}
      {!canBill && list.data.length > 0 && <p className="muted small">{t('lg.accountantBills')}</p>}
    </div>
  );
}

// ------------------------------------------------------------------ L3: supplier bills on a job
interface JobBill { id: string; documentId: string; number: string; issueDate: string; supplierName: string | null; netAmount?: string }
interface Linkable { id: string; number: string; issueDate: string; supplierName: string | null; netAmount?: string }
function JobBills({ jobId, books }: { jobId: string; books: CompanyBooks }) {
  const { t } = useI18n();
  const perms = books.access?.permissions;
  const allowed = !books.access || perms?.Purchases === 'edit' || perms?.Purchases === 'view';
  const canLink = !books.access || perms?.Purchases === 'edit';
  const bills = useApi<JobBill[]>(allowed ? `/api/logistics-jobs/${jobId}/bills` : null);
  const options = useApi<Linkable[]>(canLink ? `/api/companies/${books.company.id}/logistics/linkable-bills` : null);
  const [pick, setPick] = useState('');
  const { run, busy, note } = useAction();
  if (!allowed) return null;
  if (bills.error) return <ErrorNote error={bills.error} onRetry={bills.reload} />;
  if (!bills.data) return <Loading />;
  const reload = () => { bills.reload(); options.reload(); };
  return (
    <div id="lg-job-bills" style={{ marginTop: 12 }}>
      <h4 style={{ margin: '8px 0' }}>{t('lg.supplierBills')}</h4>
      <p className="small mut">{t('lg.supplierBillsHint')}</p>
      {note}
      {bills.data.length === 0 ? <p className="muted small" id="lg-no-bills">{t('lg.noBills')}</p> : (
        <div className="wrap"><table className="stack" id="lg-bills"><tbody>{bills.data.map((b) => (
          <tr key={b.id}><td data-label={t('lg.number')}>{b.number}</td><td data-label={t('lg.supplier')}>{b.supplierName ?? '—'}</td><td data-label={t('lg.netAmount')} dir="ltr">{b.netAmount ? fmt(b.netAmount) : '—'}</td>
            <td>{canLink && <button type="button" className="b small" disabled={busy} onClick={() => void run(() => api(`/api/logistics-jobs/${jobId}/bills/unlink`, { body: { linkId: b.id } }), undefined, reload)}>{t('lg.unlink')}</button>}</td></tr>))}</tbody></table></div>)}
      {canLink && (
        <div className="actions">
          <select id="lg-bill-pick" aria-label={t('lg.supplierBills')} value={pick} onChange={(e) => setPick(e.target.value)}><option value="">{t('lg.chooseBill')}</option>
            {(options.data ?? []).map((o) => <option key={o.id} value={o.id}>{o.number} · {o.supplierName ?? '—'}{o.netAmount ? ` · ${fmt(o.netAmount)}` : ''}</option>)}</select>
          <button type="button" className="b" id="lg-bill-link" disabled={busy || !pick} onClick={() => void run(() => api(`/api/logistics-jobs/${jobId}/bills`, { body: { documentId: pick } }), undefined, () => { setPick(''); reload(); })}>{t('lg.linkBill')}</button>
        </div>)}
    </div>
  );
}

// ------------------------------------------------------------------ L3: trip profit
interface ProfitRow { id: string; number: string; customerName: string; plateNo: string | null; invoiceNumber: string; invoiceDate: string; revenue: string | null; vehicleCost: string | null; supplierCost: string | null; profit: string | null }
interface ProfitVehicle { vehicleId: string | null; plateNo: string | null; jobs: number; revenue: string | null; vehicleCost: string | null; supplierCost: string | null; profit: string | null }
interface UnbilledRow { id: string; number: string; customerName: string; plateNo: string | null; status: string; deliveredOn: string | null; vehicleCost: string; supplierCost: string; cost: string }
interface Profit { rows: ProfitRow[]; byVehicle: ProfitVehicle[]; totals: { jobs: number; revenue: string | null; vehicleCost: string | null; supplierCost: string | null; profit: string | null };
  unbilled?: { rows: UnbilledRow[]; totals: { jobs: number; vehicleCost: string; supplierCost: string; cost: string } } }
function TripProfit({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const [from, setFrom] = useState(''), [to, setTo] = useState('');
  const r = useApi<Profit>(`/api/companies/${books.company.id}/logistics/trip-profit?from=${from}&to=${to}`);
  if (r.error) return <ErrorNote error={r.error} onRetry={r.reload} />;
  if (!r.data) return <Loading />;
  const n = (v: string | null) => (v === null ? '—' : fmt(v));
  return (
    <div className="card" id="lg-profit-card">
      <h2 style={{ marginTop: 0 }}>{t('lg.tripProfit')}</h2>
      <p className="small mut">{t('lg.profitHint')}</p>
      <div className="grid2">
        <label className="f">{t('lg.from')}<input id="lg-profit-from" type="date" dir="ltr" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
        <label className="f">{t('lg.to')}<input id="lg-profit-to" type="date" dir="ltr" value={to} onChange={(e) => setTo(e.target.value)} /></label>
      </div>
      {r.data.rows.length === 0 ? <p className="muted" id="lg-no-profit">{t('lg.noProfit')}</p> : (<>
        <div className="wrap"><table className="stack" id="lg-profit"><thead><tr><th>{t('lg.number')}</th><th>{t('lg.customer')}</th><th>{t('lg.vehicle')}</th><th>{t('lg.invoiceNo')}</th><th>{t('lg.billed')}</th><th>{t('lg.vehicleCosts')}</th><th>{t('lg.supplierCosts')}</th><th>{t('lg.profit')}</th></tr></thead>
          <tbody>{r.data.rows.map((x) => (<tr key={x.id}><td data-label={t('lg.number')}>{x.number}</td><td data-label={t('lg.customer')}>{x.customerName}</td><td data-label={t('lg.vehicle')}>{dash(x.plateNo)}</td><td data-label={t('lg.invoiceNo')}>{x.invoiceNumber}</td>
            <td data-label={t('lg.billed')} dir="ltr">{n(x.revenue)}</td><td data-label={t('lg.vehicleCosts')} dir="ltr">{n(x.vehicleCost)}</td><td data-label={t('lg.supplierCosts')} dir="ltr">{n(x.supplierCost)}</td><td data-label={t('lg.profit')} dir="ltr"><b>{n(x.profit)}</b></td></tr>))}
            <tr><td colSpan={4}><b>{t('lg.total')}</b></td><td dir="ltr"><b>{n(r.data.totals.revenue)}</b></td><td dir="ltr"><b>{n(r.data.totals.vehicleCost)}</b></td><td dir="ltr"><b>{n(r.data.totals.supplierCost)}</b></td><td dir="ltr"><b id="lg-profit-total">{n(r.data.totals.profit)}</b></td></tr></tbody></table></div>
        <h3>{t('lg.byVehicle')}</h3>
        <div className="wrap"><table className="stack" id="lg-profit-vehicles"><thead><tr><th>{t('lg.vehicle')}</th><th>{t('lg.jobsCount')}</th><th>{t('lg.billed')}</th><th>{t('lg.vehicleCosts')}</th><th>{t('lg.supplierCosts')}</th><th>{t('lg.profit')}</th></tr></thead>
          <tbody>{r.data.byVehicle.map((v) => (<tr key={v.vehicleId ?? 'none'}><td data-label={t('lg.vehicle')}>{dash(v.plateNo)}</td><td data-label={t('lg.jobsCount')}>{v.jobs}</td><td data-label={t('lg.billed')} dir="ltr">{n(v.revenue)}</td>
            <td data-label={t('lg.vehicleCosts')} dir="ltr">{n(v.vehicleCost)}</td><td data-label={t('lg.supplierCosts')} dir="ltr">{n(v.supplierCost)}</td><td data-label={t('lg.profit')} dir="ltr"><b>{n(v.profit)}</b></td></tr>))}</tbody></table></div>
      </>)}
      {r.data.unbilled && r.data.unbilled.rows.length > 0 && (
        <div id="lg-unbilled" style={{ marginTop: 18 }}>
          <h3>{t('lg.unbilledTitle')}</h3>
          <p className="small mut">{t('lg.unbilledHint')}{to ? ` ${t('lg.unbilledAsOf', { date: to })}` : ''}</p>
          <div className="wrap"><table className="stack" id="lg-unbilled-table"><thead><tr><th>{t('lg.number')}</th><th>{t('lg.customer')}</th><th>{t('lg.vehicle')}</th><th>{t('lg.status')}</th><th>{t('lg.vehicleCosts')}</th><th>{t('lg.supplierCosts')}</th><th>{t('lg.unbilledCost')}</th></tr></thead>
            <tbody>{r.data.unbilled.rows.map((x) => (<tr key={x.id}><td data-label={t('lg.number')}>{x.number}</td><td data-label={t('lg.customer')}>{x.customerName}</td><td data-label={t('lg.vehicle')}>{dash(x.plateNo)}</td>
              <td data-label={t('lg.status')}>{x.status === 'delivered' ? t('lg.notInvoicedDelivered') : t('lg.notInvoicedOnRoad')}</td>
              <td data-label={t('lg.vehicleCosts')} dir="ltr">{fmt(x.vehicleCost)}</td><td data-label={t('lg.supplierCosts')} dir="ltr">{fmt(x.supplierCost)}</td><td data-label={t('lg.unbilledCost')} dir="ltr"><b>{fmt(x.cost)}</b></td></tr>))}
            <tr><td colSpan={4}><b>{t('lg.total')}</b></td><td data-label={t('lg.vehicleCosts')} dir="ltr"><b>{fmt(r.data.unbilled.totals.vehicleCost)}</b></td><td data-label={t('lg.supplierCosts')} dir="ltr"><b>{fmt(r.data.unbilled.totals.supplierCost)}</b></td><td data-label={t('lg.unbilledCost')} dir="ltr"><b>{fmt(r.data.unbilled.totals.cost)}</b></td></tr></tbody></table></div>
        </div>
      )}
    </div>
  );
}

export type { ReactNode };

// ------------------------------------------------------------------ L5: storage billing by the square metre
interface Contract { id: string; customerId: string; customerName: string; name: string; nameAr: string | null; sqm: string; ratePerSqm: string; vatCode: string; startDate: string; endDate: string | null; status: string; notes: string | null; monthsBilled: number; billedTo: string | null }
interface DueMonth { contractId: string; customerId: string; customerName: string; name: string; sqm: string; ratePerSqm: string; periodStart: string; periodEnd: string; days: number; monthDays: number; amount: string }
function Storage({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const base = `/api/companies/${books.company.id}/logistics`;
  const contracts = useApi<Contract[]>(`${base}/storage/contracts`), due = useApi<DueMonth[]>(`${base}/storage/due`), pick = useApi<Pick>(`${base}/pick`);
  const [open, setOpen] = useState<Contract | 'new' | null>(null), [chosen, setChosen] = useState<string[]>([]);
  const [made, setMade] = useState<{ documentId: string; months: number } | null>(null);
  const { run, busy, note } = useAction();
  const perms = books.access?.permissions, docTypes = books.access?.limits?.docTypes;
  const canBill = !books.access || (perms?.Logistics === 'edit' && perms?.Sales === 'edit' && (!docTypes || docTypes.includes('invoice')));
  for (const x of [contracts, due, pick]) if (x.error) return <ErrorNote error={x.error} onRetry={x.reload} />;
  if (!contracts.data || !due.data || !pick.data) return <Loading />;
  const key = (d: DueMonth) => `${d.contractId}|${d.periodStart}`;
  const firstCustomer = chosen.length ? due.data.find((d) => key(d) === chosen[0])?.customerId : null;
  const toggle = (d: DueMonth) => setChosen((c) => (c.includes(key(d)) ? c.filter((x) => x !== key(d)) : [...c, key(d)]));
  const cc = open && open !== 'new' ? open : null;
  const save = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void run(() => api(`${base}/storage/contracts`, { body: { id: cc?.id, customerId: val(e, 'customerId'), name: val(e, 'name'), nameAr: val(e, 'nameAr') || null, sqm: val(e, 'sqm'), ratePerSqm: val(e, 'ratePerSqm'),
      vatCode: val(e, 'vatCode'), startDate: val(e, 'startDate'), endDate: val(e, 'endDate') || null, notes: val(e, 'notes') || null } }), t('lg.saved'), () => { setOpen(null); contracts.reload(); due.reload(); });
  };
  const create = () => void run(async () => {
    const items = chosen.map((k) => { const [contractId, periodStart] = k.split('|'); return { contractId, periodStart }; });
    setMade(await api<{ documentId: string; months: number }>(`${base}/storage/invoice`, { body: { items } })); setChosen([]);
  }, undefined, () => { contracts.reload(); due.reload(); });
  return (
    <>
      <div className="card" id="lg-storage-due-card">
        <h2 style={{ marginTop: 0 }}>{t('lg.storageDue')}</h2>
        <p className="small mut">{t('lg.storageDueHint')}</p>
        {note}
        {made && <div className="notice" id="lg-storage-made">{t('lg.storageMade', { n: made.months })} <a href={`/c/${books.company.id}/Sales/invoices/${made.documentId}`} id="lg-storage-open">{t('lg.openInvoice')}</a></div>}
        {due.data.length === 0 ? <p className="muted" id="lg-storage-none">{t('lg.storageNone')}</p> : (
          <div className="wrap"><table className="stack" id="lg-storage-due"><thead><tr>{canBill && <th />}<th>{t('lg.customer')}</th><th>{t('lg.storedWhat')}</th><th>{t('lg.sqm')}</th><th>{t('lg.storagePeriod')}</th><th>{t('lg.storageAmount')}</th></tr></thead>
            <tbody>{due.data.map((d) => {
              const blocked = firstCustomer !== null && firstCustomer !== undefined && firstCustomer !== d.customerId;
              return (<tr key={key(d)}>{canBill && <td><input type="checkbox" id={`lg-storage-pick-${d.periodStart}`} aria-label={`${d.name} ${d.periodStart}`} checked={chosen.includes(key(d))} disabled={blocked} onChange={() => toggle(d)} /></td>}
                <td data-label={t('lg.customer')}>{d.customerName}</td><td data-label={t('lg.storedWhat')}>{d.name}</td><td data-label={t('lg.sqm')} dir="ltr">{Number(d.sqm)}</td>
                <td data-label={t('lg.storagePeriod')} dir="ltr">{d.periodStart} → {d.periodEnd}{d.days !== d.monthDays && <span className="chip"> {d.days}/{d.monthDays}</span>}</td>
                <td data-label={t('lg.storageAmount')} dir="ltr">{fmt(d.amount)}</td></tr>);
            })}</tbody></table></div>)}
        {canBill && <div className="actions"><button className="b p" id="lg-storage-create" disabled={busy || chosen.length === 0} onClick={create}>{t('lg.storageCreate', { n: chosen.length })}</button></div>}
        {!canBill && due.data.length > 0 && <p className="muted small">{t('lg.accountantBills')}</p>}
      </div>
      <div className="card" id="lg-storage-contracts-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}><h2 style={{ margin: 0 }}>{t('lg.storageContracts')}</h2><button className="b p" id="lg-new-contract" onClick={() => setOpen('new')}>{t('lg.newContract')}</button></div>
        {contracts.data.length === 0 ? <p className="muted">{t('lg.noContracts')}</p> : (
          <div className="wrap"><table className="stack" id="lg-contracts"><thead><tr><th>{t('lg.customer')}</th><th>{t('lg.storedWhat')}</th><th>{t('lg.sqm')}</th><th>{t('lg.ratePerSqm')}</th><th>{t('lg.startDate')}</th><th>{t('lg.endDate')}</th><th>{t('lg.monthsBilled')}</th><th /></tr></thead>
            <tbody>{contracts.data.map((c) => (<tr key={c.id}><td data-label={t('lg.customer')}>{c.customerName}</td><td data-label={t('lg.storedWhat')}>{c.name}</td><td data-label={t('lg.sqm')} dir="ltr">{Number(c.sqm)}</td>
              <td data-label={t('lg.ratePerSqm')} dir="ltr">{fmt(c.ratePerSqm)}</td><td data-label={t('lg.startDate')} dir="ltr">{c.startDate}</td><td data-label={t('lg.endDate')} dir="ltr">{dash(c.endDate)}</td>
              <td data-label={t('lg.monthsBilled')} dir="ltr">{c.monthsBilled}</td><td><button className="b small" onClick={() => setOpen(c)}>{t('lg.edit')}</button></td></tr>))}</tbody></table></div>)}
      </div>
      {open && (
        <form className="card" id="lg-contract-form" key={cc?.id ?? 'new'} onSubmit={save}><h3>{cc ? cc.name : t('lg.newContract')}</h3>
          {cc && cc.monthsBilled > 0 && <div className="notice" id="lg-contract-locked">{t('lg.contractBilledNote')}</div>}
          <div className="grid2">
            <label className="f">{t('lg.customer')}<select name="customerId" defaultValue={cc?.customerId ?? ''} required><option value="">—</option><Opts rows={pick.data.customers} /></select></label>
            <label className="f">{t('lg.storedWhat')}<input name="name" defaultValue={cc?.name ?? ''} required /></label>
            <label className="f">{t('lg.storedWhatAr')}<input name="nameAr" dir="rtl" defaultValue={cc?.nameAr ?? ''} /></label>
            <label className="f">{t('lg.sqm')}<input name="sqm" inputMode="decimal" dir="ltr" defaultValue={cc ? Number(cc.sqm) : ''} required /></label>
            <label className="f">{t('lg.ratePerSqm')}<input name="ratePerSqm" inputMode="decimal" dir="ltr" defaultValue={cc?.ratePerSqm ?? ''} required /></label>
            <label className="f">{t('lg.costVat')}<select name="vatCode" defaultValue={cc?.vatCode ?? 'standard'}>{VAT_CODES.map((k) => <option key={k} value={k}>{t(`vat.${k}` as Key, { rate: 15 })}</option>)}</select></label>
            <label className="f">{t('lg.startDate')}<input name="startDate" type="date" dir="ltr" defaultValue={cc?.startDate ?? ''} required /></label>
            <label className="f">{t('lg.endDate')}<input name="endDate" type="date" dir="ltr" defaultValue={cc?.endDate ?? ''} /></label>
            <label className="f">{t('lg.notes')}<input name="notes" defaultValue={cc?.notes ?? ''} /></label>
          </div>
          <div className="actions"><button className="b p" id="lg-contract-save" disabled={busy}>{t('save')}</button><button type="button" className="b" onClick={() => setOpen(null)}>{t('lg.close')}</button></div>
        </form>)}
    </>
  );
}
