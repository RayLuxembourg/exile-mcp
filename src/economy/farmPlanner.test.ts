import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  FARM_RECIPES,
  loadLivePriceBook,
  logFarmSession,
  rankFarms,
  readFarmSessions,
  valueFarmSession,
  type LivePriceBook,
} from "./farmPlanner.js";

const book = (div: Record<string, number>, listed: string[] = []): LivePriceBook => ({
  get: (item) => (div[item] === undefined ? null : { div: div[item]!, exchange: !listed.includes(item) }),
  fetchedAt: "2026-12-25T00:00:00Z",
  exPerDiv: 311,
  missingCategories: [],
});
const farm = (plan: ReturnType<typeof rankFarms>, id: string) => plan.farms.find((f) => f.id === id)!;

describe("rankFarms", () => {
  it("moves a farm's profit with the price of the drop it depends on", () => {
    const high = farm(rankFarms({ prices: book({ "Omen of Light": 13.4 }) }), "abyss_amanamu");
    const low = farm(rankFarms({ prices: book({ "Omen of Light": 6.7 }) }), "abyss_amanamu");
    // 1 Omen of Light in 20 maps, sold at 90%.
    expect(high.profit_div_per_run - low.profit_div_per_run).toBeCloseTo((6.7 * 0.9) / 20, 1);
  });

  it("uses the player's pace, and excludes farms that lose money or exceed the budget", () => {
    const plan = rankFarms({ prices: book({}), ownMapsPerHour: 3, budgetDiv: 1 });
    const amanamu = farm(plan, "abyss_amanamu");
    // Author runs 10 an hour against a typical 9.1.
    expect(amanamu).toMatchObject({ runs_per_hour: 3.3, pace_source: "author_scaled_to_your_log" });
    expect(amanamu.bankroll_div).toBeLessThanOrEqual(1);
    expect(plan.excluded.find((e) => e.id === "grand_expedition")?.reason).toMatch(/budget is 1 div/);
    const poorArbiter = rankFarms({ prices: book({ "Morior Invictus": 1, "Prism of Belief": 1 }) });
    expect(poorArbiter.excluded.find((e) => e.id === "arbiter_of_ash")?.reason).toMatch(/Loses/);
  });

  it("takes the lower price and says so when a unique's listings disagree with the guide", () => {
    const f = farm(rankFarms({ prices: book({ "Heart of the Well": 0.3 }, ["Heart of the Well"]) }), "abyss_ulaman_cities");
    expect(f.warnings.join(" ")).toMatch(/Heart of the Well: listings say 0.3 div/);
    const same = farm(rankFarms({ prices: book({}) }), "abyss_ulaman_cities");
    expect(f.profit_div_per_run).toBeLessThan(same.profit_div_per_run);
  });

  it("blends logged sessions into the drop rate and values them", () => {
    const dir = mkdtempSync(join(tmpdir(), "farm-"));
    try {
      const path = join(dir, "s.json");
      const session = logFarmSession({ farm: "abyss_amanamu", runs: 20, loot: { "Divine Orb": 2, Mystery: 1 }, spentDiv: 1 }, path);
      const sessions = readFarmSessions(path);
      const prices = book({ "Divine Orb": 1 });
      expect(valueFarmSession(session, prices)).toMatchObject({ profit_div: 1, profit_div_per_run: 0.05, unpriced_items: ["Mystery"] });
      const before = farm(rankFarms({ prices }), "abyss_amanamu");
      const after = farm(rankFarms({ prices, sessions }), "abyss_amanamu");
      expect(after.your_runs).toBe(20);
      expect(after.profit_div_per_run).toBeLessThan(before.profit_div_per_run);
      // 2 Divines the guide does not list, minus 1 div spent, over 40 runs in total.
      const guideCost = before.cost_div_per_run;
      expect(after.cost_div_per_run).toBeCloseTo((guideCost * 20 + 1) / 40, 1);
      expect(after.profit_div_per_run).toBeCloseTo((before.profit_div_per_run * 20 + 1) / 40, 1);
      expect(after.warnings.join(" ")).toMatch(/Mystery from your log has no live price/);
      expect(() => logFarmSession({ farm: "nope", runs: 1, loot: {} }, path)).toThrow(/Unknown farm/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cites a source and a sample for every recipe", () => {
    for (const r of FARM_RECIPES) {
      expect(r.sourceUrl).toMatch(/^https:\/\//);
      expect(r.sampleRuns).toBeGreaterThan(0);
    }
  });
});

describe("loadLivePriceBook", () => {
  const result = (category: string, items: Array<[string, number]>) => ({
    source: "poe2scout",
    fetched_at: "2026-12-25T00:00:00Z",
    league: "L",
    category,
    items: items.map(([name, priceEx]) => ({ name, apiId: null, category, priceEx, quantity: 1 })),
  });

  it("finds uniques without their base name and reports failed categories", async () => {
    const prices = await loadLivePriceBook("L", (async ({ category }: { category?: string } = {}) => {
      if (category === "currency") return result("currency", [["Divine Orb", 300]]);
      if (category === "armour") return result("armour", [["Morior Invictus Grand Regalia", 600]]);
      throw new Error("down");
    }) as never);
    expect(prices.get("Morior Invictus")).toEqual({ div: 2, exchange: false });
    expect(prices.get("Omen of Light")).toBeNull();
    expect(prices.missingCategories).toContain("ritual");
  });

  it("refuses to rank without a Divine Orb price", async () => {
    await expect(loadLivePriceBook("L", (async () => { throw new Error("down"); }) as never)).rejects.toThrow(/Live prices unavailable/);
  });
});
