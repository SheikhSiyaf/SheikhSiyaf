// Customers and suppliers: list with balances, and one page per contact (details, documents, payments).
import { ActivityPanel } from '../crm/Crm.tsx';
import { accessTo } from '../../../src/books/modules.ts';
import { useState, type FormEvent } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { mayDo } from '../may.ts';
import { useI18n, useLocalName } from '../i18n.tsx';
import { fmt, fromMinor, toMinor } from '../money.ts';
import { useCountryName, useCountryOptions } from '../countries.ts';
import { CURRENCIES } from '../../../src/books/fx.ts';
import { BannerAction, ErrorNote, Loading, errorText } from '../ui.tsx';
import { ArabicHint, followArabic } from '../arabic.tsx';
import { today } from '../router.ts';
import { StateBadge, moduleOfSide, useGo, type Contact, type DocRow, type PaymentRow, type Side } from './common.tsx';

/** Where a customer or supplier is based (they may be abroad): every country, Saudi Arabia first. An older record keeps the country it was saved with. */
function withCurrent(all: { code: string; name: string }[], current: string, nameOf: (c: string) => string): { code: string; name: string }[] {
  return current && !all.some((c) => c.code === current) ? [...all, { code: current, name: nameOf(current) }] : all;
}
const pageOf = (side: Side) => (side === 'sales' ? 'customers' : 'suppliers');
const DEMO = import.meta.env.VITE_DEMO === '1';
type Salesman = { id: string; name: string; nameAr: string | null };
type SalesmanChange = { id: string; fromName: string | null; fromNameAr: string | null; toName: string | null; toNameAr: string | null; movedCount: number; changedByName: string | null; changedAt: string };

/** "Add salesman": a name is enough (Arabic name and phone are optional). The person is saved as a member of staff, so no HR module is needed. Used on the customer form and on the Customers list. */
function AddSalesman({ companyId, onAdded, onCancel }: { companyId: string; onAdded: (id: string, name: string) => void; onCancel: () => void }) {
  const { t, has } = useI18n();
  const [nu, setNu] = useState({ name: '', nameAr: '', phone: '' });
  const [err, setErr] = useState<string>();
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!nu.name.trim()) { setErr(t('salesman.addName')); return; }
    setBusy(true); setErr(undefined);
    try { const r = await api<{ id: string; name: string }>(`/api/companies/${companyId}/salesmen`, { body: nu }); onAdded(r.id, r.name); }
    catch (e) { setErr(errorText(t, has, e)); } finally { setBusy(false); }
  };
  const enter = (e: { key: string; preventDefault: () => void }) => { if (e.key === 'Enter') { e.preventDefault(); void save(); } };
  return (
    <div className="card" id="ct-salesman-form" style={{ marginBottom: 10 }}>
      <h4 style={{ margin: '0 0 6px' }}>{t('salesman.addTitle')}</h4>
      <p className="mut small" style={{ margin: '0 0 8px' }}>{t('salesman.addHint')}</p>
      <div className="row">
        <label className="f">{t('col.name')}<input id="ct-salesman-name" value={nu.name} onChange={(e) => setNu({ ...nu, name: e.target.value })} onKeyDown={enter} /></label>
        <label className="f">{t('ar.nameAr')}<input id="ct-salesman-name-ar" dir="rtl" value={nu.nameAr} onChange={(e) => setNu({ ...nu, nameAr: e.target.value })} onKeyDown={enter} /></label>
        <label className="f">{t('contact.phone')}<input id="ct-salesman-phone" type="tel" dir="ltr" value={nu.phone} onChange={(e) => setNu({ ...nu, phone: e.target.value })} onKeyDown={enter} /></label>
      </div>
      {err && <div className="notice bad" role="alert" id="ct-salesman-error">{err}</div>}
      <div className="actions">
        <button type="button" className="b p" id="ct-salesman-save" disabled={busy} onClick={() => void save()}>{t('salesman.addSave')}</button>
        <button type="button" className="b" id="ct-salesman-cancel" disabled={busy} onClick={onCancel}>{t('salesman.addCancel')}</button>
      </div>
    </div>
  );
}

export function ContactList({ books, side }: { books: CompanyBooks; side: Side }) {
  const { t } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const [q, setQ] = useState('');
  const [country, setCountry] = useState('');
  const [salesman, setSalesman] = useState('');
  const countryName = useCountryName();
  const [addingSalesman, setAddingSalesman] = useState(false);
  const [salesmanNote, setSalesmanNote] = useState<string>();
  const role = side === 'sales' ? 'customer' : 'supplier';
  const all = useApi<Contact[]>(`/api/companies/${books.company.id}/contacts?role=${role}&q=${encodeURIComponent(q)}`);
  // The country filter and column appear only when the people on this list are from more than one country.
  const present = [...new Set((all.data ?? []).map((c) => c.country).filter((c): c is string => Boolean(c)))].sort((a, b) => countryName(a).localeCompare(countryName(b)));
  const mixed = present.length > 1;
  // A customer's salesman (0176): the filter and the column appear once at least one customer has one.
  const salesmen = [...new Map((all.data ?? []).filter((c) => c.salesmanId).map((c) => [c.salesmanId!, c.salesmanName ?? ''])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const hasSalesmen = side === 'sales' && !DEMO && salesmen.length > 0;
  const filtered = useApi<Contact[]>(country || salesman ? `/api/companies/${books.company.id}/contacts?role=${role}&q=${encodeURIComponent(q)}${country ? `&country=${country}` : ''}${salesman ? `&salesmanId=${salesman}` : ''}` : null);
  const list = country || salesman ? filtered : all;
  const m = moduleOfSide(side);
  return (
    <>
      <div className="top" style={{ marginBottom: 10 }}>
        <input type="search" placeholder={t('contact.search')} value={q} onChange={(e) => setQ(e.target.value)} style={{ flex: '1 1 220px' }} aria-label={t('search')} />
        {(mixed || country) && (
          <select id="ct-filter-country" value={country} onChange={(e) => setCountry(e.target.value)} aria-label={t('contact.filterCountry')}>
            <option value="">{t('contact.allCountries')}</option>
            {[...new Set([...present, ...(country ? [country] : [])])].map((x) => <option key={x} value={x}>{countryName(x)}</option>)}
          </select>
        )}
        {(hasSalesmen || salesman) && (
          <select id="ct-filter-salesman" value={salesman} onChange={(e) => setSalesman(e.target.value)} aria-label={t('salesman.filter')}>
            <option value="">{t('salesman.all')}</option>
            {salesmen.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            <option value="none">{t('salesman.none')}</option>
          </select>
        )}
        {side === 'sales' && !DEMO && books.canPost && mayDo(books, 'customer.edit') && !addingSalesman && <button className="b" id="ct-list-salesman-add" onClick={() => { setAddingSalesman(true); setSalesmanNote(undefined); }}>{t('salesman.add')}</button>}
        {books.canPost && <button className="b" id="import-contacts" onClick={() => go(m, pageOf(side), 'import')}>{t('imp.fromExcel')}</button>}
        {books.canPost && mayDo(books, side === 'sales' ? 'customer.create' : 'supplier.create') && <BannerAction><button className="b p" onClick={() => go(m, pageOf(side), 'new')}>{t(side === 'sales' ? 'contact.newCustomer' : 'contact.newSupplier')}</button></BannerAction>}
      </div>
      {addingSalesman && <AddSalesman companyId={books.company.id} onCancel={() => setAddingSalesman(false)} onAdded={(_id, name) => { setAddingSalesman(false); setSalesmanNote(name); }} />}
      {salesmanNote && <div className="notice ok" id="ct-list-salesman-added" role="status">{t('salesman.added', { name: salesmanNote })}</div>}
      <div className="card">
        {list.error && <ErrorNote error={list.error} onRetry={list.reload} />}
        {!list.data ? <Loading /> : list.data.length === 0 ? (
          <div className="mut">{q ? t('admin.noMatch') : t(side === 'sales' ? 'contact.noCustomers' : 'contact.noSuppliers')}</div>
        ) : (
          <div className="wrap">
            <table className="stack">
              <thead><tr><th>{t('col.name')}</th>{mixed && <th>{t('col.country')}</th>}<th>{t(books.company.country === 'SA' ? 'contact.vatNumber' : 'contact.taxNumber')}</th><th>{t('contact.phone')}</th>{hasSalesmen && <th>{t('salesman.title')}</th>}<th className="num">{t(side === 'sales' ? 'contact.theyOwe' : 'contact.weOwe')}</th></tr></thead>
              <tbody>
                {list.data.map((c) => (
                  <tr key={c.id} className={c.status !== 'active' ? 'mut' : ''}>
                    <td>
                      <button className="link" onClick={() => go(m, pageOf(side), c.id)}>{local(c.name, c.nameAr)}</button>
                      {c.status !== 'active' && <> <span className="badge">{t('contact.archived')}</span></>}
                    </td>
                    {mixed && <td className="small" data-label={t('col.country')}>{c.country ? countryName(c.country) : '—'}</td>}
                    <td className="ltr small" data-label={t(books.company.country === 'SA' ? 'contact.vatNumber' : 'contact.taxNumber')}>{c.vatNumber ?? '—'}</td>
                    <td className="ltr small" data-label={t('contact.phone')}>{c.phone ?? '—'}</td>
                    {hasSalesmen && <td className="small" data-label={t('salesman.title')}>{c.salesmanName ? local(c.salesmanName, c.salesmanNameAr ?? null) : '—'}</td>}
                    <td className="num ltr" data-label={t(side === 'sales' ? 'contact.theyOwe' : 'contact.weOwe')}>
                      {c.balanceDue === null ? '–' : fmt(c.balanceDue ?? '0')} {toMinor(c.overdue ?? '0') > 0n && <span className="badge bad">{t('state.overdue')} {fmt(c.overdue)}</span>}
                    </td>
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

type Form = Record<string, string | boolean>;

/** The opening balance of one customer or supplier: what they owed us (or we owed them) on a date, as one opening invoice or bill. */
function OpeningBalance({ contactId, side, onAdded }: { contactId: string; side: Side; onAdded: () => void }) {
  const { t, has } = useI18n();
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState('');
  const [number, setNumber] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  const ready = /^\d+([.,]\d{1,2})?$/.test(amount.replace(/,/g, '')) && toMinor(amount.replace(/,/g, '')) > 0n && /^\d{4}-\d{2}-\d{2}$/.test(date);
  const save = async () => {
    setBusy(true); setMsg({});
    try {
      await api(`/api/contacts/${contactId}/opening-balance`, { body: { amount: amount.replace(/,/g, ''), date, number: number.trim() || undefined } });
      setMsg({ ok: t('ob.added') }); setOpen(false); setAmount(''); setDate(''); setNumber(''); onAdded();
    } catch (e) { setMsg({ bad: errorText(t, has, e) }); } finally { setBusy(false); }
  };
  return (
    <div className="card" id="opening-balance">
      <h2>{t('ob.title')}</h2>
      <div className="mut small" style={{ marginBottom: 8 }}>{t(side === 'sales' ? 'ob.hintSales' : 'ob.hintPurchases')}</div>
      {msg.ok && <div className="notice good" role="status">{msg.ok}</div>}
      {msg.bad && <div className="notice bad" role="alert">{msg.bad}</div>}
      {!open ? <button className="b" id="ob-open" onClick={() => setOpen(true)}>{t('ob.add')}</button> : (
        <div className="grid2">
          <label className="f">{t('ob.amount')}<input id="ob-amount" inputMode="decimal" className="ltr" value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
          <label className="f">{t('ob.date')}<input id="ob-date" type="date" value={date} max={today()} onChange={(e) => setDate(e.target.value)} /></label>
          <label className="f">{t('ob.number')}<input id="ob-number" className="ltr" maxLength={60} value={number} onChange={(e) => setNumber(e.target.value)} /></label>
          <div className="actions" style={{ alignItems: 'end' }}>
            <button className="b p" id="ob-save" disabled={busy || !ready} onClick={() => void save()}>{t('ob.save')}</button>
            <button className="b" onClick={() => setOpen(false)}>{t('cancel')}</button>
          </div>
        </div>
      )}
    </div>
  );
}

export function ContactPage({ books, side, id }: { books: CompanyBooks; side: Side; id: string }) {
  const { t, has } = useI18n();
  const local = useLocalName();
  const countries = useCountryOptions();
  const countryName = useCountryName();
  const go = useGo(books.company.id);
  const isNew = id === 'new';
  const c = useApi<Contact>(isNew ? null : `/api/contacts/${id}`);
  const m = moduleOfSide(side);
  const docs = useApi<DocRow[]>(isNew ? null : `/api/companies/${books.company.id}/documents?type=${side === 'sales' ? 'invoice' : 'bill'}&contactId=${id}`);
  const pays = useApi<PaymentRow[]>(isNew ? null : `/api/companies/${books.company.id}/payments?direction=${side === 'sales' ? 'received' : 'made'}&contactId=${id}`);
  const [f, setF] = useState<Form>();
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  const [busy, setBusy] = useState(false);
  // A customer's salesman (0176): chosen from the company's staff, here and nowhere else. Internal: never on a document.
  const staff = useApi<Salesman[]>(side === 'sales' && !DEMO ? `/api/companies/${books.company.id}/salesmen` : null);
  const changes = useApi<SalesmanChange[]>(side === 'sales' && !DEMO && !isNew ? `/api/contacts/${id}/salesman-changes` : null);
  const [addOpen, setAddOpen] = useState(false);

  if (!isNew && c.error) return <ErrorNote error={c.error} onRetry={c.reload} />;
  if (!isNew && !c.data) return <Loading />;
  const base: Form = isNew
    ? { isCustomer: side === 'sales', isSupplier: side === 'purchases', country: books.company.country, currency: '', name: '', nameAr: '', vatNumber: '', crNumber: '', email: '', phone: '', address: '', city: '', paymentTermsDays: '', buildingNumber: '', district: '', postalCode: '' }
    : Object.fromEntries(Object.entries(c.data!).map(([k, v]) => [k, typeof v === 'boolean' ? v : v === null || v === undefined ? '' : String(v)]));
  const form = f ?? base;
  const v = (k: string) => String(form[k] ?? '');
  const set = (k: string, val: string | boolean) => setF({ ...form, [k]: val });
  const readOnly = !books.canPost || !mayDo(books, `${side === 'sales' ? 'customer' : 'supplier'}.${isNew ? 'create' : 'edit'}`);

  const problem = (): string | undefined => {
    if (!v('name').trim()) return t('err.contactName');
    if (!form.isCustomer && !form.isSupplier) return t('err.contactRole');
    const vat = v('vatNumber').replace(/\s/g, '');
    if (vat && v('country') === 'SA' && !/^3\d{13}3$/.test(vat)) return t('v.saVat');
    if (v('email').trim() && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v('email').trim())) return t('v.email');
    return undefined;
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const p = problem();
    if (p) { setMsg({ bad: p }); return; }
    setBusy(true); setMsg({});
    try {
      const r = await api<{ id: string }>(isNew ? `/api/companies/${books.company.id}/contacts` : `/api/contacts/${id}`, { body: form });
      if (isNew) { go(m, pageOf(side), r.id); return; }
      setF(undefined); setMsg({ ok: t('admin.saved') }); c.reload(); changes.reload(); docs.reload();
    } catch (err) { setMsg({ bad: errorText(t, has, err) }); } finally { setBusy(false); }
  };

  const balance = docs.data?.reduce((s, d) => s + (d.status === 'issued' ? toMinor(d.amountDue) : 0n), 0n) ?? 0n;
  return (
    <>
      <div className="actions" style={{ marginBottom: 10 }}>
        <button className="b" onClick={() => go(m, pageOf(side))}>{t(side === 'sales' ? 'contact.allCustomers' : 'contact.allSuppliers')}</button>
        <span className="spacer" />
        {!isNew && books.canPost && (
          <>
            <button className="b" id="contact-statement" onClick={() => go('Reports', side === 'sales' ? 'customer-statements' : 'supplier-statements', id)}>{t('st.openStatement')}</button>
            <button className="b p" onClick={() => go(m, side === 'sales' ? 'invoices' : 'bills', 'new', id)}>{t(side === 'sales' ? 'ov.newInvoice' : 'ov.newBill')}</button>
            <button className="b" onClick={() => go(m, side === 'sales' ? 'payments-received' : 'payments-made', 'new', id)}>{t(side === 'sales' ? 'ov.recordReceipt' : 'ov.recordPayment')}</button>
            {side === 'sales' && balance > 0n && mayDo(books, 'writeoff.make') && <button className="b" id="contact-write-off" onClick={() => go(m, 'write-offs', 'new', id)}>{t('wo.writeOffBalance')}</button>}
            {/* In credit: we are holding money that belongs to them, so offer to pay it back (0055). */}
            {balance < 0n && (
              <button className="b" id="contact-refund" onClick={() => go(m, side === 'sales' ? 'payments-received' : 'payments-made', 'refund', id)}>
                {t(side === 'sales' ? 'pay.refundCustomer' : 'pay.refundSupplier')}
              </button>
            )}
          </>
        )}
      </div>
      {!isNew && (
        <div className="grid">
          <div className="card fig"><small>{t(side === 'sales' ? 'contact.theyOwe' : 'contact.weOwe')}</small><b className="ltr">{fmt(fromMinor(balance))}</b><small>{books.company.currency}</small></div>
        </div>
      )}
      {msg.ok && <div className="notice">{msg.ok}</div>}
      {msg.bad && <div className="notice bad" role="alert">{msg.bad}</div>}
      <form className="card" onSubmit={save} noValidate>
        <h2>{isNew ? t(side === 'sales' ? 'contact.newCustomerTitle' : 'contact.newSupplierTitle') : t('contact.details')}</h2>
        <fieldset disabled={readOnly} style={{ border: 0, padding: 0, margin: 0 }}>
          <div className="row">
            <label className="f">{t('contact.name')}<input id="ct-name" value={v('name')}
              onChange={(e) => setF({ ...form, name: e.target.value, nameAr: followArabic(v('name'), e.target.value, v('nameAr')) })} /></label>
            <label className="f">{t('ar.nameAr')}<input id="ct-name-ar" dir="rtl" value={v('nameAr')} onChange={(e) => set('nameAr', e.target.value)} />
              <ArabicHint english={v('name')} arabic={v('nameAr')} /></label>
          </div>
          <div className="check-list" style={{ marginBottom: 10 }}>
            <label><input type="checkbox" checked={Boolean(form.isCustomer)} onChange={(e) => set('isCustomer', e.target.checked)} />{t('contact.customer')}</label>
            <label><input type="checkbox" checked={Boolean(form.isSupplier)} onChange={(e) => set('isSupplier', e.target.checked)} />{t('contact.supplier')}</label>
          </div>
          {side === 'sales' && !DEMO && Boolean(form.isCustomer) && (
            <>
            <div className="row">
              <label className="f">{t('salesman.title')}
                <select id="ct-salesman" value={v('salesmanId')} onChange={(e) => set('salesmanId', e.target.value)}>
                  <option value="">{t('salesman.none')}</option>
                  {(staff.data ?? []).map((x) => <option key={x.id} value={x.id}>{local(x.name, x.nameAr)}</option>)}
                  {v('salesmanId') && !(staff.data ?? []).some((x) => x.id === v('salesmanId')) && <option value={v('salesmanId')}>{v('salesmanName') || '…'}</option>}
                </select>
                <small className="mut">{t(isNew ? 'salesman.hintNew' : 'salesman.hint')}</small>
                {!isNew && v('salesmanId') !== String(c.data?.salesmanId ?? '') && <small className="notice small" id="ct-salesman-move">{t('salesman.willMove', { name: (staff.data ?? []).find((x) => x.id === v('salesmanId'))?.name ?? t('salesman.none') })}</small>}
              </label>
              {!isNew && !(staff.data ?? []).length && staff.data && <div className="mut small">{t('salesman.noStaff')}</div>}
              {!readOnly && !addOpen && <button type="button" className="b small" id="ct-salesman-add" style={{ flex: '0 0 auto', alignSelf: 'flex-end', marginBottom: 2 }} onClick={() => setAddOpen(true)}>{t('salesman.add')}</button>}
            </div>
            {!readOnly && addOpen && <AddSalesman companyId={books.company.id} onCancel={() => setAddOpen(false)} onAdded={(id) => { staff.reload(); set('salesmanId', id); setAddOpen(false); }} />}
            </>
          )}
          <div className="row">
            <label className="f">{t('col.country')}
              <select id="ct-country" value={v('country')} onChange={(e) => set('country', e.target.value)}>
                {withCurrent(countries, v('country'), countryName).map((x) => <option key={x.code} value={x.code}>{x.name}</option>)}
                <option value="">{t('contact.otherCountry')}</option>
              </select>
            </label>
            <label className="f">{t(v('country') === 'SA' ? 'contact.vatNumber' : 'contact.taxNumber')}<input id="ct-vat" dir="ltr" value={v('vatNumber')} onChange={(e) => set('vatNumber', e.target.value)} placeholder={v('country') === 'SA' ? t('reg.vatHintSA') : ''} /></label>
            <label className="f">{t('contact.crNumber')}<input id="ct-cr" dir="ltr" value={v('crNumber')} onChange={(e) => set('crNumber', e.target.value)} /></label>
          </div>
          <div className="row">
            <label className="f">{t('reg.email')}<input id="ct-email" type="email" dir="ltr" value={v('email')} onChange={(e) => set('email', e.target.value)} /></label>
            <label className="f">{t('contact.phone')}<input id="ct-phone" type="tel" dir="ltr" value={v('phone')} onChange={(e) => set('phone', e.target.value)} /></label>
            <label className="f">{t('reg.paymentTerms')}<input id="ct-terms" type="number" min={0} max={365} value={v('paymentTermsDays')} placeholder={String(books.company.paymentTermsDays ?? 30)} onChange={(e) => set('paymentTermsDays', e.target.value)} /></label>
                      <label className="f">{t('contact.currency')}
              <select id="ct-currency" value={v('currency')} onChange={(e) => set('currency', e.target.value)}>
                <option value="">{t('contact.currencyCompany', { cur: books.company.currency })}</option>
                {CURRENCIES.filter((x) => x.code !== books.company.currency).map((x) => <option key={x.code} value={x.code}>{x.code} · {local(x.en, x.ar)}</option>)}
              </select>
              <small className="mut">{t('contact.currencyHint')}</small>
            </label>
          </div>
          <div className="row">
            <label className="f" style={{ flex: '2 1 260px' }}>{t('contact.address')}<input id="ct-address" value={v('address')} onChange={(e) => set('address', e.target.value)} /></label>
            <label className="f">{t('contact.city')}<input id="ct-city" value={v('city')} onChange={(e) => set('city', e.target.value)} /></label>
          </div>
          {v('country') === 'SA' && (
            <div className="row">
              <label className="f">{t('einv.building')}<input id="ct-building" dir="ltr" inputMode="numeric" maxLength={4} value={v('buildingNumber')} onChange={(e) => set('buildingNumber', e.target.value.replace(/\D/g, ''))} /></label>
              <label className="f">{t('einv.district')}<input id="ct-district" value={v('district')} onChange={(e) => set('district', e.target.value)} /></label>
              <label className="f">{t('einv.postal')}<input id="ct-postal" dir="ltr" inputMode="numeric" maxLength={5} value={v('postalCode')} onChange={(e) => set('postalCode', e.target.value.replace(/\D/g, ''))} /></label>
            </div>
          )}
          {v('country') === 'SA' && v('vatNumber') && !(v('buildingNumber') && v('district') && v('postalCode') && v('address') && v('city')) && <div className="notice small">{t('einv.addressHint')}</div>}
          {!isNew && (
            <label className="actions" style={{ marginBottom: 10 }}>
              <input type="checkbox" checked={v('status') === 'archived'} onChange={(e) => set('status', e.target.checked ? 'archived' : 'active')} />
              <span>{t('contact.archive')}</span>
            </label>
          )}
          {!readOnly && <button className="b p" type="submit" disabled={busy || (!isNew && !f)}>{isNew ? t('contact.create') : t('admin.saveDetails')}</button>}
        </fieldset>
      </form>
      {!isNew && !readOnly && <OpeningBalance contactId={id} side={side} onAdded={() => { docs.reload(); c.reload(); }} />}
      {!isNew && side === 'sales' && (changes.data ?? []).length > 0 && (
        <div className="card" id="salesman-changes">
          <h2>{t('salesman.history')}</h2>
          <div className="wrap">
            <table className="stack">
              <tbody>
                {changes.data!.map((x) => (
                  <tr key={x.id}>
                    <td data-label={t('doc.date')}>{x.changedAt.slice(0, 10)}</td>
                    <td data-label={t('salesman.title')}>{x.fromName ? local(x.fromName, x.fromNameAr) : t('salesman.none')} → {x.toName ? local(x.toName, x.toNameAr) : t('salesman.none')}</td>
                    <td className="small" data-label={t('salesman.moved')}>{t('salesman.movedCount', { n: x.movedCount })}</td>
                    <td className="small mut">{x.changedByName ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {!isNew && (
        <>
          <div className="card">
            <h2>{t(side === 'sales' ? 'sub.invoices' : 'sub.bills')}</h2>
            {!docs.data ? <Loading /> : docs.data.length === 0 ? <div className="mut">{t('none')}</div> : (
              <div className="wrap">
                <table className="stack">
                  <tbody>
                    {docs.data.map((d) => (
                      <tr key={d.id}>
                        <td><button className="link" onClick={() => go(m, side === 'sales' ? 'invoices' : 'bills', d.id)}>{d.number ?? t('state.draft')}</button></td>
                        <td data-label={t('doc.date')}>{d.issueDate}</td>
                        <td className="num ltr" data-label={t('doc.total')}>{fmt(d.grossTotal)}</td>
                        <td className="num ltr" data-label={t('doc.amountDue')}>{d.status === 'issued' ? fmt(d.amountDue) : ''}</td>
                        <td><StateBadge state={d.state} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
          <div className="card">
            <h2>{t(side === 'sales' ? 'sub.payments-received' : 'sub.payments-made')}</h2>
            {!pays.data ? <Loading /> : pays.data.length === 0 ? <div className="mut">{t('none')}</div> : (
              <div className="wrap">
                <table className="stack">
                  <tbody>
                    {pays.data.map((p) => (
                      <tr key={p.id}>
                        <td><button className="link" onClick={() => go(m, side === 'sales' ? 'payments-received' : 'payments-made', p.id)}>{p.number}</button></td>
                        <td data-label={t('doc.date')}>{p.date}</td>
                        <td className="num ltr" data-label={t('pay.amount')}>{fmt(p.amount)}</td>
                        <td>{p.voidedAt ? <StateBadge state="voided" /> : null}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
          {side === 'sales' && (books.company.modules ?? []).includes('CRM') && accessTo(books.access?.permissions, 'CRM') !== 'none' && <ActivityPanel books={{ ...books, canPost: books.canPost && accessTo(books.access?.permissions, 'CRM') === 'edit' }} link={{ contactId: id }} />}
        </>
      )}
    </>
  );
}
