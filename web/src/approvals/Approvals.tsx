// Approvals: what waits for a decision (bills, supplier payments, credit notes, and employee claims), the history,
// and the rules (from which amount each needs approval). The sender never decides; approvers are the firm's
// partner or reviewer, or a client role with the approve right. Issuing or paying is refused until approved.
import { useState } from 'react';
import { CorrectionList, type Correction } from '../hrm/AttendanceClock.tsx';
import { accessTo } from '../../../src/books/modules.ts';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, useLocalName, type Key } from '../i18n.tsx';
import { fmt } from '../money.ts';
import { ConfirmBar, ErrorNote, Loading, errorText } from '../ui.tsx';
import { useGo } from '../sales/common.tsx';
import { VacationRequestsTable } from '../hrm/VacationRequests.tsx';

export interface ApprovalRequest {
  id: string; kind: 'bill' | 'payment' | 'credit_note'; status: 'pending' | 'approved' | 'rejected' | 'withdrawn' | 'done'; amount: string; note: string | null; reason: string | null;
  documentId: string | null; docNumber: string | null; docType: string | null; docDate: string | null; payment: { date?: string; method?: string; reference?: string } | null;
  paymentId: string | null; paymentNumber: string | null; contact: string; contactAr: string | null;
  requestedBy: string | null; requestedAt: string; decidedBy: string | null; decidedAt: string | null; doneAt: string | null; mine: boolean; canDecide: boolean; auto?: boolean; sentTo?: string | null;
}
interface Rule { kind: 'bill' | 'payment' | 'credit_note'; threshold: string; active: boolean; updatedBy: string | null; updatedAt: string | null; approvers?: { userId: string; name: string; canNow: boolean }[] }
interface Candidate { userId: string; name: string; title: string }
const TONE: Record<string, string> = { pending: 'warn', approved: 'good', rejected: 'bad', withdrawn: '', done: 'good' };

/** The rules for this company, and whether an amount of a kind needs approval. */
export function useApprovalRules(books: CompanyBooks) {
  const r = useApi<{ canEdit: boolean; rules: Rule[] }>(`/api/companies/${books.company.id}/approvals/rules`);
  const needs = (kind: Rule['kind'], gross: bigint) => {
    const rule = r.data?.rules.find((x) => x.kind === kind && x.active);
    if (!rule) return false;
    const [w, f = ''] = rule.threshold.split('.');
    return gross >= BigInt(w!) * 100n + BigInt((f + '00').slice(0, 2));
  };
  return { rules: r.data?.rules ?? [], needs, threshold: (kind: Rule['kind']) => r.data?.rules.find((x) => x.kind === kind && x.active)?.threshold ?? null };
}

/** Where the signed-in person's own requests go: their superior, nobody (approved at once at the top of the line), or nowhere yet (not placed). */
export function useApprovalRoute(books: CompanyBooks) {
  const { t } = useI18n();
  const r = useApi<{ hierarchy: boolean; placed: boolean; top: boolean; managerName: string | null; blocked: boolean }>(`/api/companies/${books.company.id}/approvals/route`);
  const x = r.data;
  const hint = !x || !x.hierarchy ? null : x.blocked ? t('apv.notInLine') : x.top ? t('apv.routeAuto') : x.managerName ? t('apv.routeTo', { name: x.managerName }) : null;
  return { blocked: Boolean(x?.blocked), hint };
}

export function Approvals({ books, sub }: { books: CompanyBooks; sub: string }) {
  if (sub === 'approval-rules') return <Rules books={books} />;
  return <RequestList books={books} history={sub === 'approval-history'} />;
}

function useActions(reload: () => void, onOk?: (msg: string) => void) {
  const { t, has } = useI18n();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true); setMsg({});
    try { await fn(); if (ok) { setMsg({ ok }); onOk?.(ok); } reload(); return true; } catch (e) { setMsg({ bad: errorText(t, has, e) }); return false; } finally { setBusy(false); }
  };
  const notes = <>{msg.ok && <div className="notice">{msg.ok}</div>}{msg.bad && <div className="notice bad" role="alert">{msg.bad}</div>}</>;
  const errors = msg.bad ? <div className="notice bad small" role="alert">{msg.bad}</div> : null;
  return { run, busy, notes, errors };
}

/** Approve, reject (with a reason), withdraw, and carry out once approved. Used in the list and on a draft. */
export function RequestActions({ books, r, reload, compact, onOk }: { books: CompanyBooks; r: ApprovalRequest; reload: () => void; compact?: boolean; onOk?: (msg: string) => void }) {
  const { t } = useI18n();
  const go = useGo(books.company.id);
  const [rejecting, setRejecting] = useState(false);
  const [confirmIssue, setConfirmIssue] = useState(false);
  // A credit note is an e-invoice document: on a live ZATCA device, issuing it reports it, so it is confirmed first.
  const zatcaDoc = r.status === 'approved' && r.kind !== 'payment' && r.kind !== 'bill' && Boolean(r.documentId);
  const zatca = useApi<{ mode: string }>(zatcaDoc ? `/api/companies/${books.company.id}/einvoicing/mode` : null);
  const [reason, setReason] = useState('');
  const { run, busy, notes, errors } = useActions(reload, onOk);
  const open = r.status === 'pending' || r.status === 'approved';
  return (
    <>
      {!compact && notes}
      <span className="actions" style={{ justifyContent: 'flex-end' }}>
        {r.status === 'pending' && r.canDecide && !rejecting && <>
          <button className="b small p" id={`appr-approve-${r.id}`} disabled={busy} onClick={() => void run(() => api(`/api/approvals/${r.id}/decide`, { body: { decision: 'approved' } }), t('apr.approved1'))}>{t('appr.approve')}</button>
          <button className="b small" disabled={busy} onClick={() => setRejecting(true)}>{t('appr.reject')}</button>
        </>}
        {r.status === 'approved' && r.kind !== 'payment' && books.canPost && r.documentId && <button className="b small p" id={`appr-issue-${r.id}`} disabled={busy}
          onClick={() => { if (zatca.data?.mode === 'live') setConfirmIssue(true); else void run(async () => { await api(`/api/documents/${r.documentId}/issue`, { body: {} }); }, t('apr.issued1')); }}>{t(r.kind === 'bill' ? 'apr.issueBill' : 'apr.issueCredit')}</button>}
        {r.status === 'approved' && r.kind === 'payment' && books.canPost && <button className="b small p" id={`appr-pay-${r.id}`} disabled={busy}
          onClick={() => void run(() => api(`/api/approvals/${r.id}/pay`, { body: {} }), t('apr.paid1'))}>{t('apr.pay')}</button>}
        {open && (r.mine || r.canDecide) && !rejecting && <button className="link small" disabled={busy} onClick={() => void run(() => api(`/api/approvals/${r.id}/withdraw`, { body: {} }), t('apr.withdrawn1'))}>{t('apr.withdraw')}</button>}
        {r.documentId && !compact && <button className="link small" onClick={() => go(r.kind === 'bill' ? 'Purchases' : 'Sales', r.kind === 'bill' ? 'bills' : 'credit-notes', r.documentId!)}>{t('apr.open')}</button>}
        {r.paymentId && <button className="link small" onClick={() => go('Purchases', 'payments-made', r.paymentId!)}>{r.paymentNumber}</button>}
      </span>
      {confirmIssue && <ConfirmBar message={t('zatca.confirmIssueShort')} busy={busy}
        onYes={() => { setConfirmIssue(false); void run(async () => { await api(`/api/documents/${r.documentId}/issue`, { body: {} }); }, t('apr.issued1')); }} onNo={() => setConfirmIssue(false)} />}
      {rejecting && (
        <div className="notice warn" style={{ marginTop: 6 }}>
          <label className="f">{t('appr.reason')}<textarea id="apr-reason" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
          <div className="actions" style={{ marginTop: 6 }}>
            <button className="b small p" disabled={busy || !reason.trim()} onClick={() => void run(() => api(`/api/approvals/${r.id}/decide`, { body: { decision: 'rejected', reason } }), t('apr.rejected1')).then((x) => x && setRejecting(false))}>{t('appr.reject')}</button>
            <button className="b small" onClick={() => setRejecting(false)}>{t('cancel')}</button>
          </div>
        </div>
      )}
      {compact && errors}
    </>
  );
}

function RequestList({ books, history }: { books: CompanyBooks; history: boolean }) {
  const { t } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const [status, setStatus] = useState('');
  const [done, setDone] = useState<string>();
  const list = useApi<ApprovalRequest[]>(`/api/companies/${books.company.id}/approvals?status=${history ? status : 'open'}`);
  const w = useApi<{ canApprove: boolean; toDecide: number; vacations?: number; claims: number; approvedToAction: number; corrections?: number }>(`/api/companies/${books.company.id}/approvals/waiting`);
  const hrm = (books.company.modules ?? []).includes('HRM') && accessTo(books.access?.permissions, 'HRM') !== 'none';
  const corr = useApi<Correction[]>(!history && hrm ? `/api/companies/${books.company.id}/hr/corrections?status=requested` : null);
  if (list.error) return <ErrorNote error={list.error} onRetry={list.reload} />;
  const reload = () => { list.reload(); w.reload(); corr.reload(); };
  return (
    <>
      {!history && <div className="grid">
        <div className={`card fig ${w.data?.toDecide ? 'warn' : ''}`}><small>{t('apr.toDecide')}</small><b>{w.data?.toDecide ?? '—'}</b><small>{t(w.data?.canApprove ? 'apr.toDecideSub' : 'apr.notApprover')}</small></div>
        <div className="card fig"><small>{t('apr.approvedToAction')}</small><b>{w.data?.approvedToAction ?? '—'}</b><small>{t('apr.approvedToActionSub')}</small></div>
        <button className="card fig tile" onClick={() => go('Expenses', 'approvals')}><small>{t('apr.claims')}</small><b>{w.data?.claims ?? '—'}</b><small>{t('apr.claimsSub')}</small></button>
        {hrm && <button className="card fig tile" onClick={() => go('HRM', 'attendance')}><small>{t('appr.attCorrections')}</small><b>{corr.data?.length ?? '—'}</b><small>{t('appr.attCorrectionsSub')}</small></button>}
      </div>}
      {!history && hrm && (corr.data?.length ?? 0) > 0 && <div className="card" id="apr-corrections">
        <h3>{t('appr.attCorrections')}</h3>
        <CorrectionList books={books} list={corr.data!} onChanged={(m) => { setDone(m); reload(); }} />
      </div>}
      {history && <div className="actions" style={{ marginBottom: 10 }}>
        <select aria-label={t('apr.status')} value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">{t('apr.all')}</option>{['pending', 'approved', 'done', 'rejected', 'withdrawn'].map((s) => <option key={s} value={s}>{t(`apr.s.${s}` as Key)}</option>)}</select>
      </div>}
      {done && <div className="notice" role="status">{done}</div>}
      {!history && (hrm || (w.data?.vacations ?? 0) > 0) && <VacationRequestsTable books={books} onlyOpen onChanged={reload} />}
      <div className="card">
        {!history && <div className="mut small" style={{ marginBottom: 8 }}>{t('apr.hint')}</div>}
        {!list.data ? <Loading /> : list.data.length === 0 ? <div className="mut">{t(history ? 'apr.noneHistory' : 'apr.none')}</div> : (
          <table className="stack"><tbody>{list.data.map((r) => (
            <tr key={r.id}>
              <td><b>{t(`apr.k.${r.kind}` as Key)}{r.docNumber ? ` · ${r.docNumber}` : ''}</b> <span className="small">{local(r.contact, r.contactAr)}</span>
                {r.note && <div className="small">{r.note}</div>}
                <div className="small mut">{t('apr.sentBy', { name: r.requestedBy ?? '', date: r.requestedAt.slice(0, 10) })}{r.status === 'pending' && r.sentTo ? ` · ${t('apv.sentTo', { name: r.sentTo })}` : ''}
                  {r.auto ? ` · ${t('apv.autoDone')}` : r.decidedBy ? ` · ${t('apr.decidedBy', { name: r.decidedBy, date: r.decidedAt!.slice(0, 10) })}` : ''}</div>
                {r.reason && <div className="small bad">{t('apr.reasonWas', { reason: r.reason })}</div>}</td>
              <td className="num" data-label={t('apr.amount')}><b className="ltr">{fmt(r.amount)}</b> <span className="mut small">{books.company.currency}</span></td>
              <td data-label={t('apr.status')}><span className={`badge ${TONE[r.status]}`}>{t(`apr.s.${r.status}` as Key)}</span></td>
              <td className="num"><RequestActions books={books} r={r} reload={reload} compact onOk={setDone} /></td>
            </tr>
          ))}</tbody></table>
        )}
      </div>
    </>
  );
}

function Rules({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const r = useApi<{ canEdit: boolean; rules: Rule[]; candidates?: Candidate[] }>(`/api/companies/${books.company.id}/approvals/rules`);
  const [edit, setEdit] = useState<Record<string, { threshold: string; active: boolean }>>({});
  const [who, setWho] = useState<Record<string, string[]>>({});   // the people being chosen to decide a kind, until saved
  const { run, busy, notes } = useActions(r.reload);
  if (r.error) return <ErrorNote error={r.error} onRetry={r.reload} />;
  if (!r.data) return <Loading />;
  const can = r.data.canEdit;
  return (
    <div className="card">
      <h2>{t('apr.rulesTitle')}</h2>
      <p className="mut small">{t('apr.rulesHint')}</p>
      {!can && <div className="notice small">{t('apr.rulesViewOnly')}</div>}
      {notes}
      <table className="stack"><tbody>{r.data.rules.map((x) => {
        const v = edit[x.kind] ?? { threshold: x.threshold, active: x.active };
        const set = (p: Partial<typeof v>) => setEdit({ ...edit, [x.kind]: { ...v, ...p } });
        return (
          <tr key={x.kind}>
            <td><label className="check-one"><input type="checkbox" id={`rule-${x.kind}`} disabled={!can} checked={v.active} onChange={(e) => set({ active: e.target.checked })} />
              <span>{t(`apr.rule.${x.kind}` as Key)}<div className="small mut">{t(`apr.ruleHint.${x.kind}` as Key)}</div></span></label></td>
            <td data-label={t('apr.from')}><label className="f" style={{ margin: 0 }}>{t('apr.from')}<input id={`rule-${x.kind}-amount`} className="num" dir="ltr" inputMode="decimal" disabled={!can || !v.active}
              value={v.threshold} onChange={(e) => set({ threshold: e.target.value })} /></label></td>
            <td className="small mut">{x.updatedBy ? t('apr.changedBy', { name: x.updatedBy, date: x.updatedAt!.slice(0, 10) }) : ''}</td>
            <td className="num">{can && edit[x.kind] && <button className="b small p" id={`rule-${x.kind}-save`} disabled={busy}
              onClick={() => void run(() => api(`/api/companies/${books.company.id}/approvals/rules`, { body: { kind: x.kind, threshold: v.threshold.replace(/,/g, ''), active: v.active } }), t('apr.ruleSaved'))
                .then((ok) => { if (ok) { const n = { ...edit }; delete n[x.kind]; setEdit(n); } })}>{t('save')}</button>}</td>
          </tr>
        );
      })}</tbody></table>
      <h3 style={{ marginTop: 18 }}>{t('apr.decidersTitle')}</h3>
      <p className="mut small">{t('apr.decidersHint')}</p>
      {r.data.rules.map((x) => {
        const saved = (x.approvers ?? []).map((a) => a.userId);
        const cur = who[x.kind] ?? saved;
        const none = (x.approvers ?? []).length > 0 && !(x.approvers ?? []).some((a) => a.canNow);
        const toggle = (id: string, on: boolean) => setWho({ ...who, [x.kind]: on ? [...new Set([...cur, id])] : cur.filter((y) => y !== id) });
        return (
          <div key={x.kind} id={`deciders-${x.kind}`} style={{ marginTop: 10 }}>
            <b className="small">{t(`apr.rule.${x.kind}` as Key)}</b>
            <div className="small mut">{cur.length ? t('apr.decidersNamed') : t('apr.decidersAnyone')}</div>
            <div className="chips">{(r.data!.candidates ?? []).map((c) => (
              <label key={c.userId} className="check-one" style={{ marginTop: 4 }}>
                <input type="checkbox" id={`decider-${x.kind}-${c.userId}`} disabled={!can} checked={cur.includes(c.userId)} onChange={(e) => toggle(c.userId, e.target.checked)} />{c.name} <span className="small mut">· {c.title}</span>
              </label>))}</div>
            {none && <div className="notice warn small" role="status">{t('apr.decidersFallback')}</div>}
            {can && who[x.kind] && <button className="b small p" id={`deciders-${x.kind}-save`} style={{ marginTop: 6 }} disabled={busy}
              onClick={() => void run(() => api(`/api/companies/${books.company.id}/approvals/rules`, { body: { kind: x.kind, threshold: x.threshold, active: x.active, approverIds: cur } }), t('apr.decidersSaved'))
                .then((ok) => { if (ok) { const n = { ...who }; delete n[x.kind]; setWho(n); } })}>{t('save')}</button>}
          </div>
        );
      })}
      {(books.company.modules ?? []).includes('HRM') && books.company.country === 'SA' && <VacationSteps books={books} />}
    </div>
  );
}

/** Who approves a vacation, step by step: the people chosen here, in this order. Only people who can approve may change it. */
function VacationSteps({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const r = useApi<{ canEdit: boolean; steps: { position: number; label: string; approvers: { userId: string; name: string }[] }[]; people: { userId: string; name: string; role: string }[] }>(`/api/companies/${books.company.id}/approvals/vacation-steps`);
  const [draft, setDraft] = useState<{ label: string; userIds: string[] }[]>();
  const { run, busy, notes } = useActions(r.reload);
  if (r.error) return <ErrorNote error={r.error} onRetry={r.reload} />;
  if (!r.data) return <Loading />;
  const can = r.data.canEdit;
  const steps = draft ?? r.data.steps.map((x) => ({ label: x.label, userIds: x.approvers.map((a) => a.userId) }));
  const set = (next: typeof steps) => setDraft(next);
  const toggle = (i: number, id: string, on: boolean) => set(steps.map((x, j) => (j === i ? { ...x, userIds: on ? [...new Set([...x.userIds, id])] : x.userIds.filter((u) => u !== id) } : x)));
  return (
    <div id="vacation-steps" style={{ marginTop: 18 }}>
      <h3>{t('apr.vacSteps')}</h3>
      <p className="mut small">{t('apr.vacStepsHint')}</p>
      {!can && <div className="notice small">{t('apr.rulesViewOnly')}</div>}
      {notes}
      {steps.length === 0 && <div className="notice small">{t('apr.vacNoSteps')}</div>}
      {steps.map((st, i) => (
        <div key={i} className="card inset" data-step={i + 1}>
          <div className="actions">
            <b>{i + 1}.</b>
            <label className="f" style={{ margin: 0, flex: 1 }}>{t('apr.vacStepLabel')}<input id={`vs-label-${i}`} disabled={!can} value={st.label} maxLength={60} onChange={(e) => set(steps.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} /></label>
            {can && <button type="button" className="b small" id={`vs-remove-${i}`} onClick={() => set(steps.filter((_, j) => j !== i))}>{t('apr.vacRemoveStep')}</button>}
          </div>
          <div className="small mut" style={{ marginTop: 6 }}>{t('apr.vacWho')}</div>
          <div className="chips">{r.data!.people.map((p) => (
            <label key={p.userId} className="check-one" style={{ marginTop: 4 }}><input type="checkbox" id={`vs-${i}-${p.userId}`} disabled={!can} checked={st.userIds.includes(p.userId)} onChange={(e) => toggle(i, p.userId, e.target.checked)} />{p.name}</label>
          ))}</div>
        </div>
      ))}
      {can && <div className="actions" style={{ marginTop: 8 }}>
        {steps.length < 5 && <button type="button" className="b" id="vs-add" onClick={() => set([...steps, { label: '', userIds: [] }])}>{t('apr.vacAddStep')}</button>}
        {draft && <button type="button" className="b p" id="vs-save" disabled={busy} onClick={() => void run(() => api(`/api/companies/${books.company.id}/approvals/vacation-steps`, { body: { steps: steps.map((x) => ({ label: x.label, userIds: x.userIds })) } }), t('apr.vacSaved')).then((ok) => { if (ok) setDraft(undefined); })}>{t('save')}</button>}
      </div>}
    </div>
  );
}

/** On a draft bill or credit note: its approval request, if any. */
export function ApprovalPanel({ books, documentId, reload }: { books: CompanyBooks; documentId: string; reload: () => void }) {
  const { t } = useI18n();
  const r = useApi<ApprovalRequest | null>(`/api/documents/${documentId}/approval`);
  if (!r.data || !['pending', 'approved', 'rejected'].includes(r.data.status)) return null;
  const x = r.data;
  return (
    <div className={`notice ${x.status === 'rejected' ? 'bad' : x.status === 'approved' ? '' : 'warn'}`} id="doc-approval">
      <div className="actions">
        <span><b>{t(`apr.s.${x.status}` as Key)}</b> · {t('apr.sentBy', { name: x.requestedBy ?? '', date: x.requestedAt.slice(0, 10) })}
          {x.status === 'pending' && x.sentTo && <> · {t('apv.sentTo', { name: x.sentTo })}</>}
          {x.auto ? <> · {t('apv.autoDone')}</> : x.decidedBy && <> · {t('apr.decidedBy', { name: x.decidedBy, date: x.decidedAt!.slice(0, 10) })}</>}</span>
        <span className="spacer" />
        <RequestActions books={books} r={x} reload={() => { r.reload(); reload(); }} compact />
      </div>
      {x.status === 'pending' && <div className="small">{t('apr.lockedHint')}</div>}
      {x.status === 'rejected' && <div className="small">{t('apr.reasonWas', { reason: x.reason ?? '' })} {t('apr.rejectedHint')}</div>}
    </div>
  );
}
