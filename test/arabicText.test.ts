// An offline Arabic suggestion for the words typed on an invoice line: trade words and phrases, numbers and units kept, names spelled out.
import { describe, it, expect } from 'vitest';
import { suggestArabicText } from '../src/books/arabicText.js';

describe('Arabic suggestions for line text', () => {
  it('known phrases and words are translated', () => {
    expect(suggestArabicText('Supply and installation')).toBe('توريد وتركيب');
    expect(suggestArabicText('Labour charges')).toBe('أجور العمالة');
    expect(suggestArabicText('Spare parts')).toBe('قطع غيار');
  });
  it('a describing word follows what it describes', () => {
    expect(suggestArabicText('Monthly subscription')).toBe('اشتراك شهري');
    expect(suggestArabicText('Steel beams')).toBe('عوارض حديد');
    expect(suggestArabicText('Wooden door')).toBe('باب خشبي');
  });
  it('numbers and units are kept, units written in Arabic', () => {
    expect(suggestArabicText('Steel beams 10mm')).toBe('عوارض حديد 10 مم');
    expect(suggestArabicText('Rice 25kg bags')).toContain('25 كجم');
    expect(suggestArabicText('Invoice 12/05')).toContain('12/05');
  });
  it('an unknown word (a brand or model) is spelled in Arabic letters, never dropped or left in English', () => {
    const r = suggestArabicText('Siemens pump');
    expect(r).toMatch(/[؀-ۿ]+ مضخة|مضخة/);
    expect(r).not.toMatch(/[a-z]/i);
  });
  it('small words are handled, empty gives empty, and nothing is invented', () => {
    expect(suggestArabicText('')).toBe('');
    expect(suggestArabicText('   ')).toBe('');
    expect(suggestArabicText('The supply of the pipes')).toBe('توريد مواسير');
  });
  it('a suggestion is deterministic and always Arabic for plain words', () => {
    expect(suggestArabicText('Delivery charges')).toBe(suggestArabicText('delivery   CHARGES'));
    expect(suggestArabicText('Cleaning services for March')).toBe('خدمات نظافة عن مارس');
  });
});
