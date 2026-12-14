// Production (step P1): formulas (what goes into one batch of an item) and production orders. An order works out the materials from its formula, shows what the
// warehouse holds, and "Complete production" takes the materials out at the warehouse average cost and puts the finished goods in at that cost.
// It needs Inventory (the materials and the finished goods are stock items) and nothing else.
import { useState, type FormEvent } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { ErrorNote, Loading, errorText } from '../ui.tsx';
import { fmt } from '../money.ts';

interface Pick { items: { id: string; sku: string; name: string; nameAr: string | null; unit: string | null }[]; warehouses: { id: string; name: string; isDefault: boolean }[]; costCentres: { id: string; name: string }[] }
interface BomRow { id: string; name: string; itemId: string; itemName: string; unit: string | null; batchQty: string; status: string; lineCount: number }
interface BomLine { itemId: string; quantity: string; wastagePct: string; itemName?: string; unit?: string | null }
interface Bom { id: string; name: string; itemId: string; batchQty: string; notes: string | null; status: string; lines: BomLine[] }
interface OrderRow { id: string; number: string; bomName: string; itemName: string; unit: string | null; plannedQty: string; orderDate: string; status: string; goodQty: string | null; warehouseName: string }
interface OLine { id: string; itemId: string; itemName: string; unit: string | null; plannedQty: string; actualQty: string; value: string | null; available: string; short: boolean }
interface Order { id: string; number: string; bomId: string; bomName: string; itemId: string; itemName: string; unit: string | null; plannedQty: string; orderDate: string; warehouseId: string; outputWarehouseId: string;
  costCentreId: string | null; status: string; notes: string | null; completedDate: string | null; goodQty: string | null; scrapQty: string | null; materialValue: string | null; finishedValue: string | null;
  lossValue: string | null; anyShort: boolean; lines: OLine[] }

function useAction() {
  const { t, has } = useI18n();
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, ok?: string, after?: () => void) => {
    setBusy(true); setMsg({});
    try { await fn(); if (ok) setMsg({ ok }); after?.(); } catch (e) { setMsg({ bad: errorText(t, has, e) }); } finally { setBusy(false); }
  };
  return { run, busy, note: <>{msg.ok && <div className="notice">{msg.ok}</div>}{msg.bad && <div className="notice bad" role="alert">{msg.bad}</div>}</> };
}
const val = (e: FormEvent<HTMLFormElement>, name: string) => String(new FormData(e.currentTarget).get(name) ?? '');
const today = () => new Date().toISOString().slice(0, 10);
const dash = (v: string | null | undefined) => (v === null || v === undefined || v === '' ? '—' : v);   // a hidden amount shows as a dash

export function Production({ books, sub }: { books: CompanyBooks; sub?: string }) {
  return sub === 'pr-formulas' ? <Formulas books={books} /> : <Orders books={books} />;
}

// ------------------------------------------------------------------ production orders
function Orders({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const base = `/api/companies/${books.company.id}/production`;
  const [q, setQ] = useState(''), [open, setOpen] = useState<string | null>(null);
  const list = useApi<OrderRow[]>(`${base}/orders?q=${encodeURIComponent(q)}`);
  const pick = useApi<Pick>(`${base}/pick`);
  const boms = useApi<BomRow[]>(`${base}/boms`);
  for (const x of [list, pick, boms]) if (x.error) return <ErrorNote error={x.error} onRetry={x.reload} />;
  if (!list.data || !pick.data || !boms.data) return <Loading />;
  return (
    <>
      <div className="card" id="pr-orders-card">
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0 }}>{t('pr.orders')}</h2>
          <button className="b p" id="pr-new-order" onClick={() => setOpen('new')}>{t('pr.newOrder')}</button>
        </div>
        <label className="f">{t('pr.search')}<input id="pr-search" value={q} onChange={(e) => setQ(e.target.value)} /></label>
        {boms.data.filter((b) => b.status === 'active').length === 0 && <p className="muted" id="pr-need-formula">{t('pr.needFormula')}</p>}
        {list.data.length === 0 ? <p className="muted" id="pr-no-orders">{t('pr.noOrders')}</p> : (
          <div className="wrap"><table className="stack" id="pr-orders"><thead><tr><th>{t('pr.number')}</th><th>{t('pr.item')}</th><th>{t('pr.planned')}</th><th>{t('pr.date')}</th><th>{t('pr.warehouse')}</th><th>{t('pr.status')}</th><th /></tr></thead>
            <tbody>{list.data.map((o) => (<tr key={o.id}><td data-label={t('pr.number')}>{o.number}</td><td data-label={t('pr.item')}>{o.itemName}</td>
              <td data-label={t('pr.planned')} dir="ltr">{o.status === 'completed' ? `${o.goodQty} / ${o.plannedQty}` : o.plannedQty} {o.unit ?? ''}</td><td data-label={t('pr.date')} dir="ltr">{o.orderDate}</td>
              <td data-label={t('pr.warehouse')}>{o.warehouseName}</td><td data-label={t('pr.status')}><span className={`chip st-${o.status}`}>{t(`pr.st.${o.status}` as Key)}</span></td>
              <td><button className="b small" onClick={() => setOpen(o.id)}>{t('pr.open')}</button></td></tr>))}</tbody></table></div>)}
      </div>
      {open && <OrderForm key={open} base={base} id={open} pick={pick.data} boms={boms.data.filter((b) => b.status === 'active')} onClose={() => setOpen(null)} onChange={list.reload} />}
    </>
  );
}

function OrderForm({ base, id, pick, boms, onClose, onChange }: { base: string; id: string; pick: Pick; boms: BomRow[]; onClose: () => void; onChange: () => void }) {
  const { t } = useI18n();
  const isNew = id === 'new';
  const one = useApi<Order>(isNew ? `${base}/pick` : `/api/production-orders/${id}`);
  const { run, busy, note } = useAction();
  const [completing, setCompleting] = useState(false);
  const [actual, setActual] = useState<Record<string, string>>({});
  if (one.error) return <ErrorNote error={one.error} onRetry={one.reload} />;
  if (!one.data) return <Loading />;
  const o = isNew ? null : one.data;
  const draft = !o || o.status === 'draft';
  const defaultWh = pick.warehouses.find((w) => w.isDefault)?.id ?? pick.warehouses[0]?.id ?? '';
  const save = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const body = { bomId: val(e, 'bomId'), plannedQty: val(e, 'plannedQty'), orderDate: val(e, 'orderDate'), warehouseId: val(e, 'warehouseId') || null,
      outputWarehouseId: val(e, 'outputWarehouseId') || null, costCentreId: val(e, 'costCentreId') || null, notes: val(e, 'notes') || null };
    void run(() => api(isNew ? `${base}/orders` : `/api/production-orders/${id}`, { body }), t('pr.saved'), () => { onChange(); if (isNew) onClose(); else one.reload(); });
  };
  const complete = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const lines = o!.lines.filter((l) => actual[l.id] !== undefined && actual[l.id] !== l.actualQty).map((l) => ({ id: l.id, actualQty: actual[l.id] }));
    void run(() => api(`/api/production-orders/${id}/complete`, { body: { date: val(e, 'date'), goodQty: val(e, 'goodQty') || '0', scrapQty: val(e, 'scrapQty') || '0', lines } }),
      t('pr.completedOk'), () => { setCompleting(false); onChange(); one.reload(); });
  };
  const cancel = () => void run(() => api(`/api/production-orders/${id}/cancel`, { body: {} }), t('pr.cancelledOk'), () => { onChange(); one.reload(); });
  return (
    <form className="card" id="pr-order-form" onSubmit={completing ? complete : save}>
      <h3>{o ? `${o.number} · ${t(`pr.st.${o.status}` as Key)}` : t('pr.newOrder')}</h3>
      {note}
      {o?.status === 'draft' && o.anyShort && <div className="notice bad" id="pr-short-note" role="alert">{t('pr.shortNote')}</div>}
      <fieldset disabled={!draft || busy || completing} style={{ border: 0, padding: 0, margin: 0 }}>
        <div className="grid2">
          <label className="f">{t('pr.formula')}<select name="bomId" defaultValue={o?.bomId ?? ''} required><option value="">—</option>
            {boms.map((b) => <option key={b.id} value={b.id}>{b.name} · {b.itemName}</option>)}</select></label>
          <label className="f">{t('pr.plannedQty')}<input name="plannedQty" inputMode="decimal" dir="ltr" defaultValue={o?.plannedQty ?? ''} required /></label>
          <label className="f">{t('pr.date')}<input name="orderDate" type="date" dir="ltr" defaultValue={o?.orderDate ?? today()} required /></label>
          <label className="f">{t('pr.materialsFrom')}<select name="warehouseId" defaultValue={o?.warehouseId ?? defaultWh}>{pick.warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select></label>
          <label className="f">{t('pr.goodsTo')}<select name="outputWarehouseId" defaultValue={o?.outputWarehouseId ?? defaultWh}>{pick.warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select></label>
          <label className="f">{t('pr.costCentre')}<select name="costCentreId" defaultValue={o?.costCentreId ?? ''}><option value="">—</option>
            {pick.costCentres.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
          <label className="f">{t('pr.notes')}<input name="notes" defaultValue={o?.notes ?? ''} /></label>
        </div>
      </fieldset>
      {o && (
        <div className="wrap"><table className="stack" id="pr-materials"><thead><tr><th>{t('pr.material')}</th><th>{t('pr.needed')}</th>
          <th>{completing || o.status !== 'draft' ? t('pr.used') : t('pr.available')}</th>{o.status === 'completed' && <th>{t('pr.cost')}</th>}</tr></thead>
          <tbody>{o.lines.map((l) => (
            <tr key={l.id} className={o.status === 'draft' && l.short ? 'bad' : undefined} data-short={o.status === 'draft' && l.short ? 'yes' : undefined}>
              <td data-label={t('pr.material')}>{l.itemName}</td>
              <td data-label={t('pr.needed')} dir="ltr">{l.plannedQty} {l.unit ?? ''}</td>
              <td data-label={completing || o.status !== 'draft' ? t('pr.used') : t('pr.available')} dir="ltr">{completing
                ? <input aria-label={l.itemName} className="pr-actual" inputMode="decimal" dir="ltr" value={actual[l.id] ?? l.actualQty} onChange={(e) => setActual({ ...actual, [l.id]: e.target.value })} />
                : o.status === 'draft' ? <>{l.available} {l.short && <b>· {t('pr.short')}</b>}</> : `${l.actualQty} ${l.unit ?? ''}`}</td>
              {o.status === 'completed' && <td data-label={t('pr.cost')} dir="ltr">{dash(l.value) === '—' ? '—' : fmt(l.value)}</td>}
            </tr>))}</tbody></table></div>)}
      {o?.status === 'completed' && (
        <table className="stack" id="pr-result"><tbody>
          <tr><td>{t('pr.good')}</td><td dir="ltr">{o.goodQty} {o.unit ?? ''}</td></tr><tr><td>{t('pr.scrap')}</td><td dir="ltr">{o.scrapQty} {o.unit ?? ''}</td></tr>
          <tr><td>{t('pr.materialValue')}</td><td dir="ltr">{o.materialValue === null ? '—' : fmt(o.materialValue)}</td></tr>
          <tr><td>{t('pr.finishedValue')}</td><td dir="ltr">{o.finishedValue === null ? '—' : fmt(o.finishedValue)}</td></tr>
          <tr><td>{t('pr.lossValue')}</td><td dir="ltr">{o.lossValue === null ? '—' : fmt(o.lossValue)}</td></tr></tbody></table>)}
      {completing && (
        <div className="grid2" id="pr-complete-box">
          <p className="muted" style={{ gridColumn: '1 / -1' }}>{t('pr.completeHint')}</p>
          <label className="f">{t('pr.completedOn')}<input name="date" type="date" dir="ltr" defaultValue={today()} required /></label>
          <label className="f">{t('pr.good')}<input name="goodQty" id="pr-good" inputMode="decimal" dir="ltr" defaultValue={o!.plannedQty} required /></label>
          <label className="f">{t('pr.scrap')}<input name="scrapQty" id="pr-scrap" inputMode="decimal" dir="ltr" defaultValue="0" /></label>
        </div>)}
      <div className="actions">
        {draft && !completing && <button className="b p" id="pr-order-save" disabled={busy}>{t('save')}</button>}
        {o?.status === 'draft' && !completing && <button type="button" className="b p" id="pr-complete" disabled={busy} onClick={() => setCompleting(true)}>{t('pr.complete')}</button>}
        {completing && <button className="b p" id="pr-complete-go" disabled={busy}>{t('pr.completeGo')}</button>}
        {completing && <button type="button" className="b" disabled={busy} onClick={() => setCompleting(false)}>{t('pr.back')}</button>}
        {o?.status === 'draft' && !completing && <button type="button" className="b" id="pr-cancel" disabled={busy} onClick={cancel}>{t('pr.cancelOrder')}</button>}
        <button type="button" className="b" onClick={onClose}>{t('pr.close')}</button>
      </div>
    </form>
  );
}

// ------------------------------------------------------------------ formulas
function Formulas({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const base = `/api/companies/${books.company.id}/production`;
  const list = useApi<BomRow[]>(`${base}/boms`);
  const pick = useApi<Pick>(`${base}/pick`);
  const [open, setOpen] = useState<string | null>(null);
  for (const x of [list, pick]) if (x.error) return <ErrorNote error={x.error} onRetry={x.reload} />;
  if (!list.data || !pick.data) return <Loading />;
  return (
    <>
      <div className="card" id="pr-formulas-card">
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0 }}>{t('pr.formulas')}</h2>
          <button className="b p" id="pr-new-formula" onClick={() => setOpen('new')}>{t('pr.newFormula')}</button>
        </div>
        <p className="muted">{t('pr.formulaHint')}</p>
        {list.data.length === 0 ? <p className="muted" id="pr-no-formulas">{t('pr.noFormulas')}</p> : (
          <div className="wrap"><table className="stack" id="pr-formulas"><thead><tr><th>{t('pr.formulaName')}</th><th>{t('pr.makes')}</th><th>{t('pr.batch')}</th><th>{t('pr.materials')}</th><th>{t('pr.status')}</th><th /></tr></thead>
            <tbody>{list.data.map((b) => (<tr key={b.id}><td data-label={t('pr.formulaName')}>{b.name}</td><td data-label={t('pr.makes')}>{b.itemName}</td>
              <td data-label={t('pr.batch')} dir="ltr">{b.batchQty} {b.unit ?? ''}</td><td data-label={t('pr.materials')} dir="ltr">{b.lineCount}</td>
              <td data-label={t('pr.status')}><span className={`chip st-${b.status}`}>{t(`pr.fst.${b.status}` as Key)}</span></td>
              <td><button className="b small" onClick={() => setOpen(b.id)}>{t('pr.open')}</button></td></tr>))}</tbody></table></div>)}
      </div>
      {open && <FormulaForm key={open} base={base} id={open} pick={pick.data} onClose={() => setOpen(null)} onChange={list.reload} />}
    </>
  );
}

function FormulaForm({ base, id, pick, onClose, onChange }: { base: string; id: string; pick: Pick; onClose: () => void; onChange: () => void }) {
  const { t } = useI18n();
  const isNew = id === 'new';
  const one = useApi<Bom>(isNew ? `${base}/pick` : `/api/boms/${id}`);
  const { run, busy, note } = useAction();
  const [rows, setRows] = useState<BomLine[] | null>(null);
  if (one.error) return <ErrorNote error={one.error} onRetry={one.reload} />;
  if (!one.data) return <Loading />;
  const b = isNew ? null : one.data;
  const lines = rows ?? b?.lines ?? [{ itemId: '', quantity: '', wastagePct: '0' }];
  const setLine = (i: number, patch: Partial<BomLine>) => setRows(lines.map((l, n) => (n === i ? { ...l, ...patch } : l)));
  const save = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const body = { name: val(e, 'name'), itemId: val(e, 'itemId'), batchQty: val(e, 'batchQty'), notes: val(e, 'notes') || null, status: val(e, 'status') || 'active',
      lines: lines.map((l) => ({ itemId: l.itemId, quantity: l.quantity, wastagePct: l.wastagePct || '0' })) };
    void run(() => api(isNew ? `${base}/boms` : `/api/boms/${id}`, { body }), t('pr.saved'), () => { onChange(); if (isNew) onClose(); else { setRows(null); one.reload(); } });
  };
  return (
    <form className="card" id="pr-formula-form" onSubmit={save}>
      <h3>{b ? b.name : t('pr.newFormula')}</h3>
      {note}
      <fieldset disabled={busy} style={{ border: 0, padding: 0, margin: 0 }}>
        <div className="grid2">
          <label className="f">{t('pr.formulaName')}<input name="name" defaultValue={b?.name ?? ''} required /></label>
          <label className="f">{t('pr.makes')}<select name="itemId" defaultValue={b?.itemId ?? ''} required><option value="">—</option>
            {pick.items.map((i) => <option key={i.id} value={i.id}>{i.name} ({i.sku})</option>)}</select></label>
          <label className="f">{t('pr.batchMakes')}<input name="batchQty" inputMode="decimal" dir="ltr" defaultValue={b?.batchQty ?? ''} required /></label>
          <label className="f">{t('pr.status')}<select name="status" defaultValue={b?.status ?? 'active'}><option value="active">{t('pr.fst.active')}</option><option value="archived">{t('pr.fst.archived')}</option></select></label>
          <label className="f">{t('pr.notes')}<input name="notes" defaultValue={b?.notes ?? ''} /></label>
        </div>
        <h4>{t('pr.materials')}</h4>
        <div className="wrap"><table className="stack" id="pr-formula-lines"><thead><tr><th>{t('pr.material')}</th><th>{t('pr.qtyPerBatch')}</th><th>{t('pr.wastage')}</th><th /></tr></thead>
          <tbody>{lines.map((l, i) => (
            <tr key={i}><td data-label={t('pr.material')}><select aria-label={t('pr.material')} className="pr-line-item" value={l.itemId} onChange={(e) => setLine(i, { itemId: e.target.value })} required><option value="">—</option>
              {pick.items.map((it) => <option key={it.id} value={it.id}>{it.name} ({it.sku})</option>)}</select></td>
              <td data-label={t('pr.qtyPerBatch')}><input aria-label={t('pr.qtyPerBatch')} className="pr-line-qty" inputMode="decimal" dir="ltr" value={l.quantity} onChange={(e) => setLine(i, { quantity: e.target.value })} required /></td>
              <td data-label={t('pr.wastage')}><input aria-label={t('pr.wastage')} className="pr-line-waste" inputMode="decimal" dir="ltr" value={l.wastagePct} onChange={(e) => setLine(i, { wastagePct: e.target.value })} /></td>
              <td><button type="button" className="b small" onClick={() => setRows(lines.filter((_, n) => n !== i))} disabled={lines.length === 1}>{t('pr.removeLine')}</button></td></tr>))}</tbody></table></div>
        <button type="button" className="b" id="pr-add-line" onClick={() => setRows([...lines, { itemId: '', quantity: '', wastagePct: '0' }])}>{t('pr.addMaterial')}</button>
      </fieldset>
      <div className="actions">
        <button className="b p" id="pr-formula-save" disabled={busy}>{t('save')}</button>
        <button type="button" className="b" onClick={onClose}>{t('pr.close')}</button>
      </div>
    </form>
  );
}
