// Ledger > Migration and go-live: the steps, the Migration Report, sign-off by a second person, and the lock on everything before the go-live date.
import { useState } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { fmt } from '../money.ts';
import { ErrorNote, Loading, errorText } from '../ui.tsx';
import { useGo } from '../sales/common.tsx';

interface Report { date: string; asOf: string; trial: { debit: string; credit: string; balanced: boolean };
  receivables: { ledger: string; customers: string; agrees: boolean }; payables: { ledger: string; suppliers: string; agrees: boolean };
  counts: { accounts: number; customers: number; suppliers: number; items: number; openInvoices: number; openBills: number; openingEntries: number };
  banks?: { code: string; name: string; statement: string; ledger: string }[];
  reference?: { provided: boolean; differences: { code: string; name: string; ledger: string; reference: string }[] };
  problems: string[]; ok: boolean }
interface Status { state: 'not_started' | 'migrating' | 'submitted' | 'live'; goLiveDate: string | null; targetDate: string | null; daysLeft: number | null;
  signedAt: string | null; returnedNote: string | null; steps: Step[]; progress: { done: number; total: number }; complete: boolean; report: Report | null }
interface Step { key: string; phase: string; kind: 'auto' | 'manual'; who: 'accountant' | 'client' | 'reviewer'; optional?: boolean; canSkip?: boolean; skipped?: boolean; done: boolean; doneAt?: string | null; where: [string, string] | null }

export function GoLive({ books }: { books: CompanyBooks }) {
  const { t, has } = useI18n();
  const go = useGo(books.company.id);
  const base = `/api/companies/${books.company.id}/go-live`;
  const st = useApi<Status>(base);
  const [date, setDate] = useState(''), [target, setTarget] = useState('');
  const [note, setNote] = useState(''), [sure, setSure] = useState(false), [returning, setReturning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok?: Key; bad?: string }>({});
  const run = async (path: string, body: unknown, ok: Key) => {
    setBusy(true); setMsg({});
    try { await api(`${base}/${path}`, { body }); setMsg({ ok }); setSure(false); setReturning(false); setNote(''); st.reload(); }
    catch (e) { setMsg({ bad: errorText(t, has, e) }); } finally { setBusy(false); }
  };
  const tick = (key: string, done: boolean) => run('tick', { key, done }, 'golive.saved');
  if (st.error) return <ErrorNote error={st.error} onRetry={st.reload} />;
  if (!st.data) return <Loading />;
  const s = st.data, canSign = Boolean(books.review?.canSignOff);
  const r = s.report;
  const left = s.daysLeft === null ? null : s.daysLeft > 1 ? t('golive.daysLeft', { n: s.daysLeft }) : s.daysLeft === 1 ? t('golive.dayLeft') : s.daysLeft === 0 ? t('golive.targetToday') : t('golive.targetPassed');
  return (
    <>
      <p className="mut small">{t('golive.intro')}</p>
      {msg.ok && <div className="notice" role="status" id="golive-msg">{t(msg.ok)}</div>}
      {msg.bad && <div className="notice bad" role="alert">{msg.bad}</div>}

      {(s.state === 'not_started' || s.state === 'migrating') && books.canPost && (
        <div className="card" id="golive-plan">
          <h3>{t('golive.startTitle')}</h3>
          <div className="row">
            <label className="f">{t('golive.date')}<input type="date" id="golive-date" value={date || s.goLiveDate || ''} onChange={(e) => setDate(e.target.value)} /></label>
            <label className="f">{t('golive.target')}<input type="date" id="golive-target" value={target || s.targetDate || ''} onChange={(e) => setTarget(e.target.value)} /></label>
          </div>
          <p className="mut small">{t('golive.dateHint')} {t('golive.targetHint')}</p>
          <button className="b p" id="golive-start" disabled={busy || !(date || s.goLiveDate)}
            onClick={() => run('start', { goLiveDate: date || s.goLiveDate, targetDate: target || s.targetDate || null }, 'golive.saved')}>
            {s.state === 'not_started' ? t('golive.start') : t('golive.save')}</button>
        </div>
      )}

      {s.state !== 'not_started' && (
        <div className="card" id="golive-status">
          <div className="actions"><h3 style={{ margin: 0 }}>{t(`golive.state.${s.state}` as Key)}</h3>
            {s.goLiveDate && <span className="badge ltr">{t('golive.goLiveOn', { date: s.goLiveDate })}</span>}</div>
          {left && <p className="small" id="golive-left">{left}</p>}
          {s.state === 'live' && s.signedAt && s.goLiveDate && <p className="small">{t('golive.liveOn', { date: s.signedAt.slice(0, 10), from: s.goLiveDate })}</p>}
          {s.returnedNote && s.state === 'migrating' && <div className="notice warn small">{t('golive.returnedNote', { note: s.returnedNote })}</div>}
          <h4>{t('golive.steps')} <span className="badge" id="golive-progress">{t('golive.progress', { done: s.progress.done, total: s.progress.total })}</span></h4>
          <div className="mut small" aria-hidden><progress value={s.progress.done} max={s.progress.total} style={{ width: '100%' }} /></div>
          {s.complete && <div className="notice good small" id="golive-complete">{t('golive.complete')}</div>}
          <div id="golive-steps">
            {[...new Set(s.steps.map((x) => x.phase))].map((ph) => (
              <div key={ph} className="phase" data-phase={ph}>
                <h5>{t(`golive.phase.${ph}` as Key)}</h5>
                <ol className="steps">
                  {s.steps.filter((x) => x.phase === ph).map((x) => (
                    <li key={x.key} className={x.done ? 'done' : ''} data-step={x.key}>
                      {x.kind === 'manual' && s.state !== 'submitted'
                        ? <label><input type="checkbox" checked={x.done} onChange={(e) => void tick(x.key, e.target.checked)} /> <b>{t(`golive.step.${x.key}` as Key)}</b></label>
                        : <><span aria-hidden>{x.done ? '☑' : '☐'}</span> <b>{t(`golive.step.${x.key}` as Key)}</b></>}
                      {' '}<span className={`badge ${x.done ? 'good' : 'warn'}`}>{x.done ? t('golive.done') : x.optional ? t('golive.optional') : t('golive.todo')}</span>
                      <span className="badge">{t(`golive.who.${x.who}` as Key)}</span>
                      <div className="mut small">{t(`golive.step.${x.key}.hint` as Key)}</div>
                      {x.done && x.doneAt && <div className="mut small">{t('golive.tickedOn', { date: x.doneAt.slice(0, 10) })}</div>}
                      {x.canSkip && s.state === 'migrating' && (x.skipped
                        ? <button className="link" id={`golive-has-${x.key}`} onClick={() => void tick(`no_${x.key}`, false)}>{t('golive.hasData')}</button>
                        : !x.done && <button className="b" id={`golive-none-${x.key}`} onClick={() => void tick(`no_${x.key}`, true)}>{t('golive.noData')}</button>)}
                      {x.skipped && <div className="mut small" id={`golive-skipped-${x.key}`}>{t('golive.skipped')}</div>}
                      {x.where && s.state === 'migrating' && <button className="link" onClick={() => go(x.where![0], x.where![1])}>{t('golive.open')}</button>}
                    </li>
                  ))}
                </ol>
              </div>
            ))}
          </div>
        </div>
      )}

      {r && s.state !== 'not_started' && (
        <div className="card" id="golive-report">
          <h3>{t('golive.rep.title')}</h3>
          <p className="mut small">{t('golive.rep.asOf', { date: r.asOf })}</p>
          <div className="grid">
            <div className={`card fig ${r.trial.balanced ? '' : 'warn'}`}><small>{t('golive.rep.trial')}</small><b className="ltr">{fmt(r.trial.debit)}</b>
              <small>{t('golive.rep.credit')}: <span className="ltr">{fmt(r.trial.credit)}</span></small><small>{t('golive.rep.balanced')}</small></div>
            <div className={`card fig ${r.receivables.agrees ? '' : 'warn'}`}><small>{t('golive.rep.receivables')}</small>
              <b className="ltr">{fmt(r.receivables.ledger)}</b><small>{t('golive.rep.customers')}: <span className="ltr">{fmt(r.receivables.customers)}</span></small>
              <small>{r.receivables.agrees ? t('golive.rep.agree') : t('golive.rep.differ')}</small></div>
            <div className={`card fig ${r.payables.agrees ? '' : 'warn'}`}><small>{t('golive.rep.payables')}</small>
              <b className="ltr">{fmt(r.payables.ledger)}</b><small>{t('golive.rep.suppliers')}: <span className="ltr">{fmt(r.payables.suppliers)}</span></small>
              <small>{r.payables.agrees ? t('golive.rep.agree') : t('golive.rep.differ')}</small></div>
          </div>
          <h4>{t('golive.rep.brought')}</h4>
          <table className="mini"><tbody>
            {([['accounts', r.counts.accounts], ['customersN', r.counts.customers], ['suppliersN', r.counts.suppliers], ['items', r.counts.items],
              ['openInvoices', r.counts.openInvoices], ['openBills', r.counts.openBills], ['entries', r.counts.openingEntries]] as [string, number][]).map(([k, n]) => (
              <tr key={k}><td>{t(`golive.rep.${k}` as Key)}</td><td className="num ltr">{n}</td></tr>))}
          </tbody></table>
          {!!r.banks?.length && (
            <div id="golive-banks"><h4>{t('golive.rep.bankTitle')}</h4>
              <table className="mini"><thead><tr><th></th><th className="num">{t('golive.rep.bankStatement')}</th><th className="num">{t('golive.rep.refLedger')}</th></tr></thead><tbody>
                {r.banks.map((d) => (<tr key={d.code}><td><span className="ltr">{d.code}</span> {d.name}</td><td className="num ltr">{fmt(d.statement)}</td><td className="num ltr">{fmt(d.ledger)}</td></tr>))}
              </tbody></table></div>)}
          {r.reference?.provided && (r.reference.differences.length ? (
            <div id="golive-reference"><h4>{t('golive.rep.refTitle')}</h4>
              <table className="mini"><thead><tr><th></th><th className="num">{t('golive.rep.refLedger')}</th><th className="num">{t('golive.rep.refOld')}</th></tr></thead><tbody>
                {r.reference.differences.slice(0, 200).map((d) => (
                  <tr key={d.code}><td><span className="ltr">{d.code}</span> {d.name}</td><td className="num ltr">{fmt(d.ledger)}</td><td className="num ltr">{fmt(d.reference)}</td></tr>))}
              </tbody></table></div>
          ) : <div className="notice" id="golive-reference-ok">{t('golive.rep.refOk')}</div>)}
          {r.ok ? <div className="notice" id="golive-ready">{t('golive.rep.ready')}</div> : (
            <div className="notice warn" id="golive-problems"><b>{t('golive.rep.notReady')}</b><ul>{r.problems.map((p) => <li key={p}>{t(p as Key)}</li>)}</ul></div>)}
        </div>
      )}

      {s.state === 'migrating' && books.canPost && r && (
        <button className="b p" id="golive-submit" disabled={busy || !r.ok} onClick={() => run('submit', {}, 'golive.submitted')}>{t('golive.submit')}</button>
      )}

      {s.state === 'submitted' && (
        <div className="card" id="golive-signoff">
          <p>{t('golive.waiting')}</p>
          {canSign ? (
            <>
              <label className="check"><input type="checkbox" id="golive-sure" checked={sure} onChange={(e) => setSure(e.target.checked)} /> {t('golive.approveSure', { date: s.goLiveDate ?? '' })}</label>
              <div className="actions">
                <button className="b p" id="golive-approve" disabled={busy || !sure} onClick={() => run('approve', {}, 'golive.approved')}>{t('golive.approve')}</button>
                <button className="b" id="golive-return" onClick={() => setReturning(!returning)}>{t('golive.return')}</button>
              </div>
              {returning && (
                <div style={{ marginTop: 8 }}>
                  <label>{t('golive.returnNote')}<textarea id="golive-note" value={note} onChange={(e) => setNote(e.target.value)} /></label>
                  <button className="b" id="golive-return-go" disabled={busy || !note.trim()} onClick={() => run('return', { note }, 'golive.returned')}>{t('golive.return')}</button>
                </div>)}
            </>
          ) : <p className="mut small">{t('golive.needsRole')}</p>}
        </div>
      )}
    </>
  );
}
