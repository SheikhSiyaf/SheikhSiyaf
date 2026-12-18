// Journal > Reverse several: undo many entries typed by hand in one go (for example a month of sales typed as journals before they were imported as invoices).
// The person picks the entries, says how to date the reversals and why, CHECKS the selection (nothing changes), and only then reverses. A big selection goes
// to the server in parts, each part checked and reversed as a whole, so no request runs long. Nothing is deleted: each reversal is a new entry beside the original.
import { useEffect, useMemo, useState } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { mayDo } from '../may.ts';
import { useI18n } from '../i18n.tsx';
import { fmt, fromMinor, toMinor } from '../money.ts';
import { todayIn } from '../router.ts';
import { ErrorNote, Loading, errorText } from '../ui.tsx';
import { isLocked } from './Workspace.tsx';

interface Row { id: string; date: string; memo: string | null; createdBy: string | null; amount: string; locked: boolean }
interface Listed { entries: Row[]; more: boolean }
interface Problem { id: string; key: string }
interface Answer { ok: boolean; problems: Problem[]; reversed: number; ids: string[] }
/** Entries per request. The server takes up to 50; a smaller part keeps every request short even on a slow database. */
const PART = 25;
const parts = <T,>(xs: T[]): T[][] => Array.from({ length: Math.ceil(xs.length / PART) }, (_, i) => xs.slice(i * PART, (i + 1) * PART));

export function ReverseMany({ books, go }: { books: CompanyBooks; go: (sub: string) => void }) {
  const { t, has } = useI18n();
  const today = todayIn(books.company.timezone);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [words, setWords] = useState('');
  const [applied, setApplied] = useState({ from: '', to: '', q: '' });
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [mode, setMode] = useState<'same' | 'one'>('same');
  const [date, setDate] = useState(today);
  const [reason, setReason] = useState('');
  const [checkedFor, setCheckedFor] = useState<string | null>(null);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [busy, setBusy] = useState<'check' | 'run' | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | undefined>();
  const [error, setError] = useState<unknown>();
  const [result, setResult] = useState<{ done: number; total: number } | undefined>();
  const query = new URLSearchParams(Object.entries(applied).filter(([, v]) => v)).toString();
  const list = useApi<Listed>(`/api/companies/${books.company.id}/entries/reversible${query ? `?${query}` : ''}`);
  const rows = list.data?.entries ?? [];
  const byId = useMemo(() => new Map(rows.map((r) => [r.id, r])), [rows]);
  // Entries that left the list (reversed meanwhile, by this screen or someone else) are no longer picked.
  useEffect(() => { if (list.data) setPicked((p) => new Set([...p].filter((id) => byId.has(id)))); }, [list.data, byId]);

  const ids = rows.filter((r) => picked.has(r.id)).map((r) => r.id);
  const total = ids.reduce((a, id) => a + toMinor(byId.get(id)!.amount), 0n);
  const key = `${ids.join(',')}|${mode}|${mode === 'one' ? date : ''}|${reason.trim()}`;
  const checked = checkedFor === key && problems.length === 0;
  const dateLocked = mode === 'one' && isLocked(books, date);
  const dateBad = mode === 'one' && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date > today);
  const canCheck = ids.length > 0 && reason.trim().length > 0 && reason.trim().length <= 200 && !dateLocked && !dateBad && busy === null && !list.loading;
  const mayReverse = books.canPost && mayDo(books, 'journal.reverse');
  if (!mayReverse) return <div className="notice warn">{t('viewOnly')}</div>;

  const body = (part: string[], check: boolean) => ({ ids: part, reason: reason.trim(), sameDate: mode === 'same', ...(mode === 'one' ? { date } : {}), ...(check ? { check: true } : {}) });
  const url = `/api/companies/${books.company.id}/entries/reverse-many`;
  const toggle = (id: string) => setPicked((p) => { const n = new Set(p); if (!n.delete(id)) n.add(id); return n; });
  const pickable = rows.filter((r) => !(mode === 'same' && r.locked));
  const why = (k: string) => (has(k) ? t(k) : k);

  const check = async () => {
    setBusy('check'); setError(undefined); setResult(undefined); setProblems([]);
    const found: Problem[] = [];
    try {
      for (const part of parts(ids)) found.push(...(await api<Answer>(url, { body: body(part, true) })).problems);
      setProblems(found); setCheckedFor(key);
    } catch (e) { setError(e); } finally { setBusy(null); }
  };
  const run = async () => {
    setBusy('run'); setError(undefined); setResult(undefined);
    let done = 0;
    const left = [...ids];
    try {
      for (const part of parts(ids)) {
        setProgress({ done, total: ids.length });
        await api<Answer>(url, { body: body(part, false) });
        done += part.length;
        for (const id of part) left.splice(left.indexOf(id), 1);
      }
      setResult({ done, total: ids.length });
      setPicked(new Set()); setCheckedFor(null);
    } catch (e) {
      // The parts before the failing one were reversed whole; the others were not touched. Say so, and keep the rest picked.
      setError(e); setResult(done ? { done, total: ids.length } : undefined);
      setPicked(new Set(left)); setCheckedFor(null);
    } finally { setBusy(null); setProgress(undefined); list.reload(); }
  };

  return (
    <div className="card">
      <div className="actions" style={{ marginBottom: 6 }}>
        <h2 style={{ margin: 0 }}>{t('jrm.title')}</h2>
        <span className="spacer" />
        <button className="b" onClick={() => go('entries')}>{t('jrm.seeEntries')}</button>
      </div>
      <p className="mut small" style={{ margin: '0 0 6px' }}>{t('jrm.intro')}</p>
      <p className="mut small" style={{ margin: '0 0 12px' }}>{t('jrm.notListed')}</p>

      <form className="actions" onSubmit={(e) => { e.preventDefault(); setApplied({ from, to, q: words.trim() }); setPicked(new Set()); }} style={{ marginBottom: 10, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <label style={{ display: 'grid', gap: 2 }}>{t('jrm.from')}<input id="jrm-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
        <label style={{ display: 'grid', gap: 2 }}>{t('jrm.to')}<input id="jrm-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
        <label style={{ display: 'grid', gap: 2 }}>{t('jrm.words')}<input id="jrm-q" type="search" value={words} onChange={(e) => setWords(e.target.value)} maxLength={100} /></label>
        <button id="jrm-show" className="b" type="submit" disabled={list.loading}>{t('jrm.show')}</button>
      </form>

      {list.error && <ErrorNote error={list.error} onRetry={list.reload} />}
      {!list.data ? <Loading /> : rows.length === 0 ? <div className="mut">{t('jrm.none')}</div> : (
        <>
          {list.data.more && <div className="notice warn" style={{ marginBottom: 8 }}>{t('jrm.more', { n: rows.length })}</div>}
          <div className="actions" style={{ marginBottom: 8 }}>
            <button id="jrm-all" className="b" disabled={list.loading} onClick={() => setPicked(new Set(pickable.map((r) => r.id)))}>{t('jrm.selectAll', { n: pickable.length })}</button>
            <button id="jrm-clear" className="b" disabled={!picked.size} onClick={() => setPicked(new Set())}>{t('jrm.clear')}</button>
            <span className="spacer" />
            <span id="jrm-count" className="mut small">{t('jrm.selected', { n: ids.length, amount: fmt(fromMinor(total)) })}</span>
          </div>
          <div className="wrap">
            <table>
              <thead><tr><th style={{ width: 34 }} /><th>{t('jrm.colDesc')}</th><th className="num">{t('jrm.colAmount')}</th></tr></thead>
              <tbody>
                {rows.map((r) => {
                  const off = mode === 'same' && r.locked;
                  return (
                    <tr key={r.id} className={picked.has(r.id) ? 'on' : undefined}>
                      <td><input id={`jrm-pick-${r.id}`} type="checkbox" checked={picked.has(r.id)} disabled={off || busy !== null || list.loading} onChange={() => toggle(r.id)} aria-label={`${r.date} ${r.memo ?? ''}`} /></td>
                      <td>
                        <div>{r.memo || '—'}{off && <span className="badge warn" style={{ marginInlineStart: 6 }}>{t('jrm.locked')}</span>}</div>
                        <div className="mut small" style={{ whiteSpace: 'nowrap' }}><span className="ltr">{r.date}</span>{r.createdBy ? ` · ${r.createdBy}` : ''}</div>
                      </td>
                      <td className="num ltr" style={{ whiteSpace: 'nowrap' }}>{fmt(r.amount)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      {ids.length > 0 && (
        <div className="card" style={{ background: 'transparent', marginTop: 12 }}>
          <b>{t('jrm.how')}</b>
          <div style={{ margin: '8px 0', display: 'grid', gap: 8 }}>
            <label className="actions" style={{ gap: 6 }}><input id="jrm-same" type="radio" name="jrm-mode" checked={mode === 'same'} onChange={() => setMode('same')} />{t('jrm.sameDay')}</label>
            <label className="actions" style={{ gap: 6 }}>
              <input id="jrm-one" type="radio" name="jrm-mode" checked={mode === 'one'} onChange={() => setMode('one')} />{t('jrm.oneDay')}
              {mode === 'one' && <input id="jrm-date" type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} aria-label={t('jrm.oneDay')} />}
            </label>
          </div>
          {dateLocked && <div className="notice warn" style={{ marginBottom: 6 }}>{t('err.reverseManyLocked')}</div>}
          <label style={{ display: 'block' }}>{t('jrm.reason')}
            <input id="jrm-reason" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} style={{ width: '100%' }} />
          </label>
          <div className="mut small" style={{ margin: '2px 0 8px' }}>{t('jrm.reasonHint')}</div>
          <div className="notice warn" style={{ marginBottom: 8 }}>{t('jrm.final')}</div>
          <div className="actions">
            <button id="jrm-check" className="b" disabled={!canCheck} onClick={() => void check()}>{busy === 'check' ? t('jrm.checking') : t('jrm.check')}</button>
            <button id="jrm-run" className="b p" disabled={!checked || busy !== null || list.loading} onClick={() => void run()}>{t('jrm.reverseNow', { n: ids.length })}</button>
          </div>
          {busy === 'run' && progress && <div className="mut small" role="status" style={{ marginTop: 6 }}>{t('jrm.working', progress)}</div>}
          {checkedFor === key && problems.length === 0 && <div id="jrm-ok" className="notice good" role="status" style={{ marginTop: 8 }}>{t('jrm.allOk', { n: ids.length })}</div>}
          {checkedFor === key && problems.length > 0 && (
            <div id="jrm-problems" className="notice bad" role="alert" style={{ marginTop: 8 }}>
              <div>{t('jrm.problems', { n: problems.length })}</div>
              <ul style={{ margin: '6px 0' }}>
                {problems.map((p) => <li key={p.id}>{byId.get(p.id)?.date} · {byId.get(p.id)?.memo || '—'}: {why(p.key)}</li>)}
              </ul>
              <button className="b" onClick={() => { setPicked((s) => new Set([...s].filter((id) => !problems.some((p) => p.id === id)))); }}>{t('jrm.deselect')}</button>
            </div>
          )}
        </div>
      )}

      {result && <div id="jrm-done" className="notice good" role="status" style={{ marginTop: 12 }}>{result.done === result.total && !error ? t('jrm.done', { n: result.done }) : t('jrm.partial', result)}</div>}
      {error !== undefined && <div className="notice bad" role="alert" style={{ marginTop: 12 }}>{errorText(t, has, error)}</div>}
    </div>
  );
}
