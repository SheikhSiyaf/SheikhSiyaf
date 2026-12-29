// Production: reusable waste, and the monthly production summary.
// Scrap and by-products that a run keeps stay in stock, ready for the next run. When a quantity cannot be used any more, it is disposed of, scrapped or sold; each is an ordinary
// goods-delivered note at the warehouse's average cost (disposed and scrapped are charged to 5360 Production wastage, a sale to cost of sales). The summary adds up a month of runs
// and ties them to Inventory and to Production wastage.
import { useState, type FormEvent } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, useLocalName, type Key } from '../i18n.tsx';
import { ErrorNote, Loading, errorText } from '../ui.tsx';
import { fmt } from '../money.ts';

type Action = 'dispose' | 'scrap' | 'sell';
interface Named { itemName: string; itemNameAr: string | null; unit: string | null }
interface WasteStock extends Named { itemId: string; sku: string; warehouseId: string; warehouseName: string; warehouseNameAr: string | null; qty: string; value: string; lastOrder: string | null; lastDate: string | null }
interface WasteHistory extends Named { id: string; date: string; action: Action; qty: string; value: string; reason: string | null; warehouseName: string; warehouseNameAr: string | null; contactName: string | null; contactNameAr: string | null; noteNumber: string }
interface WasteView { stock: WasteStock[]; history: WasteHistory[]; totalValue: string }
interface Customer { id: string; name: string; nameAr: string | null }

const today = () => new Date().toISOString().slice(0, 10);
const num = (v: string) => Number(v.replace(/,/g, ''));
const ACTIONS: Action[] = ['dispose', 'scrap', 'sell'];

// ------------------------------------------------------------------ reusable waste
export function ReusableWaste({ books }: { books: CompanyBooks }) {
  const { t, has } = useI18n();
  const local = useLocalName();
  const base = `/api/companies/${books.company.id}/production`;
  const list = useApi<WasteView>(`${base}/waste`);
  const customers = useApi<Customer[]>(`/api/companies/${books.company.id}/contacts?role=customer`);
  const [open, setOpen] = useState<WasteStock | null>(null);
  const [action, setAction] = useState<Action>('dispose');
  const [quantity, setQuantity] = useState('');
  const [date, setDate] = useState(today());
  const [reason, setReason] = useState('');
  const [buyer, setBuyer] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  if (list.error) return <ErrorNote error={list.error} onRetry={list.reload} />;
  if (!list.data) return <Loading />;

  const pick = (r: WasteStock) => { setOpen(r); setAction('dispose'); setQuantity(r.qty); setDate(today()); setReason(''); setBuyer(''); setMsg({}); };
  // what the entry will be: the warehouse's average cost for the quantity (all of the value when all of the stock goes)
  const cost = (() => {
    if (!open) return '0.00';
    const q = num(quantity), have = num(open.qty);
    if (!(q > 0) || q > have) return '0.00';
    return q === have ? open.value : (Math.round((num(open.value) * 100 * q) / have) / 100).toFixed(2);
  })();
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!open) return;
    setBusy(true); setMsg({});
    try {
      const r = await api<{ number: string }>(`${base}/waste`, { body: { itemId: open.itemId, warehouseId: open.warehouseId, quantity, action, date, reason, contactId: action === 'sell' ? buyer : null } });
      const who = customers.data?.find((c) => c.id === buyer);
      setMsg({ ok: action === 'sell' ? t('pr.wasteDoneSell', { number: r.number, buyer: local(who?.name, who?.nameAr) }) : t('pr.wasteDone', { number: r.number }) });
      setOpen(null); list.reload();
    } catch (x) { setMsg({ bad: errorText(t, has, x) }); } finally { setBusy(false); }
  };
  const debitName = action === 'sell' ? t('pr.acCos') : t('pr.acWastage');

  return (
    <div id="pr-waste-page">
      <div className="card">
        <h2 style={{ margin: 0 }}>{t('pr.wasteTitle')}</h2>
        <p className="muted" id="pr-waste-note">{t('pr.wasteNote')}</p>
        <div className="stats"><div className="stat"><b id="pr-waste-total" dir="ltr">{fmt(list.data.totalValue)}</b><span>{t('pr.wasteValue')}</span></div>
          <div className="stat"><b dir="ltr">{list.data.stock.length}</b><span>{t('pr.wasteItems')}</span></div></div>
        {msg.ok && <div className="notice" id="pr-waste-ok">{msg.ok}</div>}
        {msg.bad && !open && <div className="notice bad" role="alert">{msg.bad}</div>}
        {list.data.stock.length === 0 ? <p className="muted" id="pr-waste-none">{t('pr.wasteNone')}</p> : (
          <div className="wrap"><table className="stack" id="pr-waste-stock">
            <thead><tr><th>{t('pr.sumItem')}</th><th>{t('pr.warehouse')}</th><th className="num">{t('pr.wasteInStock')}</th><th className="num">{t('pr.sumValue')}</th><th>{t('pr.wasteFromRun')}</th><th /></tr></thead>
            <tbody>{list.data.stock.map((r) => (
              <tr key={`${r.itemId}-${r.warehouseId}`}>
                <td data-label={t('pr.sumItem')}>{local(r.itemName, r.itemNameAr)}<div className="muted small" dir="ltr">{r.sku}</div></td>
                <td data-label={t('pr.warehouse')}>{local(r.warehouseName, r.warehouseNameAr)}</td>
                <td data-label={t('pr.wasteInStock')} className="num" dir="ltr">{r.qty} {r.unit ?? ''}</td>
                <td data-label={t('pr.sumValue')} className="num" dir="ltr">{fmt(r.value)}</td>
                <td data-label={t('pr.wasteFromRun')} dir="ltr">{r.lastOrder ?? '—'}{r.lastDate && <div className="muted small">{r.lastDate}</div>}</td>
                <td><button type="button" className="b pr-waste-pick" onClick={() => pick(r)}>{t('pr.wasteNotUsable')}</button></td>
              </tr>))}</tbody></table></div>)}
      </div>

      {open && (
        <form className="card" id="pr-waste-form" onSubmit={save} style={{ marginTop: 12 }}>
          <h2 style={{ margin: 0 }}>{t('pr.wasteFormTitle', { item: local(open.itemName, open.itemNameAr) })}</h2>
          <p className="muted small">{t('pr.wasteFormNote', { qty: open.qty, unit: open.unit ?? '' })}</p>
          <div className="small" style={{ marginBottom: 4 }}>{t('pr.wasteWhat')}</div>
          <div className="seg" role="radiogroup" style={{ marginBottom: 6 }}>
            {ACTIONS.map((a) => <button type="button" key={a} id={`pr-waste-${a}`} role="radio" aria-checked={action === a} className={action === a ? 'on' : ''} onClick={() => setAction(a)}>{t(`pr.waste.${a}` as Key)}</button>)}
          </div>
          <p className="muted small" id="pr-waste-hint">{t(`pr.waste.${action}Hint` as Key)}</p>
          <div className="grid2">
            <label className="f">{t('pr.wasteQty')}<input id="pr-waste-qty" inputMode="decimal" dir="ltr" value={quantity} onChange={(e) => setQuantity(e.target.value)} /></label>
            <label className="f">{t('pr.wasteDate')}<input id="pr-waste-date" type="date" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} /></label>
          </div>
          {action === 'sell' && (
            <label className="f">{t('pr.wasteBuyer')}
              <select id="pr-waste-buyer" value={buyer} onChange={(e) => setBuyer(e.target.value)}>
                <option value="">{t('pr.wasteChooseBuyer')}</option>
                {(customers.data ?? []).map((c) => <option key={c.id} value={c.id}>{local(c.name, c.nameAr)}</option>)}
              </select></label>)}
          <label className="f">{t('pr.wasteReason')}<input id="pr-waste-reason" maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
          <div className="small mut" style={{ margin: '6px 0 4px' }}>{t('pr.wasteEntry')}</div>
          <div className="wrap"><table className="mini" id="pr-waste-entry">
            <thead><tr><th>{t('journal.account')}</th><th className="num">{t('debit')}</th><th className="num">{t('credit')}</th></tr></thead>
            <tbody><tr><td>{debitName}</td><td className="num" dir="ltr">{fmt(cost)}</td><td /></tr>
              <tr><td>{t('pr.acInventory')}</td><td /><td className="num" dir="ltr">{fmt(cost)}</td></tr></tbody></table></div>
          {action === 'sell' && <p className="muted small">{t('pr.wasteSellInvoice')}</p>}
          {msg.bad && <div className="notice bad" role="alert">{msg.bad}</div>}
          <div className="actions" style={{ marginTop: 8 }}>
            <button className="b primary" id="pr-waste-save" disabled={busy || !(num(quantity) > 0) || (action === 'sell' && !buyer)}>{t('pr.wasteRecord')}</button>
            <button type="button" className="b" id="pr-waste-close" onClick={() => { setOpen(null); setMsg({}); }}>{t('cancel')}</button>
          </div>
        </form>)}

      <div className="card" style={{ marginTop: 12 }}>
        <h2 style={{ margin: 0 }}>{t('pr.wasteHistory')}</h2>
        {list.data.history.length === 0 ? <p className="muted" id="pr-waste-nohist">{t('pr.wasteNoHistory')}</p> : (
          <div className="wrap"><table className="stack" id="pr-waste-history">
            <thead><tr><th>{t('pr.wasteDate')}</th><th>{t('pr.wasteAction')}</th><th>{t('pr.sumItem')}</th><th className="num">{t('pr.wasteQty')}</th><th className="num">{t('pr.sumValue')}</th><th>{t('pr.wasteNoteNo')}</th></tr></thead>
            <tbody>{list.data.history.map((h) => (
              <tr key={h.id}>
                <td data-label={t('pr.wasteDate')} dir="ltr">{h.date}</td>
                <td data-label={t('pr.wasteAction')}>{t(`pr.wasteDid.${h.action}` as Key)}{h.contactName && <div className="muted small">{local(h.contactName, h.contactNameAr)}</div>}{h.reason && <div className="muted small">{h.reason}</div>}</td>
                <td data-label={t('pr.sumItem')}>{local(h.itemName, h.itemNameAr)}</td>
                <td data-label={t('pr.wasteQty')} className="num" dir="ltr">{h.qty} {h.unit ?? ''}</td>
                <td data-label={t('pr.sumValue')} className="num" dir="ltr">{fmt(h.value)}</td>
                <td data-label={t('pr.wasteNoteNo')} dir="ltr">{h.noteNumber}</td>
              </tr>))}</tbody></table></div>)}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ monthly summary
interface SumMade extends Named { itemId: string; sku: string; qty: string; value: string; orders: number; unitCost: string | null }
interface SumMat extends Named { itemId: string; sku: string; planned: string; used: string; value: string; difference: string }
interface Summary {
  month: string; from: string; to: string;
  totals: { orders: number; material: string; conversion: string; finished: string; loss: string; excess: string; abnormalScrap: string; recovered: string; scrapQty: string; goodQty: string; yieldPct: string | null };
  made: SumMade[]; materials: SumMat[]; costs: { kind: string; amount: string }[]; kept: (Named & { itemId: string; qty: string; value: string })[];
  waste: (Named & { action: Action; itemId: string; qty: string; value: string })[];
  wasteTotals: { disposed: string; scrapped: string; sold: string }; stillReusable: { value: string; items: number };
  inventory: { stockOut: string; stockIn: string; change: string; ledgerMovement: string; conversion: string; lossWrittenOff: string; agrees: boolean };
  wastage: { fromRuns: string; disposedScrapped: string; books: string; other: string };
}

export function MonthlySummary({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const local = useLocalName();
  const base = `/api/companies/${books.company.id}/production`;
  const [month, setMonth] = useState('');
  const r = useApi<Summary>(`${base}/summary${month ? `?month=${month}` : ''}`);
  if (r.error) return <ErrorNote error={r.error} onRetry={r.reload} />;
  const d = r.data;
  const shown = month || d?.month || '';
  return (
    <div id="pr-summary-page">
      <div className="card">
        <div className="actions" style={{ marginBottom: 4 }}>
          <h2 style={{ margin: 0 }}>{t('pr.sumTitle')}</h2><span className="spacer" />
          <label className="f">{t('pr.sumMonth')}<input id="pr-sum-month" type="month" value={shown} onChange={(e) => e.target.value && setMonth(e.target.value)} /></label>
        </div>
        <p className="muted" id="pr-sum-note">{t('pr.sumNote')}</p>
        {!d ? <Loading /> : d.totals.orders === 0 && d.waste.length === 0 ? <p className="muted" id="pr-sum-empty">{t('pr.sumEmpty')}</p> : (
          <div className="stats">
            <div className="stat"><b dir="ltr" id="pr-sum-orders">{d.totals.orders}</b><span>{t('pr.sumOrders')}</span></div>
            <div className="stat"><b dir="ltr">{fmt(d.totals.finished)}</b><span>{t('pr.sumFinished')}</span></div>
            <div className="stat"><b dir="ltr">{fmt(d.totals.material)}</b><span>{t('pr.sumMaterial')}</span></div>
            <div className="stat"><b dir="ltr">{fmt(d.totals.loss)}</b><span>{t('pr.sumLoss')}</span></div>
            <div className="stat"><b dir="ltr" id="pr-sum-yield">{d.totals.yieldPct === null ? '—' : `${d.totals.yieldPct}%`}</b><span>{t('pr.sumYield')}</span></div>
          </div>)}
      </div>

      {d && (d.totals.orders > 0 || d.waste.length > 0) && <>
        {d.made.length > 0 && <div className="card" style={{ marginTop: 12 }}>
          <h3 style={{ margin: 0 }}>{t('pr.sumMade')}</h3>
          <div className="wrap"><table className="stack" id="pr-sum-made">
            <thead><tr><th>{t('pr.sumItem')}</th><th className="num">{t('pr.sumQty')}</th><th className="num">{t('pr.sumValue')}</th><th className="num">{t('pr.sumUnitCost')}</th><th className="num">{t('pr.sumRuns')}</th></tr></thead>
            <tbody>{d.made.map((x) => (
              <tr key={x.itemId}><td data-label={t('pr.sumItem')}>{local(x.itemName, x.itemNameAr)}<div className="muted small" dir="ltr">{x.sku}</div></td>
                <td data-label={t('pr.sumQty')} className="num" dir="ltr">{x.qty} {x.unit ?? ''}</td><td data-label={t('pr.sumValue')} className="num" dir="ltr">{fmt(x.value)}</td>
                <td data-label={t('pr.sumUnitCost')} className="num" dir="ltr">{x.unitCost ? fmt(x.unitCost) : '—'}</td><td data-label={t('pr.sumRuns')} className="num" dir="ltr">{x.orders}</td></tr>))}</tbody></table></div>
        </div>}

        {d.materials.length > 0 && <div className="card" style={{ marginTop: 12 }}>
          <h3 style={{ margin: 0 }}>{t('pr.sumMaterials')}</h3>
          <p className="muted small">{t('pr.sumMaterialsNote')}</p>
          <div className="wrap"><table className="stack" id="pr-sum-materials">
            <thead><tr><th>{t('pr.sumItem')}</th><th className="num">{t('pr.sumPlanned')}</th><th className="num">{t('pr.sumUsed')}</th><th className="num">{t('pr.sumDifference')}</th><th className="num">{t('pr.sumValue')}</th></tr></thead>
            <tbody>{d.materials.map((x) => (
              <tr key={x.itemId}><td data-label={t('pr.sumItem')}>{local(x.itemName, x.itemNameAr)}<div className="muted small" dir="ltr">{x.sku}</div></td>
                <td data-label={t('pr.sumPlanned')} className="num" dir="ltr">{x.planned} {x.unit ?? ''}</td><td data-label={t('pr.sumUsed')} className="num" dir="ltr">{x.used} {x.unit ?? ''}</td>
                <td data-label={t('pr.sumDifference')} className="num" dir="ltr">{x.difference}</td><td data-label={t('pr.sumValue')} className="num" dir="ltr">{fmt(x.value)}</td></tr>))}</tbody></table></div>
        </div>}

        {d.costs.length > 0 && <div className="card" style={{ marginTop: 12 }}>
          <h3 style={{ margin: 0 }}>{t('pr.sumCosts')}</h3>
          <div className="wrap"><table className="mini" id="pr-sum-costs"><tbody>
            {d.costs.map((k) => <tr key={k.kind}><td>{t(`pr.kind.${k.kind}` as Key)}</td><td className="num" dir="ltr">{fmt(k.amount)}</td></tr>)}
            <tr className="total"><td>{t('pr.sumCostsTotal')}</td><td className="num" dir="ltr">{fmt(d.totals.conversion)}</td></tr></tbody></table></div>
        </div>}

        {(d.kept.length > 0 || d.waste.length > 0 || Number(d.stillReusable.value) > 0) && <div className="card" style={{ marginTop: 12 }}>
          <h3 style={{ margin: 0 }}>{t('pr.sumWaste')}</h3>
          {d.kept.length > 0 && <><div className="small mut" style={{ marginTop: 6 }}>{t('pr.sumKept')}</div>
            <div className="wrap"><table className="mini" id="pr-sum-kept"><tbody>{d.kept.map((k) => <tr key={k.itemId}><td>{local(k.itemName, k.itemNameAr)}</td><td className="num" dir="ltr">{k.qty} {k.unit ?? ''}</td><td className="num" dir="ltr">{fmt(k.value)}</td></tr>)}</tbody></table></div></>}
          {d.waste.length > 0 && <><div className="small mut" style={{ marginTop: 6 }}>{t('pr.sumActions')}</div>
            <div className="wrap"><table className="mini" id="pr-sum-actions"><tbody>{d.waste.map((k) => <tr key={`${k.action}-${k.itemId}`}><td>{t(`pr.wasteDid.${k.action}` as Key)}</td><td>{local(k.itemName, k.itemNameAr)}</td><td className="num" dir="ltr">{k.qty} {k.unit ?? ''}</td><td className="num" dir="ltr">{fmt(k.value)}</td></tr>)}</tbody></table></div></>}
          <p className="small" style={{ marginBottom: 0 }} id="pr-sum-still">{t('pr.sumStill', { value: fmt(d.stillReusable.value), items: String(d.stillReusable.items) })}</p>
        </div>}

        <div className="card" style={{ marginTop: 12 }}>
          <h3 style={{ margin: 0 }}>{t('pr.sumTie')}</h3>
          <div className="wrap"><table className="mini" id="pr-sum-tie"><tbody>
            <tr><td>{t('pr.sumStockOut')}</td><td className="num" dir="ltr">{fmt(d.inventory.stockOut)}</td></tr>
            <tr><td>{t('pr.sumStockIn')}</td><td className="num" dir="ltr">{fmt(d.inventory.stockIn)}</td></tr>
            <tr className="subtotal"><td>{t('pr.sumChange')}</td><td className="num" dir="ltr">{fmt(d.inventory.change)}</td></tr>
            <tr><td>{t('pr.sumLedger')}</td><td className="num" dir="ltr">{fmt(d.inventory.ledgerMovement)}</td></tr></tbody></table></div>
          <div className={`notice small ${d.inventory.agrees ? '' : 'warn'}`} id="pr-sum-agrees" style={{ marginTop: 8 }}>{d.inventory.agrees ? t('pr.sumAgrees') : t('pr.sumDiffers')}</div>
          <div className="small mut" style={{ marginTop: 8 }}>{t('pr.sumWastage')}</div>
          <div className="wrap"><table className="mini" id="pr-sum-wastage"><tbody>
            <tr><td>{t('pr.sumWastageRuns')}</td><td className="num" dir="ltr">{fmt(d.wastage.fromRuns)}</td></tr>
            <tr><td>{t('pr.sumWastageActions')}</td><td className="num" dir="ltr">{fmt(d.wastage.disposedScrapped)}</td></tr>
            {Number(d.wastage.other) !== 0 && <tr><td>{t('pr.sumWastageOther')}</td><td className="num" dir="ltr">{fmt(d.wastage.other)}</td></tr>}
            <tr className="total"><td>{t('pr.sumWastageBooks')}</td><td className="num" dir="ltr">{fmt(d.wastage.books)}</td></tr></tbody></table></div>
        </div>
      </>}
    </div>
  );
}
