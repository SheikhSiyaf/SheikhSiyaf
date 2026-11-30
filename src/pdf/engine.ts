// The PDF layout engine used by every customer-facing document. It draws text in English and Arabic (shaped, right to left, mixed with numbers and Latin
// words), wraps it, paginates tables with a repeated header and no split rows, and puts "Page x of y" on every page. Coordinates here are in points from
// the TOP-LEFT of the page (y grows downward); the engine converts to PDF's bottom-left origin.
//
// Arabic: the subset Arabic font has no digits or Latin, so every character picks its font (Arabic font for Arabic letters, Inter for the rest). Runs are
// ordered by the Unicode bidirectional algorithm (bidi-js); the Arabic glyph shaping and joining is done by fontkit when pdf-lib draws a run. Every Arabic
// run is wrapped in /ActualText so copy and search give back the real Arabic text, not shaped glyphs.
import { readFileSync } from 'node:fs';
import { PDFDocument, PDFFont, PDFPage, PDFName, PDFHexString, PDFOperator, PDFOperatorNames, PDFImage, rgb, type RGB } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import bidiFactory from 'bidi-js';
import type { Lang } from './words.js';

const bidi = (bidiFactory as unknown as () => any)();
export type Weight = 400 | 500 | 600 | 700;
export type Dir = 'ltr' | 'rtl';
export type Align = 'start' | 'end' | 'center';
export const A4 = { w: 595.28, h: 841.89 } as const;

const FONT_FILES = {
  latin: { 400: 'inter-400.woff', 500: 'inter-500.woff', 600: 'inter-600.woff', 700: 'inter-700.woff' },
  arabic: { 400: 'plex-arabic-400.woff', 500: 'plex-arabic-500.woff', 600: 'plex-arabic-600.woff', 700: 'plex-arabic-700.woff' },
} as const;
type Script = 'latin' | 'arabic';
const fileBytes = new Map<string, Uint8Array>();
function bytesOf(name: string): Uint8Array {
  let b = fileBytes.get(name);
  if (!b) { b = new Uint8Array(readFileSync(new URL(`./fonts/${name}`, import.meta.url))); fileBytes.set(name, b); }
  return b;
}
const glyphProbe = new Map<string, any>();
/** Does this font have a glyph for the character? (Used to send digits and punctuation to Inter when the Arabic subset lacks them.) */
function hasGlyph(script: Script, cp: number): boolean {
  const name = FONT_FILES[script][400];
  let f = glyphProbe.get(name);
  if (!f) { f = (fontkit as any).create(Buffer.from(bytesOf(name))); glyphProbe.set(name, f); }
  return f.hasGlyphForCodePoint(cp);
}
const isArabicCp = (cp: number) => (cp >= 0x600 && cp <= 0x6ff) || (cp >= 0x750 && cp <= 0x77f) || (cp >= 0xfb50 && cp <= 0xfdff) || (cp >= 0xfe70 && cp <= 0xfeff);

export function hex(c: string): RGB {
  const m = /^#?([0-9a-f]{6})$/i.exec(c);
  if (!m) throw new Error(`Not a colour: ${c}`);
  const n = parseInt(m[1]!, 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

interface Run { text: string; script: Script; rtl: boolean }

/** Split one line of text into runs in VISUAL order (left to right on the page), each with the font script to draw it in. */
export function visualRuns(line: string, base: Dir): Run[] {
  if (!line) return [];
  const levels = bidi.getEmbeddingLevels(line, base);
  const order = bidi.getReorderedIndices(line, levels);   // character indices, visual order
  const lv = levels.levels;
  const scriptAt = (i: number): Script => {
    const cp = line.codePointAt(i)!;
    if (isArabicCp(cp)) return 'arabic';
    // spaces and punctuation inside a right-to-left stretch stay in the Arabic font when it has them, so the word spacing matches
    if ((lv[i]! & 1) && cp <= 0x7f && !/[0-9A-Za-z]/.test(line[i]!) && hasGlyph('arabic', cp)) return 'arabic';
    return 'latin';
  };
  const runs: Run[] = [];
  let cur: { chars: number[]; script: Script; level: number } | null = null;
  const flush = () => {
    if (!cur) return;
    const rtl = (cur.level & 1) === 1;
    // chars arrive in visual order; an odd-level group is therefore reversed relative to the logical order
    const logical = rtl ? [...cur.chars].reverse() : cur.chars;
    let text = logical.map((i) => line[i]!).join('');
    if (rtl && cur.script === 'latin') {
      // no shaping engine reverses this one for us: draw it visually (reversed), with mirrored brackets
      text = [...cur.chars].map((i) => bidi.getMirroredCharacter(line[i]!) ?? line[i]!).join('');
    } else if (rtl) {
      text = logical.map((i) => bidi.getMirroredCharacter(line[i]!) ?? line[i]!).join('');
    }
    runs.push({ text, script: cur.script, rtl });
    cur = null;
  };
  for (const i of order) {
    const script = scriptAt(i), level = lv[i]!;
    if (cur && (cur.script !== script || cur.level !== level)) flush();
    if (!cur) cur = { chars: [], script, level };
    cur.chars.push(i);
  }
  flush();
  return runs;
}

export interface TextOpts {
  x: number; y: number; w: number;
  size: number; weight?: Weight; color?: string;
  dir?: Dir; align?: Align; lineHeight?: number; maxLines?: number;
}

export class PdfDoc {
  readonly pdf: PDFDocument;
  readonly pages: PDFPage[] = [];
  page!: PDFPage;
  /** Where the next block starts (points from the top). */
  y = 0;
  readonly margin: { top: number; right: number; bottom: number; left: number };
  /** Drawn at the top of every new page (not the first one if the caller draws it itself). */
  onNewPage?: (doc: PdfDoc) => void;
  private fonts = new Map<string, PDFFont>();
  readonly size: { w: number; h: number };

  private constructor(pdf: PDFDocument, size: { w: number; h: number }, margin: { top: number; right: number; bottom: number; left: number }) {
    this.pdf = pdf; this.size = size; this.margin = margin;
  }
  static async create(o: { title: string; author?: string; subject?: string; lang: Lang; size?: { w: number; h: number }; margin?: Partial<PdfDoc['margin']>; producer?: string }): Promise<PdfDoc> {
    const pdf = await PDFDocument.create({ updateMetadata: false });
    pdf.registerFontkit(fontkit as any);
    pdf.setTitle(o.title); pdf.setAuthor(o.author ?? ''); pdf.setSubject(o.subject ?? '');
    pdf.setProducer(o.producer ?? 'Nusuh Books'); pdf.setCreator('Nusuh Books');
    pdf.setLanguage(o.lang === 'ar' ? 'ar-SA' : 'en-GB');
    const d = new PdfDoc(pdf, o.size ?? A4, { top: 40, right: 40, bottom: 48, left: 40, ...o.margin });
    d.newPage(false);
    return d;
  }

  get pageBottom() { return this.size.h - this.margin.bottom; }
  get contentW() { return this.size.w - this.margin.left - this.margin.right; }
  get pageCount() { return this.pages.length; }

  newPage(callHook = true) {
    this.page = this.pdf.addPage([this.size.w, this.size.h]);
    this.pages.push(this.page);
    this.y = this.margin.top;
    if (callHook) this.onNewPage?.(this);
  }
  /** Start a new page unless `h` points fit above the bottom margin. Returns true if it started one. */
  ensure(h: number): boolean {
    if (this.y + h <= this.pageBottom + 0.01) return false;
    this.newPage();
    return true;
  }

  async font(script: Script, weight: Weight): Promise<PDFFont> {
    const key = `${script}${weight}`;
    let f = this.fonts.get(key);
    if (!f) {
      f = await this.pdf.embedFont(bytesOf(FONT_FILES[script][weight]), { subset: true });
      this.fonts.set(key, f);
    }
    return f;
  }
  /** Embed every weight the document will use up front, so drawing is synchronous. */
  async preload(weights: Weight[] = [400, 500, 600, 700], scripts: Script[] = ['latin', 'arabic']) {
    for (const s of scripts) for (const w of weights) await this.font(s, w);
  }
  private fontNow(script: Script, weight: Weight): PDFFont {
    const f = this.fonts.get(`${script}${weight}`);
    if (!f) throw new Error(`Font ${script} ${weight} was not preloaded.`);
    return f;
  }

  private widthOfRuns(runs: Run[], size: number, weight: Weight): number {
    let w = 0;
    for (const r of runs) w += this.fontNow(r.script, weight).widthOfTextAtSize(r.text, size);
    return w;
  }
  /** Width of one line of text in points. */
  measure(line: string, size: number, weight: Weight = 400, dir: Dir = 'ltr'): number {
    return this.widthOfRuns(visualRuns(line, dir), size, weight);
  }

  /** Break text into lines that fit `w` points (words stay whole unless one alone is too wide; then it is cut by characters). Newlines are kept. */
  wrap(text: string, w: number, size: number, weight: Weight = 400, dir: Dir = 'ltr'): string[] {
    const out: string[] = [];
    for (const para of text.split(/\r?\n/)) {
      if (para === '') { out.push(''); continue; }
      let line = '';
      for (const word of para.split(/ +/)) {
        const cand = line ? `${line} ${word}` : word;
        if (this.measure(cand, size, weight, dir) <= w + 0.01) { line = cand; continue; }
        if (line) { out.push(line); line = ''; }
        if (this.measure(word, size, weight, dir) <= w + 0.01) { line = word; continue; }
        // a single word wider than the box (a long reference, an IBAN): cut it by characters
        let piece = '';
        for (const ch of word) {
          if (piece && this.measure(piece + ch, size, weight, dir) > w + 0.01) { out.push(piece); piece = ''; }
          piece += ch;
        }
        line = piece;
      }
      out.push(line);
    }
    return out;
  }

  lineHeightOf(o: { size: number; lineHeight?: number }): number { return o.lineHeight ?? Math.round(o.size * 1.4 * 10) / 10; }
  /** How tall a wrapped block of text will be (no drawing). */
  textHeight(text: string, o: Pick<TextOpts, 'w' | 'size' | 'weight' | 'dir' | 'lineHeight' | 'maxLines'>): number {
    let lines = this.wrap(text, o.w, o.size, o.weight ?? 400, o.dir ?? 'ltr');
    if (o.maxLines) lines = lines.slice(0, o.maxLines);
    return lines.length * this.lineHeightOf(o);
  }

  private drawRun(page: PDFPage, run: Run, x: number, baseline: number, size: number, weight: Weight, color: RGB) {
    const font = this.fontNow(run.script, weight);
    const arabic = run.script === 'arabic' && [...run.text].some((c) => isArabicCp(c.codePointAt(0)!));
    if (arabic) {
      const dict = this.pdf.context.obj({ ActualText: PDFHexString.fromText(run.text) });
      page.pushOperators(PDFOperator.of(PDFOperatorNames.BeginMarkedContentSequence, [PDFName.of('Span'), dict as any]));
    }
    page.drawText(run.text, { x, y: this.size.h - baseline, size, font, color });
    if (arabic) page.pushOperators(PDFOperator.of(PDFOperatorNames.EndMarkedContent));
  }

  /** Draw one line; returns its width. `y` is the top of the line box. */
  line(text: string, o: Omit<TextOpts, 'maxLines'>, page: PDFPage = this.page): number {
    const weight = o.weight ?? 400, dir = o.dir ?? 'ltr';
    const runs = visualRuns(text, dir);
    const width = this.widthOfRuns(runs, o.size, weight);
    const align = o.align ?? 'start';
    const left = align === 'center' ? o.x + (o.w - width) / 2 : (align === 'start') === (dir === 'ltr') ? o.x : o.x + o.w - width;
    const lh = this.lineHeightOf(o);
    const baseline = o.y + (lh - o.size) / 2 + o.size * 0.8;   // sits the text in the middle of its line box
    const color = hex(o.color ?? '#1a1a1a');
    let cx = left;
    for (const r of runs) { this.drawRun(page, r, cx, baseline, o.size, weight, color); cx += this.fontNow(r.script, weight).widthOfTextAtSize(r.text, o.size); }
    return width;
  }

  /** Draw wrapped text in a box; returns the height used. */
  text(text: string, o: TextOpts, page: PDFPage = this.page): number {
    const weight = o.weight ?? 400, dir = o.dir ?? 'ltr';
    let lines = this.wrap(text, o.w, o.size, weight, dir);
    if (o.maxLines && lines.length > o.maxLines) {
      lines = lines.slice(0, o.maxLines);
      let last = lines[o.maxLines - 1]!;
      while (last && this.measure(last + '…', o.size, weight, dir) > o.w) last = last.slice(0, -1);
      lines[o.maxLines - 1] = last.trimEnd() + '…';
    }
    const lh = this.lineHeightOf(o);
    lines.forEach((l, i) => { if (l) this.line(l, { ...o, y: o.y + i * lh }, page); });
    return lines.length * lh;
  }

  // ---------------------------------------------------------------- shapes
  rect(x: number, y: number, w: number, h: number, o: { fill?: string; stroke?: string; lineWidth?: number; radius?: number; opacity?: number } = {}, page: PDFPage = this.page) {
    const r = Math.min(o.radius ?? 0, w / 2, h / 2);
    const common = { color: o.fill ? hex(o.fill) : undefined, borderColor: o.stroke ? hex(o.stroke) : undefined, borderWidth: o.stroke ? (o.lineWidth ?? 0.75) : 0, opacity: o.opacity };
    if (r <= 0) { page.drawRectangle({ x, y: this.size.h - y - h, width: w, height: h, ...common }); return; }
    const p = `M ${r} 0 L ${w - r} 0 Q ${w} 0 ${w} ${r} L ${w} ${h - r} Q ${w} ${h} ${w - r} ${h} L ${r} ${h} Q 0 ${h} 0 ${h - r} L 0 ${r} Q 0 0 ${r} 0 Z`;
    page.drawSvgPath(p, { x, y: this.size.h - y, color: common.color, borderColor: common.borderColor, borderWidth: common.borderWidth, opacity: o.opacity });
  }
  hline(x1: number, x2: number, y: number, o: { color?: string; width?: number } = {}, page: PDFPage = this.page) {
    page.drawLine({ start: { x: x1, y: this.size.h - y }, end: { x: x2, y: this.size.h - y }, thickness: o.width ?? 0.5, color: hex(o.color ?? '#d9d9d9') });
  }
  /** A left-to-right colour fade drawn as thin stripes (works in every viewer, no shading objects). */
  gradient(x: number, y: number, w: number, h: number, from: string, to: string, page: PDFPage = this.page) {
    const a = hex(from), b = hex(to), steps = 64;
    for (let i = 0; i < steps; i++) {
      const t = i / (steps - 1);
      page.drawRectangle({ x: x + (w * i) / steps, y: this.size.h - y - h, width: w / steps + 0.4, height: h, color: rgb(a.red + (b.red - a.red) * t, a.green + (b.green - a.green) * t, a.blue + (b.blue - a.blue) * t) });
    }
  }
  async image(bytes: Uint8Array, kind: 'png' | 'jpg', x: number, y: number, w: number, h: number, page: PDFPage = this.page) {
    const img: PDFImage = kind === 'png' ? await this.pdf.embedPng(bytes) : await this.pdf.embedJpg(bytes);
    page.drawImage(img, { x, y: this.size.h - y - h, width: w, height: h });
  }

  // ---------------------------------------------------------------- tables
  /**
   * A table that flows over pages: the header row repeats on every page and a row is never split between pages. Column widths are fractions of `w`.
   * Cells may be wrapped text. Right-to-left documents list the columns from the right (the caller passes `dir`).
   */
  table(o: {
    x: number; w: number; dir: Dir; size?: number; pad?: number;
    cols: { frac: number; align?: Align; head: string }[];
    rows: string[][];
    headFill?: string; headColor?: string; zebra?: string; ruleColor?: string; bodyColor?: string;
    /** Called after each row so the caller can add cell decorations; rarely needed. */
    rowWeight?: (row: string[], i: number) => Weight;
  }): void {
    const size = o.size ?? 9, pad = o.pad ?? 6, lh = this.lineHeightOf({ size });
    const total = o.cols.reduce((s, c) => s + c.frac, 0);
    const widths = o.cols.map((c) => (o.w * c.frac) / total);
    // column x positions: LTR left to right; RTL from the right edge
    const xs: number[] = [];
    let acc = 0;
    for (const cw of widths) { xs.push(o.dir === 'rtl' ? o.x + o.w - acc - cw : o.x + acc); acc += cw; }
    const cellH = (text: string, i: number, weight: Weight) => this.wrap(text, widths[i]! - pad * 2, size, weight, o.dir).length * lh + pad * 2 - 2;
    const drawHead = () => {
      const h = Math.max(...o.cols.map((c, i) => cellH(c.head, i, 600)));
      this.ensure(h + 2);
      this.rect(o.x, this.y, o.w, h, { fill: o.headFill ?? '#f1f3f5' });
      o.cols.forEach((c, i) => this.text(c.head, { x: xs[i]! + pad, y: this.y + pad - 1, w: widths[i]! - pad * 2, size, weight: 600, color: o.headColor ?? '#444444', dir: o.dir, align: c.align ?? 'start' }));
      this.y += h;
    };
    drawHead();
    o.rows.forEach((row, ri) => {
      const wt = o.rowWeight?.(row, ri) ?? 400;
      const h = Math.max(...row.map((t, i) => cellH(t, i, wt)));
      // never split a row; start a new page with the header again
      if (this.y + h > this.pageBottom + 0.01) { this.newPage(); drawHead(); }
      if (o.zebra && ri % 2 === 1) this.rect(o.x, this.y, o.w, h, { fill: o.zebra });
      row.forEach((t, i) => this.text(t, { x: xs[i]! + pad, y: this.y + pad - 1, w: widths[i]! - pad * 2, size, weight: wt, color: o.bodyColor ?? '#1a1a1a', dir: o.dir, align: o.cols[i]!.align ?? 'start' }));
      this.y += h;
      this.hline(o.x, o.x + o.w, this.y, { color: o.ruleColor ?? '#e3e6ea' });
    });
  }

  /** Run `fn` on every page (footers, "Page x of y", watermarks) once the page count is known. */
  eachPage(fn: (page: PDFPage, index: number, total: number) => void) {
    this.pages.forEach((p, i) => fn(p, i, this.pages.length));
  }
  save(): Promise<Uint8Array> { return this.pdf.save({ useObjectStreams: false }); }
}

/** "Page 2 of 3" / "صفحة 2 من 3". */
export function pageLabel(lang: Lang, n: number, total: number): string {
  return lang === 'ar' ? `صفحة ${n} من ${total}` : `Page ${n} of ${total}`;
}
