// What a customer reads on screen must not carry developer or server wording: environment-variable names, "your developer",
// "this server", a test one-time password. The server keeps its technical detail in its own log messages; the sentence on
// screen says what the customer can do. This test fails if such wording comes back into the English or Arabic text.
import { describe, it, expect } from 'vitest';

const web = (p: string) => import(p);
const { DICTS } = (await web('../web/src/i18n.tsx')) as { DICTS: Record<string, Record<string, string>> };

// Keys that are allowed to say more, because the person who reads them runs the platform (the Owner console and its health page).
// `mpd.` is the browser-only demo of the manpower module, shown to prospects to explain how it posts: it is not a customer's books.
const OWNER_ONLY = /^(sh\.|own\.|od\.|oz\.|oset\.|zi\.|trials\.|pay\.provider|pay\.providerHint|feed\.provider|admin\.zatca|zprod\.|bk\.|ops\.|mpd\.)/;
const FORBIDDEN: [RegExp, string][] = [
  [/\b(ENCRYPTION_KEY|SESSION_SECRET|ZATCA_PRODUCTION|SIGNUP\b|DATABASE_URL|OUTSIDE_CALLS)/, 'an environment variable name'],
  [/your developer|ask whoever runs the server|on this server|the server started|this server does not|server that sleeps/i, 'server or developer wording'],
  [/\b123345\b/, 'the test one-time password'],
  [/\b(Dr|Cr) (\d{4}|\{)|\baccount \d{4}\b|مدين \d{4}|دائن \d{4}/, 'double-entry or account-number wording'],
];

describe('customer-facing text has no developer or server wording', () => {
  for (const lang of ['en', 'ar'] as const) {
    it(`${lang}: no sentence outside the Owner console mentions an environment variable, a developer or the server`, () => {
      const bad: string[] = [];
      for (const [k, v] of Object.entries(DICTS[lang]!)) {
        if (OWNER_ONLY.test(k)) continue;
        for (const [re, why] of FORBIDDEN) if (re.test(v)) bad.push(`${k}: ${why}`);
      }
      expect(bad, bad.join('\n')).toEqual([]);
    });
  }
  it('the "posted, never changed" reminders were removed from the screens', () => {
    for (const k of ['doc.postedNote', 'pay.postedNote', 'pay.saveHint', 'inv.correctNote']) { expect(DICTS.en![k], k).toBeUndefined(); expect(DICTS.ar![k], k).toBeUndefined(); }
  });
  it('the sentences rewritten for customers are in both languages and read plainly', () => {
    for (const k of ['err.network', 'einv.envHint.sandbox', 'zmon.f.production_blocked', 'zmon.f.sender_stalled', 'zmon.f.sender_never', 'zmon.senderHint',
      'err.secretKey', 'mail.noProvider', 'sup2.off', 'err.demoNotSet', 'err.demoNotDemo', 'sbx.hint']) {
      expect(DICTS.en![k], `English ${k}`).toBeTruthy(); expect(DICTS.ar![k], `Arabic ${k}`).toBeTruthy();
    }
    expect(DICTS.en!['err.network']).toMatch(/internet connection/);
  });
});
