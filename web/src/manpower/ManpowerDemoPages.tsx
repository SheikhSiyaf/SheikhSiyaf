// Manpower rental: the screens that exist only in the demo for now (timesheets and approval, payroll and invoice outputs, advance salary, charges,
// reports). They run on the demo's sample data and are marked "Demo preview". The live software gets them step by step.
import { useState, type FormEvent, type ReactNode } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { ErrorNote, Loading, errorText } from '../ui.tsx';

const prevMonth = () => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
const val = (e: FormEvent<HTMLFormElement>, name: string) => String(new FormData(e.currentTarget).get(name) ?? '');
const base = (b: CompanyBooks) => `/api/companies/${b.company.id}/manpower`;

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
const IS_DEMO = import.meta.env.VITE_DEMO === '1';
function Preview({ children }: { children?: ReactNode }) {
  const { t } = useI18n();
  if (!IS_DEMO) return null;
  return <div className="notice" id="mp-preview-note"><b>{t('mpd.preview')}</b> {t('mpd.previewText')} {children}</div>;
}
function MonthPick({ month, set }: { month: string; set: (m: string) => void }) {
  const { t } = useI18n();
  return <label className="f" style={{ maxWidth: 220 }}>{t('mpd.month')}<input type="month" value={month} onChange={(e) => e.target.value && set(e.target.value)} dir="ltr" /></label>;
}
const Stat = ({ id, label, value, warn }: { id?: string; label: string; value: ReactNode; warn?: boolean }) => (
  <div className="card" style={{ flex: '1 1 150px', margin: 0 }} id={id}><div className="muted small">{label}</div><div style={{ fontSize: 22, fontWeight: 700, color: warn ? '#b42318' : undefined }} dir="ltr">{value}</div></div>);
const ST: Record<string, string> = { draft: 'mpd.st.draft', submitted: 'mpd.st.submitted', customer_approved: 'mpd.st.customer_approved', internally_approved: 'mpd.st.internally_approved', locked: 'mpd.st.locked', disputed: 'mpd.st.disputed' };

// ------------------------------------------------------------------ overview
interface Overview { month: string; placed: number; bench: number; workers: number; timesheets: Record<string, number>; approvedHours: string; unbilled: string; invoiceDrafts: number; invoicesPosted: number; billed: string; payrollNet: string; advancesOpen: string; advancesWaiting: number; deductionWarnings: number }
export function MpOverview({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const [month, setMonth] = useState(prevMonth());
  const o = useApi<Overview>(`${base(books)}/overview?month=${month}`);
  if (o.error) return <ErrorNote error={o.error} onRetry={o.reload} />;
  if (!o.data) return <Loading />;
  const d = o.data, ts = d.timesheets;
  return (
    <>
      <Preview />
      <MonthPick month={month} set={setMonth} />
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, margin: '10px 0' }} id="mp-overview">
        <Stat id="mp-k-placed" label={t('mpd.k.placed')} value={`${d.placed} / ${d.workers}`} />
        <Stat label={t('mpd.k.bench')} value={d.bench} />
        <Stat label={t('mpd.k.hours')} value={d.approvedHours} />
        <Stat id="mp-k-billed" label={t('mpd.k.billed')} value={d.billed} />
        <Stat label={t('mpd.k.unbilled')} value={d.unbilled} />
        <Stat label={t('mpd.k.payroll')} value={d.payrollNet} />
        <Stat label={t('mpd.k.advances')} value={d.advancesOpen} />
        <Stat label={t('mpd.k.warn')} value={d.deductionWarnings} warn={d.deductionWarnings > 0} />
      </div>
      <div className="card">
        <h3>{t('mpd.flow')}</h3>
        <table className="stack"><thead><tr>{Object.keys(ST).map((k) => <th key={k}>{t(ST[k] as Key)}</th>)}</tr></thead><tbody><tr>{Object.keys(ST).map((k) => <td key={k} dir="ltr">{ts[k] ?? 0}</td>)}</tr></tbody></table>
        <p className="muted">{t('mpd.flowText')}</p>
        <p>{t('mpd.waiting', { n: d.advancesWaiting })} · {t('mpd.drafts', { n: d.invoiceDrafts })} · {t('mpd.postedCount', { n: d.invoicesPosted })}</p>
      </div>
    </>
  );
}

// ------------------------------------------------------------------ what approval or re-opening did (live)
interface LiveOutputs { payroll: string; invoices: { documentId: string | null; customer: string; from: string; to: string }[]; credits: { documentId: string }[]; autoPost: { ok: boolean; message?: string }[] }
function describeOutputs(t: (k: Key, p?: Record<string, string | number>) => string, act: string, o: LiveOutputs): string {
  const parts = [t(act === 'approve' ? 'mpd.o.done.approved' : 'mpd.o.done.reopened')];
  if (o.payroll && o.payroll !== 'none') parts.push(t(`mpd.o.pay.${o.payroll}` as Key));
  if (act === 'approve' && o.invoices.length) parts.push(t('mpd.o.done.invoices', { n: o.invoices.length }));
  if (o.credits.length) parts.push(t('mpd.o.done.credit', { n: o.credits.length }));
  for (const a of o.autoPost) parts.push(a.ok ? t('mpd.o.done.posted') : t('mpd.o.done.notPosted'));
  return parts.join(' ');
}

// ------------------------------------------------------------------ timesheets
interface TsRow { id: string; month: string; contractId?: string; worker: string; customer: string; contract: string; role: string; status: string; regular: number; overtime: number; restDay: number; holiday: number; absent: number; sick: number; warnings: number; cutOff: number }
interface Grid { month: string; days: string[]; rows: (TsRow & { cells: Record<string, { type: string; hours: number }> })[] }
interface TsDetail extends Omit<TsRow, 'warnings'> {
  openWarnings?: number; rows: { date: string; type: string; hours: number }[]; reasons: Record<string, string>; events: { at: string; by: string; text: string; action?: string; note?: string | null }[]; warnings: { date: string; message: string }[];
  customerApproval: { by: string; on: string; stamp: boolean } | null; disputed: { date: string; note: string }[]; billPeriods: { payrollMonth: string; from: string; to: string; days: number }[]; linkDays: number; invoice: { key: string; number: string; status: string; supplyFrom: string; supplyTo: string }[] }
const CODE: Record<string, string> = { regular: '', overtime: 'OT', rest_day: 'R', holiday: 'H', sick: 'S', paid_leave: 'L', unpaid_leave: 'U', absent: 'A' };
const TYPES = ['regular', 'overtime', 'rest_day', 'holiday', 'sick', 'paid_leave', 'unpaid_leave', 'absent'];
export function MpTimesheets({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const [month, setMonth] = useState(prevMonth());
  const [open, setOpen] = useState<string | null>(null);
  const g = useApi<Grid>(`${base(books)}/timesheet-grid?month=${month}`);
  if (g.error) return <ErrorNote error={g.error} onRetry={g.reload} />;
  if (!g.data) return <Loading />;
  const hrs = (n: number) => (n / 100).toFixed(0);
  return (
    <>
      <Preview />
      <MonthPick month={month} set={setMonth} />
      <MonthTools books={books} month={month} onDone={g.reload} />
      <div className="card">
        <h3>{t('mpd.grid')}</h3>
        <p className="muted small">{t('mpd.gridKey')}</p>
        <div className="wrap" id="mp-grid"><table style={{ fontSize: 11, borderCollapse: 'collapse' }}>
          <thead><tr><th>{t('mp.worker')}</th><th>{t('mp.status')}</th>{g.data.days.map((d) => <th key={d} style={{ padding: '2px 3px' }} dir="ltr">{d.slice(8)}</th>)}</tr></thead>
          <tbody>{g.data.rows.map((r) => (
            <tr key={r.id} id={`mp-ts-${r.id}`} onClick={() => setOpen(open === r.id ? null : r.id)} style={{ cursor: 'pointer', background: open === r.id ? '#e6f4f1' : undefined }}>
              <td style={{ whiteSpace: 'nowrap' }}>{r.worker}<div className="muted small">{r.contract}</div></td><td style={{ whiteSpace: 'nowrap' }}>{t(ST[r.status] as Key)}{r.warnings > 0 ? ' ⚠' : ''}</td>
              {g.data!.days.map((d) => { const c = r.cells[d]; return <td key={d} style={{ padding: '2px 3px', textAlign: 'center', minWidth: 22, background: !c ? '#f3f4f6' : c.type === 'regular' && c.hours > 800 ? '#fff4d6' : c.type === 'absent' ? '#fde2e0' : c.type === 'sick' ? '#e8eefc' : c.type === 'rest_day' || c.type === 'holiday' ? '#e3f6e8' : undefined }} dir="ltr">{c ? `${hrs(c.hours)}${CODE[c.type] ?? ''}` : ''}</td>; })}
            </tr>))}</tbody></table></div>
      </div>
      {open && <TsPanel id={open} books={books} onChange={g.reload} />}
    </>
  );
}
function MonthTools({ books, month, onDone }: { books: CompanyBooks; month: string; onDone: () => void }) {
  const { t } = useI18n();
  const { run, busy, note } = useAction();
  const [csv, setCsv] = useState('');
  const [errs, setErrs] = useState<{ line: number; message: string }[]>([]);
  return (
    <div className="card" id="mp-month-tools">
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <button className="b p" id="mp-create-month" disabled={busy} onClick={() => void run(async () => { const r = await api<{ created: number }>(`${base(books)}/timesheets/create-month`, { body: { month } }); setErrs([]); (window as unknown as { __mpCreated?: number }).__mpCreated = r.created; }, t('mpd.monthMade'), onDone)}>{t('mpd.createMonth')}</button>
        <span className="muted small">{t('mpd.createMonthHelp')}</span>
      </div>
      <details style={{ marginTop: 8 }}><summary>{t('mpd.importCsv')}</summary>
        <p className="muted small">{t('mpd.importHelp')}</p>
        <textarea id="mp-csv" rows={5} value={csv} onChange={(e) => setCsv(e.target.value)} dir="ltr" style={{ width: '100%' }} placeholder={'W-001,2026-11-02,regular,8\nW-001,2026-11-03,overtime,3,Customer asked'} />
        <button className="b" id="mp-csv-go" disabled={busy || !csv.trim()} onClick={() => void run(async () => { const r = await api<{ lines: number; errors: { line: number; message: string }[] }>(`${base(books)}/timesheets/import`, { body: { month, text: csv } }); setErrs(r.errors); if (!r.errors.length) { setCsv(''); onDone(); } }, undefined)}>{t('mpd.importGo')}</button>
        {errs.length > 0 && <ul className="notice bad" id="mp-csv-errors">{errs.map((e) => <li key={e.line}>{t('mpd.importLine', { n: e.line })}: {e.message}</li>)}</ul>}
      </details>
      {note}
    </div>
  );
}

function TsPanel({ id, books, onChange }: { id: string; books: CompanyBooks; onChange: () => void }) {
  const { t, has } = useI18n();
  void books;
  const d = useApi<TsDetail>(`/api/manpower-timesheets/${id}`);
  const { run, busy, note } = useAction();
  const [day, setDay] = useState<{ date: string; type: string; hours: string }>({ date: '', type: 'regular', hours: '8' });
  const [who, setWho] = useState('');
  const [why, setWhy] = useState('');
  const [info, setInfo] = useState('');
  if (!d.data) return <Loading />;
  const x = d.data, reload = () => { d.reload(); onChange(); };
  const step = (act: string, body: Record<string, unknown> = {}, ok?: string) => void run(async () => {
    const r = await api<{ outputs?: LiveOutputs | null }>(`/api/manpower-timesheets/${id}/${act}`, { body });
    setInfo(r.outputs ? describeOutputs(t, act, r.outputs) : (ok ?? t('mp.saved')));
  }, undefined, reload);
  const editable = ['draft', 'submitted', 'disputed'].includes(x.status);
  return (
    <div className="card" id="mp-ts-panel">
      <h3>{x.worker} · {x.customer} · {x.contract} · {t(ST[x.status] as Key)}</h3>
      <p className="muted small">{x.billPeriods.map((p) => `${p.from} → ${p.to}: ${p.days} ${t('mpd.days')}`).join(' · ')}</p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, margin: '6px 0', alignItems: 'end' }}>
        {['draft', 'disputed'].includes(x.status) && <button className="b p" disabled={busy} id="mp-act-submit" onClick={() => step('submit', {}, t('mpd.done.submit'))}>{t('mpd.a.submit')}</button>}
        {x.status === 'submitted' && <>
          <label className="f" style={{ margin: 0 }}>{t('mpd.signer')}<input value={who} onChange={(e) => setWho(e.target.value)} id="mp-signer" /></label>
          <button className="b" disabled={busy} id="mp-act-customer" onClick={() => step('customer', { decision: 'approve', name: who }, t('mpd.done.customer'))}>{t('mpd.a.customer')}</button>
          <button className="b" disabled={busy} id="mp-act-dispute" onClick={() => step('customer', { decision: 'dispute', name: who, note: why }, t('mpd.done.dispute'))}>{t('mpd.a.disputeRecord')}</button></>}
        {['submitted', 'customer_approved'].includes(x.status) && <button className="b p" disabled={busy} id="mp-act-approve" onClick={() => step('approve', { reason: why }, t(IS_DEMO ? 'mpd.done.approve' : 'mpd.done.approveLive'))}>{t('mpd.a.approve')}</button>}
        {x.status === 'internally_approved' && <button className="b" disabled={busy} onClick={() => step('lock', {}, t('mpd.done.lock'))}>{t('mpd.a.lock')}</button>}
        {x.status !== 'draft' && x.status !== 'locked' && <button className="b" disabled={busy} id="mp-act-reopen" onClick={() => step('reopen', { reason: why }, t('mpd.done.reopen'))}>{x.status === 'submitted' ? t('mpd.a.withdraw') : t('mpd.a.reopen')}</button>}
        {['submitted', 'customer_approved', 'internally_approved'].includes(x.status) && <label className="f" style={{ margin: 0, flex: '1 1 220px' }}>{t('mpd.why')}<input value={why} onChange={(e) => setWhy(e.target.value)} id="mp-why" /></label>}
      </div>
      {note}
      {info && <div className="notice" id="mp-outputs-info">{info}</div>}
      {x.warnings.length > 0 && <div className="notice bad">{t('mpd.legal')}: {x.warnings.map((w) => w.date).join(', ')}</div>}
      <div className="grid2">
        <div><b>{t('mpd.hours')}</b><table className="stack"><tbody>
          {([['regular', x.regular], ['overtime', x.overtime], ['restDay', x.restDay], ['holiday', x.holiday], ['absent', x.absent], ['sick', x.sick]] as [string, number][]).map(([k, v]) => <tr key={k}><td>{t(`mpd.b.${k}` as Key)}</td><td dir="ltr">{(v / 100).toFixed(2)}</td></tr>)}</tbody></table></div>
        <div><b>{t('mpd.trail')}</b><ul className="small" id="mp-trail">{x.events.map((e, i) => <li key={i}><span dir="ltr">{e.at}</span> · {e.by}: {has(`mpd.ev.${e.action}`) ? t(`mpd.ev.${e.action}` as Key) : e.text}{e.note ? ` (${e.note})` : ''}</li>)}</ul>
          {x.customerApproval && <p className="small">{t('mpd.signedBy', { name: x.customerApproval.by, on: x.customerApproval.on })}{x.customerApproval.stamp ? ` · ${t('mpd.stamp')}` : ''}</p>}
          {x.invoice.length > 0 && <p className="small">{t('mpd.invoiceLinked')}: {x.invoice.map((i) => `${i.number} (${i.supplyFrom} → ${i.supplyTo})`).join(', ')}</p>}</div>
      </div>
      {editable && (
        <form className="grid2" onSubmit={(e) => { e.preventDefault(); void run(() => api(`/api/manpower-timesheets/${id}/day`, { body: { date: day.date, type: day.type, hours: day.hours, reason: val(e, 'reason') } }), t('mp.saved'), reload); }} id="mp-day-form">
          <label className="f">{t('mpd.date')}<input type="date" value={day.date} min={`${x.month}-01`} max={`${x.month}-31`} onChange={(e) => setDay({ ...day, date: e.target.value })} required dir="ltr" /></label>
          <label className="f">{t('mpd.type')}<select value={day.type} onChange={(e) => setDay({ ...day, type: e.target.value })}>{TYPES.map((k) => <option key={k} value={k}>{t(`mpd.type.${k}` as Key)}</option>)}</select></label>
          <label className="f">{t('mpd.hoursField')}<input value={day.hours} onChange={(e) => setDay({ ...day, hours: e.target.value })} dir="ltr" inputMode="decimal" /></label>
          <label className="f">{t('mpd.reason')}<input name="reason" /></label>
          <div><button className="b" disabled={busy}>{t('mpd.setDay')}</button></div>
        </form>)}
      {editable && (
        <form className="grid2" id="mp-bulk-form" onSubmit={(e) => { e.preventDefault(); void run(() => api(`/api/manpower-timesheets/${id}/bulk`, { body: { from: val(e, 'from'), to: val(e, 'to'), hours: val(e, 'hours') || 8 } }), t('mp.saved'), reload); }}>
          <label className="f">{t('mp.from')}<input name="from" type="date" dir="ltr" required /></label><label className="f">{t('mp.to')}<input name="to" type="date" dir="ltr" required /></label>
          <label className="f">{t('mpd.hoursField')}<input name="hours" defaultValue="8" dir="ltr" /></label><div><button className="b" disabled={busy}>{t('mpd.bulk')}</button></div>
        </form>)}
    </div>
  );
}

// ------------------------------------------------------------------ approval queue and the customer's approval page
export function MpApprovals({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const [month, setMonth] = useState(prevMonth());
  const list = useApi<TsRow[]>(`${base(books)}/timesheets?month=${month}`);
  const [link, setLink] = useState<string | null>(null);
  const { run, busy, note } = useAction();
  if (list.error) return <ErrorNote error={list.error} onRetry={list.reload} />;
  if (!list.data) return <Loading />;
  const queue = list.data.filter((r) => ['submitted', 'customer_approved', 'disputed'].includes(r.status));
  const contracts = [...new Map(list.data.map((r) => [r.contractId ?? r.contract, r])).values()];
  const forLink = link ? list.data.filter((r) => r.contract === link && r.status === 'submitted') : [];
  return (
    <>
      <Preview />
      <MonthPick month={month} set={setMonth} />
      <div className="card">
        <h3>{t('mpd.queue')}</h3>
        {queue.length === 0 ? <p className="muted">{t('mpd.queueEmpty')}</p> : (
          <div className="wrap"><table className="stack" id="mp-queue"><thead><tr><th>{t('mp.worker')}</th><th>{t('mp.customer')}</th><th>{t('mp.contract')}</th><th>{t('mp.status')}</th><th>{t('mpd.b.regular')}</th><th>{t('mpd.b.overtime')}</th><th /></tr></thead>
            <tbody>{queue.map((r) => (<tr key={r.id}><td>{r.worker}</td><td>{r.customer}</td><td>{r.contract}</td><td>{t(ST[r.status] as Key)}</td><td dir="ltr">{(r.regular / 100).toFixed(2)}</td><td dir="ltr">{(r.overtime / 100).toFixed(2)}</td>
              <td>{r.status === 'customer_approved' && <button className="b small" disabled={busy} onClick={() => void run(() => api(`/api/manpower-timesheets/${r.id}/approve`, { body: {} }), t(IS_DEMO ? 'mpd.done.approve' : 'mpd.done.approveLive'), list.reload)}>{t('mpd.a.approve')}</button>}</td></tr>))}</tbody></table></div>)}
        {note}
      </div>
      <div className="card" id="mp-customer-page">
        <h3>{t('mpd.custPage')}</h3>
        <p className="muted">{t('mpd.custText', { n: 14 })}</p>
        <LinkMaker contracts={contracts.map((c) => ({ id: c.contractId ?? '', number: c.contract, customer: c.customer }))} month={month} />
        {IS_DEMO && <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>{contracts.map((c) => <button key={c.contract} className={link === c.contract ? 'b p' : 'b'} onClick={() => setLink(c.contract)}>{c.contract} · {c.customer}</button>)}</div>}
        {IS_DEMO && link && <CustomerApproval contract={link} rows={forLink} onDone={list.reload} />}
      </div>
    </>
  );
}
function LinkMaker({ contracts, month }: { contracts: { id: string; number: string; customer: string }[]; month: string }) {
  const { t } = useI18n();
  const { run, busy, note } = useAction();
  const [made, setMade] = useState<{ number: string; url: string; expiresAt: string } | null>(null);
  return (
    <div id="mp-link-maker">
      <b>{t('mpd.linkTitle')}</b>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', margin: '6px 0' }}>
        {contracts.map((c) => <button key={c.id} className="b" disabled={busy} id={`mp-link-${c.number}`} onClick={() => void run(async () => {
          const r = await api<{ path: string; expiresAt: string }>(`/api/manpower-contracts/${c.id}/approval-links`, { body: { month } });
          setMade({ number: c.number, url: `${window.location.origin}${r.path}`, expiresAt: r.expiresAt });
        })}>{c.number} · {c.customer}</button>)}
      </div>
      {made && <div className="notice" id="mp-link-made"><b>{made.number}</b>: <input readOnly value={made.url} dir="ltr" style={{ width: '70%' }} onFocus={(e) => e.currentTarget.select()} id="mp-link-url" /> {t('mpd.linkValid', { on: made.expiresAt.slice(0, 10) })}<div className="muted small">{t('mpd.linkNote')}</div></div>}
      {note}
    </div>
  );
}
function CustomerApproval({ contract, rows, onDone }: { contract: string; rows: TsRow[]; onDone: () => void }) {
  const { t } = useI18n();
  const { run, busy, note } = useAction();
  const [pick, setPick] = useState<Record<string, boolean>>({});
  const decide = (decision: 'approve' | 'dispute') => (e: FormEvent<HTMLFormElement>) => e.preventDefault();
  void decide;
  const go = (decision: 'approve' | 'dispute', name: string, stamp: boolean) => void run(async () => { for (const r of rows.filter((x) => pick[x.id])) await api(`/api/manpower-timesheets/${r.id}/customer`, { body: { decision, name, stamp, note: 'Hours do not match the gate log', days: [] } }); }, t(decision === 'approve' ? 'mpd.done.customer' : 'mpd.done.dispute'), onDone);
  return (
    <div style={{ border: '2px dashed #99b', padding: 12, marginTop: 10, borderRadius: 8 }} id="mp-link-page">
      <p className="small muted">{t('mpd.linkLook')} <code dir="ltr">https://app.nusuhbooks.com/approve/{contract.toLowerCase()}-x7k2…</code> · {t('mpd.noLogin')}</p>
      {rows.length === 0 ? <p>{t('mpd.nothingToApprove')}</p> : (
        <>
          <table className="stack"><tbody>{rows.map((r) => <tr key={r.id}><td><input type="checkbox" checked={!!pick[r.id]} onChange={(e) => setPick({ ...pick, [r.id]: e.target.checked })} aria-label={r.worker} /></td><td>{r.worker}</td><td>{r.role}</td><td dir="ltr">{(r.regular / 100).toFixed(2)} + {(r.overtime / 100).toFixed(2)} OT</td></tr>)}</tbody></table>
          <form className="grid2" onSubmit={(e) => { e.preventDefault(); go('approve', val(e, 'name'), new FormData(e.currentTarget).get('stamp') === 'on'); }}>
            <label className="f">{t('mpd.yourName')}<input name="name" required /></label><label className="f check"><input name="stamp" type="checkbox" /> {t('mpd.addStamp')}</label>
            <div style={{ display: 'flex', gap: 8 }}><button className="b p" disabled={busy || !Object.values(pick).some(Boolean)} id="mp-link-approve">{t('mpd.custApprove')}</button>
              <button type="button" className="b" disabled={busy || !Object.values(pick).some(Boolean)} onClick={() => go('dispute', 'Customer representative', false)}>{t('mpd.custDispute')}</button></div>
          </form>
        </>)}
      {note}
    </div>
  );
}

// ------------------------------------------------------------------ the two outputs: payroll input and invoices
interface PayRow { tsId: string; worker: string; customer: string; role: string; regular: number; overtime: number; restDay: number; holiday: number; absenceDays: number; basic: string; allowances: string; extra: string; gross: string; absence: string; insuranceEmployee: string; insuranceEmployer: string; advance: string; net: string; deductionPct: number; warn: boolean; eosAccrual: string; leaveAccrual: string; adjustment: string }
interface Inv { key: string; number: string; status: 'draft' | 'posted'; customer: string; contractNumber: string; reference: string | null; supplyFrom: string; supplyTo: string; dueOn: string; lines: { worker: string; role: string; label: string; kind: string; hours: string; rate: string; amount: string }[]; charges: { description: string; net: string }[]; subtotal: string; vat: string; total: string; retention: string; creditNote: string | null }
export function MpOutputs({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const [month, setMonth] = useState(prevMonth());
  const [tab, setTab] = useState<'payroll' | 'invoices'>('invoices');
  const pay = useApi<{ rows: PayRow[]; adjustments: { worker: string; amount: string; note: string }[] }>(`${base(books)}/outputs/payroll?month=${month}`);
  const inv = useApi<{ invoices: Inv[]; credits: { number: string; customerName: string; total: string; reason: string; on: string }[] }>(`${base(books)}/outputs/invoices?month=${month}`);
  const { run, busy, note } = useAction();
  if (pay.error || inv.error) return <ErrorNote error={pay.error ?? inv.error} onRetry={() => { pay.reload(); inv.reload(); }} />;
  if (!pay.data || !inv.data) return <Loading />;
  return (
    <>
      <Preview>{t('mpd.outputsNote')}</Preview>
      <MonthPick month={month} set={setMonth} />
      <div style={{ display: 'flex', gap: 8, margin: '8px 0' }}><button className={tab === 'invoices' ? 'b p' : 'b'} onClick={() => setTab('invoices')}>{t('mpd.tab.invoices')}</button><button className={tab === 'payroll' ? 'b p' : 'b'} onClick={() => setTab('payroll')} id="mp-tab-payroll">{t('mpd.tab.payroll')}</button></div>
      {tab === 'payroll' && (
        <div className="card" id="mp-payroll"><h3>{t('mpd.payrollInput')}</h3><p className="muted small">{t('mpd.payrollNote')}</p>
          <div className="wrap"><table className="stack" style={{ fontSize: 12 }}><thead><tr><th>{t('mp.worker')}</th><th>{t('mpd.b.regular')}</th><th>{t('mpd.b.overtime')}</th><th>{t('mpd.b.restDay')}</th><th>{t('mpd.absDays')}</th><th>{t('mpd.gross')}</th><th>{t('mpd.gosi')}</th><th>{t('mpd.advance')}</th><th>{t('mpd.net')}</th><th>{t('mpd.dedPct')}</th></tr></thead>
            <tbody>{pay.data.rows.map((r) => (<tr key={r.tsId} style={r.warn ? { background: '#fde2e0' } : undefined}><td>{r.worker}<div className="muted small">{r.customer}</div></td><td dir="ltr">{(r.regular / 100).toFixed(2)}</td><td dir="ltr">{(r.overtime / 100).toFixed(2)}</td><td dir="ltr">{((r.restDay + r.holiday) / 100).toFixed(2)}</td>
              <td dir="ltr">{r.absenceDays}</td><td dir="ltr">{r.gross}</td><td dir="ltr">{r.insuranceEmployee}</td><td dir="ltr">{r.advance}</td><td dir="ltr"><b>{r.net}</b></td><td dir="ltr">{r.deductionPct.toFixed(1)}%{r.warn ? ' ⚠' : ''}</td></tr>))}</tbody></table></div>
          <p className="small">{t('mpd.accrualNote')}</p>
          <table className="stack small"><thead><tr><th>{t('mp.worker')}</th><th>{t('mpd.eos')}</th><th>{t('mpd.leave')}</th><th>{t('mpd.employerGosi')}</th></tr></thead><tbody>{pay.data.rows.slice(0, 8).map((r) => <tr key={r.tsId}><td>{r.worker}</td><td dir="ltr">{r.eosAccrual}</td><td dir="ltr">{r.leaveAccrual}</td><td dir="ltr">{r.insuranceEmployer}</td></tr>)}</tbody></table>
          {pay.data.adjustments.length > 0 && <div className="notice">{t('mpd.adjust')}: {pay.data.adjustments.map((a) => `${a.worker} ${a.amount}`).join('; ')}</div>}
          <p className="muted small">{t('mpd.journalPay')}</p></div>)}
      {tab === 'invoices' && (
        <>
          {inv.data.invoices.length === 0 && <p className="muted">{t('mpd.noInvoices')}</p>}
          {inv.data.invoices.map((i) => (
            <div className="card" key={i.key} id={`mp-inv-${i.contractNumber}-${i.supplyFrom}`}>
              <h3>{i.number} · {i.customer} <span className="muted small">({i.status === 'draft' ? t('mpd.draft') : t('mpd.postedLabel')})</span></h3>
              <p className="small">{t('mpd.supply')}: <span dir="ltr">{i.supplyFrom} → {i.supplyTo}</span> · {t('mpd.contractRef')}: {i.contractNumber}{i.reference ? ` · ${i.reference}` : ''} · {t('mpd.due')}: <span dir="ltr">{i.dueOn}</span></p>
              <div className="wrap"><table className="stack" style={{ fontSize: 12 }}><thead><tr><th>{t('mp.worker')}</th><th>{t('mp.role')}</th><th>{t('mpd.item')}</th><th>{t('mpd.hoursField')}</th><th>{t('mp.rate')}</th><th>{t('mpd.net')}</th></tr></thead>
                <tbody>{i.lines.map((l, n) => <tr key={n}><td>{l.worker}</td><td>{l.role}</td><td>{t(`mpd.li.${l.kind}` as Key)}</td><td dir="ltr">{l.hours}</td><td dir="ltr">{l.rate}</td><td dir="ltr">{l.amount}</td></tr>)}
                  {i.charges.map((c, n) => <tr key={`c${n}`}><td colSpan={5}>{c.description}</td><td dir="ltr">{c.net}</td></tr>)}</tbody></table></div>
              <table className="stack" style={{ maxWidth: 360, marginInlineStart: 'auto' }}><tbody><tr><td>{t('mpd.subtotal')}</td><td dir="ltr">{i.subtotal}</td></tr><tr><td>{t('mpd.vat')}</td><td dir="ltr">{i.vat}</td></tr><tr><td><b>{t('mpd.total')}</b></td><td dir="ltr"><b>{i.total}</b></td></tr>
                {Number(i.retention) > 0 && <tr><td>{t('mpd.retention')}</td><td dir="ltr">{i.retention}</td></tr>}</tbody></table>
              <p className="muted small">{t('mpd.journalInv', { retention: i.retention })}</p>
              {i.status === 'draft' ? <button className="b p" disabled={busy} onClick={() => void run(() => api(`/api/manpower-invoices/${encodeURIComponent(i.key)}/post`, { body: {} }), t('mpd.posted'), () => { inv.reload(); pay.reload(); })}>{t('mpd.post')}</button>
                : <span className="small">✓ {t('mpd.postedLabel')}{i.creditNote ? ` · ${t('mpd.creditNote')}: ${i.creditNote}` : ''}</span>}
            </div>))}
          {note}
          {inv.data.credits.length > 0 && <div className="card"><h3>{t('mpd.credits')}</h3><table className="stack"><tbody>{inv.data.credits.map((c) => <tr key={c.number}><td>{c.number}</td><td>{c.customerName}</td><td dir="ltr">{c.total}</td><td>{c.reason}</td></tr>)}</tbody></table></div>}
        </>)}
    </>
  );
}

// ------------------------------------------------------------------ advance salary
interface Adv { id: string; number: string; worker: string; workerId: string; requestedOn: string; amount: string; reason: string; status: string; approvedBy: string | null; paidOn: string | null; method: string | null; plan: { kind: string; value: string }; recovered: string; balance: string; wage: string; maxAllowed: string; consent: { name: string; on: string } | null; schedule: { month: string; amount: string }[]; hasFile?: boolean; fileName?: string | null; rejectionReason?: string | null }
export function MpAdvances({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const list = useApi<Adv[]>(`${base(books)}/advances`);
  const pick = useApi<{ workers: { id: string; name: string }[] }>(`${base(books)}/pick`);
  const { run, busy, note } = useAction();
  const [open, setOpen] = useState<string | null>(null);
  const [why, setWhy] = useState('');
  if (list.error) return <ErrorNote error={list.error} onRetry={list.reload} />;
  if (!list.data || !pick.data) return <Loading />;
  const act = (id: string, a: string, body: Record<string, unknown> = {}) => void run(() => api(`/api/manpower-advances/${id}/${a}`, { body: a === 'reject' ? { reason: why, ...body } : body }), t('mp.saved'), list.reload);
  const attach = (id: string, file: File | undefined) => {
    if (!file) return;
    void run(async () => {
      const data = await new Promise<string>((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1] ?? ''); r.onerror = () => no(r.error); r.readAsDataURL(file); });
      return api(`/api/manpower-advances/${id}/file`, { body: { fileName: file.name, data } });
    }, t('mp.saved'), list.reload);
  };
  return (
    <>
      <Preview />
      <div className="card"><h3>{t('mpd.advances')}</h3>
        <div className="wrap"><table className="stack" id="mp-advances"><thead><tr><th>{t('mpd.no')}</th><th>{t('mp.worker')}</th><th>{t('mpd.amount')}</th><th>{t('mpd.recovered')}</th><th>{t('mpd.balance')}</th><th>{t('mp.status')}</th><th /></tr></thead>
          <tbody>{list.data.map((a) => (<tr key={a.id}><td>{a.number}</td><td>{a.worker}</td><td dir="ltr">{a.amount}</td><td dir="ltr">{a.recovered}</td><td dir="ltr"><b>{a.balance}</b></td><td>{t(`mpd.as.${a.status}` as Key)}</td>
            <td style={{ whiteSpace: 'nowrap' }}>{a.status === 'requested' && <><button className="b small" disabled={busy} onClick={() => act(a.id, 'approve')}>{t('mpd.a.approveAdv')}</button> <button className="b small" disabled={busy} onClick={() => act(a.id, 'reject')}>{t('mpd.a.reject')}</button></>}
              {!IS_DEMO && ['requested', 'approved'].includes(a.status) && <label className="b small" style={{ cursor: 'pointer' }} title={a.hasFile ? t('mpd.a.fileOn') : t('mpd.a.fileOff')}>{a.hasFile ? '✔ ' : ''}{t('mpd.a.attach')}<input type="file" accept="application/pdf,image/png,image/jpeg" style={{ display: 'none' }} onChange={(e) => attach(a.id, e.target.files?.[0])} /></label>}
              {a.status === 'approved' && <><button className="b small p" disabled={busy} onClick={() => act(a.id, 'pay', { method: 'bank' })}>{t('mpd.a.payBank')}</button> <button className="b small" disabled={busy} onClick={() => act(a.id, 'pay', { method: 'cash' })}>{t('mpd.a.payCash')}</button></>}
              {a.status === 'paid' && <button className="b small" onClick={() => setOpen(open === a.id ? null : a.id)}>{t('mpd.schedule')}</button>}</td></tr>))}</tbody></table></div>
        <label className="f" style={{ maxWidth: 420 }}>{t('mpd.a.rejectWhy')}<input value={why} onChange={(e) => setWhy(e.target.value)} id="mp-reject-why" /></label>
        {note}
        {open && (() => { const a = list.data!.find((x) => x.id === open)!; return <div className="notice" id="mp-schedule"><b>{t('mpd.schedule')}: {a.worker}</b> · {t('mpd.plan')}: {a.plan.kind === 'fixed' ? `${a.plan.value} / ${t('mpd.month')}` : `${a.plan.value}% ${t('mpd.ofNet')}`} · {t('mpd.consent')}: {a.consent?.name} <span dir="ltr">({a.consent?.on})</span>
          <table className="stack"><tbody>{a.schedule.map((s2) => <tr key={s2.month}><td dir="ltr">{s2.month}</td><td dir="ltr">{s2.amount}</td></tr>)}</tbody></table><p className="muted small">{t('mpd.journalAdv')}</p></div>; })()}
      </div>
      <form className="card" id="mp-adv-form" onSubmit={(e) => { e.preventDefault(); const f = e.currentTarget; void run(() => api(`${base(books)}/advances`, { body: { workerId: val(e, 'workerId'), amount: val(e, 'amount'), reason: val(e, 'reason'), planKind: val(e, 'planKind'), planValue: val(e, 'planValue'), consentName: val(e, 'consent'), consentOn: val(e, 'consentOn') || undefined, overrideReason: val(e, 'override') } }), t('mp.saved'), () => { f.reset(); list.reload(); }); }}>
        <h3>{t('mpd.newAdvance')}</h3>
        <div className="grid2">
          <label className="f">{t('mp.worker')}<select name="workerId" required><option value="">—</option>{pick.data.workers.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select></label>
          <label className="f">{t('mpd.amount')}<input name="amount" required dir="ltr" inputMode="decimal" /></label>
          <label className="f">{t('mpd.reason')}<input name="reason" /></label>
          <label className="f">{t('mpd.plan')}<select name="planKind"><option value="fixed">{t('mpd.planFixed')}</option><option value="percent">{t('mpd.planPercent')}</option></select></label>
          <label className="f">{t('mpd.planValue')}<input name="planValue" dir="ltr" placeholder="500" /></label>
          <label className="f">{t('mpd.consentName')}<input name="consent" /></label>
          <label className="f">{t('mpd.consentOn')}<input name="consentOn" type="date" dir="ltr" /></label>
          <label className="f">{t('mpd.override')}<input name="override" /></label>
        </div>
        <p className="muted small">{t('mpd.advRules')}</p>
        <button className="b p" disabled={busy}>{t('mpd.request')}</button>
      </form>
    </>
  );
}

// ------------------------------------------------------------------ pass-through charges
interface Chg { id: string; contractNumber: string; customer: string; type: string; typeAr: string | null; description: string; worker: string | null; cost: string; markupPct: string; billed: string; why: string; month: string }
export function MpCharges({ books }: { books: CompanyBooks }) {
  const { t, lang } = useI18n();
  const list = useApi<Chg[]>(`${base(books)}/charges`);
  const types = useApi<{ code: string; name: string; nameAr: string | null; markupPct: string; billable: boolean }[]>(`${base(books)}/charge-types`);
  const contracts = useApi<{ id: string; number: string; customerName: string; passThrough: boolean }[]>(`${base(books)}/contracts`);
  const { run, busy, note } = useAction();
  if (list.error) return <ErrorNote error={list.error} onRetry={list.reload} />;
  if (!list.data || !types.data || !contracts.data) return <Loading />;
  return (
    <>
      <Preview />
      <div className="card"><h3>{t('mpd.charges')}</h3><p className="muted">{t('mpd.chargesText')}</p>
        <div className="wrap"><table className="stack" id="mp-charges"><thead><tr><th>{t('mp.contract')}</th><th>{t('mpd.item')}</th><th>{t('mp.worker')}</th><th>{t('mpd.cost')}</th><th>{t('mpd.markup')}</th><th>{t('mpd.billedToCustomer')}</th>{!IS_DEMO && <th />}</tr></thead>
          <tbody>{list.data.map((c) => <tr key={c.id}><td>{c.contractNumber}</td><td>{lang === 'ar' && c.typeAr ? c.typeAr : c.type}{c.description ? ` · ${c.description}` : ''}</td><td>{c.worker ?? '—'}</td><td dir="ltr">{c.cost}</td><td dir="ltr">{c.markupPct}%</td>
            <td dir="ltr">{c.why === 'billed' ? c.billed : t(`mpd.why.${c.why}` as Key)}</td>{!IS_DEMO && <td style={{ whiteSpace: 'nowrap' }}>{c.why === 'open' && <><button className="b small p" disabled={busy} onClick={() => void run(() => api(`/api/manpower-charges/${c.id}/bill`, { body: {} }), t('mp.saved'), list.reload)}>{t('mpd.a.bill')}</button> <button className="b small" disabled={busy} onClick={() => void run(() => api(`/api/manpower-charges/${c.id}/cancel`, { body: {} }), t('mp.saved'), list.reload)}>{t('mpd.a.cancelCharge')}</button></>}</td>}</tr>)}</tbody></table></div></div>
      <form className="card" onSubmit={(e) => { e.preventDefault(); const f = e.currentTarget; void run(() => api(`${base(books)}/charges`, { body: { contractId: val(e, 'contractId'), typeCode: val(e, 'typeCode'), cost: val(e, 'cost'), description: val(e, 'description'), date: val(e, 'date') || undefined } }), t('mp.saved'), () => { f.reset(); list.reload(); }); }}>
        <h3>{t('mpd.newCharge')}</h3>
        <div className="grid2">
          <label className="f">{t('mp.contract')}<select name="contractId" required><option value="">—</option>{contracts.data.map((k) => <option key={k.id} value={k.id}>{k.number} · {k.customerName}{k.passThrough ? '' : ` (${t('mpd.notAgreed')})`}</option>)}</select></label>
          <label className="f">{t('mpd.item')}<select name="typeCode" required><option value="">—</option>{types.data.map((x) => <option key={x.code} value={x.code}>{lang === 'ar' && x.nameAr ? x.nameAr : x.name} ({x.billable ? `+${x.markupPct}%` : t('mpd.absorbed')})</option>)}</select></label>
          <label className="f">{t('mpd.cost')}<input name="cost" required dir="ltr" inputMode="decimal" /></label>
          <label className="f">{t('mpd.chargeDate')}<input name="date" type="date" dir="ltr" /></label>
          <label className="f">{t('mpd.reason')}<input name="description" /></label>
        </div>
        <button className="b p" disabled={busy}>{t('mp.save')}</button>{note}
      </form>
    </>
  );
}

// ------------------------------------------------------------------ reports
export function MpReports({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const [month, setMonth] = useState(prevMonth());
  const [tab, setTab] = useState<'margin' | 'unbilled' | 'utilisation' | 'reconciliation' | 'deductions'>('margin');
  const tabs = ['margin', 'unbilled', 'utilisation', 'reconciliation', 'deductions'] as const;
  return (
    <>
      <Preview />
      <MonthPick month={month} set={setMonth} />
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', margin: '8px 0' }}>{tabs.map((k) => <button key={k} id={`mp-rep-${k}`} className={tab === k ? 'b p' : 'b'} onClick={() => setTab(k)}>{t(`mpd.rep.${k}` as Key)}</button>)}</div>
      {tab === 'margin' && <Margin books={books} month={month} />}
      {tab === 'unbilled' && <Unbilled books={books} month={month} />}
      {tab === 'utilisation' && <Utilisation books={books} />}
      {tab === 'reconciliation' && <Reconciliation books={books} month={month} />}
      {tab === 'deductions' && <Deductions books={books} month={month} />}
    </>
  );
}
type Mg = { name: string; revenue: string; cost: string; margin: string; pct: number };
function Margin({ books, month }: { books: CompanyBooks; month: string }) {
  const { t } = useI18n();
  const r = useApi<{ byWorker: Mg[]; byCustomer: Mg[]; byContract: Mg[] }>(`${base(books)}/reports/margin?month=${month}`);
  if (!r.data) return <Loading />;
  const tbl = (title: string, rows: Mg[], id: string) => (<div className="card" id={id}><h3>{title}</h3><div className="wrap"><table className="stack"><thead><tr><th /><th>{t('mpd.revenue')}</th><th>{t('mpd.fullCost')}</th><th>{t('mpd.margin')}</th><th>%</th></tr></thead>
    <tbody>{rows.map((x) => <tr key={x.name}><td>{x.name}</td><td dir="ltr">{x.revenue}</td><td dir="ltr">{x.cost}</td><td dir="ltr"><b style={{ color: Number(x.margin) < 0 ? '#b42318' : undefined }}>{x.margin}</b></td><td dir="ltr">{x.pct.toFixed(1)}%</td></tr>)}</tbody></table></div></div>);
  return <>{tbl(t('mpd.byCustomer'), r.data.byCustomer, 'mp-margin-customer')}{tbl(t('mpd.byContract'), r.data.byContract, 'mp-margin-contract')}{tbl(t('mpd.byWorker'), r.data.byWorker, 'mp-margin-worker')}<p className="muted small">{t('mpd.marginNote')}</p></>;
}
function Unbilled({ books, month }: { books: CompanyBooks; month: string }) {
  const { t } = useI18n();
  const r = useApi<{ rows: { customer: string; contract: string; from: string; to: string; hours: string; net: string }[]; total: string; accrual: { amount: string } }>(`${base(books)}/reports/unbilled?month=${month}`);
  if (!r.data) return <Loading />;
  return <div className="card" id="mp-unbilled"><h3>{t('mpd.rep.unbilled')}</h3><table className="stack"><thead><tr><th>{t('mp.customer')}</th><th>{t('mp.contract')}</th><th>{t('mpd.supply')}</th><th>{t('mpd.hoursField')}</th><th>{t('mpd.net')}</th></tr></thead>
    <tbody>{r.data.rows.map((x, i) => <tr key={i}><td>{x.customer}</td><td>{x.contract}</td><td dir="ltr">{x.from} → {x.to}</td><td dir="ltr">{x.hours}</td><td dir="ltr">{x.net}</td></tr>)}<tr><td colSpan={4}><b>{t('mpd.total')}</b></td><td dir="ltr"><b>{r.data.total}</b></td></tr></tbody></table>
    <p className="muted small">{t('mpd.accrualPost', { amount: r.data.accrual.amount })}</p></div>;
}
function Utilisation({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const r = useApi<{ workers: number; placed: number; utilisation: number; bench: { worker: string; since: string | null; monthlyCost: string }[]; benchCost: string; ending: { worker: string; customer: string; on: string }[] }>(`${base(books)}/reports/utilisation`);
  const al = useApi<{ kind: string; subject: string; on: string; tier: number | 'expired' }[]>(`${base(books)}/alerts`);
  if (!r.data || !al.data) return <Loading />;
  return <><div className="card" id="mp-util"><h3>{t('mpd.rep.utilisation')}: {r.data.utilisation}% ({r.data.placed}/{r.data.workers})</h3>
    <h4>{t('mpd.bench')} · {t('mpd.benchCost')}: <span dir="ltr">{r.data.benchCost}</span></h4><table className="stack"><tbody>{r.data.bench.map((x) => <tr key={x.worker}><td>{x.worker}</td><td dir="ltr">{x.since ?? '—'}</td><td dir="ltr">{x.monthlyCost}</td></tr>)}</tbody></table>
    <h4>{t('mpd.endingSoon')}</h4><table className="stack"><tbody>{r.data.ending.map((x, i) => <tr key={i}><td>{x.worker}</td><td>{x.customer}</td><td dir="ltr">{x.on}</td></tr>)}</tbody></table>
    <h4>{t('mpd.expiring')}</h4><table className="stack"><tbody>{al.data.map((x, i) => <tr key={i}><td>{t(`mp.kind.${x.kind}` as Key)}</td><td>{x.subject}</td><td dir="ltr">{x.on}</td><td>{x.tier === 'expired' ? t('mp.expired') : t('mp.within', { n: x.tier })}</td></tr>)}</tbody></table></div></>;
}
function Reconciliation({ books, month }: { books: CompanyBooks; month: string }) {
  const { t } = useI18n();
  const r = useApi<{ rows: { worker: string; customer: string; status: string; paid: string; billed: string; difference: string; flag: string; note: string | null }[]; mismatches: number; payrollCost: string; invoiced: string }>(`${base(books)}/reports/reconciliation?month=${month}`);
  if (!r.data) return <Loading />;
  return <div className="card" id="mp-recon"><h3>{t('mpd.rep.reconciliation')}</h3><p>{t('mpd.payrollCost')}: <b dir="ltr">{r.data.payrollCost}</b> · {t('mpd.invoiced')}: <b dir="ltr">{r.data.invoiced}</b> · {t('mpd.mismatches')}: <b>{r.data.mismatches}</b></p>
    <div className="wrap"><table className="stack"><thead><tr><th>{t('mp.worker')}</th><th>{t('mp.customer')}</th><th>{t('mp.status')}</th><th>{t('mpd.paidH')}</th><th>{t('mpd.billedH')}</th><th /></tr></thead>
      <tbody>{r.data.rows.map((x, i) => <tr key={i} style={x.flag !== 'ok' ? { background: '#fff4d6' } : undefined}><td>{x.worker}</td><td>{x.customer}</td><td>{t(ST[x.status] as Key)}</td><td dir="ltr">{x.paid}</td><td dir="ltr">{x.billed}</td><td>{x.flag === 'ok' ? '✓' : `${t(`mpd.flag.${x.flag}` as Key)}${x.note ? ` · ${x.note}` : ''}`}</td></tr>)}</tbody></table></div></div>;
}
function Deductions({ books, month }: { books: CompanyBooks; month: string }) {
  const { t } = useI18n();
  const r = useApi<{ limit: number; rows: { worker: string; gross: string; insurance: string; absence: string; advance: string; total: string; pct: number; warn: boolean }[] }>(`${base(books)}/reports/deductions?month=${month}`);
  if (!r.data) return <Loading />;
  return <div className="card" id="mp-ded"><h3>{t('mpd.rep.deductions')}</h3><p className="muted">{t('mpd.dedNote', { n: r.data.limit })}</p><div className="wrap"><table className="stack"><thead><tr><th>{t('mp.worker')}</th><th>{t('mpd.gross')}</th><th>{t('mpd.gosi')}</th><th>{t('mpd.absence')}</th><th>{t('mpd.advance')}</th><th>{t('mpd.total')}</th><th>%</th></tr></thead>
    <tbody>{r.data.rows.map((x) => <tr key={x.worker} style={x.warn ? { background: '#fde2e0' } : undefined}><td>{x.worker}</td><td dir="ltr">{x.gross}</td><td dir="ltr">{x.insurance}</td><td dir="ltr">{x.absence}</td><td dir="ltr">{x.advance}</td><td dir="ltr">{x.total}</td><td dir="ltr">{x.pct.toFixed(1)}%{x.warn ? ` ⚠ ${t('mpd.overLimit')}` : ''}</td></tr>)}</tbody></table></div></div>;
}

// ------------------------------------------------------------------ the live screen: what approved timesheets made (payroll input, draft invoices)
interface LiveList { month: string;
  payroll: { tsId: string; worker: string; customer: string; role: string; status: string; late: boolean; regular: string; extra: string; unpaidDays: number; sick: string; runId: string | null; runStatus: string | null }[];
  adjustments: { id: string; worker: string; amount: string; note: string; applied: boolean }[];
  invoices: { documentId: string; number: string | null; status: string; customer: string; from: string; to: string; lines: number; net: string; vat: string; gross: string }[];
  credits: { documentId: string; number: string | null; status: string; gross: string; customer: string }[] }
export function MpOutputsLive({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const [month, setMonth] = useState(prevMonth());
  const o = useApi<LiveList>(`${base(books)}/outputs?month=${month}`);
  if (o.error) return <ErrorNote error={o.error} onRetry={o.reload} />;
  if (!o.data) return <Loading />;
  const d = o.data, link = (id: string) => `/c/${books.company.id}/Sales/invoices/${id}`;
  return (
    <>
      <MonthPick month={month} set={setMonth} />
      <div className="card" id="mp-live-invoices">
        <h3>{t('mpd.o.invoices')}</h3><p className="muted small">{t('mpd.o.invoicesHelp')}</p>
        {d.invoices.length === 0 ? <p className="muted">{t('mpd.o.none')}</p> : (
          <div className="wrap"><table className="stack"><thead><tr><th>{t('mp.customer')}</th><th>{t('mpd.supply')}</th><th>{t('mpd.o.lines')}</th><th>{t('mpd.net')}</th><th>{t('mpd.vat')}</th><th>{t('mpd.total')}</th><th>{t('mp.status')}</th><th /></tr></thead>
            <tbody>{d.invoices.map((i) => <tr key={i.documentId}><td>{i.customer}</td><td dir="ltr">{i.from} → {i.to}</td><td dir="ltr">{i.lines}</td><td dir="ltr">{i.net}</td><td dir="ltr">{i.vat}</td><td dir="ltr"><b>{i.gross}</b></td>
              <td>{i.status === 'draft' ? t('mpd.draft') : t('mpd.postedLabel')}{i.number ? ` · ${i.number}` : ''}</td><td><a href={link(i.documentId)}>{t('mpd.o.open')}</a></td></tr>)}</tbody></table></div>)}
        {d.credits.length > 0 && <><h4>{t('mpd.credits')}</h4><table className="stack"><tbody>{d.credits.map((c) => <tr key={c.documentId}><td>{c.customer}</td><td dir="ltr">{c.gross}</td><td>{c.status === 'draft' ? t('mpd.draft') : t('mpd.postedLabel')}</td><td><a href={link(c.documentId)}>{t('mpd.o.open')}</a></td></tr>)}</tbody></table></>}
      </div>
      <div className="card" id="mp-live-payroll">
        <h3>{t('mpd.o.payroll')}</h3><p className="muted small">{t('mpd.o.payrollHelp')}</p>
        {d.payroll.length === 0 ? <p className="muted">{t('mpd.o.none')}</p> : (
          <div className="wrap"><table className="stack"><thead><tr><th>{t('mp.worker')}</th><th>{t('mp.customer')}</th><th>{t('mpd.b.regular')}</th><th>{t('mpd.o.extra')}</th><th>{t('mpd.absDays')}</th><th>{t('mp.status')}</th></tr></thead>
            <tbody>{d.payroll.map((p) => <tr key={p.tsId}><td>{p.worker}</td><td>{p.customer}</td><td dir="ltr">{p.regular}</td><td dir="ltr">{p.extra}</td><td dir="ltr">{p.unpaidDays}</td>
              <td>{p.status === 'withdrawn' ? t('mpd.o.withdrawn') : p.late ? t('mpd.o.late') : p.runStatus === 'draft' ? t('mpd.o.runDraft') : p.runStatus ? t('mpd.o.runPosted') : t('mpd.o.notInRun')}</td></tr>)}</tbody></table></div>)}
        {d.adjustments.length > 0 && <><h4>{t('mpd.o.adjustments')}</h4><table className="stack"><tbody>{d.adjustments.map((a) => <tr key={a.id}><td>{a.worker}</td><td dir="ltr">{a.amount}</td><td>{a.note}</td><td>{a.applied ? t('mpd.o.applied') : t('mpd.o.waiting')}</td></tr>)}</tbody></table></>}
      </div>
    </>
  );
}

// ------------------------------------------------------------------ month end: accruals and the bank payment file
interface Accrual { kind: 'leave' | 'unbilled' | 'labour'; posted: boolean; amount: string; reverses: boolean; ready: boolean }
export function MpMonthEnd({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const [month, setMonth] = useState(prevMonth());
  const list = useApi<{ month: string; accruals: Accrual[] }>(`${base(books)}/accruals?month=${month}`);
  const { run, busy, note } = useAction();
  const download = () => void run(async () => {
    const f = await api<{ fileName: string; contentType: string; content: string }>(`${base(books)}/payment-file?month=${month}`);
    const url = URL.createObjectURL(new Blob([f.content], { type: f.contentType }));
    const a = document.createElement('a'); a.href = url; a.download = f.fileName; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  if (list.error) return <ErrorNote error={list.error} onRetry={list.reload} />;
  return (
    <>
      <Preview />
      <MonthPick month={month} set={setMonth} />
      <div className="card" id="mp-monthend"><h3>{t('mpd.me.title')}</h3><p className="muted">{t('mpd.me.text')}</p>
        {!list.data ? <Loading /> : <div className="wrap"><table className="stack"><thead><tr><th>{t('mpd.me.title')}</th><th>{t('mpd.amount')}</th><th /></tr></thead>
          <tbody>{list.data.accruals.map((a) => (<tr key={a.kind} id={`mp-accr-${a.kind}`}><td><b>{t(`mpd.me.${a.kind}` as Key)}</b><div className="muted small">{t(`mpd.me.${a.kind}How` as Key)}</div></td><td dir="ltr">{a.amount}</td>
            <td>{a.posted ? <span className="muted">✔ {t('mpd.me.posted')}</span> : a.ready ? <button className="b small p" disabled={busy} onClick={() => void run(() => api(`${base(books)}/accruals`, { body: { month, kind: a.kind } }), t('mp.saved'), list.reload)}>{t('mpd.me.post')}</button> : <span className="muted">{t('mpd.me.waitPayroll')}</span>}</td></tr>))}</tbody></table></div>}
        {note}
      </div>
      <div className="card" id="mp-payfile"><h3>{t('mpd.me.file')}</h3><p className="muted">{t('mpd.me.fileText')}</p><button className="b" id="mp-download" disabled={busy} onClick={download}>{t('mpd.me.download')}</button></div>
    </>
  );
}
