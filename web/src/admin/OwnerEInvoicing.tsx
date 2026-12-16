// Owner > E-invoicing: where every Saudi customer's ZATCA connection stands, and connecting a device on a customer's behalf.
// Statuses, counts and times only (never invoice numbers, customers or amounts). Connecting needs the customer to have switched it on
// (Sales > E-invoicing > "Let Nusuh Books connect you") and the one-time code from their own Fatoora account; every step is in their log.
import { useState, type FormEvent } from 'react';
import { api, useApi } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { ErrorNote, Loading, errorText } from '../ui.tsx';

type Attention = 'ok' | 'not_connected' | 'checks_failed' | 'cert_expired' | 'cert_soon' | 'rejected' | 'waiting';
interface Row { companyId: string; company: string; firm: string; enabled: boolean; environment: string | null; deviceStatus: string | null; certValidTo: string | null; certDaysLeft: number | null;
  accepted30d: number; rejected30d: number; pending: number; oldestPendingHours: number | null; lastError: string | null; lastSubmittedAt: string | null; supportUntil: string | null; attention: Attention }
interface Check { type: string; outcome: string; warnings: string[]; errors: string[] }
const TONE: Record<Attention, string> = { ok: 'good', not_connected: '', checks_failed: 'bad', cert_expired: 'bad', cert_soon: 'warn', rejected: 'bad', waiting: 'warn' };
const ENVS = ['sandbox', 'simulation', 'production'] as const;

function ConnectPanel({ row, onDone }: { row: Row; onDone: () => void }) {
  const { t, has } = useI18n();
  const [env, setEnv] = useState<(typeof ENVS)[number]>(row.environment && row.deviceStatus !== 'active' ? (row.environment as (typeof ENVS)[number]) : 'simulation');
  const [device, setDevice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  const [result, setResult] = useState<{ status: string; checks: Check[]; zatcaError?: string; advice?: string } | null>(null);
  const run = async (fn: () => Promise<void>) => { setBusy(true); setMsg({}); try { await fn(); } catch (e) { setMsg({ bad: errorText(t, has, e) }); } finally { setBusy(false); } };
  const connect = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const otp = String(new FormData(e.currentTarget).get('otp') ?? '').trim();
    void run(async () => {
      const r = await api<{ id: string }>(`/api/owner/einvoicing/${row.companyId}/connect`, { body: { environment: env, otp } });
      setDevice(r.id); setResult(null); setMsg({ ok: t('oz.connected') });
    });
  };
  const finish = () => void run(async () => {
    const r = await api<{ status: string; checks: Check[]; zatcaError?: string; advice?: string }>(`/api/owner/einvoicing/${row.companyId}/devices/${device}/finish`, { body: {} });
    setResult(r);
    if (r.status === 'active') { setMsg({ ok: t('oz.active') }); setDevice(null); onDone(); } else setMsg({ bad: t(`oz.finish.${r.status}` as Key) });
  });
  return (
    <div className="card" id="oz-connect" role="region" aria-label={t('oz.connectTitle', { name: row.company })}>
      <h3 style={{ marginTop: 0 }}>{t('oz.connectTitle', { name: row.company })}</h3>
      <p className="mut small">{t('oz.connectHint')}</p>
      {msg.ok && <div className="notice" id="oz-ok" role="status">{msg.ok}</div>}
      {msg.bad && <div className="notice bad" id="oz-bad" role="alert">{msg.bad}</div>}
      {!device ? (
        <form onSubmit={connect} className="grid2">
          <label className="f">{t('oz.env')}<select id="oz-env" value={env} onChange={(e) => setEnv(e.target.value as (typeof ENVS)[number])}>{ENVS.map((x) => <option key={x} value={x}>{t(`einv.env.${x}` as Key)}</option>)}</select></label>
          <label className="f">{t('oz.otp')}<input name="otp" id="oz-otp" inputMode="numeric" dir="ltr" maxLength={6} autoComplete="off" required aria-describedby="oz-otp-hint" /><span id="oz-otp-hint" className="mut small">{t('oz.otpHint')}</span></label>
          <div className="actions"><button className="b p" id="oz-connect-go" disabled={busy}>{t('oz.connectGo')}</button></div>
        </form>
      ) : (
        <div className="actions"><button className="b p" id="oz-finish" disabled={busy} onClick={finish}>{t('oz.finishGo')}</button><span className="mut small">{t('oz.finishHint')}</span></div>
      )}
      {result && result.status !== 'active' && (
        <div id="oz-checks">
          {result.zatcaError && <p className="bad small">{result.advice ?? result.zatcaError}</p>}
          <div className="wrap"><table className="stack"><thead><tr><th>{t('oz.checkType')}</th><th>{t('oz.checkResult')}</th></tr></thead>
            <tbody>{result.checks.map((c, i) => (<tr key={i}><td data-label={t('oz.checkType')} dir="ltr">{c.type}</td><td data-label={t('oz.checkResult')}>{c.outcome}{c.errors.length > 0 && <div className="bad small" dir="ltr">{c.errors.join(' | ')}</div>}</td></tr>))}</tbody></table></div>
        </div>)}
    </div>
  );
}

export function OwnerEInvoicing() {
  const { t } = useI18n();
  const b = useApi<Row[]>('/api/owner/einvoicing');
  const [onlyProblems, setOnlyProblems] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  if (b.error) return <div className="card" id="oz-board"><ErrorNote error={b.error} onRetry={b.reload} /></div>;
  if (!b.data) return <div className="card" id="oz-board"><Loading /></div>;
  const all = b.data;
  const problems = all.filter((r) => r.attention !== 'ok' && r.attention !== 'not_connected');
  const rows = onlyProblems ? problems : all;
  const opened = all.find((r) => r.companyId === open) ?? null;
  const when = (s: string | null) => (s ? s.slice(0, 16).replace('T', ' ') : '—');
  return (
    <>
      <div className="card" id="oz-board">
        <div className="actions"><h2 style={{ margin: 0 }}>{t('oz.title')}</h2><span className="spacer" />
          <label className="f" style={{ margin: 0 }}><span><input type="checkbox" id="oz-problems" checked={onlyProblems} onChange={(e) => setOnlyProblems(e.target.checked)} /> {t('oz.onlyProblems', { n: problems.length })}</span></label>
          <button className="b small" id="oz-refresh" onClick={b.reload}>{t('oz.refresh')}</button></div>
        <p className="mut small">{t('oz.hint')}</p>
        {rows.length === 0 ? <p className="mut" id="oz-none">{onlyProblems ? t('oz.noProblems') : t('oz.none')}</p> : (
          <div className="wrap"><table className="stack" id="oz-table"><thead><tr><th>{t('oz.company')}</th><th>{t('oz.status')}</th><th>{t('oz.device')}</th><th>{t('oz.cert')}</th><th>{t('oz.accepted')}</th><th>{t('oz.rejected')}</th><th>{t('oz.waiting')}</th><th>{t('oz.support')}</th><th></th></tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r.companyId} data-company={r.companyId} data-attention={r.attention}>
                <td data-label={t('oz.company')}>{r.company}<div className="mut small">{r.firm}</div>{r.lastError && <div className="bad small" dir="ltr">{r.lastError}</div>}</td>
                <td data-label={t('oz.status')}><span className={`badge ${TONE[r.attention]}`}>{t(`oz.att.${r.attention}` as Key)}</span></td>
                <td data-label={t('oz.device')}>{r.environment ? `${t(`einv.env.${r.environment}` as Key)} · ${t(`oz.dev.${r.deviceStatus}` as Key)}` : '—'}</td>
                <td data-label={t('oz.cert')} dir="ltr">{r.certDaysLeft === null ? '—' : r.certDaysLeft < 0 ? t('oz.certEnded') : t('oz.certDays', { n: r.certDaysLeft })}</td>
                <td data-label={t('oz.accepted')} dir="ltr">{r.accepted30d}</td>
                <td data-label={t('oz.rejected')} dir="ltr">{r.rejected30d}</td>
                <td data-label={t('oz.waiting')} dir="ltr">{r.pending}{r.oldestPendingHours !== null && r.pending > 0 ? ` · ${t('oz.hours', { n: r.oldestPendingHours })}` : ''}</td>
                <td data-label={t('oz.support')} dir="ltr">{r.supportUntil ? t('oz.supportOn', { when: when(r.supportUntil) }) : t('oz.supportOff')}</td>
                <td><button className="b small" disabled={!r.supportUntil} aria-describedby={r.supportUntil ? undefined : 'oz-ask'} onClick={() => setOpen(r.companyId === open ? null : r.companyId)}>{t('oz.connect')}</button></td>
              </tr>))}</tbody></table></div>)}
        <p className="mut small" id="oz-ask">{t('oz.ask')}</p>
        <p className="mut small">{t('oz.last', { n: all.filter((r) => r.lastSubmittedAt).length })}</p>
      </div>
      {opened && <ConnectPanel row={opened} onDone={b.reload} />}
    </>
  );
}
