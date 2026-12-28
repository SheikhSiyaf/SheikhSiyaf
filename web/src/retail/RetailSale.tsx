// The retail till: the Retail cashier or the Retail storekeeper (a counter title with Retail and Sales) sells goods over the counter. A scan or a tap adds an item at its selling price, the customer pays
// cash or card, and one press makes the goods delivered note, the simplified tax invoice (to the walk-in customer, VAT added) and the payment, then the receipt is printed on 80 mm paper.
// This is the warehouse desk's "goods out with the invoice" made quick: a named customer or a sale on account stays on the warehouse desk. Nothing here is a new kind of sale.
import { useMemo, useRef, useState } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, useLocalName } from '../i18n.tsx';
import { fmt, fromMinor, toMinor } from '../money.ts';
import { today } from '../router.ts';
import { ErrorNote, Loading, errorText } from '../ui.tsx';
import { isLocked } from '../books/Workspace.tsx';
import { printServerPdf } from '../print/serverPdf.ts';
import { cleanBarcode } from '../../../src/books/barcode.ts';
import { qty as showQty, type Item } from '../inventory/Inventory.tsx';
import { priceLine, quantityToMilli } from '../../../src/books/documents.ts';

const DEMO = import.meta.env.VITE_DEMO === '1';   // the demo has no server PDF to print
const AUTO_KEY = 'nusuh.autoPrintReceipt';        // the same switch as the restaurant till: it belongs to the device, not to the screen
type Method = 'cash' | 'card';
interface SaleRow { invoiceId: string; number: string; grossTotal: string; paid: boolean }

export function RetailSale({ books }: { books: CompanyBooks }) {
  const { t, has } = useI18n();
  const local = useLocalName();
  const base = `/api/companies/${books.company.id}`;
  const items = useApi<(Item & { barcode: string })[]>(`${base}/items`);
  const recent = useApi<{ sales: SaleRow[] }>(DEMO ? null : `${base}/counter/sales?from=${today()}&to=${today()}`);
  const [order, setOrder] = useState<Record<string, number>>({});
  const [method, setMethod] = useState<Method>('cash');
  const [accountId, setAccountId] = useState('');
  const [scan, setScan] = useState('');
  const [find, setFind] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok?: { id: string; number: string; total: string }; bad?: string }>({});
  const [printFailed, setPrintFailed] = useState(false);
  const [auto, setAuto] = useState(() => { try { const v = localStorage.getItem(AUTO_KEY); return v === null ? !DEMO : v === '1' && !DEMO; } catch { return !DEMO; } });
  const scanBox = useRef<HTMLInputElement>(null);
  const date = today();
  const locked = isLocked(books, date);

  const rate = books.company.vatRate;
  const sellable = useMemo(() => (items.data ?? []).filter((i) => i.status === 'active' && i.salePrice && toMinor(i.salePrice) > 0n), [items.data]);
  const byId = useMemo(() => new Map(sellable.map((i) => [i.id, i])), [sellable]);
  const lines = Object.entries(order).filter(([id, q]) => q > 0 && byId.has(id)).map(([id, q]) => ({ i: byId.get(id)!, q }));
  const priced = (i: Item, q: number) => priceLine({ description: i.name, quantity: String(q), unitPrice: i.salePrice!, accountId: '', vatCode: 'standard' }, rate);
  const totals = lines.reduce((s, l) => { const p = priced(l.i, l.q); return { net: s.net + p.net, vat: s.vat + p.vat }; }, { net: 0n, vat: 0n });
  const gross = totals.net + totals.vat;
  const short = lines.filter((l) => quantityToMilli(String(l.q)) > quantityToMilli(l.i.qtyOnHand));
  // The company's cash and bank accounts (the same list the warehouse desk offers); cash defaults to the one named like a till, card to the first other.
  const banks = books.accounts.filter((a) => a.isBank);
  const isCash = (a: { name: string; nameAr: string | null }) => /cash|petty|till|صندوق|نقد/i.test(`${a.name} ${a.nameAr ?? ''}`);
  const defaults = method === 'cash' ? banks.filter(isCash) : banks.filter((a) => !isCash(a));
  const account = banks.find((a) => a.id === accountId) ?? defaults[0] ?? banks[0];
  const canSell = books.canPost && lines.length > 0 && short.length === 0 && !locked && Boolean(account) && !busy;

  const add = (i: Item, n = 1) => { setMsg({}); setOrder((o) => ({ ...o, [i.id]: Math.max(0, Math.min(9999, (o[i.id] ?? 0) + n)) })); };
  const printReceipt = async (invoiceId: string) => {
    setPrintFailed(false);
    if (!(await printServerPdf(`${base}/counter/sales/${invoiceId}/receipt`))) setPrintFailed(true);
  };
  const setAutoPrint = (on: boolean) => { setAuto(on); try { localStorage.setItem(AUTO_KEY, on ? '1' : '0'); } catch { /* a device that cannot remember keeps the choice for this visit only */ } };

  /** A scan or a typed code: "5*code" adds five. Looks in the list first, then asks the server (an item added a moment ago). */
  const onScan = async (raw: string) => {
    const m = /^\s*(\d{1,4})\s*[*xX×]\s*(.+)$/.exec(raw);
    const n = m ? Math.max(1, Number(m[1])) : 1;
    const code = cleanBarcode(m ? m[2]! : raw);
    setScan('');
    if (!code) return;
    const hit = sellable.find((i) => i.barcode === code) ?? sellable.find((i) => i.sku.toLowerCase() === code.toLowerCase());
    if (hit) { add(hit, n); return; }
    try {
      const r = await api<{ item: (Item & { barcode: string }) | null }>(`${base}/items/by-code?code=${encodeURIComponent(code)}`);
      if (r.item && r.item.status === 'active' && r.item.salePrice && toMinor(r.item.salePrice) > 0n) { items.reload(); add(r.item, n); }
      else setMsg({ bad: t(r.item ? 'retail.noPrice' : 'retail.unknownCode', { code }) });
    } catch (e) { setMsg({ bad: errorText(t, has, e) }); }
  };

  const sell = async () => {
    if (!canSell || !account) return;
    setBusy(true); setMsg({});
    try {
      const r = await api<{ invoice: { id: string; number: string; total: string } }>(`${base}/counter/sale`, { body: {
        date, paidToAccountId: account.id, method, lines: lines.map((l) => ({ itemId: l.i.id, quantity: String(l.q), unitPrice: l.i.salePrice })) } });
      setMsg({ ok: { id: r.invoice.id, number: r.invoice.number, total: r.invoice.total } });
      setOrder({}); items.reload(); recent.reload();
      if (auto) void printReceipt(r.invoice.id);
    } catch (e) { setMsg({ bad: errorText(t, has, e) }); } finally { setBusy(false); scanBox.current?.focus(); }
  };

  if (items.error) return <ErrorNote error={items.error} onRetry={items.reload} />;
  if (!items.data) return <Loading />;
  const needle = find.trim().toLowerCase();
  const tiles = sellable.filter((i) => !needle || `${i.name} ${i.nameAr ?? ''} ${i.sku} ${i.barcode}`.toLowerCase().includes(needle)).slice(0, 60);
  return (
    <>
      {msg.ok && (
        <div className="notice actions" id="rt-sold" role="status">
          <span style={{ flex: 1 }}>{t('retail.sold', { number: msg.ok.number, total: fmt(msg.ok.total) })}</span>
          {!DEMO && <button className="b small" id="rt-print" onClick={() => void printReceipt(msg.ok!.id)}>{t('rest.printReceipt')}</button>}
        </div>
      )}
      {printFailed && <div className="notice warn" id="rt-print-failed" role="alert">{t('rest.printFailed')}</div>}
      {msg.bad && <div className="notice bad" role="alert">{msg.bad}</div>}
      <div className="pos">
        <div className="pos-menu">
          <div className="card">
            <div className="wh-scan">
              <input ref={scanBox} id="rt-scan" className="ltr" dir="ltr" value={scan} placeholder={t('wh.scanHere')} aria-label={t('wh.scanHere')} autoComplete="off"
                onChange={(e) => setScan(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void onScan(scan); } }} disabled={!books.canPost} />
              <input id="rt-find" value={find} placeholder={t('retail.search')} aria-label={t('retail.search')} onChange={(e) => setFind(e.target.value)} />
            </div>
            <p className="small mut" style={{ margin: '6px 0 0' }}>{t('wh.scanHint')}</p>
          </div>
          {sellable.length === 0 ? (
            <div className="card mut">{t('retail.noItems')}</div>
          ) : (
            <div className="card">
              <div className="menu-tiles">
                {tiles.map((i) => (
                  <button key={i.id} className={`menu-tile ${order[i.id] ? 'on' : ''}`} onClick={() => add(i, 1)} disabled={!books.canPost}>
                    <b>{local(i.name, i.nameAr)}</b>
                    <span className="ltr">{fmt(fromMinor(priced(i, 1).gross))}</span>
                    <span className="small mut">{showQty(i.qtyOnHand)} {i.unit}</span>
                    {order[i.id] ? <span className="badge">× {order[i.id]}</span> : null}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
        <div className="card pos-order">
          <h3>{t('rest.order')}</h3>
          {lines.length === 0 ? <p className="mut">{t('retail.tapItems')}</p> : (
            <table className="mini"><tbody>
              {lines.map((l) => (
                <tr key={l.i.id}>
                  <td>{local(l.i.name, l.i.nameAr)}</td>
                  <td className="stepper">
                    <button className="b small" aria-label="-" onClick={() => add(l.i, -1)}>-</button>
                    <span className="ltr">{l.q}</span>
                    <button className="b small" aria-label="+" onClick={() => add(l.i, 1)}>+</button>
                  </td>
                  <td className="num ltr">{fmt(fromMinor(priced(l.i, l.q).gross))}</td>
                </tr>
              ))}
            </tbody></table>
          )}
          <table className="totals"><tbody>
            <tr><td>{t('doc.subtotal')}</td><td className="num ltr">{fmt(fromMinor(totals.net))}</td></tr>
            <tr><td>{t('doc.vat')}</td><td className="num ltr">{fmt(fromMinor(totals.vat))}</td></tr>
            <tr className="total"><td>{t('rest.total')} ({books.company.currency})</td><td className="num ltr" id="rt-total">{fmt(fromMinor(gross))}</td></tr>
          </tbody></table>
          {short.length > 0 && <div className="notice warn small" role="alert">{short.map((l) => t('retail.noStock', { n: showQty(l.i.qtyOnHand), unit: l.i.unit, name: local(l.i.name, l.i.nameAr) })).join(' ')}</div>}
          <div className="chips" role="radiogroup" aria-label={t('rest.paidBy')} style={{ margin: '10px 0' }}>
            {(['cash', 'card'] as Method[]).map((m) => (
              <button key={m} id={`rt-${m}`} role="radio" aria-checked={method === m} className={`b small ${method === m ? 'p' : ''}`} onClick={() => { setMethod(m); setAccountId(''); }}>{t(`rest.method.${m}` as never)}</button>
            ))}
          </div>
          <label className="f">{t('rest.paidInto')}
            <select id="rt-account" value={account?.id ?? ''} onChange={(e) => setAccountId(e.target.value)}>
              {banks.map((a) => <option key={a.id} value={a.id}>{local(a.name, a.nameAr)}</option>)}
            </select>
            {!account && <span className="small bad">{t('retail.noAccount')}</span>}
            {locked && <span className="small bad">{t('err.periodLocked')}</span>}
          </label>
          {books.canPost && <button id="rt-sell" className="b p wide" disabled={!canSell} onClick={() => void sell()}>{t('retail.sell', { total: fmt(fromMinor(gross)) })}</button>}
          <p className="small mut">{t('retail.sellNote')}</p>
          {!DEMO && <label className="small" style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 8 }}>
            <input type="checkbox" id="rt-auto-print" checked={auto} onChange={(e) => setAutoPrint(e.target.checked)} /> {t('rest.autoPrint')}
          </label>}
        </div>
      </div>
      {!DEMO && (recent.data?.sales ?? []).length > 0 && (
        <div className="card" id="rt-recent" style={{ marginTop: 12 }}>
          <h3>{t('rest.recent')}</h3>
          <table className="mini"><tbody>
            {(recent.data?.sales ?? []).slice(0, 8).map((x) => (
              <tr key={x.invoiceId}>
                <td className="ltr">{x.number}</td>
                <td className="num ltr">{fmt(x.grossTotal)}</td>
                <td><button className="link small" onClick={() => void printReceipt(x.invoiceId)}>{t('rest.printReceipt')}</button></td>
              </tr>
            ))}
          </tbody></table>
        </div>
      )}
    </>
  );
}
