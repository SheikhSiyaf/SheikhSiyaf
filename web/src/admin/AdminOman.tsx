// Oman e-invoicing (Fawtara) for a company's own Administrator: switch it on, the Peppol id and the start date, the pay-as-you-use count by month, the
// numbers of invoices by status, and a private test invoice. Shown only for a company in Oman. The invoices themselves stay with the books team
// (as with ZATCA, db/migrations/0171, the Administrator sees numbers, not documents). Nothing here touches ZATCA.
import { useState } from 'react';
import { api, useApi } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { ErrorNote, Loading, errorText } from '../ui.tsx';

interface Row { id: string; name: string; country: string }
interface Settings { isOman: boolean; enabled: boolean; sellerUuid: string | null; peppolScheme: string | null; peppolId: string | null; startDate: string | null; mode: string; hasVatNumber: boolean }
interface TestRow { id: string; number: string; status: string; mode: string; lastError: string | null; messages: { code: string; text: string; severity: string }[]; createdAt: string }
interface Overview { settings: Settings; counts: Record<string, number>; usage: { month: string; mode: string; n: number }[]; tests: TestRow[] }

const STATUS: Record<string, Key> = { pending: 'om.s.pending', accepted: 'om.s.accepted', rejected: 'om.s.rejected', unreachable: 'om.s.unreachable' };

function useNote() {
  const { t, has } = useI18n();
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, ok: string, after?: () => void) => {
    setBusy(true); setMsg({});
    try { await fn(); setMsg({ ok }); after?.(); } catch (e) { setMsg({ bad: errorText(t, has, e) }); } finally { setBusy(false); }
  };
  const note = <>{msg.ok && <div className="notice" role="status">{msg.ok}</div>}{msg.bad && <div className="notice bad" role="alert">{msg.bad}</div>}</>;
  return { run, busy, note };
}

export function AdminOman() {
  const { t } = useI18n();
  const list = useApi<Row[]>('/api/admin/companies');
  if (list.error) return <ErrorNote error={list.error} onRetry={list.reload} />;
  if (!list.data) return <Loading />;
  const c = list.data[0];
  if (!c) return <div className="mut">{t('admin.noClientsYet')}</div>;
  return <OmanPanel companyId={c.id} />;
}

function OmanPanel({ companyId }: { companyId: string }) {
  const { t, lang } = useI18n();
  const d = useApi<Overview>(`/api/companies/${companyId}/oman`);
  const { run, busy, note } = useNote();
  const [f, setF] = useState<{ enabled: boolean; scheme: string; pid: string; start: string } | null>(null);
  if (d.error) return <ErrorNote error={d.error} onRetry={d.reload} />;
  if (!d.data) return <Loading />;
  const { settings: s, counts, usage, tests } = d.data;
  const cur = f ?? { enabled: s.enabled, scheme: s.peppolScheme ?? '', pid: s.peppolId ?? '', start: s.startDate ?? '' };
  const set = (p: Partial<typeof cur>) => setF({ ...cur, ...p });
  const base = `/api/companies/${companyId}/oman`;
  const when = (iso: string) => new Date(iso).toLocaleString(lang === 'ar' ? 'ar-OM-u-ca-gregory-nu-latn' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Muscat' });
  return (
    <div id="om-panel">
      <div className="notice" role="note" id="om-honest">{t('om.testOnly')}</div>
      <form className="card" id="om-settings" onSubmit={(e) => {
        e.preventDefault();
        void run(() => api(`${base}/settings`, { body: { enabled: cur.enabled, peppolScheme: cur.scheme || null, peppolId: cur.pid || null, startDate: cur.start || null } }), t('admin.saved'), () => { setF(null); d.reload(); });
      }}>
        <h2>{t('om.title')}</h2>
        <div className="small mut">{t('om.hint')}</div>
        {!s.isOman && <div className="notice warn" role="alert" style={{ marginTop: 8 }}>{t('om.notOman')}</div>}
        {s.isOman && !s.hasVatNumber && <div className="notice warn" role="alert" style={{ marginTop: 8 }}>{t('om.needVat')}</div>}
        {note}
        <div style={{ margin: '10px 0 4px' }}><label className="check"><input type="checkbox" id="om-enabled" checked={cur.enabled} disabled={!s.isOman} onChange={(e) => set({ enabled: e.target.checked })} />{t('om.on')}</label></div>
        <div className="grid2" style={{ marginTop: 8 }}>
          <label className="f">{t('om.scheme')}<input id="om-scheme" dir="ltr" value={cur.scheme} onChange={(e) => set({ scheme: e.target.value })} /></label>
          <label className="f">{t('om.pid')}<input id="om-pid" dir="ltr" value={cur.pid} onChange={(e) => set({ pid: e.target.value })} /></label>
          <label className="f">{t('om.start')}<input id="om-start" type="date" dir="ltr" value={cur.start} onChange={(e) => set({ start: e.target.value })} /><small className="mut">{t('om.startHint')}</small></label>
          <div className="f static"><span>{t('om.uuid')}</span><b dir="ltr" id="om-uuid">{s.sellerUuid ?? t('om.uuidNone')}</b><small className="mut">{t('om.uuidHint')}</small></div>
          <div className="f static"><span>{t('om.mode')}</span><b>{t('om.modeTest')}</b></div>
        </div>
        <div className="actions"><button className="b p" type="submit" id="om-save" disabled={busy || f === null || !s.isOman}>{t('save')}</button></div>
      </form>

      <div className="card" id="om-counts" style={{ marginTop: 12 }}>
        <h2>{t('om.counts')}</h2>
        <p className="small mut" style={{ marginTop: 0 }}>{t('om.countsHint')}</p>
        <div className="om-tiles">
          {(['accepted', 'pending', 'unreachable', 'rejected'] as const).map((k) => (
            <div key={k} className={`om-tile ${k}`}><b dir="ltr" id={`om-count-${k}`}>{counts[k] ?? 0}</b><span>{t(STATUS[k]!)}</span></div>
          ))}
        </div>
      </div>

      <div className="card" id="om-usage" style={{ marginTop: 12 }}>
        <h2>{t('om.usage')}</h2>
        <p className="small mut" style={{ marginTop: 0 }}>{t('om.usageHint')}</p>
        {usage.length === 0 ? <div className="mut">{t('om.usageNone')}</div> : (
          <div className="wrap"><table className="stack"><thead><tr><th>{t('om.month')}</th><th>{t('om.mode')}</th><th className="num">{t('om.accepted')}</th></tr></thead>
            <tbody>{usage.map((u) => <tr key={u.month + u.mode}><td data-label={t('om.month')} dir="ltr">{u.month}</td><td data-label={t('om.mode')}>{u.mode === 'test' ? t('om.modeTest') : u.mode}</td><td className="num" data-label={t('om.accepted')} dir="ltr">{u.n}</td></tr>)}</tbody></table></div>
        )}
      </div>

      <div className="card" id="om-tests" style={{ marginTop: 12 }}>
        <h2>{t('om.testTitle')}</h2>
        <p className="small mut" style={{ marginTop: 0 }}>{t('om.testHint')}</p>
        <div className="actions" style={{ marginBottom: 8 }}>
          <button className="b" id="om-test-send" type="button" disabled={busy || !s.enabled} onClick={() => void run(() => api(`${base}/test-invoice`, { method: 'POST' }), t('om.testSent'), d.reload)}>{t('om.testSend')}</button>
          {!s.enabled && <span className="small mut">{t('om.testNeedsOn')}</span>}
        </div>
        {tests.length === 0 ? <div className="mut">{t('om.testNone')}</div> : (
          <div className="wrap"><table className="stack"><thead><tr><th>{t('om.number')}</th><th>{t('om.when')}</th><th>{t('om.status')}</th><th>{t('om.answer')}</th></tr></thead>
            <tbody>{tests.map((r) => <tr key={r.id}><td data-label={t('om.number')} dir="ltr">{r.number}</td><td data-label={t('om.when')}>{when(r.createdAt)}</td>
              <td data-label={t('om.status')}><span className={`pill ${r.status === 'accepted' ? 'ok' : r.status === 'rejected' ? 'bad' : 'warn'}`}>{t(STATUS[r.status] ?? 'om.s.pending')}</span></td>
              <td data-label={t('om.answer')} className="small">{r.messages.filter((m) => m.severity !== 'info').map((m) => m.text).join(' ') || (r.status === 'accepted' ? t('om.answerOk') : '')}</td></tr>)}</tbody></table></div>
        )}
      </div>
    </div>
  );
}
