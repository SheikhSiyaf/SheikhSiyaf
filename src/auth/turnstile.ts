// Cloudflare Turnstile (bot check) for the public sign-up. Off unless BOTH TURNSTILE_SITE_KEY (public) and TURNSTILE_SECRET_KEY (a host secret) are set,
// and off while OUTSIDE_CALLS=off (a demo site never contacts an outside service). On: a sign-up without a token Cloudflare accepts is refused,
// and so is one made while Cloudflare cannot be reached (fails closed; the person can write to us instead).
import { HttpError } from '../api/errors.js';
import { outsideCallsOff } from '../outside.js';

export interface TurnstileConfig { siteKey: string; secret: string; /** test-only: replaces the call to Cloudflare */ fetch?: (url: string, init: { method: string; body: URLSearchParams }) => Promise<{ json(): Promise<unknown> }> }

export const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export const turnstileConfig = (env: NodeJS.ProcessEnv): TurnstileConfig | undefined => {
  const siteKey = (env.TURNSTILE_SITE_KEY ?? '').trim(), secret = (env.TURNSTILE_SECRET_KEY ?? '').trim();
  return siteKey && secret ? { siteKey, secret } : undefined;
};
export const turnstileOn = (c?: TurnstileConfig) => Boolean(c && !outsideCallsOff());

export async function requireTurnstile(c: TurnstileConfig | undefined, token: unknown, ip: string, expectedHost?: string): Promise<void> {
  if (!c || !turnstileOn(c)) return;
  if (typeof token !== 'string' || token === '' || token.length > 2100) throw new HttpError(403, 'We could not confirm you are a person. Please wait a moment and try again.', 'err.captcha');
  let r: { success?: boolean; hostname?: string } | undefined;
  try {
    const body = new URLSearchParams({ secret: c.secret, response: token });
    if (ip) body.set('remoteip', ip);
    const res = await (c.fetch ?? ((u, i) => fetch(u, { ...i, signal: AbortSignal.timeout(8000) })))(VERIFY_URL, { method: 'POST', body });
    r = (await res.json()) as typeof r;
  } catch { throw new HttpError(503, 'We could not run the check just now. Please try again in a minute.', 'err.captchaDown'); }
  if (!r || r.success !== true) throw new HttpError(403, 'We could not confirm you are a person. Please wait a moment and try again.', 'err.captcha');
  if (expectedHost && r.hostname && r.hostname.toLowerCase() !== expectedHost.toLowerCase()) throw new HttpError(403, 'We could not confirm you are a person. Please wait a moment and try again.', 'err.captcha');
}
