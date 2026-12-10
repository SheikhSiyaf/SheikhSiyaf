// Manpower rental (step M1): contracts with their rate cards, assignments (a worker placed at a customer), reminders for ending documents and
// permits, and the rules with where each default came from. Workers are HRM employees and customers are the existing customers.
import { useState, type FormEvent } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { ErrorNote, Loading, errorText } from '../ui.tsx';
import { MpAdvances, MpApprovals, MpCharges, MpMonthEnd, MpOutputs, MpOutputsLive, MpOverview, MpReports, MpTimesheets } from './ManpowerDemoPages.tsx';

interface Pick { workers: { id: string; name: string }[]; customers: { id: string; name: string }[]; costCentres: { id: string; name: string }[] }
interface Contract { id: string; number: string; customerId: string; customerName: string; startDate: string; endDate: string | null; cutOffDay: number; status: string; activeAssignments?: number;
  otMult: number; restDayMult: number; holidayMult: number; paymentTermsDays: number; minGuaranteedHours: string; retentionPct: string; passThrough: boolean; reference: string | null;
  rates?: { id: string; role: string; per: string; rate: string; effectiveFrom: string; effectiveTo: string | null }[] }
interface Assignment { id: string; contractNumber: string; customerName: string; workerName: string; role: string; site: string | null; startDate: string; endDate: string | null; billRate: string; billPer: string; status: string; viaAjeer: boolean; ajeerNo: string | null; ajeerTo: string | null; replacesId: string | null }
interface Rule { key: string; value: unknown; default: unknown; changed: boolean; source: string; reviewed: string; status: 'confirmed' | 'to_confirm'; note: string | null }
interface Alert { kind: string; subject: string; on: string; tier: number | 'expired' }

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

export function Manpower({ books, sub }: { books: CompanyBooks; sub?: string }) {
  if (sub === 'mp-timesheets') return <MpTimesheets books={books} />;
  if (sub === 'mp-approvals') return <MpApprovals books={books} />;
  if (sub === 'mp-outputs' && import.meta.env.VITE_DEMO !== '1') return <MpOutputsLive books={books} />;
  if (sub === 'mp-advances') return <MpAdvances books={books} />;
  if (sub === 'mp-charges') return <MpCharges books={books} />;
  if (sub === 'mp-reports') return <MpReports books={books} />;
  if (sub === 'mp-monthend') return <MpMonthEnd books={books} />;
  if (import.meta.env.VITE_DEMO === '1') {
    if (!sub || sub === 'mp-overview') return <MpOverview books={books} />;
    if (sub === 'mp-outputs') return <MpOutputs books={books} />;
    if (sub === 'mp-advances') return <MpAdvances books={books} />;
  }
  if (sub === 'mp-assignments') return <Assignments books={books} />;
  if (sub === 'mp-reminders') return <Reminders books={books} />;
  if (sub === 'mp-rules') return <Rules books={books} />;
  return <Contracts books={books} />;
}

// ------------------------------------------------------------------ contracts
function Contracts({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const base = `/api/companies/${books.company.id}/manpower`;
  const list = useApi<Contract[]>(`${base}/contracts`);
  const pick = useApi<Pick>(`${base}/pick`);
  const [open, setOpen] = useState<string | null>(null);
  const { run, busy, note } = useAction();
  if (list.error) return <ErrorNote error={list.error} onRetry={list.reload} />;
  if (!list.data || !pick.data) return <Loading />;
  const add = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = e.currentTarget;
    void run(() => api(`${base}/contracts`, { body: { number: val(e, 'number'), customerId: val(e, 'customerId'), reference: val(e, 'reference'), startDate: val(e, 'startDate'), endDate: val(e, 'endDate') || null,
      cutOffDay: val(e, 'cutOffDay') || 0, paymentTermsDays: val(e, 'terms') || 30, otMult: val(e, 'ot') || 150, minGuaranteedHours: val(e, 'minHours') || 0, retentionPct: val(e, 'retention') || 0,
      costCentreId: val(e, 'costCentreId') || null, passThrough: new FormData(f).get('passThrough') === 'on', status: 'active' } }), t('mp.saved'), () => { f.reset(); list.reload(); });
  };
  return (
    <>
      <div className="card">
        <h2>{t('mp.contracts')}</h2>
        {list.data.length === 0 ? <p className="muted" id="mp-no-contracts">{t('mp.noContracts')}</p> : (
          <div className="wrap"><table className="stack" id="mp-contracts"><thead><tr><th>{t('mp.number')}</th><th>{t('mp.customer')}</th><th>{t('mp.from')}</th><th>{t('mp.to')}</th><th>{t('mp.cutOff')}</th><th>{t('mp.status')}</th><th /></tr></thead>
            <tbody>{list.data.map((k) => (<tr key={k.id}><td data-label={t('mp.number')}>{k.number}</td><td data-label={t('mp.customer')}>{k.customerName}</td><td data-label={t('mp.from')}>{k.startDate}</td><td data-label={t('mp.to')}>{k.endDate ?? '—'}</td><td data-label={t('mp.cutOff')}>{k.cutOffDay || t('mp.monthEnd')}</td><td data-label={t('mp.status')}>{t(`mp.st.${k.status}` as Key)}</td>
              <td><button className="b small" onClick={() => setOpen(open === k.id ? null : k.id)}>{t('mp.rates')}</button></td></tr>))}</tbody></table></div>)}
      </div>
      {open && <RateCard id={open} onChange={list.reload} />}
      <form className="card" onSubmit={add} id="mp-contract-form">
        <h3>{t('mp.newContract')}</h3>
        <div className="grid2">
          <label className="f">{t('mp.number')}<input name="number" required /></label>
          <label className="f">{t('mp.customer')}<select name="customerId" required><option value="">—</option>{pick.data.customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
          <label className="f">{t('mp.reference')}<input name="reference" /></label>
          <label className="f">{t('mp.from')}<input name="startDate" type="date" required dir="ltr" /></label>
          <label className="f">{t('mp.to')}<input name="endDate" type="date" dir="ltr" /></label>
          <label className="f">{t('mp.cutOffDay')}<input name="cutOffDay" type="number" min={0} max={31} placeholder="0" dir="ltr" /></label>
          <label className="f">{t('mp.terms')}<input name="terms" type="number" min={0} placeholder="30" dir="ltr" /></label>
          <label className="f">{t('mp.otMult')}<input name="ot" type="number" min={100} placeholder="150" dir="ltr" /></label>
          <label className="f">{t('mp.minHours')}<input name="minHours" type="number" min={0} step="0.01" placeholder="0" dir="ltr" /></label>
          <label className="f">{t('mp.retention')}<input name="retention" type="number" min={0} max={100} step="0.01" placeholder="0" dir="ltr" /></label>
          <label className="f">{t('mp.costCentre')}<select name="costCentreId"><option value="">—</option>{pick.data.costCentres.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
          <label className="f check"><input name="passThrough" type="checkbox" /> {t('mp.passThrough')}</label>
        </div>
        <button className="b p" disabled={busy}>{t('mp.save')}</button>{note}
      </form>
    </>
  );
}

function RateCard({ id, onChange }: { id: string; onChange: () => void }) {
  const { t } = useI18n();
  const k = useApi<Contract>(`/api/manpower-contracts/${id}`);
  const { run, busy, note } = useAction();
  if (!k.data) return <Loading />;
  const add = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); const f = e.currentTarget;
    void run(() => api(`/api/manpower-contracts/${id}/rates`, { body: { role: val(e, 'role'), per: val(e, 'per'), rate: val(e, 'rate'), effectiveFrom: val(e, 'from') } }), t('mp.saved'), () => { f.reset(); k.reload(); onChange(); });
  };
  return (
    <div className="card" id="mp-ratecard">
      <h3>{t('mp.rateCard')}: {k.data.number}</h3>
      <div className="wrap"><table className="stack"><thead><tr><th>{t('mp.role')}</th><th>{t('mp.per')}</th><th>{t('mp.rate')}</th><th>{t('mp.from')}</th><th>{t('mp.to')}</th></tr></thead>
        <tbody>{(k.data.rates ?? []).map((r) => <tr key={r.id}><td data-label={t('mp.role')}>{r.role}</td><td data-label={t('mp.per')}>{t(`mp.per.${r.per}` as Key)}</td><td data-label={t('mp.rate')} dir="ltr">{r.rate}</td><td data-label={t('mp.from')}>{r.effectiveFrom}</td><td data-label={t('mp.to')}>{r.effectiveTo ?? '—'}</td></tr>)}</tbody></table></div>
      <form onSubmit={add} className="grid2">
        <label className="f">{t('mp.role')}<input name="role" required /></label>
        <label className="f">{t('mp.per')}<select name="per"><option value="hour">{t('mp.per.hour')}</option><option value="day">{t('mp.per.day')}</option><option value="month">{t('mp.per.month')}</option></select></label>
        <label className="f">{t('mp.rate')}<input name="rate" required dir="ltr" inputMode="decimal" /></label>
        <label className="f">{t('mp.from')}<input name="from" type="date" required dir="ltr" /></label>
        <div><button className="b" disabled={busy}>{t('mp.addRate')}</button></div>
      </form>{note}
    </div>
  );
}

// ------------------------------------------------------------------ assignments
function Assignments({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const base = `/api/companies/${books.company.id}/manpower`;
  const list = useApi<Assignment[]>(`${base}/assignments`);
  const contracts = useApi<Contract[]>(`${base}/contracts`);
  const pick = useApi<Pick>(`${base}/pick`);
  const { run, busy, note } = useAction();
  const [ajeer, setAjeer] = useState(false);
  if (list.error) return <ErrorNote error={list.error} onRetry={list.reload} />;
  if (!list.data || !contracts.data || !pick.data) return <Loading />;
  const add = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); const f = e.currentTarget;
    void run(() => api(`${base}/assignments`, { body: { contractId: val(e, 'contractId'), workerId: val(e, 'workerId'), role: val(e, 'role'), site: val(e, 'site'), startDate: val(e, 'startDate'),
      endDate: val(e, 'endDate') || null, billRate: val(e, 'billRate'), billPer: val(e, 'billPer'), status: val(e, 'status'), viaAjeer: ajeer, ajeerNo: val(e, 'ajeerNo'), ajeerFrom: val(e, 'ajeerFrom') || null,
      ajeerTo: val(e, 'ajeerTo') || null, ajeerStatus: 'active', allowOverlap: new FormData(f).get('allowOverlap') === 'on' } }), t('mp.saved'), () => { f.reset(); setAjeer(false); list.reload(); });
  };
  return (
    <>
      <div className="card">
        <h2>{t('mp.assignments')}</h2>
        {list.data.length === 0 ? <p className="muted">{t('mp.noAssignments')}</p> : (
          <div className="wrap"><table className="stack" id="mp-assignments"><thead><tr><th>{t('mp.worker')}</th><th>{t('mp.customer')}</th><th>{t('mp.contract')}</th><th>{t('mp.role')}</th><th>{t('mp.from')}</th><th>{t('mp.to')}</th><th>{t('mp.billRate')}</th><th>{t('mp.status')}</th></tr></thead>
            <tbody>{list.data.map((a) => (<tr key={a.id}><td data-label={t('mp.worker')}>{a.workerName}{a.replacesId ? ' ↺' : ''}</td><td data-label={t('mp.customer')}>{a.customerName}</td><td data-label={t('mp.contract')}>{a.contractNumber}</td><td data-label={t('mp.role')}>{a.role}</td><td data-label={t('mp.from')}>{a.startDate}</td><td data-label={t('mp.to')}>{a.endDate ?? '—'}</td>
              <td data-label={t('mp.billRate')} dir="ltr">{a.billRate} / {t(`mp.per.${a.billPer}` as Key)}</td><td data-label={t('mp.status')}>{t(`mp.ast.${a.status}` as Key)}{a.viaAjeer ? ` · Ajeer ${a.ajeerNo}` : ''}</td></tr>))}</tbody></table></div>)}
      </div>
      <form className="card" onSubmit={add} id="mp-assignment-form">
        <h3>{t('mp.newAssignment')}</h3>
        <div className="grid2">
          <label className="f">{t('mp.contract')}<select name="contractId" required><option value="">—</option>{contracts.data.filter((c) => c.status === 'active').map((c) => <option key={c.id} value={c.id}>{c.number} · {c.customerName}</option>)}</select></label>
          <label className="f">{t('mp.worker')}<select name="workerId" required><option value="">—</option>{pick.data.workers.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select></label>
          <label className="f">{t('mp.role')}<input name="role" required /></label>
          <label className="f">{t('mp.site')}<input name="site" /></label>
          <label className="f">{t('mp.from')}<input name="startDate" type="date" required dir="ltr" /></label>
          <label className="f">{t('mp.to')}<input name="endDate" type="date" dir="ltr" /></label>
          <label className="f">{t('mp.billRate')}<input name="billRate" required dir="ltr" inputMode="decimal" /></label>
          <label className="f">{t('mp.per')}<select name="billPer"><option value="hour">{t('mp.per.hour')}</option><option value="day">{t('mp.per.day')}</option><option value="month">{t('mp.per.month')}</option></select></label>
          <label className="f">{t('mp.status')}<select name="status" defaultValue="active"><option value="planned">{t('mp.ast.planned')}</option><option value="active">{t('mp.ast.active')}</option></select></label>
          <label className="f check"><input name="allowOverlap" type="checkbox" /> {t('mp.allowOverlap')}</label>
          <label className="f check"><input type="checkbox" checked={ajeer} onChange={(e) => setAjeer(e.target.checked)} id="mp-ajeer" /> {t('mp.viaAjeer')}</label>
        </div>
        {ajeer && <div className="grid2" id="mp-ajeer-fields">
          <label className="f">{t('mp.ajeerNo')}<input name="ajeerNo" dir="ltr" /></label>
          <label className="f">{t('mp.ajeerFrom')}<input name="ajeerFrom" type="date" dir="ltr" /></label>
          <label className="f">{t('mp.ajeerTo')}<input name="ajeerTo" type="date" dir="ltr" /></label>
          <p className="muted">{t('mp.ajeerNote')}</p>
        </div>}
        <button className="b p" disabled={busy}>{t('mp.save')}</button>{note}
      </form>
    </>
  );
}

// ------------------------------------------------------------------ reminders
function Reminders({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const a = useApi<Alert[]>(`/api/companies/${books.company.id}/manpower/alerts`);
  if (a.error) return <ErrorNote error={a.error} onRetry={a.reload} />;
  if (!a.data) return <Loading />;
  return (
    <div className="card">
      <h2>{t('mp.reminders')}</h2>
      {a.data.length === 0 ? <p className="muted" id="mp-no-alerts">{t('mp.noReminders')}</p> : (
        <div className="wrap"><table className="stack" id="mp-alerts"><thead><tr><th>{t('mp.what')}</th><th>{t('mp.who')}</th><th>{t('mp.ends')}</th><th>{t('mp.due')}</th></tr></thead>
          <tbody>{a.data.map((x, i) => (<tr key={i} className={x.tier === 'expired' ? 'bad' : ''}><td data-label={t('mp.what')}>{t(`mp.kind.${x.kind}` as Key)}</td><td data-label={t('mp.who')}>{x.subject}</td><td data-label={t('mp.ends')} dir="ltr">{x.on}</td>
            <td data-label={t('mp.due')}>{x.tier === 'expired' ? t('mp.expired') : t('mp.within', { n: x.tier })}</td></tr>))}</tbody></table></div>)}
      <p className="muted">{t('mp.exportNote')}</p>
    </div>
  );
}

// ------------------------------------------------------------------ rules
function Rules({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const url = `/api/companies/${books.company.id}/manpower/rules`;
  const rules = useApi<Rule[]>(url);
  const { run, busy, note } = useAction();
  if (rules.error) return <ErrorNote error={rules.error} onRetry={rules.reload} />;
  if (!rules.data) return <Loading />;
  const shown = (v: unknown) => (Array.isArray(v) ? (v.length && typeof v[0] === 'object' ? v.map((r: { from: string; to: string }) => `${r.from} → ${r.to}`).join('; ') : v.join(', ')) : typeof v === 'boolean' ? (v ? t('mp.yes') : t('mp.no')) : String(v));
  const save = (r: Rule, raw: string) => {
    const value = typeof r.default === 'boolean' ? raw === 'true' : typeof r.default === 'number' ? Number(raw) : raw;
    void run(() => api(url, { body: { values: { [r.key]: value } } }), t('mp.saved'), rules.reload);
  };
  return (
    <div className="card">
      <h2>{t('mp.rules')}</h2>
      <p className="muted">{t('mp.rulesIntro')}</p>
      {note}
      <div className="wrap"><table className="stack" id="mp-rules"><thead><tr><th>{t('mp.rule')}</th><th>{t('mp.value')}</th><th>{t('mp.source')}</th><th>{t('mp.reviewed')}</th><th>{t('mp.status')}</th><th /></tr></thead>
        <tbody>{rules.data.map((r) => (
          <tr key={r.key} id={`mp-rule-${r.key}`}>
            <td>{t(`mp.rule.${r.key}` as Key)}</td>
            <td dir="ltr">{typeof r.default === 'object' && !Array.isArray(r.default) ? shown(r.value) : (
              <input defaultValue={Array.isArray(r.value) && typeof r.value[0] === 'object' ? shown(r.value) : String(r.value)} disabled={busy || Array.isArray(r.value) && typeof r.value[0] === 'object'}
                onBlur={(e) => { if (e.target.value !== String(r.value)) save(r, e.target.value); }} aria-label={t(`mp.rule.${r.key}` as Key)} />)}</td>
            <td className="small">{r.source}</td><td dir="ltr">{r.reviewed}</td>
            <td>{r.status === 'confirmed' ? t('mp.confirmed') : <b className="warn">{t('mp.toConfirm')}</b>}</td>
            <td>{r.status !== 'confirmed' && <button className="b small" disabled={busy} onClick={() => void run(() => api(url, { body: { reviews: { [r.key]: 'confirmed' } } }), t('mp.saved'), rules.reload)}>{t('mp.confirm')}</button>}</td>
          </tr>))}</tbody></table></div>
    </div>
  );
}
