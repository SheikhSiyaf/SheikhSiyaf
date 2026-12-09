// A CSV saved by Excel on Windows is often not UTF-8 (Arabic is windows-1256); it must still read as Arabic, not as garbage.
import { describe, expect, it } from 'vitest';
import { decodeText } from '../src/bank/statement.js';

describe('decodeText', () => {
  it('reads UTF-8, with or without a byte-order mark', () => {
    expect(decodeText(new TextEncoder().encode('الاسم,Name'))).toBe('الاسم,Name');
    expect(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('Name')]))).toBe('Name');
  });
  it('reads Arabic saved as windows-1256', () => {
    // "العميل" in windows-1256
    expect(decodeText(new Uint8Array([0xc7, 0xe1, 0xda, 0xe3, 0xed, 0xe1, 0x2c, 0x41]))).toBe('العميل,A');
  });
  it('reads UTF-16 saved by Excel as Unicode text', () => {
    const u = new Uint8Array([0xff, 0xfe, ...[...'Name\tA'].flatMap((c) => [c.charCodeAt(0), 0])]);
    expect(decodeText(u)).toBe('Name\tA');
  });
});
