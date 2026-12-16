// Settings > Audit log: who issued, voided or changed what, and when, in plain words and never with amounts.
// The server decides who may open it (the Administrator and the titles with Reports access).
import { useEffect, useState } from 'react';
import { api, type CompanyBooks } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { Loading, errorText } from '../ui.tsx';

interface Ev { id: string; at: string; userId: string | null; userName: string | null; kind: string; action: string; subject: string; number: string | null; party: string | null; detail: string | null }
interface Page { events: Ev[]; next: string | null; people: { id: string; name: string }[] }
const KINDS = ['documents', 'payments', 'journals', 'periods', 'approvals', 'stock', 'access', 'einvoicing'];
const ACTIONS = ['created', 'issued', 'voided', 'deleted', 'posted', 'reversed', 'locked', 'unlocked', 'approved', 'rejected', 'added', 'removed', 'changed'];

export function AuditLog({ books }: { books: CompanyBooks }) {
  const { t, has } = useI18n();
  const [f, setF] = useState({ from: '', to: '', user: '', kind: '', action: '' });
  const [events, setEvents] = useState<Ev[] | null>(null);
  const [people, setPeople] = useState<Page['people']>([]);
  const [next, setNext] = useState<string | null>(null);
  const [err, setErr] = useState<string>();
  const [busy, setBusy] = useState(false);

  const load = async (before?: string) => {
    setBusy(true); setErr(undefined);
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(f)) if (v) q.set(k, v);
    if (before) q.set('before', before);
    try {
      const r = await api<Page>(`/api/companies/${books.company.id}/audit-trail?${q.toString()}`);
      setEvents((old) => (before && old ? [...old, ...r.events] : r.events));
      setNext(r.next); setPeople(r.people);
    } catch (e) { setErr(errorText(t, has, e)); setEvents((old) => old ?? []); }
    setBusy(false);
  };
  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [f.from, f.to, f.user, f.kind, f.action, books.company.id]);

  const subject = (s: string) => { const d = `doc.title.${s}`, a = `aud.sub.${s}`; return has(d) ? t(d) : has(a) ? t(a) : s; };
  const pick = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  return (
    <>
      <p className="mut" id="audit-intro">{t('aud.intro')}</p>
      <div className="card">
        <div className="grid2" id="audit-filters">
          <label>{t('aud.from')}<input type="date" value={f.from} onChange={pick('from')} /></label>
          <label>{t('aud.to')}<input type="date" value={f.to} onChange={pick('to')} /></label>
          <label>{t('aud.person')}<select value={f.user} onChange={pick('user')}><option value="">{t('aud.anyone')}</option>{people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
          <label>{t('aud.kind')}<select value={f.kind} onChange={pick('kind')}><option value="">{t('aud.all')}</option>{KINDS.map((k) => <option key={k} value={k}>{t(`aud.kind.${k}` as Key)}</option>)}</select></label>
          <label>{t('aud.action')}<select value={f.action} onChange={pick('action')}><option value="">{t('aud.all')}</option>{ACTIONS.map((a) => <option key={a} value={a}>{t(`aud.act.${a}` as Key)}</option>)}</select></label>
        </div>
      </div>
      {err && <div className="notice bad" role="alert" id="audit-error">{err}</div>}
      {!events ? <Loading /> : (
        <div className="card">
          {events.length === 0 ? <p className="mut" id="audit-none">{t('aud.none')}</p> : (
            <div className="wrap"><table className="stack" id="audit-list">
              <thead><tr><th>{t('aud.when')}</th><th>{t('aud.who')}</th><th>{t('aud.what')}</th><th>{t('aud.party')}</th></tr></thead>
              <tbody>{events.map((e) => (
                <tr key={e.id}>
                  <td className="small ltr" data-label={t('aud.when')}>{e.at.slice(0, 16).replace('T', ' ')}</td>
                  <td data-label={t('aud.who')}>{e.userName ?? t('aud.system')}</td>
                  <td data-label={t('aud.what')}>{t(`aud.act.${e.action}` as Key)} {subject(e.subject)}{e.number && <span className="ltr"> {e.number}</span>}{e.detail && <span className="mut"> · {e.detail}</span>}</td>
                  <td data-label={t('aud.party')}>{e.party ?? ''}</td>
                </tr>
              ))}</tbody>
            </table></div>
          )}
          {next && <button className="b" id="audit-more" disabled={busy} onClick={() => void load(next)}>{t('aud.more')}</button>}
        </div>
      )}
    </>
  );
}
