// The pure rules of step P2 (IAS 2: conversion costs, normal capacity, abnormal waste). No database.
import { describe, it, expect } from 'vitest';
import { absorbedCost, excessValue, abnormalScrapQty, runFigures } from '../src/production/rules.js';

describe('absorbedCost', () => {
  it('labour and variable overhead are what the run used, whatever the capacity', () => {
    expect(absorbedCost('labour', '120.00', null, '500')).toBe('120.00');
    expect(absorbedCost('variable_overhead', '33.33', null, '1')).toBe('33.33');
  });
  it('a fixed overhead is shared on the normal capacity: a quiet period does not raise the cost of a unit, a busy one lowers it', () => {
    expect(absorbedCost('fixed_overhead', '1000.00', '500', '100')).toBe('200.00');    // 100 of 500 units: 20% of the pool; the other 800.00 stays an expense
    expect(absorbedCost('depreciation', '1000.00', '500', '500')).toBe('1000.00');
    expect(absorbedCost('fixed_overhead', '1000.00', '500', '800')).toBe('1000.00');   // busier than normal: the pool is spread over the units made, never more than the pool
    expect(absorbedCost('fixed_overhead', '1000.00', '500', '250.5')).toBe('501.00');
  });
  it('a fixed overhead without a normal capacity is refused', () => {
    expect(() => absorbedCost('fixed_overhead', '10', null, '5')).toThrow();
    expect(() => absorbedCost('depreciation', '10', '0', '5')).toThrow();
  });
});

describe('abnormal waste', () => {
  it('only the quantity used beyond what the formula allows is abnormal, at the average cost of that material', () => {
    expect(excessValue('60.00', '30', '30')).toBe('0.00');
    expect(excessValue('60.00', '25', '30')).toBe('0.00');
    expect(excessValue('70.00', '35', '30')).toBe('10.00');     // 5 of 35 kg
    expect(excessValue('10.00', '3', '1')).toBe('6.67');
    expect(excessValue('10.00', '3', '0')).toBe('10.00');
  });
  it('scrapped units are normal up to the normal rate of the units started, and abnormal beyond it; all abnormal when nothing good was made', () => {
    expect(abnormalScrapQty('90', '10', '10')).toBe('0.000');   // 10% of 100 started
    expect(abnormalScrapQty('88', '12', '10')).toBe('2.000');
    expect(abnormalScrapQty('18', '2', '0')).toBe('2.000');
    expect(abnormalScrapQty('0', '5', '50')).toBe('5.000');
    expect(abnormalScrapQty('10', '0', '10')).toBe('0.000');
  });
});

describe('runFigures', () => {
  const lines = [{ value: '24.00', actualQty: '12', allowedQty: '12' }, { value: '33.60', actualQty: '8.4', allowedQty: '8.4' }];
  it('materials only, no scrap: everything goes to the good units (the P1 result)', () => {
    expect(runFigures({ lines, costs: [], goodQty: '20', scrapQty: '0', normalScrapPct: '0' })).toMatchObject({ material: '57.60', excess: '0.00', conversion: '0.00', abnormalScrap: '0.00', loss: '0.00', finished: '57.60' });
  });
  it('all scrap abnormal (the P1 result): the scrapped share of the cost is the loss', () => {
    expect(runFigures({ lines, costs: [], goodQty: '18', scrapQty: '2', normalScrapPct: '0' })).toMatchObject({ loss: '5.76', abnormalScrap: '5.76', finished: '51.84' });
  });
  it('normal scrap stays in the cost of the good units', () => {
    expect(runFigures({ lines, costs: [], goodQty: '18', scrapQty: '2', normalScrapPct: '10' })).toMatchObject({ loss: '0.00', finished: '57.60' });
  });
  it('conversion cost is added to the good units, and the abnormal scrap carries its share of it too', () => {
    const r = runFigures({ lines, costs: [{ absorbed: '42.40' }], goodQty: '18', scrapQty: '2', normalScrapPct: '0' });
    expect(r).toMatchObject({ material: '57.60', excess: '0.00', conversion: '42.40', abnormalScrap: '10.00', loss: '10.00', finished: '90.00' });   // 100.00 of cost over 20 units started: 2 scrapped = 10.00
  });
  it('materials used beyond the allowance are expensed, and what is left is shared between the units as usual', () => {
    const r = runFigures({ lines: [{ value: '70.00', actualQty: '35', allowedQty: '30' }], costs: [], goodQty: '10', scrapQty: '0', normalScrapPct: '0' });
    expect(r).toMatchObject({ excess: '10.00', loss: '10.00', finished: '60.00' });
  });
  it('the figures always add up: materials plus conversion = what was written off plus what the good units carry', () => {
    for (const [g, s, pct] of [['7', '3', '5'], ['0', '4', '10'], ['1.5', '0.5', '25'], ['99.999', '0.001', '0']] as const) {
      const r = runFigures({ lines: [{ value: '101.01', actualQty: '9', allowedQty: '8' }], costs: [{ absorbed: '33.33' }], goodQty: g, scrapQty: s, normalScrapPct: pct });
      expect(Number(r.material) + Number(r.conversion)).toBeCloseTo(Number(r.loss) + Number(r.finished), 2);
      expect(Number(r.finished)).toBeGreaterThanOrEqual(0);
    }
  });
});
