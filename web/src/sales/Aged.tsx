// Aged receivables / payables: what is still due per customer or supplier, by days overdue.
// Receivables can also be narrowed to one salesman (or to customers with none), or laid out salesman by salesman with a total for each,
// one salesman to a printed page, so each can be given his own list (0176).
import { useState } from 'react';
import { useApi, type CompanyBooks } from '../api.ts';
import { useI18n, useLocalName, type Key } from '../i18n.tsx';
import { fmt, toMinor, fromMinor } from '../money.ts';
import { today, queryDate } from '../router.ts';
import { ErrorNote, Loading } from '../ui.tsx';
import { moduleOfSide, useGo, type Side } from './common.tsx';

const BUCKETS = ['current', 'd1_30', 'd31_60', 'd61_90', 'd90_plus'] as const;
type Row = { contactId: string; name: string; nameAr: string | null; total: string } & Record<(typeof BUCKETS)[number], string>;
type Group = { salesmanId: string | null; name: string; nameAr: string | null; customers: Row[]; total: string };
type Salesman = { id: string; name: string; nameAr: string | null; customers: number };
const DEMO = import.meta.env.VITE_DEMO === '1';

export function Aged({ books, side }: { books: CompanyBooks; side: Side }) {
  const { t } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const [asOf, setAsOf] = useState(queryDate('asOf') ?? today());
  const [salesman, setSalesman] = useState('');
  const [grouped, setGrouped] = useState(false);
  const staff = useApi<Salesman[]>(side === 'sales' && !DEMO ? `/api/companies/${books.company.id}/salesmen` : null);
  // The salesman choices appear once at least one customer has a salesman.
  const hasSalesmen = (staff.data ?? []).some((x) => x.customers > 0);
  const base = `/api/companies/${books.company.id}/reports/aged?side=${side}&asOf=${asOf}`;
  const flat = useApi<{ asOf: string; rows: Row[] }>(grouped ? null : `${base}${salesman ? `&salesmanId=${salesman}` : ''}`);
  const by = useApi<{ asOf: string; salesmen: Group[] }>(grouped ? `${base}&groupBy=salesman` : null);
  const r = grouped ? by : flat;
  const total = (rows: Row[], k: (typeof BUCKETS)[number] | 'total') => fmt(fromMinor(rows.reduce((s, x) => s + toMinor(x[k]), 0n)));
  const printList = () => {
    document.body.classList.add('print-list');
    window.addEventListener('afterprint', () => document.body.classList.remove('print-list'), { once: true });
    window.print();
  };
  const title = `${t(side === 'sales' ? 'aged.receivables' : 'aged.payables')} (${books.company.currency})`;

  const table = (rows: Row[]) => (
    <div className="wrap">
      <table>
        <thead><tr><th>{t(side === 'sales' ? 'contact.customer' : 'contact.supplier')}</th>{BUCKETS.map((b) => <th key={b} className="num">{t(`aged.${b}` as Key)}</th>)}<th className="num">{t('total')}</th></tr></thead>
        <tbody>
          {rows.map((x) => (
            <tr key={x.contactId}>
              <td><button className="link" onClick={() => go(moduleOfSide(side), side === 'sales' ? 'customers' : 'suppliers', x.contactId)}>{local(x.name, x.nameAr)}</button></td>
              {BUCKETS.map((b) => <td key={b} className={`num ltr ${b !== 'current' && toMinor(x[b]) > 0n ? 'bad' : ''}`}>{toMinor(x[b]) ? fmt(x[b]) : ''}</td>)}
              <td className="num ltr"><b>{fmt(x.total)}</b></td>
            </tr>
          ))}
          <tr className="total"><td>{t('total')}</td>{BUCKETS.map((b) => <td key={b} className="num ltr">{total(rows, b)}</td>)}<td className="num ltr">{total(rows, 'total')}</td></tr>
        </tbody>
      </table>
    </div>
  );

  return (
    <div className="card">
      <div className="actions" style={{ marginBottom: 8 }}>
        <h2 style={{ margin: 0 }}>{title}</h2>
        <span className="spacer" />
        {side === 'sales' && hasSalesmen && (
          <>
            <label className="f no-print">{t('salesman.title')}
              <select id="aged-salesman" value={salesman} disabled={grouped} onChange={(e) => setSalesman(e.target.value)}>
                <option value="">{t('salesman.all')}</option>
                {(staff.data ?? []).filter((x) => x.customers > 0).map((x) => <option key={x.id} value={x.id}>{local(x.name, x.nameAr)}</option>)}
                <option value="none">{t('salesman.none')}</option>
              </select>
            </label>
            <label className="actions no-print"><input id="aged-by-salesman" type="checkbox" checked={grouped} onChange={(e) => setGrouped(e.target.checked)} /><span>{t('salesman.byEach')}</span></label>
          </>
        )}
        <label className="f no-print">{t('asOf')}<input type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} /></label>
        {side === 'sales' && hasSalesmen && <button className="b no-print" id="aged-print" onClick={printList}>{t('salesman.print')}</button>}
      </div>
      <div className="mut small no-print" style={{ marginBottom: 8 }}>{t('aged.hint')}</div>
      {r.error && <ErrorNote error={r.error} onRetry={r.reload} />}
      {!r.data ? <Loading /> : grouped ? (
        by.data!.salesmen.length === 0 ? <div className="mut">{t('aged.nothing')}</div> : (
          <>
            {by.data!.salesmen.map((g) => (
              <section key={g.salesmanId ?? 'none'} className="salesman-group" style={{ marginBottom: 18 }}>
                <h3 style={{ margin: '4px 0 6px' }}>{g.salesmanId ? local(g.name, g.nameAr) : t('salesman.none')} · <span className="ltr">{fmt(g.total)}</span></h3>
                <div className="mut small print-only">{title} · {t('asOf')} {by.data!.asOf}</div>
                {table(g.customers)}
              </section>
            ))}
          </>
        )
      ) : flat.data!.rows.length === 0 ? <div className="mut">{t('aged.nothing')}</div> : table(flat.data!.rows)}
    </div>
  );
}
