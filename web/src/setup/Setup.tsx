// The guided first-run setup and the page guides. The setup is a short, skippable, resumable wizard shown to the person who keeps the books
// while the customer is in its free trial: what the business is and wants (which switches on the modules it needs), the accounts a business
// like it usually has, then bringing its data (the ordinary import, with a preview) or starting fresh, and finally its first invoice.
// The guide is a "?" button on every page that explains the page in plain words. Nothing here posts anything by itself.
import { useEffect, useRef, useState } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { TopControls, errorText } from '../ui.tsx';
import { BUSINESS_TYPES, TYPE_GOALS, modulesForGoals, industryRows, GUIDE_PAGES, type BusinessType } from '../../../src/books/setupRules.ts';

export interface SetupState {
  step: 'about' | 'chart' | 'data' | 'done'; businessType: BusinessType | null; goals: string[]; dataChoice: 'import' | 'fresh' | null;
  skipped: boolean; completed: boolean; tourSeen: string[]; inTrial: boolean; show: boolean; companies: { id: string; name: string; modules: string[] }[];
}
interface SetupReply { setup: SetupState | null; extractEnabled: boolean }
export const openSetup = () => window.dispatchEvent(new Event('nb:open-setup'));

/** Shows the wizard by itself while it is due, or when asked (the "run the setup again" link in the guide). */
export function SetupGate({ books, onChanged }: { books: CompanyBooks; onChanged: () => void }) {
  const info = useApi<SetupReply>('/api/setup');
  const trial = useApi<{ softDay?: boolean }>('/api/trial');   // on the last (soft) day the page asks to buy; the wizard would only get in the way
  const [open, setOpen] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  // Once the wizard is on screen it stays until closed: saving a step re-reads the setup, and that must not close it or reset its step.
  const [active, setActive] = useState(false);
  const first = useRef<SetupState | null>(null);
  useEffect(() => { const on = () => { setDismissed(false); setOpen(true); }; window.addEventListener('nb:open-setup', on); return () => window.removeEventListener('nb:open-setup', on); }, []);
  const s = info.data?.setup;
  const due = Boolean(s?.show && books.canPost && !dismissed && trial.data && !trial.data.softDay);
  useEffect(() => { if ((due || open) && s && !first.current) { first.current = s; setActive(true); } }, [due, open, s]);
  if (!active || !first.current) return null;
  return <Wizard books={books} setup={first.current} extractEnabled={Boolean(info.data?.extractEnabled)} onChanged={() => { info.reload(); onChanged(); }}
    onClose={() => { first.current = null; setActive(false); setOpen(false); setDismissed(true); info.reload(); }} />;
}

/** One screen, one tap: what kind of business is this? The usual accounts and modules for it are switched on and shown beside the choice. Importing data and the
 *  first invoice are offered from Home afterwards, so nobody is held up here. */
function Wizard({ books, setup, onChanged, onClose }: { books: CompanyBooks; setup: SetupState; extractEnabled: boolean; onChanged: () => void; onClose: () => void }) {
  const { t, has, lang } = useI18n();
  const [type, setType] = useState<BusinessType | null>(setup.businessType);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [noRights, setNoRights] = useState(false);
  const modName = (m: string) => (has(`mod.${m}`) ? t(`mod.${m}` as Key) : m);
  const goals = type ? TYPE_GOALS[type] : [];
  const modules = modulesForGoals(goals);
  const rows = type ? industryRows(type).slice(1) : [];
  const finish = async () => {
    if (!type) return;
    setBusy(true); setErr(undefined); setNoRights(false);
    try {
      if (rows.length > 0) {
        try { await api(`/api/companies/${books.company.id}/setup/chart`, { body: { businessType: type } }); }
        catch (e) { if ((e as { key?: string }).key === 'err.roleNoAccess') setNoRights(true); else throw e; }
      }
      await api('/api/setup', { body: { step: 'done', businessType: type, goals, dataChoice: 'fresh', done: true } });
      onChanged(); onClose();
    } catch (e) { setErr(errorText(t, has, e)); } finally { setBusy(false); }
  };
  const skip = async () => { try { await api('/api/setup', { body: { step: 'about', skip: true } }); } catch { /* skipping never blocks */ } onClose(); };
  return (
    <div className="wiz-back" id="wiz" role="dialog" aria-modal="true" aria-labelledby="wiz-title">
      <div className="wiz">
        <div className="wiz-head">
          <div><h2 id="wiz-title">{t('wiz.title')}</h2><p className="small mut">{t('wiz.step2')}</p></div>
          <div className="wiz-tools"><TopControls /></div>
        </div>
        {err && <div className="notice bad" role="alert" id="wiz-error">{err}</div>}
        <div id="wiz-about">
          <h3>{t('wiz.about.type')}</h3>
          <div className="wiz-choices" role="radiogroup" aria-label={t('wiz.about.type')}>{BUSINESS_TYPES.map((b) => (
            <button key={b} id={`wiz-type-${b}`} role="radio" aria-checked={type === b} className={`wiz-opt${type === b ? ' on' : ''}`} onClick={() => setType(b)}>{t(`wiz.type.${b}` as Key)}</button>))}</div>
          {type && (
            <div className="wiz-preview" id="wiz-preview" aria-live="polite">
              <h3>{t('wiz.preview.title')}</h3>
              <p className="small mut">{t('wiz.preview.body')}</p>
              <ul>
                <li id="wiz-preview-core">{t('wiz.preview.core')}</li>
                {modules.map((m) => <li key={m}>{modName(m)}</li>)}
                {rows.length > 0 && <li id="wiz-preview-chart">{t('wiz.preview.chart', { n: rows.length })}</li>}
              </ul>
              {rows.length > 0 && <ul className="wiz-accounts">{rows.slice(0, 6).map((r) => <li key={r[0]}><b className="ltr">{r[0]}</b> {lang === 'ar' ? r[2] : r[1]}</li>)}</ul>}
            </div>)}
          {noRights && <p className="notice warn" id="wiz-norights">{t('wiz.chart.noRights')}</p>}
          <div className="actions">
            <button className="b p big" id="wiz-next" disabled={busy || !type} onClick={() => void finish()}>{t('wiz.finish')}</button>
            {!type && <span className="small mut">{t('wiz.needType')}</span>}
          </div>
        </div>
        <p className="wiz-skip small"><button className="link" id="wiz-skip" disabled={busy} onClick={() => void skip()}>{t('wiz.skip')}</button> <span className="mut">{t('wiz.skipHint')}</span></p>
      </div>
    </div>
  );
}

/** The "?" button on every page: opens a short guide to this module in plain words, once flagged as seen for the owner's record. */
export function GuideButton({ guide, trial }: { guide: string; trial?: boolean }) {
  const { t, has } = useI18n();
  const info = useApi<SetupReply>('/api/setup');
  const [open, setOpen] = useState(false);
  useEffect(() => { const on = () => setOpen(true); window.addEventListener('nb:open-guide', on); return () => window.removeEventListener('nb:open-guide', on); }, []);
  useEffect(() => { setOpen(false); }, [guide]);
  const s = info.data?.setup;
  if (!s || !(GUIDE_PAGES as readonly string[]).includes(guide) || !has(`tour.${guide}.title`)) return null;
  const unseen = !s.tourSeen.includes(guide);
  const show = () => { setOpen(true); if (unseen) void api('/api/setup/tour', { body: { page: guide } }).then(info.reload, () => undefined); };
  return (
    <>
      <button className={`b guide-btn${unseen ? ' new' : ''}`} id="guide-btn" aria-label={t('guide.button')} title={t('guide.button')} onClick={show}>?<span className="tool-label">{t('guide.button')}</span></button>
      {open && (
        <aside className="guide" id="guide-panel" role="dialog" aria-labelledby="guide-title">
          <div className="guide-head"><h2 id="guide-title">{t(`tour.${guide}.title` as Key)}</h2><button className="link" id="guide-close" aria-label={t('guide.close')} onClick={() => setOpen(false)}>✕</button></div>
          <p>{t(`tour.${guide}.body` as Key)}</p>
          <p className="guide-try"><b>{t('guide.tryIt')}:</b> {t(`tour.${guide}.try` as Key)}</p>
          {(trial ?? s.inTrial) && <p className="small mut">{t('guide.trial')}</p>}
          <p className="small mut">{t('guide.contact')}</p>
          {s.inTrial && <button className="link small" id="guide-setup" onClick={() => { setOpen(false); openSetup(); }}>{t('wiz.again')}</button>}
        </aside>)}
    </>
  );
}
