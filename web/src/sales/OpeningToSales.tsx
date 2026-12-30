// Invoices and bills that were brought in as opening balances sit on 3000 with no sales, no purchase and no VAT. Here they are posted as real sales (or purchases)
// with their VAT, keeping the same document, number and amount owed (migration 0197).
import { useState } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, useLocalName } from '../i18n.tsx';
import { fmt } from '../money.ts';
import { errorText } from '../ui.tsx';

interface Row { id: string; number: string; issueDate: string; contactName: string; gross: string; amountDue: string; canConvert: boolean; reason: string | null }
interface Result { converted: number; skipped: { number: string; reason: string }[] }

/** `only` shows the one document: on its own page the same choice is offered for just that invoice or bill. */
export function OpeningToSales({ books, side, onDone, only }: { books: CompanyBooks; side: 'sales' | 'purchases'; onDone: () => void; only?: string }) {
  const { t, has } = useI18n();
  const local = useLocalName();
  const sales = side === 'sales';
  const list = useApi<Row[]>(`/api/companies/${books.company.id}/opening-documents?side=${side}`);
  const [openPanel, setOpenPanel] = useState(false);
  const [picked, setPicked] = useState<string[] | null>(null);
  const [accountId, setAccountId] = useState('');
  const [vatCode, setVatCode] = useState<'standard' | 'zero' | 'exempt' | 'out_of_scope'>('standard');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  const rows = (list.data ?? []).filter((r) => !only || r.id === only);
  if (rows.length === 0 && !msg.ok && !msg.bad) return null;
  const ready = rows.filter((r) => r.canConvert);
  const chosen = picked ?? ready.map((r) => r.id);
  const accounts = books.accounts.filter((a) => (sales ? a.type === 'income' : ['expense', 'asset'].includes(a.type)) && !a.isBank);
  const run = async () => {
    setBusy(true); setMsg({});
    try {
      const r = await api<Result>(`/api/companies/${books.company.id}/convert-opening`, { body: { side, accountId, vatCode, ids: chosen } });
      setMsg(r.skipped.length ? { bad: t('opn.partly', { ok: r.converted, bad: r.skipped.length, why: `${r.skipped[0]!.number}: ${r.skipped[0]!.reason}` }) } : { ok: t(sales ? 'opn.doneSales' : 'opn.donePurchases', { n: r.converted }) });
      setPicked(null); list.reload(); onDone();
    } catch (e) { setMsg({ bad: errorText(t, has, e) }); } finally { setBusy(false); }
  };
  return (
    <div className="card" id="opening-to-sales" style={{ marginBottom: 10 }}>
      {rows.length > 0 && (
        <div className="top" style={{ alignItems: 'center', gap: 12 }}>
          <div style={{ flex: '1 1 260px' }}>
            <b>{only ? t(sales ? 'opn.titleOneSales' : 'opn.titleOnePurchases') : t(sales ? 'opn.titleSales' : 'opn.titlePurchases', { n: rows.length })}</b>
            <p className="mut small" style={{ margin: '2px 0 0' }}>{t(only ? (sales ? 'opn.noteOneSales' : 'opn.noteOnePurchases') : sales ? 'opn.noteSales' : 'opn.notePurchases')}</p>
          </div>
          {books.canPost && <button className="b p" id="opening-open" aria-expanded={openPanel} onClick={() => setOpenPanel(!openPanel)}>{t(sales ? 'opn.postSales' : 'opn.postPurchases')}</button>}
        </div>
      )}
      {msg.ok && <div className="notice" role="status" id="opening-msg">{msg.ok}</div>}
      {msg.bad && <div className="notice warn" role="alert" id="opening-msg">{msg.bad}</div>}
      {openPanel && rows.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <div className="row">
            <label className="f">{t(sales ? 'opn.salesAccount' : 'opn.purchaseAccount')}
              <select id="opening-account" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                <option value="">{t('doc.account')}: —</option>
                {accounts.map((a) => <option key={a.id} value={a.id}>{a.code} · {local(a.name, a.nameAr)}</option>)}
              </select>
            </label>
            <label className="f">{t('opn.vat')}
              <select id="opening-vat" value={vatCode} onChange={(e) => setVatCode(e.target.value as typeof vatCode)}>
                <option value="standard">{t('vat.standard', { rate: books.company.vatRate })}</option>
                <option value="zero">{t('vat.zero')}</option>
                <option value="exempt">{t('vat.exempt')}</option>
                <option value="out_of_scope">{t('vat.out_of_scope')}</option>
              </select>
            </label>
          </div>
          <p className="mut small">{t(vatCode === 'standard' ? 'opn.vatHintStandard' : 'opn.vatHintOther')}</p>
          {!only && <div className="wrap">
            <table className="stack">
              <thead><tr>
                <th className="pick"><input type="checkbox" aria-label={t('bulk.all')} checked={chosen.length === ready.length && ready.length > 0}
                  onChange={(e) => setPicked(e.target.checked ? ready.map((r) => r.id) : [])} /></th>
                <th>{t('doc.number')}</th><th>{t(sales ? 'contact.customer' : 'contact.supplier')}</th><th>{t('doc.date')}</th><th className="num">{t('doc.total')}</th><th>{t('opn.status')}</th>
              </tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td className="pick"><input type="checkbox" aria-label={`${t('bulk.pick')} ${r.number}`} disabled={!r.canConvert} checked={r.canConvert && chosen.includes(r.id)}
                      onChange={(e) => setPicked(e.target.checked ? [...chosen, r.id] : chosen.filter((x) => x !== r.id))} /></td>
                    <td>{r.number}</td>
                    <td>{r.contactName}</td>
                    <td data-label={t('doc.date')}>{r.issueDate}</td>
                    <td className="num ltr" data-label={t('doc.total')}>{fmt(r.gross)}</td>
                    <td className="small">{r.canConvert ? <span className="badge good">{t('opn.ready')}</span> : <span className="mut">{r.reason}</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>}
          {only && rows[0] && !rows[0].canConvert && <p className="notice warn" role="alert" id="opening-blocked">{rows[0].reason}</p>}
          <div className="actions" style={{ marginTop: 10 }}>
            <button className="b p" id="opening-run" disabled={busy || !accountId || chosen.length === 0 || (only !== undefined && !rows[0]?.canConvert)} onClick={() => void run()}>
              {only ? t(sales ? 'opn.postOneSales' : 'opn.postOnePurchases') : t(sales ? 'opn.runSales' : 'opn.runPurchases', { n: chosen.length })}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
