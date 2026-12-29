// The checklist beside the bell: a button in the top bar showing progress (3/9) and a badge while items are open. It opens a panel
// (a popover on a computer, a full-screen sheet on a phone) with the items grouped as Set up, Daily and Month end. The server decides
// which items a person receives and which tick themselves from the books; this file only shows them. The company's Administrator
// edits the list in ChecklistEditor (here for an Administrator who also uses the books, and on the Administrator's client page).
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../icons.tsx';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { ErrorNote, Loading, errorText } from '../ui.tsx';
import { navigate } from '../router.ts';
import { useGo } from '../sales/common.tsx';
import { GO_MODULES, type Area, type Go, type Item, type SetupItem } from '../../../src/books/checklistRules.ts';
import { OPTIONAL_MODULES } from '../../../src/books/modules.ts';

interface Checklist { items: Item[]; progress: { done: number; total: number; open: number }; isAdmin: boolean; today: string; month: string }
const AREAS: Area[] = ['setup', 'daily', 'month_end'];

/** The words of an item: the company's own wording (in the reader's language, falling back to English) or the built-in text. */
function useItemText() {
  const { t, has, lang } = useI18n();
  const word = (kind: 's' | 'h' | 'g', key: string): string => {
    const old = `setup.${kind}.${key}`, now = `ck.${kind}.${key}`;
    return has(old) ? t(old as Key) : has(now) ? t(now as Key) : '';
  };
  return {
    title: (x: Pick<Item, 'key' | 'title' | 'titleAr'>) => (lang === 'ar' && x.titleAr) || x.title || word('s', x.key) || x.key,
    help: (x: Pick<Item, 'key' | 'help' | 'helpAr'>) => (lang === 'ar' && x.helpAr) || x.help || word('h', x.key),
    go: (x: Pick<Item, 'key'>) => word('g', x.key) || t('ck.go'),
  };
}

function useMonthName() {
  const { lang } = useI18n();
  return (period: string) => {
    const [y, m] = period.split('-').map(Number) as [number, number];
    return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString(lang === 'ar' ? 'ar-SA' : 'en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  };
}

function useGoTo(companyId: string) {
  const goTo = useGo(companyId);
  return (g: Go | null) => {
    if (!g) return;
    if (g.page === 'company') navigate(`/admin/clients/${companyId}`);
    else if (g.page === 'security') navigate('/security');
    else if (g.module) goTo(g.module, g.sub, g.item);
  };
}

export function ChecklistButton({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const id = books.company.id;
  const list = useApi<Checklist>(`/api/companies/${id}/checklist`);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const close = () => { setOpen(false); setEditing(false); btn.current?.focus(); };
  useEffect(() => {
    if (!open) return;
    list.reload();
    panel.current?.focus();
    // a click on the blurred backdrop, the Close button or Escape closes it
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', esc);
    document.body.classList.add('ckd-lock');   // the page behind does not scroll while the dialog is open
    return () => { document.removeEventListener('keydown', esc); document.body.classList.remove('ckd-lock'); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  useEffect(() => { const h = setInterval(list.reload, 300_000); return () => clearInterval(h); }, [list.reload]);
  const p = list.data?.progress;
  const label = p ? t('ck.btn', { done: p.done, total: p.total, open: p.open }) : t('ck.title');
  const pct = p && p.total > 0 ? Math.round((p.done / p.total) * 100) : 0;
  return (
    <div className="check" ref={box}>
      <button ref={btn} className="b check-btn" id="checklist-btn" aria-haspopup="dialog" aria-expanded={open} aria-label={label} title={label} onClick={() => setOpen(!open)}>
        <span className="check-ico"><Icon name="Checklist" size={20} /></span>
        {p && p.total > 0 && <span className="check-prog" id="checklist-progress">{p.done}/{p.total}</span>}
        {p && p.open > 0 && <span className="check-n" id="checklist-open" aria-hidden="true">{p.open}</span>}
        <span className="tool-label">{t('ck.title')}</span>
      </button>
      {open && createPortal(
        <div className="ckd-back" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
          <div className="ckd" id="checklist-panel" role="dialog" aria-modal="true" aria-labelledby="ckd-title" tabIndex={-1} ref={panel}>
            <header className="ckd-head">
              <span className="ckd-badge" aria-hidden="true"><Icon name="Checklist" size={22} /></span>
              <div className="ckd-titles"><h2 id="ckd-title">{t('ck.title')}</h2><p>{t('ck.sub')}</p></div>
              <button className="ckd-x" id="checklist-close" aria-label={t('ck.close')} title={t('ck.close')} onClick={close}><Icon name="Close" size={20} /></button>
            </header>
            {p && p.total > 0 && (
              <div className="ckd-progress" role="group" aria-label={t('ck.progress', { done: p.done, total: p.total })}>
                <div className="ckd-progress-text"><b>{t('ck.progress', { done: p.done, total: p.total })}</b><span>{p.open > 0 ? t('ck.left', { n: p.open }) : t('ck.pct', { n: pct })}</span></div>
                <div className="ckd-bar" aria-hidden="true"><span style={{ width: `${pct}%` }} /></div>
              </div>
            )}
            <div className="ckd-body">
              {list.error ? <ErrorNote error={list.error} onRetry={list.reload} /> : !list.data ? <Loading /> : editing
                ? <ChecklistEditor companyId={id} onChanged={list.reload} bare modules={books.company.modules} />
                : <Groups companyId={id} data={list.data} reload={list.reload} onGo={() => setOpen(false)} />}
            </div>
            {list.data?.isAdmin && (
              <footer className="ckd-foot">
                <button className="link small" id="checklist-edit" onClick={() => setEditing(!editing)}>{editing ? t('ck.editDone') : t('ck.edit')}</button>
              </footer>
            )}
          </div>
        </div>, document.body)}
    </div>
  );
}

const AREA_ICON: Record<Area, string> = { setup: 'Rocket', daily: 'CalendarCheck', month_end: 'Flag' };

function Groups({ companyId, data, reload, onGo }: { companyId: string; data: Checklist; reload: () => void; onGo: () => void }) {
  const { t, has } = useI18n();
  const text = useItemText();
  const monthName = useMonthName();
  const goTo = useGoTo(companyId);
  const [error, setError] = useState<string>();
  const [tab, setTab] = useState<'todo' | 'done' | 'hidden'>('todo');
  const base = `/api/companies/${companyId}/checklist`;
  const act = async (path: string, body: unknown) => {
    setError(undefined);
    try { await api(`${base}/${path}`, { body }); reload(); } catch (e) { setError(errorText(t, has, e)); }
  };
  const mine = data.items.filter((x) => !x.hiddenByMe && !x.hiddenForCompany);
  const hidden = data.items.filter((x) => x.hiddenByMe && !x.hiddenForCompany);
  const open = mine.filter((x) => !x.done), done = mine.filter((x) => x.done);
  // The one thing to do next: the first open item in the order Set up, Daily, Month end.
  const next = AREAS.flatMap((a) => open.filter((x) => x.area === a))[0];
  const row = (x: Item, extra?: 'hidden') => (
    <li key={x.key} className={`check-item ckr ${x.done ? 'done' : ''}`} data-key={x.key}>
      <input type="checkbox" id={`ck-${x.key}`} checked={x.done} disabled={x.how === 'auto' || !!extra} aria-label={text.title(x)}
        onChange={(e) => void act('tick', { key: x.key, done: e.target.checked })} />
      <span className="check-text">
        <label htmlFor={`ck-${x.key}`}><b>{text.title(x)}</b>{x.forMonth && <em className="ckr-chip">{t('ck.forMonth', { month: monthName(x.forMonth) })}</em>}</label>
        {text.help(x) && <span className="ckr-help">{text.help(x)}</span>}
        {x.how === 'auto' && <span className="ckr-auto" title={t('ck.auto')}>{t('ck.autoTag')}</span>}
      </span>
      <span className="check-actions">
        {!x.done && x.go && !extra && <button className="b small ckr-go" onClick={() => { onGo(); goTo(x.go); }}>{text.go(x)}<Icon name="ArrowRight" size={14} className="ckr-arrow" /></button>}
        {extra ? <button className="link small" onClick={() => void act('hide', { key: x.key, hidden: false })}>{t('ck.unhide')}</button>
          : <button className="link small" onClick={() => void act('hide', { key: x.key, hidden: true })}>{t('ck.hide')}</button>}
      </span>
    </li>
  );
  const areas = (list: Item[], empty: string) => {
    const shown = AREAS.filter((a) => list.some((x) => x.area === a));
    if (!shown.length) return <p className="ckd-empty">{empty}</p>;
    return <>{shown.map((a) => {
      const all = mine.filter((x) => x.area === a);
      return (
        <section key={a} className="check-group ckd-area" data-area={a}>
          <header>
            <span className="ckd-area-ico" aria-hidden="true"><Icon name={AREA_ICON[a]} size={17} /></span>
            <div><h3>{t(`ck.area.${a}` as Key)}</h3><p>{t(`ck.areaHelp.${a}` as Key)}</p></div>
            <span className="ckd-area-count">{t('ck.areaCount', { done: all.filter((x) => x.done).length, total: all.length })}</span>
          </header>
          <ul>{list.filter((x) => x.area === a).map((x) => row(x))}</ul>
        </section>
      );
    })}</>;
  };
  return (
    <div className="check-body">
      {error && <div className="notice bad" role="alert">{error}</div>}
      {mine.length === 0 && hidden.length === 0 && <p className="ckd-empty">{t('ck.empty')}</p>}
      {(mine.length > 0 || hidden.length > 0) && (
        <div className="ckd-tabs" role="tablist" aria-label={t('ck.title')}>
          <button role="tab" id="ckd-tab-todo" aria-selected={tab === 'todo'} className={tab === 'todo' ? 'on' : ''} onClick={() => setTab('todo')}>{t('ck.todo', { n: open.length })}</button>
          <button role="tab" id="ckd-tab-done" aria-selected={tab === 'done'} className={tab === 'done' ? 'on' : ''} onClick={() => setTab('done')}>{t('ck.done', { n: done.length })}</button>
          {hidden.length > 0 && <button role="tab" id="ckd-tab-hidden" aria-selected={tab === 'hidden'} className={tab === 'hidden' ? 'on' : ''} onClick={() => setTab('hidden')}>{t('ck.hidden', { n: hidden.length })}</button>}
        </div>
      )}
      <div role="tabpanel" hidden={tab !== 'todo'} className="ckd-pane">
        {mine.length > 0 && open.length === 0 && <p className="ckd-alldone" id="checklist-alldone"><Icon name="PartyPopper" size={20} />{t('ck.allDone')}</p>}
        {next && (
          <div className="ckd-next" id="checklist-next">
            <span className="ckd-next-label">{t('ck.next')}</span>
            <b>{text.title(next)}</b>
            {text.help(next) && <span>{text.help(next)}</span>}
            {next.go && <button className="b p small" onClick={() => { onGo(); goTo(next.go); }}>{text.go(next)}<Icon name="ArrowRight" size={14} className="ckr-arrow" /></button>}
          </div>
        )}
        {areas(open, t('ck.todoEmpty'))}
      </div>
      <div role="tabpanel" hidden={tab !== 'done'} className="ckd-pane">{areas(done, t('ck.doneEmpty'))}</div>
      {hidden.length > 0 && (
        <div role="tabpanel" hidden={tab !== 'hidden'} className="ckd-pane" id="checklist-hidden"><ul className="ckd-hidden-list">{hidden.map((x) => row(x, 'hidden'))}</ul></div>
      )}
    </div>
  );
}

interface Setup { items: SetupItem[] }
interface Draft { key?: string; area: Area; scope: 'company' | 'user'; title: string; titleAr: string; help: string; helpAr: string; goModule: string }
const blank: Draft = { area: 'setup', scope: 'company', title: '', titleAr: '', help: '', helpAr: '', goModule: '' };

/** The company's Administrator: hide, reorder, reword and add items. Nothing here shows figures from the books. */
export function ChecklistEditor({ companyId, onChanged, bare, modules }: { companyId: string; onChanged?: () => void; bare?: boolean; modules?: string[] }) {
  const { t, has } = useI18n();
  const text = useItemText();
  const s = useApi<Setup>(`/api/companies/${companyId}/checklist/setup`);
  const [draft, setDraft] = useState<Draft>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const base = `/api/companies/${companyId}/checklist`;
  if (s.error) return <ErrorNote error={s.error} onRetry={s.reload} />;
  if (!s.data) return <Loading />;
  const items = s.data.items;
  const run = async (path: string, body: unknown) => {
    setBusy(true); setError(undefined);
    try { await api(`${base}/${path}`, { body }); s.reload(); onChanged?.(); return true; }
    catch (e) { setError(errorText(t, has, e)); return false; } finally { setBusy(false); }
  };
  const move = (key: string, by: -1 | 1) => {
    const keys = items.map((x) => x.key);
    const i = keys.indexOf(key), j = i + by;
    if (j < 0 || j >= keys.length || items[j]!.area !== items[i]!.area) return;
    [keys[i], keys[j]] = [keys[j]!, keys[i]!];
    void run('order', { keys });
  };
  const save = async () => {
    if (!draft) return;
    const body = { ...(draft.key ? { key: draft.key } : { area: draft.area, scope: draft.scope }), title: draft.title || null, titleAr: draft.titleAr || null,
      help: draft.help || null, helpAr: draft.helpAr || null, ...(draft.key ? {} : { goModule: draft.goModule || null }) };
    if (draft.key && !draft.title) { delete (body as { title?: unknown }).title; }
    if (await run('items', body)) setDraft(undefined);
  };
  const body = (
    <>
      {!bare && <h2>{t('ck.ed.title')}</h2>}
      <p className="small mut">{t('ck.ed.intro')}</p>
      {error && <div className="notice bad" role="alert" id="ck-ed-error">{error}</div>}
      {AREAS.map((a) => (
        <section key={a} className="check-group">
          <h3>{t(`ck.area.${a}` as Key)}</h3>
          <ul>
            {items.filter((x) => x.area === a).map((x) => (
              <li key={x.key} className={`check-item ${x.hiddenForCompany ? 'off' : ''}`} data-key={x.key}>
                <span className="check-text">
                  <b>{text.title(x)}</b>
                  <span className="small mut">{text.help(x)}{x.adminOnly ? ` · ${t('ck.ed.adminOnly')}` : ''}{x.custom ? ` · ${t('ck.ed.custom')}` : ''}{x.hiddenForCompany ? ` · ${t('ck.ed.hiddenFor')}` : ''}</span>
                </span>
                <span className="check-actions">
                  <button className="b small" aria-label={t('ck.ed.up')} title={t('ck.ed.up')} disabled={busy} onClick={() => move(x.key, -1)}>↑</button>
                  <button className="b small" aria-label={t('ck.ed.down')} title={t('ck.ed.down')} disabled={busy} onClick={() => move(x.key, 1)}>↓</button>
                  <button className="link small" disabled={busy} onClick={() => void run('items', { key: x.key, hidden: !x.hiddenForCompany })}>{x.hiddenForCompany ? t('ck.ed.showForAll') : t('ck.ed.hideForAll')}</button>
                  <button className="link small" disabled={busy} onClick={() => setDraft({ key: x.key, area: x.area, scope: x.scope, title: x.title ?? '', titleAr: x.titleAr ?? '', help: x.help ?? '', helpAr: x.helpAr ?? '', goModule: x.go?.module ?? '' })}>{t('ck.ed.rename')}</button>
                  {x.custom && <button className="link small bad" disabled={busy} onClick={() => void run('items/delete', { key: x.key })}>{t('ck.ed.delete')}</button>}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ))}
      {draft ? (
        <form className="check-form" id="ck-ed-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <b>{draft.key ? t('ck.ed.rename') : t('ck.ed.add')}</b>
          <label className="f">{t('ck.ed.titleLabel')}<input id="ck-ed-title" maxLength={120} value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} /></label>
          <label className="f">{t('ck.ed.titleAr')}<input id="ck-ed-title-ar" dir="rtl" maxLength={120} value={draft.titleAr} onChange={(e) => setDraft({ ...draft, titleAr: e.target.value })} /></label>
          <label className="f">{t('ck.ed.help')}<input id="ck-ed-help" maxLength={300} value={draft.help} onChange={(e) => setDraft({ ...draft, help: e.target.value })} /></label>
          <label className="f">{t('ck.ed.helpAr')}<input id="ck-ed-help-ar" dir="rtl" maxLength={300} value={draft.helpAr} onChange={(e) => setDraft({ ...draft, helpAr: e.target.value })} /></label>
          {!draft.key && (
            <>
              <label className="f">{t('ck.ed.area')}
                <select id="ck-ed-area" value={draft.area} onChange={(e) => setDraft({ ...draft, area: e.target.value as Area })}>
                  {AREAS.map((a) => <option key={a} value={a}>{t(`ck.area.${a}` as Key)}</option>)}</select></label>
              <label className="f">{t('ck.ed.scope')}
                <select id="ck-ed-scope" value={draft.scope} onChange={(e) => setDraft({ ...draft, scope: e.target.value as 'company' | 'user' })}>
                  <option value="company">{t('ck.ed.scope.company')}</option><option value="user">{t('ck.ed.scope.user')}</option></select></label>
              <label className="f">{t('ck.ed.goModule')}
                <select id="ck-ed-go" value={draft.goModule} onChange={(e) => setDraft({ ...draft, goModule: e.target.value })}>
                  <option value="">{t('ck.ed.noPage')}</option>
                  {GO_MODULES.filter((m) => !modules || !(OPTIONAL_MODULES as readonly string[]).includes(m) || modules.includes(m) || m === draft.goModule).map((m) => <option key={m} value={m}>{has(`mod.${m}`) ? t(`mod.${m}` as Key) : m}</option>)}</select></label>
            </>
          )}
          <div className="actions">
            <button className="b p" id="ck-ed-save" type="submit" disabled={busy || (!draft.key && !draft.title.trim())}>{t('ck.ed.save')}</button>
            <button className="b" type="button" onClick={() => setDraft(undefined)}>{t('ck.ed.cancel')}</button>
            {draft.key && <button className="link" type="button" disabled={busy} onClick={() => void run('items', { key: draft.key, title: null, titleAr: null, help: null, helpAr: null }).then((ok) => ok && setDraft(undefined))}>{t('ck.ed.reset')}</button>}
          </div>
        </form>
      ) : <button className="b" id="ck-ed-add" disabled={busy} onClick={() => setDraft(blank)}>{t('ck.ed.add')}</button>}
    </>
  );
  return bare ? <div className="check-body">{body}</div> : <details className="card" id="checklist-editor"><summary><h2 style={{ display: 'inline' }}>{t('ck.ed.title')}</h2></summary>{body}</details>;
}
