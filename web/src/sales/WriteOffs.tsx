// Bad debts, phase 1 (db/migrations/0175): write off what a customer will not pay.
// The page lists write-offs, one is made in two short steps (who and what, then why), and a write-off page shows its invoices,
// lets it be reversed, and records money that comes in later. The tax invoice itself is never touched.
import { useState } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, useLocalName, type Key } from '../i18n.tsx';
import { fmt, fromMinor, toMinor } from '../money.ts';
import { mayDo } from '../may.ts';
import { todayIn } from '../router.ts';
import { ErrorNote, Loading, errorText } from '../ui.tsx';
import { bankAccounts, useGo } from './common.tsx';

const REASONS = ['insolvent', 'untraceable', 'disputed', 'settlement', 'uneconomic', 'legal', 'other'] as const;
interface Row { id: string; number: string; date: string; contactId: string; contactName: string; contactNameAr: string | null; reason: string; amount: string; vatAmount: string; status: 'posted' | 'reversed'; recovered: string }
interface OpenInvoice { id: string; number: string | null; issueDate: string; dueDate: string | null; grossTotal: string; amountDue: string; vatInDue: string }
interface Detail extends Row {
  note: string | null; reverseReason: string | null; reversedAt: string | null;
  allocations: { documentId: string; documentNumber: string | null; amount: string; vatAmount: string }[];
  recoveries: { id: string; number: string; date: string; amount: string; reference: string | null; voided: boolean }[];
}
const money = (v: string | null | undefined) => (v === null || v === undefined ? '–' : fmt(v));
const cleanAmount = (s: string) => s.replace(/,/g, '').trim();
const okAmount = (s: string): bigint | null => { try { const m = toMinor(cleanAmount(s)); return m > 0n ? m : null; } catch { return null; } };

export function WriteOffs({ books, item, extra, extra2 }: { books: CompanyBooks; item?: string; extra?: string; extra2?: string }) {
  if (item === 'new') return <WriteOffForm key={`${extra}-${extra2}`} books={books} presetContactId={extra} presetDocId={extra2} />;
  if (item) return <WriteOffView key={item} books={books} id={item} />;
  return <WriteOffList books={books} />;
}

function WriteOffList({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const cur = books.company.currency;
  const list = useApi<Row[]>(`/api/companies/${books.company.id}/write-offs`);
  if (!list.data) return list.error ? <ErrorNote error={list.error} /> : <Loading />;
  return (
    <div className="card" id="write-offs-page">
      <div className="actions">
        <h2 style={{ margin: 0 }}>{t('wo.page')}</h2>
        <span className="spacer" />
        {books.canPost && mayDo(books, 'writeoff.make') && <button className="b p" id="write-off-new" onClick={() => go('Sales', 'write-offs', 'new')}>{t('wo.new')}</button>}
      </div>
      <p className="mut small">{t('wo.pageHint')}</p>
      {list.data.length === 0 ? <p className="mut" id="write-offs-empty">{t('wo.empty')}</p> : (
        <div className="tablewrap">
          <table className="tbl" id="write-offs-table">
            <thead><tr><th>{t('wo.f.number')}</th><th>{t('wo.f.date')}</th><th>{t('wo.f.customer')}</th><th>{t('wo.f.reason')}</th><th className="num">{t('wo.f.amount')} ({cur})</th><th className="num">{t('wo.f.recovered')}</th><th>{t('wo.f.status')}</th></tr></thead>
            <tbody>
              {list.data.map((r) => (
                <tr key={r.id}>
                  <td><button className="link" onClick={() => go('Sales', 'write-offs', r.id)}>{r.number}</button></td>
                  <td>{r.date}</td><td>{local(r.contactName, r.contactNameAr)}</td><td>{t(`wo.reason.${r.reason}` as Key)}</td>
                  <td className="num">{money(r.amount)}</td><td className="num">{money(r.recovered)}</td>
                  <td>{r.status === 'reversed' ? <span className="tag">{t('wo.status.reversed')}</span> : t('wo.status.posted')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** Spreads an amount over the open invoices oldest due first, as the server does, to show what it will take. */
function spread(open: OpenInvoice[], amount: bigint): Map<string, bigint> {
  const out = new Map<string, bigint>(); let left = amount;
  for (const d of open) { if (left <= 0n) break; const due = toMinor(d.amountDue); const take = left < due ? left : due; out.set(d.id, take); left -= take; }
  return out;
}

function WriteOffForm({ books, presetContactId, presetDocId }: { books: CompanyBooks; presetContactId?: string; presetDocId?: string }) {
  const { t, has } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const cur = books.company.currency;
  const contacts = useApi<{ id: string; name: string; nameAr: string | null }[]>(`/api/companies/${books.company.id}/contacts?role=customer`);
  const [contactId, setContactId] = useState(presetContactId && presetContactId !== '-' ? presetContactId : '');
  const open = useApi<OpenInvoice[]>(contactId ? `/api/companies/${books.company.id}/write-offs/open?contactId=${contactId}` : null);
  const [step, setStep] = useState<1 | 2>(1);
  const [mode, setMode] = useState<'invoices' | 'amount'>('invoices');
  const [picked, setPicked] = useState<Record<string, string> | null>(null);
  const [total, setTotal] = useState('');
  const [date, setDate] = useState(todayIn(books.company.timezone));
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [ccId, setCcId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const rows = open.data ?? [];
  // by invoice: what is ticked starts with the invoice we came from, or with every open invoice
  const chosen: Record<string, string> = picked ?? Object.fromEntries(rows.filter((d) => !presetDocId || presetDocId === '-' || d.id === presetDocId).map((d) => [d.id, d.amountDue]));
  const owed = rows.reduce((s, d) => s + toMinor(d.amountDue), 0n);
  const typed = okAmount(total);
  const plan: Map<string, bigint> = mode === 'amount'
    ? (typed !== null && typed <= owed ? spread(rows, typed) : new Map())
    : new Map(Object.entries(chosen).map(([id, v]) => [id, okAmount(v) ?? 0n] as const).filter(([, v]) => v > 0n));
  const sum = [...plan.values()].reduce((s, v) => s + v, 0n);
  const overRow = rows.find((d) => (plan.get(d.id) ?? 0n) > toMinor(d.amountDue));
  const ready1 = !!contactId && sum > 0n && !overRow && (mode === 'invoices' || (typed !== null && typed <= owed));
  const ready2 = !!reason && (reason !== 'other' || note.trim() !== '') && /^\d{4}-\d{2}-\d{2}$/.test(date);
  const submit = async () => {
    setBusy(true); setError(undefined);
    try {
      const body: Record<string, unknown> = { contactId, date, reason, note: note.trim() || undefined, costCentreId: ccId || undefined };
      if (mode === 'amount') body.amount = cleanAmount(total);
      else body.allocations = [...plan.entries()].map(([documentId, v]) => ({ documentId, amount: fromMinor(v) }));
      const r = await api<{ id: string }>(`/api/companies/${books.company.id}/write-offs`, { body });
      go('Sales', 'write-offs', r.id);
    } catch (e) { setError(e); } finally { setBusy(false); }
  };
  if (!books.canPost || !mayDo(books, 'writeoff.make')) return <div className="card"><p className="mut">{t('wo.noRight')}</p></div>;
  return (
    <div className="card" id="write-off-form">
      <h2>{t('wo.new')}</h2>
      <p className="mut small">{t('wo.step', { n: String(step), of: '2' })} · {t(step === 1 ? 'wo.step1' : 'wo.step2')}</p>
      {error !== undefined && <div className="notice bad" role="alert">{errorText(t, has, error)}</div>}
      {step === 1 && (
        <>
          <label className="f">{t('wo.f.customer')}
            <select id="wo-customer" value={contactId} onChange={(e) => { setContactId(e.target.value); setPicked(null); }}>
              <option value="">{t('wo.choose')}</option>
              {(contacts.data ?? []).map((c) => <option key={c.id} value={c.id}>{local(c.name, c.nameAr)}</option>)}
            </select>
          </label>
          {contactId && !open.data && !open.error && <Loading />}
          {contactId && open.data && rows.length === 0 && <p className="mut" id="wo-none">{t('wo.noOpen')}</p>}
          {rows.length > 0 && (
            <>
              <div className="row" style={{ gap: 18, margin: '10px 0' }}>
                <label><input type="radio" name="wo-mode" id="wo-mode-invoices" checked={mode === 'invoices'} onChange={() => setMode('invoices')} /> {t('wo.mode.invoices')}</label>
                <label><input type="radio" name="wo-mode" id="wo-mode-amount" checked={mode === 'amount'} onChange={() => setMode('amount')} /> {t('wo.mode.amount')}</label>
              </div>
              <p className="small"><span className="mut">{t('wo.owes')}</span> <b className="num">{fromMinor(owed)}</b> {cur}</p>
              {mode === 'amount' && (
                <label className="f" style={{ maxWidth: 240 }}>{t('wo.f.amount')} ({cur})
                  <input id="wo-amount" className="num" inputMode="decimal" value={total} onChange={(e) => setTotal(e.target.value)} placeholder={fromMinor(owed)} />
                </label>
              )}
              {mode === 'amount' && typed !== null && typed > owed && <div className="notice bad small" role="alert">{t('wo.tooMuch', { owed: fromMinor(owed), cur })}</div>}
              <div className="tablewrap">
                <table className="tbl" id="wo-invoices">
                  <thead><tr>{mode === 'invoices' && <th />}<th>{t('wo.f.invoice')}</th><th>{t('wo.f.due')}</th><th className="num">{t('wo.f.open')} ({cur})</th><th className="num">{t('wo.f.writeOff')} ({cur})</th></tr></thead>
                  <tbody>
                    {rows.map((d) => {
                      const on = chosen[d.id] !== undefined;
                      return (
                        <tr key={d.id}>
                          {mode === 'invoices' && <td><input type="checkbox" aria-label={d.number ?? ''} checked={on} onChange={(e) => { const n = { ...chosen }; if (e.target.checked) n[d.id] = d.amountDue; else delete n[d.id]; setPicked(n); }} /></td>}
                          <td>{d.number}</td><td>{d.dueDate ?? d.issueDate}</td><td className="num">{money(d.amountDue)}</td>
                          <td className="num">
                            {mode === 'invoices'
                              ? (on ? <input className="num" style={{ width: 110 }} inputMode="decimal" aria-label={t('wo.f.writeOff')} value={chosen[d.id]} onChange={(e) => setPicked({ ...chosen, [d.id]: e.target.value })} /> : '–')
                              : (plan.get(d.id) ? fromMinor(plan.get(d.id)!) : '–')}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot><tr><td colSpan={mode === 'invoices' ? 4 : 3}><b>{t('wo.total')}</b></td><td className="num"><b id="wo-total">{fromMinor(sum)}</b></td></tr></tfoot>
                </table>
              </div>
              {overRow && <div className="notice bad small" role="alert">{t('wo.overInvoice', { number: overRow.number ?? '', owed: money(overRow.amountDue) })}</div>}
            </>
          )}
          <div className="actions" style={{ marginTop: 12 }}>
            <button className="b" onClick={() => go('Sales', 'write-offs')}>{t('wo.cancel')}</button>
            <span className="spacer" />
            <button className="b p" id="wo-next" disabled={!ready1} onClick={() => setStep(2)}>{t('wo.next')}</button>
          </div>
        </>
      )}
      {step === 2 && (
        <>
          <p className="small"><b className="num">{fromMinor(sum)}</b> {cur} · {local((contacts.data ?? []).find((c) => c.id === contactId)?.name ?? '', (contacts.data ?? []).find((c) => c.id === contactId)?.nameAr ?? null)}</p>
          <label className="f">{t('wo.f.reason')}
            <select id="wo-reason" value={reason} onChange={(e) => setReason(e.target.value)}>
              <option value="">{t('wo.choose')}</option>
              {REASONS.map((r) => <option key={r} value={r}>{t(`wo.reason.${r}` as Key)}</option>)}
            </select>
          </label>
          <label className="f">{t('wo.f.note')}{reason === 'other' ? ' *' : ''}
            <textarea id="wo-note" rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
          </label>
          <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
            <label className="f">{t('wo.f.date')}<input id="wo-date" type="date" max={todayIn(books.company.timezone)} value={date} onChange={(e) => setDate(e.target.value)} /></label>
            <label className="f" style={{ minWidth: 200 }}>{t('wo.f.costCentre')}
              <select id="wo-cc" value={ccId} onChange={(e) => setCcId(e.target.value)}>
                <option value="">{t('wo.ccDefault')}</option>
                {books.costCentres.map((c) => <option key={c.id} value={c.id}>{local(c.name, c.nameAr)}</option>)}
              </select>
            </label>
          </div>
          <p className="mut small">{t('wo.afterNote')}</p>
          <div className="actions" style={{ marginTop: 12 }}>
            <button className="b" onClick={() => setStep(1)}>{t('wo.back')}</button>
            <span className="spacer" />
            <button className="b p" id="wo-post" disabled={busy || !ready2} onClick={() => void submit()}>{t('wo.post')}</button>
          </div>
        </>
      )}
    </div>
  );
}

function WriteOffView({ books, id }: { books: CompanyBooks; id: string }) {
  const { t, has } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const cur = books.company.currency;
  const w = useApi<Detail>(`/api/write-offs/${id}`);
  const banks = bankAccounts(books);
  const [mode, setMode] = useState<'' | 'reverse' | 'recover'>('');
  const [date, setDate] = useState(todayIn(books.company.timezone));
  const [reason, setReason] = useState('');
  const [amount, setAmount] = useState('');
  const [accountId, setAccountId] = useState(banks[0]?.id ?? '');
  const [reference, setReference] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  if (!w.data) return w.error ? <ErrorNote error={w.error} /> : <Loading />;
  const x = w.data;
  const may = books.canPost && mayDo(books, 'writeoff.make');
  const left = toMinor(x.amount) - toMinor(x.recovered);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true); setError(undefined);
    try { await fn(); setMode(''); setReason(''); setAmount(''); setReference(''); w.reload(); } catch (e) { setError(e); } finally { setBusy(false); }
  };
  return (
    <div className="card" id="write-off-view">
      <div className="actions">
        <button className="b" onClick={() => go('Sales', 'write-offs')}>{t('wo.all')}</button>
        <span className="spacer" />
        {may && x.status === 'posted' && <button className="b" id="wo-reverse" onClick={() => setMode(mode === 'reverse' ? '' : 'reverse')}>{t('wo.reverse')}</button>}
        {may && x.status === 'posted' && left > 0n && <button className="b" id="wo-recover" onClick={() => setMode(mode === 'recover' ? '' : 'recover')}>{t('wo.recover')}</button>}
      </div>
      <h2>{x.number} {x.status === 'reversed' && <span className="tag">{t('wo.status.reversed')}</span>}</h2>
      <p className="small">{local(x.contactName, x.contactNameAr)} · {x.date} · {t(`wo.reason.${x.reason}` as Key)}{x.note ? ` · ${x.note}` : ''}</p>
      <p><span className="mut small">{t('wo.f.amount')}</span> <b className="num">{money(x.amount)}</b> {cur}
        {' · '}<span className="mut small">{t('wo.f.vatInside')}</span> <span className="num">{money(x.vatAmount)}</span>
        {' · '}<span className="mut small">{t('wo.f.recovered')}</span> <span className="num">{money(x.recovered)}</span></p>
      {x.status === 'reversed' && <div className="notice small" id="wo-reversed-note">{t('wo.reversedNote', { why: x.reverseReason ?? '' })}</div>}
      <p className="mut small" id="wo-vat-note">{t('wo.vatNote')}</p>
      {error !== undefined && <div className="notice bad" role="alert">{errorText(t, has, error)}</div>}
      {mode === 'reverse' && (
        <div className="card" id="wo-reverse-form">
          <p className="small">{t('wo.reverseHint')}</p>
          <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
            <label className="f">{t('wo.f.date')}<input type="date" max={todayIn(books.company.timezone)} value={date} onChange={(e) => setDate(e.target.value)} /></label>
            <label className="f" style={{ flex: 1, minWidth: 220 }}>{t('wo.f.reverseWhy')}<input id="wo-reverse-why" value={reason} onChange={(e) => setReason(e.target.value)} /></label>
          </div>
          <button className="b p" id="wo-reverse-go" disabled={busy || !reason.trim()} onClick={() => void run(() => api(`/api/write-offs/${id}/reverse`, { body: { date, reason } }))}>{t('wo.reverse')}</button>
        </div>
      )}
      {mode === 'recover' && (
        <div className="card" id="wo-recover-form">
          <p className="small">{t('wo.recoverHint', { left: fromMinor(left), cur })}</p>
          <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
            <label className="f">{t('wo.f.date')}<input type="date" max={todayIn(books.company.timezone)} value={date} onChange={(e) => setDate(e.target.value)} /></label>
            <label className="f">{t('wo.f.amount')} ({cur})<input id="wo-recover-amount" className="num" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder={fromMinor(left)} /></label>
            <label className="f">{t('wo.f.bank')}
              <select id="wo-recover-bank" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                {banks.map((b) => <option key={b.id} value={b.id}>{local(b.name, b.nameAr)}</option>)}
              </select>
            </label>
            <label className="f">{t('wo.f.reference')}<input value={reference} onChange={(e) => setReference(e.target.value)} /></label>
          </div>
          <button className="b p" id="wo-recover-go" disabled={busy || okAmount(amount) === null || !accountId}
            onClick={() => void run(() => api(`/api/write-offs/${id}/recoveries`, { body: { date, amount: cleanAmount(amount), accountId, reference } }))}>{t('wo.recover')}</button>
        </div>
      )}
      <h3>{t('wo.invoices')}</h3>
      <div className="tablewrap">
        <table className="tbl">
          <thead><tr><th>{t('wo.f.invoice')}</th><th className="num">{t('wo.f.amount')} ({cur})</th><th className="num">{t('wo.f.vatInside')}</th></tr></thead>
          <tbody>
            {x.allocations.map((a) => (
              <tr key={a.documentId}><td><button className="link" onClick={() => go('Sales', 'invoices', a.documentId)}>{a.documentNumber}</button></td><td className="num">{money(a.amount)}</td><td className="num">{money(a.vatAmount)}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
      {x.recoveries.length > 0 && (
        <>
          <h3>{t('wo.recoveries')}</h3>
          <div className="tablewrap">
            <table className="tbl" id="wo-recoveries">
              <thead><tr><th>{t('wo.f.number')}</th><th>{t('wo.f.date')}</th><th>{t('wo.f.reference')}</th><th className="num">{t('wo.f.amount')} ({cur})</th><th /></tr></thead>
              <tbody>
                {x.recoveries.map((r) => (
                  <tr key={r.id} style={r.voided ? { opacity: 0.6 } : undefined}>
                    <td>{r.number}</td><td>{r.date}</td><td>{r.reference ?? ''}</td><td className="num">{money(r.amount)}</td>
                    <td>{r.voided ? <span className="tag">{t('wo.voided')}</span> : may && <button className="link" disabled={busy} onClick={() => void run(() => api(`/api/write-off-recoveries/${r.id}/void`, { body: { date: todayIn(books.company.timezone) } }))}>{t('wo.void')}</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

/** On an issued invoice: the write-offs it has, and the way to write off what it still owes. */
export function WriteOffCard({ books, documentId, amountDue, contactId }: { books: CompanyBooks; documentId: string; amountDue: string; contactId: string }) {
  const { t } = useI18n();
  const go = useGo(books.company.id);
  const list = useApi<{ id: string; number: string; amount: string; date: string; reversed: boolean }[]>(`/api/documents/${documentId}/write-offs`);
  const canWrite = books.canPost && mayDo(books, 'writeoff.make') && toMinor(amountDue) > 0n;
  if (!list.data) return null;
  if (list.data.length === 0 && !canWrite) return null;
  return (
    <div className="card no-print" id="write-off-card">
      <h3>{t('wo.cardTitle')}</h3>
      {list.data.map((w) => (
        <p key={w.id} className="small" style={w.reversed ? { opacity: 0.6 } : undefined}>
          <button className="link" onClick={() => go('Sales', 'write-offs', w.id)}>{w.number}</button> · {w.date} · <span className="num">{money(w.amount)}</span>{w.reversed ? ` · ${t('wo.status.reversed')}` : ''}
        </p>
      ))}
      {canWrite && <button className="b" id="invoice-write-off" onClick={() => go('Sales', 'write-offs', 'new', contactId, documentId)}>{t('wo.writeOffThis')}</button>}
    </div>
  );
}
