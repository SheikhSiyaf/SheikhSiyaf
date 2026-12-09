// Reads the first worksheet of an Excel (.xlsx) file into rows of text, in the browser or in Node,
// without a third-party library. An .xlsx file is a zip of XML files; entries are stored or deflated.
// A cell with a date format comes out as yyyy-mm-dd (Excel keeps it as a day number plus the format); other cells come out as written.

const u16 = (b: Uint8Array, o: number) => b[o]! | (b[o + 1]! << 8);
const u32 = (b: Uint8Array, o: number) => (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;

/** The most a file may unpack to. A small zip can be written to unpack to gigabytes (a "zip bomb"); reading stops as soon as the limit is passed. */
export const MAX_UNPACKED = 64 * 1024 * 1024;
async function inflateRaw(data: Uint8Array, budget: { left: number }): Promise<Uint8Array> {
  const reader = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const parts: Uint8Array[] = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length; budget.left -= value.length;
    if (budget.left < 0) { await reader.cancel(); throw new Error('file too large'); }
    parts.push(value);
  }
  const out = new Uint8Array(size); let at = 0;
  for (const c of parts) { out.set(c, at); at += c.length; }
  return out;
}

/** The files in a zip, by name. */
export async function unzip(b: Uint8Array): Promise<Map<string, Uint8Array>> {
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65_557); i--) if (u32(b, i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a zip file');
  const count = u16(b, eocd + 10);
  let p = u32(b, eocd + 16);
  const out = new Map<string, Uint8Array>();
  const dec = new TextDecoder();
  const budget = { left: MAX_UNPACKED };
  if (count > 5000) throw new Error('too many files');
  for (let n = 0; n < count; n++) {
    if (u32(b, p) !== 0x02014b50) throw new Error('bad zip directory');
    const method = u16(b, p + 10), size = u32(b, p + 20), nameLen = u16(b, p + 28), extraLen = u16(b, p + 30), commentLen = u16(b, p + 32);
    const local = u32(b, p + 42);
    const name = dec.decode(b.subarray(p + 46, p + 46 + nameLen));
    const start = local + 30 + u16(b, local + 26) + u16(b, local + 28);
    const raw = b.subarray(start, start + size);
    if (method === 0) out.set(name, raw);
    else if (method === 8) out.set(name, await inflateRaw(raw, budget));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

const unescape = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&amp;/g, '&');
const texts = (xml: string) => [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => unescape(m[1]!)).join('');
const colIndex = (ref: string) => [...ref.replace(/\d+$/, '')].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;

/** Which cell styles are dates: Excel keeps a date as a day number plus a date format, so the format decides. */
function dateStyles(styles: string): Set<number> {
  const custom = new Map<number, string>();
  for (const m of styles.matchAll(/<numFmt\b[^>]*?numFmtId="(\d+)"[^>]*?formatCode="([^"]*)"/g)) custom.set(Number(m[1]), unescape(m[2]!));
  const builtIn = (id: number) => (id >= 14 && id <= 22) || (id >= 27 && id <= 36) || (id >= 45 && id <= 47) || (id >= 50 && id <= 58);
  const isDate = (id: number) => {
    const code = custom.get(id);
    if (code === undefined) return builtIn(id);
    const bare = code.replace(/"[^"]*"|\[[^\]]*\]|\\.|_.|\*./g, '');   // without quoted text, [Red] and colours
    return /[dmyh]/i.test(bare) && !/^(general|0|#)/i.test(bare.trim());
  };
  const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles)?.[1] ?? '';
  const out = new Set<number>();
  [...xfs.matchAll(/<xf\b([^>]*)/g)].forEach((m, i) => { const id = /numFmtId="(\d+)"/.exec(m[1]!)?.[1]; if (id !== undefined && isDate(Number(id))) out.add(i); });
  return out;
}
/** A day number from Excel (1900 system) as yyyy-mm-dd; the time of day is dropped. */
const isoFromSerial = (v: string) => {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n < 1 || n > 2958465) return v;
  return new Date(Date.UTC(1899, 11, 30) + n * 86400000).toISOString().slice(0, 10);
};

export async function readXlsx(data: Uint8Array): Promise<string[][]> {
  const files = await unzip(data);
  const dec = new TextDecoder();
  const read = (name: string) => { const f = files.get(name); return f ? dec.decode(f) : ''; };
  const shared = [...read('xl/sharedStrings.xml').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => texts(m[1]!));
  // The first sheet in the workbook, through its relationship id.
  const rid = /<sheet\b[^>]*\br:id="([^"]+)"/.exec(read('xl/workbook.xml'))?.[1];
  const target = rid && new RegExp(`<Relationship\\b[^>]*Id="${rid}"[^>]*Target="([^"]+)"`).exec(read('xl/_rels/workbook.xml.rels'))?.[1];
  const sheet = read(target ? `xl/${target.replace(/^\/?xl\//, '')}` : 'xl/worksheets/sheet1.xml') || read('xl/worksheets/sheet1.xml');
  if (!sheet) throw new Error('no worksheet');
  const dates = dateStyles(read('xl/styles.xml'));
  const rows: string[][] = [];
  for (const rm of sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row: string[] = [];
    for (const cm of rm[1]!.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1]!, body = cm[2] ?? '';
      const ref = /\br="([A-Z]+\d+)"/.exec(attrs)?.[1];
      const type = /\bt="([^"]+)"/.exec(attrs)?.[1];
      const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      const style = /\bs="(\d+)"/.exec(attrs)?.[1];
      const plain = type === 's' ? shared[Number(v)] ?? '' : type === 'inlineStr' ? texts(body) : unescape(v ?? '');
      const value = (!type || type === 'n') && v !== undefined && style !== undefined && dates.has(Number(style)) ? isoFromSerial(plain) : plain;
      const i = ref ? colIndex(ref) : row.length;
      while (row.length < i) row.push('');
      row[i] = value.trim();
    }
    if (row.some((c) => c !== '')) rows.push(row);
  }
  return rows;
}
