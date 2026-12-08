import { OrderLanding } from './pages/OrderLanding.tsx';
import { CustomerApproval } from './pages/CustomerApproval.tsx';
import { EmployeeSelf } from './pages/EmployeeSelf.tsx';
import { clearIntentToken, getIntentToken } from './orderIntent.ts';
import { OwnerConsole } from './admin/OwnerConsole.tsx';
import { BillingInvoicePage } from './admin/Billing.tsx';
import { PublicDocument } from './pages/PublicDocument.tsx';
import { SandboxPay } from './pages/SandboxPay.tsx';
import { SupportChat } from './support/Support.tsx';
import { getActingTenant } from './api.ts';
import { useEffect } from 'react';
import { api, useApi, type Me } from './api.ts';
import { DEMO, navigate, usePath } from './router.ts';
import { useI18n } from './i18n.tsx';
import { Login } from './pages/Login.tsx';
import { DemoPicker, useDemoSite } from './pages/DemoSite.tsx';
import { MyClients } from './pages/MyClients.tsx';
import { Workspace } from './books/Workspace.tsx';
import { AdminConsole } from './admin/AdminConsole.tsx';
import { AcceptInvite } from './pages/AcceptInvite.tsx';
import { Security, TurnOffTwoFactor, TwoFactorBar } from './pages/Security.tsx';
import { ConfirmEmail } from './pages/ConfirmEmail.tsx';
import { ErrorNote, Loading } from './ui.tsx';
import { PrintHost } from './print/Print.tsx';
import { SignUp, VerifySignUp } from './pages/SignUp.tsx';
import { BuyPage, ClosedAccount, TrialBar, TrialEnded, type TrialInfo } from './trial/TrialScreens.tsx';

export function App() {
  return (
    <>
      {DEMO && <DemoBanner />}
      <TrialBar />
      <TwoFactorBar />
      <Screens />
      <PrintHost />
    </>
  );
}

function DemoBanner() {
  const { t } = useI18n();
  return <div className="demo-banner" role="note">{t('demo.banner')}</div>;
}

function Screens() {
  const me = useApi<Me>('/api/me');
  const path = usePath();
  const demoSite = useDemoSite();
  // Where the customer's free trial stands (not for the platform owner). Once it has ended, only the trial-ended screen opens.
  const trial = useApi<TrialInfo>(me.data && me.data.user.kind !== 'owner' ? '/api/trial' : null);

  const signOut = async () => {
    await api('/api/logout', { method: 'POST', body: {} }).catch(() => undefined);
    navigate('/');
    me.reload();
  };

  // Login decides everything: send each kind of user to their own starting screen.
  const user = me.data?.user;
  useEffect(() => {
    if (!user) return;
    if (path === '/demo') return;   // the demo site's client-type picker is reachable while signed in
    if (path.startsWith('/order') || path.startsWith('/approve/') || path.startsWith('/e/') || path.startsWith('/invite/') || path.startsWith('/confirm-email/') || path.startsWith('/i/') || path.startsWith('/pay/') || path === '/security') return;
    if (user.kind === 'owner') {
      if (path.startsWith('/admin') && !getActingTenant()) navigate('/owner');
      else if (!path.startsWith('/owner') && !path.startsWith('/admin')) navigate(me.data?.access && !me.data.access.full ? '/owner' : '/owner/dashboard');
      return;
    }
    if (path === '/buy') return;   // buying while the trial is open, for everybody who is not the platform owner
    if (user.kind === 'admin' && !path.startsWith('/admin')) navigate('/admin/clients');
    if (user.kind !== 'admin' && !(user.kind === 'client' && me.data!.canManageUsers) && path.startsWith('/admin')) navigate('/');
    if (user.kind === 'client' && !path.startsWith('/c/') && !path.startsWith('/admin') && me.data!.companies[0]) navigate(`/c/${me.data!.companies[0].id}/Home`);
  }, [user, path, me.data]);

  // Someone who arrived from the website's Order button and has now signed in: claim the selection they came with. An existing customer then goes
  // straight to the buy screen; a brand-new sign-up already had it claimed when the e-mail link was opened, so it just waits, pre-ticked, on the buy screen.
  useEffect(() => {
    const token = getIntentToken();
    if (!token || !user || user.kind === 'owner' || path.startsWith('/order')) return;
    clearIntentToken();
    void api<{ fresh?: boolean }>('/api/pay/intent/claim', { body: { token } }).then((r) => { trial.reload(); if (r.fresh) navigate('/buy'); }).catch(() => undefined);   // reload: the buy screen must show the claimed selection, not the one fetched a moment earlier
  }, [user, path]);

  // Someone who chose "Order and pay now" on the /order page lands on the buy screen once per visit while their account is still unpaid (a paid
  // customer is never sent there). The choice is kept on the server with their selection, so it survives the e-mail link.
  useEffect(() => {
    const t = trial.data;
    if (!user || user.kind !== 'client' || !t?.trialing || !t.intent?.payFirst) return;
    try { if (window.sessionStorage.getItem('nb_payfirst')) return; window.sessionStorage.setItem('nb_payfirst', '1'); } catch { /* then it happens on every load, which is harmless */ }
    if (!path.startsWith('/buy')) navigate('/buy');
  }, [user, trial.data]);

  // A sign-in link works whether or not someone is signed in on this device.
  // A link to an emailed document opens it for anyone holding the link.
  // The demo keeps "?paid=" in its in-memory path; the real app has it in the address.
  if (path === '/demo') return <DemoPicker />;
  if (path === '/order' || path.startsWith('/order?')) return <OrderLanding key="order" />;
  const approval = /^\/approve\/([\w-]{43})$/.exec(path);
  if (approval) return <CustomerApproval key={path} token={approval[1]!} />;   // the customer's page: no sign-in
  const selfService = /^\/e\/([\w-]{43})$/.exec(path);
  if (selfService) return <EmployeeSelf key={path} token={selfService[1]!} />;   // the employee's own page: no sign-in
  const shared = /^\/i\/([\w-]+)(?:\?paid=([\w-]+))?$/.exec(path);
  if (shared) return <PublicDocument key={path} token={shared[1]!} paid={shared[2] ?? new URLSearchParams(window.location.search).get('paid')} />;
  const sandboxPay = /^\/pay\/sandbox\/([\w-]+)$/.exec(path);
  if (sandboxPay) return <SandboxPay refId={sandboxPay[1]!} />;
  const verifySignup = /^\/verify\/([\w-]+)$/.exec(path);
  if (verifySignup) return <VerifySignUp token={verifySignup[1]!} onDone={me.reload} />;
  const tfaOff = /^\/two-factor-off\/([\w-]+\.[\w-]+)$/.exec(path);
  if (tfaOff) return <TurnOffTwoFactor token={tfaOff[1]!} />;
  const confirmEmail = /^\/confirm-email\/([\w-]+)$/.exec(path);
  if (confirmEmail) return <ConfirmEmail token={confirmEmail[1]!} onDone={me.reload} />;
  const invite = /^\/invite\/([\w-]+)$/.exec(path);
  if (invite) return <AcceptInvite token={invite[1]!} onDone={me.reload} />;

  // Keep the sign-in form mounted while the session is re-checked, so typed text is not lost.
  if (me.loading && !me.data && !me.error) return <main><Loading /></main>;
  if (me.error?.status === 401 || (!me.data && me.error)) {
    if (me.error.key === 'err.accountClosed') return <ClosedAccount onSignOut={me.reload} />;   // after the export window nothing is left to open
    if (me.error.status !== 401) return <main><ErrorNote error={me.error} onRetry={me.reload} /></main>;
    if (demoSite) return <DemoPicker />;   // the demo site has no passwords: its picker is the front door
    if (path === '/signup') return <SignUp onSignedIn={() => { navigate('/'); me.reload(); }} />;
    return <Login onSignedIn={() => { navigate('/'); me.reload(); }} />;
  }
  if (!me.data) return null;

  if (path === '/security') {
    return <Security me={me.data} onSignOut={signOut} onChanged={me.reload} onBack={() => window.history.length > 1 && !DEMO ? window.history.back() : navigate('/')} />;
  }
  if (me.data.user.kind !== 'owner') {
    if (trial.loading && !trial.data && !trial.error) return <main><Loading /></main>;
    if (trial.data && (trial.data.level === 'locked' || trial.data.level === 'export_only')) return <TrialEnded me={me.data} trial={trial.data} onSignOut={signOut} />;
    if (path === '/buy' && trial.data?.trialing) return <BuyPage trial={{ ...trial.data, modules: trial.data.modules ?? [] }} />;
  }
  if (me.data.user.kind === 'owner') {
    // The owner works inside one customer's Administrator console at a time, or on the customer list.
    if (path.startsWith('/admin') && getActingTenant()) return <AdminConsole me={me.data} path={path} onSignOut={signOut} owner />;
    const bi = /^\/owner\/billing\/([0-9a-f-]{36})$/.exec(path);
    if (bi) return <BillingInvoicePage id={bi[1]!} back="/owner/billing" />;
    return <OwnerConsole me={me.data} path={path} onSignOut={signOut} />;
  }
  // Everyone but the owner has Help: a chat with Nusuh Books (the owner answers in the owner console).
  const help = (companyId?: string) => <SupportChat key="help" companyId={companyId} />;
  const ai = /^\/admin\/billing\/([0-9a-f-]{36})$/.exec(path);
  if (me.data.user.kind === 'admin' && ai) return <BillingInvoicePage id={ai[1]!} back="/admin/billing" />;
  if (me.data.user.kind === 'admin') return <><AdminConsole me={me.data} path={path} onSignOut={signOut} />{help()}</>;

  if (me.data.user.kind === 'client' && me.data.canManageUsers && path.startsWith('/admin')) return <><AdminConsole me={me.data} path={path} onSignOut={signOut} selfService />{help()}</>;
  const m = /^\/c\/([0-9a-f-]{36})(?:\/(\w+))?/.exec(path);
  if (m) {
    const company = me.data.companies.find((c) => c.id === m[1]);
    if (company) return <><Workspace me={me.data} companyId={company.id} path={path} onSignOut={signOut} />{help(company.id)}</>;
  }
  return <><MyClients me={me.data} onSignOut={signOut} />{help()}</>;
}
