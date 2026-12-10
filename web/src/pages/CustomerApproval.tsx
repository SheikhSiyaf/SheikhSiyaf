// /approve/<secret>: the customer approves or disputes a month's hours without an account. The address is the only credential; it works for the
// contract and month it was made for, until it expires. It shows hours only (never pay or rates) and records the name the customer types.
import { useState } from 'react';
import { api, useApi } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { Loading, TopControls, errorText } from '../ui.tsx';
import { NusuhMark } from '../brand.tsx';

interface Day { date: string; type: string; hours: string }
interface Sheet { id: string; worker: string; role: string; status: string; days: Day[] }
interface Page { company: string; companyAr: string | null; customer: string; contract: string; month: string; expiresAt: string; timesheets: Sheet[] }
const num = (v: string | number) => Number(v);
const MAX_STAMP = 200_000;

export function CustomerApproval({ token }: { token: string }) {
  const { t, has, lang } = useI18n();
  const page = useApi<Page>(`/api/public/manpower-approval/${token}`);
  const [pick, setPick] = useState<Record<string, boolean>>({});
  const [stamp, setStamp] = useState<{ type: string; data: string; name: string }>();
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  if (page.error) return <Shell><div className="notice bad" id="appr-gone" role="alert">{t('appr.gone')}</div></Shell>;
  if (!page.data) return <Shell><Loading /></Shell>;
  const p = page.data, waiting = p.timesheets.filter((s) => s.status === 'submitted');
  const total = (s: Sheet) => s.days.filter((d) => ['regular', 'overtime', 'rest_day', 'holiday'].includes(d.type)).reduce((a, d) => a + num(d.hours), 0);
  const chosen = waiting.filter((s) => pick[s.id]).map((s) => s.id);
  const readStamp = (f?: File) => {
    if (!f) return setStamp(undefined);
    if (!['image/png', 'image/jpeg'].includes(f.type) || f.size > MAX_STAMP) { setMsg({ bad: t('appr.stampBad') }); return; }
    const r = new FileReader();
    r.onload = () => setStamp({ type: f.type, data: String(r.result).split(',')[1] ?? '', name: f.name });
    r.readAsDataURL(f);
  };
  const send = async (decision: 'approve' | 'dispute', form: HTMLFormElement) => {
    const f = new FormData(form);
    setBusy(true); setMsg({});
    try {
      await api(`/api/public/manpower-approval/${token}`, { body: { ids: chosen, decision, name: String(f.get('name') ?? ''), note: String(f.get('note') ?? ''), days: String(f.get('days') ?? '').split(/[\s,]+/).filter(Boolean), stamp: stamp ? { type: stamp.type, data: stamp.data } : undefined } });
      setMsg({ ok: t(decision === 'approve' ? 'appr.doneApprove' : 'appr.doneDispute') });
      setPick({}); page.reload();
    } catch (e) { setMsg({ bad: errorText(t, has, e) }); } finally { setBusy(false); }
  };
  return (
    <Shell>
      <div className="card" id="appr-page">
        <h1 style={{ marginTop: 0 }}>{t('appr.title')}</h1>
        <p><b>{lang === 'ar' && p.companyAr ? p.companyAr : p.company}</b> · {p.customer} · {p.contract} · <span dir="ltr">{p.month}</span></p>
        <p className="muted small">{t('appr.expires', { on: p.expiresAt.slice(0, 10) })}</p>
        {p.timesheets.length === 0 && <p className="muted">{t('appr.none')}</p>}
        <div className="wrap"><table className="stack" id="appr-sheets"><thead><tr><th /><th>{t('mp.worker')}</th><th>{t('mp.role')}</th><th>{t('mpd.hoursField')}</th><th>{t('mp.status')}</th><th /></tr></thead>
          <tbody>{p.timesheets.map((s) => (
            <tr key={s.id}><td>{s.status === 'submitted' && <input type="checkbox" checked={!!pick[s.id]} onChange={(e) => setPick({ ...pick, [s.id]: e.target.checked })} aria-label={s.worker} />}</td>
              <td>{s.worker}</td><td>{s.role}</td><td dir="ltr">{total(s).toFixed(2)}</td><td>{t(`appr.st.${s.status}` as Key)}</td>
              <td><button className="b small" onClick={() => setOpen(open === s.id ? null : s.id)}>{t('appr.days')}</button></td></tr>))}</tbody></table></div>
        {open && (() => { const s = p.timesheets.find((x) => x.id === open)!; return (
          <div className="wrap" id="appr-days"><table className="stack"><thead><tr><th>{t('mpd.date')}</th><th>{t('mpd.type')}</th><th>{t('mpd.hoursField')}</th></tr></thead>
            <tbody>{s.days.map((d) => <tr key={d.date}><td dir="ltr">{d.date}</td><td>{t(`mpd.type.${d.type}` as Key)}</td><td dir="ltr">{num(d.hours).toFixed(2)}</td></tr>)}</tbody></table></div>); })()}
        {waiting.length > 0 && (
          <form id="appr-form" onSubmit={(e) => e.preventDefault()}>
            <p className="muted">{t('appr.help')}</p>
            <label className="f">{t('appr.name')}<input name="name" required maxLength={80} autoComplete="name" /></label>
            <label className="f">{t('appr.stamp')}<input type="file" accept="image/png,image/jpeg" onChange={(e) => readStamp(e.target.files?.[0])} /></label>
            <label className="f">{t('appr.disputeDays')}<input name="days" dir="ltr" placeholder="2026-09-02, 2026-09-03" /></label>
            <label className="f">{t('appr.note')}<input name="note" maxLength={500} /></label>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button className="b p" id="appr-approve" disabled={busy || !chosen.length} onClick={(e) => { const f = e.currentTarget.form!; if (f.reportValidity()) void send('approve', f); }}>{t('appr.approve')}</button>
              <button className="b" id="appr-dispute" disabled={busy || !chosen.length} onClick={(e) => { const f = e.currentTarget.form!; if (f.reportValidity()) void send('dispute', f); }}>{t('appr.dispute')}</button>
            </div>
          </form>)}
        {msg.ok && <div className="notice" id="appr-ok">{msg.ok}</div>}
        {msg.bad && <div className="notice bad" role="alert" id="appr-bad">{msg.bad}</div>}
      </div>
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  const { t } = useI18n();
  return (
    <main style={{ maxWidth: 900, margin: '0 auto', padding: 16 }}>
      <header className="pub-head"><span className="pub-brand"><NusuhMark size={36} /><b>{t('app.name')}</b></span><span className="actions"><TopControls /></span></header>
      {children}
    </main>
  );
}
