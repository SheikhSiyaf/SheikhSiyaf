// A4 layouts for PDFs: tax invoice (ZATCA phase 1 layout and QR code in Saudi Arabia), credit note, quotation,
// purchase bill, supplier credit, expense voucher, expense claim, goods received / delivery notes, and reports.
// Every label is shown in English and Arabic, as tax invoices in Saudi Arabia usually are.
import { rateDisplay } from '../../../src/books/fx.ts';
import type { CSSProperties, ReactNode } from 'react';
import type { CompanyBooks } from '../api.ts';
import { translate, useI18n, type Key } from '../i18n.tsx';
import { fmt, fromMinor, toMinor } from '../money.ts';

export interface Attachment { id: string; fileName: string; contentType: string; size: number; uploadedAt: string; uploadedBy: string; dataUrl?: string }
export const fileUrl = (a: Attachment) => a.dataUrl ?? `/api/attachments/${a.id}`;

const en = (k: Key, v?: Record<string, string | number>, tax?: string) => translate('en', k, v, tax);
const ar = (k: Key, v?: Record<string, string | number>, tax?: string) => translate('ar', k, v, tax);
/** A label in both languages: English, then Arabic, in the open company's own name for its tax. */
export const Bi = ({ k, v }: { k: Key; v?: Record<string, string | number> }) => {
  const { taxName } = useI18n();
  return <span className="bi"><span>{en(k, v, taxName)}</span><span className="ar" dir="rtl" lang="ar">{ar(k, v, taxName)}</span></span>;
};
const Name = ({ n, a }: { n: string; a?: string | null }) => <>{n}{a && a !== n && <div className="ar" dir="rtl" lang="ar">{a}</div>}</>;
const Num = ({ v }: { v: string | null | undefined }) => <span className="num">{v == null || v === '' ? '' : fmt(v)}</span>;
const qtyText = (q: string) => (q.includes('.') ? q.replace(/\.?0+$/, '') : q);
const today = () => new Date().toISOString().slice(0, 10);

export interface Seller { name: string; nameAr: string | null; vatNumber: string | null; crNumber: string; address: string; city: string; country: string; currency: string;
  phone?: string | null; email?: string | null; bankName?: string | null; iban?: string | null }

const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => [...w][0]!.toUpperCase()).join('') || 'NB';

/** The shared top of every printed document, in the Nusuh Books document design: a thin colour strip, the company mark and name in both languages,
 *  and a dark title banner with the title in English (left) and Arabic (right) and the document number under each. */
function Head({ seller, title, number, status, children }: { seller: Seller; title: Key; number: string | null; status?: string; children?: ReactNode }) {
  const no = number ?? en('pdf.draft');
  return (
    <>
      {status === 'draft' && <div className="pdf-watermark"><Bi k="pdf.draft" /></div>}
      <div className="pdf-strip" aria-hidden="true" />
      <header className="pdf-head">
        <div className="pdf-seller">
          <span className="pdf-mark" aria-hidden="true">{initials(seller.name)}</span>
          <div className="pdf-seller-text">
            <div className="pdf-company">{seller.name}</div>
            <div className="pdf-small">{seller.address}{seller.city ? `, ${seller.city}` : ''}</div>
            {seller.vatNumber && <div className="pdf-small">{en(seller.country === 'SA' ? 'pdf.vatNo' : 'pdf.trn')}: <b>{seller.vatNumber}</b></div>}
            <div className="pdf-small">{en('pdf.crNo')}: <b>{seller.crNumber}</b></div>
            {(seller.phone || seller.email) && <div className="pdf-small">{[seller.phone, seller.email].filter(Boolean).join(' · ')}</div>}
          </div>
        </div>
        <div className="pdf-seller ar-side" dir="rtl" lang="ar">
          <div className="pdf-seller-text">
            <div className="pdf-company">{seller.nameAr ?? seller.name}</div>
            {seller.vatNumber && <div className="pdf-small">{ar(seller.country === 'SA' ? 'pdf.vatNo' : 'pdf.trn')}: <b>{seller.vatNumber}</b></div>}
            <div className="pdf-small">{ar('pdf.crNo')}: <b>{seller.crNumber}</b></div>
          </div>
        </div>
      </header>
      <div className="pdf-banner">
        <div><div className="pdf-title-en">{en(title)}</div><div className="pdf-banner-sub">{no}</div></div>
        <div className="ar-side" dir="rtl" lang="ar"><div className="pdf-title-ar">{ar(title)}</div><div className="pdf-banner-sub">{no}</div></div>
      </div>
      {children}
    </>
  );
}

/** The document's facts in a tinted box, two to a row: the English label, the Arabic label, and the value under them. */
const Meta = ({ rows }: { rows: [Key, ReactNode][] }) => (
  <div className="pdf-facts">{rows.filter(([, v]) => v !== null && v !== undefined && v !== '').map(([k, v]) => (
    <div key={k} className="pdf-fact"><div className="pdf-fact-label"><span>{en(k)}</span><span className="ar" dir="rtl" lang="ar">{ar(k)}</span></div><div className="pdf-fact-value">{v}</div></div>
  ))}</div>
);

function Party({ label, name, nameAr, lines }: { label: Key; name: string; nameAr?: string | null; lines: [Key, string | null | undefined][] }) {
  return (
    <div className="pdf-party">
      <div className="pdf-party-label"><Bi k={label} /></div>
      <div className="pdf-party-name"><Name n={name} a={nameAr} /></div>
      {lines.filter(([, v]) => v).map(([k, v]) => <div key={k} className="pdf-small">{en(k)} · <span dir="rtl" lang="ar">{ar(k)}</span>: <b>{v}</b></div>)}
    </div>
  );
}

function Footer({ number, note }: { number: string | null; note?: ReactNode }) {
  return (
    <footer className="pdf-foot">
      {note}
      <div className="pdf-foot-line"><span>{number ?? ''}</span><span>{en('pdf.printedOn')} {today()} · Nusuh Books</span></div>
    </footer>
  );
}

function Totals({ rows, currency }: { rows: [Key, string, boolean?, string?][]; currency: string }) {
  return (
    <table className="pdf-totals"><tbody>{rows.map(([k, v, strong, note], i) => (
      <tr key={`${k}${i}`} className={strong ? 'strong' : ''}><th><Bi k={k} />{note && <> <span className="ltr">{note}</span></>}</th><td><Num v={v} /> <span className="cur">{currency}</span></td></tr>
    ))}</tbody></table>
  );
}

// ------------------------------------------------------------------ sales: tax invoice, credit note, quotation
export interface SaleDoc {
  type: string; status: string; number: string | null; issueDate: string; /** The time of issue on the company's clock (HH:MM:SS); null on a draft. */ issuedTime?: string | null; dueDate: string | null; reference: string | null; notes: string | null;
  netTotal: string; vatTotal: string; grossTotal: string; amountDue: string;
  /** A discount on the whole document (0125), as typed: a percentage or an amount. Absent on older documents. */
  discountPct?: string | null; discountAmount?: string | null;
  /** Written in another currency (0058): the invoice is PRINTED as written, and the VAT is also shown in the
   *  company's own currency, which is the currency the VAT is accounted for in. */
  currency?: string | null; fxRate?: string | null;
  fxNetTotal?: string | null; fxVatTotal?: string | null; fxGrossTotal?: string | null; fxAmountDue?: string | null;
  contact: { name: string; nameAr: string | null; vatNumber: string | null; crNumber: string | null; address: string | null; city: string | null } | null;
  seller: Seller & { originalNumber?: string | null };
  lines: { lineNo: number; description: string; quantity: string; unitPrice: string; vatCode: string; vatRate: string; net: string; vat: string;
    fxUnitPrice?: string | null; fxNet?: string | null; fxVat?: string | null;
    /** The line's own discount (a percentage when one was typed) and its share of the document discount (0125). */
    discountPct?: string | null; discountAmount?: string | null; docDiscount?: string | null }[];
  payments: { voidedAt: string | null; amount: string }[];
  /** An advance-payment invoice (ZATCA 386), and the advances deducted on a final invoice. */
  isAdvance?: boolean; advances?: { number: string; total: string }[];
  /** A standard invoice ZATCA has not cleared yet (ZATCA Detailed Guidelines v2, p.46): printed with a notice. */
  notCleared?: boolean;
}

/** Standard tax invoice when the buyer is VAT registered, simplified tax invoice otherwise (Saudi Arabia). */
export function saleTitle(d: SaleDoc): Key {
  if (d.type === 'quotation') return 'pdf.quotation';
  if (d.type === 'credit_note') return 'pdf.creditNote';
  if (d.type === 'debit_note') return 'pdf.debitNote';
  const simplified = d.seller.country === 'SA' && !d.contact?.vatNumber;
  if (d.isAdvance) return simplified ? 'pdf.simplifiedAdvanceInvoice' : 'pdf.advanceInvoice';
  return simplified ? 'pdf.simplifiedInvoice' : 'pdf.taxInvoice';
}

/** The heading of a document on screen: sales invoices are named as on the PDF (simplified or standard tax invoice). */
export function docTitle(d: { type: string; isAdvance?: boolean; seller?: { country: string } | null; contact?: { vatNumber: string | null } | null }): Key {
  if (d.type === 'invoice' && d.seller) return saleTitle(d as unknown as SaleDoc);
  return (d.isAdvance ? 'doc.title.advance' : `doc.title.${d.type}`) as Key;
}

export function SalePdf({ d, qr }: { d: SaleDoc; qr?: string | null }) {
  const c = d.contact;
  const due = d.type === 'invoice' && d.status === 'issued';
  // The invoice is printed in the currency it was written in; the company's own currency when there is none (0058).
  const docCur = d.currency ?? d.seller.currency;
  const disc = discountSummary(d);
  return (
    <div className="pdf" dir="ltr">
      <Head seller={d.seller} title={saleTitle(d)} number={d.number} status={d.status}>
        {d.notCleared && <div className="pdf-notcleared" id="pdf-not-cleared"><b>{en('pdf.notCleared')}</b> · <span dir="rtl">{ar('pdf.notCleared')}</span></div>}
        <div className="pdf-row">
          <Party label="pdf.buyer" name={c?.name ?? ''} nameAr={c?.nameAr} lines={[['pdf.vatNo', c?.vatNumber], ['pdf.crNo', c?.crNumber], ['pdf.address', [c?.address, c?.city].filter(Boolean).join(', ')]]} />
          <Meta rows={[
            [d.type === 'quotation' ? 'pdf.quoteNo' : d.type === 'credit_note' ? 'pdf.creditNo' : 'pdf.invoiceNo', <b>{d.number ?? en('pdf.draft')}</b>],
            ['pdf.issueDate', d.issueDate], ['pdf.issueTime', d.type === 'invoice' || d.type === 'credit_note' || d.type === 'debit_note' ? d.issuedTime ?? null : null], [d.type === 'quotation' ? 'pdf.validUntil' : 'pdf.supplyDate', d.type === 'quotation' ? d.dueDate : d.issueDate],
            ['pdf.dueDate', d.type === 'invoice' ? d.dueDate : null], ['pdf.originalInvoice', d.type === 'credit_note' ? d.seller.originalNumber ?? d.reference : null],
            ['pdf.customerRef', d.type !== 'credit_note' ? d.reference : null], ['pdf.currency', docCur],
            ['pdf.fxRate', d.currency ? `1 ${d.currency} = ${rateDisplay(d.fxRate)} ${d.seller.currency}` : null],
          ]} />
        </div>
      </Head>
      <table className="pdf-lines">
        <thead><tr><th>#</th><th className="desc"><Bi k="pdf.description" /></th><th><Bi k="pdf.qty" /></th><th><Bi k="pdf.unitPrice" /></th>
          {disc.any && <th><Bi k="pdf.discount" /></th>}
          <th><Bi k="pdf.taxable" /></th><th><Bi k="pdf.vatRate" /></th><th><Bi k="pdf.vatAmount" /></th><th><Bi k="pdf.lineTotal" /></th></tr></thead>
        <tbody>{d.lines.map((l) => {
          const price = d.currency ? l.fxUnitPrice ?? l.unitPrice : l.unitPrice;
          const net = d.currency ? l.fxNet ?? l.net : l.net;
          const vat = d.currency ? l.fxVat ?? l.vat : l.vat;
          return (
          <tr key={l.lineNo}><td>{l.lineNo}</td><td className="desc">{l.description}</td><td className="num">{qtyText(l.quantity)}</td><td><Num v={price} /></td>
            {disc.any && <td><Num v={lineDiscount(l)} />{l.discountPct && Number(l.discountPct) > 0 && <div className="pdf-small">{Number(l.discountPct)}%</div>}</td>}
            <td><Num v={net} /></td><td className="num">{l.vatCode === 'standard' ? `${Number(l.vatRate)}%` : <Bi k={`vat.${l.vatCode}` as Key} v={{ rate: Number(l.vatRate) }} />}</td>
            <td><Num v={vat} /></td><td><Num v={addMoney(net, vat)} /></td></tr>
          );
        })}</tbody>
      </table>
      <div className="pdf-row bottom">
        <div className="pdf-left">
          {qr && <div className="pdf-qr"><img src={qr} alt="ZATCA QR" /><div className="pdf-small"><Bi k="pdf.qrNote" /></div></div>}
          {d.type === 'invoice' && d.seller.iban && (
            <div className="pdf-box"><div className="pdf-party-label"><Bi k="pdf.payTo" /></div>
              <div className="pdf-small">{d.seller.bankName} · IBAN <b>{d.seller.iban.replace(/(.{4})/g, '$1 ').trim()}</b></div></div>
          )}
          {d.notes && <div className="pdf-box"><div className="pdf-party-label"><Bi k="pdf.notes" /></div><div className="pdf-small pre">{d.notes}</div></div>}
        </div>
        <div className="pdf-tot-stack">
        <Totals currency={docCur} rows={[
          ...discountRows(disc, d.currency ? d.fxNetTotal ?? d.netTotal : d.netTotal),
          ['pdf.totalVat', d.currency ? d.fxVatTotal ?? d.vatTotal : d.vatTotal],
          ['pdf.totalIncVat', d.currency ? d.fxGrossTotal ?? d.grossTotal : d.grossTotal, true],
          ...(d.advances ?? []).map((a) => ['pdf.lessAdvance', `-${a.total}`, false, a.number] as [Key, string, boolean, string]),
          ...(due ? [['pdf.amountDue', d.currency ? d.fxAmountDue ?? d.amountDue : d.amountDue] as [Key, string]] : []),
        ]} />
        {/* The VAT is accounted for in the company's own currency, so a foreign-currency invoice states it there as
            well (ZATCA R-KSA-12 and BR-53: the VAT accounting currency and the VAT total in it). */}
        {d.currency && <Totals currency={d.seller.currency} rows={[['pdf.totalVatInBase', d.vatTotal, true]]} />}
        </div>
      </div>
      <Footer number={d.number} />
    </div>
  );
}

/** Adds two decimal amounts exactly (as strings). */
function addMoney(a: string, b: string): string {
  const toM = (s: string) => { const neg = s.startsWith('-'); const [w, f = ''] = s.replace('-', '').split('.'); const v = BigInt(w!) * 100n + BigInt(f.padEnd(2, '0').slice(0, 2)); return neg ? -v : v; };
  const v = toM(a) + toM(b); const n = v < 0n; const x = n ? -v : v;
  return `${n ? '-' : ''}${x / 100n}.${(x % 100n).toString().padStart(2, '0')}`;
}

/** What was taken off a line (its own discount plus its share of the document discount), as the e-invoice states it. */
const lineDiscount = (l: { discountAmount?: string | null; docDiscount?: string | null }) => addMoney(l.discountAmount || '0.00', l.docDiscount || '0.00');
/** The first rows of the totals: with a discount, the total before it, the discount and the taxable amount that is left; without one, the single total excluding VAT as before. */
function discountRows(disc: ReturnType<typeof discountSummary>, net: string): [Key, string, boolean?, string?][] {
  if (!disc.any) return [['pdf.totalExVat', net]];
  return [['pdf.totalBeforeDiscount', addMoney(net, disc.total)], ['pdf.totalDiscount', `-${disc.total}`, false, disc.pct ?? undefined], ['pdf.totalTaxable', net]];
}
/** The discount on a document: the total, whether there is any, and the percentage when the whole-document discount was typed as one. */
function discountSummary(d: { lines: { discountAmount?: string | null; docDiscount?: string | null }[]; discountPct?: string | null }) {
  const total = d.lines.reduce((a, l) => addMoney(a, lineDiscount(l)), '0.00');
  return { total, any: Number(total) > 0, pct: d.discountPct && Number(d.discountPct) > 0 ? `${Number(d.discountPct)}%` : null };
}

// ------------------------------------------------------------------ purchases: bill, supplier credit, expense, claim
export interface PurchaseDoc extends Omit<SaleDoc, 'lines'> {
  contactName: string; payee?: string | null; paidFromName?: string | null; submittedByName?: string | null; decidedByName?: string | null; journalEntryId: string | null;
  lines: (SaleDoc['lines'][number] & { accountCode: string; accountName: string; costCentre: string | null })[];
}
const purchaseTitle = (t: string): Key => (t === 'purchase_order' ? 'pdf.purchaseOrder' : t === 'supplier_credit' ? 'pdf.supplierCredit' : t === 'expense' ? 'pdf.expenseVoucher' : t === 'claim' ? 'pdf.expenseClaim' : 'pdf.purchaseBill');

export function PurchasePdf({ d, attachments }: { d: PurchaseDoc; attachments: Attachment[] }) {
  const c = d.contact;
  const images = attachments.filter((a) => a.contentType.startsWith('image/'));
  const disc = discountSummary(d);
  return (
    <div className="pdf" dir="ltr">
      <Head seller={d.seller} title={purchaseTitle(d.type)} number={d.number} status={d.status}>
        <div className="pdf-row">
          <Party label={d.type === 'claim' ? 'pdf.employee' : d.type === 'expense' ? 'pdf.paidTo' : 'pdf.supplier'} name={c?.name ?? d.payee ?? d.contactName} nameAr={c?.nameAr}
            lines={[['pdf.vatNo', c?.vatNumber], ['pdf.crNo', c?.crNumber], ['pdf.address', [c?.address, c?.city].filter(Boolean).join(', ')]]} />
          <Meta rows={[
            ['pdf.ourNo', <b>{d.number ?? en('pdf.draft')}</b>], [d.type === 'claim' || d.type === 'expense' ? 'pdf.receiptNo' : 'pdf.supplierInvoiceNo', d.reference], ['pdf.issueDate', d.issueDate], ['pdf.dueDate', d.dueDate],
            ['pdf.paidFrom', d.paidFromName ?? null], ['pdf.currency', d.seller.currency],
          ]} />
        </div>
      </Head>
      <table className="pdf-lines">
        <thead><tr><th>#</th><th className="desc"><Bi k="pdf.description" /></th><th className="desc"><Bi k="pdf.account" /></th><th><Bi k="pdf.qty" /></th>
          <th><Bi k="pdf.unitPrice" /></th>{disc.any && <th><Bi k="pdf.discount" /></th>}<th><Bi k="pdf.taxable" /></th><th><Bi k="pdf.vatAmount" /></th><th><Bi k="pdf.lineTotal" /></th></tr></thead>
        <tbody>{d.lines.map((l) => (
          <tr key={l.lineNo}><td>{l.lineNo}</td><td className="desc">{l.description}</td>
            <td className="desc small">{l.accountCode} {l.accountName}{l.costCentre && <div className="pdf-small">{l.costCentre}</div>}</td>
            <td className="num">{qtyText(l.quantity)}</td><td><Num v={l.unitPrice} /></td>
            {disc.any && <td><Num v={lineDiscount(l)} />{l.discountPct && Number(l.discountPct) > 0 && <div className="pdf-small">{Number(l.discountPct)}%</div>}</td>}<td><Num v={l.net} /></td><td><Num v={l.vat} /></td><td><Num v={addMoney(l.net, l.vat)} /></td></tr>
        ))}</tbody>
      </table>
      <div className="pdf-row bottom">
        <div className="pdf-left">
          {attachments.length > 0 && (
            <div className="pdf-box"><div className="pdf-party-label"><Bi k="pdf.attachments" /></div>
              {attachments.map((a, i) => <div key={a.id} className="pdf-small">{i + 1}. {a.fileName}{a.contentType.startsWith('image/') ? ` — ${en('pdf.seeAppendix')}` : ''}</div>)}</div>
          )}
          {d.notes && <div className="pdf-box"><div className="pdf-party-label"><Bi k="pdf.notes" /></div><div className="pdf-small pre">{d.notes}</div></div>}
        </div>
        <Totals currency={d.seller.currency} rows={[...discountRows(disc, d.netTotal), ['pdf.totalVat', d.vatTotal], ['pdf.totalIncVat', d.grossTotal, true],
          ...(['bill', 'claim'].includes(d.type) && d.status === 'issued' ? [['pdf.amountDue', d.amountDue] as [Key, string]] : [])]} />
      </div>
      <div className="pdf-signs">
        <div><Bi k={d.type === 'claim' ? 'pdf.submittedBy' : 'pdf.preparedBy'} /><span>{d.submittedByName ?? ''}</span></div>
        <div><Bi k={d.status === 'rejected' ? 'pdf.rejectedBy' : 'pdf.approvedBy'} /><span>{d.decidedByName ?? ''}</span></div>
        <div><Bi k="pdf.postedInBooks" /><span>{d.journalEntryId ? '✓' : ''}</span></div>
      </div>
      <Footer number={d.number} />
      {images.map((a, i) => (
        <div key={a.id} className="pdf-appendix">
          <div className="pdf-appendix-title"><Bi k="pdf.attachmentN" v={{ n: attachments.indexOf(a) + 1 }} /> · {a.fileName}</div>
          <img src={fileUrl(a)} alt={a.fileName} />
          {i === images.length - 1 && <Footer number={d.number} />}
        </div>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ goods received / delivery notes
export interface NotePrint {
  type: 'grn' | 'gdn'; status: string; number: string | null; date: string; reference: string | null; notes: string | null; contactName: string | null; contactNameAr: string | null;
  otherAccountCode: string; otherAccountName: string; totalValue: string; wasteReason?: string | null;
  /** The vehicle and driver (from the gate pass, or typed on the note). */
  vehicleNumber?: string | null; driverName?: string | null; driverIdNumber?: string | null; gateNumber?: string | null;
  lines: { lineNo?: number; sku: string; name: string; nameAr: string | null; unit: string; quantity: string; unitCost: string | null; value: string; costCentre: string | null }[];
}

export function NotePdf({ n, seller, attachments, restaurant }: { n: NotePrint; seller: Seller; attachments: Attachment[]; restaurant?: boolean }) {
  const title: Key = n.type === 'grn' ? (restaurant ? 'pdf.materialsIn' : 'pdf.grn') : (restaurant && !n.contactName ? 'pdf.waste' : 'pdf.gdn');
  const images = attachments.filter((a) => a.contentType.startsWith('image/'));
  return (
    <div className="pdf" dir="ltr">
      <Head seller={seller} title={title} number={n.number} status={n.status}>
        <div className="pdf-row">
          <Party label={n.type === 'grn' ? 'pdf.receivedFrom' : 'pdf.deliveredTo'} name={n.contactName ?? `${n.otherAccountCode} ${n.otherAccountName}`} nameAr={n.contactNameAr} lines={[]} />
          <Meta rows={[['pdf.noteNo', <b>{n.number ?? en('pdf.draft')}</b>], ['pdf.date', n.date], ['pdf.reference', n.reference],
            ['pdf.account', `${n.otherAccountCode} ${n.otherAccountName}`], ['pdf.wasteReason', n.wasteReason && <Bi k={`wh.waste.${n.wasteReason}` as Key} />], ['pdf.currency', seller.currency],
            ['pdf.vehicleNo', n.vehicleNumber && <span className="ltr">{n.vehicleNumber}</span>], ['pdf.driverName', n.driverName], ['pdf.driverId', n.driverIdNumber && <span className="ltr">{n.driverIdNumber}</span>],
            ['pdf.gatePassNo', n.gateNumber && <span className="ltr">{n.gateNumber}</span>]]} />
        </div>
      </Head>
      <table className="pdf-lines">
        <thead><tr><th>#</th><th className="desc"><Bi k="pdf.code" /></th><th className="desc"><Bi k="pdf.item" /></th><th><Bi k="pdf.unit" /></th><th><Bi k="pdf.qty" /></th>
          {n.type === 'grn' && <th><Bi k="pdf.unitCost" /></th>}<th><Bi k="pdf.value" /></th></tr></thead>
        <tbody>{n.lines.map((l, i) => (
          <tr key={i}><td>{i + 1}</td><td className="desc">{l.sku}</td><td className="desc"><Name n={l.name} a={l.nameAr} />{l.costCentre && <div className="pdf-small">{l.costCentre}</div>}</td>
            <td>{l.unit}</td><td className="num">{qtyText(l.quantity)}</td>{n.type === 'grn' && <td><Num v={l.unitCost} /></td>}<td><Num v={n.status === 'posted' ? l.value : null} /></td></tr>
        ))}</tbody>
      </table>
      <div className="pdf-row bottom">
        <div className="pdf-left">
          {attachments.length > 0 && <div className="pdf-box"><div className="pdf-party-label"><Bi k="pdf.attachments" /></div>
            {attachments.map((a, i) => <div key={a.id} className="pdf-small">{i + 1}. {a.fileName}</div>)}</div>}
          {n.notes && <div className="pdf-box"><div className="pdf-party-label"><Bi k="pdf.notes" /></div><div className="pdf-small pre">{n.notes}</div></div>}
        </div>
        {n.status === 'posted' && <Totals currency={seller.currency} rows={[['pdf.totalValue', n.totalValue, true]]} />}
      </div>
      <div className="pdf-signs">
        <div><Bi k={n.type === 'grn' ? 'pdf.deliveredBy' : 'pdf.issuedBy'} /><span /></div>
        <div><Bi k="pdf.receivedBy" /><span /></div>
        <div><Bi k="pdf.checkedBy" /><span /></div>
      </div>
      <Footer number={n.number} />
      {images.map((a) => (
        <div key={a.id} className="pdf-appendix">
          <div className="pdf-appendix-title"><Bi k="pdf.attachmentN" v={{ n: attachments.indexOf(a) + 1 }} /> · {a.fileName}</div>
          <img src={fileUrl(a)} alt={a.fileName} />
        </div>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ gate pass
export interface GatePassPrint {
  number: string; truckNumber: string; truckType: string | null; driverName: string; driverIdNumber: string; driverPhone: string | null; transporter: string | null; notes: string | null;
  status: 'inside' | 'left' | 'cancelled'; enteredAt: string; leftAt: string | null; enteredByName: string | null; releasedByName: string | null; releaseReason: string | null; cancelReason: string | null;
  noteList: { id: string; number: string | null; status: string; type: string }[];
}
const stamp = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' }) : '');

export function GatePassPdf({ v, seller }: { v: GatePassPrint; seller: Seller }) {
  const state: Key = v.status === 'left' ? 'pdf.gateLeft' : v.status === 'cancelled' ? 'pdf.gateCancelled' : 'pdf.gateInside';
  return (
    <div className="pdf" dir="ltr">
      <Head seller={seller} title="pdf.gatePass" number={v.number}>
        <div className="pdf-row">
          <Party label="pdf.truckDriver" name={v.truckNumber} lines={[['pdf.truckType', v.truckType], ['pdf.driverName', v.driverName], ['pdf.driverId', v.driverIdNumber], ['pdf.driverPhone', v.driverPhone], ['pdf.transporter', v.transporter]]} />
          <Meta rows={[['pdf.gateNo', <b>{v.number}</b>], ['pdf.status', <Bi k={state} />], ['pdf.arrived', stamp(v.enteredAt)], ['pdf.registeredBy', v.enteredByName],
            ['pdf.leftAt', stamp(v.leftAt)], ['pdf.releasedBy', v.releasedByName], ['pdf.releaseReason', v.releaseReason], ['pdf.cancelReason', v.cancelReason]]} />
        </div>
      </Head>
      <table className="pdf-lines">
        <thead><tr><th>#</th><th className="desc"><Bi k="pdf.goodsNotes" /></th><th className="desc"><Bi k="pdf.noteNo" /></th><th><Bi k="pdf.status" /></th></tr></thead>
        <tbody>{v.noteList.length === 0 ? <tr><td colSpan={4} className="desc pdf-small"><Bi k="pdf.noGoods" /></td></tr> : v.noteList.map((n, i) => (
          <tr key={n.id}><td>{i + 1}</td><td className="desc"><Bi k={n.type === 'grn' ? 'pdf.grn' : 'pdf.gdn'} /></td><td className="desc">{n.number ?? en('pdf.draft')}</td><td><Bi k={n.status === 'posted' ? 'pdf.issued' : 'pdf.draft'} /></td></tr>
        ))}</tbody>
      </table>
      {v.notes && <div className="pdf-box"><div className="pdf-party-label"><Bi k="pdf.notes" /></div><div className="pdf-small pre">{v.notes}</div></div>}
      <div className="pdf-signs">
        <div><Bi k="pdf.securityOfficer" /><span /></div>
        <div><Bi k="pdf.driverSign" /><span /></div>
        <div><Bi k="pdf.storekeeperSign" /><span /></div>
      </div>
      <Footer number={v.number} />
    </div>
  );
}

// ------------------------------------------------------------------ reports
export interface ReportBrand { accent?: string | null; logoUrl?: string | null; address?: string | null; crNumber?: string | null }

/**
 * A report on A4: the company's logo and name, the report title and period at the top of every page, then the tables, then the notes and sign-off.
 * Wide reports (many columns) print landscape. The page header and footer repeat on every page (a table's header and footer groups), and the page
 * number "Page 2 of 5" is drawn by the browser in the page margin.
 */
export interface ReportCard { label: string; value: string; tone?: 'good' | 'bad' }

export function ReportSheet({ books, title, period, html, brand, summary }: { books: CompanyBooks; title: string; period: string; html: string; brand?: ReportBrand; summary?: ReportCard[] }) {
  const { t } = useI18n();
  const c = books.company;
  const ar = document.documentElement.lang === 'ar';
  const name = ar && c.nameAr ? c.nameAr : c.name;
  const head = /<thead[\s\S]*?<\/thead>/i.exec(html)?.[0] ?? '';
  const wide = (head.match(/<th[\s>]/gi) ?? []).length > 7;
  const accent = /^#[0-9a-fA-F]{6}$/.test(brand?.accent ?? '') ? brand!.accent! : undefined;
  const ids = [c.vatNumber && `${en(c.country === 'SA' ? 'pdf.vatNo' : 'pdf.trn')}: ${c.vatNumber}`, brand?.crNumber && `${en('pdf.crNo')}: ${brand.crNumber}`].filter(Boolean).join(' · ');
  return (
    <div className={`pdf report big4${wide ? ' rs-wide' : ''}`} dir={document.documentElement.dir || 'ltr'} style={accent ? ({ '--pc': accent } as CSSProperties) : undefined}>
      <table className="rs-frame">
        <thead><tr><td>
          <header className="rs-head">
            <div className="rs-id">
              {brand?.logoUrl ? <img className="rs-logo" src={brand.logoUrl} alt="" /> : <span className="rs-mark" aria-hidden="true">{initials(c.name)}</span>}
              <div className="rs-co">
                <div className="pdf-company">{name}</div>
                {brand?.address && <div className="pdf-small mut">{brand.address}</div>}
                {ids && <div className="pdf-small mut">{ids}</div>}
              </div>
            </div>
            <div className="rs-ti"><div className="rs-run">{title}</div><div className="rs-run mut">{period}</div></div>
          </header>
        </td></tr></thead>
        <tbody><tr><td>
          <h1 className="rs-h1">{title}</h1>
          <div className="rs-sub">{period} · {t('rs.amountsIn', { cur: c.currency })} · {t('rs.mgmtUse')}</div>
          {summary && summary.length > 0 && (
            <div className="rs-kpis" style={{ gridTemplateColumns: `repeat(${summary.length}, 1fr)` }}>
              {summary.map((k) => <div key={k.label} className={`rs-kpi${k.tone ? ` ${k.tone}` : ''}`}><small>{k.label}</small><b>{k.value}</b></div>)}
            </div>)}
          <div className="pdf-report-body" dangerouslySetInnerHTML={{ __html: html }} />
          <p className="pdf-small pdf-report-basis"><Bi k="rs.basis" /></p>
          <div className="rs-signtitle"><Bi k="rs.signoffTitle" /></div>
          <section className="pdf-report-sign" aria-label="Sign-off">
            {(['rs.preparedBy', 'rs.reviewedBy', 'rs.approvedBy'] as const).map((k) => (
              <div key={k} className="pdf-sign-box">
                <div className="rs-signwho"><Bi k={k} /></div>
                <div className="rs-signrow"><span className="pdf-small mut"><Bi k="rs.date" /></span>{k === 'rs.approvedBy' && <span className="pdf-small mut"><Bi k="rs.stamp" /></span>}</div>
              </div>))}
          </section>
        </td></tr></tbody>
        <tfoot><tr><td><div className="rs-foot-space" /></td></tr></tfoot>
      </table>
      <footer className="rs-foot"><span>{name} · {title}</span><span>{en('pdf.printedOn')} {today()} · Nusuh Books</span></footer>
    </div>
  );
}

// ------------------------------------------------------------------ payslips
export interface PayslipLine {
  name: string; nameAr: string | null; employeeNo: string | null; jobTitle: string | null; idNumber?: string | null; iban?: string | null;
  basic: string; housing: string; transport: string; otherAllowance: string; overtime: string; overtimeHours: string; bonus: string; gross: string;
  vacationDays?: number; absence: string; sick: string; insuranceEmployee: string; insuranceEmployer: string; loan: string; advance?: string; advanceBalance?: string; otherDeductions: string; net: string;
  unpaidDays: number; absentDays: number; note: string | null;
}

/** One A4 page per person: earnings, deductions, net pay; English and Arabic. */
export function PayslipPdf({ seller, periodEnd, paidOn, lines }: { seller: Seller; periodEnd: string; paidOn: string | null; lines: PayslipLine[] }) {
  const month = new Date(`${periodEnd}T00:00:00Z`);
  const label = `${month.toLocaleString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' })} · ${month.toLocaleString('ar-SA-u-ca-gregory-nu-latn', { month: 'long', year: 'numeric', timeZone: 'UTC' })}`;
  const sum = (vs: string[]) => fromMinor(vs.reduce((s, v) => s + toMinor(v), 0n));
  const nonZero = (v: string | null | undefined) => !!v && toMinor(v) !== 0n;
  return (
    <>
      {lines.map((l, i) => {
        const earn: [Key, string][] = [['pdf.basic', l.basic], ['pdf.housing', l.housing], ['pdf.transport', l.transport], ['pdf.otherAllowance', l.otherAllowance],
          ['pdf.overtime', l.overtime], ['pdf.bonus', l.bonus]];
        const ded: [Key, string][] = [['pdf.absence', l.absence], ['pdf.sickDeduction', l.sick], ['pdf.socialInsurance', l.insuranceEmployee], ['pdf.loanRepayment', l.loan], ['pdf.advanceRecovery', l.advance ?? '0.00'], ['pdf.otherDeductions', l.otherDeductions]];
        const shown = (r: [Key, string][]) => r.filter(([, v]) => nonZero(v));
        return (
          <div key={i} className="pdf payslip" dir="ltr" style={{ breakAfter: i < lines.length - 1 ? 'page' : undefined }}>
            <Head seller={seller} title="pdf.payslip" number={periodEnd.slice(0, 7)}>
              <div className="pdf-row">
                <Party label="pdf.employee" name={l.name} nameAr={l.nameAr} lines={[['pdf.employeeNo', l.employeeNo], ['pdf.jobTitle', l.jobTitle], ['pdf.idNumber', l.idNumber], ['pdf.iban', l.iban]]} />
                <Meta rows={[['pdf.payPeriod', label], ['pdf.daysOff', l.unpaidDays + l.absentDays ? String(l.unpaidDays + l.absentDays) : null],
                  ['pdf.overtimeHours', nonZero(l.overtimeHours) ? l.overtimeHours : null], ['pdf.advanceBalance', nonZero(l.advanceBalance ?? '0') ? l.advanceBalance! : null], ['pdf.paidOn', paidOn], ['pdf.currency', seller.currency]]} />
              </div>
            </Head>
            <div className="pdf-row" style={{ alignItems: 'flex-start', gap: 14 }}>
              <table className="pdf-lines" style={{ flex: 1 }}>
                <thead><tr><th className="desc"><Bi k="pdf.earnings" /></th><th><Bi k="pdf.amount" /></th></tr></thead>
                <tbody>{shown(earn).map(([k, v]) => <tr key={k}><td className="desc"><Bi k={k} /></td><td><Num v={v} /></td></tr>)}
                  <tr className="strong"><td className="desc"><b><Bi k="pdf.totalEarnings" /></b></td><td><b><Num v={l.gross} /></b></td></tr></tbody>
              </table>
              <table className="pdf-lines" style={{ flex: 1 }}>
                <thead><tr><th className="desc"><Bi k="pdf.deductions" /></th><th><Bi k="pdf.amount" /></th></tr></thead>
                <tbody>{shown(ded).map(([k, v]) => <tr key={k}><td className="desc"><Bi k={k} /></td><td><Num v={v} /></td></tr>)}
                  <tr className="strong"><td className="desc"><b><Bi k="pdf.totalDeductions" /></b></td><td><b><Num v={sum(ded.map(([, v]) => v))} /></b></td></tr></tbody>
              </table>
            </div>
            <div className="pdf-row bottom">
              <div className="pdf-left">
                {!!l.vacationDays && <div className="pdf-box pdf-small"><Bi k="pdf.vacationDays" />: <b>{l.vacationDays}</b></div>}
                {l.note && <div className="pdf-box"><div className="pdf-party-label"><Bi k="pdf.notes" /></div><div className="pdf-small pre">{l.note}</div></div>}
              </div>
              <Totals currency={seller.currency} rows={[['pdf.netPay', l.net, true]]} />
            </div>
            <div className="pdf-signs">
              <div><Bi k="pdf.preparedBy" /><span /></div>
              <div><Bi k="pdf.approvedBy" /><span /></div>
              <div><Bi k="pdf.employeeSignature" /><span /></div>
            </div>
            <Footer number={`${l.employeeNo ?? ''} ${periodEnd.slice(0, 7)}`.trim()} />
          </div>
        );
      })}
    </>
  );
}
