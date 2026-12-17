// Gate pass: security registers a truck as it arrives; a delivery note picks it; once every delivery note for it is issued it shows "Ready to leave"
// and security approves the exit. Records only, no postings. The database decides who may (Security, the Administrator, the firm's own staff).
import { useEffect, useState } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n } from '../i18n.tsx';
import { useGo } from '../sales/common.tsx';
import { BannerAction, ErrorNote, Loading, errorText } from '../ui.tsx';
import { printGatePass } from '../print/Attachments.tsx';

interface Visit {
  id: string; number: string; truckNumber: string; truckType: string | null; driverName: string; driverIdNumber: string; driverPhone: string | null; transporter: string | null;
  notes: string | null; status: 'inside' | 'left' | 'cancelled'; enteredAt: string; leftAt: string | null; cancelReason: string | null; enteredByName: string | null; releasedByName: string | null;
  notesIssued: number; notesDraft: number; ready: boolean; noteList: { id: string; number: string | null; status: string; type: 'grn' | 'gdn' }[];
}
interface Form { id?: string; truckNumber: string; truckType: string; driverName: string; driverIdNumber: string; driverPhone: string; transporter: string; notes: string }
const blank: Form = { truckNumber: '', truckType: '', driverName: '', driverIdNumber: '', driverPhone: '', transporter: '', notes: '' };
type Filter = 'inside' | 'left' | 'cancelled' | 'all';

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : '–');

export function GatePass({ books }: { books: CompanyBooks }) {
  const { t, has } = useI18n();
  const go = useGo(books.company.id);
  const [filter, setFilter] = useState<Filter>('inside');
  const [q, setQ] = useState('');
  const list = useApi<Visit[]>(`/api/companies/${books.company.id}/gate-visits?${new URLSearchParams({ ...(filter === 'all' ? {} : { status: filter }), ...(q.trim() ? { q: q.trim() } : {}) }).toString()}`);
  const [form, setForm] = useState<Form>();
  const [cancelling, setCancelling] = useState<{ id: string; reason: string }>();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  // new trucks arrive while the page is open: refresh the list every half minute
  useEffect(() => { const x = setInterval(() => list.reload(), 30000); return () => clearInterval(x); }, [list]);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true); setErr(undefined);
    try { await fn(); list.reload(); } catch (e) { setErr(errorText(t, has, e)); } finally { setBusy(false); }
  };
  const save = (e: React.FormEvent) => {
    e.preventDefault();
    if (!form) return;
    const body = { truckNumber: form.truckNumber, truckType: form.truckType || null, driverName: form.driverName, driverIdNumber: form.driverIdNumber, driverPhone: form.driverPhone || null, transporter: form.transporter || null, notes: form.notes || null };
    void run(async () => { await api(form.id ? `/api/gate-visits/${form.id}` : `/api/companies/${books.company.id}/gate-visits`, { body }); setForm(undefined); });
  };
  const statusOf = (v: Visit) => (v.status === 'inside' ? (v.ready ? 'ready' : 'inside') : v.status);

  return (
    <>
      <p className="mut small">{t('gate.hint')}</p>
      {err && <div className="notice bad" role="alert">{err}</div>}
      <div className="top" style={{ marginBottom: 10 }}>
        <div className="seg" role="tablist">
          {(['inside', 'left', 'cancelled', 'all'] as Filter[]).map((x) => (
            <button key={x} role="tab" aria-selected={filter === x} className={`b small${filter === x ? ' p' : ''}`} id={`gate-f-${x}`} onClick={() => setFilter(x)}>{t(`gate.f.${x}` as never)}</button>
          ))}
        </div>
        <input id="gate-search" type="search" placeholder={t('gate.search')} value={q} onChange={(e) => setQ(e.target.value)} style={{ maxWidth: 220 }} />
        <span className="spacer" />
        {books.canPost && !form && <BannerAction><button id="gate-new" className="b p" onClick={() => setForm({ ...blank })}>{t('gate.register')}</button></BannerAction>}
      </div>
      {form && (
        <form className="card" onSubmit={save}>
          <h2>{t(form.id ? 'gate.edit' : 'gate.register')}</h2>
          <div className="row">
            <label className="f">{t('gate.truckNumber')}<input id="gate-truck" value={form.truckNumber} required onChange={(e) => setForm({ ...form, truckNumber: e.target.value })} /></label>
            <label className="f">{t('gate.truckType')}<input id="gate-type" value={form.truckType} placeholder={t('gate.truckTypeEg')} onChange={(e) => setForm({ ...form, truckType: e.target.value })} /></label>
          </div>
          <div className="row">
            <label className="f">{t('gate.driver')}<input id="gate-driver" value={form.driverName} required onChange={(e) => setForm({ ...form, driverName: e.target.value })} /></label>
            <label className="f">{t('gate.driverId')}<input id="gate-driver-id" className="ltr" inputMode="numeric" value={form.driverIdNumber} required onChange={(e) => setForm({ ...form, driverIdNumber: e.target.value })} /></label>
          </div>
          <div className="row">
            <label className="f">{t('gate.phone')}<input id="gate-phone" className="ltr" inputMode="tel" value={form.driverPhone} onChange={(e) => setForm({ ...form, driverPhone: e.target.value })} /></label>
            <label className="f">{t('gate.transporter')}<input id="gate-transporter" value={form.transporter} onChange={(e) => setForm({ ...form, transporter: e.target.value })} /></label>
          </div>
          <label className="f">{t('gate.notes')}<input id="gate-notes" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} /></label>
          <div className="actions">
            <button className="b p" id="gate-save" disabled={busy || !form.truckNumber.trim() || !form.driverName.trim() || !form.driverIdNumber.trim()}>{t('save')}</button>
            <button type="button" className="b" onClick={() => setForm(undefined)}>{t('cancel')}</button>
          </div>
        </form>
      )}
      <div className="card">
        {list.error && <ErrorNote error={list.error} onRetry={list.reload} />}
        {!list.data ? <Loading /> : list.data.length === 0 ? <p className="mut" id="gate-empty">{t('gate.none')}</p> : (
          <div className="wrap"><table className="stack" id="gate-table">
            <thead><tr><th>{t('gate.col.number')}</th><th>{t('gate.col.truck')}</th><th>{t('gate.col.driver')}</th><th>{t('gate.col.in')}</th><th>{t('gate.col.notes')}</th><th>{t('journal.status')}</th><th /></tr></thead>
            <tbody>{list.data.map((v) => {
              const st = statusOf(v);
              return (
                <tr key={v.id} className={`gate-row gate-${st}`} data-truck={v.truckNumber}>
                  <td data-label={t('gate.col.number')} className="ltr">{v.number}</td>
                  <td data-label={t('gate.col.truck')}><b className="ltr">{v.truckNumber}</b>{v.truckType && <div className="mut small">{v.truckType}{v.transporter ? ` · ${v.transporter}` : ''}</div>}</td>
                  <td data-label={t('gate.col.driver')}>{v.driverName}<div className="mut small ltr">{v.driverIdNumber}{v.driverPhone ? ` · ${v.driverPhone}` : ''}</div></td>
                  <td data-label={t('gate.col.in')} className="ltr">{when(v.enteredAt)}{v.enteredByName && <div className="mut small">{v.enteredByName}</div>}</td>
                  <td data-label={t('gate.col.notes')}>{v.noteList.length === 0 ? <span className="mut small">{t('gate.noNote')}</span> : v.noteList.map((n) => (
                    <div key={n.id}><button className="link" onClick={() => go('Inventory', n.type === 'grn' ? 'grn' : 'gdn', n.id)}>{n.number ?? t('gate.draftNote')}</button> <span className="mut small">{n.status === 'draft' ? t('gate.noteDraft') : t('gate.noteIssued')}</span></div>
                  ))}</td>
                  <td data-label={t('journal.status')}>
                    <span className={`badge ${st === 'ready' ? 'good' : st === 'inside' ? 'warn' : ''} gate-status`}>{t(`gate.s.${st}` as never)}</span>
                    {v.status === 'left' && <div className="mut small">{when(v.leftAt)}{v.releasedByName ? ` · ${t('gate.releasedBy', { name: v.releasedByName })}` : ''}</div>}
                    {v.status === 'cancelled' && v.cancelReason && <div className="mut small">{v.cancelReason}</div>}
                  </td>
                  <td className="actions">{v.status === 'inside' && books.canPost && (
                    cancelling?.id === v.id ? (
                      <span className="row">
                        <input id="gate-cancel-reason" value={cancelling.reason} placeholder={t('gate.cancelReason')} onChange={(e) => setCancelling({ id: v.id, reason: e.target.value })} />
                        <button className="b small bad" id="gate-cancel-ok" disabled={busy || !cancelling.reason.trim()} onClick={() => void run(async () => { await api(`/api/gate-visits/${v.id}/cancel`, { body: { reason: cancelling.reason } }); setCancelling(undefined); })}>{t('gate.cancelDo')}</button>
                        <button className="b small" onClick={() => setCancelling(undefined)}>{t('cancel')}</button>
                      </span>
                    ) : (
                      <>
                        <button className="b small p gate-approve" disabled={busy || !v.ready} title={v.ready ? undefined : t('gate.notReadyHint')} onClick={() => void run(() => api(`/api/gate-visits/${v.id}/approve-exit`, { body: {} }))}>{t('gate.approve')}</button>
                        <button className="b small gate-edit" disabled={busy} onClick={() => setForm({ id: v.id, truckNumber: v.truckNumber, truckType: v.truckType ?? '', driverName: v.driverName, driverIdNumber: v.driverIdNumber, driverPhone: v.driverPhone ?? '', transporter: v.transporter ?? '', notes: v.notes ?? '' })}>{t('staff.edit')}</button>
                        <button className="b small gate-cancel" disabled={busy || v.notesIssued > 0} title={v.notesIssued > 0 ? t('gate.hasNoteHint') : undefined} onClick={() => setCancelling({ id: v.id, reason: '' })}>{t('gate.cancelVisit')}</button>
                      </>
                    ))}
                    <button className="b small gate-print" disabled={busy} onClick={() => void run(() => printGatePass(books, v.id))}>{t('gate.print')}</button>
                  </td>
                </tr>
              );
            })}</tbody>
          </table></div>
        )}
      </div>
    </>
  );
}
