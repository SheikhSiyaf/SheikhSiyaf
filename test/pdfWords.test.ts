// Amount in words (src/pdf/words.ts), English and Arabic, exact on whole halalas. The expected Arabic follows the accounting grammar described in
// the file; it is listed for a native speaker to review (docs/PDF_ARABIC_STRINGS.md).
import { describe, it, expect } from 'vitest';
import { amountInWords, amountInWordsOmr, arNumber, enNumber } from '../src/pdf/words.js';

const h = (s: string) => { const [a, b = ''] = s.split('.'); return BigInt(a!.replace(/,/g, '')) * 100n + BigInt(b.padEnd(2, '0')); };

describe('English', () => {
  const cases: [string, string][] = [
    ['0', 'Zero Saudi riyals only'], ['1', 'One Saudi riyal only'], ['2', 'Two Saudi riyals only'], ['0.01', 'One halala only'], ['0.50', 'Fifty halalas only'],
    ['1.01', 'One Saudi riyal and one halala only'], ['7,302.50', 'Seven thousand three hundred two Saudi riyals and fifty halalas only'],
    ['2,587.50', 'Two thousand five hundred eighty-seven Saudi riyals and fifty halalas only'], ['795.80', 'Seven hundred ninety-five Saudi riyals and eighty halalas only'],
    ['1,552.50', 'One thousand five hundred fifty-two Saudi riyals and fifty halalas only'], ['4,071', 'Four thousand seventy-one Saudi riyals only'],
    ['4,715', 'Four thousand seven hundred fifteen Saudi riyals only'], ['10,000', 'Ten thousand Saudi riyals only'], ['100', 'One hundred Saudi riyals only'],
    ['1,000,000', 'One million Saudi riyals only'], ['1,000,001.99', 'One million one Saudi riyals and ninety-nine halalas only'],
    ['999,999,999,999.99', 'Nine hundred ninety-nine billion nine hundred ninety-nine million nine hundred ninety-nine thousand nine hundred ninety-nine Saudi riyals and ninety-nine halalas only'],
    ['12', 'Twelve Saudi riyals only'], ['19.19', 'Nineteen Saudi riyals and nineteen halalas only'], ['20', 'Twenty Saudi riyals only'], ['101', 'One hundred one Saudi riyals only'],
  ];
  for (const [amount, words] of cases) it(`${amount}`, () => expect(amountInWords(h(amount), 'en')).toBe(words));
  it('a negative amount is written as its size (the credit sign is shown elsewhere)', () => expect(amountInWords(-h('15'), 'en')).toBe('Fifteen Saudi riyals only'));
  it('numbers alone', () => { expect(enNumber(0n)).toBe('zero'); expect(enNumber(2_000_000_000n)).toBe('two billion'); });
});

describe('Arabic', () => {
  const cases: [string, string][] = [
    ['0', 'صفر ريال سعودي فقط'], ['1', 'ريال سعودي واحد فقط'], ['2', 'ريالان سعوديان فقط'], ['3', 'ثلاثة ريالات سعودية فقط'], ['10', 'عشرة ريالات سعودية فقط'],
    ['11', 'أحد عشر ريالاً سعودياً فقط'], ['12', 'اثنا عشر ريالاً سعودياً فقط'], ['21', 'واحد وعشرون ريالاً سعودياً فقط'], ['100', 'مائة ريال سعودي فقط'],
    ['0.01', 'هللة واحدة فقط'], ['0.02', 'هللتان فقط'], ['0.03', 'ثلاث هللات فقط'], ['0.11', 'إحدى عشرة هللة فقط'], ['0.50', 'خمسون هللة فقط'],
    ['7,302.50', 'سبعة آلاف وثلاثمائة واثنان ريالاً سعودياً وخمسون هللة فقط'], ['2,587.50', 'ألفان وخمسمائة وسبعة وثمانون ريالاً سعودياً وخمسون هللة فقط'],
    ['795.80', 'سبعمائة وخمسة وتسعون ريالاً سعودياً وثمانون هللة فقط'], ['1,552.50', 'ألف وخمسمائة واثنان وخمسون ريالاً سعودياً وخمسون هللة فقط'],
    ['4,715', 'أربعة آلاف وسبعمائة وخمسة عشر ريالاً سعودياً فقط'], ['1,001', 'ألف وواحد ريالاً سعودياً فقط'], ['200,000', 'مائتا ألف ريال سعودي فقط'],
    ['1,000,000', 'مليون ريال سعودي فقط'], ['2,000,000', 'مليونان ريال سعودي فقط'], ['3,500,000', 'ثلاثة ملايين وخمسمائة ألف ريال سعودي فقط'],
    ['1,000,001.99', 'مليون وواحد ريالاً سعودياً وتسع وتسعون هللة فقط'],
  ];
  for (const [amount, words] of cases) it(`${amount}`, () => expect(amountInWords(h(amount), 'ar')).toBe(words));
  it('feminine numerals for halalas take the opposite gender of the riyal numerals', () => {
    expect(arNumber(3n, 'm')).toBe('ثلاثة'); expect(arNumber(3n, 'f')).toBe('ثلاث');
    expect(arNumber(13n, 'm')).toBe('ثلاثة عشر'); expect(arNumber(13n, 'f')).toBe('ثلاث عشرة');
    expect(arNumber(8n, 'f')).toBe('ثماني');
  });
  it('is exact on the largest amount and refuses a larger one', () => {
    expect(amountInWords(h('999,999,999,999.99'), 'ar')).toContain('تسع وتسعون هللة');
    expect(() => amountInWords(h('1,000,000,000,000'), 'ar')).toThrow(/too large/);
    expect(() => amountInWords(h('1,000,000,000,000'), 'en')).toThrow(/too large/);
  });
});

describe('Omani rial (rials and baisa; the Arabic is a draft for a native speaker)', () => {
  const en: [string, string][] = [
    ['0', 'Zero Omani rials only'], ['1', 'One Omani rial only'], ['2', 'Two Omani rials only'], ['0.001', 'One baisa only'], ['0.375', 'Three hundred seventy-five baisa only'],
    ['1150.500', 'One thousand one hundred fifty Omani rials and five hundred baisa only'], ['12.040', 'Twelve Omani rials and forty baisa only'], ['5.25', 'Five Omani rials and two hundred fifty baisa only'],
    ['1000.005', 'One thousand Omani rials and five baisa only'], ['-15.000', 'Fifteen Omani rials only'],
  ];
  for (const [a, words] of en) it(`en ${a}`, () => expect(amountInWordsOmr(a, 'en')).toBe(words));
  const ar: [string, string][] = [
    ['0', 'صفر ريال عماني فقط'], ['1', 'ريال عماني واحد فقط'], ['2', 'ريالان عمانيان فقط'], ['3', 'ثلاثة ريالات عمانية فقط'], ['11', 'أحد عشر ريالاً عمانياً فقط'],
    ['100', 'مائة ريال عماني فقط'], ['0.001', 'بيسة واحدة فقط'], ['0.002', 'بيستان فقط'], ['1000.005', 'ألف ريال عماني وخمس بيسات فقط'],
    ['0.375', 'ثلاثمائة وخمس وسبعون بيسة فقط'], ['1150.500', 'ألف ومائة وخمسون ريالاً عمانياً وخمسمائة بيسة فقط'],
  ];
  for (const [a, words] of ar) it(`ar ${a}`, () => expect(amountInWordsOmr(a, 'ar')).toBe(words));
  it('refuses more than three decimals and anything that is not an amount', () => {
    expect(() => amountInWordsOmr('1.2345', 'en')).toThrow(/at most 3 decimals/);
    expect(() => amountInWordsOmr('abc', 'ar')).toThrow(/at most 3 decimals/);
  });
});
