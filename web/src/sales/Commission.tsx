// Internal commissions (db/migrations/0154): the card on an invoice, and the Commissions page under Sales.
// Nothing here is printed, sent to ZATCA or shown to the customer; the card carries `no-print` as well.
import { useState } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, useLocalName, type Key } from '../i18n.tsx';
import { fmt, fromMinor, toMinor } from '../money.ts';
import { today } from '../router.ts';
import { ErrorNote, Loading, errorText } from '../ui.tsx';
import { bankAccounts, useGo } from './common.tsx';

interface Commission {
  id: string; payeeId: string; payeeName: string; payeeNameAr: string | null; internal: boolean; basis: 'percent' | 'fixed'; rate: string | null; fixedAmount: string | null;
  note: string | null; status: 'pending' | 'earned' | 'paid' | 'cancelled'; amount: string | null; earnedOn: string | null; paidOn: string | null;
}
interface Payee { id: string; name: string; nameAr: string | null; internal: boolean }

/** Rate in hundredths of a percent from what was typed, or null if it is not a rate (0 < rate <= 100, up to 2 decimals). */
function rateHundredths(s: string): bigint | null {
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) return null;
  const [w, f = ''] = s.split('.');
  const v = BigInt(w!) * 100n + BigInt((f + '00').slice(0, 2));
  return v > 0n && v <= 10000n ? v : null;
}

const cleanAmount = (s: string) => s.replace(/,/g, '').trim();

/** On a sales invoice: a draft can have its commission set; an issued invoice shows where it stands (read only). */
export function CommissionCard({ books, documentId, draft, net }: { books: CompanyBooks; documentId?: string; draft: boolean; net?: bigint }) {
  const { t, has } = useI18n();
  const local = useLocalName();
  const cur = books.company.currency;
  const cm = useApi<{ commission: Commission | null }>(documentId ? `/api/documents/${documentId}/commission` : null);
  const payees = useApi<Payee[]>(draft && documentId ? `/api/companies/${books.company.id}/commission-payees` : null);
  const [form, setForm] = useState<{ payeeId: string; basis: 'percent' | 'fixed'; rate: string; amount: string; note: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [saved, setSaved] = useState(false);
  const c = cm.data?.commission ?? null;

  if (!documentId) return draft ? <div className="card no-print" id="commission-card"><h3>{t('com.title')}</h3><p className="mut small">{t('com.saveFirst')}</p></div> : null;
  if (!cm.data) return null;
  if (!draft && !c) return null;   // an issued invoice with no commission shows nothing at all

  if (!draft && c) {
    const who = local(c.payeeName, c.payeeNameAr);
    const amount = c.amount === null ? '–' : fmt(c.amount);
    return (
      <div className="card no-print" id="commission-card">
        <h3>{t('com.title')}</h3>
        <p className="mut small">{t('com.private')}</p>
        <p id="commission-status">{c.status === 'pending' ? t('com.status.pending') : c.status === 'earned' ? t('com.status.earned', { amount, cur, name: who })
          : c.status === 'paid' ? t('com.status.paid', { name: who, date: c.paidOn ?? '' }) : t('com.status.cancelled')}</p>
        <p className="small mut">{c.basis === 'percent' ? t('com.pct', { rate: c.rate ?? '' }) : t('com.fixedOf')}{c.note ? ` · ${c.note}` : ''}</p>
      </div>
    );
  }

  // A draft: the form starts from what is stored (or empty).
  const f = form ?? { payeeId: c?.payeeId ?? '', basis: c?.basis ?? 'percent', rate: c?.rate ?? '', amount: c?.fixedAmount ?? '', note: c?.note ?? '' };
  const set = (p: Partial<typeof f>) => { setSaved(false); setForm({ ...f, ...p }); };
  const r = f.basis === 'percent' ? rateHundredths(f.rate.trim()) : null;
  let preview: string | null = null;
  try {
    if (f.basis === 'percent' && r !== null && net !== undefined) preview = fromMinor((net * r + 5000n) / 10000n);
    if (f.basis === 'fixed' && cleanAmount(f.amount) !== '' && toMinor(cleanAmount(f.amount)) > 0n) preview = fromMinor(toMinor(cleanAmount(f.amount)));
  } catch { preview = null; }
  const ready = Boolean(f.payeeId) && (f.basis === 'percent' ? r !== null : preview !== null);
  const staff = payees.data?.filter((p) => p.internal) ?? [];
  const agents = payees.data?.filter((p) => !p.internal) ?? [];
  const save = async () => {
    setBusy(true); setError(undefined);
    try {
      await api(`/api/documents/${documentId}/commission`, { body: { payeeId: f.payeeId, basis: f.basis, rate: f.basis === 'percent' ? f.rate.trim() : undefined, amount: f.basis === 'fixed' ? cleanAmount(f.amount) : undefined, note: f.note } });
      setForm(null); setSaved(true); cm.reload();
    } catch (e) { setError(e); } finally { setBusy(false); }
  };
  const remove = async () => {
    setBusy(true); setError(undefined);
    try { await api(`/api/documents/${documentId}/commission/remove`, { body: {} }); setForm(null); setSaved(false); cm.reload(); }
    catch (e) { setError(e); } finally { setBusy(false); }
  };

  return (
    <div className="card no-print" id="commission-card">
      <h3>{t('com.title')}</h3>
      <p className="mut small">{t('com.private')}</p>
      {error !== undefined && <div className="notice bad" role="alert">{errorText(t, has, error)}</div>}
      {payees.data && payees.data.length === 0 ? <p className="notice" id="commission-nopayees">{t('com.noPayees')}</p> : (
        <div className="grid2">
          <label className="f">{t('com.payTo')}
            <select id="commission-payee" value={f.payeeId} onChange={(e) => set({ payeeId: e.target.value })}>
              <option value="">{t('com.choose')}</option>
              {staff.length > 0 && <optgroup label={t('com.staff')}>{staff.map((p) => <option key={p.id} value={p.id}>{local(p.name, p.nameAr)}</option>)}</optgroup>}
              {agents.length > 0 && <optgroup label={t('com.agents')}>{agents.map((p) => <option key={p.id} value={p.id}>{local(p.name, p.nameAr)}</option>)}</optgroup>}
            </select>
          </label>
          <label className="f">{t('com.basis')}
            <select id="commission-basis" value={f.basis} onChange={(e) => set({ basis: e.target.value as 'percent' | 'fixed' })}>
              <option value="percent">{t('com.percent')}</option>
              <option value="fixed">{t('com.fixed')}</option>
            </select>
          </label>
          {f.basis === 'percent'
            ? <label className="f">{t('com.rate')} (%)<input id="commission-rate" inputMode="decimal" className="num ltr" value={f.rate} onChange={(e) => set({ rate: e.target.value })} /></label>
            : <label className="f">{t('com.amount')} ({cur})<input id="commission-amount" inputMode="decimal" className="num ltr" value={f.amount} onChange={(e) => set({ amount: e.target.value })} /></label>}
          <label className="f">{t('com.note')}<input id="commission-note" maxLength={300} value={f.note} onChange={(e) => set({ note: e.target.value })} /></label>
        </div>
      )}
      {preview !== null && <p id="commission-preview" className="small">{t('com.comes', { amount: fmt(preview), cur })}</p>}
      {saved && <div className="notice good" role="status" id="commission-saved">{t('com.saved')}</div>}
      <div className="row" style={{ marginTop: 8, gap: 8 }}>
        <button className="b pri" id="commission-save" disabled={busy || !ready} onClick={() => void save()}>{t('com.save')}</button>
        {c && <button className="b" id="commission-remove" disabled={busy} onClick={() => void remove()}>{t('com.remove')}</button>}
      </div>
    </div>
  );
}

const STATUS_CLASS: Record<string, string> = { pending: 'warn', earned: 'bad', paid: 'good', cancelled: '' };
interface Row extends Commission { documentId: string; documentNumber: string | null; documentDate: string | null; customerName: string | null }
interface Listing { rows: Row[]; totals: { pending: string | null; earned: string | null; paid: string | null } | null }

/** Sales > Commissions: who has earned what, and paying them. */
export function Commissions({ books }: { books: CompanyBooks }) {
  const { t, has } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const cur = books.company.currency;
  const [status, setStatus] = useState('');
  const [payee, setPayee] = useState('');
  const [paying, setPaying] = useState<string | null>(null);
  const [date, setDate] = useState(today());
  const banks = bankAccounts(books);
  const [accountId, setAccountId] = useState(banks[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [ok, setOk] = useState(false);
  const q = new URLSearchParams(); if (status) q.set('status', status); if (payee) q.set('payeeId', payee);
  const list = useApi<Listing>(`/api/companies/${books.company.id}/commissions?${q}`);
  const payees = useApi<Payee[]>(`/api/companies/${books.company.id}/commission-payees`);
  const pay = async (id: string) => {
    setBusy(true); setError(undefined); setOk(false);
    try { await api(`/api/commissions/${id}/pay`, { body: { date, accountId } }); setPaying(null); setOk(true); list.reload(); }
    catch (e) { setError(e); } finally { setBusy(false); }
  };
  const catchUp = async () => {
    setBusy(true); setError(undefined); setOk(false);
    try { await api(`/api/companies/${books.company.id}/commissions/catch-up`, { body: {} }); setOk(true); list.reload(); }
    catch (e) { setError(e); } finally { setBusy(false); }
  };
  if (!list.data) return list.error ? <ErrorNote error={list.error} /> : <Loading />;
  const money = (v: string | null | undefined) => (v === null || v === undefined ? '–' : fmt(v));
  const tot = list.data.totals;
  return (
    <div className="card" id="commissions-page">
      <h2>{t('com.page')}</h2>
      <p className="mut small">{t('com.pageHint')}</p>
      {list.data.rows.some((r) => r.status === 'pending' && r.documentNumber) && (
        <div className="notice small" id="commissions-catchup-note">{t('com.catchUp')} <button className="b" id="commissions-catchup" disabled={busy} onClick={() => void catchUp()}>{t('com.catchUpBtn')}</button></div>
      )}
      <div className="row" style={{ gap: 12, flexWrap: 'wrap', margin: '8px 0' }}>
        <label className="f" style={{ minWidth: 160 }}>{t('com.f.status')}
          <select id="commissions-status" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">{t('com.f.all')}</option>
            {(['pending', 'earned', 'paid', 'cancelled'] as const).map((s) => <option key={s} value={s}>{t(`com.s.${s}` as Key)}</option>)}
          </select>
        </label>
        <label className="f" style={{ minWidth: 200 }}>{t('com.f.person')}
          <select id="commissions-person" value={payee} onChange={(e) => setPayee(e.target.value)}>
            <option value="">{t('com.f.all')}</option>
            {(payees.data ?? []).map((p) => <option key={p.id} value={p.id}>{local(p.name, p.nameAr)}</option>)}
          </select>
        </label>
      </div>
      <div className="row" style={{ gap: 18, flexWrap: 'wrap', margin: '4px 0 10px' }} id="commissions-totals">
        <span><span className="mut small">{t('com.totalWaiting')}</span> <b className="num">{money(tot?.pending)}</b> {cur}</span>
        <span><span className="mut small">{t('com.totalOwed')}</span> <b className="num">{money(tot?.earned)}</b> {cur}</span>
        <span><span className="mut small">{t('com.totalPaid')}</span> <b className="num">{money(tot?.paid)}</b> {cur}</span>
      </div>
      {error !== undefined && <div className="notice bad" role="alert">{errorText(t, has, error)}</div>}
      {ok && <div className="notice good" role="status" id="commissions-paid-ok">{t('com.paidOk')}</div>}
      {list.data.rows.length === 0 ? <p className="mut" id="commissions-empty">{t('com.empty')}</p> : (
        <div className="tablewrap">
          <table className="tbl" id="commissions-table">
            <thead><tr>
              <th>{t('com.col.invoice')}</th><th>{t('com.col.customer')}</th><th>{t('com.col.person')}</th><th>{t('com.col.how')}</th>
              <th className="num">{t('com.col.amount')}</th><th>{t('com.col.status')}</th><th>{t('com.col.dates')}</th><th />
            </tr></thead>
            <tbody>
              {list.data.rows.map((r) => (
                <tr key={r.id}>
                  <td><a href="#" onClick={(e) => { e.preventDefault(); go('Sales', 'invoices', r.documentId); }}>{r.documentNumber ?? '—'}</a></td>
                  <td>{r.customerName}</td>
                  <td>{local(r.payeeName, r.payeeNameAr)} <span className="mut small">({r.internal ? t('com.internal') : t('com.external')})</span></td>
                  <td className="small">{r.basis === 'percent' ? t('com.pct', { rate: r.rate ?? '' }) : t('com.fixedOf')}</td>
                  <td className="num">{money(r.amount)}</td>
                  <td><span className={`badge ${STATUS_CLASS[r.status] ?? ''}`}>{t(`com.s.${r.status}` as Key)}</span></td>
                  <td className="small">{[r.earnedOn, r.paidOn].filter(Boolean).join(' → ')}</td>
                  <td>{r.status === 'earned' && <button className="b" id={`commission-pay-${r.id}`} onClick={() => { setPaying(paying === r.id ? null : r.id); setOk(false); setError(undefined); }}>{t('com.pay')}</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {paying && (() => {
        const r = list.data.rows.find((x) => x.id === paying)!;
        return (
          <div className="card" id="commission-pay-form" style={{ marginTop: 12 }}>
            <h3>{t('com.payTitle', { name: local(r.payeeName, r.payeeNameAr) })} · {money(r.amount)} {cur}</h3>
            <div className="grid2">
              <label className="f">{t('com.payDate')}<input id="commission-pay-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} /></label>
              <label className="f">{t('com.payFrom')}
                <select id="commission-pay-account" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                  {banks.map((a) => <option key={a.id} value={a.id}>{local(a.name, a.nameAr)}</option>)}
                </select>
              </label>
            </div>
            <div className="row" style={{ gap: 8, marginTop: 8 }}>
              <button className="b pri" id="commission-pay-go" disabled={busy || !accountId || !date} onClick={() => void pay(paying)}>{t('com.payNow')}</button>
              <button className="b" disabled={busy} onClick={() => setPaying(null)}>{t('com.cancel')}</button>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
