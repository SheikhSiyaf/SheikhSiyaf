// Sales > E-invoicing: let Nusuh Books connect this company to ZATCA. Switched on for up to 7 days and off at any time; the one-time code still comes
// from the company's own Fatoora account, and every step Nusuh Books takes is listed here.
import { useState } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { ErrorNote, Loading, errorText } from '../ui.tsx';

interface Status { active: { id: string; grantedAt: string; expiresAt: string; grantedBy: string } | null; log: { at: string; action: string; environment: string | null; outcome: string; detail: string | null }[] }
const HOURS = [1, 24, 72, 168] as const;

export function SupportConnect({ books }: { books: CompanyBooks }) {
  const { t, has } = useI18n();
  const s = useApi<Status>(`/api/companies/${books.company.id}/einvoicing/support`);
  const [hours, setHours] = useState<number>(24);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  if (s.error) return <ErrorNote error={s.error} onRetry={s.reload} />;
  if (!s.data) return <Loading />;
  const base = `/api/companies/${books.company.id}/einvoicing/support`;
  const run = async (path: string, body: unknown, ok: string) => {
    setBusy(true); setMsg({});
    try { await api(path, { body }); setMsg({ ok }); s.reload(); } catch (e) { setMsg({ bad: errorText(t, has, e) }); } finally { setBusy(false); }
  };
  const a = s.data.active;
  return (
    <div className="card" id="einv-support">
      <h2 style={{ marginTop: 0 }}>{t('zs.title')}</h2>
      <p className="mut small">{t('zs.hint')}</p>
      {msg.ok && <div className="notice" id="sup-ok" role="status">{msg.ok}</div>}
      {msg.bad && <div className="notice bad" role="alert">{msg.bad}</div>}
      {a ? (
        <div className="actions"><span className="badge warn" id="sup-on">{t('zs.on', { when: a.expiresAt.slice(0, 16).replace('T', ' ') })}</span>
          {books.canPost && <button className="b small" id="sup-stop" disabled={busy} onClick={() => void run(`${base}/stop`, {}, t('zs.stopped'))}>{t('zs.stop')}</button>}</div>
      ) : books.canPost ? (
        <div className="actions"><label className="f" style={{ margin: 0 }}>{t('zs.for')}<select id="sup-hours" value={hours} onChange={(e) => setHours(Number(e.target.value))}>{HOURS.map((h) => <option key={h} value={h}>{t(`zs.h.${h}` as Key)}</option>)}</select></label>
          <button className="b p" id="sup-start" disabled={busy} onClick={() => void run(base, { hours }, t('zs.started'))}>{t('zs.start')}</button></div>
      ) : <p className="mut">{t('zs.off')}</p>}
      {s.data.log.length > 0 && (
        <div id="sup-log"><h3>{t('zs.log')}</h3>
          <div className="wrap"><table className="stack"><thead><tr><th>{t('zs.when')}</th><th>{t('zs.what')}</th><th>{t('zs.result')}</th></tr></thead>
            <tbody>{s.data.log.map((l, i) => (<tr key={i}><td data-label={t('zs.when')} dir="ltr">{l.at.slice(0, 16).replace('T', ' ')}</td>
              <td data-label={t('zs.what')}>{t(`zs.a.${l.action}` as Key)}{l.environment ? ` · ${t(`einv.env.${l.environment}` as Key)}` : ''}</td>
              <td data-label={t('zs.result')}>{l.outcome === 'ok' ? t('zs.ok') : t('zs.failed')}{l.detail && l.outcome !== 'ok' && has(l.detail) ? ` · ${t(l.detail as Key)}` : ''}</td></tr>))}</tbody></table></div></div>)}
    </div>
  );
}
