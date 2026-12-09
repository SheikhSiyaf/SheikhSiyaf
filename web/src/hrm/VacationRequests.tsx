// Vacation requests and their approval steps (0141). HR asks; the people set under Approvals > Rules approve step by step; the last approval posts the vacation.
// Used on the Leave page (every request) and in Approvals (only those still open).
import { useState } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, useLocalName, type Key } from '../i18n.tsx';
import { fmt } from '../money.ts';
import { ErrorNote, Loading, errorText } from '../ui.tsx';

interface StepRow { position: number; label: string; approvedAt: string | null; approvedBy: string | null; approvers: string[]; mayApprove: boolean }
export interface VacationRequestRow {
  id: string; name: string; nameAr: string | null; startDate: string; endDate: string; days: number; ticketCost: string; vacationPay: string | null; note: string | null;
  status: 'requested' | 'approved' | 'rejected' | 'cancelled'; reason: string | null; currentStep: number; steps: StepRow[]; requestedByName: string | null; rejectedByName: string | null;
  canDecide: boolean; canReject: boolean; canCancel: boolean; waitingFor: { label: string; names: string[] } | null;
  /** Once approved: the recorded vacation, and why it was cancelled if it was. */
  vacationId?: string | null; vacationCancelReason?: string | null;
}
interface VacationRequests { mayRequest: boolean; approver: boolean; requests: VacationRequestRow[] }

export function VacationRequestsTable({ books, onChanged, onlyOpen }: { books: CompanyBooks; onChanged?: () => void; onlyOpen?: boolean }) {
  const { t, has } = useI18n();
  const local = useLocalName();
  const vr = useApi<VacationRequests>(`/api/companies/${books.company.id}/hr/vacation-requests`);
  const [rejecting, setRejecting] = useState<{ id: string; reason: string }>();
  const [cancelling, setCancelling] = useState<{ vid: string; reason: string }>();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  const decide = async (id: string, action: 'approve' | 'reject' | 'cancel', reason?: string) => {
    setBusy(true); setMsg({});
    try { await api(`/api/vacation-requests/${id}/decide`, { body: { action, reason } }); setRejecting(undefined); setMsg({ ok: t('hr.vrDone') }); vr.reload(); onChanged?.(); }
    catch (e) { setMsg({ bad: errorText(t, has, e) }); } finally { setBusy(false); }
  };
  const cancelVacation = async (vid: string, reason: string) => {
    setBusy(true); setMsg({});
    try { await api(`/api/companies/${books.company.id}/hr/vacations/${vid}/cancel`, { body: { reason } }); setCancelling(undefined); setMsg({ ok: t('hr.vcDone') }); vr.reload(); onChanged?.(); }
    catch (e) { setMsg({ bad: errorText(t, has, e) }); } finally { setBusy(false); }
  };
  if (vr.error) return <ErrorNote error={vr.error} onRetry={vr.reload} />;
  const rows = (vr.data?.requests ?? []).filter((r) => !onlyOpen || r.status === 'requested');
  return (
    <div className="card" id="vacation-requests">
      {onlyOpen ? <h3>{t('hr.vacationRequests')}</h3> : null}
      <div className="mut small" style={{ marginBottom: 8 }}>{t('hr.vrExplain')}</div>
      {msg.ok && <div className="notice">{msg.ok}</div>}{msg.bad && <div className="notice bad" role="alert">{msg.bad}</div>}
      {!vr.data ? <Loading /> : rows.length === 0 ? <div className="mut">{t('hr.vrNone')}</div> : (
        <div className="wrap"><table className="stack">
          <thead><tr><th>{t('hr.employee')}</th><th>{t('hr.dates')}</th><th className="num">{t('hr.days')}</th><th className="num">{t('hr.vrPay')}</th><th className="num">{t('hr.vrTicket')}</th><th>{t('hr.status')}</th><th /></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id} className={r.status === 'cancelled' || r.status === 'rejected' ? 'mut' : ''} data-status={r.status}>
              <td>{local(r.name, r.nameAr)}{r.note && <div className="small mut">{r.note}</div>}</td>
              <td className="ltr small" data-label={t('hr.dates')}>{r.startDate} → {r.endDate}</td>
              <td className="num" data-label={t('hr.days')}>{r.days}</td>
              <td className="num" data-label={t('hr.vrPay')}>{r.vacationPay ? <span className="ltr">{fmt(r.vacationPay)}</span> : '–'}</td>
              <td className="num" data-label={t('hr.vrTicket')}><span className="ltr">{fmt(r.ticketCost)}</span></td>
              <td data-label={t('hr.status')}><span className={`badge ${r.status === 'approved' ? 'good' : r.status === 'rejected' || r.status === 'cancelled' ? '' : 'warn'}`}>{t(`hr.vr.${r.status}` as Key)}</span>
                <div className="small mut">{t('hr.vrAskedBy', { name: r.requestedByName ?? '' })}</div>
                {r.steps.map((s) => (
                  <div key={s.position} className="small mut" data-step={s.position}>
                    {s.approvedBy ? t('hr.vrStepDone', { label: s.label, name: s.approvedBy })
                      : r.status === 'requested' && s.position === r.currentStep ? t('hr.vrStepWaiting', { label: s.label, names: s.approvers.join(', ') })
                      : `${s.label}: ${s.approvers.join(', ')}`}
                  </div>
                ))}
                {r.vacationCancelReason && <div className="small mut">{t('hr.vcWhy', { reason: r.vacationCancelReason })}</div>}
                {r.rejectedByName && <div className="small mut">{t('hr.vrRejectedBy', { name: r.rejectedByName })}{r.reason ? ` · ${r.reason}` : ''}</div>}</td>
              <td className="num">
                {r.vacationId && r.vacationCancelReason ? <span className="badge" data-vacation-cancelled>{t('hr.vcCancelled')}</span>
                : r.vacationId && books.canPost && cancelling?.vid === r.vacationId ? (
                  <span className="actions" style={{ justifyContent: 'flex-end' }}>
                    <input id="vc-reason" aria-label={t('hr.vrReason')} placeholder={t('hr.vcReason')} value={cancelling.reason} maxLength={300} onChange={(e) => setCancelling({ vid: r.vacationId!, reason: e.target.value })} />
                    <button className="b small" id="vc-confirm" disabled={busy || !cancelling.reason.trim()} onClick={() => void cancelVacation(r.vacationId!, cancelling.reason)}>{t('hr.vcConfirm')}</button>
                    <button className="b small" onClick={() => setCancelling(undefined)}>{t('cancel')}</button>
                  </span>
                ) : r.vacationId && books.canPost ? <button className="b small" id={`vc-cancel-${r.id}`} onClick={() => setCancelling({ vid: r.vacationId!, reason: '' })}>{t('hr.vcCancel')}</button>
                : rejecting?.id === r.id ? (
                  <span className="actions" style={{ justifyContent: 'flex-end' }}>
                    <input aria-label={t('hr.vrReason')} placeholder={t('hr.vrReason')} value={rejecting.reason} onChange={(e) => setRejecting({ id: r.id, reason: e.target.value })} />
                    <button className="b small" disabled={busy || !rejecting.reason.trim()} onClick={() => void decide(r.id, 'reject', rejecting.reason)}>{t('hr.vrRejectSend')}</button>
                  </span>
                ) : (
                  <span className="actions" style={{ justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                    {r.canDecide && <button className="b small p" id={`vr-approve-${r.id}`} disabled={busy} onClick={() => void decide(r.id, 'approve')}>{t('hr.vrApprove')}</button>}
                    {r.canReject && <button className="b small" id={`vr-reject-${r.id}`} disabled={busy} onClick={() => setRejecting({ id: r.id, reason: '' })}>{t('hr.vrReject')}</button>}
                    {r.canCancel && <button className="b small" id={`vr-cancel-${r.id}`} disabled={busy} onClick={() => void decide(r.id, 'cancel')}>{t('hr.vrCancel')}</button>}
                  </span>
                )}
              </td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  );
}
