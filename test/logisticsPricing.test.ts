// Logistics price lists (src/logistics/pricing.ts): what a job comes to. Money is exact (whole halalas, half rounded up once per line), never a float.
import { describe, it, expect } from 'vitest';
import { jobAmount, scaled, isMissing, BASES, type PriceList } from '../src/logistics/pricing.js';

const list = (over: Partial<PriceList> = {}): PriceList => ({ basis: 'trip', unitPrice: '4500.00', waitingHourRate: '0', extraStopRate: '0', fuelSurchargeRatePct: '0', ...over });

describe('reading a decimal', () => {
  it('scales exactly, rounds the next digit half up, and treats anything that is not a plain number as nothing', () => {
    expect(scaled('12.5', 2)).toBe(1250n);
    expect(scaled('12.345', 2)).toBe(1235n);       // the third decimal is 5: round up
    expect(scaled('12.344', 2)).toBe(1234n);
    expect(scaled('1,200.5', 1)).toBe(12005n);
    expect(scaled('abc', 2)).toBe(0n); expect(scaled('-5', 2)).toBe(0n); expect(scaled(null, 2)).toBe(0n); expect(scaled('', 2)).toBe(0n);
  });
});

describe('what a job comes to', () => {
  it('a trip is the unit price once', () => {
    expect(jobAmount(list(), {})).toEqual({ base: '4500.00', waiting: '0.00', extraStops: '0.00', surcharge: '0.00', total: '4500.00' });
  });
  it('per kilometre uses the distance; per ton uses the weight in kg; container, pallet and day use the quantity', () => {
    expect(jobAmount(list({ basis: 'km', unitPrice: '3.25' }), { distanceKm: '812.4' })).toMatchObject({ base: '2640.30', total: '2640.30' });
    expect(jobAmount(list({ basis: 'ton', unitPrice: '120.00' }), { weightKg: '12345.67' })).toMatchObject({ base: '1481.48' });   // 12.34567 t x 120 = 1481.4804
    expect(jobAmount(list({ basis: 'container', unitPrice: '800' }), { quantity: '3' })).toMatchObject({ base: '2400.00' });
    expect(jobAmount(list({ basis: 'pallet', unitPrice: '25.50' }), { quantity: '14' })).toMatchObject({ base: '357.00' });
    expect(jobAmount(list({ basis: 'day', unitPrice: '1200' }), { quantity: '2.5' })).toMatchObject({ base: '3000.00' });
  });
  it('waiting time, extra stops and the fuel surcharge (on the base only) are added', () => {
    const p = jobAmount(list({ waitingHourRate: '60', extraStopRate: '150', fuelSurchargeRatePct: '5' }), { waitingHours: '2.5', extraStops: 3 });
    expect(p).toEqual({ base: '4500.00', waiting: '150.00', extraStops: '450.00', surcharge: '225.00', total: '5325.00' });
  });
  it('is exact where a float would drift, and rounds a half halala up once', () => {
    expect(jobAmount(list({ basis: 'pallet', unitPrice: '0.10' }), { quantity: '3' })).toMatchObject({ base: '0.30', total: '0.30' });
    expect(jobAmount(list({ basis: 'pallet', unitPrice: '1.00' }), { quantity: '0.005' })).toMatchObject({ base: '0.01' });
    expect(jobAmount(list({ unitPrice: '1000', fuelSurchargeRatePct: '3.33' }), {})).toMatchObject({ surcharge: '33.30', total: '1033.30' });
  });
  it('says what is missing instead of guessing', () => {
    expect(jobAmount(list({ basis: 'km' }), {})).toEqual({ missing: 'distanceKm' });
    expect(jobAmount(list({ basis: 'ton' }), { weightKg: '0' })).toEqual({ missing: 'weightKg' });
    expect(jobAmount(list({ basis: 'container' }), { quantity: null })).toEqual({ missing: 'quantity' });
    expect(isMissing(jobAmount(list({ basis: 'day' }), {}))).toBe(true);
  });
  it('every basis in the list is understood', () => {
    for (const basis of BASES) expect(() => jobAmount(list({ basis }), { distanceKm: '1', weightKg: '1', quantity: '1' })).not.toThrow();
  });
  it('a negative or odd extra-stop count counts as none', () => {
    expect(jobAmount(list({ extraStopRate: '100' }), { extraStops: -2 })).toMatchObject({ extraStops: '0.00' });
    expect(jobAmount(list({ extraStopRate: '100' }), { extraStops: 2.9 })).toMatchObject({ extraStops: '200.00' });
  });
});
