// /e/<secret>: an employee sends expense claims and asks for annual leave without an account. The address is the only credential.
// It shows the employee's own claims and leave and the company's expense categories, never pay, never anyone else's data.
import { useState } from 'react';
import { api, useApi } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { fmt, isAmount, normalise, toMinor, fromMinor } from '../money.ts';
import { Loading, TopControls, errorText } from '../ui.tsx';
import { NusuhMark } from '../brand.tsx';

interface Named { id: string; name: string; nameAr: string | null }
interface Cat extends Named { code: string }
interface Claim { id: string; date: string; status: string; declineReason: string | null; total: string; claimStatus: string | null; number: string | null }
interface Leave { id: string; start: string; end: string; days: number; status: string; reason: string | null }
interface Balance { perYear: number; earned: number; opening: number; taken: number; balance: number }
interface Page {
  company: string; companyAr: string | null; employee: string; employeeAr: string | null; currency: string; today: string;
  balance: Balance; claims: Claim[]; leave: Leave[]; categories: Cat[]; costCentres: Named[];
}
interface Line { date: string; reason: string; accountId: string; costCentreId: string; amount: string }
const MAX_FILE = 5 * 1024 * 1024;
const TYPES = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'];
const blank = (today: string): Line => ({ date: today, reason: '', accountId: '', costCentreId: '', amount: '' });

export function EmployeeSelf({ token }: { token: string }) {
  const { t, has, lang } = useI18n();
  const page = useApi<Page>(`/api/public/employee/${token}`);
  const [tab, setTab] = useState<'claims' | 'leave'>('claims');
  if (page.error) return <Shell><div className="notice bad" id="esl-gone" role="alert">{t('esl.gone')}</div></Shell>;
  if (!page.data) return <Shell><Loading /></Shell>;
  const p = page.data;
  const name = lang === 'ar' && p.employeeAr ? p.employeeAr : p.employee;
  return (
    <Shell>
      <div className="card" id="esl-page">
        <h1 style={{ marginTop: 0 }}>{t('esl.hello', { name })}</h1>
        <p className="muted">{lang === 'ar' && p.companyAr ? p.companyAr : p.company}</p>
        <div className="actions" role="tablist" style={{ marginBottom: 12 }}>
          <button className={tab === 'claims' ? 'b p' : 'b'} id="esl-tab-claims" role="tab" aria-selected={tab === 'claims'} onClick={() => setTab('claims')}>{t('esl.tabClaims')}</button>
          <button className={tab === 'leave' ? 'b p' : 'b'} id="esl-tab-leave" role="tab" aria-selected={tab === 'leave'} onClick={() => setTab('leave')}>{t('esl.tabLeave')}</button>
        </div>
        {tab === 'claims' ? <Claims token={token} p={p} reload={page.reload} /> : <LeaveTab token={token} p={p} reload={page.reload} />}
      </div>
    </Shell>
  );

}

function Claims({ token, p, reload }: { token: string; p: Page; reload: () => void }) {
  const { t, has, lang } = useI18n();
  const local = (n: Named) => (lang === 'ar' && n.nameAr ? n.nameAr : n.name);
  const [lines, setLines] = useState<Line[]>([blank(p.today)]);
  const [note, setNote] = useState('');
  const [file, setFile] = useState<{ fileName: string; type: string; data: string }>();
  const [fileKey, setFileKey] = useState(0);
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  const [busy, setBusy] = useState(false);
  const set = (i: number, k: keyof Line, v: string) => setLines(lines.map((l, j) => (j === i ? { ...l, [k]: v } : l)));
  const total = lines.reduce((a, l) => a + (isAmount(l.amount) ? toMinor(normalise(l.amount)) : 0n), 0n);
  const readFile = (f?: File) => {
    setFile(undefined);
    if (!f) return;
    if (!TYPES.includes(f.type)) { setMsg({ bad: t('err.receiptType') }); return; }
    if (f.size > MAX_FILE) { setMsg({ bad: t('err.receiptSize') }); return; }
    setMsg({});
    const r = new FileReader();
    r.onload = () => setFile({ fileName: f.name, type: f.type, data: String(r.result).split(',')[1] ?? '' });
    r.readAsDataURL(f);
  };
  const send = async () => {
    setBusy(true); setMsg({});
    try {
      await api(`/api/public/employee/${token}/claim`, { body: {
        note, receipt: file ?? null,
        lines: lines.map((l) => ({ date: l.date, reason: l.reason, accountId: l.accountId, costCentreId: l.costCentreId || null, amount: l.amount.trim() ? normalise(l.amount) : '' })),
      } });
      setMsg({ ok: t('esl.claimSent') });
      setLines([blank(p.today)]); setNote(''); setFile(undefined); setFileKey(fileKey + 1);
      reload();
    } catch (e) { setMsg({ bad: errorText(t, has, e) }); } finally { setBusy(false); }
  };
  return (
    <>
      <form id="esl-claim-form" onSubmit={(e) => { e.preventDefault(); if (e.currentTarget.reportValidity()) void send(); }}>
        <h2>{t('esl.newClaim')}</h2>
        {lines.map((l, i) => (
          <fieldset key={i} className="card" style={{ margin: '0 0 10px' }} id={`esl-line-${i}`}>
            <legend>{t('esl.expense', { n: i + 1 })}</legend>
            <div className="row">
              <label className="f">{t('esl.date')}<input type="date" dir="ltr" required max={p.today} value={l.date} onChange={(e) => set(i, 'date', e.target.value)} className="esl-date" /></label>
              <label className="f">{t('esl.amount')} ({p.currency})<input inputMode="decimal" dir="ltr" required value={l.amount} onChange={(e) => set(i, 'amount', e.target.value)} className="esl-amount" pattern="[0-9,]+(\.[0-9]{1,2})?" /></label>
            </div>
            <label className="f">{t('esl.reason')}<input required maxLength={200} value={l.reason} onChange={(e) => set(i, 'reason', e.target.value)} className="esl-reason" /></label>
            <div className="row">
              <label className="f">{t('esl.category')}
                <select required value={l.accountId} onChange={(e) => set(i, 'accountId', e.target.value)} className="esl-cat">
                  <option value="">—</option>
                  {p.categories.map((c) => <option key={c.id} value={c.id}>{local(c)}</option>)}
                </select>
              </label>
              {p.costCentres.length > 0 && (
                <label className="f">{t('esl.costCentre')}
                  <select value={l.costCentreId} onChange={(e) => set(i, 'costCentreId', e.target.value)} className="esl-cc">
                    <option value="">—</option>
                    {p.costCentres.map((c) => <option key={c.id} value={c.id}>{local(c)}</option>)}
                  </select>
                </label>)}
            </div>
            {lines.length > 1 && <button type="button" className="b small" onClick={() => setLines(lines.filter((_, j) => j !== i))}>{t('esl.removeLine')}</button>}
          </fieldset>))}
        {lines.length < 30 && <button type="button" className="b" id="esl-add" onClick={() => setLines([...lines, blank(p.today)])}>{t('esl.addLine')}</button>}
        <label className="f">{t('esl.receipt')}<input key={fileKey} type="file" id="esl-file" accept="application/pdf,image/png,image/jpeg,image/webp" onChange={(e) => readFile(e.target.files?.[0])} /></label>
        <label className="f">{t('esl.note')}<input maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} id="esl-note" /></label>
        <p><b>{t('esl.total')}: <span dir="ltr" id="esl-total">{fmt(fromMinor(total))} {p.currency}</span></b></p>
        <button className="b p" type="submit" id="esl-send" disabled={busy}>{t('esl.sendClaim')}</button>
      </form>
      {msg.ok && <div className="notice" id="esl-ok">{msg.ok}</div>}
      {msg.bad && <div className="notice bad" role="alert" id="esl-bad">{msg.bad}</div>}
      <h2>{t('esl.myClaims')}</h2>
      {p.claims.length === 0 ? <p className="muted">{t('esl.noClaims')}</p> : (
        <ul id="esl-claims" style={{ listStyle: 'none', padding: 0 }}>
          {p.claims.map((c) => (
            <li key={c.id} className="card" style={{ margin: '0 0 8px' }}>
              <b dir="ltr">{fmt(c.total)} {p.currency}</b> · <span dir="ltr">{c.date}</span><br />
              {t(`esl.st.${c.status}` as Key)}{c.status === 'converted' && c.claimStatus && has(`esl.cs.${c.claimStatus}`) ? ` · ${t(`esl.cs.${c.claimStatus}` as Key)}` : ''}
              {c.status === 'declined' && c.declineReason && <div className="muted small">{t('esl.because', { why: c.declineReason })}</div>}
            </li>))}
        </ul>)}
    </>
  );
}

function LeaveTab({ token, p, reload }: { token: string; p: Page; reload: () => void }) {
  const { t, has } = useI18n();
  const [from, setFrom] = useState(p.today), [to, setTo] = useState(p.today), [reason, setReason] = useState('');
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  const [busy, setBusy] = useState(false);
  const run = async (path: string, body: unknown, ok: string, after?: () => void) => {
    setBusy(true); setMsg({});
    try { await api(path, { body }); setMsg({ ok }); after?.(); reload(); } catch (e) { setMsg({ bad: errorText(t, has, e) }); } finally { setBusy(false); }
  };
  const b = p.balance;
  const cell = (k: Key, v: number) => <div className="card" style={{ margin: 0, minWidth: 110, flex: 1 }}><div className="muted small">{t(k)}</div><b dir="ltr" style={{ fontSize: '1.3em' }}>{v}</b></div>;
  return (
    <>
      <h2>{t('esl.balance')}</h2>
      <div id="esl-balance" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
        {cell('esl.left', b.balance)}{cell('esl.earned', b.earned)}{b.opening !== 0 && cell('esl.opening', b.opening)}{cell('esl.taken', b.taken)}{cell('esl.perYear', b.perYear)}
      </div>
      <form id="esl-leave-form" onSubmit={(e) => { e.preventDefault(); if (e.currentTarget.reportValidity()) void run(`/api/public/employee/${token}/leave`, { startDate: from, endDate: to, reason }, t('esl.leaveSent'), () => setReason('')); }}>
        <h2>{t('esl.askLeave')}</h2>
        <div className="row">
          <label className="f">{t('esl.from')}<input type="date" dir="ltr" required value={from} id="esl-from" onChange={(e) => { setFrom(e.target.value); if (to < e.target.value) setTo(e.target.value); }} /></label>
          <label className="f">{t('esl.to')}<input type="date" dir="ltr" required min={from} value={to} id="esl-to" onChange={(e) => setTo(e.target.value)} /></label>
        </div>
        <label className="f">{t('esl.leaveReason')}<input maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} id="esl-lreason" /></label>
        <button className="b p" type="submit" id="esl-leave-send" disabled={busy}>{t('esl.sendLeave')}</button>
      </form>
      {msg.ok && <div className="notice" id="esl-lok">{msg.ok}</div>}
      {msg.bad && <div className="notice bad" role="alert" id="esl-lbad">{msg.bad}</div>}
      <h2>{t('esl.myLeave')}</h2>
      {p.leave.length === 0 ? <p className="muted">{t('esl.noLeave')}</p> : (
        <ul id="esl-leaves" style={{ listStyle: 'none', padding: 0 }}>
          {p.leave.map((x) => (
            <li key={x.id} className="card" style={{ margin: '0 0 8px' }}>
              <span dir="ltr">{x.start} → {x.end}</span> · {t('esl.days', { n: x.days })}<br />
              {has(`hr.kind.${(x as { kind?: string }).kind}`) ? `${t(`hr.kind.${(x as { kind?: string }).kind}` as Key)} · ` : ''}{t(`esl.lv.${x.status}` as Key)}
              {x.reason && <div className="muted small">{x.reason}</div>}
              {x.status === 'requested' && <button className="b small" disabled={busy} onClick={() => void run(`/api/public/employee/${token}/leave/${x.id}/cancel`, {}, t('esl.cancelled'))}>{t('esl.cancel')}</button>}
            </li>))}
        </ul>)}
    </>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  const { t } = useI18n();
  return (
    <main style={{ maxWidth: 720, margin: '0 auto', padding: 16 }}>
      <header className="pub-head"><span className="pub-brand"><NusuhMark size={36} /><b>{t('app.name')}</b></span><span className="actions"><TopControls /></span></header>
      {children}
    </main>
  );
}
