// The vehicle and driver on a goods note (received or delivered): the three details a gate needs. With Security at the gate, the storekeeper picks the truck
// that is inside and the details come from the gate pass; in a company with no Security user, the person issuing the note types them. All three or none.
import { useApi, type CompanyBooks } from '../api.ts';
import { useI18n } from '../i18n.tsx';

const DEMO = import.meta.env.VITE_DEMO === '1';

export interface TruckValue { gateVisitId: string; vehicleNumber: string; driverName: string; driverIdNumber: string }
export const noTruck: TruckValue = { gateVisitId: '', vehicleNumber: '', driverName: '', driverIdNumber: '' };

const typedParts = (v: TruckValue) => [v.vehicleNumber, v.driverName, v.driverIdNumber].map((x) => x.trim());
/** One or two of the three typed details filled in: the note cannot be saved like that. */
export const truckPartial = (v: TruckValue) => !v.gateVisitId && typedParts(v).some(Boolean) && !typedParts(v).every(Boolean);
/** What goes to the server: a truck from the gate (its details are used), or the three typed details. */
export const truckBody = (v: TruckValue) => (v.gateVisitId
  ? { gateVisitId: v.gateVisitId }
  : { gateVisitId: null, vehicleNumber: v.vehicleNumber.trim(), driverName: v.driverName.trim(), driverIdNumber: v.driverIdNumber.trim() });

interface Inside { id: string; number: string; truckNumber: string; driverName: string; driverIdNumber: string }

/** `current` is the truck an existing note already carries, which may have left the list of trucks inside. */
export function TruckBlock({ books, value, onChange, idPrefix, current, disabled }: {
  books: CompanyBooks; value: TruckValue; onChange: (v: TruckValue) => void; idPrefix: string; disabled?: boolean;
  current?: { id: string; truckNumber: string | null; driverName: string | null; number: string | null };
}) {
  const { t } = useI18n();
  const trucks = useApi<Inside[]>(DEMO ? null : `/api/companies/${books.company.id}/gate-visits/inside`);
  if (DEMO) return null;
  const list = trucks.data ?? [];
  const picked = list.find((x) => x.id === value.gateVisitId);
  const set = (patch: Partial<TruckValue>) => onChange({ ...value, ...patch });
  const partial = truckPartial(value);
  return (
    <div className="truck-block" id={`${idPrefix}-vehicle`} style={{ marginTop: 10 }}>
      <div className="row" style={{ alignItems: 'end', flexWrap: 'wrap' }}>
        <b>{t('truck.title')}</b> <span className="small mut">{t('truck.optional')}</span>
      </div>
      {(list.length > 0 || value.gateVisitId) && (
        <label className="f">{t('gate.pick')}
          <select id={`${idPrefix}-truck`} value={value.gateVisitId} disabled={disabled} onChange={(e) => onChange({ ...noTruck, gateVisitId: e.target.value })}>
            <option value="">{t('truck.typeHere')}</option>
            {list.map((x) => <option key={x.id} value={x.id}>{x.truckNumber} · {x.driverName} ({x.number})</option>)}
            {value.gateVisitId && !picked && current && <option value={value.gateVisitId}>{current.truckNumber ?? ''} · {current.driverName ?? ''} ({current.number ?? ''})</option>}
          </select>
        </label>
      )}
      {value.gateVisitId ? (
        <p className="small mut" style={{ margin: '4px 0 0' }}>
          {picked ? <><b className="ltr">{picked.truckNumber}</b> · {picked.driverName} · <span className="ltr">{picked.driverIdNumber}</span>. </> : null}{t('truck.gateHint')}
        </p>
      ) : (
        <>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <label className="f">{t('truck.vehicle')}<input id={`${idPrefix}-vehicle-no`} className="ltr" dir="ltr" value={value.vehicleNumber} disabled={disabled} autoComplete="off" onChange={(e) => set({ vehicleNumber: e.target.value })} /></label>
            <label className="f">{t('truck.driver')}<input id={`${idPrefix}-driver`} value={value.driverName} disabled={disabled} autoComplete="off" onChange={(e) => set({ driverName: e.target.value })} /></label>
            <label className="f">{t('truck.driverId')}<input id={`${idPrefix}-driver-id`} className="ltr" dir="ltr" inputMode="numeric" value={value.driverIdNumber} disabled={disabled} autoComplete="off" onChange={(e) => set({ driverIdNumber: e.target.value })} /></label>
          </div>
          <p className={`small ${partial ? 'bad' : 'mut'}`} id={`${idPrefix}-vehicle-hint`} role={partial ? 'alert' : undefined} style={{ margin: '0 0 8px' }}>{t(partial ? 'truck.allThree' : 'truck.hint')}</p>
        </>
      )}
    </div>
  );
}
