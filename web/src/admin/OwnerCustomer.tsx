// Owner > Customers > one customer, as on the Owner board: the tabs Overview, Subscription and invoices, Free trial, Support
// conversations, and Users and companies. Everything on it is read from what the platform already keeps about the customer (the
// same lists the Customers, Billing, Trials and Support pages use); the actions stay on those pages.
import { useState } from 'react';
import { useApi } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { fmt } from '../money.ts';
import { navigate } from '../router.ts';
import { BannerAction, ErrorNote, Loading } from '../ui.tsx';

interface Tenant { id: string; name: string; kind: 'firm' | 'company'; status: 'active' | 'suspended'; createdAt: string; companies: number; users: number; admins: string | null; removedAt: string | null }
interface Sub { planName: string; cycle: 'monthly' | 'yearly'; status: string; startedOn: string; trialEnds: string | null; nextBillOn: string; price?: string }
interface BillCustomer { firmId: string; subscription: Sub | null; owed: string; overdue: string }
interface Inv { firmId: string; number: string; issuedOn: string; dueOn: string; total: string; currency: string; status: string }
interface TrialRow { firmId: string; label: string; endsAt: string | null; daysLeft: number | null; companies: string[]; adminName: string | null; adminEmail: string | null; lastLoginAt: string | null }
interface Thread { id: string; firmId: string; subject: string; status: 'open' | 'answered' | 'closed'; lastMessageAt: string }

const TABS = ['overview', 'sub', 'trial', 'support', 'users'] as const;
type TabKey = (typeof TABS)[number];

export function OwnerCustomer({ id, onOpen }: { id: string; onOpen: (x: { id: string; name: string; kind: string }) => void }) {
  const { t, lang } = useI18n();
  const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(lang === 'ar' ? 'ar-SA-u-ca-gregory-nu-latn' : 'en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Riyadh' }) : '—');
  const tenants = useApi<Tenant[]>('/api/owner/tenants');
  const billing = useApi<{ customers: BillCustomer[] }>('/api/owner/billing');
  const invoices = useApi<Inv[]>('/api/owner/billing/invoices');
  const trials = useApi<{ trials: TrialRow[] }>('/api/owner/trials');
  const threads = useApi<Thread[]>('/api/support/threads');
  const [tab, setTab] = useState<TabKey>('overview');
  if (tenants.error) return <ErrorNote error={tenants.error} onRetry={tenants.reload} />;
  if (!tenants.data) return <Loading />;
  const c = tenants.data.find((x) => x.id === id);
  if (!c) return <div className="card" id="ocust-gone"><div className="mut">{t('own.none')}</div><div className="actions"><button className="b" onClick={() => navigate('/owner')}>{t('own.tab.customers')}</button></div></div>;
  const bill = billing.data?.customers.find((x) => x.firmId === id);
  const sub = bill?.subscription ?? null;
  const invs = (invoices.data ?? []).filter((x) => x.firmId === id);
  const trial = trials.data?.trials.find((x) => x.firmId === id);
  const mine = (threads.data ?? []).filter((x) => x.firmId === id);
  const status = c.removedAt ? t('own.removedBadge') : c.status === 'active' ? t('admin.active') : t('admin.suspended');
  const label: Record<TabKey, string> = { overview: t('ocust.tab.overview'), sub: t('ocust.tab.sub'), trial: t('own.tab.trials'), support: t('own.tab.support'), users: t('ocust.tab.users') };
  const kv = (rows: [string, string][]) => <dl className="kv" style={{ margin: 0 }}>{rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>;
  return (
    <>
      <BannerAction><button className="b p" id="ocust-back" onClick={() => navigate('/owner')}>{t('own.tab.customers')}</button></BannerAction>
      <div className="chips" role="tablist" id="ocust-tabs" style={{ marginBottom: 14 }}>
        {TABS.map((k, i) => <button key={k} id={`ocust-tab-${i}`} role="tab" aria-selected={tab === k} className={`chip${tab === k ? ' on' : ''}`} onClick={() => setTab(k)}>{label[k]}</button>)}
      </div>
      {tab === 'overview' && <>
        <div className="grid">
          <div className="card fig"><small>{t('own.booksCol')}</small><b>{c.companies}</b></div>
          <div className="card fig"><small>{t('own.usersCol')}</small><b>{c.users}</b></div>
          <div className="card fig"><small>{t('bill.status')}</small><b>{status}</b></div>
        </div>
        <div className="card" id="ocust-overview">
          <h2>{c.name}</h2>
          {kv([[t('own.type'), t(`own.kind.${c.kind}`)], [t('bill.status'), status], [t('bill.plan'), sub?.planName ?? '—'], [t('own.admins'), c.admins ?? '—']])}
          <div className="actions" style={{ marginTop: 12 }}><button className="b p" id="ocust-open" disabled={c.status !== 'active' || Boolean(c.removedAt)} onClick={() => onOpen(c)}>{t('own.open')}</button></div>
        </div>
      </>}
      {tab === 'sub' && <>
        <div className="card" id="ocust-sub">
          <h2>{t('bill.plan')}</h2>
          {sub ? kv([[t('bill.plan'), sub.planName], [t('bill.cycle'), t(`bill.cycle.${sub.cycle}` as Key)], [t('bill.status'), t(`bill.st.${sub.status}` as Key)], [t('bill.nextBill'), day(sub.nextBillOn)]]) : <div className="mut">—</div>}
        </div>
        <div className="card" id="ocust-invoices">
          <h2>{t('bill.invoices')}</h2>
          {invs.length === 0 ? <div className="mut">—</div> : (
            <div className="wrap"><table className="stack"><thead><tr><th>{t('bill.number')}</th><th>{t('bill.issuedOn')}</th><th>{t('bill.dueOn')}</th><th className="num">{t('bill.total')}</th><th>{t('bill.status')}</th></tr></thead>
              <tbody>{invs.map((x) => <tr key={x.number}><td>{x.number}</td><td data-label={t('bill.issuedOn')}>{day(x.issuedOn)}</td><td data-label={t('bill.dueOn')}>{day(x.dueOn)}</td><td className="num" data-label={t('bill.total')}>{x.currency} {fmt(x.total)}</td><td data-label={t('bill.status')}><span className={`badge ${x.status === 'paid' ? 'good' : x.status === 'overdue' ? 'bad' : ''}`}>{t(`bill.st.${x.status}` as Key)}</span></td></tr>)}</tbody></table></div>)}
        </div>
      </>}
      {tab === 'trial' && <div className="card" id="ocust-trial">
        <h2>{t('own.tab.trials')}</h2>
        {trial ? kv([[t('bill.status'), t(`trials.s.${trial.label === 'ended' ? 'in_grace' : trial.label}` as Key)], [t('trials.col.ends'), day(trial.endsAt)], [t('ocust.daysLeft'), trial.daysLeft === null ? '—' : String(trial.daysLeft)]]) : <div className="mut">{t('ocust.noTrial')}</div>}
      </div>}
      {tab === 'support' && <div className="card" id="ocust-support">
        <h2>{t('own.tab.support')}</h2>
        {mine.length === 0 ? <div className="mut">{t('sup.none')}</div> : (
          <div className="wrap"><table className="stack"><thead><tr><th>{t('sup.subject')}</th><th>{t('bill.status')}</th><th>{t('bill.issuedOn')}</th></tr></thead>
            <tbody>{mine.map((x) => <tr key={x.id}><td><a href="/owner/support" onClick={(e) => { e.preventDefault(); navigate('/owner/support'); }}>{x.subject}</a></td><td data-label={t('bill.status')}><span className={`badge ${x.status === 'open' ? 'warn' : x.status === 'answered' ? 'good' : ''}`}>{t(`sup.st.${x.status}` as Key)}</span></td><td data-label={t('bill.issuedOn')}>{day(x.lastMessageAt)}</td></tr>)}</tbody></table></div>)}
      </div>}
      {tab === 'users' && <div className="card" id="ocust-users">
        <h2>{t('ocust.tab.users')}</h2>
        {kv([[t('own.usersCol'), String(c.users)], [t('own.booksCol'), String(c.companies)], [t('own.admins'), c.admins ?? '—'], ...(trial?.companies.length ? [[t('ocust.companyNames'), trial.companies.join(', ')] as [string, string]] : []), ...(trial?.lastLoginAt ? [[t('ocust.lastSignIn'), day(trial.lastLoginAt)] as [string, string]] : [])])}
      </div>}
    </>
  );
}
