// Journal > Close month: costs spread over months (db/migrations/0177). Shows the shares waiting to be released up to the month and releases them in
// one entry, so the month's reports carry their part of a quarterly rent or an annual insurance. VAT is not affected; the bill keeps its own date.
import { useState } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { mayDo } from '../may.ts';
import { useI18n } from '../i18n.tsx';
import { fmt, fromMinor, toMinor } from '../money.ts';
import { errorText } from '../ui.tsx';

interface Share { id: string; documentId: string; number: string | null; supplier: string | null; description: string; month: string; amount: string; accountCode: string; accountName: string; costCentre: string | null }
interface Overview { pending: Share[]; remaining: string; ledgerBalance: string; agrees: boolean }
const DEMO = import.meta.env.VITE_DEMO === '1';

export function PrepaidRelease({ books, periodEnd, onChanged }: { books: CompanyBooks; periodEnd: string; onChanged: () => void }) {
  const { t, lang, has } = useI18n();
  const ov = useApi<Overview>(DEMO ? null : `/api/companies/${books.company.id}/prepaid`);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [done, setDone] = useState<string | null>(null);
  const o = ov.data;
  if (!o || (!o.pending.length && o.agrees)) return null;       // a company that spreads no cost never sees this
  const due = o.pending.filter((s) => s.month <= periodEnd);
  const total = fromMinor(due.reduce((a, s) => a + toMinor(s.amount), 0n));
  const month = new Date(`${periodEnd.slice(0, 7)}-01T00:00:00Z`).toLocaleDateString(lang === 'ar' ? 'ar-SA-u-ca-gregory-nu-latn' : 'en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const monthOf = (d: string) => new Date(`${d.slice(0, 7)}-01T00:00:00Z`).toLocaleDateString(lang === 'ar' ? 'ar-SA-u-ca-gregory-nu-latn' : 'en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
  const release = async () => {
    setBusy(true); setError(undefined); setDone(null);
    try {
      const r = await api<{ released: string }>(`/api/companies/${books.company.id}/prepaid/release`, { body: { periodEnd } });
      setDone(t('prepaid.released', { amount: fmt(r.released) }));
      ov.reload(); onChanged();
    } catch (e) { setError(e); } finally { setBusy(false); }
  };
  return (
    <div className="card" id="prepaid-release" style={{ margin: '12px 0' }}>
      <h3>{t('prepaid.title')}</h3>
      <div className="mut small" style={{ marginBottom: 8 }}>{t('prepaid.hint')}</div>
      {due.length
        ? <div className="notice warn" id="prepaid-waiting">{t('prepaid.waiting', { amount: fmt(total), n: due.length, month })}</div>
        : <div className="mut small" id="prepaid-none">{t('prepaid.none', { month })}</div>}
      {!o.agrees && <div className="notice warn" id="prepaid-disagree">{t('prepaid.disagree', { remaining: fmt(o.remaining), ledger: fmt(o.ledgerBalance) })}</div>}
      {due.length > 0 && (
        <details style={{ margin: '8px 0' }}>
          <summary>{t('prepaid.list')}</summary>
          <div className="wrap">
            <table>
              <thead><tr><th>{t('prepaid.month')}</th><th>{t('prepaid.bill')}</th><th>{t('doc.description')}</th><th className="num">{t('doc.amount')}</th></tr></thead>
              <tbody>
                {due.map((s) => (
                  <tr key={s.id}><td>{monthOf(s.month)}</td><td>{s.number ?? ''}{s.supplier ? ` · ${s.supplier}` : ''}</td><td>{s.description}<div className="mut small">{s.accountCode} {s.accountName}{s.costCentre ? ` · ${s.costCentre}` : ''}</div></td>
                    <td className="num ltr">{fmt(s.amount)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
      {error !== undefined && <div className="notice bad" role="alert">{errorText(t, has, error)}</div>}
      {done && <div className="notice good" role="status" id="prepaid-done">{done}</div>}
      {due.length > 0 && books.canPost && mayDo(books, 'journal.post') && (
        <button className="b p" id="prepaid-release-btn" disabled={busy} onClick={() => void release()}>{t('prepaid.release', { month })}</button>
      )}
    </div>
  );
}
