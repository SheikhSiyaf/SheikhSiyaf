// Company settings for documents (db/migrations/0097), as pure functions shared by the API, the screens and the PDF code:
// the logo's file checks (by the file's own first bytes, never its name), the accent colour (it must carry white text), the Saudi
// IBAN check, and the document types with their allowed paper sizes. Nothing here touches the database.

/** The documents a company sets defaults for, in the order of the design canvas. */
export const DOC_TYPES = ['tax_invoice', 'quotation', 'simplified_invoice', 'credit_note', 'debit_note', 'payment_receipt', 'statement', 'purchase_order'] as const;
export type DocType = (typeof DOC_TYPES)[number];
export const isDocType = (v: unknown): v is DocType => (DOC_TYPES as readonly string[]).includes(String(v));
export type Paper = 'a4' | '80mm';
/** Paper sizes: every document is A4; only the simplified tax invoice may also be an 80 mm receipt. */
export const papersFor = (t: DocType): Paper[] => (t === 'simplified_invoice' ? ['a4', '80mm'] : ['a4']);

export const DEFAULT_ACCENT = '#0F766E';
export const LOGO_MAX_BYTES = 2 * 1024 * 1024;
export const LOGO_MAX_WIDTH = 600;

/** The logo's kind from its first bytes: only PNG and JPEG. SVG (text) and everything else is refused whatever the file is called. */
export function logoKind(b: Uint8Array): 'png' | 'jpeg' | null {
  const at = (i: number, s: number[]) => s.every((x, j) => b[i + j] === x);
  if (b.length >= 8 && at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (b.length >= 3 && at(0, [0xff, 0xd8, 0xff])) return 'jpeg';
  return null;
}

const HEX = /^#[0-9A-Fa-f]{6}$/;
export const isHexColour = (v: unknown): v is string => typeof v === 'string' && HEX.test(v);
export const normaliseColour = (v: string) => v.toUpperCase();

/** WCAG relative luminance of a #RRGGBB colour. */
export function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
}
/** The contrast of white text on this colour (1 to 21). */
export const contrastWithWhite = (hex: string): number => 1.05 / (luminance(hex) + 0.05);
/** The accent carries white text on the document headers and table heads, so it must read at 4.5 to 1 (WCAG AA for normal text). */
export const accentReadable = (hex: string): boolean => isHexColour(hex) && contrastWithWhite(hex) >= 4.5;

/** A Saudi IBAN: SA, two check digits and 20 more characters (24 in all), valid by the mod-97 check. Spaces are ignored. */
export function normaliseIban(v: string): string { return v.replace(/\s+/g, '').toUpperCase(); }
export function isValidSaIban(v: string): boolean {
  const s = normaliseIban(v);
  if (!/^SA\d{2}[0-9A-Z]{20}$/.test(s)) return false;
  const moved = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of moved) {
    const digits = /[A-Z]/.test(ch) ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of digits) rem = (rem * 10 + Number(d)) % 97;
  }
  return rem === 1;
}
/** An IBAN shown in groups of four. */
export const formatIban = (v: string) => normaliseIban(v).replace(/(.{4})/g, '$1 ').trim();

/** The postal code of a Saudi address: five digits. The building number: four digits. The additional number: four digits. */
export const isSaPostal = (v: string) => /^\d{5}$/.test(v.trim());
export const isSaBuilding = (v: string) => /^\d{4}$/.test(v.trim());
