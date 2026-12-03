// Ownership: who owns the company and how much, capital put in, drawings and dividends taken out, the partners' profit
// split, and the statement of changes in equity. What is shown follows the company's legal form: a sole establishment
// has one owner and drawings, a partnership has partners with percentages, drawings and a profit split, and a company
// with shares has shareholders, shares and dividends. Percentages and shares are text, never numbers with decimals.
import { useEffect, useState } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, useLocalName, type Key } from '../i18n.tsx';
import { fmt, isAmount } from '../money.ts';
import { ErrorNote, Loading, errorText } from '../ui.tsx';
import { bankAccounts } from '../sales/common.tsx';
import { accessTo } from '../../../src/books/modules.ts';

type Kind = 'sole' | 'partnership' | 'shares';
interface OwnerRow { id: string; name: string; nameAr: string | null; idNumber: string | null; isActive: boolean; shares: string | null; percent: string; since: string | null;
  capital: string; current: string; dividendsPayable: string }
interface CcRow { id: string; name: string; nameAr: string | null; own: boolean; since: string | null; holdings: { ownerId: string; percent: string }[] }
interface Overview { kind: Kind; legalForm: string; asOf: string; owners: OwnerRow[]; totalPercent: string; totalShares: string; costCentres: CcRow[] }
interface Movement { id: string; ownerId: string; ownerName: string; ownerNameAr: string | null; kind: string; date: string; amount: string; memo: string | null; reversesId: string | null; reversed: boolean; costCentreName: string | null; costCentreNameAr: string | null }
interface Statement { from: string; to: string; byCostCentre: { ownerId: string; costCentreId: string | null; costCentreName: string | null; costCentreNameAr: string | null; profit: string; dividends: string }[]; owners: { ownerId: string; name: string; nameAr: string | null; opening: string; contributions: string; profit: string; drawings: string; dividends: string; closing: string }[];
  totals: { opening: string; contributions: string; profit: string; drawings: string; dividends: string; closing: string } }

/** 60.0000 shows as 60 and 33.3333 stays 33.3333: trailing zeros are noise on screen (the stored value is exact). */
const trim = (v: string | null) => (v === null ? '' : v.includes('.') ? v.replace(/0+$/, '').replace(/\.$/, '') : v);
const isoToday = () => new Date().toISOString().slice(0, 10);
const isPercentText = (s: string) => /^\d{1,3}(\.\d{1,4})?$/.test(s.trim()) && Number(s) <= 100;
const isSharesText = (s: string) => /^\d+(\.\d{1,4})?$/.test(s.replace(/,/g, '').trim());

function useRun() {
  const { t, has } = useI18n();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  const run = async (fn: () => Promise<unknown>, ok: string, after?: () => void) => {
    setBusy(true); setMsg({});
    try { await fn(); setMsg({ ok }); after?.(); } catch (e) { setMsg({ bad: errorText(t, has, e) }); } finally { setBusy(false); }
  };
  const note = (<>{msg.ok && <div className="notice" role="status" id="own-msg">{msg.ok}</div>}{msg.bad && <div className="notice bad" role="alert">{msg.bad}</div>}</>);
  return { busy, run, note };
}

const centsOf = (v: string) => Math.round(Number(v || '0') * 100);
/** Who shares a cost centre's profit and by how much: its own percentages, else the company-wide ones. */
function usedShares(d: Overview, c: CcRow | null): { ownerId: string; percent: string }[] {
  return (c?.own ? c.holdings : d.owners.map((o) => ({ ownerId: o.id, percent: o.percent }))).filter((h) => centsOf(h.percent) > 0);
}

/** One row per cost centre (and one for what is in none): the amount to share and who gets what share of it. */
function CcRows({ d, amt, setAmt, profit }: { d: Overview; amt: Record<string, string>; setAmt: (v: Record<string, string>) => void; profit?: Record<string, string> }) {
  const { t } = useI18n();
  const local = useLocalName();
  const who = (c: CcRow | null) => usedShares(d, c).map((h) => { const o = d.owners.find((x) => x.id === h.ownerId); return `${o ? local(o.name, o.nameAr) : ''} ${trim(h.percent)}%`; }).join(' · ');
  const rows = [...d.costCentres.map((c) => ({ key: c.id, label: local(c.name, c.nameAr), c })), { key: 'none', label: t('ownr.cc.none'), c: null as CcRow | null }];
  const total = rows.reduce((a, r) => a + (isAmount(amt[r.key] ?? '') ? centsOf(amt[r.key]!) : 0), 0);
  return (
    <div className="wrap"><p className="small mut">{t('ownr.cc.byCcHint')}</p>
      <table className="stack" id="own-cc-share">
        <thead><tr><th>{t('ownr.cc.name')}</th>{profit && <th className="num">{t('ownr.cc.profit')}</th>}<th>{t('ownr.cc.holds')}</th><th className="num">{t('ownr.cc.amount')}</th></tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={r.key}>
            <td data-label={t('ownr.cc.name')}>{r.label}</td>
            {profit && <td className="num ltr" data-label={t('ownr.cc.profit')}>{profit[r.key] === undefined ? '—' : fmt(profit[r.key]!)}</td>}
            <td className="small" data-label={t('ownr.cc.holds')}>{r.c?.own ? who(r.c) : <>{who(null)} <span className="mut">({t('ownr.cc.companyWide')})</span></>}</td>
            <td className="num" data-label={t('ownr.cc.amount')}><input className="num" inputMode="decimal" id={`cc-amt-${r.key}`} aria-label={r.label} value={amt[r.key] ?? ''} onChange={(e) => setAmt({ ...amt, [r.key]: e.target.value })} /></td>
          </tr>))}</tbody>
        <tfoot><tr><th colSpan={profit ? 3 : 2}>{t('ownr.cc.total')}</th><th className="num ltr" id="cc-total">{fmt((total / 100).toFixed(2))}</th></tr></tfoot>
      </table></div>
  );
}

export function Ownership({ books, sub }: { books: CompanyBooks; sub?: string }) {
  const canEdit = books.canPost && accessTo(books.access?.permissions, 'Ownership') === 'edit';
  if (sub === 'owner-movements') return <Movements books={books} canEdit={canEdit} />;
  if (sub === 'equity-statement') return <EquityStatement books={books} />;
  return <Owners books={books} canEdit={canEdit} />;
}

function Owners({ books, canEdit }: { books: CompanyBooks; canEdit: boolean }) {
  const { t } = useI18n();
  const local = useLocalName();
  const ov = useApi<Overview>(`/api/companies/${books.company.id}/ownership`);
  const { busy, run, note } = useRun();
  const [add, setAdd] = useState({ name: '', nameAr: '', idNumber: '' });
  const [from, setFrom] = useState(isoToday());
  const [edit, setEdit] = useState<Record<string, string>>({});
  const [adding, setAdding] = useState(false);
  const [changing, setChanging] = useState(false);
  const [ccEdit, setCcEdit] = useState<{ cc: CcRow; from: string; vals: Record<string, string> } | null>(null);
  if (ov.error) return <ErrorNote error={ov.error} onRetry={ov.reload} />;
  if (!ov.data) return <Loading />;
  const d = ov.data;
  const useShares = d.kind === 'shares';
  const startChange = () => { setEdit(Object.fromEntries(d.owners.map((o) => [o.id, useShares ? trim(o.shares) : trim(o.percent)]))); setFrom(isoToday()); setChanging(true); };
  const editOk = d.owners.length > 0 && d.owners.every((o) => (useShares ? isSharesText(edit[o.id] ?? '') : isPercentText(edit[o.id] ?? '')));
  return (
    <>
      <p className="mut small">{t(`ownr.hint.${d.kind}` as Key)}</p>
      {note}
      <div className="card">
        <div className="actions"><h2 style={{ margin: 0 }}>{t('ownr.owners')}</h2><span className="spacer" />
          {canEdit && !changing && d.owners.length > 0 && <button className="b small" id="own-change" onClick={startChange}>{t('ownr.changeHoldings')}</button>}
          {canEdit && !adding && <button className="b small p" id="own-add" onClick={() => setAdding(true)}>{t('ownr.addOwner')}</button>}</div>
        {d.owners.length === 0 ? <p className="mut">{t('ownr.none')}</p> : (
          <div className="wrap"><table className="stack" id="own-table">
            <thead><tr><th>{t('ownr.name')}</th>{d.kind !== 'sole' && useShares && <th className="num">{t('ownr.shares')}</th>}<th className="num">{t('ownr.percent')}</th>
              <th className="num">{t('ownr.capital')}</th>{!useShares && <th className="num">{t('ownr.current')}</th>}{useShares && <th className="num">{t('ownr.payable')}</th>}<th /></tr></thead>
            <tbody>{d.owners.map((o) => (
              <tr key={o.id}>
                <td data-label={t('ownr.name')}>{local(o.name, o.nameAr)}{!o.isActive && <span className="badge"> {t('ownr.inactive')}</span>}{o.idNumber && <div className="small mut ltr">{o.idNumber}</div>}</td>
                {d.kind !== 'sole' && useShares && <td className="num ltr" data-label={t('ownr.shares')}>{o.shares === null ? '—' : trim(o.shares)}</td>}
                <td className="num ltr" data-label={t('ownr.percent')}>{trim(o.percent)}%</td>
                <td className="num ltr" data-label={t('ownr.capital')}>{fmt(o.capital)}</td>
                {!useShares && <td className="num ltr" data-label={t('ownr.current')}>{fmt(o.current)}</td>}
                {useShares && <td className="num ltr" data-label={t('ownr.payable')}>{fmt(o.dividendsPayable)}</td>}
                <td className="num">{canEdit && o.isActive && <button className="b small" disabled={busy} onClick={() => void run(() => api(`/api/owners/${o.id}`, { body: { name: o.name, nameAr: o.nameAr, idNumber: o.idNumber, isActive: false } }), t('ownr.deactivated'), ov.reload)}>{t('ownr.deactivate')}</button>}
                  {canEdit && !o.isActive && <button className="b small" disabled={busy} onClick={() => void run(() => api(`/api/owners/${o.id}`, { body: { name: o.name, nameAr: o.nameAr, idNumber: o.idNumber, isActive: true } }), t('ownr.activated'), ov.reload)}>{t('ownr.activate')}</button>}</td>
              </tr>))}</tbody>
            <tfoot><tr><th>{t('ownr.total')}</th>{d.kind !== 'sole' && useShares && <th className="num ltr">{trim(d.totalShares)}</th>}<th className={`num ltr ${d.totalPercent === '100.0000' ? '' : 'bad'}`}>{trim(d.totalPercent)}%</th><th colSpan={3} /></tr></tfoot>
          </table></div>)}
        <div className="small mut">{t('ownr.asOf', { date: d.asOf })}</div>
      </div>

      {d.kind !== 'sole' && d.owners.length > 0 && d.costCentres.length > 0 && (
        <div className="card" id="own-cc-card">
          <h2 style={{ margin: 0 }}>{t('ownr.cc.title')}</h2>
          <p className="small mut">{t('ownr.cc.hint')}</p>
          <div className="wrap"><table className="stack" id="own-cc-table">
            <thead><tr><th>{t('ownr.cc.name')}</th><th>{t('ownr.cc.holds')}</th><th /></tr></thead>
            <tbody>{d.costCentres.map((c) => (
              <tr key={c.id}>
                <td data-label={t('ownr.cc.name')}>{local(c.name, c.nameAr)}</td>
                <td className="small" data-label={t('ownr.cc.holds')}>{c.own ? usedShares(d, c).map((h) => { const o = d.owners.find((x) => x.id === h.ownerId); return `${o ? local(o.name, o.nameAr) : ''} ${trim(h.percent)}%`; }).join(' · ') : <span className="mut">{t('ownr.cc.companyWide')}</span>}</td>
                <td className="num">{canEdit && <button className="b small" id={`own-cc-set-${c.id}`} onClick={() => setCcEdit({ cc: c, from: isoToday(), vals: Object.fromEntries(d.owners.map((o) => [o.id, trim(c.own ? (c.holdings.find((h) => h.ownerId === o.id)?.percent ?? '0') : o.percent)])) })}>{t('ownr.cc.set')}</button>}</td>
              </tr>))}</tbody>
          </table></div>
        </div>)}

      {ccEdit && canEdit && (
        <form className="card" id="own-cc-form" onSubmit={(e) => { e.preventDefault(); void run(() => api(`/api/companies/${books.company.id}/ownership/cost-centre-holdings`, { body: { costCentreId: ccEdit.cc.id, effectiveFrom: ccEdit.from,
            holdings: d.owners.map((o) => ({ ownerId: o.id, percent: ccEdit.vals[o.id] })) } }), t('ownr.cc.saved'), () => { setCcEdit(null); ov.reload(); }); }}>
          <h3>{t('ownr.cc.set')} · {local(ccEdit.cc.name, ccEdit.cc.nameAr)}</h3>
          <p className="small mut">{t('ownr.cc.setHint')}</p>
          <label className="f">{t('ownr.effectiveFrom')}<input id="own-cc-from" type="date" className="ltr" value={ccEdit.from} onChange={(e) => setCcEdit({ ...ccEdit, from: e.target.value })} /></label>
          <div className="wrap"><table className="stack"><thead><tr><th>{t('ownr.name')}</th><th className="num">{t('ownr.percent')}</th></tr></thead>
            <tbody>{d.owners.map((o) => (
              <tr key={o.id}><td data-label={t('ownr.name')}>{local(o.name, o.nameAr)}</td>
                <td className="num" data-label={t('ownr.percent')}><input className="num" inputMode="decimal" id={`own-cc-pct-${o.id}`} aria-label={local(o.name, o.nameAr)} value={ccEdit.vals[o.id] ?? ''} onChange={(e) => setCcEdit({ ...ccEdit, vals: { ...ccEdit.vals, [o.id]: e.target.value } })} /></td></tr>))}</tbody>
            <tfoot><tr><th>{t('ownr.total')}</th><th className={`num ltr ${d.owners.reduce((a, o) => a + Math.round(Number(ccEdit.vals[o.id] || '0') * 10000), 0) === 1_000_000 ? '' : 'bad'}`}>{trim((d.owners.reduce((a, o) => a + Math.round(Number(ccEdit.vals[o.id] || '0') * 10000), 0) / 10000).toFixed(4))}%</th></tr></tfoot></table></div>
          <div className="actions">
            <button className="b p" id="own-cc-save" disabled={busy || !ccEdit.from || !d.owners.every((o) => isPercentText(ccEdit.vals[o.id] ?? '')) || d.owners.reduce((a, o) => a + Math.round(Number(ccEdit.vals[o.id] || '0') * 10000), 0) !== 1_000_000}>{t('save')}</button>
            {ccEdit.cc.own && <button type="button" className="b" id="own-cc-company" disabled={busy || !ccEdit.from} onClick={() => void run(() => api(`/api/companies/${books.company.id}/ownership/cost-centre-holdings`, { body: { costCentreId: ccEdit.cc.id, effectiveFrom: ccEdit.from, useCompanyWide: true } }), t('ownr.cc.saved'), () => { setCcEdit(null); ov.reload(); })}>{t('ownr.cc.useCompany')}</button>}
            <button type="button" className="b" onClick={() => setCcEdit(null)}>{t('cancel')}</button>
          </div>
        </form>)}

      {adding && canEdit && (
        <form className="card" id="own-add-form" onSubmit={(e) => { e.preventDefault(); void run(() => api(`/api/companies/${books.company.id}/owners`, { body: add }), t('ownr.added'), () => { setAdd({ name: '', nameAr: '', idNumber: '' }); setAdding(false); ov.reload(); }); }}>
          <h3>{t('ownr.addOwner')}</h3>
          <div className="row">
            <label className="f">{t('ownr.name')}<input id="own-name" value={add.name} onChange={(e) => setAdd({ ...add, name: e.target.value })} /></label>
            <label className="f">{t('ownr.nameAr')}<input id="own-name-ar" dir="rtl" value={add.nameAr} onChange={(e) => setAdd({ ...add, nameAr: e.target.value })} /></label>
            <label className="f">{t('ownr.idNumber')}<input id="own-id" className="ltr" value={add.idNumber} onChange={(e) => setAdd({ ...add, idNumber: e.target.value })} /></label>
          </div>
          <div className="actions"><button className="b p" id="own-add-save" disabled={busy || !add.name.trim()}>{t('save')}</button><button type="button" className="b" onClick={() => setAdding(false)}>{t('cancel')}</button></div>
        </form>)}

      {changing && canEdit && (
        <form className="card" id="own-change-form" onSubmit={(e) => { e.preventDefault(); void run(() => api(`/api/companies/${books.company.id}/ownership/holdings`, { body: { effectiveFrom: from,
            holdings: d.owners.map((o) => (useShares ? { ownerId: o.id, shares: edit[o.id] } : { ownerId: o.id, percent: edit[o.id] })) } }), t('ownr.holdingsSaved'), () => { setChanging(false); ov.reload(); }); }}>
          <h3>{t('ownr.changeHoldings')}</h3>
          <p className="small mut">{t(useShares ? 'ownr.changeHintShares' : 'ownr.changeHintPercent')}</p>
          <label className="f">{t('ownr.effectiveFrom')}<input id="own-from" type="date" className="ltr" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
          <div className="wrap"><table className="stack"><thead><tr><th>{t('ownr.name')}</th><th className="num">{t(useShares ? 'ownr.shares' : 'ownr.percent')}</th></tr></thead>
            <tbody>{d.owners.map((o) => (
              <tr key={o.id}><td data-label={t('ownr.name')}>{local(o.name, o.nameAr)}</td>
                <td className="num" data-label={t(useShares ? 'ownr.shares' : 'ownr.percent')}><input className="num" inputMode="decimal" aria-label={local(o.name, o.nameAr)} value={edit[o.id] ?? ''} onChange={(e) => setEdit({ ...edit, [o.id]: e.target.value })} /></td></tr>))}</tbody></table></div>
          <div className="actions"><button className="b p" id="own-change-save" disabled={busy || !editOk || !from}>{t('save')}</button><button type="button" className="b" onClick={() => setChanging(false)}>{t('cancel')}</button></div>
        </form>)}
    </>
  );
}

function Movements({ books, canEdit }: { books: CompanyBooks; canEdit: boolean }) {
  const { t } = useI18n();
  const local = useLocalName();
  const ov = useApi<Overview>(`/api/companies/${books.company.id}/ownership`);
  const mv = useApi<Movement[]>(`/api/companies/${books.company.id}/ownership/movements`);
  const { busy, run, note } = useRun();
  const banks = bankAccounts(books);
  const [f, setF] = useState({ kind: 'contribution', ownerId: '', date: isoToday(), amount: '', accountId: banks[0]?.id ?? '', memo: '' });
  const [sp, setSp] = useState({ date: isoToday(), amount: '', memo: '', from: `${isoToday().slice(0, 4)}-01-01`, to: isoToday() });
  const [why, setWhy] = useState<{ id: string; memo: string }>();
  const [byCc, setByCc] = useState(false);
  const [ccAmt, setCcAmt] = useState<Record<string, string>>({});
  const [ccProfit, setCcProfit] = useState<Record<string, string>>({});
  useEffect(() => { if (!f.ownerId && ov.data?.owners[0]) setF((x) => ({ ...x, ownerId: ov.data!.owners.find((o) => o.isActive)?.id ?? '' })); }, [ov.data, f.ownerId]);
  if (ov.error) return <ErrorNote error={ov.error} onRetry={ov.reload} />;
  if (!ov.data || !mv.data) return <Loading />;
  const d = ov.data;
  const kinds = d.kind === 'shares' ? ['contribution', 'dividend_paid'] : ['contribution', 'drawing'];
  const after = () => { ov.reload(); mv.reload(); };
  const suggest = async (forCc = byCc) => { try {
    const r = await api<{ netProfit: string; byCostCentre: { costCentreId: string | null; profit: string }[] }>(`/api/companies/${books.company.id}/ownership/profit-suggestion?from=${sp.from}&to=${sp.to}`);
    if (forCc) {
      const prof: Record<string, string> = {}, amt: Record<string, string> = {};
      for (const x of r.byCostCentre) { const k = x.costCentreId ?? 'none'; prof[k] = x.profit; if (!x.profit.startsWith('-') && x.profit !== '0.00') amt[k] = x.profit; }
      setCcProfit(prof); setCcAmt(amt);
    } else setSp((x) => ({ ...x, amount: r.netProfit.startsWith('-') ? '' : r.netProfit }));
  } catch { /* the amount can be typed */ } };
  const ccRows = Object.entries(ccAmt).filter(([, v]) => v.trim() !== '');
  const ccOk = ccRows.length > 0 && ccRows.every(([, v]) => isAmount(v) && Number(v) > 0);
  const amountOk = byCc ? ccOk : isAmount(sp.amount) && Number(sp.amount) > 0;
  const splitBody = byCc ? { date: sp.date, memo: sp.memo, costCentres: ccRows.map(([k, v]) => ({ costCentreId: k === 'none' ? null : k, amount: v })) } : { date: sp.date, amount: sp.amount, memo: sp.memo };
  const ccToggle = (profitForm: boolean) => (d.kind !== 'sole' && d.costCentres.length > 0 ? (
    <label className="f"><span><input id={profitForm ? 'split-bycc' : 'div-bycc'} type="checkbox" checked={byCc} onChange={(e) => { setByCc(e.target.checked); setCcAmt({}); setCcProfit({}); if (e.target.checked && profitForm) void suggest(true); }} /> {t('ownr.cc.byCc')}</span></label>) : null);
  return (
    <>
      {note}
      {d.owners.length === 0 && <div className="notice">{t('ownr.needOwners')}</div>}
      {canEdit && d.owners.length > 0 && (
        <form className="card" id="own-move-form" onSubmit={(e) => { e.preventDefault(); void run(() => api(`/api/companies/${books.company.id}/ownership/movements`, { body: { ...f, amount: f.amount } }), t('ownr.moveSaved'), () => { setF({ ...f, amount: '', memo: '' }); after(); }); }}>
          <h3>{t('ownr.newMovement')}</h3>
          <div className="row">
            <label className="f">{t('ownr.type')}<select id="own-kind" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>{kinds.map((k) => <option key={k} value={k}>{t(`ownr.k.${k}` as Key)}</option>)}</select></label>
            <label className="f">{t('ownr.owner')}<select id="own-owner" value={f.ownerId} onChange={(e) => setF({ ...f, ownerId: e.target.value })}>{d.owners.filter((o) => o.isActive || f.kind === 'dividend_paid').map((o) => <option key={o.id} value={o.id}>{local(o.name, o.nameAr)}</option>)}</select></label>
            <label className="f">{t('ownr.date')}<input id="own-date" type="date" className="ltr" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></label>
            <label className="f">{t('ownr.amount')}<input id="own-amount" inputMode="decimal" className="num" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></label>
            <label className="f">{t('ownr.bank')}<select id="own-bank" value={f.accountId} onChange={(e) => setF({ ...f, accountId: e.target.value })}>{banks.map((a) => <option key={a.id} value={a.id}>{a.code} · {local(a.name, a.nameAr)}</option>)}</select></label>
          </div>
          <label className="f">{t('ownr.memo')}<input id="own-memo" value={f.memo} onChange={(e) => setF({ ...f, memo: e.target.value })} /></label>
          <div className="actions"><button className="b p" id="own-move-save" disabled={busy || !f.ownerId || !f.accountId || !isAmount(f.amount) || Number(f.amount) <= 0}>{t('ownr.record')}</button></div>
        </form>)}

      {canEdit && d.owners.length > 0 && d.kind !== 'shares' && (
        <form className="card" id="own-split-form" onSubmit={(e) => { e.preventDefault(); void run(() => api(`/api/companies/${books.company.id}/ownership/profit-split`, { body: splitBody }), t('ownr.splitSaved'), () => { setSp({ ...sp, amount: '', memo: '' }); setCcAmt({}); after(); }); }}>
          <h3>{t('ownr.splitTitle')}</h3><p className="small mut">{t('ownr.splitHint')}</p>{ccToggle(true)}
          <div className="row">
            <label className="f">{t('ownr.periodFrom')}<input type="date" className="ltr" value={sp.from} onChange={(e) => setSp({ ...sp, from: e.target.value })} /></label>
            <label className="f">{t('ownr.periodTo')}<input type="date" className="ltr" value={sp.to} onChange={(e) => setSp({ ...sp, to: e.target.value })} /></label>
            <button type="button" className="b small" onClick={() => void suggest()}>{t('ownr.suggest')}</button>
          </div>
          <div className="row">
            <label className="f">{t('ownr.date')}<input id="split-date" type="date" className="ltr" value={sp.date} onChange={(e) => setSp({ ...sp, date: e.target.value })} /></label>
            {!byCc && <label className="f">{t('ownr.profitToShare')}<input id="split-amount" inputMode="decimal" className="num" value={sp.amount} onChange={(e) => setSp({ ...sp, amount: e.target.value })} /></label>}
            <label className="f">{t('ownr.memo')}<input value={sp.memo} onChange={(e) => setSp({ ...sp, memo: e.target.value })} /></label>
          </div>
          {byCc && <CcRows d={d} amt={ccAmt} setAmt={setCcAmt} profit={Object.keys(ccProfit).length ? ccProfit : undefined} />}
          <div className="actions"><button className="b p" id="split-save" disabled={busy || !amountOk || d.totalPercent !== '100.0000'}>{t('ownr.shareProfit')}</button></div>
        </form>)}

      {canEdit && d.owners.length > 0 && d.kind === 'shares' && (
        <form className="card" id="own-div-form" onSubmit={(e) => { e.preventDefault(); void run(() => api(`/api/companies/${books.company.id}/ownership/dividends`, { body: splitBody }), t('ownr.divSaved'), () => { setSp({ ...sp, amount: '', memo: '' }); setCcAmt({}); after(); }); }}>
          <h3>{t('ownr.divTitle')}</h3><p className="small mut">{t('ownr.divHint')}</p>{ccToggle(false)}
          <div className="row">
            <label className="f">{t('ownr.date')}<input id="div-date" type="date" className="ltr" value={sp.date} onChange={(e) => setSp({ ...sp, date: e.target.value })} /></label>
            {!byCc && <label className="f">{t('ownr.divAmount')}<input id="div-amount" inputMode="decimal" className="num" value={sp.amount} onChange={(e) => setSp({ ...sp, amount: e.target.value })} /></label>}
            <label className="f">{t('ownr.memo')}<input value={sp.memo} onChange={(e) => setSp({ ...sp, memo: e.target.value })} /></label>
          </div>
          {byCc && <CcRows d={d} amt={ccAmt} setAmt={setCcAmt} />}
          <div className="actions"><button className="b p" id="div-save" disabled={busy || !amountOk || d.totalPercent !== '100.0000'}>{t('ownr.declare')}</button></div>
        </form>)}

      <div className="card">
        <h3>{t('ownr.history')}</h3>
        {mv.data.length === 0 ? <p className="mut">{t('ownr.noMovements')}</p> : (
          <div className="wrap"><table className="stack" id="own-history"><thead><tr><th>{t('ownr.date')}</th><th>{t('ownr.owner')}</th><th>{t('ownr.type')}</th><th className="num">{t('ownr.amount')}</th><th>{t('ownr.memo')}</th><th /></tr></thead>
            <tbody>{mv.data.map((m) => (
              <tr key={m.id} className={m.reversesId || m.reversed ? 'mut' : ''}>
                <td className="ltr" data-label={t('ownr.date')}>{m.date}</td><td data-label={t('ownr.owner')}>{local(m.ownerName, m.ownerNameAr)}</td>
                <td data-label={t('ownr.type')}>{t(`ownr.k.${m.kind}` as Key)}{m.reversesId && <span className="badge"> {t('ownr.reversal')}</span>}{m.reversed && <span className="badge"> {t('ownr.reversed')}</span>}{m.costCentreName && <div className="small mut">{local(m.costCentreName, m.costCentreNameAr)}</div>}</td>
                <td className="num ltr" data-label={t('ownr.amount')}>{m.reversesId ? '−' : ''}{fmt(m.amount)}</td><td className="small" data-label={t('ownr.memo')}>{m.memo ?? ''}</td>
                <td className="num">{canEdit && !m.reversesId && !m.reversed && (why?.id === m.id ? <span className="actions" style={{ justifyContent: 'flex-end' }}>
                  <input aria-label={t('ownr.reverseWhy')} placeholder={t('ownr.reverseWhy')} value={why.memo} onChange={(e) => setWhy({ id: m.id, memo: e.target.value })} />
                  <button className="b small" disabled={busy || !why.memo.trim()} onClick={() => void run(() => api(`/api/ownership-movements/${m.id}/reverse`, { body: { memo: why.memo } }), t('ownr.reverseDone'), () => { setWhy(undefined); after(); })}>{t('ownr.reverse')}</button>
                  <button className="b small" onClick={() => setWhy(undefined)}>{t('cancel')}</button></span>
                  : <button className="b small" onClick={() => setWhy({ id: m.id, memo: '' })}>{t('ownr.reverse')}</button>)}</td>
              </tr>))}</tbody></table></div>)}
      </div>
    </>
  );
}

function EquityStatement({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const local = useLocalName();
  const y = isoToday().slice(0, 4);
  const [from, setFrom] = useState(`${y}-01-01`);
  const [to, setTo] = useState(isoToday());
  const st = useApi<Statement>(`/api/companies/${books.company.id}/ownership/equity-statement?from=${from}&to=${to}`);
  return (
    <>
      <p className="mut small">{t('ownr.stmtHint')}</p>
      <div className="row">
        <label className="f">{t('ownr.periodFrom')}<input id="stmt-from" type="date" className="ltr" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
        <label className="f">{t('ownr.periodTo')}<input id="stmt-to" type="date" className="ltr" value={to} onChange={(e) => setTo(e.target.value)} /></label>
      </div>
      {st.error ? <ErrorNote error={st.error} onRetry={st.reload} /> : !st.data ? <Loading /> : st.data.owners.length === 0 ? <p className="mut">{t('ownr.none')}</p> : (
        <div className="card wrap"><table className="stack" id="own-statement">
          <thead><tr><th>{t('ownr.owner')}</th><th className="num">{t('ownr.opening')}</th><th className="num">{t('ownr.contributions')}</th><th className="num">{t('ownr.profitShare')}</th>
            <th className="num">{t('ownr.k.drawing')}</th><th className="num">{t('ownr.dividendsDeclared')}</th><th className="num">{t('ownr.closing')}</th></tr></thead>
          <tbody>{st.data.owners.map((o) => (
            <tr key={o.ownerId}><td data-label={t('ownr.owner')}>{local(o.name, o.nameAr)}</td>
              <td className="num ltr" data-label={t('ownr.opening')}>{fmt(o.opening)}</td><td className="num ltr" data-label={t('ownr.contributions')}>{fmt(o.contributions)}</td><td className="num ltr" data-label={t('ownr.profitShare')}>{fmt(o.profit)}</td>
              <td className="num ltr" data-label={t('ownr.k.drawing')}>{fmt(o.drawings)}</td><td className="num ltr" data-label={t('ownr.dividendsDeclared')}>{fmt(o.dividends)}</td><td className="num ltr" data-label={t('ownr.closing')}><b>{fmt(o.closing)}</b></td></tr>))}</tbody>
          <tfoot><tr><th>{t('ownr.total')}</th>{(['opening', 'contributions', 'profit', 'drawings', 'dividends', 'closing'] as const).map((k) => <th key={k} className="num ltr">{fmt(st.data!.totals[k])}</th>)}</tr></tfoot>
        </table></div>)}
      {st.data && st.data.byCostCentre.some((r) => r.costCentreId) && (
        <div className="card wrap"><h3>{t('ownr.cc.stmtTitle')}</h3>
          <table className="stack" id="own-statement-cc">
            <thead><tr><th>{t('ownr.owner')}</th><th>{t('ownr.cc.name')}</th><th className="num">{t('ownr.profitShare')}</th><th className="num">{t('ownr.dividendsDeclared')}</th></tr></thead>
            <tbody>{st.data.byCostCentre.map((r) => { const o = st.data!.owners.find((x) => x.ownerId === r.ownerId); return (
              <tr key={`${r.ownerId}-${r.costCentreId ?? 'none'}`}><td data-label={t('ownr.owner')}>{o ? local(o.name, o.nameAr) : ''}</td>
                <td data-label={t('ownr.cc.name')}>{r.costCentreName ? local(r.costCentreName, r.costCentreNameAr) : t('ownr.cc.none')}</td>
                <td className="num ltr" data-label={t('ownr.profitShare')}>{fmt(r.profit)}</td><td className="num ltr" data-label={t('ownr.dividendsDeclared')}>{fmt(r.dividends)}</td></tr>); })}</tbody>
          </table></div>)}
    </>
  );
}
