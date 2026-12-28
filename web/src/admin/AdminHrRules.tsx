// HR rules for a company in Oman, entered by its own Administrator: the day divisor, overtime, sick leave bands, end of service, social protection and the
// default days of annual leave. Nothing is preset: payroll, end of service and vacation pay stay off until these are saved. Shown only for a company in Oman.
// A Saudi company keeps the Saudi rules in the code and never sees this tab.
import { useState } from 'react';
import { api, ApiError, useApi } from '../api.ts';
import { useI18n } from '../i18n.tsx';
import { ErrorNote, Loading, errorText } from '../ui.tsx';

interface Rules {
  dayDivisor: string; annualLeaveDays: string;
  overtime: { hoursPerMonth: string; premiumPct: string; premiumOn: string };
  sickTiers: { upToDay: string; unpaidPct: string }[];
  eos: { applies: string; basisOn: string; firstYears: string; firstDaysPerYear: string; laterDaysPerYear: string; resignation: { fromYears: string; num: string; den: string }[] };
  insurance: { kind: string; label: string; baseOn: string; cap: string; national: { employeePct: string; employerPct: string }; expatriate: { employeePct: string; employerPct: string } };
}
interface Server { country: string; applies: boolean; saved: boolean; rules: Record<string, unknown> | null }
const EMPTY: Rules = {
  dayDivisor: '', annualLeaveDays: '', overtime: { hoursPerMonth: '', premiumPct: '', premiumOn: '' }, sickTiers: [],
  eos: { applies: '', basisOn: '', firstYears: '', firstDaysPerYear: '', laterDaysPerYear: '', resignation: [] },
  insurance: { kind: '', label: '', baseOn: '', cap: '', national: { employeePct: '', employerPct: '' }, expatriate: { employeePct: '', employerPct: '' } },
};
/** The saved rules come back as numbers and text; the form keeps every field as text so a half-typed number never breaks it. */
const toForm = (r: Record<string, unknown> | null): Rules => {
  if (!r) return structuredClone(EMPTY);
  const s = (v: unknown) => (v == null ? '' : String(v));
  const o = r.overtime as Record<string, unknown>, e = r.eos as Record<string, unknown>, i = r.insurance as Record<string, unknown>;
  const n = (i.national ?? {}) as Record<string, unknown>, x = (i.expatriate ?? {}) as Record<string, unknown>;
  return {
    dayDivisor: s(r.dayDivisor), annualLeaveDays: s(r.annualLeaveDays),
    overtime: { hoursPerMonth: s(o.hoursPerMonth), premiumPct: s(o.premiumPct), premiumOn: s(o.premiumOn) },
    sickTiers: ((r.sickTiers ?? []) as Record<string, unknown>[]).map((t) => ({ upToDay: s(t.upToDay), unpaidPct: s(t.unpaidPct) })),
    eos: { applies: s(e.applies), basisOn: s(e.basisOn), firstYears: s(e.firstYears), firstDaysPerYear: s(e.firstDaysPerYear), laterDaysPerYear: s(e.laterDaysPerYear),
      resignation: ((e.resignation ?? []) as Record<string, unknown>[]).map((t) => ({ fromYears: s(t.fromYears), num: s(t.num), den: s(t.den) })) },
    insurance: { kind: s(i.kind), label: s(i.label), baseOn: s(i.baseOn), cap: s(i.cap), national: { employeePct: s(n.employeePct), employerPct: s(n.employerPct) }, expatriate: { employeePct: s(x.employeePct), employerPct: s(x.employerPct) } },
  };
};

export function AdminHrRules() {
  const { t } = useI18n();
  const list = useApi<{ id: string; name: string; country: string }[]>('/api/admin/companies');
  if (list.error) return <ErrorNote error={list.error} onRetry={list.reload} />;
  if (!list.data) return <Loading />;
  const c = list.data[0];
  if (!c) return <div className="mut">{t('admin.noClientsYet')}</div>;
  return <Panel companyId={c.id} />;
}

function Panel({ companyId }: { companyId: string }) {
  const { t, has } = useI18n();
  const d = useApi<Server>(`/api/companies/${companyId}/hr-rules`);
  const [f, setF] = useState<Rules | null>(null);
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  const [busy, setBusy] = useState(false);
  if (d.error) return <ErrorNote error={d.error} onRetry={d.reload} />;
  if (!d.data) return <Loading />;
  const cur = f ?? toForm(d.data.rules);
  /** Sets one field by its path, e.g. upd('overtime.premiumPct', '25'), without touching the rest. */
  const upd = (path: string, v: string) => {
    const next = structuredClone(cur) as unknown as Record<string, unknown>;
    const keys = path.split('.');
    let at: Record<string, unknown> = next;
    for (const k of keys.slice(0, -1)) at = at[k] as Record<string, unknown>;
    at[keys[keys.length - 1]!] = v;
    setF(next as unknown as Rules);
  };
  const edit = (fn: (r: Rules) => void) => { const next = structuredClone(cur); fn(next); setF(next); };
  const save = async () => {
    setBusy(true); setMsg({});
    try {
      await api(`/api/companies/${companyId}/hr-rules`, { method: 'PUT', body: cur });
      setMsg({ ok: t('admin.saved') }); setF(null); d.reload();
    } catch (e) { setMsg({ bad: errorText(t, has, e) + (e instanceof ApiError && e.details?.length ? ` (${e.details.join(', ')})` : '') }); } finally { setBusy(false); }
  };
  const num = (id: string, path: string, value: string, label: string, hint?: string) => (
    <label className="f">{label}<input id={id} dir="ltr" inputMode="decimal" value={value} onChange={(e) => upd(path, e.target.value)} />{hint && <small className="mut">{hint}</small>}</label>
  );
  const pick = (id: string, path: string, value: string, label: string, options: [string, string][]) => (
    <label className="f">{label}
      <select id={id} value={value} onChange={(e) => upd(path, e.target.value)}><option value="">{t('hrr.choose')}</option>{options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
    </label>
  );
  const rates = cur.insurance.kind === 'rates';
  const eosOn = cur.eos.applies === 'all' || cur.eos.applies === 'expatriates';
  const pct = (v: string) => (v ? `${v}%` : '');
  return (
    <div id="hrr-panel">
      <div className="card" id="hrr-intro">
        <h2>{t('hrr.title')}</h2>
        <p className="small mut" style={{ margin: '4px 0 0' }}>{t('hrr.hint')}</p>
        {!d.data.applies && <div className="notice warn" role="alert" style={{ marginTop: 8 }}>{t('hrr.notOman')}</div>}
        {d.data.applies && !d.data.saved && <div className="notice warn" role="status" id="hrr-missing" style={{ marginTop: 8 }}>{t('hrr.missing')}</div>}
        {msg.ok && <div className="notice" role="status" style={{ marginTop: 8 }}>{msg.ok}</div>}
        {msg.bad && <div className="notice bad" role="alert" id="hrr-error" style={{ marginTop: 8 }}>{msg.bad}</div>}
      </div>

      <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <fieldset disabled={!d.data.applies || busy} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
          <div className="card" style={{ marginTop: 12 }}>
            <h3 style={{ marginTop: 0 }}>{t('hrr.daysTitle')}</h3>
            <div className="grid2">
              {num('hrr-divisor', 'dayDivisor', cur.dayDivisor, t('hrr.divisor'), t('hrr.divisorHint'))}
              {num('hrr-leave', 'annualLeaveDays', cur.annualLeaveDays, t('hrr.leaveDays'), t('hrr.leaveDaysHint'))}
            </div>
          </div>

          <div className="card" style={{ marginTop: 12 }}>
            <h3 style={{ marginTop: 0 }}>{t('hrr.otTitle')}</h3>
            <p className="small mut" style={{ marginTop: 0 }}>{t('hrr.otHint')}</p>
            <div className="grid2">
              {num('hrr-ot-hours', 'overtime.hoursPerMonth', cur.overtime.hoursPerMonth, t('hrr.otHours'))}
              {num('hrr-ot-pct', 'overtime.premiumPct', cur.overtime.premiumPct, t('hrr.otPct'))}
              {pick('hrr-ot-on', 'overtime.premiumOn', cur.overtime.premiumOn, t('hrr.otOn'), [['basic', t('hrr.onBasic')], ['wage', t('hrr.onWage')]])}
            </div>
          </div>

          <div className="card" style={{ marginTop: 12 }}>
            <h3 style={{ marginTop: 0 }}>{t('hrr.sickTitle')}</h3>
            <p className="small mut" style={{ marginTop: 0 }}>{t('hrr.sickHint')}</p>
            {cur.sickTiers.length === 0 && <div className="small mut" id="hrr-sick-none">{t('hrr.sickNone')}</div>}
            {cur.sickTiers.map((row, k) => (
              <div className="grid2" key={k} style={{ alignItems: 'end', marginBottom: 6 }}>
                {num(`hrr-sick-${k}-day`, `sickTiers.${k}.upToDay`, row.upToDay, t('hrr.sickUpTo'))}
                {num(`hrr-sick-${k}-pct`, `sickTiers.${k}.unpaidPct`, row.unpaidPct, t('hrr.sickUnpaid'))}
                <div><button type="button" className="b" onClick={() => edit((r) => r.sickTiers.splice(k, 1))}>{t('hrr.remove')}</button></div>
              </div>
            ))}
            <button type="button" className="b" id="hrr-sick-add" onClick={() => edit((r) => r.sickTiers.push({ upToDay: '', unpaidPct: '' }))}>{t('hrr.addBand')}</button>
          </div>

          <div className="card" style={{ marginTop: 12 }}>
            <h3 style={{ marginTop: 0 }}>{t('hrr.eosTitle')}</h3>
            <p className="small mut" style={{ marginTop: 0 }}>{t('hrr.eosHint')}</p>
            <div className="grid2">
              {pick('hrr-eos-applies', 'eos.applies', cur.eos.applies, t('hrr.eosApplies'), [['none', t('hrr.eosNone')], ['expatriates', t('hrr.eosExpat')], ['all', t('hrr.eosAll')]])}
              {eosOn && pick('hrr-eos-basis', 'eos.basisOn', cur.eos.basisOn, t('hrr.eosBasis'), [['basic', t('hrr.onBasic')], ['wage', t('hrr.onWage')]])}
              {eosOn && num('hrr-eos-first-years', 'eos.firstYears', cur.eos.firstYears, t('hrr.eosFirstYears'))}
              {eosOn && num('hrr-eos-first-days', 'eos.firstDaysPerYear', cur.eos.firstDaysPerYear, t('hrr.eosFirstDays'))}
              {eosOn && num('hrr-eos-later-days', 'eos.laterDaysPerYear', cur.eos.laterDaysPerYear, t('hrr.eosLaterDays'))}
            </div>
            {eosOn && <>
              <h4 style={{ margin: '12px 0 4px' }}>{t('hrr.resTitle')}</h4>
              <p className="small mut" style={{ marginTop: 0 }}>{t('hrr.resHint')}</p>
              {cur.eos.resignation.map((row, k) => (
                <div className="grid2" key={k} style={{ alignItems: 'end', marginBottom: 6 }}>
                  {num(`hrr-res-${k}-from`, `eos.resignation.${k}.fromYears`, row.fromYears, t('hrr.resFrom'))}
                  {num(`hrr-res-${k}-num`, `eos.resignation.${k}.num`, row.num, t('hrr.resNum'))}
                  {num(`hrr-res-${k}-den`, `eos.resignation.${k}.den`, row.den, t('hrr.resDen'))}
                  <div><button type="button" className="b" onClick={() => edit((r) => r.eos.resignation.splice(k, 1))}>{t('hrr.remove')}</button></div>
                </div>
              ))}
              <button type="button" className="b" id="hrr-res-add" onClick={() => edit((r) => r.eos.resignation.push({ fromYears: r.eos.resignation.length ? '' : '0', num: '', den: '' }))}>{t('hrr.addBand')}</button>
            </>}
          </div>

          <div className="card" style={{ marginTop: 12 }}>
            <h3 style={{ marginTop: 0 }}>{t('hrr.insTitle')}</h3>
            <p className="small mut" style={{ marginTop: 0 }}>{t('hrr.insHint')}</p>
            <div className="grid2">
              {pick('hrr-ins-kind', 'insurance.kind', cur.insurance.kind, t('hrr.insKind'), [['none', t('hrr.insNone')], ['rates', t('hrr.insRates')]])}
              {rates && <label className="f">{t('hrr.insLabel')}<input id="hrr-ins-label" value={cur.insurance.label} maxLength={40} onChange={(e) => upd('insurance.label', e.target.value)} /><small className="mut">{t('hrr.insLabelHint')}</small></label>}
              {rates && pick('hrr-ins-base', 'insurance.baseOn', cur.insurance.baseOn, t('hrr.insBase'), [['basic', t('hrr.onBasic')], ['basic_housing', t('hrr.onBasicHousing')], ['wage', t('hrr.onWage')]])}
              {rates && num('hrr-ins-cap', 'insurance.cap', cur.insurance.cap, t('hrr.insCap'), t('hrr.insCapHint'))}
              {rates && num('hrr-ins-nat-emp', 'insurance.national.employeePct', cur.insurance.national.employeePct, t('hrr.insNatEmp'), pct(cur.insurance.national.employeePct))}
              {rates && num('hrr-ins-nat-er', 'insurance.national.employerPct', cur.insurance.national.employerPct, t('hrr.insNatEr'), pct(cur.insurance.national.employerPct))}
              {rates && num('hrr-ins-exp-emp', 'insurance.expatriate.employeePct', cur.insurance.expatriate.employeePct, t('hrr.insExpEmp'), pct(cur.insurance.expatriate.employeePct))}
              {rates && num('hrr-ins-exp-er', 'insurance.expatriate.employerPct', cur.insurance.expatriate.employerPct, t('hrr.insExpEr'), pct(cur.insurance.expatriate.employerPct))}
            </div>
          </div>

          <div className="actions" style={{ marginTop: 12 }}><button className="b p" type="submit" id="hrr-save" disabled={busy || f === null}>{t('save')}</button></div>
        </fieldset>
      </form>
    </div>
  );
}
