import { isLowerBetter, measure, parseRoll, quantile, type ComparedListing, type Copy } from "./compareListings.js";

/** What one listing should ask, judged by all the others. */
export interface FairListing {
  listing: ComparedListing;
  fairDiv: number;
  /** A modifier that carries the price which this listing lacks, so it is another kind of item however cheap it is. */
  lacksKey?: string;
}

export interface FairPrice {
  /** What the item itself should fetch. */
  div: number;
  /** What it takes to undercut the cheapest listing of about the same worth. */
  quickDiv: number;
  /** Hiding each listing and guessing it from the rest is usually off by this factor at most (1.5 means 50%). */
  usualError: number;
  learnedFrom: number;
  /** What each modifier adds here, best first: without it the item is worth `div / factor`. */
  worth: Array<{ mod: string; factor: number }>;
  /** Those that share at least half of the item, best deal first; the ones that lack a key modifier come last. */
  listings: FairListing[];
}

const MIN_LISTINGS = 8;
const MIN_SIMILAR = 0.5;
/** A modifier is a key one from this share of the best one's worth; a listing lacks it below this share of the roll. */
const KEY_WORTH = 0.6;
const KEY_ROLL = 0.5;
/** A better roll than the item's adds value, up to this share of it. */
const MAX_SHARE = 1.25;
/** How firmly modifiers are held to their general worth when few listings speak for them; the best one is picked by testing. */
const HOLD = [0.3, 1, 3, 10, 30];
/** One good modifier more usually makes an item this many times dearer. */
const USUAL_STEP = Math.log(1.6);
/** A modifier the item lacks gets a worth of its own once this many of the listings have it. */
const MIN_WITH_EXTRA = 4;
const EXTRA_SHARE = 0.12;
/** Asks further off than this many usual errors are typos or dreams, and count for less. */
const ODD_ASK = 1.5;

/** A rival is worth about the same as the item; one that asks far too little is not a real offer. */
const RIVAL = { gap: Math.log(1.25), fake: Math.log(3) };
/** How alike two listings must be to say something about each other, in log price; and how much a lone one is doubted. */
const ALIKE = { width: 0.12, doubt: 0.5 };

/** Listings this much value away from the item, in best modifiers, count about a third as much as its equals. */
const NEAR = 0.5;
/** Guesses that are usually further off than this are no price. */
const MAX_ERROR = 2;
/** Nor is one this many times away from what the closest listings ask. */
const MAX_GAP = 3;
const MIN_CLOSE = 2;

interface Fit {
  base: number;
  slopes: number[];
}

const predict = (fit: Fit, x: readonly number[]) => x.reduce((sum, v, i) => sum + v * fit.slopes[i]!, fit.base);
const median = (n: readonly number[]) => quantile([...n].sort((a, b) => a - b), 0.5);

function weightedMedian(points: ReadonlyArray<{ value: number; weight: number }>): number {
  const sorted = [...points].sort((a, b) => a.value - b.value);
  let left = sorted.reduce((sum, p) => sum + p.weight, 0) / 2;
  return sorted.find((p) => (left -= p.weight) <= 0)?.value ?? 0;
}

/** Least squares on log prices. Slopes are never negative and lean towards `prior`, the more so the fewer listings differ in them. */
function fitSlopes(xs: readonly (readonly number[])[], ys: readonly number[], near: readonly number[], prior: readonly number[], hold: number, start?: Fit): Fit {
  const slopes = [...(start?.slopes ?? prior)];
  let base = start?.base ?? 0;
  let trust = [...near];
  for (let round = 0; round < 3; round++) {
    const total = trust.reduce((a, b) => a + b, 0);
    const left = ys.map((y, i) => y - predict({ base, slopes }, xs[i]!));
    for (let pass = 0; pass < 25; pass++) {
      const shift = left.reduce((sum, r, i) => sum + trust[i]! * r, 0) / total;
      base += shift;
      for (let i = 0; i < left.length; i++) left[i]! -= shift;
      let moved = Math.abs(shift);
      for (let m = 0; m < slopes.length; m++) {
        let up = hold * (prior[m]! - slopes[m]!);
        let down = hold;
        for (let i = 0; i < left.length; i++) {
          const v = xs[i]![m]!;
          up += trust[i]! * v * left[i]!;
          down += trust[i]! * v * v;
        }
        const step = Math.max(-slopes[m]!, up / down);
        slopes[m]! += step;
        for (let i = 0; i < left.length; i++) left[i]! -= step * xs[i]![m]!;
        moved = Math.max(moved, Math.abs(step));
      }
      if (moved < 1e-4) break;
    }
    const usual = Math.max(0.1, median(left.map(Math.abs))) * ODD_ASK;
    trust = near.map((n, i) => n * Math.min(1, usual / Math.max(1e-9, Math.abs(left[i]!))));
  }
  return { base, slopes };
}

/** Moves a prediction towards what the listings closest in every modifier really ask. */
function nudge(fit: Fit, x: readonly number[], xs: readonly (readonly number[])[], ys: readonly number[], skip = -1): number {
  let pull = 0;
  let total = ALIKE.doubt;
  xs.forEach((other, i) => {
    if (i === skip) return;
    const apart = other.reduce((sum, v, m) => sum + fit.slopes[m]! * Math.abs(v - x[m]!), 0);
    const alike = Math.exp(-apart / ALIKE.width);
    pull += alike * (ys[i]! - predict(fit, other));
    total += alike;
  });
  return predict(fit, x) + pull / total;
}

/**
 * Learns from the asks of similar items what each of the item's modifiers is worth on today's market, and from that what
 * the item and every one of those listings should cost. Null when the asks follow no pattern.
 */
export function learnFairPrice(
  lines: readonly string[],
  copies: readonly Copy[],
  sumResistances: boolean,
  /** What a modifier is worth in general; 0 for lines that do not matter. */
  weightOf: (mod: string) => number,
): FairPrice | null {
  const listings = measure(lines, copies.filter((c) => c.div > 0), sumResistances);
  if (listings.length < MIN_LISTINGS) return null;
  const mods = listings[0]!.rolls.map((r) => r.mod);
  const weights = mods.map(weightOf);
  const top = Math.max(...weights);
  if (!(top > 0)) return null;
  const kept = mods.map((_, i) => i).filter((i) => weights[i]! > 0);
  const share = (l: ComparedListing, i: number) => {
    const r = l.rolls[i]!;
    return r.state === "better" && r.theirs != null && !isLowerBetter(r.mod) && r.mine > 0 ? Math.min(MAX_SHARE, r.theirs / r.mine) : r.share;
  };
  const swapped = listings.map((l) => new Map(l.extras.map((e) => [parseRoll(e).template, { value: Math.abs(parseRoll(e).value), weight: weightOf(e) / top }])));
  const rolls = new Map<string, { values: number[]; weight: number }>();
  for (const extras of swapped) {
    for (const [template, e] of extras) {
      const known = rolls.get(template) ?? { values: [], weight: e.weight };
      known.values.push(e.value);
      rolls.set(template, known);
    }
  }
  const common = [...rolls].filter(([, r]) => r.values.length >= Math.max(MIN_WITH_EXTRA, listings.length * EXTRA_SHARE)).map(([template, r]) => ({ template, weight: r.weight, usual: median(r.values) || 1 }));
  // The item's modifiers, then the common ones it lacks, then all the rare ones it lacks as one number.
  const xs = listings.map((l, n) => [
    ...kept.map((i) => share(l, i)),
    ...common.map((c) => {
      const e = swapped[n]!.get(c.template);
      return e ? Math.min(MAX_SHARE, e.value / c.usual || 1) : 0;
    }),
    [...swapped[n]!].reduce((sum, [template, e]) => (common.some((c) => c.template === template) ? sum : sum + e.weight), 0),
  ]);
  const ys = listings.map((l) => Math.log(l.div));
  const general = [...kept.map((i) => weights[i]! / top), ...common.map((c) => c.weight), 1];
  const value = (x: readonly number[]) => x.reduce((sum, v, i) => sum + v * general[i]!, 0);
  const own = [...kept.map(() => 1), ...common.map(() => 0), 0];
  const near = xs.map((x) => Math.exp(-Math.abs(value(x) - value(own)) / NEAR));

  // First how steeply asks rise with overall value, then each modifier on its own around that.
  const steepness = fitSlopes(xs.map((x) => [value(x)]), ys, near, [USUAL_STEP], 1).slopes[0]!;
  const prior = general.map((g) => g * steepness);
  let best: { fit: Fit; error: number; guesses: number[] } | null = null;
  for (const hold of HOLD) {
    const fit = fitSlopes(xs, ys, near, prior, hold);
    const guesses = xs.map((x, i) => nudge(fitSlopes(xs, ys, near.map((n, j) => (j === i ? 0 : n)), prior, hold, fit), x, xs, ys, i));
    const error = guesses.reduce((sum, g, i) => sum + near[i]! * Math.abs(g - ys[i]!), 0) / near.reduce((a, b) => a + b, 0);
    if (!best || error < best.error) best = { fit, error, guesses };
  }
  const { fit, guesses } = best!;
  const log = nudge(fit, own, xs, ys);
  const usualError = Math.exp(weightedMedian(guesses.map((g, i) => ({ value: Math.abs(g - ys[i]!), weight: near[i]! }))));
  const closest = ys.filter((_, i) => listings[i]!.kind !== "different");
  if (usualError > MAX_ERROR || (closest.length >= MIN_CLOSE && Math.abs(median(closest) - log) > Math.log(MAX_GAP))) return null;
  const rivals = ys.flatMap((y, i) => {
    const gap = predict(fit, own) - predict(fit, xs[i]!);
    return Math.abs(gap) <= RIVAL.gap && y + gap >= log - RIVAL.fake ? [y + gap] : [];
  });
  const topSlope = Math.max(...kept.map((_, m) => fit.slopes[m]!));
  const keys = kept.filter((_, m) => topSlope > 0 && fit.slopes[m]! >= topSlope * KEY_WORTH).sort((a, b) => fit.slopes[kept.indexOf(b)]! - fit.slopes[kept.indexOf(a)]!);
  return {
    div: Math.exp(log),
    quickDiv: Math.exp(Math.min(log - Math.log(usualError), ...rivals)),
    usualError,
    learnedFrom: listings.length,
    worth: kept.map((i, m) => ({ mod: mods[i]!, factor: Math.exp(fit.slopes[m]!) })).sort((a, b) => b.factor - a.factor),
    listings: listings
      .map((listing, i): FairListing => {
        const lacks = keys.find((k) => listing.rolls[k]!.share < KEY_ROLL);
        // The lower of the two guesses, with and without its own ask, so that a bargain is never overstated.
        return { listing, fairDiv: Math.exp(Math.min(guesses[i]!, nudge(fit, xs[i]!, xs, ys, i))), ...(lacks != null ? { lacksKey: mods[lacks]! } : {}) };
      })
      .filter((l) => l.listing.similarity >= MIN_SIMILAR)
      .sort((a, b) => Number(a.lacksKey != null) - Number(b.lacksKey != null) || a.listing.div / a.fairDiv - b.listing.div / b.fairDiv),
  };
}
