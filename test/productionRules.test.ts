// Production, step P1: the pure rules (src/production/rules.ts). Quantities are thousandths, money is whole halalas, nothing is a float.
import { describe, it, expect } from 'vitest';
import { requiredQty, finishedCost, unitCost } from '../src/production/rules.js';

describe('the material a run needs', () => {
  it('is the formula quantity per batch times the number of batches', () => {
    expect(requiredQty('6', '0', '50', '10')).toBe('30.000');            // 5 batches of 6
    expect(requiredQty('0.5', '0', '10', '10')).toBe('0.500');
  });
  it('adds the expected wastage on top', () => {
    expect(requiredQty('4', '5', '50', '10')).toBe('21.000');            // 4 x 5 batches = 20, plus 5 per cent
    expect(requiredQty('10', '2.5', '10', '10')).toBe('10.250');
  });
  it('rounds half up to a thousandth, once', () => {
    expect(requiredQty('1', '0', '1', '3')).toBe('0.333');
    expect(requiredQty('1', '0', '2', '3')).toBe('0.667');
    expect(requiredQty('1', '0', '0.0015', '1')).toBe('0.002');          // 0.0015 rounds up
  });
  it('refuses a non-positive batch', () => {
    expect(() => requiredQty('1', '0', '5', '0')).toThrow();
  });
});

describe('what the finished goods are worth', () => {
  it('all the material value goes into the good units when nothing is scrapped', () => {
    expect(finishedCost('144.00', '50', '0')).toEqual({ finished: '144.00', loss: '0.00' });
  });
  it('the value of the scrapped share is the loss; the rest is the finished value', () => {
    expect(finishedCost('57.60', '18', '2')).toEqual({ finished: '51.84', loss: '5.76' });
  });
  it('rounds the finished value half up to the halala, and the loss is the remainder, so they always add up', () => {
    expect(finishedCost('100.00', '1', '2')).toEqual({ finished: '33.33', loss: '66.67' });
    expect(finishedCost('10.00', '1', '3')).toEqual({ finished: '2.50', loss: '7.50' });
    expect(finishedCost('0.01', '1', '1')).toEqual({ finished: '0.01', loss: '0.00' });   // half a halala rounds up
  });
  it('a run that made no good units loses all of it', () => {
    expect(finishedCost('10.00', '0', '5')).toEqual({ finished: '0.00', loss: '10.00' });
  });
  it('refuses a run with no output at all, and a negative quantity', () => {
    expect(() => finishedCost('10.00', '0', '0')).toThrow();
    expect(() => finishedCost('10.00', '-1', '2')).toThrow();
  });
  it('works with quantities of three decimals', () => {
    expect(finishedCost('90.00', '2.5', '0.5')).toEqual({ finished: '75.00', loss: '15.00' });
  });
});

describe('the cost of one good unit', () => {
  it('is the finished value over the good quantity, to 2 decimals', () => {
    expect(unitCost('51.84', '18')).toBe('2.88');
    expect(unitCost('100.00', '3')).toBe('33.33');
  });
  it('is nothing when no good unit was made', () => {
    expect(unitCost('0.00', '0')).toBeNull();
  });
});
