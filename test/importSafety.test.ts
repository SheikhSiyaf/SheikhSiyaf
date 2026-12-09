// What stops a bad file hurting the person who opens it or the page that reads it: formula cells, zip bombs, dates written the Saudi way.
import { describe, it, expect } from 'vitest';
import { deflateRawSync } from 'node:zlib';
import { csvSafe, mapRows, normaliseDates } from '../src/books/importRules.js';
import { readXlsx, unzip, MAX_UNPACKED } from '../src/bank/xlsx.js';

describe('csvSafe: a downloaded CSV opened in Excel', () => {
  it('does not leave a formula to run', () => {
    expect(csvSafe('=HYPERLINK("http://x.example","a")')).toBe(`"'=HYPERLINK(""http://x.example"",""a"")"`);
    expect(csvSafe('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvSafe('-cmd|calc')).toBe("'-cmd|calc");
  });
  it('keeps real numbers, phone numbers and ordinary text as they are', () => {
    expect(csvSafe('-1,250.50')).toBe('"-1,250.50"');
    expect(csvSafe('+966 11 000 0000')).toBe('+966 11 000 0000');
    expect(csvSafe('(300.00)')).toBe('(300.00)');
    expect(csvSafe('Gulf Steel, Riyadh')).toBe('"Gulf Steel, Riyadh"');
    expect(csvSafe('الخليج')).toBe('الخليج');
  });
});

describe('zip bombs', () => {
  const zipOf = (name: string, data: Buffer) => {
    const raw = deflateRawSync(data); const nm = Buffer.from(name);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(raw.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nm.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(raw.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nm.length, 28); ch.writeUInt32LE(0, 42);
    const local = Buffer.concat([lh, nm, raw]);
    const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(ch.length + nm.length, 12); eocd.writeUInt32LE(local.length, 16);
    return new Uint8Array(Buffer.concat([local, ch, nm, eocd]));
  };
  it('a small file that unpacks to hundreds of megabytes is refused, not unpacked', async () => {
    const bomb = zipOf('xl/worksheets/sheet1.xml', Buffer.alloc(MAX_UNPACKED + 5 * 1024 * 1024, 0x61));
    expect(bomb.length).toBeLessThan(200_000);
    await expect(unzip(bomb)).rejects.toThrow(/too large/);
    await expect(readXlsx(bomb)).rejects.toThrow();
  });
  it('an ordinary file still unpacks', async () => {
    const ok = zipOf('a.txt', Buffer.from('hello'));
    expect(new TextDecoder().decode((await unzip(ok)).get('a.txt'))).toBe('hello');
  });
});

describe('dates written as text', () => {
  const rows = (dates: string[]) => dates.map((d, i) => ({ line: i + 2, values: { issueDate: d } }));
  it('a column that shows a day above 12 is read day first', () => {
    const r = rows(['05/06/2025', '25/06/2025']);
    expect(normaliseDates(r)).toEqual({ order: 'dmy', ambiguous: false, changed: 2 });
    expect(r.map((x) => x.values.issueDate)).toEqual(['2025-06-05', '2025-06-25']);
  });
  it('a column that shows a month above 12 is read month first', () => {
    const r = rows(['06/05/2025', '06/25/2025']);
    expect(normaliseDates(r)).toMatchObject({ order: 'mdy', ambiguous: false });
    expect(r.map((x) => x.values.issueDate)).toEqual(['2025-06-05', '2025-06-25']);
  });
  it('a column that cannot tell is read day first, and says so, unless told otherwise', () => {
    expect(normaliseDates(rows(['05/06/2025']))).toEqual({ order: 'dmy', ambiguous: true, changed: 1 });
    const r = rows(['05/06/2025']);
    expect(normaliseDates(r, 'mdy')).toEqual({ order: 'mdy', ambiguous: true, changed: 1 });
    expect(r[0]!.values.issueDate).toBe('2025-05-06');
  });
  it('year-first, dotted and dashed forms are read; ISO dates and real nonsense are left alone', () => {
    const r = rows(['2025/6/5', '5.6.2025', '2025-06-05', '31/02/2025', 'next week', '']);
    normaliseDates(r);
    expect(r.map((x) => x.values.issueDate)).toEqual(['2025-06-05', '2025-06-05', '2025-06-05', '31/02/2025', 'next week', '']);
  });
  it('only date columns are touched', () => {
    const r = [{ line: 2, values: { name: '05/06/2025', issueDate: '05/06/2025' } }];
    normaliseDates(r);
    expect(r[0]!.values).toEqual({ name: '05/06/2025', issueDate: '2025-06-05' });
  });
  it('works through mapRows for a real file', () => {
    const m = mapRows('open-invoices', [['Customer *', 'Invoice number *', 'Issue date *', 'Amount still owed *'], ['A', 'X1', '15/01/2026', '100']]);
    expect(m.records[0]!.values.issueDate).toBe('2026-01-15');
    expect(m.dates).toMatchObject({ order: 'dmy', changed: 1 });
  });
});
