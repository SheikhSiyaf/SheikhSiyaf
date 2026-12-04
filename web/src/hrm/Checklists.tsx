// HRM > Joiners and leavers: onboarding and offboarding checklists (db/migrations/0117). One page for the whole company (who is where, what is late,
// the standard list) and one card on each employee's page (tick tasks off). Tasks only: nothing here posts or changes pay.
import { useState } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, useLocalName } from '../i18n.tsx';
import { today } from '../router.ts';
import { ErrorNote, Loading, errorText } from '../ui.tsx';
import { useGo } from '../sales/common.tsx';
import type { HrEmp } from './Hrm.tsx';

type Kind = 'onboarding' | 'offboarding';
interface Row { id: string; employeeId: string; name: string; nameAr: string | null; kind: Kind; startDate: string; total: number; done: number; overdue: number }
interface Task { id: string; title: string; titleAr: string | null; dueDate: string | null; done: boolean; doneAt: string | null; doneBy: string | null; note: string | null; overdue: boolean }
interface Mine { id: string; kind: Kind; startDate: string; items: Task[] }
interface Tpl { id: string; kind: Kind; title: string; titleAr: string | null; dueDays: number; status: string }

function useRunner() {
  const { t, has } = useI18n();
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true); setMsg({});
    try { await fn(); if (ok) setMsg({ ok }); return true; }
    catch (e) { setMsg({ bad: errorText(t, has, e) }); return false; }
    finally { setBusy(false); }
  };
  const notes = <>{msg.ok && <div className="notice">{msg.ok}</div>}{msg.bad && <div className="notice bad" role="alert">{msg.bad}</div>}</>;
  return { run, busy, notes };
}

const useTitle = () => { const { lang } = useI18n(); return (x: { title: string; titleAr: string | null }) => (lang === 'ar' && x.titleAr ? x.titleAr : x.title); };

// ------------------------------------------------------------------ the page
export function Checklists({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const cid = books.company.id;
  const [kind, setKind] = useState<Kind>('onboarding');
  const list = useApi<Row[]>(`/api/companies/${cid}/hr/checklists?kind=${kind}`);
  const staff = useApi<HrEmp[]>(`/api/companies/${cid}/hr/employees`);
  const [emp, setEmp] = useState('');
  const [date, setDate] = useState('');
  const { run, busy, notes } = useRunner();
  const have = new Set((list.data ?? []).map((r) => r.employeeId));
  const people = (staff.data ?? []).filter((e) => !have.has(e.id));
  const chosen = people.find((e) => e.id === emp) ?? people[0];
  const startOn = date || (kind === 'onboarding' ? chosen?.joinDate : chosen?.leavingDate) || today();
  return (
    <>
      <div className="actions" style={{ marginBottom: 10 }}>
        <div className="mut small" style={{ flex: '1 1 300px' }}>{t('hck.hint')}</div>
      </div>
      <div className="actions" role="tablist" style={{ marginBottom: 10 }}>
        {(['onboarding', 'offboarding'] as const).map((k) => (
          <button key={k} role="tab" id={`hck-tab-${k}`} aria-selected={k === kind} className={`b small ${k === kind ? 'p' : ''}`} onClick={() => { setKind(k); setEmp(''); setDate(''); }}>{t(`hck.${k}`)}</button>))}
      </div>
      {notes}
      {books.canPost && (
        <form className="card inset" id="ck-start-form" onSubmit={(e) => { e.preventDefault(); if (!chosen) return; void run(async () => { await api(`/api/companies/${cid}/hr/checklists`, { body: { employeeId: chosen.id, kind, startDate: startOn } }); setEmp(''); setDate(''); list.reload(); }); }}>
          <h2>{t(`hck.start.${kind}`)}</h2>
          {people.length === 0 ? <div className="mut small">{t('hck.everyone')}</div> : (
            <div className="row">
              <label className="f">{t('hr.employee')}<select id="ck-start-emp" value={chosen?.id ?? ''} onChange={(e) => { setEmp(e.target.value); setDate(''); }}>
                {people.map((p) => <option key={p.id} value={p.id}>{local(p.name, p.nameAr)}</option>)}</select></label>
              <label className="f">{t(kind === 'onboarding' ? 'hck.startDate' : 'hck.lastDay')}<input id="ck-start-date" type="date" value={startOn} onChange={(e) => setDate(e.target.value)} /></label>
              <div className="actions" style={{ alignSelf: 'flex-end' }}><button className="b p" id="ck-start" disabled={busy}>{t('hck.start')}</button></div>
            </div>)}
        </form>)}
      <div className="card">
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorNote error={list.error} onRetry={list.reload} /> : (list.data ?? []).length === 0 ? <div className="mut" id="ck-empty">{t('hck.none')}</div> : (
          <table id="ck-list" className="stack">
            <thead><tr><th>{t('hr.employee')}</th><th>{t(kind === 'onboarding' ? 'hck.startDate' : 'hck.lastDay')}</th><th>{t('hck.progress')}</th><th /></tr></thead>
            <tbody>
              {(list.data ?? []).map((r) => (
                <tr key={r.id}>
                  <td data-label={t('hr.employee')}><button className="link" onClick={() => go('HRM', 'employees', r.employeeId)}>{local(r.name, r.nameAr)}</button></td>
                  <td className="small ltr" data-label={t('hck.startDate')}>{r.startDate}</td>
                  <td data-label={t('hck.progress')}>{t('hck.of', { done: r.done, total: r.total })}{r.done === r.total && r.total > 0 && <span className="badge"> {t('hck.complete')}</span>}
                    {r.overdue > 0 && <span className="small" style={{ color: 'var(--bad)' }}> · {t('hck.late', { n: r.overdue })}</span>}</td>
                  <td><button className="link" onClick={() => go('HRM', 'employees', r.employeeId)}>{t('hck.open')}</button></td>
                </tr>))}
            </tbody>
          </table>)}
      </div>
      <Standard books={books} kind={kind} />
    </>
  );
}

// ------------------------------------------------------------------ the company's standard list
function Standard({ books, kind }: { books: CompanyBooks; kind: Kind }) {
  const { t } = useI18n();
  const title = useTitle();
  const cid = books.company.id;
  const tpl = useApi<Tpl[]>(`/api/companies/${cid}/hr/checklist-templates?kind=${kind}`);
  const [f, setF] = useState({ title: '', titleAr: '', dueDays: '0' });
  const { run, busy, notes } = useRunner();
  return (
    <div className="card" id="ck-standard">
      <h2>{t('hck.standard')}</h2>
      <div className="small mut">{t('hck.standardHint')}</div>
      {notes}
      <ul style={{ listStyle: 'none', padding: 0 }}>
        {(tpl.data ?? []).map((x) => (
          <li key={x.id} className="inset" style={{ marginTop: 6, opacity: x.status === 'archived' ? 0.6 : 1 }}>
            {title(x)} <span className="small mut">· {x.dueDays === 0 ? t('hck.onDay') : x.dueDays > 0 ? t('hck.daysAfter', { n: x.dueDays }) : t('hck.daysBefore', { n: -x.dueDays })}{x.status === 'archived' ? ` · ${t('hck.archived')}` : ''}</span>
            {books.canPost && <button className="link small" style={{ marginInlineStart: 8 }} disabled={busy}
              onClick={() => void run(async () => { await api(`/api/companies/${cid}/hr/checklist-templates`, { body: { id: x.id, title: x.title, titleAr: x.titleAr, dueDays: x.dueDays, archived: x.status !== 'archived' } }); tpl.reload(); })}>{t(x.status === 'archived' ? 'hck.restore' : 'hck.archive')}</button>}
          </li>))}
      </ul>
      {books.canPost && (
        <form className="inset" id="ck-tpl-form" onSubmit={(e) => { e.preventDefault(); void run(async () => { await api(`/api/companies/${cid}/hr/checklist-templates`, { body: { kind, title: f.title, titleAr: f.titleAr, dueDays: Number(f.dueDays) } }); setF({ title: '', titleAr: '', dueDays: '0' }); tpl.reload(); }, t('hck.saved')); }}>
          <div className="row">
            <label className="f">{t('hck.taskName')}<input id="ck-tpl-title" maxLength={120} value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} /></label>
            <label className="f">{t('hck.taskNameAr')}<input id="ck-tpl-title-ar" dir="rtl" maxLength={120} value={f.titleAr} onChange={(e) => setF({ ...f, titleAr: e.target.value })} /></label>
            <label className="f">{t(kind === 'onboarding' ? 'hck.daysFromStart' : 'hck.daysFromLast')}<input id="ck-tpl-days" inputMode="numeric" className="num ltr" value={f.dueDays} onChange={(e) => setF({ ...f, dueDays: e.target.value })} /></label>
          </div>
          <div className="actions"><button className="b small p" id="ck-tpl-add" disabled={busy}>{t('hck.addTask')}</button></div>
        </form>)}
    </div>
  );
}

// ------------------------------------------------------------------ on the employee's page
export function EmployeeChecklists({ books, id }: { books: CompanyBooks; id: string }) {
  const { t } = useI18n();
  const cid = books.company.id;
  const mine = useApi<Mine[]>(`/api/companies/${cid}/hr/checklists?employeeId=${id}`);
  const hr = useApi<HrEmp>(`/api/employees/${id}/hr`);   // the join date and the last day start the two lists
  const joinDate = hr.data?.joinDate ?? null, leavingDate = hr.data?.leavingDate ?? null;
  const { run, busy, notes } = useRunner();
  if (mine.loading && !mine.data) return null;
  const all = mine.data ?? [];
  const missing = (['onboarding', 'offboarding'] as const).filter((k) => !all.some((l) => l.kind === k));
  return (
    <div className="card" id="emp-checklists">
      <h2>{t('hck.title')}</h2>
      {notes}
      {all.map((l) => <ChecklistCard key={l.id} books={books} list={l} onChanged={mine.reload} />)}
      {books.canPost && missing.length > 0 && (
        <div className="actions">
          {missing.map((k) => <button key={k} className="b small" id={`hck-start-${k}`} disabled={busy}
            onClick={() => void run(async () => { await api(`/api/companies/${cid}/hr/checklists`, { body: { employeeId: id, kind: k, startDate: (k === 'onboarding' ? joinDate : leavingDate) || today() } }); mine.reload(); })}>{t(`hck.start.${k}`)}</button>)}
        </div>)}
    </div>
  );
}

function ChecklistCard({ books, list, onChanged }: { books: CompanyBooks; list: Mine; onChanged: () => void }) {
  const { t } = useI18n();
  const title = useTitle();
  const cid = books.company.id;
  const { run, busy, notes } = useRunner();
  const [add, setAdd] = useState('');
  const done = list.items.filter((i) => i.done).length;
  return (
    <div className="inset" id={`emp-ck-${list.kind}`} style={{ marginBottom: 10 }}>
      <b>{t(`hck.${list.kind}`)}</b> <span className="small mut">· {list.startDate} · {t('hck.of', { done, total: list.items.length })}</span>
      {notes}
      <ul style={{ listStyle: 'none', padding: 0, margin: '6px 0' }}>
        {list.items.map((i) => (
          <li key={i.id} style={{ marginTop: 4 }}>
            <label className="check"><input type="checkbox" className="ck-task" id={`hck-task-${i.id}`} checked={i.done} disabled={busy || !books.canPost}
              onChange={(e) => void run(async () => { await api(`/api/companies/${cid}/hr/checklist-tasks/tick`, { body: { itemId: i.id, done: e.target.checked } }); onChanged(); })} />
              <span style={i.done ? { textDecoration: 'line-through' } : undefined}> {title(i)}</span></label>
            <span className="small mut ltr"> {i.dueDate ?? ''}</span>
            {i.overdue && <span className="small" style={{ color: 'var(--bad)' }}> · {t('hck.overdue')}</span>}
            {i.done && i.doneBy && <span className="small mut"> · {t('hck.doneBy', { who: i.doneBy })}</span>}
          </li>))}
      </ul>
      {books.canPost && (
        <form className="actions" onSubmit={(e) => { e.preventDefault(); if (!add.trim()) return; void run(async () => { await api(`/api/companies/${cid}/hr/checklist-tasks`, { body: { checklistId: list.id, title: add } }); setAdd(''); onChanged(); }); }}>
          <input id={`hck-new-${list.kind}`} maxLength={120} value={add} placeholder={t('hck.addOwn')} aria-label={t('hck.addOwn')} onChange={(e) => setAdd(e.target.value)} style={{ flex: '1 1 200px' }} />
          <button className="b small" disabled={busy || !add.trim()}>{t('hck.addTask')}</button>
        </form>)}
    </div>
  );
}
