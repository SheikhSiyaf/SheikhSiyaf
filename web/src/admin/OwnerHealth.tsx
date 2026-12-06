// Owner > System health: the database, the server, and which customers are facing a problem. Counts only, never a customer's books.
import { useApi } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { ErrorNote, Loading } from '../ui.tsx';
import { Tile } from './OwnerDashboard.tsx';

interface Health {
  time: string;
  facts: { database: { sizeBytes: number; migrations: number; latestMigration: string | null; connections: number; lastAuditAt: string | null } };
  jobs: { job: string; on: boolean; lastRunAt: string | null; ok: boolean | null; late: boolean; everyMinutes: number }[];
  flags: { node: string; uptimeMinutes: number; memoryMb: number; commit: string | null; zatcaProduction: boolean; emailConfigured: boolean; outsideCalls: boolean };
  checks: { key: string; level: 'ok' | 'warn' | 'bad'; value: number | string | null }[];
}
interface ClientIssue { id: string; name: string; failedEmails: number; rejectedInvoices: number; certsExpiring: number; overdueBilling: number; total: number }

const ago = (iso: string | null, t: (k: Key, p?: Record<string, string | number>) => string) => {
  if (!iso) return t('sh.never');
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  return m < 60 ? t('sh.minAgo', { n: m }) : m < 2880 ? t('sh.hourAgo', { n: Math.round(m / 60) }) : t('sh.dayAgo', { n: Math.round(m / 1440) });
};

export function OwnerHealth() {
  const { t } = useI18n();
  const h = useApi<Health>('/api/owner/health');
  const c = useApi<ClientIssue[]>('/api/owner/health/clients');
  if (h.error) return <div className="card" id="system-health"><ErrorNote error={h.error} onRetry={h.reload} /></div>;
  if (!h.data) return <div className="card" id="system-health"><Loading /></div>;
  const x = h.data;
  const bad = x.checks.some((k) => k.level === 'bad') || x.jobs.some((j) => j.on && (j.late || j.ok === false));
  const warn = x.checks.some((k) => k.level === 'warn') || (c.data?.length ?? 0) > 0;
  const worst = bad ? 'bad' : warn ? 'warn' : 'ok';
  const mb = (n: number) => `${(n / 1048576).toFixed(1)} MB`;
  const reload = () => { h.reload(); c.reload(); };
  return (
    <>
      <div className="card" id="system-health">
        <div className="actions"><h2 style={{ margin: 0 }}>{t('sh.title')}</h2>
          <span className={`badge ${worst === 'bad' ? 'bad' : worst === 'warn' ? 'warn' : 'good'}`} id="sh-overall">{t(`sh.level.${worst}` as Key)}</span>
          <span className="spacer" /><span className="mut small">{t('sh.checkedAt', { when: ago(x.time, t) })}</span><button className="b small" id="sh-refresh" onClick={reload}>{t('od.refresh')}</button></div>
        <p className="mut small">{t('sh.note')}</p>
        <h3>{t('sh.database')}</h3>
        <div className="stats">
          <Tile label={t('sh.dbSize')} value={mb(x.facts.database.sizeBytes)} sub={`${x.facts.database.connections} ${t('sh.connections')}`} />
          <Tile label={t('sh.migrations')} value={x.facts.database.migrations} sub={x.facts.database.latestMigration ?? undefined} />
          <Tile label={t('sh.lastChange')} value={ago(x.facts.database.lastAuditAt, t)} />
        </div>
        <h3>{t('sh.server')}</h3>
        <div className="wrap"><table className="stack" id="sh-checks"><tbody>
          {x.checks.map((k) => (
            <tr key={k.key}><td><b>{t(`sh.check.${k.key}` as Key)}</b></td>
              <td><span className={`badge ${k.level === 'bad' ? 'bad' : k.level === 'warn' ? 'warn' : 'good'}`}>{t(`sh.level.${k.level}` as Key)}</span></td>
              <td className="mut">{t(`sh.say.${k.key}.${k.level}` as Key, { n: k.value ?? 0 })}</td></tr>))}
        </tbody></table></div>
        <div className="wrap"><table className="stack" id="sh-jobs">
          <thead><tr><th>{t('sh.job')}</th><th>{t('sh.every')}</th><th>{t('sh.lastRun')}</th><th>{t('sh.state')}</th></tr></thead>
          <tbody>{x.jobs.map((j) => (
            <tr key={j.job}><td>{t(`sh.job.${j.job}` as Key)}</td><td>{t('sh.everyMin', { n: j.everyMinutes })}</td><td>{ago(j.lastRunAt, t)}</td>
              <td>{!j.on ? <span className="badge">{t('sh.off')}</span> : j.late || j.ok === false ? <span className="badge bad">{t(j.late ? 'sh.late' : 'sh.failed')}</span> : <span className="badge good">{t('sh.level.ok')}</span>}</td></tr>))}</tbody>
        </table></div>
        <div className="wrap"><table className="stack" id="sh-host"><tbody>
          <tr><td>{t('sh.version')}</td><td className="ltr">{x.flags.commit ?? '—'} · Node {x.flags.node}</td></tr>
          <tr><td>{t('sh.uptime')}</td><td className="ltr">{Math.floor(x.flags.uptimeMinutes / 60)}h {x.flags.uptimeMinutes % 60}m · {x.flags.memoryMb} MB</td></tr>
          <tr><td>{t('sh.zatcaMode')}</td><td>{x.flags.zatcaProduction ? t('sh.zatcaProd') : t('sh.zatcaSandbox')}</td></tr>
          <tr><td>{t('sh.emailSetting')}</td><td>{x.flags.emailConfigured ? t('sh.on') : t('sh.queueOnly')}</td></tr>
        </tbody></table></div>
      </div>
      <div className="card" id="sh-clients">
        <h2 style={{ marginTop: 0 }}>{t('sh.clients')}</h2>
        {c.error ? <ErrorNote error={c.error} onRetry={c.reload} /> : !c.data ? <Loading /> : c.data.length === 0 ? <p className="mut" id="sh-clients-none">{t('sh.clientsNone')}</p> : (
          <div className="wrap"><table className="stack">
            <thead><tr><th>{t('own.customer')}</th><th className="num">{t('sh.emailFailed')}</th><th className="num">{t('sh.einvRejected')}</th><th className="num">{t('sh.certs')}</th><th className="num">{t('sh.overdueBilling')}</th></tr></thead>
            <tbody>{c.data.map((r) => (
              <tr key={r.id}><td><b>{r.name}</b></td>
                <td className="num" data-label={t('sh.emailFailed')}>{r.failedEmails || '—'}</td>
                <td className="num" data-label={t('sh.einvRejected')}>{r.rejectedInvoices || '—'}</td>
                <td className="num" data-label={t('sh.certs')}>{r.certsExpiring || '—'}</td>
                <td className="num" data-label={t('sh.overdueBilling')}>{r.overdueBilling || '—'}</td></tr>))}</tbody>
          </table></div>)}
      </div>
    </>
  );
}
