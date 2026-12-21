// Prints a PDF the server made (the 80 mm receipt of a food sale) without the person opening anything. The PDF is drawn onto pictures on this device (pdf.js, loaded only
// now) and those are printed from a hidden page sized to the receipt: printing a plain page works the same in every browser, which printing a PDF shown in a frame does not.
// The browser's print window comes up unless it was started to print without asking (Chrome's --kiosk-printing, set on the till computer's shortcut), in which case the
// receipt goes straight to the default printer. False when the PDF could not be fetched or drawn, or the browser would not print; the caller then offers the button again.
const DPI = 300;   // thermal printers are 203 dpi; this is sharp enough for the QR code to scan

async function pagesAsPictures(bytes: Uint8Array): Promise<{ src: string; mmW: number; mmH: number }[]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/legacy/build/pdf.worker.min.mjs', import.meta.url).toString();
  const doc = await pdfjs.getDocument({ data: bytes }).promise;
  const out: { src: string; mmW: number; mmH: number }[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const size = page.getViewport({ scale: 1 });                               // PDF points: 72 to the inch
    const view = page.getViewport({ scale: DPI / 72 });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(view.width); canvas.height = Math.ceil(view.height);
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: view }).promise;
    out.push({ src: canvas.toDataURL('image/png'), mmW: size.width * 25.4 / 72, mmH: size.height * 25.4 / 72 });
  }
  return out;
}

export async function printServerPdf(url: string): Promise<boolean> {
  const res = await fetch(url, { credentials: 'same-origin' }).catch(() => null);
  if (!res || !res.ok || !(res.headers.get('content-type') ?? '').includes('application/pdf')) return false;
  let pages: Awaited<ReturnType<typeof pagesAsPictures>>;
  try { pages = await pagesAsPictures(new Uint8Array(await res.arrayBuffer())); } catch { return false; }
  if (!pages.length) return false;
  const first = pages[0]!;
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Receipt</title><style>
    @page { size: ${first.mmW.toFixed(2)}mm ${first.mmH.toFixed(2)}mm; margin: 0; }
    html, body { margin: 0; padding: 0; background: #fff; }
    img { display: block; width: ${first.mmW.toFixed(2)}mm; height: auto; break-after: page; }
    img:last-child { break-after: auto; }
  </style></head><body>${pages.map((p) => `<img alt="" src="${p.src}">`).join('')}</body></html>`;
  return new Promise<boolean>((resolve) => {
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      setTimeout(() => frame.remove(), 5 * 60 * 1000);   // long enough for a print window left open
      resolve(ok);
    };
    frame.onload = () => {
      const win = frame.contentWindow;
      if (!win) return finish(false);
      Promise.all([...win.document.images].map((i) => i.decode().catch(() => undefined)))
        .then(() => { win.focus(); win.print(); finish(true); })
        .catch(() => finish(false));
    };
    setTimeout(() => finish(false), 15000);   // do not wait for ever
    frame.srcdoc = html;
    document.body.appendChild(frame);
  });
}
