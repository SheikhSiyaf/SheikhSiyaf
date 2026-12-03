// Above the claims list: claims employees filled in on their own private link. Staff turn one into an ordinary draft claim
// (to check, add VAT if any, and send for approval) or decline it with a reason the employee sees.
import { useState } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, useLocalName } from '../i18n.tsx';
import { fmt } from '../money.ts';
import { errorText } from '../ui.tsx';
import { useGo } from '../sales/common.tsx';

interface Sent {
  id: string; employeeName: string; employeeNameAr: string | null; submittedAt: string; total: string; note: string | null;
  receipt: { fileName: string; contentType: string } | null;
  lines: { date: string; reason: string; account: string; accountAr: string | null; costCentre: string | null; costCentreAr: string | null; amount: string }[];
}

export function SentClaims({ books }: { books: CompanyBooks }) {
  const { t, has, lang } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const list = useApi<Sent[]>(import.meta.env.VITE_DEMO === '1' ? null : `/api/companies/${books.company.id}/employee-claims`);
  const [open, setOpen] = useState<string | null>(null);
  const [why, setWhy] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  if (!list.data || (list.data.length === 0 && !msg.ok)) return null;   // nothing waiting: no card, nothing in the way
  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setMsg({});
    try { await fn(); list.reload(); } catch (e) { setMsg({ bad: errorText(t, has, e) }); } finally { setBusy(false); }
  };
  const make = (s: Sent) => run(async () => { const r = await api<{ id: string }>(`/api/employee-claims/${s.id}/convert`, { body: {} }); go('Expenses', 'claims', r.id); });
  const decline = (s: Sent) => run(async () => { await api(`/api/employee-claims/${s.id}/decline`, { body: { reason } }); setWhy(null); setReason(''); setMsg({ ok: t('esl.declined') }); });
  const receipt = (s: Sent) => run(async () => {
    const r = await api<{ contentType: string; data: string }>(`/api/employee-claims/${s.id}/receipt`);
    const bytes = Uint8Array.from(atob(r.data), (c) => c.charCodeAt(0));
    window.open(URL.createObjectURL(new Blob([bytes], { type: r.contentType })), '_blank', 'noopener');
  });
  return (
    <div className="card" id="sent-claims">
      <h3>{t('esl.sentTitle')}</h3>
      <p className="muted small">{t('esl.sentHint')}</p>
      {msg.ok && <div className="notice">{msg.ok}</div>}
      {msg.bad && <div className="notice bad" role="alert">{msg.bad}</div>}
      {(list.data ?? []).map((s) => (
        <div key={s.id} className="sent-claim" style={{ borderTop: '1px solid var(--line, #ddd)', paddingTop: 8, marginTop: 8 }}>
          <div className="actions">
            <b>{local(s.employeeName, s.employeeNameAr ?? '')}</b><span dir="ltr">{fmt(s.total)}</span><span className="muted small" dir="ltr">{t('esl.fixed', { on: String(s.submittedAt).slice(0, 10) })}</span>
            <span className="spacer" />
            <button className="b small" onClick={() => setOpen(open === s.id ? null : s.id)}>{open === s.id ? '−' : '+'}</button>
          </div>
          {open === s.id && (
            <div className="wrap"><table className="stack">
              <tbody>{s.lines.map((l, i) => (
                <tr key={i}><td dir="ltr">{l.date}</td><td>{l.reason}</td><td>{lang === 'ar' && l.accountAr ? l.accountAr : l.account}{l.costCentre ? ` · ${lang === 'ar' && l.costCentreAr ? l.costCentreAr : l.costCentre}` : ''}</td><td className="num ltr">{fmt(l.amount)}</td></tr>))}</tbody></table>
              {s.note && <p className="small">{s.note}</p>}</div>)}
          {why === s.id ? (
            <div className="actions" style={{ marginTop: 6 }}>
              <input aria-label={t('esl.declineAsk')} placeholder={t('esl.declineAsk')} value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} className="decline-why" />
              <button className="b small" disabled={busy || !reason.trim()} onClick={() => void decline(s)}>{t('esl.declineGo')}</button>
            </div>) : (
            <div className="actions" style={{ marginTop: 6 }}>
              {books.canPost && <button className="b p small make-claim" disabled={busy} onClick={() => void make(s)}>{t('esl.make')}</button>}
              {books.canPost && <button className="b small" disabled={busy} onClick={() => { setWhy(s.id); setReason(''); }}>{t('esl.decline')}</button>}
              {s.receipt && <button className="b small" disabled={busy} onClick={() => void receipt(s)}>{t('esl.viewReceipt')}</button>}
            </div>)}
        </div>))}
    </div>
  );
}
