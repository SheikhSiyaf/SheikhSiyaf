import { describe, it, expect } from 'vitest';
import { saudization, percentToBp, bpToPercent } from '../src/books/saudizationRules.js';

describe('percent entry', () => {
  it('reads up to two decimals, 0 to 100', () => {
    expect(percentToBp('33')).toBe(3300); expect(percentToBp('33.5')).toBe(3350); expect(percentToBp('7.25')).toBe(725); expect(percentToBp('100')).toBe(10000); expect(percentToBp('0')).toBe(0);
  });
  it('refuses anything else', () => {
    for (const v of ['', 'x', '-1', '100.01', '101', '12.345', '1e2', null, undefined]) expect(percentToBp(v)).toBeNull();
  });
  it('prints it back', () => { expect(bpToPercent(3350)).toBe('33.50'); expect(bpToPercent(5)).toBe('0.05'); expect(bpToPercent(10000)).toBe('100.00'); });
});

describe('Saudi extra or short', () => {
  it('short: 10 staff, 2 Saudi, 30% needed: need 3, short 1, and 2 Saudi hires are needed to reach the share', () => {
    const r = saudization(2, 10, 3000);
    expect(r.requiredSaudis).toBe(3); expect(r.difference).toBe(-1); expect(r.meets).toBe(false);
    expect(r.currentBp).toBe(2000);
    expect(r.saudisToAdd).toBe(2);        // (2+n)/(10+n) >= 30%: n=1 gives 27.27%, n=2 gives 33.33%
    expect(r.nonSaudisCanAdd).toBe(0);
  });
  it('exactly at the share: nothing extra, nothing short', () => {
    const r = saudization(3, 10, 3000);
    expect(r.meets).toBe(true); expect(r.difference).toBe(0); expect(r.saudisToAdd).toBe(0); expect(r.nonSaudisCanAdd).toBe(0);
  });
  it('above the share: extra Saudis and room for more non-Saudis', () => {
    const r = saudization(5, 10, 3000);
    expect(r.difference).toBe(2); expect(r.nonSaudisCanAdd).toBe(6);   // 5 of 16 is 31.25%, 5 of 17 is 29.4%
  });
  it('rounds the needed Saudis up to a whole person', () => {
    const r = saudization(1, 7, 3350);   // 2.3450 -> 3
    expect(r.requiredSaudis).toBe(3); expect(r.difference).toBe(-2);
  });
  it('no staff', () => {
    const r = saudization(0, 0, 3000);
    expect(r).toMatchObject({ currentBp: 0, requiredSaudis: 0, difference: 0, meets: true, saudisToAdd: 0, nonSaudisCanAdd: 0 });
  });
  it('a 0% requirement has no limit on non-Saudis; 100% cannot be reached by hiring alone', () => {
    expect(saudization(1, 4, 0).nonSaudisCanAdd).toBeNull();
    expect(saudization(1, 4, 10000).saudisToAdd).toBeNull();
    expect(saudization(4, 4, 10000)).toMatchObject({ meets: true, saudisToAdd: 0, nonSaudisCanAdd: 0 });
  });
  it('the share is rounded half up to 0.01%', () => { expect(saudization(1, 3, 0).currentBp).toBe(3333); expect(saudization(2, 3, 0).currentBp).toBe(6667); });
  it('hiring the number it says reaches the share and one fewer does not', () => {
    for (const [s, t, r] of [[2, 10, 3000], [0, 5, 2500], [7, 40, 3350], [1, 9, 6000]] as const) {
      const n = saudization(s, t, r).saudisToAdd!;
      expect(saudization(s + n, t + n, r).meets).toBe(true);
      if (n > 0) expect(saudization(s + n - 1, t + n - 1, r).meets).toBe(false);
    }
  });
});
