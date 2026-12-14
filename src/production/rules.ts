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
