import { findMatchingEssences } from "../data/essences-1.0.js";
import type { ModPoolSpec, ParsedPoe2Item } from "../types.js";
import { planTopOption, relaxMod, topModsForSlot, type TopMod } from "./copyTop.js";

/** The item to buy before crafting starts. */
export interface RecipeBase {
  name: string;
  /** Lowest item level that can still roll every modifier in the recipe. */
  ilvl: number;
  /** Modifier that must already be fractured on the base. */
  fractured: { line: string; min: number } | null;
}

export interface RecipeStep {
  use: string;
  /** What the step should land; null when it only prepares the item. */
  goal: string | null;
  /** Null when nothing prices it. */
  cost_per_try_div: number | null;
  /** Average total for this step, counting every time it has to be repeated. */
  spend_div: number | null;
  chance_pct: number;
  if_miss: string | null;
}

export interface RecipeOption {
  kind: "exact" | "budget";
  /** Modifiers the finished item has. */
  result: string[];
  reachable: boolean;
  why_not?: string;
  /** Average total, bought base included. */
  average_div: number | null;
  /** Four of five tries cost less than this in total. */
  unlucky_div: number | null;
  steps: RecipeStep[];
}

export interface ItemRecipe {
  base: RecipeBase;
  options: RecipeOption[];
  /** Catalyst quality that is part of the printed rolls. */
  quality: { percent: number; type: string } | null;
  /** Modifiers of the item that no option plans for. */
  left_out: string[];
}

const BUDGET_TIERS_LOWER = 2;
/** A skill level less is a different item, so the budget version keeps it. */
const NEVER_RELAX_RE = /to Level of\b/i;
const blank = (line: string) => line.replace(/\d+(?:\.\d+)?/g, "#");

const sameStat = (a: string, b: string) => blank(a) === blank(b);

interface RecipeTargets {
  mods: TopMod[];
  desecrated: string | null;
  essence: { name: string; line: string } | null;
  fracture: TopMod | null;
  fracturedLine: string | null;
  leftOut: string[];
}

function readTargets(item: ParsedPoe2Item, pool: ModPoolSpec): RecipeTargets {
  const lines = [...new Set([...item.explicits, ...(item.fracturedMods ?? [])])].filter((l) => !item.desecrated.includes(l));
  const mods = topModsForSlot([{ mods: lines }], pool);
  const covered = new Set(mods.flatMap((m) => m.stat.split(" / ")));
  const uncovered = lines.filter((l) => !covered.has(blank(l)));
  const fracturedLine = item.fracturedMods?.[0] ?? null;
  const fracture = fracturedLine ? (mods.find((m) => m.stat === blank(fracturedLine)) ?? null) : null;
  // A Perfect Essence swaps out one unlocked modifier, which is only safe to plan while a fractured base has nothing else on it.
  const essences = uncovered.flatMap((line) => {
    const hit = findMatchingEssences({ itemClass: pool.itemClass, target: blank(line), mechanisms: ["rare_replace"] }).exactMatches[0];
    return hit ? [{ name: hit.essence.name, line }] : [];
  });
  const essence = fracture ? (essences[0] ?? null) : null;
  return {
    mods,
    desecrated: item.desecrated[0] ?? null,
    essence,
    fracture,
    fracturedLine: fracture ? fracturedLine : null,
    leftOut: [...uncovered.filter((l) => l !== essence?.line), ...item.desecrated.slice(1)],
  };
}

const tierOf = (pool: ModPoolSpec, mod: TopMod) =>
  pool.tiers.find((t) => t.side === mod.side && t.tier === mod.tier && (!t.influence || t.influence === "Base") && t.ranges?.[0]?.text != null && mod.stat.startsWith(blank(t.ranges[0].text.replace(/\([^)]*\)/g, "1"))));

/** Says which base to look for, before its price is known. */
export function recipeBase(item: ParsedPoe2Item, pool: ModPoolSpec): RecipeBase {
  const { mods, fracture, fracturedLine } = readTargets(item, pool);
  const needed = mods.filter((m) => m !== fracture).map((m) => tierOf(pool, m)?.ilvl ?? 0);
  return {
    name: item.baseType,
    ilvl: Math.min(item.ilvl ?? 82, Math.max(1, ...needed)),
    fractured: fracture && fracturedLine ? { line: fracturedLine, min: tierOf(pool, fracture)?.ranges?.[0]?.min ?? fracture.typical_roll ?? 0 } : null,
  };
}

const REMOVES_RE = /Chaos Orb|Annulment|Crystallisation|Erasure|Whittling/;

/** The planner's step names carry solver notes; players only need the currency and what it should land. */
function plainUse(action: string): string {
  return action
    .replace(/ for any remaining target.*$/, "")
    .replace(/ for "[^"]*"$/, "")
    .replace(/^Desecrate \((.*)\)$/, "$1")
    .replace(/ \(lvl >= (\d+)\)/g, "")
    .replace(/ \(requires[^)]*\)/g, "")
    .replace(/ \(pad mod[^)]*\)/g, "")
    .replace(/Omen of Catalysing Exaltation \(([^,)]*)[^)]*\)/g, "$1 to 20% quality + Omen of Catalysing Exaltation")
    .replace(/\s*->\s*/g, ", then ")
    .trim();
}

function plainMiss(miss: string | undefined, use: string): string | null {
  if (!miss) return null;
  const next = plainUse(miss.replace(/ \((?:remaining EV|~)[^)]*\).*$/, "").replace(/ \("[^"]*"\)/g, ""));
  if (/restart/i.test(next)) return "Start over on a new base.";
  if (/^Guaranteed/i.test(next)) return null;
  if (next === use || use.endsWith(next)) return "Use the same again.";
  if (REMOVES_RE.test(next)) return `Use ${next}.`;
  // Any other move works on a different modifier first and leaves this one for later.
  return next.split(" + ")[0] === use.split(" + ")[0] ? `Try again with ${next}.` : "Go on with the next step and come back to this one.";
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
}): ItemRecipe {
  const { item, pool, exPerDiv } = input;
  const found = readTargets(item, pool);
  const prices = { ...input.prices, ...(input.baseDiv != null ? { baseEx: input.baseDiv * exPerDiv } : {}) } as Record<string, number>;
  const essenceEx = found.essence ? input.essencePrices?.[found.essence.name.toLowerCase()] : undefined;
  const essenceDiv = essenceEx != null ? essenceEx / exPerDiv : 0;
  const baseDiv = input.baseDiv ?? 0;

  const option = (kind: RecipeOption["kind"], mods: TopMod[]): RecipeOption => {
    const label = (target: string): string => {
      const mod = mods.find((m) => m.target === target);
      if (!mod) return target.replace(/^T\d+ /, "");
      const original = item.explicits.find((l) => mod.stat.startsWith(blank(l)));
      if (original && (kind === "exact" || mod === found.fracture)) return original;
      const range = tierOf(pool, mod)?.ranges?.[0];
      // Two numbers in one line cannot be shown as one range.
      if (!range || (mod.stat.match(/#/g) ?? []).length !== 1) return original ? `${original} (or up to ${BUDGET_TIERS_LOWER} tiers lower)` : mod.stat;
      return mod.stat.replace("#", range.min === range.max ? String(range.min) : `${range.min}-${range.max}`);
    };
    const desecratedLabel = (goal: string) => (found.desecrated && sameStat(found.desecrated, goal) ? found.desecrated : goal);
    const plan = planTopOption({
      label: kind,
      targets: [...mods.map((m) => m.target), ...(found.desecrated ? [blank(found.desecrated)] : [])],
      pool,
      ilvl: item.ilvl ?? 82,
      baseName: item.baseType,
      prices,
      exPerDiv,
      ...(found.fracturedLine ? { fracturedMods: [found.fracturedLine] } : {}),
    });
    const result = [...mods.map((m) => label(m.target)), ...(found.desecrated ? [found.desecrated] : []), ...(found.essence ? [found.essence.line] : [])];
    // A total below the average step spend means the solver fell back to a partial route.
    const sound = plan.reachable && plan.expected_cost_div != null && plan.p80_div != null && plan.p80_div >= plan.expected_cost_div;
    if (!sound) {
      return { kind, result, reachable: false, why_not: plan.why_not ?? "No reliable route to all of these modifiers.", average_div: null, unlucky_div: null, steps: [] };
    }
    const round = (n: number) => Math.round(n * 100) / 100;
    // The solver leaves one step's spend out at most; it is what the others leave of the total.
    const known = plan.steps.reduce((sum, s) => sum + (s.expected_spend_div ?? 0), 0);
    const unknown = plan.steps.filter((s) => s.expected_spend_div == null).length;
    const rest = unknown === 1 ? Math.max(0, round(plan.expected_cost_div! - baseDiv - known)) : null;
    const steps = plan.steps.map((s): RecipeStep => {
      const use = plainUse(s.do);
      const target = s.do.match(/ for "([^"]*)"$/)?.[1];
      return {
        use,
        goal: target ? desecratedLabel(label(target)) : /any remaining target/.test(s.do) ? "Any modifier your item has and this one still lacks" : null,
        cost_per_try_div: s.cost_per_try_div,
        spend_div: s.expected_spend_div ?? rest,
        chance_pct: s.hit_chance_pct,
        if_miss: s.hit_chance_pct >= 100 ? null : plainMiss(s.if_miss, use),
      };
    });
    if (found.essence) steps.unshift({ use: found.essence.name, goal: found.essence.line, cost_per_try_div: essenceEx != null ? round(essenceDiv) : null, spend_div: essenceEx != null ? round(essenceDiv) : null, chance_pct: 100, if_miss: null });
    return {
      kind,
      result,
      reachable: true,
      average_div: round(Math.max(plan.expected_cost_div!, baseDiv) + essenceDiv),
      unlucky_div: round(Math.max(plan.p80_div!, baseDiv) + essenceDiv),
      steps,
    };
  };

  const relaxed = found.mods.map((m) => (m === found.fracture || NEVER_RELAX_RE.test(m.stat) ? m : relaxMod(pool, m, BUDGET_TIERS_LOWER)));
  const cheaper = relaxed.some((m, i) => m.target !== found.mods[i]!.target);
  return {
    base: recipeBase(item, pool),
    options: found.mods.length === 0 ? [] : [option("exact", found.mods), ...(cheaper ? [option("budget", relaxed)] : [])],
    quality: item.quality && item.catalystType ? { percent: item.quality, type: item.catalystType } : null,
    left_out: found.leftOut,
  };
}
