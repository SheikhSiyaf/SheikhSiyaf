// Self-service sign-up, account first: Google (when switched on), or name + e-mail + password. Then the e-mailed link confirms the address and leads straight
// to "Your company" (name and registration number), which is where the company, books and the 15-day trial are made (src/books/signupService.ts).
// Google has already confirmed the address, so it goes to the same company step at once.
import { getIntentToken } from '../orderIntent.ts';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, api, useApi } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { navigate } from '../router.ts';
import { ErrorNote, PasswordInput } from '../ui.tsx';
import { AuthShell, StrengthMeter } from './AuthShell.tsx';
import { Turnstile, type TurnstileHandle } from '../Turnstile.tsx';
import { GoogleButton, pendingGoogle } from './GoogleButton.tsx';

const SITE = 'https://nusuhbooks.com';

const Shell = ({ children }: { children: React.ReactNode }) => <AuthShell variant="signup" wide>{children}</AuthShell>;

export function SignUp({ onSignedIn }: { onSignedIn: () => void }) {
  const { t, lang } = useI18n();
  const cfg = useApi<{ enabled: boolean; google: boolean; googleClientId?: string; turnstileSiteKey?: string }>('/api/signup/config');
  const [ts, setTs] = useState('');
  const tsRef = useRef<TurnstileHandle>(null);
  const [f, setF] = useState({ fullName: '', email: '', password: '', companyName: '', country: 'SA', crNumber: '', website: '' });
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<string>();
  const [g, setG] = useState(() => { const p = pendingGoogle.current; if (p && 'needsCompany' in p) { pendingGoogle.current = undefined; return p; } return undefined; });
  const set = (k: keyof typeof f, v: string | boolean) => { setError(undefined); setF({ ...f, [k]: v }); };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (cfg.data?.turnstileSiteKey && !ts) { setError(new ApiError(0, t('err.captchaWait'), 'err.captchaWait')); return; }
    setBusy(true); setError(undefined);
    try { await api('/api/signup', { body: { fullName: f.fullName, email: f.email, password: f.password, website: f.website, acceptTerms: true, lang, intent: getIntentToken() ?? undefined, turnstileToken: ts || undefined } }); setSent(f.email); }
    catch (err) { setError(err); tsRef.current?.reset(); } finally { setBusy(false); }
  };

  /** Google's answer: signed in (the page changes), or the company step for a new person, or the code step of an existing one (the sign-in page). */
  const google = async (credential: string, nonce: string) => {
    setError(undefined);
    try {
      const r = await api<{ ok?: boolean; twoFactor?: boolean; needsCompany?: boolean; ticket?: string; email?: string; name?: string }>('/api/login/google', { body: { credential, nonce } });
      if (r.needsCompany && r.ticket) { setG({ needsCompany: true, ticket: r.ticket, email: r.email ?? '', name: r.name ?? '' }); setF((x) => ({ ...x, fullName: x.fullName || r.name || '' })); }
      else if (r.twoFactor && r.ticket) { pendingGoogle.current = { twoFactor: true, ticket: r.ticket }; navigate('/'); }
      else onSignedIn();
    } catch (err) { setError(err); }
  };
  const finishGoogle = async (e: FormEvent) => {
    e.preventDefault();
    if (!g || !('needsCompany' in g)) return;
    setBusy(true); setError(undefined);
    try { await api('/api/signup/google', { body: { ticket: g.ticket, fullName: f.fullName, companyName: f.companyName, country: f.country, crNumber: f.crNumber, acceptTerms: true, website: f.website, lang } }); onSignedIn(); }
    catch (err) { setError(err); setBusy(false); if (err instanceof ApiError && err.key === 'err.googleExpired') setG(undefined); }
  };

  if (cfg.data && !cfg.data.enabled) {
    return (
      <Shell><div className="card auth-card" id="signup-closed">
        <h1>{t('signup.closedTitle')}</h1>
        <p>{t('signup.closedBody')}</p>
        <p className="small"><a href={`${SITE}/contact/`}>{SITE}/contact/</a></p>
        <div className="actions"><button className="b" id="signup-to-login" onClick={() => navigate('/')}>{t('signup.signIn')}</button></div>
      </div></Shell>
    );
  }
  if (sent) {
    return (
      <Shell><div className="card auth-card" id="signup-sent">
        <h1>{t('signup.sentTitle')}</h1>
        <p>{t('signup.sentBody', { email: sent })}</p>
        <p className="small mut">{t('signup.sentHint')}</p>
      </div></Shell>
    );
  }
  const problem = error instanceof ApiError ? error.key : undefined;
  if (g && 'needsCompany' in g) {
    return (
      <Shell>
        <div className="card auth-card" id="google-company">
          <h1>{t('company.title')}</h1>
          <p className="auth-lead">{t('google.company.lead', { email: g.email })}</p>
          {error !== undefined && <ErrorNote error={error} />}
          <form onSubmit={finishGoogle} noValidate>
            <CompanyFields idp="gc" name={f.companyName} cr={f.crNumber} problem={problem} onName={(v) => set('companyName', v)} onCr={(v) => set('crNumber', v)} />
            <div className="hp" aria-hidden="true"><label>Website<input name="website" tabIndex={-1} autoComplete="off" value={f.website} onChange={(e) => set('website', e.target.value)} /></label></div>
            <Consent />
            <button className="b p" id="gc-submit" type="submit" disabled={busy || !f.companyName || !f.crNumber}>{t('company.submit')}</button>
          </form>
          <p className="small auth-foot auth-switch"><button className="link" id="gc-other" onClick={() => { setG(undefined); setError(undefined); }}>{t('google.company.other')}</button></p>
        </div>
      </Shell>
    );
  }
  return (
    <Shell>
      <div className="card auth-card" id="signup">
        <h1>{(() => { try { return window.sessionStorage.getItem('nb_order_mode') === 'pay' ? t('signup.titlePay') : t('signup.title'); } catch { return t('signup.title'); } })()}</h1>
        <p className="auth-lead">{t('signup.sub')}</p>
        {cfg.data?.google && cfg.data.googleClientId && <>
          <GoogleButton clientId={cfg.data.googleClientId} text="signup_with" onCredential={google} />
          <div className="or"><span>{t('signup.or')}</span></div>
        </>}
        {error !== undefined && <ErrorNote error={error} />}
        <form onSubmit={submit} noValidate>
          <label className="f">{t('signup.fullName')}<input id="su-name" autoComplete="name" required maxLength={120} value={f.fullName} onChange={(e) => set('fullName', e.target.value)} aria-invalid={problem === 'err.signupName'} /></label>
          <label className="f">{t('signup.email')}<input id="su-email" type="email" autoComplete="email" dir="ltr" required maxLength={254} value={f.email} onChange={(e) => set('email', e.target.value)} aria-invalid={problem === 'err.signupEmail' || problem === 'err.signupDisposable'} placeholder="name@company.com" /></label>
          <label className="f">{t('signup.password')}<PasswordInput id="su-password" autoComplete="new-password" required maxLength={200} value={f.password} onChange={(e) => set('password', e.target.value)} /></label>
          <StrengthMeter value={f.password} />
          <p className="hint">{t('signup.passwordHint')}</p>
          <div className="hp" aria-hidden="true"><label>Website<input name="website" tabIndex={-1} autoComplete="off" value={f.website} onChange={(e) => set('website', e.target.value)} /></label></div>
          <Consent />
          <Turnstile ref={tsRef} siteKey={cfg.data?.turnstileSiteKey} onToken={setTs} />
          <button className="b p" id="su-submit" type="submit" disabled={busy || !f.fullName || !f.email || !f.password}>{t('signup.submit')}</button>
        </form>
        <p className="small auth-foot auth-switch">{t('signup.haveAccount')} <button className="link" id="su-login" onClick={() => navigate('/')}>{t('signup.signIn')}</button></p>
      </div>
    </Shell>
  );
}

/** One line instead of a tick box: continuing is agreeing (the server records it). */
function Consent() {
  const { t } = useI18n();
  return <p className="small consent">{t('signup.consent')} <a href={`${SITE}/legal/terms/`} target="_blank" rel="noopener noreferrer">{t('signup.consentTerms')}</a> {t('signup.consentAnd')} <a href={`${SITE}/legal/privacy/`} target="_blank" rel="noopener noreferrer">{t('signup.consentPrivacy')}</a>.</p>;
}

/** The two questions of "Your company". More (VAT number, address) is asked later, in company settings. */
function CompanyFields({ idp, name, cr, problem, onName, onCr, paid, vat = '', address = '', onVat, onAddress }: { idp: string; name: string; cr: string; problem?: string; onName: (v: string) => void; onCr: (v: string) => void; paid?: boolean; vat?: string; address?: string; onVat?: (v: string) => void; onAddress?: (v: string) => void }) {
  const { t } = useI18n();
  return <>
    <label className="f">{t('signup.company')}<input id={`${idp}-company`} autoComplete="organization" required maxLength={160} autoFocus value={name} onChange={(e) => onName(e.target.value)} aria-invalid={problem === 'err.signupCompany'} /></label>
    <label className="f">{t('signup.cr.SA')}<input id={`${idp}-cr`} inputMode="numeric" dir="ltr" required maxLength={30} value={cr} onChange={(e) => onCr(e.target.value)} aria-invalid={problem === 'err.signupCr' || problem === 'err.signupOrgUsed'} /></label>
    <p className="hint">{t('signup.crHint')}</p>
    {paid && <>
      <label className="f">{t('signup.vat')}<input id={`${idp}-vat`} inputMode="numeric" dir="ltr" maxLength={20} value={vat} onChange={(e) => onVat?.(e.target.value)} aria-invalid={problem === 'err.signupVat'} /></label>
      <label className="f">{t('signup.address')}<input id={`${idp}-address`} autoComplete="street-address" maxLength={200} value={address} onChange={(e) => onAddress?.(e.target.value)} aria-invalid={problem === 'err.signupAddress'} /></label>
    </>}
  </>;
}

/** The link in the e-mail. Opening it confirms the address (creates nothing, so a mail scanner opening it does no harm) and shows "Your company". */
export function VerifySignUp({ token, onDone }: { token: string; onDone: () => void }) {
  const { t } = useI18n();
  const [state, setState] = useState<'checking' | 'ready' | 'bad'>('checking');
  const [name, setName] = useState('');
  const [co, setCo] = useState({ companyName: '', crNumber: '', vatNumber: '', address: '' });
  const paid = (() => { try { return window.sessionStorage.getItem('nb_order_mode') === 'pay'; } catch { return false; } })();   // ordering and paying first: the VAT number and address are asked here
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  useEffect(() => {
    let live = true;
    api<{ ok: boolean; name?: string }>('/api/signup/verify', { body: { token } }).then((r) => { if (live) { setName(r.name ?? ''); setState('ready'); } }).catch((e) => { if (live) { setError(e); setState('bad'); } });
    return () => { live = false; };
  }, [token]);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError(undefined);
    try { await api('/api/signup/company', { body: { token, companyName: co.companyName, crNumber: co.crNumber, ...(paid ? { vatNumber: co.vatNumber, address: co.address } : {}) } }); navigate('/'); onDone(); }
    catch (err) { setError(err); setBusy(false); if (err instanceof ApiError && (err.key === 'err.signupBadLink' || err.key === 'err.signupExpired')) setState('bad'); }
  };
  const problem = error instanceof ApiError ? error.key : undefined;
  if (state === 'checking') return <Shell><div className="card auth-card" id="verify"><p>{t('verify.checking')}</p></div></Shell>;
  if (state === 'bad') return <Shell><div className="card auth-card" id="verify"><h1>{t('verify.title')}</h1><ErrorNote error={error} /><div className="actions"><button className="b" id="verify-again" onClick={() => navigate('/signup')}>{t('verify.startAgain')}</button></div></div></Shell>;
  return (
    <Shell><div className="card auth-card" id="verify">
      <h1>{t('company.title')}</h1>
      <p className="auth-lead">{t('company.lead', { name })}</p>
      {error !== undefined && <ErrorNote error={error} />}
      <form onSubmit={submit} noValidate>
        <CompanyFields idp="co" paid={paid} vat={co.vatNumber} address={co.address} onVat={(v) => { setError(undefined); setCo({ ...co, vatNumber: v }); }} onAddress={(v) => { setError(undefined); setCo({ ...co, address: v }); }} name={co.companyName} cr={co.crNumber} problem={problem} onName={(v) => { setError(undefined); setCo({ ...co, companyName: v }); }} onCr={(v) => { setError(undefined); setCo({ ...co, crNumber: v }); }} />
        <button className="b p big" id="co-submit" type="submit" disabled={busy || !co.companyName || !co.crNumber}>{busy ? t('verify.busy') : t('company.submit')}</button>
      </form>
    </div></Shell>
  );
}
