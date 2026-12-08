// Signed session token: <userId>.<sessionVersion>.<expiresAtSeconds>.<hmac>, in an HttpOnly cookie. The version must
// match users.session_version (db/migrations/0053), so signing out or changing the password ends every older cookie.
import { createHmac, timingSafeEqual } from 'node:crypto';

export const SESSION_COOKIE = 'nb_session';
/** Stay signed in for 30 days on this device. Signing out, or changing the password, still ends every sign-in at once (session_version). */
export const SESSION_HOURS = 24 * 30;

const mac = (secret: string, data: string) => createHmac('sha256', secret).update(data).digest('base64url');

export function signSession(secret: string, userId: string, version: number, now = Date.now()): string {
  const exp = Math.floor(now / 1000) + SESSION_HOURS * 3600;
  const data = `${userId}.${version}.${exp}`;
  return `${data}.${mac(secret, data)}`;
}

export interface Session { userId: string; version: number }
export function verifySession(secret: string, token: string | undefined, now = Date.now()): Session | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const [userId, ver, exp, sig] = parts as [string, string, string, string];
  if (!/^\d{1,9}$/.test(ver)) return null;
  const good = Buffer.from(mac(secret, `${userId}.${ver}.${exp}`));
  const given = Buffer.from(sig);
  if (good.length !== given.length || !timingSafeEqual(good, given)) return null;
  if (Number(exp) * 1000 < now) return null;
  return /^[0-9a-f-]{36}$/i.test(userId) ? { userId: userId.toLowerCase(), version: Number(ver) } : null;
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

export function sessionCookie(token: string, secure: boolean): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_HOURS * 3600}${secure ? '; Secure' : ''}`;
}

export function clearedCookie(secure: boolean): string {
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure ? '; Secure' : ''}`;
}

/** Short-lived signed token for one purpose (e.g. the second sign-in step). Payload must not contain '.'. */
export function signToken(secret: string, purpose: string, payload: string, ttlSeconds: number, now = Date.now()): string {
  const exp = Math.floor(now / 1000) + ttlSeconds;
  const data = Buffer.from(`${purpose}|${payload}|${exp}`).toString('base64url');
  return `${data}.${createHmac('sha256', secret).update(data).digest('base64url')}`;
}

export function verifyToken(secret: string, purpose: string, token: string | undefined, now = Date.now()): string | null {
  const [data, sig] = String(token ?? '').split('.');
  if (!data || !sig) return null;
  const good = Buffer.from(createHmac('sha256', secret).update(data).digest('base64url'));
  const given = Buffer.from(sig);
  if (good.length !== given.length || !timingSafeEqual(good, given)) return null;
  const [p, payload, exp] = Buffer.from(data, 'base64url').toString().split('|');
  if (p !== purpose || !payload || Number(exp) * 1000 < now) return null;
  return payload;
}
