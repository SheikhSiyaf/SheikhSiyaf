// Quotations, invoices, credit notes, bills and supplier credits: list, editor (drafts) and view.
import { EInvoiceStatus } from './EInvoicing.tsx';
import { DocEmail } from './DocEmail.tsx';
import { OpeningToSales } from './OpeningToSales.tsx';
import { ApprovalPanel, useApprovalRoute, useApprovalRules, type ApprovalRequest } from '../approvals/Approvals.tsx';
import { useLayoutEffect, useMemo, useRef, useState, type TextareaHTMLAttributes } from 'react';
import { api, useApi, type CompanyBooks, type Me } from '../api.ts';
import { mayDo } from '../may.ts';
import { docRight } from '../../../src/books/rights.ts';
import { useI18n, useLocalName, type Key } from '../i18n.tsx';
import { fmt, fromMinor, isAmount, normalise, toMinor } from '../money.ts';
import { today, todayIn } from '../router.ts';
import { BannerAction, ConfirmBar, ErrorNote, Loading, errorText } from '../ui.tsx';
import { isLocked, lockedUpTo } from '../books/Workspace.tsx';
import { moduleForType, pageForType } from '../books/nav.ts';
import { applyDocumentDiscount, convertLine, documentTotals, priceLine, roundVatByCategory, rateToTidy, rateTidyText, rateToString, type VatCode } from '../../../src/books/documents.ts';
import { ArabicTextHint, followArabicText } from '../arabic.tsx';
import { CURRENCIES, rateDisplay } from '../../../src/books/fx.ts';
import { AttachmentsCard, PdfButton, printDocument } from '../print/Attachments.tsx';
import { docTitle } from '../print/Pdf.tsx';
import { DocFieldInputs, DocFieldsView, useDocFields } from './DocFields.tsx';
import { CommissionCard } from './Commission.tsx';
import { WriteOffCard } from './WriteOffs.tsx';
import { AdvanceCard } from './AdvanceCard.tsx';
import { StateBadge, bankAccounts, lineAccounts, sideOf, useGo, type Contact, type DocDetail, type DocRow, type DocType } from './common.tsx';

const FILTERS: Record<string, string[]> = {
  quotation: ['all', 'draft', 'sent', 'accepted', 'declined', 'invoiced'],
  invoice: ['all', 'draft', 'unpaid', 'overdue', 'paid'],
  bill: ['all', 'draft', 'unpaid', 'overdue', 'paid'],
  credit_note: ['all', 'draft', 'issued'],
  expense: ['all', 'draft', 'issued', 'voided'],
  claim: ['all', 'draft', 'submitted', 'approved', 'rejected', 'reimbursed'],
  supplier_credit: ['all', 'draft', 'issued'],
  debit_note: ['all', 'draft', 'unpaid', 'paid'],
  purchase_order: ['all', 'draft', 'sent', 'received', 'billed', 'cancelled'],
};

// ------------------------------------------------------------------ list
/** Days past the 15th day after the end of the supply month (0 when not late or no supply date). Mirrors src/books/dateRules.ts lateIssue. */
const lateDays = (supply: string, now: string): number => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(supply)) return 0;
  const end = new Date(Date.UTC(+supply.slice(0, 4), +supply.slice(5, 7), 0));
  const limit = new Date(end.getTime() + 15 * 86_400_000);
  const days = Math.floor((new Date(`${now}T00:00:00Z`).getTime() - limit.getTime()) / 86_400_000);
  return days > 0 ? days + 15 : 0;
};

export function DocList({ books, type, filter }: { books: CompanyBooks; type: DocType; filter?: string }) {
  const { t } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const [status, setStatus] = useState(filter ?? 'all');
  const [q, setQ] = useState('');
  const side = sideOf(type);
  const m = moduleForType(type);
  const page = pageForType(type);
  const list = useApi<DocRow[]>(`/api/companies/${books.company.id}/documents?type=${type}&status=${status}&q=${encodeURIComponent(q)}`);
  const canCreate = books.canPost && mayDo(books, docRight(type, 'make')) && (type === 'invoice' || type === 'quotation' || type === 'bill' || type === 'expense' || type === 'claim' || type === 'purchase_order');
  const hasDueCol = type === 'invoice' || type === 'bill' || type === 'debit_note';
  const hasAmountDue = hasDueCol || type === 'claim';
  // Bulk: issue many drafts at once (invoices, credit notes, bills), or email many issued sales documents.
  const [picked, setPicked] = useState<string[]>([]);
  const [bulkMsg, setBulkMsg] = useState<{ ok?: string; bad?: string }>({});
  const [bulkBusy, setBulkBusy] = useState(false);
  const canBulk = books.canPost && ['invoice', 'credit_note', 'debit_note', 'quotation', 'bill'].includes(type);
  const rows = list.data ?? [];
  const drafts = rows.filter((d) => picked.includes(d.id) && d.status === 'draft' && type !== 'quotation');
  const sendable = rows.filter((d) => picked.includes(d.id) && d.status !== 'draft' && side === 'sales');
  const bulk = async (what: 'issue' | 'email', ids: string[]) => {
    setBulkBusy(true); setBulkMsg({});
    try {
      const r = await api<{ results: { ok: boolean; error?: string }[] }>(`/api/companies/${books.company.id}/bulk/${what}`, { body: { ids } });
      const ok = r.results.filter((x) => x.ok).length, bad = r.results.filter((x) => !x.ok);
      setBulkMsg(bad.length ? { bad: t('bulk.partly', { ok, bad: bad.length, why: bad[0]!.error ?? '' }) } : { ok: t(what === 'issue' ? 'bulk.issued' : 'bulk.emailed', { n: ok }) });
      setPicked([]); list.reload();
    } catch (e) { setBulkMsg({ bad: String((e as Error).message) }); } finally { setBulkBusy(false); }
  };
  return (
    <>
      <div className="top" style={{ marginBottom: 10 }}>
        <input type="search" placeholder={t('doc.search')} value={q} onChange={(e) => setQ(e.target.value)} style={{ flex: '1 1 220px' }} aria-label={t('search')} />
        {canCreate && <BannerAction><button className="b p" onClick={() => go(m, page, 'new')}>{t(`doc.new.${type}` as Key)}</button></BannerAction>}
        {(type === 'invoice' || type === 'bill') && books.canPost && <button className="b" id="import-docs" onClick={() => go(m, page, 'import')}>{t('imp.fromExcel')}</button>}
        {type === 'invoice' && <button className="b" id="recurring-link" onClick={() => go('Sales', 'recurring-invoices')}>{t('sub.recurring-invoices')}</button>}
        {type === 'invoice' && <button className="b" id="commissions-link" onClick={() => go('Sales', 'commissions')}>{t('sub.commissions')}</button>}
        {type === 'invoice' && !import.meta.env.VITE_DEMO && <button className="b" id="write-offs-link" onClick={() => go('Sales', 'write-offs')}>{t('sub.write-offs')}</button>}
      </div>
      {(type === 'invoice' || type === 'bill') && <OpeningToSales books={books} side={type === 'invoice' ? 'sales' : 'purchases'} onDone={list.reload} />}
      {type === 'expense' && <p className="small mut" id="exp-bills-note">{t('exp.billsNote')} <button className="link" id="exp-bills-link" onClick={() => go('Purchases', 'bills')}>{t('exp.billsLink')}</button></p>}
      <div className="chips" role="tablist" style={{ marginBottom: 10 }}>
        {FILTERS[type]!.map((s) => (
          <button key={s} role="tab" aria-selected={s === status} className={`b small ${s === status ? 'p' : ''}`} onClick={() => setStatus(s)}>
            {t(`filter.${s}` as Key)}
          </button>
        ))}
      </div>
      {bulkMsg.ok && <div className="notice" role="status" id="bulk-msg">{bulkMsg.ok}</div>}
      {bulkMsg.bad && <div className="notice warn" role="alert" id="bulk-msg">{bulkMsg.bad}</div>}
      {canBulk && picked.length > 0 && <div className="actions bulk-bar" id="bulk-bar">
        <b>{t('bulk.selected', { n: picked.length })}</b>
        {drafts.length > 0 && mayDo(books, docRight(type, 'issue')) && <button className="b p" id="bulk-issue" disabled={bulkBusy} onClick={() => void bulk('issue', drafts.map((d) => d.id))}>{t('bulk.issue', { n: drafts.length })}</button>}
        {sendable.length > 0 && <button className="b" id="bulk-email" disabled={bulkBusy} onClick={() => void bulk('email', sendable.map((d) => d.id))}>{t('bulk.email', { n: sendable.length })}</button>}
        <button className="link small" onClick={() => setPicked([])}>{t('bulk.clear')}</button>
      </div>}
      {type === 'debit_note' && <p className="mut small">{t('doc.debitHowTo')}</p>}
      {type === 'purchase_order' && <p className="mut small">{t('doc.poHowTo')}</p>}
      {(type === 'credit_note' || type === 'supplier_credit') && <p className="mut small">{t(type === 'credit_note' ? 'doc.creditHowTo' : 'doc.supplierCreditHowTo')}</p>}
      {list.data && list.data.length > 0 && (() => {
        const live = list.data.filter((d) => d.state !== 'voided' && d.status !== 'draft');
        const total = live.reduce((s, d) => s + toMinor(normalise(d.grossTotal || '0')), 0n);
        const due = hasAmountDue ? live.filter((d) => d.status === 'issued').reduce((s, d) => s + toMinor(normalise(d.amountDue || '0')), 0n) : null;
        const cur = books.company.currency ?? 'SAR';
        return (
          <p className="small mut list-summary" id="doc-summary">
            {t('doc.summary', { n: list.data.length, total: fmt(fromMinor(total)), cur })}
            {due !== null && <> · {t('doc.summaryDue', { due: fmt(fromMinor(due)), cur })}</>}
            {live.length < list.data.length && <> · {t('doc.summaryVoided')}</>}
          </p>
        );
      })()}
      <div className="card">
        {list.error && <ErrorNote error={list.error} onRetry={list.reload} />}
        {!list.data ? <Loading /> : list.data.length === 0 ? (
          <div className="empty" id="doc-empty">
            <p className="mut">{t('doc.noneYet')}</p>
            {canCreate && <button className="b p" id="doc-empty-new" onClick={() => go(m, page, 'new')}>{t(`doc.new.${type}` as Key)}</button>}
          </div>
        ) : (
          <div className="wrap">
            <table className="stack">
              <thead><tr>{canBulk && <th className="pick"><input type="checkbox" aria-label={t('bulk.all')} checked={rows.length > 0 && picked.length === rows.length}
                onChange={(e) => setPicked(e.target.checked ? rows.map((d) => d.id) : [])} /></th>}<th>{t('doc.number')}</th><th>{t(side === 'sales' ? 'contact.customer' : type === 'expense' ? 'exp.paidTo' : type === 'claim' ? 'claim.employee' : 'contact.supplier')}</th><th>{t('doc.date')}</th>
                {hasDueCol && <th>{t('doc.dueDate')}</th>}<th className="num">{t('doc.total')}</th>
                {hasAmountDue && <th className="num">{t(type === 'claim' ? 'claim.toReimburse' : 'doc.amountDue')}</th>}<th>{t('journal.status')}</th></tr></thead>
              <tbody>
                {list.data.map((d) => (
                  <tr key={d.id}>
                    {canBulk && <td className="pick"><input type="checkbox" aria-label={`${t('bulk.pick')} ${d.number ?? ''}`} checked={picked.includes(d.id)}
                      onChange={(e) => setPicked(e.target.checked ? [...picked, d.id] : picked.filter((x) => x !== d.id))} /></td>}
                    <td><button className="link" onClick={() => go(m, page, d.id)}>{d.number ?? t('doc.draftNo')}</button>
                      {d.einvoiceFlag && <> <span className={`badge ${d.einvoiceFlag === 'rejected' ? 'bad' : 'warn'}`}>{t(d.einvoiceFlag === 'rejected' ? 'einv.s.rejected' : 'einv.notClearedYet')}</span></>}
                      {d.reference && <div className="mut small ltr">{d.reference}</div>}</td>
                    <td>{local(d.contactName, d.contactNameAr)}{d.salesmanName && <div className="mut small" data-label={t('salesman.title')}>{d.salesmanName}</div>}</td>
                    <td data-label={t('doc.date')}>{d.issueDate}</td>
                    {hasDueCol && <td data-label={t('doc.dueDate')}>{d.dueDate ?? '—'}</td>}
                    <td className="num ltr" data-label={t('doc.total')}>{fmt(d.grossTotal)}</td>
                    {hasAmountDue && <td className="num ltr" data-label={t(type === 'claim' ? 'claim.toReimburse' : 'doc.amountDue')}>{d.status === 'issued' ? fmt(d.amountDue) : ''}</td>}
                    <td><StateBadge state={type === 'expense' && d.state === 'issued' ? 'recorded' : d.state} /></td>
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

// ------------------------------------------------------------------ editor
/** The printed-document setting that holds a document type's starting values (db/migrations/0114). */
const PRINT_TYPE: Partial<Record<DocType, string>> = { invoice: 'tax_invoice', quotation: 'quotation', credit_note: 'credit_note', debit_note: 'debit_note', purchase_order: 'purchase_order' };
/** A text box that grows with what is typed (at least two lines), so a long description is read in full and never scrolls inside a one-line box. */
function GrowArea(props: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => { const el = ref.current; if (el) { el.style.height = 'auto'; el.style.height = `${el.scrollHeight + 2}px`; } }, [props.value]);
  return <textarea ref={ref} rows={2} {...props} />;
}
const oneLine = (v: string) => v.replace(/\s*\n\s*/g, ' ');   // the description is one paragraph: Enter does not start a new line

interface EditLine { description: string; descriptionAr: string; unit: string; quantity: string; unitPrice: string; accountId: string; costCentreId: string; vatCode: VatCode; discount: string; spreadMonths: string; spreadFrom: string }
/** What a person types in a discount box: "10%" is a percentage, "25" or "25.00" an amount, empty none (0125). */
const parseDiscount = (s: string): { pct?: string; amount?: string } => { const v = s.trim().replace(/\s+/g, ''); if (!v) return {}; return v.endsWith('%') ? { pct: v.slice(0, -1) } : { amount: v }; };
/** The stored discount as it is typed: the percentage when one was entered, otherwise the amount, otherwise nothing. */
const showDiscount = (pct: string | null | undefined, amount: string | null | undefined) => (pct && Number(pct) > 0 ? `${Number(pct)}%` : amount && Number(amount) > 0 ? amount : '');

/** Documents that post to the books when recorded (an edit reverses and re-posts) as against a quotation or purchase order, which post nothing. */
const isPostedKind = (type: DocType): boolean => type === 'expense' || type === 'bill' || type === 'supplier_credit';
/** `correctOf`: the id of an issued expense, bill or supplier credit, or a sent quotation or purchase order, to edit. The form opens with its values; saving posts the corrected record in its place (db/migrations/0184). */
export function DocEditor({ books, type, id, presetContactId, presetPaidFromId, onChanged, correctOf, onCancel, onCorrected }: { books: CompanyBooks; type: DocType; id?: string; presetContactId?: string; presetPaidFromId?: string; onChanged?: () => void; correctOf?: string; onCancel?: () => void; onCorrected?: () => void }) {
  const { t, has } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const side = sideOf(type);
  const m = moduleForType(type);
  const page = pageForType(type);
  const isExpense = type === 'expense';
  const canSpread = type === 'bill' || type === 'expense' || type === 'supplier_credit';   // a cost can be spread over months (0177)
  const isClaim = type === 'claim';
  const banks = bankAccounts(books);
  const loadId = id ?? correctOf;
  const existing = useApi<DocDetail>(loadId ? `/api/documents/${loadId}` : null);
  const cfg = useApi<{ systemIssueDate?: boolean }>('/api/config');
  const taxDoc = type === 'invoice' || type === 'credit_note' || type === 'debit_note';
  const arabicNeeded = taxDoc && books.company.country === 'SA';           // ZATCA: the visible text of a Saudi tax document must be in Arabic
  const companyDay = todayIn(books.company.timezone);                       // today on the company's own clock: what the system will stamp
  const systemDate = taxDoc && cfg.data?.systemIssueDate === true;      // the issue date of a tax document is set by the system when it is issued (src/books/dateRules.ts)
  const contacts = useApi<(Contact & { defaultCostCentreId?: string | null })[]>(`/api/companies/${books.company.id}/contacts?role=${side === 'sales' ? 'customer' : isClaim ? 'employee' : 'supplier'}`);
  // Approvals (bills and credit notes): the rules, and this draft's request if it was sent.
  const approvable = type === 'bill' || type === 'credit_note';
  const approvalRules = useApprovalRules(books);
  const route = useApprovalRoute(books);
  const request = useApi<ApprovalRequest | null>(id && approvable ? `/api/documents/${id}/approval` : null);
  const accounts = lineAccounts(books, side);
  const defaultAccount = accounts.find((a) => a.code === (side === 'sales' ? '4000' : '5400'))?.id ?? accounts[0]?.id ?? '';
  const registered = books.company.vatStatus !== 'unregistered';
  // The company's own starting values for a new line (Settings > Company), used only when they still fit this document: an account of the right kind, a VAT treatment that fits the registration.
  const mine = books.docDefaults?.find((x) => x.docType === PRINT_TYPE[type]);
  const startAccount = mine?.accountId && accounts.some((a) => a.id === mine.accountId) ? mine.accountId : defaultAccount;
  const startCc = mine?.costCentreId && books.costCentres.some((c) => c.id === mine.costCentreId) ? mine.costCentreId : '';
  const startVat = (mine?.vatCode as VatCode | null | undefined) && (registered || mine!.vatCode === 'out_of_scope') ? (mine!.vatCode as VatCode) : registered ? 'standard' : 'out_of_scope';
  const blankLine = (): EditLine => ({ description: '', descriptionAr: '', unit: '', quantity: '1', unitPrice: '', accountId: startAccount, costCentreId: startCc, vatCode: startVat, discount: '', spreadMonths: '', spreadFrom: '' });

  const extra = useDocFields(books.company.id, type, id);
  const [form, setForm] = useState<{ contactId: string; issueDate: string; supplyDate: string; supplyFrom: string; supplyTo: string; dueDate: string; dueTouched: boolean; termsPick: string; termsDays: string; reference: string; notes: string; docDiscount: string; lines: EditLine[]; payee: string; paidFrom: string; currency: string; fxRate: string; rateTouched: boolean }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmIssue, setConfirmIssue] = useState(false);
  // Issuing a sales invoice or note reports it to ZATCA when the company's device is on Production: say so, and ask once before doing it.
  const zatcaDoc = type === 'invoice' || type === 'credit_note' || type === 'debit_note';
  const zatca = useApi<{ mode: 'off' | 'test' | 'live'; environment: string | null }>(zatcaDoc ? `/api/companies/${books.company.id}/einvoicing/mode` : null);
  const zatcaMode = zatca.data?.mode ?? 'off';
  const [tried, setTried] = useState(false);

  const termsFor = (contactId: string) => contacts.data?.find((c) => c.id === contactId)?.paymentTermsDays ?? books.company.paymentTermsDays ?? 30;
  const addDays = (d: string, n: number) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  // Payment terms: pick a number of days and the due date works itself out from the document date.
  const TERMS_PRESETS = ['0', '7', '14', '15', '30', '45', '60', '90'];
  const termsFromDays = (n: number) => ({ termsPick: TERMS_PRESETS.includes(String(n)) ? String(n) : 'other', termsDays: String(n) });
  const termsFromDates = (issue: string, due: string | null | undefined) => {
    if (!due) return { termsPick: 'date', termsDays: '' };
    const n = Math.round((Date.parse(`${due}T00:00:00Z`) - Date.parse(`${issue}T00:00:00Z`)) / 86_400_000);
    return Number.isInteger(n) && n >= 0 && n <= 365 ? termsFromDays(n) : { termsPick: 'date', termsDays: '' };
  };
  const hasDue = type === 'invoice' || type === 'bill' || type === 'quotation' || type === 'debit_note' || type === 'purchase_order';

  // Fill the form once the draft (or contacts, for a new document) are loaded.
  if (!form && (loadId ? existing.data : contacts.data)) {
    const d = existing.data;
    const contactId = d?.contactId ?? presetContactId ?? '';
    setForm(d ? {
      contactId, issueDate: d.issueDate, supplyDate: d.supplyDate ?? '', supplyFrom: d.supplyFrom ?? '', supplyTo: d.supplyTo ?? '', dueDate: d.dueDate ?? '', dueTouched: true, ...termsFromDates(d.issueDate, d.dueDate), reference: d.reference ?? '', notes: d.notes ?? '', docDiscount: showDiscount(d.discountPct, d.discountAmount),
      payee: d.payee ?? '', paidFrom: d.paidFromAccountId ?? banks[0]?.id ?? '',
      currency: d.currency ?? '', fxRate: d.fxRate ?? '', rateTouched: Boolean(d.fxRate),
      // A draft in another currency shows the prices as they were typed, in that currency (0058).
      lines: d.lines.map((l) => ({ description: l.description, descriptionAr: l.descriptionAr ?? '', unit: l.unit ?? '', quantity: l.quantity.replace(/\.?0+$/, ''), unitPrice: d.currency ? l.fxUnitPrice ?? l.unitPrice : l.unitPrice, accountId: l.accountId, costCentreId: l.costCentreId ?? '', vatCode: l.vatCode as VatCode, discount: showDiscount(l.discountPct, l.discountAmount), spreadMonths: l.spreadMonths ?? '', spreadFrom: (l.spreadFrom ?? '').slice(0, 7) })),
    } : {
      contactId, issueDate: todayIn(books.company.timezone), supplyDate: todayIn(books.company.timezone), supplyFrom: '', supplyTo: '', dueDate: hasDue ? addDays(todayIn(books.company.timezone), contactId ? termsFor(contactId) : books.company.paymentTermsDays ?? 30) : '',
      dueTouched: false, ...termsFromDays(contactId ? termsFor(contactId) : books.company.paymentTermsDays ?? 30), reference: '', notes: '', docDiscount: '', lines: [blankLine()], payee: '', paidFrom: (presetPaidFromId && banks.some((b) => b.id === presetPaidFromId) ? presetPaidFromId : banks[0]?.id) ?? '',
      currency: '', fxRate: '', rateTouched: false,
    });
  }

  const priced = useMemo(() => (form?.lines ?? []).map((l) => {
    try {
      return isAmount(l.unitPrice || '0') && /^\d+(\.\d{1,3})?$/.test(l.quantity) && Number(l.quantity) > 0
        ? priceLine({ description: l.description, quantity: l.quantity, accountId: l.accountId, vatCode: l.vatCode, unitPrice: normalise(l.unitPrice || '0'),
            discountPct: parseDiscount(l.discount).pct ?? null, discountAmount: parseDiscount(l.discount).amount ?? null }, books.company.vatRate) : null;
    } catch { return null; }
  }), [form, books.company.vatRate]);
  // The document discount is shared over the lines and VAT is rounded once per category: the same steps the server takes.
  const final = useMemo(() => {
    const ok = priced.filter((x) => x !== null);
    try { const dd = parseDiscount(form?.docDiscount ?? ''); return roundVatByCategory(applyDocumentDiscount(ok, dd, books.company.vatRate)); } catch { return null; }
  }, [priced, form?.docDiscount, books.company.vatRate]);
  const totals = documentTotals(final ?? priced.filter((x) => x !== null));
  const discountTotal = (final ?? []).reduce((a, l) => a + l.lineDiscount + l.docDiscount, 0n);

  // Another currency (0058). The prices above are read in the chosen currency, so the company-currency totals that
  // will post to the ledger are worked out the same way the server does it: the rate on each unit price, then the
  // ordinary line arithmetic. Showing both means nobody issues an invoice without seeing what it books.
  const canFx = !isClaim;   // an expense can be in another currency (0093); an employee claim stays in the company's
  const docCur = canFx ? form?.currency ?? '' : '';
  const mayDiscount = mayDo(books, 'discount.give');   // the boxes stay visible (a draft may already carry a discount) but cannot be typed in without the right
  const discountOk = !isExpense && !isClaim && !docCur;   // an expense is what was paid; another currency has no discounts yet (0125)
  const rateOk = (() => { try { return docCur ? rateToTidy(form!.fxRate) : null; } catch { return null; } })();
  const suggested = useApi<{ rate: { rate: string; rateDate: string; source: string } | null }>(
    docCur ? `/api/companies/${books.company.id}/fx/rate?currency=${docCur}&date=${form?.issueDate ?? todayIn(books.company.timezone)}` : null);
  const converted = useMemo(() => (rateOk
    ? documentTotals(priced.filter((x) => x !== null).map((l) => convertLine(l, rateOk, books.company.vatRate)))
    : null), [priced, rateOk, books.company.vatRate]);

  if (loadId && existing.error) return <ErrorNote error={existing.error} onRetry={existing.reload} />;
  if (!form) return <Loading />;
  if (existing.data && existing.data.status !== 'draft' && !correctOf) return <DocView books={books} id={id!} />;

  const set = (patch: Partial<typeof form>) => setForm({ ...form, ...patch });
  // Offer the rate the daily feed has, so the usual case needs no typing. Only until the person touches the field:
  // once they have, it is theirs, and clearing it to retype must not be undone under their hands.
  if (docCur && !form.rateTouched && !form.fxRate && suggested.data?.rate) setForm({ ...form, fxRate: rateTidyText(suggested.data.rate.rate) });
  const setLine = (i: number, patch: Partial<EditLine>) => set({ lines: form.lines.map((l, j) => (j === i ? { ...l, ...patch } : l)) });
  const setContact = (contactId: string) => {
    // A claim takes the employee's usual cost centre on lines that have none yet.
    const cc = isClaim ? contacts.data?.find((c) => c.id === contactId)?.defaultCostCentreId ?? '' : '';
    // A customer or supplier with a default currency starts the document in it. It never changes the currency of a document that already has prices typed (they would be read in the new currency).
    const dc = canFx && !isCreditDoc && !form.currency && form.lines.every((l) => !l.unitPrice.trim()) ? contacts.data?.find((c) => c.id === contactId)?.currency ?? '' : '';
    set({ contactId, ...(form.dueTouched || !hasDue ? {} : { dueDate: addDays(form.issueDate, termsFor(contactId)), ...termsFromDays(termsFor(contactId)) }),
      ...(dc ? { currency: dc, fxRate: '', rateTouched: false } : {}),
      ...(cc ? { lines: form.lines.map((l) => (l.costCentreId ? l : { ...l, costCentreId: cc })) } : {}) });
  };
  const setIssueDate = (issueDate: string) => set({ issueDate, ...(!hasDue ? {} : form.termsPick === 'date' || form.termsDays === '' ? {} : { dueDate: addDays(issueDate, Number(form.termsDays)) }) });
  const setTermsPick = (pick: string) => {
    if (pick === 'date') { set({ termsPick: 'date', termsDays: '', dueTouched: true }); return; }
    if (pick === 'other') { set({ termsPick: 'other', dueTouched: true }); return; }
    set({ termsPick: pick, termsDays: pick, dueDate: addDays(form.issueDate, Number(pick)), dueTouched: true });
  };
  const setTermsDays = (raw: string) => {
    const digits = raw.replace(/\D/g, '').slice(0, 3);
    const n = digits === '' ? null : Math.min(365, Number(digits));
    set({ termsDays: n === null ? '' : String(n), dueTouched: true, ...(n === null ? {} : { dueDate: addDays(form.issueDate, n) }) });
  };

  // Everything the database would refuse, said first in plain words.
  const problems: string[] = [];
  if (isExpense) {
    if (!form.contactId && !form.payee.trim()) problems.push(t('exp.needPayee'));
    if (!form.paidFrom) problems.push(t('err.bankAccount'));
  } else if (!form.contactId) problems.push(t(side === 'sales' ? 'doc.pickCustomer' : isClaim ? 'claim.pickEmployee' : 'doc.pickSupplier'));
  if (!form.issueDate) problems.push(t('err.date'));
  if (systemDate && form.supplyFrom && form.supplyTo && form.supplyFrom > form.supplyTo) problems.push(t('err.supplyPeriod'));
  const lateSupply = systemDate ? lateDays(form.supplyTo || form.supplyFrom || form.supplyDate, companyDay) : 0;
  if (form.dueDate && form.issueDate && form.dueDate < form.issueDate) problems.push(t('err.dueDate'));
  if (docCur && !rateOk) problems.push(t('err.fxRate'));
  if (form.lines.length === 0) problems.push(t('err.noLines'));
  form.lines.forEach((l, i) => {
    const n = i + 1;
    if (!l.description.trim()) problems.push(t('doc.lineNeedsDescription', { n }));
    if (!priced[i]) problems.push(t('doc.lineNeedsNumbers', { n }));
    if (!l.accountId) problems.push(t('doc.lineNeedsAccount', { n }));
    const acct = books.accounts.find((a) => a.id === l.accountId);
    if (acct?.costCentreRequired && !l.costCentreId) problems.push(t('journal.needCostCentre', { account: `${acct.code} ${local(acct.name, acct.nameAr)}` }));
  });
  const willPost = type !== 'quotation' && type !== 'purchase_order';
  if (willPost && form.issueDate && isLocked(books, form.issueDate)) problems.push(t('journal.dateLocked', { date: lockedUpTo(books) ?? '' }));

  const body = () => ({
    type, contactId: form.contactId || null, issueDate: systemDate ? companyDay : form.issueDate,
    ...(systemDate ? { supplyDate: form.supplyDate || null, supplyFrom: form.supplyFrom || null, supplyTo: form.supplyTo || null } : {}), dueDate: form.dueDate || null, reference: form.reference, notes: form.notes,
    discountPct: parseDiscount(form.docDiscount).pct ?? null, discountAmount: parseDiscount(form.docDiscount).amount ?? null,
    ...(isExpense ? { payee: form.contactId ? null : form.payee, paidFromAccountId: form.paidFrom } : {}),
    ...(canFx ? { currency: form.currency || null, fxRate: rateOk ? rateToString(rateOk) : null } : {}),
    lines: form.lines.map(({ discount, ...l }) => ({ ...l, unitPrice: normalise(l.unitPrice || '0'), costCentreId: l.costCentreId || null,
      discountPct: parseDiscount(discount).pct ?? null, discountAmount: parseDiscount(discount).amount ?? null })),
  });
  const openRequest = request.data && ['pending', 'approved'].includes(request.data.status);
  const needsApproval = approvable && approvalRules.needs(type as 'bill' | 'credit_note', totals.gross);
  const sendForApproval = async () => {
    setTried(true);
    if (problems.length) return;
    setBusy(true); setError(undefined);
    try {
      const saved = id ? await api<{ id: string }>(`/api/documents/${id}`, { body: body() })
        : await api<{ id: string }>(`/api/companies/${books.company.id}/documents`, { body: body() });
      await extra.save(saved.id);
      await api(`/api/documents/${saved.id}/approval`, { body: {} });
      go(m, page, saved.id);
      if (id === saved.id) { request.reload(); existing.reload(); }
    } catch (e) { setError(errorText(t, has, e)); window.scrollTo(0, 0); } finally { setBusy(false); }
  };
  const save = async (andIssue: boolean) => {
    setTried(true);
    if (andIssue && problems.length) return;
    if (!andIssue && ((!form.contactId && !isExpense) || !form.issueDate)) return;
    setBusy(true); setError(undefined);
    try {
      const saved = id ? await api<{ id: string }>(`/api/documents/${id}`, { body: body() })
        : await api<{ id: string }>(`/api/companies/${books.company.id}/documents`, { body: body() });
      await extra.save(saved.id);
      if (andIssue) {
        if (type === 'quotation' || type === 'purchase_order') await api(`/api/documents/${saved.id}/quotation-status`, { body: { status: 'sent' } });
        else if (isClaim) await api(`/api/documents/${saved.id}/submit`, { body: {} });
        else await api(`/api/documents/${saved.id}/issue`, { body: {} });
      }
      go(m, page, saved.id);
      if (id === saved.id) existing.reload();
    } catch (e) { setError(errorText(t, has, e)); window.scrollTo(0, 0); } finally { setBusy(false); }
  };
  const saveCorrection = async () => {
    setTried(true);
    if (problems.length) return;
    setBusy(true); setError(undefined);
    try {
      const r = await api<{ id: string }>(`/api/documents/${correctOf}/correct`, { body: body() });
      if (onCorrected) onCorrected(); else go(m, page, r.id);   // the same record: it keeps its number
    } catch (e) { setError(errorText(t, has, e)); window.scrollTo(0, 0); } finally { setBusy(false); }
  };
  const remove = async () => {
    setBusy(true);
    try { await api(`/api/documents/${id}/delete`, { body: {} }); go(m, page); } catch (e) { setError(errorText(t, has, e)); } finally { setBusy(false); }
  };

  const cur = books.company.currency;
  const isCreditDoc = type === 'credit_note' || type === 'supplier_credit';
  return (
    <>
      <div className="actions" style={{ marginBottom: 10 }}>
        <button className="b" onClick={() => go(m, page)}>{t(`doc.back.${type}` as Key)}</button>
        <h2 style={{ margin: 0, flex: '1 1 auto' }}>{correctOf ? (isPostedKind(type) ? t('doc.correct.title') : t(`doc.editSent.${type}` as Key)) : id ? t(`doc.edit.${type}` as Key) : t(`doc.new.${type}` as Key).replace(/^\+\s*/, '')}</h2>
        {correctOf ? null : <StateBadge state="draft" />}
      </div>
      {error && <div className="notice bad" role="alert">{error}</div>}
      {isCreditDoc && <div className="notice">{t('doc.creditEditHint', { ref: form.reference })}</div>}
      {type === 'debit_note' && <div className="notice">{t('doc.debitEditHint', { ref: form.reference })}</div>}

      <div className="card">
        <div className="row">
          <label className="f" style={{ flex: '2 1 240px' }}>{t(side === 'sales' ? 'contact.customer' : isExpense ? 'exp.supplierOptional' : isClaim ? 'claim.employee' : 'contact.supplier')}
            <select id="doc-contact" value={form.contactId} onChange={(e) => setContact(e.target.value)} disabled={isCreditDoc || type === 'debit_note'}
              style={tried && !form.contactId && !isExpense ? { borderColor: 'var(--bad)' } : undefined}>
              <option value="">{isExpense ? t('exp.noSupplier') : t(side === 'sales' ? 'doc.pickCustomer' : isClaim ? 'claim.pickEmployee' : 'doc.pickSupplier')}</option>
              {(contacts.data ?? []).filter((c) => c.status === 'active' || c.id === form.contactId).map((c) => <option key={c.id} value={c.id}>{local(c.name, c.nameAr)}</option>)}
            </select>
          </label>
          {isExpense && !form.contactId && (
            <label className="f" style={{ flex: '2 1 200px' }}>{t('exp.payee')}
              <input id="doc-payee" value={form.payee} onChange={(e) => set({ payee: e.target.value })} placeholder={t('exp.payeeHint')}
                style={tried && !form.payee.trim() ? { borderColor: 'var(--bad)' } : undefined} />
            </label>
          )}
          {systemDate ? (
            <>
              <label className="f">{t('doc.date')}<input id="doc-date" type="text" readOnly value={companyDay} dir="ltr" /></label>
              <label className="f">{t('dr.supplyDate')}<input id="doc-supply-date" type="date" max={companyDay} value={form.supplyDate} onChange={(e) => set({ supplyDate: e.target.value, ...(e.target.value ? { supplyFrom: '', supplyTo: '' } : {}) })} /></label>
              <label className="f">{t('dr.supplyFrom')}<input id="doc-supply-from" type="date" value={form.supplyFrom} onChange={(e) => set({ supplyFrom: e.target.value, supplyDate: '' })} /></label>
              <label className="f">{t('dr.supplyTo')}<input id="doc-supply-to" type="date" min={form.supplyFrom || undefined} value={form.supplyTo} onChange={(e) => set({ supplyTo: e.target.value, supplyDate: '' })} /></label>
              {lateSupply > 0 && <div className="notice warn" id="doc-late-note" style={{ gridColumn: '1 / -1' }}>{t('dr.late', { days: lateSupply })}</div>}
            </>
          ) : <label className="f">{t('doc.date')}<input id="doc-date" type="date" value={form.issueDate} onChange={(e) => setIssueDate(e.target.value)} /></label>}
          {isExpense && (
            <label className="f">{t('exp.paidFrom')}
              <select id="doc-paid-from" value={form.paidFrom} onChange={(e) => set({ paidFrom: e.target.value })}>
                {banks.map((a) => <option key={a.id} value={a.id}>{a.code} {local(a.name, a.nameAr)}</option>)}
              </select>
            </label>
          )}
          {hasDue && (
            <>
              <label className="f">{t(type === 'quotation' ? 'doc.validFor' : 'doc.terms')}
                <select id="doc-terms" value={form.termsPick} onChange={(e) => setTermsPick(e.target.value)}>
                  {TERMS_PRESETS.map((n) => <option key={n} value={n}>{n === '0' ? t(type === 'quotation' ? 'doc.termsSameDay' : 'doc.termsOnReceipt') : t('doc.termsDays', { n })}</option>)}
                  <option value="other">{t('doc.termsOther')}</option>
                  <option value="date">{t('doc.termsPickDate')}</option>
                </select>
              </label>
              {form.termsPick === 'other' && (
                <label className="f">{t('doc.termsDaysInput')}
                  <input id="doc-terms-days" inputMode="numeric" value={form.termsDays} onChange={(e) => setTermsDays(e.target.value)} dir="ltr" />
                </label>
              )}
              {form.termsPick === 'date' ? (
                <label className="f">{t(type === 'quotation' ? 'doc.validUntil' : 'doc.dueDate')}
                  <input id="doc-due" type="date" value={form.dueDate} onChange={(e) => set({ dueDate: e.target.value, dueTouched: true })} />
                </label>
              ) : (
                <div className="f static"><span>{t(type === 'quotation' ? 'doc.validUntil' : 'doc.dueDate')}</span>
                  <b id="doc-due-shown" className="ltr">{form.dueDate || '—'}</b>
                </div>
              )}
            </>
          )}
          <DocFieldInputs x={extra} />
          <label className="f">{t(side === 'sales' ? 'doc.referenceSales' : isExpense ? 'exp.receiptNo' : isClaim ? 'claim.receipts' : 'doc.referencePurchases')}
            <input id="doc-ref" value={form.reference} onChange={(e) => set({ reference: e.target.value })} dir="ltr" disabled={isCreditDoc} />
          </label>
          {canFx && (
            <label className="f">{t('doc.currency')}
              <select id="doc-currency" value={form.currency} onChange={(e) => set({ currency: e.target.value, fxRate: '', rateTouched: false })} disabled={isCreditDoc}>
                <option value="">{books.company.currency}{(() => { const c = CURRENCIES.find((x) => x.code === books.company.currency); return c ? ` · ${local(c.en, c.ar)}` : ''; })()}</option>
                {CURRENCIES.filter((c) => c.code !== books.company.currency).map((c) => (
                  <option key={c.code} value={c.code}>{c.code} · {local(c.en, c.ar)}</option>))}
              </select>
            </label>
          )}
          {canFx && docCur && (
            <label className="f">{t('doc.fxRate', { cur: docCur, base: books.company.currency })}
              <input id="doc-fx-rate" inputMode="decimal" className="num ltr" value={form.fxRate} disabled={isCreditDoc}
                onChange={(e) => set({ fxRate: e.target.value, rateTouched: true })} placeholder="0.00" />
              {suggested.data?.rate && (
                <span className="mut small">{t('doc.fxRateFeed', { rate: rateTidyText(suggested.data.rate.rate), date: suggested.data.rate.rateDate })}</span>
              )}
            </label>
          )}
        </div>
        {!isCreditDoc && books.canPost && (
          <button type="button" className="link small" onClick={() => (isClaim ? go('HRM', 'employees', 'new') : go(m, side === 'sales' ? 'customers' : 'suppliers', 'new'))}>
            {t(side === 'sales' ? 'doc.addCustomer' : isClaim ? 'claim.addEmployee' : 'doc.addSupplier')}
          </button>
        )}
        {!isCreditDoc && side === 'sales' && !isClaim && (
          <>
            <button type="button" id="doc-walk-in" className="link small" disabled={busy} onClick={async () => {
              setError(undefined);
              try {
                const r = await api<{ id: string }>(`/api/companies/${books.company.id}/contacts/walk-in`, { body: {} });
                contacts.reload();
                setContact(r.id);
              } catch (e) { setError(errorText(t, has, e)); }
            }}>{t('doc.walkIn')}</button>
            <span className="mut small">{t('doc.walkInHint')}</span>
          </>
        )}
      </div>

      <div className="card">
        <div className="wrap">
          <table className={`doclines${canSpread ? ' spreadable' : ''}`}>
            <thead><tr><th>{t('doc.description')}</th><th className="num">{t('doc.qty')}</th><th className="num">{t('doc.price')}</th>{discountOk && <th className="num">{t('doc.discount')}</th>}<th>{t('doc.vat')}</th><th>{t('journal.account')}</th><th>{t('journal.costCentre')}</th>{canSpread && <th>{t('spread.label')}</th>}<th className="num">{t('doc.amount')}</th><th /></tr></thead>
            <tbody>
              {form.lines.map((l, i) => {
                const acct = books.accounts.find((a) => a.id === l.accountId);
                return (
                  <tr key={i}>
                    <td className="dl-desc"><div className="dl-desc-pair"><GrowArea className="dl-text" value={l.description} onChange={(e) => setLine(i, { description: oneLine(e.target.value), descriptionAr: followArabicText(l.description, oneLine(e.target.value), l.descriptionAr) })} placeholder={t('doc.description')} aria-label={t('doc.description')} />
                      <GrowArea dir="rtl" className="dl-ar" value={l.descriptionAr} maxLength={500} onChange={(e) => setLine(i, { descriptionAr: oneLine(e.target.value) })} placeholder={t(arabicNeeded ? 'doc.descriptionArRequired' : 'doc.descriptionAr')} aria-label={t(arabicNeeded ? 'doc.descriptionArRequired' : 'doc.descriptionAr')} /></div>
                      <ArabicTextHint english={l.description} arabic={l.descriptionAr} /></td>
                    <td className="dl-qty"><input inputMode="decimal" className="num ltr" value={l.quantity} onChange={(e) => setLine(i, { quantity: e.target.value })} aria-label={t('doc.qty')} placeholder={t('doc.qty')} />
                      <input className="dl-unit" value={l.unit} maxLength={20} onChange={(e) => setLine(i, { unit: e.target.value })} placeholder={t('doc.unit')} aria-label={t('doc.unit')} /></td>
                    <td className="dl-price"><input inputMode="decimal" className="num ltr" value={l.unitPrice} onChange={(e) => setLine(i, { unitPrice: e.target.value })} aria-label={t('doc.price')} placeholder={t('doc.price')} /></td>
                    {discountOk && <td className="dl-disc" data-label={t('doc.discount')}><input inputMode="decimal" className="num ltr" disabled={!mayDiscount} value={l.discount} onChange={(e) => setLine(i, { discount: e.target.value })} aria-label={t('doc.discount')} placeholder={t('doc.discountHint')} /></td>}
                    <td className="dl-vat">
                      <select value={l.vatCode} onChange={(e) => setLine(i, { vatCode: e.target.value as VatCode })} aria-label={t('doc.vat')}>
                        {(['standard', 'zero', 'exempt', 'out_of_scope'] as const).map((c) => (
                          <option key={c} value={c}>{c === 'standard' ? t('vat.standard', { rate: Number(books.company.vatRate) }) : t(`vat.${c}` as Key)}</option>
                        ))}
                      </select>
                    </td>
                    <td className="dl-acct">
                      <select value={l.accountId} onChange={(e) => setLine(i, { accountId: e.target.value })} aria-label={t('journal.account')}>
                        {side === 'purchases' && accounts.some((a) => a.type === 'asset')
                          ? (<>
                              <optgroup label={t('doc.acctExpenses')}>{accounts.filter((a) => a.type !== 'asset').map((a) => <option key={a.id} value={a.id}>{a.code} {local(a.name, a.nameAr)}{a.costCentreRequired ? ' *' : ''}</option>)}</optgroup>
                              <optgroup label={t('doc.acctAssets')}>{accounts.filter((a) => a.type === 'asset').map((a) => <option key={a.id} value={a.id}>{a.code} {local(a.name, a.nameAr)}</option>)}</optgroup>
                            </>)
                          : accounts.map((a) => <option key={a.id} value={a.id}>{a.code} {local(a.name, a.nameAr)}{a.costCentreRequired ? ' *' : ''}</option>)}
                      </select>
                      {side === 'purchases' && acct?.type === 'asset' && <div className="notice warn small" role="note" id={`doc-asset-warn-${i}`}>{t('doc.assetWarn', { account: `${acct.code} ${local(acct.name, acct.nameAr)}` })}</div>}
                    </td>
                    <td className="dl-cc">
                      <select value={l.costCentreId} onChange={(e) => setLine(i, { costCentreId: e.target.value })} aria-label={t('journal.costCentre')}
                        style={acct?.costCentreRequired && !l.costCentreId ? { borderColor: 'var(--bad)' } : undefined}>
                        <option value="">{t('journal.costCentre')}: —</option>
                        {books.costCentres.map((c) => <option key={c.id} value={c.id}>{local(c.name, c.nameAr)}</option>)}
                      </select>
                    </td>
                    {canSpread && (
                      <td className="dl-spread-cell">
                      {acct?.type === 'expense' && (
                        <div className="dl-spread small" id={`doc-spread-${i}`}>
                          <label className="dl-spread-toggle"><input type="checkbox" checked={Boolean(l.spreadMonths || l.spreadFrom)} aria-label={t('spread.label')}
                            onChange={(e) => setLine(i, e.target.checked ? { spreadMonths: '3', spreadFrom: form.issueDate.slice(0, 7) } : { spreadMonths: '', spreadFrom: '' })} /> {t('spread.label')}</label>
                          {Boolean(l.spreadMonths || l.spreadFrom) && (
                            <div className="dl-spread-row">
                              <input inputMode="numeric" className="num ltr dl-spread-n" value={l.spreadMonths} aria-label={t('spread.months')} onChange={(e) => setLine(i, { spreadMonths: e.target.value.replace(/\D/g, '').slice(0, 2) })} />
                              <span>{t('spread.monthsUnit')}</span>
                              <input type="month" className="ltr" value={l.spreadFrom} aria-label={t('spread.from')} onChange={(e) => setLine(i, { spreadFrom: e.target.value })} />
                            </div>
                          )}
                        </div>
                      )}
                      </td>
                    )}
                    <td className="num ltr dl-amt">{priced[i] ? fmt(fromMinor(priced[i]!.net)) : '—'}</td>
                    <td className="dl-x"><button className="b small" disabled={form.lines.length <= 1} onClick={() => set({ lines: form.lines.filter((_, j) => j !== i) })} aria-label={t('journal.removeLine')}>×</button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <button className="b" style={{ marginTop: 8 }} onClick={() => set({ lines: [...form.lines, blankLine()] })}>{t('journal.addLine')}</button>
        {canSpread && form.lines.some((l) => l.spreadMonths || l.spreadFrom) && <div className="notice small" role="note" id="doc-spread-hint">{t('spread.hint')}</div>}
        {discountOk && <label className="f" style={{ maxWidth: 260, marginTop: 8 }}>{t('doc.discountAll')}<input id="doc-discount" inputMode="decimal" className="num ltr" disabled={!mayDiscount} value={form.docDiscount} onChange={(e) => set({ docDiscount: e.target.value })} placeholder={t('doc.discountHint')} /></label>}
        <Totals net={fromMinor(totals.net)} vat={fromMinor(totals.vat)} gross={fromMinor(totals.gross)} cur={docCur || cur} discount={discountTotal > 0n ? fromMinor(discountTotal) : undefined}
          converted={converted ? { gross: fromMinor(converted.gross), cur } : undefined} />
        <label className="f" style={{ marginTop: 10 }}>{t('doc.notes')}<textarea id="doc-notes" rows={2} value={form.notes} onChange={(e) => set({ notes: e.target.value })} placeholder={t('doc.notesHint')} /></label>
      </div>

      {type === 'invoice' && id && existing.data?.status === 'draft' && <AdvanceCard books={books} documentId={id} contactId={form.contactId} />}
      {type === 'invoice' && <CommissionCard books={books} documentId={id} draft net={totals.net} />}

      {tried && problems.length > 0 && (
        <ul className="bad small" style={{ margin: '0 0 10px', paddingInlineStart: 18 }}>{problems.map((p) => <li key={p}>{p}</li>)}</ul>
      )}
      {zatcaDoc && zatcaMode === 'live' && <div className="notice warn" id="zatca-live" role="note">{t('zatca.liveBanner')}</div>}
      {zatcaDoc && zatcaMode === 'test' && <div className="notice" id="zatca-test" role="note">{zatca.data!.environment === 'simulation' ? t('zatca.simBanner') : t('zatca.testBanner', { env: t(`zatca.env.${zatca.data!.environment}` as Key) })}</div>}
      {confirmIssue && <div id="zatca-confirm"><ConfirmBar message={t('zatca.confirmIssue', { total: fmt(fromMinor(totals.gross)), cur: docCur || cur })} busy={busy}
        onYes={() => { setConfirmIssue(false); void save(true); }} onNo={() => setConfirmIssue(false)} /></div>}
      {confirmDelete && <ConfirmBar message={t('doc.deleteConfirm')} busy={busy} onYes={() => void remove()} onNo={() => setConfirmDelete(false)} />}
      {id && approvable && <ApprovalPanel books={books} documentId={id} reload={() => { request.reload(); existing.reload(); onChanged?.(); }} />}
      {correctOf && <div className="notice" id="doc-correct-note">{t(isPostedKind(type) ? 'doc.correct.note' : 'doc.correct.noteSent')}</div>}
      {correctOf ? (
        <div className="actions">
          <button className="b p" id="doc-correct-save" disabled={busy || (tried && problems.length > 0)} onClick={() => void saveCorrection()}>{t('doc.correct.save')}</button>
          <button className="b" disabled={busy} onClick={() => onCancel?.()}>{t('cancel')}</button>
        </div>
      ) : openRequest ? <p className="mut small">{t('apr.lockedHint')}</p> : (
      <div className="actions">
        {needsApproval
          ? <button className="b p" id="doc-send-approval" disabled={busy || route.blocked || (tried && problems.length > 0)} onClick={() => void sendForApproval()}>{t('apr.send')}</button>
          : mayDo(books, docRight(type, 'issue'))
            ? <button className="b p" disabled={busy || (tried && problems.length > 0)} onClick={() => { if (zatcaDoc && zatcaMode === 'live') { setTried(true); if (!problems.length) setConfirmIssue(true); } else void save(true); }}>{t(`doc.issue.${type}` as Key)}</button>
            : <span className="mut small" id="doc-no-issue">{t('right.noIssueHint')}</span>}
        {mayDo(books, docRight(type, 'make')) && <button className="b" disabled={busy} onClick={() => void save(false)}>{t('doc.saveDraft')}</button>}
        {id && <button className="b" disabled={busy} onClick={() => setConfirmDelete(true)}>{t('doc.deleteDraft')}</button>}
        {id && <PdfButton onPrint={() => printDocument(books, id)} />}
        <span className="mut small">{needsApproval ? <>{t('apr.needsHint', { amount: fmt(approvalRules.threshold(type as 'bill' | 'credit_note') ?? '0'), cur: books.company.currency })}{route.hint && <> {route.hint}</>}</>
          : t(isClaim ? 'claim.submitHint' : willPost ? 'doc.issueHint' : 'doc.quoteHint')}</span>
      </div>)}
      {correctOf ? null : id ? <AttachmentsCard owner="documents" id={id} canAdd={books.canPost} canRemove={books.canPost} hint={sideOf(type) === 'purchases' ? t('att.billHint') : undefined} />
        : sideOf(type) === 'purchases' && <p className="mut small">{t('att.saveFirst')}</p>}
    </>
  );
}

function Totals({ net, vat, gross, cur, due, advances, converted, discount }: { discount?: string; net: string; vat: string; gross: string; cur: string; due?: string; advances?: { number: string; total: string }[]; converted?: { gross: string; cur: string } }) {
  const { t } = useI18n();
  return (
    <table className="totals">
      <tbody>
        {discount && <tr id="doc-discount-total"><td>{t('doc.discountTotal')}</td><td className="num ltr">−{fmt(discount)}</td></tr>}
        <tr><td>{t('doc.subtotal')}</td><td className="num ltr">{fmt(net)}</td></tr>
        <tr><td>{t('doc.vatTotal')}</td><td className="num ltr">{fmt(vat)}</td></tr>
        <tr className="total"><td>{t('doc.total')} ({cur})</td><td className="num ltr">{fmt(gross)}</td></tr>
        {(advances ?? []).map((a) => <tr key={a.number}><td>{t('doc.lessAdvance', { n: a.number })}</td><td className="num ltr">−{fmt(a.total)}</td></tr>)}
        {due !== undefined && <tr className="total"><td>{t('doc.amountDue')}</td><td className="num ltr">{fmt(due)}</td></tr>}
        {converted && (
          <tr id="doc-converted"><td className="mut">{t('doc.booksAs', { cur: converted.cur })}</td><td className="num ltr mut">{fmt(converted.gross)}</td></tr>
        )}
      </tbody>
    </table>
  );
}

// ------------------------------------------------------------------ view
export function DocView({ books, id }: { books: CompanyBooks; id: string }) {
  const { t, has, lang } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const d = useApi<DocDetail & { submittedBy?: string | null; submittedByName?: string | null; decidedByName?: string | null; rejectionReason?: string | null }>(`/api/documents/${id}`);
  const me = useApi<Me>('/api/me');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [confirmVoid, setConfirmVoid] = useState(false);
  const [correcting, setCorrecting] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  if (d.error) return <ErrorNote error={d.error} onRetry={d.reload} />;
  if (!d.data) return <Loading />;
  const x = d.data;
  if (correcting && books.canPost) return <DocEditor books={books} type={x.type} correctOf={x.id} onCancel={() => setCorrecting(false)} onCorrected={() => { setCorrecting(false); d.reload(); }} />;
  if (x.status === 'draft' && books.canPost) return <DocEditor books={books} type={x.type} id={x.id} onChanged={d.reload} />;
  const side = sideOf(x.type);
  const m = moduleForType(x.type);
  const cur = books.company.currency;
  const isExpense = x.type === 'expense';
  const isClaim = x.type === 'claim';
  const viewDisc = !x.currency && x.lines.some((l) => Number(l.discountAmount) + Number(l.docDiscount) > 0);
  const mine = isClaim && x.submittedBy && me.data?.user.id === x.submittedBy;
  const canDecide = !mine && (!books.access || books.access.canApprove);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true); setError(undefined);
    try { await fn(); d.reload(); } catch (e) { setError(errorText(t, has, e)); } finally { setBusy(false); }
  };
  const due = x.status === 'issued' && (x.type === 'invoice' || x.type === 'bill' || x.type === 'debit_note');
  const canPay = books.canPost && due && toMinor(x.amountDue) > 0n;
  // A negative amount due means we are holding their money (a credit note on a document already paid): offer to
  // pay it back (0055). The claim side is reimbursed through Approvals, not here.
  const canRefund = books.canPost && due && toMinor(x.amountDue) < 0n;
  const title = t(docTitle(x));
  // Edit in place (0186, 0191): a recorded expense, bill or supplier credit is reversed and re-posted under the same number; a sent quotation or purchase order
  // posts nothing and is simply saved again. Tax invoices, credit notes and debit notes are never edited: they are reported to the tax authority.
  const editKind: 'posted' | 'sent' | null =
    (isExpense || x.type === 'bill' || x.type === 'supplier_credit') && x.status === 'issued' ? 'posted'
    : (x.type === 'quotation' && ['sent', 'accepted', 'declined'].includes(x.status)) || (x.type === 'purchase_order' && ['sent', 'received'].includes(x.status)) ? 'sent' : null;
  const blockedEdit = editKind === 'posted' && (x.payments.some((p) => !p.voidedAt) || x.related.some((r) => r.status === 'issued'));
  return (
    <>
      {x.isOpening && x.status === 'issued' && (x.type === 'invoice' || x.type === 'bill') && books.canPost && mayDo(books, docRight(x.type, 'issue')) && import.meta.env.VITE_DEMO !== '1' && (
        <OpeningToSales books={books} side={x.type === 'invoice' ? 'sales' : 'purchases'} only={x.id} onDone={d.reload} />
      )}
      {['invoice', 'quotation', 'credit_note', 'debit_note', 'purchase_order'].includes(x.type) && <DocFieldsView id={x.id} />}
      <div className="actions" style={{ marginBottom: 10 }}>
        <button className="b" onClick={() => go(m, pageForType(x.type))}>{t(`doc.back.${x.type}` as Key)}</button>
        <span className="spacer" />
        <PdfButton id="doc-pdf" onPrint={() => printDocument(books, x.id)} />
        {canPay && <button className="b p" onClick={() => go(m, side === 'sales' ? 'payments-received' : 'payments-made', 'new', x.contactId, x.id)}>{t(side === 'sales' ? 'ov.recordReceipt' : 'ov.recordPayment')}</button>}
        {canRefund && <button className="b p" id="doc-refund" onClick={() => go(m, side === 'sales' ? 'payments-received' : 'payments-made', 'refund', x.contactId, x.id)}>{t(side === 'sales' ? 'pay.refundCustomer' : 'pay.refundSupplier')}</button>}
        {books.canPost && due && <button className="b" disabled={busy} onClick={() => void run(async () => {
          const r = await api<{ id: string }>(`/api/documents/${x.id}/credit`, { body: {} });
          go(m, x.type === 'invoice' ? 'credit-notes' : 'supplier-credits', r.id);
        })}>{t(x.type === 'invoice' ? 'doc.createCredit' : 'doc.createSupplierCredit')}</button>}
        {books.canPost && editKind !== null && !x.replacedBy && mayDo(books, docRight(x.type, 'issue')) && import.meta.env.VITE_DEMO !== '1' && (
          <button className="b" id="doc-correct" disabled={busy || blockedEdit}
            title={blockedEdit ? t('doc.correct.blocked') : undefined} onClick={() => setCorrecting(true)}>{t('doc.correct.btn')}</button>
        )}
        {books.canPost && isExpense && x.status === 'issued' && !confirmVoid && (
          <button className="b" disabled={busy || (isLocked(books, x.issueDate) && isLocked(books, todayIn(books.company.timezone)))} title={isLocked(books, x.issueDate) && isLocked(books, today()) ? t('journal.reverseLocked') : undefined}
            onClick={() => setConfirmVoid(true)}>{t('exp.void')}</button>
        )}
        {books.canPost && isClaim && x.status === 'submitted' && !rejecting && (
          <>
            {canDecide && <button className="b p" disabled={busy} onClick={() => void run(() => api(`/api/documents/${x.id}/approve`, { body: {} }))}>{t('appr.approve')}</button>}
            {canDecide && <button className="b" disabled={busy} onClick={() => setRejecting(true)}>{t('appr.reject')}</button>}
            <button className="b" disabled={busy} onClick={() => void run(() => api(`/api/documents/${x.id}/reopen`, { body: {} }))}>{t('claim.withdraw')}</button>
          </>
        )}
        {books.canPost && isClaim && x.status === 'rejected' && (
          <button className="b p" disabled={busy} onClick={() => void run(() => api(`/api/documents/${x.id}/reopen`, { body: {} }))}>{t('claim.correct')}</button>
        )}
        {books.canPost && isClaim && x.status === 'issued' && toMinor(x.amountDue) > 0n && (
          <button className="b p" onClick={() => go('Purchases', 'payments-made', 'new', x.contactId!, x.id)}>{t('claim.reimburse')}</button>
        )}
        {books.canPost && x.type === 'invoice' && x.status === 'issued' && <button className="b" id="doc-debit" disabled={busy} onClick={() => void run(async () => {
          const r = await api<{ id: string }>(`/api/documents/${x.id}/debit`, { body: {} });
          go('Sales', 'debit-notes', r.id);
        })}>{t('doc.createDebit')}</button>}
        {books.canPost && x.type === 'purchase_order' && !['billed', 'cancelled'].includes(x.status) && (
          <>
            {x.status === 'draft' && <button className="b p" id="po-send" disabled={busy} onClick={() => void run(() => api(`/api/documents/${x.id}/quotation-status`, { body: { status: 'sent' } }))}>{t('po.markSent')}</button>}
            {x.status === 'sent' && <button className="b" id="po-received" disabled={busy} onClick={() => void run(() => api(`/api/documents/${x.id}/quotation-status`, { body: { status: 'received' } }))}>{t('po.markReceived')}</button>}
            {['sent', 'received'].includes(x.status) && <button className="b p" id="po-bill" disabled={busy} onClick={() => void run(async () => {
              const r = await api<{ id: string }>(`/api/documents/${x.id}/convert-po`, { body: {} });
              go('Purchases', 'bills', r.id);
            })}>{t('po.toBill')}</button>}
            <button className="b" disabled={busy} onClick={() => void run(() => api(`/api/documents/${x.id}/quotation-status`, { body: { status: 'cancelled' } }))}>{t('po.cancel')}</button>
          </>
        )}
        {books.canPost && x.type === 'quotation' && (
          <>
            {x.status === 'draft' && <button className="b p" disabled={busy} onClick={() => void run(() => api(`/api/documents/${x.id}/quotation-status`, { body: { status: 'sent' } }))}>{t('doc.markSent')}</button>}
            {['sent', 'declined'].includes(x.status) && <button className="b" disabled={busy} onClick={() => void run(() => api(`/api/documents/${x.id}/quotation-status`, { body: { status: 'accepted' } }))}>{t('doc.markAccepted')}</button>}
            {x.status === 'sent' && <button className="b" disabled={busy} onClick={() => void run(() => api(`/api/documents/${x.id}/quotation-status`, { body: { status: 'declined' } }))}>{t('doc.markDeclined')}</button>}
            {['sent', 'accepted'].includes(x.status) && <button className="b p" disabled={busy} onClick={() => void run(async () => {
              const r = await api<{ id: string }>(`/api/documents/${x.id}/convert`, { body: {} });
              go('Sales', 'invoices', r.id);
            })}>{t('doc.convert')}</button>}
          </>
        )}
      </div>
      {error && <div className="notice bad" role="alert">{error}</div>}
      {x.status === 'issued' && (x.type === 'invoice' || x.type === 'credit_note' || x.type === 'debit_note') && <EInvoiceStatus books={books} documentId={x.id} />}
      {x.status !== 'draft' && ['invoice', 'credit_note', 'debit_note', 'quotation'].includes(x.type) && <DocEmail books={books} documentId={x.id} />}
      {x.status === 'draft' && (x.type === 'bill' || x.type === 'credit_note') && <ApprovalPanel books={books} documentId={x.id} reload={d.reload} />}
      {isClaim && x.status === 'submitted' && mine && <div className="notice">{t('appr.yoursNotice')}</div>}
      {isClaim && x.status === 'rejected' && <div className="notice warn">{t('claim.rejectedBecause', { reason: x.rejectionReason ?? '', name: x.decidedByName ?? '' })}</div>}
      {rejecting && (
        <div className="notice warn">
          <label className="f">{t('appr.reason')}<textarea id="reject-reason" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
          <div className="actions" style={{ marginTop: 8 }}>
            <button className="b p" disabled={busy || !reason.trim()} onClick={() => { setRejecting(false); void run(() => api(`/api/documents/${x.id}/reject`, { body: { reason } })); }}>{t('appr.reject')}</button>
            <button className="b" onClick={() => setRejecting(false)}>{t('cancel')}</button>
          </div>
        </div>
      )}
      {confirmVoid && <ConfirmBar message={t('exp.voidConfirm')} busy={busy} onNo={() => setConfirmVoid(false)}
        onYes={() => { setConfirmVoid(false); void run(() => api(`/api/documents/${x.id}/void`, { body: {} })); }} />}

      <div className="card paper">
        <div className="paper-head">
          <div>
            <div className="paper-title">{title}{x.type === 'invoice' && lang === 'en' && <span className="mut"> · فاتورة ضريبية</span>}</div>
            <div className="paper-no ltr">{x.number ?? t('doc.draftNo')}</div>
            {x.replacedBy && <div className="notice warn small" id="doc-replaced-by">{t('doc.correct.replacedBy')} <a href="#" onClick={(e) => { e.preventDefault(); go(m, pageForType(x.type), x.replacedBy!.id); }}>{x.replacedBy.number ?? '—'}</a></div>}
            {x.replaces && <div className="notice small" id="doc-replaces">{t('doc.correct.replaces')} <a href="#" onClick={(e) => { e.preventDefault(); go(m, pageForType(x.type), x.replaces!.id); }}>{x.replaces.number ?? '—'}</a></div>}
          </div>
          <StateBadge state={isExpense && x.state === 'issued' ? 'recorded' : x.state} />
        </div>
        {isClaim ? (
          <div className="paper-parties">
            <div>
              <small className="mut">{t('claim.employee')}</small>
              <b><button className="link" onClick={() => go('HRM', 'employees', x.contactId!)}>{x.contact ? local(x.contact.name, x.contact.nameAr) : ''}</button></b>
            </div>
            <div className="small">
              {x.submittedByName && <div>{t('appr.submittedBy')}: <b>{x.submittedByName}</b></div>}
              {x.decidedByName && <div>{t(x.status === 'rejected' ? 'appr.rejectedBy' : 'appr.approvedBy')}: <b>{x.decidedByName}</b></div>}
            </div>
            <div className="small">
              <div>{t('doc.date')}: <b>{x.issueDate}</b></div>
              {x.reference && <div>{t('claim.receipts')}: <b className="ltr">{x.reference}</b></div>}
            </div>
          </div>
        ) : isExpense ? (
          <div className="paper-parties">
            <div>
              <small className="mut">{t('exp.paidTo')}</small>
              {x.contact ? <b><button className="link" onClick={() => go('Purchases', 'suppliers', x.contactId!)}>{local(x.contact.name, x.contact.nameAr)}</button></b> : <b>{x.payee}</b>}
              {x.contact?.vatNumber && <div className="small">{t('contact.vatNumber')}: <span className="ltr">{x.contact.vatNumber}</span></div>}
            </div>
            <div>
              <small className="mut">{t('exp.paidFrom')}</small>
              <b>{local(x.paidFromName ?? '', x.paidFromNameAr ?? null)}</b>
            </div>
            <div className="small">
              <div>{t('doc.date')}: <b>{x.issueDate}</b></div>
              {x.reference && <div>{t('exp.receiptNo')}: <b className="ltr">{x.reference}</b></div>}
            </div>
          </div>
        ) : (
        <div className="paper-parties">
          <div>
            <small className="mut">{t(side === 'sales' ? 'doc.from' : 'doc.supplierLabel')}</small>
            {side === 'sales' ? (
              <><b>{local(x.seller.name, x.seller.nameAr)}</b>
                {x.seller.vatNumber && <div className="small">{t('contact.vatNumber')}: <span className="ltr">{x.seller.vatNumber}</span></div>}
                <div className="small">{t('contact.crNumber')}: <span className="ltr">{x.seller.crNumber}</span></div>
                <div className="small mut">{x.seller.address}, {x.seller.city}</div></>
            ) : (
              <><b>{local(x.contact!.name, x.contact!.nameAr)}</b>
                {x.contact!.vatNumber && <div className="small">{t('contact.vatNumber')}: <span className="ltr">{x.contact!.vatNumber}</span></div>}</>
            )}
          </div>
          <div>
            <small className="mut">{t(side === 'sales' ? 'doc.billTo' : 'doc.billedTo')}</small>
            {side === 'sales' ? (
              <><b><button className="link" onClick={() => go(m, 'customers', x.contactId)}>{local(x.contact!.name, x.contact!.nameAr)}</button></b>
                {x.contact!.vatNumber && <div className="small">{t('contact.vatNumber')}: <span className="ltr">{x.contact!.vatNumber}</span></div>}
                {(x.contact!.address || x.contact!.city) && <div className="small mut">{[x.contact!.address, x.contact!.city].filter(Boolean).join(', ')}</div>}</>
            ) : <b>{local(x.seller.name, x.seller.nameAr)}</b>}
          </div>
          <div className="small">
            <div>{t(x.issuedTime ? 'doc.dateTime' : 'doc.date')}: <b className={x.issuedTime ? 'ltr' : undefined}>{x.issueDate}{x.issuedTime ? ` · ${x.issuedTime}` : ''}</b></div>
            {(x.supplyFrom || x.supplyDate) && <div>{t('dr.supplyDate')}: <b>{x.supplyFrom ?? x.supplyDate}{x.supplyTo ? ` → ${x.supplyTo}` : ''}</b></div>}
            {x.dueDate && <div>{t(x.type === 'quotation' ? 'doc.validUntil' : 'doc.dueDate')}: <b>{x.dueDate}</b></div>}
            {x.reference && <div>{t(side === 'sales' ? 'doc.referenceSales' : 'doc.referencePurchases')}: <b className="ltr">{x.reference}</b></div>}
          </div>
        </div>
        )}
        <div className="wrap">
          <table className="stack">
            <thead><tr><th>{t('doc.description')}</th><th className="num">{t('doc.qty')}</th><th className="num">{t('doc.price')}</th>{viewDisc && <th className="num">{t('doc.discount')}</th>}<th className="num">{t('doc.vat')}</th><th className="num">{t('doc.amount')}</th></tr></thead>
            <tbody>
              {x.lines.map((l) => (
                <tr key={l.id}>
                  <td>{l.description}{l.descriptionAr && <div dir="rtl" className="mut small">{l.descriptionAr}</div>}<div className="mut small">{l.accountCode} {local(l.accountName, l.accountNameAr)}{l.costCentre ? ` · ${local(l.costCentre, l.costCentreAr)}` : ''}</div></td>
                  <td className="num ltr" data-label={t('doc.qty')}>{l.quantity.replace(/\.?0+$/, '')}</td>
                  <td className="num ltr" data-label={t('doc.price')}>{fmt(x.currency ? l.fxUnitPrice ?? l.unitPrice : l.unitPrice)}</td>
                  {viewDisc && <td className="num ltr" data-label={t('doc.discount')}>{Number(l.discountAmount) + Number(l.docDiscount) > 0 ? fmt((Number(l.discountAmount) + Number(l.docDiscount)).toFixed(2)) : '—'}</td>}
                  <td className="num ltr" data-label={t('doc.vat')}>{fmt(x.currency ? l.fxVat ?? l.vat : l.vat)} <span className="mut small">({l.vatCode === 'standard' ? `${Number(l.vatRate)}%` : t(`vat.${l.vatCode}` as Key)})</span></td>
                  <td className="num ltr" data-label={t('doc.amount')}>{fmt(x.currency ? l.fxNet ?? l.net : l.net)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {/* A document written in another currency is SHOWN as written; the converted total says what it books (0058). */}
        <Totals discount={viewDisc ? x.lines.reduce((a, l) => a + Number(l.discountAmount) + Number(l.docDiscount), 0).toFixed(2) : undefined} net={x.currency ? x.fxNetTotal ?? x.netTotal : x.netTotal} vat={x.currency ? x.fxVatTotal ?? x.vatTotal : x.vatTotal}
          gross={x.currency ? x.fxGrossTotal ?? x.grossTotal : x.grossTotal} cur={x.currency ?? cur}
          due={due || (isClaim && x.status === 'issued') ? (x.currency ? x.fxAmountDue ?? x.amountDue : x.amountDue) : undefined}
          advances={[...(x.advances ?? []), ...(x.advanceReceipts ?? []).map((r) => ({ number: r.number, total: r.total }))]} converted={x.currency ? { gross: x.grossTotal, cur } : undefined} />
        {x.currency && <p className="mut small" id="doc-fx-note">{t('doc.fxNote', { cur: x.currency, rate: rateDisplay(x.fxRate), base: cur, total: fmt(x.grossTotal) })}</p>}
        {x.notes && <p className="small" style={{ whiteSpace: 'pre-wrap' }}>{x.notes}</p>}
      </div>

      {x.type === 'invoice' && x.status === 'issued' && <CommissionCard books={books} documentId={x.id} draft={false} />}
      {x.type === 'invoice' && x.status === 'issued' && !x.currency && <WriteOffCard books={books} documentId={x.id} amountDue={x.amountDue} contactId={x.contactId} />}
      <AttachmentsCard owner="documents" id={x.id} canAdd={books.canPost} canRemove={books.canPost && (!!x.replacedBy || (x.versions?.length ?? 0) > 0)} hint={x.replacedBy ? t('att.replacedHint') : (x.versions?.length ?? 0) > 0 ? t('att.editedHint') : side === 'purchases' ? t('att.billHint') : undefined} />
      {(x.versions?.length ?? 0) > 0 && (
        <div className="card" id="doc-history">
          <h2>{t('doc.history.title')}</h2>
          <p className="mut small">{t('doc.history.note')}</p>
          {x.versions!.map((v) => (
            <details key={v.versionNo} className="small" style={{ marginBottom: 6 }}>
              <summary>{t('doc.history.version', { n: v.versionNo })} · {v.issueDate} · {fmt(v.grossTotal)} {cur} · {t('doc.history.by', { name: v.editedBy ?? '—', when: v.editedAt.slice(0, 16).replace('T', ' ') })}</summary>
              <table className="mini"><thead><tr><th>{t('doc.description')}</th><th className="num">{t('doc.qty')}</th><th className="num">{t('doc.price')}</th><th className="num">{t('doc.subtotal')}</th></tr></thead>
                <tbody>{v.lines.map((l, i) => <tr key={i}><td>{l.description}</td><td className="num ltr">{l.quantity}</td><td className="num ltr">{fmt(l.unitPrice)}</td><td className="num ltr">{fmt(l.net)}</td></tr>)}</tbody></table>
            </details>
          ))}
        </div>
      )}
      {x.payments.length > 0 && (
        <div className="card">
          <h2>{t(side === 'sales' ? 'sub.payments-received' : 'sub.payments-made')}</h2>
          <table className="stack"><tbody>
            {x.payments.map((p) => (
              <tr key={p.id}>
                <td><button className="link" onClick={() => go(m, side === 'sales' ? 'payments-received' : 'payments-made', p.id)}>{p.number}</button></td>
                <td>{p.date}</td>
                <td className="num ltr">{fmt(p.amount)} {cur}</td>
                <td>{p.voidedAt && <StateBadge state="voided" />}</td>
              </tr>
            ))}
          </tbody></table>
        </div>
      )}
      {x.counter && (
        <div className="card small" id="doc-counter">
          <button className="link" onClick={() => go('Inventory', x.counter!.type, x.counter!.id)}>{t('doc.fromCounter', { number: x.counter.number })}</button>
        </div>
      )}
      {x.related.length > 0 && (
        <div className="card">
          <h2>{t('doc.related')}</h2>
          <table className="stack"><tbody>
            {x.related.map((r) => (
              <tr key={r.id}>
                <td><button className="link" onClick={() => go(moduleForType(r.type), pageForType(r.type), r.id)}>{t(`doc.title.${r.type}` as Key)} {r.number ?? t('doc.draftNo')}</button></td>
                <td>{r.issueDate}</td>
                <td className="num ltr">{fmt(r.grossTotal)}</td>
                <td><StateBadge state={r.status} /></td>
              </tr>
            ))}
          </tbody></table>
        </div>
      )}
    </>
  );
}
