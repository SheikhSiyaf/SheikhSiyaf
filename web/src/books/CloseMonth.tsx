// Journal > Close month: the accountant answers the month-end questions and closes the month (db/migrations/0143_month_closing.sql).
// The system shows what it found for each question (the review checklist's checks); closing locks the month for anything dated in it.
import { useState } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { today } from '../router.ts';
import { ConfirmBar, ErrorNote, Loading, errorText } from '../ui.tsx';
import { PrepaidRelease } from './PrepaidRelease.tsx';

interface Answer { key: string; answer: 'yes' | 'no' | 'na'; note?: string | null; found?: boolean | null }
interface Closing { id: string; answers: Answer[]; note: string | null; closedBy: string | null; closedAt: string; reopenedBy: string | null; reopenedAt: string | null; reopenReason: string | null }
interface Overview {
  periodEnd: string; ended: boolean; locked: boolean; canClose: boolean; yearClosed: boolean; signedOff: boolean;
  questions: { key: string; found: boolean | null }[]; closing: Closing | null; history: Closing[];
  months: { id: string; periodEnd: string; closedBy: string | null; closedAt: string; reopened: boolean }[];
}
const monthEndOf = (ym: string) => { const [y, m] = ym.split('-').map(Number) as [number, number]; return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
const lastMonthEnd = () => { const d = new Date(`${today().slice(0, 7)}-01T00:00:00Z`); d.setUTCDate(0); return d.toISOString().slice(0, 10); };

export function CloseMonth({ books, onChanged }: { books: CompanyBooks; onChanged: () => void }) {
  const { t, lang, has } = useI18n();
  const [pe, setPe] = useState(lastMonthEnd());
  const [answers, setAnswers] = useState<Record<string, { answer?: 'yes' | 'no' | 'na'; note: string }>>({});
  const [note, setNote] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [reopening, setReopening] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const ov = useApi<Overview>(`/api/companies/${books.company.id}/month-close?month=${pe}`);
  const monthName = (d: string) => new Date(`${d.slice(0, 7)}-01T00:00:00Z`).toLocaleDateString(lang === 'ar' ? 'ar-SA-u-ca-gregory-nu-latn' : 'en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const day = (iso: string) => iso.slice(0, 10);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true); setError(undefined);
    try { await fn(); setConfirm(false); setReopening(null); setReason(''); setAnswers({}); setNote(''); ov.reload(); onChanged(); }
    catch (e) { setError(e); } finally { setBusy(false); }
  };
  if (!ov.data) return ov.error ? <ErrorNote error={ov.error} /> : <Loading />;
  const o = ov.data;
  const closing = o.closing;
  const complete = o.questions.every((q) => { const a = answers[q.key]; return a?.answer && (a.answer !== 'no' || a.note.trim()); });
  const close = () => run(() => api(`/api/companies/${books.company.id}/month-close`, { body: {
    month: pe, note, answers: o.questions.map((q) => ({ key: q.key, answer: answers[q.key]!.answer, note: answers[q.key]!.note.trim() || null })) } }));
  const foundText = (f: boolean | null) => (f === null ? t('mc.found.unknown') : f ? t('mc.found.ok') : t('mc.found.open'));

  return (
    <div className="card" id="close-month">
      <h2>{t('mc.title')}</h2>
      <div className="mut small" style={{ marginBottom: 10 }}>{t('mc.hint')}</div>
      <label className="f" style={{ maxWidth: 240 }}>{t('mc.month')}
        <input id="mc-month" type="month" value={pe.slice(0, 7)} max={today().slice(0, 7)} onChange={(e) => e.target.value && setPe(monthEndOf(e.target.value))} />
      </label>
      {error !== undefined && <div className="notice bad" role="alert">{errorText(t, has, error)}</div>}
      {!closing && <PrepaidRelease books={books} periodEnd={pe} onChanged={() => { ov.reload(); onChanged(); }} />}

      {closing ? (
        <div id="mc-closed">
          <div className="notice good" role="status">
            <b>{t('mc.locked')}</b> {t('mc.closedBy', { name: closing.closedBy ?? '', date: day(closing.closedAt) })}
          </div>
          {o.signedOff && <div className="notice warn">{t('mc.signedOff')}</div>}
          <ul className="plain" style={{ margin: '10px 0' }}>
            {closing.answers.map((a) => (
              <li key={a.key}><b>{t(`mc.q.${a.key}` as Key)}</b> · <span className={`badge ${a.answer === 'no' ? 'warn' : 'good'}`}>{t(`mc.${a.answer}` as Key)}</span>
                {a.note && <span className="mut small"> · {a.note}</span>}</li>
            ))}
          </ul>
          {closing.note && <div className="small mut" style={{ marginBottom: 8 }}>{closing.note}</div>}
          {o.canClose && (reopening === closing.id ? (
            <>
              <label className="f">{t('mc.reopenWhy')}<input id="mc-reopen-reason" value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} /></label>
              <ConfirmBar busy={busy || !reason.trim()} message={t('mc.reopenConfirm', { month: monthName(pe) })} onNo={() => setReopening(null)}
                onYes={() => void run(() => api(`/api/month-closings/${closing.id}/reopen`, { body: { reason } }))} />
            </>
          ) : <button className="b" id="mc-reopen" onClick={() => setReopening(closing.id)}>{t('mc.reopen')}</button>)}
        </div>
      ) : !o.ended ? (
        <div className="notice warn" id="mc-not-ended">{t('mc.notEnded')}</div>
      ) : o.yearClosed ? (
        <div className="notice warn">{t('mc.yearClosed')}</div>
      ) : !o.canClose ? (
        <div className="notice warn">{t('mc.viewOnly')}</div>
      ) : (
        <div id="mc-questions">
          {o.questions.map((q) => {
            const a = answers[q.key] ?? { note: '' };
            const set = (patch: Partial<typeof a>) => setAnswers({ ...answers, [q.key]: { ...a, ...patch } });
            return (
              <fieldset key={q.key} className="mc-q" id={`mc-q-${q.key}`} style={{ margin: '12px 0', padding: '10px 12px', border: '1px solid var(--line)', borderRadius: 12 }}>
                <legend><b>{t(`mc.q.${q.key}` as Key)}</b></legend>
                <div className={`small ${q.found === false ? 'bad' : 'mut'}`}>{foundText(q.found)}</div>
                <div className="actions" role="radiogroup" aria-label={t(`mc.q.${q.key}` as Key)}>
                  {(['yes', 'no', 'na'] as const).map((v) => (
                    <label key={v} className="chk"><input type="radio" name={`mc-${q.key}`} id={`mc-${q.key}-${v}`} checked={a.answer === v} onChange={() => set({ answer: v })} /> {t(`mc.${v}` as Key)}</label>
                  ))}
                </div>
                {a.answer === 'yes' && q.found === false && <div className="notice warn small">{t('mc.warnYes')}</div>}
                {a.answer === 'no' && (
                  <label className="f">{t('mc.whyNo')}<input id={`mc-why-${q.key}`} value={a.note} maxLength={300} onChange={(e) => set({ note: e.target.value })} aria-required="true" /></label>
                )}
              </fieldset>
            );
          })}
          <label className="f">{t('mc.note')}<input id="mc-note" value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} /></label>
          {confirm
            ? <ConfirmBar busy={busy} message={t('mc.confirm', { month: monthName(pe) })} onNo={() => setConfirm(false)} onYes={() => void close()} />
            : <button className="b p" id="mc-close" disabled={busy || !complete} onClick={() => setConfirm(true)}>{t('mc.close')}</button>}
        </div>
      )}

      {o.months.length > 0 && (
        <div style={{ marginTop: 16 }}>
          <h3>{t('mc.history')}</h3>
          <div className="wrap"><table><tbody>
            {o.months.map((m) => (
              <tr key={m.id}><td>{monthName(m.periodEnd)}</td><td>{m.closedBy ?? ''}</td><td className="ltr">{day(m.closedAt)}</td>
                <td>{m.reopened ? <span className="badge warn">{t('mc.reopened')}</span> : <span className="badge good">{t('journal.locked')}</span>}</td></tr>
            ))}
          </tbody></table></div>
          {o.history.filter((h) => h.reopenedAt).map((h) => (
            <div key={h.id} className="small mut">{t('mc.reopenedBy', { name: h.reopenedBy ?? '', date: day(h.reopenedAt!), reason: h.reopenReason ?? '' })}</div>
          ))}
        </div>
      )}
    </div>
  );
}
