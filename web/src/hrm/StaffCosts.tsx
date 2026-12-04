// HRM > Staff assets and costs (db/migrations/0118): what each person holds, what the company paid to employ them, and what it could claim back if they
// leave early. Records for HR only: nothing posts and nothing is deducted. A card on the employee's page and a company overview page.
import { useState } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, useLocalName, type Key } from '../i18n.tsx';
import { fmt } from '../money.ts';
import { today } from '../router.ts';
import { ErrorNote, Loading, errorText } from '../ui.tsx';
import { useGo } from '../sales/common.tsx';
import { download } from '../print/Print.tsx';

const ASSET_KINDS = ['laptop', 'phone', 'vehicle', 'tools', 'uniform', 'card_keys', 'other'];
const COST_KINDS = ['iqama_fee', 'work_permit', 'visa', 'ticket', 'insurance', 'training', 'relocation', 'other'];
interface Asset { id: string; item: string; category: string; serialNo: string | null; value: string; issuedOn: string; returnedOn: string | null; note: string | null }
interface Cost { id: string; kind: string; costDate: string; amount: string; description: string | null; recoverMonths: number; monthsServed?: number; claimable?: string }
interface Liability { asOf: string; costs: Cost[]; assetsHeld: Asset[]; totals: { costs: string; claimableCosts: string; assetsNotReturned: string; total: string } }
interface Overview { asOf: string; rows: { employeeId: string; name: string; nameAr: string | null; items: number; costs: string; claimableCosts: string; assetsNotReturned: string; total: string }[];
  totals: { costs: string; claimableCosts: string; assetsNotReturned: string; items: number; total: string } }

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

// ------------------------------------------------------------------ on the employee's page
export function StaffRecords({ books, id }: { books: CompanyBooks; id: string }) {
  const { t } = useI18n();
  const cid = books.company.id;
  const [asOf, setAsOf] = useState(today());
  const l = useApi<Liability>(`/api/companies/${cid}/hr/staff-liability?employeeId=${id}&asOf=${asOf}`);
  const assets = useApi<Asset[]>(`/api/companies/${cid}/hr/staff-assets?employeeId=${id}`);
  const costs = useApi<Cost[]>(`/api/companies/${cid}/hr/staff-costs?employeeId=${id}`);
  const { run, busy, notes } = useRunner();
  const [a, setA] = useState({ name: '', category: 'laptop', serialNo: '', value: '', issuedOn: today() });
  const [k, setK] = useState({ kind: 'iqama_fee', costDate: today(), amount: '', description: '', recoverMonths: '0' });
  const [voiding, setVoiding] = useState<string | null>(null);
  const [why, setWhy] = useState('');
  const reload = () => { l.reload(); assets.reload(); costs.reload(); };
  const cur = books.company.currency;
  const live = (costs.data ?? []).filter((c) => !(c as Cost & { voided?: boolean }).voided);
  const voidedRows = (costs.data ?? []).filter((c) => (c as Cost & { voided?: boolean }).voided);
  return (
    <div className="card" id="emp-staff-records">
      <h2>{t('sc.title')}</h2>
      <div className="small mut">{t('sc.hint')}</div>
      {notes}
      <h3>{t('sc.assets')}</h3>
      <table id="sc-assets" className="stack">
        <thead><tr><th>{t('sc.item')}</th><th>{t('sc.kind')}</th><th>{t('sc.issued')}</th><th className="num">{t('sc.value')}</th><th>{t('sc.state')}</th></tr></thead>
        <tbody>
          {(assets.data ?? []).length === 0 && <tr><td colSpan={5} className="mut">{t('sc.noAssets')}</td></tr>}
          {(assets.data ?? []).map((x) => (
            <tr key={x.id}>
              <td data-label={t('sc.item')}>{x.item}{x.serialNo && <span className="small mut ltr"> · {x.serialNo}</span>}</td>
              <td data-label={t('sc.kind')}>{t(`sc.a.${x.category}` as Key)}</td>
              <td className="small ltr" data-label={t('sc.issued')}>{x.issuedOn}</td>
              <td className="num ltr" data-label={t('sc.value')}>{fmt(x.value)}</td>
              <td data-label={t('sc.state')}>{x.returnedOn ? <span className="mut">{t('sc.returned', { date: x.returnedOn })}</span>
                : books.canPost ? <button className="link small" id={`sc-return-${x.id}`} disabled={busy} onClick={() => void run(async () => { await api(`/api/companies/${cid}/hr/staff-assets/return`, { body: { id: x.id, returnedOn: today() } }); reload(); })}>{t('sc.return')}</button> : t('sc.held')}</td>
            </tr>))}
        </tbody>
      </table>
      {books.canPost && (
        <form className="inset" id="sc-asset-form" onSubmit={(e) => { e.preventDefault(); void run(async () => { await api(`/api/companies/${cid}/hr/staff-assets`, { body: { employeeId: id, ...a } }); setA({ ...a, name: '', serialNo: '', value: '' }); reload(); }, t('sc.saved')); }}>
          <div className="row">
            <label className="f">{t('sc.item')}<input id="sc-a-name" maxLength={120} value={a.name} onChange={(e) => setA({ ...a, name: e.target.value })} /></label>
            <label className="f">{t('sc.kind')}<select id="sc-a-kind" value={a.category} onChange={(e) => setA({ ...a, category: e.target.value })}>{ASSET_KINDS.map((x) => <option key={x} value={x}>{t(`sc.a.${x}` as Key)}</option>)}</select></label>
            <label className="f">{t('sc.serial')}<input id="sc-a-serial" dir="ltr" maxLength={60} value={a.serialNo} onChange={(e) => setA({ ...a, serialNo: e.target.value })} /></label>
          </div>
          <div className="row">
            <label className="f">{t('sc.value')} ({cur})<input id="sc-a-value" inputMode="decimal" className="num ltr amount" value={a.value} onChange={(e) => setA({ ...a, value: e.target.value })} /></label>
            <label className="f">{t('sc.issued')}<input id="sc-a-date" type="date" value={a.issuedOn} onChange={(e) => setA({ ...a, issuedOn: e.target.value })} /></label>
            <div className="actions" style={{ alignSelf: 'flex-end' }}><button className="b small" id="sc-a-add" disabled={busy}>{t('sc.addAsset')}</button></div>
          </div>
        </form>)}

      <h3>{t('sc.costs')}</h3>
      <table id="sc-costs" className="stack">
        <thead><tr><th>{t('sc.kind')}</th><th>{t('sc.date')}</th><th className="num">{t('sc.amount')}</th><th>{t('sc.recover')}</th><th /></tr></thead>
        <tbody>
          {live.length === 0 && <tr><td colSpan={5} className="mut">{t('sc.noCosts')}</td></tr>}
          {live.map((x) => (
            <tr key={x.id}>
              <td data-label={t('sc.kind')}>{t(`sc.c.${x.kind}` as Key)}{x.description && <span className="small mut"> · {x.description}</span>}</td>
              <td className="small ltr" data-label={t('sc.date')}>{x.costDate}</td>
              <td className="num ltr" data-label={t('sc.amount')}>{fmt(x.amount)}</td>
              <td className="small" data-label={t('sc.recover')}>{x.recoverMonths === 0 ? t('sc.notClaimable') : t('sc.overMonths', { n: x.recoverMonths })}</td>
              <td>{books.canPost && (voiding === x.id
                ? <span className="actions"><input id="sc-void-why" maxLength={200} value={why} placeholder={t('sc.why')} aria-label={t('sc.why')} onChange={(e) => setWhy(e.target.value)} />
                    <button className="b small" id="sc-void-yes" disabled={busy || !why.trim()} onClick={() => void run(async () => { await api(`/api/companies/${cid}/hr/staff-costs/void`, { body: { id: x.id, reason: why } }); setVoiding(null); setWhy(''); reload(); })}>{t('sc.void')}</button></span>
                : <button className="link small" id={`sc-void-${x.id}`} onClick={() => { setVoiding(x.id); setWhy(''); }}>{t('sc.void')}</button>)}</td>
            </tr>))}
        </tbody>
      </table>
      {voidedRows.length > 0 && <div className="small mut">{t('sc.voidedCount', { n: voidedRows.length })}</div>}
      {books.canPost && (
        <form className="inset" id="sc-cost-form" onSubmit={(e) => { e.preventDefault(); void run(async () => { await api(`/api/companies/${cid}/hr/staff-costs`, { body: { employeeId: id, ...k, recoverMonths: Number(k.recoverMonths) } }); setK({ ...k, amount: '', description: '' }); reload(); }, t('sc.saved')); }}>
          <div className="row">
            <label className="f">{t('sc.kind')}<select id="sc-c-kind" value={k.kind} onChange={(e) => setK({ ...k, kind: e.target.value })}>{COST_KINDS.map((x) => <option key={x} value={x}>{t(`sc.c.${x}` as Key)}</option>)}</select></label>
            <label className="f">{t('sc.date')}<input id="sc-c-date" type="date" value={k.costDate} onChange={(e) => setK({ ...k, costDate: e.target.value })} /></label>
            <label className="f">{t('sc.amount')} ({cur})<input id="sc-c-amount" inputMode="decimal" className="num ltr amount" value={k.amount} onChange={(e) => setK({ ...k, amount: e.target.value })} /></label>
          </div>
          <div className="row">
            <label className="f">{t('sc.note')}<input id="sc-c-note" maxLength={200} value={k.description} onChange={(e) => setK({ ...k, description: e.target.value })} /></label>
            <label className="f">{t('sc.recoverMonths')}<input id="sc-c-months" inputMode="numeric" className="num ltr" value={k.recoverMonths} onChange={(e) => setK({ ...k, recoverMonths: e.target.value })} /></label>
            <div className="actions" style={{ alignSelf: 'flex-end' }}><button className="b small" id="sc-c-add" disabled={busy}>{t('sc.addCost')}</button></div>
          </div>
          <div className="small mut">{t('sc.recoverHint')}</div>
        </form>)}

      <h3>{t('sc.ifLeaves')}</h3>
      <label className="f" style={{ maxWidth: 220 }}>{t('sc.leavingOn')}<input id="sc-asof" type="date" value={asOf} onChange={(e) => setAsOf(e.target.value || today())} /></label>
      {l.loading && !l.data ? <Loading /> : l.error ? <ErrorNote error={l.error} onRetry={l.reload} /> : l.data && (
        <table id="sc-liability" className="stack">
          <tbody>
            {l.data.costs.map((c) => (
              <tr key={c.id}><td>{t(`sc.c.${c.kind}` as Key)} <span className="small mut">· {t('sc.served', { n: c.monthsServed ?? 0 })}</span></td><td className="num ltr">{fmt(c.claimable ?? '0.00')}</td></tr>))}
            {l.data.assetsHeld.map((x) => <tr key={x.id}><td>{x.item} <span className="small mut">· {t('sc.notReturned')}</span></td><td className="num ltr">{fmt(x.value)}</td></tr>)}
            <tr><th>{t('sc.totalDue')}</th><th className="num ltr" id="sc-total">{fmt(l.data.totals.total)}</th></tr>
          </tbody>
        </table>)}
      <div className="small mut">{t('sc.legal')}</div>
    </div>
  );
}

// ------------------------------------------------------------------ the company overview
export function StaffOverview({ books }: { books: CompanyBooks }) {
  const { t, lang } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const [asOf, setAsOf] = useState(today());
  const o = useApi<Overview>(`/api/companies/${books.company.id}/hr/staff-liability?asOf=${asOf}`);
  const cur = books.company.currency;
  const csv = async () => {
    if (!o.data) return;
    const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
    const rows = [[t('hr.employee'), t('sc.itemsHeld'), t('sc.totalPaid'), t('sc.claimable'), t('sc.assetsValue'), t('sc.totalDue')],
      ...o.data.rows.map((r) => [local(r.name, r.nameAr), String(r.items), r.costs, r.claimableCosts, r.assetsNotReturned, r.total]),
      [t('sc.totals'), String(o.data.totals.items), o.data.totals.costs, o.data.totals.claimableCosts, o.data.totals.assetsNotReturned, o.data.totals.total]];
    await download(new TextEncoder().encode('﻿' + rows.map((r) => r.map(q).join(',')).join('\r\n')), `staff-assets-and-costs-${o.data.asOf}.csv`, 'text/csv');
  };
  return (
    <>
      <div className="actions" style={{ marginBottom: 10 }}>
        <div className="mut small" style={{ flex: '1 1 300px' }}>{t('sc.pageHint')}</div>
        <label className="f">{t('sc.asOf')}<input id="sc-ov-asof" type="date" value={asOf} onChange={(e) => setAsOf(e.target.value || today())} /></label>
        <button className="b" id="sc-ov-csv" disabled={!o.data} onClick={() => void csv()}>{t('sc.csv')}</button>
      </div>
      <div className="card report" id="sc-overview" dir={lang === 'ar' ? 'rtl' : 'ltr'}>
        <h2 style={{ marginBottom: 2 }}>{t('sc.reportTitle')}</h2>
        <div className="small mut">{books.company.name} · {t('sc.asAt', { date: asOf })} · {cur}</div>
        {o.loading && !o.data ? <Loading /> : o.error ? <ErrorNote error={o.error} onRetry={o.reload} /> : (
          <table className="stack" style={{ marginTop: 10 }}>
            <thead><tr><th>{t('hr.employee')}</th><th className="num">{t('sc.itemsHeld')}</th><th className="num">{t('sc.totalPaid')}</th><th className="num">{t('sc.claimable')}</th><th className="num">{t('sc.assetsValue')}</th><th className="num">{t('sc.totalDue')}</th></tr></thead>
            <tbody>
              {(o.data?.rows ?? []).length === 0 && <tr><td colSpan={6} className="mut" id="sc-ov-empty">{t('sc.none')}</td></tr>}
              {(o.data?.rows ?? []).map((r) => (
                <tr key={r.employeeId}>
                  <td data-label={t('hr.employee')}><button className="link" onClick={() => go('HRM', 'employees', r.employeeId)}>{local(r.name, r.nameAr)}</button></td>
                  <td className="num ltr" data-label={t('sc.itemsHeld')}>{r.items}</td>
                  <td className="num ltr" data-label={t('sc.totalPaid')}>{fmt(r.costs)}</td>
                  <td className="num ltr" data-label={t('sc.claimable')}>{fmt(r.claimableCosts)}</td>
                  <td className="num ltr" data-label={t('sc.assetsValue')}>{fmt(r.assetsNotReturned)}</td>
                  <td className="num ltr" data-label={t('sc.totalDue')}><b>{fmt(r.total)}</b></td>
                </tr>))}
            </tbody>
            {o.data && o.data.rows.length > 0 && (
              <tfoot><tr><th>{t('sc.totals')}</th><th className="num ltr">{o.data.totals.items}</th><th className="num ltr">{fmt(o.data.totals.costs)}</th><th className="num ltr">{fmt(o.data.totals.claimableCosts)}</th><th className="num ltr">{fmt(o.data.totals.assetsNotReturned)}</th><th className="num ltr" id="sc-ov-total">{fmt(o.data.totals.total)}</th></tr></tfoot>)}
          </table>)}
        <div className="small mut" style={{ marginTop: 10 }}>{t('sc.notes')}</div>
      </div>
    </>
  );
}
