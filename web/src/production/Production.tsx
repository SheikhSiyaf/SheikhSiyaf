// Production (step P1): formulas (what goes into one batch of an item) and production orders. An order works out the materials from its formula, shows what the
// warehouse holds, and "Complete production" takes the materials out at the warehouse average cost and puts the finished goods in at that cost.
// It needs Inventory (the materials and the finished goods are stock items) and nothing else.
import { useState, type FormEvent } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { ErrorNote, Loading, errorText } from '../ui.tsx';
import { fmt } from '../money.ts';
import { MonthlySummary, ReusableWaste } from './ProductionWaste.tsx';

interface Pick { items: { id: string; sku: string; name: string; nameAr: string | null; unit: string | null }[]; warehouses: { id: string; name: string; isDefault: boolean }[]; costCentres: { id: string; name: string }[];
  expenseAccounts: { id: string; code: string; name: string; nameAr: string | null }[]; suppliers: { id: string; name: string; nameAr: string | null }[] }
interface BomRow { id: string; name: string; itemId: string; itemName: string; unit: string | null; batchQty: string; status: string; lineCount: number }
interface BomLine { itemId: string; quantity: string; wastagePct: string; itemName?: string; unit?: string | null }
interface Bom { id: string; name: string; itemId: string; batchQty: string; normalScrapPct: string; trackLots: boolean; shelfLifeDays: number | null; notes: string | null; status: string; lines: BomLine[]; costSplit?: string; mainUnitPrice?: string | null; mainSharePct?: string | null; coProducts?: BomGrade[] }
interface BomGrade { itemId: string; unitPrice: string; sharePct: string }
interface OGrade { id: string; itemId: string; itemName: string; unit: string | null; warehouseName: string; unitPrice: string | null; sharePct: string | null; quantity: string; value: string | null }
interface OrderRow { id: string; number: string; bomName: string; itemName: string; unit: string | null; plannedQty: string; orderDate: string; status: string; goodQty: string | null; warehouseName: string }
interface OLine { id: string; itemId: string; itemName: string; unit: string | null; plannedQty: string; actualQty: string; value: string | null; available: string; short: boolean }
interface LotRow { lotNo: string; producedQty: string; usedQty?: string; expiryDate: string | null; producedDate?: string }
interface LotUse { id: string; lotNo: string; itemName: string; unit: string | null; qty: string; expiryDate: string | null; madeBy: string }
interface Order { plannedStart: string | null; plannedEnd: string | null; processorId: string | null; processorName: string | null; trackLots: boolean; shelfLifeDays: number | null; lot: LotRow | null; lots?: (LotRow & { itemName: string })[]; coProducts?: OGrade[]; mainValue?: string | null; costSplit?: string; lotUses: LotUse[]; id: string; number: string; bomId: string; bomName: string; itemId: string; itemName: string; unit: string | null; plannedQty: string; orderDate: string; warehouseId: string; outputWarehouseId: string;
  costCentreId: string | null; status: string; notes: string | null; completedDate: string | null; goodQty: string | null; scrapQty: string | null; materialValue: string | null; finishedValue: string | null;
  lossValue: string | null; recoveredValue: string | null; conversionValue: string | null; excessValue: string | null; abnormalScrapValue: string | null; normalScrapPct: string; anyShort: boolean; lines: OLine[]; costs: OCost[]; outputs: OOut[] }
interface OOut { id?: string; itemId: string; itemName?: string; unit?: string | null; warehouseId: string; warehouseName?: string; quantity: string; unitValue: string | null; value?: string | null }
interface OCost { billId?: string | null; billNumber?: string | null; kind: string; description: string | null; accountId: string; accountCode?: string; accountName?: string; poolAmount: string; normalCapacity: string | null; amount: string | null }
const COST_KINDS = ['labour', 'variable_overhead', 'fixed_overhead', 'depreciation', 'outside_processing'] as const;
interface ProcessorBill { id: string; number: string; issueDate: string; netTotal: string | null; left: string | null }
interface Avail { qty: string; canMake: boolean; maxQty: string; lines: { itemId: string; itemName: string; unit: string | null; needed: string; available: string; short: string }[] }
interface ReqLine { itemId: string; itemName: string; unit: string | null; warehouseName: string; needed: string; available: string; short: string; clash: boolean; orders: { id: string; number: string; needed: string }[] }
interface Reqs { orders: { id: string; number: string; itemName: string; plannedQty: string; plannedStart: string | null; plannedEnd: string | null }[]; lines: ReqLine[]; clashes: number; shortCount: number }
interface CalDay { date: string; clash: boolean; clashItems: string[]; orders: { id: string; number: string; itemName: string; plannedQty: string; plannedStart: string; plannedEnd: string | null; short: boolean }[] }
interface LotListRow { id: string; lotNo: string; itemName: string; unit: string | null; warehouseName: string; orderNumber: string; producedQty: string; usedQty: string; left: string; expiryDate: string | null; daysLeft: number | null }
const FIXED = ['fixed_overhead', 'depreciation'];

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
  return sub === 'pr-formulas' ? <Formulas books={books} /> : sub === 'pr-lots' ? <Lots books={books} /> : sub === 'pr-plan' ? <Plan books={books} /> : sub === 'pr-calendar' ? <Calendar books={books} /> : sub === 'pr-waste' ? <ReusableWaste books={books} /> : sub === 'pr-summary' ? <MonthlySummary books={books} /> : <Orders books={books} />;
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
  const { t, has } = useI18n();
  const isNew = id === 'new';
  const one = useApi<Order>(isNew ? `${base}/pick` : `/api/production-orders/${id}`);
  const { run, busy, note } = useAction();
  const [completing, setCompleting] = useState(false);
  const [actual, setActual] = useState<Record<string, string>>({});
  const [costRows, setCostRows] = useState<OCost[] | null>(null);
  const [outRows, setOutRows] = useState<OOut[] | null>(null);
  const [processorSel, setProcessorSel] = useState<string | null>(null);
  const [warn, setWarn] = useState('');
  const [avail, setAvail] = useState<Avail | string | null>(null);
  // the bills of the chosen processor, for the outside processing cost lines
  const procForBills = processorSel ?? (isNew ? '' : one.data?.processorId ?? '');
  const bills = useApi<ProcessorBill[]>(procForBills ? `${base}/processor-bills?processorId=${procForBills}${isNew ? '' : `&orderId=${id}`}` : null);
  if (one.error) return <ErrorNote error={one.error} onRetry={one.reload} />;
  if (!one.data) return <Loading />;
  const o = isNew ? null : one.data;
  const draft = !o || o.status === 'draft';
  // a role with its amounts hidden gets no cost lines at all: the screen then leaves the costs alone (it must never save an empty list over lines it cannot see)
  const costsHidden = !!o && (o.costs as unknown) === null;
  const processorId = processorSel ?? o?.processorId ?? '';
  const costs = costRows ?? o?.costs ?? [];
  const setCost = (i: number, patch: Partial<OCost>) => setCostRows(costs.map((c, n) => (n === i ? { ...c, ...patch } : c)));
  const costBody = () => costs.map((c) => ({ kind: c.kind, description: c.description || null, accountId: c.accountId, amount: c.poolAmount, normalCapacity: FIXED.includes(c.kind) ? c.normalCapacity : null, billId: c.kind === 'outside_processing' ? (c.billId || null) : null }));
  const outs = outRows ?? o?.outputs ?? [];
  const valuesHidden = (o?.outputs ?? []).some((x) => x.unitValue === null);   // a role that cannot see amounts: lines keep the estimate they have
  const setOut = (i: number, patch: Partial<OOut>) => setOutRows(outs.map((c, n) => (n === i ? { ...c, ...patch } : c)));
  const outBody = () => outs.map((r) => ({ id: r.id, itemId: r.itemId, quantity: r.quantity, unitValue: r.unitValue ?? '', warehouseId: r.warehouseId || null }));
  const defaultWh = pick.warehouses.find((w) => w.isDefault)?.id ?? pick.warehouses[0]?.id ?? '';
  const save = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const body = { bomId: val(e, 'bomId'), plannedQty: val(e, 'plannedQty'), orderDate: val(e, 'orderDate'), plannedStart: val(e, 'plannedStart') || null, plannedEnd: val(e, 'plannedEnd') || null, warehouseId: val(e, 'warehouseId') || null,
      outputWarehouseId: val(e, 'outputWarehouseId') || null, costCentreId: val(e, 'costCentreId') || null, notes: val(e, 'notes') || null, processorId: processorId || null, ...(costsHidden ? {} : { costs: costBody() }), outputs: outBody() };
    void run(() => api(isNew ? `${base}/orders` : `/api/production-orders/${id}`, { body }), t('pr.saved'), () => { onChange(); if (isNew) onClose(); else { setCostRows(null); setOutRows(null); one.reload(); } });
  };
  const complete = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const lines = o!.lines.filter((l) => actual[l.id] !== undefined && actual[l.id] !== l.actualQty).map((l) => ({ id: l.id, actualQty: actual[l.id] }));
    setWarn('');
    void run(async () => {
      const r = await api<{ expiredLots?: string[] }>(`/api/production-orders/${id}/complete`, { body: { date: val(e, 'date'), goodQty: val(e, 'goodQty') || '0', scrapQty: val(e, 'scrapQty') || '0', lines,
        lotNo: val(e, 'lotNo') || undefined, expiryDate: val(e, 'expiryDate') || null, coProducts: (o!.coProducts ?? []).map((k) => ({ id: k.id, quantity: val(e, `co-${k.id}`) || '0' })), ...(costsHidden ? {} : { costs: costBody() }), outputs: outBody() } });
      if (r.expiredLots?.length) setWarn(t('pr.expiredSkipped', { lots: r.expiredLots.join(', ') }));
    },
      t('pr.completedOk'), () => { setCompleting(false); setCostRows(null); setOutRows(null); onChange(); one.reload(); });
  };
  const cancel = () => void run(() => api(`/api/production-orders/${id}/cancel`, { body: {} }), t('pr.cancelledOk'), () => { onChange(); one.reload(); });
  return (
    <form className="card" id="pr-order-form" onSubmit={completing ? complete : save}>
      <h3>{o ? `${o.number} · ${t(`pr.st.${o.status}` as Key)}` : t('pr.newOrder')}</h3>
      {note}
      {warn && <div className="notice" id="pr-lot-warn" role="status">{warn}</div>}
      {o?.status === 'draft' && o.anyShort && <div className="notice bad" id="pr-short-note" role="alert">{t('pr.shortNote')}</div>}
      <fieldset disabled={!draft || busy || completing} style={{ border: 0, padding: 0, margin: 0 }}>
        <div className="grid2">
          <label className="f">{t('pr.formula')}<select name="bomId" defaultValue={o?.bomId ?? ''} required><option value="">—</option>
            {boms.map((b) => <option key={b.id} value={b.id}>{b.name} · {b.itemName}</option>)}</select></label>
          <label className="f">{t('pr.plannedQty')}<input name="plannedQty" inputMode="decimal" dir="ltr" defaultValue={o?.plannedQty ?? ''} required /></label>
          <label className="f">{t('pr.date')}<input name="orderDate" type="date" dir="ltr" defaultValue={o?.orderDate ?? today()} required /></label>
          <label className="f">{t('pr.plannedStart')}<input name="plannedStart" id="pr-planned-start" type="date" dir="ltr" defaultValue={o?.plannedStart ?? ''} /></label>
          <label className="f">{t('pr.plannedEnd')}<input name="plannedEnd" id="pr-planned-end" type="date" dir="ltr" defaultValue={o?.plannedEnd ?? ''} /></label>
          <label className="f">{t('pr.materialsFrom')}<select name="warehouseId" defaultValue={o?.warehouseId ?? defaultWh}>{pick.warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select></label>
          <label className="f">{t('pr.goodsTo')}<select name="outputWarehouseId" defaultValue={o?.outputWarehouseId ?? defaultWh}>{pick.warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select></label>
          <label className="f">{t('pr.costCentre')}<select name="costCentreId" defaultValue={o?.costCentreId ?? ''}><option value="">—</option>
            {pick.costCentres.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
          <label className="f">{t('pr.processor')}<select name="processorId" id="pr-processor" value={processorId} onChange={(e) => setProcessorSel(e.target.value)}><option value="">—</option>
            {pick.suppliers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
          <label className="f">{t('pr.notes')}<input name="notes" defaultValue={o?.notes ?? ''} /></label>
        </div>
      </fieldset>
      {(isNew || o?.status === 'draft') && (
        <div id="pr-check-box">
          <button type="button" className="ghost" id="pr-check" disabled={busy} onClick={() => {
            const f = document.getElementById('pr-order-form') as HTMLFormElement;
            const d = new FormData(f), bomId = String(d.get('bomId') ?? ''), q = String(d.get('plannedQty') ?? '');
            if (!bomId || !q) { setAvail('pick'); return; }
            const w = String(d.get('warehouseId') ?? '');
            api<Avail>(`${base}/availability?bomId=${bomId}&qty=${encodeURIComponent(q)}${w ? `&warehouseId=${w}` : ''}`).then(setAvail, (err) => setAvail(errorText(t, has, err)));
          }}>{t('pr.check')}</button>
          {avail === 'pick' && <p className="muted" id="pr-avail-note">{t('pr.checkPick')}</p>}
          {typeof avail === 'string' && avail !== 'pick' && <p className="bad" role="alert">{avail}</p>}
          {avail && typeof avail === 'object' && (
            <div id="pr-avail">
              <p className={avail.canMake ? 'ok' : 'bad'} id="pr-avail-note" role="status">{avail.canMake ? t('pr.checkOk') : t('pr.checkNo', { qty: avail.qty, max: avail.maxQty })}</p>
              <div className="wrap"><table className="stack"><thead><tr><th>{t('pr.material')}</th><th>{t('pr.needed')}</th><th>{t('pr.available')}</th><th>{t('pr.shortCol')}</th></tr></thead>
                <tbody>{avail.lines.map((l) => (<tr key={l.itemId} className={l.short !== '0.000' ? 'bad' : undefined}><td data-label={t('pr.material')}>{l.itemName}</td>
                  <td data-label={t('pr.needed')} dir="ltr">{l.needed} {l.unit ?? ''}</td><td data-label={t('pr.available')} dir="ltr">{l.available}</td><td data-label={t('pr.shortCol')} dir="ltr">{l.short}</td></tr>))}</tbody></table></div>
            </div>)}
        </div>)}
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
      {!costsHidden && (draft || (o?.costs.length ?? 0) > 0) && (
        <div id="pr-costs">
          <h4>{t('pr.costsTitle')}</h4>
          {draft && <p className="muted">{t('pr.costsHint')}</p>}
          {costs.length > 0 && (
            <div className="wrap"><table className="stack" id="pr-costs-table"><thead><tr><th>{t('pr.costKind')}</th><th>{t('pr.costDescription')}</th><th>{t('pr.costAccount')}</th><th>{t('pr.costAmount')}</th><th>{t('pr.normalCapacity')}</th>{o?.status === 'completed' && <th>{t('pr.absorbed')}</th>}{draft && <th />}</tr></thead>
              <tbody>{costs.map((c, i) => draft ? (
                <tr key={i}>
                  <td data-label={t('pr.costKind')}><select aria-label={t('pr.costKind')} className="pr-cost-kind" value={c.kind} disabled={busy} onChange={(e) => setCost(i, { kind: e.target.value })}>
                    {COST_KINDS.map((k) => <option key={k} value={k}>{t(`pr.kind.${k}` as Key)}</option>)}</select></td>
                  <td data-label={t('pr.costDescription')}><input aria-label={t('pr.costDescription')} className="pr-cost-desc" value={c.description ?? ''} disabled={busy} onChange={(e) => setCost(i, { description: e.target.value })} />
                    {c.kind === 'outside_processing' && (
                      <select aria-label={t('pr.costBill')} className="pr-cost-bill" value={c.billId ?? ''} disabled={busy} onChange={(e) => setCost(i, { billId: e.target.value || null })}>
                        <option value="">{processorId ? t('pr.costBillNone') : t('pr.costBillPickProcessor')}</option>
                        {(bills.data ?? []).map((b) => <option key={b.id} value={b.id}>{b.number}{b.left !== null ? ` · ${fmt(b.left)}` : ''}</option>)}</select>)}</td>
                  <td data-label={t('pr.costAccount')}><select aria-label={t('pr.costAccount')} className="pr-cost-account" value={c.accountId} disabled={busy} onChange={(e) => setCost(i, { accountId: e.target.value })} required><option value="">—</option>
                    {pick.expenseAccounts.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</select></td>
                  <td data-label={t('pr.costAmount')}><input aria-label={t('pr.costAmount')} className="pr-cost-amount" inputMode="decimal" dir="ltr" value={c.poolAmount} disabled={busy} onChange={(e) => setCost(i, { poolAmount: e.target.value })} required /></td>
                  <td data-label={t('pr.normalCapacity')}>{FIXED.includes(c.kind)
                    ? <input aria-label={t('pr.normalCapacity')} className="pr-cost-capacity" inputMode="decimal" dir="ltr" value={c.normalCapacity ?? ''} disabled={busy} onChange={(e) => setCost(i, { normalCapacity: e.target.value })} required /> : '—'}</td>
                  <td><button type="button" className="b small" disabled={busy} onClick={() => setCostRows(costs.filter((_, n) => n !== i))}>{t('pr.removeCost')}</button></td>
                </tr>) : (
                <tr key={i}>
                  <td data-label={t('pr.costKind')}>{t(`pr.kind.${c.kind}` as Key)}</td><td data-label={t('pr.costDescription')}>{c.description ?? '—'}{c.billNumber && <div className="muted small">{t('pr.costBill')}: {c.billNumber}</div>}</td>
                  <td data-label={t('pr.costAccount')}>{c.accountCode} · {c.accountName}</td><td data-label={t('pr.costAmount')} dir="ltr">{fmt(c.poolAmount)}</td>
                  <td data-label={t('pr.normalCapacity')} dir="ltr">{c.normalCapacity ?? '—'}</td>{o?.status === 'completed' && <td data-label={t('pr.absorbed')} dir="ltr">{c.amount === null ? '—' : fmt(c.amount)}</td>}
                </tr>))}</tbody></table></div>)}
          {draft && <button type="button" className="b" id="pr-add-cost" disabled={busy} onClick={() => setCostRows([...costs, { kind: 'labour', description: '', accountId: '', poolAmount: '', normalCapacity: '', amount: null }])}>{t('pr.addCost')}</button>}
        </div>)}
      {(draft || (o?.outputs.length ?? 0) > 0) && (
        <div id="pr-outputs">
          <h4>{t('pr.outputsTitle')}</h4>
          {draft && <p className="muted">{t('pr.outputsHint')}</p>}
          {outs.length > 0 && (
            <div className="wrap"><table className="stack" id="pr-outputs-table"><thead><tr><th>{t('pr.outputItem')}</th><th>{t('pr.outputQty')}</th>{!valuesHidden && <th>{t('pr.outputUnitValue')}</th>}<th>{t('pr.outputWarehouse')}</th>{o?.status === 'completed' && !valuesHidden && <th>{t('pr.outputValue')}</th>}{draft && <th />}</tr></thead>
              <tbody>{outs.map((r, i) => draft ? (
                <tr key={r.id ?? i}>
                  <td data-label={t('pr.outputItem')}><select aria-label={t('pr.outputItem')} className="pr-out-item" value={r.itemId} disabled={busy} onChange={(e) => setOut(i, { itemId: e.target.value })} required><option value="">—</option>
                    {pick.items.map((it) => <option key={it.id} value={it.id}>{it.name} ({it.sku})</option>)}</select></td>
                  <td data-label={t('pr.outputQty')}><input aria-label={t('pr.outputQty')} className="pr-out-qty" inputMode="decimal" dir="ltr" value={r.quantity} disabled={busy} onChange={(e) => setOut(i, { quantity: e.target.value })} required /></td>
                  {!valuesHidden && <td data-label={t('pr.outputUnitValue')}><input aria-label={t('pr.outputUnitValue')} className="pr-out-value" inputMode="decimal" dir="ltr" value={r.unitValue ?? ''} disabled={busy} onChange={(e) => setOut(i, { unitValue: e.target.value })} /></td>}
                  <td data-label={t('pr.outputWarehouse')}><select aria-label={t('pr.outputWarehouse')} className="pr-out-warehouse" value={r.warehouseId} disabled={busy} onChange={(e) => setOut(i, { warehouseId: e.target.value })}>
                    {pick.warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select></td>
                  <td><button type="button" className="b small" disabled={busy} onClick={() => setOutRows(outs.filter((_, n) => n !== i))}>{t('pr.removeOutput')}</button></td>
                </tr>) : (
                <tr key={r.id ?? i}>
                  <td data-label={t('pr.outputItem')}>{r.itemName}</td><td data-label={t('pr.outputQty')} dir="ltr">{r.quantity} {r.unit ?? ''}</td>
                  {!valuesHidden && <td data-label={t('pr.outputUnitValue')} dir="ltr">{r.unitValue === null ? '—' : fmt(r.unitValue)}</td>}
                  <td data-label={t('pr.outputWarehouse')}>{r.warehouseName}</td>{o?.status === 'completed' && !valuesHidden && <td data-label={t('pr.outputValue')} dir="ltr">{r.value ? fmt(r.value) : '—'}</td>}
                </tr>))}</tbody></table></div>)}
          {draft && <button type="button" className="b" id="pr-add-output" disabled={busy} onClick={() => setOutRows([...outs, { itemId: '', quantity: '', unitValue: '', warehouseId: o?.outputWarehouseId ?? defaultWh }])}>{t('pr.addOutput')}</button>}
        </div>)}
      {o?.status === 'completed' && (
        <table className="stack" id="pr-result"><tbody>
          <tr><td>{t('pr.good')}</td><td dir="ltr">{o.goodQty} {o.unit ?? ''}</td></tr><tr><td>{t('pr.scrap')}</td><td dir="ltr">{o.scrapQty} {o.unit ?? ''}</td></tr>
          <tr><td>{t('pr.materialValue')}</td><td dir="ltr">{o.materialValue === null ? '—' : fmt(o.materialValue)}</td></tr>
          <tr><td>{t('pr.conversionValue')}</td><td dir="ltr">{o.conversionValue === null ? '—' : fmt(o.conversionValue)}</td></tr>
          <tr><td>{t('pr.excessValue')}</td><td dir="ltr">{o.excessValue === null ? '—' : fmt(o.excessValue)}</td></tr>
          <tr><td>{t('pr.abnormalValue')}</td><td dir="ltr">{o.abnormalScrapValue === null ? '—' : fmt(o.abnormalScrapValue)}</td></tr>
          <tr><td>{t('pr.recoveredValue')}</td><td dir="ltr">{o.recoveredValue === null ? '—' : fmt(o.recoveredValue)}</td></tr>
          <tr><td>{t('pr.finishedValue')}</td><td dir="ltr">{o.finishedValue === null ? '—' : fmt(o.finishedValue)}</td></tr>
          <tr><td>{t('pr.lossValue')}</td><td dir="ltr">{o.lossValue === null ? '—' : fmt(o.lossValue)}</td></tr></tbody></table>)}
      {o && (o.coProducts ?? []).length > 0 && (
        <div id="pr-grades"><h4>{t('pr.grades')}</h4>
          <p className="muted small">{o.costSplit === 'value' ? t('pr.splitNote.value') : o.costSplit === 'percent' ? t('pr.splitNote.percent') : t('pr.splitNote.weight')}</p>
          <div className="wrap"><table className="stack"><thead><tr><th>{t('pr.item')}</th><th>{t('pr.good')}</th>{o.status === 'completed' && <th>{t('pr.gradeValue')}</th>}{o.status === 'completed' && <th>{t('pr.gradeUnitCost')}</th>}</tr></thead>
            <tbody>
              <tr><td data-label={t('pr.item')}>{o.itemName}</td><td data-label={t('pr.good')} dir="ltr">{o.status === 'completed' ? o.goodQty : '—'} {o.unit ?? ''}</td>
                {o.status === 'completed' && <td data-label={t('pr.gradeValue')} dir="ltr">{o.mainValue == null ? '—' : fmt(o.mainValue)}</td>}
                {o.status === 'completed' && <td data-label={t('pr.gradeUnitCost')} dir="ltr">{o.mainValue == null || !Number(o.goodQty) ? '—' : fmt(String(Math.round(Number(o.mainValue) / Number(o.goodQty) * 100) / 100))}</td>}</tr>
              {(o.coProducts ?? []).map((k) => (<tr key={k.id}><td data-label={t('pr.item')}>{k.itemName}</td><td data-label={t('pr.good')} dir="ltr">{o.status === 'completed' ? k.quantity : '—'} {k.unit ?? ''}</td>
                {o.status === 'completed' && <td data-label={t('pr.gradeValue')} dir="ltr">{k.value == null ? '—' : fmt(k.value)}</td>}
                {o.status === 'completed' && <td data-label={t('pr.gradeUnitCost')} dir="ltr">{k.value == null || !Number(k.quantity) ? '—' : fmt(String(Math.round(Number(k.value) / Number(k.quantity) * 100) / 100))}</td>}</tr>))}
            </tbody></table></div></div>)}
      {o?.status === 'completed' && (o.lots ?? (o.lot ? [{ ...o.lot, itemName: o.itemName }] : [])).length > 0 && (
        <div id="pr-lot"><h4>{t('pr.lotMade')}</h4>
          {(o.lots ?? (o.lot ? [{ ...o.lot, itemName: o.itemName }] : [])).map((l) => (
            <p dir="ltr" key={`${l.itemName}-${l.lotNo}`}>{(o.coProducts ?? []).length > 0 ? `${l.itemName} · ` : ''}{l.lotNo} · {l.producedQty} {o.unit ?? ''}{l.expiryDate ? ` · ${t('pr.lotExpiry')} ${l.expiryDate}` : ''}</p>))}</div>)}
      {o?.status === 'completed' && o.lotUses.length > 0 && (
        <div id="pr-lot-uses"><h4>{t('pr.lotsUsed')}</h4>
          <div className="wrap"><table className="stack"><thead><tr><th>{t('pr.material')}</th><th>{t('pr.lotNo')}</th><th>{t('pr.lotQty')}</th><th>{t('pr.lotExpiry')}</th></tr></thead>
            <tbody>{o.lotUses.map((u) => (<tr key={u.id}><td data-label={t('pr.material')}>{u.itemName}</td><td data-label={t('pr.lotNo')} dir="ltr">{u.lotNo}</td>
              <td data-label={t('pr.lotQty')} dir="ltr">{u.qty} {u.unit ?? ''}</td><td data-label={t('pr.lotExpiry')} dir="ltr">{u.expiryDate ?? '—'}</td></tr>))}</tbody></table></div></div>)}
      {completing && (
        <div className="grid2" id="pr-complete-box">
          <p className="muted" style={{ gridColumn: '1 / -1' }}>{t('pr.completeHint')}</p>
          <label className="f">{t('pr.completedOn')}<input name="date" type="date" dir="ltr" defaultValue={today()} required /></label>
          <label className="f">{t('pr.good')}<input name="goodQty" id="pr-good" inputMode="decimal" dir="ltr" defaultValue={o!.plannedQty} required /></label>
          <label className="f">{t('pr.scrap')}<input name="scrapQty" id="pr-scrap" inputMode="decimal" dir="ltr" defaultValue="0" /></label>
          {(o!.coProducts ?? []).map((k) => <label className="f" key={k.id}>{t('pr.goodOf', { item: k.itemName })}<input name={`co-${k.id}`} className="pr-co-qty" inputMode="decimal" dir="ltr" defaultValue="0" /></label>)}
          {o!.trackLots && <label className="f">{t('pr.lotNo')}<input name="lotNo" id="pr-lot-no" dir="ltr" placeholder={o!.number} aria-describedby="pr-lot-no-hint" /><span id="pr-lot-no-hint" className="muted small">{t('pr.lotNoHint')}</span></label>}
          {o!.trackLots && <label className="f">{t('pr.lotExpiry')}<input name="expiryDate" id="pr-lot-expiry" type="date" dir="ltr" /><span className="muted small">{o!.shelfLifeDays ? t('pr.lotExpiryHint', { days: String(o!.shelfLifeDays) }) : t('pr.lotExpiryNone')}</span></label>}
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
  const [trackSel, setTrackSel] = useState<boolean | null>(null);
  const [gradeRows, setGradeRows] = useState<BomGrade[] | null>(null);
  const [splitSel, setSplitSel] = useState<string | null>(null);
  if (one.error) return <ErrorNote error={one.error} onRetry={one.reload} />;
  if (!one.data) return <Loading />;
  const b = isNew ? null : one.data;
  const grades = gradeRows ?? b?.coProducts ?? [];
  const split = splitSel ?? b?.costSplit ?? 'weight';
  const setGrade = (i: number, patch: Partial<BomGrade>) => setGradeRows(grades.map((g, n) => (n === i ? { ...g, ...patch } : g)));
  const lines = rows ?? b?.lines ?? [{ itemId: '', quantity: '', wastagePct: '0' }];
  const track = trackSel ?? b?.trackLots ?? false;
  const setTrack = (v: boolean) => setTrackSel(v);
  const setLine = (i: number, patch: Partial<BomLine>) => setRows(lines.map((l, n) => (n === i ? { ...l, ...patch } : l)));
  const save = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const body = { name: val(e, 'name'), itemId: val(e, 'itemId'), batchQty: val(e, 'batchQty'), normalScrapPct: val(e, 'normalScrapPct') || '0', notes: val(e, 'notes') || null, status: val(e, 'status') || 'active', trackLots: track, shelfLifeDays: track ? val(e, 'shelfLifeDays') || null : null,
      lines: lines.map((l) => ({ itemId: l.itemId, quantity: l.quantity, wastagePct: l.wastagePct || '0' })),
      costSplit: grades.length ? split : 'weight', mainUnitPrice: grades.length && split === 'value' ? val(e, 'mainUnitPrice') || null : null, mainSharePct: grades.length && split === 'percent' ? val(e, 'mainSharePct') || null : null,
      coProducts: grades.map((g) => ({ itemId: g.itemId, unitPrice: split === 'value' ? g.unitPrice || null : null, sharePct: split === 'percent' ? g.sharePct || null : null })) };
    void run(() => api(isNew ? `${base}/boms` : `/api/boms/${id}`, { body }), t('pr.saved'), () => { onChange(); if (isNew) onClose(); else { setRows(null); setTrackSel(null); setGradeRows(null); setSplitSel(null); one.reload(); } });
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
          <label className="f">{t('pr.normalScrap')}<input name="normalScrapPct" id="pr-normal-scrap" inputMode="decimal" dir="ltr" defaultValue={b?.normalScrapPct ?? '0'} aria-describedby="pr-normal-scrap-hint" /></label>
          <label className="f">{t('pr.status')}<select name="status" defaultValue={b?.status ?? 'active'}><option value="active">{t('pr.fst.active')}</option><option value="archived">{t('pr.fst.archived')}</option></select></label>
          <label className="f">{t('pr.notes')}<input name="notes" defaultValue={b?.notes ?? ''} /></label>
          <label className="f"><span><input type="checkbox" id="pr-track-lots" checked={track} onChange={(e) => setTrack(e.target.checked)} /> {t('pr.trackLots')}</span></label>
          {track && <label className="f">{t('pr.shelfLife')}<input name="shelfLifeDays" id="pr-shelf-life" inputMode="numeric" dir="ltr" defaultValue={b?.shelfLifeDays ?? ''} aria-describedby="pr-shelf-hint" /><span id="pr-shelf-hint" className="muted small">{t('pr.shelfLifeHint')}</span></label>}
        </div>
        <p className="muted" id="pr-normal-scrap-hint">{t('pr.normalScrapHint')}</p>
        <h4>{t('pr.materials')}</h4>
        <div className="wrap"><table className="stack" id="pr-formula-lines"><thead><tr><th>{t('pr.material')}</th><th>{t('pr.qtyPerBatch')}</th><th>{t('pr.wastage')}</th><th /></tr></thead>
          <tbody>{lines.map((l, i) => (
            <tr key={i}><td data-label={t('pr.material')}><select aria-label={t('pr.material')} className="pr-line-item" value={l.itemId} onChange={(e) => setLine(i, { itemId: e.target.value })} required><option value="">—</option>
              {pick.items.map((it) => <option key={it.id} value={it.id}>{it.name} ({it.sku})</option>)}</select></td>
              <td data-label={t('pr.qtyPerBatch')}><input aria-label={t('pr.qtyPerBatch')} className="pr-line-qty" inputMode="decimal" dir="ltr" value={l.quantity} onChange={(e) => setLine(i, { quantity: e.target.value })} required /></td>
              <td data-label={t('pr.wastage')}><input aria-label={t('pr.wastage')} className="pr-line-waste" inputMode="decimal" dir="ltr" value={l.wastagePct} onChange={(e) => setLine(i, { wastagePct: e.target.value })} /></td>
              <td><button type="button" className="b small" onClick={() => setRows(lines.filter((_, n) => n !== i))} disabled={lines.length === 1}>{t('pr.removeLine')}</button></td></tr>))}</tbody></table></div>
        <button type="button" className="b" id="pr-add-line" onClick={() => setRows([...lines, { itemId: '', quantity: '', wastagePct: '0' }])}>{t('pr.addMaterial')}</button>
        <h4>{t('pr.otherGrades')}</h4>
        <p className="muted small" id="pr-grades-hint">{t('pr.otherGradesHint')}</p>
        {grades.length > 0 && (
          <div className="grid2">
            <label className="f">{t('pr.splitBy')}<select id="pr-split" value={split} onChange={(e) => setSplitSel(e.target.value)}>
              <option value="weight">{t('pr.split.weight')}</option><option value="value">{t('pr.split.value')}</option><option value="percent">{t('pr.split.percent')}</option></select></label>
            {split === 'value' && <label className="f">{t('pr.mainPrice')}<input name="mainUnitPrice" id="pr-main-price" inputMode="decimal" dir="ltr" defaultValue={b?.mainUnitPrice ?? ''} /></label>}
            {split === 'percent' && <label className="f">{t('pr.mainShare')}<input name="mainSharePct" id="pr-main-share" inputMode="decimal" dir="ltr" defaultValue={b?.mainSharePct ?? ''} /></label>}
          </div>)}
        {grades.length > 0 && (
          <div className="wrap"><table className="stack" id="pr-grade-lines"><thead><tr><th>{t('pr.item')}</th>{split === 'value' && <th>{t('pr.gradePrice')}</th>}{split === 'percent' && <th>{t('pr.gradeShare')}</th>}<th /></tr></thead>
            <tbody>{grades.map((g, i) => (
              <tr key={i}><td data-label={t('pr.item')}><select aria-label={t('pr.item')} className="pr-grade-item" value={g.itemId} onChange={(e) => setGrade(i, { itemId: e.target.value })} required><option value="">—</option>
                {pick.items.map((it) => <option key={it.id} value={it.id}>{it.name} ({it.sku})</option>)}</select></td>
                {split === 'value' && <td data-label={t('pr.gradePrice')}><input aria-label={t('pr.gradePrice')} className="pr-grade-price" inputMode="decimal" dir="ltr" value={g.unitPrice ?? ''} onChange={(e) => setGrade(i, { unitPrice: e.target.value })} /></td>}
                {split === 'percent' && <td data-label={t('pr.gradeShare')}><input aria-label={t('pr.gradeShare')} className="pr-grade-share" inputMode="decimal" dir="ltr" value={g.sharePct ?? ''} onChange={(e) => setGrade(i, { sharePct: e.target.value })} /></td>}
                <td><button type="button" className="b small" onClick={() => setGradeRows(grades.filter((_, n) => n !== i))}>{t('pr.removeLine')}</button></td></tr>))}</tbody></table></div>)}
        <button type="button" className="b" id="pr-add-grade" onClick={() => setGradeRows([...grades, { itemId: '', unitPrice: '', sharePct: '' }])}>{t('pr.addGrade')}</button>
      </fieldset>
      <div className="actions">
        <button className="b p" id="pr-formula-save" disabled={busy}>{t('save')}</button>
        <button type="button" className="b" onClick={onClose}>{t('pr.close')}</button>
      </div>
    </form>
  );
}

// ------------------------------------------------------------------ lots (P4): what production made, with expiry dates
function Lots({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const base = `/api/companies/${books.company.id}/production`;
  const [days, setDays] = useState('');
  const list = useApi<LotListRow[]>(`${base}/lots${/^\d{1,5}$/.test(days) ? `?days=${days}` : ''}`);
  if (list.error) return <ErrorNote error={list.error} onRetry={list.reload} />;
  if (!list.data) return <Loading />;
  return (
    <div className="card" id="pr-lots-card">
      <h2 style={{ margin: 0 }}>{t('pr.lotsTitle')}</h2>
      <p className="muted" id="pr-lots-note">{t('pr.lotsNote')}</p>
      <label className="f">{t('pr.lotsDays')}<input id="pr-lots-days" inputMode="numeric" dir="ltr" value={days} onChange={(e) => setDays(e.target.value)} placeholder={t('pr.lotsAll')} /></label>
      {list.data.length === 0 ? <p className="muted" id="pr-no-lots">{t('pr.noLots')}</p> : (
        <div className="wrap"><table className="stack" id="pr-lots"><thead><tr><th>{t('pr.lotNo')}</th><th>{t('pr.item')}</th><th>{t('pr.lotProduced')}</th><th>{t('pr.lotUsedCol')}</th><th>{t('pr.lotLeft')}</th><th>{t('pr.lotExpiry')}</th><th>{t('pr.warehouse')}</th></tr></thead>
          <tbody>{list.data.map((l) => (
            <tr key={l.id} className={l.daysLeft !== null && l.daysLeft < 0 && Number(l.left) > 0 ? 'bad' : undefined}>
              <td data-label={t('pr.lotNo')} dir="ltr">{l.lotNo}<div className="muted small">{l.orderNumber}</div></td><td data-label={t('pr.item')}>{l.itemName}</td>
              <td data-label={t('pr.lotProduced')} dir="ltr">{l.producedQty} {l.unit ?? ''}</td><td data-label={t('pr.lotUsedCol')} dir="ltr">{l.usedQty}</td><td data-label={t('pr.lotLeft')} dir="ltr">{l.left}</td>
              <td data-label={t('pr.lotExpiry')} dir="ltr">{l.expiryDate ?? '—'}{l.daysLeft !== null && <div className="muted small">{l.daysLeft < 0 ? t('pr.lotExpired') : t('pr.lotDaysLeft', { days: String(l.daysLeft) })}</div>}</td>
              <td data-label={t('pr.warehouse')}>{l.warehouseName}</td></tr>))}</tbody></table></div>)}
    </div>
  );
}

// ------------------------------------------------------------------ planning (P5): materials needed together, and the calendar
function Plan({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const base = `/api/companies/${books.company.id}/production`;
  const list = useApi<Order[]>(`${base}/orders`);
  const [off, setOff] = useState<Set<string>>(new Set());          // drafts that are not ticked; all are ticked to begin with
  const drafts = (list.data ?? []).filter((o) => o.status === 'draft');
  const chosen = drafts.filter((o) => !off.has(o.id)).map((o) => o.id);
  const req = useApi<Reqs>(chosen.length ? `${base}/requirements?orderIds=${chosen.join(',')}` : null);
  if (list.error) return <ErrorNote error={list.error} onRetry={list.reload} />;
  if (!list.data) return <Loading />;
  return (
    <div className="card" id="pr-plan-card">
      <h2 style={{ margin: 0 }}>{t('pr.planTitle')}</h2>
      <p className="muted">{t('pr.planNote')}</p>
      {drafts.length === 0 ? <p className="muted" id="pr-plan-none">{t('pr.planNone')}</p> : (
        <div className="wrap"><table className="stack" id="pr-plan-orders"><thead><tr><th></th><th>{t('pr.number')}</th><th>{t('pr.item')}</th><th>{t('pr.planned')}</th><th>{t('pr.plannedStart')}</th></tr></thead>
          <tbody>{drafts.map((o) => (
            <tr key={o.id}><td><input type="checkbox" aria-label={o.number} className="pr-plan-pick" checked={!off.has(o.id)} onChange={(e) => setOff((p) => { const n = new Set(p); if (e.target.checked) n.delete(o.id); else n.add(o.id); return n; })} /></td>
              <td data-label={t('pr.number')}>{o.number}</td><td data-label={t('pr.item')}>{o.itemName}</td><td data-label={t('pr.planned')} dir="ltr">{o.plannedQty} {o.unit ?? ''}</td>
              <td data-label={t('pr.plannedStart')} dir="ltr">{o.plannedStart ?? '—'}</td></tr>))}</tbody></table></div>)}
      {drafts.length > 0 && chosen.length === 0 && <p className="muted" id="pr-plan-pick-note">{t('pr.planPick')}</p>}
      {req.error && <ErrorNote error={req.error} onRetry={req.reload} />}
      {req.data && (
        <div id="pr-req">
          <h3>{t('pr.reqTitle')}</h3>
          {req.data.clashes > 0 && <div className="notice" id="pr-req-clash" role="alert">{req.data.lines.filter((l) => l.clash).map((l) => t('pr.clashWarn', { item: l.itemName })).join(' ')}</div>}
          <div className="wrap"><table className="stack" id="pr-req-table"><thead><tr><th>{t('pr.material')}</th><th>{t('pr.warehouse')}</th><th>{t('pr.needed')}</th><th>{t('pr.available')}</th><th>{t('pr.shortCol')}</th><th>{t('pr.ordersCol')}</th></tr></thead>
            <tbody>{req.data.lines.map((l) => (
              <tr key={`${l.itemId}${l.warehouseName}`} className={l.short !== '0.000' ? 'bad' : undefined}>
                <td data-label={t('pr.material')}>{l.itemName}</td><td data-label={t('pr.warehouse')}>{l.warehouseName}</td>
                <td data-label={t('pr.needed')} dir="ltr">{l.needed} {l.unit ?? ''}</td><td data-label={t('pr.available')} dir="ltr">{l.available}</td><td data-label={t('pr.shortCol')} dir="ltr">{l.short}</td>
                <td data-label={t('pr.ordersCol')} dir="ltr">{l.orders.map((o) => o.number).join(', ')}</td></tr>))}</tbody></table></div>
          <button type="button" className="ghost" id="pr-print" onClick={() => window.print()}>{t('pr.print')}</button>
        </div>)}
    </div>
  );
}

function Calendar({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const base = `/api/companies/${books.company.id}/production`;
  const [month, setMonth] = useState(today().slice(0, 7));
  const cal = useApi<{ days: CalDay[] }>(/^\d{4}-(0[1-9]|1[0-2])$/.test(month) ? `${base}/calendar?month=${month}` : null);
  return (
    <div className="card" id="pr-cal-card">
      <h2 style={{ margin: 0 }}>{t('pr.calTitle')}</h2>
      <label className="f">{t('pr.calMonth')}<input type="month" id="pr-cal-month" dir="ltr" value={month} onChange={(e) => setMonth(e.target.value)} /></label>
      {cal.error && <ErrorNote error={cal.error} onRetry={cal.reload} />}
      {!cal.error && !cal.data && <Loading />}
      {cal.data && (cal.data.days.length === 0 ? <p className="muted" id="pr-cal-none">{t('pr.calNone')}</p> : (
        <div id="pr-cal">{cal.data.days.map((d) => (
          <section key={d.date} className="pr-cal-day" data-date={d.date}>
            <h4 dir="ltr">{d.date}</h4>
            {d.clash && <div className="notice" role="alert">{t('pr.calClash', { items: d.clashItems.join(', ') })}</div>}
            <ul>{d.orders.map((o) => (<li key={o.id} className={o.short ? 'bad' : undefined}><span dir="ltr">{o.number}</span> · {o.itemName} · <span dir="ltr">{o.plannedQty}</span>
              {o.plannedEnd && <div className="muted small" dir="ltr">{o.plannedStart} → {o.plannedEnd}</div>}{o.short && <div className="muted small">{t('pr.calShort')}</div>}</li>))}</ul>
          </section>))}</div>))}
    </div>
  );
}
