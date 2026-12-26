// Retail: the shop's own module (db/migrations/0188). The till and the day's sales and receipts have their own place, apart from the warehouse desk. Retail sells from Inventory's items and stock,
// so a sale is still the goods delivered note, the simplified tax invoice and the payment that the counter already makes; nothing here is a new kind of sale.
import { useState } from 'react';
import { useApi, type CompanyBooks } from '../api.ts';
import { useI18n, useLocalName } from '../i18n.tsx';
import { fmt, fromMinor, toMinor } from '../money.ts';
import { today } from '../router.ts';
import { ErrorNote, Loading } from '../ui.tsx';
import { printServerPdf } from '../print/serverPdf.ts';
import { accessTo } from '../../../src/books/modules.ts';
import { RetailSale } from '../inventory/RetailSale.tsx';

const DEMO = import.meta.env.VITE_DEMO === '1';   // the demo has no server PDF to print

interface Row { invoiceId: string; number: string; date: string; contactName: string; contactNameAr: string | null; grossTotal: string; paid: boolean; noteNumber: string }

export function Retail({ books, sub }: { books: CompanyBooks; sub?: string }) {
  const perms = books.access?.permissions;
  // A sale needs Retail and Sales (the counter's invoice is a Sales document); a person who only looks sees the till without the Sell button.
  const canSell = books.canPost && accessTo(perms, 'Retail') === 'edit' && accessTo(perms, 'Sales') === 'edit';
  return sub === 'rt-sales' ? <RetailSales books={books} /> : <RetailSale books={{ ...books, canPost: canSell }} />;
}

/** The counter sales of a period, newest first, with the receipt of each to print again. */
function RetailSales({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const local = useLocalName();
  const base = `/api/companies/${books.company.id}`;
  const [from, setFrom] = useState(today());
  const [to, setTo] = useState(today());
  const ok = from !== '' && to !== '' && from <= to;
  const list = useApi<{ sales: Row[] }>(ok ? `${base}/counter/sales?from=${from}&to=${to}` : null);
  const [printFailed, setPrintFailed] = useState(false);
  const print = async (invoiceId: string) => { setPrintFailed(false); if (!(await printServerPdf(`${base}/counter/sales/${invoiceId}/receipt`))) setPrintFailed(true); };
  const rows = list.data?.sales ?? [];
  const total = rows.reduce((a, r) => a + toMinor(r.grossTotal), 0n);
  return (
    <>
      <div className="head"><h2 style={{ margin: 0 }}>{t('rt.sales.title')}</h2></div>
      <p className="mut">{t('rt.sales.note')}</p>
      <div className="card">
        <div className="row" style={{ gap: 12, flexWrap: 'wrap', alignItems: 'end' }}>
          <label className="f">{t('from')}<input id="rts-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
          <label className="f">{t('to')}<input id="rts-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
          <span className="spacer" />
          {rows.length > 0 && <b className="ltr" id="rts-total">{t('rt.sales.total')}: {fmt(fromMinor(total))}</b>}
        </div>
        {!ok && <p className="small bad">{t('rt.sales.badRange')}</p>}
      </div>
      {printFailed && <div className="notice warn" role="alert" id="rts-print-failed">{t('rest.printFailed')}</div>}
      {list.error ? <ErrorNote error={list.error} onRetry={list.reload} /> : !list.data ? (ok ? <Loading /> : null) : rows.length === 0 ? (
        <div className="card mut" id="rts-none">{t('rt.sales.none')}</div>
      ) : (
        <div className="card" id="rts-list">
          <table className="mini">
            <thead><tr><th>{t('rt.sales.invoice')}</th><th>{t('doc.date')}</th><th>{t('rt.sales.customer')}</th><th className="num">{t('rt.sales.amount')}</th><th>{t('rt.sales.how')}</th><th /></tr></thead>
            <tbody>
              {rows.map((x) => (
                <tr key={x.invoiceId}>
                  <td className="ltr" data-label={t('rt.sales.invoice')}>{x.number}</td>
                  <td className="ltr" data-label={t('doc.date')}>{x.date}</td>
                  <td data-label={t('rt.sales.customer')}>{local(x.contactName, x.contactNameAr)}</td>
                  <td className="num ltr" data-label={t('rt.sales.amount')}>{fmt(x.grossTotal)}</td>
                  <td data-label={t('rt.sales.how')}>{x.paid ? t('rt.sales.paid') : t('rt.sales.account')}</td>
                  <td>{!DEMO && <button className="link small" id={`rts-print-${x.invoiceId}`} onClick={() => void print(x.invoiceId)}>{t('rest.printReceipt')}</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
