// Writes a one-sheet Excel (.xlsx) workbook: title lines, a bold header row, then rows of text and numbers.
// Numbers keep 2 decimals with thousands separators. Stored (uncompressed) zip, which Excel and LibreOffice open.
// Pure function: used by the web app for report exports and checked by the tests with readXlsx().
const enc = new TextEncoder();

export type Cell = string | { n: string } | null;    // { n: '1234.50' } is a number (decimal text, never a float in our code)
/** The company's logo for the top corner of the sheet: PNG or JPEG bytes and their size in pixels (an SVG is turned into a PNG by the caller). */
export interface SheetLogo { bytes: Uint8Array; type: 'png' | 'jpeg'; width: number; height: number }
export interface SheetInput {
  title: string[]; header: string[]; rows: Cell[][]; rightToLeft?: boolean; sheetName?: string;
  /** The company's accent colour as 6 hex digits (header band and titles); the default is the app's teal. */
  accent?: string;
  /** Left side of the printed footer, e.g. the company and the report. */
  footer?: string;
  logo?: SheetLogo | null;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
const col = (i: number) => { let s = ''; i++; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };
const hex = (v: string | undefined) => (/^#?[0-9a-fA-F]{6}$/.test(v ?? '') ? (v as string).replace('#', '').toUpperCase() : '0F766E');
/** The accent mixed with white: 0 = white, 1 = the accent. Used for the light bands (totals). */
const tint = (h: string, k: number) => [0, 2, 4].map((o) => Math.round(255 - (255 - parseInt(h.slice(o, o + 2), 16)) * k).toString(16).padStart(2, '0')).join('').toUpperCase();

// Style numbers used in the sheet (see STYLES below): 0 plain, 1 header, 2 number, 3 bold number, 4 company title, 5 report title, 6 note,
// 7 text row, 8 total text, 9 total number, 10 section heading, 11 header over a number column.
const S = { header: 1, num: 2, numBold: 3, company: 4, reportTitle: 5, note: 6, text: 7, totalText: 8, totalNum: 9, section: 10, headerNum: 11 };
const PX_PER_CHAR = 7, EMU = 9525;

function layout(x: SheetInput) {
  const width = Math.max(x.header.length, ...x.rows.map((r) => r.length), 1);
  const widths = Array.from({ length: width }, (_, i) => {
    const longest = Math.max(String(x.header[i] ?? '').length, ...x.rows.map((row) => { const c = row[i]; return c == null ? 0 : typeof c === 'object' ? c.n.length + 4 : c.length; }));
    return Math.min(60, Math.max(11, longest + 3));
  });
  return { width, widths };
}

function sheetXml(x: SheetInput): string {
  const { width, widths } = layout(x);
  const cell = (c: Cell, ref: string, style: number, numStyle = S.num) => {
    if (c === null || c === '') return style ? `<c r="${ref}" s="${style}"/>` : '';
    if (typeof c === 'object') return `<c r="${ref}" s="${numStyle}"><v>${esc(c.n)}</v></c>`;
    return `<c r="${ref}" t="inlineStr"${style ? ` s="${style}"` : ''}><is><t xml:space="preserve">${esc(c)}</t></is></c>`;
  };
  const rows: string[] = [];
  let r = 1;
  x.title.forEach((t, i) => {
    const ht = i === 0 ? 26 : i === 1 ? 19 : 14;
    rows.push(`<row r="${r}" ht="${ht}" customHeight="1">${cell(t, `A${r}`, i === 0 ? S.company : i === 1 ? S.reportTitle : S.note)}</row>`); r++;
  });
  if (x.title.length) r++;
  rows.push(`<row r="${r}" ht="24" customHeight="1">${x.header.map((h, i) => cell(h, `${col(i)}${r}`, x.rows.some((row) => typeof row[i] === 'object' && row[i] !== null) ? S.headerNum : S.header)).join('')}</row>`); const headerRow = r; r++;
  for (const row of x.rows) {
    const first = typeof row[0] === 'string' ? row[0] : '';
    const total = /^(total|الإجمالي|net |صافي|grand )/i.test(first);
    const filled = row.filter((c) => c !== null && c !== '').length;
    const section = !total && filled === 1 && !!first;
    const cells = Array.from({ length: width }, (_, i) => {
      const c = row[i] ?? null;
      return total ? cell(c, `${col(i)}${r}`, S.totalText, S.totalNum) : section ? cell(c, `${col(i)}${r}`, S.section) : cell(c, `${col(i)}${r}`, S.text);
    }).join('');
    rows.push(`<row r="${r}">${cells}</row>`); r++;
  }
  const lastRow = r - 1;
  const cols = widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');
  const landscape = width > 5;
  const footerLeft = (x.footer ?? '').replace(/&/g, '&&').slice(0, 120);
  const drawing = x.logo ? '<drawing r:id="rId1"/>' : '';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`
    + `<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><dimension ref="A1:${col(width - 1)}${lastRow}"/>`
    + `<sheetViews><sheetView showGridLines="0" workbookViewId="0"${x.rightToLeft ? ' rightToLeft="1"' : ''}>`
    + `<pane ySplit="${headerRow}" topLeftCell="A${headerRow + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
    + `<sheetFormatPr defaultRowHeight="15"/><cols>${cols}</cols><sheetData>${rows.join('')}</sheetData>`
    + `<printOptions horizontalCentered="1"/><pageMargins left="0.5" right="0.5" top="0.6" bottom="0.75" header="0.3" footer="0.35"/>`
    + `<pageSetup paperSize="9" orientation="${landscape ? 'landscape' : 'portrait'}" fitToWidth="1" fitToHeight="0"/>`
    + `<headerFooter><oddFooter>&amp;L&amp;8${esc(footerLeft)}&amp;C&amp;8&amp;P / &amp;N&amp;R&amp;8Nusuh Books</oddFooter></headerFooter>${drawing}</worksheet>`;
}

function stylesXml(accentIn?: string): string {
  const a = hex(accentIn), t = tint(a, 0.12);
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.00;[Red]-#,##0.00"/></numFmts>
<fonts count="7"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font>`
    + `<font><b/><sz val="16"/><color rgb="FF${a}"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>`
    + `<font><b/><sz val="12"/><color rgb="FF14213D"/><name val="Calibri"/></font><font><sz val="9"/><color rgb="FF5B6B7B"/><name val="Calibri"/></font>`
    + `<font><b/><sz val="11"/><color rgb="FF${a}"/><name val="Calibri"/></font></fonts>
<fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>`
    + `<fill><patternFill patternType="solid"><fgColor rgb="FF${a}"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FF${t}"/></patternFill></fill></fills>
<borders count="4"><border/><border><bottom style="thin"><color rgb="FF${a}"/></bottom></border>`
    + `<border><bottom style="thin"><color rgb="FFD5DDE5"/></bottom></border>`
    + `<border><top style="thin"><color rgb="FF14213D"/></top><bottom style="double"><color rgb="FF14213D"/></bottom></border></borders>
<cellStyleXfs count="1"><xf/></cellStyleXfs>
<cellXfs count="12"><xf/>`
    + `<xf fontId="3" fillId="2" borderId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>`
    + `<xf numFmtId="164" borderId="2" applyNumberFormat="1" applyBorder="1"/>`
    + `<xf numFmtId="164" fontId="1" borderId="2" applyNumberFormat="1" applyFont="1" applyBorder="1"/>`
    + `<xf fontId="2" applyFont="1" applyAlignment="1"><alignment vertical="center"/></xf>`
    + `<xf fontId="4" applyFont="1" applyAlignment="1"><alignment vertical="center"/></xf>`
    + `<xf fontId="5" applyFont="1" applyAlignment="1"><alignment vertical="center"/></xf>`
    + `<xf borderId="2" applyBorder="1"/>`
    + `<xf fontId="1" fillId="3" borderId="3" applyFont="1" applyFill="1" applyBorder="1"/>`
    + `<xf numFmtId="164" fontId="1" fillId="3" borderId="3" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>`
    + `<xf fontId="6" borderId="1" applyFont="1" applyBorder="1"/>`
    + `<xf fontId="3" fillId="2" borderId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf></cellXfs></styleSheet>`;
}

function drawingParts(x: SheetInput): [string, string][] {
  if (!x.logo) return [];
  const { widths, width } = layout(x);
  const scale = Math.min(1, 50 / x.logo.height, 170 / x.logo.width);
  const w = Math.max(8, Math.round(x.logo.width * scale)), h = Math.max(8, Math.round(x.logo.height * scale));
  const colPx = widths[width - 1]! * PX_PER_CHAR + 5;
  const off = Math.max(0, colPx - w);
  const ext = x.logo.type === 'jpeg' ? 'jpeg' : 'png';
  return [
    ['xl/drawings/drawing1.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">`
      + `<xdr:oneCellAnchor><xdr:from><xdr:col>${width - 1}</xdr:col><xdr:colOff>${off * EMU}</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>${3 * EMU}</xdr:rowOff></xdr:from><xdr:ext cx="${w * EMU}" cy="${h * EMU}"/>`
      + `<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="2" name="Logo" descr="Company logo"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr>`
      + `<xdr:blipFill><a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="rId1"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>`
      + `<xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${w * EMU}" cy="${h * EMU}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic><xdr:clientData/></xdr:oneCellAnchor></xdr:wsDr>`],
    ['xl/drawings/_rels/drawing1.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
      + `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/logo1.${ext}"/></Relationships>`],
    ['xl/worksheets/_rels/sheet1.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
      + `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/></Relationships>`],
  ];
}

export function writeXlsx(x: SheetInput): Uint8Array {
  const name = esc((x.sheetName ?? 'Report').replace(/[\\/?*[\]:]/g, ' ').slice(0, 31));
  const headerRow = x.title.length + (x.title.length ? 1 : 0) + 1;
  const titles = `<definedNames><definedName name="_xlnm.Print_Titles" localSheetId="0">'${name.replace(/'/g, "''")}'!$${headerRow}:$${headerRow}</definedName></definedNames>`;
  const logoExt = x.logo ? (x.logo.type === 'jpeg' ? 'jpeg' : 'png') : null;
  const files: [string, string | Uint8Array][] = [
    ['[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
      + `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>`
      + (logoExt ? `<Default Extension="${logoExt}" ContentType="image/${logoExt}"/>` : '')
      + `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>`
      + `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
      + (x.logo ? `<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>` : '')
      + `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`],
    ['_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
      + `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" `
      + `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${name}" sheetId="1" r:id="rId1"/></sheets>${titles}</workbook>`],
    ['xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
      + `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>`
      + `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml', stylesXml(x.accent)],
    ['xl/worksheets/sheet1.xml', sheetXml(x)],
    ...drawingParts(x),
  ];
  if (x.logo) files.push([`xl/media/logo1.${logoExt}`, x.logo.bytes]);
  return zipStored(files.map(([n, t]) => [n, typeof t === 'string' ? enc.encode(t) : t]));
}

const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (b: Uint8Array) => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

export function zipStored(files: [string, Uint8Array][]): Uint8Array {
  const out: number[] = [], central: number[] = [];
  const u16 = (v: number) => [v & 0xff, (v >>> 8) & 0xff];
  const u32 = (v: number) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
  for (const [name, data] of files) {
    const n = enc.encode(name), c = crc32(data), offset = out.length;
    out.push(...u32(0x04034b50), ...u16(20), ...u16(0x0800), ...u16(0), ...u16(0), ...u16(0x21), ...u32(c), ...u32(data.length), ...u32(data.length), ...u16(n.length), ...u16(0), ...n);
    for (const b of data) out.push(b);
    central.push(...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(0x0800), ...u16(0), ...u16(0), ...u16(0x21), ...u32(c), ...u32(data.length), ...u32(data.length),
      ...u16(n.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(offset), ...n);
  }
  const cd = out.length;
  return new Uint8Array([...out, ...central, ...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(files.length), ...u16(files.length), ...u32(central.length), ...u32(cd), ...u16(0)]);
}

/** "1,234.50" or "-3,680.00" in a report cell becomes a number cell; anything else stays text. */
export function toCell(text: string): Cell {
  const t = text.trim();
  if (/^-?\(?[\d,]+\.\d{2}\)?$/.test(t)) {
    const neg = t.startsWith('-') || t.startsWith('(');
    return { n: `${neg ? '-' : ''}${t.replace(/[-(),]/g, '')}` };
  }
  return t;
}
