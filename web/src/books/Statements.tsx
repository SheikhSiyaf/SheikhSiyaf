// Statements: owner summary (one page), balance sheet, cash flow, the P&L in columns, and the VAT return worksheet.
// Every account name opens its ledger (drill-down to the transactions).
import { useState, type ReactNode } from 'react';
import { mayDo } from '../may.ts';
import { treeRows, visibleRows, type TreeRow } from './accountTree.ts';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, useLocalName, type Key } from '../i18n.tsx';
import { settlementLines } from '../../../src/books/vatSettlement.ts';
import { fmt, toMinor, fromMinor } from '../money.ts';
import { today, queryDate } from '../router.ts';
import { ErrorNote, Loading, errorText } from '../ui.tsx';
import { useGo } from '../sales/common.tsx';
import { downloadServerPdf } from '../print/Print.tsx';

interface Line { accountId: string; code?: string; name: string; nameAr: string | null; amount: string; group?: string }
const monthEnd = (d: string) => new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7), 0)).toISOString().slice(0, 10);
const prevMonthEnd = (d: string) => new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, 0)).toISOString().slice(0, 10);
const neg = (v: string) => toMinor(v) < 0n;
const Amt = ({ v, strong }: { v: string | null | undefined; strong?: boolean }) =>
  v == null ? <>—</> : <span className={`ltr ${neg(v) ? 'bad' : ''}`}>{strong ? <b>{fmt(v)}</b> : fmt(v)}</span>;
const change = (a: string, b: string) => fromMinor(toMinor(a) - toMinor(b));
const changePct = (a: string, b: string) => { const x = toMinor(b); return x === 0n ? null : Number(((toMinor(a) - x) * 1000n) / (x < 0n ? -x : x)) / 10; };

/** An account name that opens its general ledger. */
export function AccountLink({ books, l }: { books: CompanyBooks; l: { accountId: string; name: string; nameAr: string | null } }) {
  const local = useLocalName();
  const go = useGo(books.company.id);
  return <button className="link drill" onClick={() => go('Ledger', 'general-ledger', l.accountId)}>{local(l.name, l.nameAr)}</button>;
}

/** Parents with sub-accounts can be folded: open, a parent shows its own figures; folded, it shows everything under it. */
export function useTree(books: CompanyBooks) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const toggle = (id: string) => setCollapsed((c) => { const n = new Set(c); if (!n.delete(id)) n.add(id); return n; });
  /** The rows to draw, in tree order, each with the figures to show (minor units, one per column). */
  const rows = (ids: string[], amountOf: (id: string) => bigint[]) => visibleRows(treeRows(ids, books.accounts, amountOf), collapsed)
    .map((r) => ({ ...r, shown: r.hasChildren && collapsed.has(r.id) ? r.total : r.heading ? r.own.map(() => 0n) : r.own, folded: collapsed.has(r.id) }));
  return { rows, toggle, collapsed };
}
export type ShownRow = TreeRow & { shown: bigint[]; folded: boolean };

/** The name cell of a report line: indented by level, with a fold button on parents; a parent that is only a heading is not a link. */
export function TreeName({ books, row, l, toggle }: { books: CompanyBooks; row: ShownRow; l?: { accountId: string; name: string; nameAr: string | null }; toggle: (id: string) => void }) {
  const { t } = useI18n();
  const local = useLocalName();
  const acc = books.accounts.find((a) => a.id === row.id);
  const line = l ?? (acc ? { accountId: acc.id, name: acc.name, nameAr: acc.nameAr } : { accountId: row.id, name: '', nameAr: null });
  return (
    <td className="indent" style={{ paddingInlineStart: 22 + row.level * 18 }}>
      {row.hasChildren
        ? <button className="link fold" aria-expanded={!row.folded} title={t(row.folded ? 'rep.expand' : 'rep.collapse')} onClick={() => toggle(row.id)}>{row.folded ? '▸' : '▾'}</button>
        : row.level > 0 && <span className="fold-gap" />}
      {row.heading ? <b>{local(line.name, line.nameAr)}</b> : <AccountLink books={books} l={line} />}
      {row.hasChildren && row.folded && <span className="mut small" title={t('rep.inclSub')}> *</span>}
    </td>
  );
}

// ------------------------------------------------------------------ owner summary
interface Summary {
  asOf: string; monthStart: string; lastStart: string; lastEnd: string; yearStart: string;
  month: { revenue: string; grossProfit: string; netProfit: string }; lastMonth: { revenue: string; grossProfit: string; netProfit: string }; yearToDate: { revenue: string; grossProfit: string; netProfit: string };
  position: { cash: string; receivables: string; overdue: string; payables: string; inventory: string; vatDue: string; workingCapital: string };
  ratios: { grossMargin: number | null; netMargin: number | null; currentRatio: number | null; quickRatio: number | null; debtorDays: number | null; creditorDays: number | null };
  topCustomers: { id: string; name: string; nameAr: string | null; amount: string }[]; topExpenses: Line[];
}

export function OwnerSummary({ books }: { books: CompanyBooks }) {
  const { t, lang, has } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const [asOf, setAsOf] = useState(today());
  const s = useApi<Summary>(`/api/companies/${books.company.id}/reports/owner-summary?asOf=${asOf}`);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [pdfErr, setPdfErr] = useState<string>();
  const monthName = (d: string) => new Date(`${d.slice(0, 7)}-01T00:00:00Z`).toLocaleString(lang === 'ar' ? 'ar-SA-u-ca-gregory-nu-latn' : 'en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  if (s.error) return <ErrorNote error={s.error} onRetry={s.reload} />;
  const d = s.data;
  const reviewed = books.reviewedUpTo;
  const row = (k: Key, f: 'revenue' | 'grossProfit' | 'netProfit') => d && (
    <tr key={k}><td>{t(k)}</td><td className="num"><Amt v={d.month[f]} strong /></td><td className="num"><Amt v={d.lastMonth[f]} /></td>
      <td className="num small">{changePct(d.month[f], d.lastMonth[f]) === null ? '—' : <span className={changePct(d.month[f], d.lastMonth[f])! < 0 ? 'bad' : 'good-text'}>{changePct(d.month[f], d.lastMonth[f])! > 0 ? '+' : ''}{changePct(d.month[f], d.lastMonth[f])}%</span>}</td>
      <td className="num"><Amt v={d.yearToDate[f]} /></td></tr>);
  const ratio = (k: Key, v: number | null, unit: string) => <tr key={k}><td>{t(k)}</td><td className="num ltr">{v === null ? '—' : `${v}${unit}`}</td><td className="small mut">{t(`${k}Hint` as Key)}</td></tr>;
  return (
    <>
      <div className="actions" style={{ marginBottom: 10 }}>
        <label className="f">{t('asOf')}<input type="date" value={asOf} onChange={(e) => e.target.value && setAsOf(e.target.value)} /></label>
        <button className="b small" id="rep-monthly-pdf" disabled={pdfBusy} title={t('rep.monthlyPdfHint')} onClick={() => {
          setPdfBusy(true); setPdfErr(undefined);
          void downloadServerPdf(`/api/companies/${books.company.id}/reports/monthly-summary.pdf?month=${asOf.slice(0, 7)}`, 'monthly-summary.pdf')
            .then((ok) => { if (!ok) setPdfErr(t('rep.monthlyPdfFailed')); }).catch((e) => setPdfErr(errorText(t, has, e))).finally(() => setPdfBusy(false));
        }}>{t('rep.monthlyPdf')}</button>
        <span className="spacer" />
        {reviewed && <span className="badge good" style={{ whiteSpace: 'normal' }}>✓ {t('rv.reviewedUpTo', { month: monthName(reviewed.periodEnd), name: reviewed.signedBy })}</span>}
      </div>
      {pdfErr && <div className="notice bad small" role="alert">{pdfErr}</div>}
      {!d ? <Loading /> : <>
        <div className="grid">
          <button className="card fig" onClick={() => go('Bank', 'accounts')}><small>{t('rep.cash')}</small><b className="ltr">{fmt(d.position.cash)}</b><small>{books.company.currency}</small></button>
          <button className="card fig" onClick={() => go('Reports', 'aged-receivables')}><small>{t('rep.receivables')}</small><b className="ltr">{fmt(d.position.receivables)}</b>
            <small className={toMinor(d.position.overdue) > 0n ? 'bad' : ''}>{t('rep.overdueAmt', { amount: fmt(d.position.overdue) })}</small></button>
          <button className="card fig" onClick={() => go('Reports', 'aged-payables')}><small>{t('rep.payables')}</small><b className="ltr">{fmt(d.position.payables)}</b><small>{books.company.currency}</small></button>
          <button className="card fig" onClick={() => go('Reports', 'vat-return')}><small>{t('rep.vatDue')}</small><b className="ltr">{fmt(d.position.vatDue)}</b><small>{t('rep.fromBooks')}</small></button>
        </div>
        <div className="grid two">
          <div className="card">
            <h2>{t('rep.results')}</h2>
            <div className="wrap"><table>
              <thead><tr><th /><th className="num">{monthName(d.monthStart)}</th><th className="num">{monthName(d.lastStart)}</th><th className="num">{t('rep.change')}</th><th className="num">{t('rep.ytd')}</th></tr></thead>
              <tbody>{row('reports.sales', 'revenue')}{row('reports.grossProfit', 'grossProfit')}{row('reports.netProfit', 'netProfit')}</tbody>
            </table></div>
          </div>
          <div className="card">
            <h2>{t('rep.ratios')}</h2>
            <div className="wrap"><table><tbody>
              {ratio('rep.grossMargin', d.ratios.grossMargin, '%')}{ratio('rep.netMargin', d.ratios.netMargin, '%')}
              {ratio('rep.currentRatio', d.ratios.currentRatio, '')}{ratio('rep.quickRatio', d.ratios.quickRatio, '')}
              {ratio('rep.debtorDays', d.ratios.debtorDays, ` ${t('rep.days')}`)}{ratio('rep.creditorDays', d.ratios.creditorDays, ` ${t('rep.days')}`)}
              <tr><td>{t('rep.workingCapital')}</td><td className="num"><Amt v={d.position.workingCapital} /></td><td className="small mut">{t('rep.workingCapitalHint')}</td></tr>
            </tbody></table></div>
          </div>
        </div>
        <div className="grid two">
          <div className="card"><h2>{t('rep.topCustomers')}</h2>
            {d.topCustomers.length === 0 ? <div className="mut small">{t('reports.noActivity')}</div> : <div className="wrap"><table><tbody>{d.topCustomers.map((c) => (
              <tr key={c.id}><td><button className="link" onClick={() => go('Sales', 'customers', c.id)}>{local(c.name, c.nameAr)}</button></td><td className="num"><Amt v={c.amount} /></td></tr>))}</tbody></table></div>}</div>
          <div className="card"><h2>{t('rep.topExpenses')}</h2>
            {d.topExpenses.length === 0 ? <div className="mut small">{t('reports.noActivity')}</div> : <div className="wrap"><table><tbody>{d.topExpenses.map((l) => (
              <tr key={l.accountId}><td><AccountLink books={books} l={l} /></td><td className="num"><Amt v={l.amount} /></td></tr>))}</tbody></table></div>}</div>
        </div>
        <p className="mut small">{t('rep.summaryNote', { start: d.yearStart })}</p>
      </>}
    </>
  );
}

// ------------------------------------------------------------------ balance sheet
interface Bs { asOf: string; fyStart: string; sections: Record<string, Line[]>; totals: Record<string, string>; balances: boolean }

export function BalanceSheet({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const [asOf, setAsOf] = useState(today());
  const [cmp, setCmp] = useState<'none' | 'month' | 'year'>('year');
  const tree = useTree(books);
  const compareTo = cmp === 'month' ? prevMonthEnd(asOf) : cmp === 'year' ? `${+asOf.slice(0, 4) - 1}-12-31` : '';
  const r = useApi<{ current: Bs; compare: Bs | null }>(`/api/companies/${books.company.id}/reports/balance-sheet?asOf=${asOf}${compareTo ? `&compareTo=${compareTo}` : ''}`);
  if (r.error) return <ErrorNote error={r.error} onRetry={r.reload} />;
  const d = r.data;
  const c = books.company.currency;
  const other = (sec: string, id: string) => d?.compare?.sections[sec]?.find((l) => l.accountId === id)?.amount ?? (d?.compare ? '0.00' : null);
  const section = (sec: string, title: Key, total: Key, totKey: string) => {
    const ids = [...new Set([...(d!.current.sections[sec] ?? []), ...(d!.compare?.sections[sec] ?? [])].map((l) => l.accountId))];
    const lineOf = (id: string) => d!.current.sections[sec]?.find((l) => l.accountId === id) ?? { ...d!.compare!.sections[sec]!.find((l) => l.accountId === id)!, amount: '0.00' };
    const shown = tree.rows(ids, (id) => [toMinor(lineOf(id).amount), toMinor(other(sec, id) ?? '0')]);
    return (
      <>
        <tr className="section"><td colSpan={d!.compare ? 3 : 2}><b>{t(title)}</b></td></tr>
        {shown.map((r) => <tr key={r.id}><TreeName books={books} row={r} l={r.heading ? undefined : lineOf(r.id)} toggle={tree.toggle} /><td className="num"><Amt v={fromMinor(r.shown[0]!)} /></td>{d!.compare && <td className="num mut"><Amt v={fromMinor(r.shown[1]!)} /></td>}</tr>)}
        <tr className="subtotal"><td>{t(total)}</td><td className="num"><Amt v={d!.current.totals[totKey]} /></td>{d!.compare && <td className="num"><Amt v={d!.compare.totals[totKey]} /></td>}</tr>
      </>
    );
  };
  const extra = (k: Key, key: string) => <tr><td className="indent">{t(k)}</td><td className="num"><Amt v={d!.current.totals[key]} /></td>{d!.compare && <td className="num mut"><Amt v={d!.compare.totals[key]} /></td>}</tr>;
  const grand = (k: Key, key: string) => <tr className="total grand"><td>{t(k)}</td><td className="num"><Amt v={d!.current.totals[key]} strong /></td>{d!.compare && <td className="num"><Amt v={d!.compare.totals[key]} /></td>}</tr>;
  return (
    <div className="card">
      <div className="actions" style={{ marginBottom: 8 }}>
        <h2 style={{ margin: 0 }}>{t('sub.balance-sheet')}</h2><span className="spacer" />
        <label className="f">{t('asOf')}<input type="date" value={asOf} onChange={(e) => e.target.value && setAsOf(e.target.value)} /></label>
        <label className="f">{t('rep.compareWith')}<select value={cmp} onChange={(e) => setCmp(e.target.value as typeof cmp)}>
          <option value="none">{t('rep.noCompare')}</option><option value="month">{t('rep.lastMonthEnd')}</option><option value="year">{t('rep.lastYearEnd')}</option></select></label>
      </div>
      {!d ? <Loading /> : <>
        {!d.current.balances && <div className="notice bad">{t('reports.outOfBalance')}</div>}
        <div className="wrap"><table className="pnl">
          <thead><tr><th>{t('reports.particulars')}</th><th className="num">{d.current.asOf} ({c})</th>{d.compare && <th className="num">{d.compare.asOf}</th>}</tr></thead>
          <tbody>
            {section('nonCurrentAssets', 'rep.nonCurrentAssets', 'rep.totalNonCurrentAssets', 'nonCurrentAssets')}
            {section('currentAssets', 'rep.currentAssets', 'rep.totalCurrentAssets', 'currentAssets')}
            {grand('rep.totalAssets', 'assets')}
            {section('currentLiabilities', 'rep.currentLiabilities', 'rep.totalCurrentLiabilities', 'currentLiabilities')}
            {section('nonCurrentLiabilities', 'rep.nonCurrentLiabilities', 'rep.totalNonCurrentLiabilities', 'nonCurrentLiabilities')}
            {section('equity', 'rep.equity', 'rep.capital', 'capital')}
            {extra('rep.earlierYears', 'earlierYears')}{extra('rep.thisYear', 'thisYear')}
            <tr className="subtotal"><td>{t('rep.totalEquity')}</td><td className="num"><Amt v={d.current.totals.equity} /></td>{d.compare && <td className="num"><Amt v={d.compare.totals.equity} /></td>}</tr>
            {grand('rep.totalLiabilitiesEquity', 'liabilitiesAndEquity')}
          </tbody>
        </table></div>
        <p className="mut small">{t('rep.bsNote', { start: d.current.fyStart })}</p>
      </>}
    </div>
  );
}

// ------------------------------------------------------------------ cash flow
interface Cf { from: string; to: string; sections: Record<string, Line[]>; totals: Record<string, string>; opening: string; closing: string; agrees: boolean }

export function CashFlow({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const [from, setFrom] = useState(`${today().slice(0, 4)}-01-01`);
  const [to, setTo] = useState(today());
  const r = useApi<Cf>(`/api/companies/${books.company.id}/reports/cash-flow?from=${from}&to=${to}`);
  if (r.error) return <ErrorNote error={r.error} onRetry={r.reload} />;
  const d = r.data;
  const sec = (k: string, title: Key, total: Key) => (
    <>
      <tr className="section"><td colSpan={2}><b>{t(title)}</b></td></tr>
      {(d!.sections[k] ?? []).map((l) => <tr key={l.accountId}><td className="indent"><AccountLink books={books} l={l} /></td><td className="num"><Amt v={l.amount} /></td></tr>)}
      {(d!.sections[k] ?? []).length === 0 && <tr><td className="indent mut">—</td><td /></tr>}
      <tr className="subtotal"><td>{t(total)}</td><td className="num"><Amt v={d!.totals[k]} /></td></tr>
    </>
  );
  return (
    <div className="card">
      <div className="actions" style={{ marginBottom: 8 }}>
        <h2 style={{ margin: 0 }}>{t('sub.cash-flow')}</h2><span className="spacer" />
        <label className="f">{t('from')}<input type="date" value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} /></label>
        <label className="f">{t('to')}<input type="date" value={to} onChange={(e) => e.target.value && setTo(e.target.value)} /></label>
      </div>
      {!d ? <Loading /> : <>
        {!d.agrees && <div className="notice bad">{t('rep.cfNotAgree')}</div>}
        <div className="wrap"><table className="pnl">
          <thead><tr><th>{t('reports.particulars')}</th><th className="num">{t('reports.total')} ({books.company.currency})</th></tr></thead>
          <tbody>
            <tr className="total"><td>{t('rep.openingCash')}</td><td className="num"><Amt v={d.opening} /></td></tr>
            {sec('operating', 'rep.operating', 'rep.netOperating')}
            {sec('investing', 'rep.investing', 'rep.netInvesting')}
            {sec('financing', 'rep.financing', 'rep.netFinancing')}
            <tr className="total"><td>{t('rep.netChange')}</td><td className="num"><Amt v={d.totals.net} /></td></tr>
            <tr className="total grand"><td>{t('rep.closingCash')}</td><td className="num"><Amt v={d.closing} strong /></td></tr>
          </tbody>
        </table></div>
        <p className="mut small">{t('rep.cfNote')}</p>
      </>}
    </div>
  );
}

// ------------------------------------------------------------------ P&L in columns
interface Pnl { from: string; to: string; lines: Line[]; revenue: string; costOfSales: string; grossProfit: string; indirectExpenses: string; otherIncome: string; netProfit: string }
type Compare = 'none' | 'previous' | 'lastYear' | 'monthly';

export function PnlStatement({ books, from, to }: { books: CompanyBooks; from: string; to: string }) {
  const { t, lang } = useI18n();
  const [compare, setCompare] = useState<Compare>('none');
  const [cc, setCc] = useState('');
  const local = useLocalName();
  const tree = useTree(books);
  const r = useApi<{ columns: Pnl[] }>(`/api/companies/${books.company.id}/reports/pnl-columns?from=${from}&to=${to}&compare=${compare}${cc ? `&cc=${cc}` : ''}`);
  const cols = r.data?.columns ?? [];
  const two = cols.length === 2 && compare !== 'monthly';
  const label = (p: Pnl) => (compare === 'monthly' ? new Date(`${p.from.slice(0, 7)}-01T00:00:00Z`).toLocaleString(lang === 'ar' ? 'ar-SA-u-ca-gregory-nu-latn' : 'en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' })
    : `${p.from} – ${p.to}`);
  const ids = (g: string) => [...new Map(cols.flatMap((c) => c.lines.filter((l) => l.group === g)).map((l) => [l.accountId, l])).values()];
  const amt = (c: Pnl, id: string) => c.lines.find((l) => l.accountId === id)?.amount ?? '0.00';
  const variance = (a: string, b: string) => <><td className="num"><Amt v={change(a, b)} /></td><td className="num small">{changePct(a, b) === null ? '—' : `${changePct(a, b)! > 0 ? '+' : ''}${changePct(a, b)}%`}</td></>;
  const lines = (g: string) => {
    const known = ids(g);
    return tree.rows(known.map((l) => l.accountId), (id) => cols.map((c) => toMinor(amt(c, id)))).map((r) => {
      const v = r.shown.map(fromMinor);
      return <tr key={r.id}><TreeName books={books} row={r} l={known.find((l) => l.accountId === r.id)} toggle={tree.toggle} />{v.map((x, i) => <td key={i} className="num"><Amt v={x} /></td>)}{two && variance(v[0]!, v[1]!)}</tr>;
    });
  };
  const head = (k: Key) => <tr className="section"><td colSpan={cols.length + (two ? 3 : 1)}><b>{t(k)}</b></td></tr>;
  const sub = (k: Key, f: keyof Pnl, cls = 'subtotal', loss?: Key) => {
    const v0 = String(cols[0]?.[f] ?? '0');
    return <tr className={cls}><td>{loss && neg(v0) ? t(loss) : t(k)}</td>{cols.map((c, i) => <td key={i} className="num"><Amt v={String(c[f])} strong={cls.includes('grand')} /></td>)}{two && variance(String(cols[0]![f]), String(cols[1]![f]))}</tr>;
  };
  return (
    <>
      <div className="actions" style={{ marginBottom: 8 }}>
        <label className="f">{t('rep.view')}<select id="pnl-compare" value={compare} onChange={(e) => setCompare(e.target.value as Compare)}>
          {(['none', 'previous', 'lastYear', 'monthly'] as const).map((x) => <option key={x} value={x}>{t(`rep.cmp.${x}`)}</option>)}</select></label>
        {books.costCentres.length > 0 && <label className="f">{t('rep.costCentre')}<select id="pnl-cc" value={cc} onChange={(e) => setCc(e.target.value)}>
          <option value="">{t('rep.allCostCentres')}</option>
          {books.costCentres.map((x) => <option key={x.id} value={x.id}>{local(x.name, x.nameAr)}</option>)}
          <option value="none">{t('rep.noCostCentre')}</option></select></label>}
      </div>
      {r.error && <ErrorNote error={r.error} onRetry={r.reload} />}
      {!r.data ? <Loading /> : (
        <div className="wrap"><table className="pnl">
          <thead><tr><th>{t('reports.particulars')}</th>{cols.map((c, i) => <th key={i} className="num">{cols.length === 1 ? `${t('reports.total')} (${books.company.currency})` : label(c)}</th>)}
            {two && <><th className="num">{t('rep.change')}</th><th className="num">%</th></>}</tr></thead>
          <tbody>
            {head('reports.sales')}{lines('revenue')}{sub('reports.totalSales', 'revenue')}
            {head('reports.costOfSales')}{lines('cost_of_sales')}{sub('reports.totalCostOfSales', 'costOfSales')}
            {sub('reports.grossProfit', 'grossProfit', 'total', 'reports.grossLoss')}
            {head('reports.indirectExpenses')}{lines('indirect_expense')}{sub('reports.totalIndirectExpenses', 'indirectExpenses')}
            {head('reports.indirectIncome')}{lines('other_income')}{sub('reports.totalIndirectIncome', 'otherIncome')}
            {sub('reports.netProfit', 'netProfit', 'total grand', 'reports.netLoss')}
          </tbody>
        </table></div>
      )}
    </>
  );
}

// ------------------------------------------------------------------ VAT return worksheet
interface VatRow { net: string; vat: string; adjust: string }
interface VatReturn { from: string; to: string; country: string; sales: Record<string, VatRow>; purchases: Record<string, VatRow>; outputVat: string; inputVat: string; netVat: string;
  books: { outputVat: string; inputVat: string; netVat: string }; agreesWithBooks: boolean;
  unplaced?: { entryId: string; date: string; memo: string; account: string; vat: string }[]; settled?: { id: string; date: string } | null }

/** Pay VAT: the settlement of the period recorded in the books (not a payment to ZATCA). Shows the entry that will be posted, and posts it on one press. */
function PayVat({ books, d, from, to, onDone }: { books: CompanyBooks; d: VatReturn; from: string; to: string; onDone: () => void }) {
  const { t, has } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const banks = books.accounts.filter((a) => a.isBank && a.type === 'asset');
  const [account, setAccount] = useState(banks.length === 1 ? banks[0]!.id : '');
  const [date, setDate] = useState(today());
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  if (import.meta.env.VITE_DEMO === '1' || !books.canPost || !mayDo(books, 'journal.post')) return null;
  if (d.settled) return (
    <div className="notice" id="vat-paid" style={{ marginTop: 10 }}>{t('vatpay.already', { date: d.settled.date })}{' '}
      <button className="link" onClick={() => go('Journal', 'entries')}>{t('vatpay.view')}</button></div>);
  const output = toMinor(d.books.outputVat), input = toMinor(d.books.inputVat), net = output - input;
  if (output === 0n && input === 0n) return null;
  const byCode = (c: string) => books.accounts.find((a) => a.code === c);
  const out = byCode('2100'), inn = byCode('1200'), bank = banks.find((a) => a.id === account);
  if (!out || !inn) return null;
  const lines = settlementLines(output, input, { output: out.id, input: inn.id }, net !== 0n ? (bank?.id ?? 'bank') : null);
  const name = (id: string) => id === out.id ? local(out.name, out.nameAr) : id === inn.id ? local(inn.name, inn.nameAr) : bank ? local(bank.name, bank.nameAr) : t('vatpay.chooseAccount');
  const refund = net < 0n;
  const record = async () => {
    setBusy(true); setMsg({});
    try { await api(`/api/companies/${books.company.id}/vat-settlements`, { body: { from, to, date, accountId: net !== 0n ? account : undefined } }); setMsg({ ok: t('vatpay.done') }); onDone(); }
    catch (e) { setMsg({ bad: errorText(t, has, e) }); } finally { setBusy(false); }
  };
  return (
    <div className="card" id="vat-pay" style={{ marginTop: 10 }}>
      <h3 style={{ margin: '0 0 4px' }}>{t(refund ? 'vatpay.titleRefund' : 'vatpay.title')}</h3>
      <div className="small mut">{t(books.company.country === 'OM' ? 'vatpay.introOM' : 'vatpay.intro')}</div>
      <div style={{ margin: '8px 0' }}><b>{t(net === 0n ? 'vatpay.even' : refund ? 'vatpay.refundable' : 'vatpay.payable', { amount: fmt(fromMinor(refund ? -net : net)) })}</b></div>
      {net !== 0n && (
        <div className="actions" style={{ marginBottom: 8 }}>
          <label className="f">{t(refund ? 'vatpay.receivedInto' : 'vatpay.paidFrom')}
            <select id="vat-pay-account" value={account} onChange={(e) => setAccount(e.target.value)}>
              <option value="">{t('vatpay.chooseAccount')}</option>
              {banks.map((a) => <option key={a.id} value={a.id}>{local(a.name, a.nameAr)}</option>)}
            </select></label>
          <label className="f">{t('vatpay.date')}<input id="vat-pay-date" type="date" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} /></label>
        </div>)}
      {net === 0n && <label className="f" style={{ marginBottom: 8 }}>{t('vatpay.date')}<input id="vat-pay-date" type="date" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} /></label>}
      <div className="small mut" style={{ marginBottom: 4 }}>{t('vatpay.entry')}</div>
      <div className="wrap"><table className="mini" id="vat-pay-entry"><thead><tr><th>{t('journal.account')}</th><th className="num">{t('debit')}</th><th className="num">{t('credit')}</th></tr></thead><tbody>
        {lines.map((l, i) => (<tr key={i}><td>{name(l.accountId)}</td><td className="num ltr">{l.debit ? fmt(l.debit) : ''}</td><td className="num ltr">{l.credit ? fmt(l.credit) : ''}</td></tr>))}
      </tbody></table></div>
      {msg.bad && <div className="notice bad" role="alert" style={{ marginTop: 8 }}>{msg.bad}</div>}
      {msg.ok && <div className="notice" style={{ marginTop: 8 }}>{msg.ok}</div>}
      <div className="actions" style={{ marginTop: 8 }}>
        <button className="b p" id="vat-pay-record" disabled={busy || (net !== 0n && !account)} onClick={() => void record()}>{t(net === 0n ? 'vatpay.recordClear' : refund ? 'vatpay.recordRefund' : 'vatpay.record')}</button>
      </div>
      <p className="small mut" style={{ marginBottom: 0 }}>{t('vatpay.note')}</p>
    </div>
  );
}

/** VAT typed into the Journal with no taxable amount: the worksheet cannot place it in a box. Listed with what to do, so the person need not hunt for it. */
function UnplacedVat({ rows, go }: { rows: NonNullable<VatReturn['unplaced']>; go: (module: string, sub?: string) => void }) {
  const { t } = useI18n();
  if (!rows.length) return null;
  return (
    <div className="card" id="vat-unplaced" style={{ marginTop: 10 }}>
      <b>{t('rep.vatUnplaced')}</b>
      <div className="small mut" style={{ margin: '4px 0 8px' }}>{t('rep.vatUnplacedHow')}</div>
      <div className="wrap"><table className="mini"><thead><tr><th>{t('doc.date')}</th><th>{t('doc.description')}</th><th>{t('rep.vatUnplacedAcct')}</th><th className="num">{t('rep.vatAmount')}</th></tr></thead><tbody>
        {rows.map((x) => (<tr key={`${x.entryId}${x.account}`}><td className="ltr">{x.date}</td><td>{x.memo || '—'}</td>
          <td>{t(x.account === '2100' ? 'rep.vatOutputAcct' : 'rep.vatInputAcct')}</td><td className="num ltr">{fmt(x.vat)}</td></tr>))}
      </tbody></table></div>
      <div className="actions" style={{ marginTop: 8 }}><button className="b" id="vat-unplaced-open" onClick={() => go('Journal', 'entries')}>{t('rep.vatUnplacedOpen')}</button></div>
    </div>
  );
}

export function VatReturnSheet({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const go = useGo(books.company.id);
  const q = (() => { const d = new Date(); const m = d.getUTCMonth() - (d.getUTCMonth() % 3) - 3; return new Date(Date.UTC(d.getUTCFullYear(), m, 1)).toISOString().slice(0, 10); })();
  const [from, setFrom] = useState(queryDate('from') ?? q);
  const [to, setTo] = useState(queryDate('to') ?? monthEnd(new Date(Date.UTC(+q.slice(0, 4), +q.slice(5, 7) + 1, 1)).toISOString().slice(0, 10)));
  const r = useApi<VatReturn>(`/api/companies/${books.company.id}/reports/vat-return?from=${from}&to=${to}`);
  if (r.error) return <ErrorNote error={r.error} onRetry={r.reload} />;
  const d = r.data;
  const row = (box: string, k: Key, x: VatRow | undefined, showVat = true): ReactNode => (
    <tr><td className="ltr small mut">{box}</td><td>{t(k)}</td><td className="num"><Amt v={x?.net ?? '0.00'} /></td><td className="num"><Amt v={x?.adjust ?? '0.00'} /></td><td className="num">{showVat ? <Amt v={x?.vat ?? '0.00'} /> : '—'}</td></tr>
  );
  const sum = (o: Record<string, VatRow>) => ({ net: fromMinor(Object.values(o).reduce((s, x) => s + toMinor(x.net), 0n)), adjust: fromMinor(Object.values(o).reduce((s, x) => s + toMinor(x.adjust), 0n)),
    vat: fromMinor(Object.values(o).reduce((s, x) => s + toMinor(x.vat), 0n)) });
  return (
    <div className="card">
      <div className="actions" style={{ marginBottom: 8 }}>
        <h2 style={{ margin: 0 }}>{t('rep.vatReturnSA')}</h2><span className="spacer" />
        <label className="f">{t('from')}<input type="date" value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} /></label>
        <label className="f">{t('to')}<input type="date" value={to} onChange={(e) => e.target.value && setTo(e.target.value)} /></label>
        <a className="b small" id="vat-pdf" href={`/api/companies/${books.company.id}/reports/vat-return.pdf?from=${from}&to=${to}`} target="_blank" rel="noopener">{t('rep.vatPdf')}</a>
      </div>
      {!d ? <Loading /> : <>
        <div className="wrap"><table>
          <thead><tr><th>{t('rep.box')}</th><th>{t('reports.particulars')}</th><th className="num">{t('rep.amountExVat')}</th><th className="num">{t('rep.adjustments')}</th><th className="num">{t('rep.vatAmount')}</th></tr></thead>
          <tbody>
            <tr className="section"><td colSpan={5}><b>{t('rep.vatOnSales')}</b></td></tr>
            {row('1', 'rep.saStandardSales', d.sales.standard)}
            {row('3 / 4', 'rep.zeroRatedSales', d.sales.zero, false)}
            {row('5', 'rep.exemptSales', d.sales.exempt, false)}
            <tr className="subtotal"><td className="ltr small mut">{'6'}</td><td>{t('rep.totalSales')}</td><td className="num"><Amt v={sum(d.sales).net} /></td><td className="num"><Amt v={sum(d.sales).adjust} /></td><td className="num"><Amt v={d.outputVat} /></td></tr>
            <tr className="section"><td colSpan={5}><b>{t('rep.vatOnPurchases')}</b></td></tr>
            {row('7', 'rep.standardPurchases', d.purchases.standard)}
            {row('10', 'rep.zeroRatedPurchases', d.purchases.zero, false)}
            {row('11', 'rep.exemptPurchases', d.purchases.exempt, false)}
            <tr className="subtotal"><td className="ltr small mut">{'12'}</td><td>{t('rep.totalPurchases')}</td><td className="num"><Amt v={sum(d.purchases).net} /></td><td className="num"><Amt v={sum(d.purchases).adjust} /></td><td className="num"><Amt v={d.inputVat} /></td></tr>
            <tr className="total grand"><td className="ltr small">{'13 / 16'}</td><td>{t('rep.netVatDue')}</td><td /><td /><td className="num"><Amt v={d.netVat} strong /></td></tr>
          </tbody>
        </table></div>
        <div className={`notice small ${d.agreesWithBooks ? '' : 'warn'}`} style={{ marginTop: 10 }}>
          {d.agreesWithBooks ? t('rep.vatAgrees') : t('rep.vatDiffers', { output: fmt(d.books.outputVat), input: fmt(d.books.inputVat), net: fmt(d.books.netVat) })}
        </div>
        {!d.agreesWithBooks && d.unplaced && <UnplacedVat rows={d.unplaced} go={go} />}
        <PayVat books={books} d={d} from={from} to={to} onDone={r.reload} />
        <p className="mut small">{t('rep.vatNoteSA')}</p>
      </>}
    </div>
  );
}

// ------------------------------------------------------------------ VAT return worksheet (Oman)
/** The boxes of the Omani VAT return that the books can fill from issued documents: 1a, 1b, 1c and 6a, with the VAT on sales and purchases. The other boxes (the GCC reverse charge, exports,
 *  imports, adjustments) are not recorded separately, so the sheet says to complete them on the Tax Authority's portal. Same figures as the Saudi worksheet, from the same report. */
export function OmanVatReturn({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const go = useGo(books.company.id);
  const q = (() => { const d = new Date(); const m = d.getUTCMonth() - (d.getUTCMonth() % 3) - 3; return new Date(Date.UTC(d.getUTCFullYear(), m, 1)).toISOString().slice(0, 10); })();
  const [from, setFrom] = useState(queryDate('from') ?? q);
  const [to, setTo] = useState(queryDate('to') ?? monthEnd(new Date(Date.UTC(+q.slice(0, 4), +q.slice(5, 7) + 1, 1)).toISOString().slice(0, 10)));
  const r = useApi<VatReturn>(`/api/companies/${books.company.id}/reports/vat-return?from=${from}&to=${to}`);
  if (r.error) return <ErrorNote error={r.error} onRetry={r.reload} />;
  const d = r.data;
  const row = (box: string, k: Key, x: VatRow | undefined, showVat = true): ReactNode => (
    <tr><td className="ltr small mut">{box}</td><td>{t(k)}</td><td className="num"><Amt v={x?.net ?? '0.00'} /></td><td className="num"><Amt v={x?.adjust ?? '0.00'} /></td><td className="num">{showVat ? <Amt v={x?.vat ?? '0.00'} /> : '—'}</td></tr>
  );
  // 6a: the value of all purchases without VAT. Purchases outside the scope of VAT are not part of it.
  const purchasesAll = (p: Record<string, VatRow>): VatRow => {
    const kinds = ['standard', 'zero', 'exempt'] as const;
    return { net: fromMinor(kinds.reduce((a, k) => a + toMinor(p[k]?.net ?? '0.00'), 0n)), adjust: fromMinor(kinds.reduce((a, k) => a + toMinor(p[k]?.adjust ?? '0.00'), 0n)), vat: p.standard?.vat ?? '0.00' };
  };
  return (
    <div className="card" id="om-vat-return">
      <div className="actions" style={{ marginBottom: 8 }}>
        <h2 style={{ margin: 0 }}>{t('om.vat.title')}</h2><span className="spacer" />
        <label className="f">{t('from')}<input type="date" value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} /></label>
        <label className="f">{t('to')}<input type="date" value={to} onChange={(e) => e.target.value && setTo(e.target.value)} /></label>
        <a className="b small" id="vat-pdf" href={`/api/companies/${books.company.id}/reports/vat-return.pdf?from=${from}&to=${to}`} target="_blank" rel="noopener">{t('rep.vatPdf')}</a>
      </div>
      {!d ? <Loading /> : <>
        <div className="wrap"><table>
          <thead><tr><th>{t('rep.box')}</th><th>{t('reports.particulars')}</th><th className="num">{t('rep.amountExVat')}</th><th className="num">{t('rep.adjustments')}</th><th className="num">{t('rep.vatAmount')}</th></tr></thead>
          <tbody>
            <tr className="section"><td colSpan={5}><b>{t('rep.vatOnSales')}</b></td></tr>
            {row('1a', 'om.vat.b1a', d.sales.standard)}
            {row('1b', 'om.vat.b1b', d.sales.zero, false)}
            {row('1c', 'om.vat.b1c', d.sales.exempt, false)}
            <tr className="subtotal"><td /><td>{t('om.vat.outputTotal')}</td><td /><td /><td className="num"><Amt v={d.outputVat} strong /></td></tr>
            <tr className="section"><td colSpan={5}><b>{t('rep.vatOnPurchases')}</b></td></tr>
            {row('6a', 'om.vat.b6a', purchasesAll(d.purchases))}
            <tr className="subtotal"><td /><td>{t('om.vat.inputTotal')}</td><td /><td /><td className="num"><Amt v={d.inputVat} strong /></td></tr>
            <tr className="total grand"><td /><td>{t('rep.netVatDue')}</td><td /><td /><td className="num"><Amt v={d.netVat} strong /></td></tr>
          </tbody>
        </table></div>
        <div className={`notice small ${d.agreesWithBooks ? '' : 'warn'}`} style={{ marginTop: 10 }}>
          {d.agreesWithBooks ? t('rep.vatAgrees') : t('rep.vatDiffers', { output: fmt(d.books.outputVat), input: fmt(d.books.inputVat), net: fmt(d.books.netVat) })}
        </div>
        {!d.agreesWithBooks && d.unplaced && <UnplacedVat rows={d.unplaced} go={go} />}
        <PayVat books={books} d={d} from={from} to={to} onDone={r.reload} />
        <p className="mut small" id="om-vat-note">{t('om.vat.note')}</p>
      </>}
    </div>
  );
}

// ------------------------------------------------------------------ Tax summary (companies outside Saudi Arabia, multi-country M2)
/** A plain summary of the tax on issued documents, by tax code, for a company that prepares its own return. It uses the company's own name for the tax
 *  and has no Saudi box numbers. The figures come from the same server report as the Saudi worksheet. */
export function TaxSummary({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const go = useGo(books.company.id);
  const tax = books.company.taxName || 'VAT';
  const q = (() => { const d = new Date(); const m = d.getUTCMonth() - (d.getUTCMonth() % 3) - 3; return new Date(Date.UTC(d.getUTCFullYear(), m, 1)).toISOString().slice(0, 10); })();
  const [from, setFrom] = useState(queryDate('from') ?? q);
  const [to, setTo] = useState(queryDate('to') ?? monthEnd(new Date(Date.UTC(+q.slice(0, 4), +q.slice(5, 7) + 1, 1)).toISOString().slice(0, 10)));
  const r = useApi<VatReturn>(`/api/companies/${books.company.id}/reports/vat-return?from=${from}&to=${to}`);
  if (r.error) return <ErrorNote error={r.error} onRetry={r.reload} />;
  const d = r.data;
  const row = (k: Key, x: VatRow | undefined): ReactNode => (
    <tr><td>{t(k)}</td><td className="num"><Amt v={x?.net ?? '0.00'} /></td><td className="num"><Amt v={x?.adjust ?? '0.00'} /></td><td className="num"><Amt v={x?.vat ?? '0.00'} /></td></tr>
  );
  const sum = (o: Record<string, VatRow>) => ({
    net: fromMinor(Object.values(o).reduce((s, x) => s + toMinor(x.net), 0n)), adjust: fromMinor(Object.values(o).reduce((s, x) => s + toMinor(x.adjust), 0n)),
    vat: fromMinor(Object.values(o).reduce((s, x) => s + toMinor(x.vat), 0n)) });
  return (
    <div className="card">
      <div className="actions" style={{ marginBottom: 8 }}>
        <h2 style={{ margin: 0 }}>{t('tax.title', { tax })}</h2><span className="spacer" />
        <label className="f">{t('from')}<input type="date" value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} /></label>
        <label className="f">{t('to')}<input type="date" value={to} onChange={(e) => e.target.value && setTo(e.target.value)} /></label>
        <a className="b small" id="vat-pdf" href={`/api/companies/${books.company.id}/reports/vat-return.pdf?from=${from}&to=${to}`} target="_blank" rel="noopener">{t('rep.vatPdf')}</a>
      </div>
      {!d ? <Loading /> : <>
        <div className="wrap"><table>
          <thead><tr><th>{t('reports.particulars')}</th><th className="num">{t('tax.colNet')}</th><th className="num">{t('rep.adjustments')}</th><th className="num">{t('tax.colTax')}</th></tr></thead>
          <tbody>
            <tr className="section"><td colSpan={4}><b>{t('tax.onSales', { tax })}</b></td></tr>
            {row('tax.standardSales', d.sales.standard)}
            {row('tax.zeroSales', d.sales.zero)}
            {row('tax.exemptSales', d.sales.exempt)}
            {row('tax.outSales', d.sales.out_of_scope)}
            <tr className="subtotal"><td>{t('tax.totalSales')}</td><td className="num"><Amt v={sum(d.sales).net} /></td><td className="num"><Amt v={sum(d.sales).adjust} /></td><td className="num"><Amt v={sum(d.sales).vat} strong /></td></tr>
            <tr className="section"><td colSpan={4}><b>{t('tax.onPurchases', { tax })}</b></td></tr>
            {row('tax.standardPurchases', d.purchases.standard)}
            {row('tax.zeroPurchases', d.purchases.zero)}
            {row('tax.exemptPurchases', d.purchases.exempt)}
            {row('tax.outPurchases', d.purchases.out_of_scope)}
            <tr className="subtotal"><td>{t('tax.totalPurchases')}</td><td className="num"><Amt v={sum(d.purchases).net} /></td><td className="num"><Amt v={sum(d.purchases).adjust} /></td><td className="num"><Amt v={sum(d.purchases).vat} strong /></td></tr>
            <tr className="total grand"><td>{t('tax.net', { tax })}</td><td /><td /><td className="num"><Amt v={d.netVat} strong /></td></tr>
          </tbody>
        </table></div>
        <div className={`notice small ${d.agreesWithBooks ? '' : 'warn'}`} style={{ marginTop: 10 }}>
          {d.agreesWithBooks ? t('tax.agrees', { tax }) : t('tax.differs', { tax, output: fmt(d.books.outputVat), input: fmt(d.books.inputVat), net: fmt(d.books.netVat) })}
        </div>
        {!d.agreesWithBooks && d.unplaced && <UnplacedVat rows={d.unplaced} go={go} />}
        <p className="mut small">{t('tax.note')}</p>
      </>}
    </div>
  );
}
