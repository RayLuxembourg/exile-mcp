import { summarizeResistances } from "./pricing.js";

export function normalizeModKey(line: string): string {
  return line
    .replace(/(?<=\d)\([+-]?\d+(?:\.\d+)?(?:-[+-]?\d+(?:\.\d+)?)?\)/g, "")
    .replace(/\{[^}]+\}/g, "")
    .replace(/\s*\((?:fractured|desecrated|implicit|crafted|enchant|rune|unscalable|augmented|local)\)/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function quantile(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  return sorted[lo]! + (sorted[Math.min(lo + 1, sorted.length - 1)]! - sorted[lo]!) * (pos - lo);
}

export const LOWER_IS_BETTER_RE = /\bCost\b|Damage taken|reduced (?:maximum|Movement)/i;

/** Splits a modifier line into its wording and its (average) number. */
export function parseRoll(line: string): { template: string; value: number } {
  const key = normalizeModKey(line);
  const nums = [...key.matchAll(/\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
  return { template: key.replace(/\d+(?:\.\d+)?/g, "#"), value: nums.reduce((a, b) => a + b, 0) / (nums.length || 1) };
}

export interface NearestCopies {
  /** Typical ask of the closest copies that are worse than this item in at least one roll. */
  sellAboveDiv: number | null;
  /** Typical ask of copies at least as good in every roll. */
  sellBelowDiv: number | null;
  /** Lowest ask among copies at least as good: the listing a buyer sees first. */
  cheapestBetterDiv: number | null;
  worseCount: number;
  betterCount: number;
}

/** A copy counts as near when its rolls average at least this share of the item's. */
const NEAR_COPY_SHARE = 0.75;
const NEAREST_WORSE_COPIES = 5;

/** How one of the item's modifiers compares with the same modifier on a listing. */
export type RollState = "better" | "same" | "lower" | "missing";

export interface ComparedRoll {
  /** The modifier as printed on the item being priced. */
  mod: string;
  mine: number;
  theirs: number | null;
  state: RollState;
}

export interface ComparedListing {
  div: number;
  /** Modifiers of the item that this listing has at 85% of the roll or better. */
  matched: number;
  total: number;
  /** Average share of the item's rolls, 0 to 1. */
  similarity: number;
  kind: "as_good" | "close" | "different";
  rolls: ComparedRoll[];
  /** Modifiers the listing has and the item does not. */
  extras: string[];
  indexed: string | null;
  url: string | null;
}

export interface ListingComparison {
  listings: ComparedListing[];
  /** Index of the listing to compare with first. */
  closest: number;
  /** Index of the cheap listing the summary explains, if it explains one. */
  cheap: number | null;
  verdict: "bargain" | "no_bargain" | "nothing_close";
  /** One sentence that answers "is a cheap one worth buying?". */
  summary: string;
}

const MATCHED_ROLL_SHARE = 0.85;
/** A copy at least as good must ask this share of what its rivals ask, or less, to count as a bargain. */
const BARGAIN_SHARE = 0.6;
const MIN_BARGAIN_RIVALS = 2;
const MAX_COMPARED_LISTINGS = 12;
const ELEMENTAL_RES_RE = /to (?:Fire|Cold|Lightning|all Elemental|(?:Fire|Cold|Lightning) and (?:Fire|Cold|Lightning)) Resistances?$/i;

/** Lines that carry a comparable number. Listings keep the granted skill apart from the modifiers. */
function comparableLines(lines: readonly string[]): string[] {
  return [...new Set(lines)].filter((l) => !/^Grants Skill:/i.test(l) && !LOWER_IS_BETTER_RE.test(l) && parseRoll(l).value > 0);
}

const divText = (n: number) => `${n >= 10 ? Math.round(n) : Math.round(n * 100) / 100} div`;

type Copy = { mods: readonly string[]; div: number; indexed?: string | null; url?: string | null };

function measure(lines: readonly string[], copies: readonly Copy[], sumResistances: boolean): ComparedListing[] {
  const isRes = (l: string) => sumResistances && ELEMENTAL_RES_RE.test(normalizeModKey(l));
  const mine = comparableLines(lines);
  const own = mine.filter((l) => !isRes(l));
  const ownRes = summarizeResistances(mine.filter(isRes)).elemental;
  const total = own.length + (ownRes > 0 ? 1 : 0);
  if (total === 0) return [];
  const templates = new Set(lines.map((l) => parseRoll(l).template));
  return copies
    .filter((c) => c.mods.length > 0)
    .map((copy) => {
      const theirLines = [...new Set(copy.mods)];
      const theirs = new Map(theirLines.map(parseRoll).map((r) => [r.template, r.value]));
      const roll = (mod: string, value: number, other: number | null): ComparedRoll => ({
        mod,
        mine: value,
        theirs: other,
        state: other == null ? "missing" : other > value ? "better" : other === value ? "same" : "lower",
      });
      const rolls = own.map((l) => {
        const r = parseRoll(l);
        return roll(l, r.value, theirs.get(r.template) ?? null);
      });
      if (ownRes > 0) rolls.push(roll(`${ownRes}% total elemental resistance`, ownRes, summarizeResistances(theirLines).elemental || null));
      const share = rolls.reduce((sum, r) => sum + Math.min(1, (r.theirs ?? 0) / r.mine), 0) / total;
      return {
        div: copy.div,
        matched: rolls.filter(isMatched).length,
        total,
        similarity: Math.round(share * 1000) / 1000,
        kind: rolls.every((r) => r.state === "better" || r.state === "same") ? "as_good" as const : share >= NEAR_COPY_SHARE ? "close" as const : "different" as const,
        rolls,
        extras: theirLines.filter((l) => !templates.has(parseRoll(l).template) && !(ownRes > 0 && isRes(l))),
        indexed: copy.indexed ?? null,
        url: copy.url ?? null,
      };
    });
}

/** Splits copies on sale into "at least as good" and "nearly as good", and reads the bracket between them. */
export function bracketByNearestCopies(lines: readonly string[], copies: readonly Copy[], sumResistances = false): NearestCopies | null {
  const listings = measure(lines, copies, sumResistances);
  const better = listings.filter((l) => l.kind === "as_good").map((l) => l.div);
  const typical = (divs: number[]) => (divs.length > 0 ? quantile([...divs].sort((a, b) => a - b), 0.5) : null);
  const nearestWorse = listings.filter((l) => l.kind === "close").sort((a, b) => b.similarity - a.similarity).slice(0, NEAREST_WORSE_COPIES);
  const sellBelowDiv = typical(better);
  let sellAboveDiv = typical(nearestWorse.map((w) => w.div));
  // Asks can be out of order in a thin market; the better copies are then the ones to trust.
  if (sellAboveDiv != null && sellBelowDiv != null && sellAboveDiv >= sellBelowDiv) sellAboveDiv = null;
  if (sellAboveDiv == null && sellBelowDiv == null) return null;
  return { sellAboveDiv, sellBelowDiv, cheapestBetterDiv: better.length > 0 ? Math.min(...better) : null, worseCount: nearestWorse.length, betterCount: better.length };
}

/** Compares the item with each listing, modifier by modifier, and says whether a cheap one is a real bargain. */
export function compareListings(
  lines: readonly string[],
  copies: readonly Copy[],
  /** Rares trade on their resistance total, so any mix of elements counts. */
  sumResistances: boolean,
): ListingComparison | null {
  const listings = measure(lines, copies, sumResistances).sort((a, b) => a.div - b.div);
  if (listings.length === 0) return null;
  const shown = [...listings]
    .sort((a, b) => b.similarity - a.similarity || a.div - b.div)
    .slice(0, MAX_COMPARED_LISTINGS)
    .sort((a, b) => a.div - b.div);

  // A missing modifier matters more than a few lower rolls, so the count decides first.
  const nearest = [...shown].sort((a, b) => b.matched - a.matched || b.similarity - a.similarity)[0]!;
  const closest = shown.indexOf(nearest);

  const asGood = listings.filter((l) => l.kind === "as_good");
  if (asGood.length > 0) {
    const best = asGood[0]!;
    const rivals = asGood.slice(1).map((l) => l.div);
    const typical = rivals.length >= MIN_BARGAIN_RIVALS ? quantile(rivals, 0.5) : null;
    const result = { listings: shown, closest: shown.indexOf(best), cheap: null };
    if (typical != null && best.div <= typical * BARGAIN_SHARE) {
      return {
        ...result,
        verdict: "bargain",
        summary: `The ${divText(best.div)} one matches or beats every roll, and others like it ask about ${divText(typical)}. Message the seller first: some cheap asks are never honoured.`,
      };
    }
    return { ...result, verdict: "no_bargain", summary: `The cheapest one at least as good asks ${divText(best.div)}, in line with the others.` };
  }

  const cheap = shown.find((l) => l.kind === "close" && l.div < nearest.div) ?? shown[0]!;
  const lacks = cheap.rolls.filter((r) => !isMatched(r)).slice(0, 2).map(lackText);
  const weaker = cheap.div < nearest.div && lacks.length > 0 ? ` The ${divText(cheap.div)} one is cheap because it is weaker: ${lacks.join(" and ")}.` : "";
  const cheapIndex = weaker ? shown.indexOf(cheap) : null;
  return nearest.kind === "close"
    ? {
        listings: shown,
        closest,
        cheap: cheapIndex,
        verdict: "no_bargain",
        summary: `Nothing on sale is as good. The closest asks ${divText(nearest.div)} and matches ${nearest.matched} of your ${nearest.total} modifiers.${weaker}`,
      }
    : { listings: shown, closest, cheap: cheapIndex, verdict: "nothing_close", summary: `Nothing on sale comes close, so these prices only show what weaker items ask.${weaker}` };
}

/** Counts as having the modifier when the roll is at least 85% of the item's. */
export function isMatched(roll: ComparedRoll): boolean {
  return roll.theirs != null && roll.theirs >= roll.mine * MATCHED_ROLL_SHARE;
}

function lackText(roll: ComparedRoll): string {
  const stat = roll.mod.replace(/^(?:Adds )?[+-]?[\d.]+%?\s*(?:to [\d.]+ )?(?:to |increased |total )?/i, "");
  return roll.theirs == null ? `no ${stat}` : `only ${Math.round(roll.theirs * 100) / 100}${/\d%/.test(roll.mod) ? "%" : ""} ${stat}`;
}
