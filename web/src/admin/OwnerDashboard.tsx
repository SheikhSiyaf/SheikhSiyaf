// The owner's dashboard: two figures only. Money and orders live under Payment review, support figures under Support,
// system health under its own tab. Counts only: nothing here shows a customer's name, email or books.
import { useApi } from '../api.ts';
import { useI18n } from '../i18n.tsx';
import { navigate } from '../router.ts';
import { ErrorNote, Loading } from '../ui.tsx';

interface Overview {
  customers: { active: number };
  trials: { inTrial: number; endingIn7: number };
}

export const Tile = ({ label, value, sub, to, tone }: { label: string; value: string | number; sub?: string; to?: string; tone?: 'bad' | 'warn' }) => {
  const body = <><span>{label}</span><b className={`ltr ${tone ?? ''}`}>{value}</b>{sub && <span className="mut small">{sub}</span>}</>;
  return to ? <button className="stat linkish" onClick={() => navigate(to)}>{body}</button> : <div className="stat">{body}</div>;
};

export function OwnerDashboard() {
  const { t } = useI18n();
  const o = useApi<Overview>('/api/owner/dashboard');
  if (o.error) return <ErrorNote error={o.error} onRetry={o.reload} />;
  if (!o.data) return <Loading />;
  const d = o.data;
  return (
    <div className="card" id="owner-dashboard">
      <div className="actions"><h2 style={{ margin: 0 }}>{t('od.title')}</h2><span className="spacer" /><button className="b small" onClick={o.reload}>{t('od.refresh')}</button></div>
      <div className="stats">
        <Tile label={t('od.activeCustomers')} value={d.customers.active} to="/owner" />
        <Tile label={t('od.trialCustomers')} value={d.trials.inTrial} sub={t('od.endingIn7', { n: d.trials.endingIn7 })} to="/owner/trials" />
      </div>
    </div>
  );
}
