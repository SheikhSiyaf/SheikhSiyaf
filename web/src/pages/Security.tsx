// The signed-in person's own two-factor sign-in set-up.
import { useEffect, useState, type FormEvent } from 'react';
import QRCode from 'qrcode';
import { api, useApi, type Me } from '../api.ts';
import { useI18n } from '../i18n.tsx';
import { DEMO, navigate, usePath } from '../router.ts';
import { ErrorNote, PhoneNav, Sidebar, TopControls } from '../ui.tsx';
import { MyEmail } from './MyEmail.tsx';
import { AuthShell } from './AuthShell.tsx';

export function Security({ me, onSignOut, onChanged, onBack }: { me: Me; onSignOut: () => void; onChanged: () => void; onBack: () => void }) {
  const { t } = useI18n();
  const [setup, setSetup] = useState<{ secret: string; uri: string; ticket: string }>();
  const [qr, setQr] = useState<string>();
  const [code, setCode] = useState('');
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    if (setup) QRCode.toDataURL(setup.uri, { margin: 1, width: 180 }).then(setQr, () => setQr(undefined));
  }, [setup]);

  const start = async () => {
    setBusy(true); setError(undefined);
    try { setSetup(await api('/api/me/two-factor/start', { body: {} })); } catch (e) { setError(e); } finally { setBusy(false); }
  };
  const confirm = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(undefined);
    try {
      await api('/api/me/two-factor/confirm', { body: { ticket: setup!.ticket, code } });
      setDone(true); setSetup(undefined); onChanged();
    } catch (err) { setError(err); } finally { setBusy(false); }
  };

  const roleLabel = me.user.kind === 'admin' ? t('role.admin') : me.user.staffRole ? t(`role.${me.user.staffRole}`) : me.companies[0] ? t(`role.${me.companies[0].role}`) : undefined;
  return (
    <div className="app">
      <PhoneNav onSignOut={onSignOut} items={[
        { key: 'home', label: t('app.name'), icon: 'Home', go: () => navigate('/') },
        { key: 'security', label: t('security.title'), icon: 'Security', on: true, go: () => navigate('/security') },
      ]} />
      <Sidebar subtitle={me.user.firmName} user={me.user} roleLabel={roleLabel} onSignOut={onSignOut}>
        <button onClick={onBack}>{t('security.back')}</button>
      </Sidebar>
      <main>
        <div className="top"><h1>{me.user.kind === 'owner' ? t('security.title') : t('account.title')}</h1><TopControls /></div>
        {me.user.kind !== 'owner' && !DEMO && <MyEmail />}
        <div className="card" style={{ maxWidth: 620 }}>
          {me.user.kind !== 'owner' && <h2>{t('security.title')}</h2>}
          {error !== undefined && <ErrorNote error={error} />}
          {done && <div className="notice">{t('security.done')}</div>}
          {me.user.twoFactor ? <><p>{t('security.isOn')}</p>{!DEMO && <TrustedDevices onDone={onSignOut} />}</> : DEMO ? <p className="mut">{t('security.demo')}</p> : !setup ? (
            <>
              <p>{t('security.intro')}</p>
              <button className="b p" disabled={busy} onClick={() => void start()}>{t('security.start')}</button>
            </>
          ) : (
            <form onSubmit={confirm}>
              <p>{t('security.scan')}</p>
              {qr && <img className="qr" src={qr} alt="" />}
              <p className="small">{t('security.key')}: <code className="ltr" style={{ userSelect: 'all', overflowWrap: 'anywhere' }}>{setup.secret.replace(/(.{4})/g, '$1 ').trim()}</code></p>
              <p>{t('security.enter')}</p>
              <div className="actions">
                <input inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} dir="ltr" aria-label={t('login.code')}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} style={{ letterSpacing: 4, fontSize: 20, width: 140 }} />
                <button className="b p" type="submit" disabled={busy || code.length !== 6}>{t('security.confirm')}</button>
              </div>
            </form>
          )}
        </div>
      </main>
    </div>
  );
}

/** What "Trust this device for 30 days" means, and the one button that ends every sign-in and every trusted device. */
function TrustedDevices({ onDone }: { onDone: () => void }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const list = useApi<{ devices: { id: string; label: string; createdAt: string; lastUsedAt: string }[] }>('/api/me/trusted-devices');
  const { lang } = useI18n();
  const day = (s: string) => new Date(s).toLocaleDateString(lang === 'ar' ? 'ar-SA-u-nu-latn' : 'en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  const remove = async (id: string) => {
    setError(undefined);
    try { await api(`/api/me/trusted-devices/${id}/remove`, { body: {} }); list.reload(); } catch (e) { setError(e); }
  };
  const go = async () => {
    if (!window.confirm(t('security.devices.confirm'))) return;
    setBusy(true); setError(undefined);
    try { await api('/api/me/sign-out-everywhere', { body: {} }); onDone(); } catch (e) { setError(e); setBusy(false); }
  };
  return (
    <div className="trusted-devices" id="trusted-devices">
      <h3>{t('security.devices.title')}</h3>
      <p className="small mut">{t('security.devices.body')}</p>
      {list.data && (list.data.devices.length === 0
        ? <p className="small mut" id="devices-none">{t('security.devices.none')}</p>
        : <ul className="device-list" id="device-list">{list.data.devices.map((d) => (
            <li key={d.id}>
              <span><strong>{d.label}</strong><small className="mut">{t('security.devices.added')} {day(d.createdAt)} · {t('security.devices.lastUsed')} {day(d.lastUsedAt)}</small></span>
              <button className="b sm" disabled={busy} onClick={() => void remove(d.id)}>{t('security.devices.remove')}</button>
            </li>))}</ul>)}
      {error !== undefined && <ErrorNote error={error} />}
      <button className="b" id="sign-out-everywhere" disabled={busy} onClick={() => void go()}>{t('security.devices.signOut')}</button>
    </div>
  );
}

/** The bar a paying customer sees until two-factor is on (the server decides who: only the person who opened the account). It has no close button. */
export function TwoFactorBar() {
  const { t } = useI18n();
  const me = useApi<{ suggestTwoFactor?: boolean }>('/api/me');
  const path = usePath();
  useEffect(() => { me.reload(); }, [path, me.reload]);
  if (!me.data?.suggestTwoFactor) return null;
  return (
    <div className="trial-bar urgent" id="tfa-bar" role="note">
      <span>{t('tfabar.text')}</span>
      <a className="trial-buy" id="tfa-bar-go" href="/security" onClick={(e) => { e.preventDefault(); navigate('/security'); }}>{t('tfabar.action')}</a>
    </div>
  );
}

/** The link in the lost-phone e-mail: one button, so a mail scanner that only opens links cannot turn anything off. */
export function TurnOffTwoFactor({ token }: { token: string }) {
  const { t } = useI18n();
  const [state, setState] = useState<'ask' | 'busy' | 'done'>('ask');
  const [error, setError] = useState<unknown>();
  const go = async () => { setState('busy'); setError(undefined); try { await api('/api/two-factor/off', { body: { token } }); setState('done'); } catch (e) { setError(e); setState('ask'); } };
  return (
    <AuthShell variant="login"><div className="card auth-card" id="tfa-off">
      <h1>{t('tfaoff.title')}</h1>
      {state === 'done'
        ? <><p>{t('tfaoff.done')}</p><div className="actions"><button className="b p" id="tfa-off-login" onClick={() => navigate('/')}>{t('signup.signIn')}</button></div></>
        : <><p>{t('tfaoff.body')}</p>{error !== undefined && <ErrorNote error={error} />}<div className="actions"><button className="b p" id="tfa-off-go" disabled={state === 'busy'} onClick={() => void go()}>{t('tfaoff.button')}</button></div></>}
    </div></AuthShell>
  );
}
