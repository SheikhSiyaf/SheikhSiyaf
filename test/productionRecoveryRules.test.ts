// Production P3 rule: scrap and by-products kept in stock are valued at the accountant's estimate (IAS 2.14), first reducing the loss written off, then the cost of the good units.
import { describe, it, expect } from 'vitest';
import { runFigures } from '../src/production/rules.js';

const base = { lines: [{ value: '100.00', actualQty: '10.000', allowedQty: '10.000' }], costs: [{ absorbed: '20.00' }], normalScrapPct: '0' };

describe('recovered scrap and by-products', () => {
  it('nothing kept: the figures are as before', () => {
    expect(runFigures({ ...base, goodQty: '8', scrapQty: '2' })).toMatchObject({ lossGross: '24.00', recovered: '0.00', recoveredToLoss: '0.00', recoveredToGood: '0.00', loss: '24.00', finished: '96.00' });
  });
  it('what is kept first reduces the loss written off to production wastage', () => {
    const r = runFigures({ ...base, goodQty: '8', scrapQty: '2', recovered: '10.00' });         // 2 of 10 units abnormal = 24.00 of cost
    expect(r).toMatchObject({ lossGross: '24.00', recovered: '10.00', recoveredToLoss: '10.00', recoveredToGood: '0.00', loss: '14.00', finished: '96.00' });
  });
  it('what is kept beyond the loss lowers the cost of the good units, and everything still adds up', () => {
    const r = runFigures({ ...base, goodQty: '8', scrapQty: '2', recovered: '30.00' });
    expect(r).toMatchObject({ recoveredToLoss: '24.00', recoveredToGood: '6.00', loss: '0.00', finished: '90.00' });
    expect(Number(r.finished) + Number(r.recovered) + Number(r.loss)).toBeCloseTo(Number(r.material) + Number(r.conversion), 2);   // nothing created, nothing lost
  });
  it('by-products with no scrap at all lower the cost of the good units', () => {
    expect(runFigures({ ...base, goodQty: '10', scrapQty: '0', recovered: '15.00' })).toMatchObject({ lossGross: '0.00', loss: '0.00', recoveredToGood: '15.00', finished: '105.00' });
  });
  it('what is kept may never be worth more than the cost of the run: no profit on production', () => {
    expect(() => runFigures({ ...base, goodQty: '8', scrapQty: '2', recovered: '121.00' })).toThrow(/more than the cost/);
    expect(runFigures({ ...base, goodQty: '8', scrapQty: '2', recovered: '120.00' }).finished).toBe('0.00');
  });
  it('a run that made nothing good can keep value only up to its loss', () => {
    expect(runFigures({ ...base, goodQty: '0', scrapQty: '10', recovered: '50.00' })).toMatchObject({ lossGross: '120.00', recoveredToLoss: '50.00', loss: '70.00', finished: '0.00' });
    expect(() => runFigures({ ...base, goodQty: '0', scrapQty: '10', recovered: '121.00' })).toThrow(/more than the cost/);
  });
});
