// An amount in words, in English and in Arabic, for the "Amount in words" line of the tax documents. Exact: it works on whole halalas (a bigint),
// never on a decimal number. Saudi riyals and halalas. The English follows the usual cheque style ("Seven thousand three hundred two Saudi riyals and
// fifty halalas only"). The Arabic follows the usual accounting grammar (the counted noun agrees with the number; halala is feminine, so its numerals take
// the opposite gender); every Arabic word here is listed in docs/PDF_ARABIC_STRINGS.md for a native speaker to review before launch.

export type Lang = 'en' | 'ar';
export const MAX_RIYALS = 999_999_999_999n;

// ------------------------------------------------------------------ English
const E_UNITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const E_TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const E_SCALES = ['', 'thousand', 'million', 'billion'];
function enBelow1000(n: number): string {
  const out: string[] = [];
  if (n >= 100) { out.push(`${E_UNITS[Math.floor(n / 100)]} hundred`); n %= 100; }
  if (n >= 20) { out.push(n % 10 ? `${E_TENS[Math.floor(n / 10)]}-${E_UNITS[n % 10]}` : E_TENS[Math.floor(n / 10)]!); }
  else if (n > 0) out.push(E_UNITS[n]!);
  return out.join(' ');
}
export function enNumber(n: bigint): string {
  if (n === 0n) return 'zero';
  const parts: string[] = [];
  let scale = 0;
  for (let rest = n; rest > 0n; rest /= 1000n, scale++) {
    const group = Number(rest % 1000n);
    if (group) parts.unshift(`${enBelow1000(group)}${E_SCALES[scale] ? ' ' + E_SCALES[scale] : ''}`);
  }
  return parts.join(' ');
}

// ------------------------------------------------------------------ Arabic
type G = 'm' | 'f';
const A_UNITS: Record<G, string[]> = {
  m: ['', 'واحد', 'اثنان', 'ثلاثة', 'أربعة', 'خمسة', 'ستة', 'سبعة', 'ثمانية', 'تسعة'],
  f: ['', 'واحدة', 'اثنتان', 'ثلاث', 'أربع', 'خمس', 'ست', 'سبع', 'ثماني', 'تسع'],
};
const A_TEENS: Record<G, string[]> = {   // 10 to 19
  m: ['عشرة', 'أحد عشر', 'اثنا عشر', 'ثلاثة عشر', 'أربعة عشر', 'خمسة عشر', 'ستة عشر', 'سبعة عشر', 'ثمانية عشر', 'تسعة عشر'],
  f: ['عشر', 'إحدى عشرة', 'اثنتا عشرة', 'ثلاث عشرة', 'أربع عشرة', 'خمس عشرة', 'ست عشرة', 'سبع عشرة', 'ثماني عشرة', 'تسع عشرة'],
};
const A_TENS = ['', '', 'عشرون', 'ثلاثون', 'أربعون', 'خمسون', 'ستون', 'سبعون', 'ثمانون', 'تسعون'];
const A_HUNDREDS = ['', 'مائة', 'مائتان', 'ثلاثمائة', 'أربعمائة', 'خمسمائة', 'ستمائة', 'سبعمائة', 'ثمانمائة', 'تسعمائة'];

/** 1 to 999 in Arabic, in the gender of the counted noun. */
function arBelow1000(n: number, g: G): string {
  const parts: string[] = [];
  const h = Math.floor(n / 100), r = n % 100;
  if (h) parts.push(A_HUNDREDS[h]!);
  if (r) {
    if (r < 10) parts.push(A_UNITS[g][r]!);
    else if (r < 20) parts.push(A_TEENS[g][r - 10]!);
    else { const u = r % 10, t = Math.floor(r / 10); parts.push(u ? `${A_UNITS[g][u]} و${A_TENS[t]}` : A_TENS[t]!); }
  }
  return parts.join(' و');
}
/** One thousand, million or billion group of c units: ألف, ألفان, ثلاثة آلاف, أحد عشر ألفاً, مائة ألف. */
function arScale(c: number, forms: { one: string; two: string; few: string; many: string; round: string }): string {
  if (c === 1) return forms.one;
  if (c === 2) return forms.two;
  if (c >= 3 && c <= 10) return `${A_UNITS.m[c]} ${forms.few}`;
  if (c === 200) return `مائتا ${forms.round}`;
  return `${arBelow1000(c, 'm')} ${c % 100 === 0 ? forms.round : forms.many}`;
}
const AR_THOUSAND = { one: 'ألف', two: 'ألفان', few: 'آلاف', many: 'ألفاً', round: 'ألف' };
const AR_MILLION = { one: 'مليون', two: 'مليونان', few: 'ملايين', many: 'مليوناً', round: 'مليون' };
const AR_BILLION = { one: 'مليار', two: 'ملياران', few: 'مليارات', many: 'ملياراً', round: 'مليار' };
export function arNumber(n: bigint, g: G): string {
  if (n === 0n) return 'صفر';
  const billions = Number(n / 1_000_000_000n), millions = Number((n / 1_000_000n) % 1000n), thousands = Number((n / 1000n) % 1000n), rest = Number(n % 1000n);
  const parts: string[] = [];
  if (billions) parts.push(arScale(billions, AR_BILLION));
  if (millions) parts.push(arScale(millions, AR_MILLION));
  if (thousands) parts.push(arScale(thousands, AR_THOUSAND));
  if (rest) parts.push(arBelow1000(rest, g));
  return parts.join(' و');
}

/** The riyal part in Arabic: ريال سعودي واحد, ريالان سعوديان, ثلاثة ريالات سعودية, أحد عشر ريالاً سعودياً, مائة ريال سعودي. */
function arRiyals(n: bigint): string {
  if (n === 1n) return 'ريال سعودي واحد';
  if (n === 2n) return 'ريالان سعوديان';
  const k = Number(n % 100n);
  const words = arNumber(n, 'm');
  if (k === 0) return `${words} ريال سعودي`;
  if (k >= 3 && k <= 10) return `${words} ريالات سعودية`;
  return `${words} ريالاً سعودياً`;
}
/** The halala part in Arabic (halala is feminine): هللة واحدة, هللتان, ثلاث هللات, خمسون هللة. */
function arHalalas(h: number): string {
  if (h === 1) return 'هللة واحدة';
  if (h === 2) return 'هللتان';
  if (h >= 3 && h <= 10) return `${A_UNITS.f[h]} هللات`;
  return `${arBelow1000(h, 'f')} هللة`;
}

/** The amount (whole halalas, never negative; the sign is shown elsewhere) in words, in one language. */
export function amountInWords(halalas: bigint, lang: Lang): string {
  const total = halalas < 0n ? -halalas : halalas;
  const riyals = total / 100n, h = Number(total % 100n);
  if (riyals > MAX_RIYALS) throw new RangeError('The amount is too large to write in words.');
  if (lang === 'en') {
    const r = riyals === 1n ? 'Saudi riyal' : 'Saudi riyals';
    const parts: string[] = [];
    if (riyals > 0n || h === 0) parts.push(`${enNumber(riyals)} ${r}`);
    if (h > 0) parts.push(`${enNumber(BigInt(h))} ${h === 1 ? 'halala' : 'halalas'}`);
    const s = `${parts.join(' and ')} only`;
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  const parts: string[] = [];
  if (riyals > 0n || h === 0) parts.push(riyals === 0n ? 'صفر ريال سعودي' : arRiyals(riyals));
  if (h > 0) parts.push(arHalalas(h));
  return `${parts.join(' و')} فقط`;
}

// ------------------------------------------------------------------ Omani rial: rials and baisa (1 rial = 1,000 baisa)
/** The Omani rial part in Arabic: ريال عماني واحد, ريالان عمانيان, ثلاثة ريالات عمانية, أحد عشر ريالاً عمانياً, مائة ريال عماني. */
function arOmaniRials(n: bigint): string {
  if (n === 1n) return 'ريال عماني واحد';
  if (n === 2n) return 'ريالان عمانيان';
  const k = Number(n % 100n);
  const words = arNumber(n, 'm');
  if (k === 0) return `${words} ريال عماني`;
  if (k >= 3 && k <= 10) return `${words} ريالات عمانية`;
  return `${words} ريالاً عمانياً`;
}
/** The baisa part in Arabic (baisa is feminine, so its numerals take the opposite gender): بيسة واحدة, بيستان, ثلاث بيسات, خمسمائة بيسة. */
function arBaisa(b: number): string {
  if (b === 1) return 'بيسة واحدة';
  if (b === 2) return 'بيستان';
  if (b >= 3 && b <= 10) return `${A_UNITS.f[b]} بيسات`;
  return `${arBelow1000(b, 'f')} بيسة`;
}
/**
 * An Omani rial amount in words, from the amount as text with up to three decimals ("1150.500"; "1150" and "1150.50" are fine), exact: no decimal number is used.
 * The sign is not written (the credit sign is shown elsewhere). The Arabic is a draft for a native speaker to review (docs/PDF_ARABIC_STRINGS.md).
 */
export function amountInWordsOmr(amount: string, lang: Lang): string {
  const m = /^-?(\d+)(?:\.(\d{1,3}))?$/.exec(amount.trim());
  if (!m) throw new RangeError(`Not an Omani rial amount with at most 3 decimals: "${amount}"`);
  const rials = BigInt(m[1]!), baisa = Number((m[2] ?? '').padEnd(3, '0'));
  if (rials > MAX_RIYALS) throw new RangeError('The amount is too large to write in words.');
  if (lang === 'en') {
    const parts: string[] = [];
    if (rials > 0n || baisa === 0) parts.push(`${enNumber(rials)} Omani ${rials === 1n ? 'rial' : 'rials'}`);
    if (baisa > 0) parts.push(`${enNumber(BigInt(baisa))} baisa`);
    const s = `${parts.join(' and ')} only`;
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  const parts: string[] = [];
  if (rials > 0n || baisa === 0) parts.push(rials === 0n ? 'صفر ريال عماني' : arOmaniRials(rials));
  if (baisa > 0) parts.push(arBaisa(baisa));
  return `${parts.join(' و')} فقط`;
}
