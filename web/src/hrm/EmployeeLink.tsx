// On an employee's page: the private link the employee uses to send expense claims and ask for annual leave (no password).
// The address is shown once, when it is made; only a fingerprint is kept, so a lost link is replaced, not looked up.
import { useState } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n } from '../i18n.tsx';
import { errorText } from '../ui.tsx';

interface LinkRow { contactId: string; lastUsedAt: string | null }

export function EmployeeLink({ books, id }: { books: CompanyBooks; id: string }) {
  const { t, has } = useI18n();
  const links = useApi<LinkRow[]>(`/api/companies/${books.company.id}/hr/employee-links`);
  const [url, setUrl] = useState<string>();
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  const [busy, setBusy] = useState(false);
  if (import.meta.env.VITE_DEMO === '1') return null;   // the demo never makes real links
  const mine = links.data?.find((l) => l.contactId === id);
  const run = async (path: string, after: (r: { path?: string }) => void) => {
    setBusy(true); setMsg({});
    try { after(await api<{ path?: string }>(path, { body: {} })); links.reload(); } catch (e) { setMsg({ bad: errorText(t, has, e) }); } finally { setBusy(false); }
  };
  const copy = async () => {
    try { await navigator.clipboard.writeText(url!); setMsg({ ok: t('esl.linkCopied') }); } catch { /* the address is on screen to copy by hand */ }
  };
  return (
    <div className="card" id="emp-link-card">
      <h3>{t('esl.link')}</h3>
      <p className="muted small">{t('esl.linkHelp')}</p>
      {url && (
        <div className="notice" id="emp-link-new">
          <p className="small">{t('esl.linkOnce')}</p>
          <input readOnly dir="ltr" value={url} id="emp-link-url" onFocus={(e) => e.currentTarget.select()} style={{ width: '100%' }} />
          <button className="b small" id="emp-link-copy" onClick={() => void copy()}>{t('esl.linkCopy')}</button>
        </div>)}
      {!url && <p id="emp-link-state">{mine ? t('esl.linkLive', { on: mine.lastUsedAt ? mine.lastUsedAt.slice(0, 10) : t('esl.linkNever') }) : t('esl.linkNone')}</p>}
      {msg.ok && <div className="notice" id="emp-link-ok">{msg.ok}</div>}
      {msg.bad && <div className="notice bad" role="alert">{msg.bad}</div>}
      {books.canPost && (
        <div className="actions">
          <button className="b p" id="emp-link-make" disabled={busy} onClick={() => void run(`/api/employees/${id}/link`, (r) => setUrl(`${window.location.origin}${r.path}`))}>{mine || url ? t('esl.linkRenew') : t('esl.linkMake')}</button>
          {(mine || url) && <button className="b" id="emp-link-stop" disabled={busy} onClick={() => void run(`/api/employees/${id}/link/revoke`, () => { setUrl(undefined); setMsg({ ok: t('esl.linkStopped') }); })}>{t('esl.linkStop')}</button>}
        </div>)}
    </div>
  );
}
