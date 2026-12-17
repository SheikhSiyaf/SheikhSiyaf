// The frame of the sign-in, sign-up and e-mail-confirmation pages: the form on one side and a brand panel on the other
// (the panel follows the reading direction, so it flips in Arabic). On a phone the panel is replaced by a row of short trust points.
import { Icon as LIcon } from '../icons.tsx';
import type { ReactNode } from 'react';
import { useI18n, type Key } from '../i18n.tsx';
import { toggleTheme } from '../theme.ts';
import { NusuhMark } from '../brand.tsx';

const BADGES: [Key, string][] = [
  ['auth.b.zatca', 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6zM9 12l2 2 4-4'],
  ['auth.b.bilingual', 'M4 5h16M12 3v2M7 9c1 3 3 6 6 8M5 17c4-1 7-4 8-8M13 19l4-9 4 9M14.5 16h5'],
  ['auth.b.trial', 'M12 8v4l3 2M21 12a9 9 0 11-18 0 9 9 0 0118 0z'],
];

const Icon = ({ d, size = 20 }: { d: string; size?: number }) => (
  <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>
);

export function AuthShell({ variant, wide, children }: { variant: 'login' | 'signup'; wide?: boolean; children: ReactNode }) {
  const { t, lang, setLang } = useI18n();
  const title = variant === 'login' ? t('login.panelTitle') : t('signup.panelTitle');
  return (
    <main className={`auth auth-${variant}`}>
      <aside className="auth-aside" aria-label={title}>
        <div className="aside-inner">
          <span className="aside-brand"><NusuhMark size={52} /><span><b>{t('app.name')}</b><small lang="ar" dir="rtl">نصوح بوكس</small></span></span>
          <div className="aside-mid">
            <div className="aside-txt">
              <h2>{title}</h2>
              <p className="aside-sub">{variant === 'login' ? t('login.panelSub') : t('signup.panelSub')}</p>
            </div>
            <div className="vis" aria-hidden="true">
              <div className="vgrid" />
              <div className="vc vmain">
                <div className="vhd"><span className="vlab">{t('rep.cash')}</span><span className="vchip">{t('rep.ytd')}</span></div>
                <div className="vval" dir="ltr"><small>SAR</small> 240,450.55</div>
                <svg viewBox="0 0 300 92" preserveAspectRatio="none" className="vspark"><defs><linearGradient id="vsg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#14A399" stopOpacity=".45" /><stop offset="1" stopColor="#14A399" stopOpacity="0" /></linearGradient></defs><path d="M0 70C28 66 40 50 70 54S120 76 150 52 205 18 235 30 275 22 300 8V92H0z" fill="url(#vsg)" /><path d="M0 70C28 66 40 50 70 54S120 76 150 52 205 18 235 30 275 22 300 8" fill="none" stroke="#0F8A82" strokeWidth="3" strokeLinecap="round" /><circle cx="300" cy="8" r="5" fill="#F5B942" stroke="#fff" strokeWidth="2" /></svg>
              </div>
              <div className="vc vdark vprofit">
                <span className="vlab" style={{ color: '#9FD8D1' }}>{t('reports.netProfit')}</span>
                <div className="vval" dir="ltr" style={{ color: '#fff', fontSize: 22 }}><small style={{ color: '#9FD8D1' }}>SAR</small> 197,200.00</div>
                <div className="vbars"><i style={{ height: '38%' }} /><i style={{ height: '56%' }} /><i style={{ height: '44%' }} /><i style={{ height: '72%' }} /><i style={{ height: '60%' }} /><i style={{ height: '88%', background: '#F5B942' }} /></div>
              </div>
              <div className="vc vinv">
                <div className="vhd"><span className="vlab">{t('pdf.taxInvoice')}</span><span className="vchip vok">{t('einv.s.cleared')}</span></div>
                <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}><div className="vqr" /><div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}><span dir="ltr" style={{ fontSize: 12.5, fontWeight: 700 }}>INV-2026-0432</span><span className="vval" dir="ltr" style={{ fontSize: 18 }}><small>SAR</small> 9,420.00</span></div></div>
              </div>
              <div className="vc vvat"><span className="vlab">{t('rep.vatDue')}</span><div className="vval" dir="ltr" style={{ fontSize: 18 }}><small>SAR</small> 33,510.00</div></div>
            </div>
          </div>
          <div className="aside-foot">
            <div className="bdg">{BADGES.map(([k]) => <span className="bdgi" key={k}><span className="bdot" />{t(k)}</span>)}</div>
            <span className="aside-note">{t('login.preview')} · {t('login.foot', { year: String(new Date().getFullYear()) })}</span>
          </div>
        </div>
      </aside>

      <section className="auth-form">
        <header className="auth-top">
          <span className="auth-brand"><NusuhMark size={36} /><b>{t('app.name')}</b></span>
          <span className="actions">
            <button className="b" onClick={() => setLang(lang === 'en' ? 'ar' : 'en')}>{t('lang.toggle')}</button>
            <button className="b" onClick={toggleTheme} aria-label={t('theme.toggle')}><LIcon name="Contrast" size={18} /></button>
          </span>
        </header>
        <div className={`login ${wide ? 'signup' : ''}`}>
          {children}
          <ul className="auth-trust" aria-label={t('auth.trustLabel')}>
            {BADGES.map(([k, d]) => <li key={k}><Icon d={d} size={16} />{t(k)}</li>)}
          </ul>
        </div>
        <footer className="auth-foot small mut">{t('login.foot', { year: String(new Date().getFullYear()) })}</footer>
      </section>

    </main>
  );
}

/** A bar that shows how strong a password looks as it is typed. It only guides: the rules are checked by the server. */
export function strengthOf(p: string): 0 | 1 | 2 | 3 {
  if (!p) return 0;
  let s = 0;
  if (p.length >= 10) s++;
  if (/[A-Za-z]/.test(p) && /[0-9\W_]/.test(p)) s++;
  if (p.length >= 14 || (/[a-z]/.test(p) && /[A-Z]/.test(p) && /[0-9]/.test(p) && /[\W_]/.test(p))) s++;
  return Math.max(1, s) as 1 | 2 | 3;
}
export function StrengthMeter({ value }: { value: string }) {
  const { t } = useI18n();
  const s = strengthOf(value);
  return (
    <div className="pw-meter" data-s={s} id="pw-meter" role="status" aria-live="polite">
      <span className="bars" aria-hidden="true"><i /><i /><i /></span>
      <small>{s === 0 ? '' : t(`pw.s${s}` as Key)}</small>
    </div>
  );
}
