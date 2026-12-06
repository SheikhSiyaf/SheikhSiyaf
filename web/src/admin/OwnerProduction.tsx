// ZATCA Production access, company by company (shown in the owner's Settings).
import { useState } from 'react';
import { api, useApi } from '../api.ts';
import { useI18n } from '../i18n.tsx';
import { ErrorNote, Loading } from '../ui.tsx';

interface ProdRow { companyId: string; companyName: string; firmName: string; enabled: boolean; productionAllowed: boolean; devicesSimulation: number; devicesProduction: number }

/** ZATCA Production, company by company: the owner's allowance (the host switch ZATCA_PRODUCTION is the other half). Nothing here calls ZATCA. */
export function ProductionAccess() {
  const { t } = useI18n();
  const p = useApi<{ hostSwitchOn: boolean; companies: ProdRow[] }>('/api/owner/einvoicing');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>();
  if (p.error) return <ErrorNote error={p.error} onRetry={p.reload} />;
  if (!p.data) return <Loading />;
  const set = async (c: ProdRow, allowed: boolean) => {
    if (!allowed && !window.confirm(t('od.prodSure', { name: c.companyName }))) return;
    setBusy(true); setErr(undefined);
    try { await api(`/api/owner/einvoicing/${c.companyId}/production`, { body: { allowed } }); p.reload(); } catch (e) { setErr(e); } finally { setBusy(false); }
  };
  return (
    <div className="card" id="owner-production">
      <h3 style={{ marginTop: 0 }}>{t('od.prodTitle')}</h3>
      <p className="small">{p.data.hostSwitchOn ? t('od.prodHostOn') : t('od.prodHostOff')}</p>
      {err !== undefined && <ErrorNote error={err} />}
      {p.data.companies.length === 0 ? <p className="small">{t('od.prodNone')}</p> : (
        <table className="tbl"><tbody>
          {p.data.companies.map((c) => (
            <tr key={c.companyId} data-company={c.companyId}>
              <td>{c.companyName}<div className="small">{c.firmName}</div></td>
              <td className="small">{t('od.prodSim', { n: c.devicesSimulation })}<br />{t('od.prodLive', { n: c.devicesProduction })}</td>
              <td>{c.productionAllowed ? t('od.prodOk') : t('od.prodNo')}</td>
              <td className="num"><button className="b small" disabled={busy} onClick={() => void set(c, !c.productionAllowed)}>{c.productionAllowed ? t('od.prodStop') : t('od.prodAllow')}</button></td>
            </tr>
          ))}
        </tbody></table>
      )}
    </div>
  );
}

