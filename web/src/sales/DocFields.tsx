// The company's own extra fields on a document (db/migrations/0116): inputs on a draft, a read-only line on a posted document.
// They print in the details block of the PDF; they never change an amount, the ZATCA XML or the QR code.
import { useEffect, useState } from 'react';
import { api, useApi } from '../api.ts';
import { useI18n } from '../i18n.tsx';

export interface DocField { id: string; label: string; labelAr: string | null; docTypes: string[]; status: string }
interface Reply { fields: DocField[]; values: Record<string, string>; editable: boolean }

/** Fields for one document: a saved one asks the server what applies; a new one uses the company's active fields for its type. */
export function useDocFields(companyId: string, type: string, id?: string) {
  const saved = useApi<Reply>(id ? `/api/documents/${id}/custom-values` : null);
  const all = useApi<DocField[]>(id ? null : `/api/companies/${companyId}/document-fields`);
  const [vals, setVals] = useState<Record<string, string>>({});
  useEffect(() => { if (saved.data) setVals(saved.data.values); }, [saved.data]);
  const fields = id ? (saved.data?.fields ?? []) : (all.data ?? []).filter((f) => f.status === 'active' && f.docTypes.includes(type));
  return {
    fields, vals, set: (k: string, v: string) => setVals((x) => ({ ...x, [k]: v })),
    /** Saves what was typed (nothing to send when the company has no fields for this document). */
    save: async (docId: string) => { if (fields.length) await api(`/api/documents/${docId}/custom-values`, { body: { values: vals } }); },
  };
}

export function DocFieldInputs({ x }: { x: ReturnType<typeof useDocFields> }) {
  const { lang } = useI18n();
  return <>{x.fields.map((f) => (
    <label className="f docfield" key={f.id}>{lang === 'ar' && f.labelAr ? f.labelAr : f.label}
      <input maxLength={200} value={x.vals[f.id] ?? ''} onChange={(e) => x.set(f.id, e.target.value)} className="docfield-input" />
    </label>))}</>;
}

/** A posted document: what its fields hold, one line. Shows nothing when there is nothing to show. */
export function DocFieldsView({ id }: { id: string }) {
  const { lang } = useI18n();
  const r = useApi<Reply>(`/api/documents/${id}/custom-values`);
  const rows = (r.data?.fields ?? []).filter((f) => r.data!.values[f.id]);
  if (!rows.length) return null;
  return <p className="small" id="doc-extra">{rows.map((f, i) => <span key={f.id}>{i > 0 ? ' · ' : ''}<span className="mut">{lang === 'ar' && f.labelAr ? f.labelAr : f.label}:</span> {r.data!.values[f.id]}</span>)}</p>;
}
