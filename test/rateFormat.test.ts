// Exchange rates are shown as #.## (four decimals only from 0.01 to 1, as given under 0.01), never with a long tail of digits.
import { describe, it, expect } from 'vitest';
import { rateDisplay, tidyRate } from '../src/books/fx.js';
import { rateTidyText, rateToTidy, convertMinor } from '../src/books/documents.js';

describe('Rates as people see them', () => {
  it('a rate of 1 or more keeps two decimals', () => {
    expect(rateTidyText('3.7500123')).toBe('3.75');
    expect(rateTidyText('4.1249')).toBe('4.12');
    expect(rateTidyText('4.125')).toBe('4.13');
    expect(rateTidyText('1')).toBe('1.00');
  });
  it('a rate under 1 keeps four decimals so yen and rupees stay right; under 0.01 it is kept as given', () => {
    expect(rateTidyText('0.02451234')).toBe('0.0245');
    expect(rateTidyText('0.0451')).toBe('0.0451');
    expect(rateTidyText('0.00006412')).toBe('0.00006412');
  });
  it('a stored rate prints without trailing zeros', () => {
    expect(rateDisplay('3.75000000')).toBe('3.75');
    expect(rateDisplay('3.67250000')).toBe('3.6725');
    expect(rateDisplay(null)).toBe('');
  });
  it('the tidy rate is the one used: the printed rate times the foreign amount is the company-currency amount', () => {
    expect(tidyRate(rateToTidy('3.7512'))).toBe(rateToTidy('3.75'));
    expect(convertMinor(10000n, rateToTidy('3.7512'))).toBe(37500n);
  });
});
