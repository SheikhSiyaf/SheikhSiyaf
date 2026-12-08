// "Trust this device": after a correct two-factor code the person can ask the browser to be remembered for 30 days, so the code is only asked on a new
// device or browser, never at every sign-in. The cookie is signed, bound to the person, and carries a stamp of their second factor and password:
// changing the password, turning two-factor off or setting it up again, or "Sign out of all devices" (users.trust_epoch) changes the stamp and so ends every trusted device at once.
import { createHash } from 'node:crypto';
import { readCookie, signToken, verifyToken } from './session.js';

export const TRUST_DAYS = 30;
const cookieName = (userId: string) => `nb_trust_${userId.toLowerCase()}`;   // one per person, so two people sharing a browser do not overwrite each other
const stamp = (secretEnc: string, passwordHash: string | null | undefined, epoch: number) => createHash('sha256').update(`${secretEnc}|${passwordHash ?? ''}|${epoch}`).digest('base64url').slice(0, 24);

/** The device id in a valid trust cookie of this person (right stamp, not expired), or null. The server then checks the row still exists. */
export function trustedDeviceId(secret: string, cookieHeader: string | undefined, userId: string, secretEnc: string, passwordHash: string | null | undefined, epoch: number, now = Date.now()): string | null {
  const payload = verifyToken(secret, 'trust', readCookie(cookieHeader, cookieName(userId)), now);
  const prefix = `${userId.toLowerCase()}:${stamp(secretEnc, passwordHash, epoch)}:`;
  if (payload === null || !payload.startsWith(prefix)) return null;
  const id = payload.slice(prefix.length);
  return /^[0-9a-f-]{36}$/.test(id) ? id : null;
}

export function trustCookie(secret: string, userId: string, secretEnc: string, passwordHash: string | null | undefined, epoch: number, deviceId: string, secure: boolean, now = Date.now()): string {
  const token = signToken(secret, 'trust', `${userId.toLowerCase()}:${stamp(secretEnc, passwordHash, epoch)}:${deviceId}`, TRUST_DAYS * 86400, now);
  return `${cookieName(userId)}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${TRUST_DAYS * 86400}${secure ? '; Secure' : ''}`;
}

/** A short, plain name for the browser and system, for the list in Settings ("Chrome on Windows"). Nothing else of the request is kept. */
export function deviceLabel(userAgent: string | undefined): string {
  const ua = userAgent ?? '';
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad|iOS/.test(ua) ? 'iOS' : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : 'unknown system';
  return `${browser} on ${os}`;
}

/** Decides whether this request comes from a trusted device (cookie valid and the row still there). */
export async function isTrustedDevice(pool: { query: (sql: string, v: unknown[]) => Promise<{ rows: { ok?: boolean }[] }> }, secret: string, cookieHeader: string | undefined, userId: string, secretEnc: string, passwordHash: string | null | undefined, epoch: number): Promise<boolean> {
  const id = trustedDeviceId(secret, cookieHeader, userId, secretEnc, passwordHash, epoch);
  if (!id) return false;
  return (await pool.query('SELECT trusted_device_ok($1, $2) AS ok', [userId, id])).rows[0]?.ok === true;
}

/** The person's current trusted-device counter (server only; raised by "Sign out of all devices"). */
export async function trustEpoch(pool: { query: (sql: string, v: unknown[]) => Promise<{ rows: { e: number | null }[] }> }, userId: string): Promise<number> {
  return Number((await pool.query('SELECT trust_epoch_of($1) AS e', [userId])).rows[0]?.e ?? 1);
}
