import { describe, expect, it } from "vitest";
import { resolveBundledModPool } from "../data/pools.js";
import { findMatchingEssences } from "../data/essences-1.0.js";
import { finishedItemText, pickTargets, planTopOption, topModsForSlot } from "./copyTop.js";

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

  it("gives an unreachable plan no cost", () => {
    const plan = planTopOption({ label: "x", targets: ["T1 Spirit nonsense"], pool, ilvl: 82, baseName: "Boots", exPerDiv: 300 });
    expect(plan).toMatchObject({ reachable: false, expected_cost_div: null, p80_div: null, steps: [] });
  });

  it("writes item text the price checker can read", () => {
    expect(finishedItemText("Velour Shoes", 82, topModsForSlot(items, pool).slice(0, 1))).toContain("35% increased Movement Speed");
  });
});

describe("essence tier check", () => {
  it("does not count a mid-tier flat Life essence as T1 because a % or hybrid tier rolls lower numbers", () => {
    const res = findMatchingEssences({ itemClass: "Body Armours", target: "T1 maximum Life", pool: resolveBundledModPool("Body Armours")! });
    expect(res.exactMatches.map((m) => m.essence.name)).not.toContain("Greater Essence of the Body");
  });
});
