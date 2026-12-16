// Settings > Company: the logo, the accent colour, the address parts and defaults for each document, and the company's own bank details.
// Only the company administrator changes them (the server and the database both refuse anyone else); everyone on the company sees them.
import { useRef, useState, type FormEvent } from 'react';
import { api, useApi, type CompanyBooks } from '../api.ts';
import { useI18n, useLocalName, type Key } from '../i18n.tsx';
import { lineAccounts } from '../sales/common.tsx';
import { ErrorNote, Loading, errorText } from '../ui.tsx';
import { DEFAULT_ACCENT, LOGO_MAX_BYTES, accentReadable, isHexColour, isValidSaIban, type Paper } from '../../../src/books/companyDocsRules.ts';

interface All {
  canEdit: boolean;
  stamp?: { contentType: string; width: number; height: number; size: number; printSize: 'small' | 'medium' | 'large'; sha256: string } | null;
  branding: { accentColor: string; showMadeWith: boolean; buildingNumber: string | null; street: string | null; district: string | null; postalCode: string | null; additionalNumber: string | null;
    logo: { contentType: string; width: number; height: number; size: number; sha256: string } | null; country: string | null };
  documents: { companyTerms: number; types: { docType: string; stampAllowed?: boolean; papers: Paper[]; paymentTermsDays: number | null; notesEn: string | null; notesAr: string | null; paper: Paper; defaultAccountId: string | null; defaultCostCentreId: string | null; defaultVatCode: string | null; printStamp?: boolean }[] };
  menu: { hiddenModules: string[]; hideable: string[] };
  bank: { bankName: string | null; accountName: string | null; iban: string | null; swift: string | null; showOnDocuments: boolean };
}

function useAction() {
  const { t, has } = useI18n();
  const [msg, setMsg] = useState<{ ok?: string; bad?: string }>({});
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, ok?: string, after?: () => void) => {
    setBusy(true); setMsg({});
    try { await fn(); if (ok) setMsg({ ok }); after?.(); } catch (e) { setMsg({ bad: errorText(t, has, e) }); } finally { setBusy(false); }
  };
  return { run, busy, note: <>{msg.ok && <div className="notice">{msg.ok}</div>}{msg.bad && <div className="notice bad" role="alert">{msg.bad}</div>}</> };
}

/** `part` splits the page for the Administrator console: the company's look and details, or the document defaults.
 *  `adminView` is the company's separate Administrator, who has no bookkeeping data: the default account and cost centre
 *  are hidden for them and left as the books team set them. */
export function Settings({ books, sub, onChanged, part, adminView }: { books: CompanyBooks; sub?: string; onChanged?: () => void; part?: 'company' | 'defaults'; adminView?: boolean }) {
  void sub;
  const { t } = useI18n();
  const all = useApi<All>(`/api/companies/${books.company.id}/document-settings`);
  if (all.error) return <ErrorNote error={all.error} onRetry={all.reload} />;
  if (!all.data) return <Loading />;
  const d = all.data;
  return (
    <>
      {!d.canEdit && <div className="notice" id="cs-readonly">{t('cs.adminOnly')}</div>}
      {part !== 'defaults' && <LogoCard books={books} d={d} reload={all.reload} />}
      {part !== 'defaults' && <StampCard books={books} d={d} reload={all.reload} />}
      {part !== 'defaults' && <BrandCard books={books} d={d} reload={all.reload} />}
      {part !== 'company' && <DocsCard books={books} d={d} reload={all.reload} adminView={adminView} />}
      {part !== 'defaults' && <FieldsCard books={books} d={d} />}
      {part !== 'defaults' && <MenuCard books={books} d={d} reload={all.reload} onChanged={onChanged} />}
      {part !== 'defaults' && <BankCard books={books} d={d} reload={all.reload} />}
    </>
  );
}

// ------------------------------------------------------------------ the logo
function LogoCard({ books, d, reload }: { books: CompanyBooks; d: All; reload: () => void }) {
  const { t } = useI18n();
  const { run, busy, note } = useAction();
  const file = useRef<HTMLInputElement>(null);
  const changed = () => { reload(); window.dispatchEvent(new Event('nb-branding')); };   // the logo at the top of the app follows
  const logo = d.branding.logo;
  const pick = async (f?: File) => {
    if (!f) return;
    if (!/\.(png|jpe?g|svg)$/i.test(f.name) || !['image/png', 'image/jpeg', 'image/svg+xml'].includes(f.type)) { void run(async () => { throw new Error('type'); }); return; }
    if (f.size > LOGO_MAX_BYTES) { void run(async () => { throw new Error('size'); }); return; }
    const data = btoa(Array.from(new Uint8Array(await f.arrayBuffer()), (b) => String.fromCharCode(b)).join(''));
    void run(() => api(`/api/companies/${books.company.id}/logo`, { body: { fileName: f.name, data } }), logo ? t('cs.logoReplaced') : t('cs.logoSaved'), changed);
    if (file.current) file.current.value = '';
  };
  return (
    <div className="card" id="cs-logo">
      <h2>{t('cs.logo')}</h2>
      <div className="small mut">{t('cs.logoHint')}</div>
      {note}
      <div className="cs-logo-box">
        {logo ? <div id="cs-logo-preview" style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            {[['#FFFFFF', t('cs.previewLight')], ['#1B2430', t('cs.previewDark')]].map(([bg, label]) => (
              <figure key={bg} style={{ margin: 0, background: bg, padding: 12, borderRadius: 8, border: '1px solid var(--line, #d0d5dd)' }}>
                <img {...(bg === '#FFFFFF' ? { id: 'cs-logo-img' } : {})} alt={t('cs.logoAlt')} src={`/api/companies/${books.company.id}/logo?v=${logo.sha256.slice(0, 12)}`} width={Math.min(logo.width, 160)} />
                <figcaption className="small" style={{ color: bg === '#FFFFFF' ? '#475467' : '#D0D5DD' }}>{label}</figcaption>
              </figure>))}
          </div>
          : <div className="cs-monogram" id="cs-logo-none" aria-label={t('cs.noLogo')}>{initials(books.company.name)}</div>}
        <div className="small mut">{logo ? t('cs.logoInfo', { w: logo.width, h: logo.height, kb: Math.max(1, Math.round(logo.size / 1024)) }) : t('cs.noLogoText')}</div>
      </div>
      {d.canEdit && (
        <div className="actions">
          <label className="b p" id="cs-logo-upload-label">{logo ? t('cs.logoReplace') : t('cs.logoUpload')}
            <input ref={file} id="cs-logo-file" type="file" accept=".png,.jpg,.jpeg,.svg,image/png,image/jpeg,image/svg+xml" hidden disabled={busy} onChange={(e) => void pick(e.target.files?.[0])} /></label>
          {logo && <button className="b" id="cs-logo-remove" disabled={busy} onClick={() => void run(() => api(`/api/companies/${books.company.id}/logo/remove`, { body: {} }), t('cs.logoRemoved'), changed)}>{t('cs.logoRemove')}</button>}
        </div>
      )}
    </div>
  );
}
// ------------------------------------------------------------------ the stamp
function StampCard({ books, d, reload }: { books: CompanyBooks; d: All; reload: () => void }) {
  const { t } = useI18n();
  const { run, busy, note } = useAction();
  const file = useRef<HTMLInputElement>(null);
  const stamp = d.stamp ?? null;
  const base = `/api/companies/${books.company.id}`;
  const pick = async (f?: File) => {
    if (!f) return;
    if (!/\.(png|jpe?g|svg)$/i.test(f.name) || !['image/png', 'image/jpeg', 'image/svg+xml'].includes(f.type)) { void run(async () => { throw new Error('type'); }); return; }
    if (f.size > LOGO_MAX_BYTES) { void run(async () => { throw new Error('size'); }); return; }
    const data = btoa(Array.from(new Uint8Array(await f.arrayBuffer()), (b) => String.fromCharCode(b)).join(''));
    void run(() => api(`${base}/stamp`, { body: { fileName: f.name, data } }), stamp ? t('cs.stampReplaced') : t('cs.stampSaved'), reload);
    if (file.current) file.current.value = '';
  };
  return (
    <div className="card" id="cs-stamp">
      <h2>{t('cs.stamp')}</h2>
      <div className="small mut">{t('cs.stampHint')}</div>
      {note}
      <div className="cs-logo-box">
        {stamp ? <img id="cs-stamp-img" alt={t('cs.stampAlt')} src={`${base}/stamp?v=${stamp.sha256.slice(0, 12)}`} width={Math.min(stamp.width, 160)} />
          : <div className="small mut" id="cs-stamp-none">{t('cs.noStampText')}</div>}
        {stamp && <div className="small mut">{t('cs.logoInfo', { w: stamp.width, h: stamp.height, kb: Math.max(1, Math.round(stamp.size / 1024)) })}</div>}
      </div>
      {d.canEdit && (
        <div className="actions">
          <label className="b p" id="cs-stamp-upload-label">{stamp ? t('cs.stampReplace') : t('cs.stampUpload')}
            <input ref={file} id="cs-stamp-file" type="file" accept=".png,.jpg,.jpeg,.svg,image/png,image/jpeg,image/svg+xml" hidden disabled={busy} onChange={(e) => void pick(e.target.files?.[0])} /></label>
          {stamp && <button className="b" id="cs-stamp-remove" disabled={busy} onClick={() => void run(() => api(`${base}/stamp/remove`, { body: {} }), t('cs.stampRemoved'), reload)}>{t('cs.stampRemove')}</button>}
        </div>
      )}
      {stamp && (
        <div className="inset" style={{ marginTop: 10 }}>
          <label className="f">{t('cs.stampSize')}
            <select id="cs-stamp-size" disabled={!d.canEdit || busy} value={stamp.printSize}
              onChange={(e) => void run(() => api(`${base}/stamp/size`, { body: { size: e.target.value } }), t('cs.saved'), reload)}>
              <option value="small">{t('cs.stampSmall')}</option><option value="medium">{t('cs.stampMedium')}</option><option value="large">{t('cs.stampLarge')}</option>
            </select></label>
        </div>
      )}
      <div style={{ marginTop: 10 }}>
        <b>{t('cs.stampPrintOn')}</b>
        <div className="small mut">{stamp ? t('cs.stampWhen') : t('cs.stampFirst')} {t('cs.stampNoTax')}</div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 18px', marginTop: 6 }}>
          {d.documents.types.filter((x) => x.stampAllowed !== false).map((x) => (
            <label key={x.docType} className="chk" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <input type="checkbox" id={`cs-stamp-on-${x.docType}`} disabled={!d.canEdit || !stamp || busy} checked={Boolean(x.printStamp)}
                onChange={(e) => void run(() => api(`${base}/document-settings/${x.docType}/stamp`, { body: { on: e.target.checked } }), t('cs.saved'), reload)} />
              {t(TYPE_KEYS[x.docType]!)}
            </label>
          ))}
        </div>
      </div>
    </div>
  );
}
const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => Array.from(w)[0]!.toUpperCase()).join('');

// ------------------------------------------------------------------ accent colour, made-with line and address parts
function BrandCard({ books, d, reload }: { books: CompanyBooks; d: All; reload: () => void }) {
  const { t } = useI18n();
  const { run, busy, note } = useAction();
  const b = d.branding;
  const [f, setF] = useState({ accentColor: b.accentColor, showMadeWith: b.showMadeWith, buildingNumber: b.buildingNumber ?? '', street: b.street ?? '', district: b.district ?? '', postalCode: b.postalCode ?? '', additionalNumber: b.additionalNumber ?? '' });
  const set = (k: keyof typeof f, v: string | boolean) => setF({ ...f, [k]: v });
  const accentOk = isHexColour(f.accentColor) && accentReadable(f.accentColor);
  const save = (e: FormEvent) => { e.preventDefault(); void run(() => api(`/api/companies/${books.company.id}/branding`, { body: f }), t('cs.saved'), reload); };
  const ro = !d.canEdit;
  return (
    <form className="card" id="cs-brand" onSubmit={save}>
      <h2>{t('cs.brand')}</h2>
      {note}
      <div className="row">
        <label className="f">{t('cs.accent')}
          <span style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input type="color" id="cs-accent-picker" aria-label={t('cs.accent')} disabled={ro} value={isHexColour(f.accentColor) ? f.accentColor : DEFAULT_ACCENT} onChange={(e) => set('accentColor', e.target.value.toUpperCase())} />
            <input id="cs-accent" dir="ltr" disabled={ro} value={f.accentColor} onChange={(e) => set('accentColor', e.target.value)} style={{ maxWidth: 120 }} />
            <span className="cs-swatch" style={{ background: isHexColour(f.accentColor) ? f.accentColor : DEFAULT_ACCENT }}>{t('cs.accentSample')}</span>
          </span>
          {!accentOk && <small className="mut" id="cs-accent-warn">{t('cs.accentLight')}</small>}
        </label>
        <label className="check"><input type="checkbox" id="cs-madewith" disabled={ro} checked={f.showMadeWith} onChange={(e) => set('showMadeWith', e.target.checked)} />{t('cs.madeWith')}</label>
      </div>
      <h3>{t('cs.address')}</h3>
      <div className="small mut">{t('cs.addressHint')}</div>
      <div className="row">
        <label className="f">{t('cs.building')}<input id="cs-building" dir="ltr" inputMode="numeric" disabled={ro} value={f.buildingNumber} onChange={(e) => set('buildingNumber', e.target.value)} /></label>
        <label className="f">{t('cs.street')}<input id="cs-street" disabled={ro} value={f.street} onChange={(e) => set('street', e.target.value)} /></label>
        <label className="f">{t('cs.district')}<input id="cs-district" disabled={ro} value={f.district} onChange={(e) => set('district', e.target.value)} /></label>
        <label className="f">{t('cs.postal')}<input id="cs-postal" dir="ltr" inputMode="numeric" disabled={ro} value={f.postalCode} onChange={(e) => set('postalCode', e.target.value)} /></label>
        <label className="f">{t('cs.additional')}<input id="cs-additional" dir="ltr" inputMode="numeric" disabled={ro} value={f.additionalNumber} onChange={(e) => set('additionalNumber', e.target.value)} /></label>
      </div>
      {d.canEdit && <div className="actions"><button className="b p" id="cs-brand-save" disabled={busy || !accentOk}>{t('save')}</button></div>}
    </form>
  );
}

// ------------------------------------------------------------------ defaults for each document type
/** The printed documents that have lines, so a default account, cost centre and VAT treatment make sense for them. */
const LINE_TYPES = ['tax_invoice', 'quotation', 'credit_note', 'debit_note', 'purchase_order'];
const TYPE_KEYS: Record<string, Key> = { tax_invoice: 'cs.t.tax_invoice', quotation: 'cs.t.quotation', simplified_invoice: 'cs.t.simplified_invoice', credit_note: 'cs.t.credit_note',
  debit_note: 'cs.t.debit_note', payment_receipt: 'cs.t.payment_receipt', statement: 'cs.t.statement', purchase_order: 'cs.t.purchase_order' };
/** The Administrator never sees the chart of accounts or cost centres, so their save leaves those two defaults as they are. */
function omitBooksDefaults<T extends { defaultAccountId?: string; defaultCostCentreId?: string }>(f: T): Omit<T, 'defaultAccountId' | 'defaultCostCentreId'> {
  const { defaultAccountId: _a, defaultCostCentreId: _c, ...rest } = f;
  void _a; void _c;
  return rest;
}
function DocsCard({ books, d, reload, adminView }: { books: CompanyBooks; d: All; reload: () => void; adminView?: boolean }) {
  const { t } = useI18n();
  const { run, busy, note } = useAction();
  return (
    <div className="card" id="cs-docs">
      <h2>{t('cs.docs')}</h2>
      <div className="small mut">{t('cs.docsHint', { days: d.documents.companyTerms })}</div>
      {note}
      {d.documents.types.map((x) => <DocRow key={x.docType} books={books} x={x} canEdit={d.canEdit} busy={busy} run={run} reload={reload} adminView={adminView} />)}
    </div>
  );
}
function DocRow({ books, x, canEdit, busy, run, reload, adminView }: { books: CompanyBooks; x: All['documents']['types'][number]; canEdit: boolean; busy: boolean; run: ReturnType<typeof useAction>['run']; reload: () => void; adminView?: boolean }) {
  const { t } = useI18n();
  const [f, setF] = useState({ paymentTermsDays: x.paymentTermsDays === null ? '' : String(x.paymentTermsDays), notesEn: x.notesEn ?? '', notesAr: x.notesAr ?? '', paper: x.paper,
    defaultAccountId: x.defaultAccountId ?? '', defaultCostCentreId: x.defaultCostCentreId ?? '', defaultVatCode: x.defaultVatCode ?? '' });
  const local = useLocalName();
  const hasLines = LINE_TYPES.includes(x.docType);
  const accts = lineAccounts(books, x.docType === 'purchase_order' ? 'purchases' : 'sales');
  const ro = !canEdit;
  return (
    <form className="inset cs-doc" id={`cs-doc-${x.docType}`} style={{ marginTop: 8 }} onSubmit={(e) => { e.preventDefault(); void run(() => api(`/api/companies/${books.company.id}/document-settings/${x.docType}`, { body: adminView ? omitBooksDefaults(f) : f }), t('cs.saved'), reload); }}>
      <b>{t(TYPE_KEYS[x.docType]!)}</b>
      <div className="row">
        <label className="f">{t('cs.terms')}<input inputMode="numeric" dir="ltr" disabled={ro} id={`cs-terms-${x.docType}`} value={f.paymentTermsDays} placeholder={t('cs.termsDefault')} onChange={(e) => setF({ ...f, paymentTermsDays: e.target.value.replace(/\D/g, '') })} /></label>
        {x.papers.length > 1 && <label className="f">{t('cs.paper')}<select id={`cs-paper-${x.docType}`} disabled={ro} value={f.paper} onChange={(e) => setF({ ...f, paper: e.target.value as Paper })}>
          <option value="a4">A4</option><option value="80mm">{t('cs.paper80')}</option></select></label>}
      </div>
      <div className="row">
        <label className="f">{t('cs.notesEn')}<textarea rows={2} disabled={ro} id={`cs-notes-en-${x.docType}`} value={f.notesEn} onChange={(e) => setF({ ...f, notesEn: e.target.value })} /></label>
        <label className="f">{t('cs.notesAr')}<textarea rows={2} dir="rtl" disabled={ro} id={`cs-notes-ar-${x.docType}`} value={f.notesAr} onChange={(e) => setF({ ...f, notesAr: e.target.value })} /></label>
      </div>
      {hasLines && (
        <div className="row">
          {!adminView && <label className="f">{t('cs.defAccount')}<select id={`cs-def-account-${x.docType}`} disabled={ro} value={f.defaultAccountId} onChange={(e) => setF({ ...f, defaultAccountId: e.target.value })}>
            <option value="">{t('cs.defNone')}</option>{accts.map((a) => <option key={a.id} value={a.id}>{a.code} {local(a.name, a.nameAr ?? '')}</option>)}</select></label>}
          {!adminView && <label className="f">{t('cs.defCostCentre')}<select id={`cs-def-cc-${x.docType}`} disabled={ro} value={f.defaultCostCentreId} onChange={(e) => setF({ ...f, defaultCostCentreId: e.target.value })}>
            <option value="">{t('cs.defNone')}</option>{books.costCentres.map((c) => <option key={c.id} value={c.id}>{local(c.name, c.nameAr ?? '')}</option>)}</select></label>}
          <label className="f">{t('cs.defVat')}<select id={`cs-def-vat-${x.docType}`} disabled={ro} value={f.defaultVatCode} onChange={(e) => setF({ ...f, defaultVatCode: e.target.value })}>
            <option value="">{t('cs.defNone')}</option>{(['standard', 'zero', 'exempt', 'out_of_scope'] as const).map((v) => <option key={v} value={v}>{t(`vat.${v}` as Key, { rate: 15 })}</option>)}</select></label>
        </div>)}
      {canEdit && <div className="actions"><button className="b small p" id={`cs-doc-save-${x.docType}`} disabled={busy}>{t('save')}</button></div>}
    </form>
  );
}

// ------------------------------------------------------------------ the company's own bank details
function BankCard({ books, d, reload }: { books: CompanyBooks; d: All; reload: () => void }) {
  const { t } = useI18n();
  const { run, busy, note } = useAction();
  const [f, setF] = useState({ bankName: d.bank.bankName ?? '', accountName: d.bank.accountName ?? '', iban: d.bank.iban ?? '', swift: d.bank.swift ?? '', showOnDocuments: d.bank.showOnDocuments });
  const sa = d.branding.country === 'SA';
  const ibanBad = sa && f.iban.trim() !== '' && !isValidSaIban(f.iban);
  const ro = !d.canEdit;
  return (
    <form className="card" id="cs-bank" onSubmit={(e) => { e.preventDefault(); void run(() => api(`/api/companies/${books.company.id}/bank-details`, { body: f }), t('cs.saved'), reload); }}>
      <h2>{t('cs.bank')}</h2>
      <div className="small mut">{t('cs.bankHint')}</div>
      {note}
      <div className="row">
        <label className="f">{t('cs.bankName')}<input id="cs-bank-name" disabled={ro} value={f.bankName} onChange={(e) => setF({ ...f, bankName: e.target.value })} /></label>
        <label className="f">{t('cs.accountName')}<input id="cs-account-name" disabled={ro} value={f.accountName} onChange={(e) => setF({ ...f, accountName: e.target.value })} /></label>
        <label className="f">{t('cs.iban')}<input id="cs-iban" dir="ltr" disabled={ro} value={f.iban} onChange={(e) => setF({ ...f, iban: e.target.value })} />
          {ibanBad && <small className="mut" id="cs-iban-warn">{t('cs.ibanBad')}</small>}</label>
        <label className="f">{t('cs.swift')}<input id="cs-swift" dir="ltr" disabled={ro} value={f.swift} onChange={(e) => setF({ ...f, swift: e.target.value })} /></label>
      </div>
      <label className="check"><input type="checkbox" id="cs-bank-show" disabled={ro} checked={f.showOnDocuments} onChange={(e) => setF({ ...f, showOnDocuments: e.target.checked })} />{t('cs.bankShow')}</label>
      {d.canEdit && <div className="actions"><button className="b p" id="cs-bank-save" disabled={busy || ibanBad}>{t('save')}</button></div>}
    </form>
  );
}

// ------------------------------------------------------------------ the menu: modules this company does not want to see
function MenuCard({ books, d, reload, onChanged }: { books: CompanyBooks; d: All; reload: () => void; onChanged?: () => void }) {
  const { t, has } = useI18n();
  const { run, busy, note } = useAction();
  const [hidden, setHidden] = useState<string[]>(d.menu.hiddenModules);
  const ro = !d.canEdit;
  const name = (m: string) => (has(`mod.${m}`) ? t(`mod.${m}` as Key) : m);
  const toggle = (m: string) => setHidden(hidden.includes(m) ? hidden.filter((x) => x !== m) : [...hidden, m]);
  return (
    <div className="card" id="cs-menu">
      <h2>{t('cs.menu')}</h2>
      <div className="small mut">{t('cs.menuHint')}</div>
      {note}
      <div className="wiz-goals" style={{ marginTop: 8 }}>
        {d.menu.hideable.map((m) => (
          <label key={m} className="check"><input type="checkbox" id={`cs-menu-${m}`} disabled={ro} checked={!hidden.includes(m)} onChange={() => toggle(m)} />{name(m)}</label>))}
      </div>
      {d.canEdit && <div className="actions"><button className="b small p" id="cs-menu-save" disabled={busy} onClick={() => void run(() => api(`/api/companies/${books.company.id}/menu`, { body: { hiddenModules: hidden } }), t('cs.saved'), () => { reload(); onChanged?.(); })}>{t('save')}</button></div>}
    </div>
  );
}

// ------------------------------------------------------------------ extra fields on documents (db/migrations/0116)
const FIELD_TYPES: [string, Key][] = [['invoice', 'cs.t.tax_invoice'], ['quotation', 'cs.t.quotation'], ['credit_note', 'cs.t.credit_note'], ['debit_note', 'cs.t.debit_note'], ['purchase_order', 'cs.t.purchase_order']];
interface FieldRow { id: string; label: string; labelAr: string | null; docTypes: string[]; status: string }
function FieldsCard({ books, d }: { books: CompanyBooks; d: All }) {
  const { t } = useI18n();
  const { run, busy, note } = useAction();
  const list = useApi<FieldRow[]>(`/api/companies/${books.company.id}/document-fields`);
  const [f, setF] = useState<{ label: string; labelAr: string; types: string[] }>({ label: '', labelAr: '', types: ['invoice'] });
  const url = `/api/companies/${books.company.id}/document-fields`;
  const rows = list.data ?? [];
  const toggle = (k: string) => setF({ ...f, types: f.types.includes(k) ? f.types.filter((x) => x !== k) : [...f.types, k] });
  return (
    <div className="card" id="cs-fields">
      <h2>{t('cs.fields')}</h2>
      <div className="small mut">{t('cs.fieldsHint')}</div>
      {note}
      <ul id="cs-fields-list" style={{ listStyle: 'none', padding: 0 }}>
        {rows.map((x) => (
          <li key={x.id} className="inset" style={{ marginTop: 6, opacity: x.status === 'archived' ? 0.6 : 1 }}>
            <b>{x.label}</b>{x.labelAr ? <span className="mut"> · <span dir="rtl">{x.labelAr}</span></span> : null}
            <span className="small mut"> · {x.docTypes.map((k) => t(FIELD_TYPES.find((y) => y[0] === k)![1])).join(', ')}{x.status === 'archived' ? ` · ${t('cs.fieldArchived')}` : ''}</span>
            {d.canEdit && <button className="link small" style={{ marginInlineStart: 8 }} disabled={busy}
              onClick={() => void run(() => api(url, { body: { id: x.id, label: x.label, labelAr: x.labelAr, docTypes: x.docTypes, archived: x.status !== 'archived' } }), undefined, list.reload)}>{t(x.status === 'archived' ? 'cs.fieldRestore' : 'cs.fieldArchive')}</button>}
          </li>))}
      </ul>
      {d.canEdit && (
        <form className="inset" id="cs-field-form" onSubmit={(e) => { e.preventDefault(); void run(() => api(url, { body: { label: f.label, labelAr: f.labelAr, docTypes: f.types } }), t('cs.saved'), () => { setF({ label: '', labelAr: '', types: ['invoice'] }); list.reload(); }); }}>
          <div className="row">
            <label className="f">{t('cs.fieldName')}<input id="cs-field-name" maxLength={60} value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} /></label>
            <label className="f">{t('cs.fieldNameAr')}<input id="cs-field-name-ar" dir="rtl" maxLength={60} value={f.labelAr} onChange={(e) => setF({ ...f, labelAr: e.target.value })} /></label>
          </div>
          <div className="wiz-goals">{FIELD_TYPES.map(([k, key]) => <label key={k} className="check"><input type="checkbox" id={`cs-field-on-${k}`} checked={f.types.includes(k)} onChange={() => toggle(k)} />{t(key)}</label>)}</div>
          <div className="actions"><button className="b small p" id="cs-field-add" disabled={busy}>{t('cs.fieldAdd')}</button></div>
        </form>)}
    </div>
  );
}
