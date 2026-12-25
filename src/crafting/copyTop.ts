import { getQueryTokens, matchesTargetMod, normalizeTargetQuery } from "./targetMatch.js";
import { guardPlan } from "./guard.js";
import { computeCraftPlan, type CraftPlanResultExtended, type CraftPlanStepGuide } from "./mdp.js";
import type { ModPoolSpec, ModTierSpec } from "../types.js";
import type { SnapshotSlotItem } from "../meta/snapshot.js";

/** One modifier that top players carry in a slot, expressed as a craft target. */
export interface TopMod {
  stat: string;
  /** Share of the sampled rares that carry it, in percent. */
  share_pct: number;
  typical_roll: number | null;
  /** One roll per line of a two-stat modifier. */
  typical_rolls?: number[];
  tier: number;
  side: "prefix" | "suffix";
  target: string;
}

const NUM = /\((-?\d+(?:\.\d+)?)-(-?\d+(?:\.\d+)?)\)|-?\d+(?:\.\d+)?/g;
/** Unrolled ranges such as "(8-12)%" count as their midpoint. */
const numbers = (line: string) => [...line.matchAll(NUM)].map((m) => (m[1] !== undefined ? (Number(m[1]) + Number(m[2])) / 2 : Number(m[0])));
const template = (line: string) => line.replace(NUM, "#").replace(/\s+/g, " ").trim();
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

/** Names a tier; adds its minimum roll when a two-stat modifier shares the stat, so that one does not count as a hit. */
export function targetFor(pool: ModPoolSpec, tier: ModTierSpec, stat: string): string {
  const shared = pool.tiers.some((t) => isBase(t) && (t.ranges?.length ?? 1) > 1 && t.ranges!.some((r) => r.text && template(r.text) === stat));
  const min = tier.ranges?.length === 1 ? tier.ranges[0]!.min : undefined;
  return `T${tier.tier} ${shared && min !== undefined && /^\+?#/.test(stat) ? stat.replace("#", String(min)) : stat}`;
}

/** Best-fitting pool tier for a stat at a given roll: the worst tier that can still reach it. */
function tierFor(pool: ModPoolSpec, stat: string, roll: number | null): ModTierSpec | null {
  const singles = pool.tiers.filter(
    (t) => (t.side === "prefix" || t.side === "suffix") && (!t.influence || t.influence === "Base") && matchesTargetMod(t, stat, { ignoreMinNumeric: true }),
  );
  const pure = singles.filter((t) => (t.ranges?.length ?? 1) === 1);
  const tiers = (pure.length ? pure : singles).sort((a, b) => a.tier - b.tier);
  if (!tiers.length) return null;
  if (roll === null) return tiers[0]!;
  const tokens = getQueryTokens(normalizeTargetQuery(stat).query);
  const maxOf = (t: ModTierSpec) =>
    Math.max(...(t.ranges ?? []).filter((r) => !r.text || tokens.every((k) => r.text!.toLowerCase().includes(k))).map((r) => r.max ?? r.min ?? 0));
  return [...tiers].reverse().find((t) => maxOf(t) >= roll) ?? tiers[0]!;
}

const isBase = (t: ModTierSpec) => (t.side === "prefix" || t.side === "suffix") && (!t.influence || t.influence === "Base");

/** Pulls two-stat modifiers out of an item's lines. Returns them with the lines left over. */
function splitHybrids(lines: readonly string[], pool: ModPoolSpec): { hybrids: ModTierSpec[]; rest: string[] } {
  const rest = [...lines];
  const hybrids: ModTierSpec[] = [];
  const fits = (line: string, r: NonNullable<ModTierSpec["ranges"]>[number]) => {
    if (!r.text || template(line) !== template(r.text)) return false;
    const range = line.match(/\((-?\d+(?:\.\d+)?)-(-?\d+(?:\.\d+)?)\)/);
    if (range) return Number(range[1]) === r.min && Number(range[2]) === r.max;
    const roll = numbers(line)[0];
    return roll !== undefined && roll >= (r.min ?? 0) && roll <= (r.max ?? Infinity);
  };
  for (const t of pool.tiers) {
    if (!isBase(t) || t.ranges?.length !== 2 || hybrids.some((h) => h.group === t.group)) continue;
    const [a, b] = t.ranges;
    const i = rest.findIndex((l) => fits(l, a!));
    const j = rest.findIndex((l, k) => k !== i && fits(l, b!));
    if (i < 0 || j < 0) continue;
    // Without printed ranges, a lone line that a single-stat modifier explains is not proof of a hybrid.
    const printed = /\(.*-.*\)/.test(rest[i]!) && /\(.*-.*\)/.test(rest[j]!);
    if (!printed && ![i, j].some((k) => rest.filter((l) => template(l) === template(rest[k]!)).length > 1)) continue;
    hybrids.push(t);
    for (const k of [i, j].sort((x, y) => y - x)) rest.splice(k, 1);
  }
  return { hybrids, rest };
}

/** Counts the craftable modifiers on the given rares; each stat is taken once per item. */
export function topModsForSlot(items: readonly SnapshotSlotItem[], pool: ModPoolSpec): TopMod[] {
  const seen = new Map<string, number[]>();
  const hybridTiers = new Map<string, ModTierSpec[]>();
  for (const item of items) {
    const once = new Set<string>();
    const { hybrids, rest } = splitHybrids(item.mods ?? [], pool);
    for (const t of hybrids) {
      const stat = t.ranges!.map((r) => r.text).join(" / ");
      hybridTiers.set(stat, [...(hybridTiers.get(stat) ?? []), t]);
    }
    for (const line of rest) {
      const stat = template(line);
      if (once.has(stat)) continue;
      once.add(stat);
      const rolls = numbers(line);
      seen.set(stat, [...(seen.get(stat) ?? []), rolls.length ? Math.max(...rolls) : Number.NaN]);
    }
  }
  const out: TopMod[] = [];
  for (const [stat, tiers] of hybridTiers) {
    const t = [...tiers].sort((a, b) => a.tier - b.tier)[Math.floor(tiers.length / 2)]!;
    const rolls = t.ranges!.map((r) => Math.round(((r.min ?? 0) + (r.max ?? 0)) / 2));
    out.push({
      stat,
      share_pct: Math.round((tiers.length / items.length) * 100),
      typical_roll: rolls[0]!,
      typical_rolls: rolls,
      tier: t.tier,
      side: t.side as TopMod["side"],
      target: `T${t.tier} ${stat}`,
    });
  }
  for (const [stat, rolls] of seen) {
    const known = rolls.filter((r) => Number.isFinite(r));
    const roll = known.length ? median(known) : null;
    const tier = tierFor(pool, stat, roll);
    if (!tier) continue;
    out.push({
      stat,
      share_pct: Math.round((rolls.length / items.length) * 100),
      typical_roll: roll,
      tier: tier.tier,
      side: tier.side as TopMod["side"],
      target: targetFor(pool, tier, stat),
    });
  }
  return out.sort((a, b) => b.share_pct - a.share_pct || a.tier - b.tier);
}

/** The same modifier some tiers lower, with that tier's rolls. */
export function relaxMod(pool: ModPoolSpec, mod: TopMod, by: number): TopMod {
  const family = pool.tiers
    .filter((t) => isBase(t) && t.side === mod.side && t.ranges?.map((r) => template(r.text ?? "")).join(" / ") === mod.stat)
    .sort((a, b) => a.tier - b.tier);
  const t = [...family].reverse().find((x) => x.tier <= mod.tier + by);
  if (!t || t.tier <= mod.tier) return mod;
  const rolls = t.ranges!.map((r) => Math.round(((r.min ?? 0) + (r.max ?? 0)) / 2));
  return {
    ...mod,
    tier: t.tier,
    typical_roll: rolls[0]!,
    ...(mod.typical_rolls ? { typical_rolls: rolls } : {}),
    target: mod.typical_rolls ? `T${t.tier} ${mod.stat}` : targetFor(pool, t, mod.stat),
  };
}

/** Takes the most shared mods that fit the open prefix and suffix slots. */
export function pickTargets(mods: readonly TopMod[], count: number, pool: ModPoolSpec): TopMod[] {
  const room = { prefix: pool.maxPrefixes ?? 3, suffix: pool.maxSuffixes ?? 3 };
  const picked: TopMod[] = [];
  for (const m of mods) {
    if (picked.length >= count) break;
    if (room[m.side] <= 0) continue;
    room[m.side]--;
    picked.push(m);
  }
  return picked;
}

export interface TopCraftOption {
  label: string;
  targets: string[];
  reachable: boolean;
  expected_cost_div: number | null;
  /** Half of the attempts cost less than this. */
  p50_div: number | null;
  /** Four of five attempts cost less than this. */
  p80_div: number | null;
  fits_budget: boolean | null;
  why_not?: string;
  when_full?: string;
  steps: Array<{ step: number; do: string; cost_per_try_div: number; expected_spend_div?: number; hit_chance_pct: number; if_hit?: string; if_miss?: string; guide?: CraftPlanStepGuide; any_of?: Record<string, number> }>;
  /** Modifiers that were on the base from the start, with their side. */
  locked?: Array<{ line: string; side: "prefix" | "suffix" }>;
  slots?: { prefixes: number; suffixes: number };
}

/** Plans one target set. An unreachable plan carries no cost. */
export function planTopOption(input: {
  label: string;
  targets: string[];
  pool: ModPoolSpec;
  ilvl: number;
  baseName: string;
  prices?: Record<string, number>;
  exPerDiv: number;
  budgetDiv?: number;
  /** Modifiers already locked on the base you start from. */
  fracturedMods?: string[];
  includeForgemarks?: boolean;
  /** Adds item states and miss paths to each step. */
  includeGuide?: boolean;
}): TopCraftOption {
  const div = (ex: number | null | undefined) => (ex == null ? null : Math.round((ex / input.exPerDiv) * 100) / 100);
  const plan = computeCraftPlan({ pool: input.pool, ilvl: input.ilvl, targets: input.targets, prices: input.prices, baseName: input.baseName, ...(input.fracturedMods?.length ? { fracturedMods: input.fracturedMods } : {}), ...(input.includeForgemarks ? { includeForgemarks: true } : {}), ...(input.includeGuide ? { includeGuide: true } : {}) });
  const guarded = guardPlan(input.pool, input.ilvl, { ...plan, starting_rarity: plan.starting_rarity ?? (input.fracturedMods?.length ? "rare" : "normal") }) as ReturnType<typeof guardPlan> &
    CraftPlanResultExtended;
  const reachable = plan.reachable !== false && guarded.reachable !== false;
  return {
    label: input.label,
    targets: input.targets,
    reachable,
    expected_cost_div: reachable ? div(plan.expected_cost_exalted) : null,
    p50_div: reachable ? div(plan.p50_exalted) : null,
    p80_div: reachable ? div(plan.p80_exalted) : null,
    fits_budget: input.budgetDiv === undefined ? null : reachable && (div(plan.p80_exalted) ?? Infinity) <= input.budgetDiv,
    ...(reachable ? {} : { why_not: plan.unreachable_targets?.map((u) => `${u.target}: ${u.reason}`).join(" ") || guarded.blocked_steps?.flatMap((b) => b.reasons).join(" ") || "No valid route." }),
    ...(guarded.when_full && reachable ? { when_full: guarded.when_full } : {}),
    ...(input.includeGuide
      ? {
          locked: (plan.fractured_mods_applied ?? []).map(({ line, side }) => ({ line, side })),
          slots: { prefixes: plan.slot_capacity?.max_prefixes ?? 3, suffixes: plan.slot_capacity?.max_suffixes ?? 3 },
        }
      : {}),
    steps: reachable
      ? guarded.steps.map((s) => {
          const x = s as typeof s & { expected_spend_ex?: number; recovery?: { onHit?: string; onMiss?: string }; guide?: CraftPlanStepGuide; is_union_step?: boolean; per_target_hit_probs?: Record<string, number> };
          return {
            step: s.step,
            do: s.action,
            cost_per_try_div: div(s.cost_exalted) ?? 0,
            ...(x.expected_spend_ex !== undefined ? { expected_spend_div: div(x.expected_spend_ex)! } : {}),
            hit_chance_pct: Math.round(s.hit_prob * 10_000) / 100,
            ...(x.guide ? { guide: x.guide } : {}),
            ...(input.includeGuide && x.is_union_step && x.per_target_hit_probs ? { any_of: x.per_target_hit_probs } : {}),
            ...(x.recovery?.onHit ? { if_hit: x.recovery.onHit } : {}),
            ...(x.recovery?.onMiss ? { if_miss: x.recovery.onMiss } : {}),
          };
        })
      : [],
  };
}

/** Item text with the typical rolls, so the finished item can be priced like any other. */
export function finishedItemText(base: string, ilvl: number, mods: readonly TopMod[]): string {
  const line = (m: TopMod) => {
    if (m.typical_rolls) return m.stat.split(" / ").map((s, i) => s.replace("#", String(m.typical_rolls![i]))).join("\n");
    const n = (m.stat.match(/#/g) ?? []).length;
    let i = 0;
    return m.stat.replace(/#/g, () => String(n > 1 && i++ === 0 ? Math.round((m.typical_roll ?? 0) * 0.6) : (m.typical_roll ?? 0)));
  };
  return ["Rarity: Rare", "Target Item", base, "--------", `Item Level: ${ilvl}`, "--------", ...mods.map(line)].join("\n");
}
