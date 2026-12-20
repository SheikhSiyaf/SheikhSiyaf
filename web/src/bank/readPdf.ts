// Reads a bank statement PDF in the browser (src/bank/pdfStatement.ts does the work). pdf.js and its worker are loaded only when a PDF is chosen,
// so nobody else pays for them, and nothing is sent anywhere: the file is read on this device.
import { readPdfStatementRows, type PdfJsLike } from '../../../src/bank/pdfStatement.ts';

export async function readPdfFile(file: File): Promise<string[][]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/legacy/build/pdf.worker.min.mjs', import.meta.url).toString();
  return readPdfStatementRows(pdfjs as unknown as PdfJsLike, new Uint8Array(await file.arrayBuffer()));
}
