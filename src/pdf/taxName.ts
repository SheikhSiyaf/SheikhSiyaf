// A company outside Saudi Arabia names its own tax (VAT, GST, sales tax: companies.tax_name, migration 0152). The printed labels say that name instead of "VAT".
// Only the fixed label tables go through this: a customer's name, a line description or a note typed by a person is data and is never changed.

const ARABIC_VAT = 'ضريبة القيمة المضافة';        // "value added tax": another tax is just "the tax"

/** One label in the company's tax name. "VAT" (or no name) leaves it exactly as it is. */
export function retax(s: string, taxName: string | null | undefined): string {
  const n = (taxName ?? '').trim();
  if (!n || n === 'VAT') return s;
  return s.replace(/\bVAT\b/g, n).replaceAll(ARABIC_VAT, 'الضريبة');
}

/** A whole label table in the company's tax name: strings, lists of strings, nested tables and functions that build labels. The original table is never changed. */
export function withTaxName<T>(table: T, taxName: string | null | undefined): T {
  const n = (taxName ?? '').trim();
  if (!n || n === 'VAT') return table;
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return retax(v, n);
    if (Array.isArray(v)) return v.map(walk);
    if (typeof v === 'function') return (...a: unknown[]) => walk((v as (...x: unknown[]) => unknown)(...a));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(table) as T;
}
