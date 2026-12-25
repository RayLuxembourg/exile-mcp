import { findMatchingEssences } from "../data/essences-1.0.js";
import { findForgemarkByName, findMatchingBloodvials, findMatchingForgemarks } from "../data/conquerors-1.0.js";
import type { ModPoolSpec, ModTierSpec, ParsedPoe2Item } from "../types.js";
import { planTopOption, relaxMod, topModsForSlot, type TopCraftOption, type TopMod } from "./copyTop.js";

/** The item to buy before crafting starts. */
export interface RecipeBase {
  name: string;
  /** Lowest item level that can still roll every modifier in the recipe. */
  ilvl: number;
  /** Modifier that must already be fractured on the base. `min` is null when it has no number. */
  fractured: { line: string; min: number | null } | null;
}

export type CurrencyTier = "Regular" | "Greater" | "Perfect" | "Ancient";

export interface RecipeCurrency {
  name: string;
  /** Null for currency that has no tiers. */
  tier: CurrencyTier | null;
  /** The orb only adds modifiers of at least this level. */
  min_level: number | null;
  /** What an omen or bench item changes, in a few words. */
  effect: string | null;
}

/** Currency used together: omens first, then the item they act on. */
export type RecipeUse = RecipeCurrency[];

export type SlotState = "locked" | "done" | "now" | "hidden" | "junk" | "empty";

export interface RecipeMiss {
  /** `again` rolls once more, `clean` takes the miss off first, `restart` means buying a new base. */
  kind: "again" | "clean" | "restart";
  /** Empty when it is the step's own currency. */
  use: RecipeUse;
  /** The move can also hit a modifier you wanted to keep. */
  risky: boolean;
}

export interface RecipeStep {
  /** One entry per click, in order. */
  use: RecipeUse[];
  /** Any one of these finishes the step, likeliest first; empty when it only prepares the item. */
  keep: Array<{ mod: string; chance_pct: number }>;
  /** The item's slots once the step is done. `now` is what the step added, `hidden` still has to be revealed. */
  slots: { prefixes: SlotState[]; suffixes: SlotState[] };
  /** Null when nothing prices it. */
  cost_per_try_div: number | null;
  /** Average total for this step, counting every time it has to be repeated. */
  spend_div: number | null;
  chance_pct: number;
  /** What to do after a miss, then after the next one, until the moves repeat. */
  misses: RecipeMiss[];
}

export interface RecipeMod {
  line: string;
  side: "prefix" | "suffix";
  /** Index into `steps`; null when the base already has it. */
  step: number | null;
}

export interface RecipeOption {
  kind: "exact" | "budget";
  /** Modifiers the finished item has. */
  mods: RecipeMod[];
  reachable: boolean;
  why_not?: string;
  /** Average total, bought base included. */
  average_div: number | null;
  /** Four of five tries cost less than this in total. */
  unlucky_div: number | null;
  steps: RecipeStep[];
}

/** How the base's locked modifier is made, for players who would rather not buy it. */
export interface RecipeLock {
  kind: "bloodmark" | "fracture";
  tools: Array<RecipeCurrency & { price_div: number | null }>;
}

export interface ItemRecipe {
  base: RecipeBase;
  lock: RecipeLock | null;
  /** Skills the base grants; other bases of the same type may grant another level. */
  base_skills: string[];
  options: RecipeOption[];
  /** Catalyst quality that is part of the printed rolls. */
  quality: { percent: number; type: string } | null;
  /** Modifiers of the item that no option plans for. */
  left_out: string[];
}

const BUDGET_TIERS_LOWER = 2;
/** A skill level less is a different item, so the budget version keeps it. */
const NEVER_RELAX_RE = /to Level of\b/i;
const GRANTS_SKILL_RE = /^Grants Skill:/i;
const blank = (line: string) => line.replace(/\d+(?:\.\d+)?/g, "#");

const sameStat = (a: string, b: string) => blank(a) === blank(b);

interface RecipeTargets {
  mods: TopMod[];
  desecrated: string | null;
  essence: { name: string; line: string; side: "prefix" | "suffix" } | null;
  fracture: TopMod | null;
  fracturedLine: string | null;
  leftOut: string[];
}

/** Finds the two-stat modifier that a pair of desecrated lines belongs to. */
function desecratedPair(lines: readonly string[], pool: ModPoolSpec): TopMod | null {
  if (lines.length !== 2) return null;
  const fits = (line: string, r: NonNullable<ModTierSpec["ranges"]>[number]) => {
    const roll = Number(line.match(/\d+(?:\.\d+)?/)?.[0]);
    return r.text != null && sameStat(line, r.text) && roll >= (r.min ?? 0) && roll <= (r.max ?? Infinity);
  };
  const tier = pool.tiers.find((t) => t.ranges?.length === 2 && t.ranges.every((r) => lines.some((l) => fits(l, r))));
  if (!tier) return null;
  const stat = tier.ranges!.map((r) => r.text).join(" / ");
  return { stat, share_pct: 100, typical_roll: tier.ranges![0]!.min ?? null, tier: tier.tier, side: tier.side as TopMod["side"], target: `T${tier.tier} ${stat}` };
}

function readTargets(item: ParsedPoe2Item, pool: ModPoolSpec): RecipeTargets {
  const lines = [...new Set([...item.explicits, ...(item.fracturedMods ?? [])])].filter((l) => !item.desecrated.includes(l) && !GRANTS_SKILL_RE.test(l));
  const mods = topModsForSlot([{ mods: lines }], pool);
  const covered = new Set(mods.flatMap((m) => m.stat.split(" / ")));
  const fracturedLine = item.fracturedMods?.[0] ?? null;
  const fracture = fracturedLine ? (mods.find((m) => m.stat === blank(fracturedLine)) ?? null) : null;
  const uncovered = lines.filter((l) => !covered.has(blank(l)) && l !== fracturedLine);
  // A Perfect Essence swaps out one unlocked modifier, which is only safe to plan while a fractured base has nothing else on it.
  const essences = uncovered.flatMap((line) => {
    const hit = findMatchingEssences({ itemClass: pool.itemClass, target: blank(line), mechanisms: ["rare_replace"] }).exactMatches[0];
    return hit ? [{ name: hit.essence.name, line, side: hit.rule.side === "suffix" ? ("suffix" as const) : ("prefix" as const) }] : [];
  });
  const essence = fracturedLine ? (essences[0] ?? null) : null;
  const pair = desecratedPair(item.desecrated, pool);
  if (pair) mods.push(pair);
  return {
    mods,
    desecrated: pair ? null : (item.desecrated[0] ?? null),
    essence,
    fracture,
    fracturedLine,
    leftOut: [...uncovered.filter((l) => l !== essence?.line), ...(pair ? [] : item.desecrated.slice(1))],
  };
}

const statOf = (t: ModTierSpec) => [...new Set((t.ranges ?? []).map((r) => blank((r.text ?? "").replace(/\([^)]*\)/g, "1"))))].join(" / ");

const tierOf = (pool: ModPoolSpec, mod: TopMod) =>
  pool.tiers.find((t) => t.side === mod.side && t.tier === mod.tier && (!t.influence || t.influence === "Base") && statOf(t) === mod.stat);

/** Says which base to look for, before its price is known. */
export function recipeBase(item: ParsedPoe2Item, pool: ModPoolSpec): RecipeBase {
  const { mods, fracture, fracturedLine } = readTargets(item, pool);
  const needed = mods.filter((m) => m !== fracture).map((m) => tierOf(pool, m)?.ilvl ?? 0);
  return {
    name: item.baseType,
    ilvl: Math.min(item.ilvl ?? 82, Math.max(1, ...needed)),
    fractured: fracturedLine ? { line: fracturedLine, min: fracture ? (tierOf(pool, fracture)?.ranges?.[0]?.min ?? fracture.typical_roll) : null } : null,
  };
}

const TIERED_ORB_RE = /^(?:(Greater|Perfect) )?(?:Exalted Orb|Chaos Orb|Regal Orb|Orb of (?:Transmutation|Augmentation))$/;
const MARK_TIER: Record<string, CurrencyTier> = { standard: "Regular", greater: "Greater", perfect: "Perfect" };
const BONE_RE = /^(?:Gnawed|Preserved|Ancient) /;
const EFFECTS: ReadonlyArray<[RegExp, string]> = [
  [/^Omen of Sinistral (?:Exaltation|Necromancy)/, "adds a prefix only"],
  [/^Omen of Dextral (?:Exaltation|Necromancy)/, "adds a suffix only"],
  [/^Omen of Sinistral/, "takes a prefix only"],
  [/^Omen of Dextral/, "takes a suffix only"],
  [/^Omen of Greater Exaltation/, "adds two modifiers"],
  [/^Omen of Catalysing/, "favours the catalyst's type"],
  [/^Omen of Whittling/, "takes the lowest-level modifier"],
  [/^Omen of Light/, "takes only the desecrated modifier"],
  [/^Omen of Abyssal Echoes/, "one extra reveal"],
  [BONE_RE, "adds a hidden modifier, pick one of three at the Well of Souls"],
  [/^Fracturing Orb/, "locks a random modifier"],
  [/^Orb of Annulment/, "removes one modifier"],
  [/Chaos Orb$/, "swaps one modifier"],
  [/Catalyst$/, "raise quality to 20% first"],
  [/^Orb of Alchemy/, "makes it rare with random modifiers"],
];

function markTier(name: string): CurrencyTier | null {
  const mark = findForgemarkByName(name);
  return mark ? (MARK_TIER[mark.tier] ?? null) : null;
}

function currency(name: string, minLevel: number | null = null): RecipeCurrency {
  const mark = markTier(name);
  const orb = name.match(TIERED_ORB_RE);
  const other = name.match(/^(Greater|Perfect|Ancient)\b/)?.[1] as CurrencyTier | undefined;
  return {
    name,
    tier: orb ? ((orb[1] as CurrencyTier | undefined) ?? "Regular") : (mark ?? other ?? null),
    min_level: minLevel,
    effect: EFFECTS.find(([re]) => re.test(name))?.[1] ?? null,
  };
}

/** The planner writes moves as text with solver notes; this keeps the currency, one entry per click. */
function readUse(action: string): RecipeUse[] {
  const plain = action
    .replace(/ for any remaining target.*$/, "")
    .replace(/ for "[^"]*"$/, "")
    .replace(/ to remove failed.*$/, "")
    .replace(/^Desecrate \((.*)\)$/, "$1")
    .replace(/ \("[^"]*"\)/g, "")
    .replace(/ \((?:requires|pad mod|remaining EV|lock 1|1-time|suffix-only|~)[^)]*\)/g, "")
    .replace(/(?: Forgemark)?(?: x\d+)? Reforge at .*$/, "")
    .replace(/Omen of Catalysing Exaltation \(([^,)]*)[^)]*\)/g, "$1 + Omen of Catalysing Exaltation");
  return plain.split(/\s*->\s*/).map((click) => {
    const parts = click.split(" + ").map((part) => currency(part.replace(/ \([^)]*\)/g, "").trim(), Number(part.match(/lvl >= (\d+)/)?.[1]) || null));
    const isOmen = (c: RecipeCurrency) => c.name.startsWith("Omen");
    return [...parts.filter(isOmen), ...parts.filter((c) => !isOmen(c))];
  });
}

const useKey = (use: RecipeUse) => use.map((c) => c.name).join("+");
const REMOVES_RE = /Chaos Orb|Annulment|Crystallisation/;
/** These choose what they take, so they leave wanted modifiers alone. */
const SAFE_REMOVAL_RE = /Whittling|Omen of Light/;

function readMisses(step: TopCraftOption["steps"][number], own: RecipeUse, kept: { prefix: number; suffix: number }): RecipeMiss[] {
  const move = (action: string): RecipeMiss => {
    const use = readUse(action).at(-1)!;
    const text = useKey(use);
    const clean = REMOVES_RE.test(text);
    const atRisk = /Sinistral/.test(text) ? kept.prefix : /Dextral/.test(text) ? kept.suffix : kept.prefix + kept.suffix;
    return { kind: clean ? "clean" : "again", use: text === useKey(own) ? [] : use, risky: clean && !SAFE_REMOVAL_RE.test(text) && atRisk > 0 };
  };
  if (step.hit_chance_pct >= 100) return [];
  if (!step.guide) {
    if (!step.if_miss) return [];
    return /restart/i.test(step.if_miss) ? [{ kind: "restart", use: [], risky: false }] : [move(step.if_miss), { kind: "again", use: [], risky: false }];
  }
  const path = step.guide.misses.map((m): RecipeMiss => (m.restart ? { kind: "restart", use: [], risky: false } : move(m.action)));
  // Rolling the same thing twice in a row needs one line, not two.
  return path.filter((m, i) => i === 0 || m.kind !== path[i - 1]!.kind || useKey(m.use) !== useKey(path[i - 1]!.use));
}

/** Turns a finished rare into a shopping list and steps: one option for the same rolls, one for cheaper tiers. */
export function buildItemRecipe(input: {
  item: ParsedPoe2Item;
  pool: ModPoolSpec;
  prices?: Record<string, number>;
  essencePrices?: Record<string, number>;
  exPerDiv: number;
  /** What the base costs; every restart buys it again. */
  baseDiv?: number | null;
  /** Forgemark and Bloodvial prices in divines, by lower-case name. */
  markPrices?: Record<string, number>;
}): ItemRecipe {
  const { item, pool, exPerDiv } = input;
  const found = readTargets(item, pool);
  const itemIlvl = item.ilvl ?? 82;
  const markDiv = (name: string | undefined) => (name ? (input.markPrices?.[name.toLowerCase().replace(/ forgemark$/, "")] ?? null) : null);
  // The planner uses the best mark the item level allows.
  const forgemarkDiv = markDiv(findMatchingForgemarks(pool.itemClass, itemIlvl)[0]?.name);
  const bloodvialDiv = markDiv(findMatchingBloodvials(pool.itemClass, itemIlvl)[0]?.name);
  const prices = { ...input.prices, ...(forgemarkDiv != null ? { forgemarkEx: forgemarkDiv * exPerDiv } : {}), ...(bloodvialDiv != null ? { bloodvialEx: bloodvialDiv * exPerDiv } : {}), ...(input.baseDiv != null ? { baseEx: input.baseDiv * exPerDiv } : {}) } as Record<string, number>;
  const essenceEx = found.essence ? input.essencePrices?.[found.essence.name.toLowerCase()] : undefined;
  const essenceDiv = essenceEx != null ? essenceEx / exPerDiv : 0;
  const baseDiv = input.baseDiv ?? 0;

  const option = (kind: RecipeOption["kind"], mods: TopMod[]): RecipeOption => {
    /** The rolls that count as a hit. */
    const accepted = (target: string): string => {
      const mod = mods.find((m) => m.target === target);
      const ranges = mod ? tierOf(pool, mod)?.ranges : null;
      if (!mod || !ranges?.length) return found.desecrated && sameStat(found.desecrated, target.replace(/^T\d+ /, "")) ? found.desecrated : target.replace(/^T\d+ /, "");
      let i = 0;
      return mod.stat.replace(/#/g, () => {
        const range = ranges[Math.min(i++, ranges.length - 1)]!;
        return range.min === range.max ? String(range.min) : `${range.min}–${range.max}`;
      });
    };
    const yours = (mod: TopMod): string => {
      const lines = mod.stat.split(" / ").flatMap((stat, _, stats) => (stats.length > 1 ? [...item.desecrated, ...item.explicits] : [...(item.fracturedMods ?? []), ...item.explicits, ...item.desecrated]).find((l) => blank(l) === stat) ?? []);
      return lines.length > 0 && (kind === "exact" || mod === found.fracture || NEVER_RELAX_RE.test(mod.stat)) ? lines.join(" / ") : accepted(mod.target);
    };
    const locked = [...(found.fracturedLine ? [found.fracturedLine] : []), ...(found.essence ? [found.essence.line] : [])];
    const request = {
      label: kind,
      targets: [...mods.map((m) => m.target), ...(found.desecrated ? [blank(found.desecrated)] : [])],
      pool,
      ilvl: itemIlvl,
      baseName: item.baseType,
      prices,
      exPerDiv,
      includeGuide: true,
      // The essence modifier goes on first, so it takes a slot from every later step.
      ...(locked.length > 0 ? { fracturedMods: locked } : {}),
    };
    // A total below the average step spend means the solver fell back to a partial route.
    const sound = (p: TopCraftOption) => p.reachable && p.expected_cost_div != null && p.p80_div != null && p.p80_div >= p.expected_cost_div;
    let plan = planTopOption(request);
    // Marks can't go on an item that is already fractured.
    if (locked.length === 0 && forgemarkDiv != null) {
      const marked = planTopOption({ ...request, includeForgemarks: true });
      if (sound(marked) && (!sound(plan) || marked.expected_cost_div! < plan.expected_cost_div!)) plan = marked;
    }
    const sideOf = (target: string): "prefix" | "suffix" => {
      const mod = mods.find((m) => m.target === target);
      if (mod) return mod.side;
      const stat = target.replace(/^T\d+ /, "");
      return pool.tiers.find((t) => t.ranges?.some((r) => r.text != null && sameStat(r.text, stat)))?.side === "suffix" ? "suffix" : "prefix";
    };
    const essenceSteps = found.essence ? 1 : 0;
    const stepOf = new Map<string, number>();
    const lockedSide = plan.locked?.find((l) => l.line === found.fracturedLine)?.side ?? "suffix";
    const resultMods = (): RecipeMod[] => [
      ...(found.fracturedLine && !found.fracture ? [{ line: found.fracturedLine, side: lockedSide, step: null }] : []),
      ...(found.essence ? [{ line: found.essence.line, side: found.essence.side, step: 0 }] : []),
      ...mods.map((m): RecipeMod => ({ line: yours(m), side: m.side, step: m === found.fracture ? null : (stepOf.get(m.target) ?? null) })),
      ...(found.desecrated ? [{ line: found.desecrated, side: sideOf(blank(found.desecrated)), step: stepOf.get(blank(found.desecrated)) ?? null }] : []),
    ];
    if (!sound(plan)) {
      return { kind, mods: resultMods(), reachable: false, why_not: plan.why_not ?? "No reliable route to all of these modifiers.", average_div: null, unlucky_div: null, steps: [] };
    }
    const round = (n: number) => Math.round(n * 100) / 100;
    // The solver leaves one step's spend out at most; it is what the others leave of the total.
    const known = plan.steps.reduce((sum, s) => sum + (s.expected_spend_div ?? 0), 0);
    const unknown = plan.steps.filter((s) => s.expected_spend_div == null).length;
    const rest = unknown === 1 ? Math.max(0, round(plan.expected_cost_div! - baseDiv - known)) : null;

    const held: Record<"prefix" | "suffix", SlotState[]> = { prefix: [], suffix: [] };
    if (found.fracturedLine) held[lockedSide].push("locked");
    const slots = (added: Array<{ side: "prefix" | "suffix"; state: SlotState }>, junk: { prefix: number; suffix: number }): RecipeStep["slots"] => {
      const row = (side: "prefix" | "suffix", size: number): SlotState[] =>
        [...held[side], ...added.filter((a) => a.side === side).map((a) => a.state), ...Array<SlotState>(junk[side]).fill("junk"), ...Array<SlotState>(size).fill("empty")].slice(0, size);
      return { prefixes: row("prefix", plan.slots?.prefixes ?? 3), suffixes: row("suffix", plan.slots?.suffixes ?? 3) };
    };
    const steps: RecipeStep[] = [];
    if (found.essence) {
      const price = essenceEx != null ? round(essenceDiv) : null;
      steps.push({
        use: [[currency(found.essence.name)]],
        keep: [{ mod: found.essence.line, chance_pct: 100 }],
        slots: slots([{ side: found.essence.side, state: "now" }], { prefix: 0, suffix: 0 }),
        cost_per_try_div: price,
        spend_div: price,
        chance_pct: 100,
        misses: [],
      });
      held[found.essence.side].push("done");
    }
    let junk = { prefix: 0, suffix: 0 };
    plan.steps.forEach((s, i) => {
      const use = readUse(s.do);
      const target = s.do.match(/ for "([^"]*)"$/)?.[1];
      const gains = s.guide?.gains.length ? s.guide.gains : target ? [target] : [];
      const keep = Object.entries(s.any_of ?? {})
        .sort((a, b) => b[1] - a[1])
        .map(([t, p]) => ({ mod: accepted(t), chance_pct: Math.round(p * 100_000) / 1000 }));
      const desecrates = use.flat().some((c) => BONE_RE.test(c.name));
      const kept = { prefix: held.prefix.filter((x) => x === "done").length, suffix: held.suffix.filter((x) => x === "done").length };
      if (s.guide) junk = { prefix: s.guide.filler_prefixes, suffix: s.guide.filler_suffixes };
      if (use.some((c) => c.some((x) => x.name === "Fracturing Orb"))) {
        const side = held.prefix.includes("done") ? "prefix" : "suffix";
        held[side] = held[side].map((x, k) => (k === held[side].indexOf("done") ? "locked" : x));
      }
      for (const g of gains) stepOf.set(g, i + essenceSteps);
      steps.push({
        use,
        keep: keep.length > 0 ? keep : gains.map((g) => ({ mod: accepted(g), chance_pct: s.hit_chance_pct })),
        slots: slots(gains.map((g) => ({ side: sideOf(g), state: desecrates ? "hidden" : "now" })), junk),
        cost_per_try_div: s.cost_per_try_div,
        spend_div: s.expected_spend_div ?? rest,
        chance_pct: s.hit_chance_pct,
        misses: readMisses(s, use.at(-1)!, kept),
      });
      for (const g of gains) held[sideOf(g)].push("done");
    });
    return {
      kind,
      mods: resultMods(),
      reachable: true,
      average_div: round(Math.max(plan.expected_cost_div!, baseDiv) + essenceDiv),
      unlucky_div: round(Math.max(plan.p80_div!, baseDiv) + essenceDiv),
      steps,
    };
  };

  /** What locks the base's modifier: a Bloodvial for one outside the normal pool, else a Fracturing Orb or a Forgemark. */
  const lock = (): RecipeLock | null => {
    if (!found.fracturedLine) return null;
    // The catalogue says "Eternal Gold Forgemark"; the game and the markets say "Eternal Gold".
    const priced = (name: string, div = markDiv(name)) => ({ ...currency(name), name: name.replace(/ Forgemark$/, ""), price_div: div == null ? null : Math.round(div * 100) / 100 });
    const vials = findMatchingBloodvials(pool.itemClass, itemIlvl);
    if (!found.fracture) return vials.length > 0 ? { kind: "bloodmark", tools: vials.map((v) => priced(v.name)) } : null;
    const level = tierOf(pool, found.fracture)?.ilvl ?? 0;
    const mark = findMatchingForgemarks(pool.itemClass, itemIlvl).find((m) => m.reforgesRare && m.minModLevel <= level);
    const orbEx = input.prices?.fractureOrbEx;
    return { kind: "fracture", tools: [priced("Fracturing Orb", orbEx != null ? orbEx / exPerDiv : null), ...(mark ? [priced(mark.name)] : [])] };
  };

  const relaxed = found.mods.map((m) => (m === found.fracture || NEVER_RELAX_RE.test(m.stat) ? m : relaxMod(pool, m, BUDGET_TIERS_LOWER)));
  const cheaper = relaxed.some((m, i) => m.target !== found.mods[i]!.target);
  return {
    base: recipeBase(item, pool),
    lock: lock(),
    base_skills: item.explicits.filter((l) => GRANTS_SKILL_RE.test(l)).map((l) => l.replace(GRANTS_SKILL_RE, "").trim()),
    options: found.mods.length === 0 ? [] : [option("exact", found.mods), ...(cheaper ? [option("budget", relaxed)] : [])],
    quality: item.quality && item.catalystType ? { percent: item.quality, type: item.catalystType } : null,
    left_out: found.leftOut,
  };
}
