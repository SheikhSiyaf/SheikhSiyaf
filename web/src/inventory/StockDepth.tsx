// Inventory depth screens: warehouses, transfers between them, stock counts (gains and losses) and price lists.
// The books are checked again by the database (db/migrations/0111_inventory_depth.sql); these screens prevent the mistakes first.
import { useState } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, useLocalName, type Key } from '../i18n.tsx';
import { fmt, isAmount, normalise, toMinor } from '../money.ts';
import { today } from '../router.ts';
import { BannerAction, ConfirmBar, ErrorNote, Loading, errorText } from '../ui.tsx';
import { useGo, type Contact } from '../sales/common.tsx';
import { isLocked } from '../books/Workspace.tsx';
import { qty, type Item } from './Inventory.tsx';
import { quantityToMilli } from '../../../src/books/inventory.ts';
import { mayDo } from '../may.ts';

export interface Warehouse {
  id: string; name: string; nameAr: string | null; isDefault: boolean; status: 'active' | 'archived'; itemCount: number; value: string;
  areaSqm?: string | null; usableAreaSqm?: string | null; occupiedSqm?: string; freeSqm?: string | null; fullPercent?: string | null; costPerSqm?: string | null;
  measuredItems?: number; unmeasuredItems?: number;
}
interface OccupancyRow { itemId: string; sku: string; name: string; nameAr: string | null; unit: string; qty: string; sqmPerUnit: string | null; measured: boolean; occupiedSqm: string | null; value: string; valuePerSqm: string | null }
interface Occupancy { items: OccupancyRow[]; totalOccupiedSqm: string; unmeasuredItems: number }
/** 1.2000 -> 1.2; 90.00 stays 90.00 when asked for 2 decimals. */
const trimSqm = (v: string | null | undefined) => (v == null ? '' : v.includes('.') ? v.replace(/0+$/, '').replace(/\.$/, '') : v);
interface StockRow { itemId: string; sku: string; name: string; nameAr: string | null; unit: string; warehouseId: string; warehouse: string; qty: string }

/** The warehouses of a company (the demo has one only, so it never asks). */
export function useWarehouses(books: CompanyBooks, off = false) {
  return useApi<Warehouse[]>(off ? null : `/api/companies/${books.company.id}/warehouses`);
}

function useDo() {
  const { t, has } = useI18n();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const run = async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true); setErr(undefined);
    try { return await fn(); } catch (e) { setErr(errorText(t, has, e)); return undefined; } finally { setBusy(false); }
  };
  return { busy, err, run, note: err ? <div className="notice bad" role="alert">{err}</div> : null, clear: () => setErr(undefined) };
}
const milli = (q: string): bigint | null => { try { return quantityToMilli(q.trim()); } catch { return null; } };
const toM = (q: string) => { const [w, f = ''] = q.split('.'); return BigInt(w!) * 1000n + BigInt(f.padEnd(3, '0').slice(0, 3)); };
const mTo = (m: bigint) => { const neg = m < 0n; const a = neg ? -m : m; return `${neg ? '-' : ''}${a / 1000n}.${String(a % 1000n).padStart(3, '0')}`; };

// ------------------------------------------------------------------ warehouses
export function Warehouses({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const local = useLocalName();
  const list = useWarehouses(books);
  const { busy, run, note } = useDo();
  const [form, setForm] = useState<{ id?: string; name: string; nameAr: string; areaSqm: string; usableAreaSqm: string }>();
  const [space, setSpace] = useState<string>();
  const occupancy = useApi<Occupancy>(space ? `/api/companies/${books.company.id}/warehouse-occupancy?warehouseId=${space}` : null);
  const save = (e: React.FormEvent) => {
    e.preventDefault();
    if (!form) return;
    void run(async () => {
      const current = list.data?.find((w) => w.id === form.id);
      await api(form.id ? `/api/warehouses/${form.id}` : `/api/companies/${books.company.id}/warehouses`, { body: { name: form.name, nameAr: form.nameAr || null, status: current?.status ?? 'active', areaSqm: form.areaSqm.trim() || null, usableAreaSqm: form.usableAreaSqm.trim() || null } });
      setForm(undefined); list.reload(); occupancy.reload();
    });
  };
  const patch = (w: Warehouse, body: Record<string, unknown>) => void run(async () => { await api(`/api/warehouses/${w.id}`, { body: { name: w.name, nameAr: w.nameAr, status: w.status, ...body } }); list.reload(); });
  return (
    <>
      <p className="mut small">{t('sd.whHint')}</p>
      {note}
      <div className="top" style={{ marginBottom: 10 }}>
        <span className="spacer" />
        {books.canPost && !form && <BannerAction><button id="wh-new" className="b p" onClick={() => setForm({ name: '', nameAr: '', areaSqm: '', usableAreaSqm: '' })}>{t('sd.whNew')}</button></BannerAction>}
      </div>
      {form && (
        <form className="card" onSubmit={save}>
          <h2>{t(form.id ? 'sd.whEdit' : 'sd.whNew')}</h2>
          <div className="row">
            <label className="f">{t('sd.whName')}<input id="wh-name" value={form.name} required onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
            <label className="f">{t('sd.whNameAr')}<input id="wh-name-ar" dir="rtl" value={form.nameAr} onChange={(e) => setForm({ ...form, nameAr: e.target.value })} /></label>
          </div>
          <div className="row">
            <label className="f">{t('sd.whArea')}<input id="wh-area" inputMode="decimal" className="num ltr amount" value={form.areaSqm} onChange={(e) => setForm({ ...form, areaSqm: e.target.value })} /></label>
            <label className="f">{t('sd.whUsable')}<input id="wh-usable" inputMode="decimal" className="num ltr amount" value={form.usableAreaSqm} onChange={(e) => setForm({ ...form, usableAreaSqm: e.target.value })} />
              <span className="mut small">{t('sd.whUsableHint')}</span></label>
          </div>
          <div className="actions"><button className="b p" id="wh-save" disabled={busy || !form.name.trim()}>{t('save')}</button><button type="button" className="b" onClick={() => setForm(undefined)}>{t('cancel')}</button></div>
        </form>
      )}
      <div className="card">
        {list.error && <ErrorNote error={list.error} onRetry={list.reload} />}
        {!list.data ? <Loading /> : (
          <div className="wrap"><table className="stack">
            <thead><tr><th>{t('sd.whName')}</th><th className="num">{t('sd.whItems')}</th><th className="num">{t('sd.whValue')}</th><th className="num">{t('sd.whArea')}</th><th>{t('sd.whSpaceUsed')}</th><th>{t('journal.status')}</th><th /></tr></thead>
            <tbody>{list.data.map((w) => (
              <tr key={w.id} className={w.status === 'archived' ? 'mut' : ''}>
                <td>{local(w.name, w.nameAr)} {w.isDefault && <span className="badge good">{t('sd.whDefault')}</span>}</td>
                <td className="num ltr" data-label={t('sd.whItems')}>{w.itemCount}</td>
                <td className="num ltr" data-label={t('sd.whValue')}>{fmt(w.value)}</td>
                <td className="num ltr" data-label={t('sd.whArea')}>{w.areaSqm ? fmt(w.areaSqm) : '–'}</td>
                <td data-label={t('sd.whSpaceUsed')}>{w.fullPercent != null
                  ? <span className="ltr"><b className={Number(w.fullPercent) > 100 ? 'bad' : ''}>{w.fullPercent}%</b> · {fmt(w.occupiedSqm)} / {fmt(w.usableAreaSqm ?? w.areaSqm)} {t('unit.m2')}</span>
                  : <span className="mut small ltr">{w.occupiedSqm && Number(w.occupiedSqm) > 0 ? `${fmt(w.occupiedSqm)} ${t('unit.m2')}` : '–'}</span>}</td>
                <td data-label={t('journal.status')}>{t(w.status === 'active' ? 'sd.whActive' : 'sd.whArchived')}</td>
                <td className="actions"><button className="b small wh-space" disabled={w.itemCount === 0} onClick={() => setSpace(space === w.id ? undefined : w.id)}>{t(space === w.id ? 'sd.whHideSpace' : 'sd.whSpace')}</button>{books.canPost && <>
                  <button className="b small" disabled={busy} onClick={() => setForm({ id: w.id, name: w.name, nameAr: w.nameAr ?? '', areaSqm: w.areaSqm ?? '', usableAreaSqm: w.usableAreaSqm ?? '' })}>{t('staff.edit')}</button>
                  {!w.isDefault && w.status === 'active' && <button className="b small" disabled={busy} onClick={() => patch(w, { isDefault: true })}>{t('sd.whMakeDefault')}</button>}
                  {!w.isDefault && w.status === 'active' && <button className="b small" disabled={busy || w.itemCount > 0} title={w.itemCount > 0 ? t('sd.whHasStock') : undefined} onClick={() => patch(w, { status: 'archived' })}>{t('sd.whArchive')}</button>}
                  {w.status === 'archived' && <button className="b small" disabled={busy} onClick={() => patch(w, { status: 'active' })}>{t('sd.whRestore')}</button>}
                </>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </div>
      {space && (
        <div className="card" id="wh-space-card">
          <h2>{t('sd.whSpaceTitle')}</h2>
          {occupancy.error && <ErrorNote error={occupancy.error} onRetry={occupancy.reload} />}
          {!occupancy.data ? <Loading /> : (
            <>
              <p className="mut small">{t('sd.whSpaceHint')}</p>
              {occupancy.data.unmeasuredItems > 0 && <p className="note" id="wh-unmeasured">{t('sd.whUnmeasured', { n: occupancy.data.unmeasuredItems })}</p>}
              <div className="wrap"><table className="stack">
                <thead><tr><th>{t('inv.item')}</th><th className="num">{t('inv.qty')}</th><th className="num">{t('sd.whSqmPerUnit')}</th><th className="num">{t('sd.whOccupied')}</th><th className="num">{t('sd.whValue')}</th><th className="num">{t('sd.whValuePerSqm')}</th></tr></thead>
                <tbody>{occupancy.data.items.map((r) => (
                  <tr key={r.itemId}>
                    <td>{local(r.name, r.nameAr)} <span className="mut small ltr">{r.sku}</span></td>
                    <td className="num ltr" data-label={t('inv.qty')}>{qty(r.qty)} {r.unit}</td>
                    <td className="num ltr" data-label={t('sd.whSqmPerUnit')}>{r.measured ? trimSqm(r.sqmPerUnit) : <span className="badge warn">{t('sd.whNoSpace')}</span>}</td>
                    <td className="num ltr" data-label={t('sd.whOccupied')}>{r.occupiedSqm ? fmt(r.occupiedSqm) : '–'}</td>
                    <td className="num ltr" data-label={t('sd.whValue')}>{fmt(r.value)}</td>
                    <td className="num ltr" data-label={t('sd.whValuePerSqm')}>{r.valuePerSqm ? fmt(r.valuePerSqm) : '–'}</td>
                  </tr>
                ))}</tbody>
                <tfoot><tr><th>{t('sd.whTotalOccupied')}</th><th /><th /><th className="num ltr">{fmt(occupancy.data.totalOccupiedSqm)}</th><th /><th /></tr></tfoot>
              </table></div>
            </>
          )}
        </div>
      )}
    </>
  );
}

// ------------------------------------------------------------------ transfers
interface TransferRow { id: string; status: 'draft' | 'posted'; number: string | null; date: string; fromName: string; fromNameAr: string | null; toName: string; toNameAr: string | null; lineCount: number }
interface TransferFull { id: string; status: 'draft' | 'posted'; number: string | null; date: string; notes: string | null; fromWarehouseId: string; toWarehouseId: string; fromName: string; fromNameAr: string | null; toName: string; toNameAr: string | null;
  lines: { id: string; itemId: string; sku: string; name: string; nameAr: string | null; unit: string; quantity: string; available: string }[] }

export function TransferList({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const list = useApi<TransferRow[]>(`/api/companies/${books.company.id}/stock-transfers`);
  return (
    <>
      <p className="mut small">{t('sd.trHint')}</p>
      <div className="top" style={{ marginBottom: 10 }}><span className="spacer" />
        {books.canPost && <BannerAction><button id="tr-new" className="b p" onClick={() => go('Inventory', 'stock-transfers', 'new')}>{t('sd.trNew')}</button></BannerAction>}</div>
      <div className="card">
        {list.error && <ErrorNote error={list.error} onRetry={list.reload} />}
        {!list.data ? <Loading /> : list.data.length === 0 ? <div className="mut">{t('none')}</div> : (
          <div className="wrap"><table className="stack">
            <thead><tr><th>{t('doc.number')}</th><th>{t('sd.trFrom')}</th><th>{t('sd.trTo')}</th><th>{t('doc.date')}</th><th /></tr></thead>
            <tbody>{list.data.map((r) => (
              <tr key={r.id}>
                <td><button className="link" onClick={() => go('Inventory', 'stock-transfers', r.id)}>{r.number ?? t('doc.draftNo')}</button></td>
                <td data-label={t('sd.trFrom')}>{local(r.fromName, r.fromNameAr)}</td>
                <td data-label={t('sd.trTo')}>{local(r.toName, r.toNameAr)}</td>
                <td className="ltr" data-label={t('doc.date')}>{r.date}</td>
                <td><span className={`badge ${r.status === 'posted' ? 'good' : ''}`}>{t(r.status === 'posted' ? 'inv.posted' : 'state.draft')}</span></td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </div>
    </>
  );
}

type TLine = { itemId: string; quantity: string };
export function TransferEditor({ books, id }: { books: CompanyBooks; id?: string }) {
  const { t } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const doc = useApi<TransferFull>(id ? `/api/stock-transfers/${id}` : null);
  const whs = useWarehouses(books);
  const items = useApi<Item[]>(`/api/companies/${books.company.id}/items`);
  const stock = useApi<StockRow[]>(`/api/companies/${books.company.id}/stock-by-warehouse`);
  const { busy, run, note } = useDo();
  const [confirm, setConfirm] = useState(false);
  const [f, setF] = useState<{ date: string; from: string; to: string; notes: string; lines: TLine[] }>();
  const active = (whs.data ?? []).filter((w) => w.status === 'active');
  if (!f && (!id || doc.data) && whs.data) {
    const d = doc.data;
    const def = active.find((w) => w.isDefault) ?? active[0];
    setF({ date: d?.date ?? today(), from: d?.fromWarehouseId ?? def?.id ?? '', to: d?.toWarehouseId ?? active.find((w) => w.id !== def?.id)?.id ?? '', notes: d?.notes ?? '',
      lines: d ? d.lines.map((l) => ({ itemId: l.itemId, quantity: qty(l.quantity) })) : [{ itemId: '', quantity: '' }, { itemId: '', quantity: '' }] });
  }
  if (doc.error) return <ErrorNote error={doc.error} onRetry={doc.reload} />;
  if (!f || !items.data || !stock.data) return <Loading />;
  const back = <div className="actions" style={{ marginBottom: 10 }}><button className="b" onClick={() => go('Inventory', 'stock-transfers')}>{t('sd.trBack')}</button></div>;
  if (doc.data?.status === 'posted') {
    const d = doc.data;
    return (<>{back}<div className="card">
      <h2>{d.number} <span className="badge good">{t('inv.posted')}</span></h2>
      <p>{local(d.fromName, d.fromNameAr)} → {local(d.toName, d.toNameAr)} · <span className="ltr">{d.date}</span></p>
      {d.notes && <p className="small mut">{d.notes}</p>}
      <div className="wrap"><table className="stack"><thead><tr><th>{t('inv.item')}</th><th className="num">{t('inv.qty')}</th></tr></thead>
        <tbody>{d.lines.map((l) => <tr key={l.id}><td>{l.sku} · {local(l.name, l.nameAr)}</td><td className="num ltr" data-label={t('inv.qty')}>{qty(l.quantity)} {l.unit}</td></tr>)}</tbody></table></div>
      <p className="small mut">{t('sd.trNoEntry')}</p>
    </div></>);
  }
  const held = (itemId: string, wh: string) => { const r = stock.data!.find((s) => s.itemId === itemId && s.warehouseId === wh); return r ? toM(r.qty) : 0n; };
  const used = new Map<string, bigint>();
  const rows = f.lines.map((l) => {
    if (!l.itemId) return { empty: !l.quantity.trim(), problem: l.quantity.trim() ? 'item' : null };
    const q = milli(l.quantity);
    if (q === null) return { empty: false, problem: 'qty' };
    const taken = (used.get(l.itemId) ?? 0n) + q; used.set(l.itemId, taken);
    if (taken > held(l.itemId, f.from)) return { empty: false, problem: 'stock', have: held(l.itemId, f.from) };
    return { empty: false, problem: null };
  });
  const filled = rows.filter((r) => !r.empty);
  const locked = isLocked(books, f.date);
  const ok = books.canPost && Boolean(f.from) && Boolean(f.to) && f.from !== f.to && filled.length > 0 && filled.every((r) => !r.problem);
  const setLine = (i: number, p: Partial<TLine>) => setF({ ...f, lines: f.lines.map((l, j) => (j === i ? { ...l, ...p } : l)) });
  const save = (andPost: boolean) => void run(async () => {
    const body = { date: f.date, fromWarehouseId: f.from, toWarehouseId: f.to, notes: f.notes, lines: f.lines.filter((l) => l.itemId).map((l) => ({ itemId: l.itemId, quantity: l.quantity.trim() })) };
    const r = await api<{ id: string }>(id ? `/api/stock-transfers/${id}` : `/api/companies/${books.company.id}/stock-transfers`, { body });
    if (andPost) await api(`/api/stock-transfers/${r.id}/post`, { body: {} });
    go('Inventory', 'stock-transfers', r.id);
    if (id) doc.reload();
  }).then(() => setConfirm(false));
  const remove = () => void run(async () => { await api(`/api/stock-transfers/${id}/delete`, { body: {} }); go('Inventory', 'stock-transfers'); });
  return (
    <>
      {back}{note}
      <div className="card">
        <h2>{t('sd.trNew')}{id && <span className="badge" style={{ marginInlineStart: 8 }}>{t('state.draft')}</span>}</h2>
        <div className="row">
          <label className="f">{t('doc.date')}<input id="tr-date" type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></label>
          <label className="f">{t('sd.trFrom')}<select id="tr-from" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })}>
            {active.map((w) => <option key={w.id} value={w.id}>{local(w.name, w.nameAr)}</option>)}</select></label>
          <label className="f">{t('sd.trTo')}<select id="tr-to" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })}>
            <option value="">{t('sd.chooseWarehouse')}</option>
            {active.filter((w) => w.id !== f.from).map((w) => <option key={w.id} value={w.id}>{local(w.name, w.nameAr)}</option>)}</select></label>
        </div>
        {f.from && f.from === f.to && <div className="small bad">{t('err.transferSame')}</div>}
        {locked && <div className="small mut">{t('sd.trNoLock')}</div>}
      </div>
      <div className="card">
        <div className="wrap"><table className="doclines notelines">
          <thead><tr><th>{t('inv.item')}</th><th className="num">{t('inv.qty')}</th><th /></tr></thead>
          <tbody>{f.lines.map((l, i) => {
            const it = items.data!.find((x) => x.id === l.itemId); const r = rows[i] as { problem: string | null; have?: bigint };
            return (
              <tr key={i}>
                <td className="dl-desc"><select value={l.itemId} onChange={(e) => setLine(i, { itemId: e.target.value })} aria-label={t('inv.item')}>
                  <option value="">{t('inv.chooseItem')}</option>
                  {items.data!.filter((x) => x.status === 'active' || x.id === l.itemId).map((x) => <option key={x.id} value={x.id}>{x.sku} · {local(x.name, x.nameAr)} ({qty(mTo(held(x.id, f.from)))} {x.unit})</option>)}
                </select></td>
                <td className="dl-qty"><input inputMode="decimal" className="num ltr" value={l.quantity} onChange={(e) => setLine(i, { quantity: e.target.value })} aria-label={t('inv.qty')} placeholder={it?.unit ?? t('inv.qty')} />
                  {r.problem === 'stock' && <span className="small bad">{t('sd.trOnlyThere', { n: qty(mTo(r.have ?? 0n)) })}</span>}</td>
                <td className="dl-x"><button className="b small" disabled={f.lines.length <= 1} onClick={() => setF({ ...f, lines: f.lines.filter((_, j) => j !== i) })} aria-label={t('journal.removeLine')}>×</button></td>
              </tr>
            );
          })}</tbody>
        </table></div>
        <div className="actions" style={{ marginTop: 10 }}><button className="b" onClick={() => setF({ ...f, lines: [...f.lines, { itemId: '', quantity: '' }] })}>{t('journal.addLine')}</button></div>
        <label className="f">{t('doc.notes')}<textarea rows={2} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></label>
        <p className="small mut">{t('sd.trNoEntry')}</p>
      </div>
      {books.canPost && (confirm ? (
        <ConfirmBar message={t('sd.trConfirm')} busy={busy} onYes={() => save(true)} onNo={() => setConfirm(false)} />
      ) : (
        <div className="actions">
          <button className="b" disabled={busy || !ok} onClick={() => save(false)}>{t('doc.saveDraft')}</button>
          {mayDo(books, 'stock.post') && <button id="tr-post" className="b p" disabled={busy || !ok} onClick={() => setConfirm(true)}>{t('sd.trPost')}</button>}
          {id && <button className="b" disabled={busy} onClick={remove}>{t('doc.deleteDraft')}</button>}
        </div>
      ))}
    </>
  );
}

// ------------------------------------------------------------------ stock counts
interface CountRow { id: string; status: 'draft' | 'posted'; number: string | null; date: string; warehouseName: string; warehouseNameAr: string | null; lineCount: number; gainValue: string; lossValue: string }
interface CountFull { notes: string | null; id: string; status: 'draft' | 'posted'; number: string | null; date: string; warehouseId: string; warehouseName: string; warehouseNameAr: string | null;
  adjustmentAccountId: string; adjustmentAccountCode: string;
  lines: { id: string; itemId: string; sku: string; name: string; nameAr: string | null; unit: string; countedQty: string; gainCost: string | null; systemQty: string; difference: string; needsCost: boolean; averageCost: string }[];
  adjustmentNotes: CountNotes }
type CountNotes = { id: string; type: 'grn' | 'gdn'; number: string; totalValue: string }[];

export function CountList({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const list = useApi<CountRow[]>(`/api/companies/${books.company.id}/stock-counts`);
  return (
    <>
      <p className="mut small">{t('sd.ctHint')}</p>
      <div className="top" style={{ marginBottom: 10 }}><span className="spacer" />
        {books.canPost && <BannerAction><button id="ct-new" className="b p" onClick={() => go('Inventory', 'stock-counts', 'new')}>{t('sd.ctNew')}</button></BannerAction>}</div>
      <div className="card">
        {list.error && <ErrorNote error={list.error} onRetry={list.reload} />}
        {!list.data ? <Loading /> : list.data.length === 0 ? <div className="mut">{t('none')}</div> : (
          <div className="wrap"><table className="stack">
            <thead><tr><th>{t('doc.number')}</th><th>{t('sd.ctWarehouse')}</th><th>{t('doc.date')}</th><th className="num">{t('sd.ctGain')}</th><th className="num">{t('sd.ctLoss')}</th><th /></tr></thead>
            <tbody>{list.data.map((r) => (
              <tr key={r.id}>
                <td><button className="link" onClick={() => go('Inventory', 'stock-counts', r.id)}>{r.number ?? t('doc.draftNo')}</button></td>
                <td data-label={t('sd.ctWarehouse')}>{local(r.warehouseName, r.warehouseNameAr)}</td>
                <td className="ltr" data-label={t('doc.date')}>{r.date}</td>
                <td className="num ltr" data-label={t('sd.ctGain')}>{r.status === 'posted' ? fmt(r.gainValue) : '—'}</td>
                <td className="num ltr" data-label={t('sd.ctLoss')}>{r.status === 'posted' ? fmt(r.lossValue) : '—'}</td>
                <td><span className={`badge ${r.status === 'posted' ? 'good' : ''}`}>{t(r.status === 'posted' ? 'inv.posted' : 'state.draft')}</span></td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </div>
    </>
  );
}

type CLine = { itemId: string; counted: string; gainCost: string };
export function CountEditor({ books, id }: { books: CompanyBooks; id?: string }) {
  const { t } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const doc = useApi<CountFull>(id ? `/api/stock-counts/${id}` : null);
  const whs = useWarehouses(books);
  const items = useApi<Item[]>(`/api/companies/${books.company.id}/items`);
  const [f, setF] = useState<{ date: string; wh: string; account: string; notes: string; lines: CLine[] }>();
  const stock = useApi<StockRow[]>(f ? `/api/companies/${books.company.id}/stock-by-warehouse?warehouseId=${f.wh}` : null);
  const { busy, run, note } = useDo();
  const [confirm, setConfirm] = useState(false);
  const expense = books.accounts.filter((a) => a.type === 'expense' && a.code !== '1300');
  const defAccount = expense.find((a) => a.code === '5070') ?? expense.find((a) => a.code === '5000') ?? expense[0];
  const active = (whs.data ?? []).filter((w) => w.status === 'active');
  if (!f && (!id || doc.data) && whs.data) {
    const d = doc.data;
    setF({ date: d?.date ?? today(), wh: d?.warehouseId ?? (active.find((w) => w.isDefault) ?? active[0])?.id ?? '', account: d?.adjustmentAccountId ?? defAccount?.id ?? '', notes: d?.notes ?? '',
      lines: d ? d.lines.map((l) => ({ itemId: l.itemId, counted: qty(l.countedQty), gainCost: l.gainCost ?? '' })) : [] });
  }
  if (doc.error) return <ErrorNote error={doc.error} onRetry={doc.reload} />;
  if (!f || !items.data) return <Loading />;
  const back = <div className="actions" style={{ marginBottom: 10 }}><button className="b" onClick={() => go('Inventory', 'stock-counts')}>{t('sd.ctBack')}</button></div>;
  if (doc.data?.status === 'posted') {
    const d = doc.data;
    const notes = d.adjustmentNotes;
    return (<>{back}<div className="card">
      <h2>{d.number} <span className="badge good">{t('inv.posted')}</span></h2>
      <div className="actions" style={{ marginBottom: 8 }}><a className="b small" id="ct-pdf" href={`/api/stock-counts/${d.id}/pdf`} target="_blank" rel="noopener">{t('sd.ctPdf')}</a></div>
      <p>{local(d.warehouseName, d.warehouseNameAr)} · <span className="ltr">{d.date}</span> · {t('sd.ctAccount')}: <span className="ltr">{d.adjustmentAccountCode}</span></p>
      <div className="wrap"><table className="stack">
        <thead><tr><th>{t('inv.item')}</th><th className="num">{t('sd.ctSystem')}</th><th className="num">{t('sd.ctCounted')}</th><th className="num">{t('sd.ctDiff')}</th></tr></thead>
        <tbody>{d.lines.map((l) => (
          <tr key={l.id}><td>{l.sku} · {local(l.name, l.nameAr)}</td>
            <td className="num ltr" data-label={t('sd.ctSystem')}>{qty(l.systemQty)}</td><td className="num ltr" data-label={t('sd.ctCounted')}>{qty(l.countedQty)}</td>
            <td className={`num ltr ${toM(l.difference) < 0n ? 'bad' : ''}`} data-label={t('sd.ctDiff')}>{qty(l.difference)}</td></tr>))}</tbody>
      </table></div>
      {notes.length === 0 ? <p className="mut">{t('sd.ctNothing')}</p> : <ul>{notes.map((n) => (
        <li key={n.id}><button className="link" onClick={() => go('Inventory', n.type, n.id)}>{n.number}</button> · {t(n.type === 'grn' ? 'sd.ctGainNote' : 'sd.ctLossNote')}: <span className="ltr">{fmt(n.totalValue)}</span></li>))}</ul>}
    </div></>);
  }
  const live = new Map((stock.data ?? []).map((s) => [s.itemId, toM(s.qty)]));
  const itemOf = new Map(items.data.map((i) => [i.id, i]));
  const sysOf = (itemId: string) => live.get(itemId) ?? 0n;
  const rows = f.lines.map((l) => {
    const it = itemOf.get(l.itemId);
    const c = l.counted.trim() === '' ? null : /^0+(\.0*)?$/.test(l.counted.trim()) ? 0n : milli(l.counted);
    const diff = c === null ? null : c - sysOf(l.itemId);
    const avg = it ? toMinor(it.averageCost) > 0n : false;
    const needsCost = diff !== null && diff > 0n && !avg;
    return { it, c, diff, needsCost, bad: !l.itemId || c === null || (needsCost && !isAmount(l.gainCost)) };
  });
  const ok = books.canPost && f.lines.length > 0 && rows.every((r) => !r.bad) && Boolean(f.account) && Boolean(f.wh);
  const setLine = (i: number, p: Partial<CLine>) => setF({ ...f, lines: f.lines.map((l, j) => (j === i ? { ...l, ...p } : l)) });
  const addAll = () => {
    const have = new Set(f.lines.map((l) => l.itemId));
    const more = (stock.data ?? []).filter((s) => !have.has(s.itemId)).map((s) => ({ itemId: s.itemId, counted: '', gainCost: '' }));
    setF({ ...f, lines: [...f.lines, ...more] });
  };
  const save = (andPost: boolean) => void run(async () => {
    const body = { date: f.date, warehouseId: f.wh, adjustmentAccountId: f.account, notes: f.notes,
      lines: f.lines.filter((l) => l.itemId).map((l) => ({ itemId: l.itemId, countedQty: l.counted.trim(), gainCost: l.gainCost.trim() ? normalise(l.gainCost) : null })) };
    const r = await api<{ id: string }>(id ? `/api/stock-counts/${id}` : `/api/companies/${books.company.id}/stock-counts`, { body });
    if (andPost) await api(`/api/stock-counts/${r.id}/post`, { body: {} });
    go('Inventory', 'stock-counts', r.id);
    if (id) doc.reload();
  }).then(() => setConfirm(false));
  const remove = () => void run(async () => { await api(`/api/stock-counts/${id}/delete`, { body: {} }); go('Inventory', 'stock-counts'); });
  const diffs = rows.filter((r) => r.diff !== null && r.diff !== 0n).length;
  return (
    <>
      {back}{note}
      <div className="card">
        <h2>{t('sd.ctNew')}{id && <span className="badge" style={{ marginInlineStart: 8 }}>{t('state.draft')}</span>}</h2>
        <div className="row">
          <label className="f">{t('doc.date')}<input id="ct-date" type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></label>
          <label className="f">{t('sd.ctWarehouse')}<select id="ct-wh" value={f.wh} disabled={f.lines.length > 0} onChange={(e) => setF({ ...f, wh: e.target.value })}>
            {active.map((w) => <option key={w.id} value={w.id}>{local(w.name, w.nameAr)}</option>)}</select>
            {f.lines.length > 0 && <span className="small mut">{t('sd.ctWarehouseLocked')}</span>}</label>
          <label className="f">{t('sd.ctAccount')}<select id="ct-account" value={f.account} onChange={(e) => setF({ ...f, account: e.target.value })}>
            {expense.map((a) => <option key={a.id} value={a.id}>{a.code} {local(a.name, a.nameAr)}</option>)}</select>
            <span className="small mut">{t('sd.ctAccountHint')}</span></label>
        </div>
      </div>
      <div className="card">
        <div className="actions" style={{ marginBottom: 8 }}>
          <button id="ct-all" className="b" disabled={!stock.data} onClick={addAll}>{t('sd.ctAddAll')}</button>
          {id && <a className="b" id="ct-sheet" href={`/api/stock-counts/${id}/pdf?blank=1`} target="_blank" rel="noopener">{t('sd.ctSheet')}</a>}
          <button className="b" onClick={() => setF({ ...f, lines: [...f.lines, { itemId: '', counted: '', gainCost: '' }] })}>{t('journal.addLine')}</button>
        </div>
        {f.lines.length === 0 ? <p className="mut">{t('sd.ctEmpty')}</p> : (
          <div className="wrap"><table className="doclines notelines">
            <thead><tr><th>{t('inv.item')}</th><th className="num">{t('sd.ctSystem')}</th><th className="num">{t('sd.ctCounted')}</th><th className="num">{t('sd.ctDiff')}</th><th className="num">{t('inv.unitCost')}</th><th /></tr></thead>
            <tbody>{f.lines.map((l, i) => {
              const r = rows[i]!;
              return (
                <tr key={i}>
                  <td className="dl-desc"><select value={l.itemId} onChange={(e) => setLine(i, { itemId: e.target.value })} aria-label={t('inv.item')}>
                    <option value="">{t('inv.chooseItem')}</option>
                    {items.data!.filter((x) => (x.status === 'active' && !f.lines.some((o, j) => j !== i && o.itemId === x.id)) || x.id === l.itemId).map((x) => <option key={x.id} value={x.id}>{x.sku} · {local(x.name, x.nameAr)}</option>)}
                  </select></td>
                  <td className="num ltr" data-label={t('sd.ctSystem')}>{l.itemId ? qty(mTo(sysOf(l.itemId))) : ''}</td>
                  <td className="dl-qty"><input inputMode="decimal" className="num ltr" value={l.counted} onChange={(e) => setLine(i, { counted: e.target.value })} aria-label={t('sd.ctCounted')} placeholder="0" /></td>
                  <td className={`num ltr ${r.diff !== null && r.diff < 0n ? 'bad' : ''}`} data-label={t('sd.ctDiff')}>{r.diff === null ? '' : qty(mTo(r.diff))}</td>
                  <td className="dl-price">{r.needsCost ? <input inputMode="decimal" className="num ltr" value={l.gainCost} onChange={(e) => setLine(i, { gainCost: e.target.value })} aria-label={t('inv.unitCost')} placeholder={t('sd.ctNeedsCost')} /> : <span className="mut small">{r.diff !== null && r.diff !== 0n ? t('sd.ctAtAverage') : ''}</span>}</td>
                  <td className="dl-x"><button className="b small" onClick={() => setF({ ...f, lines: f.lines.filter((_, j) => j !== i) })} aria-label={t('journal.removeLine')}>×</button></td>
                </tr>
              );
            })}</tbody>
          </table></div>
        )}
        <p className="small mut">{t('sd.ctRule')}</p>
        <label className="f">{t('doc.notes')}<textarea rows={2} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></label>
      </div>
      {books.canPost && (confirm ? (
        <ConfirmBar message={t('sd.ctConfirm', { n: diffs })} busy={busy} onYes={() => save(true)} onNo={() => setConfirm(false)} />
      ) : (
        <div className="actions">
          <button className="b" disabled={busy || !ok} onClick={() => save(false)}>{t('doc.saveDraft')}</button>
          {mayDo(books, 'stock.post') && <button id="ct-post" className="b p" disabled={busy || !ok} onClick={() => setConfirm(true)}>{t('sd.ctPost')}</button>}
          {id && <button className="b" disabled={busy} onClick={remove}>{t('doc.deleteDraft')}</button>}
        </div>
      ))}
    </>
  );
}

// ------------------------------------------------------------------ price lists
interface PriceListRow { id: string; name: string; nameAr: string | null; status: 'active' | 'archived'; itemCount: number; customerCount: number }
interface PriceListFull { id: string; name: string; nameAr: string | null; status: 'active' | 'archived'; items: { itemId: string; sku: string; name: string; nameAr: string | null; price: string; salePrice: string | null }[]; customers: { id: string; name: string; nameAr: string | null }[] }

export function PriceLists({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const list = useApi<PriceListRow[]>(`/api/companies/${books.company.id}/price-lists`);
  return (
    <>
      <p className="mut small">{t('sd.plHint')}</p>
      <div className="top" style={{ marginBottom: 10 }}><span className="spacer" />
        {books.canPost && <BannerAction><button id="pl-new" className="b p" onClick={() => go('Inventory', 'price-lists', 'new')}>{t('sd.plNew')}</button></BannerAction>}</div>
      <div className="card">
        {list.error && <ErrorNote error={list.error} onRetry={list.reload} />}
        {!list.data ? <Loading /> : list.data.length === 0 ? <div className="mut">{t('none')}</div> : (
          <div className="wrap"><table className="stack">
            <thead><tr><th>{t('sd.plName')}</th><th className="num">{t('sd.plItems')}</th><th className="num">{t('sd.plCustomers')}</th><th /></tr></thead>
            <tbody>{list.data.map((p) => (
              <tr key={p.id} className={p.status === 'archived' ? 'mut' : ''}>
                <td><button className="link" onClick={() => go('Inventory', 'price-lists', p.id)}>{local(p.name, p.nameAr)}</button></td>
                <td className="num ltr" data-label={t('sd.plItems')}>{p.itemCount}</td><td className="num ltr" data-label={t('sd.plCustomers')}>{p.customerCount}</td>
                <td>{p.status === 'archived' && <span className="badge">{t('sd.whArchived')}</span>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </div>
    </>
  );
}

type PLine = { itemId: string; price: string };
export function PriceListEditor({ books, id }: { books: CompanyBooks; id?: string }) {
  const { t } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const doc = useApi<PriceListFull>(id ? `/api/price-lists/${id}` : null);
  const items = useApi<Item[]>(`/api/companies/${books.company.id}/items`);
  const customers = useApi<Contact[]>(`/api/companies/${books.company.id}/contacts?role=customer`);
  const { busy, run, note } = useDo();
  const [f, setF] = useState<{ name: string; nameAr: string; status: 'active' | 'archived'; lines: PLine[] }>();
  const [pick, setPick] = useState('');
  if (!f && (!id || doc.data)) {
    const d = doc.data;
    setF({ name: d?.name ?? '', nameAr: d?.nameAr ?? '', status: d?.status ?? 'active', lines: d ? d.items.map((x) => ({ itemId: x.itemId, price: x.price })) : [{ itemId: '', price: '' }] });
  }
  if (doc.error) return <ErrorNote error={doc.error} onRetry={doc.reload} />;
  if (!f || !items.data) return <Loading />;
  const setLine = (i: number, p: Partial<PLine>) => setF({ ...f, lines: f.lines.map((l, j) => (j === i ? { ...l, ...p } : l)) });
  const filled = f.lines.filter((l) => l.itemId || l.price.trim());
  const ok = books.canPost && f.name.trim() !== '' && filled.every((l) => l.itemId && isAmount(l.price));
  const save = () => void run(async () => {
    const body = { name: f.name, nameAr: f.nameAr || null, status: f.status, items: filled.map((l) => ({ itemId: l.itemId, price: normalise(l.price) })) };
    const r = await api<{ id: string }>(id ? `/api/price-lists/${id}` : `/api/companies/${books.company.id}/price-lists`, { body });
    go('Inventory', 'price-lists', r.id);
    if (id) doc.reload();
  });
  const assign = (contactId: string, priceListId: string | null) => void run(async () => { await api(`/api/contacts/${contactId}/price-list`, { body: { priceListId } }); setPick(''); doc.reload(); customers.reload(); });
  const free = (customers.data ?? []).filter((c) => c.status === 'active' && !doc.data?.customers.some((x) => x.id === c.id));
  return (
    <>
      <div className="actions" style={{ marginBottom: 10 }}><button className="b" onClick={() => go('Inventory', 'price-lists')}>{t('sd.plBack')}</button></div>
      {note}
      <div className="card">
        <h2>{id ? local(f.name, f.nameAr || null) : t('sd.plNew')}</h2>
        <div className="row">
          <label className="f">{t('sd.plName')}<input id="pl-name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
          <label className="f">{t('sd.whNameAr')}<input id="pl-name-ar" dir="rtl" value={f.nameAr} onChange={(e) => setF({ ...f, nameAr: e.target.value })} /></label>
          <label className="f">{t('journal.status')}<select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value as 'active' | 'archived' })}>
            <option value="active">{t('sd.whActive')}</option><option value="archived">{t('sd.whArchived')}</option></select></label>
        </div>
      </div>
      <div className="card">
        <div className="wrap"><table className="doclines notelines">
          <thead><tr><th>{t('inv.item')}</th><th className="num">{t('inv.salePrice')}</th><th className="num">{t('sd.plPrice')}</th><th /></tr></thead>
          <tbody>{f.lines.map((l, i) => {
            const it = items.data!.find((x) => x.id === l.itemId);
            return (
              <tr key={i}>
                <td className="dl-desc"><select value={l.itemId} onChange={(e) => setLine(i, { itemId: e.target.value })} aria-label={t('inv.item')}>
                  <option value="">{t('inv.chooseItem')}</option>
                  {items.data!.filter((x) => (x.status === 'active' && !f.lines.some((o, j) => j !== i && o.itemId === x.id)) || x.id === l.itemId).map((x) => <option key={x.id} value={x.id}>{x.sku} · {local(x.name, x.nameAr)}</option>)}
                </select></td>
                <td className="num ltr" data-label={t('inv.salePrice')}>{it?.salePrice ? fmt(it.salePrice) : '—'}</td>
                <td className="dl-price"><input inputMode="decimal" className="num ltr" value={l.price} onChange={(e) => setLine(i, { price: e.target.value })} aria-label={t('sd.plPrice')} /></td>
                <td className="dl-x"><button className="b small" onClick={() => setF({ ...f, lines: f.lines.filter((_, j) => j !== i) })} aria-label={t('journal.removeLine')}>×</button></td>
              </tr>
            );
          })}</tbody>
        </table></div>
        <div className="actions" style={{ marginTop: 10 }}><button className="b" onClick={() => setF({ ...f, lines: [...f.lines, { itemId: '', price: '' }] })}>{t('journal.addLine')}</button></div>
        <p className="small mut">{t('sd.plRule')}</p>
      </div>
      {books.canPost && <div className="actions" style={{ marginBottom: 12 }}><button id="pl-save" className="b p" disabled={busy || !ok} onClick={save}>{t('save')}</button></div>}
      {id && (
        <div className="card">
          <h2>{t('sd.plCustomers')}</h2>
          {doc.data?.customers.length ? <ul>{doc.data.customers.map((c) => (
            <li key={c.id}>{local(c.name, c.nameAr)} {books.canPost && <button className="b small" disabled={busy} onClick={() => assign(c.id, null)}>{t('sd.plRemove')}</button>}</li>))}</ul> : <p className="mut">{t('none')}</p>}
          {books.canPost && (
            <div className="actions">
              <select id="pl-customer" value={pick} onChange={(e) => setPick(e.target.value)} aria-label={t('contact.customer')}>
                <option value="">{t('sd.plChooseCustomer')}</option>
                {free.map((c) => <option key={c.id} value={c.id}>{local(c.name, c.nameAr)}</option>)}
              </select>
              <button id="pl-add" className="b" disabled={busy || !pick} onClick={() => assign(pick, id)}>{t('sd.plAdd')}</button>
            </div>
          )}
        </div>
      )}
    </>
  );
}

export type { Key };
