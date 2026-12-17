// Shared bits: top bar controls, error and loading states.
import { useEffect, useLayoutEffect, useRef, useState, type InputHTMLAttributes, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ApiError, api, useApi } from './api.ts';
import { useI18n } from './i18n.tsx';
import { Icon } from './icons.tsx';
import { toggleTheme } from './theme.ts';
import { DEMO, navigate } from './router.ts';
import { BrandMark } from './brand.tsx';

export function errorText(t: ReturnType<typeof useI18n>['t'], has: ReturnType<typeof useI18n>['has'], e: unknown): string {
  if (e instanceof ApiError && e.key && has(e.key)) return t(e.key);
  if (e instanceof ApiError) return e.message;
  return t('err.server');
}

export function ErrorNote({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const { t, has } = useI18n();
  return (
    <div className="notice bad" role="alert">
      {errorText(t, has, error)} {onRetry && <button className="link" onClick={onRetry}>{t('retry')}</button>}
    </div>
  );
}

export function Loading() {
  const { t } = useI18n();
  return <div className="mut" aria-busy="true">{t('loading')}</div>;
}

/** The controls at the top right. `keep` stays visible everywhere (notifications); the rest, with language and theme, sit behind one "⋯" button on phones. */
export function TopControls({ children, keep }: { children?: ReactNode; keep?: ReactNode }) {
  const { t, lang, setLang } = useI18n();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc); };
  }, [open]);
  return (
    <>
      <div className={`top-tools${open ? ' open' : ''}`} ref={box}>
        <button className="b top-more" id="top-more" aria-expanded={open} aria-haspopup="true" aria-label={t('top.more')} onClick={() => setOpen(!open)}>
          <Icon name="More" size={22} />
        </button>
        {open && <div className="tool-scrim" onClick={() => setOpen(false)} />}
        <div className="top-tools-list" data-title={t('top.more')} role={open ? 'dialog' : undefined} aria-label={t('top.more')}>
          {children}
          <button className="b" id="tool-lang" onClick={() => { setLang(lang === 'en' ? 'ar' : 'en'); setOpen(false); }} aria-label={t('lang.toggle')}>
            <span className="tool-short">{t('lang.toggle')}</span><span className="tool-label"><b className="tool-ico" aria-hidden="true">{lang === 'en' ? 'ع' : 'A'}</b>{lang === 'en' ? 'العربية' : 'English'}</span>
          </button>
          <button className="b" id="tool-theme" onClick={() => { toggleTheme(); setOpen(false); }} title={t('theme.toggle')} aria-label={t('theme.toggle')}>
            <span className="tool-short"><Icon name="Contrast" size={20} /></span><span className="tool-label"><b className="tool-ico" aria-hidden="true"><Icon name="Contrast" size={18} /></b>{t('theme.toggle')}</span>
          </button>
        </div>
      </div>
      {keep}
    </>
  );
}

export interface PNavItem { key: string; label: string; icon: string; on?: boolean; count?: number; go: () => void }
/** Tablets and phones (as on the design boards): a floating bar with the four daily places and "More"; More opens a sheet of
 *  tiles (the rest of the menu, sign out) with the language and theme choices. The sidebar is hidden there by the stylesheet. */
export function PhoneNav({ items, onSignOut }: { items: PNavItem[]; onSignOut: () => void }) {
  const { t, lang, setLang } = useI18n();
  const [sheet, setSheet] = useState(false);
  useEffect(() => {
    if (!sheet) return;
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setSheet(false); };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [sheet]);
  const tabs = items.slice(0, 4);
  const more = items.slice(4);
  const open = (i: PNavItem) => { setSheet(false); i.go(); };
  const moreOn = sheet || more.some((i) => i.on);
  return (
    <div className="pnav" id="pnav">
      {sheet && <div className="pnav-scrim" onClick={() => setSheet(false)} />}
      {sheet && (
        <div className="pnav-sheet" role="dialog" aria-label={t('tab.more')}>
          <div className="pnav-grip" aria-hidden="true" />
          <h2 className="pnav-h">{t('tab.more')}</h2>
          <div className="pnav-tiles">
            {more.map((i) => (
              <button key={i.key} className={`pnav-tile${i.on ? ' on' : ''}`} aria-current={i.on ? 'page' : undefined} onClick={() => open(i)}>
                <Icon name={i.icon} size={26} /><span>{i.label}</span>{!!i.count && <span className="pnav-badge">{i.count}</span>}
              </button>
            ))}
            <button className="pnav-tile" id="pnav-signout" onClick={() => { setSheet(false); onSignOut(); }}><Icon name="SignOut" size={26} /><span>{t('signOut')}</span></button>
          </div>
          <div className="pnav-chips">
            <button className="b" aria-pressed={lang === 'en'} onClick={() => setLang('en')}>English</button>
            <button className="b" aria-pressed={lang === 'ar'} onClick={() => setLang('ar')}>العربية</button>
            <button className="b" onClick={toggleTheme} aria-label={t('theme.toggle')}><Icon name="Contrast" size={18} /> {t('theme.toggle')}</button>
          </div>
        </div>
      )}
      <nav className="pnav-bar" aria-label={t('tab.label')}>
        {tabs.map((i) => (
          <button key={i.key} className={i.on && !sheet ? 'on' : ''} aria-current={i.on && !sheet ? 'page' : undefined} onClick={() => open(i)}>
            <Icon name={i.icon} size={24} /><span>{i.label}</span>{!!i.count && <span className="pnav-badge">{i.count}</span>}
          </button>
        ))}
        <button id="pnav-more" className={moreOn ? 'on' : ''} aria-expanded={sheet} onClick={() => setSheet(!sheet)}><Icon name="More" size={24} /><span>{t('tab.more')}</span></button>
      </nav>
    </div>
  );
}

/** Left sidebar: brand at the top, navigation, and the signed-in person with Sign out at the bottom. */
export function Sidebar({ subtitle, company, search, user, roleLabel, onSignOut, children }: {
  subtitle: string;
  /** The company being worked in: shown as its own card under the brand (its logo when it has one), so the top bar does not need a small pill for it. */
  company?: { name: string; currency: string; logoUrl?: string | null };
  /** The search button: kept outside the scrolling menu, in its own container, so menu items never slide under it. */
  search?: ReactNode;
  user: { name: string; email: string; twoFactor?: boolean; kind?: string }; roleLabel?: string; onSignOut: () => void; children: ReactNode;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  // The small menu closes on a click elsewhere or Escape.
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc); };
  }, [open]);
  // The active item's tab slides to the new section (as in the design) instead of jumping.
  const items = useRef<HTMLDivElement>(null);
  const slide = useRef<HTMLSpanElement>(null);
  const placed = useRef(false);
  useLayoutEffect(() => {
    const place = () => {
      const root = items.current, tab = slide.current;
      if (!root || !tab) return;
      const on = Array.from(root.querySelectorAll<HTMLElement>('button.on')).find((b) => !b.closest('.subnav'));
      if (!on || on.offsetParent === null) { tab.style.opacity = '0'; return; }
      tab.style.height = `${on.offsetHeight}px`;
      tab.style.transform = `translateY(${on.offsetTop}px)`;
      tab.style.opacity = '1';
      if (!placed.current) { placed.current = true; requestAnimationFrame(() => tab.classList.add('animate')); }
    };
    place();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(place) : null;
    if (ro && items.current) { ro.observe(items.current); Array.from(items.current.children).forEach((c) => ro.observe(c)); }
    window.addEventListener('resize', place);
    return () => { ro?.disconnect(); window.removeEventListener('resize', place); };
  });
  const initials = user.name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('');
  return (
    <nav className="side" aria-label={t('app.name')}>
      <BrandMark name={t('app.name')} subtitle={company ? '' : subtitle} />
      {company && (
        <div className="side-company" id="side-company">
          <span className="side-company-mark" aria-hidden="true">{company.logoUrl ? <img id="company-logo" alt={company.name} src={company.logoUrl} /> : <Icon name="Building" size={18} />}</span>
          <span className="side-company-words"><b title={company.name}>{company.name}</b><span>{company.currency}</span></span>
        </div>
      )}
      {search && <div className="side-search">{search}</div>}
      <div className="side-items" ref={items}>
        <span className="tab-slide" aria-hidden="true" ref={slide} />
        {children}
      </div>
      {/* The signed-in person, pinned to the bottom: one compact row; details and two-factor in a small menu above it. */}
      <div className="side-user" ref={box}>
        {open && (
          <div className="side-menu" role="menu">
            <span className="ltr small mut">{user.email}</span>
            <button className="link small security-link" role="menuitem" onClick={() => { setOpen(false); navigate('/security'); }}>
              {user.kind === 'owner' ? <>{t('security.title')}: {user.twoFactor ? t('security.on') : t('security.off')}</> : t('account.link')}
            </button>
          </div>
        )}
        <div className="side-me">
          <button className="me" aria-expanded={open} aria-haspopup="menu" title={user.email} onClick={() => setOpen(!open)}>
            <span className="avatar" aria-hidden="true">{initials}</span>
            <span className="who"><b>{user.name}</b>{roleLabel && <span>{roleLabel}</span>}</span>
          </button>
          <button className="signout" aria-label={t('signOut')} title={t('signOut')} onClick={onSignOut}>
            <Icon name="SignOut" size={18} />
          </button>
        </div>
      </div>
    </nav>
  );
}

/** In-page confirmation (published pages and good UX both avoid browser pop-ups). */
export function ConfirmBar({ message, onYes, onNo, busy }: { message: string; onYes: () => void; onNo: () => void; busy?: boolean }) {
  const { t } = useI18n();
  return (
    <div className="notice warn actions" role="group">
      <span style={{ flex: '1 1 220px' }}>{message}</span>
      <button className="b p" disabled={busy} onClick={onYes}>{t('admin.confirm')}</button>
      <button className="b" onClick={onNo}>{t('cancel')}</button>
    </div>
  );
}

export interface Invite { userId: string; name: string; email: string; token: string }

/** Shows a new sign-in link once, with Copy. (Sending it by email comes later.) */
export function InviteBox({ invite, onClose }: { invite: Invite; onClose: () => void }) {
  const { t } = useI18n();
  const cfg = useApi<{ publicUrl?: string }>('/api/config');
  const [copied, setCopied] = useState<'yes' | 'no' | ''>('');
  const base = (cfg.data?.publicUrl || window.location.origin).replace(/\/$/, '');
  const link = `${base}/invite/${invite.token}`;
  const copy = () => {
    navigator.clipboard?.writeText(link).then(() => setCopied('yes'), () => setCopied('no'));
    if (!navigator.clipboard) setCopied('no');
  };
  return (
    <div className="notice invite" role="status">
      <b>{t('invite.title', { name: invite.name })}</b>
      <div className="small" style={{ margin: '4px 0 8px' }}>{t('invite.howTo', { email: invite.email })} {t('admin.inviteEmailed')}</div>
      <input readOnly value={link} className="ltr" style={{ width: '100%' }} onFocus={(e) => e.target.select()} aria-label={t('invite.copy')} />
      <div className="actions" style={{ marginTop: 8 }}>
        <button className="b p" onClick={copy}>{t('invite.copy')}</button>
        {DEMO && (
          // In the demo the link opens here, as if on the new person's phone: sign the Administrator out first.
          <button className="b" onClick={() => void api('/api/logout', { body: {} }).then(() => navigate(`/invite/${invite.token}`))}>{t('invite.open')}</button>
        )}
        <button className="b" onClick={onClose}>{t('invite.close')}</button>
        {copied === 'yes' && <span className="small">{t('invite.copied')}</span>}
        {copied === 'no' && <span className="small">{t('invite.copyFailed')}</span>}
      </div>
    </div>
  );
}

/** A password box with a Show / Hide button, so a person can check what they typed. It is hidden again on every new visit. */
export function PasswordInput(props: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>) {
  const { t } = useI18n();
  const [shown, setShown] = useState(false);
  return (
    <span className="pw-field">
      <input {...props} type={shown ? 'text' : 'password'} dir="ltr" />
      <button type="button" className="pw-toggle" aria-pressed={shown} aria-label={t(shown ? 'pw.hideLabel' : 'pw.showLabel')} onClick={() => setShown(!shown)}>
        {t(shown ? 'pw.hide' : 'pw.show')}
      </button>
    </span>
  );
}

/** Puts a page's main "New …" button in the banner (the amber action on the design boards). Where the page has no banner slot it stays where it is. */
export function BannerAction({ children }: { children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => { setSlot(document.getElementById('banner-slot')); }, []);
  return slot ? createPortal(children, slot) : <>{children}</>;
}
