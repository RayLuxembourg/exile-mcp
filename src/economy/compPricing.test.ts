import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parsePoe2Item } from "../crafting/parser.js";
import { createExileMcpMcpHandler } from "../mcp/server.js";
import { conversionConsistent, loadRealQuestionPack, recordedTrade2Fetch, runRealQuestionEval } from "../eval/real.js";
import { clearExchangeRateCache, ninjaExchangeRatesFromResponse } from "../trade/exchange.js";
import { clearTrade2SearchCache, resetTrade2RateLimitState } from "../trade/search.js";
import { bracketByNearestCopies, compareListings, copiedHeaderNumbers, estimateUnlisted } from "./compareListings.js";
import { learnFairPrice } from "./fairPrice.js";
import { modifierWorth } from "./pricing.js";
import { demandWorth } from "../data/modDemand-1.0.js";
import { buildCompStats, clearCompPriceCache, itemLocks, pickUniqueKeyStats, priceItemWithComps, summarizeCompPrices, type CompPriceInput } from "./compPricing.js";
import {
  assessCleanCraftingBase,
  extractItemHeaderMetrics,
  isExceptionalSocketsForClass,
  pricePoe2Item,
  summarizeResistances,
} from "./pricing.js";
import { resolveTrade2StatId } from "../trade/url.js";

const pack = loadRealQuestionPack();
const RING = pack.fixtures.goldRing;
const trade = (fetchImpl: typeof fetch) => ({ fetchImpl, bypassCache: true, sleepImpl: async () => {} });
/** Nothing can be added to a mirrored item, so it is searched without its open modifiers. */
const finished = (item: string) => `${item}\n--------\nMirrored`;

beforeEach(() => {
  clearTrade2SearchCache();
  clearExchangeRateCache();
  clearCompPriceCache();
  resetTrade2RateLimitState();
});
afterEach(() => {
  delete process.env.EXILE_MCP_POESESSID;
});

const makeSimpleFetch = (
  searchBodies: any[],
  onSearch: (body: any, idx: number) => { total: number; listings: Array<{ amount: number; currency: string; mods?: string[] }> },
): typeof fetch => {
  const listingsByQid = new Map<string, Array<{ amount: number; currency: string; mods?: string[] }>>();
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/trade2/search/")) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const idx = searchBodies.length;
      searchBodies.push(body);
      const res = onSearch(body, idx);
      const qid = `QACC_${idx}`;
      listingsByQid.set(qid, res.listings);
      return new Response(
        JSON.stringify({ id: qid, total: res.total, result: res.listings.map((_, k) => `${qid}_${k}`) }),
        { status: 200 },
      );
    }
    if (url.includes("/api/trade2/fetch/")) {
      const rawIds = url.split("/fetch/")[1]!.split("?")[0]!.split(",");
      const qid = rawIds[0]!.split("_").slice(0, 2).join("_");
      const listings = listingsByQid.get(qid) ?? [];
      return new Response(
        JSON.stringify({
          result: rawIds.map((id) => {
            const k = Number(id.split("_").pop());
            const price = listings[k]!;
            return {
              id,
              listing: { price: { amount: price.amount, currency: price.currency, type: "~price" }, indexed: "2026-01-01T00:00:00Z", account: { name: `acc_${k}` } },
              item: { name: "Mock Comp", typeLine: "Mock Base", ilvl: 82, properties: [], explicitMods: price.mods ?? [] },
            };
          }),
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
};

describe("Gold Ring regression (Morbid Coil)", () => {
  it("parses implicit, desecrated and crafted mods into the right buckets", () => {
    const item = parsePoe2Item(RING);
    expect(item.implicits).toEqual(["11% increased Rarity of Items found"]);
    expect(item.explicits).not.toContain("11% increased Rarity of Items found");
    expect(item.desecrated).toEqual(["+13% to all Elemental Resistances"]);
    expect(item.craftedMods).toEqual(["+18% to Chaos Resistance"]);
  });

  it("totals resistances with all-elemental counted x3 and chaos separate", () => {
    const r = summarizeResistances(["+36(36-40)% to Fire Resistance", "+13(12-14)% to all Elemental Resistances", "+18(16-19)% to Chaos Resistance"]);
    expect(r).toMatchObject({ fire: 49, cold: 13, lightning: 13, elemental: 75, chaos: 18, total: 93 });
    expect(summarizeResistances(["+20% to Fire and Cold Resistances"])).toMatchObject({ fire: 20, cold: 20, elemental: 40 });
    expect(pricePoe2Item({ item_text: RING }).totalResistance).toBe(93);
  });

  it("never prints a chaos 'equivalent' that contradicts the rate", () => {
    const withRate = pricePoe2Item({ item_text: RING, divine_in_exalted: 100, chaos_per_divine: 20 });
    expect(withRate.recommendedStartPrice).toMatch(/chaos \(~\d+ ex, ~[\d.]+ div at 1 div = 20 chaos = 100 ex\)/);
    expect(conversionConsistent(withRate.recommendedStartPrice)).toBe(true);
    const noRate = pricePoe2Item({ item_text: RING });
    expect(noRate.recommendedStartPrice).not.toMatch(/chaos|equivalent/);
    expect(noRate.estimatedMinChaos).toBeNull();
  });

  it("prices from live comps with quartiles, outlier removal, comp link and consistent conversion", async () => {
    const out = await priceItemWithComps({ item_text: RING, liveComps: true, trade: trade(recordedTrade2Fetch(pack)) });
    expect(out.pricingMethod).toBe("live_comps");
    expect(out.totalResistance).toBe(93);
    expect(out.comps.outliersRemoved).toBe(1); // the 2 div listing
    expect(out.comps.chaos!.median).toBeGreaterThanOrEqual(10);
    expect(out.comps.chaos!.median).toBeLessThanOrEqual(20);
    expect(out.compSearchUrl).toContain("QRECORDEDGOLDRING");
    expect(out.tradeSearchUrl).toBe(out.compSearchUrl);
    expect(out.comps.levels[0]!.stats.join("|")).toContain("total elemental resistance");
    expect(out.estimatedMaxEx).toBeLessThan(130);
    expect(conversionConsistent(out.recommendedStartPrice!)).toBe(true);
    expect(out.recommendedStartPrice).toContain("1 div = 20 chaos = 100 ex");
  });

  it("relaxes the query progressively when comps are few", async () => {
    const base = recordedTrade2Fetch(pack);
    const bodies: any[] = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/search/")) {
        bodies.push(JSON.parse(String(init?.body)));
        if (bodies.length < 2) return new Response(JSON.stringify({ id: "Q0", total: 0, result: [] }), { status: 200 });
      }
      return base(input, init);
    }) as typeof fetch;
    const out = await priceItemWithComps({ item_text: RING, liveComps: true, trade: trade(f) });
    expect(out.pricingMethod).toBe("live_comps");
    expect(out.comps.usedLevel).toBe(2);
    // A full rare starts with one modifier missing, which finds equal ones too, then allows two.
    const missing = (b: any) => b.query.stats.filter((g: any) => g.type === "count").map((g: any) => g.filters.length - g.value.min);
    expect(missing(bodies[0])).toContain(1);
    expect(missing(bodies[1])).toContain(2);
  });

  it("returns no_live_comps with null ranges, compSearchUrl, and emptyReason when comps are zero (default strict mode)", async () => {
    const base = recordedTrade2Fetch(pack);
    const f = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).includes("/search/") ? new Response(JSON.stringify({ id: "Q0", total: 0, result: [] }), { status: 200 }) : base(input, init)) as typeof fetch;
    const out = await priceItemWithComps({ item_text: RING, liveComps: true, trade: trade(f) });
    expect(out.pricingMethod).toBe("heuristic_fallback");
    expect(out.priceStatus).toBe("no_live_comps");
    expect(out.priceSource).toBe("none");
    expect(out.emptyReason).toBe("zero_listings");
    expect(out.confidence).toBe("low");
    expect(out.totalResistance).toBeGreaterThan(0);
    expect(out.estimatedMinEx).toBeNull();
    expect(out.estimatedMaxEx).toBeNull();
    expect(out.estimatedMinDiv).toBeNull();
    expect(out.estimatedMaxDiv).toBeNull();
    expect(out.estimatedMinChaos).toBeNull();
    expect(out.estimatedMaxChaos).toBeNull();
    expect(out.recommendedStartPrice).toBeNull();
    expect(out.tierBand).toBeNull();
    expect(out.compSearchUrl).toBeTruthy();
    expect(out.comps.listings).toEqual([]);
    expect(out.keyMods.length).toBeGreaterThan(0);
    expect(out.heuristicEstimate).toBeUndefined();

    // Explicit opt-in heuristic guess still works and is tagged heuristic / low confidence.
    const guess = await priceItemWithComps({ item_text: RING, liveComps: true, allowHeuristicGuess: true, trade: trade(f) });
    expect(guess.priceStatus).toBe("no_live_comps");
    expect(guess.priceSource).toBe("heuristic");
    expect(guess.confidence).toBe("low");
    expect(guess.estimatedMaxEx).not.toBeNull();
    expect(conversionConsistent(guess.recommendedStartPrice!)).toBe(true);
  });

  it("returns no_live_comps with exchange_unavailable when the exchange is down", async () => {
    const f = (async () => new Response("down", { status: 500 })) as typeof fetch;
    const out = await priceItemWithComps({ item_text: RING, liveComps: true, trade: trade(f) });
    expect(out.pricingMethod).toBe("heuristic_fallback");
    expect(out.priceStatus).toBe("no_live_comps");
    expect(out.priceSource).toBe("none");
    expect(out.emptyReason).toBe("exchange_unavailable");
    expect(out.estimatedMinChaos).toBeNull();
    expect(out.estimatedMaxChaos).toBeNull();
    expect(out.recommendedStartPrice).toBeNull();
    expect(out.compSearchUrl).toBeTruthy();
    expect(out.comps.fallbackReason).toMatch(/rates unavailable/);
  });

  it("honours liveComps:false without touching the network", async () => {
    const f = (async () => {
      throw new Error("network used");
    }) as typeof fetch;
    const out = await priceItemWithComps({ item_text: RING, liveComps: false, trade: trade(f) });
    expect(out.pricingMethod).toBe("heuristic_fallback");
    expect(out.priceStatus).toBe("no_live_comps");
    expect(out.priceSource).toBe("none");
    expect(out.emptyReason).toBe("live_disabled");
    expect(out.estimatedMaxDiv).toBeNull();
    expect(out.compSearchUrl).toBeTruthy();
  });

  it("summarizes quartiles and drops Tukey outliers", () => {
    const s = summarizeCompPrices([8, 10, 11, 12, 13, 15, 16, 18, 400]);
    expect(s.removed).toBe(1);
    expect(s.median).toBe(12.5);
  });
});

describe("EXILE_MCP_POESESSID", () => {
  const SECRET = "0123456789abcdef0123456789abcdef";

  it("sends the cookie on Trade2 search, fetch and exchange only, and never leaks it", async () => {
    process.env.EXILE_MCP_POESESSID = SECRET;
    const base = recordedTrade2Fetch(pack);
    const seen: Array<{ url: string; cookie: string | null }> = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), cookie: new Headers(init?.headers).get("cookie") });
      return base(input, init);
    }) as typeof fetch;
    const out = await priceItemWithComps({ item_text: RING, liveComps: true, trade: trade(f) });
    expect(seen.some((s) => s.url.includes("/exchange/"))).toBe(true);
    expect(seen.some((s) => s.url.includes("/search/"))).toBe(true);
    expect(seen.some((s) => s.url.includes("/fetch/"))).toBe(true);
    for (const s of seen) expect(s.cookie).toBe(`POESESSID=${SECRET}`);
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  it("stays anonymous without the env var or with a malformed value", async () => {
    for (const v of [undefined, "bad value;x=1"]) {
      if (v) process.env.EXILE_MCP_POESESSID = v;
      const base = recordedTrade2Fetch(pack);
      const cookies: Array<string | null> = [];
      const f = (async (input: string | URL | Request, init?: RequestInit) => {
        cookies.push(new Headers(init?.headers).get("cookie"));
        return base(input, init);
      }) as typeof fetch;
      await priceItemWithComps({ item_text: RING, liveComps: true, trade: trade(f) });
      expect(cookies.length).toBeGreaterThan(0);
      expect(cookies.every((c) => c === null)).toBe(true);
    }
  });
});

describe("real-question evals", () => {
  it("passes every active case with zero pending cases", async () => {
    const r = await runRealQuestionEval();
    expect(r.failed).toBe(0);
    expect(r.passed).toBe(12);
    expect(r.pending).toBe(0);
    expect(r.total).toBe(12);
    expect(r.results.find((x) => x.id === "helmet-subterfuge-mask")?.status).toBe("pass");
    for (const id of [
      "craft-crimson-copper-ilvl82",
      "craft-weapon-essence-on-ring",
      "craft-plan-no-impossible-annul",
      "mechanics-quiver-flat-ele",
      "boss-readiness-xesht",
      "meta-snapshot-auto-peers",
    ]) {
      expect(r.results.find((x) => x.id === id)?.status, id).toBe("pass");
    }
  });
});

describe("poe2_price_item MCP tool", () => {
  it("uses live comps through the handler and honours live_comps:false", async () => {
    const handle = createExileMcpMcpHandler({ liveComps: true, tradeFetchImpl: recordedTrade2Fetch(pack) });
    const call = async (args: Record<string, unknown>) => {
      const res = await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "poe2_price_item", arguments: { item_text: RING, ...args } } });
      return JSON.parse((res!.result as { content: Array<{ text: string }> }).content[0]!.text);
    };
    expect((await call({})).pricingMethod).toBe("live_comps");
    expect((await call({ live_comps: false })).pricingMethod).toBe("heuristic_fallback");
  });
});

describe("live-item comp pricing regressions", () => {
  const TEMPEST_VEIL = [
    "Item Class: Helmets",
    "Rarity: Rare",
    "Tempest Veil",
    "Twilight Tiara",
    "--------",
    "Quality: +20% (augmented)",
    "Energy Shield: 448 (augmented)",
    "--------",
    "Item Level: 82",
    "--------",
    "+45 to maximum Energy Shield",
    "110% increased Energy Shield",
    "+32% to Fire Resistance",
    "16% reduced Attribute Requirements",
    "--------",
    "Corrupted",
  ].join("\n");

  const GRIM_PALM = [
    "Item Class: Gloves",
    "Rarity: Rare",
    "Grim Palm",
    "Polished Bracers",
    "--------",
    "Quality: +20% (augmented)",
    "Armour: 185 (augmented)",
    "Evasion Rating: 185 (augmented)",
    "--------",
    "Item Level: 82",
    "--------",
    "Adds 21 to 37 Cold Damage to Attacks",
    "Adds 3 to 53 Lightning Damage to Attacks (fractured)",
    "16% increased Attack Speed",
    "Gain Deflection Rating equal to 22% of Evasion Rating",
    "16% reduced Attribute Requirements",
    "--------",
    "Fractured Item",
  ].join("\n");

  const WOE_KNUCKLE = [
    "Item Class: Rings",
    "Rarity: Rare",
    "Woe Knuckle",
    "Amethyst Ring",
    "--------",
    "Item Level: 82",
    "--------",
    "+19% to Chaos Resistance (implicit)",
    "--------",
    "Adds 22 to 38 Cold Damage to Attacks",
    "Adds 4 to 68 Lightning Damage to Attacks",
    "+42 to Strength",
    "+38 to Dexterity",
    "--------",
    "Fractured Item",
  ].join("\n");

  const makeMockTradeFetch = (
    searchBodies: any[],
    opts?: {
      emptyUntilLevel?: number;
      chaosPerDiv?: number;
      chaosPerEx?: number;
      exPerDiv?: number;
      listings?: Array<{ amount: number; currency: string }>;
    },
  ): typeof fetch => {
    const cpd = opts?.chaosPerDiv ?? 30.5;
    const cpe = opts?.chaosPerEx ?? 0.13;
    const epd = opts?.exPerDiv ?? 235;
    const listings = opts?.listings ?? [
      { amount: 12, currency: "divine" },
      { amount: 14, currency: "divine" },
      { amount: 15, currency: "divine" },
      { amount: 16, currency: "divine" },
      { amount: 18, currency: "divine" },
    ];
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/trade2/exchange/")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        const have = body?.query?.have?.[0];
        const want = body?.query?.want?.[0];
        if (have === "chaos" && want === "divine") {
          return new Response(JSON.stringify({ result: { o1: { listing: { offers: [{ exchange: { currency: "chaos", amount: cpd }, item: { currency: "divine", amount: 1 } }] } } } }), { status: 200 });
        }
        if (have === "chaos" && want === "exalted") {
          return new Response(JSON.stringify({ result: { o1: { listing: { offers: [{ exchange: { currency: "chaos", amount: cpe }, item: { currency: "exalted", amount: 1 } }] } } } }), { status: 200 });
        }
        if (have === "exalted" && want === "divine") {
          return new Response(JSON.stringify({ result: { o1: { listing: { offers: [{ exchange: { currency: "exalted", amount: epd }, item: { currency: "divine", amount: 1 } }] } } } }), { status: 200 });
        }
      }
      if (url.includes("/api/trade2/search/")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        searchBodies.push(body);
        if (opts?.emptyUntilLevel != null && searchBodies.length <= opts.emptyUntilLevel) {
          return new Response(JSON.stringify({ id: `Q${searchBodies.length}`, total: 0, result: [] }), { status: 200 });
        }
        const ids = listings.map((_, i) => `item_${i}`);
        return new Response(JSON.stringify({ id: `Q${searchBodies.length}`, total: ids.length, result: ids }), { status: 200 });
      }
      if (url.includes("/api/trade2/fetch/")) {
        const result = listings.map((price, i) => ({
          id: `item_${i}`,
          listing: { price: { amount: price.amount, currency: price.currency, type: "~price" }, indexed: "2026-01-01T00:00:00Z", account: { name: `acc_${i}` } },
          item: { name: "Mock", typeLine: "Mock", ilvl: 82, properties: [], explicitMods: [] },
        }));
        return new Response(JSON.stringify({ result }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
  };

  it("strips item-state footers like Fractured Item, Corrupted, Mirrored, Sanctified from explicits", () => {
    for (const footer of ["Fractured Item", "Corrupted", "Twice Corrupted", "Mirrored", "Sanctified", "Split"]) {
      const parsed = parsePoe2Item(`${GRIM_PALM.replace(/Fractured Item$/, footer)}`);
      expect(parsed.explicits).not.toContain(footer);
    }
    expect(parsePoe2Item(TEMPEST_VEIL).corrupted).toBe(true);
    expect(parsePoe2Item(TEMPEST_VEIL).explicits).not.toContain("Corrupted");
    expect(parsePoe2Item(GRIM_PALM).fractured).toBe(true);
    expect(parsePoe2Item(GRIM_PALM).explicits).not.toContain("Fractured Item");
  });

  it("Tempest Veil (448 ES corrupted Twilight Tiara) passes min_es and corrupted:true across relaxation levels", async () => {
    const bodies: any[] = [];
    const out = await priceItemWithComps({
      item_text: TEMPEST_VEIL,
      liveComps: true,
      trade: trade(makeMockTradeFetch(bodies, { emptyUntilLevel: 2, listings: [{ amount: 2.5, currency: "divine" }, { amount: 3, currency: "divine" }, { amount: 3.2, currency: "divine" }] })),
    });
    expect(out.pricingMethod).toBe("live_comps");
    expect(out.comps.usedLevel).toBe(2);
    // Level 0-1: 90% of 448 = 403; Level 2: 85% of 448 = 380
    expect(bodies[0].query.filters.equipment_filters.filters.es.min).toBe(403);
    expect(bodies[1].query.filters.equipment_filters.filters.es.min).toBe(403);
    expect(bodies[2].query.filters.equipment_filters.filters.es.min).toBe(380);
    expect(bodies[0].query.filters.misc_filters.filters.corrupted.option).toBe("true");
    expect(bodies[2].query.filters.misc_filters.filters.corrupted.option).toBe("true");
  });

  it("Grim Palm keeps BOTH Cold and fractured Lightning damage in level-0 with average-based min and filters fluff mods", async () => {
    const bodies: any[] = [];
    const out = await priceItemWithComps({
      item_text: finished(GRIM_PALM),
      liveComps: true,
      trade: trade(makeMockTradeFetch(bodies)),
    });
    expect(out.pricingMethod).toBe("live_comps");
    expect(out.comps.levels[0]!.error).toBeUndefined();
    const filters0: Array<{ id: string; value?: { min?: number } }> = bodies[0].query.stats[0].filters;
    expect(filters0.length).toBeGreaterThanOrEqual(4);
    // Cold (21+37)/2 = 29 -> floor(29 * 0.85) = 24; Lightning (3+53)/2 = 28 -> floor(28 * 0.85) = 23
    const mins = filters0.map((f) => f.value?.min);
    expect(mins).toContain(24);
    expect(mins).toContain(23);
    // Fluff mod "16% reduced Attribute Requirements" must not be sent
    expect(out.comps.levels[0]!.stats.join("|")).not.toMatch(/Attribute Requirements/i);
    // Defences on gloves also included
    expect(bodies[0].query.filters.equipment_filters.filters.ar.min).toBe(Math.floor(185 * 0.9));
    expect(bodies[0].query.filters.equipment_filters.filters.ev.min).toBe(Math.floor(185 * 0.9));
  });

  it("Woe Knuckle includes double-T1 flat Cold + Lightning (average min) and dual-attribute pseudo", async () => {
    const bodies: any[] = [];
    const out = await priceItemWithComps({
      item_text: finished(WOE_KNUCKLE),
      liveComps: true,
      trade: trade(makeMockTradeFetch(bodies)),
    });
    expect(out.pricingMethod).toBe("live_comps");
    const filters0: Array<{ id: string; value?: { min?: number } }> = bodies[0].query.stats[0].filters;
    // Cold (22+38)/2 = 30 -> floor(30 * 0.85) = 25; Lightning (4+68)/2 = 36 -> floor(36 * 0.85) = 30
    const mins = filters0.map((f) => f.value?.min);
    expect(mins).toContain(25);
    expect(mins).toContain(30);
    expect(filters0.some((f) => f.id === "pseudo.pseudo_total_attributes")).toBe(true);
  });

  it("fixes exaltedPerDivine vs chaosPerDivine conflation when chaos>exalted returns 1", async () => {
    const bodies: any[] = [];
    const out = await priceItemWithComps({
      item_text: finished(WOE_KNUCKLE),
      liveComps: true,
      trade: trade(makeMockTradeFetch(bodies, { chaosPerDiv: 30.5, chaosPerEx: 1, exPerDiv: 235 })),
    });
    expect(out.pricingMethod).toBe("live_comps");
    expect(out.comps.rates?.chaosPerDivine).toBe(30.5);
    expect(out.comps.rates?.exaltedPerDivine).toBe(235);
    expect(out.comps.rates?.chaosPerExalted).toBeCloseTo(30.5 / 235, 4);
    expect(out.divineInExalted).toBe(235);
  });

  it("drops exact base on L1 before relaxing stats and rejects diluted L2 floods", async () => {
    const bodies: any[] = [];
    let searchIdx = 0;
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/exchange/")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        const have = body.query?.have?.[0];
        const want = body.query?.want?.[0];
        if (have === "chaos" && want === "divine") {
          return new Response(
            JSON.stringify({ result: { a: { listing: { offers: [{ exchange: { amount: 30, currency: "chaos" }, item: { amount: 1, currency: "divine" } }] } } } }),
            { status: 200 },
          );
        }
        if (have === "exalted" && want === "divine") {
          return new Response(
            JSON.stringify({ result: { a: { listing: { offers: [{ exchange: { amount: 200, currency: "exalted" }, item: { amount: 1, currency: "divine" } }] } } } }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({ result: { a: { listing: { offers: [{ exchange: { amount: 0.15, currency: "chaos" }, item: { amount: 1, currency: "exalted" } }] } } } }),
          { status: 200 },
        );
      }
      if (url.includes("/search/")) {
        bodies.push(JSON.parse(String(init?.body ?? "{}")));
        const idx = searchIdx++;
        if (idx === 0) return new Response(JSON.stringify({ id: "QL0", total: 2, result: ["l0a", "l0b"] }), { status: 200 });
        if (idx === 1) return new Response(JSON.stringify({ id: "QL1", total: 2, result: ["l1a", "l1b"] }), { status: 200 });
        return new Response(
          JSON.stringify({ id: "QL2", total: 208, result: ["l2a", "l2b", "l2c", "l2d", "l2e", "l2f"] }),
          { status: 200 },
        );
      }
      if (url.includes("/fetch/")) {
        if (url.includes("l0a") || url.includes("l1a")) {
          return new Response(
            JSON.stringify({
              result: [
                { id: "a", listing: { price: { amount: 25, currency: "divine" } }, item: { name: "High A" } },
                { id: "b", listing: { price: { amount: 35, currency: "divine" } }, item: { name: "High B" } },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            result: [1, 2, 3, 4, 5, 6].map((n) => ({
              id: `c${n}`,
              listing: { price: { amount: 2, currency: "divine" } },
              item: { name: `Cheap ${n}` },
            })),
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const out = await priceItemWithComps({ item_text: finished(WOE_KNUCKLE), liveComps: true, trade: trade(f) });
    expect(out.priceSource).toBe("live_comps");
    expect(bodies[0].query.type).toBe("Amethyst Ring");
    expect(bodies[1].query.type).toBeUndefined();
    expect(out.comps.usedLevel).toBeLessThanOrEqual(1);
    expect(out.priceStatus).toBe("thin_market");
    expect(out.emptyReason).toBe("thin_comps");
    expect(out.comps.listings.length).toBeGreaterThanOrEqual(2);
    expect(out.estimatedMinDiv).toBeNull();
  });

  it("rejects diluted Level-1 base-drop floods when Level-0 has 2+ high-value comps", async () => {
    const bodies: any[] = [];
    let searchIdx = 0;
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/exchange/")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        const have = body.query?.have?.[0];
        const want = body.query?.want?.[0];
        if (have === "chaos" && want === "divine") {
          return new Response(
            JSON.stringify({ result: { a: { listing: { offers: [{ exchange: { amount: 30, currency: "chaos" }, item: { amount: 1, currency: "divine" } }] } } } }),
            { status: 200 },
          );
        }
        if (have === "exalted" && want === "divine") {
          return new Response(
            JSON.stringify({ result: { a: { listing: { offers: [{ exchange: { amount: 266, currency: "exalted" }, item: { amount: 1, currency: "divine" } }] } } } }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({ result: { a: { listing: { offers: [{ exchange: { amount: 30 / 266, currency: "chaos" }, item: { amount: 1, currency: "exalted" } }] } } } }),
          { status: 200 },
        );
      }
      if (url.includes("/search/")) {
        bodies.push(JSON.parse(String(init?.body ?? "{}")));
        const idx = searchIdx++;
        if (idx === 0) return new Response(JSON.stringify({ id: "QL0", total: 2, result: ["l0a", "l0b"] }), { status: 200 });
        return new Response(
          JSON.stringify({ id: "QL1", total: 80, result: ["l1a", "l1b", "l1c", "l1d", "l1e", "l1f"] }),
          { status: 200 },
        );
      }
      if (url.includes("/fetch/")) {
        if (url.includes("l0a")) {
          return new Response(
            JSON.stringify({
              result: [
                { id: "l0a", listing: { price: { amount: 28, currency: "divine" } }, item: { name: "GG A" } },
                { id: "l0b", listing: { price: { amount: 34, currency: "divine" } }, item: { name: "GG B" } },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            result: [1, 2, 3, 4, 5, 6].map((n) => ({
              id: `l1${n}`,
              listing: { price: { amount: 2, currency: "divine" } },
              item: { name: `Junk ${n}` },
            })),
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const out = await priceItemWithComps({ item_text: finished(WOE_KNUCKLE), liveComps: true, trade: trade(f) });
    expect(out.priceStatus).toBe("thin_market");
    expect(out.emptyReason).toBe("thin_comps");
    expect(out.priceSource).toBe("live_comps");
    expect(out.comps.usedLevel).toBe(0);
    expect(out.estimatedMinDiv).toBeNull();
    expect(out.estimatedMaxDiv).toBeNull();
    expect(out.comps.listings).toHaveLength(2);
    expect(out.comps.listings[0]!.divEquivalent).toBe(28);
    expect(out.comps.listings[1]!.divEquivalent).toBe(34);
  });

  it("guards Level-1 relaxation with same category, min_ilvl >= ilvl - 3, and cheapest-cluster seller deduplication (no spread_sample)", async () => {
    const bodies: any[] = [];
    const fetchedIds: string[] = [];
    let searchIdx = 0;
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/exchange/")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        const have = body.query?.have?.[0];
        const want = body.query?.want?.[0];
        if (have === "chaos" && want === "divine") {
          return new Response(
            JSON.stringify({ result: { a: { listing: { offers: [{ exchange: { amount: 30, currency: "chaos" }, item: { amount: 1, currency: "divine" } }] } } } }),
            { status: 200 },
          );
        }
        if (have === "exalted" && want === "divine") {
          return new Response(
            JSON.stringify({ result: { a: { listing: { offers: [{ exchange: { amount: 266, currency: "exalted" }, item: { amount: 1, currency: "divine" } }] } } } }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({ result: { a: { listing: { offers: [{ exchange: { amount: 30 / 266, currency: "chaos" }, item: { amount: 1, currency: "exalted" } }] } } } }),
          { status: 200 },
        );
      }
      if (url.includes("/search/")) {
        bodies.push(JSON.parse(String(init?.body ?? "{}")));
        const idx = searchIdx++;
        if (idx === 0) return new Response(JSON.stringify({ id: "QL0", total: 0, result: [] }), { status: 200 });
        const ids = Array.from({ length: 30 }, (_, k) => `id_${k}`);
        return new Response(JSON.stringify({ id: "QL1", total: 30, result: ids }), { status: 200 });
      }
      if (url.includes("/fetch/")) {
        const rawIds = url.split("/fetch/")[1]!.split("?")[0]!.split(",");
        fetchedIds.push(...rawIds);
        return new Response(
          JSON.stringify({
            result: rawIds.map((id) => {
              const k = Number(id.replace("id_", ""));
              // Seller "bait_seller" lists 3 cheap copies at 1 div -> deduped to 1 entry
              const isBait = k < 3;
              const amt = isBait ? 1 : 10 + k;
              return {
                id,
                listing: {
                  price: { amount: amt, currency: "divine" },
                  account: { name: isBait ? "bait_seller" : `seller_${k}` },
                  indexed: "2026-01-01T00:00:00Z",
                },
                item: { name: `Comp ${k}`, typeLine: "Amethyst Ring", ilvl: 81, explicitMods: ["+30% to Fire Resistance"] },
              };
            }),
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const out = await priceItemWithComps({ item_text: finished(WOE_KNUCKLE), liveComps: true, trade: trade(f) });
    expect(out.pricingMethod).toBe("live_comps");
    expect(out.priceStatus).toBe("live_verified");
    expect(out.comps.usedLevel).toBe(1);
    expect(bodies[1].query.filters.type_filters.filters.category.option).toBe("accessory.ring");
    expect(bodies[1].query.filters.type_filters.filters.ilvl.min).toBe(79);
    // The price comes from the cheapest cluster (id_0..id_9); the dearer ones read after it only teach what modifiers are worth.
    expect(fetchedIds.slice(0, 10).every((id) => Number(id.replace("id_", "")) < 10)).toBe(true);
    // 3 bait listings from the same seller are deduplicated down to 1 (total 8 sellers), and Tukey removes the 1-div bait outlier -> Comp 3 is cheapest kept.
    expect(out.comps.count + out.comps.outliersRemoved).toBe(8);
    expect(out.comps.outliersRemoved).toBe(1);
    expect(out.comps.listings[0]!.name).toBe("Comp 3");
    expect(out.comps.listings[0]!.baseType).toBe("Amethyst Ring");
    expect(out.comps.listings[0]!.ilvl).toBe(81);
    expect(out.comps.listings[0]!.keyRolls).toEqual(["+30% to Fire Resistance"]);
  });

  it("comps unique items directly via unique_name, corrupted, and min_sockets instead of unconditional heuristic_fallback", async () => {
    const UNIQUE_ITEM = [
      "Item Class: Belts",
      "Rarity: Unique",
      "Headhunter",
      "Heavy Belt",
      "--------",
      "Item Level: 82",
      "--------",
      "Has 2 Charm Slots (implicit)",
      "--------",
      "+48 to Strength",
      "+42 to Dexterity",
      "+55 to maximum Life",
    ].join("\n");

    const bodies: any[] = [];
    const out = await priceItemWithComps({
      item_text: UNIQUE_ITEM,
      liveComps: true,
      trade: trade(
        makeMockTradeFetch(bodies, {
          listings: [
            { amount: 45, currency: "divine" },
            { amount: 48, currency: "divine" },
            { amount: 50, currency: "divine" },
            { amount: 52, currency: "divine" },
            { amount: 55, currency: "divine" },
          ],
        }),
      ),
    });
    expect(out.pricingMethod).toBe("live_comps");
    expect(bodies[0].query.name).toBe("Headhunter");
    expect(bodies.every((b) => b.query.type === "Heavy Belt")).toBe(true);
    expect(bodies[0].query.filters.misc_filters.filters.corrupted.option).toBe("false");
    expect(out.estimatedMinDiv).toBeGreaterThanOrEqual(45);
  });

  it.each([
    ["Runemastered Vampiric Longsword", "Runemastered Vampiric Longsword"],
    ["Vampiric Longsword", "Vampiric Longsword"],
    ["Some Future Longsword", undefined],
  ])("searches a unique only among copies on its own base (%s)", async (base, type) => {
    const bodies: any[] = [];
    await priceItemWithComps({
      item_text: ["Rarity: Unique", "Agnar", base, "--------", "Item Level: 80", "--------", "+7.29% to Critical Hit Chance", "--------", "Corrupted"].join("\n"),
      liveComps: true,
      trade: trade(makeMockTradeFetch(bodies)),
    });
    expect(bodies.length).toBeGreaterThan(0);
    expect(bodies.every((b) => b.query.name === "Agnar" && b.query.type === type)).toBe(true);
  });

  it("parses weapon DPS/pDPS/eDPS/Chaos/APS/Spirit/CharmSlots and passes min_pdps/min_edps/min_dps in levelParams", async () => {
    const BOW = [
      "Item Class: Bows",
      "Rarity: Rare",
      "Bramble Horn",
      "Warmonger Bow",
      "--------",
      "Quality: +24% (augmented)",
      "Physical Damage: 200-400 (augmented)",
      "Elemental Damage: 50-100 (augmented), 30-70 (augmented)",
      "Attacks per Second: 1.50 (augmented)",
      "Critical Hit Chance: 8.50%",
      "--------",
      "Sockets: S S S",
      "--------",
      "Item Level: 82",
      "--------",
      "150% increased Physical Damage",
      "20% increased Attack Speed",
    ].join("\n");

    const metrics = extractItemHeaderMetrics(BOW);
    expect(metrics.pdps).toBe(450);
    expect(metrics.edps).toBe(187.5);
    expect(metrics.dps).toBe(637.5);
    expect(metrics.aps).toBe(1.5);
    expect(metrics.critChance).toBe(8.5);

    const bodies: any[] = [];
    const out = await priceItemWithComps({
      item_text: BOW,
      liveComps: true,
      trade: trade(makeMockTradeFetch(bodies)),
    });
    expect(out.pricingMethod).toBe("live_comps");
    // Level 0 passes BOTH base_type AND category, plus min_dps/min_pdps, min_quality, min_rune_sockets, corrupted:false
    expect(bodies[0].query.type).toBe("Warmonger Bow");
    expect(bodies[0].query.filters.type_filters.filters.category.option).toBe("weapon.bow");
    expect(bodies[0].query.filters.equipment_filters.filters.dps.min).toBe(Math.floor(637.5 * 0.9));
    expect(bodies[0].query.filters.equipment_filters.filters.pdps.min).toBe(Math.floor(450 * 0.9));
    expect(bodies[0].query.filters.type_filters.filters.quality.min).toBe(24);
    expect(bodies[0].query.filters.equipment_filters.filters.rune_sockets.min).toBe(3);

    const loose: any[] = [];
    await priceItemWithComps({
      item_text: BOW,
      liveComps: true,
      trade: trade(makeMockTradeFetch(loose)),
      ignore: { traits: ["sockets", "corruption", "quality", "ilvl"], lines: ["Physical Damage: 200-400", "20% increased Attack Speed"] },
    });
    expect(bodies[0].query.filters.misc_filters.filters.corrupted).toBeDefined();
    expect(loose[0].query.type).toBe("Warmonger Bow");
    expect(JSON.stringify(loose[0])).not.toMatch(/rune_sockets|corrupted|"quality"|"ilvl"|dps"/);
    expect(bodies[0].query.filters.misc_filters.filters.gem_sockets).toBeUndefined();
    expect(bodies[0].query.filters.misc_filters.filters.corrupted.option).toBe("false");
  });

  it("never relaxes Jewels below 2 mods and refuses 1-mod jewel floor", async () => {
    const JEWEL = [
      "Item Class: Jewels",
      "Rarity: Rare",
      "Blight Shard",
      "Sapphire",
      "--------",
      "Item Level: 82",
      "--------",
      "15% increased maximum Energy Shield",
      "12% increased Spell Damage",
      "4% increased Cast Speed",
    ].join("\n");

    const bodies: any[] = [];
    const out = await priceItemWithComps({
      item_text: JEWEL,
      liveComps: true,
      trade: trade(makeMockTradeFetch(bodies, { emptyUntilLevel: 10 })),
    });
    expect(out.pricingMethod).toBe("heuristic_fallback");
    // Every attempted level for a Jewel must have >= 2 stat filters (never relaxed to 1 mod)
    expect(bodies.length).toBeGreaterThan(0);
    for (const b of bodies) {
      expect(b.query.stats[0].filters.length).toBeGreaterThanOrEqual(2);
    }
  });

  it("resolves local scope via bases-1.0.json for Tiara/Bracers/Jacket/Hammer/Maul and fixes isExceptionalSockets", () => {
    expect(resolveTrade2StatId("100% increased Energy Shield", { base_type: "Twilight Tiara" })?.id).toBe("explicit.stat_4015621042");
    expect(resolveTrade2StatId("100% increased Evasion Rating", { base_type: "Polished Bracers" })?.id).toBe("explicit.stat_124859000");
    expect(resolveTrade2StatId("100% increased Physical Damage", { base_type: "Ironwood Greathammer" })?.id).toBe("explicit.stat_1509134228");
    expect(resolveTrade2StatId("100% increased Physical Damage", { base_type: "Oak Greathammer" })?.id).toBe("explicit.stat_1509134228");

    expect(isExceptionalSocketsForClass("Body Armours", 2)).toBe(false);
    expect(isExceptionalSocketsForClass("Body Armours", 3)).toBe(true);
    expect(isExceptionalSocketsForClass("Bows", 2)).toBe(false);
    expect(isExceptionalSocketsForClass("Bows", 3)).toBe(true);
    expect(isExceptionalSocketsForClass("Helmets", 1)).toBe(false);
    expect(isExceptionalSocketsForClass("Helmets", 2)).toBe(true);
    expect(isExceptionalSocketsForClass("Gloves", 2)).toBe(true);
    expect(isExceptionalSocketsForClass("Boots", 2)).toBe(true);
    expect(isExceptionalSocketsForClass("One Hand Swords", 2)).toBe(true);
    expect(isExceptionalSocketsForClass("Foci", 2)).toBe(false);
  });
});

describe("clean crafting-base valuation (Pandemonium Bane regression)", () => {
  const PANDEMONIUM_BANE = [
    "Item Class: Bows",
    "Rarity: Rare",
    "Pandemonium Bane",
    "Warmonger Bow",
    "--------",
    "Item Level: 82",
    "--------",
    '{ Prefix Modifier "Merciless" (Tier: 1) — Damage, Physical, Attack }',
    "177(170-179)% increased Physical Damage",
  ].join("\n");

  const MAGIC_MERCILESS_BOW = [
    "Item Class: Bows",
    "Rarity: Magic",
    "Merciless Warmonger Bow",
    "--------",
    "Item Level: 82",
    "--------",
    '{ Prefix Modifier "Merciless" (Tier: 1) — Damage, Physical, Attack }',
    "177(170-179)% increased Physical Damage",
  ].join("\n");

  const FRACTURED_MERCILESS_BOW = [
    "Item Class: Bows",
    "Rarity: Rare",
    "Pandemonium Bane",
    "Warmonger Bow",
    "--------",
    "Item Level: 82",
    "--------",
    "177(170-179)% increased Physical Damage (fractured)",
    "--------",
    "Fractured Item",
  ].join("\n");

  const CORRUPTED_MERCILESS_BOW = [
    "Item Class: Bows",
    "Rarity: Rare",
    "Pandemonium Bane",
    "Warmonger Bow",
    "--------",
    "Item Level: 82",
    "--------",
    "177(170-179)% increased Physical Damage",
    "--------",
    "Corrupted",
  ].join("\n");

  const makeExchangeAndSearchFetch = (
    searchBodies: any[],
    onSearch: (body: any, callIndex: number) => { total: number; listings: Array<{ amount: number; currency: string }> },
  ): typeof fetch => {
    const listingsByQuery = new Map<string, Array<{ amount: number; currency: string }>>();
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/trade2/exchange/")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        const have = body?.query?.have?.[0];
        const want = body?.query?.want?.[0];
        if (have === "chaos" && want === "divine") {
          return new Response(
            JSON.stringify({ result: { o1: { listing: { offers: [{ exchange: { currency: "chaos", amount: 30 }, item: { currency: "divine", amount: 1 } }] } } } }),
            { status: 200 },
          );
        }
        if (have === "chaos" && want === "exalted") {
          return new Response(
            JSON.stringify({ result: { o1: { listing: { offers: [{ exchange: { currency: "chaos", amount: 0.12 }, item: { currency: "exalted", amount: 1 } }] } } } }),
            { status: 200 },
          );
        }
        if (have === "exalted" && want === "divine") {
          return new Response(
            JSON.stringify({ result: { o1: { listing: { offers: [{ exchange: { currency: "exalted", amount: 250 }, item: { currency: "divine", amount: 1 } }] } } } }),
            { status: 200 },
          );
        }
      }
      if (url.includes("/api/trade2/search/")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        const idx = searchBodies.length;
        searchBodies.push(body);
        const res = onSearch(body, idx);
        const qid = `QCLEAN_${idx}`;
        listingsByQuery.set(qid, res.listings);
        const ids = res.listings.map((_, k) => `${qid}_item_${k}`);
        return new Response(JSON.stringify({ id: qid, total: res.total, result: ids }), { status: 200 });
      }
      if (url.includes("/api/trade2/fetch/")) {
        const rawIds = url.split("/fetch/")[1]!.split("?")[0]!.split(",");
        const qid = rawIds[0]!.split("_item_")[0]!;
        const listings = listingsByQuery.get(qid) ?? [];
        const result = rawIds.map((id) => {
          const k = Number(id.split("_item_")[1]);
          const price = listings[k]!;
          return {
            id,
            listing: { price: { amount: price.amount, currency: price.currency, type: "~price" }, indexed: "2026-01-01T00:00:00Z", account: { name: `acc_${k}` } },
            item: { name: "Warmonger Bow", typeLine: "Warmonger Bow", ilvl: 82, properties: [], explicitMods: ["177% increased Physical Damage"] },
          };
        });
        return new Response(JSON.stringify({ result }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
  };

  it("recognizes 1-mod ilvl 82 Merciless Rare Warmonger Bow as a clean crafting base in heuristic pricing (never vendor)", () => {
    const h = pricePoe2Item({ item_text: PANDEMONIUM_BANE, divine_in_exalted: 250, chaos_per_divine: 30 });
    const assessment = assessCleanCraftingBase(h.item, h.modBreakdown);
    expect(assessment.isCleanCraftingBase).toBe(true);
    expect(assessment.totalExplicitMods).toBe(1);
    expect(assessment.openAffixes).toBe(5);
    expect(assessment.hasT1).toBe(true);
    expect(assessment.minCompIlvl).toBe(82);

    expect(h.tierBand).not.toBe("vendor");
    expect(h.tierBand).not.toBe("below_average");
    expect(h.estimatedMinDiv).toBeGreaterThanOrEqual(1);
    expect(h.sellingTips.some((t) => /clean 1-mod crafting base/i.test(t))).toBe(true);
  });

  it("cross-references clean Magic crafting-base comps (27-40 div) when 1-mod Rare open_affixes comps are 0", async () => {
    const bodies: any[] = [];
    const fetchImpl = makeExchangeAndSearchFetch(bodies, (body) => {
      const rarity = body?.query?.filters?.type_filters?.filters?.rarity?.option;
      if (rarity === "rare") {
        return { total: 0, listings: [] };
      }
      if (rarity === "magic") {
        return {
          total: 21,
          listings: [
            { amount: 27, currency: "divine" },
            { amount: 29, currency: "divine" },
            { amount: 30, currency: "divine" },
            { amount: 35, currency: "divine" },
            { amount: 40, currency: "divine" },
            { amount: 40, currency: "divine" },
          ],
        };
      }
      // If an unfiltered nonunique query were ever sent, it would return 1,059 bricked 4c rares!
      return {
        total: 1059,
        listings: Array.from({ length: 10 }, () => ({ amount: 4, currency: "chaos" })),
      };
    });

    const out = await priceItemWithComps({ item_text: PANDEMONIUM_BANE, liveComps: true, trade: trade(fetchImpl) });
    expect(out.pricingMethod).toBe("live_comps");
    expect(out.tierBand).not.toBe("vendor");
    expect(out.recommendedListCurrency).toBe("divine");
    expect(out.estimatedMinDiv).toBeGreaterThanOrEqual(27);
    expect(out.estimatedMaxDiv).toBeLessThanOrEqual(45);

    // Level 0: clean Rare with open_affixes: 4, ilvl 82+, uncorrupted, unfractured, tight T1 roll
    expect(bodies[0].query.type).toBe("Warmonger Bow");
    expect(bodies[0].query.filters.type_filters.filters.rarity.option).toBe("rare");
    expect(bodies[0].query.filters.type_filters.filters.ilvl.min).toBe(82);
    expect(bodies[0].query.filters.misc_filters.filters.corrupted.option).toBe("false");
    expect(bodies[0].query.filters.misc_filters.filters.fractured_item.option).toBe("false");
    const rareFilters0: Array<{ id: string; value?: { min?: number } }> = bodies[0].query.stats[0].filters;
    expect(rareFilters0.some((f) => f.id === "pseudo.pseudo_number_of_empty_affix_mods" && f.value?.min === 4)).toBe(true);
    expect(rareFilters0.some((f) => f.value?.min === Math.floor(177 * 0.97))).toBe(true);

    // Level 1: clean Magic proxy with ilvl 82+, uncorrupted, unfractured
    expect(bodies[1].query.type).toBe("Warmonger Bow");
    expect(bodies[1].query.filters.type_filters.filters.rarity.option).toBe("magic");
    expect(bodies[1].query.filters.type_filters.filters.ilvl.min).toBe(82);
    expect(bodies[1].query.filters.misc_filters.filters.corrupted.option).toBe("false");
    expect(bodies[1].query.filters.misc_filters.filters.fractured_item.option).toBe("false");
    expect(out.caveat).toMatch(/clean Magic crafting-base comps/i);
    expect(out.caveat).toMatch(/Magic-to-Rare Essences/i);
    expect(out.sellingTips.some((t) => /Magic-to-Rare Essences/i.test(t))).toBe(true);
  });

  it("NEVER falls back to unfiltered bricked 6-mod Rares when all clean crafting-base comps are empty", async () => {
    const bodies: any[] = [];
    const fetchImpl = makeExchangeAndSearchFetch(bodies, () => ({ total: 0, listings: [] }));

    const out = await priceItemWithComps({ item_text: PANDEMONIUM_BANE, liveComps: true, trade: trade(fetchImpl) });
    expect(out.pricingMethod).toBe("heuristic_fallback");
    expect(out.priceStatus).toBe("no_live_comps");
    expect(out.priceSource).toBe("none");
    expect(out.estimatedMinDiv).toBeNull();
    expect(out.tierBand).toBeNull();
    expect(out.compSearchUrl).toBeTruthy();
    expect(bodies.length).toBeGreaterThanOrEqual(2);

    // The item level goes last, and only once nothing with it is on sale.
    expect(bodies.slice(0, 2).every((b) => b.query.filters.type_filters.filters.ilvl.min === 82)).toBe(true);
    // Every single query attempted must be guarded (either rarity: "magic" OR rarity: "rare" with open_affixes >= 3)
    for (const b of bodies) {
      const rarity = b?.query?.filters?.type_filters?.filters?.rarity?.option;
      expect(rarity).not.toBe("nonunique");
      expect(b?.query?.filters?.misc_filters?.filters?.corrupted?.option).toBe("false");
      expect(b?.query?.filters?.misc_filters?.filters?.fractured_item?.option).toBe("false");
      if (rarity === "rare") {
        const filters: Array<{ id: string; value?: { min?: number } }> = b.query.stats[0].filters;
        const openAffixFilter = filters.find((f) => f.id === "pseudo.pseudo_number_of_empty_affix_mods");
        expect(openAffixFilter?.value?.min).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("prices clean Magic Merciless Warmonger Bow directly against Magic comps", async () => {
    const bodies: any[] = [];
    const fetchImpl = makeExchangeAndSearchFetch(bodies, () => ({
      total: 15,
      listings: [
        { amount: 30, currency: "divine" },
        { amount: 35, currency: "divine" },
        { amount: 38, currency: "divine" },
        { amount: 40, currency: "divine" },
        { amount: 42, currency: "divine" },
      ],
    }));

    const out = await priceItemWithComps({ item_text: MAGIC_MERCILESS_BOW, liveComps: true, trade: trade(fetchImpl) });
    expect(out.pricingMethod).toBe("live_comps");
    expect(bodies[0].query.filters.type_filters.filters.rarity.option).toBe("magic");
    expect(bodies[0].query.filters.misc_filters.filters.corrupted.option).toBe("false");
    expect(bodies[0].query.filters.misc_filters.filters.fractured_item.option).toBe("false");
    expect(out.estimatedMinDiv).toBeGreaterThanOrEqual(30);
  });

  it("keeps fractured clean crafting bases isolated to fractured:true comps (never mixing with unfractured or Magic)", async () => {
    const bodies: any[] = [];
    const fetchImpl = makeExchangeAndSearchFetch(bodies, () => ({
      total: 6,
      listings: [
        { amount: 165, currency: "divine" },
        { amount: 175, currency: "divine" },
        { amount: 180, currency: "divine" },
        { amount: 185, currency: "divine" },
        { amount: 195, currency: "divine" },
      ],
    }));

    const out = await priceItemWithComps({ item_text: FRACTURED_MERCILESS_BOW, liveComps: true, trade: trade(fetchImpl) });
    expect(out.pricingMethod).toBe("live_comps");
    expect(bodies[0].query.filters.misc_filters.filters.fractured_item.option).toBe("true");
    expect(bodies[0].query.filters.misc_filters.filters.corrupted.option).toBe("false");
    expect(bodies[0].query.filters.type_filters.filters.rarity.option).toBe("rare");
    expect(out.estimatedMinDiv).toBeGreaterThanOrEqual(165);
  });

  it("does NOT classify a corrupted 1-mod item as a clean crafting base", () => {
    const h = pricePoe2Item({ item_text: CORRUPTED_MERCILESS_BOW });
    expect(assessCleanCraftingBase(h.item, h.modBreakdown).isCleanCraftingBase).toBe(false);
  });

  it("preserves non-zero sub-cent divine estimates on cheap 1-exalt unique comps instead of rounding to 0", async () => {
    const cheapUnique = `Item Class: Belts
Rarity: Unique
Midnight Braid
Linen Belt
--------
Item Level: 69
--------
+42 to maximum Mana
+12% to all Elemental Resistances`;
    const bodies: any[] = [];
    const fetchImpl = makeExchangeAndSearchFetch(bodies, () => ({
      total: 8,
      listings: [
        { amount: 1, currency: "exalted" },
        { amount: 1, currency: "exalted" },
        { amount: 1, currency: "exalted" },
        { amount: 1, currency: "exalted" },
        { amount: 2, currency: "exalted" },
        { amount: 2, currency: "exalted" },
      ],
    }));

    const out = await priceItemWithComps({
      item_text: cheapUnique,
      liveComps: true,
      chaos_per_divine: 100,
      divine_in_exalted: 400,
      trade: trade(fetchImpl),
    });
    expect(out.pricingMethod).toBe("live_comps");
    expect(out.estimatedMinDiv).toBeGreaterThan(0);
    expect(out.estimatedMaxDiv).toBeGreaterThan(0);
    expect(out.recommendedStartPrice).not.toContain("~0 div");
  });
});

describe("clean 2-mod fractured crafting-base multi-anchor pricing", () => {
  const FRACTURED_MERCILESS_PLUS_CRIT_BOW = [
    "Item Class: Bows",
    "Rarity: Rare",
    "Storm Bite",
    "Warmonger Bow",
    "--------",
    "Item Level: 82",
    "--------",
    "177(170-179)% increased Physical Damage (fractured)",
    "60(55-60)% increased Critical Hit Chance",
    "--------",
    "Fractured Item",
  ].join("\n");

  const FRACTURED_MERCILESS_PLUS_OF_MANY_BOW = [
    "Item Class: Bows",
    "Rarity: Rare",
    "Gale Horn",
    "Warmonger Bow",
    "--------",
    "Item Level: 82",
    "--------",
    "177(170-179)% increased Physical Damage (fractured)",
    "Bow Attacks fire 2 additional Arrows",
    "--------",
    "Fractured Item",
  ].join("\n");

  const makeMultiAnchorFetch = (
    searchBodies: any[],
    onSearch: (body: any, callIndex: number) => { total: number; listings: Array<{ amount: number; currency: string }> },
  ): typeof fetch => {
    const listingsByQuery = new Map<string, Array<{ amount: number; currency: string }>>();
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/trade2/exchange/")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        const have = body?.query?.have?.[0];
        const want = body?.query?.want?.[0];
        if (have === "chaos" && want === "divine") {
          return new Response(
            JSON.stringify({ result: { o1: { listing: { offers: [{ exchange: { currency: "chaos", amount: 30 }, item: { currency: "divine", amount: 1 } }] } } } }),
            { status: 200 },
          );
        }
        if (have === "chaos" && want === "exalted") {
          return new Response(
            JSON.stringify({ result: { o1: { listing: { offers: [{ exchange: { currency: "chaos", amount: 0.12 }, item: { currency: "exalted", amount: 1 } }] } } } }),
            { status: 200 },
          );
        }
        if (have === "exalted" && want === "divine") {
          return new Response(
            JSON.stringify({ result: { o1: { listing: { offers: [{ exchange: { currency: "exalted", amount: 250 }, item: { currency: "divine", amount: 1 } }] } } } }),
            { status: 200 },
          );
        }
      }
      if (url.includes("/api/trade2/search/")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        const idx = searchBodies.length;
        searchBodies.push(body);
        const res = onSearch(body, idx);
        const qid = `QMULTI_${idx}`;
        listingsByQuery.set(qid, res.listings);
        const ids = res.listings.map((_, k) => `${qid}_item_${k}`);
        return new Response(JSON.stringify({ id: qid, total: res.total, result: ids }), { status: 200 });
      }
      if (url.includes("/api/trade2/fetch/")) {
        const rawIds = url.split("/fetch/")[1]!.split("?")[0]!.split(",");
        const qid = rawIds[0]!.split("_item_")[0]!;
        const listings = listingsByQuery.get(qid) ?? [];
        const result = rawIds.map((id) => {
          const k = Number(id.split("_item_")[1]);
          const price = listings[k]!;
          return {
            id,
            listing: { price: { amount: price.amount, currency: price.currency, type: "~price" }, indexed: "2026-01-01T00:00:00Z", account: { name: `acc_${k}` } },
            item: { name: "Warmonger Bow", typeLine: "Warmonger Bow", ilvl: 82, properties: [], explicitMods: [] },
          };
        });
        return new Response(JSON.stringify({ result }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
  };

  it("anchors fractured Merciless + T1 60% Local Crit bow to bare single-fractured base floor when 2-mod combos return 0", async () => {
    const bodies: any[] = [];
    const fetchImpl = makeMultiAnchorFetch(bodies, (body) => {
      const filters: Array<{ id: string }> = body?.query?.stats?.[0]?.filters ?? [];
      const nonPseudo = filters.filter((f) => !f.id.startsWith("pseudo."));
      if (nonPseudo.length >= 2) {
        return { total: 0, listings: [] };
      }
      // Bare single-fractured Merciless Warmonger Bow floor query
      return {
        total: 6,
        listings: [
          { amount: 160, currency: "divine" },
          { amount: 170, currency: "divine" },
          { amount: 175, currency: "divine" },
          { amount: 185, currency: "divine" },
          { amount: 190, currency: "divine" },
        ],
      };
    });

    const out = await priceItemWithComps({
      item_text: FRACTURED_MERCILESS_PLUS_CRIT_BOW,
      liveComps: true,
      trade: trade(fetchImpl),
    });

    expect(out.pricingMethod).toBe("live_comps");
    expect(out.tierBand).not.toBe("vendor");
    expect(out.fractured_floor_div).toBe(170);
    expect(out.estimatedMinDiv).toBeGreaterThanOrEqual(out.fractured_floor_div!);
    expect(out.comps.fracturedFloor?.div).toBe(170);
    expect(out.caveat).toMatch(/bare single-fractured Warmonger Bow floor/i);
    expect(out.caveat).toMatch(/170 div/i);
    expect(out.sellingTips.some((t) => /bare single-fractured Warmonger Bow floor/i.test(t))).toBe(true);
    expect(conversionConsistent(out.recommendedStartPrice!)).toBe(true);

    // Final query must be the bare single-fractured base floor (NOT the Crit mod!)
    const floorBody = bodies[bodies.length - 1];
    expect(floorBody.query.type).toBe("Warmonger Bow");
    expect(floorBody.query.filters.type_filters.filters.ilvl.min).toBe(82);
    expect(floorBody.query.filters.misc_filters.filters.fractured_item.option).toBe("true");
    expect(floorBody.query.filters.misc_filters.filters.corrupted.option).toBe("false");
    const floorFilters: Array<{ id: string; value?: { min?: number } }> = floorBody.query.stats[0].filters;
    expect(floorFilters).toHaveLength(1);
    expect(floorFilters[0]!.id).toMatch(/^fractured\./);
    expect(floorFilters[0]!.id).toContain("stat_1509134228");
  });

  it("queries bare fractured floor on thin (< minComps) fractured Merciless + of Many combo comps and clamps floor up", async () => {
    const bodies: any[] = [];
    const fetchImpl = makeMultiAnchorFetch(bodies, (body) => {
      const filters: Array<{ id: string }> = body?.query?.stats?.[0]?.filters ?? [];
      const nonPseudo = filters.filter((f) => !f.id.startsWith("pseudo."));
      if (nonPseudo.length >= 2) {
        // Only 3 thin combo comps (< minComps 5) with suspiciously low bait prices below bare base
        return {
          total: 3,
          listings: [
            { amount: 110, currency: "divine" },
            { amount: 120, currency: "divine" },
            { amount: 130, currency: "divine" },
          ],
        };
      }
      // Bare single-fractured floor is 175 div q1
      return {
        total: 5,
        listings: [
          { amount: 170, currency: "divine" },
          { amount: 175, currency: "divine" },
          { amount: 180, currency: "divine" },
          { amount: 185, currency: "divine" },
          { amount: 195, currency: "divine" },
        ],
      };
    });

    const out = await priceItemWithComps({
      item_text: FRACTURED_MERCILESS_PLUS_OF_MANY_BOW,
      liveComps: true,
      trade: trade(fetchImpl),
    });

    expect(out.pricingMethod).toBe("live_comps");
    expect(out.tierBand).not.toBe("vendor");
    expect(out.fractured_floor_div).toBe(175);
    expect(out.estimatedMinDiv).toBeGreaterThanOrEqual(175);
    expect(out.caveat).toMatch(/clamped up to the bare single-fractured base floor/i);
    expect(out.sellingTips.some((t) => /175 div/i.test(t) && /bare single-fractured/i.test(t))).toBe(true);
    expect(conversionConsistent(out.recommendedStartPrice!)).toBe(true);
  });

  it("skips the extra bare fractured floor query when exact 2-mod combo comps already meet minComps", async () => {
    const bodies: any[] = [];
    const fetchImpl = makeMultiAnchorFetch(bodies, () => ({
      total: 6,
      listings: [
        { amount: 240, currency: "divine" },
        { amount: 250, currency: "divine" },
        { amount: 260, currency: "divine" },
        { amount: 270, currency: "divine" },
        { amount: 280, currency: "divine" },
      ],
    }));

    const out = await priceItemWithComps({
      item_text: FRACTURED_MERCILESS_PLUS_CRIT_BOW,
      liveComps: true,
      trade: trade(fetchImpl),
    });

    expect(out.pricingMethod).toBe("live_comps");
    expect(bodies).toHaveLength(1);
    expect(out.fractured_floor_div).toBeUndefined();
    expect(out.estimatedMinDiv).toBeGreaterThanOrEqual(240);
  });

  it("preserves bare fractured base floor on thin 1-comp result without blending heuristic in strict mode", async () => {
    const bodies: any[] = [];
    const fetchImpl = makeMultiAnchorFetch(bodies, (body) => {
      const filters: Array<{ id: string }> = body?.query?.stats?.[0]?.filters ?? [];
      const nonPseudo = filters.filter((f) => !f.id.startsWith("pseudo."));
      if (nonPseudo.length >= 2) {
        return { total: 0, listings: [] };
      }
      return { total: 1, listings: [{ amount: 180, currency: "divine" }] };
    });

    const out = await priceItemWithComps({
      item_text: FRACTURED_MERCILESS_PLUS_CRIT_BOW,
      liveComps: true,
      trade: trade(fetchImpl),
    });

    expect(out.priceStatus).toBe("thin_market");
    expect(out.emptyReason).toBe("thin_comps");
    expect(out.priceSource).toBe("live_comps");
    expect(out.estimatedMinDiv).toBeNull();
    expect(out.estimatedMaxDiv).toBeNull();
    expect(out.tierBand).toBeNull();
    expect(out.fractured_floor_div).toBe(180);
    expect(out.comps.listings).toHaveLength(1);
    expect(out.comps.listings[0]!.divEquivalent).toBe(180);
    expect(out.caveat).toMatch(/180 div/i);
    expect(out.sellingTips.some((t) => /180 div/i.test(t))).toBe(true);

    // When allowHeuristicGuess: true, floor anchor still clamps the heuristic estimate up to 180 div.
    const guessBodies: any[] = [];
    const guessFetch = makeMultiAnchorFetch(guessBodies, (body) => {
      const filters: Array<{ id: string }> = body?.query?.stats?.[0]?.filters ?? [];
      const nonPseudo = filters.filter((f) => !f.id.startsWith("pseudo."));
      if (nonPseudo.length >= 2) {
        return { total: 0, listings: [] };
      }
      return { total: 1, listings: [{ amount: 180, currency: "divine" }] };
    });
    clearTrade2SearchCache();
    clearExchangeRateCache();
    resetTrade2RateLimitState();
    const guess = await priceItemWithComps({
      item_text: FRACTURED_MERCILESS_PLUS_CRIT_BOW,
      liveComps: true,
      allowHeuristicGuess: true,
      trade: trade(guessFetch),
    });
    expect(guess.tierBand).not.toBe("vendor");
    expect(guess.fractured_floor_div).toBe(180);
    expect(guess.estimatedMinDiv).toBeGreaterThanOrEqual(180);
    expect(conversionConsistent(guess.recommendedStartPrice!)).toBe(true);
  });
});

describe("desecrated unique pricing (Heart of the Well Diamond Jewel)", () => {
  const HEART_OF_THE_WELL_CTRL_ALT_C = [
    "Item Class: Jewels",
    "Rarity: Unique",
    "Heart of the Well",
    "Diamond",
    "--------",
    "Limited to: 1",
    "--------",
    "Item Level: 82",
    "--------",
    "{ Desecrated Unique Modifier — Critical }",
    "18(15-25)% increased Critical Hit Chance",
    "{ Desecrated Unique Modifier — Damage, Elemental }",
    "Gain 12(10-15)% of Damage as Extra Cold Damage",
    "{ Unique Modifier }",
    "10% increased Attack Speed",
    "{ Unique Modifier }",
    "Desecrated Prefix",
  ].join("\n");

  const HEART_OF_THE_WELL_PLAIN = [
    "Item Class: Jewels",
    "Rarity: Unique",
    "Heart of the Well",
    "Diamond",
    "--------",
    "Limited to: 1",
    "--------",
    "Item Level: 82",
    "--------",
    "18% increased Critical Hit Chance (desecrated)",
    "Desecrated Suffix",
  ].join("\n");

  const makeUniqueFetch = (searchBodies: any[]): typeof fetch => {
    const listings = [
      { amount: 8, currency: "divine" },
      { amount: 9, currency: "divine" },
      { amount: 10, currency: "divine" },
      { amount: 11, currency: "divine" },
      { amount: 12, currency: "divine" },
    ];
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/trade2/exchange/")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        const have = body?.query?.have?.[0];
        const want = body?.query?.want?.[0];
        if (have === "chaos" && want === "divine") {
          return new Response(
            JSON.stringify({ result: { o1: { listing: { offers: [{ exchange: { currency: "chaos", amount: 30 }, item: { currency: "divine", amount: 1 } }] } } } }),
            { status: 200 },
          );
        }
        if (have === "chaos" && want === "exalted") {
          return new Response(
            JSON.stringify({ result: { o1: { listing: { offers: [{ exchange: { currency: "chaos", amount: 0.12 }, item: { currency: "exalted", amount: 1 } }] } } } }),
            { status: 200 },
          );
        }
        if (have === "exalted" && want === "divine") {
          return new Response(
            JSON.stringify({ result: { o1: { listing: { offers: [{ exchange: { currency: "exalted", amount: 250 }, item: { currency: "divine", amount: 1 } }] } } } }),
            { status: 200 },
          );
        }
      }
      if (url.includes("/api/trade2/search/")) {
        searchBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(
          JSON.stringify({ id: "QDESEC", total: listings.length, result: listings.map((_, i) => `d_${i}`) }),
          { status: 200 },
        );
      }
      if (url.includes("/api/trade2/fetch/")) {
        return new Response(
          JSON.stringify({
            result: listings.map((price, i) => ({
              id: `d_${i}`,
              listing: { price: { amount: price.amount, currency: price.currency, type: "~price" }, indexed: "2026-01-01T00:00:00Z", account: { name: `acc_${i}` } },
              item: { name: "Heart of the Well", typeLine: "Diamond", ilvl: 82, properties: [], explicitMods: [] },
            })),
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
  };

  it("sets desecrated:true (desecrated.* stat IDs) for { Desecrated Unique Modifier } lines and advises unveiling at Well of Souls", async () => {
    const bodies: any[] = [];
    const out = await priceItemWithComps({
      item_text: HEART_OF_THE_WELL_CTRL_ALT_C,
      liveComps: true,
      trade: trade(makeUniqueFetch(bodies)),
    });

    expect(out.pricingMethod).toBe("live_comps");
    expect(bodies[0].query.name).toBe("Heart of the Well");
    const filters0: Array<{ id: string; value?: { min?: number } }> = bodies[1].query.stats[0].filters;
    const ids = filters0.map((f) => f.id);
    // Both Desecrated Unique Modifier lines must use the `desecrated.` domain
    expect(ids).toContain("desecrated.stat_587431675");
    expect(ids).toContain("desecrated.stat_2505884597");
    expect(ids).not.toContain("explicit.stat_587431675");
    expect(ids).not.toContain("explicit.stat_2505884597");
    // Regular non-desecrated Unique Modifier stays in explicit.
    expect(ids).toContain("explicit.stat_681332047");
    // Unrevealed Desecrated Prefix line must trigger Well of Souls guidance in sellingTips + caveat
    expect(out.sellingTips.some((t) => /Well of Souls/i.test(t) && /unveil/i.test(t) && /floor/i.test(t))).toBe(true);
    expect(out.caveat).toMatch(/Well of Souls/i);
    expect(out.caveat).toMatch(/Desecrated Prefix/i);
    expect(conversionConsistent(out.recommendedStartPrice!)).toBe(true);
  });

  it("sets desecrated.* stat IDs for plain (desecrated) mods on Uniques and detects unrevealed Desecrated Suffix", async () => {
    const bodies: any[] = [];
    const out = await priceItemWithComps({
      item_text: HEART_OF_THE_WELL_PLAIN,
      liveComps: true,
      trade: trade(makeUniqueFetch(bodies)),
    });

    expect(out.pricingMethod).toBe("live_comps");
    const filters0: Array<{ id: string }> = bodies[1].query.stats[0].filters;
    expect(filters0.map((f) => f.id)).toContain("desecrated.stat_587431675");
    expect(out.sellingTips.some((t) => /Well of Souls/i.test(t))).toBe(true);
    expect(out.caveat).toMatch(/Desecrated Suffix/i);
  });

  it("emits Well of Souls unveil guidance even on heuristic fallback", async () => {
    const out = await priceItemWithComps({
      item_text: HEART_OF_THE_WELL_CTRL_ALT_C,
      liveComps: false,
    });

    expect(out.pricingMethod).toBe("heuristic_fallback");
    expect(out.sellingTips.some((t) => /Well of Souls/i.test(t) && /unveil/i.test(t))).toBe(true);
    expect(out.caveat).toMatch(/Well of Souls/i);
  });
});

describe("comp search performance and pricing provenance", () => {
  it("reports priceSource and zeroCompFallback honestly for live, strict no_live_comps, and explicit heuristic guess paths", async () => {
    const base = recordedTrade2Fetch(pack);
    const live = await priceItemWithComps({ item_text: RING, liveComps: true, trade: trade(base) });
    expect(live).toMatchObject({ pricingMethod: "live_comps", priceStatus: "live_verified", priceSource: "live_comps", zeroCompFallback: false });
    const strictOff = await priceItemWithComps({ item_text: RING, liveComps: false });
    expect(strictOff).toMatchObject({ pricingMethod: "heuristic_fallback", priceStatus: "no_live_comps", priceSource: "none", zeroCompFallback: true, emptyReason: "live_disabled" });
    const guess = await priceItemWithComps({ item_text: RING, liveComps: false, allowHeuristicGuess: true });
    expect(guess).toMatchObject({ pricingMethod: "heuristic_fallback", priceStatus: "no_live_comps", priceSource: "heuristic", zeroCompFallback: true, confidence: "low" });
  });

  it("spends at most four searches on an item nobody sells", async () => {
    const base = recordedTrade2Fetch(pack);
    let searches = 0;
    let active = 0;
    let maxActive = 0;
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("/search/")) {
        searches++;
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 25));
        active--;
        return new Response(JSON.stringify({ id: "Q0", total: 0, result: [] }), { status: 200 });
      }
      return base(input, init);
    }) as typeof fetch;
    const prev = process.env.EXILE_MCP_COMP_LEVEL_CONCURRENCY;
    process.env.EXILE_MCP_COMP_LEVEL_CONCURRENCY = "2";
    try {
      const out = await priceItemWithComps({ item_text: RING, liveComps: true, trade: trade(f) });
      expect(out.pricingMethod).toBe("heuristic_fallback");
      expect(out.priceStatus).toBe("no_live_comps");
      expect(out.priceSource).toBe("none");
      // Level 0 always runs alone, and a rare never costs more than four searches.
      expect(searches).toBeLessThanOrEqual(4);
      expect(maxActive).toBeLessThanOrEqual(2);
    } finally {
      if (prev === undefined) delete process.env.EXILE_MCP_COMP_LEVEL_CONCURRENCY;
      else process.env.EXILE_MCP_COMP_LEVEL_CONCURRENCY = prev;
    }
  });

  it("serves repeated price checks from the per-level disk cache without network calls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "exile-comp-cache-"));
    const base = recordedTrade2Fetch(pack);
    let calls = 0;
    const counted = (async (input: string | URL | Request, init?: RequestInit) => {
      calls++;
      return base(input, init);
    }) as typeof fetch;
    const cachedTrade = { fetchImpl: counted, cacheDir: dir, nowImpl: () => 1_700_000_000_000, sleepImpl: async () => {} };
    try {
      const first = await priceItemWithComps({
        item_text: RING,
        liveComps: true,
        divine_in_exalted: 250,
        chaos_per_divine: 20,
        trade: cachedTrade,
      });
      expect(first.pricingMethod).toBe("live_comps");
      const firstCalls = calls;
      expect(firstCalls).toBeGreaterThan(0);
      // Reset the in-memory /search cache: the comp-level disk cache must still absorb the repeat.
      clearTrade2SearchCache();
      resetTrade2RateLimitState();
      const second = await priceItemWithComps({
        item_text: RING,
        liveComps: true,
        divine_in_exalted: 250,
        chaos_per_divine: 20,
        trade: cachedTrade,
      });
      expect(second.pricingMethod).toBe("live_comps");
      expect(calls).toBe(firstCalls);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Trust-2 honesty, comp integrity, and heuristic guards", () => {
  it("never marks level-3 (1-mod 55%) standard fallback as live_verified and keeps its listings", async () => {
    const ITEM = [
      "Item Class: Gloves",
      "Rarity: Rare",
      "Iron Grip",
      "Polished Bracers",
      "--------",
      "Item Level: 75",
      "--------",
      "Adds 21 to 37 Cold Damage to Attacks",
      "16% increased Attack Speed",
      "+30% to Fire Resistance",
    ].join("\n");

    const bodies: any[] = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/exchange/")) {
        return new Response(
          JSON.stringify({
            result: {
              a: { listing: { offers: [{ exchange: { amount: 30, currency: "chaos" }, item: { amount: 1, currency: "divine" } }] } },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/search/")) {
        bodies.push(JSON.parse(String(init?.body ?? "{}")));
        const idx = bodies.length - 1;
        // Levels 0, 1, 2 return 0; only Level 3 (1-mod 55%) returns 5 listings.
        if (idx < 3) {
          return new Response(JSON.stringify({ id: `Q${idx}`, total: 0, result: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ id: "Q3", total: 5, result: ["l0", "l1", "l2", "l3", "l4"] }), { status: 200 });
      }
      if (url.includes("/fetch/")) {
        return new Response(
          JSON.stringify({
            result: [0, 1, 2, 3, 4].map((k) => ({
              id: `l${k}`,
              listing: { price: { amount: 1 + k, currency: "divine" }, account: { name: `s_${k}` }, indexed: "2026-01-01T00:00:00Z" },
              item: { name: `G${k}`, typeLine: "Polished Bracers", ilvl: 75, explicitMods: ["16% increased Attack Speed"] },
            })),
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const out = await priceItemWithComps({
      item_text: finished(ITEM),
      liveComps: true,
      divine_in_exalted: 250,
      chaos_per_divine: 30,
      trade: trade(f),
    });

    expect(out.priceStatus).toBe("thin_market");
    expect(out.emptyReason).toBe("thin_comps");
    expect(out.priceSource).toBe("live_comps");
    expect(out.estimatedMinDiv).toBeNull();
    expect(out.estimatedMaxDiv).toBeNull();
    expect(out.comps.listings.length).toBe(5);
    expect(out.comps.usedLevel).toBe(3);
    // Level 0 must guard min_ilvl even for ilvl < 81 (75 - 3 = 72)
    expect(bodies[0].query.filters.type_filters.filters.ilvl.min).toBe(72);
    // Never send spread_sample on any level
    expect(bodies.every((b) => b.query.spread_sample !== true)).toBe(true);
  });

  it("keeps fractured:true across all levels, sets corrupted:false for uncorrupted tablets/waystones, and records unresolved keyMods", async () => {
    const FRAC_RARE = [
      "Item Class: Gloves",
      "Rarity: Rare",
      "Doom Claw",
      "Polished Bracers",
      "--------",
      "Item Level: 78",
      "--------",
      "Adds 21 to 37 Cold Damage to Attacks (fractured)",
      "16% increased Attack Speed",
      "Gain Deflection Rating equal to 22% of Evasion Rating",
      "Completely Fake Unresolvable Custom Mod 999%",
      "--------",
      "Fractured Item",
    ].join("\n");

    const bodies: any[] = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/search/")) {
        bodies.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify({ id: `QF${bodies.length}`, total: 0, result: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ result: [] }), { status: 200 });
    }) as typeof fetch;

    const out = await priceItemWithComps({
      item_text: finished(FRAC_RARE),
      liveComps: true,
      divine_in_exalted: 250,
      chaos_per_divine: 30,
      trade: trade(f),
    });

    expect(out.priceStatus).toBe("no_live_comps");
    expect(out.keyMods.some((m) => m.label.includes("Completely Fake Unresolvable") && m.included === false && m.omittedReason === "unresolved_stat_id")).toBe(true);
    expect(bodies.length).toBeGreaterThanOrEqual(2);
    // Every level asks for the fracture except the unfractured floor.
    const fracturedOptions = bodies.map((b) => b.query.filters.misc_filters.filters.fractured_item.option);
    expect(fracturedOptions.filter((o) => o === "false")).toHaveLength(1);
    // A floor that still searched fractured.* stats could never match anything.
    const floor = bodies.find((b) => b.query.filters.misc_filters.filters.fractured_item.option === "false")!;
    expect(floor.query.stats[0].filters.every((s: { id: string }) => !s.id.startsWith("fractured."))).toBe(true);
    expect(fracturedOptions[0]).toBe("true");

    const UNCORRUPTED_WS = [
      "Item Class: Waystones",
      "Rarity: Rare",
      "Clean Map",
      "Waystone (Tier 15)",
      "--------",
      "Waystone Tier: 15",
      "Pack Size: +20%",
      "--------",
      "20% increased Monster Damage",
    ].join("\n");
    const wsBodies: any[] = [];
    resetTrade2RateLimitState();
    await priceItemWithComps({
      item_text: UNCORRUPTED_WS,
      liveComps: true,
      divine_in_exalted: 250,
      chaos_per_divine: 30,
      trade: trade((async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).includes("/search/")) {
          wsBodies.push(JSON.parse(String(init?.body ?? "{}")));
          return new Response(JSON.stringify({ id: "QWS", total: 0, result: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ result: [] }), { status: 200 });
      }) as typeof fetch),
    });
    expect(wsBodies[0].query.filters.misc_filters.filters.corrupted.option).toBe("false");
  });

  it("gates the +58 clean crafting base bonus on low-tier/junk bases and refuses rare-mod scoring for Uniques", () => {
    const JUNK_BASE = [
      "Item Class: Bows",
      "Rarity: Rare",
      "Junk Horn",
      "Crude Bow",
      "--------",
      "Item Level: 82",
      "--------",
      '{ Prefix Modifier "Merciless" (Tier: 1) — Damage, Physical, Attack }',
      "177(170-179)% increased Physical Damage",
    ].join("\n");

    const junkEst = pricePoe2Item({ item_text: JUNK_BASE, divine_in_exalted: 250, chaos_per_divine: 30 });
    expect(junkEst.confidence).toBe("low");
    expect(junkEst.estimatedMaxDiv).toBeLessThan(1);

    const UNIQUE = [
      "Item Class: Belts",
      "Rarity: Unique",
      "Headhunter",
      "Heavy Belt",
      "--------",
      "Item Level: 82",
      "--------",
      "+48 to Strength",
      "+42 to Dexterity",
      "+55 to maximum Life",
    ].join("\n");
    const uniqueEst = pricePoe2Item({ item_text: UNIQUE, divine_in_exalted: 250, chaos_per_divine: 30 });
    expect(uniqueEst.confidence).toBe("low");
    expect(uniqueEst.synergyScore).toBe(0);
    expect(uniqueEst.estimatedMinDiv).toBe(0);
    expect(uniqueEst.estimatedMaxDiv).toBe(0);
    expect(uniqueEst.modBreakdown).toEqual([]);
    expect(uniqueEst.caveat).toMatch(/rare affix-tier scoring/i);
  });

  it("serves repeat live_comps checks from the 60s in-memory LRU cache", async () => {
    let calls = 0;
    const base = recordedTrade2Fetch(pack);
    const counted = (async (input: string | URL | Request, init?: RequestInit) => {
      calls++;
      return base(input, init);
    }) as typeof fetch;
    const cachedTrade = { fetchImpl: counted, nowImpl: () => 1_800_000_000_000, sleepImpl: async () => {} };

    const first = await priceItemWithComps({
      item_text: RING,
      liveComps: true,
      divine_in_exalted: 250,
      chaos_per_divine: 20,
      trade: cachedTrade,
    });
    expect(first.priceStatus).toBe("live_verified");
    const firstCalls = calls;
    const second = await priceItemWithComps({
      item_text: RING,
      liveComps: true,
      divine_in_exalted: 250,
      chaos_per_divine: 20,
      trade: cachedTrade,
    });
    expect(second.priceStatus).toBe("live_verified");
    expect(calls).toBe(firstCalls);
  });
});

describe("PoE 2 1.0.0c live item comp pricing accuracy regressions", () => {
  const HAVOC_SLICER = [
    "Item Class: Two Hand Swords",
    "Rarity: Rare",
    "Havoc Slicer",
    "Greatsword",
    "--------",
    "Quality: +20% (augmented)",
    "Physical Damage: 404-910 (augmented)",
    "Attacks per Second: 1.24 (augmented)",
    "--------",
    "Sockets: S S",
    "--------",
    "Item Level: 82",
    "--------",
    "168% increased Physical Damage",
    "43% increased Physical Damage",
    "24% increased Attack Speed",
    "+3 to Level of all Attack Skills",
    "+120 to Accuracy Rating",
    "--------",
    "Fractured Item",
  ].join("\n");

  const DECREE_OF_ACUITY = [
    "Item Class: Helmets",
    "Rarity: Unique",
    "Decree of Acuity",
    "Ancient Visor",
    "--------",
    "Quality: +20% (augmented)",
    "Armour: 240 (augmented)",
    "Energy Shield: 90 (augmented)",
    "--------",
    "Sockets: S S",
    "--------",
    "Item Level: 82",
    "--------",
    "+35% to Fire Resistance",
    "+28% to Cold Resistance",
    "+80 to maximum Life",
    "--------",
    "Corrupted",
  ].join("\n");

  const CHASE_ABYSS_TABLET_4MOD = [
    "Item Class: Tablets",
    "Rarity: Rare",
    "Swarm Echo",
    "Abyss Tablet",
    "--------",
    "Uses Remaining: 10",
    "--------",
    "Item Level: 82",
    "--------",
    "Abysses in Map have 35% increased chance to lead to an Abyssal Depths",
    "22% increased Gold found in Map",
    "18% increased Rarity of Items found",
    "Monsters have 15% increased Ailment Threshold",
  ].join("\n");

  it("Havoc Slicer (815 pDPS 2H Greatsword) uses rune_sockets and avoids double-constraining local phys/AS mods alongside min_pdps", async () => {
    const bodies: any[] = [];
    const out = await priceItemWithComps({
      item_text: finished(HAVOC_SLICER),
      liveComps: true,
      divine_in_exalted: 250,
      chaos_per_divine: 30,
      trade: trade(
        makeSimpleFetch(bodies, () => ({
          total: 5,
          listings: [
            { amount: 25, currency: "divine" },
            { amount: 28, currency: "divine" },
            { amount: 30, currency: "divine" },
            { amount: 32, currency: "divine" },
            { amount: 35, currency: "divine" },
          ],
        })),
      ),
    });

    expect(out.pricingMethod).toBe("live_comps");
    expect(out.comps.usedLevel).toBe(0);
    // Header pDPS = ((404 + 910) / 2) * 1.24 = 814.68 -> round1 = 814.7 -> floor(814.7 * 0.9) = 733
    expect(bodies[0].query.filters.equipment_filters.filters.pdps.min).toBe(733);
    expect(bodies[0].query.filters.equipment_filters.filters.dps.min).toBe(733);
    expect(bodies[0].query.filters.equipment_filters.filters.rune_sockets.min).toBe(2);
    expect(bodies[0].query.filters.misc_filters.filters.gem_sockets).toBeUndefined();
    expect(bodies[0].query.filters.misc_filters.filters.fractured_item.option).toBe("true");

    const statFilters0: Array<{ id: string }> = bodies[0].query.stats[0].filters;
    const statLabels0 = out.comps.levels[0]!.stats.join("|");
    // Raw local phys%, hybrid phys%, and attack speed must NOT double-constrain min_pdps/min_dps
    expect(statLabels0).not.toMatch(/168% increased Physical Damage|43% increased Physical Damage|24% increased Attack Speed/i);
    // Non-DPS high-value mod (+3 Attack Skills) MUST remain
    expect(statLabels0).toMatch(/\+3 to Level of all Attack Skills/i);
    expect(statFilters0.length).toBeGreaterThanOrEqual(1);
    expect(out.keyMods.some((m) => m.label === "168% increased Physical Damage" && !m.included && m.omittedReason === "covered_by_pseudo")).toBe(true);
    expect(out.caveat).not.toMatch(/socket filter was dropped/i);
  });

  it("Decree of Acuity (2-socket corrupted Unique) filters equipment_filters.rune_sockets at L0-L2 and warns if L3 drops the socket filter", async () => {
    const l2Bodies: any[] = [];
    const matchedL2 = await priceItemWithComps({
      item_text: DECREE_OF_ACUITY,
      liveComps: true,
      divine_in_exalted: 250,
      chaos_per_divine: 30,
      trade: trade(
        makeSimpleFetch(l2Bodies, (body) => {
          const hasRuneSockets = body?.query?.filters?.equipment_filters?.filters?.rune_sockets?.min === 2;
          const hasStats = (body?.query?.stats?.[0]?.filters?.length ?? 0) > 0;
          if (hasRuneSockets && !hasStats) {
            return {
              total: 4,
              listings: [
                { amount: 2, currency: "divine" },
                { amount: 2.2, currency: "divine" },
                { amount: 2.5, currency: "divine" },
                { amount: 3, currency: "divine" },
              ],
            };
          }
          return { total: 0, listings: [] };
        }),
      ),
    });

    expect(matchedL2.pricingMethod).toBe("live_comps");
    expect(matchedL2.comps.usedLevel).toBe(2);
    expect(matchedL2.estimatedMinDiv).toBeGreaterThanOrEqual(2);
    // L0, L1, L2 must ALL use equipment_filters.rune_sockets.min = 2 (never misc_filters.gem_sockets)
    expect(l2Bodies.length).toBeGreaterThanOrEqual(3);
    for (const b of l2Bodies.slice(0, 3)) {
      expect(b.query.filters.equipment_filters.filters.rune_sockets.min).toBe(2);
      expect(b.query.filters.misc_filters.filters.gem_sockets).toBeUndefined();
      expect(b.query.filters.misc_filters.filters.corrupted.option).toBe("true");
    }
    expect(matchedL2.caveat).not.toMatch(/socket filter was dropped/i);

    clearCompPriceCache();
    clearTrade2SearchCache();
    resetTrade2RateLimitState();

    const l3Bodies: any[] = [];
    const fellBackL3 = await priceItemWithComps({
      item_text: DECREE_OF_ACUITY,
      liveComps: true,
      divine_in_exalted: 250,
      chaos_per_divine: 30,
      trade: trade(
        makeSimpleFetch(l3Bodies, (body) => {
          if (body?.query?.filters?.equipment_filters?.filters?.rune_sockets?.min === 2) {
            return { total: 0, listings: [] };
          }
          return {
            total: 5,
            listings: [
              { amount: 3, currency: "exalted" },
              { amount: 3, currency: "exalted" },
              { amount: 4, currency: "exalted" },
              { amount: 4, currency: "exalted" },
              { amount: 5, currency: "exalted" },
            ],
          };
        }),
      ),
    });

    expect(fellBackL3.pricingMethod).toBe("live_comps");
    expect(fellBackL3.caveat).toMatch(/2-socket rune filter was dropped/i);
    expect(fellBackL3.sellingTips.some((t) => /Socket filter dropped.*2 rune socket/i.test(t))).toBe(true);
  });

  it("4-mod chase Tablet queries all 4 mods at L0 before relaxing to top3 -> top2 -> top1 -> bare floor", async () => {
    const bodies: any[] = [];
    let clock = 1_900_000_000_000;
    const out = await priceItemWithComps({
      item_text: CHASE_ABYSS_TABLET_4MOD,
      liveComps: true,
      divine_in_exalted: 250,
      chaos_per_divine: 30,
      trade: {
        ...trade(makeSimpleFetch(bodies, () => ({ total: 0, listings: [] }))),
        nowImpl: () => {
          clock += 15_000;
          return clock;
        },
      },
    });

    expect(out.priceStatus).toBe("no_live_comps");
    expect(out.comps.levels.map((l) => l.stats.length)).toEqual([5, 4, 3, 2, 1]);
    expect(bodies).toHaveLength(5);
    expect(bodies[0].query.type).toBe("Abyss Tablet");
    expect(bodies.map((b) => b.query.stats?.[0]?.filters?.length ?? 0)).toEqual([4, 3, 2, 1, 0]);
  });
});

describe("unique key stats from real listings (2026-12-25)", () => {
  const mod = (label: string, base: number) => ({ text: label, label, base });

  it("treats Morior Invictus per-Socket mods as the variant, not as flat resistances", () => {
    const mods = [
      mod("390% increased Armour, Evasion and Energy Shield", 390),
      mod("+14 to Spirit per Socket filled", 14),
      mod("+11% to Chaos Resistance per Socket filled", 11),
      mod("+10% to all Elemental Resistances per Socket filled", 10),
    ];
    const def = (n: number) => `${n}% increased Armour, Evasion and Energy Shield`;
    const picked = pickUniqueKeyStats(mods, [
      [def(300), "+13% to Chaos Resistance per Socket filled", "Hits against you have 20% reduced Critical Damage Bonus per Socket filled"],
      [def(238), "+11 to Spirit per Socket filled", "+45 to maximum Life per Socket filled"],
      [def(358), "9.2 Life Regeneration per second per Socket filled", "+59 to maximum Mana per Socket filled"],
      [def(307), "+57 to maximum Life per Socket filled", "+80 to Stun Threshold per Socket filled"],
      [def(295), "+57 to maximum Life per Socket filled", "+48 to maximum Mana per Socket filled"],
    ])!;
    expect(picked.variants.map((v) => v.base)).toEqual([14, 11, 10]);
    expect(picked.premium.map((v) => v.base)).toEqual([390]);

    const stats = buildCompStats(["+11% to Chaos Resistance per Socket filled", "+59 to maximum Life per Socket filled"], new Map());
    expect(stats.pseudo).toEqual([]);
    expect(stats.omitted.some((o) => o.omittedReason === "covered_by_pseudo")).toBe(false);
  });

  it("finds Agnar's premium rolls and ignores the ones cheap copies already have", () => {
    const copy = (a: number, b: number, crit: number, dmg: number) => [
      `Hits with this Weapon have ${a} to ${b} Added Cold Damage per Player Level`,
      `+${crit}% to Critical Hit Chance`,
      `+${dmg}% to Critical Damage Bonus`,
      "Hits with this Weapon Penetrate 50% Cold Resistance against Frozen Enemies",
    ];
    const picked = pickUniqueKeyStats(
      [
        mod("Hits with this Weapon have 4 to 7 Added Cold Damage per Player Level", 5.5),
        mod("+7.29% to Critical Hit Chance", 7.29),
        mod("+17% to Critical Damage Bonus", 17),
        mod("Hits with this Weapon Penetrate 50% Cold Resistance against Frozen Enemies", 50),
      ],
      [copy(2, 6, 5.22, 10), copy(3, 6, 5.82, 15), copy(2, 6, 5.54, 14), copy(2, 5, 7.19, 10), copy(2, 5, 5.35, 17)],
    )!;
    expect(picked.variants).toEqual([]);
    expect(picked.premium[0]!.base).toBe(5.5);
    expect(picked.premium.map((p) => p.base)).not.toContain(50);
    expect(picked.rolls.map((p) => p.base)).toEqual([5.5, 7.29, 17, 50]);
  });

  it("brackets an item between nearly-as-good copies and copies at least as good", () => {
    const roll = (crit: number, dmg: number) => [`+${crit}% to Critical Hit Chance`, `+${dmg}% to Critical Damage Bonus`];
    const near = [{ mods: roll(7.14, 13), div: 6 }, { mods: roll(6.91, 17), div: 7 }, { mods: roll(7.28, 17), div: 10 }];
    const better = [{ mods: roll(7.46, 20), div: 10 }, { mods: roll(7.29, 17), div: 28 }, { mods: roll(7.78, 18), div: 30 }];
    const far = [{ mods: ["+3% to Critical Hit Chance"], div: 1 }];
    expect(bracketByNearestCopies(["Grants Skill: Level 18 Fangs of Agnar", ...roll(7.29, 17)], [...near, ...better, ...far])).toEqual({ sellAboveDiv: 7, sellBelowDiv: 28, cheapestBetterDiv: 10, worseCount: 3, betterCount: 3 });
    expect(bracketByNearestCopies(roll(7.29, 17), near)).toMatchObject({ sellAboveDiv: 7, sellBelowDiv: null });
    expect(bracketByNearestCopies(roll(7.29, 17), far)).toBeNull();
  });

  describe("items nobody sells", () => {
    const gloves = (cold: string, lightning: string, fire: string, crit: number, sixth: string) => [
      `Adds ${cold} Cold damage to Attacks`,
      `Adds ${lightning} Lightning damage to Attacks`,
      `Adds ${fire} Fire damage to Attacks`,
      "+2 to Level of all Melee Skills",
      `${crit}% increased Critical Damage Bonus`,
      sixth,
    ];
    const LEECH = "Leech 8.01% of Physical Attack Damage as Mana";
    const SPEED = "15% increased Attack Speed";
    const mine = (sixth: string) => gloves("21 to 37", "3 to 57", "20 to 34", 29, sixth);
    const rivals = [
      { div: 320, mods: gloves("20 to 35", "2 to 40", "30 to 42", 27, "+26% to Cold Resistance") },
      { div: 500, mods: gloves("23 to 35", "4 to 70", "18 to 32", 28, SPEED) },
      { div: 500, mods: gloves("24 to 37", "2 to 65", "15 to 27", 27, "Leech 9.66% of Physical Attack Damage as Life") },
      { div: 600, mods: gloves("20 to 35", "2 to 42", "21 to 34", 26, "28% increased Critical Hit Chance") },
      { div: 680, mods: gloves("17 to 30", "3 to 69", "26 to 37", 27, "32% increased Critical Hit Chance") },
      { div: 700, mods: gloves("16 to 29", "3 to 68", "28 to 40", 29, "32% increased Critical Hit Chance") },
      { div: 1188, mods: gloves("22 to 37", "2 to 66", "17 to 32", 27, "34% increased Critical Hit Chance") },
    ];
    const worth = (mod: string) => demandWorth("Gloves", mod, modifierWorth(mod));

    it("prices from what rivals have instead, not only from what they lack", () => {
      const out = estimateUnlisted(mine(LEECH), rivals, true, worth)!;
      expect(out).toMatchObject({ solid: true, learnedFrom: 7 });
      expect(out.lowDiv).toBeGreaterThanOrEqual(320);
      // A pair with attack speed in place of the leech asks 500, so this one is not worth much more.
      expect(out.highDiv).toBeLessThanOrEqual(600);
      expect(estimateUnlisted(mine("34% increased Critical Hit Chance"), rivals.slice(0, 6), true, worth)!.highDiv).toBeGreaterThan(out.highDiv);
    });

    it("learns from the listings which modifier carries the price, and finds the one that asks too little", () => {
      // Spirit makes these four times dearer, life hardly matters.
      const amulet = (spirit: number, life: number, div: number) => ({ div, mods: [...(spirit ? [`+${spirit} to Spirit`] : []), `+${life} to maximum Life`, "+3 to Level of all Melee Skills"] });
      const market = [amulet(50, 100, 41), amulet(50, 80, 39), amulet(48, 120, 40), amulet(50, 110, 43), amulet(0, 100, 10), amulet(0, 120, 11), amulet(0, 90, 9), amulet(0, 110, 10), amulet(50, 105, 15)];
      const out = learnFairPrice(amulet(50, 100, 0).mods, market, true, () => 1)!;
      expect(out.worth[0]!.mod).toBe("+50 to Spirit");
      expect(out.div).toBeGreaterThan(28);
      expect(out.div).toBeLessThan(45);
      expect(out.quickDiv).toBeLessThanOrEqual(out.div);
      expect(out.listings[0]!.listing.div).toBe(15);
      expect(out.listings[0]!.fairDiv).toBeGreaterThan(28);
      expect(learnFairPrice(amulet(50, 100, 0).mods, market.slice(0, 5), true, () => 1)).toBeNull();
    });

    it("does not let one lone ask set the price, only cap it", () => {
      const equal = (div: number) => ({ div, mods: mine(LEECH) });
      const alone = estimateUnlisted(mine(LEECH), rivals, true, worth)!;
      expect(estimateUnlisted(mine(LEECH), [...rivals, equal(5000)], true, worth)!.highDiv).toBeLessThan(alone.highDiv * 1.5);
      expect(estimateUnlisted(mine(LEECH), [...rivals, equal(400)], true, worth)!.highDiv).toBeLessThanOrEqual(400);
    });

    it("gives no estimate when several just as good are on sale or too few are", () => {
      expect(estimateUnlisted(mine(LEECH), [...rivals, ...[400, 410, 420].map((div) => ({ div, mods: mine(LEECH) }))], true, worth)).toBeNull();
      expect(estimateUnlisted(mine(LEECH), rivals.slice(0, 2), true, worth)).toBeNull();
    });

    it("unticks the least valuable modifier first and never the best one", async () => {
      const base = recordedTrade2Fetch(pack);
      const bodies: any[] = [];
      const f = (async (input: string | URL | Request, init?: RequestInit) => {
        if (!String(input).includes("/search/")) return base(input, init);
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ id: "Q0", total: 0, result: [] }), { status: 200 });
      }) as typeof fetch;
      const text = ["Item Class: Gloves", "Rarity: Rare", "Brimstone Paw", "Secured Wraps", "--------", "Item Level: 83", "--------", ...mine(LEECH)].join("\n");
      await priceItemWithComps({ item_text: text, liveComps: true, trade: trade(f) });
      const wanted = (b: any, type: string) => b.query.stats.filter((g: any) => g.type === type);
      const melee = "explicit.stat_9187492";
      expect(JSON.stringify(wanted(bodies[0], "and"))).toContain(melee);
      const anyOf = (b: any, min: number, of: number) => wanted(b, "count").some((g: any) => g.value.min === min && g.filters.length === of);
      expect(anyOf(bodies[0], 4, 5)).toBe(true);
      expect(anyOf(bodies[1], 3, 5)).toBe(true);
      // The leech is given up altogether before a second modifier that carries the price.
      expect(anyOf(bodies[2], 3, 4)).toBe(true);
      expect(JSON.stringify(wanted(bodies[2], "and"))).toContain(melee);
      expect(bodies).toHaveLength(3);
    });

    it.each([
      ["asks for closer rolls when hundreds match loosely", false],
      ["gives no price from the weakest of hundreds when that search is refused", true],
    ])("%s", async (_what, refused) => {
      const base = recordedTrade2Fetch(pack);
      const bodies: any[] = [];
      const ids = ["a", "b", "c", "d"];
      const f = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/search/")) {
          bodies.push(JSON.parse(String(init?.body)));
          if (refused && bodies.length === 3) return new Response("{}", { status: 429, headers: { "retry-after": "500" } });
          return new Response(JSON.stringify(bodies.length === 1 ? { id: "Q0", total: 0, result: [] } : { id: `Q${bodies.length}`, total: 900 / bodies.length, result: ids.map((id) => `${id}${bodies.length}`) }), { status: 200 });
        }
        if (!url.includes("/fetch/")) return base(input, init);
        const close = url.includes("a3");
        const result = ids.map((id) => ({
          id: `${id}${close ? 3 : 2}`,
          listing: { price: { amount: close ? 300 : 1, currency: "divine" }, account: { name: id } },
          item: { rarity: "Rare", name: "Dusk Hold", typeLine: "Secured Wraps", baseType: "Secured Wraps", ilvl: 83, explicitMods: close ? rivals[1]!.mods : rivals[0]!.mods.slice(0, 4) },
        }));
        return new Response(JSON.stringify({ result }), { status: 200 });
      }) as typeof fetch;
      const text = ["Item Class: Gloves", "Rarity: Rare", "Brimstone Paw", "Secured Wraps", "--------", "Item Level: 83", "--------", ...mine(LEECH)].join("\n");
      const out = await priceItemWithComps({ item_text: text, liveComps: true, divine_in_exalted: 320, chaos_per_divine: 25, trade: trade(f) });
      const lowest = (b: any) => Math.min(...b.query.stats.flatMap((g: any) => g.filters).map((x: any) => x.value?.min ?? Infinity).filter((n: number) => n > 10));
      expect(bodies).toHaveLength(3);
      expect(lowest(bodies[2])).toBeGreaterThan(lowest(bodies[1]));
      if (refused) {
        expect(out.estimatedMinDiv).toBeNull();
        expect(out.unlisted ?? out.nearest).toBeUndefined();
      } else expect(out.estimatedMinDiv).toBe(300);
    });

    it("lets the market correct the rules where it clearly disagrees", () => {
      expect(demandWorth("Boots", "Immune to Chill", modifierWorth("Immune to Chill"))).toBeGreaterThan(modifierWorth("Immune to Chill"));
      expect(demandWorth("Gloves", "+300 to Accuracy Rating", 2)).toBeLessThan(1);
      expect(demandWorth("Gloves", LEECH, 0.48)).toBe(0.48);
    });
  });

  describe("compareListings", () => {
    const mine = ["38% increased Critical Damage Bonus", "56% increased maximum Energy Shield", "+3 to Level of all Melee Skills", "+42% to Cold Resistance"];
    const copy = (div: number, ...mods: string[]) => ({ div, mods });
    const equal = (div: number) => copy(div, "38% increased Critical Damage Bonus", "57% increased maximum Energy Shield", "+3 to Level of all Melee Skills", "+45% to Fire Resistance");

    it("explains why a cheap listing is weaker instead of calling it a bargain", () => {
      const out = compareListings(
        mine,
        [
          copy(25, "+3 to Level of all Melee Skills", "50% increased maximum Energy Shield", "+44% to Fire Resistance", "+150 to maximum Mana"),
          copy(75, "36% increased Critical Damage Bonus", "54% increased maximum Energy Shield", "+3 to Level of all Melee Skills", "+42% to Lightning Resistance"),
        ],
        true,
      )!;
      expect(out.verdict).toBe("no_bargain");
      expect(out.summary).toBe(
        "Nothing on sale is as good. The closest asks 75 div and matches 4 of your 4 modifiers. The 25 div one is cheap because it is weaker: no Critical Damage Bonus.",
      );
      expect(out.listings[0]).toMatchObject({ div: 25, matched: 3, total: 4, extras: ["+150 to maximum Mana"] });
      expect(out.listings[0]!.rolls.map((r) => r.state)).toEqual(["missing", "lower", "same", "better"]);
    });

    it("does not call a sword as good when its damage is of another type or lower", () => {
      const crit = "+7.29% to Critical Hit Chance";
      const own = ["Cold Damage: 91-152", "Critical Hit Chance: 14.79%", "Attacks per Second: 1.25", crit];
      const out = compareListings(
        own,
        [
          copy(10, "Physical Damage: 66-110", "Critical Hit Chance: 14.9%", "Attacks per Second: 1.25", "+7.46% to Critical Hit Chance"),
          copy(40, "Cold Damage: 91-152", "Critical Hit Chance: 14.99%", "Attacks per Second: 1.25", "+7.4% to Critical Hit Chance"),
          copy(50, "Cold Damage: 103-171", "Critical Hit Chance: 14.92%", "Attacks per Second: 1.25", "+7.42% to Critical Hit Chance"),
        ],
        false,
      )!;
      expect(out.listings.map((l) => [l.div, l.kind])).toEqual([[10, "different"], [40, "as_good"], [50, "as_good"]]);
      expect(out.verdict).toBe("no_bargain");
      // Attack speed is the same everywhere and the total contains the critical modifier.
      expect(out.listings[2]!.rolls.map((r) => [r.mod, r.mineText, r.theirsText])).toEqual([
        ["Cold Damage: 91-152", "91-152", "103-171"],
        ["Critical Hit Chance: 14.79%", undefined, undefined],
      ]);
      expect(out.listings[0]!.extras).toEqual(["Physical Damage: 66-110"]);
    });

    it.each([
      ["armour", ["Energy Shield: 612", "+90 to maximum Life"], ["Energy Shield: 380", "+95 to maximum Life"], "different"],
      ["a sceptre", ["Spirit: 182", "+90 to maximum Mana"], ["Spirit: 100", "+95 to maximum Mana"], "close"],
      ["a flask", ["Recovers 920 Life over 3 Seconds", "50% increased Amount Recovered"], ["Recovers 700 Life over 3 Seconds", "55% increased Amount Recovered"], "close"],
      ["a ring", ["Adds 9 to 15 Fire damage to Attacks", "+90 to maximum Life"], ["Adds 5 to 9 Fire damage to Attacks", "+95 to maximum Life"], "close"],
    ])("counts the header numbers and implicits of %s", (_, own, theirs, kind) => {
      expect(compareListings(own, [copy(10, ...theirs)], true)!.listings[0]!).toMatchObject({ kind, rolls: [{ state: "lower" }, { state: "better" }] });
    });

    it("reads the header numbers of any copied item", () => {
      const header = (...l: string[]) => copiedHeaderNumbers(["Item Class: X", "Rarity: Unique", "Name", "--------", ...l, "--------", "Item Level: 80"].join("\r\n"));
      expect(header("Quality: +20% (augmented)", "Physical Damage: 66-110", "Elemental Damage: 18-30 (cold), 1-45 (lightning)", "Critical Hit Chance: 12.29% (augmented)")).toEqual([
        "Physical Damage: 66-110",
        "Cold Damage: 18-30",
        "Lightning Damage: 1-45",
        "Critical Hit Chance: 12.29%",
      ]);
      expect(header("Block chance: 25%", "Armour: 1,204 (augmented)", "Energy Shield: 88")).toEqual(["Block chance: 25%", "Armour: 1204", "Energy Shield: 88"]);
      expect(header("Recovers 920 Life over 3 Seconds", "Consumes 10 of 75 Charges on use", "Currently has 75 Charges")).toEqual(["Recovers 920 Life over 3 Seconds"]);
      expect(header("Requires: Level 60")).toEqual([]);
    });

    it.each([
      ["adds up the same modifier from two places", ["+13% to Chaos Resistance", "+26% to Chaos Resistance"], ["+13% to Chaos Resistance", "+20% to Chaos Resistance"], "lower"],
      ["treats a higher cost as worse", ["10% increased Mana Cost of Skills"], ["20% increased Mana Cost of Skills"], "lower"],
      ["treats a smaller penalty as better", ["-17% to Fire Resistance"], ["-5% to Fire Resistance"], "better"],
      ["treats more reduction of damage on you as better", ["20% reduced Poison Duration on you"], ["30% reduced Poison Duration on you"], "better"],
      ["misses a modifier without a number", ["Cannot be Frozen"], ["+5 to Spirit"], "missing"],
    ])("%s", (_, own, theirs, state) => {
      expect(compareListings([...own, "+90 to maximum Life"], [copy(10, ...theirs, "+90 to maximum Life")], false)!.listings[0]!.rolls[0]!.state).toBe(state);
    });

    it("does not call a modifier extra when the item has it too, even without a number", () => {
      const leech = "Life Leech recovers based on your Cold damage as well as Physical damage";
      const out = compareListings(["+7.29% to Critical Hit Chance", leech], [copy(10, "+7.46% to Critical Hit Chance", leech)], false)!;
      expect(out.listings[0]!.extras).toEqual([]);
    });

    it("calls a copy a bargain only when it is as good and far below its rivals", () => {
      expect(compareListings(mine, [equal(20), equal(90), equal(100)], true)!.verdict).toBe("bargain");
      expect(compareListings(mine, [equal(80), equal(90), equal(100)], true)!.verdict).toBe("no_bargain");
      expect(compareListings(mine, [equal(20)], true)!.verdict).toBe("no_bargain");
    });
  });

  it("returns null when listings carry no mod text", () => {
    expect(pickUniqueKeyStats([mod("+17% to Critical Damage Bonus", 17)], [[], [], [], []])).toBeNull();
  });
});

describe("items that once had no price or a wrong one (2026-12-25)", () => {
  const ITEMS = {
    agnar: `Rarity: Unique
Agnar
Runemastered Vampiric Longsword
--------
Quality: +20% (augmented)
Cold Damage: 91-152
Critical Hit Chance: 14.79% (augmented)
Attacks per Second: 1.25
--------
Requires: Level 65, 94 Str, 52 Dex
--------
Sockets: S S
--------
Item Level: 80
--------
Gain 5% of Damage as Extra Damage of all Elements (rune)
Gain 13% of Damage as Extra Chaos Damage (rune)
Bonded: Gain 8% of Damage as Extra Physical Damage (rune)
Bonded: 8% chance to gain an additional random Charge when you gain a Charge (rune)
--------
Leeches 9.17% of Physical Damage as Life (implicit)
--------
Grants Skill: Level 18 Fangs of Agnar
--------
Hits with this Weapon have 4 to 7 Added Cold Damage per Player Level
+7.29% to Critical Hit Chance
+17% to Critical Damage Bonus
Hits with this Weapon Penetrate 50% Cold Resistance against Frozen Enemies
53% increased Immobilisation Buildup
Life Leech recovers based on your Cold damage as well as Physical damage
--------
Corrupted`,
    gloves: `Rarity: Rare
Brimstone Paw
Secured Wraps
--------
Quality: +20% (augmented)
Evasion Rating: 113 (augmented)
Energy Shield: 35 (augmented)
--------
Requires: Level 80, 55 Dex, 55 Int
--------
Sockets: S
--------
Item Level: 83
--------
Adds 21 to 37 Cold damage to Attacks (fractured)
Adds 3 to 57 Lightning damage to Attacks (fractured)
Leech 8.01% of Physical Attack Damage as Mana (fractured)
+2 to Level of all Melee Skills
Adds 20 to 34 Fire damage to Attacks (desecrated)
29% increased Critical Damage Bonus (crafted)`,
    morior: `Rarity: Unique
Morior Invictus
Grand Regalia
--------
Quality: +21% (augmented)
Armour: 1255 (augmented)
Evasion Rating: 1138 (augmented)
Energy Shield: 345 (augmented)
--------
Requires: Level 65, 41 Str, 41 Dex, 41 Int
--------
Sockets: S S S S
--------
Item Level: 84
--------
+16% to Chaos Resistance (enchant)
--------
80% increased Armour, Evasion and Energy Shield (rune)
Bonded: +80 to maximum Life (rune)
Bonded: +80 to maximum Mana (rune)
--------
390% increased Armour, Evasion and Energy Shield
+14 to Spirit per Socket filled
+11% to Chaos Resistance per Socket filled
+10% to all Elemental Resistances per Socket filled
--------
Corrupted`,
    boots: `Rarity: Rare
Dire Urge
Quickslip Shoes
--------
Quality: +20% (augmented)
Evasion Rating: 306 (augmented)
Energy Shield: 93 (augmented)
--------
Requires: Level 75, 56 Dex, 56 Int
--------
Sockets: S
--------
Item Level: 82
--------
5% increased Movement Speed (rune)
Bonded: 10% increased Cooldown Recovery Rate (rune)
--------
+36% to Lightning Resistance (fractured)
35% increased Movement Speed
90% increased Evasion and Energy Shield
+43% to Fire Resistance
+195 to Stun Threshold`,
  };
  const quiet = async (item_text: string) => {
    clearCompPriceCache();
    clearTrade2SearchCache();
    resetTrade2RateLimitState();
    const bodies: any[] = [];
    let clock = 1_900_000_000_000;
    const out = await priceItemWithComps({
      item_text,
      liveComps: true,
      divine_in_exalted: 311,
      chaos_per_divine: 24.7,
      trade: { ...trade(makeSimpleFetch(bodies, () => ({ total: 0, listings: [] }))), nowImpl: () => (clock += 15_000) },
    });
    return { out, bodies, json: bodies.map((b) => JSON.stringify(b)) };
  };

  it("prices Agnar from copies at least as good in every roll, not from ones slightly worse", async () => {
    clearCompPriceCache();
    clearTrade2SearchCache();
    resetTrade2RateLimitState();
    const cheapCopy = [
      "Hits with this Weapon have 3 to 6 Added Cold Damage per Player Level",
      "+6.02% to Critical Hit Chance",
      "+13% to Critical Damage Bonus",
      "Hits with this Weapon Penetrate 50% Cold Resistance against Frozen Enemies",
      "60% increased Immobilisation Buildup",
    ];
    const bodies: any[] = [];
    const mins = (body: any) => (body.query.stats ?? []).flatMap((g: any) => g.filters ?? []).map((f: any) => f.value?.min);
    const asks = (amounts: number[]) => amounts.map((amount) => ({ amount, currency: "divine", mods: cheapCopy }));
    let clock = 1_900_000_000_000;
    const out = await priceItemWithComps({
      item_text: ITEMS.agnar,
      liveComps: true,
      divine_in_exalted: 311,
      chaos_per_divine: 24.7,
      trade: {
        ...trade(
          makeSimpleFetch(bodies, (body) =>
            mins(body).includes(7.29)
              ? { total: 18, listings: asks([10, 12, 21, 30, 30, 30, 40, 40, 40, 50]) }
              : { total: 105, listings: asks([6, 6, 7, 8, 10, 10, 10, 10]) },
          ),
        ),
        nowImpl: () => (clock += 15_000),
      },
    });
    expect(mins(bodies[1])).toEqual(expect.arrayContaining([7.29, 17]));
    expect(out.estimatedMinDiv).toBeGreaterThan(20);
    expect(out.estimatedMaxDiv).toBeLessThanOrEqual(40);
    expect(out.priceIsFloor).toBeUndefined();
  });

  it.each(Object.entries(ITEMS))("%s: searches by its own stats and never invents a price", async (_name, text) => {
    const { out, bodies } = await quiet(text);
    expect(bodies.length).toBeGreaterThan(0);
    expect(out.estimatedMinDiv).toBeNull();
    expect(out.emptyReason).toBe("zero_listings");
  });

  it("does not relax +2 skill levels to +1", async () => {
    const { out, json } = await quiet(ITEMS.gloves);
    const id = out.keyMods.find((k) => /Melee Skills/.test(k.label));
    expect(id).toBeDefined();
    const mins = json.flatMap((j) => JSON.parse(j).query.stats.flatMap((g: any) => g.filters)).filter((f: any) => f.value?.min === 1);
    expect(mins).toEqual([]);
  });

  it("leaves rune lines and granted skills out of the searched stats", async () => {
    const agnar = await quiet(ITEMS.agnar);
    expect(agnar.out.keyMods.filter((k) => k.included).map((k) => k.label).join()).not.toMatch(/Bonded/);
    expect(agnar.out.keyMods.find((k) => /Grants Skill/.test(k.label))?.omittedReason ?? "fluff_mod").toBe("fluff_mod");
    const boots = await quiet(ITEMS.boots);
    expect(boots.out.keyMods.filter((k) => k.included).map((k) => k.label).join()).not.toMatch(/Bonded|Cooldown Recovery/);
  });
});

describe("poe.ninja exchange rates", () => {
  it("converts divine-denominated values, including other listing currencies", () => {
    const r = ninjaExchangeRatesFromResponse(
      { core: { primary: "divine" }, lines: [{ id: "exalted", primaryValue: 0.0032 }, { id: "chaos", primaryValue: 0.04 }, { id: "mirror", primaryValue: 1959 }] },
      "2026-12-25T00:00:00Z",
    )!;
    expect(r.chaosPerDivine).toBeCloseTo(25);
    expect(r.exaltedPerDivine).toBeCloseTo(312.5);
    expect(r.chaosPerExalted).toBeCloseTo(0.08);
    expect(r.chaosPerCurrency!.mirror).toBeCloseTo(48975);
    expect(ninjaExchangeRatesFromResponse({ core: { primary: "exalted" }, lines: [] }, "")).toBeNull();
  });
});

describe("items that sell without modifiers", () => {
  const copied = (itemClass: string, rarity: string, names: string[], ...blocks: string[][]) =>
    [[`Item Class: ${itemClass}`, `Rarity: ${rarity}`, ...names], ...blocks].map((b) => b.join("\n")).join("\n--------\n");
  const MARKET: Record<string, Array<[string, number, number]>> = {
    currency: [["Divine Orb", 320, 9000], ["Chaos Orb", 13, 9000], ["Exalted Orb", 1, 9000]],
    uncutgems: [["Uncut Skill Gem (Level 19)", 16, 400], ["Uncut Skill Gem (Level 20)", 1120, 300]],
    incursion: [["Jiquani's Thesis", 24000, 4]],
    armour: [["Temporalis Silk Robe", 856000, 23], ["Cloak of Flame Silk Robe", 3, 400], ["Ghostwrithe Tattered Robe", 2, 90]],
  };
  const market = (bodies: any[]) =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname === "api.poe2scout.com") {
        const rows = MARKET[url.searchParams.get("category") ?? ""] ?? [];
        return new Response(JSON.stringify({ Items: rows.map(([Text, CurrentPrice, CurrentQuantity]) => ({ Text, CurrentPrice, CurrentQuantity })) }), { status: 200 });
      }
      if (url.pathname.includes("/search/")) bodies.push(JSON.parse(String(init?.body)).query);
      return new Response(JSON.stringify({ id: "Q0", total: 0, result: [] }), { status: 200 });
    }) as typeof fetch;
  const priced = async (item_text: string) => {
    const bodies: any[] = [];
    const out = await priceItemWithComps({ item_text, liveComps: true, divine_in_exalted: 320, chaos_per_divine: 25, trade: trade(market(bodies)) });
    return { out, bodies };
  };

  it("looks up currency by name and spends no search on it", async () => {
    const { out, bodies } = await priced(copied("Stackable Currency", "Currency", ["Divine Orb"], ["Stack Size: 7/10"]));
    expect(out.known).toMatchObject({ kind: "market", name: "Divine Orb", eachDiv: 1, stack: 7 });
    expect(out).toMatchObject({ priceStatus: "live_verified", priceSource: "price_book", estimatedMinDiv: 1, confidence: "high" });
    expect(bodies).toHaveLength(0);
  });

  it("prices an uncut gem by its level and distrusts a thin market", async () => {
    expect((await priced(copied("Uncut Skill Gems", "Currency", ["Uncut Skill Gem"], ["Level: 19"]))).out.known).toMatchObject({ eachEx: 16 });
    expect((await priced(copied("Augment", "Currency", ["Jiquani's Thesis"], ["Stack Size: 1/10"]))).out.confidence).toBe("low");
  });

  it("keeps the price of a gem instead of comparing its tags", async () => {
    const listing = { id: "a", listing: { price: { amount: 4, currency: "divine" }, account: { name: "x" } }, item: { rarity: "Gem", baseType: "Lightning Arrow", typeLine: "Lightning Arrow", properties: [{ name: "Attack Damage", values: [["250%", 0]] }] } };
    const base = market([]);
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/search/")) return new Response(JSON.stringify({ id: "Q1", total: 4, result: ["a", "b", "c", "d"] }), { status: 200 });
      if (url.includes("/fetch/")) return new Response(JSON.stringify({ result: ["a", "b", "c", "d"].map((id) => ({ ...listing, id, listing: { ...listing.listing, account: { name: id } } })) }), { status: 200 });
      return base(input, init);
    }) as typeof fetch;
    const item_text = copied("Skill Gems", "Gem", ["Lightning Arrow"], ["Attack, Projectile, Lightning", "Level: 20 (Max)"]);
    const out = await priceItemWithComps({ item_text, liveComps: true, divine_in_exalted: 320, chaos_per_divine: 25, trade: trade(f) });
    expect(out).toMatchObject({ estimatedMinDiv: 4, estimatedMaxDiv: 4 });
    expect(out.unlisted ?? out.comparison ?? out.priceIsFloor).toBeUndefined();
  });

  it("lists what an unidentified unique can be", async () => {
    const { out, bodies } = await priced(copied("Body Armours", "Unique", ["Silk Robe"], ["Item Level: 82"], ["Unidentified"]));
    expect(out.known).toMatchObject({ kind: "one_of", options: [{ name: "Temporalis" }, { name: "Cloak of Flame" }] });
    expect(bodies[0]).toMatchObject({ type: "Silk Robe", filters: { type_filters: { filters: { rarity: { option: "unique" } } }, misc_filters: { filters: { identified: { option: "false" } } } } });
  });

  it("falls back to a typical copy when a unique cannot be compared", async () => {
    const { out } = await priced(copied("Body Armours", "Unique", ["Cloak of Flame", "Silk Robe"], ["Item Level: 82"], ["+30% to Fire Resistance"]));
    expect(out.known).toMatchObject({ kind: "typical", eachEx: 3 });
    expect(out.priceStatus).toBe("no_live_comps");
  });

  it.each([
    ["a plain base by item level", copied("Body Armours", "Normal", ["Vile Robe"], ["Item Level: 82"]), { type: "Vile Robe", filters: { type_filters: { filters: { rarity: { option: "normal" }, ilvl: { min: 82 } } } } }],
    ["a skill gem by level, quality and sockets", copied("Skill Gems", "Gem", ["Lightning Arrow"], ["Level: 20 (Max)", "Quality: +20% (augmented)"], ["Sockets: G G G G G "]), { type: "Lightning Arrow", filters: { type_filters: { filters: { quality: { min: 20 } } }, misc_filters: { filters: { gem_level: { min: 20 }, gem_sockets: { min: 5 } } } } }],
    ["a trial key by area level", copied("Trial Coins", "Currency", ["Djinn Barya"], ["Area Level: 80", "Number of Trials: 4"], ["Item Level: 80"]), { type: "Djinn Barya", filters: { misc_filters: { filters: { area_level: { min: 80 } } } } }],
    ["an unidentified rare", copied("Rings", "Rare", ["Amethyst Ring"], ["Item Level: 82"], ["Unidentified"]), { type: "Amethyst Ring", filters: { misc_filters: { filters: { identified: { option: "false" } } } } }],
    ["a charm", copied("Charms", "Magic", ["Ruby Charm of the Foliage"], ["Item Level: 80"], ["20% increased Duration"]), { type: "Ruby Charm", filters: { type_filters: { filters: { rarity: { option: "magic" } } } } }],
    ["a flask by a category the site knows", copied("Mana Flasks", "Magic", ["Ultimate Mana Flask"], ["Item Level: 80"], ["40% increased Recovery rate"]), { filters: { type_filters: { filters: { category: { option: "flask.mana" } } } } }],
  ])("searches %s", async (_what, text, query) => {
    const { bodies } = await priced(text);
    expect(bodies[0]).toMatchObject(query);
  });
});

describe("items whose exact combination is not on sale", () => {
  const CAP = [
    "Item Class: Helmets", "Rarity: Magic", "Elusory Velvet Cap", "--------", "Quality: +28% (augmented)", "Evasion Rating: 576 (augmented)", "--------",
    "Item Level: 81", "--------", '{ Prefix Modifier "Elusory" (Tier: 1) — Evasion }', "+202(177-207) to Evasion Rating",
  ].join("\n");
  type Seen = { quality?: number; ilvl?: number; sockets?: number; mods: number };
  /** Lists items only for searches that `sells` accepts; anything that finds the whole combination is refused by the tests. */
  const priced = async (text: string, sells: (q: Seen) => boolean, ask: (q: Seen) => number = () => 1) => {
    const bodies: any[] = [];
    const seen = (b: any): Seen => ({
      quality: b.query.filters.type_filters?.filters.quality?.min,
      ilvl: b.query.filters.type_filters?.filters.ilvl?.min,
      sockets: b.query.filters.equipment_filters?.filters.rune_sockets?.min,
      mods: b.query.stats.flatMap((g: any) => g.filters).length,
    });
    const f = makeSimpleFetch(bodies, (b) => {
      const q = seen(b);
      return sells(q) ? { total: 4, listings: Array.from({ length: 4 }, (_, k) => ({ amount: ask(q) + k / 10, currency: "divine", mods: ["+190 to Evasion Rating"] })) } : { total: 0, listings: [] };
    });
    const out = await priceItemWithComps({ item_text: text, liveComps: true, divine_in_exalted: 250, chaos_per_divine: 30, trade: trade(f) });
    return { out, seen: bodies.map(seen) };
  };

  it("prices the modifier without the quality, and says what those listings lack", async () => {
    const { out, seen } = await priced(CAP, (q) => q.mods > 0 && q.quality == null);
    expect(out.priceStatus).toBe("live_verified");
    expect(out.loosened).toEqual(["quality", "ilvl"]);
    expect(out.priceIsFloor).toBe(true);
    expect(out.unmatchedMods).toEqual(["28% quality", "item level 81"]);
    expect(seen.length).toBeLessThanOrEqual(4);
  });

  it("takes the dearer part when both are on sale", async () => {
    const { out } = await priced(CAP, (q) => (q.mods > 0) !== (q.quality != null), (q) => (q.quality ? 9 : 2));
    expect(out.estimatedMinDiv).toBeGreaterThanOrEqual(9);
    expect(out.fromParts).toBe(true);
    expect(out.fair).toBeUndefined();
    expect(out.unmatchedMods).toEqual(["+202 to Evasion Rating"]);
  });

  it("leaves no kind of item asking for a rare property to the end", async () => {
    const kinds = [
      ["Helmets", "Velvet Cap"], ["Body Armours", "Silk Robe"], ["Rings", "Sapphire Ring"], ["Bows", "Warmonger Bow"], ["Wands", "Attuned Wand"], ["Life Flasks", "Ultimate Life Flask"],
    ];
    for (const [cls, base] of kinds) {
      for (const [rarity, name] of [["Normal", base], ["Magic", `Virile ${base}`], ["Rare", `Doom Song\n${base}`]]) {
        clearTrade2SearchCache();
        clearCompPriceCache();
        resetTrade2RateLimitState();
        const mods = rarity === "Normal" ? "" : '\n--------\n{ Prefix Modifier "Virile" (Tier: 1) — Life }\n+110(100-119) to maximum Life';
        const { seen } = await priced(`Item Class: ${cls}\nRarity: ${rarity}\n${name}\n--------\nQuality: +28% (augmented)\n--------\nSockets: S S S\n--------\nItem Level: 82${mods}`, () => false);
        const what = `${rarity} ${base}`;
        expect(seen.some((q) => q.quality == null && q.sockets == null), what).toBe(true);
        expect(seen.length, what).toBeLessThanOrEqual(4);
      }
    }
  });
});

describe("base and open-modifier locks", () => {
  const AMULET = [
    "Item Class: Amulets", "Rarity: Rare", "Empyrean Heart", "Solar Amulet", "--------", "Item Level: 81", "--------",
    "{ Implicit Modifier }", "+12(10-15) to Spirit", "--------",
    '{ Prefix Modifier "Steady" (Tier: 3) — Attack }', "+182(168-236) to Accuracy Rating",
    '{ Suffix Modifier "of Battle" (Tier: 1) — Attack }', "+3 to Level of all Melee Skills",
    '{ Suffix Modifier "of the Universe" (Tier: 3) — Attribute }', "+20(19-20) to all Attributes",
    '{ Suffix Modifier "of Bliss" (Tier: 3) — Mana }', "41(40-49)% increased Mana Regeneration Rate",
  ].join("\n");
  const EMPTY_PREFIX = "pseudo.pseudo_number_of_empty_prefix_mods";

  /** `found(query)` says how many listings a search has. */
  const site = (found: (query: any) => number) => {
    const queries: any[] = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/search/")) {
        const { query } = JSON.parse(String(init?.body));
        queries.push(query);
        const n = found(query);
        return new Response(JSON.stringify({ id: `Q${queries.length}`, total: n, result: Array.from({ length: Math.min(n, 100) }, (_, k) => `r${queries.length}x${k}`) }), { status: 200 });
      }
      const ids = decodeURIComponent(url.split("/fetch/")[1] ?? "").split("?")[0]!.split(",");
      return new Response(JSON.stringify({ result: ids.map((id, k) => ({
        id,
        listing: { price: { amount: 8 + k, currency: "divine" }, account: { name: id } },
        item: { name: id, typeLine: "Solar Amulet", baseType: "Solar Amulet", rarity: "Rare", ilvl: 81, implicitMods: ["+12 to Spirit"], explicitMods: [
          { description: "+3 to Level of all [Melee|Melee] Skills", mods: [{ name: "of Battle", tier: "S1" }] },
          { description: `+${170 + k} to Accuracy Rating`, mods: [{ name: "Steady", tier: "P3" }] },
        ] },
      })) }), { status: 200 });
    }) as typeof fetch;
    return { f, queries };
  };
  const statIds = (query: any) => query.stats.flatMap((g: any) => g.filters.map((s: any) => s.id));
  const run = (f: typeof fetch, ignore?: CompPriceInput["ignore"]) =>
    priceItemWithComps({ item_text: AMULET, liveComps: true, divine_in_exalted: 250, chaos_per_divine: 30, ...(ignore ? { ignore } : {}), trade: trade(f) });

  it("asks for the same base with the same room, and nothing looser when that finds enough", async () => {
    const { f, queries } = site(() => 10);
    const out = await run(f);
    expect(queries).toHaveLength(1);
    expect(queries[0].type).toBe("Solar Amulet");
    expect(queries[0].stats[0].filters).toContainEqual(expect.objectContaining({ id: EMPTY_PREFIX, value: { min: 2 } }));
    expect(out.loosened).toBeUndefined();
  });

  it("does not learn from the cheap end of a crowd when a few close ones are on sale", async () => {
    const { f, queries } = site((q) => (q.stats[1]?.value?.min === 1 ? 3774 : 4));
    const out = await run(f);
    expect(queries).toHaveLength(2);
    expect(out.comparison?.listings).toHaveLength(4);
  });

  it("gives up the base before the room, and says so", async () => {
    const { f, queries } = site((q) => (q.type ? 1 : 10));
    const out = await run(f);
    expect(queries.at(-1).type).toBeUndefined();
    expect(statIds(queries.at(-1))).toContain(EMPTY_PREFIX);
    expect(out.loosened).toEqual(["base"]);
  });

  it("never loosens what the player locked, and drops what they unlocked", async () => {
    const strict = site(() => 0);
    await run(strict.f, { traits: [] });
    expect(strict.queries.length).toBeGreaterThan(0);
    expect(strict.queries.every((q) => q.type === "Solar Amulet" && statIds(q).includes(EMPTY_PREFIX))).toBe(true);
    const free = site(() => 0);
    await run(free.f, { traits: ["base", "open_prefixes"] });
    expect(free.queries.every((q) => q.type === undefined && !statIds(q).includes(EMPTY_PREFIX))).toBe(true);
  });

  it("counts a two-line modifier once and offers no room on items that cannot be crafted", () => {
    const ids = (text: string) => itemLocks(parsePoe2Item(text)).map((l) => l.label);
    expect(ids(AMULET)).toEqual(["Solar Amulet", "2 open prefixes"]);
    expect(ids(AMULET.replace("+182(168-236) to Accuracy Rating", "+182(168-236) to Accuracy Rating\n20% increased Light Radius"))).toEqual(["Solar Amulet", "2 open prefixes"]);
    expect(ids(AMULET.replace(/^\{.*\}\n/gm, "").replace("to Spirit", "to Spirit (implicit)"))).toEqual(["Solar Amulet", "2 open modifiers"]);
    expect(ids(`${AMULET}\n--------\nCorrupted`)).toEqual(["Solar Amulet"]);
  });
});
