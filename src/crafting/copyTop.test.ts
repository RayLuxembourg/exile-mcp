import { describe, expect, it } from "vitest";
import { resolveBundledModPool } from "../data/pools.js";
import { findMatchingEssences } from "../data/essences-1.0.js";
import { computeCraftPlan } from "./mdp.js";
import { buildItemRecipe } from "./itemRecipe.js";
import { parsePoe2Item } from "./parser.js";
import { finishedItemText, pickTargets, planTopOption, relaxMod, topModsForSlot } from "./copyTop.js";

const pool = resolveBundledModPool("Boots")!;
const boots = (...mods: string[]) => ({ rarity: "Rare", base_type: "Velour Shoes", mods });

describe("copying top players' gear", () => {
  const items = [
    boots("35% increased Movement Speed", "+43% to Cold Resistance", "+120 to maximum Life"),
    boots("35% increased Movement Speed", "+(41-45)% to Cold Resistance", "Bonded: something not craftable"),
    boots("30% increased Movement Speed", "+20% to Fire Resistance"),
  ];

  it("ranks craftable mods by how many players carry them and ignores the rest", () => {
    const mods = topModsForSlot(items, pool);
    expect(mods[0]).toMatchObject({ target: "T1 #% increased Movement Speed", share_pct: 100, side: "prefix", typical_roll: 35 });
    expect(mods[1]).toMatchObject({ stat: "+#% to Cold Resistance", share_pct: 67, side: "suffix" });
    expect(mods.some((m) => /Bonded/.test(m.stat))).toBe(false);
  });

  it("never picks more prefixes or suffixes than the item can hold", () => {
    const many = ["Fire", "Cold", "Lightning", "Chaos"].map((e) => `+20% to ${e} Resistance`);
    const picked = pickTargets(topModsForSlot([boots(...many)], pool), 6, pool);
    expect(picked.filter((m) => m.side === "suffix")).toHaveLength(3);
  });

  it("keeps a two-stat modifier together instead of splitting it into two wrong ones", () => {
    const shoes = resolveBundledModPool("Velour Shoes")!;
    const mods = topModsForSlot(
      [boots("(27-32)% increased Evasion and Energy Shield", "(68-79)% increased Evasion and Energy Shield", "+(41-63) to Stun Threshold")],
      shoes,
    );
    expect(mods.map((m) => [m.side, m.target])).toEqual([
      ["prefix", "T3 #% increased Evasion and Energy Shield / +# to Stun Threshold"],
      ["prefix", "T3 68% increased Evasion and Energy Shield"],
    ]);
    expect(relaxMod(shoes, mods[1]!, 2).target).toBe("T5 43% increased Evasion and Energy Shield");
    expect(finishedItemText("Velour Shoes", 82, mods.slice(0, 1))).toContain("30% increased Evasion and Energy Shield\n+52 to Stun Threshold");
  });

  it("gives an unreachable plan no cost", () => {
    const plan = planTopOption({ label: "x", targets: ["T1 Spirit nonsense"], pool, ilvl: 82, baseName: "Boots", exPerDiv: 300 });
    expect(plan).toMatchObject({ reachable: false, expected_cost_div: null, p80_div: null, steps: [] });
  });

  it("writes item text the price checker can read", () => {
    expect(finishedItemText("Velour Shoes", 82, topModsForSlot(items, pool).slice(0, 1))).toContain("35% increased Movement Speed");
  });
});

describe("desecrate finisher", () => {
  it("uses a Preserved Cranium on jewels and adds one Desecrated modifier at most", () => {
    const plan = computeCraftPlan({
      pool: resolveBundledModPool("Sapphire")!,
      ilvl: 80,
      targets: ["#% increased maximum Energy Shield", "#% increased Spell Damage", "#% increased Critical Damage Bonus", "#% increased Cast Speed"],
    });
    const bones = plan.steps.filter((s) => /Desecrate|Preserved|Ancient/.test(s.action)).map((s) => s.action);
    expect(bones.length).toBeLessThanOrEqual(1);
    expect(bones.join()).not.toMatch(/Rib|Jawbone|Collarbone|Ancient/);
  });
});

describe("essence tier check", () => {
  it("does not count a mid-tier flat Life essence as T1 because a % or hybrid tier rolls lower numbers", () => {
    const res = findMatchingEssences({ itemClass: "Body Armours", target: "T1 maximum Life", pool: resolveBundledModPool("Body Armours")! });
    expect(res.exactMatches.map((m) => m.essence.name)).not.toContain("Greater Essence of the Body");
  });
});

describe("buildItemRecipe", () => {
  const AMULET = parsePoe2Item(`Rarity: Rare
Corpse Choker
Solar Amulet
--------
Quality (Defence Modifiers): +20% (augmented)
--------
Item Level: 82
--------
+12 to Spirit (implicit)
--------
38% increased Critical Damage Bonus (fractured)
56% increased maximum Energy Shield
+3 to Level of all Melee Skills
+42% to Cold Resistance
22% increased Deflection Rating (desecrated)
36% increased Global Armour, Evasion and Energy Shield (crafted)`);
  const pool = resolveBundledModPool("Solar Amulet")!;
  const recipe = buildItemRecipe({ item: AMULET, pool, exPerDiv: 315, baseDiv: 10, essencePrices: { "perfect essence of enhancement": 630 } });
  const [exact, budget] = recipe.options;

  it("starts from a base with the fracture and covers every modifier once", () => {
    expect(recipe.base).toEqual({ name: "Solar Amulet", ilvl: 82, fractured: { line: "38% increased Critical Damage Bonus", min: 35 } });
    expect(recipe.left_out).toEqual([]);
    expect(exact!.reachable).toBe(true);
    expect(exact!.steps[0]).toMatchObject({ use: "Perfect Essence of Enhancement", goal: "36% increased Global Armour, Evasion and Energy Shield", cost_per_try_div: 2 });
    // An item holds one desecrated modifier, so only one step may add one.
    expect(exact!.steps.filter((s) => /Collarbone|Cranium|Rib/.test(s.use))).toHaveLength(1);
    expect(exact!.steps.map((s) => s.goal)).toContain("22% increased Deflection Rating");
  });

  it("uses plain step names and keeps skill levels in the cheaper version", () => {
    expect(JSON.stringify(recipe.options)).not.toMatch(/remaining EV|principal hit|lvl >=|\(union\)/);
    expect(budget!.result).toContain("+3 to Level of all Melee Skills");
    expect(budget!.average_div!).toBeLessThan(exact!.average_div!);
    expect(budget!.unlucky_div!).toBeGreaterThanOrEqual(budget!.average_div!);
  });

  it("shows step costs that add up to the total with the base", () => {
    for (const option of recipe.options) {
      const steps = option.steps.reduce((sum, s) => sum + s.spend_div!, 0);
      expect(Math.abs(10 + steps - option.average_div!)).toBeLessThan(0.1);
    }
  });
});
