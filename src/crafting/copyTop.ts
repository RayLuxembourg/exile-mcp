import { getQueryTokens, matchesTargetMod, normalizeTargetQuery } from "./targetMatch.js";
import { guardPlan } from "./guard.js";
import { computeCraftPlan, type CraftPlanResultExtended } from "./mdp.js";
import type { ModPoolSpec, ModTierSpec } from "../types.js";
import type { SnapshotSlotItem } from "../meta/snapshot.js";

/** One modifier that top players carry in a slot, expressed as a craft target. */
export interface TopMod {
  stat: string;
  /** Share of the sampled rares that carry it, in percent. */
  share_pct: number;
  typical_roll: number | null;
  tier: number;
  side: "prefix" | "suffix";
  target: string;
}

const NUM = /\((-?\d+(?:\.\d+)?)-(-?\d+(?:\.\d+)?)\)|-?\d+(?:\.\d+)?/g;
/** Unrolled ranges such as "(8-12)%" count as their midpoint. */
const numbers = (line: string) => [...line.matchAll(NUM)].map((m) => (m[1] !== undefined ? (Number(m[1]) + Number(m[2])) / 2 : Number(m[0])));
const template = (line: string) => line.replace(NUM, "#").replace(/\s+/g, " ").trim();
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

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

/** Counts the craftable modifiers on the given rares; each stat is taken once per item. */
export function topModsForSlot(items: readonly SnapshotSlotItem[], pool: ModPoolSpec): TopMod[] {
  const seen = new Map<string, number[]>();
  for (const item of items) {
    const once = new Set<string>();
    for (const line of item.mods ?? []) {
      const stat = template(line);
      if (once.has(stat)) continue;
      once.add(stat);
      const rolls = numbers(line);
      seen.set(stat, [...(seen.get(stat) ?? []), rolls.length ? Math.max(...rolls) : Number.NaN]);
    }
  }
  const out: TopMod[] = [];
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
      target: `T${tier.tier} ${stat}`,
    });
  }
  return out.sort((a, b) => b.share_pct - a.share_pct || a.tier - b.tier);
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
  steps: Array<{ step: number; do: string; cost_per_try_div: number; expected_spend_div?: number; hit_chance_pct: number; if_hit?: string; if_miss?: string }>;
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
}): TopCraftOption {
  const div = (ex: number | null | undefined) => (ex == null ? null : Math.round((ex / input.exPerDiv) * 100) / 100);
  const plan = computeCraftPlan({ pool: input.pool, ilvl: input.ilvl, targets: input.targets, prices: input.prices, baseName: input.baseName });
  const guarded = guardPlan(input.pool, input.ilvl, { ...plan, starting_rarity: plan.starting_rarity ?? "normal" }) as ReturnType<typeof guardPlan> &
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
    steps: reachable
      ? guarded.steps.map((s) => {
          const x = s as typeof s & { expected_spend_ex?: number; recovery?: { onHit?: string; onMiss?: string } };
          return {
            step: s.step,
            do: s.action,
            cost_per_try_div: div(s.cost_exalted) ?? 0,
            ...(x.expected_spend_ex !== undefined ? { expected_spend_div: div(x.expected_spend_ex)! } : {}),
            hit_chance_pct: Math.round(s.hit_prob * 10_000) / 100,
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
    const n = (m.stat.match(/#/g) ?? []).length;
    let i = 0;
    return m.stat.replace(/#/g, () => String(n > 1 && i++ === 0 ? Math.round((m.typical_roll ?? 0) * 0.6) : (m.typical_roll ?? 0)));
  };
  return ["Rarity: Rare", "Target Item", base, "--------", `Item Level: ${ilvl}`, "--------", ...mods.map(line)].join("\n");
}
