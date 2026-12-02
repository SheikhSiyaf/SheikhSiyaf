// The owner's dashboard (the whole business at a glance) and, below it, System health (what to check and maintain).
// Counts and totals only: nothing here shows a customer's name, email or books.
import { useApi } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { fmt } from '../money.ts';
import { navigate } from '../router.ts';
import { ErrorNote, Loading } from '../ui.tsx';

interface Money { currency: string; paidThisMonth: string; paidThisYear: string; open: string; overdue: string; overdueCount: number }
interface Overview {
  customers: { active: number; suspended: number; firms: number; direct: number; newLast30: number; companies: number; users: number; signedInLast7: number };
  trials: { inTrial: number; endingIn7: number; ended: number; paying: number; pastDue: number; cancelled: number; ordersWaiting: number; convertedLast30: number; signupsLast7: number; signupsUnverified: number };
  money: Money[]; support: { open: number; unread: number };
  einvoicing: { devicesSandbox: number; devicesSimulation: number; devicesProduction: number; companiesProductionAllowed: number; sentLast7: number; rejectedLast7: number };
  goLive: { migrating: number; waitingSignOff: number; live: number };
}
interface Health {
  time: string;
  facts: { database: { sizeBytes: number; migrations: number; latestMigration: string | null; connections: number; lastAuditAt: string | null };
    email: { queued: number; failed: number; oldestQueuedMinutes: number | null };
    einvoicing: { pending: number; rejected: number; oldestPendingMinutes: number | null; certsExpiringSoon: number };
    security: { lockedSignIns: number } };
  jobs: { job: string; on: boolean; lastRunAt: string | null; ok: boolean | null; late: boolean; everyMinutes: number }[];
  flags: { node: string; uptimeMinutes: number; memoryMb: number; commit: string | null; zatcaProduction: boolean; emailConfigured: boolean; outsideCalls: boolean; unfinishedShown: boolean };
  checks: { key: string; level: 'ok' | 'warn' | 'bad'; value: number | string | null }[];
}

const Tile = ({ label, value, sub, to, tone }: { label: string; value: string | number; sub?: string; to?: string; tone?: 'bad' | 'warn' }) => {
  const body = <><span>{label}</span><b className={`ltr ${tone ?? ''}`}>{value}</b>{sub && <span className="mut small">{sub}</span>}</>;
  return to ? <button className="stat linkish" onClick={() => navigate(to)}>{body}</button> : <div className="stat">{body}</div>;
};

export function OwnerDashboard() {
  const { t } = useI18n();
  const o = useApi<Overview>('/api/owner/dashboard');
  if (o.error) return <ErrorNote error={o.error} onRetry={o.reload} />;
  if (!o.data) return <Loading />;
  const d = o.data;
  const warn = (n: number): 'warn' | undefined => (n > 0 ? 'warn' : undefined);
  return (
    <>
      <div className="card" id="owner-dashboard">
        <div className="actions"><h2 style={{ margin: 0 }}>{t('od.title')}</h2><span className="spacer" /><button className="b small" onClick={o.reload}>{t('od.refresh')}</button></div>
        <h3>{t('od.customers')}</h3>
        <div className="stats">
          <Tile label={t('od.activeCustomers')} value={d.customers.active} sub={t('od.firmsDirect', { firms: d.customers.firms, direct: d.customers.direct })} to="/owner" />
          <Tile label={t('od.companies')} value={d.customers.companies} />
          <Tile label={t('od.users')} value={d.customers.users} sub={t('od.signedIn7', { n: d.customers.signedInLast7 })} />
          <Tile label={t('od.new30')} value={d.customers.newLast30} />
          <Tile label={t('od.suspended')} value={d.customers.suspended} tone={warn(d.customers.suspended)} />
        </div>
        <h3>{t('od.trials')}</h3>
        <div className="stats">
          <Tile label={t('od.inTrial')} value={d.trials.inTrial} sub={t('od.endingIn7', { n: d.trials.endingIn7 })} to="/owner/trials" />
          <Tile label={t('od.paying')} value={d.trials.paying} to="/owner/billing" />
          <Tile label={t('od.pastDue')} value={d.trials.pastDue} tone={d.trials.pastDue ? 'bad' : undefined} to="/owner/billing" />
          <Tile label={t('od.ordersWaiting')} value={d.trials.ordersWaiting} tone={warn(d.trials.ordersWaiting)} to="/owner/review" />
          <Tile label={t('od.converted30')} value={d.trials.convertedLast30} />
          <Tile label={t('od.signups7')} value={d.trials.signupsLast7} sub={t('od.unverified', { n: d.trials.signupsUnverified })} />
        </div>
        <h3>{t('od.money')}</h3>
        {d.money.length === 0 ? <p className="mut">{t('od.noMoney')}</p> : d.money.map((m) => (
          <div key={m.currency}>
            <div className="mut small">{m.currency}</div>
            <div className="stats">
              <Tile label={t('od.paidMonth')} value={fmt(m.paidThisMonth)} />
              <Tile label={t('od.paidYear')} value={fmt(m.paidThisYear)} />
              <Tile label={t('od.openInv')} value={fmt(m.open)} to="/owner/billing" />
              <Tile label={t('od.overdue')} value={fmt(m.overdue)} sub={t('od.overdueCount', { n: m.overdueCount })} tone={m.overdueCount ? 'bad' : undefined} to="/owner/billing" />
            </div>
          </div>))}
        <h3>{t('od.support')}</h3>
        <div className="stats">
          <Tile label={t('od.supportOpen')} value={d.support.open} to="/owner/support" />
          <Tile label={t('od.supportUnread')} value={d.support.unread} tone={warn(d.support.unread)} to="/owner/support" />
        </div>
        <h3>{t('od.einvoicing')}</h3>
        <div className="stats">
          <Tile label={t('od.sent7')} value={d.einvoicing.sentLast7} />
          <Tile label={t('od.rejected7')} value={d.einvoicing.rejectedLast7} tone={d.einvoicing.rejectedLast7 ? 'bad' : undefined} />
          <Tile label={t('od.devSandbox')} value={d.einvoicing.devicesSandbox} />
          <Tile label={t('od.devSim')} value={d.einvoicing.devicesSimulation} />
          <Tile label={t('od.devProd')} value={d.einvoicing.devicesProduction} sub={t('od.prodAllowed', { n: d.einvoicing.companiesProductionAllowed })} />
        </div>
        <h3>{t('od.goLive')}</h3>
        <div className="stats">
          <Tile label={t('od.migrating')} value={d.goLive.migrating} />
          <Tile label={t('od.waitingSign')} value={d.goLive.waitingSignOff} tone={warn(d.goLive.waitingSignOff)} />
          <Tile label={t('od.live')} value={d.goLive.live} />
        </div>
      </div>
      <SystemHealth />
    </>
  );
}

const ago = (iso: string | null, t: (k: Key, p?: Record<string, string | number>) => string) => {
  if (!iso) return t('sh.never');
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  return m < 60 ? t('sh.minAgo', { n: m }) : m < 2880 ? t('sh.hourAgo', { n: Math.round(m / 60) }) : t('sh.dayAgo', { n: Math.round(m / 1440) });
};

export function SystemHealth() {
  const { t } = useI18n();
  const h = useApi<Health>('/api/owner/health');
  if (h.error) return <div className="card" id="system-health"><ErrorNote error={h.error} onRetry={h.reload} /></div>;
  if (!h.data) return <div className="card" id="system-health"><Loading /></div>;
  const x = h.data;
  const worst = x.checks.some((c) => c.level === 'bad') ? 'bad' : x.checks.some((c) => c.level === 'warn') ? 'warn' : 'ok';
  const mb = (n: number) => `${(n / 1048576).toFixed(1)} MB`;
  return (
    <div className="card" id="system-health">
      <div className="actions"><h2 style={{ margin: 0 }}>{t('sh.title')}</h2>
        <span className={`badge ${worst === 'bad' ? 'bad' : worst === 'warn' ? 'warn' : 'good'}`} id="sh-overall">{t(`sh.level.${worst}` as Key)}</span>
        <span className="spacer" /><span className="mut small">{t('sh.checkedAt', { when: ago(x.time, t) })}</span><button className="b small" id="sh-refresh" onClick={h.reload}>{t('od.refresh')}</button></div>
      <p className="mut small">{t('sh.note')}</p>
      <div className="wrap"><table className="stack" id="sh-checks"><tbody>
        {x.checks.map((c) => (
          <tr key={c.key}><td><b>{t(`sh.check.${c.key}` as Key)}</b></td>
            <td><span className={`badge ${c.level === 'bad' ? 'bad' : c.level === 'warn' ? 'warn' : 'good'}`}>{t(`sh.level.${c.level}` as Key)}</span></td>
            <td className="mut">{t(`sh.say.${c.key}.${c.level}` as Key, { n: c.value ?? 0 })}</td></tr>))}
      </tbody></table></div>
      <h3>{t('sh.jobs')}</h3>
      <div className="wrap"><table className="stack" id="sh-jobs">
        <thead><tr><th>{t('sh.job')}</th><th>{t('sh.every')}</th><th>{t('sh.lastRun')}</th><th>{t('sh.state')}</th></tr></thead>
        <tbody>{x.jobs.map((j) => (
          <tr key={j.job}><td>{t(`sh.job.${j.job}` as Key)}</td><td>{t('sh.everyMin', { n: j.everyMinutes })}</td><td>{ago(j.lastRunAt, t)}</td>
            <td>{!j.on ? <span className="badge">{t('sh.off')}</span> : j.late || j.ok === false ? <span className="badge bad">{t(j.late ? 'sh.late' : 'sh.failed')}</span> : <span className="badge good">{t('sh.level.ok')}</span>}</td></tr>))}</tbody>
      </table></div>
      <h3>{t('sh.queues')}</h3>
      <div className="stats">
        <Tile label={t('sh.emailQueued')} value={x.facts.email.queued} sub={x.facts.email.oldestQueuedMinutes != null ? t('sh.oldest', { n: x.facts.email.oldestQueuedMinutes }) : undefined} />
        <Tile label={t('sh.emailFailed')} value={x.facts.email.failed} tone={x.facts.email.failed ? 'warn' : undefined} />
        <Tile label={t('sh.einvPending')} value={x.facts.einvoicing.pending} sub={x.facts.einvoicing.oldestPendingMinutes != null ? t('sh.oldest', { n: x.facts.einvoicing.oldestPendingMinutes }) : undefined} />
        <Tile label={t('sh.einvRejected')} value={x.facts.einvoicing.rejected} tone={x.facts.einvoicing.rejected ? 'warn' : undefined} />
        <Tile label={t('sh.certs')} value={x.facts.einvoicing.certsExpiringSoon} tone={x.facts.einvoicing.certsExpiringSoon ? 'warn' : undefined} />
        <Tile label={t('sh.locked')} value={x.facts.security.lockedSignIns} />
      </div>
      <h3>{t('sh.host')}</h3>
      <div className="wrap"><table className="stack" id="sh-host"><tbody>
        <tr><td>{t('sh.version')}</td><td className="ltr">{x.flags.commit ?? '—'} · Node {x.flags.node}</td></tr>
        <tr><td>{t('sh.uptime')}</td><td className="ltr">{Math.floor(x.flags.uptimeMinutes / 60)}h {x.flags.uptimeMinutes % 60}m · {x.flags.memoryMb} MB</td></tr>
        <tr><td>{t('sh.dbSize')}</td><td className="ltr">{mb(x.facts.database.sizeBytes)} · {x.facts.database.connections} {t('sh.connections')}</td></tr>
        <tr><td>{t('sh.migrations')}</td><td className="ltr">{x.facts.database.migrations} · {x.facts.database.latestMigration}</td></tr>
        <tr><td>{t('sh.lastChange')}</td><td>{ago(x.facts.database.lastAuditAt, t)}</td></tr>
        <tr><td>{t('sh.zatcaMode')}</td><td>{x.flags.zatcaProduction ? t('sh.zatcaProd') : t('sh.zatcaSandbox')}</td></tr>
        <tr><td>{t('sh.emailSetting')}</td><td>{x.flags.emailConfigured ? t('sh.on') : t('sh.queueOnly')}</td></tr>
        <tr><td>{t('sh.outside')}</td><td>{x.flags.outsideCalls ? t('sh.on') : t('sh.off')}</td></tr>
        <tr><td>{t('sh.unfinished')}</td><td>{x.flags.unfinishedShown ? t('sh.shown') : t('sh.hidden')}</td></tr>
      </tbody></table></div>
    </div>
  );
}
