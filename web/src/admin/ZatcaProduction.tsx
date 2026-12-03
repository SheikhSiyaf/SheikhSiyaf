// Owner Settings: ZATCA Production, the second gate. Allowing is not connecting: the host switch ZATCA_PRODUCTION must also be on, and each company's
// administrator still connects a device with a code from ZATCA. Nothing here calls ZATCA.
import { useState } from 'react';
import { api, useApi } from '../api.ts';
import { useI18n } from '../i18n.tsx';
import { ErrorNote, Loading, errorText } from '../ui.tsx';

export function ZatcaProductionCard() {
  const { t, has } = useI18n();
  const o = useApi<{ hostSwitch: boolean; companies: number; allowed: number }>('/api/owner/zatca/production');
  const [sure, setSure] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  if (o.error) return <ErrorNote error={o.error} onRetry={o.reload} />;
  if (!o.data) return <Loading />;
  const d = o.data;
  const run = async (allowed: boolean) => {
    setBusy(true); setMsg({});
    try { const r = await api<{ changed: number }>('/api/owner/zatca/production', { body: { allowed } }); setMsg({ ok: t('zp.done', { n: r.changed }) }); setSure(null); o.reload(); }
    catch (e) { setMsg({ bad: errorText(t, has, e) }); } finally { setBusy(false); }
  };
  return (
    <div className="card" id="oset-zatca">
      <h2>{t('zp.title')}</h2>
      <p className="small mut">{t('zp.hint')}</p>
      <table className="stack"><tbody>
        <tr><th>{t('zp.allowed')}</th><td id="zp-count">{t('zp.of', { n: d.allowed, total: d.companies })}</td></tr>
        <tr><th>{t('zp.host')}</th><td><span className={`badge ${d.hostSwitch ? 'good' : 'bad'}`} id="zp-host">{t(d.hostSwitch ? 'zp.hostOn' : 'zp.hostOff')}</span></td></tr>
      </tbody></table>
      {msg.ok && <div className="notice" id="zp-ok">{msg.ok}</div>}
      {msg.bad && <div className="notice bad" role="alert">{msg.bad}</div>}
      {sure === null ? (
        <div className="actions">
          <button className="b p" id="zp-allow" onClick={() => setSure(true)}>{t('zp.allowAll')}</button>
          <button className="b" id="zp-stop" onClick={() => setSure(false)}>{t('zp.stopAll')}</button>
        </div>) : (
        <div className="notice warn" id="zp-confirm">
          <p>{t(sure ? 'zp.sureAllow' : 'zp.sureStop', { total: d.companies })}</p>
          <div className="actions">
            <button className="b p" id="zp-yes" disabled={busy} onClick={() => void run(sure)}>{t('zp.yes')}</button>
            <button className="b" id="zp-no" disabled={busy} onClick={() => setSure(null)}>{t('zp.no')}</button>
          </div>
        </div>)}
    </div>
  );
}
