// On a draft invoice: the customer's advances (VAT advance invoices and plain advance receipts) that can be taken off it, and what has been.
import { useState } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n } from '../i18n.tsx';
import { fmt } from '../money.ts';
import { errorText } from '../ui.tsx';
import type { DocDetail } from './common.tsx';

interface Available { mode: 'invoice' | 'receipt'; invoices: { id: string; number: string; issueDate: string; leftNet: string; leftVat: string }[]; receipts: { id: string; number: string; date: string; left: string }[] }

export function AdvanceCard({ books, documentId, contactId, onChanged }: { books: CompanyBooks; documentId?: string; contactId?: string; onChanged?: () => void }) {
  const { t, has } = useI18n();
  const avail = useApi<Available>(documentId && contactId ? `/api/companies/${books.company.id}/advances/available?contactId=${contactId}` : null);
  const doc = useApi<DocDetail>(documentId ? `/api/documents/${documentId}` : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (!documentId || !contactId || !avail.data || !doc.data) return null;
  const applied = [...(doc.data.advances ?? []).map((a) => ({ key: `i${a.advanceId}`, body: { advanceId: a.advanceId }, number: a.number, total: a.total })),
    ...(doc.data.advanceReceipts ?? []).map((r) => ({ key: `r${r.paymentId}`, body: { paymentId: r.paymentId }, number: r.number, total: r.total }))];
  const free = [
    ...avail.data.invoices.map((a) => ({ key: `i${a.id}`, body: { advanceId: a.id }, label: t('adv.invoiceN', { n: a.number }), left: (Number(a.leftNet) + Number(a.leftVat)).toFixed(2) })),
    ...avail.data.receipts.map((r) => ({ key: `r${r.id}`, body: { paymentId: r.id }, label: t('adv.receiptN', { n: r.number }), left: r.left })),
  ].filter((a) => !applied.some((x) => x.key === a.key));
  if (!free.length && !applied.length) return null;
  const run = async (path: string, body: object) => {
    setBusy(true); setError(undefined);
    try { await api(`/api/documents/${documentId}/${path}`, { body }); avail.reload(); doc.reload(); onChanged?.(); }
    catch (e) { setError(errorText(t, has, e)); } finally { setBusy(false); }
  };
  return (
    <div className="card no-print" id="advance-card">
      <h3>{t('adv.cardTitle')}</h3>
      <p className="mut small">{t('adv.cardHint')}</p>
      {error && <div className="notice bad" role="alert">{error}</div>}
      <table className="stack"><tbody>
        {applied.map((a) => (
          <tr key={a.key} className="advance-applied">
            <td>{a.number}</td><td className="num ltr">−{fmt(a.total)} {books.company.currency}</td>
            <td className="num"><button className="link" disabled={busy} onClick={() => void run('advances/remove', a.body)}>{t('adv.remove')}</button></td>
          </tr>
        ))}
        {free.map((a) => (
          <tr key={a.key} className="advance-free">
            <td>{a.label}</td><td className="num ltr">{t('adv.leftN', { amount: `${fmt(a.left)} ${books.company.currency}` })}</td>
            <td className="num"><button className="b small" disabled={busy} onClick={() => void run('advances', a.body)}>{t('adv.apply')}</button></td>
          </tr>
        ))}
      </tbody></table>
    </div>
  );
}
