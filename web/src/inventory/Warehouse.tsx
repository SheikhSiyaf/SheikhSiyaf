// The warehouse counter: goods in and goods out the way a till works. Scan a barcode (or type the item code and
// press Enter; "5*code" adds five), tap tiles, change quantities in the basket, then one button records and posts
// the goods received or delivery note. After goods in, labels can be printed for everything received.
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, useLocalName } from '../i18n.tsx';
import { fmt, fromMinor, isAmount, normalise, toMinor } from '../money.ts';
import { today } from '../router.ts';
import { ErrorNote, Loading, errorText } from '../ui.tsx';
import { useGo, type Contact } from '../sales/common.tsx';
import { isLocked } from '../books/Workspace.tsx';
import { issueCost, milliToString, quantityToMilli, receivedValue } from '../../../src/books/inventory.ts';
import { cleanBarcode } from '../../../src/books/barcode.ts';
import { accessTo } from '../../../src/books/modules.ts';
import { CameraScan, canScanWithCamera, usePrintLabels, type LabelItem } from './Barcode.tsx';
import { qty, type Item, type StockModule } from './Inventory.tsx';
import { useWarehouses } from './StockDepth.tsx';
import { TruckBlock, noTruck, truckBody, truckPartial, type TruckValue } from './TruckBlock.tsx';
import { printGatePass, printNote } from '../print/Attachments.tsx';

const DEMO = import.meta.env.VITE_DEMO === '1';

type Way = 'in' | 'out';
interface Line { itemId: string; quantity: string; unitCost: string; price: string }
interface Done { id: string; number: string; totalValue: string; way: Way; labels: { item: LabelItem; copies: number }[]; doc?: { id: string; number: string | null; total?: string; paid?: boolean }; gateVisitId?: string | null; waste?: boolean }

const milli = (q: string): bigint | null => { try { return quantityToMilli(q.trim()); } catch { return null; } };
const stockMilli = (q: string) => { const [w, f = ''] = q.split('.'); return BigInt(w!) * 1000n + BigInt(f.padEnd(3, '0').slice(0, 3)); };
/** The quantity one up or one down (never below nothing): "2.5" + 1 = "3.5". */
const plus = (q: string, d: number) => { const n = (milli(q) ?? 0n) + BigInt(d) * 1000n; return n <= 0n ? '0' : qty(milliToString(n)); };

export function WarehouseDesk({ books, mod = 'Inventory' }: { books: CompanyBooks; mod?: StockModule }) {
  const { t, has } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const printLabels = usePrintLabels(books);
  const items = useApi<(Item & { barcode: string })[]>(`/api/companies/${books.company.id}/items`);
  const suppliers = useApi<Contact[]>(`/api/companies/${books.company.id}/contacts?role=supplier`);
  const customers = useApi<Contact[]>(`/api/companies/${books.company.id}/contacts?role=customer`);
  const [way, setWay] = useState<Way>('in');
  const [basket, setBasket] = useState<Line[]>([]);
  const [scan, setScan] = useState('');
  const [find, setFind] = useState('');
  const [contactId, setContactId] = useState('');
  const whs = useWarehouses(books, DEMO || mod !== 'Inventory');
  const [whId, setWhId] = useState('');
  const activeWh = (whs.data ?? []).filter((x) => x.status === 'active');
  // A customer on a price list gets their own prices (live software only).
  const own = useApi<{ id: string; price: string | null; fromPriceList: boolean }[]>(!DEMO && mod === 'Inventory' && way === 'out' && contactId ? `/api/companies/${books.company.id}/items-priced?contactId=${contactId}` : null);
  const ownPrice = useMemo(() => new Map((own.data ?? []).filter((x) => x.fromPriceList && x.price).map((x) => [x.id, x.price!])), [own.data]);
  const [reference, setReference] = useState('');
  // At a restaurant, goods out is waste: it needs a reason and is charged to Food waste (db/migrations/0183), not cost of sales.
  const [reason, setReason] = useState('');
  const [date, setDate] = useState(today());
  const [camera, setCamera] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ bad?: string; unknown?: string; added?: string }>({});
  const [done, setDone] = useState<Done>();
  const [newName, setNewName] = useState('');
  // Joined to sales and purchases: goods out with the customer's invoice (paid now or on account), goods in with the supplier's bill.
  // At a restaurant counter the supplier's bill is how materials arrive, so a cashier who may make bills has it on from the start (they can switch it off for a delivery with no bill).
  const [link, setLink] = useState(mod === 'Restaurant' && Boolean(books.access?.posMode));
  const [paidTo, setPaidTo] = useState('');
  const [method, setMethod] = useState<'cash' | 'card'>('cash');
  const [poId, setPoId] = useState('');
  const [truck, setTruck] = useState<TruckValue>(noTruck);
  const [printing, setPrinting] = useState(false);
  // A title whose amounts are hidden (a storekeeper) gets quantities only: the server nulls every money field, so the desk never reads one.
  const hidden = Boolean(books.access?.limits?.hideAmounts?.includes(mod));
  // Goods out with the customer's invoice is the Inventory desk's (a restaurant's goods out is wastage); goods in with the supplier's bill is the Inventory desk's and the restaurant's materials desk's.
  const canLink = way === 'out' ? mod === 'Inventory' && accessTo(books.access?.permissions, 'Sales') === 'edit' : accessTo(books.access?.permissions, 'Purchases') === 'edit';
  const linked = link && canLink;
  const orders = useApi<{ id: string; number: string; date: string; total: string }[]>(linked && way === 'in' && contactId ? `/api/companies/${books.company.id}/counter/orders?contactId=${contactId}` : null);
  const banks = books.accounts.filter((a) => a.isBank);
  const scanBox = useRef<HTMLInputElement>(null);
  useEffect(() => { scanBox.current?.focus(); }, [way]);

  const active = useMemo(() => (items.data ?? []).filter((i) => i.status === 'active'), [items.data]);
  const byId = useMemo(() => new Map(active.map((i) => [i.id, i])), [active]);
  const unitCostOf = (i: Item) => (i.averageCost && toMinor(i.averageCost) > 0n ? i.averageCost : '');

  const add = (i: Item, n = 1) => {
    setDone(undefined);
    setBasket((b) => {
      const at = b.findIndex((l) => l.itemId === i.id);
      if (at < 0) return [{ itemId: i.id, quantity: String(n), unitCost: unitCostOf(i), price: ownPrice.get(i.id) ?? (i.salePrice && toMinor(i.salePrice) > 0n ? i.salePrice : '') }, ...b];
      return b.map((l, k) => (k === at ? { ...l, quantity: plus(l.quantity, n) } : l));
    });
    setMsg({ added: local(i.name, i.nameAr) });
  };
  const setLine = (id: string, p: Partial<Line>) => setBasket((b) => b.map((l) => (l.itemId === id ? { ...l, ...p } : l)));
  const remove = (id: string) => setBasket((b) => b.filter((l) => l.itemId !== id));

  /** A scan or a typed code: "5*4006381333931" adds five. Looks in the list first, then asks the server. */
  const onScan = async (raw: string) => {
    const m = /^\s*(\d{1,4})\s*[*xX×]\s*(.+)$/.exec(raw);
    const n = m ? Math.max(1, Number(m[1])) : 1;
    const code = cleanBarcode(m ? m[2] : raw);
    setScan('');
    if (!code) return;
    const hit = active.find((i) => i.barcode === code) ?? active.find((i) => i.sku.toLowerCase() === code.toLowerCase());
    if (hit) { add(hit, n); return; }
    try {
      const r = await api<{ item: (Item & { barcode: string }) | null }>(`/api/companies/${books.company.id}/items/by-code?code=${encodeURIComponent(code)}`);
      if (r.item) { add(r.item, n); items.reload(); return; }
    } catch { /* shown below as not found */ }
    setMsg({ unknown: code }); setNewName('');
  };

  /** A code nobody knows yet, on goods in: make the item with this barcode, then add it. */
  const createUnknown = async () => {
    if (!msg.unknown || !newName.trim()) return;
    setBusy(true);
    try {
      const sku = msg.unknown.slice(0, 24).toUpperCase();
      const r = await api<{ id: string }>(`/api/companies/${books.company.id}/items`, { body: { sku, barcode: msg.unknown, name: newName.trim(), unit: 'pcs' } });
      const i = await api<Item & { barcode: string }>(`/api/items/${r.id}`);
      items.reload(); add(i);
    } catch (e) { setMsg({ bad: errorText(t, has, e) }); } finally { setBusy(false); scanBox.current?.focus(); }
  };

  const rows = basket.map((l) => {
    const i = byId.get(l.itemId);
    const q = milli(l.quantity);
    const costOk = way === 'out' || isAmount(l.unitCost);
    const value = !i || q === null ? null : way === 'in' ? (costOk ? receivedValue(q, toMinor(normalise(l.unitCost))) : null) : (q <= stockMilli(i.qtyOnHand) ? (i.valueOnHand ? issueCost(stockMilli(i.qtyOnHand), toMinor(i.valueOnHand), q) : null) : null);
    const short = way === 'out' && i !== undefined && q !== null && q > stockMilli(i.qtyOnHand);
    const priceOk = !(linked && way === 'out') || (isAmount(l.price) && toMinor(normalise(l.price)) > 0n);
    const saleValue = linked && way === 'out' && q !== null && priceOk ? receivedValue(q, toMinor(normalise(l.price))) : null;
    return { l, i, q, costOk, value, short, priceOk, saleValue };
  }).filter((r) => r.i);
  const total = rows.reduce((s, r) => s + (r.value ?? 0n), 0n);
  const locked = isLocked(books, date);
  const saleTotal = rows.reduce((s, r) => s + (r.saleValue ?? 0n), 0n);
  const showTruck = mod === 'Inventory' && !DEMO;
  const wasteMode = mod === 'Restaurant' && way === 'out';
  const problems = rows.some((r) => r.q === null || !r.costOk || r.short || !r.priceOk) || (linked && !contactId) || (showTruck && truckPartial(truck)) || (wasteMode && !reason);
  const canPost = books.canPost && rows.length > 0 && !problems && !locked && !busy;

  const post = async () => {
    if (!canPost) return;
    setBusy(true); setMsg({});
    try {
      const labels = rows.map((x) => ({ item: x.i as LabelItem, copies: Math.ceil(Number(x.l.quantity)) }));
      const gateVisitId = showTruck && truck.gateVisitId ? truck.gateVisitId : null;
      const base = { date, contactId: wasteMode ? null : contactId || null, reference: reference.trim() || undefined, warehouseId: whId || undefined, ...(showTruck ? truckBody(truck) : {}) };
      if (linked && way === 'out') {
        const r = await api<{ note: { id: string; number: string; totalValue: string }; invoice: { id: string; number: string; total: string }; paymentId: string | null }>(
          `/api/companies/${books.company.id}/counter/sale`, { body: { ...base, paidToAccountId: paidTo || null, method,
            lines: rows.map((x) => ({ itemId: x.l.itemId, quantity: x.l.quantity.trim(), unitPrice: normalise(x.l.price) })) } });
        setDone({ ...r.note, way, labels, gateVisitId, doc: { id: r.invoice.id, number: r.invoice.number, total: r.invoice.total, paid: Boolean(r.paymentId) } });
      } else if (linked && way === 'in') {
        const r = await api<{ note: { id: string; number: string; totalValue: string }; bill: { id: string } }>(`/api/companies/${books.company.id}/counter/receive`, { body: {
          ...base, purchaseOrderId: poId || null, lines: rows.map((x) => ({ itemId: x.l.itemId, quantity: x.l.quantity.trim(), unitCost: normalise(x.l.unitCost) })) } });
        setDone({ ...r.note, way, labels, gateVisitId, doc: { id: r.bill.id, number: null } });
      } else {
        const r = await api<{ id: string; number: string; totalValue: string }>(`/api/companies/${books.company.id}/stock-notes/quick`, { body: {
          type: way === 'in' ? 'grn' : 'gdn', ...base, ...(wasteMode ? { wasteReason: reason } : {}),
          lines: rows.map((x) => ({ itemId: x.l.itemId, quantity: x.l.quantity.trim(), unitCost: way === 'in' ? normalise(x.l.unitCost) : null })) } });
        setDone({ ...r, way, labels, gateVisitId, waste: wasteMode });
      }
      setBasket([]); setReference(''); setReason(''); setPoId(''); setTruck(noTruck); items.reload(); orders.reload();
    } catch (e) { setMsg({ bad: errorText(t, has, e) }); } finally { setBusy(false); scanBox.current?.focus(); }
  };

  if (items.error) return <ErrorNote error={items.error} onRetry={items.reload} />;
  if (!items.data) return <Loading />;
  const needle = find.trim().toLowerCase();
  const tiles = active.filter((i) => !needle || `${i.name} ${i.nameAr ?? ''} ${i.sku} ${i.barcode}`.toLowerCase().includes(needle)).slice(0, 60);
  const contacts = (way === 'in' ? suppliers.data : customers.data) ?? [];
  const word = (k: string) => t(`wh.${k}.${wasteMode ? 'waste' : way}` as never);
  return (
    <>
      <div className="wh-way chips" role="radiogroup" aria-label={t('wh.way')}>
        {(['in', 'out'] as Way[]).map((w) => (
          <button key={w} id={`wh-${w}`} role="radio" aria-checked={way === w} className={`b ${way === w ? 'p' : ''}`}
            onClick={() => { if (w !== way) { setWay(w); setBasket([]); setReason(''); setContactId(''); setPoId(''); setTruck(noTruck); setMsg({}); setDone(undefined); } }}>
            {t(`wh.way.${mod === 'Restaurant' && w === 'out' ? 'waste' : w}` as never)}
          </button>
        ))}
      </div>
      {done && (
        <div className="notice actions" id="wh-done" role="status">
          <span style={{ flex: 1 }}>{hidden || !done.totalValue ? t(done.way === 'in' ? 'wh.doneInPlain' : done.waste ? 'wh.doneWastePlain' : 'wh.doneOutPlain', { number: done.number }) : t(done.way === 'in' ? 'wh.doneIn' : done.waste ? 'wh.doneWaste' : 'wh.doneOut', { number: done.number, value: fmt(done.totalValue) })}</span>
          {done.doc && <span style={{ flexBasis: '100%' }}>{done.way === 'out'
            ? t(done.doc.paid ? 'wh.invoicedPaid' : 'wh.invoiced', { number: done.doc.number ?? '', total: fmt(done.doc.total ?? '') })
            : t('wh.billDrafted')}</span>}
          {done.doc && !books.access?.posMode && <button className="b small" id="wh-open-doc" onClick={() => go(done.way === 'out' ? 'Sales' : 'Purchases', done.way === 'out' ? 'invoices' : 'bills', done.doc!.id)}>
            {t(done.way === 'out' ? 'wh.openInvoice' : 'wh.openBill')}</button>}
          {!books.access?.posMode && <button className="b small" onClick={() => go(mod, mod === 'Restaurant' ? (done.way === 'in' ? 'materials-in' : 'wastage') : done.way === 'in' ? 'grn' : 'gdn', done.id)}>{t('wh.openNote')}</button>}
        </div>
      )}
      {msg.bad && <div className="notice bad" role="alert">{msg.bad}</div>}
      <div className="pos">
        <div className="pos-menu">
          <div className="card">
            <div className="wh-scan">
              <input ref={scanBox} id="wh-scan" className="ltr" dir="ltr" value={scan} placeholder={t('wh.scanHere')} aria-label={t('wh.scanHere')} autoComplete="off"
                onChange={(e) => setScan(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void onScan(scan); } }} disabled={!books.canPost} />
              {canScanWithCamera() && <button className="b" id="wh-camera" onClick={() => setCamera(true)} disabled={!books.canPost}>{t('wh.camera')}</button>}
            </div>
            <p className="small mut" style={{ margin: '6px 0 0' }}>{t('wh.scanHint')}</p>
            {msg.added && !msg.unknown && <p className="small good" aria-live="polite" style={{ margin: '6px 0 0' }}>✓ {t('wh.added', { name: msg.added })}</p>}
            {msg.unknown && (
              <div className="notice warn" role="alert" style={{ marginTop: 8 }}>
                {t('wh.unknown', { code: msg.unknown })}
                {way === 'in' && books.canPost && (
                  <div className="row" style={{ marginTop: 6 }}>
                    <label className="f">{t('wh.newItemName')}<input id="wh-new-name" value={newName} onChange={(e) => setNewName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void createUnknown(); }} /></label>
                    <button className="b p" style={{ alignSelf: 'end', marginBottom: 12 }} disabled={busy || !newName.trim()} onClick={() => void createUnknown()}>{t('wh.createItem')}</button>
                  </div>
                )}
              </div>
            )}
            {camera && <CameraScan onCode={(c) => { setCamera(false); void onScan(c); }} onClose={() => setCamera(false)} />}
          </div>
          <div className="card">
            <input type="search" placeholder={t('wh.findItem')} aria-label={t('wh.findItem')} value={find} onChange={(e) => setFind(e.target.value)} style={{ width: '100%', marginBottom: 8 }} />
            {active.length === 0 ? <p className="mut small">{t('wh.noItems')}</p> : (
              <div className="menu-tiles">
                {tiles.map((i) => {
                  const inBasket = basket.find((l) => l.itemId === i.id);
                  const empty = way === 'out' && stockMilli(i.qtyOnHand) === 0n;
                  return (
                    <button key={i.id} className={`menu-tile ${inBasket ? 'on' : ''}`} onClick={() => add(i)} disabled={!books.canPost || empty}>
                      <b>{local(i.name, i.nameAr)}</b>
                      <span className="small mut ltr">{i.sku}</span>
                      <span className={`small ${i.low ? 'bad' : ''}`}>{t('wh.onHand', { n: qty(i.qtyOnHand), unit: i.unit })}</span>
                      {inBasket ? <span className="badge">× {qty(inBasket.quantity)}</span> : null}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
        <div className="card pos-order">
          <h3>{word('basket')}</h3>
          {rows.length === 0 ? <p className="mut small">{t('wh.empty')}</p> : (
            <div className="wh-basket">
              {rows.map(({ l, i, q, costOk, value, short, priceOk, saleValue }) => (
                <div key={l.itemId} className="wh-line">
                  <div className="wh-line-head">
                    <b>{local(i!.name, i!.nameAr)}</b>
                    <button className="link small" aria-label={t('wh.remove')} onClick={() => remove(l.itemId)}>{t('wh.remove')}</button>
                  </div>
                  <div className="small mut">{t('wh.onHand', { n: qty(i!.qtyOnHand), unit: i!.unit })}{short && <span className="bad"> · {t('wh.short')}</span>}</div>
                  <div className="wh-line-row">
                    <span className="qty-step">
                      <button className="b small" aria-label={t('rest.less')} onClick={() => { const n = plus(l.quantity, -1); if (n === '0') remove(l.itemId); else setLine(l.itemId, { quantity: n }); }}>−</button>
                      <input className="num ltr wh-qty" inputMode="decimal" value={l.quantity} aria-label={t('inv.qty')} aria-invalid={q === null || short} onChange={(e) => setLine(l.itemId, { quantity: e.target.value })} />
                      <button className="b small" aria-label={t('rest.more')} onClick={() => setLine(l.itemId, { quantity: plus(l.quantity, 1) })}>+</button>
                    </span>
                    {way === 'in' && (
                      <label className="small wh-cost">{t('wh.unitCost')}
                        <input inputMode="decimal" className="num ltr" value={l.unitCost} placeholder="0.00" onChange={(e) => setLine(l.itemId, { unitCost: e.target.value })} aria-invalid={l.unitCost.trim() !== '' && !costOk} />
                      </label>
                    )}
                    {linked && way === 'out' && (
                      <label className="small wh-cost">{t('wh.price')}
                        <input inputMode="decimal" className="num ltr" value={l.price} placeholder="0.00" onChange={(e) => setLine(l.itemId, { price: e.target.value })} aria-invalid={!priceOk} />
                      </label>
                    )}
                    {!hidden && <b className="num ltr wh-value">{linked && way === 'out' ? (saleValue === null ? '—' : fmt(fromMinor(saleValue))) : value === null ? '—' : fmt(fromMinor(value))}</b>}
                  </div>
                  {way === 'in' && !l.unitCost.trim() && <div className="small mut">{t('wh.enterCost')}</div>}
                  {linked && way === 'out' && !priceOk && <div className="small bad">{t('wh.enterPrice')}</div>}
                </div>
              ))}
            </div>
          )}
          {!hidden && <table className="totals"><tbody>
            <tr className={linked && way === 'out' ? '' : 'total'}><td>{word('total')} ({books.company.currency})</td><td className="num ltr" id="wh-total">{fmt(fromMinor(total))}</td></tr>
            {linked && way === 'out' && <tr className="total"><td>{t('wh.saleTotal', { cur: books.company.currency })}</td><td className="num ltr" id="wh-sale-total">{fmt(fromMinor(saleTotal))}</td></tr>}
          </tbody></table>}
          {wasteMode && (
            <label className="f">{t('wh.wasteReason')}
              <select id="wh-waste-reason" value={reason} onChange={(e) => setReason(e.target.value)}>
                <option value="">{t('wh.wasteChoose')}</option>
                {(['spoiled', 'spilled', 'remade', 'staff_meal', 'other'] as const).map((r) => <option key={r} value={r}>{t(`wh.waste.${r}` as never)}</option>)}
              </select>
            </label>
          )}
          {!wasteMode && <label className="f">{t(way === 'in' ? 'contact.supplier' : 'contact.customer')}
            <select id="wh-contact" value={contactId} onChange={(e) => setContactId(e.target.value)}>
              <option value="">{t('wh.noContact')}</option>
              {contacts.filter((c) => c.status === 'active').map((c) => <option key={c.id} value={c.id}>{local(c.name, c.nameAr)}</option>)}
            </select>
          </label>}
          {showTruck && <TruckBlock books={books} idPrefix="wh" value={truck} onChange={setTruck} />}
          {canLink && (
            <label className="check" style={{ marginBottom: 8 }}>
              <input type="checkbox" id="wh-link" checked={link} onChange={(e) => setLink(e.target.checked)} />
              {t(way === 'out' ? 'wh.linkOut' : 'wh.linkIn')}
            </label>
          )}
          {linked && !contactId && <div className="small bad" style={{ marginBottom: 8 }}>{t(way === 'out' ? 'wh.needCustomer' : 'wh.needSupplier')}</div>}
          {linked && way === 'out' && (
            <div>
              <label className="f">{t('wh.paidNow')}
                <select id="wh-paid" style={{ width: '100%', minWidth: 0 }} value={paidTo} onChange={(e) => setPaidTo(e.target.value)}>
                  <option value="">{t('wh.onAccount')}</option>
                  {banks.map((a) => <option key={a.id} value={a.id}>{t('wh.paidInto', { account: local(a.name, a.nameAr) })}</option>)}
                </select></label>
              {paidTo && <label className="f">{t('wh.method')}
                <select style={{ width: '100%' }} value={method} onChange={(e) => setMethod(e.target.value as 'cash' | 'card')}><option value="cash">{t('wh.cash')}</option><option value="card">{t('wh.card')}</option></select></label>}
            </div>
          )}
          {linked && way === 'in' && contactId && (orders.data?.length ?? 0) > 0 && (
            <label className="f">{t('wh.fromPo')}
              <select id="wh-po" style={{ width: '100%', minWidth: 0 }} value={poId} onChange={(e) => setPoId(e.target.value)}>
                <option value="">{t('wh.noPo')}</option>
                {orders.data!.map((o) => <option key={o.id} value={o.id}>{o.number} · {o.date} · {fmt(o.total)}</option>)}
              </select></label>
          )}
          <div className="row">
            {activeWh.length > 1 && <label className="f">{t('sd.warehouse')}<select id="wh-warehouse" value={whId || activeWh.find((x) => x.isDefault)?.id || ''} onChange={(e) => setWhId(e.target.value)}>
              {activeWh.map((x) => <option key={x.id} value={x.id}>{local(x.name, x.nameAr)}</option>)}</select></label>}
            <label className="f">{t('doc.date')}<input type="date" value={date} onChange={(e) => setDate(e.target.value)} />{locked && <span className="small bad">{t('err.periodLocked')}</span>}</label>
            <label className="f">{t('wh.reference')}<input id="wh-reference" value={reference} onChange={(e) => setReference(e.target.value)} placeholder={t(linked && way === 'in' ? 'wh.refHint.bill' : `wh.refHint.${wasteMode ? 'waste' : way}` as never)} /></label>
          </div>
          {books.canPost && <button id="wh-post" className="b p wide" disabled={!canPost} onClick={() => void post()}>{t(linked ? (way === 'in' ? 'wh.postInBill' : 'wh.postOutInvoice') : way === 'in' ? 'wh.postIn' : wasteMode ? 'wh.postWaste' : 'wh.postOut', { n: rows.length })}</button>}
          <p className="small mut">{linked ? t(way === 'in' ? 'wh.linkNoteIn' : 'wh.linkNoteOut') : word('note')}</p>
          {books.canPost && (
            <div className="wh-print" id="wh-print-bar" role="group" aria-label={t('wh.printBar')}>
              <div className="small mut" id="wh-print-state">{done ? t('wh.printReady', { number: done.number }) : t('wh.printWaiting')}</div>
              <div className="actions">
                <button className="b small" id="wh-print-note" disabled={!done || printing} onClick={() => { if (!done) return; setPrinting(true); printNote(books, done.id, mod === 'Restaurant').catch((e) => setMsg({ bad: errorText(t, has, e) })).finally(() => setPrinting(false)); }}>{t(way === 'in' ? 'wh.printGrn' : 'wh.printGdn')}</button>
                {(done ? Boolean(done.gateVisitId) : Boolean(showTruck && truck.gateVisitId)) && <button className="b small" id="wh-print-gate" disabled={!done || printing} onClick={() => { if (!done?.gateVisitId) return; setPrinting(true); printGatePass(books, done.gateVisitId).catch((e) => setMsg({ bad: errorText(t, has, e) })).finally(() => setPrinting(false)); }}>{t('wh.printGate')}</button>}
                {way === 'in' && <button className="b small" id="wh-labels" disabled={!done} onClick={() => { if (done) printLabels(done.labels); }}>{t('wh.printLabels')}</button>}
              </div>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
