// Sales > E-invoicing. Saudi Arabia: the seller's national address, connecting a device to ZATCA (Fatoora) with
// the one-time password, and every invoice's e-invoice: cleared, reported, waiting or rejected.
// prepared for the accredited service provider. The books team sets it up; everyone on the client can see it.
import { useState, type FormEvent } from 'react';
import { api, ApiError, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { fmt } from '../money.ts';
import { ErrorNote, Loading, errorText } from '../ui.tsx';
import { useGo } from './common.tsx';
import { SupportConnect } from './SupportConnect.tsx';
import { moduleForType, pageForType } from '../books/nav.ts';

interface Settings { enabled: boolean; street: string | null; buildingNumber: string | null; district: string | null; postalCode: string | null;
  zeroReasonCode: string; zeroReason: string; exemptReasonCode: string; exemptReason: string; oosReason: string }
interface Check { type: string; outcome: string; warnings: string[]; errors: string[] }
interface Device { id: string; environment: string; name: string; branch: string; invoiceTypes: string; status: string; checks: Check[]; icv: number; certValidTo: string | null;
  createdAt: string; activatedAt: string | null; createdBy: string | null; renewedAt?: string | null; certDaysLeft?: number | null }
interface Overview { country: 'SA'; vatStatus: string; settings: Settings; devices: Device[]; counts: Record<string, number>; productionAllowed?: boolean; certWarnDays?: number }
export interface EInvoiceRow { id: string; documentId: string; docType: string; number: string; issueDate: string; total: string; customer: string | null; scheme: 'zatca';
  kind: 'standard' | 'simplified'; icv: number | null; status: 'pending' | 'cleared' | 'reported' | 'rejected' | 'ready'; warnings: string[]; errors: string[]; attempts: number;
  submittedAt: string | null; printQr?: string | null }

export const STATUS_TONE: Record<string, string> = { cleared: 'good', reported: 'good', pending: 'warn', rejected: 'bad', ready: '' };

/** Saves an e-invoice's XML (the cleared one when ZATCA returned it). */
export async function downloadXml(id: string) {
  const f = await api<{ fileName: string; xml: string }>(`/api/einvoices/${id}/xml?json=1`);
  const url = URL.createObjectURL(new Blob([f.xml], { type: 'application/xml' }));
  const a = document.createElement('a'); a.href = url; a.download = f.fileName; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function EInvoicing({ books, adminView }: { books: CompanyBooks; adminView?: boolean }) {
  const { t } = useI18n();
  const o = useApi<Overview>(`/api/companies/${books.company.id}/einvoicing`);
  if (o.error) return <ErrorNote error={o.error} onRetry={o.reload} />;
  if (!o.data) return <Loading />;
  const d = o.data;
  if (d.vatStatus !== 'registered') return <div className="card"><h2>{t('einv.title')}</h2><p className="mut">{t('einv.notVat')}</p></div>;
  return <Saudi books={books} o={d} reload={o.reload} adminView={adminView} />;
}

function useRun(reload: () => void) {
  const { t, has } = useI18n();
  const [msg, setMsg] = useState<{ ok?: string; bad?: string; details?: string[] }>({});
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true); setMsg({});
    try { await fn(); if (ok) setMsg({ ok }); reload(); return true; } catch (e) { setMsg({ bad: errorText(t, has, e), details: (e as { details?: string[] }).details }); return false; } finally { setBusy(false); }
  };
  const setOk = (ok: string) => setMsg({ ok });
  const notes = <>{msg.ok && <div className="notice">{msg.ok}</div>}{msg.bad && <div className="notice bad" role="alert">{msg.bad}
    {msg.details?.length ? <div className="small" style={{ marginTop: 4 }}>
      {msg.details.map((x) => (has(`einv.f.${x}`) ? t(`einv.f.${x}` as Key) : has(x) ? t(x as Key) : x)).map((line, i) => <div key={i} className={i ? 'mut ltr' : ''}>{line}</div>)}</div> : null}</div>}</>;
  return { run, busy, notes, setMsg, setOk };
}

// ------------------------------------------------------------------ Saudi Arabia (ZATCA)
function Saudi({ books, o, reload, adminView }: { books: CompanyBooks; o: Overview; reload: () => void; adminView?: boolean }) {
  const { t } = useI18n();
  const active = o.devices.find((x) => x.status === 'active');
  const unfinished = o.devices.find((x) => ['compliance', 'checks_failed', 'checks_passed'].includes(x.status));
  const [setup, setSetup] = useState(!active);
  const [renewing, setRenewing] = useState(false);
  const [otp, setOtp] = useState('');
  const certSoon = active && active.certDaysLeft != null && active.certDaysLeft <= (o.certWarnDays ?? 30);
  // The certificate has run out with invoices still waiting: they cannot be sent until it is renewed (0057).
  const lockedOut = Boolean(active && active.certDaysLeft != null && active.certDaysLeft <= 0 && (o.counts.pending ?? 0) > 0);
  const { run, busy, notes, setOk: setRenewOk } = useRun(reload);
  const setRenewMsg = (n: number) => setRenewOk(n > 0 ? t('einv.renewedResigned', { n }) : t('einv.renewed'));
  const tile = (k: string, tone = '') => <div className={`card fig ${o.counts[k] && tone ? tone : ''}`}><small>{t(`einv.s.${k}` as Key)}</small><b>{o.counts[k] ?? 0}</b><small>{t(`einv.sub.${k}` as Key)}</small></div>;
  return (
    <>
      {!adminView && <div className="mut small" style={{ marginBottom: 10 }}>{t('einv.hintSA')}</div>}
      {!adminView && <SupportConnect books={books} />}
      {active ? (
        <div className="card">
          <div className="actions"><h2 style={{ margin: 0 }}>{t('einv.connected')}</h2><span className={`badge ${active.environment === 'production' ? 'good' : 'warn'}`}>{t(`einv.env.${active.environment}` as Key)}</span>
            <span className="spacer" />{books.canPost && !setup && <button className={`b small ${certSoon ? 'p' : ''}`} id="einv-renew" onClick={() => setRenewing(!renewing)}>{t('einv.renew')}</button>}
            {books.canPost && !setup && <button className="b small" onClick={() => setSetup(true)}>{t('einv.newDevice')}</button>}</div>
          {certSoon && <div className={`notice ${active.certDaysLeft! > 0 ? 'warn' : 'bad'}`} id="einv-cert-warning" style={{ marginTop: 8 }}>
            {active.certDaysLeft! > 0 ? t('einv.certSoon', { days: active.certDaysLeft!, date: active.certValidTo?.slice(0, 10) ?? '' }) : t('einv.certEnded', { date: active.certValidTo?.slice(0, 10) ?? '' })}</div>}
          <table className="mini"><tbody>
            <tr><td>{t('einv.device')}</td><td><b>{active.name}</b> · {active.branch}</td></tr>
            <tr><td>{t('einv.counter')}</td><td className="ltr">{active.icv}</td></tr>
            <tr><td>{t('einv.certUntil')}</td><td><span className="ltr">{active.certValidTo?.slice(0, 10) ?? '—'}</span>{active.certDaysLeft != null && active.certDaysLeft > 0 ? ` · ${t('einv.daysLeft', { days: active.certDaysLeft })}` : ''}
              {active.renewedAt ? <span className="small mut"> · {t('einv.renewedOn', { date: active.renewedAt.slice(0, 10) })}</span> : null}</td></tr>
            <tr><td>{t('einv.since')}</td><td className="ltr">{active.activatedAt?.slice(0, 10)} · {active.createdBy}</td></tr>
          </tbody></table>
          {active.environment !== 'production' && <div className="notice warn small" style={{ marginTop: 8 }}>{t('einv.testOnly')}</div>}
          {renewing && books.canPost && (
            <form id="einv-renew-form" style={{ marginTop: 10 }} onSubmit={(e) => {
              e.preventDefault();
              let done = 0;
              void run(async () => {
                const r = await api<{ resigned?: number }>(`/api/einvoicing/devices/${active.id}/renew`, { body: { otp } });
                done = r.resigned ?? 0; setOtp(''); setRenewing(false);
              }).then((okNow) => { if (okNow) setRenewMsg(done); });
            }}>
              <ol className="small" style={{ marginTop: 0 }}><li>{t('einv.renew1')}</li><li>{t('einv.renew2')}</li><li>{t('einv.renew3')}</li></ol>
              {/* Once the certificate has ended, ZATCA refuses the login, so whatever is waiting can never be sent
                  with the old certificate. Renewing signs those invoices again with the new one (0057). */}
              {lockedOut && <div className="notice warn small" id="einv-renew-stuck" style={{ marginBottom: 8 }}>{t('einv.renewStuck', { n: o.counts.pending ?? 0 })}</div>}
              <div className="small mut" style={{ marginBottom: 6 }}>{t('einv.noPassword')}</div>
              <div className="actions">
                <label className="f">{t('einv.otp')}<input id="einv-renew-otp" dir="ltr" inputMode="numeric" maxLength={6} value={otp} onChange={(e) => setOtp(e.target.value.replace(/\D/g, ''))} /></label>
                <button className="b p" id="einv-renew-go" disabled={busy || otp.length !== 6}>{busy ? t('einv.connecting') : t('einv.renewGo')}</button>
                <button type="button" className="b" onClick={() => setRenewing(false)}>{t('cancel')}</button>
              </div>
            </form>)}
        </div>
      ) : <div className="notice warn">{t('einv.notConnected')}</div>}
      {active && <div className="grid">{tile('pending', 'warn')}{tile('cleared')}{tile('reported')}{tile('rejected', 'over')}</div>}
      {notes}
      {setup && books.canPost && <SetupSaudi books={books} o={o} unfinished={unfinished} run={run} busy={busy} onDone={() => setSetup(false)} canCancel={Boolean(active)} />}
      {o.devices.length > 1 && (
        <div className="card"><h2>{t('einv.allDevices')}</h2>
          <table className="stack" id="einv-devices"><thead><tr><th>{t('einv.device')}</th><th>{t('einv.where')}</th><th>{t('einv.devStatus')}</th><th>{t('einv.counter')}</th><th>{t('einv.certUntil')}</th></tr></thead>
            <tbody>{o.devices.map((d) => (
              <tr key={d.id}><td data-label={t('einv.device')}><b>{d.name}</b> · {d.branch}</td><td data-label={t('einv.where')}>{t(`einv.env.${d.environment}` as Key)}</td>
                <td data-label={t('einv.devStatus')}><span className={`badge ${d.status === 'active' ? 'good' : d.status === 'checks_failed' ? 'bad' : d.status === 'retired' ? '' : 'warn'}`}>{t(`einv.dev.${d.status}` as Key)}</span></td>
                <td data-label={t('einv.counter')} className="ltr">{d.icv}</td><td data-label={t('einv.certUntil')} className="ltr">{d.certValidTo?.slice(0, 10) ?? '—'}</td></tr>))}</tbody></table>
        </div>)}
      {/* The company's Administrator sees the numbers, not the invoices: no test invoices and no invoice list here. */}
      {active?.environment === 'simulation' && !adminView && <TestInvoices books={books} />}
      {active && !adminView && <EInvoiceList books={books} reload={reload} />}
    </>
  );
}

// ------------------------------------------------------------------ test invoices (the simulation rehearsal)
// Signed with the company's own seller details and sent to ZATCA's Simulation, but never a document: nothing here reaches the books or any count.
interface TestRun { id: string; number: string; kind: string; docType: string; environment: string; outcome: string; httpStatus: number | null; warnings: string[]; errors: string[]; summary: string; createdAt: string; createdBy?: string | null }
const TEST_VAT = ['standard', 'zero', 'exempt', 'out_of_scope'] as const;
function TestInvoices({ books }: { books: CompanyBooks }) {
  const { t, has } = useI18n();
  const base = `/api/companies/${books.company.id}/einvoicing/test-invoices`;
  const log = useApi<TestRun[]>(base);
  const [f, setF] = useState({ kind: 'simplified', type: 'invoice', refersTo: '', reason: '', buyerName: 'Test buyer', buyerVatNumber: '399999999800003', buyerStreet: 'King Fahd Road',
    buyerBuilding: '1234', buyerDistrict: 'Al Olaya', buyerCity: 'Riyadh', buyerPostalCode: '12345' });
  const [lines, setLines] = useState([{ description: 'Test item', quantity: '1', unitPrice: '100.00', vatCode: 'standard' }]);
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<TestRun | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const set = (k: keyof typeof f, v: string) => setF((x) => ({ ...x, [k]: v }));
  const setLine = (i: number, k: 'description' | 'quantity' | 'unitPrice' | 'vatCode', v: string) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, [k]: v } : l)));
  const tone = (o: string) => (o === 'accepted' ? 'good' : o === 'rejected' ? 'bad' : 'warn');
  const send = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null); setRes(null);
    try { setRes(await api<TestRun>(base, { body: { ...f, lines } })); log.reload(); } catch (x) { setErr(errorText(t, has, x)); } finally { setBusy(false); }
  };
  const b2b = f.kind === 'standard', note = f.type !== 'invoice';
  return (
    <div className="card" id="einv-test">
      <h2 style={{ marginTop: 0 }}>{t('einvTest.title')}</h2>
      <p className="small mut">{t('einvTest.hint')}</p>
      <form onSubmit={(e) => void send(e)}>
        <div className="row">
          <label className="f">{t('einvTest.kind')}<select id="etest-kind" value={f.kind} onChange={(e) => set('kind', e.target.value)}>
            <option value="simplified">{t('einvTest.b2c')}</option><option value="standard">{t('einvTest.b2b')}</option></select></label>
          <label className="f">{t('einvTest.type')}<select id="etest-type" value={f.type} onChange={(e) => set('type', e.target.value)}>
            {(['invoice', 'credit_note', 'debit_note'] as const).map((x) => <option key={x} value={x}>{t(`einvTest.t.${x}` as Key)}</option>)}</select></label>
          {note && <label className="f">{t('einvTest.refersTo')}<input id="etest-refers" dir="ltr" maxLength={60} value={f.refersTo} onChange={(e) => set('refersTo', e.target.value)} /></label>}
          {note && <label className="f" style={{ flex: '2 1 200px' }}>{t('einvTest.reason')}<input id="etest-reason" maxLength={300} value={f.reason} onChange={(e) => set('reason', e.target.value)} /></label>}
        </div>
        {b2b && (
          <div className="row" id="etest-buyer">
            <label className="f" style={{ flex: '2 1 200px' }}>{t('einvTest.buyerName')}<input id="etest-buyer-name" maxLength={100} value={f.buyerName} onChange={(e) => set('buyerName', e.target.value)} /></label>
            <label className="f">{t('einvTest.buyerVat')}<input id="etest-buyer-vat" dir="ltr" inputMode="numeric" maxLength={15} value={f.buyerVatNumber} onChange={(e) => set('buyerVatNumber', e.target.value)} /></label>
            <label className="f" style={{ flex: '2 1 200px' }}>{t('einv.street')}<input id="etest-buyer-street" maxLength={100} value={f.buyerStreet} onChange={(e) => set('buyerStreet', e.target.value)} /></label>
            <label className="f">{t('einv.building')}<input id="etest-buyer-building" dir="ltr" inputMode="numeric" maxLength={4} value={f.buyerBuilding} onChange={(e) => set('buyerBuilding', e.target.value)} /></label>
            <label className="f">{t('einv.district')}<input id="etest-buyer-district" maxLength={100} value={f.buyerDistrict} onChange={(e) => set('buyerDistrict', e.target.value)} /></label>
            <label className="f">{t('einvTest.buyerCity')}<input id="etest-buyer-city" maxLength={100} value={f.buyerCity} onChange={(e) => set('buyerCity', e.target.value)} /></label>
            <label className="f">{t('einv.postal')}<input id="etest-buyer-postal" dir="ltr" inputMode="numeric" maxLength={5} value={f.buyerPostalCode} onChange={(e) => set('buyerPostalCode', e.target.value)} /></label>
          </div>)}
        <h3 style={{ marginBottom: 4 }}>{t('einvTest.lines')}</h3>
        {lines.map((l, i) => (
          <div className="row" key={i}>
            <label className="f" style={{ flex: '3 1 220px' }}>{t('einvTest.desc')}<input id={`etest-desc-${i}`} maxLength={200} value={l.description} onChange={(e) => setLine(i, 'description', e.target.value)} /></label>
            <label className="f">{t('einvTest.qty')}<input id={`etest-qty-${i}`} dir="ltr" inputMode="decimal" value={l.quantity} onChange={(e) => setLine(i, 'quantity', e.target.value)} /></label>
            <label className="f">{t('einvTest.price')}<input id={`etest-price-${i}`} dir="ltr" inputMode="decimal" value={l.unitPrice} onChange={(e) => setLine(i, 'unitPrice', e.target.value)} /></label>
            <label className="f">{t('einvTest.vat')}<select id={`etest-vat-${i}`} value={l.vatCode} onChange={(e) => setLine(i, 'vatCode', e.target.value)}>
              {TEST_VAT.map((c) => <option key={c} value={c}>{t(`einvTest.vat.${c}` as Key)}</option>)}</select></label>
            {lines.length > 1 && <button type="button" className="b small" onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>{t('einvTest.removeLine')}</button>}
          </div>))}
        <div className="actions" style={{ marginTop: 8 }}>
          {lines.length < 20 && <button type="button" className="b" id="etest-add" onClick={() => setLines((ls) => [...ls, { description: '', quantity: '1', unitPrice: '100.00', vatCode: 'standard' }])}>{t('einvTest.addLine')}</button>}
          <button className="b p" id="etest-send" disabled={busy}>{busy ? t('einvTest.sending') : t('einvTest.send')}</button>
        </div>
      </form>
      {err && <div className="notice bad" id="etest-error" role="alert" style={{ marginTop: 8 }}>{err}</div>}
      {res && (
        <div className={`notice ${res.outcome === 'accepted' ? '' : res.outcome === 'rejected' ? 'bad' : 'warn'}`} id="etest-result" style={{ marginTop: 8 }}>
          <b>{t('einvTest.result')}:</b> <span className={`badge ${tone(res.outcome)}`}>{t(`einvTest.o.${res.outcome}` as Key)}</span> <span className="ltr">{res.number}</span> · {res.summary}
          {res.errors.length > 0 && <div className="small"><b>{t('einvTest.errors')}</b><ul className="ltr" style={{ margin: '2px 0' }}>{res.errors.map((x, i) => <li key={i}>{x}</li>)}</ul></div>}
          {res.warnings.length > 0 && <div className="small"><b>{t('einvTest.warnings')}</b><ul className="ltr" style={{ margin: '2px 0' }}>{res.warnings.map((x, i) => <li key={i}>{x}</li>)}</ul></div>}
        </div>)}
      <h3 style={{ marginBottom: 4 }}>{t('einvTest.log')}</h3>
      {log.error ? <ErrorNote error={log.error} onRetry={log.reload} /> : !log.data ? <Loading /> : log.data.length === 0 ? <p className="mut small" id="etest-empty">{t('einvTest.empty')}</p> : (
        <table className="stack" id="etest-log"><thead><tr><th>{t('einvTest.col.number')}</th><th>{t('einvTest.col.what')}</th><th>{t('einvTest.col.answer')}</th><th>{t('einvTest.col.when')}</th><th>{t('einvTest.col.by')}</th></tr></thead>
          <tbody>{log.data.map((r) => (
            <tr key={r.id}><td data-label={t('einvTest.col.number')} className="ltr">{r.number}</td><td data-label={t('einvTest.col.what')}>{r.summary}</td>
              <td data-label={t('einvTest.col.answer')}><span className={`badge ${tone(r.outcome)}`}>{t(`einvTest.o.${r.outcome}` as Key)}</span>{r.errors[0] && <div className="small mut ltr">{r.errors[0]}</div>}</td>
              <td data-label={t('einvTest.col.when')} className="ltr">{r.createdAt.slice(0, 16)}</td><td data-label={t('einvTest.col.by')}>{r.createdBy ?? '—'}</td></tr>))}</tbody></table>)}
    </div>
  );
}

function SetupSaudi({ books, o, unfinished, run, busy, onDone, canCancel }: { books: CompanyBooks; o: Overview; unfinished?: Device; run: ReturnType<typeof useRun>['run']; busy: boolean;
  onDone: () => void; canCancel: boolean }) {
  const { t } = useI18n();
  const s = o.settings;
  const [addr, setAddr] = useState({ street: s.street ?? '', buildingNumber: s.buildingNumber ?? '', district: s.district ?? '', postalCode: s.postalCode ?? '' });
  const [reasons, setReasons] = useState({ zeroReasonCode: s.zeroReasonCode, zeroReason: s.zeroReason, exemptReasonCode: s.exemptReasonCode, exemptReason: s.exemptReason, oosReason: s.oosReason });
  const [more, setMore] = useState(false);
  const [conn, setConn] = useState({ environment: 'simulation', name: '', branch: '', otp: '' });
  const [sure, setSure] = useState(false);
  const prodOff = !o.productionAllowed;
  const [checks, setChecks] = useState<Check[] | null>(unfinished?.checks.length ? unfinished.checks : null);
  const addressDone = Boolean(s.street && s.buildingNumber && s.district && s.postalCode);
  const finish = async (id: string) => {
    const r = await api<{ status: string; checks: Check[]; zatcaError?: string; advice?: string }>(`/api/einvoicing/devices/${id}/finish`, { body: {} });
    setChecks(r.checks);
    if (r.status === 'active') onDone();
    else if (r.status === 'cert_mismatch') throw new ApiError(400, t('err.einvCertMismatch'), 'err.einvCertMismatch');
    else if (r.status === 'checks_failed') throw new ApiError(400, t('einv.checksFailed'), 'einv.checksFailed');
    else throw new ApiError(400, t('einv.prodPending'), 'einv.prodPending', [r.advice, r.zatcaError].filter(Boolean) as string[]);   // likely cause, then ZATCA's own words
  };
  const connect = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => { const { id } = await api<{ id: string }>(`/api/companies/${books.company.id}/einvoicing/devices`, { body: conn }); await finish(id); }, t('einv.connectedNow'));
  };
  return (
    <>
      <form className="card" onSubmit={(e) => { e.preventDefault(); void run(() => api(`/api/companies/${books.company.id}/einvoicing/settings`, { body: { ...s, ...addr, ...reasons } }), t('einv.saved')); }}>
        <h2>{t('einv.step1')}</h2>
        <div className="small mut" style={{ marginBottom: 8 }}>{t('einv.step1Hint')}</div>
        <div className="row">
          <label className="f" style={{ flex: '2 1 240px' }}>{t('einv.street')}<input id="einv-street" value={addr.street} onChange={(e) => setAddr({ ...addr, street: e.target.value })} /></label>
          <label className="f">{t('einv.building')}<input id="einv-building" dir="ltr" inputMode="numeric" maxLength={4} value={addr.buildingNumber} onChange={(e) => setAddr({ ...addr, buildingNumber: e.target.value.replace(/\D/g, '') })} /></label>
        </div>
        <div className="row">
          <label className="f">{t('einv.district')}<input id="einv-district" value={addr.district} onChange={(e) => setAddr({ ...addr, district: e.target.value })} /></label>
          <label className="f">{t('einv.city')}<input value={books.company.city ?? ''} disabled /></label>
          <label className="f">{t('einv.postal')}<input id="einv-postal" dir="ltr" inputMode="numeric" maxLength={5} value={addr.postalCode} onChange={(e) => setAddr({ ...addr, postalCode: e.target.value.replace(/\D/g, '') })} /></label>
        </div>
        <button type="button" className="link small" onClick={() => setMore(!more)}>{t(more ? 'einv.lessReasons' : 'einv.moreReasons')}</button>
        {more && <div style={{ marginTop: 8 }}>
          <div className="small mut" style={{ marginBottom: 6 }}>{t('einv.reasonsHint')}</div>
          <div className="row">
            <label className="f">{t('einv.zeroCode')}<input dir="ltr" value={reasons.zeroReasonCode} onChange={(e) => setReasons({ ...reasons, zeroReasonCode: e.target.value })} /></label>
            <label className="f" style={{ flex: '2 1 240px' }}>{t('einv.zeroText')}<input value={reasons.zeroReason} onChange={(e) => setReasons({ ...reasons, zeroReason: e.target.value })} /></label>
          </div>
          <div className="row">
            <label className="f">{t('einv.exemptCode')}<input dir="ltr" value={reasons.exemptReasonCode} onChange={(e) => setReasons({ ...reasons, exemptReasonCode: e.target.value })} /></label>
            <label className="f" style={{ flex: '2 1 240px' }}>{t('einv.exemptText')}<input value={reasons.exemptReason} onChange={(e) => setReasons({ ...reasons, exemptReason: e.target.value })} /></label>
          </div>
        </div>}
        <div className="actions" style={{ marginTop: 10 }}><button className="b p" id="einv-save-address" disabled={busy}>{t('save')}</button></div>
      </form>
      <form className={`card ${addressDone ? '' : 'mut'}`} onSubmit={connect}>
        <h2>{t('einv.step2')}</h2>
        <details className="small" style={{ marginBottom: 8 }}>
          <summary>{t('einv.ready')}</summary>
          {/* The "no password" reminder is not repeated here: it sits beside the code box below, always visible. */}
          <ul style={{ marginTop: 6 }}>{['vat', 'cr', 'address', 'group', 'portal'].map((k) => <li key={k}>{t(`einv.ready.${k}` as Key)}</li>)}</ul>
        </details>
        <ol className="small" style={{ marginTop: 0 }}><li>{t('einv.step2a')}</li><li>{t('einv.step2b')}</li><li>{t('einv.step2c')}</li></ol>
        {!addressDone && <div className="notice small">{t('einv.addressFirst')}</div>}
        <fieldset disabled={!addressDone || busy} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
          <div className="row">
            <label className="f" style={{ minWidth: 0, maxWidth: '100%' }}>{t('einv.where')}<select id="einv-env" style={{ width: '100%', minWidth: 0 }} value={conn.environment} onChange={(e) => setConn({ ...conn, environment: e.target.value })}>
              {['simulation', 'production'].map((x) => <option key={x} value={x} disabled={x === 'production' && prodOff}>{t(`einv.env.${x}` as Key)}{x === 'production' && prodOff ? ` (${t('einv.prodOffShort')})` : ''}</option>)}</select></label>
            <label className="f">{t('einv.deviceName')}<input id="einv-name" dir="ltr" placeholder={`EGS-${books.company.vatNumber ?? ''}`.slice(0, 30)} value={conn.name} onChange={(e) => setConn({ ...conn, name: e.target.value })} /></label>
            <label className="f">{t('einv.branch')}<input id="einv-branch" value={conn.branch} onChange={(e) => setConn({ ...conn, branch: e.target.value })} /></label>
          </div>
          <div className="small mut" style={{ marginBottom: 6 }}>{t(`einv.envHint.${conn.environment}` as Key)}</div>
          {conn.environment === 'production' && <div className="notice bad" id="einv-prod-warning" style={{ marginBottom: 8 }}>{t('einv.prodWarning')}
            <label className="check" style={{ display: 'block', marginTop: 6 }}><input type="checkbox" id="einv-prod-sure" checked={sure} onChange={(e) => setSure(e.target.checked)} /> {t('einv.prodSure')}</label></div>}
          <div className="small mut" style={{ marginBottom: 6 }}>{t('einv.noPassword')}</div>
          <div className="row">
            <label className="f">{t('einv.otp')}<input id="einv-otp" dir="ltr" inputMode="numeric" maxLength={6} placeholder="123456" value={conn.otp} onChange={(e) => setConn({ ...conn, otp: e.target.value.replace(/\D/g, '') })} /></label>
          </div>
          <div className="actions">
            <button className="b p" id="einv-connect" disabled={conn.otp.length !== 6 || (conn.environment === 'production' && !sure)}>{busy ? t('einv.connecting') : t('einv.connect')}</button>
            {unfinished && <button type="button" className="b" id="einv-finish" onClick={() => void run(() => finish(unfinished.id), t('einv.connectedNow'))}>{t('einv.finish')}</button>}
            {canCancel && <button type="button" className="b" onClick={onDone}>{t('cancel')}</button>}
          </div>
        </fieldset>
        {checks && <table className="mini" style={{ marginTop: 10 }}><tbody>{checks.map((c) => (
          <tr key={c.type}><td>{t(`einv.check.${c.type.replace(':', '.')}` as Key)}</td>
            <td><span className={`badge ${c.outcome === 'accepted' ? 'good' : 'bad'}`}>{t(`einv.outcome.${c.outcome}` as Key)}</span></td>
            <td className="small mut">{[...c.errors, ...c.warnings].join('; ')}</td></tr>))}</tbody></table>}
      </form>
    </>
  );
}

// ------------------------------------------------------------------ the list
function EInvoiceList({ books, reload }: { books: CompanyBooks; reload: () => void }) {
  const { t } = useI18n();
  const go = useGo(books.company.id);
  const [status, setStatus] = useState('');
  const list = useApi<EInvoiceRow[]>(`/api/companies/${books.company.id}/einvoices${status ? `?status=${status}` : ''}`);
  const { run, busy, notes } = useRun(() => { list.reload(); reload(); });
  const pending = (list.data ?? []).filter((x) => x.status === 'pending').length;
  return (
    <div className="card">
      <div className="actions" style={{ marginBottom: 8 }}>
        <h2 style={{ margin: 0 }}>{t('einv.list')}</h2><span className="spacer" />
        <select aria-label={t('einv.filter')} value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">{t('einv.all')}</option>{['pending', 'cleared', 'reported', 'rejected', 'ready'].map((s) => <option key={s} value={s}>{t(`einv.s.${s}` as Key)}</option>)}</select>
        {books.canPost && pending > 0 && <button className="b p" id="einv-send-pending" disabled={busy}
          onClick={() => void run(() => api(`/api/companies/${books.company.id}/einvoices/send-pending`, { body: {} }), t('einv.sentPending'))}>{t('einv.sendPending', { n: pending })}</button>}
      </div>
      {notes}
      {list.error && <ErrorNote error={list.error} onRetry={list.reload} />}
      {!list.data ? <Loading /> : list.data.length === 0 ? <div className="mut">{t('einv.none')}</div> : (
        <div className="wrap"><table className="stack"><thead><tr><th>{t('einv.invoice')}</th><th>{t('einv.kind')}</th><th className="num">{t('einv.total')}</th><th>{t('einv.status')}</th><th /></tr></thead>
          <tbody>{list.data.map((x) => (
            <tr key={x.id}>
              <td><button className="link" onClick={() => go(moduleForType(x.docType), pageForType(x.docType), x.documentId)}><b>{x.number}</b></button>
                <div className="small mut">{x.customer ?? ''} · {x.issueDate}{x.icv ? ` · ICV ${x.icv}` : ''}</div></td>
              <td data-label={t('einv.kind')}>{t(`einv.k.${x.kind}` as Key)}{x.docType === 'credit_note' && <div className="small mut">{t('doc.title.credit_note')}</div>}</td>
              <td className="num" data-label={t('einv.total')}>{fmt(x.total)}</td>
              <td data-label={t('einv.status')}><span className={`badge ${STATUS_TONE[x.status]}`}>{t(`einv.s.${x.status}` as Key)}</span>
                {[...x.errors, ...x.warnings].length > 0 && <div className="small mut" style={{ maxWidth: 320 }}>{[...x.errors, ...x.warnings].join('; ')}</div>}</td>
              <td className="num"><span className="actions" style={{ justifyContent: 'flex-end' }}>
                {books.canPost && x.status === 'pending' && <button className="b small p" disabled={busy} onClick={() => void run(() => api(`/api/einvoices/${x.id}/submit`, { body: {} }))}>{t('einv.sendNow')}</button>}
                {books.canPost && x.status === 'rejected' && <button className="b small" disabled={busy} onClick={() => void run(() => api(`/api/documents/${x.documentId}/einvoice/again`, { body: {} }), t('einv.preparedAgain'))}>{t('einv.again')}</button>}
                <button className="link small" onClick={() => void downloadXml(x.id)}>XML</button>
              </span></td>
            </tr>
          ))}</tbody></table></div>
      )}
    </div>
  );
}

/** On an invoice or credit note: its e-invoice status, the XML, and sending or preparing it again. */
export function EInvoiceStatus({ books, documentId, onChange }: { books: CompanyBooks; documentId: string; onChange?: () => void }) {
  const { t, has } = useI18n();
  const rows = useApi<(EInvoiceRow & { notCleared?: boolean; sentBeforeClearance?: boolean })[]>(`/api/documents/${documentId}/einvoice`);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [sent, setSent] = useState(false);
  const e = rows.data?.[0];
  if (!e) return null;
  const act = async (fn: () => Promise<unknown>) => { setBusy(true); setErr(undefined); try { await fn(); rows.reload(); onChange?.(); } catch (x) { setErr(errorText(t, has, x)); } finally { setBusy(false); } };
  return (
    <>
    <div className={`notice ${e.status === 'rejected' ? 'bad' : e.status === 'pending' ? 'warn' : ''} actions`} id="doc-einvoice">
      <span><b>ZATCA:</b> {e.notCleared ? <b id="doc-not-cleared">{t('einv.notClearedYet')}</b> : t(`einv.s.${e.status}` as Key)}{e.scheme === 'zatca' && <> · {t(`einv.k.${e.kind}` as Key)}</>}
        {[...e.errors, ...e.warnings].length > 0 && <span className="small"> · {[...e.errors, ...e.warnings].join('; ')}</span>}</span>
      <span className="spacer" />
      {books.canPost && e.status === 'pending' && <button className="b small p" disabled={busy} onClick={() => void act(() => api(`/api/einvoices/${e.id}/submit`, { body: {} }))}>{t('einv.sendNow')}</button>}
      {books.canPost && e.status === 'rejected' && <button className="b small" disabled={busy} onClick={() => void act(() => api(`/api/documents/${documentId}/einvoice/again`, { body: {} }))}>{t('einv.again')}</button>}
      <button className="b small" onClick={() => void downloadXml(e.id)}>XML</button>
      {err && <span className="bad small">{err}</span>}
      {e.notCleared && <div className="small" style={{ flexBasis: '100%' }}>{t('einv.notClearedHint')}</div>}
    </div>
    {e.sentBeforeClearance && (
      <div className="notice actions" id="doc-send-cleared">
        <span>{sent ? t('einv.sentCleared') : t('einv.clearedAfterSent')}</span><span className="spacer" />
        {books.canPost && !sent && <button className="b small p" disabled={busy} onClick={() => void act(async () => { await api(`/api/documents/${documentId}/email`, { body: {} }); setSent(true); })}>{t('einv.sendCleared')}</button>}
      </div>
    )}
    </>
  );
}
