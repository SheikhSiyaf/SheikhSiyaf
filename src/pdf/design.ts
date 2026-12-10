// The shared look of every PDF document (the "Nusuh Books document templates" design): a thin colour strip at the top of
// each page, the company mark and name, a dark title banner in both languages, a grid of the document's facts, boxed
// parties, a dark total bar and signature boxes. Only drawing helpers here: what is printed is decided by each document.
import { PdfDoc, pageLabel, type Weight } from './engine.js';

export type Pair = readonly [string, string];
export const GREY = '#5b6470', RULE = '#d9dde2', TINT = '#eef3f3', AMBER = '#fdf3e0';

/** The colour darkened (f below 1). */
export function shade(c: string, f: number): string {
  const n = parseInt(c.replace('#', ''), 16);
  const ch = (v: number) => Math.max(0, Math.min(255, Math.round(v * f))).toString(16).padStart(2, '0');
  return `#${ch((n >> 16) & 255)}${ch((n >> 8) & 255)}${ch(n & 255)}`;
}
/** The colour mixed with white: a is how much of the colour stays (0 to 1). */
export function tint(c: string, a: number): string {
  const n = parseInt(c.replace('#', ''), 16);
  const ch = (v: number) => Math.round(255 - (255 - v) * a).toString(16).padStart(2, '0');
  return `#${ch((n >> 16) & 255)}${ch((n >> 8) & 255)}${ch(n & 255)}`;
}

export function topStrip(doc: PdfDoc, accent: string) {
  doc.eachPage((page) => doc.gradient(0, 0, doc.size.w, 5, shade(accent, 0.55), tint(accent, 0.6), page));
}

const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => [...w][0]!.toUpperCase()).join('') || 'NB';

/** The company mark (its logo, or its initials in a coloured square) and its name in both languages. */
export async function header(doc: PdfDoc, o: { nameEn: string; nameAr: string | null; logo: { bytes: Uint8Array; kind: 'png' | 'jpg' } | null; accent: string }) {
  const X = doc.margin.left, W = doc.contentW, y0 = doc.y, half = W / 2 - 6;
  let markW = 40;
  if (o.logo) {
    const img = await doc.pdf[o.logo.kind === 'png' ? 'embedPng' : 'embedJpg'](o.logo.bytes);
    const s = Math.min(120 / img.width, 40 / img.height, 1);
    markW = img.width * s;
    await doc.image(o.logo.bytes, o.logo.kind, X, y0, markW, img.height * s);
  } else {
    doc.rect(X, y0, 40, 40, { fill: shade(o.accent, 0.6), radius: 10 });
    doc.line(initials(o.nameEn), { x: X, y: y0 + 11, w: 40, size: 15, weight: 700, color: '#ffffff', align: 'center' });
  }
  doc.text(o.nameEn, { x: X + markW + 10, y: y0 + 8, w: half - markW - 10, size: 13, weight: 700, maxLines: 2 });
  if (o.nameAr) doc.text(o.nameAr, { x: X + W / 2 + 6, y: y0 + 8, w: half, size: 13, weight: 700, dir: 'rtl', align: 'start', maxLines: 2 });
  doc.y = y0 + 48;
}

/** The dark title banner: title and one line under it in English (left) and Arabic (right). */
export function banner(doc: PdfDoc, o: { accent: string; title: Pair; sub: Pair; badge?: string }) {
  const X = doc.margin.left, W = doc.contentW, y = doc.y, h = 56;
  doc.rect(X, y, W, h, { fill: shade(o.accent, 0.5), radius: 10 });
  doc.line(o.title[0], { x: X + 20, y: y + 8, w: W / 2, size: 19, weight: 700, color: '#ffffff' });
  if (o.badge) {
    const tw = doc.measure(o.title[0], 19, 700), bx = X + 20 + tw + 10;
    doc.rect(bx, y + 14, 54, 17, { fill: '#f5b83d', radius: 8 });
    doc.line(o.badge, { x: bx, y: y + 15, w: 54, size: 7.5, weight: 700, color: '#3a2a00', align: 'center' });
  }
  doc.text(o.sub[0], { x: X + 20, y: y + 34, w: W / 2 - 20, size: 8.5, color: '#d6ebe7', maxLines: 1 });
  doc.line(o.title[1], { x: X + W / 2, y: y + 8, w: W / 2 - 20, size: 19, weight: 700, color: '#ffffff', dir: 'rtl', align: 'start' });
  doc.text(o.sub[1], { x: X + W / 2, y: y + 34, w: W / 2 - 20, size: 8.5, color: '#d6ebe7', dir: 'rtl', align: 'start', maxLines: 1 });
  doc.y = y + h + 10;
}

/** A tinted box of facts, three to a row: the English label left, the Arabic label right, the value under them. */
export function factsGrid(doc: PdfDoc, cells: { label: Pair; value: string }[]) {
  const X = doc.margin.left, W = doc.contentW, cw = W / 3, ch = 38;
  const rows = Math.ceil(cells.length / 3);
  doc.ensure(rows * ch + 10);
  const y = doc.y;
  doc.rect(X, y, W, rows * ch, { fill: TINT, stroke: RULE, radius: 8 });
  cells.forEach((c, i) => {
    const cx = X + (i % 3) * cw, cy = y + Math.floor(i / 3) * ch;
    if (i % 3 > 0) doc.rect(cx, cy + 7, 0.75, ch - 14, { fill: RULE });
    if (i % 3 === 0 && i >= 3) doc.hline(X + 10, X + W - 10, cy, { color: RULE });
    doc.line(c.label[0], { x: cx + 10, y: cy + 5, w: cw - 20, size: 7.5, color: GREY });
    doc.line(c.label[1], { x: cx + 10, y: cy + 5, w: cw - 20, size: 7.5, color: GREY, dir: 'rtl', align: 'start' });
    doc.text(c.value, { x: cx + 10, y: cy + 19, w: cw - 20, size: 10.5, weight: 700, maxLines: 1 });
  });
  doc.y = y + rows * ch + 10;
}

export interface PartyBox {
  title: Pair; name: string; nameAr: string | null; address: string | null;
  ids: { label: Pair; value: string }[];
}
/** A boxed party: a coloured title chip, the name in both languages, the address, then the tax and commercial numbers. */
export function partyCard(doc: PdfDoc, p: PartyBox, x: number, w: number, accent: string, draw: boolean): number {
  const y0 = doc.y;
  let y = y0 + 8;
  if (draw) {
    doc.rect(x + 8, y, w - 16, 18, { fill: tint(accent, 0.16), radius: 5 });
    doc.line(p.title[0].toUpperCase(), { x: x + 16, y: y + 2, w: w / 2, size: 7.5, weight: 700, color: shade(accent, 0.8) });
    doc.line(p.title[1], { x: x + 16, y: y + 2, w: w - 32, size: 8, weight: 700, color: shade(accent, 0.8), dir: 'rtl', align: 'start' });
  }
  y += 26;
  const inner = w - 24;
  const put = (t: string, o: { size: number; weight?: Weight; dir?: 'rtl' | 'ltr'; align?: 'start' | 'end'; color?: string }) => {
    const opts = { x: x + 12, y, w: inner, ...o };
    y += draw ? doc.text(t, opts) : doc.textHeight(t, opts);
  };
  put(p.name, { size: 10.5, weight: 700 });
  if (p.nameAr) put(p.nameAr, { size: 10.5, weight: 700, dir: 'rtl', align: 'start' });
  if (p.address) put(p.address, { size: 8.5, color: GREY });
  y += 4;
  if (p.ids.length) {
    if (draw) doc.hline(x + 12, x + w - 12, y, { color: RULE });
    y += 5;
    for (const id of p.ids) {
      if (draw) {
        doc.line(id.label[0], { x: x + 12, y, w: inner, size: 8, color: GREY });
        doc.line(id.value, { x: x + 12, y, w: inner, size: 9, weight: 700, align: 'center' });
        doc.line(id.label[1], { x: x + 12, y, w: inner, size: 8, color: GREY, dir: 'rtl', align: 'start' });
      }
      y += 15;
    }
  }
  return y - y0 + 4;
}

/** Two party cards side by side, equal height. */
export function partyRow(doc: PdfDoc, left: PartyBox, right: PartyBox, accent: string) {
  const X = doc.margin.left, W = doc.contentW, half = (W - 12) / 2;
  const h = Math.max(partyCard(doc, left, X, half, accent, false), partyCard(doc, right, X + half + 12, half, accent, false));
  doc.ensure(h + 8);
  doc.rect(X, doc.y, half, h, { stroke: RULE, radius: 8 });
  doc.rect(X + half + 12, doc.y, half, h, { stroke: RULE, radius: 8 });
  partyCard(doc, left, X, half, accent, true); partyCard(doc, right, X + half + 12, half, accent, true);
  doc.y += h + 10;
}

/** A small card with a title (English left, Arabic right) and wrapped text; returns the height used so cards can sit side by side. */
export function infoCard(doc: PdfDoc, o: { x: number; w: number; title: Pair; en?: string | null; ar?: string | null; accent: string; fill?: string; titleColor?: string }, draw: boolean): number {
  const inner = o.w - 24;
  const hEn = o.en ? doc.textHeight(o.en, { w: inner, size: 9 }) : 0, hAr = o.ar ? doc.textHeight(o.ar, { w: inner, size: 9.5, dir: 'rtl' }) : 0;
  const h = 12 + 14 + hEn + (hEn && hAr ? 2 : 0) + hAr + 12;
  if (!draw) return h;
  const y = doc.y, c = o.titleColor ?? shade(o.accent, 0.85);
  doc.rect(o.x, y, o.w, h, { stroke: RULE, fill: o.fill, radius: 8 });
  doc.line(o.title[0].toUpperCase(), { x: o.x + 12, y: y + 9, w: inner, size: 7.5, weight: 700, color: c });
  doc.line(o.title[1], { x: o.x + 12, y: y + 9, w: inner, size: 8, weight: 700, color: c, dir: 'rtl', align: 'start' });
  let ty = y + 26;
  if (o.en) ty += doc.text(o.en, { x: o.x + 12, y: ty, w: inner, size: 9 }) + 2;
  if (o.ar) doc.text(o.ar, { x: o.x + 12, y: ty, w: inner, size: 9.5, dir: 'rtl', align: 'start' });
  return h;
}

/** Cards side by side across the page; empty ones are left out. */
export function cardRow(doc: PdfDoc, cards: { title: Pair; en?: string | null; ar?: string | null; fill?: string; titleColor?: string }[], accent: string) {
  const list = cards.filter((c) => c.en || c.ar);
  if (!list.length) return;
  const X = doc.margin.left, W = doc.contentW, gap = 12, w = (W - gap * (list.length - 1)) / list.length;
  const h = Math.max(...list.map((c, i) => infoCard(doc, { ...c, x: X + i * (w + gap), w, accent }, false)));
  doc.ensure(h + 10);
  list.forEach((c, i) => {
    const hh = infoCard(doc, { ...c, x: X + i * (w + gap), w, accent }, false);
    void hh;
    infoCard(doc, { ...c, x: X + i * (w + gap), w, accent }, true);
  });
  doc.y += h + 10;
}

/** A banner-style notice (amber), English left and Arabic right-aligned beneath it. */
export function notice(doc: PdfDoc, o: { title?: Pair; en: string; ar?: string | null; fill?: string; titleColor?: string; accent: string }) {
  const X = doc.margin.left, W = doc.contentW, inner = W - 28;
  const hEn = doc.textHeight(o.en, { w: inner, size: 9 }), hAr = o.ar ? doc.textHeight(o.ar, { w: inner, size: 9.5, dir: 'rtl' }) : 0;
  const hasT = Boolean(o.title);
  const h = 12 + (hasT ? 14 : 0) + hEn + (hAr ? 2 : 0) + hAr + 12;
  doc.ensure(h + 10);
  const y = doc.y;
  doc.rect(X, y, W, h, { fill: o.fill ?? AMBER, radius: 8 });
  let ty = y + 11;
  if (o.title) {
    const c = o.titleColor ?? '#8a5a00';
    doc.line(o.title[0].toUpperCase(), { x: X + 14, y: ty, w: inner, size: 7.5, weight: 700, color: c });
    doc.line(o.title[1], { x: X + 14, y: ty, w: inner, size: 8, weight: 700, color: c, dir: 'rtl', align: 'start' });
    ty += 14;
  }
  ty += doc.text(o.en, { x: X + 14, y: ty, w: inner, size: 9 }) + 2;
  if (o.ar) doc.text(o.ar, { x: X + 14, y: ty, w: inner, size: 9.5, dir: 'rtl', align: 'start' });
  doc.y = y + h + 10;
}

/** A total line: English label over the Arabic one on the left, the figure on the right. */
export function totalRow(doc: PdfDoc, x: number, w: number, label: Pair, value: string) {
  doc.line(label[0], { x: x + 4, y: doc.y + 3, w: w - 130, size: 9.5, weight: 500 });
  doc.line(label[1], { x: x + 4, y: doc.y + 15, w: w - 130, size: 8, color: GREY, dir: 'rtl', align: 'start' });
  doc.line(value, { x: x + w - 124, y: doc.y + 8, w: 120, size: 11, weight: 700, align: 'end' });
  doc.y += 28;
  doc.hline(x, x + w, doc.y, { color: RULE });
}
/** The dark bar that carries the amount to pay. */
export function totalBar(doc: PdfDoc, x: number, w: number, accent: string, label: Pair, currency: string, value: string) {
  const y = doc.y + 8, h = 46;
  doc.rect(x, y, w, h, { fill: shade(accent, 0.5), radius: 9 });
  doc.line(label[0], { x: x + 12, y: y + 8, w: w - 124, size: 8.5, weight: 700, color: '#ffffff' });
  doc.line(label[1], { x: x + 12, y: y + 23, w: w - 124, size: 8, color: '#cfe6e1', dir: 'rtl', align: 'start' });
  doc.line(currency, { x: x + w - 108, y: y + 6, w: 96, size: 7.5, weight: 600, color: '#cfe6e1', align: 'end' });
  doc.line(value, { x: x + w - 108, y: y + 16, w: 96, size: 16, weight: 700, color: '#ffffff', align: 'end' });
  doc.y = y + h + 4;
}

/** Signature boxes along the page: a title in both languages and a line to sign on. */
export function signatureBoxes(doc: PdfDoc, titles: Pair[], accent: string) {
  const X = doc.margin.left, W = doc.contentW, gap = 10, w = (W - gap * (titles.length - 1)) / titles.length, h = 66;
  doc.ensure(h + 10);
  const y = doc.y;
  titles.forEach((t, i) => {
    const x = X + i * (w + gap), c = shade(accent, 0.85);
    doc.rect(x, y, w, h, { stroke: RULE, radius: 8 });
    doc.text(t[0].toUpperCase(), { x: x + 10, y: y + 8, w: w - 20, size: 7.5, weight: 700, color: c, maxLines: 2 });
    doc.line(t[1], { x: x + 10, y: y + 8, w: w - 20, size: 8, weight: 700, color: c, dir: 'rtl', align: 'start' });
    doc.hline(x + 10, x + w - 10, y + h - 14, { color: '#1a1a1a', width: 0.6 });
  });
  doc.y = y + h + 10;
}

/** The company's stamp image and how large to print it. */
export interface StampImage { bytes: Uint8Array; kind: 'png' | 'jpg'; size: 'small' | 'medium' | 'large' }
const STAMP_PT = { small: 70, medium: 100, large: 130 } as const;
/** The company's stamp, in a block of its own at the right, after the signature boxes and before the footer. It takes its own space,
 *  so it never covers a total, a required field or the QR code. */
export async function stampBlock(doc: PdfDoc, s: StampImage) {
  const img = await doc.pdf[s.kind === 'png' ? 'embedPng' : 'embedJpg'](s.bytes);
  const max = STAMP_PT[s.size], k = Math.min(max / img.width, max / img.height, 1), w = img.width * k, h = img.height * k;
  doc.ensure(h + 12);
  await doc.image(s.bytes, s.kind, doc.margin.left + doc.contentW - w, doc.y + 2, w, h);
  doc.y += h + 10;
}

/** Three figure boxes in a row (the last one dark): used under a credit or debit note and in the statement. */
export function figureBoxes(doc: PdfDoc, boxes: { label: Pair; value: string; dark?: boolean }[], accent: string) {
  const X = doc.margin.left, W = doc.contentW, gap = 8, w = (W - gap * (boxes.length - 1)) / boxes.length, h = 62;
  doc.ensure(h + 10);
  const y = doc.y;
  boxes.forEach((b, i) => {
    const x = X + i * (w + gap), fg = b.dark ? '#ffffff' : '#1a1a1a', lg = b.dark ? '#cfe6e1' : GREY;
    doc.rect(x, y, w, h, b.dark ? { fill: shade(accent, 0.5), radius: 8 } : { fill: TINT, radius: 8 });
    doc.text(b.label[0], { x: x + 10, y: y + 7, w: w - 20, size: 8, color: lg, maxLines: 1 });
    doc.text(b.label[1], { x: x + 10, y: y + 19, w: w - 20, size: 8, color: lg, dir: 'rtl', align: 'start', maxLines: 1 });
    doc.line(b.value, { x: x + 10, y: y + 38, w: w - 20, size: 14, weight: 700, color: fg });
  });
  doc.y = y + h + 10;
}

/** The footer on every page: company and tax number, the page count in both languages, and the "created with" line. */
export function footer(doc: PdfDoc, o: { left: string; madeWith: Pair | null }) {
  const X = doc.margin.left, W = doc.contentW;
  doc.eachPage((page, n, total) => {
    const fy = doc.size.h - 32;
    doc.hline(X, X + W, fy - 6, { color: RULE }, page);
    doc.line(o.left, { x: X, y: fy, w: W / 2, size: 7.5, color: GREY }, page);
    doc.line(`${pageLabel('en', n + 1, total)} · ${pageLabel('ar', n + 1, total)}`, { x: X + W / 2, y: fy, w: W / 2, size: 7.5, color: GREY, align: 'end' }, page);
    if (o.madeWith) doc.line(`${o.madeWith[0]} · ${o.madeWith[1]}`, { x: X, y: fy + 11, w: W, size: 7, color: GREY, align: 'center' }, page);
  });
}
