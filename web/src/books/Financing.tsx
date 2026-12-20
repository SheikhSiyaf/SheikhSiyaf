// Purchases > Financing (db/migrations/0178): a lease (IFRS 16) or an asset bought on instalments. A new financing is set up in one form, the software
// builds the schedule (principal and interest of every instalment), a person can edit it to match the bank's own figures, and it is saved as a draft
// or started. A started financing shows what is owed and the next instalment to pay: the principal reduces the liability, the interest goes to
// "Bank interest and finance costs". VAT is not handled here; VAT a supplier charges is entered as an ordinary bill.
import { useState } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, useLocalName, type Key } from '../i18n.tsx';
import { fmt, fromMinor, toMinor } from '../money.ts';
import { mayDo } from '../may.ts';
import { todayIn } from '../router.ts';
import { ErrorNote, Loading, errorText } from '../ui.tsx';
import { bankAccounts, useGo } from '../sales/common.tsx';

interface Row { id: string; number: string; kind: 'lease' | 'purchase'; name: string; nameAr: string | null; status: 'draft' | 'active'; startDate: string; termMonths: number; frequency: string;
  financed: string; outstanding: string; supplier: string | null; instalments: number; paid: number; due: number; nextDue: string | null }
interface Inst { id: string; no: number; dueDate: string; payment: string; interest: string; principal: string; balance: string; paid: boolean; paidOn: string | null; state: 'paid' | 'due' | 'upcoming' }
interface Detail { id: string; number: string; kind: 'lease' | 'purchase'; name: string; nameAr: string | null; contactId: string | null; supplier: string | null; status: 'draft' | 'active'; startDate: string; termMonths: number;
  frequency: string; timing: string; annualRatePct: string; financed: string; paidAtStart: string; assetAccountId: string; assetAccount: string; liabilityAccount: string; interestAccount: string;
  bankAccountId: string | null; costCentreId: string | null; registerAsset: boolean; usefulLifeMonths: number | null; residualValue: string; notes: string | null; assetNumber: string | null;
  instalments: Inst[]; outstanding: string; interestToCome: string; assetCost: string; ledgerLiability: string | null; agrees: boolean | null }
interface Edit { no: number; dueDate: string; payment: string; interest: string }
interface Preview { financed: string; payment: string; assetCost: string; rows: { no: number; dueDate: string; payment: string; interest: string; principal: string; balance: string }[]; totals: { payments: string; interest: string; principal: string } }

const FREQS = ['monthly', 'quarterly', 'semiannual', 'annual'] as const;
const clean = (s: string) => s.replace(/,/g, '').trim();
const minor = (s: string): bigint | null => { try { const v = clean(s); return v === '' ? null : toMinor(v); } catch { return null; } };

export function Financing({ books, item }: { books: CompanyBooks; item?: string }) {
  if (import.meta.env.VITE_DEMO === '1') return null;
  if (item === 'new') return <FinancingForm key="new" books={books} />;
  if (item) return <FinancingView key={item} books={books} id={item} />;
  return <FinancingList books={books} />;
}

function FinancingList({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const cur = books.company.currency;
  const list = useApi<Row[]>(`/api/companies/${books.company.id}/financings`);
  if (!list.data) return list.error ? <ErrorNote error={list.error} /> : <Loading />;
  return (
    <div className="card" id="financing-page">
      <div className="actions">
        <h2 style={{ margin: 0 }}>{t('fin.page')}</h2>
        <span className="spacer" />
        {books.canPost && mayDo(books, 'financing.make') && <button className="b p" id="financing-new" onClick={() => go('Purchases', 'financing', 'new')}>{t('fin.new')}</button>}
      </div>
      <p className="mut small">{t('fin.pageHint')}</p>
      {list.data.length === 0 ? <p className="mut" id="financing-empty">{t('fin.empty')}</p> : (
        <div className="tablewrap">
          <table className="tbl" id="financing-table">
            <thead><tr><th>{t('fin.f.number')}</th><th>{t('fin.f.name')}</th><th>{t('fin.f.kind')}</th><th>{t('fin.f.start')}</th><th className="num">{t('fin.f.owed')} ({cur})</th><th>{t('fin.f.next')}</th><th>{t('fin.f.status')}</th></tr></thead>
            <tbody>
              {list.data.map((r) => (
                <tr key={r.id}>
                  <td><button className="link" onClick={() => go('Purchases', 'financing', r.id)}>{r.number}</button></td>
                  <td>{local(r.name, r.nameAr)}{r.supplier ? <div className="mut small">{r.supplier}</div> : null}</td>
                  <td>{t(`fin.kind.${r.kind}` as Key)}</td><td>{r.startDate}</td><td className="num">{fmt(r.outstanding)}</td>
                  <td>{r.status === 'active' ? (r.nextDue ?? '–') : '–'}</td>
                  <td>{r.status === 'draft' ? <span className="tag">{t('fin.status.draft')}</span> : r.due > 0 ? <span className="tag warn">{t('fin.dueCount', { n: r.due })}</span> : t('fin.status.active')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** What the person has typed, worked out again: principal and balance of every instalment, and whether the last one clears the amount financed. */
function recompute(financed: bigint, rows: Edit[]) {
  let bal = financed;
  const out = rows.map((r) => {
    const p = minor(r.payment), i = minor(r.interest);
    const principal = p !== null && i !== null ? p - i : null;
    if (principal !== null) bal -= principal;
    return { ...r, principal: principal === null ? null : fromMinor(principal), balance: principal === null ? null : fromMinor(bal), bad: p === null || i === null || p <= 0n || i < 0n || (p !== null && i !== null && i > p) };
  });
  return { rows: out, left: bal, anyBad: out.some((r) => r.bad) };
}

function FinancingForm({ books, draft }: { books: CompanyBooks; draft?: Detail }) {
  const { t, has } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const cur = books.company.currency;
  const base = `/api/companies/${books.company.id}`;
  const suppliers = useApi<{ id: string; name: string; nameAr: string | null }[]>(`${base}/contacts?role=supplier`);
  const hasAssets = books.company.modules?.includes('Assets') ?? false;
  const [kind, setKind] = useState<'lease' | 'purchase'>(draft?.kind ?? 'lease');
  const [name, setName] = useState(draft?.name ?? '');
  const [supplierId, setSupplierId] = useState(draft?.contactId ?? '');
  const [startDate, setStartDate] = useState(draft?.startDate ?? todayIn(books.company.timezone));
  const [term, setTerm] = useState(String(draft?.termMonths ?? 60));
  const [frequency, setFrequency] = useState(draft?.frequency ?? 'monthly');
  const [timing, setTiming] = useState(draft?.timing ?? 'arrears');
  const [rate, setRate] = useState(draft?.annualRatePct ? String(Number(draft.annualRatePct)) : '');
  const [basis, setBasis] = useState<'amount' | 'payment'>('amount');
  const [figure, setFigure] = useState(draft?.financed ?? '');
  const [paidAtStart, setPaidAtStart] = useState(draft && Number(draft.paidAtStart) > 0 ? draft.paidAtStart : '');
  const [assetAccountId, setAssetAccountId] = useState(draft?.kind === 'purchase' ? draft.assetAccountId : '');
  const [bankId, setBankId] = useState(draft?.bankAccountId ?? '');
  const [costCentreId, setCostCentreId] = useState(draft?.costCentreId ?? '');
  const [register, setRegister] = useState(draft?.registerAsset ?? false);
  const [life, setLife] = useState(draft?.usefulLifeMonths ? String(draft.usefulLifeMonths) : '');
  const [notes, setNotes] = useState(draft?.notes ?? '');
  const [financed, setFinanced] = useState<string | null>(draft?.financed ?? null);
  const [rows, setRows] = useState<Edit[] | null>(draft ? draft.instalments.map((i) => ({ no: i.no, dueDate: i.dueDate, payment: i.payment, interest: i.interest })) : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  // changing anything the schedule is built from takes the schedule away, so what is shown is always what will be saved
  const changed = <T,>(set: (v: T) => void) => (v: T) => { set(v); setRows(null); setFinanced(null); };
  const params = () => ({
    kind, name: name.trim(), contactId: supplierId || null, startDate, termMonths: Number(term), frequency, timing, annualRatePct: clean(rate) || '0',
    paidAtStart: clean(paidAtStart) || null, assetAccountId: kind === 'purchase' ? assetAccountId || null : null, bankAccountId: bankId || null, costCentreId: costCentreId || null,
    registerAsset: register, usefulLifeMonths: register && life ? Number(life) : null, notes: notes.trim() || undefined,
  });
  const show = async () => {
    setBusy(true); setError(undefined);
    try {
      const p = await api<Preview>(`${base}/financings/preview`, { body: { ...params(), ...(basis === 'amount' ? { amountFinanced: clean(figure) } : { payment: clean(figure) }) } });
      setFinanced(p.financed); setRows(p.rows.map((r) => ({ no: r.no, dueDate: r.dueDate, payment: r.payment, interest: r.interest })));
    } catch (e) { setError(e); } finally { setBusy(false); }
  };
  const calc = rows && financed ? recompute(toMinor(financed), rows) : null;
  const clears = calc !== null && !calc.anyBad && calc.left === 0n && calc.rows.every((r, i) => i === calc.rows.length - 1 || (minor(r.balance ?? '') ?? -1n) >= 0n);
  const save = async (thenStart: boolean) => {
    if (!rows || !financed) return;
    setBusy(true); setError(undefined);
    try {
      const body = { ...params(), amountFinanced: financed, instalments: rows.map((r) => ({ dueDate: r.dueDate, payment: clean(r.payment), interest: clean(r.interest) })) };
      const r = draft ? await api<{ id: string }>(`${base}/financings/${draft.id}`, { method: 'PUT', body }) : await api<{ id: string }>(`${base}/financings`, { body });
      if (thenStart) await api(`${base}/financings/${r.id}/start`, { body: { bankAccountId: bankId || undefined } });
      go('Purchases', 'financing', r.id);
    } catch (e) { setError(e); } finally { setBusy(false); }
  };
  if (!books.canPost || !mayDo(books, 'financing.make')) return <div className="card"><p className="mut">{t('fin.noRight')}</p></div>;
  const assets = books.accounts.filter((a) => a.type === 'asset' && !a.isBank);
  const ready = name.trim() !== '' && /^\d{4}-\d{2}-\d{2}$/.test(startDate) && Number(term) > 0 && minor(figure) !== null && (kind === 'lease' || assetAccountId !== '') && (!register || kind === 'lease' || life !== '');
  return (
    <div className="card" id="financing-form">
      <h2>{draft ? t('fin.edit') : t('fin.new')}</h2>
      <p className="mut small">{t('fin.formHint')}</p>
      {error !== undefined && <div className="notice bad" role="alert">{errorText(t, has, error)}</div>}
      <div className="row" style={{ gap: 18, margin: '10px 0' }}>
        <label><input type="radio" name="fin-kind" id="fin-kind-lease" checked={kind === 'lease'} onChange={() => changed(setKind)('lease')} /> {t('fin.kind.lease')}</label>
        <label><input type="radio" name="fin-kind" id="fin-kind-purchase" checked={kind === 'purchase'} onChange={() => changed(setKind)('purchase')} /> {t('fin.kind.purchase')}</label>
      </div>
      <p className="mut small">{t(kind === 'lease' ? 'fin.kindHint.lease' : 'fin.kindHint.purchase')}</p>
      <div className="grid2">
        <label className="f">{t('fin.f.what')}<input id="fin-name" value={name} onChange={(e) => changed(setName)(e.target.value)} placeholder={t('fin.f.whatHint')} /></label>
        <label className="f">{t('fin.f.supplier')}
          <select id="fin-supplier" value={supplierId} onChange={(e) => changed(setSupplierId)(e.target.value)}>
            <option value="">{t('fin.none')}</option>
            {(suppliers.data ?? []).map((c) => <option key={c.id} value={c.id}>{local(c.name, c.nameAr)}</option>)}
          </select>
        </label>
        <label className="f">{t('fin.f.start')}<input id="fin-start" type="date" value={startDate} onChange={(e) => changed(setStartDate)(e.target.value)} /></label>
        <label className="f">{t('fin.f.term')}<input id="fin-term" className="num" inputMode="numeric" value={term} onChange={(e) => changed(setTerm)(e.target.value)} /></label>
        <label className="f">{t('fin.f.frequency')}
          <select id="fin-frequency" value={frequency} onChange={(e) => changed(setFrequency)(e.target.value)}>
            {FREQS.map((f) => <option key={f} value={f}>{t(`fin.freq.${f}` as Key)}</option>)}
          </select>
        </label>
        <label className="f">{t('fin.f.timing')}
          <select id="fin-timing" value={timing} onChange={(e) => changed(setTiming)(e.target.value)}>
            <option value="arrears">{t('fin.timing.arrears')}</option><option value="advance">{t('fin.timing.advance')}</option>
          </select>
        </label>
        <label className="f">{t('fin.f.rate')}<input id="fin-rate" className="num" inputMode="decimal" value={rate} onChange={(e) => changed(setRate)(e.target.value)} placeholder="0" /></label>
        <label className="f">{t('fin.f.paidAtStart')} ({cur})<input id="fin-paid" className="num" inputMode="decimal" value={paidAtStart} onChange={(e) => changed(setPaidAtStart)(e.target.value)} placeholder="0.00" /></label>
      </div>
      <div className="row" style={{ gap: 18, margin: '10px 0 4px' }}>
        <label><input type="radio" name="fin-basis" id="fin-basis-amount" checked={basis === 'amount'} onChange={() => changed(setBasis)('amount')} /> {t('fin.basis.amount')}</label>
        <label><input type="radio" name="fin-basis" id="fin-basis-payment" checked={basis === 'payment'} onChange={() => changed(setBasis)('payment')} /> {t('fin.basis.payment')}</label>
      </div>
      <label className="f" style={{ maxWidth: 260 }}>{t(basis === 'amount' ? 'fin.f.amountFinanced' : 'fin.f.instalment')} ({cur})
        <input id="fin-figure" className="num" inputMode="decimal" value={figure} onChange={(e) => changed(setFigure)(e.target.value)} />
      </label>
      <details style={{ margin: '10px 0' }}>
        <summary>{t('fin.more')}</summary>
        <div className="grid2" style={{ marginTop: 8 }}>
          {kind === 'purchase' && (
            <label className="f">{t('fin.f.assetAccount')}
              <select id="fin-asset-account" value={assetAccountId} onChange={(e) => changed(setAssetAccountId)(e.target.value)}>
                <option value="">{t('fin.choose')}</option>
                {assets.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
              </select>
            </label>
          )}
          <label className="f">{t('fin.f.bank')}
            <select id="fin-bank" value={bankId} onChange={(e) => changed(setBankId)(e.target.value)}>
              <option value="">{t('fin.choose')}</option>
              {bankAccounts(books).map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
            </select>
          </label>
          <label className="f">{t('fin.f.costCentre')}
            <select id="fin-cc" value={costCentreId} onChange={(e) => changed(setCostCentreId)(e.target.value)}>
              <option value="">{t('fin.none')}</option>
              {books.costCentres.map((c) => <option key={c.id} value={c.id}>{local(c.name, c.nameAr)}</option>)}
            </select>
          </label>
          <label className="f">{t('fin.f.notes')}<input id="fin-notes" value={notes} onChange={(e) => setNotes(e.target.value)} /></label>
        </div>
        {hasAssets && (
          <div style={{ marginTop: 8 }}>
            <label><input type="checkbox" id="fin-register" checked={register} onChange={(e) => changed(setRegister)(e.target.checked)} /> {t('fin.f.register')}</label>
            {register && <label className="f" style={{ maxWidth: 260 }}>{t(kind === 'lease' ? 'fin.f.lifeLease' : 'fin.f.life')}<input id="fin-life" className="num" inputMode="numeric" value={life} onChange={(e) => changed(setLife)(e.target.value)} placeholder={kind === 'lease' ? term : ''} /></label>}
          </div>
        )}
      </details>
      <div className="actions"><button className="b" id="fin-show" disabled={busy || !ready} onClick={() => void show()}>{t(rows ? 'fin.rebuild' : 'fin.show')}</button></div>
      {rows && financed && calc && (
        <>
          <h3 style={{ marginTop: 16 }}>{t('fin.schedule')}</h3>
          <p className="small"><span className="mut">{t('fin.liability')}</span> <b className="num" id="fin-financed">{fmt(financed)}</b> {cur}
            {Number(clean(paidAtStart) || 0) > 0 && <> · <span className="mut">{t('fin.assetCost')}</span> <b className="num">{fmt(fromMinor(toMinor(financed) + (minor(paidAtStart) ?? 0n)))}</b> {cur}</>}
          </p>
          <p className="mut small">{t('fin.editHint')}</p>
          <div className="tablewrap">
            <table className="tbl" id="fin-schedule">
              <thead><tr><th>#</th><th>{t('fin.f.due')}</th><th className="num">{t('fin.f.payment')}</th><th className="num">{t('fin.f.interest')}</th><th className="num">{t('fin.f.principal')}</th><th className="num">{t('fin.f.balance')}</th></tr></thead>
              <tbody>
                {calc.rows.map((r, i) => (
                  <tr key={r.no} className={r.bad ? 'bad' : undefined}>
                    <td>{r.no}</td><td className="ltr">{r.dueDate}</td>
                    <td className="num"><input className="num" style={{ width: 110 }} inputMode="decimal" value={rows[i]!.payment} aria-label={`${t('fin.f.payment')} ${r.no}`}
                      onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, payment: e.target.value } : x)))} /></td>
                    <td className="num"><input className="num" style={{ width: 110 }} inputMode="decimal" value={rows[i]!.interest} aria-label={`${t('fin.f.interest')} ${r.no}`}
                      onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, interest: e.target.value } : x)))} /></td>
                    <td className="num">{r.principal === null ? '–' : fmt(r.principal)}</td><td className="num">{r.balance === null ? '–' : fmt(r.balance)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot><tr><td colSpan={2}>{t('fin.total')}</td>
                <td className="num">{fmt(fromMinor(calc.rows.reduce((s, r) => s + (minor(r.payment) ?? 0n), 0n)))}</td>
                <td className="num" id="fin-total-interest">{fmt(fromMinor(calc.rows.reduce((s, r) => s + (minor(r.interest) ?? 0n), 0n)))}</td>
                <td className="num">{fmt(fromMinor(calc.rows.reduce((s, r) => s + (minor(r.payment) ?? 0n) - (minor(r.interest) ?? 0n), 0n)))}</td><td /></tr></tfoot>
            </table>
          </div>
          {!clears && <div className="notice warn" role="alert" id="fin-off">{calc.anyBad ? t('fin.badRow') : t('fin.off', { diff: fmt(fromMinor(calc.left < 0n ? -calc.left : calc.left)), cur })}</div>}
          <div className="actions" style={{ marginTop: 10 }}>
            <button className="b" id="fin-save" disabled={busy || !clears} onClick={() => void save(false)}>{t('fin.saveDraft')}</button>
            <button className="b p" id="fin-save-start" disabled={busy || !clears} onClick={() => void save(true)}>{t('fin.saveStart')}</button>
          </div>
        </>
      )}
    </div>
  );
}

function FinancingView({ books, id }: { books: CompanyBooks; id: string }) {
  const { t, has } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const cur = books.company.currency;
  const base = `/api/companies/${books.company.id}`;
  const d = useApi<Detail>(`${base}/financings/${id}`);
  const [bankId, setBankId] = useState('');
  const [date, setDate] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [editing, setEditing] = useState(false);
  if (!d.data) return d.error ? <ErrorNote error={d.error} /> : <Loading />;
  const f = d.data;
  const may = books.canPost && mayDo(books, 'financing.make');
  const next = f.instalments.find((i) => !i.paid);
  const run = async (fn: () => Promise<unknown>) => { setBusy(true); setError(undefined); try { await fn(); d.reload(); } catch (e) { setError(e); } finally { setBusy(false); } };
  if (editing && f.status === 'draft') return <FinancingForm books={books} draft={f} />;
  const bank = bankId || f.bankAccountId || '';
  return (
    <div className="card" id="financing-view">
      <div className="actions">
        <h2 style={{ margin: 0 }}>{f.number} · {local(f.name, f.nameAr)}</h2>
        <span className="spacer" />
        <button className="b" onClick={() => go('Purchases', 'financing')}>{t('fin.back')}</button>
      </div>
      <p className="mut small">{t(`fin.kind.${f.kind}` as Key)}{f.supplier ? ` · ${f.supplier}` : ''} · {f.startDate} · {f.termMonths} {t('fin.months')} · {Number(f.annualRatePct)}%</p>
      {error !== undefined && <div className="notice bad" role="alert">{errorText(t, has, error)}</div>}
      <div className="grid2 small" style={{ margin: '8px 0' }}>
        <div><span className="mut">{t('fin.assetCost')}</span> <b className="num">{fmt(f.assetCost)}</b> {cur} <span className="mut">({f.assetAccount}{f.assetNumber ? ` · ${f.assetNumber}` : ''})</span></div>
        <div><span className="mut">{t('fin.liability')}</span> <b className="num">{fmt(f.financed)}</b> {cur} <span className="mut">({f.liabilityAccount})</span></div>
        <div><span className="mut">{t('fin.f.owed')}</span> <b className="num" id="fin-outstanding">{fmt(f.outstanding)}</b> {cur}</div>
        <div><span className="mut">{t('fin.interestToCome')}</span> <b className="num">{fmt(f.interestToCome)}</b> {cur} <span className="mut">({f.interestAccount})</span></div>
      </div>
      {f.status === 'active' && f.agrees === false && <div className="notice warn" id="fin-disagree">{t('fin.disagree', { owed: fmt(f.outstanding), ledger: fmt(f.ledgerLiability ?? '0') })}</div>}
      {f.status === 'draft' && may && (
        <div className="actions" style={{ margin: '10px 0' }}>
          <button className="b p" id="fin-start-now" disabled={busy} onClick={() => void run(() => api(`${base}/financings/${f.id}/start`, { body: { bankAccountId: bank || undefined } }))}>{t('fin.start')}</button>
          <button className="b" id="fin-edit" disabled={busy} onClick={() => setEditing(true)}>{t('fin.edit')}</button>
          <button className="b" id="fin-delete" disabled={busy} onClick={() => void run(async () => { await api(`${base}/financings/${f.id}`, { method: 'DELETE' }); go('Purchases', 'financing'); })}>{t('fin.delete')}</button>
          {Number(f.paidAtStart) > 0 && (
            <label className="f" style={{ maxWidth: 260 }}>{t('fin.f.bank')}
              <select id="fin-start-bank" value={bank} onChange={(e) => setBankId(e.target.value)}><option value="">{t('fin.choose')}</option>{bankAccounts(books).map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}</select>
            </label>
          )}
        </div>
      )}
      {f.status === 'active' && next && may && (
        <div className="card" id="fin-pay" style={{ margin: '10px 0' }}>
          <b>{t('fin.payNext', { n: next.no })}</b>
          <p className="small">{t('fin.split', { principal: fmt(next.principal), interest: fmt(next.interest), cur })}</p>
          <div className="row" style={{ gap: 12, alignItems: 'flex-end' }}>
            <label className="f">{t('fin.f.paidOn')}<input id="fin-pay-date" type="date" value={date || next.dueDate} onChange={(e) => setDate(e.target.value)} /></label>
            <label className="f">{t('fin.f.bank')}
              <select id="fin-pay-bank" value={bank} onChange={(e) => setBankId(e.target.value)}><option value="">{t('fin.choose')}</option>{bankAccounts(books).map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}</select>
            </label>
            <button className="b p" id="fin-pay-btn" disabled={busy || !bank} onClick={() => void run(() => api(`${base}/financings/${f.id}/instalments/${next.no}/pay`, { body: { date: date || next.dueDate, bankAccountId: bank } }))}>
              {t('fin.pay', { amount: fmt(next.payment), cur })}
            </button>
          </div>
        </div>
      )}
      <div className="tablewrap">
        <table className="tbl" id="fin-view-schedule">
          <thead><tr><th>#</th><th>{t('fin.f.due')}</th><th className="num">{t('fin.f.payment')}</th><th className="num">{t('fin.f.interest')}</th><th className="num">{t('fin.f.principal')}</th><th className="num">{t('fin.f.balance')}</th><th>{t('fin.f.status')}</th></tr></thead>
          <tbody>
            {f.instalments.map((i) => (
              <tr key={i.id}>
                <td>{i.no}</td><td className="ltr">{i.dueDate}</td><td className="num">{fmt(i.payment)}</td><td className="num">{fmt(i.interest)}</td><td className="num">{fmt(i.principal)}</td><td className="num">{fmt(i.balance)}</td>
                <td>{i.state === 'paid' ? <span className="tag good">{t('fin.paidOn', { date: i.paidOn ?? '' })}</span> : i.state === 'due' ? <span className="tag warn">{t('fin.state.due')}</span> : f.status === 'draft' ? '' : t('fin.state.upcoming')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mut small" style={{ marginTop: 10 }}>{t('fin.footnote')}</p>
    </div>
  );
}
