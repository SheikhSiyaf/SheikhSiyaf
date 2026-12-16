// Printing and exports.
//   * PDF: the document is drawn as a clean A4 page (web/src/print/Pdf.tsx) and the browser's print window opens,
//     where "Save as PDF" keeps it as a PDF. The file name is the document title (e.g. "INV-0007 Gulf Steel").
//     Arabic is drawn by the browser, so it is always shaped and right to left.
//   * Excel: the tables on a report page are written to an .xlsx file (src/export/xlsx.ts), numbers as numbers.
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../i18n.tsx';
import { toCell, writeXlsx, type Cell } from '../../../src/export/xlsx.ts';
import type { CompanyBooks } from '../api.ts';
import { ReportSheet } from './Pdf.tsx';
import { mayDo } from '../may.ts';

let show: ((x: { node: ReactNode; title: string } | null) => void) | null = null;

/** Mounted once at the top of the app; holds the page being printed. */
export function PrintHost() {
  const [job, setJob] = useState<{ node: ReactNode; title: string } | null>(null);
  useEffect(() => { show = setJob; return () => { show = null; }; }, []);
  useEffect(() => {
    if (!job) return;
    const oldTitle = document.title;
    document.title = job.title.replace(/[\\/:*?"<>|]/g, '-');
    document.body.classList.add('printing');
    let cancelled = false;
    const done = () => { document.body.classList.remove('printing'); document.title = oldTitle; setJob(null); };
    window.addEventListener('afterprint', done, { once: true });
    // Wait for pictures (QR code, attached receipts) before opening the print window.
    const imgs = [...document.querySelectorAll<HTMLImageElement>('#print-root img')];
    void Promise.all(imgs.map((i) => (i.complete ? Promise.resolve() : new Promise((r) => { i.onload = r; i.onerror = r; })))).then(() => {
      if (!cancelled) setTimeout(() => window.print(), 50);
    });
    return () => { cancelled = true; window.removeEventListener('afterprint', done); };
  }, [job]);
  return job ? createPortal(<div id="print-root">{job.node}</div>, document.body) : null;
}

/** Opens the print window for a document; build() may load what it needs first (QR code, attachments). */
export async function printPdf(title: string, build: () => ReactNode | Promise<ReactNode>) {
  const node = await build();
  show?.({ node, title });
}

/** In the Claude preview the viewer is asked to save the file (the page itself may not download); in the app, a normal download. */
export async function download(bytes: Uint8Array, fileName: string, type: string) {
  const name = fileName.replace(/[\\/:*?"<>|]/g, '-');
  const claude = (window as unknown as { claude?: { use?: (n: string) => Promise<{ save: (r: { filename: string; data: Blob }) => Promise<unknown> } | null> } }).claude;
  if (claude?.use) {
    const downloads = await claude.use('downloads').catch(() => null);
    if (downloads) { await downloads.save({ filename: name, data: new Blob([bytes as BlobPart], { type }) }).catch(() => undefined); return; }
  }
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
  const a = document.createElement('a');
  a.href = url; a.download = fileName.replace(/[\\/:*?"<>|]/g, '-');
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/**
 * A phone or tablet browser. Its print window cannot reliably "Save as PDF": iPhone Safari offers no PDF save there, and the browsers inside
 * WhatsApp, Instagram and Google's app often open nothing at all. A document the server can make as a PDF is downloaded instead.
 */
export function isPhone(): boolean {
  const ua = navigator.userAgent;
  return /Android|iPhone|iPad|iPod|Mobile/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1);   // an iPad says it is a Mac
}

/** Downloads a PDF the server made. False when the server has none for it (a draft, a kind with no server PDF), so the caller can use the print window. */
export async function downloadServerPdf(url: string, fallbackName: string): Promise<boolean> {
  const res = await fetch(url, { credentials: 'same-origin' }).catch(() => null);
  if (!res || !res.ok || !(res.headers.get('content-type') ?? '').includes('application/pdf')) return false;
  const name = /filename="?([^";]+)"?/i.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? fallbackName;
  await download(new Uint8Array(await res.arrayBuffer()), name, 'application/pdf');
  return true;
}

/** Reads the tables inside an element: header cells, then body and footer rows, as text. */
function readTables(root: HTMLElement): { header: string[]; rows: Cell[][] } {
  const tables = [...root.querySelectorAll('table')].filter((t) => !t.closest('.no-export'));
  let header: string[] = [];
  const rows: Cell[][] = [];
  tables.forEach((t, n) => {
    const head = [...t.querySelectorAll('thead th')].map((th) => (th as HTMLElement).innerText.trim());
    if (n === 0) header = head;
    else { rows.push([]); if (head.length) rows.push(head); }
    for (const tr of t.querySelectorAll('tbody tr, tfoot tr')) {
      const cells = [...tr.querySelectorAll('td, th')].map((c) => toCell((c as HTMLElement).innerText.replace(/\s+/g, ' ')));
      if (cells.some((c) => c !== '' && c !== null)) rows.push(cells);
    }
  });
  return { header, rows };
}

/** "PDF" and "Excel" buttons for a report: both take the tables shown inside `target`. */
export function ExportBar({ books, title, period: fixed, target }: { books: CompanyBooks; title: string; period?: string; target: RefObject<HTMLElement | null> }) {
  const { t, lang } = useI18n();
  const company = lang === 'ar' && books.company.nameAr ? books.company.nameAr : books.company.name;
  /** The dates the report shows, read from its date boxes when not given: one date is "as of", two are a range. */
  const periodOf = (el: HTMLElement) => {
    if (fixed) return fixed;
    const d = [...el.querySelectorAll<HTMLInputElement>('input[type=date]')].map((i) => i.value).filter(Boolean);
    return d.length >= 2 ? `${d[0]} – ${d[1]}` : d.length === 1 ? t('pdf.asOfDate', { date: d[0]! }) : new Date().toISOString().slice(0, 10);
  };
  const pdf = () => {
    const el = target.current; if (!el) return;
    const period = periodOf(el); const name = `${title} ${period} - ${company}`;
    const html = [...el.querySelectorAll('table')].filter((x) => !x.closest('.no-export')).map((x) => x.outerHTML).join('');
    void printPdf(name, () => <ReportSheet books={books} title={title} period={period} html={html} />);
  };
  const excel = () => {
    const el = target.current; if (!el) return;
    const period = periodOf(el); const name = `${title} ${period} - ${company}`;
    const { header, rows } = readTables(el);
    void download(writeXlsx({ title: [company, `${title} · ${period}`, `${t('rs.amountsIn', { cur: books.company.currency })}`, t('rs.basis'), `${t('pdf.printedOn')} ${new Date().toISOString().slice(0, 10)}`], header, rows,
      rightToLeft: lang === 'ar', sheetName: title }), `${name}.xlsx`, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  };
  return (
    <span className="export-bar no-print">
      <button className="b small" onClick={pdf} title={t('pdf.pdfHint')}>{t('pdf.pdf')}</button>
      {mayDo(books, 'data.export') && <button className="b small" onClick={excel}>{t('pdf.excel')}</button>}
    </span>
  );
}

/** A report page with its PDF and Excel buttons. */
export function ReportFrame({ books, title, children }: { books: CompanyBooks; title: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div ref={ref}>
      <div className="report-export no-print"><ExportBar books={books} title={title} target={ref} /></div>
      {children}
    </div>
  );
}
