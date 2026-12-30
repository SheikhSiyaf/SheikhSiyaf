// Petty cash (imprest funds): the funds of the company, and one fund with its book, top-up, replenishment and cash count.
// A voucher is the ordinary expense form paid from the fund's cash account. The server enforces every rule (who, the limit, the receipt, the balance).
import { useState, type FormEvent } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, useLocalName } from '../i18n.tsx';
import { fmt } from '../money.ts';
import { ErrorNote, Loading, errorText } from '../ui.tsx';
import { useGo } from '../sales/common.tsx';
import { todayIn } from '../router.ts';
import { ArabicHint, followArabic } from '../arabic.tsx';

interface Fund {
  id: string; name: string; nameAr: string | null; accountId: string; accountCode: string; custodianId: string; custodianName: string | null;
  floatAmount: string; voucherLimit: string; receiptAbove: string | null; status: 'active' | 'closed';
  balance: string; spent: string; toReplenish: string; lastCount: { date: string; difference: string } | null; lastTopUp: string | null;
}
interface Source { id: string; accountId: string; name: string; nameAr: string | null; kind: string }
interface ListRes { funds: Fund[]; people: { userId: string; name: string }[]; sources: Source[]; canManage: boolean; canTopUp: boolean }
interface Entry { id: string; kind: 'fund' | 'replenish' | 'count'; date: string; amount: string; counted: string | null; bookBalance: string | null; note: string | null; by: string | null; fromName: string | null }
interface FundRes { fund: Fund; entries: Entry[]; canManage: boolean; canTopUp: boolean; isCustodian: boolean }
interface BookLine { entryId: string; date: string; memo: string; number: string | null; payee: string | null; debit: string; credit: string; balance: string }
interface BookRes { opening: string; receipts: string; payments: string; closing: string; lines: BookLine[] }

const NOTES: Record<string, string[]> = {
  SAR: ['500', '200', '100', '50', '10', '5', '2', '1', '0.5', '0.25', '0.1', '0.05'],
  OMR: ['50', '20', '10', '5', '1', '0.5', '0.2', '0.1', '0.05', '0.025', '0.01', '0.005'],
  AED: ['1000', '500', '200', '100', '50', '20', '10', '5', '1', '0.5', '0.25'],
};
const sign = (v: string) => (v.startsWith('-') ? 'bad' : Number(v) > 0 ? 'good' : '');

function Pct({ balance, float }: { balance: string; float: string }) {
  const p = Math.max(0, Math.min(100, Math.round((Number(balance) / Math.max(Number(float), 0.01)) * 100)));
  return <div className="mut" style={{ height: 6, borderRadius: 3, background: 'var(--line, #e6e9ee)', overflow: 'hidden' }} aria-hidden="true"><div style={{ width: `${p}%`, height: '100%', background: p < 25 ? '#c0392b' : 'var(--accent, #1a7f5a)' }} /></div>;
}

// ------------------------------------------------------------------ the list of funds
export function PettyCashList({ books, onChanged }: { books: CompanyBooks; onChanged: () => void }) {
  const { t, has } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const d = useApi<ListRes>(`/api/companies/${books.company.id}/petty-cash`);
  const cur = books.company.currency;
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ name: '', nameAr: '', custodianId: '', floatAmount: '', voucherLimit: '', receiptAbove: '', fundFromAccountId: '', date: todayIn(books.company.timezone) });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  if (d.error) return <ErrorNote error={d.error} onRetry={d.reload} />;
  if (!d.data) return <Loading />;
  const x = d.data;
  const create = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setMsg({});
    try {
      const r = await api<{ id: string }>(`/api/companies/${books.company.id}/petty-cash`, { body: { ...f, receiptAbove: f.receiptAbove.trim() === '' ? null : f.receiptAbove, fundFromAccountId: f.fundFromAccountId || undefined } });
      onChanged();   // the company's list of accounts has a new cash account in it
      go('Expenses', 'petty-cash', r.id);
    } catch (err) { setMsg({ bad: errorText(t, has, err) }); } finally { setBusy(false); }
  };
  return (
    <>
      <div className="card">
        <p className="mut small" style={{ marginTop: 0 }}>{t('pc.hint')}</p>
        {x.canManage && <div className="actions"><button className="b p" id="pc-new" onClick={() => setOpen(!open)}>{t('pc.newFund')}</button></div>}
      </div>
      {open && x.canManage && (
        <form className="card" onSubmit={create} noValidate id="pc-form">
          <h2>{t('pc.newFund')}</h2>
          {msg.bad && <div className="notice bad">{msg.bad}</div>}
          <div className="row">
            <label className="f">{t('pc.name')}<input id="pc-name" value={f.name} placeholder={t('bank.cashExample')} onChange={(e) => setF({ ...f, name: e.target.value, nameAr: followArabic(f.name, e.target.value, f.nameAr) })} /></label>
            <label className="f">{t('ar.nameAr')}<input id="pc-name-ar" dir="rtl" value={f.nameAr} onChange={(e) => setF({ ...f, nameAr: e.target.value })} /><ArabicHint english={f.name} arabic={f.nameAr} /></label>
          </div>
          <div className="row">
            <label className="f">{t('pc.custodian')}
              <select id="pc-custodian" value={f.custodianId} onChange={(e) => setF({ ...f, custodianId: e.target.value })}>
                <option value="">{t('pc.choose')}</option>
                {x.people.map((p) => <option key={p.userId} value={p.userId}>{p.name}</option>)}
              </select>
            </label>
            <label className="f">{t('pc.float')} ({cur})<input id="pc-float" className="ltr" inputMode="decimal" value={f.floatAmount} onChange={(e) => setF({ ...f, floatAmount: e.target.value })} /></label>
          </div>
          <div className="row">
            <label className="f">{t('pc.limit')} ({cur})<input id="pc-limit" className="ltr" inputMode="decimal" value={f.voucherLimit} onChange={(e) => setF({ ...f, voucherLimit: e.target.value })} /></label>
            <label className="f">{t('pc.receiptAbove')} ({cur})<input id="pc-receipt" className="ltr" inputMode="decimal" value={f.receiptAbove} onChange={(e) => setF({ ...f, receiptAbove: e.target.value })} /><small className="mut">{t('pc.receiptHint')}</small></label>
          </div>
          <div className="row">
            <label className="f">{t('pc.fundFrom')}
              <select id="pc-from" value={f.fundFromAccountId} onChange={(e) => setF({ ...f, fundFromAccountId: e.target.value })}>
                <option value="">{t('pc.fundLater')}</option>
                {x.sources.map((s) => <option key={s.id} value={s.accountId}>{local(s.name, s.nameAr)}</option>)}
              </select>
            </label>
            <label className="f">{t('pc.date')}<input id="pc-date" type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></label>
          </div>
          <button className="b p" type="submit" disabled={busy}>{t('pc.create')}</button>
        </form>
      )}
      {x.funds.length === 0 ? (
        <div className="card mut">{x.canManage ? t('pc.none') : t('pc.noneYours')}</div>
      ) : (
        <div className="grid">
          {x.funds.map((fd) => (
            <button key={fd.id} className="card fig tile" id={`pc-fund-${fd.id}`} onClick={() => go('Expenses', 'petty-cash', fd.id)} style={{ textAlign: 'start' }}>
              <small>{local(fd.name, fd.nameAr)}{fd.status === 'closed' && <> · <span className="badge">{t('pc.closed')}</span></>}</small>
              <b className="ltr">{fmt(fd.balance)}</b>
              <Pct balance={fd.balance} float={fd.floatAmount} />
              <small>{cur} · {t('pc.ofFloat', { n: fmt(fd.floatAmount) })}</small>
              <small>{fd.custodianName ?? ''}</small>
              {Number(fd.toReplenish) > 0 && fd.status === 'active' && <small className="badge warn">{t('pc.toReplenishN', { n: fmt(fd.toReplenish) })}</small>}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

// ------------------------------------------------------------------ one fund
type PanelKind = 'replenish' | 'topup' | 'count' | 'edit' | null;

export function PettyCashFund({ books, id }: { books: CompanyBooks; id: string }) {
  const { t, has } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const cur = books.company.currency;
  const today = todayIn(books.company.timezone);
  const list = useApi<ListRes>(`/api/companies/${books.company.id}/petty-cash`);
  const d = useApi<FundRes>(`/api/petty-cash/${id}`);
  const [from, setFrom] = useState(`${today.slice(0, 8)}01`);
  const [to, setTo] = useState(today);
  const book = useApi<BookRes>(`/api/petty-cash/${id}/book?from=${from}&to=${to}`);
  const [panel, setPanel] = useState<PanelKind>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  const [mv, setMv] = useState({ fromAccountId: '', date: today, amount: '', note: '' });
  const [cnt, setCnt] = useState({ date: today, counted: '', note: '', byNote: false, pieces: {} as Record<string, string> });
  const [ed, setEd] = useState<{ name: string; nameAr: string; custodianId: string; floatAmount: string; voucherLimit: string; receiptAbove: string } | null>(null);
  if (d.error) return <ErrorNote error={d.error} onRetry={d.reload} />;
  if (!d.data || !list.data) return <Loading />;
  const { fund, entries, canManage, canTopUp } = d.data;
  const sources = list.data.sources;
  const active = fund.status === 'active';
  const done = (ok: string) => { setMsg({ ok }); setPanel(null); d.reload(); list.reload(); book.reload(); };
  const run = async (fn: () => Promise<string>) => {
    setBusy(true); setMsg({});
    try { done(await fn()); } catch (e) { setMsg({ bad: errorText(t, has, e) }); } finally { setBusy(false); }
  };
  const replenish = (e: FormEvent) => { e.preventDefault(); void run(async () => {
    await api(`/api/petty-cash/${id}/top-up`, { body: { kind: panel === 'replenish' ? 'replenish' : 'fund', fromAccountId: mv.fromAccountId, date: mv.date, amount: panel === 'replenish' && !mv.amount ? undefined : mv.amount, note: mv.note } });
    return panel === 'replenish' ? t('pc.replenished') : t('pc.toppedUp');
  }); };
  const notes = NOTES[cur] ?? NOTES.SAR!;
  const piecesPayload = () => notes.filter((v) => Number(cnt.pieces[v] ?? 0) > 0).map((v) => ({ value: v, count: Number(cnt.pieces[v]) }));
  const piecesTotal = notes.reduce((s, v) => s + Number(v) * Number(cnt.pieces[v] || 0), 0);
  const count = (e: FormEvent) => { e.preventDefault(); void run(async () => {
    const r = await api<{ difference: string }>(`/api/petty-cash/${id}/count`, { body: { date: cnt.date, note: cnt.note, ...(cnt.byNote ? { denominations: piecesPayload() } : { counted: cnt.counted }) } });
    return Number(r.difference) === 0 ? t('pc.countAgrees') : Number(r.difference) < 0 ? t('pc.countShort', { n: fmt(r.difference.replace('-', '')) }) : t('pc.countOver', { n: fmt(r.difference) });
  }); };
  const openEdit = () => { setEd({ name: fund.name, nameAr: fund.nameAr ?? '', custodianId: fund.custodianId, floatAmount: fund.floatAmount, voucherLimit: fund.voucherLimit, receiptAbove: fund.receiptAbove ?? '' }); setPanel('edit'); };
  const save = (e: FormEvent) => { e.preventDefault(); void run(async () => { await api(`/api/petty-cash/${id}`, { body: { ...ed, receiptAbove: ed!.receiptAbove.trim() === '' ? null : ed!.receiptAbove } }); return t('pc.saved'); }); };
  const closeFund = () => void run(async () => { await api(`/api/petty-cash/${id}`, { body: { status: 'closed' } }); return t('pc.closedNow'); });
  const counts = entries.filter((x) => x.kind === 'count').slice(0, 8);
  return (
    <>
      <div className="card">
        <div className="actions" style={{ justifyContent: 'space-between' }}>
          <div>
            <h2 style={{ margin: 0 }}>{local(fund.name, fund.nameAr)} {!active && <span className="badge">{t('pc.closed')}</span>}</h2>
            <small className="mut">{t('pc.custodian')}: {fund.custodianName ?? '—'} · {fund.accountCode}</small>
          </div>
          <button className="b small" onClick={() => go('Expenses', 'petty-cash')}>{t('pc.back')}</button>
        </div>
      </div>
      {msg.ok && <div className="notice">{msg.ok}</div>}
      {msg.bad && <div className="notice bad">{msg.bad}</div>}
      <div className="grid">
        <div className="card fig tile"><small>{t('pc.balance')}</small><b className="ltr" id="pc-balance">{fmt(fund.balance)}</b><Pct balance={fund.balance} float={fund.floatAmount} /><small>{cur}</small></div>
        <div className="card fig tile"><small>{t('pc.floatLabel')}</small><b className="ltr">{fmt(fund.floatAmount)}</b><small>{t('pc.limitN', { n: fmt(fund.voucherLimit) })}</small></div>
        <div className="card fig tile"><small>{t('pc.spent')}</small><b className="ltr">{fmt(fund.spent)}</b><small>{fund.lastTopUp ? t('pc.sinceTopUp', { d: fund.lastTopUp }) : t('pc.noTopUp')}</small></div>
        <div className="card fig tile"><small>{t('pc.toReplenish')}</small><b className="ltr" id="pc-due">{fmt(fund.toReplenish)}</b><small>{fund.lastCount ? t('pc.lastCount', { d: fund.lastCount.date }) : t('pc.neverCounted')}</small></div>
      </div>
      {active && (
        <div className="card">
          <div className="actions">
            {books.canPost && <button className="b p" id="pc-voucher" onClick={() => go('Expenses', 'expenses', 'new', `acct:${fund.accountId}`)}>{t('pc.newVoucher')}</button>}
            {canTopUp && Number(fund.toReplenish) > 0 && <button className="b" id="pc-replenish" onClick={() => { setMv({ ...mv, amount: '' }); setPanel(panel === 'replenish' ? null : 'replenish'); }}>{t('pc.replenish')}</button>}
            {canTopUp && <button className="b" id="pc-topup" onClick={() => { setMv({ ...mv, amount: '' }); setPanel(panel === 'topup' ? null : 'topup'); }}>{t('pc.topUp')}</button>}
            <button className="b" id="pc-count" onClick={() => setPanel(panel === 'count' ? null : 'count')}>{t('pc.countCash')}</button>
            {canManage && <button className="b" id="pc-edit" onClick={() => (panel === 'edit' ? setPanel(null) : openEdit())}>{t('pc.edit')}</button>}
          </div>
        </div>
      )}
      {(panel === 'replenish' || panel === 'topup') && (
        <form className="card" onSubmit={replenish} noValidate id="pc-move">
          <h2>{panel === 'replenish' ? t('pc.replenish') : t('pc.topUp')}</h2>
          <p className="mut small" style={{ marginTop: 0 }}>{panel === 'replenish' ? t('pc.replenishHint', { n: fmt(fund.toReplenish) }) : t('pc.topUpHint')}</p>
          <div className="row">
            <label className="f">{t('pc.bankAccount')}
              <select id="pc-mv-from" value={mv.fromAccountId} onChange={(e) => setMv({ ...mv, fromAccountId: e.target.value })}>
                <option value="">{t('pc.choose')}</option>
                {sources.map((s) => <option key={s.id} value={s.accountId}>{local(s.name, s.nameAr)}</option>)}
              </select>
            </label>
            <label className="f">{t('pc.date')}<input id="pc-mv-date" type="date" value={mv.date} onChange={(e) => setMv({ ...mv, date: e.target.value })} /></label>
            <label className="f">{t('pc.amount')} ({cur})<input id="pc-mv-amount" className="ltr" inputMode="decimal" value={mv.amount} placeholder={panel === 'replenish' ? fmt(fund.toReplenish) : ''} onChange={(e) => setMv({ ...mv, amount: e.target.value })} /></label>
          </div>
          <label className="f">{t('pc.note')}<input id="pc-mv-note" value={mv.note} onChange={(e) => setMv({ ...mv, note: e.target.value })} /></label>
          <button className="b p" type="submit" disabled={busy}>{panel === 'replenish' ? t('pc.replenish') : t('pc.topUp')}</button>
        </form>
      )}
      {panel === 'count' && (
        <form className="card" onSubmit={count} noValidate id="pc-count-form">
          <h2>{t('pc.countCash')}</h2>
          <p className="mut small" style={{ marginTop: 0 }}>{t('pc.countHint', { n: fmt(fund.balance) })}</p>
          <div className="row">
            <label className="f">{t('pc.date')}<input id="pc-c-date" type="date" value={cnt.date} onChange={(e) => setCnt({ ...cnt, date: e.target.value })} /></label>
            {!cnt.byNote && <label className="f">{t('pc.counted')} ({cur})<input id="pc-c-total" className="ltr" inputMode="decimal" value={cnt.counted} onChange={(e) => setCnt({ ...cnt, counted: e.target.value })} /></label>}
          </div>
          <label className="actions" style={{ marginBottom: 10 }}>
            <input type="checkbox" id="pc-c-bynote" checked={cnt.byNote} onChange={(e) => setCnt({ ...cnt, byNote: e.target.checked })} />
            <span>{t('pc.countByNote')}</span>
          </label>
          {cnt.byNote && (
            <div className="wrap">
              <table className="stack">
                <thead><tr><th>{t('pc.faceValue')}</th><th className="num">{t('pc.pieces')}</th><th className="num">{t('pc.amount')}</th></tr></thead>
                <tbody>
                  {notes.map((v) => (
                    <tr key={v}>
                      <td className="ltr" data-label={t('pc.faceValue')}>{fmt(v)}</td>
                      <td className="num" data-label={t('pc.pieces')}><input className="ltr" inputMode="numeric" style={{ width: 90 }} value={cnt.pieces[v] ?? ''} onChange={(e) => setCnt({ ...cnt, pieces: { ...cnt.pieces, [v]: e.target.value.replace(/[^0-9]/g, '') } })} /></td>
                      <td className="num ltr" data-label={t('pc.amount')}>{Number(cnt.pieces[v] || 0) ? fmt((Number(v) * Number(cnt.pieces[v])).toFixed(3).replace(/0$/, '')) : ''}</td>
                    </tr>
                  ))}
                  <tr><td colSpan={2}><b>{t('pc.counted')}</b></td><td className="num ltr"><b id="pc-c-sum">{fmt(piecesTotal.toFixed(2))}</b></td></tr>
                </tbody>
              </table>
            </div>
          )}
          <label className="f">{t('pc.note')}<input id="pc-c-note" value={cnt.note} onChange={(e) => setCnt({ ...cnt, note: e.target.value })} /></label>
          <button className="b p" type="submit" disabled={busy}>{t('pc.saveCount')}</button>
        </form>
      )}
      {panel === 'edit' && ed && canManage && (
        <form className="card" onSubmit={save} noValidate id="pc-edit-form">
          <h2>{t('pc.edit')}</h2>
          <div className="row">
            <label className="f">{t('pc.name')}<input value={ed.name} onChange={(e) => setEd({ ...ed, name: e.target.value })} /></label>
            <label className="f">{t('ar.nameAr')}<input dir="rtl" value={ed.nameAr} onChange={(e) => setEd({ ...ed, nameAr: e.target.value })} /></label>
          </div>
          <div className="row">
            <label className="f">{t('pc.custodian')}
              <select value={ed.custodianId} onChange={(e) => setEd({ ...ed, custodianId: e.target.value })}>
                {list.data.people.map((p) => <option key={p.userId} value={p.userId}>{p.name}</option>)}
              </select>
            </label>
            <label className="f">{t('pc.float')} ({cur})<input className="ltr" inputMode="decimal" value={ed.floatAmount} onChange={(e) => setEd({ ...ed, floatAmount: e.target.value })} /></label>
          </div>
          <div className="row">
            <label className="f">{t('pc.limit')} ({cur})<input className="ltr" inputMode="decimal" value={ed.voucherLimit} onChange={(e) => setEd({ ...ed, voucherLimit: e.target.value })} /></label>
            <label className="f">{t('pc.receiptAbove')} ({cur})<input className="ltr" inputMode="decimal" value={ed.receiptAbove} onChange={(e) => setEd({ ...ed, receiptAbove: e.target.value })} /><small className="mut">{t('pc.receiptHint')}</small></label>
          </div>
          <div className="actions">
            <button className="b p" type="submit" disabled={busy}>{t('pc.save')}</button>
            <button className="b" type="button" disabled={busy || Number(fund.balance) !== 0} onClick={closeFund} title={Number(fund.balance) !== 0 ? t('pc.closeHint') : undefined}>{t('pc.closeFund')}</button>
          </div>
        </form>
      )}
      <div className="card">
        <div className="actions" style={{ justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0 }}>{t('pc.book')}</h2>
          <a className="b small" id="pc-pdf" href={`/api/petty-cash/${id}/book.pdf?from=${from}&to=${to}`} target="_blank" rel="noopener">{t('pc.bookPdf')}</a>
        </div>
        <div className="row" style={{ marginTop: 8 }}>
          <label className="f">{t('pc.from')}<input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
          <label className="f">{t('pc.to')}<input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
        </div>
        {book.error && <ErrorNote error={book.error} onRetry={book.reload} />}
        {!book.data ? <Loading /> : (
          <div className="wrap">
            <table className="stack" id="pc-book">
              <thead><tr><th>{t('pc.date')}</th><th>{t('pc.voucher')}</th><th>{t('pc.details')}</th><th className="num">{t('pc.received')}</th><th className="num">{t('pc.paidOut')}</th><th className="num">{t('pc.runBalance')}</th></tr></thead>
              <tbody>
                <tr><td colSpan={5}><b>{t('pc.opening')}</b></td><td className="num ltr"><b>{fmt(book.data.opening)}</b></td></tr>
                {book.data.lines.length === 0 && <tr><td colSpan={6} className="mut">{t('pc.noMovements')}</td></tr>}
                {book.data.lines.map((l, i) => (
                  <tr key={`${l.entryId}-${i}`}>
                    <td className="ltr" data-label={t('pc.date')}>{l.date}</td>
                    <td data-label={t('pc.voucher')}>{l.number ?? ''}</td>
                    <td data-label={t('pc.details')}>{l.memo || l.payee || ''}</td>
                    <td className="num ltr" data-label={t('pc.received')}>{Number(l.debit) ? fmt(l.debit) : ''}</td>
                    <td className="num ltr" data-label={t('pc.paidOut')}>{Number(l.credit) ? fmt(l.credit) : ''}</td>
                    <td className="num ltr" data-label={t('pc.runBalance')}>{fmt(l.balance)}</td>
                  </tr>
                ))}
                <tr><td colSpan={5}><b>{t('pc.closing')}</b></td><td className="num ltr"><b>{fmt(book.data.closing)}</b></td></tr>
              </tbody>
            </table>
            <p className="mut small" id="pc-totals">{t('pc.received')}: <span className="ltr">{fmt(book.data.receipts)}</span> · {t('pc.paidOut')}: <span className="ltr">{fmt(book.data.payments)}</span></p>
          </div>
        )}
      </div>
      {counts.length > 0 && (
        <div className="card">
          <h2>{t('pc.counts')}</h2>
          <div className="wrap">
            <table className="stack">
              <thead><tr><th>{t('pc.date')}</th><th className="num">{t('pc.bookBalance')}</th><th className="num">{t('pc.counted')}</th><th className="num">{t('pc.difference')}</th><th>{t('pc.countedBy')}</th></tr></thead>
              <tbody>
                {counts.map((c) => (
                  <tr key={c.id}>
                    <td className="ltr" data-label={t('pc.date')}>{c.date}</td>
                    <td className="num ltr" data-label={t('pc.bookBalance')}>{fmt(c.bookBalance ?? '0')}</td>
                    <td className="num ltr" data-label={t('pc.counted')}>{fmt(c.counted ?? '0')}</td>
                    <td className="num ltr" data-label={t('pc.difference')}><span className={`badge ${sign(c.amount) === 'bad' ? 'bad' : sign(c.amount) === 'good' ? 'warn' : 'good'}`}>{Number(c.amount) === 0 ? t('pc.agrees') : fmt(c.amount)}</span></td>
                    <td data-label={t('pc.countedBy')}>{c.by ?? ''}{c.note ? ` · ${c.note}` : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </>
  );
}
