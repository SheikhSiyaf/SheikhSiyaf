// Reading a bank statement PDF into rows of text, in the browser or in Node, with no AI.
// A statement that a bank gives you from its online banking is a PDF with real text in it. The text comes out with its position on the page;
// from the positions this file rebuilds the table: it finds the header line (Date, Description, Debit, Credit, Balance, in English or Arabic),
// takes the columns from it, and puts each piece of text into its column. The rows go into the ordinary statement import (statement.ts), whose
// preview shows every line before anything is saved, and whose server checks, duplicate protection, matching and reconciliation are unchanged.
// A scanned or photographed statement has no text and is refused: it would need a reader that is not part of this.
import { detectLayout, latinDigits } from './statement.js';

export type PdfErrorCode = 'password' | 'noText' | 'noTable' | 'tooBig' | 'unreadable';
export class PdfStatementError extends Error {
  constructor(public readonly code: PdfErrorCode) { super(code); this.name = 'PdfStatementError'; }
}

/** Limits, so a huge or hostile file cannot hang the browser. A month of a busy account is a few dozen pages. */
export const MAX_PDF_BYTES = 10 * 1024 * 1024;
export const MAX_PDF_PAGES = 80;
export const MAX_PDF_ITEMS = 40_000;

/** A piece of text with its place on the page: x is the left edge, y the baseline measured down from the top, w the width, h the text height. */
export interface PdfRun { str: string; x: number; y: number; w: number; h: number; page: number }

// ------------------------------------------------------------------ pulling the text out of a PDF (pdf.js)
interface PdfPageLike {
  getViewport(o: { scale: number }): { transform: number[] };
  getTextContent(): Promise<{ items: Array<{ str?: string; transform?: number[]; width?: number }> }>;
  cleanup?(): void;
}
interface PdfDocLike { numPages: number; getPage(n: number): Promise<PdfPageLike>; destroy(): Promise<void> }
/** The little of pdf.js this needs, so the same code runs with the browser build and the Node build. */
export interface PdfJsLike {
  getDocument(src: Record<string, unknown>): { promise: Promise<PdfDocLike> };
  Util: { transform(a: number[], b: number[]): number[] };
}

export async function readPdfRuns(pdfjs: PdfJsLike, bytes: Uint8Array): Promise<PdfRun[]> {
  if (bytes.length > MAX_PDF_BYTES) throw new PdfStatementError('tooBig');
  let doc: PdfDocLike;
  try {
    doc = await pdfjs.getDocument({ data: bytes, isEvalSupported: false, enableXfa: false, disableFontFace: true, useSystemFonts: false, verbosity: 0 }).promise;
  } catch (e) {
    throw new PdfStatementError((e as { name?: string })?.name === 'PasswordException' ? 'password' : 'unreadable');
  }
  try {
    if (doc.numPages > MAX_PDF_PAGES) throw new PdfStatementError('tooBig');
    const runs: PdfRun[] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const view = page.getViewport({ scale: 1 }).transform;
      for (const it of (await page.getTextContent()).items) {
        if (typeof it.str !== 'string' || !it.str.trim() || !it.transform) continue;
        if (runs.length >= MAX_PDF_ITEMS) throw new PdfStatementError('tooBig');
        const m = pdfjs.Util.transform(view, it.transform);
        runs.push({ str: it.str, x: m[4]!, y: m[5]!, w: it.width ?? 0, h: Math.hypot(m[2]!, m[3]!) || 8, page: p });
      }
      page.cleanup?.();
    }
    return runs;
  } catch (e) {
    if (e instanceof PdfStatementError) throw e;
    throw new PdfStatementError('unreadable');
  } finally {
    await doc.destroy().catch(() => undefined);
  }
}

/** A PDF's bytes to the rows the statement import reads. `pdfjs` is the pdf.js module. */
export async function readPdfStatementRows(pdfjs: PdfJsLike, bytes: Uint8Array): Promise<string[][]> {
  return rowsFromRuns(await readPdfRuns(pdfjs, bytes));
}

// ------------------------------------------------------------------ from positioned text to table rows
/** An amount as banks print it: always with its decimals ("1,234.50", "(99.00)", "250.00 CR", "-12.50"). A reference or a date is not one. */
const AMOUNT = /^[(\-+]?\s*\d[\d,٬]*[.٫]\d{1,2}\)?(\s?(CR|DR)\.?)?-?$/i;
const isAmount = (s: string) => AMOUNT.test(latinDigits(s).trim());

interface Cell { str: string; x0: number; x1: number }
interface Line { y: number; h: number; page: number; cells: Cell[] }

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)]! : 8; };

/** Groups the page's text into lines (same height, within half a line) and joins the pieces that touch into one cell ("Transaction" + "Date"). */
function toLines(runs: PdfRun[]): Line[] {
  const lines: Line[] = [];
  for (const page of [...new Set(runs.map((r) => r.page))].sort((a, b) => a - b)) {
    const on = runs.filter((r) => r.page === page).sort((a, b) => a.y - b.y || a.x - b.x);
    const tol = Math.max(1.5, 0.45 * median(on.map((r) => r.h)));
    const groups: PdfRun[][] = [];
    for (const r of on) {
      const g = groups.at(-1);
      if (g && Math.abs(r.y - g[0]!.y) <= tol) g.push(r); else groups.push([r]);
    }
    for (const g of groups) {
      g.sort((a, b) => a.x - b.x);
      const h = median(g.map((r) => r.h));
      const cells: Cell[] = [];
      for (const r of g) {
        const last = cells.at(-1);
        const gap = last ? r.x - last.x1 : Infinity;
        if (last && gap <= 0.6 * h) { last.str += (gap > 0.15 * h ? ' ' : '') + r.str.trim(); last.x1 = Math.max(last.x1, r.x + r.w); }
        else cells.push({ str: r.str.trim(), x0: r.x, x1: r.x + r.w });
      }
      lines.push({ y: g.reduce((s, r) => s + r.y, 0) / g.length, h, page, cells });
    }
  }
  return lines;
}

/** A header can be one line ("Date | Description | Debit | Credit | Balance") or wrapped over two ("Transaction" above "Date"). */
function headerAt(lines: Line[], i: number): { cells: Cell[]; span: number } | null {
  const one = lines[i]!;
  if (one.cells.length >= 3 && detectLayout([one.cells.map((c) => c.str)])) return { cells: one.cells, span: 1 };
  const two = lines[i + 1];
  if (two && two.page === one.page && two.y - one.y <= 2.6 * Math.max(one.h, two.h)) {
    const cells: Cell[] = one.cells.map((c) => ({ ...c }));
    for (const b of two.cells) {
      const above = cells.find((a) => Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) > 0);
      if (above) { above.str += ' ' + b.str; above.x0 = Math.min(above.x0, b.x0); above.x1 = Math.max(above.x1, b.x1); }
      else cells.push({ ...b });
    }
    cells.sort((a, b) => a.x0 - b.x0);
    if (cells.length >= 3 && detectLayout([cells.map((c) => c.str)])) return { cells, span: 2 };
  }
  return null;
}

type Edge = 'left' | 'right' | 'center';
const edgeOf = (c: { x0: number; x1: number }, e: Edge) => (e === 'left' ? c.x0 : e === 'right' ? c.x1 : (c.x0 + c.x1) / 2);

interface Table { head: Cell[]; numeric: number[]; description: number; date: number }

function tableFrom(head: Cell[]): Table | null {
  const l = detectLayout([head.map((c) => c.str)]);
  if (!l) return null;
  const numeric = [l.debit, l.credit, l.amount, l.balance].filter((n): n is number => n !== undefined);
  return { head, numeric, description: l.description, date: l.date };
}

/**
 * Rows of text for the statement import: first the lines above the table (where the IBAN is), then the header, then one row per transaction.
 * A description that runs onto a second line is joined to its transaction. Lines of a page that has no table (a cover page) are ignored.
 */
export function rowsFromRuns(runs: PdfRun[]): string[][] {
  if (runs.length === 0) throw new PdfStatementError('noText');
  const lines = toLines(runs);
  const out: string[][] = [];
  let table: Table | null = null;
  let seenHeader = false;
  let prev: { row: string[]; y: number; page: number } | null = null;
  const edges = new Map<string, Edge>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const head = headerAt(lines, i);
    if (head) {
      const t = tableFrom(head.cells);
      if (t) {
        i += head.span - 1;
        table = t; prev = null;
        if (!seenHeader) { out.push(head.cells.map((c) => c.str)); seenHeader = true; }
        continue;
      }
    }
    if (!table) {                                             // above the table: keep it, the account number is usually here
      if (!seenHeader) out.push(line.cells.map((c) => c.str));
      continue;
    }
    // The page's numbers decide how the amount columns line up: under the left edge, the right edge or the middle of their headers.
    const key = `${line.page}|${table.head[0]!.x0}|${table.head.length}`;
    let edge = edges.get(key);
    if (!edge) {
      edge = alignmentOf(lines.filter((l) => l.page === line.page).flatMap((l) => l.cells.filter((c) => isAmount(c.str))), table);
      edges.set(key, edge);
    }

    const row = new Array<string>(table.head.length).fill('');
    let numeric = false;
    for (const c of line.cells) {
      const col = columnOf(c, table, edge, line.h);
      row[col] = row[col] ? `${row[col]} ${c.str}` : c.str;
      if (table.numeric.includes(col) && isAmount(c.str)) numeric = true;
    }
    if (row.every((c) => c === '')) continue;

    const dated = row[table.date]!.trim() !== '';
    if (!dated && !numeric && prev && prev.page === line.page && line.y - prev.y <= 2.4 * line.h && onlyIn(row, table.description)) {
      const d = table.description;
      prev.row[d] = `${prev.row[d]} ${row[d]}`.trim();        // the description carries on from the line above
      prev.y = line.y;
      continue;
    }
    out.push(row);
    prev = dated || numeric ? { row, y: line.y, page: line.page } : null;
  }
  if (!seenHeader) throw new PdfStatementError('noTable');
  return out;
}

const onlyIn = (row: string[], col: number) => row.every((c, i) => i === col || c === '');

/** Which edge of the amounts sits under the same edge of their header: the one that is nearest over all the amounts on the page. */
function alignmentOf(amounts: Cell[], t: Table): Edge {
  if (!amounts.length || !t.numeric.length) return 'right';
  let best: Edge = 'right', bestCost = Infinity;
  for (const e of ['right', 'left', 'center'] as Edge[]) {
    let cost = 0;
    for (const a of amounts) cost += Math.min(...t.numeric.map((n) => Math.abs(edgeOf(a, e) - edgeOf(t.head[n]!, e))));
    if (cost < bestCost - 1e-9) { best = e; bestCost = cost; }
  }
  return best;
}

/** The column a piece of text belongs to. An amount goes to the nearest amount column. Anything else goes to the column whose band holds the middle of
 *  the text; a band runs from halfway to the previous header to halfway to the next, so it does not matter whether the column is left-, right- or
 *  centre-aligned (an Arabic statement is right-aligned: its text starts to the left of its header). */
function columnOf(c: Cell, t: Table, edge: Edge, h: number): number {
  if (isAmount(c.str) && t.numeric.length) {
    let best = -1, bestDist = Infinity;
    for (const n of t.numeric) {
      const d = Math.abs(edgeOf(c, edge) - edgeOf(t.head[n]!, edge));
      if (d < bestDist) { best = n; bestDist = d; }
    }
    if (bestDist <= Math.max(60, 6 * h)) return best;
  }
  const mid = (c.x0 + c.x1) / 2;
  let col = 0;
  for (let i = 0; i < t.head.length - 1; i++) if (mid >= (t.head[i]!.x1 + t.head[i + 1]!.x0) / 2) col = i + 1;
  return col;
}
