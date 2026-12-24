import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fetchPoe2ScoutPrices } from "../meta/fetchers.js";

/** Quantity per run and the dated page price in divines, used only when no live price exists. */
type InputRow = readonly [item: string, perRun: number, snapshotDiv: number];
/** Total count over the whole sample and the dated page price in divines. */
type DropRow = readonly [item: string, count: number, snapshotDiv: number];

export interface FarmRecipe {
  id: string;
  name: string;
  kind: "map" | "boss";
  sampleRuns: number;
  /** "recorded" = counted by the author; "modelled" = built from published drop rates. */
  sampleType: "recorded" | "modelled";
  /** Author's pace: stated, or derived from the page's profit per hour and per run. */
  runsPerHour: number;
  inputs: readonly InputRow[];
  drops: readonly DropRow[];
  setup: readonly string[];
  build: string;
  notes?: string;
  sourceUrl: string;
}

export const FARM_RECIPES_AS_OF = "2026-12-24";
const CHAOS = 1 / 24.7;
const FOE = "https://farmofexile.com/poe2/article/";

export const FARM_RECIPES: readonly FarmRecipe[] = [
  {
    id: "grand_expedition",
    name: "Juiced Grand Expedition",
    kind: "map",
    sampleRuns: 67,
    sampleType: "recorded",
    runsPerHour: 9.1,
    inputs: [
      ["Expedition Logbook", 0.15, 1.81 * CHAOS],
      ["Waystone (Tier 15)", 1, 0.64 * CHAOS],
      ["Irradiated Tablet (additional random Modifier, effectiveness)", 0.07, 7.2],
      ["Irradiated Tablet (additional random Modifier, rare monsters)", 0.07, 5],
      ["Irradiated Tablet (additional random Modifier, rarity)", 0.07, 2.4],
      ["Irradiated Tablet (travel maps)", 0.1, 8 * CHAOS],
    ],
    drops: [
      ["Divine Orb", 162, 1],
      ["Chaos Orb", 485, CHAOS],
      ["Greater Chaos Orb", 60, 2.89 * CHAOS],
      ["Perfect Chaos Orb", 4, 2.2],
      ["Perfect Exalted Orb", 27, 2.1],
      ["Orb of Annulment", 29, 8.72 * CHAOS],
      ["Fracturing Orb", 3, 2.6],
      ["Perfect Orb of Augmentation", 6, 4.41 * CHAOS],
      ["Astrid's Creativity", 4, 1.5],
      ["Perfect Flux", 1, 24.2],
    ],
    setup: [
      "Grand Expedition maps: 3 Irradiated Tablets with \"Map has 1 additional random Modifier\"; cheaper Irradiated Tablets on travel maps",
      "Tier 15 Waystones with 8 modifiers: monster effectiveness and item rarity",
      "Doryani: Evolutionary Pressure, Improved Calibration, Volatile Connection, Stitch the Flesh",
    ],
    build: "Strong build that is comfortable in heavily modified maps; the author wears 127% item rarity and expects less without it",
    sourceUrl: `${FOE}juiced-grand-expedition-farm`,
  },
  {
    id: "ritual_head_of_the_king",
    name: "Ritual Omens with Head of the King chains",
    kind: "map",
    sampleRuns: 10,
    sampleType: "recorded",
    runsPerHour: 10.2,
    inputs: [
      ["Head of the King", 0.2, 1.5],
      ["Waystone (Tier 16)", 1, 15 * CHAOS],
      ["Freedom of Faith", 1, 2 * CHAOS],
      ["Ritual Tablet (cheaper rerolling)", 0.1, 11 * CHAOS],
      ["Ritual Tablet (Omen chance)", 0.1, 1.2],
    ],
    drops: [
      ["Omen of Whittling", 3, 4],
      ["Omen of Sinistral Annulment", 1, 5.6],
      ["Omen of Dextral Annulment", 1, 4.6],
      ["Omen of Sanctification", 2, 11 * CHAOS],
      ["Omen of Sinistral Crystallisation", 1, 5.23 * CHAOS],
      ["Omen of Dextral Crystallisation", 1, 6.61 * CHAOS],
      ["Omen of the Blessed", 1, 4.02 * CHAOS],
      ["Omen of Catalysing Exaltation", 5, 1.83 * CHAOS],
    ],
    setup: [
      "Attach Head of the King at a Ritual node; re-attach until the six-map path has reduced reroll cost and increased tribute",
      "Freedom of Faith, one tablet for cheaper deferring and rerolling, one for favours to be Omens",
      "Corrupted Tier 16 Waystones with pack size; Jado with Unexpected Missions and Long Days",
    ],
    build: "Clears corrupted Tier 16 maps comfortably",
    sourceUrl: `${FOE}ritual-omen-farming-with-head-of-the-king-chains`,
  },
  {
    id: "ritual_cities",
    name: "Ritual in Cities",
    kind: "map",
    sampleRuns: 6,
    sampleType: "recorded",
    runsPerHour: 8.2,
    inputs: [
      ["Head of the King", 0.17, 1.5],
      ["Waystone (Tier 15)", 1, 0.64 * CHAOS],
      ["Freedom of Faith", 0.2, 2 * CHAOS],
      ["Ritual Tablet (additional rerolls)", 0.1, 6.1],
      ["Ritual Tablet (cheaper rerolling)", 0.2, 10 * CHAOS],
    ],
    drops: [
      ["Omen of Whittling", 2, 3.9],
      ["Omen of Dextral Erasure", 1, 4.3],
      ["Omen of Dextral Crystallisation", 3, 6.61 * CHAOS],
      ["Omen of Sinistral Crystallisation", 1, 5.23 * CHAOS],
      ["Call of the Shadows", 6, 0.55 * CHAOS],
      ["Perfect Jeweller's Orb", 1, 11 * CHAOS],
      ["Greater Jeweller's Orb", 1, 0.11 * CHAOS],
      ["Divine Orb", 3, 1],
      ["Cryptic Key", 2, 9.47 * CHAOS],
    ],
    setup: [
      "City maps with Head of the King attached; History of Precursors Cartography",
      "Freedom of Faith, one tablet with additional rerolls, two with cheaper rerolling and deferring",
      "Ritual tree: Traveller's Woe, Invigorated Sacrifices, Mysterious Rites",
    ],
    build: "No heavy juicing or rarity gear needed",
    notes: "The page prices a Tier 16 Waystone, but its text says Tier 15 is run; Tier 15 is used here.",
    sourceUrl: `${FOE}ritual-farming-in-cities`,
  },
  {
    id: "abyss_ulaman_cities",
    name: "Abyss Cities with Ulaman",
    kind: "map",
    sampleRuns: 30,
    sampleType: "recorded",
    runsPerHour: 5.7,
    inputs: [
      ["Unforeseen Consequences", 0.1, 13 * CHAOS],
      ["Waystone (Tier 15)", 1, 0.64 * CHAOS],
      ["Breach Tablet", 0.1, 1 * CHAOS],
    ],
    drops: [
      ["Heart of the Well", 15, 1.7],
      ["Divine Orb", 60, 1],
      ["Omen of Light", 2.5, 13.5],
      ["Omen of Abyssal Echoes", 0.5, 2.3],
    ],
    setup: [
      "City maps, Vaal first, then Faridun, then Ezomyte",
      "Tier 15 Waystones with 8 modifiers and 30%+ monster rarity",
      "Unforeseen Consequences plus three tablets of different types, each with +1 Rogue Exile; Hilda as Atlas master",
    ],
    build: "Not stated by the source",
    sourceUrl: `${FOE}abyss-city-farm-with-ulaman`,
  },
  {
    id: "abyss_amanamu",
    name: "Abyss Depths with Amanamu (budget)",
    kind: "map",
    sampleRuns: 20,
    sampleType: "recorded",
    runsPerHour: 10,
    inputs: [
      ["Abyss Tablet", 0.3, 2 * CHAOS],
      ["Waystone (Tier 15)", 1, 0.64 * CHAOS],
    ],
    drops: [
      ["Omen of Light", 1, 13.4],
      ["Omen of Abyssal Echoes", 4, 2.3],
      ["Kulemak's Invitation", 6, 3.2],
      ["Heart of the Well", 1, 1.7],
    ],
    setup: [
      "Three Abyss Tablets per map; their modifiers do not affect the Depths, only the number of tablets does",
      "Enter every Abyssal Depths; sell Kulemak's Invitations or run them",
    ],
    build: "Not stated by the source; 7 of 20 maps opened the Depths",
    notes: "Waystone cost added here; the page leaves it out.",
    sourceUrl: `${FOE}amanamu-abyss-farming-for-omens-and-invitations`,
  },
  {
    id: "essence",
    name: "Essences while progressing the Atlas",
    kind: "map",
    sampleRuns: 35,
    sampleType: "recorded",
    runsPerHour: 20,
    inputs: [
      ["Vaal Orb", 2, 0.33 * CHAOS],
      ["Waystone (Tier 15)", 1, 0.64 * CHAOS],
    ],
    drops: [
      ["Perfect Essence of Sorcery", 26, 0.23 * CHAOS],
      ["Perfect Essence of Battle", 25, 2.81 * CHAOS],
      ["Perfect Essence of the Infinite", 25, 0.73 * CHAOS],
      ["Perfect Essence of Command", 14, 1.77 * CHAOS],
      ["Perfect Essence of Seeking", 14, 0.69 * CHAOS],
      ["Perfect Essence of Flames", 12, 0.68 * CHAOS],
      ["Perfect Essence of the Body", 3, 0.27 * CHAOS],
      ["Perfect Essence of Enhancement", 2, 2.62 * CHAOS],
      ["Perfect Essence of Haste", 1, 1.7 * CHAOS],
      ["Divine Orb", 11, 1],
    ],
    setup: [
      "Three-modifier Waystones with two tablets that add an Essence",
      "Vaal the unwanted Essences, keep the valuable ones, reroll leftovers",
    ],
    build: "Any league starter",
    notes: "The 20 maps an hour is the site's 3-minute estimate, not the author's time.",
    sourceUrl: `${FOE}essence-farming-while-progressing-the-atlas`,
  },
  {
    id: "vessel_of_kulemak",
    name: "Vessel of Kulemak (empowered)",
    kind: "boss",
    sampleRuns: 100,
    sampleType: "recorded",
    runsPerHour: 16.9,
    inputs: [["Kulemak's Invitation", 1, 3.2]],
    drops: [
      ["Ancient Jawbone", 36, 5.4],
      ["Ancient Rib", 35, 2.1],
      ["Ancient Collarbone", 29, 2.6],
      ["Darkness Enthroned", 59, 0.24 * CHAOS],
      ["The Unborn Lich", 38, 0.08 * CHAOS],
      ["Divine Orb", 16, 1],
      ["Tecrod's Revenge", 7, 3.54 * CHAOS],
      ["Undying Hate", 3, 1.1],
    ],
    setup: ["Steal a Lich's power three times, then return the finger on the fourth kill"],
    build: "Balanced resistances: the fight deals cold, lightning, fire and physical damage",
    notes: "The guaranteed Grip of Kulemak ring is not counted; its value depends on its modifiers.",
    sourceUrl: `${FOE}vessel-of-kulemak-empowered`,
  },
  {
    id: "aberration",
    name: "The Aberration",
    kind: "boss",
    sampleRuns: 100,
    sampleType: "modelled",
    runsPerHour: 24,
    inputs: [["The Triskelion Reforged", 1, 3.64 * CHAOS]],
    drops: [
      ["Venerable Starlit Ore", 37, 1 * CHAOS],
      ["Warding Starlit Ore", 37, 1.27 * CHAOS],
      ["Veridical Starlit Ore", 15, 1.33 * CHAOS],
      ["Revered Starlit Ore", 8, 5.8 * CHAOS],
      ["Twisted Empyrean", 3, 3],
      ["Olroth's Conviction", 5, 1 * CHAOS],
      ["Olroth's Hubris", 5, 1.75 * CHAOS],
      ["Emergent Protection", 3.5, 8.8],
      ["Emergent Instinct", 3, 4 * CHAOS],
      ["Emergent Possibility", 2, 5.6],
      ["Emergent Vigour", 0.7, 14.6],
    ],
    setup: ["Defeat Olroth, Origin of the Fall once first; each run consumes one Triskelion Reforged"],
    build: "Strong character that kills it cleanly in about 90 seconds",
    sourceUrl: `${FOE}the-aberration-farm`,
  },
  {
    id: "arbiter_of_ash",
    name: "The Arbiter of Ash",
    kind: "boss",
    sampleRuns: 100,
    sampleType: "modelled",
    runsPerHour: 20,
    inputs: [
      ["Weathered Crisis Fragment", 1, 2.5],
      ["Faded Crisis Fragment", 1, 2.5],
      ["Ancient Crisis Fragment", 1, 2.4],
    ],
    drops: [
      ["Morior Invictus", 48, 9.4],
      ["Prism of Belief", 23, 6.1],
      ["Sacred Flame", 12, 9 * CHAOS],
      ["Solus Ipse", 10.57, 1 * CHAOS],
      ["Ab Aeterno", 3.67, 1 * CHAOS],
      ["Sine Aequo", 2.76, 1.2],
      ["Arbiter's Ignition", 3, 8.11 * CHAOS],
      ["The Arbiter's Reliquary Key", 0.5, 7.2],
    ],
    setup: ["One of each Crisis Fragment per attempt"],
    build: "Fire resistance, a reliable movement skill and enough damage to avoid standing in Blackflame",
    sourceUrl: `${FOE}the-arbiter-of-ash`,
  },
];

const LIVE_CATEGORIES = ["currency", "ritual", "abyss", "fragments", "expedition", "essences", "jewel", "armour", "weapon", "accessory"] as const;
/** Categories whose prices come from the in-game Currency Exchange rather than from item listings. */
const EXCHANGE_CATEGORIES = new Set<string>(["currency", "ritual", "abyss", "fragments", "expedition", "essences"]);
/** A listing-based unique price this far from the dated page price is treated as unreliable: the lower one is used. */
const CONFLICT_RATIO = 2.5;
/** Share of the listed price kept after undercutting and exchange spread. */
const SELL_FACTOR = 0.9;
/** Session lengths to budget for, longest first; a small budget gets a shorter session. */
const BANKROLL_RUNS = [20, 10, 5, 1] as const;
/** Typical author pace on map farms; own pace against it scales every farm. */
const AUTHOR_MAPS_PER_HOUR = 9.1;
/** Divines are what profit is counted in, so they carry no selling loss. */
const sellFactor = (item: string) => (item === "Divine Orb" ? 1 : SELL_FACTOR);

export interface LivePriceBook {
  /** Divine value by lower-case item name; uniques are also reachable without their base name. */
  get(item: string): { div: number; exchange: boolean } | null;
  fetchedAt: string;
  exPerDiv: number;
  missingCategories: string[];
}

/** Loads every category the recipes need. A category that fails is reported, never guessed. */
export async function loadLivePriceBook(
  league: string,
  fetchPrices: typeof fetchPoe2ScoutPrices = fetchPoe2ScoutPrices,
): Promise<LivePriceBook> {
  const settled = await Promise.allSettled(LIVE_CATEGORIES.map((category) => fetchPrices({ league, category })));
  const missingCategories: string[] = [];
  const ex = new Map<string, { ex: number; exchange: boolean }>();
  let fetchedAt = "";
  settled.forEach((r, i) => {
    const category = LIVE_CATEGORIES[i]!;
    if (r.status === "rejected" || r.value.items.length === 0 || r.value.fallbackUsed) {
      missingCategories.push(category);
      return;
    }
    // The oldest category dates the whole book.
    if (r.value.fetched_at && (!fetchedAt || r.value.fetched_at < fetchedAt)) fetchedAt = r.value.fetched_at;
    for (const it of r.value.items) {
      if (it.priceEx && it.priceEx > 0) ex.set(it.name.toLowerCase(), { ex: it.priceEx, exchange: EXCHANGE_CATEGORIES.has(category) });
    }
  });
  const exPerDiv = ex.get("divine orb")?.ex;
  if (!exPerDiv) throw new Error("Live prices unavailable: the currency category returned no Divine Orb price. Try again in a few minutes.");
  return {
    get(item) {
      const key = item.toLowerCase();
      const hit = ex.get(key) ?? [...ex].find(([name, v]) => !v.exchange && name.startsWith(`${key} `))?.[1];
      return hit ? { div: hit.ex / exPerDiv, exchange: hit.exchange } : null;
    },
    fetchedAt,
    exPerDiv: Math.round(exPerDiv * 10) / 10,
    missingCategories,
  };
}

export interface FarmSession {
  farm: string;
  runs: number;
  loot: Record<string, number>;
  spentDiv?: number;
  loggedAt: string;
}

export function defaultFarmSessionPath(): string {
  return join(process.env.EXILE_MCP_HOME?.trim() || join(homedir(), ".exile-mcp"), "farm-sessions.json");
}

export function readFarmSessions(path = defaultFarmSessionPath()): FarmSession[] {
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  return Array.isArray(parsed) ? (parsed as FarmSession[]) : [];
}

export function logFarmSession(input: Omit<FarmSession, "loggedAt">, path = defaultFarmSessionPath()): FarmSession {
  if (!FARM_RECIPES.some((r) => r.id === input.farm)) {
    throw new Error(`Unknown farm "${input.farm}". Use one of: ${FARM_RECIPES.map((r) => r.id).join(", ")}`);
  }
  if (!Number.isInteger(input.runs) || input.runs < 1) throw new Error("log_session.runs must be a whole number of at least 1");
  for (const [item, count] of Object.entries(input.loot)) {
    if (!Number.isFinite(count) || count < 0) throw new Error(`log_session.loot["${item}"] must be a count of 0 or more`);
  }
  const session: FarmSession = { ...input, loggedAt: new Date().toISOString() };
  const sessions = [...readFarmSessions(path), session];
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(sessions, null, 2));
  return session;
}

export interface RankedFarm {
  id: string;
  name: string;
  kind: FarmRecipe["kind"];
  profit_div_per_run: number;
  /** One standard error either side, from how few drops the sample holds. */
  profit_div_per_run_range: [number, number];
  profit_div_per_hour: number;
  profit_div_per_hour_range: [number, number];
  runs_per_hour: number;
  pace_source: "author" | "author_scaled_to_your_log";
  cost_div_per_run: number;
  /** Whole items to buy for `bankroll_runs` runs, at current prices. */
  bankroll_div: number;
  bankroll_runs: number;
  sample: string;
  your_runs: number;
  /** Largest single source of income; the farm stands or falls with its price. */
  depends_on: { item: string; share_pct: number; price_div: number; break_even_price_div: number | null };
  shopping_list: Array<{ item: string; quantity: number; div_each: number; price: PriceSource }>;
  setup: readonly string[];
  build: string;
  warnings: string[];
  source_url: string;
}

type PriceSource = "live" | "dated_page" | "conflict_lower_used";

export interface FarmPlan {
  farms: RankedFarm[];
  excluded: Array<{ id: string; name: string; reason: string }>;
  prices_fetched_at: string;
  ex_per_div: number;
  recipes_as_of: string;
  method: string;
}

const round = (n: number, digits = 2) => Math.round(n * 10 ** digits) / 10 ** digits;

export function rankFarms(input: {
  prices: LivePriceBook;
  budgetDiv?: number;
  /** Own maps per hour from `Client.txt`; scales each author's pace, so quick farms stay quick. */
  ownMapsPerHour?: number | null;
  sessions?: readonly FarmSession[];
  recipes?: readonly FarmRecipe[];
}): FarmPlan {
  const { prices } = input;
  const farms: RankedFarm[] = [];
  const excluded: FarmPlan["excluded"] = [];

  for (const recipe of input.recipes ?? FARM_RECIPES) {
    const warnings: string[] = [];
    const priceOf = (item: string, snapshotDiv: number): { div: number; source: PriceSource } => {
      const live = prices.get(item);
      if (!live) return { div: snapshotDiv, source: "dated_page" };
      const ratio = live.div / snapshotDiv;
      if (!live.exchange && (ratio > CONFLICT_RATIO || ratio < 1 / CONFLICT_RATIO)) {
        warnings.push(`${item}: listings say ${round(live.div)} div, the guide says ${round(snapshotDiv)} div. The lower price is used; its value depends on its rolls.`);
        return { div: Math.min(live.div, snapshotDiv), source: "conflict_lower_used" };
      }
      return { div: live.div, source: "live" };
    };

    const own = (input.sessions ?? []).filter((s) => s.farm === recipe.id);
    const ownRuns = own.reduce((n, s) => n + s.runs, 0);
    const runs = recipe.sampleRuns + ownRuns;
    const ownCount = (item: string) =>
      own.reduce((n, s) => n + (Object.entries(s.loot).find(([k]) => k.toLowerCase() === item.toLowerCase())?.[1] ?? 0), 0);

    const inputs = recipe.inputs.map(([item, qty, snap]) => ({ item, qty, ...priceOf(item, snap) }));
    const guideCost = inputs.reduce((n, i) => n + i.qty * i.div, 0);
    const cost = (guideCost * recipe.sampleRuns + own.reduce((n, s) => n + (s.spentDiv ?? guideCost * s.runs), 0)) / runs;
    const drops = recipe.drops.map(([item, count, snap]) => {
      const price = priceOf(item, snap);
      const total = count + ownCount(item);
      const each = price.div * sellFactor(item);
      return { item, ...price, perRun: (total / runs) * each, variance: (total * each * each) / (runs * runs), rate: total / runs };
    });
    // Loot the guide never lists still counts as income from the player's own runs.
    const listed = new Set(recipe.drops.map(([item]) => item.toLowerCase()));
    const extra = new Map<string, number>();
    for (const s of own) for (const [k, n] of Object.entries(s.loot)) if (!listed.has(k.toLowerCase())) extra.set(k, (extra.get(k) ?? 0) + n);
    for (const [item, count] of extra) {
      const live = prices.get(item);
      if (!live) {
        warnings.push(`${item} from your log has no live price and is not counted.`);
        continue;
      }
      const each = live.div * sellFactor(/^divine orb$/i.test(item) ? "Divine Orb" : item);
      drops.push({ item, div: live.div, source: "live", perRun: (count / runs) * each, variance: (count * each * each) / (runs * runs), rate: count / runs });
    }
    const income = drops.reduce((n, d) => n + d.perRun, 0);
    const stderr = Math.sqrt(drops.reduce((n, d) => n + d.variance, 0));
    const profit = income - cost;

    const ownPace = input.ownMapsPerHour != null && input.ownMapsPerHour > 0 ? input.ownMapsPerHour : null;
    const pace =
      ownPace === null
        ? recipe.runsPerHour
        : round(recipe.runsPerHour * (recipe.kind === "map" ? ownPace / AUTHOR_MAPS_PER_HOUR : Math.min(1, ownPace / AUTHOR_MAPS_PER_HOUR)), 1);
    const buyFor = (n: number) => inputs.map((i) => ({ ...i, quantity: Math.ceil(round(i.qty * n, 6)) }));
    const listCost = (n: number) => buyFor(n).reduce((sum, i) => sum + i.quantity * i.div, 0);
    const bankrollRuns = BANKROLL_RUNS.find((n) => input.budgetDiv == null || listCost(n) <= input.budgetDiv);
    const top = drops.reduce((a, b) => (b.perRun > a.perRun ? b : a));

    if (profit <= 0) {
      excluded.push({ id: recipe.id, name: recipe.name, reason: `Loses ${round(-profit)} div per run at current prices` });
      continue;
    }
    if (bankrollRuns === undefined) {
      excluded.push({ id: recipe.id, name: recipe.name, reason: `One run needs ${round(listCost(1), 1)} div of whole items; your budget is ${input.budgetDiv} div` });
      continue;
    }

    const datedShare = drops.filter((d) => d.source === "dated_page").reduce((n, d) => n + d.perRun, 0) / income;
    if (datedShare >= 0.2) warnings.push(`${Math.round(datedShare * 100)}% of the income uses ${FARM_RECIPES_AS_OF} guide prices because no live price exists.`);
    if (recipe.sampleRuns + ownRuns < 25) warnings.push(`Only ${runs} runs recorded: one lucky drop can carry the average.`);
    if (recipe.sampleType === "modelled") warnings.push("Built from published drop rates, not from recorded runs.");
    if (recipe.kind === "boss") warnings.push("Assumes back-to-back kills with the entry items already bought.");
    if (recipe.notes) warnings.push(recipe.notes);
    const breakEven = top.rate > 0 ? (cost - (income - top.perRun)) / (top.rate * sellFactor(top.item)) : 0;

    farms.push({
      id: recipe.id,
      name: recipe.name,
      kind: recipe.kind,
      profit_div_per_run: round(profit),
      profit_div_per_run_range: [round(profit - stderr), round(profit + stderr)],
      profit_div_per_hour: round(profit * pace, 1),
      profit_div_per_hour_range: [round((profit - stderr) * pace, 1), round((profit + stderr) * pace, 1)],
      runs_per_hour: pace,
      pace_source: ownPace === null ? "author" : "author_scaled_to_your_log",
      cost_div_per_run: round(cost),
      bankroll_div: round(listCost(bankrollRuns), 1),
      bankroll_runs: bankrollRuns,
      sample: `${recipe.sampleRuns} ${recipe.sampleType} runs`,
      your_runs: ownRuns,
      depends_on: {
        item: top.item,
        share_pct: Math.round((top.perRun / income) * 100),
        price_div: round(top.div),
        break_even_price_div: breakEven > 0 ? round(breakEven) : null,
      },
      shopping_list: buyFor(bankrollRuns).map((i) => ({ item: i.item, quantity: i.quantity, div_each: round(i.div, 3), price: i.source })),
      setup: recipe.setup,
      build: recipe.build,
      warnings,
      source_url: recipe.sourceUrl,
    });
  }

  farms.sort((a, b) => b.profit_div_per_hour_range[0] - a.profit_div_per_hour_range[0]);
  return {
    farms,
    excluded,
    prices_fetched_at: prices.fetchedAt,
    ex_per_div: prices.exPerDiv,
    recipes_as_of: FARM_RECIPES_AS_OF,
    method: `Profit = recorded drop counts x live price x ${SELL_FACTOR} minus input cost, sorted by the low end of the range. Shopping lists and bankroll cover the longest session (up to ${BANKROLL_RUNS[0]} runs) that fits the budget. The range assumes drops are independent; stacked drops make it wider. Log your own sessions to replace the authors' luck with yours.`,
  };
}

/** Values one logged session at live prices. Items without a live price are listed, not guessed. */
export function valueFarmSession(session: FarmSession, prices: LivePriceBook) {
  const unpriced: string[] = [];
  let lootDiv = 0;
  for (const [item, count] of Object.entries(session.loot)) {
    const price = prices.get(item);
    if (!price) unpriced.push(item);
    else lootDiv += count * price.div * sellFactor(/^divine orb$/i.test(item) ? "Divine Orb" : item);
  }
  const profit = lootDiv - (session.spentDiv ?? 0);
  return {
    farm: session.farm,
    runs: session.runs,
    loot_div: round(lootDiv),
    spent_div: session.spentDiv ?? null,
    profit_div: round(profit),
    profit_div_per_run: round(profit / session.runs),
    unpriced_items: unpriced,
  };
}
