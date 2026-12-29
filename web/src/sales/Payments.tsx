// Payments received (from customers) and made (to suppliers): list, record, view and void.
import { useEffect, useRef, useState } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { mayDo } from '../may.ts';
import { useI18n, useLocalName, type Key } from '../i18n.tsx';
import { fmt, fromMinor, isAmount, normalise, toMinor } from '../money.ts';
import { today } from '../router.ts';
import { BannerAction, ConfirmBar, ErrorNote, Loading, errorText } from '../ui.tsx';
import { isLocked, lockedUpTo } from '../books/Workspace.tsx';
import { autoAllocate, convertMinor, rateToTidy, rateTidyText, rateToString } from '../../../src/books/documents.ts';
import { CURRENCIES } from '../../../src/books/fx.ts';
import { useApprovalRoute, useApprovalRules } from '../approvals/Approvals.tsx';
import { StateBadge, bankAccounts, moduleOfSide, useGo, type Contact, type Direction, type PaymentRow } from './common.tsx';

const DEMO = import.meta.env.VITE_DEMO === '1';
const METHODS = ['bank_transfer', 'cash', 'card', 'cheque', 'other'] as const;
const pageOf = (d: Direction) => (d === 'received' ? 'payments-received' : 'payments-made');
const sideOfDir = (d: Direction): 'sales' | 'purchases' => (d === 'received' ? 'sales' : 'purchases');

export function PaymentList({ books, direction }: { books: CompanyBooks; direction: Direction }) {
  const { t } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const [q, setQ] = useState('');
  const list = useApi<PaymentRow[]>(`/api/companies/${books.company.id}/payments?direction=${direction}&q=${encodeURIComponent(q)}`);
  const m = moduleOfSide(sideOfDir(direction));
  return (
    <>
      <div className="top" style={{ marginBottom: 10 }}>
        <input type="search" placeholder={t('pay.search')} value={q} onChange={(e) => setQ(e.target.value)} style={{ flex: '1 1 220px' }} aria-label={t('search')} />
        {books.canPost && mayDo(books, direction === 'received' ? 'payment.receive' : 'payment.make') && <BannerAction><button className="b p" onClick={() => go(m, pageOf(direction), 'new')}>{t(direction === 'received' ? 'ov.recordReceipt' : 'ov.recordPayment')}</button></BannerAction>}
      </div>
      <div className="card">
        {list.error && <ErrorNote error={list.error} onRetry={list.reload} />}
        {!list.data ? <Loading /> : list.data.length === 0 ? <div className="mut">{t('pay.noneYet')}</div> : (
          <div className="wrap">
            <table className="stack">
              <thead><tr><th>{t('doc.number')}</th><th>{t(direction === 'received' ? 'contact.customer' : 'contact.supplier')}</th><th>{t('doc.date')}</th><th>{t('pay.method')}</th><th className="num">{t('pay.amount')}</th><th /></tr></thead>
              <tbody>
                {list.data.map((p) => (
                  <tr key={p.id} className={p.voidedAt ? 'mut' : ''}>
                    <td><button className="link" onClick={() => go(m, pageOf(direction), p.id)}>{p.number}</button>{p.reference && <div className="mut small ltr">{p.reference}</div>}</td>
                    <td>{p.contactName}</td>
                    <td data-label={t('doc.date')}>{p.date}</td>
                    <td className="small" data-label={t('pay.method')}>{t(`method.${p.method}` as Key)} · {local(p.accountName, p.accountNameAr)}</td>
                    <td className="num ltr" data-label={t('pay.amount')}>{fmt(p.amount)}</td>
                    <td>{p.voidedAt ? <StateBadge state="voided" /> : p.isAdvance ? <span className="badge warn">{t('pay.advanceBadge')} {fmt(fromMinor(toMinor(p.amount) - toMinor(p.advanceApplied ?? '0')))}</span> : toMinor(p.unallocated) > 0n ? <span className="badge warn">{t('pay.onAccount')} {fmt(p.unallocated)}</span> : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}

// Open documents carry a due date; refundable ones (0055) do not, and their amountDue is what we hold for the contact.
interface OpenDoc {
  id: string; number: string; issueDate: string; dueDate?: string | null; grossTotal?: string; amountDue: string;
  /** Written in another currency (0058): what is still owed IN THAT CURRENCY, which is what gets settled. */
  currency?: string | null; fxRate?: string | null; fxAmountDue?: string | null;
}

/** Records a payment. `direction` is the way the cash moves; `refund` means it moves against its side, so the money
 *  belongs to the other ledger: paid back to a customer ('made' + refund) or received back from a supplier. */
export function PaymentForm({ books, direction, refund, presetContactId, presetDocId, editId }: {
  books: CompanyBooks; direction: Direction; refund?: boolean; presetContactId?: string; presetDocId?: string;
  /** Editing a posted payment in place (0193): the form opens with what was posted, and saving corrects it under the same number. */
  editId?: string;
}) {
  const { t, has } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  // The ledger side the money belongs to, which is what the screen and the back button follow.
  const side: 'sales' | 'purchases' = (direction === 'received') !== Boolean(refund) ? 'sales' : 'purchases';
  const m = moduleOfSide(side);
  const contacts = useApi<Contact[]>(`/api/companies/${books.company.id}/contacts?role=${side === 'sales' ? 'customer' : 'payee'}`);
  const banks = bankAccounts(books);
  const approvalRules = useApprovalRules(books);
  const route = useApprovalRoute(books);
  const [contactId, setContactId] = useState(presetContactId ?? '');
  // A refund settles what we are HOLDING for them (a credit note on an invoice already paid); an ordinary payment
  // settles what is still owed.
  const open = useApi<OpenDoc[]>(contactId
    ? refund
      ? `/api/companies/${books.company.id}/refundable?contactId=${contactId}`
      : `/api/companies/${books.company.id}/open-documents?contactId=${contactId}&direction=${direction}${editId ? `&excludePayment=${editId}` : ''}`
    : null);
  // What is being edited: its fields and its allocations fill the form once.
  const was = useApi<PaymentDetail>(editId ? `/api/payments/${editId}` : null);
  const [date, setDate] = useState(today());
  const [amount, setAmount] = useState('');
  const [accountId, setAccountId] = useState(banks[0]?.id ?? '');
  const [method, setMethod] = useState<(typeof METHODS)[number]>('bank_transfer');
  const [reference, setReference] = useState('');
  const [alloc, setAlloc] = useState<Record<string, string>>({});
  // Another currency (0058): the amount and every settlement below are then read in THAT currency, and only
  // documents written in it can be settled, because a payment never spans two currencies.
  const [currency, setCurrency] = useState('');
  const [fxRate, setFxRate] = useState('');
  // The bank's fee on this payment (0163): an expense account (the company's "Bank charges" unless changed) and, where the
  // account asks for one, a cost centre.
  const expenseAccounts = books.accounts.filter((a) => a.type === 'expense');
  const [bankCharge, setBankCharge] = useState('');
  const [chargeAccountId, setChargeAccountId] = useState(expenseAccounts.find((a) => a.name === 'Bank charges')?.id ?? '');
  const [chargeCc, setChargeCc] = useState('');
  const [rateTouched, setRateTouched] = useState(false);
  // An advance: money from the customer before there is an invoice (0164). A VAT-registered Saudi company gets a VAT advance invoice, any other a plain receipt.
  const [advance, setAdvance] = useState(false);
  const advMode = useApi<{ mode: 'invoice' | 'receipt' }>(direction === 'received' && !refund ? `/api/companies/${books.company.id}/advances/mode` : null);
  const [manual, setManual] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [tried, setTried] = useState(false);

  const filled = useRef(false);
  useEffect(() => {
    const x = was.data;
    if (!editId || !x || filled.current) return;
    filled.current = true;
    setContactId(x.contactId); setDate(x.date); setAccountId(x.accountId); setReference(x.reference ?? '');
    setMethod((METHODS as readonly string[]).includes(x.method) ? (x.method as (typeof METHODS)[number]) : 'bank_transfer');
    const cur0 = x.currency ?? '';
    setCurrency(cur0); setFxRate(cur0 && x.fxRate ? rateTidyText(x.fxRate) : ''); setRateTouched(true);
    setAmount(cur0 && x.fxAmount ? x.fxAmount : x.amount);
    setAlloc(Object.fromEntries(x.allocations.map((a) => [a.documentId, cur0 && a.fxAmount ? a.fxAmount : a.amount])));
    setManual(true);
    if (x.bankCharge && toMinor(x.bankCharge) > 0n) { setBankCharge(x.bankCharge); if (x.bankChargeAccountId) setChargeAccountId(x.bankChargeAccountId); }
  }, [was.data]); // eslint-disable-line react-hooks/exhaustive-deps

  // Coming from an invoice: pay exactly what is due on it.
  useEffect(() => {
    if (!open.data) return;
    const preset = presetDocId && open.data.find((d) => d.id === presetDocId);
    if (preset && !amount) { setAmount(preset.amountDue); setAlloc({ [preset.id]: preset.amountDue }); setManual(true); }
  }, [open.data]); // eslint-disable-line react-hooks/exhaustive-deps

  // Only documents written in the payment's currency can be settled by it, and what is owed on each is read in
  // that same currency.
  const openList = (open.data ?? []).filter((d) => (d.currency ?? '') === currency);
  const dueOf = (d: OpenDoc) => (currency ? d.fxAmountDue ?? '0.00' : d.amountDue);
  const rateOk = (() => { try { return currency ? rateToTidy(fxRate) : null; } catch { return null; } })();
  const suggested = useApi<{ rate: { rate: string; rateDate: string; source: string } | null }>(
    currency ? `/api/companies/${books.company.id}/fx/rate?currency=${currency}&date=${date}` : null);

  // Settle oldest first as the amount is typed, until the person changes a line themselves.
  const autoFill = (amt: string) => {
    if (!isAmount(amt)) { setAlloc({}); return; }
    const parts = autoAllocate(toMinor(normalise(amt)), openList.map((d) => ({ id: d.id, due: toMinor(dueOf(d)) })));
    setAlloc(Object.fromEntries(parts.map((p) => [p.id, fromMinor(p.amount)])));
  };
  const onAmount = (v: string) => { setAmount(v); if (!manual) autoFill(v); };
  const onContact = (id: string) => { setContactId(id); setAlloc({}); setManual(false); setAmount(''); };
  const onCurrency = (c: string) => { setCurrency(c); setFxRate(''); setRateTouched(false); setAlloc({}); setManual(false); setAmount(''); };

  // The feed's rate is offered, not imposed: once the person has touched the field it is theirs to clear and retype.
  useEffect(() => {
    if (currency && !rateTouched && !fxRate && suggested.data?.rate) setFxRate(rateTidyText(suggested.data.rate.rate));
  }, [suggested.data, currency]); // eslint-disable-line react-hooks/exhaustive-deps

  const toEmployee = Boolean(contacts.data?.find((c) => c.id === contactId)?.isEmployee);
  const amt = isAmount(amount) ? toMinor(normalise(amount)) : null;
  const allocated = Object.values(alloc).reduce((s, v) => s + (isAmount(v) ? toMinor(normalise(v)) : 0n), 0n);
  const problems: string[] = [];
  if (!contactId) problems.push(t(side === 'sales' ? 'doc.pickCustomer' : 'doc.pickSupplier'));
  if (!amt || amt <= 0n) problems.push(t('err.amount'));
  if (!accountId) problems.push(t('err.bankAccount'));
  if (date && isLocked(books, date)) problems.push(t('journal.dateLocked', { date: lockedUpTo(books) ?? '' }));
  for (const d of openList) {
    const v = alloc[d.id];
    if (v && (!isAmount(v) || toMinor(normalise(v)) > toMinor(dueOf(d)))) {
      problems.push(t(refund ? 'pay.tooMuchBack' : 'pay.tooMuchOn', { number: d.number, due: fmt(dueOf(d)) }));
    }
  }
  if (amt !== null && allocated > amt) problems.push(t('err.overAllocated'));
  const onAccount = amt !== null && allocated <= amt ? amt - allocated : 0n;
  if (currency && !rateOk) problems.push(t('err.fxRate'));
  // Nothing may be left over on a payment in another currency: the exchange difference is worked out from what it
  // settles, so there has to be nothing unsettled (0058).
  if (currency && onAccount > 0n) problems.push(t('err.fxAllocateAll'));
  // What actually reaches the bank, in the company's own currency.
  const cash = amt !== null && rateOk ? convertMinor(amt, rateOk) : null;
  // The same for a payment in the company's own currency, where nothing is converted.
  const reaches = currency ? cash : amt;
  // The bank's fee: it is in the company's currency, whatever the payment's.
  const chargeText = bankCharge.trim();
  const chargeMinor = chargeText !== '' && isAmount(chargeText) ? toMinor(normalise(chargeText)) : 0n;
  const chargeAccount = expenseAccounts.find((a) => a.id === chargeAccountId);
  if (chargeText !== '' && (!isAmount(chargeText) || chargeMinor < 0n)) problems.push(t('err.bankCharge'));
  if (chargeMinor > 0n) {
    if (!chargeAccount) problems.push(t('err.bankChargeAccount'));
    else if (chargeAccount.costCentreRequired && !chargeCc) problems.push(t('journal.needCostCentre', { account: `${chargeAccount.code} ${local(chargeAccount.name, chargeAccount.nameAr)}` }));
    if (direction === 'received' && reaches !== null && chargeMinor >= reaches) problems.push(t('err.bankChargeTooHigh'));
  }
  const chargeFields = chargeMinor > 0n ? { bankCharge: normalise(chargeText), bankChargeAccountId: chargeAccountId, bankChargeCostCentreId: chargeCc || null } : {};

  // Approval rules are written for supplier payments; a refund of the customer's own money is not one.
  const needsApproval = !editId && direction === 'made' && !refund && amt !== null && approvalRules.needs('payment', amt);
  const sendForApproval = async () => {
    setTried(true);
    if (problems.length) return;
    setBusy(true); setError(undefined);
    try {
      await api(`/api/companies/${books.company.id}/approvals/payments`, { body: {
        direction, contactId, date, amount: normalise(amount), accountId, method, reference, ...chargeFields,
        currency: currency || null, fxRate: rateOk ? rateToString(rateOk) : null,
        allocations: Object.entries(alloc).filter(([, v]) => isAmount(v) && toMinor(normalise(v)) > 0n).map(([documentId, v]) => ({ documentId, amount: normalise(v) })),
      } });
      go('Approvals', 'waiting');
    } catch (e) { setError(errorText(t, has, e)); } finally { setBusy(false); }
  };
  const save = async () => {
    setTried(true);
    if (problems.length) return;
    setBusy(true); setError(undefined);
    try {
      if (editId) {
        const r = await api<{ id: string }>(`/api/payments/${editId}/correct`, { body: {
          contactId, date, amount: normalise(amount), accountId, method, reference, ...chargeFields,
          currency: currency || null, fxRate: rateOk ? rateToString(rateOk) : null,
          allocations: Object.entries(alloc).filter(([, v]) => isAmount(v) && toMinor(normalise(v)) > 0n).map(([documentId, v]) => ({ documentId, amount: normalise(v) })),
        } });
        go(m, pageOf(side === 'sales' ? 'received' : 'made'), r.id);
        return;
      }
      if (advance) {
        const a = await api<{ paymentId: string }>(`/api/companies/${books.company.id}/advances`, { body: { contactId, date, amount: normalise(amount), accountId, method, reference } });
        go(m, pageOf('received'), a.paymentId);
        return;
      }
      const r = await api<{ id: string }>(`/api/companies/${books.company.id}/payments`, { body: {
        direction, refund: Boolean(refund), contactId, date, amount: normalise(amount), accountId, method, reference, ...chargeFields,
        currency: currency || null, fxRate: rateOk ? rateToString(rateOk) : null,
        allocations: Object.entries(alloc).filter(([, v]) => isAmount(v) && toMinor(normalise(v)) > 0n).map(([documentId, v]) => ({ documentId, amount: normalise(v) })),
      } });
      go(m, pageOf(side === 'sales' ? 'received' : 'made'), r.id);
    } catch (e) { setError(errorText(t, has, e)); } finally { setBusy(false); }
  };

  const cur = books.company.currency;
  return (
    <>
      <div className="actions" style={{ marginBottom: 10 }}>
        <button className="b" onClick={() => go(m, pageOf(side === 'sales' ? 'received' : 'made'), editId)}>{t(editId ? 'pay.backToPayment' : side === 'sales' ? 'pay.backReceived' : 'pay.backMade')}</button>
        <h2 style={{ margin: 0 }}>{t(editId ? (direction === 'received' ? 'pay.editReceipt' : 'pay.editPayment') : refund ? (side === 'sales' ? 'pay.refundCustomer' : 'pay.refundSupplier') : direction === 'received' ? 'ov.recordReceipt' : 'ov.recordPayment')}</h2>
      </div>
      {error && <div className="notice bad" role="alert">{error}</div>}
      {editId && !was.data && !was.error && <Loading />}
      {editId && was.data && <p id="pay-edit-hint" className="mut small" style={{ marginTop: 0 }}>{t('pay.editHint', { number: was.data.number })}</p>}
      {refund && <p className="mut small" style={{ marginTop: 0 }}>{t(side === 'sales' ? 'pay.refundCustomerHint' : 'pay.refundSupplierHint')}</p>}
      <div className="card">
        <div className="row">
          {/* Who the money moves between. On a refund it moves the other way, so the label must not say "Received from". */}
          <label className="f" style={{ flex: '2 1 240px' }}>{t(refund ? (side === 'sales' ? 'pay.refundTo' : 'pay.refundFrom') : side === 'sales' ? 'pay.from' : 'pay.to')}
            <select id="pay-contact" value={contactId} onChange={(e) => onContact(e.target.value)}>
              <option value="">{t(side === 'sales' ? 'doc.pickCustomer' : 'doc.pickSupplier')}</option>
              {(contacts.data ?? []).filter((c) => c.status === 'active').map((c) => (
                <option key={c.id} value={c.id}>{local(c.name, c.nameAr)}{c.balanceDue && toMinor(c.balanceDue) > 0n ? ` · ${fmt(c.balanceDue)}` : ''}</option>
              ))}
            </select>
          </label>
          <label className="f">{t('pay.amount')} ({currency || cur})<input id="pay-amount" inputMode="decimal" className="num ltr" value={amount} onChange={(e) => onAmount(e.target.value)} placeholder="0.00" />
            {cash !== null && currency && <span className="mut small" id="pay-cash">{t('pay.reachesBank', { amount: fmt(fromMinor(cash)), cur })}</span>}
          </label>
          <label className="f">{t('doc.date')}<input id="pay-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} /></label>
        </div>
        {direction === 'received' && !refund && !editId && (
          <div className="row">
            <label className="f" style={{ flex: '1 1 100%', flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <input id="pay-advance" type="checkbox" checked={advance} onChange={(e) => { setAdvance(e.target.checked); setAlloc({}); setManual(false); if (e.target.checked) { setCurrency(''); setBankCharge(''); } }} />
              <span>{t('pay.advance')}</span>
            </label>
            {advance && <p id="pay-advance-hint" className="mut small" style={{ flex: '1 1 100%', margin: 0 }}>{t(advMode.data?.mode === 'invoice' ? 'pay.advanceHintInvoice' : 'pay.advanceHintReceipt')}</p>}
          </div>
        )}
        {!advance && <div className="row">
          <label className="f">{t('doc.currency')}
            <select id="pay-currency" value={currency} onChange={(e) => onCurrency(e.target.value)}>
              <option value="">{cur}{(() => { const c = CURRENCIES.find((x) => x.code === cur); return c ? ` · ${local(c.en, c.ar)}` : ''; })()}</option>
              {CURRENCIES.filter((c) => c.code !== cur).map((c) => <option key={c.code} value={c.code}>{c.code} · {local(c.en, c.ar)}</option>)}
            </select>
          </label>
          {currency && (
            <label className="f">{t('doc.fxRate', { cur: currency, base: cur })}
              <input id="pay-fx-rate" inputMode="decimal" className="num ltr" value={fxRate} onChange={(e) => { setFxRate(e.target.value); setRateTouched(true); }} placeholder="0.00000000" />
              {suggested.data?.rate && <span className="mut small">{t('doc.fxRateFeed', { rate: rateTidyText(suggested.data.rate.rate), date: suggested.data.rate.rateDate })}</span>}
            </label>
          )}
        </div>}
        <div className="row">
          <label className="f">{t(direction === 'received' ? 'pay.intoAccount' : 'pay.fromAccount')}{/* follows the cash, not the side */}
            <select id="pay-account" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              {banks.map((a) => <option key={a.id} value={a.id}>{a.code} {local(a.name, a.nameAr)}</option>)}
            </select>
          </label>
          <label className="f">{t('pay.method')}
            <select id="pay-method" value={method} onChange={(e) => setMethod(e.target.value as (typeof METHODS)[number])}>
              {METHODS.map((x) => <option key={x} value={x}>{t(`method.${x}` as Key)}</option>)}
            </select>
          </label>
          <label className="f">{t('pay.reference')}<input id="pay-ref" dir="ltr" value={reference} onChange={(e) => setReference(e.target.value)} placeholder={t('pay.referenceHint')} /></label>
        </div>
        {!advance && <div className="row">
          <label className="f">{t('pay.bankCharge')}
            <input id="pay-charge" inputMode="decimal" className="num ltr amount" value={bankCharge} onChange={(e) => setBankCharge(e.target.value)} placeholder="0.00" aria-describedby="pay-charge-hint" />
            <span id="pay-charge-hint" className="mut small">{chargeMinor > 0n && reaches !== null
              ? t(direction === 'received' ? 'pay.bankChargeInHint' : 'pay.bankChargeOutHint', { total: `${fmt(fromMinor(direction === 'received' ? reaches - chargeMinor : reaches + chargeMinor))} ${books.company.currency}` })
              : t('pay.bankChargeHint')}</span>
          </label>
          {chargeMinor > 0n && (
            <label className="f">{t('pay.bankChargeAccount')}
              <select id="pay-charge-account" value={chargeAccountId} onChange={(e) => setChargeAccountId(e.target.value)}>
                <option value="">—</option>
                {expenseAccounts.map((a) => <option key={a.id} value={a.id}>{a.code} {local(a.name, a.nameAr)}</option>)}
              </select>
            </label>
          )}
          {chargeMinor > 0n && books.costCentres.length > 0 && (
            <label className="f">{t('pay.bankChargeCc')}
              <select id="pay-charge-cc" value={chargeCc} onChange={(e) => setChargeCc(e.target.value)}>
                <option value="">—</option>
                {books.costCentres.map((c) => <option key={c.id} value={c.id}>{local(c.name, c.nameAr)}</option>)}
              </select>
            </label>
          )}
        </div>}
      </div>

      {contactId && !advance && (
        <div className="card">
          <div className="actions" style={{ marginBottom: 8 }}>
            <h2 style={{ margin: 0 }}>{t(refund ? 'pay.whichToRefund' : direction === 'received' ? 'pay.whichInvoices' : toEmployee ? 'pay.whichClaims' : 'pay.whichBills')}</h2>
            <span className="spacer" />
            {!refund && openList.length > 0 && <button className="link small" onClick={() => { setManual(false); autoFill(amount); }}>{t('pay.oldestFirst')}</button>}
          </div>
          {!open.data ? <Loading /> : openList.length === 0 ? (
            <div className="mut" id="pay-nothing-open">
              {currency ? t('pay.nothingInCurrency', { cur: currency })
                : t(refund ? 'pay.nothingToRefund' : direction === 'received' ? 'pay.nothingOpenSales' : toEmployee ? 'pay.nothingOpenClaims' : 'pay.nothingOpenPurchases')}
            </div>
          ) : (
            <div className="wrap">
              <table className="stack">
                <thead><tr><th>{t('doc.number')}</th>{!refund && <th>{t('doc.dueDate')}</th>}
                  <th className="num">{t(refund ? 'pay.owedBack' : 'doc.amountDue')}</th><th className="num">{t(refund ? 'pay.refundNow' : 'pay.settle')}</th></tr></thead>
                <tbody>
                  {openList.map((d) => (
                    <tr key={d.id}>
                      <td>{d.number}<div className="mut small">{d.issueDate}</div></td>
                      {!refund && <td data-label={t('doc.dueDate')} className={d.dueDate && d.dueDate < today() ? 'bad' : ''}>{d.dueDate ?? '—'}</td>}
                      <td className="num ltr" data-label={t(refund ? 'pay.owedBack' : 'doc.amountDue')}>{fmt(dueOf(d))}</td>
                      <td className="num" data-label={t(refund ? 'pay.refundNow' : 'pay.settle')}>
                        <input inputMode="decimal" className="num ltr amount" style={{ width: 160 }} value={alloc[d.id] ?? ''} aria-label={`${t(refund ? 'pay.refundNow' : 'pay.settle')} ${d.number}`}
                          onChange={(e) => { setManual(true); setAlloc({ ...alloc, [d.id]: e.target.value }); }} placeholder="0.00" />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <table className="totals">
            <tbody>
              <tr><td>{t(refund ? 'pay.refunding' : 'pay.settling')}</td><td className="num ltr">{fmt(fromMinor(allocated))}</td></tr>
              {onAccount > 0n && <tr><td>{t(refund ? 'pay.refundOnAccount' : 'pay.onAccount')}</td><td className="num ltr">{fmt(fromMinor(onAccount))}</td></tr>}
            </tbody>
          </table>
          {onAccount > 0n && <p className="mut small">{t(refund ? 'pay.refundOnAccountHint' : direction === 'received' ? 'pay.onAccountHintSales' : 'pay.onAccountHintPurchases')}</p>}
        </div>
      )}

      {tried && problems.length > 0 && <ul className="bad small" style={{ margin: '0 0 10px', paddingInlineStart: 18 }}>{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
      <div className="actions">
        {needsApproval
          ? <button className="b p" id="pay-send-approval" disabled={busy || route.blocked || (tried && problems.length > 0)} onClick={() => void sendForApproval()}>{t('apr.send')}</button>
          : <button className="b p" id="pay-save" disabled={busy || (tried && problems.length > 0) || (Boolean(editId) && !was.data)} onClick={() => void save()}>{t(editId ? 'inv.saveCorrection' : 'pay.save')}</button>}
        {needsApproval && <span className="mut small">{t('apr.payNeedsHint', { amount: fmt(approvalRules.threshold('payment') ?? '0'), cur: books.company.currency })}{route.hint ? ` ${route.hint}` : ''}</span>}
      </div>
    </>
  );
}

interface PaymentDetail extends PaymentRow {
  allocations: { documentId: string; number: string; type: string; issueDate: string; grossTotal: string; amount: string; fxAmount?: string | null }[];
  /** 0193: whether it can be edited in place, the payment that replaced this one (if it was replaced), and what each edit replaced. */
  canEdit?: boolean; replacedBy?: { id: string; number: string } | null;
  versions?: { versionNo: number; number: string; date: string; amount: string; accountName: string; accountNameAr: string | null; editedAt: string; editedBy: string | null; allocations: number }[];
}

export function PaymentView({ books, direction, id }: { books: CompanyBooks; direction: Direction; id: string }) {
  const { t, has } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const p = useApi<PaymentDetail>(`/api/payments/${id}`);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (p.error) return <ErrorNote error={p.error} onRetry={p.reload} />;
  if (!p.data) return <Loading />;
  const x = p.data;
  const m = moduleOfSide(sideOfDir(direction));
  const todayLocked = isLocked(books, today());
  const voidIt = async () => {
    setConfirm(false); setBusy(true); setError(undefined);
    try { await api(`/api/payments/${id}/void`, { body: { date: today() } }); p.reload(); } catch (e) { setError(errorText(t, has, e)); } finally { setBusy(false); }
  };
  return (
    <>
      <div className="actions" style={{ marginBottom: 10 }}>
        <button className="b" onClick={() => go(m, pageOf(direction))}>{t(direction === 'received' ? 'pay.backReceived' : 'pay.backMade')}</button>
        <span className="spacer" />
        {books.canPost && mayDo(books, direction === 'received' ? 'payment.receive' : 'payment.make') && x.canEdit && !DEMO && <button id="pay-edit" className="b" disabled={busy || todayLocked} onClick={() => go(m, pageOf(direction), 'edit', id)}>{t('inv.editNote')}</button>}
        {books.canPost && mayDo(books, 'payment.void') && !x.voidedAt && <button className="b" disabled={busy || todayLocked} title={todayLocked ? t('journal.reverseLocked') : undefined} onClick={() => setConfirm(true)}>{t('pay.void')}</button>}
      </div>
      {error && <div className="notice bad" role="alert">{error}</div>}
      {confirm && <ConfirmBar message={t('pay.voidConfirm')} busy={busy} onYes={() => void voidIt()} onNo={() => setConfirm(false)} />}
      <div className="card paper">
        <div className="paper-head">
          <div>
            <div className="paper-title">{t(direction === 'received' ? 'pay.receiptTitle' : 'pay.paymentTitle')}</div>
            <div className="paper-no ltr">{x.number}</div>
          </div>
          {x.voidedAt && <StateBadge state="voided" />}
        </div>
        <table>
          <tbody>
            <tr><td className="mut">{t(direction === 'received' ? 'pay.from' : 'pay.to')}</td><td><button className="link" onClick={() => (x.allocations.some((a) => a.type === 'claim') ? go('Ledger', 'employee-ledger', x.contactId) : go(m, direction === 'received' ? 'customers' : 'suppliers', x.contactId))}>{x.contactName}</button></td></tr>
            <tr><td className="mut">{t('doc.date')}</td><td>{x.date}</td></tr>
            <tr><td className="mut">{t('pay.amount')}</td><td className="ltr"><b>{fmt(x.amount)} {books.company.currency}</b></td></tr>
            <tr><td className="mut">{t(direction === 'received' ? 'pay.intoAccount' : 'pay.fromAccount')}</td><td>{local(x.accountName, x.accountNameAr)} · {t(`method.${x.method}` as Key)}</td></tr>
            {x.bankCharge && toMinor(x.bankCharge) > 0n && <tr id="pay-charge-shown"><td className="mut">{t('pay.bankChargeShown')}</td><td className="ltr">{fmt(x.bankCharge)} {books.company.currency} · {local(books.accounts.find((a) => a.id === x.bankChargeAccountId)?.name ?? '', books.accounts.find((a) => a.id === x.bankChargeAccountId)?.nameAr ?? null)}</td></tr>}
            {x.reference && <tr><td className="mut">{t('pay.reference')}</td><td className="ltr">{x.reference}</td></tr>}
            {x.isAdvance
              ? <tr id="pay-advance-shown"><td className="mut">{t('pay.advanceBadge')}</td><td>{t('pay.advanceLeftOf', { left: fmt(fromMinor(toMinor(x.amount) - toMinor(x.advanceApplied ?? '0'))), cur: books.company.currency })}</td></tr>
              : toMinor(x.unallocated) > 0n && <tr><td className="mut">{t('pay.onAccount')}</td><td className="ltr">{fmt(x.unallocated)}</td></tr>}
          </tbody>
        </table>
        {x.allocations.length > 0 && (
          <>
            <h2 style={{ fontSize: 15, marginTop: 14 }}>{t(direction === 'received' ? 'pay.settledInvoices' : x.allocations.some((a) => a.type === 'claim') ? 'pay.settledClaims' : 'pay.settledBills')}</h2>
            <table className="stack"><tbody>
              {x.allocations.map((a) => (
                <tr key={a.documentId}>
                  <td><button className="link" onClick={() => (a.type === 'claim' ? go('Expenses', 'claims', a.documentId) : go(m, direction === 'received' ? 'invoices' : 'bills', a.documentId))}>{a.number}</button></td>
                  <td>{a.issueDate}</td>
                  <td className="num ltr">{fmt(a.amount)}</td>
                </tr>
              ))}
            </tbody></table>
          </>
        )}
        {x.voidedAt && !x.replacedBy && <p className="mut small">{t('pay.voidedNote')}</p>}
        {x.replacedBy && <p className="mut small" id="pay-replaced">{t('pay.replacedNote')} <button className="link" onClick={() => go(m, pageOf(direction), x.replacedBy!.id)}>{x.replacedBy.number}</button></p>}
      </div>
      {(x.versions?.length ?? 0) > 0 && (
        <div className="card" id="pay-history">
          <h2>{t('doc.history.title')}</h2>
          <p className="mut small">{t('doc.history.note')}</p>
          {x.versions!.map((v) => (
            <div key={v.versionNo} className="small" style={{ marginBottom: 6 }}>
              {t('doc.history.version', { n: v.versionNo })} · {v.date} · {fmt(v.amount)} {books.company.currency} · {local(v.accountName, v.accountNameAr)} · {t('doc.history.by', { name: v.editedBy ?? '—', when: v.editedAt.slice(0, 16).replace('T', ' ') })}
            </div>
          ))}
        </div>
      )}
    </>
  );
}
