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

const PENALTY_RE =
  /\b(?:increased|more|additional)\b.*\b(?:costs?(?! life\b)|damage taken|attribute requirements|charges used)\b|\btakes? .*\b(?:increased|more)\b.*damage|\b(?:reduced|less) (?:maximum|movement|attack|cast|skill|damage(?! taken)|armour(?! break)|evasion|energy shield|spirit|life|mana(?! cost)|rarity|quantity|area|accuracy|critical (?!damage taken)|elemental resist|experience|presence|strength|dexterity|intelligence|attributes)\b/i;
const HARMLESS_PENALTY_RE = /\brecoup|\bon you\b|\benem(?:y|ies)\b|\bagainst you\b|\befficiency\b|\bpenalty\b|\bmonsters?\b|\b(?:bosses|traps) deal\b|\bbosses take\b/i;

/** True for a drawback: "15% increased Mana Cost of Skills" is better the lower it is. A line with a minus sign is compared as a negative number instead. */
export function isLowerBetter(line: string): boolean {
  return PENALTY_RE.test(line) && !HARMLESS_PENALTY_RE.test(line);
}

/** A number from the top of an item, such as "Cold Damage: 91-152" or "Evasion Rating: 812". Written in lower case. */
const HEADER_NUMBER_RE = /^([a-z][a-z' ]*): (\d+(?:\.\d+)?(?:-\d+(?:\.\d+)?)?)%?$/;
/** Header lines that do not say how good the item is. */
const HEADER_SKIP_RE = /^(?:Quality|Requires|Item Level|Sockets|Rune Sockets|Stack Size|Limited to|Radius|Currently has|Consumes)\b/i;
const DAMAGE_NUMBER_RE = /^(?:physical|fire|cold|lightning|elemental|chaos) damage$/;
const DEFENCE_NUMBER_RE = /^(?:armour|evasion rating|energy shield|(?:runic )?ward)$/;
const CRIT_MOD_RE = /^\+?[\d.]+% (?:to|increased) critical hit chance$/;

/** One line per number in an item's header, whatever the item type; damage of several elements is split up. */
export function headerNumbers(headerLines: readonly string[]): string[] {
  return headerLines.flatMap((raw) => {
    const line = raw.trim();
    if (!/\d/.test(line) || HEADER_SKIP_RE.test(line)) return [];
    const elements = [...line.replace(/^[^:]*:/, "").matchAll(/([\d.]+-[\d.]+)\s*\((fire|cold|lightning)\)/gi)];
    if (elements.length > 0) return elements.map((m) => `${m[2]![0]!.toUpperCase()}${m[2]!.slice(1).toLowerCase()} Damage: ${m[1]}`);
    // Several ranges without their elements cannot be told apart.
    if (/Damage:.*\d,\s|Damage:.*\),/i.test(line)) return [];
    return [line.replace(/\s*\([^)]*\)/g, "").replace(/(\d),(?=\d{3})/g, "$1")];
  });
}

/** The header lines of a copied item: the block right below its name. */
export function copiedHeaderNumbers(itemText: string): string[] {
  return headerNumbers((itemText.split(/^-{4,}\s*$/m)[1] ?? "").split(/\r?\n/));
}

export const isDamageNumber = (line: string) => HEADER_NUMBER_RE.test(normalizeModKey(line)) && DAMAGE_NUMBER_RE.test(parseRoll(line).template);
export const isDefenceNumber = (line: string) => HEADER_NUMBER_RE.test(normalizeModKey(line)) && DEFENCE_NUMBER_RE.test(parseRoll(line).template);

/** Splits a modifier line into its wording and its (average) number. */
export function parseRoll(line: string): { template: string; value: number } {
  const key = normalizeModKey(line);
  const number = key.match(HEADER_NUMBER_RE);
  if (number) {
    const [low, high] = number[2]!.split("-").map(Number);
    return { template: number[1]!, value: high == null ? low! : (low! + high) / 2 };
  }
  const nums = [...key.matchAll(/\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
  const average = nums.reduce((a, b) => a + b, 0) / (nums.length || 1);
  return { template: key.replace(/\d+(?:\.\d+)?/g, "#").replace(/^[+-]/, "+"), value: key.startsWith("-") ? -average : average };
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
  /** The numbers as printed, when one number alone would hide a range such as "91-152". */
  mineText?: string;
  theirsText?: string;
  /** How much of the item's roll the listing has, 0 to 1. */
  share: number;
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

interface Roll {
  line: string;
  value: number;
  /** A line such as "Cannot be Frozen": an item has it or it does not. */
  plain: boolean;
}

/** One roll per wording. Equal modifiers add up in game, so an implicit and an explicit resistance count as their total. */
function readRolls(lines: readonly string[]): Map<string, Roll> {
  const rolls = new Map<string, Roll>();
  for (const line of lines) {
    const { template, value } = parseRoll(line);
    const known = rolls.get(template);
    if (!known) rolls.set(template, { line, value, plain: value === 0 });
    else if (!known.plain && !HEADER_NUMBER_RE.test(normalizeModKey(line)) && !/^Grants Skill:/i.test(line)) {
      known.value = Math.round((known.value + value) * 100) / 100;
      if ((known.line.match(/\d+(?:\.\d+)?/g) ?? []).length === 1) known.line = known.line.replace(/-?\d+(?:\.\d+)?/, String(known.value)).replace("+-", "-");
    }
  }
  return rolls;
}

/** How much of the item's roll a listing has, 0 to 1. */
function rollShare(mine: number, theirs: number | null, state: RollState): number {
  if (theirs == null || state === "missing") return 0;
  if (state !== "lower") return 1;
  return Math.max(0, 1 - Math.abs(mine - theirs) / Math.max(Math.abs(mine), Math.abs(theirs)));
}

const divText = (n: number) => `${n >= 10 ? Math.round(n) : Math.round(n * 100) / 100} div`;

export type Copy = { mods: readonly string[]; div: number; indexed?: string | null; url?: string | null };

/** A damage or defence number is a main one from this share of the item's total; below the lower share it is ignored. */
const MAIN_NUMBER_SHARE = 0.5;
const MIN_NUMBER_SHARE = 0.25;

/** Share of the item's whole damage (or defence) that each of its header numbers makes up. */
function numberShares(rolls: ReadonlyMap<string, Roll>): Map<string, number> {
  const numbers = [...rolls].filter(([, r]) => HEADER_NUMBER_RE.test(normalizeModKey(r.line))).map(([template, r]) => ({ template, value: r.value }));
  const shares = new Map<string, number>();
  for (const group of [DAMAGE_NUMBER_RE, DEFENCE_NUMBER_RE]) {
    const members = numbers.filter((n) => group.test(n.template));
    const sum = members.reduce((a, n) => a + n.value, 0);
    for (const n of members) shares.set(n.template, n.value / sum);
  }
  return shares;
}

const rangeText = (line: string | undefined) => line?.match(/\d+(?:\.\d+)?(?:-| to )\d+(?:\.\d+)?/)?.[0];

export function measure(lines: readonly string[], copies: readonly Copy[], sumResistances: boolean): ComparedListing[] {
  const isRes = (l: string) => sumResistances && ELEMENTAL_RES_RE.test(normalizeModKey(l));
  const mine = readRolls(lines.filter((l) => !isRes(l)));
  const shares = numberShares(mine);
  const theirRolls = copies.map((c) => readRolls(c.mods.filter((l) => !isRes(l))));
  const showsCrit = mine.has("critical hit chance");
  const own = [...mine].filter(([template, { line, value, plain }]) => {
    // The total critical hit chance already contains the modifier.
    if (showsCrit && CRIT_MOD_RE.test(normalizeModKey(line))) return false;
    const isNumber = HEADER_NUMBER_RE.test(normalizeModKey(line));
    if (isNumber && (shares.get(template) ?? 1) < MIN_NUMBER_SHARE) return false;
    // What is the same everywhere belongs to the base and says nothing.
    if (/^Grants Skill:/i.test(line) && !theirRolls.some((t) => t.has(template))) return false;
    if (isNumber || plain || /^Grants Skill:/i.test(line)) return theirRolls.some((t) => t.get(template)?.value !== value);
    return true;
  });
  const ownRes = summarizeResistances(lines.filter(isRes)).elemental;
  const total = own.length + (ownRes > 0 ? 1 : 0);
  if (total === 0) return [];
  return copies
    .map((copy, i) => ({ copy, theirs: theirRolls[i]! }))
    .filter(({ copy }) => copy.mods.length > 0)
    .map(({ copy, theirs }) => {
      const roll = (mod: string, value: number, other: number | null): ComparedRoll => {
        const ahead = other == null ? 0 : (other - value) * (isLowerBetter(mod) ? -1 : 1);
        const state = other == null ? "missing" : ahead > 0 ? "better" : ahead === 0 ? "same" : "lower";
        return { mod, mine: value, theirs: other, state, share: rollShare(value, other, state) };
      };
      const rolls = own.map(([template, r]) => {
        const other = theirs.get(template);
        const [mineText, theirsText] = r.plain ? ["yes", other && "yes"] : [rangeText(r.line), rangeText(other?.line)];
        return { ...roll(r.line, r.value, other?.value ?? null), ...(mineText ? { mineText } : {}), ...(theirsText ? { theirsText } : {}) };
      });
      const mainFarOff = own.some(([template, r]) => (shares.get(template) ?? 0) >= MAIN_NUMBER_SHARE && (theirs.get(template)?.value ?? 0) < r.value * NEAR_COPY_SHARE);
      if (ownRes > 0) rolls.push(roll(`${ownRes}% total elemental resistance`, ownRes, summarizeResistances([...copy.mods]).elemental || null));
      const share = rolls.reduce((sum, r) => sum + r.share, 0) / total;
      return {
        div: copy.div,
        matched: rolls.filter(isMatched).length,
        total,
        similarity: Math.round(share * 1000) / 1000,
        kind: rolls.every((r) => r.state === "better" || r.state === "same") ? "as_good" as const : share >= NEAR_COPY_SHARE && !mainFarOff ? "close" as const : "different" as const,
        rolls,
        extras: [...[...theirs].filter(([template, r]) => !mine.has(template) && !isDefenceNumber(r.line)).map(([, r]) => r.line), ...(ownRes > 0 ? [] : copy.mods.filter(isRes))],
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
  // One or two asks have no typical one: only the cheaper of them is sure.
  const worse = nearestWorse.map((w) => w.div);
  let sellAboveDiv = worse.length > 0 && worse.length < MIN_LEARN_LISTINGS ? Math.min(...worse) : typical(worse);
  // Asks can be out of order in a thin market; the better copies are then the ones to trust.
  if (sellAboveDiv != null && sellBelowDiv != null && sellAboveDiv >= sellBelowDiv) sellAboveDiv = null;
  if (sellAboveDiv == null && sellBelowDiv == null) return null;
  return { sellAboveDiv, sellBelowDiv, cheapestBetterDiv: better.length > 0 ? Math.min(...better) : null, worseCount: nearestWorse.length, betterCount: better.length };
}

export interface UnlistedEstimate {
  lowDiv: number;
  highDiv: number;
  /** False when even the closest listings miss a lot of the item, so the price is a long guess. */
  solid: boolean;
  /** How many times dearer one more good modifier makes an item like this. */
  stepUp: number;
  /** How many listings it was learned from. */
  learnedFrom: number;
}

/** One more good modifier: never cheaper, and a few odd asks must not blow the estimate up. */
const STEP_UP = { min: 1.25, usual: 1.6, max: 4 };
const MIN_LEARN_LISTINGS = 3;
/** Two listings say something about a modifier's worth only when their value differs this much. */
const MIN_VALUE_GAP = 0.08;
const PRICED_FROM = 8;
/** Modifiers worth at least this much of the best one are the core of an item: the last ones to give up. */
export const CORE_SHARE = 0.4;

/**
 * Prices an item nobody sells. Each listing has a value next to the item's: what it shares with the item, plus what it
 * has instead (attack speed in place of mana leech makes it better). How the asks rise with that value gives the price.
 */
export function estimateUnlisted(
  lines: readonly string[],
  copies: readonly Copy[],
  sumResistances: boolean,
  /** What a modifier is worth next to others; 0 for lines that do not matter. */
  weightOf: (mod: string) => number,
): UnlistedEstimate | null {
  const listings = measure(lines, copies, sumResistances);
  const weights = (listings[0]?.rolls ?? []).map((r) => weightOf(r.mod));
  const worth = weights.reduce((a, b) => a + b, 0);
  const asGood = listings.filter((l) => l.kind === "as_good").map((l) => l.div);
  // One or two equal copies say what they ask, not what they sell for.
  if (asGood.length >= MIN_LEARN_LISTINGS) return null;
  if (worth <= 0 || listings.length < MIN_LEARN_LISTINGS) return null;
  const points = listings
    .filter((l) => l.div > 0)
    .map((l) => ({ l, share: (l.rolls.reduce((sum, r, i) => sum + r.share * weights[i]!, 0) + l.extras.reduce((sum, e) => sum + weightOf(e), 0)) / worth, price: Math.log(l.div) }))
    .sort((a, b) => Math.abs(1 - a.share) - Math.abs(1 - b.share));

  const top = Math.max(...weights);
  const step = 1 / weights.filter((w) => w >= top * CORE_SHARE).length;
  const slopes = points.flatMap((a, i) => points.slice(i + 1).filter((b) => Math.abs(a.share - b.share) >= MIN_VALUE_GAP).map((b) => (a.price - b.price) / (a.share - b.share)));
  const median = (n: number[]) => quantile([...n].sort((a, b) => a - b), 0.5);
  const perStep = slopes.length >= MIN_LEARN_LISTINGS ? median(slopes) * step : Math.log(STEP_UP.usual);
  const stepUp = Math.min(STEP_UP.max, Math.max(STEP_UP.min, Math.exp(perStep)));
  const asks = points.slice(0, PRICED_FROM).map((p) => Math.exp(p.price + (Math.log(stepUp) / step) * (1 - p.share))).sort((a, b) => a - b);
  const round = (n: number) => Number(n.toPrecision(2));
  // The cheapest offers sell first, so the range runs from there up to the typical ask, not beyond it.
  const beaten = listings.filter((l) => l.kind === "close" && l.extras.length === 0).map((l) => l.div);
  // Never below what close ones ask that the item beats outright, never above one that is just as good.
  const highDiv = Math.min(Math.max(quantile(asks, 0.5), beaten.length > 0 ? median(beaten) : 0), ...asGood);
  const solid = listings.filter((l) => l.kind === "close").length >= MIN_LEARN_LISTINGS;
  const spread = solid ? 1 : Math.sqrt(stepUp);
  return {
    lowDiv: round(Math.min(quantile(asks, 0.15), highDiv / 1.15) / spread),
    highDiv: round(Math.min(highDiv * spread, ...asGood)),
    solid,
    stepUp: Math.round(stepUp * 10) / 10,
    learnedFrom: points.length,
  };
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
  // Of two that are about as close, the cheaper one is what a buyer takes.
  const step = (l: ComparedListing) => Math.round(l.similarity * 20);
  const nearest = [...shown].sort((a, b) => b.matched - a.matched || step(b) - step(a) || a.div - b.div)[0]!;
  const closest = shown.indexOf(nearest);

  const asGood = listings.filter((l) => l.kind === "as_good");
  if (asGood.length > 0) {
    const best = asGood[0]!;
    const rivals = asGood.slice(1).map((l) => l.div);
    const cheapRival = rivals.length >= MIN_BARGAIN_RIVALS ? quantile(rivals, 0.25) : null;
    const result = { listings: shown, closest: shown.indexOf(best), cheap: null };
    if (cheapRival != null && best.div <= cheapRival * BARGAIN_SHARE) {
      return {
        ...result,
        verdict: "bargain",
        summary: `The ${divText(best.div)} one matches or beats every roll, and others like it start around ${divText(cheapRival)}. Message the seller first: some cheap asks are never honoured.`,
      };
    }
    return { ...result, verdict: "no_bargain", summary: rivals.length > 0
        ? `The cheapest one at least as good asks ${divText(best.div)}, in line with the others.`
        : `Only one on sale is at least as good, and it asks ${divText(best.div)}.` };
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
  return roll.share >= MATCHED_ROLL_SHARE;
}

function lackText(roll: ComparedRoll): string {
  const stat = roll.mod.replace(/: [\d.%-]+$/, "").replace(/^(?:Adds )?[+-]?[\d.]+%?\s*(?:to [\d.]+ )?(?:to |increased |total )?/i, "");
  if (!roll.theirs) return `no ${stat.replace(/^Open/, "open")}`;
  return `only ${roll.theirsText ?? Math.round(roll.theirs * 100) / 100}${/\d%/.test(roll.mod) ? "%" : ""} ${stat}`;
}
