// Country, currency and timezone lists for the registration form (multi-country, step M1). Names come from the browser, in the person's language.
import { useMemo } from 'react';
import { COUNTRY_CODES } from '../../src/books/countries.ts';
import { useI18n, type Key } from './i18n.tsx';

export { COUNTRY_CODES };
export const CURRENCY_CODES: string[] = Intl.supportedValuesOf('currency');
export const TIMEZONES: string[] = ['UTC', ...Intl.supportedValuesOf('timeZone')];

const names = (lang: string, type: 'region' | 'currency') => { try { return new Intl.DisplayNames([lang], { type }); } catch { return null; } };

/** The name of a country in the person's language (Saudi Arabia keeps its own wording). */
export function useCountryName(): (code: string) => string {
  const { lang, t, has } = useI18n();
  const dn = useMemo(() => names(lang, 'region'), [lang]);
  return (code: string) => (has(`country.${code}`) ? t(`country.${code}` as Key) : dn?.of(code) ?? code);
}
export function useCurrencyName(): (code: string) => string {
  const { lang } = useI18n();
  const dn = useMemo(() => names(lang, 'currency'), [lang]);
  return (code: string) => dn?.of(code) ?? code;
}
/** Every country, Saudi Arabia first, the rest in alphabetical order of the name shown. */
export function useCountryOptions(): { code: string; name: string }[] {
  const { lang } = useI18n();
  const name = useCountryName();
  return useMemo(() => {
    const rest = COUNTRY_CODES.filter((c) => c !== 'SA').map((code) => ({ code, name: name(code) })).sort((a, b) => a.name.localeCompare(b.name, lang));
    return [{ code: 'SA', name: name('SA') }, ...rest];
  }, [lang]);   // eslint-disable-line react-hooks/exhaustive-deps
}
