// The company Administrator's own pages (db/migrations/0172): the company's details and look, numbering and document
// defaults, security, and who is emailed. These used to sit in the books Settings for everyone on the company.
import { useEffect, useState, type FormEvent } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, type Key } from '../i18n.tsx';
import { Settings } from '../settings/Settings.tsx';
import { ErrorNote, Loading, errorText } from '../ui.tsx';

interface Row { id: string; name: string; nameAr: string | null; vatNumber: string | null }

/** The company the settings are for. The company's Owner (a person of the company, who also uses the books) sees the whole page, with the
 *  chart of accounts and cost centres the document defaults need. The separate Administrator has no books, so gets a stand-in with the
 *  company's id and name only, and the two defaults that need accounts are left out (and left as the books team set them). */
function useOwnCompany(member: boolean) {
  const list = useApi<Row[]>('/api/admin/companies');
  const c = list.data?.[0];
  const real = useApi<CompanyBooks>(member && c ? `/api/companies/${c.id}` : null);
  const faux = c ? ({ company: { id: c.id, name: c.name }, accounts: [], costCentres: [], canPost: true } as unknown as CompanyBooks) : null;
  const books = member ? real.data ?? null : faux;
  return { list, c, books, adminView: !member, error: member ? real.error : undefined, reload: real.reload };
}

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

// ------------------------------------------------------------------ Company: name, logo, stamp, address, fields, menu, bank
export function AdminCompany({ member }: { member: boolean }) {
  const { t } = useI18n();
  const { list, c, books, adminView, error, reload } = useOwnCompany(member);
  const s = useApi<{ firmName: string }>('/api/admin/settings');
  const [name, setName] = useState<string>();
  const { run, busy, note } = useNote();
  if (list.error || error) return <ErrorNote error={(list.error ?? error)!} onRetry={list.error ? list.reload : reload} />;
  if (!list.data || !s.data || (c && !books)) return <Loading />;
  if (!c || !books) return <div className="mut">{t('admin.noClientsYet')}</div>;
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!(name ?? '').trim()) return;
    void run(() => api('/api/admin/settings', { body: { firmName: name } }), t('admin.saved'), () => { setName(undefined); s.reload(); });
  };
  return (
    <>
      <form className="card" onSubmit={save}>
        <h2>{t('settings.company')}</h2>
        {note}
        <div className="actions">
          <label className="f" style={{ flex: '1 1 240px' }}>{t('settings.companyName')}
            <input id="firm-name" value={name ?? s.data.firmName} onChange={(e) => setName(e.target.value)} />
          </label>
          <button className="b p" type="submit" disabled={busy || name === undefined} style={{ alignSelf: 'flex-end' }}>{t('save')}</button>
        </div>
      </form>
      <Settings books={books} part="company" adminView={adminView} />
    </>
  );
}

// ------------------------------------------------------------------ Numbering and defaults
interface Num { type: string; next: number; prefix: string }
const NUM_TYPES: Record<string, Key> = { invoice: 'doc.title.invoice', quotation: 'doc.title.quotation', credit_note: 'doc.title.credit_note', debit_note: 'doc.title.debit_note',
  purchase_order: 'doc.title.purchase_order', bill: 'doc.title.bill', supplier_credit: 'doc.title.supplier_credit', receipt: 'num.receipt', payment: 'num.payment' };

export function AdminNumbering({ member }: { member: boolean }) {
  const { t } = useI18n();
  const { list, c, books, adminView, error, reload } = useOwnCompany(member);
  if (list.error || error) return <ErrorNote error={(list.error ?? error)!} onRetry={list.error ? list.reload : reload} />;
  if (!list.data || (c && !books)) return <Loading />;
  if (!c || !books) return <div className="mut">{t('admin.noClientsYet')}</div>;
  return (
    <>
      <NumberingCard companyId={c.id} />
      <Settings books={books} part="defaults" adminView={adminView} />
    </>
  );
}

function NumberingCard({ companyId }: { companyId: string }) {
  const { t } = useI18n();
  const d = useApi<Num[]>(`/api/admin/companies/${companyId}/numbering`);
  const { run, busy, note } = useNote();
  const [val, setVal] = useState<Record<string, string>>({});
  if (d.error) return <ErrorNote error={d.error} onRetry={d.reload} />;
  if (!d.data) return <Loading />;
  const pad = (n: number) => String(n).padStart(4, '0');
  return (
    <div className="card" id="num-card">
      <h2>{t('num.title')}</h2>
      <div className="small mut">{t('num.hint')}</div>
      {note}
      <table>
        <thead><tr><th>{t('num.doc')}</th><th>{t('num.nextNo')}</th><th>{t('num.raiseTo')}</th><th /></tr></thead>
        <tbody>
          {d.data.map((r) => (
            <tr key={r.type}>
              <td>{t(NUM_TYPES[r.type]!)}</td>
              <td dir="ltr" className="num">{r.prefix}{pad(r.next)}</td>
              <td><input id={`num-${r.type}`} dir="ltr" inputMode="numeric" aria-label={t('num.raiseTo')} placeholder={String(r.next + 1)} value={val[r.type] ?? ''} onChange={(e) => setVal({ ...val, [r.type]: e.target.value.replace(/\D/g, '').slice(0, 8) })} /></td>
              <td><button className="b small" id={`num-save-${r.type}`} disabled={busy || !(val[r.type] ?? '')}
                onClick={() => void run(() => api(`/api/admin/companies/${companyId}/numbering`, { body: { type: r.type, next: Number(val[r.type]) } }), t('num.saved'), () => { setVal({ ...val, [r.type]: '' }); d.reload(); })}>{t('save')}</button></td>
            </tr>))}
        </tbody>
      </table>
      <p className="small mut">{t('num.zatca')}</p>
    </div>
  );
}

// ------------------------------------------------------------------ Approval hierarchy (who approves whose requests): the Administrator only
interface HPerson { userId: string; name: string; email: string; title: string; canApprove: boolean; placed: boolean; reportsTo: string | null }

export function AdminApprovals() {
  const { t } = useI18n();
  const list = useApi<Row[]>('/api/admin/companies');
  const c = list.data?.[0];
  if (list.error) return <ErrorNote error={list.error} onRetry={list.reload} />;
  if (!list.data) return <Loading />;
  if (!c) return <div className="mut">{t('admin.noClientsYet')}</div>;
  return <HierarchyCard companyId={c.id} />;
}

function HierarchyCard({ companyId }: { companyId: string }) {
  const { t } = useI18n();
  const d = useApi<{ on: boolean; people: HPerson[] }>(`/api/admin/approval-hierarchy?companyId=${companyId}`);
  const { run, busy, note } = useNote();
  // sel[userId]: undefined = not chosen yet, '' = top of the line, otherwise the id of the person above
  const [sel, setSel] = useState<Record<string, string | undefined> | null>(null);
  useEffect(() => { if (d.data) setSel(Object.fromEntries(d.data.people.map((p) => [p.userId, p.placed ? p.reportsTo ?? '' : undefined]))); }, [d.data]);
  if (d.error) return <ErrorNote error={d.error} onRetry={d.reload} />;
  if (!d.data || !sel) return <Loading />;
  const people = d.data.people;
  const complete = people.length > 0 && people.every((p) => sel[p.userId] !== undefined);
  const dirty = people.some((p) => (sel[p.userId] ?? null) !== (p.placed ? p.reportsTo ?? '' : null));
  const body = () => people.map((p) => ({ userId: p.userId, reportsTo: sel[p.userId] || null }));
  const nameOf = (id: string) => people.find((p) => p.userId === id)?.name ?? '';
  return (
    <div className="card" id="apv-card">
      <h2>{t('apv.title')}</h2>
      <ul className="apv-how">
        <li>{t('apv.how1')}</li>
        <li>{t('apv.how2')}</li>
        <li>{t('apv.how3')}</li>
        <li>{t('apv.how4')}</li>
      </ul>
      {!d.data.on && <div className="notice" role="status">{t('apv.off')}</div>}
      {note}
      {people.length === 0 ? <div className="mut">{t('apv.noPeople')}</div> : (
        <div className="tscroll">
          <table className="apv-table">
            <thead><tr><th>{t('apv.person')}</th><th>{t('apv.reportsTo')}</th><th>{t('apv.result')}</th></tr></thead>
            <tbody>
              {people.map((p) => {
                const v = sel[p.userId];
                return (
                  <tr key={p.userId}>
                    <td data-label={t('apv.person')}><b>{p.name}</b><div className="small mut">{p.title}</div></td>
                    <td data-label={t('apv.reportsTo')}>
                      <select id={`apv-${p.userId}`} aria-label={`${t('apv.reportsTo')}: ${p.name}`} value={v ?? '__none'} onChange={(e) => setSel({ ...sel, [p.userId]: e.target.value === '__none' ? undefined : e.target.value })}>
                        <option value="__none" disabled>{t('apv.choose')}</option>
                        <option value="">{t('apv.top')}</option>
                        {people.filter((o) => o.userId !== p.userId).map((o) => <option key={o.userId} value={o.userId}>{o.name}</option>)}
                      </select>
                    </td>
                    <td data-label={t('apv.result')}>
                      {v === undefined ? <span className="mut small">{t('apv.pick')}</span>
                        : v === '' ? <span className="chip ok">{t('apv.auto')}</span>
                        : <span className="small">{t('apv.goesTo', { name: nameOf(v) })}</span>}
                    </td>
                  </tr>);
              })}
            </tbody>
          </table>
        </div>)}
      <p className="small mut">{t('apv.newHint')}</p>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <button className="b" id="apv-save" disabled={busy || !complete || !dirty}
          onClick={() => void run(() => api('/api/admin/approval-hierarchy', { body: { companyId, rows: body() } }), t('apv.saved'), d.reload)}>{t('apv.save')}</button>
        {d.data.on && <button className="b ghost" id="apv-off" disabled={busy}
          onClick={() => void run(() => api('/api/admin/approval-hierarchy', { body: { companyId, rows: [] } }), t('apv.offDone'), d.reload)}>{t('apv.switchOff')}</button>}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ Security
interface Person { id: string; name: string; email: string; kind: string; status: string; twoFactor: boolean; lastLogin: string | null }
export function AdminSecurity() {
  const { t, lang } = useI18n();
  const d = useApi<Person[]>('/api/admin/security');
  const { run, busy, note } = useNote();
  const [sure, setSure] = useState<string | null>(null);
  if (d.error) return <ErrorNote error={d.error} onRetry={d.reload} />;
  if (!d.data) return <Loading />;
  const active = d.data.filter((p) => p.status === 'active');
  const on = active.filter((p) => p.twoFactor).length;
  const never = active.filter((p) => !p.lastLogin).length;
  const when = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(lang === 'ar' ? 'ar-SA-u-nu-latn' : 'en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : t('sec.never'));
  return (
    <>
      <div className="grid">
        <div className="card fig"><small>{t('settings.activeUsers')}</small><b>{active.length}</b></div>
        <div className="card fig"><small>{t('settings.twoFactor')}</small><b className={on < active.length ? 'bad' : ''}>{t('settings.of', { n: on, total: active.length })}</b></div>
        <div className="card fig"><small>{t('settings.neverSignedIn')}</small><b>{never}</b></div>
      </div>
      <div className="card">
        <h2>{t('sec.people')}</h2>
        {note}
        <table>
          <thead><tr><th>{t('sec.name')}</th><th>{t('sec.twoStep')}</th><th>{t('sec.lastSignIn')}</th><th /></tr></thead>
          <tbody>
            {d.data.map((p) => (
              <tr key={p.id}>
                <td><b>{p.name}</b><div className="small mut" dir="ltr" style={{ textAlign: 'start' }}>{p.email}</div></td>
                <td>{p.status !== 'active' ? <span className="badge">{t('sec.suspended')}</span> : p.twoFactor ? <span className="badge ok">{t('sec.on')}</span> : <span className="badge warn">{t('sec.off')}</span>}</td>
                <td>{when(p.lastLogin)}</td>
                <td>{p.twoFactor && (sure === p.id
                  ? <span className="actions"><button className="b small danger" disabled={busy} onClick={() => { setSure(null); void run(() => api(`/api/admin/users/${p.id}/reset-two-factor`, { body: {} }), t('sec.resetDone'), d.reload); }}>{t('sec.resetYes')}</button>
                      <button className="b small" onClick={() => setSure(null)}>{t('cancel')}</button></span>
                  : <button className="b small" onClick={() => setSure(p.id)}>{t('sec.reset')}</button>)}</td>
              </tr>))}
          </tbody>
        </table>
        <p className="small mut">{t('settings.twoFactorAdvice')}</p>
      </div>
    </>
  );
}

// ------------------------------------------------------------------ Notifications
interface Prefs { certExpiry: boolean; einvoiceWait: boolean; extraEmails: string[]; people: string[] }
export function AdminNotifications() {
  const { t } = useI18n();
  const { list, c } = useOwnCompany(false);
  if (list.error) return <ErrorNote error={list.error} onRetry={list.reload} />;
  if (!list.data) return <Loading />;
  if (!c) return <div className="mut">{t('admin.noClientsYet')}</div>;
  return <NotifyForm companyId={c.id} />;
}

function NotifyForm({ companyId }: { companyId: string }) {
  const { t } = useI18n();
  const d = useApi<Prefs>(`/api/admin/companies/${companyId}/notifications`);
  const { run, busy, note } = useNote();
  const [f, setF] = useState<{ certExpiry: boolean; einvoiceWait: boolean; extra: string } | null>(null);
  if (d.error) return <ErrorNote error={d.error} onRetry={d.reload} />;
  if (!d.data) return <Loading />;
  const cur = f ?? { certExpiry: d.data.certExpiry, einvoiceWait: d.data.einvoiceWait, extra: d.data.extraEmails.join(', ') };
  const set = (p: Partial<typeof cur>) => setF({ ...cur, ...p });
  return (
    <form className="card" id="notify-card" onSubmit={(e) => {
      e.preventDefault();
      const extraEmails = cur.extra.split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean);
      void run(() => api(`/api/admin/companies/${companyId}/notifications`, { body: { certExpiry: cur.certExpiry, einvoiceWait: cur.einvoiceWait, extraEmails } }), t('admin.saved'), () => { setF(null); d.reload(); });
    }}>
      <h2>{t('notify.title')}</h2>
      <div className="small mut">{t('notify.hint')}</div>
      {note}
      <div style={{ margin: '10px 0 4px' }}><label className="check"><input type="checkbox" id="notify-cert" checked={cur.certExpiry} onChange={(e) => set({ certExpiry: e.target.checked })} />{t('notify.cert')}</label></div>
      <div style={{ margin: '4px 0' }}><label className="check"><input type="checkbox" id="notify-wait" checked={cur.einvoiceWait} onChange={(e) => set({ einvoiceWait: e.target.checked })} />{t('notify.wait')}</label></div>
      <label className="f" style={{ marginTop: 10 }}>{t('notify.extra')}
        <input id="notify-extra" dir="ltr" value={cur.extra} placeholder="accounts@example.com" onChange={(e) => set({ extra: e.target.value })} />
        <small className="mut">{t('notify.extraHint')}</small></label>
      <p className="small" style={{ marginBottom: 4 }}><b>{t('notify.whoNow')}</b></p>
      <p className="small mut" style={{ marginTop: 0 }}>{d.data.people.length ? d.data.people.join(', ') : t('notify.noOne')}</p>
      <div className="actions"><button className="b p" type="submit" disabled={busy || f === null}>{t('save')}</button></div>
    </form>
  );
}
