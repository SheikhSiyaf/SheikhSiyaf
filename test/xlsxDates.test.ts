// Excel stores a date as a number plus a date format; a client's file must come out as real dates, not 45823.
import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { readXlsx } from '../src/bank/xlsx.js';

describe('Excel date cells', () => {
  it('are read as ISO dates, while amounts and text stay as they are', async () => {
    const rows = await readXlsx(new Uint8Array(await readFile(new URL('./fixtures/excel-dates.xlsx', import.meta.url))));
    expect(rows[0]).toEqual(['Date', 'Custom', 'Stamp', 'Amount', 'Text']);
    expect(rows[1]).toEqual(['2025-06-15', '2025-07-01', '2025-08-09', '1150.5', '2025-06-15']);
    expect(rows[2]![0]).toBe('2026-01-01');
  });
});
