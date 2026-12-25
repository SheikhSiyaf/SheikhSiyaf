// A statement file the reader cannot fully read: the software names the rows and the cell, and offers the fix it can make itself.
import { describe, it, expect } from 'vitest';
import { betterDateOrder, detectLayout, guessColumns, leftOutLines, readStatement, type Layout } from '../src/bank/statement.js';

const H = ['Date', 'Description', 'Debit', 'Credit', 'Balance'];

describe('Rows left out of a statement', () => {
  it('names the row and the cell that cannot be read; titles, opening balances and totals are not listed', () => {
    const rows = [['Al Rajhi statement'], H, ['', 'Opening balance', '', '', '1000.00'],
      ['01/03/2026', 'Salary', '', '500.00', '1500.00'], ['03-ماركت', 'Supplier', '200.00', '', '1300.00'], ['05/03/2026', 'Fuel', 'TWO HUNDRED', '', ''], ['', 'Total', '200', '500', '']];
    const l = detectLayout(rows)!;
    expect(readStatement(rows, l)).toMatchObject({ leftOut: 4 });
    expect(leftOutLines(rows, l)).toEqual([
      { row: 5, cell: '03-ماركت', reason: 'date', description: 'Supplier' },
      { row: 6, cell: 'TWO HUNDRED', reason: 'amount', description: 'Fuel' },
    ]);
  });
  it('a clean file lists nothing', () => {
    const rows = [H, ['01/03/2026', 'Salary', '', '500.00', '']];
    expect(leftOutLines(rows, detectLayout(rows)!)).toEqual([]);
  });
});

describe('The other reading of the dates', () => {
  const rows = [['Date', 'Description', 'Amount'], ['03/25/2026', 'A', '10.00'], ['04/26/2026', 'B', '20.00'], ['01/02/2026', 'C', '30.00']];
  const layout = { headerRow: 0, date: 0, description: 1, amount: 2, dateOrder: 'dmy' } as Layout;
  it('offers month-first when it reads more lines, and says how many more', () => {
    expect(betterDateOrder(rows, layout)).toEqual({ order: 'mdy', extra: 2 });
  });
  it('offers nothing when the current reading is already the better one', () => {
    expect(betterDateOrder(rows, { ...layout, dateOrder: 'mdy' })).toBeNull();
  });
});

describe('Columns it could recognise', () => {
  it('a file with a date, a description and no amount column still tells the picker what it found', () => {
    const rows = [['Statement'], ['Txn Date', 'Narration', 'Money out', 'Money in', 'Closing balance'], ['01/03/2026', 'x', '1', '', '']];
    expect(guessColumns(rows)).toEqual({ headerRow: 1, date: 0, description: 1, amount: -1, debit: 2, credit: 3, balance: 4 });
  });
  it('a file that has no date column gives nothing', () => {
    expect(guessColumns([['a', 'b'], ['c', 'd']])).toMatchObject({ date: -1, description: -1 });
  });
});
