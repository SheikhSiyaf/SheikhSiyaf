// The browser demo builds its sample data when it opens. It once failed to open on the first days of a month, when the time clock held a single day.
// It must open on any day: the first and second of a month, a Monday, the weekend, the end of February.
import { describe, it, expect, vi, afterEach } from 'vitest';

afterEach(() => { vi.useRealTimers(); vi.resetModules(); });

describe('The browser demo opens', () => {
  for (const day of ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-06', '2027-01-01', '2027-01-04', '2027-02-28', '2027-03-01']) {
    it(`on ${day}, and a first request is answered`, async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(`${day}T10:00:00Z`));
      vi.resetModules();
      const { handle } = await import('./mockApi.ts');
      expect(handle('GET', '/api/go-live-not-a-route', undefined).status).toBe(404);   // answered, not "something went wrong"
    });
  }
});
