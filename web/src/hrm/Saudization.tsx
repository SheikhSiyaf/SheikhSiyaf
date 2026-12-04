// HRM > Saudization (db/migrations/0119): the Saudi share of the active staff against the share the company typed in from its own Qiwa / Nitaqat
// certificate, with the number of Saudis extra or short. Nothing is looked up or guessed: the target is the company's own figure.
import { useEffect, useState } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, useLocalName } from '../i18n.tsx';
import { ErrorNote, Loading, errorText } from '../ui.tsx';
import { useGo } from '../sales/common.tsx';

interface Data {
  setting: { requiredPercent: string; bandLabel: string | null; certificateDate: string | null; note: string | null } | null;
  staff: { id: string; name: string; nameAr: string | null; nationality: string | null; isSaudi: boolean }[];
  counts: { saudi: number; nonSaudi: number; noNationality: number; total: number };
  result: { currentPercent: string; requiredPercent: string; requiredSaudis: number; difference: number; meets: boolean; saudisToAdd: number | null; nonSaudisCanAdd: number | null } | null;
}

export function Saudization({ books }: { books: CompanyBooks }) {
  const { t, lang, has } = useI18n();
  const local = useLocalName();
  const go = useGo(books.company.id);
  const cid = books.company.id;
  const d = useApi<Data>(`/api/companies/${cid}/hr/saudization`);
  const [f, setF] = useState({ requiredPercent: '', bandLabel: '', certificateDate: '', note: '' });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  const s = d.data?.setting;
  useEffect(() => { if (s) setF({ requiredPercent: s.requiredPercent, bandLabel: s.bandLabel ?? '', certificateDate: s.certificateDate ?? '', note: s.note ?? '' }); }, [s?.requiredPercent, s?.bandLabel, s?.certificateDate, s?.note]);
  const names = new Intl.DisplayNames([lang], { type: 'region' });
  const save = async () => {
    setBusy(true); setMsg({});
    try { await api(`/api/companies/${cid}/hr/saudization`, { body: f }); setMsg({ ok: t('sz.saved') }); d.reload(); }
    catch (e) { setMsg({ bad: errorText(t, has, e) }); } finally { setBusy(false); }
  };
  const r = d.data?.result;
  return (
    <>
      <div className="mut small" style={{ marginBottom: 10 }}>{t('sz.hint')}</div>
      <div className="card" id="sz-setting">
        <h2>{t('sz.target')}</h2>
        {books.canPost ? (
          <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
            <div className="row">
              <label className="f">{t('sz.required')}<input id="sz-percent" dir="ltr" inputMode="decimal" className="num ltr" maxLength={6} value={f.requiredPercent} onChange={(e) => setF({ ...f, requiredPercent: e.target.value })} /></label>
              <label className="f">{t('sz.band')}<input id="sz-band" maxLength={60} value={f.bandLabel} onChange={(e) => setF({ ...f, bandLabel: e.target.value })} /></label>
              <label className="f">{t('sz.certDate')}<input id="sz-date" type="date" value={f.certificateDate} onChange={(e) => setF({ ...f, certificateDate: e.target.value })} /></label>
            </div>
            <label className="f">{t('sz.note')}<input id="sz-note" maxLength={300} value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></label>
            <div className="actions"><button className="b p" id="sz-save" disabled={busy || !f.requiredPercent.trim()}>{t('sz.save')}</button></div>
          </form>
        ) : <div className="mut">{s ? `${s.requiredPercent}%` : t('sz.noTarget')}</div>}
        {msg.ok && <div className="ok" id="sz-ok">{msg.ok}</div>}
        {msg.bad && <div className="err" id="sz-err">{msg.bad}</div>}
      </div>

      <div className="card report" id="sz-result" dir={lang === 'ar' ? 'rtl' : 'ltr'}>
        <h2>{t('sz.position')}</h2>
        {d.loading && !d.data ? <Loading /> : d.error ? <ErrorNote error={d.error} onRetry={d.reload} /> : d.data && (
          <>
            <table className="stack">
              <tbody>
                <tr><td>{t('sz.saudiStaff')}</td><td className="num ltr" id="sz-saudi">{d.data.counts.saudi}</td></tr>
                <tr><td>{t('sz.nonSaudiStaff')}</td><td className="num ltr" id="sz-nonsaudi">{d.data.counts.nonSaudi}</td></tr>
                <tr><td><b>{t('sz.totalStaff')}</b></td><td className="num ltr" id="sz-total"><b>{d.data.counts.total}</b></td></tr>
                {r && <>
                  <tr><td>{t('sz.currentShare')}</td><td className="num ltr" id="sz-current">{r.currentPercent}%</td></tr>
                  <tr><td>{t('sz.requiredShare')}</td><td className="num ltr" id="sz-requiredpct">{r.requiredPercent}%</td></tr>
                  <tr><td>{t('sz.requiredSaudis')}</td><td className="num ltr" id="sz-requiredn">{r.requiredSaudis}</td></tr>
                  <tr><td><b>{t(r.difference < 0 ? 'sz.short' : 'sz.extra')}</b></td><td className="num ltr" id="sz-diff"><b>{r.difference > 0 ? `+${r.difference}` : r.difference}</b></td></tr>
                </>}
              </tbody>
            </table>
            {r ? (
              <div className={r.meets ? 'ok' : 'err'} id="sz-verdict" style={{ marginTop: 8 }}>
                {r.meets
                  ? (r.nonSaudisCanAdd === null ? t('sz.metNoLimit') : t('sz.met', { n: r.nonSaudisCanAdd }))
                  : (r.saudisToAdd === null ? t('sz.cannotByHiring') : t('sz.below', { n: r.saudisToAdd }))}
              </div>
            ) : <div className="mut" id="sz-notarget" style={{ marginTop: 8 }}>{t('sz.enterTarget')}</div>}
            {d.data.counts.noNationality > 0 && <div className="warn small" id="sz-missing" style={{ marginTop: 8 }}>{t('sz.missing', { n: d.data.counts.noNationality })}</div>}
          </>
        )}
      </div>

      {d.data && (
        <div className="card" id="sz-staff-card">
          <h2>{t('sz.who')}</h2>
          <table id="sz-staff" className="stack">
            <thead><tr><th>{t('hr.employee')}</th><th>{t('sz.nationality')}</th><th /></tr></thead>
            <tbody>
              {d.data.staff.length === 0 && <tr><td colSpan={3} className="mut">{t('sz.noStaff')}</td></tr>}
              {d.data.staff.map((p) => (
                <tr key={p.id}>
                  <td data-label={t('hr.employee')}><button className="link" onClick={() => go('HRM', 'employees', p.id)}>{local(p.name, p.nameAr)}</button></td>
                  <td data-label={t('sz.nationality')}>{p.nationality ? names.of(p.nationality) ?? p.nationality : <span className="mut">{t('sz.unknown')}</span>}</td>
                  <td>{p.isSaudi && <span className="badge">{t('sz.saudiTag')}</span>}</td>
                </tr>))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
