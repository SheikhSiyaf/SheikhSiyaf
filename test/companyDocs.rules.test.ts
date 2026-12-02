// Company document settings, pure rules (src/books/companyDocsRules.ts): file kind by first bytes, accent colour contrast, Saudi IBAN, paper sizes.
import { describe, it, expect } from 'vitest';
import * as R from '../src/books/companyDocsRules.js';

describe('logo file kind', () => {
  it('accepts PNG and JPEG by their first bytes only', () => {
    expect(R.logoKind(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]))).toBe('png');
    expect(R.logoKind(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBe('jpeg');
  });
  it('refuses GIF, WEBP, PDF, scripts and empty or short files, whatever they are called', () => {
    const t = (s: string) => R.logoKind(new TextEncoder().encode(s));
    expect(t('<svg xmlns="http://www.w3.org/2000/svg"></svg>')).toBeNull();      // an SVG is not a PNG/JPEG kind; it is recognised by isSvg and converted
    expect(t('GIF89a......')).toBeNull();
    expect(t('RIFF....WEBPVP8 ')).toBeNull();
    expect(t('%PDF-1.4')).toBeNull();
    expect(t('<script>alert(1)</script>')).toBeNull();
    expect(R.logoKind(new Uint8Array())).toBeNull();
    expect(R.logoKind(Uint8Array.from([0x89, 0x50, 0x4e]))).toBeNull();
  });
});

describe('accent colour', () => {
  it('is #RRGGBB only', () => {
    for (const ok of ['#0F766E', '#0f766e', '#000000']) expect(R.isHexColour(ok)).toBe(true);
    for (const bad of ['0F766E', '#0F766', '#0F766EE', 'teal', 'rgb(1,2,3)', '#GGGGGG', '', null, 5, '#0F766E;x']) expect(R.isHexColour(bad)).toBe(false);
  });
  it('must carry white text: the default teal passes, light colours do not', () => {
    expect(R.contrastWithWhite('#000000')).toBeCloseTo(21, 0);
    expect(R.contrastWithWhite('#FFFFFF')).toBeCloseTo(1, 1);
    expect(R.accentReadable(R.DEFAULT_ACCENT)).toBe(true);
    expect(R.accentReadable('#0B1F2A')).toBe(true);
    expect(R.accentReadable('#5EEAD4')).toBe(false);   // the mint is for backgrounds
    expect(R.accentReadable('#F5B942')).toBe(false);   // amber
    expect(R.accentReadable('#FFFF00')).toBe(false);
    expect(R.accentReadable('nonsense')).toBe(false);
  });
});

describe('Saudi IBAN', () => {
  it('accepts a valid one, with or without spaces and in any case', () => {
    expect(R.isValidSaIban('SA03 8000 0000 6080 1016 7519')).toBe(true);   // the example IBAN in SAMA's published format
    expect(R.isValidSaIban('sa0380000000608010167519')).toBe(true);
  });
  it('refuses a wrong check, length, country or characters', () => {
    expect(R.isValidSaIban('SA03 8000 0000 6080 1016 7518')).toBe(false);
    expect(R.isValidSaIban('SA0380000000608010167519 0')).toBe(false);
    expect(R.isValidSaIban('AE070331234567890123456')).toBe(false);
    expect(R.isValidSaIban('SA03-8000-0000-6080-1016-7519')).toBe(false);
    expect(R.isValidSaIban('')).toBe(false);
  });
  it('is shown in groups of four', () => {
    expect(R.formatIban('sa0380000000608010167519')).toBe('SA03 8000 0000 6080 1016 7519');
  });
});

describe('document types and paper', () => {
  it('the eight documents of the design canvas, in its order', () => {
    expect(R.DOC_TYPES).toEqual(['tax_invoice', 'quotation', 'simplified_invoice', 'credit_note', 'debit_note', 'payment_receipt', 'statement', 'purchase_order']);
    expect(R.isDocType('statement')).toBe(true);
    expect(R.isDocType('payslip')).toBe(false);
  });
  it('only the simplified tax invoice may be an 80 mm receipt', () => {
    expect(R.papersFor('simplified_invoice')).toEqual(['a4', '80mm']);
    for (const t of R.DOC_TYPES.filter((x) => x !== 'simplified_invoice')) expect(R.papersFor(t)).toEqual(['a4']);
  });
  it('Saudi address parts: building and additional number are four digits, the postal code five', () => {
    expect(R.isSaBuilding('8228')).toBe(true); expect(R.isSaBuilding('822')).toBe(false); expect(R.isSaBuilding('82a8')).toBe(false);
    expect(R.isSaPostal('12611')).toBe(true); expect(R.isSaPostal('1261')).toBe(false);
  });
});

describe('SVG logos', () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  it('recognises an SVG by its text, with or without an XML line, and not other text', () => {
    expect(R.isSvg(enc('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe(true);
    expect(R.isSvg(enc('\uFEFF<?xml version="1.0"?>\n<!-- made by a tool -->\n<svg viewBox="0 0 10 10"/>'))).toBe(true);
    expect(R.isSvg(enc('<html><svg/></html>'))).toBe(false);
    expect(R.isSvg(enc('<script>alert(1)</script>'))).toBe(false);
    expect(R.isSvg(enc('GIF89a'))).toBe(false);
  });
  it('removes scripts, handlers, outside links and style imports before drawing', () => {
    const dirty = '<svg xmlns="http://www.w3.org/2000/svg" onload="x()"><script>alert(1)</script><foreignObject><div/></foreignObject><image href="http://evil.test/a.png"/><style>@import url(http://evil.test/x.css);</style><rect fill="url(http://evil.test/p)" width="5" height="5"/><rect fill="url(#g)"/></svg>';
    const c = R.cleanSvg(dirty);
    expect(c).not.toMatch(/script|foreignObject|onload|evil\.test/i);
    expect(c).toContain('url(#g)');
  });
});
