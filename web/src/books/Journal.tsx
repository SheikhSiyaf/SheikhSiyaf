// Journal: post a manual entry (errors prevented before posting), list and reverse entries, lock periods.
import { CloseMonth } from './CloseMonth.tsx';
import { ReverseMany } from './ReverseMany.tsx';
import { Fragment, useMemo, useState } from 'react';
import { api, useApi, type CompanyBooks, type Entry } from '../api.ts';
import { mayDo } from '../may.ts';
import { useI18n, useLocalName } from '../i18n.tsx';
import { fmt, isAmount, normalise, toMinor, fromMinor } from '../money.ts';
import { today } from '../router.ts';
import { ErrorNote, Loading, errorText } from '../ui.tsx';
import { isLocked, lockedUpTo } from './Workspace.tsx';
import { YearEnd } from './YearEnd.tsx';
import { parseRate, rateDisplay, rateText, tidyRate, toBase } from '../../../src/books/fx.ts';

/** On an account kept in another currency, debit and credit hold the foreign amount, and `rate` turns it into the company's currency. */
interface Line { accountId: string; contactId: string; costCentreId: string; debit: string; credit: string; rate: string; rateNote: string; vatNet: string; vatEdited: boolean }
interface Person { id: string; name: string; nameAr: string | null }
const blank = (): Line => ({ accountId: '', contactId: '', costCentreId: '', debit: '', credit: '', rate: '', rateNote: '', vatNet: '', vatEdited: false });
/** Output VAT and Input VAT: a line here can name the taxable amount it is the VAT of, so the VAT return counts it (db/migrations/0181). */
const VAT_CODES = ['2100', '1200'];
const rateOk = (r: string) => { try { parseRate(r.trim()); return true; } catch { return false; } };
/** The company-currency amount of a foreign amount at a rate, or null while either is not valid. */
const inBase = (amount: string, rate: string): bigint | null => (isAmount(amount) && rateOk(rate) ? toBase(toMinor(normalise(amount)), parseRate(rate.trim())) : null);

export function Journal({ books, sub, reloadBooks, go }: { books: CompanyBooks; sub: string; reloadBooks: () => void; go: (sub: string) => void }) {
  const { t } = useI18n();
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const entries = useApi<Entry[]>(sub === 'entries' ? `/api/companies/${books.company.id}/entries?q=${encodeURIComponent(query)}` : null);
  const [editing, setEditing] = useState<Entry | null>(null);
  if (editing) return <NewEntry books={books} editing={editing} onPosted={() => undefined} onShowEntries={() => { setEditing(null); entries.reload(); reloadBooks(); }} />;
  if (sub === 'new') {
    return books.canPost && mayDo(books, 'journal.post') ? <NewEntry books={books} onPosted={() => undefined} onShowEntries={() => go('entries')} /> : <div className="notice warn">{t('viewOnly')}</div>;
  }
  if (sub === 'reverse-many') return <ReverseMany books={books} go={go} />;
  if (sub === 'close-month') return <CloseMonth books={books} onChanged={reloadBooks} />;
  if (sub === 'periods') return <Periods books={books} onChanged={reloadBooks} />;
  if (sub === 'year-end') return <YearEnd books={books} onChanged={reloadBooks} />;
  return (
    <div className="card">
      <div className="actions" style={{ marginBottom: 10 }}>
        <h2 style={{ margin: 0 }}>{t('journal.entries')}</h2>
        <span className="spacer" />
        <form onSubmit={(e) => { e.preventDefault(); setQuery(q.trim()); }} className="actions">
          <input type="search" value={q} onChange={(e) => { setQ(e.target.value); if (!e.target.value) setQuery(''); }} placeholder={t('journal.searchPlaceholder')} aria-label={t('search')} style={{ minWidth: 220 }} />
          <button className="b" type="submit">{t('search')}</button>
        </form>
        {books.canPost && mayDo(books, 'journal.reverse') && import.meta.env.VITE_DEMO !== '1' && <button id="journal-reverse-many" className="b" onClick={() => go('reverse-many')}>{t('sub.reverse-many')}</button>}
        {books.canPost && mayDo(books, 'journal.post') && <button className="b p" onClick={() => go('new')}>{t('journal.new')}</button>}
      </div>
      <div className="mut small" style={{ marginBottom: 8 }}>{t('journal.neverEdited')}</div>
      {entries.error && <ErrorNote error={entries.error} onRetry={entries.reload} />}
      {!entries.data ? <Loading /> : entries.data.length === 0 ? <div className="mut">{t('none')}</div> :
        entries.data.map((e) => <EntryCard key={e.id} entry={e} books={books} onReversed={entries.reload} onEdit={() => setEditing(e)} />)}
    </div>
  );
}

/** An entry shown back in the form: debit and credit hold the foreign amount on an account kept in another currency, with its rate. */
function linesOf(e: Entry): Line[] {
  return e.lines.map((l) => {
    const fx = Boolean(l.fxAmount && l.fxRate);
    return { accountId: l.accountId ?? '', contactId: l.contactId ?? '', costCentreId: l.costCentreId ?? '',
      debit: Number(l.debit) > 0 ? (fx ? l.fxAmount! : l.debit) : '', credit: Number(l.credit) > 0 ? (fx ? l.fxAmount! : l.credit) : '',
      rate: fx ? rateDisplay(l.fxRate!) : '', rateNote: '', vatNet: l.vatNet ?? '', vatEdited: Boolean(l.vatNet) };
  });
}

function NewEntry({ books, onPosted, onShowEntries, editing }: { books: CompanyBooks; onPosted: () => void; onShowEntries: () => void; editing?: Entry }) {
  const { t, has } = useI18n();
  const local = useLocalName();
  const [date, setDate] = useState(editing?.date ?? today());
  const [memo, setMemo] = useState(editing?.memo ?? '');
  const [lines, setLines] = useState<Line[]>(editing ? linesOf(editing) : [blank(), blank()]);
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<unknown>();
  const [done, setDone] = useState(false);

  const isVat = (accountId: string) => VAT_CODES.includes(books.accounts.find((a) => a.id === accountId)?.code ?? '');
  /** The taxable amount that goes with a VAT amount at the company's rate (the person can type another). */
  const suggestNet = (amount: string): string => {
    const bp = Math.round(Number(books.company.vatRate) * 100);
    if (!isAmount(amount) || !bp) return '';
    const net = (toMinor(normalise(amount)) * 10000n + BigInt(Math.floor(bp / 2))) / BigInt(bp);
    return net > 0n ? fromMinor(net) : '';
  };
  const set = (i: number, patch: Partial<Line>) => {
    setDone(false);
    setLines((ls) => ls.map((l, j) => {
      if (j !== i) return l;
      const n = { ...l, ...patch };
      if (!isVat(n.accountId)) return { ...n, vatNet: '', vatEdited: false };
      return 'vatNet' in patch || n.vatEdited ? n : { ...n, vatNet: suggestNet(n.debit || n.credit) };
    }));
  };
  const currencyOf = (accountId: string) => books.accounts.find((a) => a.id === accountId)?.currency ?? null;
  /** The rate of the entry date for a foreign line (the latest on or before it). */
  const fetchRate = async (i: number, accountId: string, on: string) => {
    const cur = currencyOf(accountId);
    if (!cur) return;
    try {
      const r = await api<{ rate: { rate: string; rateDate: string; source: string } | null }>(`/api/companies/${books.company.id}/fx/rate?currency=${cur}&date=${on}`);
      set(i, r.rate ? { rate: rateDisplay(rateText(tidyRate(parseRate(r.rate.rate)))), rateNote: t('fx.rateFrom', { date: r.rate.rateDate, source: r.rate.source === 'company' ? t('fx.ownRate') : r.rate.source }) } : { rate: '', rateNote: t('fx.noRateYet') });
    } catch { /* typed by hand */ }
  };
  // Every account, and every customer, supplier and employee by name. A person posts to their own control account and carries the person.
  const customers = useApi<Person[]>(`/api/companies/${books.company.id}/contacts?role=customer`);
  const suppliers = useApi<Person[]>(`/api/companies/${books.company.id}/contacts?role=supplier`);
  const employees = useApi<Person[]>(`/api/companies/${books.company.id}/contacts?role=employee`);
  const control = (code: string) => books.accounts.find((a) => a.code === code);
  const groups = [
    { key: 'customers', label: t('journal.customers'), code: '1100', people: customers.data ?? [] },
    { key: 'suppliers', label: t('journal.suppliers'), code: '2000', people: suppliers.data ?? [] },
    { key: 'employees', label: t('journal.employees'), code: '2200', people: employees.data ?? [] },
  ].filter((g) => control(g.code) && g.people.length);
  const pickValue = (l: Line) => (l.contactId ? `c:${l.contactId}` : l.accountId);
  const pickAccount = (i: number, picked: string) => {
    if (picked.startsWith('c:')) {
      const id = picked.slice(2);
      const g = groups.find((x) => x.people.some((p) => p.id === id));
      const acc = g && control(g.code);
      if (acc) { set(i, { accountId: acc.id, contactId: id, rate: '', rateNote: '' }); return; }
    }
    const accountId = picked;
    set(i, { accountId, contactId: '', rate: '', rateNote: '' });
    if (currencyOf(accountId)) void fetchRate(i, accountId, date);
  };
  const changeDate = (d: string) => { setDate(d); lines.forEach((l, i) => { if (currencyOf(l.accountId)) void fetchRate(i, l.accountId, d); }); };

  // Everything the database would reject is caught here first, in plain language.
  const check = useMemo(() => {
    const problems: string[] = [];
    let dr = 0n, cr = 0n, used = 0;
    let badFormat = false, bothSides = false;
    for (const l of lines) {
      const hasD = l.debit.trim() !== '', hasC = l.credit.trim() !== '';
      if ((hasD && !isAmount(l.debit)) || (hasC && !isAmount(l.credit))) { badFormat = true; continue; }
      const fx = currencyOf(l.accountId);
      if (fx && (hasD || hasC) && !rateOk(l.rate)) { problems.push(t('fx.needRate', { currency: fx })); continue; }
      const d = hasD ? (fx ? inBase(l.debit, l.rate)! : toMinor(normalise(l.debit))) : 0n, c = hasC ? (fx ? inBase(l.credit, l.rate)! : toMinor(normalise(l.credit))) : 0n;
      if (d && c) bothSides = true;
      if (l.accountId && (d || c)) used++;
      dr += d; cr += c;
      const acct = books.accounts.find((a) => a.id === l.accountId);
      if (acct?.costCentreRequired && !l.costCentreId && (d || c)) problems.push(t('journal.needCostCentre', { account: `${acct.code} ${local(acct.name, acct.nameAr)}` }));
    }
    if (lines.some((l) => l.vatNet.trim() !== '' && isVat(l.accountId) && !isAmount(l.vatNet))) badFormat = true;
    if (badFormat) problems.push(t('journal.amountFormat'));
    if (bothSides) problems.push(t('journal.oneSide'));
    if (used < 2) problems.push(t('journal.needTwoLines'));
    if (dr !== cr) problems.push(t('journal.notBalanced', { diff: fmt(fromMinor(dr - cr)) }));
    if (lines.some((l) => !l.accountId && (l.debit || l.credit))) problems.push(t('journal.chooseAccount'));
    if (date && isLocked(books, date)) problems.push(t('journal.dateLocked', { date: lockedUpTo(books) ?? '' }));
    return { problems, dr, cr };
  }, [lines, date, books, t, local]);

  const post = async () => {
    setBusy(true); setServerError(undefined);
    try {
      await api(editing ? `/api/entries/${editing.id}/edit` : `/api/companies/${books.company.id}/entries`, {
        body: {
          entryDate: date, memo,
          lines: lines.filter((l) => l.accountId && (l.debit || l.credit)).map((l) => currencyOf(l.accountId) ? ({
            accountId: l.accountId, contactId: l.contactId || null, costCentreId: l.costCentreId || null,
            debit: l.debit ? fromMinor(inBase(l.debit, l.rate)!) : undefined, credit: l.credit ? fromMinor(inBase(l.credit, l.rate)!) : undefined,
            fxAmount: normalise(l.debit || l.credit), fxRate: rateText(parseRate(l.rate.trim())),
            vatNet: isVat(l.accountId) && l.vatNet.trim() ? normalise(l.vatNet) : undefined,
          }) : ({
            accountId: l.accountId, contactId: l.contactId || null, costCentreId: l.costCentreId || null,
            debit: l.debit ? normalise(l.debit) : undefined, credit: l.credit ? normalise(l.credit) : undefined,
            vatNet: isVat(l.accountId) && l.vatNet.trim() ? normalise(l.vatNet) : undefined,
          })),
        },
      });
      if (editing) { onShowEntries(); return; }   // an edit goes straight back to the list
      setLines([blank(), blank()]); setMemo(''); setDone(true);
      onPosted();
    } catch (e) {
      setServerError(e);
    } finally {
      setBusy(false);
    }
  };

  const touched = lines.some((l) => l.accountId || l.debit || l.credit);
  return (
    <div className="card">
      <h2>{editing ? t('journal.edit') : t('journal.new')}</h2>
      {editing && <div className="notice" id="journal-edit-note">{t('journal.editNote')}</div>}
      <div className="row">
        <label className="f" style={{ flex: '0 1 180px' }}>{t('date')}<input type="date" value={date} onChange={(e) => changeDate(e.target.value)} /></label>
        <label className="f">{t('journal.memo')}<input value={memo} onChange={(e) => setMemo(e.target.value)} placeholder={t('journal.memoPlaceholder')} maxLength={500} /></label>
      </div>
      <div className="wrap">
        <table className="lines">
          <thead><tr><th>{t('journal.account')}</th><th>{t('journal.costCentre')}</th><th className="num">{t('debit')}</th><th className="num">{t('credit')}</th><th /></tr></thead>
          <tbody>
            {lines.map((l, i) => {
              const acct = books.accounts.find((a) => a.id === l.accountId);
              const fx = acct?.currency ?? null;
              const base = fx ? inBase(l.debit || l.credit, l.rate) : null;
              return (<Fragment key={i}>
                <tr>
                  <td style={{ minWidth: 200 }}>
                    <select value={pickValue(l)} onChange={(e) => pickAccount(i, e.target.value)} aria-label={t('journal.account')}>
                      <option value="">{t('journal.chooseAccount')}</option>
                      <optgroup label={t('journal.accounts')}>
                        {books.accounts.map((a) => <option key={a.id} value={a.id}>{a.code} {local(a.name, a.nameAr)}{a.currency ? ` (${a.currency})` : ''}{a.costCentreRequired ? ' *' : ''}</option>)}
                      </optgroup>
                      {groups.map((g) => (
                        <optgroup key={g.key} label={g.label}>
                          {g.people.map((p) => <option key={p.id} value={`c:${p.id}`}>{local(p.name, p.nameAr)}</option>)}
                        </optgroup>
                      ))}
                    </select>
                  </td>
                  <td style={{ minWidth: 150 }}>
                    <select value={l.costCentreId} onChange={(e) => set(i, { costCentreId: e.target.value })} aria-label={t('journal.costCentre')}
                      style={acct?.costCentreRequired && !l.costCentreId ? { borderColor: 'var(--bad)' } : undefined}>
                      <option value="">{t('journal.noCostCentre')}</option>
                      {books.costCentres.map((c) => <option key={c.id} value={c.id}>{local(c.name, c.nameAr)}</option>)}
                    </select>
                  </td>
                  <td><input inputMode="decimal" className="num ltr" value={l.debit} onChange={(e) => set(i, { debit: e.target.value, credit: e.target.value ? '' : l.credit })} aria-label={fx ? `${t('debit')} ${fx}` : t('debit')} placeholder={fx ? `${fx} ${t('debit')}` : t('debit')} /></td>
                  <td><input inputMode="decimal" className="num ltr" value={l.credit} onChange={(e) => set(i, { credit: e.target.value, debit: e.target.value ? '' : l.debit })} aria-label={fx ? `${t('credit')} ${fx}` : t('credit')} placeholder={fx ? `${fx} ${t('credit')}` : t('credit')} /></td>
                  <td className="num">
                    <button className="b" disabled={lines.length <= 2} onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))} aria-label={t('journal.removeLine')} title={t('journal.removeLine')}>×</button>
                  </td>
                </tr>
                {isVat(l.accountId) && <tr className="fx-row">
                  <td colSpan={5}>
                    <span className="fx-line small">
                      <label style={{ whiteSpace: 'nowrap' }}>{t('journal.vatNet')}
                        <input id={`jr-vatnet-${i}`} className="num ltr fx-rate" inputMode="decimal" value={l.vatNet} aria-invalid={l.vatNet.trim() !== '' && !isAmount(l.vatNet)}
                          onChange={(e) => set(i, { vatNet: e.target.value, vatEdited: true })} /></label>
                      <span className="mut">{t('journal.vatHint')}</span>
                    </span>
                  </td>
                </tr>}
                {fx && <tr className="fx-row">
                  <td colSpan={5}>
                    <span className="fx-line small">
                      <span>{t('fx.lineIn', { currency: fx })}</span>
                      <label>{t('fx.rate', { currency: fx, base: books.company.currency })}
                        <input className="num ltr fx-rate" inputMode="decimal" value={l.rate} aria-invalid={l.rate !== '' && !rateOk(l.rate)} onChange={(e) => set(i, { rate: e.target.value, rateNote: t('fx.rateTyped') })} /></label>
                      <b className="ltr">= {books.company.currency} {base === null ? '—' : fmt(fromMinor(base))}</b>
                      {l.rateNote && <span className="mut">{l.rateNote}</span>}
                    </span>
                  </td>
                </tr>}
              </Fragment>);
            })}
            <tr className="total">
              <td><button className="b" onClick={() => setLines((ls) => [...ls, blank()])}>{t('journal.addLine')}</button></td>
              <td className="num">{t('total')}</td>
              <td className="num ltr">{fmt(fromMinor(check.dr))}</td>
              <td className="num ltr">{fmt(fromMinor(check.cr))}</td>
              <td />
            </tr>
          </tbody>
        </table>
      </div>
      {touched && check.problems.length > 0 && (
        <ul className="bad small" style={{ margin: '8px 0', paddingInlineStart: 18 }}>
          {check.problems.map((p) => <li key={p}>{p}</li>)}
        </ul>
      )}
      {serverError !== undefined && <div className="notice bad" role="alert">{errorText(t, has, serverError)}</div>}
      {done && <div className="notice actions"><span>{t('journal.posted')}</span><button className="link" onClick={onShowEntries}>{t('journal.showEntries')}</button></div>}
      <div className="actions" style={{ marginTop: 8 }}>
        <button className="b p" disabled={busy || check.problems.length > 0} onClick={() => void post()}>{t('journal.post')}</button>
        {check.problems.length === 0 && <span className="badge good">{t('journal.balanced')}</span>}
      </div>
    </div>
  );
}

function EntryCard({ entry, books, onReversed, onEdit }: { entry: Entry; books: CompanyBooks; onReversed: () => void; onEdit: () => void }) {
  const { t, has } = useI18n();
  const local = useLocalName();
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const todayLocked = isLocked(books, today());
  const reverse = async () => {
    setConfirming(false);
    setBusy(true); setError(undefined);
    try {
      await api(`/api/entries/${entry.id}/reverse`, { body: { date: today() } });
      onReversed();
    } catch (e) { setError(e); } finally { setBusy(false); }
  };
  // An entry an invoice, bill, payment or payroll run made belongs to that document: undo it from its own screen.
  const madeByDocument = !!entry.sourceType && entry.sourceType !== 'manual' && entry.sourceType !== 'vat_settlement';
  const editable = !entry.sourceType || entry.sourceType === 'manual';   // a VAT settlement is reversed and recorded again from the VAT return, not edited
  return (
    <div className="card" style={{ background: 'transparent' }}>
      <div className="entry-head">
        <b>{entry.memo || '—'}</b>
        <span className="mut small">{entry.date}{entry.createdBy ? ` · ${t('journal.by', { name: entry.createdBy })}` : ''}</span>
        {entry.reversedById && <span className="badge warn">{t('journal.reversed')}</span>}
        {entry.reversesEntryId && <span className="badge">{t('journal.reversalOf')}</span>}
        {entry.replacedById && <span className="badge warn">{t('journal.replaced')}</span>}
        {entry.replacesEntryId && <span className="badge">{t('journal.replaces')}</span>}
        <span className="spacer" />
        {madeByDocument && !entry.reversedById && !entry.reversesEntryId && <span className="mut small" title={t('journal.reverseSystemHint')}>{t('journal.reverseSystem')}</span>}
        {books.canPost && mayDo(books, 'journal.post') && mayDo(books, 'journal.reverse') && editable && !entry.reversedById && !entry.reversesEntryId && !confirming && import.meta.env.VITE_DEMO !== '1' && (
          <button className="b entry-edit" disabled={busy} onClick={onEdit}>{t('journal.editBtn')}</button>
        )}
        {books.canPost && mayDo(books, 'journal.reverse') && !madeByDocument && !entry.reversedById && !entry.reversesEntryId && !confirming && (
          <button className="b" disabled={busy || todayLocked} title={todayLocked ? t('journal.reverseLocked') : undefined} onClick={() => setConfirming(true)}>{t('journal.reverse')}</button>
        )}
      </div>
      {confirming && (
        <div className="notice warn actions" role="group">
          <span>{t('journal.reverseConfirm')}</span>
          <span className="spacer" />
          <button className="b p" disabled={busy} onClick={() => void reverse()}>{t('journal.reverseYes')}</button>
          <button className="b" onClick={() => setConfirming(false)}>{t('cancel')}</button>
        </div>
      )}
      <div className="wrap">
        <table>
          <tbody>
            {entry.lines.map((l) => (
              <tr key={l.id}>
                <td>{l.accountCode} {local(l.accountName, l.accountNameAr)}{l.contact && <b> · {local(l.contact, l.contactAr ?? null)}</b>}{l.costCentre && <span className="mut small"> · {local(l.costCentre, l.costCentreAr)}</span>}
                  {l.currency && l.fxAmount && toMinor(l.fxAmount) !== 0n && <div className="small mut ltr">{l.currency} {fmt(l.fxAmount)} @ {rateDisplay(l.fxRate)}</div>}</td>
                <td className="num ltr" style={{ width: '18%' }}>{toMinor(l.debit) ? fmt(l.debit) : ''}</td>
                <td className="num ltr" style={{ width: '18%' }}>{toMinor(l.credit) ? fmt(l.credit) : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {error !== undefined && <div className="notice bad" role="alert" style={{ marginTop: 8 }}>{errorText(t, has, error)}</div>}
    </div>
  );
}

function Periods({ books, onChanged }: { books: CompanyBooks; onChanged: () => void }) {
  const { t, lang, has } = useI18n();
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const toggle = async (start: string, locked: boolean) => {
    setBusy(true); setError(undefined);
    try {
      await api(`/api/companies/${books.company.id}/periods/${start}/lock`, { body: { locked } });
      onChanged();
    } catch (e) { setError(e); } finally { setBusy(false); }
  };
  const monthName = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString(lang === 'ar' ? 'ar-SA-u-ca-gregory-nu-latn' : 'en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  return (
    <div className="card">
      <h2>{t('journal.periods')}</h2>
      <div className="mut small" style={{ marginBottom: 8 }}>{t('journal.periodsHint')}</div>
      {error !== undefined && <div className="notice bad" role="alert">{errorText(t, has, error)}</div>}
      {books.periods.length === 0 ? <div className="mut">{t('journal.noPeriods')}</div> : (
        <div className="wrap">
          <table>
            <thead><tr><th>{t('journal.period')}</th><th>{t('journal.status')}</th><th /></tr></thead>
            <tbody>
              {books.periods.map((p) => (
                <tr key={p.startDate}>
                  <td>{monthName(p.startDate)} <span className="mut small ltr">({p.startDate} – {p.endDate})</span></td>
                  <td>{p.lockedAt ? <span className="badge warn">{t('journal.locked')}</span> : <span className="badge good">{t('journal.open')}</span>}
                    {p.lockedAt && p.signedOff && <div className="small mut">{t('journal.signedOffWhy', { name: p.signedOff.by, date: p.signedOff.at.slice(0, 10) })}</div>}</td>
                  <td className="num">
                    {books.canLock && (
                      <button className="b" disabled={busy || Boolean(p.lockedAt && p.signedOff)} title={p.lockedAt && p.signedOff ? t('journal.signedOffWhy', { name: p.signedOff.by, date: p.signedOff.at.slice(0, 10) }) : undefined}
                        onClick={() => void toggle(p.startDate, !p.lockedAt)}>
                        {p.lockedAt ? t('journal.unlock') : t('journal.lock')}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
