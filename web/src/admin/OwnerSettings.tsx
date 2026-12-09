// The platform owner's Settings: the sign-in (main) email, an optional backup email, which email service is in use (never its
// key) and a test email. More settings will be added here. The main email is the account's login, so changing it goes through
// a link sent to the new address (src/api/auth.ts, db/migrations/0069).
import { useEffect, useState } from 'react';
import { navigate } from '../router.ts';
import { api, useApi } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { ChangeEmailForm } from '../pages/ChangeEmailForm.tsx';
import { ErrorNote, Loading, errorText } from '../ui.tsx';
import { PaymentSettings } from './PaymentSettings.tsx';
import { ZatcaProductionCard } from './ZatcaProduction.tsx';
import { OwnerPlans } from './Billing.tsx';
import { OwnerPayments } from './OwnerPayments.tsx';

interface Test { id: string; createdAt: string; to: string; status: 'queued' | 'sending' | 'sent' | 'failed'; attempts: number; lastError: string | null; sentAt: string | null }
interface Settings {
  email: string; backupEmail: string | null; backupVerified: boolean; twoFactor: boolean;
  pending: { purpose: 'main' | 'backup'; newEmail: string; expiresAt: string }[];
  service: { provider: string; from: string; keySet: boolean };
  tests: Test[];
  name: string;
  notifications: { key: string; enabled: boolean }[];
}
interface HistoryRow { at: string; by: string | null; setting: 'prices' | 'bank' | 'zatca'; detail: Record<string, unknown>; reason: string | null }
const ALERTS = ['payment_waiting', 'support_waiting', 'trial_ending', 'zatca_error', 'health_bad'] as const;
const when = (iso: string) => iso.replace('T', ' ').slice(0, 16);

export function OwnerSettings() {
  const { t, has } = useI18n();
  const s = useApi<Settings>('/api/owner/settings');
  const [layer, setLayer] = useState<0 | 1>(1);   // 0 = My account, 1 = Platform (as in the design)
  const [sec, setSec] = useState(() => (typeof location !== 'undefined' && location.pathname.startsWith('/owner/payments') ? 'bank' : 'prices'));   // the old Payments address opens its topic
  const [listOnly, setListOnly] = useState(() => typeof window !== 'undefined' && !location.pathname.startsWith('/owner/payments') && window.matchMedia?.('(max-width: 760px)').matches);   // a phone sees the list first
  const [editing, setEditing] = useState<'main' | 'backup'>();
  const [msg, setMsg] = useState<string>();
  const [testBusy, setTestBusy] = useState(false);
  const [testError, setTestError] = useState<string>();
  if (s.error) return <ErrorNote error={s.error} onRetry={s.reload} />;
  if (!s.data) return <Loading />;
  const d = s.data;
  const pendingOf = (p: 'main' | 'backup') => d.pending.find((x) => x.purpose === p);
  const sent = (email: string) => { setEditing(undefined); setMsg(t('emailset.sent', { email })); s.reload(); };
  const sendTest = async () => {
    setTestBusy(true); setTestError(undefined);
    try { await api('/api/owner/settings/test-email', { body: {} }); s.reload(); }
    catch (e) { setTestError(errorText(t, has, e)); } finally { setTestBusy(false); }
  };
  const provider = d.service.provider === 'none' ? t('oset.service.none') : d.service.provider;

  const SECS: [string, 0 | 1][] = [['profile', 0], ['signin', 0], ['notify', 0], ['prices', 1], ['bank', 1], ['zatca', 1], ['email', 1], ['history', 1]];
  const label = (id: string) => (id === 'profile' ? t('oset.profile.title') : id === 'notify' ? t('oset.notify.title') : id === 'history' ? t('oset.history.title') : id === 'signin' ? t('oset.sec.signin') : id === 'prices' ? t('oset.sec.prices') : id === 'bank' ? t('pay.switch') : id === 'zatca' ? t('zp.title') : t('oset.service.title'));
  const pick = (id: string, l: 0 | 1) => { setLayer(l); setSec(id); setListOnly(false); setMsg(undefined); };
  const items = SECS.filter(([, l]) => l === layer);
  return (
    <>
      {msg && <div className="notice" id="oset-msg">{msg}</div>}
      <div className="set-tabs" role="tablist" aria-label={t('oset.sec.layer')}>
        {([[0, t('account.title')], [1, t('oset.sec.platform')]] as [0 | 1, string][]).map(([l, name]) => (
          <button key={l} role="tab" aria-selected={layer === l} id={`oset-tab-${l}`} className="chip-tab" onClick={() => { setLayer(l); setSec(SECS.find(([, x]) => x === l)![0]); setListOnly(true && typeof window !== 'undefined' && !!window.matchMedia?.('(max-width: 760px)').matches); }}>{name}</button>
        ))}
      </div>
      <div className={`set-wrap${listOnly ? '' : ' open'}`}>
        <nav className="set-nav card" aria-label={t('oset.sec.layer')}>
          <div className="set-items">
            {items.map(([id]) => (
              <button key={id} id={`oset-nav-${id}`} className={sec === id ? 'on' : ''} aria-current={sec === id ? 'page' : undefined} onClick={() => pick(id, layer)}>
                <span>{label(id)}</span>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="chev"><path d="M9 6l6 6-6 6" /></svg>
              </button>
            ))}
          </div>
        </nav>
        <div className="set-detail">
          <button className="b set-back" onClick={() => setListOnly(true)}>← {t('oset.back')}</button>
          <p className="mut set-sub">{t(layer === 0 ? 'oset.sub.account' : 'oset.sub.platform')}</p>
          {sec === 'profile' && <ProfileCard d={d} onSaved={() => { s.reload(); }} />}
          {sec === 'notify' && <NotifyCard d={d} onChanged={() => s.reload()} />}
          {sec === 'history' && <HistoryCard />}
          {sec === 'signin' && <>
      <div className="card" id="oset-main">
        <h2>{t('oset.main.title')}</h2>
        <div className="small mut" style={{ marginBottom: 6 }}>{t('oset.main.hint')}</div>
        <div><b className="ltr" id="oset-main-email">{d.email}</b></div>
        {pendingOf('main') && <div className="small mut">{t('oset.pending', { email: pendingOf('main')!.newEmail, time: when(pendingOf('main')!.expiresAt) })}</div>}
        {editing === 'main'
          ? <ChangeEmailForm purpose="main" twoFactor={d.twoFactor} idPrefix="oset-main" onSent={sent} onCancel={() => setEditing(undefined)} />
          : <div className="actions" style={{ marginTop: 8 }}><button className="b" id="oset-main-change" onClick={() => { setMsg(undefined); setEditing('main'); }}>{t('oset.change')}</button></div>}
      </div>

      <div className="card" id="oset-backup">
        <h2>{t('oset.backup.title')}</h2>
        <div className="small mut" style={{ marginBottom: 6 }}>{t('oset.backup.hint')}</div>
        {d.backupEmail
          ? <div><b className="ltr" id="oset-backup-email">{d.backupEmail}</b> <span className={`badge ${d.backupVerified ? 'good' : ''}`}>{t(d.backupVerified ? 'oset.backup.confirmed' : 'oset.backup.unconfirmed')}</span></div>
          : <div className="mut" id="oset-backup-none">{t('oset.backup.none')}</div>}
        {pendingOf('backup') && <div className="small mut">{t('oset.pending', { email: pendingOf('backup')!.newEmail, time: when(pendingOf('backup')!.expiresAt) })}</div>}
        {editing === 'backup'
          ? <ChangeEmailForm purpose="backup" twoFactor={d.twoFactor} idPrefix="oset-backup" onSent={sent} onCancel={() => setEditing(undefined)} />
          : <div className="actions" style={{ marginTop: 8 }}><button className="b" id="oset-backup-change" onClick={() => { setMsg(undefined); setEditing('backup'); }}>{t(d.backupEmail ? 'oset.change' : 'oset.add')}</button></div>}
      </div>

            <div className="card" id="oset-security">
              <h2>{t('oset.sec.signin')}</h2>
              <p className="small mut">{t('oset.security.link')}</p>
              <div className="actions"><button className="b" id="oset-security-open" onClick={() => navigate('/security')}>{t('security.title')}</button></div>
            </div>
            <PasswordCard twoFactor={d.twoFactor} />
          </>}
          {sec === 'prices' && <>
            <PaymentSettings />
            <OwnerPlans />
          </>}
          {sec === 'bank' && <OwnerPayments />}
          {sec === 'zatca' && <ZatcaProductionCard />}
          {sec === 'email' && <>
      <div className="card" id="oset-service">
        <h2>{t('oset.service.title')}</h2>
        <table className="stack"><tbody>
          <tr><th>{t('oset.service.provider')}</th><td>{provider}</td></tr>
          <tr><th>{t('oset.service.from')}</th><td className="ltr">{d.service.from}</td></tr>
          <tr><th>{t('oset.service.key')}</th><td><span className={`badge ${d.service.keySet ? 'good' : 'bad'}`}>{t(d.service.keySet ? 'oset.service.keySet' : 'oset.service.keyMissing')}</span></td></tr>
        </tbody></table>
      </div>

      <div className="card" id="oset-test">
        <h2>{t('oset.test.title')}</h2>
        <div className="small mut" style={{ marginBottom: 6 }}>{t('oset.test.hint')}</div>
        {testError && <div className="notice bad" role="alert" id="oset-test-error">{testError}</div>}
        <div className="actions"><button className="b p" id="oset-test-send" disabled={testBusy} onClick={() => void sendTest()}>{t('oset.test.send')}</button>{testBusy && <Loading />}</div>
        {d.tests.length === 0 ? <div className="small mut" style={{ marginTop: 8 }}>{t('oset.test.none')}</div> : (
          <div className="wrap" style={{ marginTop: 8 }}><table id="oset-test-list">
            <thead><tr><th>{t('oset.test.when')}</th><th>{t('oset.test.to')}</th><th>{t('oset.test.status')}</th></tr></thead>
            <tbody>{d.tests.map((x) => (
              <tr key={x.id}>
                <td className="ltr">{when(x.createdAt)}</td><td className="ltr">{x.to}</td>
                <td><span className={`badge ${x.status === 'sent' ? 'good' : x.status === 'failed' ? 'bad' : ''}`}>{t(`oset.test.st.${x.status}` as Key)}</span>
                  {x.lastError && <div className="small bad">{x.lastError}</div>}</td>
              </tr>))}</tbody>
          </table></div>)}
        <div className="small mut" style={{ marginTop: 8 }}>{t('oset.test.sentNote')}</div>
      </div>

          </>}
        </div>
      </div>
    </>
  );
}

/** Profile: the name the rest of the team sees. The role is set by another owner. Language and appearance follow the buttons in the header. */
function ProfileCard({ d, onSaved }: { d: Settings; onSaved: () => void }) {
  const { t, has } = useI18n();
  const [name, setName] = useState(d.name);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [ok, setOk] = useState(false);
  const save = async () => {
    setBusy(true); setErr(undefined); setOk(false);
    try { await api('/api/owner/settings/profile', { method: 'PUT', body: { name } }); setOk(true); onSaved(); }
    catch (e) { setErr(errorText(t, has, e)); } finally { setBusy(false); }
  };
  return (
    <div className="card" id="oset-profile">
      <h2>{t('oset.profile.title')}</h2>
      <p className="small mut">{t('oset.profile.hint')}</p>
      {err && <div className="notice bad" role="alert" id="oset-profile-error">{err}</div>}
      {ok && <div className="notice" id="oset-profile-ok">{t('staff.saved')}</div>}
      <label className="f">{t('staff.name')}<input id="oset-profile-name" value={name} maxLength={120} onChange={(e) => { setName(e.target.value); setOk(false); }} /></label>
      <label className="f">{t('staff.role')}<input id="oset-profile-role" value={t('own.role')} disabled readOnly /></label>
      <p className="small mut">{t('oset.profile.roleNote')}</p>
      <div className="actions"><button className="b p" id="oset-profile-save" disabled={busy || name.trim().length < 2} onClick={() => void save()}>{t('save')}</button></div>
    </div>
  );
}

/** Password: needs the current one (and the authenticator code when two-factor is on); ends every other sign-in. */
function PasswordCard({ twoFactor }: { twoFactor: boolean }) {
  const { t, has } = useI18n();
  const [cur, setCur] = useState('');
  const [nw, setNw] = useState('');
  const [again, setAgain] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [ok, setOk] = useState(false);
  const mismatch = again !== '' && again !== nw;
  const save = async () => {
    setBusy(true); setErr(undefined); setOk(false);
    try {
      await api('/api/me/password', { body: { current: cur, next: nw, code: twoFactor ? code : undefined } });
      setOk(true); setCur(''); setNw(''); setAgain(''); setCode('');
    } catch (e) { setErr(errorText(t, has, e)); } finally { setBusy(false); }
  };
  return (
    <div className="card" id="oset-password">
      <h2>{t('oset.password.title')}</h2>
      <p className="small mut">{t('oset.password.hint')}</p>
      {err && <div className="notice bad" role="alert" id="oset-password-error">{err}</div>}
      {ok && <div className="notice" id="oset-password-ok">{t('oset.password.done')}</div>}
      <label className="f">{t('emailset.password')}<input id="oset-pw-current" type="password" autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} /></label>
      <label className="f">{t('oset.password.new')}<input id="oset-pw-new" type="password" autoComplete="new-password" value={nw} onChange={(e) => setNw(e.target.value)} /></label>
      <label className="f">{t('oset.password.repeat')}<input id="oset-pw-repeat" type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} aria-invalid={mismatch || undefined} /></label>
      {mismatch && <div className="small bad" id="oset-pw-mismatch">{t('oset.password.mismatch')}</div>}
      {twoFactor && <label className="f">{t('emailset.code')}<input id="oset-pw-code" className="ltr" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} /></label>}
      <div className="actions"><button className="b p" id="oset-pw-save" disabled={busy || !cur || nw.length < 10 || nw !== again || (twoFactor && !code)} onClick={() => void save()}>{t('save')}</button></div>
    </div>
  );
}

/** Notifications: which alert emails reach this owner (an hourly job sends at most one a day per alert). */
function NotifyCard({ d, onChanged }: { d: Settings; onChanged: () => void }) {
  const { t, has } = useI18n();
  const [err, setErr] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const on = (k: string) => d.notifications.find((x) => x.key === k)?.enabled ?? false;
  const toggle = async (key: string, enabled: boolean) => {
    setBusy(key); setErr(undefined);
    try { await api('/api/owner/settings/notifications', { method: 'PUT', body: { key, enabled } }); onChanged(); }
    catch (e) { setErr(errorText(t, has, e)); } finally { setBusy(undefined); }
  };
  return (
    <div className="card" id="oset-notify">
      <h2>{t('oset.notify.title')}</h2>
      <p className="small mut">{t('oset.notify.hint')}</p>
      {err && <div className="notice bad" role="alert">{err}</div>}
      <div className="set-toggles">
        {ALERTS.map((k) => (
          <label key={k} className="set-toggle">
            <input type="checkbox" id={`oset-notify-${k}`} checked={on(k)} disabled={busy === k} onChange={(e) => void toggle(k, e.target.checked)} />
            <span><b>{t(`oset.notify.${k}` as Key)}</b><span className="small mut">{t(`oset.notify.${k}.sub` as Key)}</span></span>
          </label>
        ))}
      </div>
      <p className="small mut">{t('oset.notify.always')}</p>
    </div>
  );
}

/** Change history: prices, bank details and ZATCA Production in one list. */
function HistoryCard() {
  const { t } = useI18n();
  const h = useApi<{ rows: HistoryRow[] }>('/api/owner/change-history');
  const [, setTick] = useState(0);
  useEffect(() => { setTick((x) => x + 1); }, [h.data]);
  if (h.error) return <ErrorNote error={h.error} onRetry={h.reload} />;
  if (!h.data) return <Loading />;
  const names: Record<string, Key> = { prices: 'psettings.title', bank: 'pay.bank', zatca: 'zp.title' };
  const what = (r: HistoryRow): string => {
    const x = r.detail as { before?: unknown; after?: unknown; state?: string; bank?: string; company?: string };
    if (r.setting === 'prices') {
      const keys = Object.keys((x.after as Record<string, string>) ?? {});
      return keys.map((k) => `${k}: ${(x.before as Record<string, string>)?.[k] ?? '—'} → ${(x.after as Record<string, string>)[k]}`).join(' · ');
    }
    if (r.setting === 'bank') return `${x.bank ?? ''} · ${t(`oset.history.bank.${x.state ?? 'pending'}` as Key)}`;
    return `${x.company ?? ''}: ${x.before ? t('oset.history.yes') : t('oset.history.no')} → ${x.after ? t('oset.history.yes') : t('oset.history.no')}`;
  };
  return (
    <div className="card" id="oset-history">
      <h2>{t('oset.history.title')}</h2>
      <p className="small mut">{t('oset.history.hint')}</p>
      {h.data.rows.length === 0 ? <div className="mut" id="oset-history-none">{t('psettings.history.none')}</div> : (
        <div className="wrap"><table id="oset-history-list">
          <thead><tr><th>{t('psettings.h.when')}</th><th>{t('psettings.h.by')}</th><th>{t('oset.history.setting')}</th><th>{t('psettings.h.changes')}</th><th>{t('psettings.h.reason')}</th></tr></thead>
          <tbody>{h.data.rows.map((r, i) => (
            <tr key={i}><td className="ltr">{when(r.at)}</td><td>{r.by ?? '—'}</td><td>{t(names[r.setting]!)}</td><td>{what(r)}</td><td>{r.reason ?? '—'}</td></tr>))}</tbody>
        </table></div>)}
    </div>
  );
}
