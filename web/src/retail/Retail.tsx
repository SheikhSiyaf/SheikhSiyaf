// Retail: the shop counter, apart from Inventory's warehouse. "Till" is the quick sale (a scan or a tap, cash or card, the simplified tax invoice and the receipt);
// "Counter sales" lists what the counter sold on a day or a range, with each receipt ready to print again. Nothing here is a new kind of sale: the till makes the
// goods delivered note, the invoice and the payment in one step, exactly as the warehouse desk's "goods out with the invoice" does, and the stock behind it is Inventory's.
import { useState } from 'react';
import { useApi, type CompanyBooks } from '../api.ts';
import { useI18n, useLocalName } from '../i18n.tsx';
import { fmt, fromMinor, toMinor } from '../money.ts';
import { today } from '../router.ts';
import { ErrorNote, Loading } from '../ui.tsx';
import { printServerPdf } from '../print/serverPdf.ts';
import { RetailSale } from './RetailSale.tsx';

interface Sale { invoiceId: string; number: string; date: string; contactName: string; contactNameAr: string | null; grossTotal: string; paid: boolean; noteNumber: string }

export function Retail({ books, sub }: { books: CompanyBooks; sub?: string }) {
  return sub === 'counter-sales' ? <CounterSales books={books} /> : <RetailSale books={books} />;
}

function CounterSales({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const local = useLocalName();
  const base = `/api/companies/${books.company.id}`;
  const [from, setFrom] = useState(today()), [to, setTo] = useState(today());
  const [printFailed, setPrintFailed] = useState(false);
  const list = useApi<{ sales: Sale[] }>(`${base}/counter/sales?from=${from}&to=${to}`);
  if (list.error) return <ErrorNote error={list.error} onRetry={list.reload} />;
  const sales = list.data?.sales ?? [];
  const total = sales.reduce((n, x) => n + toMinor(x.grossTotal), 0n);   // added as whole minor units, so the total is exact
  return (
    <div className="card" id="rt-sales-card">
      <h2 style={{ marginTop: 0 }}>{t('retail.salesTitle')}</h2>
      <p className="small mut" style={{ marginTop: 0 }}>{t('retail.salesHint')}</p>
      <div className="grid2" style={{ maxWidth: 520 }}>
        <label className="f">{t('from')}<input id="rt-from" type="date" value={from} max={to} onChange={(e) => e.target.value && setFrom(e.target.value)} /></label>
        <label className="f">{t('to')}<input id="rt-to" type="date" value={to} min={from} onChange={(e) => e.target.value && setTo(e.target.value)} /></label>
      </div>
      {!list.data ? <Loading /> : sales.length === 0 ? <p className="muted" id="rt-sales-none">{t('retail.salesNone')}</p> : (
        <>
          <div className="wrap">
            <table className="stack" id="rt-sales">
              <thead><tr><th>{t('retail.saleNumber')}</th><th>{t('retail.saleDate')}</th><th>{t('retail.saleCustomer')}</th><th>{t('retail.saleNote')}</th><th className="num">{t('retail.saleTotal')}</th><th>{t('retail.saleHow')}</th><th /></tr></thead>
              <tbody>{sales.map((x) => (
                <tr key={x.invoiceId}>
                  <td data-label={t('retail.saleNumber')} className="ltr">{x.number}</td>
                  <td data-label={t('retail.saleDate')} className="ltr">{x.date}</td>
                  <td data-label={t('retail.saleCustomer')}>{local(x.contactName, x.contactNameAr)}</td>
                  <td data-label={t('retail.saleNote')} className="ltr">{x.noteNumber}</td>
                  <td data-label={t('retail.saleTotal')} className="num ltr">{fmt(x.grossTotal)}</td>
                  <td data-label={t('retail.saleHow')}><span className={`badge ${x.paid ? 'good' : 'warn'}`}>{t(x.paid ? 'retail.paid' : 'retail.onAccount')}</span></td>
                  <td><button className="b small" onClick={async () => { setPrintFailed(false); if (!(await printServerPdf(`${base}/counter/sales/${x.invoiceId}/receipt`))) setPrintFailed(true); }}>{t('retail.receipt')}</button></td>
                </tr>
              ))}</tbody>
              <tfoot><tr><td colSpan={4}><b>{t('retail.salesCount', { n: sales.length })}</b></td><td className="num ltr" id="rt-sales-total"><b>{fmt(fromMinor(total))}</b></td><td colSpan={2} /></tr></tfoot>
            </table>
          </div>
          {sales.length >= 200 && <p className="small mut">{t('retail.salesCapped')}</p>}
        </>
      )}
      {printFailed && <div className="notice warn small" role="alert">{t('rest.printFailed')}</div>}
    </div>
  );
}
