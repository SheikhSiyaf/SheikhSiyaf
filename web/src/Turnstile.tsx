// Cloudflare Turnstile (bot check) widget. Shows nothing and loads nothing unless the server gave a public site key.
// The token it makes works once; call reset() after each try. Used by the sign-up page.
import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';

declare global { interface Window { turnstile?: { render(el: HTMLElement, o: Record<string, unknown>): string; reset(id?: string): void; remove(id?: string): void } } }

const SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
let loading: Promise<void> | undefined;
const load = () => (loading ??= new Promise<void>((ok, no) => {
  if (window.turnstile) return ok();
  const s = document.createElement('script');
  s.src = SRC; s.async = true; s.defer = true; s.onload = () => ok(); s.onerror = () => { loading = undefined; no(new Error('turnstile')); };
  document.head.appendChild(s);
}));

export interface TurnstileHandle { reset(): void }

export const Turnstile = forwardRef<TurnstileHandle, { siteKey?: string; onToken: (t: string) => void }>(function Turnstile({ siteKey, onToken }, ref) {
  const box = useRef<HTMLDivElement>(null);
  const id = useRef<string | undefined>(undefined);
  const cb = useRef(onToken); cb.current = onToken;
  useImperativeHandle(ref, () => ({ reset() { cb.current(''); try { if (id.current) window.turnstile?.reset(id.current); } catch { /* ignore */ } } }), []);
  useEffect(() => {
    if (!siteKey || !box.current) return;
    let dead = false;
    load().then(() => {
      if (dead || !box.current || !window.turnstile) return;
      id.current = window.turnstile.render(box.current, {
        sitekey: siteKey, appearance: 'interaction-only', theme: 'auto',
        callback: (t: string) => cb.current(t), 'expired-callback': () => cb.current(''), 'error-callback': () => cb.current(''),
      });
    }).catch(() => cb.current(''));
    return () => { dead = true; try { if (id.current) window.turnstile?.remove(id.current); } catch { /* ignore */ } id.current = undefined; };
  }, [siteKey]);
  return siteKey ? <div ref={box} className="ts-box" id="turnstile-box" /> : null;
});
