// Restaurant > Import from POS: a till export (CSV or Excel) turned into food sales. The file is read here in the browser; only the rows are sent.
// 1 choose the file, 2 say which column is which, 3 see every receipt and what is wrong with it, 4 import. Receipts already imported are skipped.
import { useEffect, useMemo, useState } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { fmt } from '../money.ts';
import { ConfirmBar, ErrorNote, errorText } from '../ui.tsx';
import { useGo } from '../sales/common.tsx';
import type { BankAccount } from '../bank/Bank.tsx';
import { decodeText, parseCsv } from '../../../src/bank/statement.ts';
import { readXlsx } from '../../../src/bank/xlsx.ts';

type Method = 'cash' | 'card' | 'bank_transfer';
interface Receipt { receipt: string; date: string | null; method: Method | null; status: 'new' | 'exists' | 'error'; lines: { item: string; quantity: number }[]; problems: { key: string; value?: string }[]; gross: string | null }
interface Preview { receipts: Receipt[]; counts: { new: number; exists: number; error: number } }
interface Result { imported: number; skipped: number; failed: { receipt: string; message: string; key?: string }[] }
const FIELDS = ['receipt', 'date', 'item', 'quantity', 'method'] as const;
type Field = (typeof FIELDS)[number];
const GUESS: Record<Field, RegExp> = {
  receipt: /receipt|invoice|bill|order|check|ticket|ref|إيصال|فاتورة|رقم|طلب/i,
  date: /date|time|day|تاريخ|وقت/i,
  item: /item|product|menu|dish|meal|name|description|صنف|منتج|وجبة|اسم|وصف/i,
  quantity: /qty|quantity|count|units|portions|كمية|عدد/i,
  method: /pay|method|tender|mode|طريقة|دفع/i,
};
const TONE = { new: 'good', exists: '', error: 'bad' } as const;

export function PosImport({ books }: { books: CompanyBooks }) {
  const { t, has } = useI18n();
  const go = useGo(books.company.id);
  const banks = useApi<BankAccount[]>(`/api/companies/${books.company.id}/bank-accounts`);
  const [file, setFile] = useState<{ name: string; rows: string[][] }>();
  const [map, setMap] = useState<Record<Field, string>>({ receipt: '', date: '', item: '', quantity: '', method: '' });
  const [order, setOrder] = useState<'dmy' | 'mdy' | 'ymd'>('dmy');
  const [defaultMethod, setDefaultMethod] = useState<Method>('cash');
  const [cash, setCash] = useState('');
  const [card, setCard] = useState('');
  const [p, setP] = useState<Preview>();
  const [done, setDone] = useState<Result>();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [onlyProblems, setOnlyProblems] = useState(false);

  const active = (banks.data ?? []).filter((b) => b.status === 'active');
  const cashAccounts = active.filter((b) => b.kind === 'cash'), cardAccounts = active.filter((b) => b.kind !== 'cash');
  const cashId = cash || cashAccounts[0]?.accountId || '', cardId = card || cardAccounts[0]?.accountId || '';
  const headers = file?.rows[0] ?? [];
  const ready = FIELDS.filter((f) => f !== 'method').every((f) => map[f] !== '');
  const body = useMemo(() => file && ready ? ({
    rows: file.rows, hasHeader: true, dateOrder: order, defaultMethod,
    mapping: { receipt: +map.receipt, date: +map.date, item: +map.item, quantity: +map.quantity, method: map.method === '' ? null : +map.method },
    cashAccountId: cashId || null, cardAccountId: cardId || null,
  }) : null, [file, ready, map, order, defaultMethod, cashId, cardId]);

  // Check the file again whenever the mapping or the accounts change; nothing is posted by checking.
  useEffect(() => {
    if (!body) { setP(undefined); return; }
    let live = true;
    setBusy(true); setErr(undefined);
    api<Preview>(`/api/companies/${books.company.id}/restaurant/pos-import/preview`, { body })
      .then((r) => { if (live) setP(r); }).catch((e) => { if (live) { setP(undefined); setErr(errorText(t, has, e)); } }).finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, [body, books.company.id]);   // eslint-disable-line react-hooks/exhaustive-deps

  const pick = async (f: File | undefined) => {
    if (!f) return;
    setErr(undefined); setP(undefined); setDone(undefined);
    try {
      const name = f.name.toLowerCase();
      let rows: string[][];
      if (name.endsWith('.xlsx')) rows = await readXlsx(new Uint8Array(await f.arrayBuffer()));
      else if (name.endsWith('.csv') || name.endsWith('.txt')) rows = parseCsv(decodeText(new Uint8Array(await f.arrayBuffer())));
      else { setErr(t('pos.fileType')); return; }
      if (rows.length < 2) { setErr(t('pos.empty')); return; }
      if (rows.length > 5001) { setErr(t('pos.tooMany')); return; }
      const next = { receipt: '', date: '', item: '', quantity: '', method: '' } as Record<Field, string>;
      const used = new Set<number>();
      for (const k of FIELDS) { const i = rows[0]!.findIndex((h, n) => !used.has(n) && GUESS[k].test(h)); if (i >= 0) { next[k] = String(i); used.add(i); } }
      setMap(next); setFile({ name: f.name, rows });
    } catch { setErr(t('imp.unreadable')); }
  };
  const zatca = useApi<{ mode: 'off' | 'test' | 'live'; environment: string | null }>(`/api/companies/${books.company.id}/einvoicing/mode`);
  const zatcaMode = zatca.data?.mode ?? 'off';
  const [confirmRun, setConfirmRun] = useState(false);
  const run = async () => {
    if (!body) return;
    setBusy(true); setErr(undefined);
    try { setDone(await api<Result>(`/api/companies/${books.company.id}/restaurant/pos-import/run`, { body })); setFile(undefined); setP(undefined); }
    catch (e) { setErr(errorText(t, has, e)); } finally { setBusy(false); }
  };
  const shown = (p?.receipts ?? []).filter((r) => !onlyProblems || r.status === 'error');
  const problem = (x: { key: string; value?: string }) => `${t(x.key as Key)}${x.value ? `: ${x.value}` : ''}`;
  const colSelect = (f: Field, required: boolean) => (
    <label className="f" key={f}>{t(`pos.col.${f}` as Key)}{required ? ' *' : ''}
      <select id={`pos-col-${f}`} value={map[f]} onChange={(e) => setMap({ ...map, [f]: e.target.value })}>
        <option value="">{required ? t('pos.pickColumn') : t('pos.noColumn')}</option>
        {headers.map((h, i) => <option key={i} value={String(i)}>{h || `#${i + 1}`}</option>)}
      </select></label>
  );
  return (
    <>
      <div className="mut small" style={{ marginBottom: 10 }}>{t('pos.hint')}</div>
      {done && (
        <div className="notice" id="pos-done">{t('pos.done', { n: done.imported, skipped: done.skipped })}{' '}
          <button className="link" onClick={() => go('Restaurant', 'food-sales')}>{t('pos.openSales')}</button>
          {done.failed.length > 0 && <div className="bad small" style={{ marginTop: 6 }}>{t('pos.failed', { n: done.failed.length })}
            {done.failed.map((x) => <div key={x.receipt}>• {x.receipt}: {x.key && has(x.key) ? t(x.key as Key) : x.message}</div>)}</div>}
        </div>
      )}
      <div className="card">
        <h2>{t('pos.step1')}</h2>
        <label className="imp-drop" onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); void pick(e.dataTransfer.files[0]); }}>
          <input id="pos-file" type="file" accept=".csv,.xlsx,.txt" hidden onChange={(e) => { void pick(e.target.files?.[0]); e.target.value = ''; }} />
          <b>{file ? file.name : t('imp.choose')}</b><span className="small mut">{t('pos.chooseHint')}</span>
        </label>
        {err && <div className="notice bad" role="alert">{err}</div>}
        {banks.error && <ErrorNote error={banks.error} onRetry={banks.reload} />}
      </div>
      {file && (
        <div className="card" id="pos-mapping">
          <h2>{t('pos.step2')}</h2>
          <div className="row">{FIELDS.map((f) => colSelect(f, f !== 'method'))}</div>
          <div className="row">
            <label className="f">{t('pos.dateOrder')}
              <select id="pos-order" value={order} onChange={(e) => setOrder(e.target.value as typeof order)}>
                <option value="dmy">{t('pos.order.dmy')}</option><option value="mdy">{t('pos.order.mdy')}</option><option value="ymd">{t('pos.order.ymd')}</option></select></label>
            <label className="f">{t('pos.defaultMethod')}
              <select id="pos-default" value={defaultMethod} onChange={(e) => setDefaultMethod(e.target.value as Method)}>
                <option value="cash">{t('rest.method.cash')}</option><option value="card">{t('rest.method.card')}</option><option value="bank_transfer">{t('rest.method.bank_transfer')}</option></select></label>
            <label className="f">{t('pos.cashAccount')}
              <select id="pos-cash" value={cashId} onChange={(e) => setCash(e.target.value)}>
                {cashAccounts.length === 0 && <option value="">—</option>}{cashAccounts.map((b) => <option key={b.id} value={b.accountId}>{b.code} {b.name}</option>)}</select></label>
            <label className="f">{t('pos.cardAccount')}
              <select id="pos-card" value={cardId} onChange={(e) => setCard(e.target.value)}>
                {cardAccounts.length === 0 && <option value="">—</option>}{cardAccounts.map((b) => <option key={b.id} value={b.accountId}>{b.code} {b.name}</option>)}</select></label>
          </div>
          <p className="small mut">{t('pos.pricesNote')}</p>
        </div>
      )}
      {p && (
        <div className="card" id="pos-preview">
          <h2>{t('pos.step3')}</h2>
          <div className="actions" style={{ marginBottom: 8 }}>
            <span className="badge good">{t('imp.c.new', { n: p.counts.new })}</span>
            <span className="badge">{t('imp.c.exists', { n: p.counts.exists })}</span>
            <span className={`badge ${p.counts.error ? 'bad' : ''}`}>{t('imp.c.error', { n: p.counts.error })}</span>
            <span className="spacer" />
            {p.counts.error > 0 && <label className="check-one small"><input type="checkbox" checked={onlyProblems} onChange={(e) => setOnlyProblems(e.target.checked)} />{t('imp.onlyProblems')}</label>}
          </div>
          <div className="wrap"><table className="mini imp-table">
            <thead><tr><th>{t('pos.col.receipt')}</th><th>{t('pos.col.date')}</th><th>{t('pos.col.method')}</th><th>{t('pos.items')}</th><th className="num">{t('doc.total')}</th><th>{t('imp.what')}</th></tr></thead>
            <tbody>{shown.slice(0, 300).map((r) => (
              <tr key={r.receipt} className={r.status === 'error' ? 'imp-bad' : ''}>
                <td>{r.receipt}</td><td className="ltr">{r.date ?? ''}</td><td>{r.method ? t(`rest.method.${r.method}` as Key) : ''}</td>
                <td>{r.lines.map((l) => `${l.quantity} × ${l.item}`).join(', ')}</td><td className="num ltr">{r.gross ? fmt(r.gross) : ''}</td>
                <td><span className={`badge ${TONE[r.status]}`}>{t(`imp.s.${r.status}` as Key)}</span>{r.problems.length > 0 && <div className="small bad">{r.problems.map(problem).join(' · ')}</div>}</td>
              </tr>))}</tbody>
          </table></div>
          {shown.length > 300 && <p className="small mut">{t('imp.more', { n: shown.length - 300 })}</p>}
          <div className="actions" style={{ marginTop: 10 }}>
            {zatcaMode === 'live' && <div className="notice warn" id="zatca-live" role="note">{t('zatca.liveBanner')}</div>}
            {zatcaMode === 'test' && <div className="notice" id="zatca-test" role="note">{zatca.data!.environment === 'simulation' ? t('zatca.simBanner') : t('zatca.testBanner', { env: t(`zatca.env.${zatca.data!.environment}` as Key) })}</div>}
            {confirmRun && <div id="zatca-confirm"><ConfirmBar message={t('zatca.confirmImport', { n: p.counts.new })} busy={busy} onYes={() => { setConfirmRun(false); void run(); }} onNo={() => setConfirmRun(false)} /></div>}
            <button className="b p" id="pos-run" disabled={busy || !books.canPost || p.counts.new === 0} onClick={() => (zatcaMode === 'live' ? setConfirmRun(true) : void run())}>{t('imp.run', { n: p.counts.new })}</button>
            <span className="small mut">{p.counts.error > 0 ? t('pos.runHintErrors') : t('pos.runHint')}</span>
          </div>
        </div>
      )}
    </>
  );
}
