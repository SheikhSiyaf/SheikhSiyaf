// Production: the pure rules, no database. Quantities are thousandths and money is whole halalas, rounded half up once; nothing is a float.
//   material a run needs = the formula quantity per batch x (planned units / units one batch makes) x (1 + expected wastage)
//   finished value       = the material value x good units / (good + scrapped units); the rest is the loss (written off as wastage)
import { divRoundHalfUp, fromMinor, toMinor } from '../money.js';
import { milliToString } from '../books/inventory.js';

/** A non-negative decimal string as an integer scaled by 10^scale (digits beyond the scale round half up). Anything else is refused. */
function scaled(s: string | null | undefined, scale: number): bigint {
  const t = String(s ?? '').replace(/,/g, '').trim();
  if (!/^\d+(\.\d+)?$/.test(t)) throw new Error('A quantity must be a number that is not negative.');
  const [i, f = ''] = t.split('.');
  let n = BigInt(i + f.slice(0, scale).padEnd(scale, '0'));
  if (f.length > scale && f.charCodeAt(scale) >= 53) n += 1n;   // '5' or more in the next digit
  return n;
}

/** The quantity of one material a run needs, as a quantity string with 3 decimals. */
export function requiredQty(lineQty: string, wastagePct: string, plannedQty: string, batchQty: string): string {
  const q = scaled(lineQty, 3), w = scaled(wastagePct, 2), p = scaled(plannedQty, 3), b = scaled(batchQty, 3);
  if (b === 0n) throw new Error('A batch must make something.');
  return milliToString(divRoundHalfUp(q * p * (10_000n + w), b * 10_000n));
}

/** How the value of the materials used splits between the good units and the scrap. They always add up to the material value. */
export function finishedCost(materialValue: string, goodQty: string, scrapQty: string): { finished: string; loss: string } {
  const m = toMinor(materialValue), g = scaled(goodQty, 3), s = scaled(scrapQty, 3);
  if (g + s === 0n) throw new Error('Enter the good quantity or the scrapped quantity.');
  const finished = divRoundHalfUp(m * g, g + s);
  return { finished: fromMinor(finished), loss: fromMinor(m - finished) };
}

/** What one good unit cost, to 2 decimals; nothing when no good unit was made. */
export function unitCost(finishedValue: string, goodQty: string): string | null {
  const g = scaled(goodQty, 3);
  return g === 0n ? null : fromMinor(divRoundHalfUp(toMinor(finishedValue) * 1000n, g));
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// Step P2: conversion costs and abnormal waste, following IAS 2 Inventories (as endorsed in Saudi Arabia; IFRS for SMEs section 13 says the same):
//   - the cost of finished goods is the materials used plus the conversion costs: direct labour and a systematic share of production overheads (para 12);
//   - fixed overhead (depreciation of the plant, factory rent) is shared out on the NORMAL capacity of the plant, so a quiet period does not raise the cost per unit and a busy
//     period lowers it; what is not shared out stays an expense of the period (para 13);
//   - abnormal amounts of wasted materials, labour or other production costs are an expense when they happen, not part of the cost of the goods (para 16);
//     normal waste (what the process always loses) stays in the cost of the good units.
// The database function production_figures() does this arithmetic for real; these are the same rules written once more so a test can compare the two.
// ---------------------------------------------------------------------------------------------------------------------------------------------------
export const FIXED_KINDS = ['fixed_overhead', 'depreciation'] as const;
export const COST_KINDS = ['labour', 'variable_overhead', 'fixed_overhead', 'depreciation', 'outside_processing'] as const;
export type CostKind = (typeof COST_KINDS)[number];

/** The overhead a run takes on. Labour and variable overhead are what the run really used; a fixed overhead pool is shared out on normal capacity (or on the units made when those are more). */
export function absorbedCost(kind: CostKind, pool: string, normalCapacity: string | null, units: string): string {
  if (!(FIXED_KINDS as readonly string[]).includes(kind)) return fromMinor(toMinor(pool));
  const n = scaled(normalCapacity, 3), u = scaled(units, 3);
  if (n === 0n) throw new Error('A fixed overhead needs the normal capacity.');
  const denom = n > u ? n : u;
  return fromMinor(divRoundHalfUp(toMinor(pool) * u, denom));
}

/** The part of a material's value that was used beyond what the formula allows for the units started: abnormal waste, expensed. */
export function excessValue(lineValue: string, actualQty: string, allowedQty: string): string {
  const a = scaled(actualQty, 3), al = scaled(allowedQty, 3);
  if (a <= al) return '0.00';
  const v = toMinor(lineValue);
  return fromMinor(a === a - al ? v : divRoundHalfUp(v * (a - al), a));
}

/** How many scrapped units are abnormal: all of them when nothing good was made, otherwise those beyond the normal rate of the units started. */
export function abnormalScrapQty(goodQty: string, scrapQty: string, normalScrapPct: string): string {
  const g = scaled(goodQty, 3), s = scaled(scrapQty, 3);
  if (g === 0n) return milliToString(s);
  const allowance = divRoundHalfUp((g + s) * scaled(normalScrapPct, 2), 10_000n);
  return milliToString(s > allowance ? s - allowance : 0n);
}

export interface Figures { material: string; excess: string; conversion: string; abnormalScrap: string; lossGross: string; recovered: string; recoveredToLoss: string; recoveredToGood: string; loss: string; finished: string }
/** All the figures of a completed run. `lines` are the materials as issued (value at the warehouse average, quantity used, quantity allowed for the units started).
 *  `recovered` is the estimated value of scrap and by-products kept in stock (IAS 2.14): it first reduces the loss written off, then the cost of the good units, and can never exceed the cost of the run.
 *  `loss` is what is written off to production wastage after that. */
export function runFigures(i: { lines: { value: string; actualQty: string; allowedQty: string }[]; costs: { absorbed: string }[]; goodQty: string; scrapQty: string; normalScrapPct: string; recovered?: string }): Figures {
  const g = scaled(i.goodQty, 3), s = scaled(i.scrapQty, 3);
  if (g + s === 0n) throw new Error('Enter the good quantity or the scrapped quantity.');
  const m = i.lines.reduce((t, l) => t + toMinor(l.value), 0n);
  const e = i.lines.reduce((t, l) => t + toMinor(excessValue(l.value, l.actualQty, l.allowedQty)), 0n);
  const c = i.costs.reduce((t, k) => t + toMinor(k.absorbed), 0n);
  const abn = scaled(abnormalScrapQty(i.goodQty, i.scrapQty, i.normalScrapPct), 3);
  const abnormalScrap = divRoundHalfUp((m - e + c) * abn, g + s);
  const lossGross = e + abnormalScrap;
  const v = toMinor(i.recovered ?? '0');
  if (v < 0n) throw new Error('The value of what is kept cannot be negative.');
  const toLoss = v < lossGross ? v : lossGross;
  const toGood = v - toLoss;
  const finished = m + c - lossGross - toGood;
  if (finished < 0n || (g === 0n && toGood > 0n)) throw new Error('The value of what is kept is more than the cost of the run.');
  return {
    material: fromMinor(m), excess: fromMinor(e), conversion: fromMinor(c), abnormalScrap: fromMinor(abnormalScrap), lossGross: fromMinor(lossGross),
    recovered: fromMinor(v), recoveredToLoss: fromMinor(toLoss), recoveredToGood: fromMinor(toGood), loss: fromMinor(lossGross - toLoss), finished: fromMinor(finished),
  };
}

/** The most units a stock position can make: the smallest whole-thousandth quantity that every material allows, rounded down. Nothing is invented: a formula with no materials makes none. */
export function maxMakeable(lines: { quantity: string; wastagePct: string; available: string }[], batchQty: string): string {
  const b = scaled(batchQty, 3);
  if (b === 0n || lines.length === 0) return '0.000';
  let best: bigint | null = null;
  for (const l of lines) {
    const q = scaled(l.quantity, 3), w = scaled(l.wastagePct, 2), a = scaled(l.available, 3);
    if (q === 0n) continue;                                            // a material that takes none limits nothing
    const n = (a * b * 10_000n) / (q * (10_000n + w));                 // floor
    if (best === null || n < best) best = n;
  }
  return milliToString(best ?? 0n);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// Step P6: joint products (IAS 2.14). When one run makes several grades, the cost of the run (materials and conversion costs, less abnormal waste) is shared among the
// grades that were made: by WEIGHT (the quantities), by selling VALUE (quantity x the usual price) or by a fixed PERCENTAGE. A grade that made nothing takes no share.
// The shares are rounded to the cent and always add up to the cost of the run: the rounding left over goes to the main grade, or to the largest grade when the main made none.
// The database trigger production_orders_before_change does the same arithmetic for real; this is the same rule written once more so a test can compare the two.
// ---------------------------------------------------------------------------------------------------------------------------------------------------
export const COST_SPLITS = ['weight', 'value', 'percent'] as const;
export type CostSplit = (typeof COST_SPLITS)[number];
export interface Grade { key: string; qty: string; unitPrice?: string | null; sharePct?: string | null }
/** The cost share of each grade, in the order given (the main grade first). Throws when the cost cannot be shared. */
export function splitJointCost(finished: string, method: CostSplit, grades: Grade[]): { key: string; qty: string; value: string; unitCost: string | null }[] {
  const total = toMinor(finished);
  const weight = (g: Grade): bigint => {
    const q = scaled(g.qty, 3);
    if (q <= 0n) return 0n;
    if (method === 'weight') return q;
    if (method === 'value') return q * toMinor(g.unitPrice ?? '0');
    return scaled(g.sharePct ?? '0', 2);
  };
  const w = grades.map(weight);
  const sum = w.reduce((a, b) => a + b, 0n);
  if (total === 0n) return grades.map((g) => ({ key: g.key, qty: milliToString(scaled(g.qty, 3)), value: '0.00', unitCost: null }));   // nothing to share (a run that made nothing good)
  if (sum <= 0n) throw new Error('The cost of the run cannot be shared: give every grade its selling price or its share.');
  const shares = w.map((x, i) => (i === 0 ? 0n : divRoundHalfUp(total * x, sum)));
  const others = shares.reduce((a, b) => a + b, 0n);
  const residual = total - others;
  const mainMade = (w[0] ?? 0n) > 0n;
  if (mainMade) shares[0] = residual;
  else {
    let top = -1, best = -1n;
    for (let i = 1; i < w.length; i++) if (w[i]! > best) { best = w[i]!; top = i; }
    shares[top] = (shares[top] ?? 0n) + residual;
  }
  return grades.map((g, i) => ({ key: g.key, qty: milliToString(scaled(g.qty, 3)), value: fromMinor(shares[i]!), unitCost: unitCost(fromMinor(shares[i]!), g.qty) }));
}
