// Ledger > Import data: customers, suppliers, items, accounts and opening balances from a CSV or Excel file.
// 1 choose what, 2 download the template (or use your own file: headers in English or Arabic, any order),
// 3 match its columns to ours, 4 fix only the rows with a problem (one at a time, in place), 5 review the totals and import, then the books
// check themselves and name anything that needs a look. The file is read here in the browser; only the rows are sent. No AI is involved.
import { useEffect, useMemo, useState } from 'react';
import { api, useApi, ApiError, type CompanyBooks } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { fmt } from '../money.ts';
import { ConfirmBar, errorText } from '../ui.tsx';
import { useGo } from '../sales/common.tsx';
import { COLUMNS, IMPORT_KINDS, csvSafe, mapRows, runRowLimit, template, type DateNote, type DateOrder, type ImportKind } from '../../../src/books/importRules.ts';
import { decodeText, parseCsv } from '../../../src/bank/statement.ts';
import { readXlsx } from '../../../src/bank/xlsx.ts';
import { readDocx } from '../../../src/bank/docx.ts';

interface PreviewRow { line: number; values: Record<string, string>; status: 'new' | 'exists' | 'error'; problems: string[]; fixes?: Record<string, string> }
interface Preview { missing: string[]; rows: PreviewRow[]; counts: { new: number; exists: number; error: number };
  opening: { debit: string; credit: string; difference: string; date: string | null; problems: string[]; warnings: string[] } | null; dates?: DateNote | null }
const TONE = { new: 'good', exists: '', error: 'bad' } as const;
const WHERE: Record<ImportKind, [string, string]> = { customers: ['Sales', 'customers'], suppliers: ['Purchases', 'suppliers'], items: ['Inventory', 'items'],
  accounts: ['Ledger', 'chart-of-accounts'], opening: ['Reports', 'trial-balance'],
  'open-invoices': ['Sales', 'invoices'], 'open-bills': ['Purchases', 'bills'], assets: ['Assets', 'register'],
  'history-invoices': ['Sales', 'invoices'], 'history-bills': ['Purchases', 'bills'], 'history-expenses': ['Purchases', 'bills'], 'history-payments': ['Sales', 'payments-received'], 'history-journals': ['Journal', 'entries'], 'history-bank': ['Bank', 'accounts'], 'reference-tb': ['Reports', 'trial-balance'] };

function save(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

type Step = 'pick' | 'match' | 'fix' | 'review' | 'check';
interface Health { checks: { key: string; ok: boolean; count: number; examples: string[]; where?: [string, string] }[] }
const MAX_FILE = 15 * 1024 * 1024;   // a spreadsheet of 5,000 rows is well under 1 MB; a bigger file is not one

/** One row with a problem: what is wrong, and the fields to correct right here. */
function FixRow({ row, kind, onSave, onSkip, busy }: { row: PreviewRow; kind: ImportKind; onSave: (v: Record<string, string>) => void; onSkip: () => void; busy: boolean }) {
  const { t, lang } = useI18n();
  const fixes = row.fixes && Object.keys(row.fixes).length ? row.fixes : null;
  // A field the software wants to change is shown even when it was empty, so the suggested change is never hidden.
  const cols = COLUMNS[kind].filter((c) => c.required || (row.values[c.key] ?? '') !== '' || (fixes && c.key in fixes));
  const [v, setV] = useState<Record<string, string>>(() => ({ ...row.values }));
  const changed = Object.fromEntries(cols.filter((c) => (v[c.key] ?? '') !== (row.values[c.key] ?? '')).map((c) => [c.key, v[c.key] ?? '']));
  return (
    <div id="imp-fix">
      <div className="notice bad" role="alert"><b>{t('imp.w.row', { n: row.line })}.</b> {row.problems.map((x) => t(x as Key)).join(' · ')}</div>
      {fixes ? <div className="notice good" id="imp-fix-suggest" style={{ marginTop: 10 }}>
        <b>{t('imp.fx.suggest')}</b>
        <ul style={{ margin: '6px 0', paddingInlineStart: 18 }}>{Object.entries(fixes).map(([k, nv]) => {
          const c = COLUMNS[kind].find((x) => x.key === k);
          return <li key={k} data-fix={k}>{c ? (lang === 'ar' ? c.ar : c.en) : k}: <span className="ltr"><s>{row.values[k] || '—'}</s> → <b>{nv || '—'}</b></span></li>;
        })}</ul>
        <div className="actions">
          <button className="b p" id="imp-fix-apply" disabled={busy} onClick={() => onSave(fixes)}>{t('imp.fx.apply')}</button>
          <button className="b" id="imp-fix-fill" disabled={busy} onClick={() => setV({ ...v, ...fixes })}>{t('imp.fx.fill')}</button>
        </div>
      </div> : <div className="small mut" id="imp-fix-none" style={{ marginTop: 8 }}>{t('imp.fx.none')}</div>}
      <div className="row" style={{ marginTop: 10 }}>
        {cols.map((c) => <label key={c.key} className="f">{lang === 'ar' ? c.ar : c.en}{c.required ? ' *' : ''}
          <input data-col={c.key} value={v[c.key] ?? ''} onChange={(e) => setV({ ...v, [c.key]: e.target.value })} /></label>)}
      </div>
      <div className="actions" style={{ marginTop: 10 }}>
        <button className="b p" id="imp-fix-save" disabled={busy || !Object.keys(changed).length} onClick={() => onSave(changed)}>{t('imp.w.saveNext')}</button>
        <button className="b" id="imp-fix-skip" disabled={busy} onClick={onSkip}>{t('imp.w.skipRow')}</button>
      </div>
    </div>
  );
}

export function ImportData({ books, initial, only }: { books: CompanyBooks; initial?: string; only?: boolean }) {
  const { t, has, lang } = useI18n();
  const go = useGo(books.company.id);
  const [kind, setKind] = useState<ImportKind | null>((IMPORT_KINDS as readonly string[]).includes(initial ?? '') ? initial as ImportKind : null);
  const [file, setFile] = useState<{ name: string; rows: string[][] }>();
  const [titles, setTitles] = useState<string[]>([]);   // the file's own column headings, kept so the matching screen can show them
  const [step, setStep] = useState<Step>('pick');
  const [fixAt, setFixAt] = useState(0);
  const [date, setDate] = useState(`${new Date().getFullYear()}-01-01`);
  const [toEquity, setToEquity] = useState(false);
  const [dateOrder, setDateOrder] = useState<DateOrder>('dmy');
  const [ccChoice, setCcChoice] = useState('');
  const [p, setP] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [done, setDone] = useState<{ imported: number; skipped: number }>();
  const [progress, setProgress] = useState<{ done: number; total: number }>();
  const [health, setHealth] = useState<Health>();
  const info = useApi<{ extractEnabled: boolean }>(books.company.id ? '/api/setup' : null);
  const canRead = Boolean(info.data?.extractEnabled);
  // Everything an import posts to income or expense goes to a cost centre: Head office unless another is chosen here (only asked when there is a choice).
  const ccList = useApi<{ id: string; name: string; nameAr: string | null; status?: string }[]>(books.company.id ? `/api/companies/${books.company.id}/cost-centres` : null);
  const ccActive = (ccList.data ?? []).filter((c) => !c.status || c.status === 'active');
  const ccDefault = (ccActive.find((c) => c.name.toLowerCase() === 'head office') ?? ccActive[0])?.id ?? '';
  const askCc = ccActive.length > 1 && !!kind && ['history-invoices', 'history-bills', 'history-expenses', 'history-journals', 'opening', 'assets'].includes(kind);
  const ccId = askCc ? (ccActive.some((c) => c.id === ccChoice) ? ccChoice : ccDefault) : '';
  const [consent, setConsent] = useState(false);
  const mapped = useMemo(() => (file && kind ? mapRows(kind, file.rows) : null), [file, kind]);
  const h = mapped && mapped.header >= 0 ? mapped.header : 0;
  const body = (rows: string[][], o: { date?: string; eq?: boolean; order?: DateOrder } = {}) => ({ rows, date: o.date ?? date, balanceToEquity: o.eq ?? toEquity, dateOrder: o.order ?? dateOrder, fileName: file?.name, ...(ccId ? { costCentreId: ccId } : {}) });
  const check = async (rows: string[][], k = kind!, o: { date?: string; eq?: boolean; order?: DateOrder } = {}): Promise<Preview | undefined> => {
    setBusy(true); setErr(undefined); setDone(undefined);
    try { const r = await api<Preview>(`/api/companies/${books.company.id}/import/${k}/preview`, { body: body(rows, o) }); setP(r); return r; }
    catch (e) { setErr(errorText(t, has, e)); return undefined; } finally { setBusy(false); }
  };
  /** Where to go after a check: columns if they need a look, then the problem rows, then the review. */
  const route = (r: Preview | undefined, m: ReturnType<typeof mapRows> | null, headings: string[]) => {
    if (!r) return;
    const unmatched = headings.some((x, i) => x !== '' && !m?.columns.find((c) => c.index === i)?.key);
    if (r.missing.length || unmatched) setStep('match');
    else if (r.counts.error > 0) { setFixAt(0); setStep('fix'); } else setStep('review');
  };
  const pick = async (f: File | undefined) => {
    if (!f) return;
    setErr(undefined); setP(undefined); setDone(undefined); setHealth(undefined);
    if (f.size > MAX_FILE) { setErr(t('imp.w.tooBig')); return; }
    try {
      const name = f.name.toLowerCase();
      let rows: string[][];
      if (name.endsWith('.xlsx')) rows = await readXlsx(new Uint8Array(await f.arrayBuffer()));
      else if (name.endsWith('.csv') || name.endsWith('.txt')) rows = parseCsv(decodeText(new Uint8Array(await f.arrayBuffer())));
      else if (name.endsWith('.docx')) {
        try { rows = await readDocx(new Uint8Array(await f.arrayBuffer())); } catch { setErr(t('imp.noTable')); return; }
      } else if (canRead && /\.(pdf|png|jpe?g|webp)$/.test(name)) {
        if (!consent) { setErr(t('imp.consentNeeded')); return; }
        const bytes = new Uint8Array(await f.arrayBuffer());
        let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        setBusy(true);
        try { rows = (await api<{ rows: string[][] }>(`/api/companies/${books.company.id}/import/extract`, { body: { kind, fileBase64: btoa(bin), fileType: f.type, consent: true } })).rows; }
        finally { setBusy(false); }
      } else { setErr(t('imp.fileType')); return; }
      if (rows.length > 5020) { setErr(t('imp.tooMany')); return; }
      const m = mapRows(kind!, rows);
      const headings = [...(rows[m.header >= 0 ? m.header : 0] ?? [])];
      setFile({ name: f.name, rows }); setTitles(headings);
      route(await check(rows), m, headings);
    } catch (e) { setErr((e as { key?: string }).key ? errorText(t, has, e) : t('imp.unreadable')); }
  };
  /** The client chose which of its columns holds a field (or none): the heading cell is rewritten to our name, then everything is checked again. */
  const setColumn = async (index: number, key: string) => {
    if (!file || !mapped || !kind) return;
    const rows = file.rows.map((r) => [...r]);
    const head = rows[h] ?? (rows[h] = []);
    const off = (j: number) => `(not imported ${j + 1})`;
    titles.forEach((_, j) => { if (head[j] === undefined) head[j] = off(j); });
    if (key) titles.forEach((_, j) => { if (j !== index && mapped.columns.find((c) => c.index === j)?.key === key) head[j] = off(j); });
    head[index] = key ? COLUMNS[kind].find((c) => c.key === key)!.en : off(index);
    const next = { ...file, rows }; setFile(next); await check(rows);
  };
  /** One corrected row: only the cells that changed are written back into the file's own rows, then everything is checked again. */
  const writeCells = (rows: string[][], line: number, values: Record<string, string>) => {
    const head = rows[h]!;
    for (const [key, val] of Object.entries(values)) {
      let idx = mapped!.columns.find((c) => c.key === key)?.index ?? -1;
      if (idx < 0) { idx = head.length; head.push(COLUMNS[kind!].find((c) => c.key === key)!.en); mapped!.columns.push({ index: idx, key, title: COLUMNS[kind!].find((c) => c.key === key)!.en }); }
      const row = rows[line - 1]!;
      while (row.length <= idx) row.push('');
      row[idx] = val;
    }
  };
  const saveRow = async (line: number, values: Record<string, string>) => {
    if (!file || !mapped || !kind) return;
    const rows = file.rows.map((r) => [...r]);
    writeCells(rows, line, values);
    setFile({ ...file, rows });
    const r = await check(rows);
    if (r && r.counts.error === 0) setStep('review');
  };
  /** Every suggested fix at once: the corrected cells are written into the file's rows, then everything is checked again. What is still wrong is left to fix by hand. */
  const applyAll = async () => {
    if (!file || !mapped || !kind || !p) return;
    const rows = file.rows.map((r) => [...r]);
    for (const r of p.rows) if (r.status === 'error' && r.fixes) writeCells(rows, r.line, r.fixes);
    setFile({ ...file, rows });
    const r = await check(rows);
    if (r) { setFixAt(0); setStep(r.counts.error === 0 ? 'review' : 'fix'); }
  };
  const run = async () => {
    if (!file || !kind) return;
    setBusy(true); setErr(undefined); setProgress(undefined);
    let imported = 0, skipped = 0;
    try {
      // Kinds added row by row go to the server in parts of a few hundred rows, each its own short request: one request for a whole big file runs for
      // minutes, and the host's front door answers 502 for that. Only the rows that will be added are sent, so a part is never empty.
      const part = runRowLimit(kind);
      const head = file.rows.slice(0, h + 1);
      const wanted = part === null || !p ? null : p.rows.filter((r) => r.status === 'new').map((r) => file.rows[r.line - 1]!).filter(Boolean);
      if (part === null || !wanted) {
        const r = await api<{ imported: number; skipped: number }>(`/api/companies/${books.company.id}/import/${kind}/run`, { body: body(file.rows) });
        imported += r.imported; skipped += r.skipped;
      } else {
        // A part the server says was too slow (nothing from it was saved) is tried again at half the size, down to 10 rows: the screen finds the size
        // the real database can take by itself.
        let size = part, at = 0, k = 0;
        const manyParts = wanted.length > part;
        while (at < wanted.length) {
          if (manyParts) setProgress({ done: at, total: wanted.length });
          const slice = wanted.slice(at, at + size);
          const o = body([...head, ...slice]);
          if (manyParts && file.name) o.fileName = `${file.name} (part ${k + 1})`;
          try {
            const r = await api<{ imported: number; skipped: number }>(`/api/companies/${books.company.id}/import/${kind}/run`, { body: o });
            imported += r.imported; skipped += r.skipped; at += slice.length; k++;
          } catch (e) {
            if (e instanceof ApiError && e.key === 'err.importTooSlow' && size > 10) { size = Math.max(10, Math.floor(size / 2)); continue; }
            // A part with nothing left to add (another tab or an earlier try already added it) is not a failure.
            if (manyParts && e instanceof ApiError && e.key === 'err.importNothing') { skipped += slice.length; at += slice.length; k++; continue; }
            throw e;
          }
        }
      }
      setDone({ imported, skipped }); setP(undefined); setFile(undefined); setStep('check');
      try { setHealth(await api<Health>(`/api/companies/${books.company.id}/import/${kind}/health`, { body: {} })); } catch { setHealth(undefined); }
    } catch (e) {
      // The server did not answer (a 502 or a dropped connection): the part in flight may or may not have been saved. Say what is certain and how to carry on safely.
      const unanswered = e instanceof ApiError && (e.status === 0 || e.status === 502 || e.status === 503 || e.status === 504);
      const first = unanswered ? t('err.importGateway') : errorText(t, has, e);
      setErr(imported > 0 ? `${first} ${t('imp.partialDone', { n: imported })}` : first);
    } finally { setBusy(false); setProgress(undefined); }
  };
  const reset = (k: ImportKind | null) => { setKind(k); setFile(undefined); setP(undefined); setErr(undefined); setDone(undefined); setHealth(undefined); setStep('pick'); };
  const cols = kind ? COLUMNS[kind] : [];
  const errors = (p?.rows ?? []).filter((r) => r.status === 'error');
  const canImport = p && !p.missing.length && (kind === 'opening' ? !p.counts.error && !p.opening?.problems.length : p.counts.new > 0);
  const label = (key: string) => { const c = cols.find((x) => x.key === key); return c ? (lang === 'ar' ? c.ar : c.en) : key; };
  const downloadSkipped = () => {
    const head = [t('imp.line'), ...cols.map((c) => (lang === 'ar' ? c.ar : c.en)), t('imp.what')];
    const lines = errors.map((r) => [String(r.line), ...cols.map((c) => r.values[c.key] ?? ''), r.problems.map((x) => t(x as Key)).join(' · ')]);
    save(`nusuh-${kind}-skipped-rows.csv`, '﻿' + [head, ...lines].map((r) => r.map(csvSafe).join(',')).join('\r\n'), 'text/csv;charset=utf-8');
  };
  const steps: [Step, string][] = [['pick', t('imp.w.s1')], ['match', t('imp.w.s2')], ['fix', t('imp.w.s3')], ['review', t('imp.w.s4')], ['check', t('imp.w.s5')]];
  return (
    <>
      <div className="mut small" style={{ marginBottom: 10 }}>{t('imp.hint')}</div>
      {!only && <ImportHistory books={books} refresh={done?.imported ?? 0} />}
      {kind && <ol className="imp-steps" id="imp-steps" aria-label={t('imp.w.steps')}>{steps.map(([k, name], i) => <li key={k} className={k === step ? 'on' : steps.findIndex(([x]) => x === step) > i ? 'past' : ''} aria-current={k === step ? 'step' : undefined}><span>{i + 1}</span>{name}</li>)}</ol>}
      {!only && step === 'pick' && <div className="grid imp-kinds">
        {IMPORT_KINDS.map((k) => (
          <button key={k} id={`imp-${k}`} className={`card fig tile ${kind === k ? 'on' : ''}`} aria-pressed={kind === k} onClick={() => reset(k)}>
            <b style={{ fontSize: 16 }}>{t(`imp.k.${k}` as Key)}</b><small>{t(`imp.kHint.${k}` as Key)}</small>
          </button>
        ))}
      </div>}
      {kind && step === 'pick' && <div className="card">
        <h2>{t('imp.step2', { what: t(`imp.k.${kind}` as Key) })}</h2>
        <p className="small">{t('imp.columns')} {cols.map((c, i) => <span key={c.key}>{i ? ', ' : ''}<b>{lang === 'ar' ? c.ar : c.en}</b>{c.required ? ' *' : ''}</span>)}</p>
        <p className="small mut">{t(`imp.notes.${kind}` as Key)}</p>
        <div className="actions" style={{ marginBottom: 10 }}>
          <button className="b" id="imp-template" onClick={() => save(`nusuh-${kind}-template.csv`, template(kind, 'en'), 'text/csv;charset=utf-8')}>{t('imp.templateEn')}</button>
          <button className="b" onClick={() => save(`nusuh-${kind}-template-ar.csv`, template(kind, 'ar'), 'text/csv;charset=utf-8')}>{t('imp.templateAr')}</button>
        </div>
        {kind === 'opening' && <div className="row">
          <label className="f">{t('imp.date')}<input id="imp-date" type="date" value={date} onChange={(e) => { setDate(e.target.value); if (file) void check(file.rows, kind, { date: e.target.value }); }} /></label>
          <label className="check-one" style={{ alignSelf: 'end', marginBottom: 12 }}><input type="checkbox" id="imp-equity" checked={toEquity} onChange={(e) => { setToEquity(e.target.checked); if (file) void check(file.rows, kind, { eq: e.target.checked }); }} />
            <span>{t('imp.toEquity')}</span></label>
        </div>}
        <label className="imp-drop" onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); void pick(e.dataTransfer.files[0]); }}>
          <input id="imp-file" type="file" accept={canRead ? '.csv,.xlsx,.txt,.docx,.pdf,.png,.jpg,.jpeg,.webp' : '.csv,.xlsx,.txt,.docx'} hidden onChange={(e) => { void pick(e.target.files?.[0]); e.target.value = ''; }} />
          <b>{file ? file.name : t('imp.choose')}</b><span className="small mut">{t('imp.chooseHint')}</span>
        </label>
        {canRead && <label className="check-one small" style={{ marginTop: 8 }}><input type="checkbox" id="imp-consent" checked={consent} onChange={(e) => setConsent(e.target.checked)} /><span>{t('imp.consent')}</span></label>}
        {err && <div className="notice bad" role="alert">{err}</div>}
        {busy && <div className="mut small">{t('imp.reading')}</div>}
      </div>}
      {kind && step !== 'pick' && err && <div className="notice bad" role="alert">{err}</div>}
      {kind && step === 'match' && file && mapped && p && <div className="card" id="imp-preview">
        <h2>{t('imp.w.matchTitle')}</h2>
        <p className="small mut">{t('imp.w.matchHint')}</p>
        {p.missing.length > 0 && <div className="notice bad" id="imp-missing">{t('imp.w.missingReq', { cols: p.missing.map(label).join(', ') })}</div>}
        <div className="wrap"><table className="mini imp-table" id="imp-match">
          <thead><tr><th>{t('imp.w.yourCol')}</th><th>{t('imp.w.field')}</th></tr></thead>
          <tbody>{titles.map((title, i) => {
            if (title === '' && !file.rows.slice(h + 1).some((r) => (r[i] ?? '') !== '')) return null;
            const key = mapped.columns.find((c) => c.index === i)?.key ?? '';
            return <tr key={i}><td>{title || t('imp.w.noTitle', { n: i + 1 })}<div className="small mut">{file.rows[h + 1]?.[i] ?? ''}</div></td>
              <td><select data-col-index={i} value={key} aria-label={title} disabled={busy} onChange={(e) => void setColumn(i, e.target.value)}>
                <option value="">{t('imp.w.skipCol')}</option>
                {cols.map((c) => <option key={c.key} value={c.key}>{lang === 'ar' ? c.ar : c.en}{c.required ? ' *' : ''}</option>)}
              </select></td></tr>;
          })}</tbody>
        </table></div>
        <div className="actions" style={{ marginTop: 10 }}>
          <button className="b" onClick={() => setStep('pick')}>{t('imp.w.back')}</button>
          <button className="b p" id="imp-match-next" disabled={busy || p.missing.length > 0} onClick={() => { if (p.counts.error > 0) { setFixAt(0); setStep('fix'); } else setStep('review'); }}>{t('imp.w.next')}</button>
        </div>
      </div>}
      {kind && step === 'fix' && p && <div className="card" id="imp-preview">
        <h2>{t('imp.w.fixTitle')}</h2>
        {errors[fixAt] ? <>
          <div className="actions" style={{ marginBottom: 8 }}>
            <b id="imp-fix-count">{t('imp.w.fixOf', { n: fixAt + 1, total: errors.length })}</b>
            <progress value={fixAt} max={errors.length} aria-hidden="true" />
            <span className="spacer" />
            <button className="link" id="imp-fix-skipall" onClick={() => setStep('review')}>{t('imp.w.skipRest')}</button>
          </div>
          {errors.filter((r) => r.fixes).length > 1 && <div className="notice" id="imp-fix-all-box"><button className="b p" id="imp-fix-all" disabled={busy} onClick={() => void applyAll()}>{t('imp.fx.all', { n: errors.filter((r) => r.fixes).length })}</button><div className="small mut" style={{ marginTop: 6 }}>{t('imp.fx.allHint')}</div></div>}
          <p className="small mut">{t('imp.w.fixHint')}</p>
          <FixRow key={`${errors[fixAt]!.line}-${errors.length}`} row={errors[fixAt]!} kind={kind} busy={busy} onSave={(v) => void saveRow(errors[fixAt]!.line, v)} onSkip={() => (fixAt + 1 < errors.length ? setFixAt(fixAt + 1) : setStep('review'))} />
        </> : <div className="notice good">{t('imp.w.noProblems')} <button className="b p" onClick={() => setStep('review')}>{t('imp.w.next')}</button></div>}
        <div className="actions" style={{ marginTop: 10 }}><button className="b" onClick={() => setStep('match')}>{t('imp.w.changeCols')}</button></div>
      </div>}
      {kind && step === 'review' && p && <div className="card" id="imp-preview">
        <h2>{t('imp.w.reviewTitle')}</h2>
        {p.missing.length > 0 ? <div className="notice bad">{t('imp.missing', { cols: p.missing.map(label).join(', ') })}</div> : <>
          <div className="actions" style={{ marginBottom: 8 }}>
            <span className="badge good">{t('imp.c.new', { n: p.counts.new })}</span>
            {kind !== 'opening' && <span className="badge">{t('imp.c.exists', { n: p.counts.exists })}</span>}
            <span className={`badge ${p.counts.error ? 'bad' : ''}`}>{t('imp.c.error', { n: p.counts.error })}</span>
          </div>
          {askCc && <div className="notice" id="imp-cc">
            <label>{t('imp.costCentre')} <select id="imp-cc-select" value={ccId} disabled={busy} onChange={(e) => setCcChoice(e.target.value)}>
              {ccActive.map((c) => <option key={c.id} value={c.id}>{lang === 'ar' && c.nameAr ? c.nameAr : c.name}</option>)}
            </select></label>
            <div className="small mut">{t('imp.costCentreHint')}</div>
          </div>}
          {p.dates && <div className="notice" id="imp-dates">{t('imp.w.datesRead', { order: t(p.dates.order === 'dmy' ? 'imp.w.dayFirst' : 'imp.w.monthFirst') })}
            {p.dates.ambiguous && <> <label className="small">{t('imp.w.dateSwitch')} <select id="imp-date-order" value={dateOrder} disabled={busy} onChange={(e) => { const o = e.target.value as DateOrder; setDateOrder(o); if (file) void check(file.rows, kind, { order: o }); }}>
              <option value="dmy">{t('imp.w.dayFirst')}</option><option value="mdy">{t('imp.w.monthFirst')}</option></select></label></>}
          </div>}
          {p.opening && <div className={`notice ${p.opening.problems.length ? 'warn' : ''}`}>
            {t('imp.totals', { debit: fmt(p.opening.debit), credit: fmt(p.opening.credit), diff: fmt(p.opening.difference) })}
            {[...p.opening.problems, ...p.opening.warnings].map((x) => <div key={x} className="small">• {t(x as Key)}</div>)}
            {p.opening.problems.includes('imp.p.unbalanced') && <div className="actions" style={{ marginTop: 6 }}><button className="b" id="imp-fix-equity" disabled={busy} onClick={() => { setToEquity(true); if (file) void check(file.rows, kind, { eq: true }); }}>{t('imp.fx.equity', { diff: fmt(p.opening.difference) })}</button><span className="small mut">{t('imp.fx.equityHint')}</span></div>}
          </div>}
          {p.counts.error > 0 && <div className="notice warn">{t('imp.w.stillErrors', { n: p.counts.error })}
            <div className="actions" style={{ marginTop: 6 }}>
              <button className="b" id="imp-back-fix" onClick={() => { setFixAt(0); setStep('fix'); }}>{t('imp.w.fixThem')}</button>
              <button className="b" id="imp-download-skipped" onClick={downloadSkipped}>{t('imp.w.dlSkipped')}</button>
            </div></div>}
          <div className="actions" style={{ marginTop: 10 }}>
            <button className="b" onClick={() => setStep('match')}>{t('imp.w.changeCols')}</button>
            <button className="b p" id="imp-run" disabled={busy || !canImport} onClick={() => void run()}>
              {kind === 'opening' ? t('imp.postOpening') : t('imp.run', { n: p.counts.new })}</button>
            <span className="small mut">{kind === 'opening' ? t('imp.runHintOpening') : t('imp.runHint')}</span>
            {progress && <span className="small" id="imp-progress" role="status" aria-live="polite">{t('imp.progress', { done: progress.done, total: progress.total })}</span>}
          </div>
        </>}
      </div>}
      {kind && step === 'check' && done && <div className="card" id="imp-done">
        <div className="notice good">{t('imp.done', { n: done.imported, skipped: done.skipped })}</div>
        <h2 style={{ marginTop: 12 }}>{t('imp.w.healthTitle')}</h2>
        {!health ? <p className="small mut">{t('imp.w.healthNone')}</p> : <>
          <p className="small mut">{health.checks.every((c) => c.ok) ? t('imp.w.allGood') : t('imp.w.healthHint')}</p>
          <ul className="imp-health" id="imp-health">{health.checks.map((c) => <li key={c.key} data-ok={c.ok ? '1' : '0'} className={c.ok ? 'ok' : 'warn'}>
            <span className="dot" aria-hidden="true">{c.ok ? '✓' : '!'}</span>
            <span><b>{t(c.key as Key)}</b>{!c.ok && <span className="small"> · {t('imp.w.look', { n: c.count })}: {c.examples.join(', ')}{c.count > c.examples.length ? '…' : ''}</span>}</span>
            {!c.ok && c.where && <button className="link" onClick={() => go(c.where![0], c.where![1])}>{t('imp.w.open')}</button>}
          </li>)}</ul></>}
        <div className="actions" style={{ marginTop: 10 }}>
          <button className="b p" onClick={() => go(WHERE[kind][0], WHERE[kind][1])}>{t(`imp.open.${kind}` as Key)}</button>
          <button className="b" id="imp-again" onClick={() => reset(kind)}>{t('imp.w.another')}</button>
        </div>
      </div>}
    </>
  );
}

interface Run { id: string; kind: string; fileName: string | null; imported: number; skipped: number; by: string | null; at: string; undone: boolean; undoReason: string | null; undoable: boolean }

/** The imports so far, and taking one back where that can be done cleanly (the server decides and says why when it cannot). */
function ImportHistory({ books, refresh }: { books: CompanyBooks; refresh: number }) {
  const { t, has, lang } = useI18n();
  const h = useApi<Run[]>(`/api/companies/${books.company.id}/import-history`);
  const [open, setOpen] = useState<string>();
  const [why, setWhy] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  useEffect(() => { if (refresh) h.reload(); }, [refresh]);   // eslint-disable-line react-hooks/exhaustive-deps
  const runs = h.data ?? [];
  if (!runs.length) return null;
  const undo = async (id: string) => {
    setBusy(true); setErr(undefined);
    try { await api(`/api/import-runs/${id}/undo`, { body: { reason: why } }); setOpen(undefined); setWhy(''); h.reload(); }
    catch (e) { setErr(errorText(t, has, e)); } finally { setBusy(false); }
  };
  return (
    <details className="card" id="imp-history" style={{ marginBottom: 12 }}>
      <summary><b>{t('imp.h.title')}</b> <span className="small mut">({runs.length})</span></summary>
      <p className="small mut">{t('imp.h.hint')}</p>
      {err && <div className="notice bad" role="alert">{err}</div>}
      <ul className="imp-hist" style={{ listStyle: 'none', padding: 0, margin: 0, display: 'grid', gap: 8 }}>
        {runs.map((r) => <li key={r.id} data-undone={r.undone ? '1' : '0'} style={{ borderTop: '1px solid var(--line, #dde6e4)', paddingTop: 8 }}>
          <div className="actions" style={{ flexWrap: 'wrap', gap: 8 }}>
            <b>{t(`imp.k.${r.kind}` as Key)}</b>
            {r.fileName && <span className="small" dir="ltr">{r.fileName}</span>}
            <span className="small mut">{t('imp.h.counts', { n: r.imported, skipped: r.skipped })}</span>
            <span className="small mut">{new Date(r.at).toLocaleDateString(lang === 'ar' ? 'ar-SA' : 'en-GB')}{r.by ? ' · ' + t('imp.h.by', { name: r.by }) : ''}</span>
            {r.undone && <span className="badge">{t('imp.h.undone')}{r.undoReason ? ` · ${r.undoReason}` : ''}</span>}
            {r.undoable && open !== r.id && <button className="b" id={`imp-undo-${r.id}`} onClick={() => { setOpen(r.id); setWhy(''); setErr(undefined); }}>{t('imp.h.undo')}</button>}
            {!r.undone && !r.undoable && <span className="small mut">{t('imp.h.posted')}</span>}
          </div>
          {open === r.id && <div style={{ marginTop: 8, display: 'grid', gap: 8 }}>
            <label className="small">{t('imp.h.reason')}<input id="imp-undo-reason" value={why} maxLength={300} onChange={(e) => setWhy(e.target.value)} /></label>
            {why.trim() && <ConfirmBar message={t('imp.h.confirm')} busy={busy} onYes={() => void undo(r.id)} onNo={() => setOpen(undefined)} />}
          </div>}
        </li>)}
      </ul>
    </details>
  );
}
