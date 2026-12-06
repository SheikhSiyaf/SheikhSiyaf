// The owner's dashboard: four headline figures with trends, two charts (revenue by plan, e-invoices sent and rejected) and a customer table.
// Counts, totals and statuses only: nothing here shows anyone's books. Tiles for the other pages stay in Payment review, Support and System health.
import { setActingTenant, useApi } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { fmt } from '../money.ts';
import { navigate } from '../router.ts';
import { ErrorNote, Loading } from '../ui.tsx';
import { Lines, Spark, StackedBars, type Series } from './charts.tsx';

interface Overview { customers: { active: number }; trials: { inTrial: number; endingIn7: number } }
interface Charts {
  months: string[]; customersByMonth: { month: string; customers: number }[]; revenueByMonth: { month: string; plan: string; amount: string }[];
  einvoiceDays: { day: string; sent: number; rejected: number }[]; mrr: string;
  customers: { id: string; name: string; kind: 'firm' | 'company'; status: 'active' | 'suspended'; plan: string | null; subscription: string | null; monthly: string; zatca: 'none' | 'simulation' | 'production' | 'error' }[];
}

export const Tile = ({ label, value, sub, to, tone }: { label: string; value: string | number; sub?: string; to?: string; tone?: 'bad' | 'warn' }) => {
  const body = <><span>{label}</span><b className={`ltr ${tone ?? ''}`}>{value}</b>{sub && <span className="mut small">{sub}</span>}</>;
  return to ? <button className="stat linkish" onClick={() => navigate(to)}>{body}</button> : <div className="stat">{body}</div>;
};

const ZATCA_BADGE = { none: '', simulation: 'warn', production: 'good', error: 'bad' } as const;

export function OwnerDashboard() {
  const { t, lang } = useI18n();
  const o = useApi<Overview>('/api/owner/dashboard');
  const c = useApi<Charts>('/api/owner/dashboard/charts');
  if (o.error) return <ErrorNote error={o.error} onRetry={o.reload} />;
  if (c.error) return <ErrorNote error={c.error} onRetry={c.reload} />;
  if (!o.data || !c.data) return <Loading />;
  const d = o.data, x = c.data;
  const monthName = (m: string) => new Date(Number(m.slice(0, 4)), Number(m.slice(5)) - 1, 1).toLocaleDateString(lang === 'ar' ? 'ar-SA' : 'en-GB', { month: 'short' });
  const dayName = (s: string) => `${Number(s.slice(8))}/${Number(s.slice(5, 7))}`;
  const money = (n: number) => fmt(n.toFixed(2));
  // revenue by plan: the three biggest plans, everything else folded into "Other"
  const plans = [...new Set(x.revenueByMonth.map((r) => r.plan))];
  const total = (p: string) => x.revenueByMonth.filter((r) => r.plan === p).reduce((s, r) => s + Number(r.amount), 0);
  const top = plans.sort((a, b) => total(b) - total(a)).slice(0, 3);
  const monthly = (pred: (p: string) => boolean): number[] => x.months.map((m) => x.revenueByMonth.filter((r) => r.month === m && pred(r.plan)).reduce((s, r) => s + Number(r.amount), 0));
  const revSeries: Series[] = top.map((p) => ({ name: p, values: monthly((q) => q === p) }));
  if (plans.length > 3) revSeries.push({ name: t('od.other'), values: monthly((q) => !top.includes(q)) });
  const revTotals = monthly(() => true);
  const sentSeries: Series = { name: t('od.sent'), values: x.einvoiceDays.map((e) => e.sent) };
  const rejSeries: Series = { name: t('od.rejected'), values: x.einvoiceDays.map((e) => e.rejected) };
  const sent = sentSeries.values.reduce((s, v) => s + v, 0), rej = rejSeries.values.reduce((s, v) => s + v, 0);
  const rate = sent + rej > 0 ? `${((sent / (sent + rej)) * 100).toFixed(1)}%` : '—';
  const custNow = x.customersByMonth[x.customersByMonth.length - 1]?.customers ?? 0, custPrev = x.customersByMonth[x.customersByMonth.length - 2]?.customers ?? custNow;
  const grew = custNow - custPrev;
  const open = (cu: { id: string; name: string; kind: string }) => {
    setActingTenant(cu.id);
    try { sessionStorage.setItem('nb_acting_name', cu.name); sessionStorage.setItem('nb_acting_kind', cu.kind); } catch { /* not kept */ }
    navigate('/admin/clients');
  };
  return (
    <div id="owner-dashboard">
      <div className="actions" style={{ marginBottom: 10 }}><h2 style={{ margin: 0 }}>{t('od.title')}</h2><span className="spacer" /><button className="b small" onClick={() => { o.reload(); c.reload(); }}>{t('od.refresh')}</button></div>
      <div className="kpis">
        <div className="card kpi" id="kpi-mrr"><small>{t('od.mrr')}</small><b className="ltr">{t('od.sar')} {fmt(Number(x.mrr).toFixed(2))}</b><small>{t('od.mrrSub')}</small><Spark values={revTotals} label={t('od.mrr')} /></div>
        <div className="card kpi" id="kpi-customers"><small>{t('od.activeCustomers')}</small><b className="ltr">{d.customers.active}</b><small className={grew > 0 ? 'up' : ''}>{grew > 0 ? '▲ ' : ''}{t('od.newThisMonth', { n: Math.max(grew, 0) })}</small><Spark values={x.customersByMonth.map((e) => e.customers)} color="var(--ch3)" label={t('od.activeCustomers')} /></div>
        <div className="card kpi" id="kpi-trials"><small>{t('od.trialCustomers')}</small><b className="ltr">{d.trials.inTrial}</b><small>{t('od.endingIn7', { n: d.trials.endingIn7 })}</small></div>
        <div className="card kpi" id="kpi-einv"><small>{t('od.einv14')}</small><b className="ltr">{sent}</b><small>{t('od.clearance', { rate })}</small><Spark values={sentSeries.values} color="var(--ch2)" label={t('od.einv14')} /></div>
      </div>
      <div className="charts">
        <div className="card" id="chart-revenue"><h3 style={{ marginTop: 0 }}>{t('od.chartRevenue')}</h3><div className="mut small">{t('od.chartRevenueSub')}</div>
          <StackedBars labels={x.months.map(monthName)} series={revSeries.length ? revSeries : [{ name: t('od.revenue'), values: revTotals }]} fmtV={money} ariaLabel={t('od.chartRevenue')} tableTitle={t('od.viewTable')} /></div>
        <div className="card" id="chart-einv"><h3 style={{ marginTop: 0 }}>{t('od.chartEinv')}</h3><div className="mut small">{t('od.chartEinvSub')}</div>
          <Lines labels={x.einvoiceDays.map((e) => dayName(e.day))} series={[sentSeries, rejSeries]} fmtV={(n) => String(n)} ariaLabel={t('od.chartEinv')} tableTitle={t('od.viewTable')} /></div>
      </div>
      <div className="card" id="owner-customers">
        <div className="actions"><h3 style={{ margin: 0 }}>{t('od.tableTitle')}</h3><span className="spacer" /><button className="link" onClick={() => navigate('/owner')}>{t('od.viewAll')}</button></div>
        {x.customers.length === 0 ? <p className="mut">{t('own.none')}</p> : (
          <div className="wrap"><table className="stack">
            <thead><tr><th>{t('own.customer')}</th><th>{t('own.type')}</th><th>{t('bill.status')}</th><th>{t('bill.plan')}</th><th>{t('od.zatca')}</th><th className="num">{t('od.monthly')}</th><th /></tr></thead>
            <tbody>{x.customers.slice(0, 8).map((cu) => (
              <tr key={cu.id} className={cu.status === 'suspended' ? 'mut' : ''}>
                <td><b>{cu.name}</b></td>
                <td data-label={t('own.type')}>{t(`own.kind.${cu.kind}` as Key)}</td>
                <td data-label={t('bill.status')}><span className={`badge ${cu.status === 'active' ? 'good' : 'bad'}`}>{t(cu.status === 'active' ? 'od.active' : 'admin.suspended')}</span>{cu.subscription && cu.subscription !== 'active' && <> <span className="badge">{t(`bill.st.${cu.subscription}` as Key)}</span></>}</td>
                <td data-label={t('bill.plan')}>{cu.plan ?? <span className="mut">{t('bill.noPlan')}</span>}</td>
                <td data-label={t('od.zatca')}><span className={`badge ${ZATCA_BADGE[cu.zatca]}`}>{t(`od.zatca.${cu.zatca}` as Key)}</span></td>
                <td className="num ltr" data-label={t('od.monthly')}>{Number(cu.monthly) > 0 ? fmt(Number(cu.monthly).toFixed(2)) : '—'}</td>
                <td className="num"><span className="actions" style={{ justifyContent: 'flex-end' }}>
                  <button className="b small p" disabled={cu.status !== 'active'} onClick={() => open(cu)}>{t('own.open')}</button>
                  <button className="b small" onClick={() => navigate('/owner/billing')}>{t('od.manage')}</button></span></td>
              </tr>))}</tbody>
          </table></div>)}
      </div>
    </div>
  );
}
