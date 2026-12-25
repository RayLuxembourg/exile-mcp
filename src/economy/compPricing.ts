import { createHash } from "node:crypto";
import { MAX_ITEM_TEXT_BYTES, parsePoe2Item } from "../crafting/parser.js";
import { lruGet, lruSet, readResponseJsonWithCap } from "../net/httpLimits.js";
import { resolveUserAgent } from "../net/userAgent.js";
import {
  ensureTrade2StatsLoaded,
  fetchTrade2WithRateLimit,
  searchTrade2,
  TRADE2_API_BASE,
  Trade2RequestError,
  type Trade2ItemPrice,
  type Trade2SearchItem,
  type Trade2SearchOptions,
} from "../trade/search.js";
import { exchangeRateFromResponse, fetchExchangeRates, type ExchangeRates } from "../trade/exchange.js";
import type { Trade2LiveSearchParams } from "../trade/search.js";
import { lookupBase } from "../trade/defence.js";
import { openAffixes, type OpenAffixes } from "./openAffixes.js";
import {
  bracketByNearestCopies,
  compareListings,
  copiedHeaderNumbers,
  isDamageNumber,
  isDefenceNumber,
  isMatched,
  isLowerBetter,
  normalizeModKey,
  parseRoll,
  quantile,
  type ListingComparison,
  type NearestCopies,
  CORE_SHARE,
  estimateUnlisted,
  type UnlistedEstimate,
} from "./compareListings.js";
import { learnFairPrice, type FairPrice } from "./fairPrice.js";
import { findKnownPrice, tradesByName, type KnownPrice } from "./priceBook.js";
import { demandWorth } from "../data/modDemand-1.0.js";
import { DEFAULT_POE2_LEAGUE, hasTrade2DynamicStats, isGearClass, resolveTrade2StatId, resolveTradeLeague } from "../trade/url.js";
import { fetchPoe2ScoutPrices } from "../meta/fetchers.js";
import { readTrade2DiskCache, writeTrade2DiskCache } from "../trade/diskCache.js";
import { loadLiveCalibrationProfile, recordLiveCalibrationObservation } from "./calibration.js";
import { inferTabletType, isTabletItem, isWaystoneItem, scoreTabletMod } from "./endgamePricing.js";
import type { ParsedPoe2Item, TabletType } from "../types.js";
import {
  assessCleanCraftingBase,
  modifierWorth,
  extractItemHeaderMetrics,
  isExceptionalSocketsForClass,
  pricePoe2Item,
  summarizeResistances,
  type CleanCraftingBaseAssessment,
  type ParsedItemHeaderMetrics,
  type PricingCalibrationProfile,
  type ZeroCompPriceEstimate,
} from "./pricing.js";

export type CompPricingMethod = "live_comps" | "heuristic_fallback";

export type PriceStatus = "live_verified" | "thin_market" | "no_live_comps";

export type CompEmptyReason =
  | "zero_listings"
  | "thin_comps"
  | "rate_limited"
  | "timeout"
  | "cloudflare_blocked"
  | "exchange_unavailable"
  | "live_disabled"
  | "no_searchable_mods";

export interface CompListingEvidence {
  price: Trade2ItemPrice;
  chaosEquivalent: number;
  divEquivalent: number;
  exEquivalent: number;
  name: string;
  baseType: string;
  ilvl: number | null;
  quality: number;
  sockets: number;
  corrupted: boolean;
  fractured: boolean;
  keyRolls: string[];
  indexed: string | null;
  ageLabel: string | null;
  directUrl: string | null;
}

export interface CompKeyMod {
  label: string;
  included: boolean;
  omittedReason?: "unresolved_stat_id" | "covered_by_pseudo" | "fluff_mod" | "level_limit";
  fractured?: boolean;
  desecrated?: boolean;
}

export interface CompLevelReport {
  level: number;
  stats: string[];
  total: number;
  priced: number;
  usable: number;
  error?: string;
  errorCode?: Trade2RequestError["code"] | "soft_timeout" | "stats_unavailable" | "unresolved_stats";
  retryAfterSec?: number;
  policy?: string;
}

function recordCompLevelError(report: CompLevelReport, err: unknown): void {
  report.error = err instanceof Error ? err.message.split(". Open search")[0]! : "search failed";
  if (err instanceof Trade2RequestError || (err instanceof Error && "code" in err && typeof (err as { code?: unknown }).code === "string")) {
    report.errorCode = (err as { code: CompLevelReport["errorCode"] }).code;
  }
  if (err instanceof Trade2RequestError) {
    if (err.retryAfterSec !== undefined) report.retryAfterSec = err.retryAfterSec;
    if (err.policy) report.policy = err.policy;
  }
}

/** Stats where one point is a different item: +3 levels is never comparable to +2. */
const WHOLE_STEP_RE = /\bto Level of\b|\badditional (?:Arrow|Projectile)|\bto Limit\b|\bCharm Slot/i;

/** Lowest roll a comparable listing may have. */
function minRoll(c: CompStat, factor: number, precision = 1): number {
  // A looser minimum for "-17%" is further below zero.
  if (c.base! < 0) return Math.floor(c.base! * (2 - factor) * precision) / precision;
  if (WHOLE_STEP_RE.test(`${c.text ?? ""} ${c.label}`)) return c.base!;
  return Math.floor(c.base! * factor * precision) / precision;
}

export interface BudgetSearch {
  underDiv: number;
  total: number | null;
  url: string | null;
  retryAfterSec?: number;
}

export type CompPriceResult = Omit<
  ZeroCompPriceEstimate,
  | "pricingMethod"
  | "confidence"
  | "tierBand"
  | "estimatedMinEx"
  | "estimatedMaxEx"
  | "estimatedMinDiv"
  | "estimatedMaxDiv"
  | "estimatedMinChaos"
  | "estimatedMaxChaos"
  | "recommendedStartPrice"
> & {
  pricingMethod: CompPricingMethod;
  priceStatus: PriceStatus;
  confidence: "low" | "medium" | "high";
  tierBand: ZeroCompPriceEstimate["tierBand"] | null;
  estimatedMinEx: number | null;
  estimatedMaxEx: number | null;
  estimatedMinDiv: number | null;
  estimatedMaxDiv: number | null;
  estimatedMinChaos: number | null;
  estimatedMaxChaos: number | null;
  recommendedStartPrice: string | null;
  compSearchUrl: string | null;
  keyMods: CompKeyMod[];
  emptyReason?: CompEmptyReason;
  /** True when the comps lack mods this item has, so the range is a floor ("at least"), not an estimate. */
  priceIsFloor?: boolean;
  /** One or two listings that match this item more tightly than the floor comps do. */
  closestCopies?: { askingDiv: number[]; url: string };
  /** Bracket from the nearest copies on sale, for items with no exact match. */
  nearest?: NearestCopies;
  /** Price of an item that nobody sells, worked out from lesser ones. */
  unlisted?: UnlistedEstimate;
  /** Price known by name: what currency, runes and gems trade at, or what a typical copy of a unique asks. */
  known?: KnownPrice;
  /** What the item and every listing found should cost, learned from all of them together. */
  fair?: FairPrice;
  /** What the search within the player's budget found; `total` is null when the trade site refused it. */
  budget?: BudgetSearch;
  /** Locks that the listings found do not all meet: too few did, or the item is not usually searched by them. */
  loosened?: ItemTrait[];
  /** Nobody sells the whole combination, so the price comes from listings that each have a part of it. */
  fromParts?: boolean;
  /** The listings found, compared with the item modifier by modifier. */
  comparison?: ListingComparison;
  /** Mods of this item that the comps were not required to have. */
  unmatchedMods?: string[];
  /** Bare single-fractured base floor anchor in Divine Orbs (for clean 2-mod fractured bases when combo comps are thin). */
  fractured_floor_div?: number;
  /** Zero-comp heuristic numbers, kept for reference when comps were used or allowHeuristicGuess is true. */
  heuristicEstimate?: { minEx: number; maxEx: number; minDiv: number; maxDiv: number; tierBand: ZeroCompPriceEstimate["tierBand"] };
  comps: {
    levels: CompLevelReport[];
    usedLevel: number | null;
    count: number;
    outliersRemoved: number;
    chaos: { q1: number; median: number; q3: number; min: number; max: number } | null;
    rates: Pick<ExchangeRates, "chaosPerDivine" | "chaosPerExalted" | "exaltedPerDivine" | "source"> | null;
    listings: CompListingEvidence[];
    fallbackReason?: string;
    fracturedFloor?: {
      div: number;
      chaos: { q1: number; median: number; q3: number; min: number; max: number };
      count: number;
      mod: string;
      url: string;
    };
  };
};

/** What the player can stop a listing from having to match, apart from single modifiers. */
export const ITEM_TRAITS = ["base", "open_prefixes", "open_suffixes", "open_modifiers", "sockets", "corruption", "quality", "ilvl"] as const;
export type ItemTrait = (typeof ITEM_TRAITS)[number];

export interface CompIgnore {
  traits?: readonly ItemTrait[];
  /** Lines as `matchableLines` returns them. */
  lines?: readonly string[];
}

const OPEN_TRAITS = [
  { id: "open_prefixes", side: "prefix", param: "open_prefixes", one: "open prefix", many: "open prefixes" },
  { id: "open_suffixes", side: "suffix", param: "open_suffixes", one: "open suffix", many: "open suffixes" },
  { id: "open_modifiers", side: "any", param: "open_affixes", one: "open modifier", many: "open modifiers" },
] as const;

/** Parts of an item that a search only asks for on purpose: its base, and the room it has left for crafting. */
export interface ItemLock {
  id: ItemTrait;
  label: string;
}

/** What can be locked on this item. Uniques, plain bases, waystones and tablets are searched by name or base anyway. */
export function itemLocks(item: ParsedPoe2Item): ItemLock[] {
  if (item.rarity === "unique" || item.rarity === "normal") return [];
  const open: OpenAffixes = openAffixes(item, isJewelItem(item.itemClass, item.baseType)) ?? {};
  return [
    ...(item.baseType ? [{ id: "base" as const, label: item.baseType }] : []),
    ...OPEN_TRAITS.flatMap((t) => (open[t.side] ? [{ id: t.id, label: `${open[t.side]} ${open[t.side] === 1 ? t.one : t.many}` }] : [])),
  ];
}

/** Searches one item may take in a row before the site's limit cuts them off. */
const MAX_SEARCHES = 4;
const RARE_TRAITS = ["quality", "sockets", "ilvl"] as const;
/** Quality above what anyone can add, which only some drops have. */
const extraQuality = (quality: number) => `Extra quality: ${Math.max(0, quality - 20)}`;

/**
 * When nobody sells the whole combination, its parts are still for sale: the modifiers without the rare quality, sockets
 * or item level, and a plain base that has those. The item is worth at least the dearer of the two.
 */
function partSearches(exact: CompLevelCandidate, asked: CompLevelCandidate, item: ParsedPoe2Item, league: string, soldAsBase: boolean): Array<{ candidate: CompLevelCandidate; dropped: ItemTrait[] }> {
  const dropped = RARE_TRAITS.filter((t) => TRAIT_PARAMS[t].some((p) => asked.params[p] != null));
  const params = (keep: (key: string) => boolean) => Object.fromEntries(Object.entries(asked.params).filter(([k]) => keep(k))) as Trade2LiveSearchParams;
  const isRare = (key: string, traits: readonly ItemTrait[]) => traits.some((t) => (TRAIT_PARAMS[t] as readonly string[]).includes(key));
  const out: Array<{ candidate: CompLevelCandidate; dropped: ItemTrait[] }> = [];
  // On an ordinary rare the item level alone keeps hardly anything out.
  if (dropped.some((t) => soldAsBase || t !== "ilvl")) out.push({ candidate: { tag: "part", labels: asked.labels, params: params((k) => !isRare(k, dropped)) }, dropped });
  if (soldAsBase && item.baseType) {
    const kept = Object.fromEntries(Object.entries(exact.params).filter(([k]) => isRare(k, ["quality", "sockets"])));
    const base: Trade2LiveSearchParams = { league, base_type: item.baseType, corrupted: Boolean(item.corrupted), fractured: false, sort: "price_asc", limit: CHEAPEST_N };
    // Anyone can add modifiers to a plain one, so that is what the base itself costs. Jewels, charms and the like have no plain ones.
    const plain = exact.tag === "base" ? {} : { rarity: isGearClass(item.itemClass) && !/jewel/i.test(item.itemClass ?? "") ? ("normal" as const) : ("nonunique" as const) };
    out.push({ candidate: { tag: "part", labels: [], params: { ...base, ...kept, ...plain } }, dropped: Object.keys(kept).length > 0 ? [] : dropped });
  }
  return out;
}

const isOpenLock = (l: ItemLock) => l.id !== "base";
const openLine = (l: ItemLock, count: number) => `Open ${l.id.slice("open_".length)}: ${count}`;

const withLocks = (params: Trade2LiveSearchParams, locks: readonly ItemLock[]): Trade2LiveSearchParams => ({
  ...params,
  ...Object.fromEntries(locks.map((l) => (l.id === "base" ? ["base_type", l.label] : [OPEN_TRAITS.find((o) => o.id === l.id)!.param, parseInt(l.label, 10)]))),
});

const TRAIT_PARAMS: Record<ItemTrait, readonly (keyof Trade2LiveSearchParams)[]> = {
  base: ["base_type"],
  open_prefixes: ["open_prefixes"],
  open_suffixes: ["open_suffixes"],
  open_modifiers: ["open_affixes"],
  sockets: ["min_rune_sockets", "min_sockets"],
  corruption: ["corrupted"],
  quality: ["min_quality"],
  ilvl: ["min_ilvl"],
};

/** Anyone can put another anoint on an uncorrupted rare, so it neither narrows the search nor counts as a difference. */
const lastingEnchants = (enchants: readonly string[], locked: boolean | undefined) => (locked ? enchants : enchants.filter((e) => !/^Allocates\s/i.test(e)));

/** The numbers and modifiers of an item that its price is compared by. */
export function matchableLines(item: ParsedPoe2Item): string[] {
  const listed = [...item.explicits, ...item.desecrated];
  const mods = [...item.implicits, ...lastingEnchants(item.enchants ?? [], item.corrupted || item.rarity === "unique"), ...listed, ...(item.fracturedMods ?? []).filter((l) => !listed.includes(l))];
  // Bare base defences add no value on a rare, so they only count when a modifier raises them.
  const countsDefence = item.rarity === "unique" || mods.some((l) => DEFENCE_ROLL_RE.test(l));
  return [...copiedHeaderNumbers(item.raw).filter((l) => countsDefence || !isDefenceNumber(l)), ...mods];
}

/** The same lines for a listing, in the same order. */
export function listingLines(it: Trade2SearchItem): string[] {
  return [...(it.headerNumbers ?? []), ...(it.grantedSkills ?? []), ...(it.implicits ?? []), ...lastingEnchants(it.enchantMods ?? [], it.corrupted || it.rarity === "unique"), ...(it.explicitMods ?? []), ...(it.desecratedMods ?? []), ...(it.craftedMods ?? []), ...(it.fracturedMods ?? [])]
    .flatMap((l) => l.split("\n").map((part) => part.trim()).filter(Boolean));
}

/** Removes the search filters that belong to what the player ignores. */
function withoutIgnored(params: Trade2LiveSearchParams, ignore: CompIgnore | undefined, fracturedMods: readonly string[]): Trade2LiveSearchParams {
  const lines = ignore?.lines ?? [];
  const drop: (keyof Trade2LiveSearchParams)[] = [
    ...(ignore?.traits ?? []).flatMap((t) => TRAIT_PARAMS[t]),
    ...(lines.some(isDamageNumber) ? (["min_dps", "min_pdps", "min_edps"] as const) : []),
    ...(lines.some(isDefenceNumber) ? (["min_armour", "min_evasion", "min_es"] as const) : []),
    ...(lines.some((l) => /^Spirit:/i.test(l)) ? (["min_spirit"] as const) : []),
    ...(lines.some((l) => fracturedMods.includes(l)) ? (["fractured"] as const) : []),
  ];
  return drop.length === 0 ? params : (Object.fromEntries(Object.entries(params).filter(([k]) => !drop.includes(k as keyof Trade2LiveSearchParams))) as Trade2LiveSearchParams);
}

export interface CompPriceInput {
  item_text: string;
  league?: string;
  league_stage?: Parameters<typeof pricePoe2Item>[0]["league_stage"];
  divine_in_exalted?: number;
  chaos_per_divine?: number;
  meta_context?: Parameters<typeof pricePoe2Item>[0]["meta_context"];
  dataPath?: string;
  /** Default: on unless EXILE_MCP_LIVE_COMPS=0. */
  liveComps?: boolean;
  /** Default false: return null ranges instead of invented heuristic numbers when live comps are missing or thin. */
  allowHeuristicGuess?: boolean;
  /** Parts of the item that listings need not match. */
  ignore?: CompIgnore;
  /** Also looks for the best similar items that ask at most this much. */
  findUnderDiv?: number;
  trade?: Trade2SearchOptions;
  /** Fewest usable comps for a confident answer (default 5); below `minComps` but >= 3 is labelled low confidence. */
  minComps?: number;
  /** Optional calibration profile forwarded to the embedded heuristic (defaults to persisted live feedback buckets). */
  calibration?: PricingCalibrationProfile;
}

interface CompStat {
  id?: string;
  text?: string;
  /** Scaled by the relaxation factor of each ladder level. */
  base?: number;
  /** True for two-value damage range mods ("Adds A to B ..."), which use rangeFactor on (A + B) / 2. */
  isRange?: boolean;
  fractured?: boolean;
  desecrated?: boolean;
  /** Desecrated or crafted on this item, so a plain explicit filter would miss it. */
  otherSource?: boolean;
  label: string;
}

type CompCandidateTag =
  | "standard"
  | "base"
  | "unfractured_floor"
  | "near"
  | "unique"
  | "tablet"
  | "waystone"
  | "clean_rare_base"
  | "clean_magic_base"
  | "clean_magic_base_proxy"
  | "clean_fractured_base"
  | "clean_fractured_floor"
  | "part";

interface CompLevelCandidate {
  params: Trade2LiveSearchParams;
  labels: string[];
  tag?: CompCandidateTag;
  /** One loose modifier is no basis for a price. */
  loose?: boolean;
}

const LEVELS = [
  { factor: 0.9, rangeFactor: 0.85, defFactor: 0.9, mods: 6, base: true },
  { factor: 0.82, rangeFactor: 0.82, defFactor: 0.9, mods: 4, base: false },
  { factor: 0.7, rangeFactor: 0.75, defFactor: 0.85, mods: 3, base: false },
  { factor: 0.55, rangeFactor: 0.65, defFactor: 0.8, mods: 1, base: false },
] as const;
const DEFENCE_ROLL_RE = /increased .*\b(?:Armour|Evasion|Energy Shield)\b|to (?:Armour|Evasion Rating|maximum Energy Shield)|\d energy shield$/i;
const MIN_USABLE = 3;
/** A strict search has to find this many, enough to learn a price from, before a looser one is left out. */
const ENOUGH_LOCKED = 8;
const CHEAPEST_N = 10;
const READ_MORE = 20;
/** The site lists the cheapest 100 of a search. Of a bigger crowd that is only the cheap end, so more of it teaches nothing. */
const LISTED_AT_MOST = 100;
/** A range this wide says nothing. */
const MAX_RANGE = 5;
/** Copies of a unique differ only in their rolls, and the market itself shows which of those matter. */
const uniqueWeight = (mod: string) => (/^Rune Sockets:/.test(mod) ? 0 : 1);
/** Disk cache namespace and TTL for a single relaxation level's comp search (latest-hit wins over the 5 min search cache). */
const COMP_LEVEL_CACHE_NAMESPACE = "comp-level-cache";
const COMP_LEVEL_CACHE_VERSION = 12;
const DEFAULT_COMP_LEVEL_CACHE_TTL_MS = 45 * 60 * 1000;
const COMP_RESULT_LRU_TTL_MS = 60 * 1000;
const COMP_RESULT_LRU_MAX_ENTRIES = 128;

const compResultLru = new Map<string, { expiresAt: number; result: CompPriceResult }>();

/** Clears the short in-memory `priceItemWithComps` result LRU cache. */
export function clearCompPriceCache(): void {
  compResultLru.clear();
}

interface CompLevelCacheItem {
  price: Trade2ItemPrice | null;
  name: string;
  baseType: string;
  ilvl: number | null;
  quality: number;
  sockets: number;
  corrupted: boolean;
  fractured: boolean;
  keyRolls: string[];
  /** Every explicit, desecrated and fractured line, so unique variants can be compared copy by copy. */
  explicits?: string[];
  enchants?: string[];
  /** Everything the listing is compared by, as `matchableLines` writes it. */
  lines?: string[];
  openAffixes?: { prefix: number; suffix: number };
  indexed: string | null;
  account: string | null;
  directUrl: string | null;
}

interface CompLevelCacheEntry {
  total: number;
  tradeUrl: string;
  prices: Array<Trade2ItemPrice | null>;
  items: CompLevelCacheItem[];
  /** Dearer listings of the same search. They teach what modifiers are worth but set no price themselves. */
  dearer?: CompLevelCacheItem[];
}

function formatAgeLabel(indexed: string | null, nowMs: number): string | null {
  if (!indexed) return null;
  const ts = Date.parse(indexed);
  if (!Number.isFinite(ts)) return null;
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 48) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}

function getCompLevelCacheTtlMs(): number {
  const raw = process.env.EXILE_MCP_COMP_LEVEL_CACHE_TTL_MS?.trim();
  if (raw) {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.trunc(n);
  }
  return DEFAULT_COMP_LEVEL_CACHE_TTL_MS;
}

/** Relaxation levels searched concurrently after level 0 misses (default 2; capped at 3; env-overridable, 1 = serial). */
function getCompLevelConcurrency(): number {
  const raw = process.env.EXILE_MCP_COMP_LEVEL_CONCURRENCY?.trim();
  // One at a time: a parallel level is often wasted, and searches are what the trade site limits.
  const n = raw ? Number(raw) : 1;
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(3, Math.floor(n));
}

/**
 * Runs one relaxation level's Trade2 search with a per-(league, params) disk cache.
 * Preserves full listing evidence (price, base, ilvl, quality, sockets, rolls, indexed, direct_url, account).
 */
async function searchCompLevel(
  params: Trade2LiveSearchParams,
  league: string,
  trade: Trade2SearchOptions | undefined,
): Promise<CompLevelCacheEntry> {
  const cacheTtl = getCompLevelCacheTtlMs();
  const noCache = trade?.noCache === true || trade?.bypassCache === true;
  const cacheOpts = { cacheDir: trade?.cacheDir, noCache, nowImpl: trade?.nowImpl };
  const cacheKey = JSON.stringify({ v: COMP_LEVEL_CACHE_VERSION, league, params });
  if (!noCache && cacheTtl > 0) {
    const cached = readTrade2DiskCache<CompLevelCacheEntry>(COMP_LEVEL_CACHE_NAMESPACE, cacheKey, cacheOpts);
    if (cached && typeof cached.total === "number" && Array.isArray(cached.prices) && Array.isArray(cached.items)) {
      return cached;
    }
  }
  const res = await searchTrade2({ ...params, stats_from_any_source: true }, { ...trade, defaultLeague: league, copiedItem: true, readMore: READ_MORE, ...(params.sort === "price_desc" ? {} : { readMoreUpTo: LISTED_AT_MOST }) });
  const all: CompLevelCacheItem[] = res.items.map((it) => {
    const keyRolls = [
      ...new Set([
        ...(it.fracturedMods ?? []),
        ...(it.desecratedMods ?? []),
        ...(it.explicitMods ?? []),
        ...(it.implicits ?? []),
      ]),
    ].slice(0, 6);
    return {
      price: it.price ?? null,
      name: it.name || "",
      baseType: it.baseType || "",
      ilvl: it.ilvl ?? null,
      quality: it.quality ?? 0,
      sockets: it.sockets ?? 0,
      corrupted: Boolean(it.corrupted),
      fractured: Boolean((it.fracturedMods?.length ?? 0) > 0),
      keyRolls,
      explicits: [...(it.explicitMods ?? []), ...(it.desecratedMods ?? []), ...(it.craftedMods ?? []), ...(it.fracturedMods ?? [])],
      enchants: it.enchantMods ?? [],
      lines: listingLines(it),
      ...(it.openAffixes ? { openAffixes: it.openAffixes } : {}),
      indexed: it.indexed ?? null,
      account: it.account ?? null,
      directUrl: it.direct_url ?? null,
    };
  });
  const items = all.slice(0, CHEAPEST_N);
  const entry: CompLevelCacheEntry = {
    total: res.total,
    tradeUrl: res.trade_url,
    prices: items.map((it) => it.price),
    items,
    dearer: all.slice(CHEAPEST_N),
  };
  if (!noCache && cacheTtl > 0) {
    writeTrade2DiskCache(COMP_LEVEL_CACHE_NAMESPACE, cacheKey, entry, cacheTtl, cacheOpts);
  }
  return entry;
}

const FLUFF_MOD_RE =
  /reduced Attribute Requirements|Light Radius|Regenerate \d+(?:\.\d+)? Life per second|Life Regeneration|Thorns damage|Reflects \d+ Physical Damage|Stun Threshold|Stun Recovery|Flask Charges|Flask Life Recovery|Flask Mana Recovery|^(?:Unrevealed\s+)?Desecrated\s+(?:Prefix|Suffix|Modifier)\b/i;

const UNREVEALED_DESECRATED_LINE_RE =
  /^(?:Unrevealed\s+)?Desecrated\s+(?:Prefix|Suffix|Modifier)(?:\s+Modifier)?(?:\s*\(unrevealed\))?$/i;
const BRACE_DESECRATED_UNIQUE_RE = /^\{\s*Desecrated\s+(?:Unique\s+)?(?:Prefix\s+|Suffix\s+)?Modifier\b/i;
const ITEM_STATUS_FOOTER_RE =
  /^(?:Corrupted|Twice Corrupted|Sanctified|Mirrored|Split|Fractured(?:\s+Item)?|Synthesised\s+Item|Unidentified)$/i;

function extractDesecratedUniqueInfo(item: {
  raw?: string;
  explicits: readonly string[];
  desecrated: readonly string[];
  unrevealedDesecrated?: boolean;
}): { desecratedKeys: Set<string>; hasUnrevealedDesecrated: boolean; unrevealedLines: string[] } {
  const desecratedKeys = new Set<string>();
  const unrevealedLines: string[] = [];
  let hasUnrevealedDesecrated = Boolean(item.unrevealedDesecrated);

  const recordUnrevealed = (line: string) => {
    hasUnrevealedDesecrated = true;
    const trimmed = line.trim();
    if (trimmed && !unrevealedLines.includes(trimmed)) unrevealedLines.push(trimmed);
  };

  for (const line of item.desecrated) {
    if (UNREVEALED_DESECRATED_LINE_RE.test(line.trim())) {
      recordUnrevealed(line);
      continue;
    }
    const key = normalizeModKey(line);
    if (key) desecratedKeys.add(key);
  }

  for (const line of item.explicits) {
    if (UNREVEALED_DESECRATED_LINE_RE.test(line.trim())) {
      recordUnrevealed(line);
    }
  }

  if (item.raw) {
    let inDesecratedHeader = false;
    for (const rawLine of item.raw.replace(/\r\n?/g, "\n").split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^-{5,}$/.test(line) || ITEM_STATUS_FOOTER_RE.test(line)) {
        inDesecratedHeader = false;
        continue;
      }
      if (/^\{.*\}$/.test(line)) {
        inDesecratedHeader = BRACE_DESECRATED_UNIQUE_RE.test(line) || /\bdesecrated\b/i.test(line);
        continue;
      }
      if (UNREVEALED_DESECRATED_LINE_RE.test(line)) {
        recordUnrevealed(line);
        inDesecratedHeader = false;
        continue;
      }
      if (inDesecratedHeader && !/^"/.test(line)) {
        const key = normalizeModKey(line);
        if (key) desecratedKeys.add(key);
      }
    }
  }

  return { desecratedKeys, hasUnrevealedDesecrated, unrevealedLines };
}

function formatUnrevealedDesecratedNote(unrevealedLines: readonly string[]): { tip: string; caveat: string } {
  const slotLabel = unrevealedLines.length > 0 ? unrevealedLines.join(", ") : "unrevealed Desecrated modifier";
  return {
    tip: `Unveil at the Well of Souls before selling (${slotLabel}): current price preserves the floor, with major upside if it hits a strong Desecrated roll.`,
    caveat: `Unrevealed Desecrated slot (${slotLabel}): unveil at the Well of Souls before selling — current estimate preserves the unrevealed floor only, with significant upside on a strong reveal.`,
  };
}

function safeTierBandForFloor(
  current: ZeroCompPriceEstimate["tierBand"],
  div: number,
): ZeroCompPriceEstimate["tierBand"] {
  if (current !== "vendor" && current !== "below_average") return current;
  if (div >= 10) return "gg_premium";
  if (div >= 3) return "great";
  if (div >= 0.5) return "good";
  return "above_average";
}

function highValueModBoost(line: string): number {
  if (/^Allocates\s+/i.test(line)) return 9;
  if (/\+\d+\s+to Level of\b/i.test(line)) return 10;
  if (/\bSpirit\b/i.test(line)) return 9;
  // Tablet chase-mod boosts
  if (/chance to be Omens|four additional Abysses|Duplicate Runic Monsters|additional Crystal from Vaal Beacons/i.test(line)) return 10;
  if (/allow rerolling Favours|cost no Tribute|Abyssal Depths|additional Abyss\b|Desecrated Currency|additional Verisium Remnant|Mirror Shards|Quantity of Items dropped by Map Bosses/i.test(line)) return 9;
  if (/twice as likely to have Rewards|Breaches in Map have \d+% increased Pack Size|contain Vruun|Fracturing Mirrors|pauses the Delirium Mirror Timer|Rarity of Items dropped by Map Bosses|Vaal Beacon Unique Monster|Pack Size for Monsters around Vaal Beacons/i.test(line)) return 8;
  if (/additional random Modifier|additional Rogue Exile|additional Azmeri Spirit|Rarity of Items found in Map|Pack Size in Map|increased Monster Rarity|number of Rare Monsters|Monsters have \d+% increased Effectiveness|Simulacrum Splinters|Quantity of Expedition Logbooks/i.test(line)) return 7;
  if (/\bAdds\s+\d+(?:\.\d+)?\s+to\s+\d+(?:\.\d+)?\s+(?:Physical|Cold|Lightning|Fire|Chaos)\s+Damage\b/i.test(line)) return 8;
  if (/\bincreased (?:Attack Speed|Cast Speed|Movement Speed)\b/i.test(line)) return 7;
  if (/\bCritical\b/i.test(line)) return 6;
  if (/\bDeflection\b/i.test(line)) return 5;
  if (/\bincreased Rarity of Items found\b/i.test(line)) return 4;
  if (/\bincreased (?:Physical|Elemental|Spell) Damage\b|\bincreased (?:Energy Shield|Evasion|Armour)\b/i.test(line)) return 3;
  return 0;
}

const CANONICAL_TABLET_TYPE_NAMES: Record<Exclude<TabletType, "unique">, string> = {
  abyss: "Abyss Tablet",
  breach: "Breach Tablet",
  delirium: "Delirium Tablet",
  expedition: "Expedition Tablet",
  irradiated: "Irradiated Tablet",
  overseer: "Overseer Tablet",
  ritual: "Ritual Tablet",
  temple: "Temple Tablet",
};

function buildWaystoneLevelCandidates(item: ParsedPoe2Item, league?: string): CompLevelCandidate[] {
  const m = item.waystoneMeta ?? {};
  const tier = m.tier;
  const baseCommon: Trade2LiveSearchParams = {
    league,
    category: "Waystones",
    ...(tier != null ? { min_waystone_tier: tier, max_waystone_tier: tier } : {}),
    corrupted: Boolean(item.corrupted || tier === 16),
    sort: "price_asc",
    limit: CHEAPEST_N,
  };

  const scale = (v: number | undefined, f: number) =>
    v != null && v > 0 ? Math.max(1, Math.floor(v * f)) : undefined;

  const l0StatsLabels: string[] = [];
  if (tier != null) l0StatsLabels.push(`Waystone Tier ${tier}`);
  if (m.monsterRarityPct) l0StatsLabels.push(`Monster Rarity ${scale(m.monsterRarityPct, 0.9)}%+`);
  if (m.monsterEffectivenessPct) l0StatsLabels.push(`Monster Effectiveness ${scale(m.monsterEffectivenessPct, 0.9)}%+`);
  if (m.packSizePct) l0StatsLabels.push(`Pack Size ${scale(m.packSizePct, 0.9)}%+`);
  if (m.itemRarityPct) l0StatsLabels.push(`Item Rarity ${scale(m.itemRarityPct, 0.9)}%+`);
  if (m.revivesAvailable != null) l0StatsLabels.push(`Revives ${m.revivesAvailable}+`);
  if (m.waystoneDropPct) l0StatsLabels.push(`Waystone Drop ${scale(m.waystoneDropPct, 0.85)}%+`);

  const l1StatsLabels: string[] = [];
  if (tier != null) l1StatsLabels.push(`Waystone Tier ${tier}`);
  if (m.monsterRarityPct) l1StatsLabels.push(`Monster Rarity ${scale(m.monsterRarityPct, 0.75)}%+`);
  if (m.monsterEffectivenessPct) l1StatsLabels.push(`Monster Effectiveness ${scale(m.monsterEffectivenessPct, 0.75)}%+`);
  if (m.packSizePct) l1StatsLabels.push(`Pack Size ${scale(m.packSizePct, 0.75)}%+`);
  if (m.itemRarityPct) l1StatsLabels.push(`Item Rarity ${scale(m.itemRarityPct, 0.75)}%+`);
  if (m.waystoneDropPct) l1StatsLabels.push(`Waystone Drop ${scale(m.waystoneDropPct, 0.7)}%+`);

  return [
    // L0: exact tier + all 7 map_filters
    {
      tag: "waystone",
      labels: l0StatsLabels,
      params: {
        ...baseCommon,
        ...(scale(m.monsterRarityPct, 0.9) != null ? { min_monster_rarity: scale(m.monsterRarityPct, 0.9) } : {}),
        ...(scale(m.monsterEffectivenessPct, 0.9) != null ? { min_monster_effectiveness: scale(m.monsterEffectivenessPct, 0.9) } : {}),
        ...(scale(m.packSizePct, 0.9) != null ? { min_pack_size: scale(m.packSizePct, 0.9) } : {}),
        ...(scale(m.itemRarityPct, 0.9) != null ? { min_waystone_iir: scale(m.itemRarityPct, 0.9) } : {}),
        ...(m.revivesAvailable != null ? { min_revives: m.revivesAvailable } : {}),
        ...(scale(m.waystoneDropPct, 0.85) != null ? { min_waystone_drop: scale(m.waystoneDropPct, 0.85) } : {}),
      },
    },
    // L1: exact tier + relaxed juice filters (drop revives)
    {
      tag: "waystone",
      labels: l1StatsLabels,
      params: {
        ...baseCommon,
        ...(scale(m.monsterRarityPct, 0.75) != null ? { min_monster_rarity: scale(m.monsterRarityPct, 0.75) } : {}),
        ...(scale(m.monsterEffectivenessPct, 0.75) != null ? { min_monster_effectiveness: scale(m.monsterEffectivenessPct, 0.75) } : {}),
        ...(scale(m.packSizePct, 0.75) != null ? { min_pack_size: scale(m.packSizePct, 0.75) } : {}),
        ...(scale(m.itemRarityPct, 0.75) != null ? { min_waystone_iir: scale(m.itemRarityPct, 0.75) } : {}),
        ...(scale(m.waystoneDropPct, 0.7) != null ? { min_waystone_drop: scale(m.waystoneDropPct, 0.7) } : {}),
      },
    },
    // L2: bare tier floor
    {
      tag: "waystone",
      labels: tier != null ? [`Waystone Tier ${tier}`] : ["Waystones"],
      params: {
        ...baseCommon,
      },
    },
  ];
}

function buildTabletLevelCandidates(
  stats: { pseudo: CompStat[]; mods: CompStat[] },
  item: ParsedPoe2Item,
  league?: string,
): CompLevelCandidate[] {
  const tabletType = inferTabletType(item);
  const canonicalBase =
    tabletType && tabletType !== "unique"
      ? CANONICAL_TABLET_TYPE_NAMES[tabletType]
      : item.baseType || undefined;

  const rankedMods = [...stats.mods].sort(
    (a, b) => scoreTabletMod(b.label, tabletType).score - scoreTabletMod(a.label, tabletType).score,
  );
  const baseCommon: Trade2LiveSearchParams = {
    league,
    ...(canonicalBase ? { base_type: canonicalBase } : {}),
    corrupted: Boolean(item.corrupted),
    sort: "price_asc",
    limit: CHEAPEST_N,
  };
  const makeStats = (slice: CompStat[], factor: number) =>
    slice.map((c) => ({
      ...(c.id ? { id: c.id } : { text: c.text }),
      ...(c.base ? { min: Math.max(1, minRoll(c, factor)) } : {}),
    }));

  const candidates: CompLevelCandidate[] = [];
  if (rankedMods.length >= 4) {
    const top4 = rankedMods.slice(0, 4);
    candidates.push({
      tag: "tablet",
      labels: [canonicalBase ?? "Tablet", ...top4.map((c) => c.label)],
      params: { ...baseCommon, stats: makeStats(top4, 0.9) },
    });
  }
  if (rankedMods.length >= 2) {
    const top3 = rankedMods.slice(0, 3);
    candidates.push({
      tag: "tablet",
      labels: [canonicalBase ?? "Tablet", ...top3.map((c) => c.label)],
      params: { ...baseCommon, stats: makeStats(top3, 0.9) },
    });
    const top2 = rankedMods.slice(0, 2);
    candidates.push({
      tag: "tablet",
      labels: [canonicalBase ?? "Tablet", ...top2.map((c) => c.label)],
      params: { ...baseCommon, stats: makeStats(top2, 0.75) },
    });
  }
  if (rankedMods.length >= 1) {
    const top1 = rankedMods.slice(0, 1);
    candidates.push({
      tag: "tablet",
      labels: [canonicalBase ?? "Tablet", top1[0]!.label],
      params: { ...baseCommon, stats: makeStats(top1, 0.7) },
    });
  }
  // Bare tablet floor
  candidates.push({
    tag: "tablet",
    labels: [canonicalBase ?? "Tablet"],
    params: { ...baseCommon },
  });
  return candidates;
}

function isDefenceGearClass(itemClass: string | null): boolean {
  if (!itemClass) return false;
  return /helmet|body\s*armour|shield|targe|buckler|foc(?:us|i)|boot|glove/i.test(itemClass);
}

function isJewelItem(itemClass: string | null, baseType: string): boolean {
  const cls = (itemClass ?? "").toLowerCase();
  const base = baseType.toLowerCase();
  if (/\b(?:ring|rings|amulet|amulets|belt|belts)\b/.test(`${cls} ${base}`)) return false;
  return /\bjewel(?:s)?\b/.test(cls) || /\b(?:jewel|emerald|sapphire|ruby|diamond)\b/.test(base);
}

function tagDomainLines(lines: readonly string[] | undefined, domain: "implicit" | "enchant"): string[] {
  if (!lines?.length) return [];
  const re = new RegExp(`\\(${domain}\\)`, "i");
  return lines.map((l) => (re.test(l) ? l : `${l} (${domain})`));
}

/** The trade site lists "30% reduced Global Armour" as a negative "increased Global Armour", and the other way round. */
function oppositeWording(line: string): string {
  const swap: Record<string, string> = { increased: "reduced", reduced: "increased", more: "less", less: "more", faster: "slower", slower: "faster" };
  return line.replace(/\b(increased|reduced|more|less|faster|slower)\b/, (w) => swap[w]!);
}

const num = (s: string) => Number(s.replace(/\(\d+(?:\.\d+)?-\d+(?:\.\d+)?\)/g, ""));

function sumLines(lines: string[], re: RegExp): number {
  let t = 0;
  for (const l of lines) {
    const m = l.replace(/\(\d+(?:\.\d+)?-\d+(?:\.\d+)?\)/g, "").match(re);
    if (m) t += Number(m[1]);
  }
  return t;
}

/** Meaningful stats in priority order: pseudo totals first (resists, attributes, life/ES), then top-weighted mods. */
export function buildCompStats(
  lines: string[],
  weights: Map<string, number>,
  resolveCtx?: { category?: string; base_type?: string },
  domainHints?: { fracturedKeys?: ReadonlySet<string>; desecratedKeys?: ReadonlySet<string>; otherSourceKeys?: ReadonlySet<string>; keepFluff?: boolean },
): { pseudo: CompStat[]; mods: CompStat[]; omitted: CompKeyMod[] } {
  const uniqueLines = [...new Set(lines)];
  // Totals would hide which roll makes a unique special, so uniques are searched by their own modifiers.
  const flatLines = domainHints?.keepFluff ? [] : uniqueLines.filter((l) => !/\bper\b/i.test(l));
  const pseudo: CompStat[] = [];
  const omitted: CompKeyMod[] = [];
  const res = summarizeResistances(domainHints?.keepFluff ? [] : uniqueLines);
  if (res.elemental >= 20) pseudo.push({ id: "pseudo.pseudo_total_elemental_resistance", base: res.elemental, label: `${res.elemental}% total elemental resistance` });
  if (res.chaos >= 10) pseudo.push({ id: "pseudo.pseudo_total_chaos_resistance", base: res.chaos, label: `${res.chaos}% chaos resistance` });
  const attrs =
    sumLines(flatLines, /\+(\d+) to (?:Strength|Dexterity|Intelligence)\b/i) +
    sumLines(flatLines, /\+(\d+) to (?:Strength|Dexterity) and (?:Dexterity|Intelligence)\b/i) +
    3 * sumLines(flatLines, /\+(\d+) to all Attributes/i);
  if (attrs >= 20) pseudo.push({ id: "pseudo.pseudo_total_attributes", base: attrs, label: `${attrs} total attributes` });
  const life = sumLines(flatLines, /\+(\d+) to maximum Life/i);
  if (life >= 20) pseudo.push({ id: "pseudo.pseudo_total_life", base: life, label: `${life} life` });
  const es = sumLines(flatLines, /\+(\d+) to maximum Energy Shield/i);
  if (es >= 20) pseudo.push({ id: "pseudo.pseudo_total_energy_shield", base: es, label: `${es} energy shield` });

  // Only flat rolls feed the pseudo totals: "Penetrate 50% Cold Resistance" and "per Socket filled" are their own stats.
  const flatRollRe =
    /^\+?\d+(?:\.\d+)?%? to (?:(?!maximum\b)[a-z, ]*\bResistances?|(?:Strength|Dexterity|Intelligence)(?: and (?:Dexterity|Intelligence))?|all Attributes|maximum (?:Life|Energy Shield))$/i;
  const isCoveredByPseudo = (l: string) => flatRollRe.test(normalizeModKey(l));
  const modScore = (l: string) => {
    const clean = l.replace(/\s*\((?:implicit|enchant)\)\s*$/i, "");
    const baseWeight = weights.get(l) ?? weights.get(clean) ?? 0;
    const isImplicit = /\(implicit\)/i.test(l);
    return baseWeight + highValueModBoost(clean) - (isImplicit ? 20 : 0);
  };
  const opposites = new Map<string, string>();
  const mods = uniqueLines
    .filter((l) => {
      const key = normalizeModKey(l);
      const isFractured = Boolean(domainHints?.fracturedKeys?.has(key));
      const isDesecrated = Boolean(domainHints?.desecratedKeys?.has(key));
      if (!domainHints?.keepFluff && isCoveredByPseudo(l)) {
        omitted.push({ label: l, included: false, omittedReason: "covered_by_pseudo", ...(isFractured ? { fractured: true } : {}), ...(isDesecrated ? { desecrated: true } : {}) });
        return false;
      }
      if (/^Grants Skill: Level/i.test(l) || (!domainHints?.keepFluff && FLUFF_MOD_RE.test(l))) {
        omitted.push({ label: l, included: false, omittedReason: "fluff_mod", ...(isFractured ? { fractured: true } : {}), ...(isDesecrated ? { desecrated: true } : {}) });
        return false;
      }
      const effectiveCtx = isDesecrated ? { ...resolveCtx, domain: "desecrated" as const } : resolveCtx;
      const resolved = resolveTrade2StatId(l, effectiveCtx);
      const opposite = resolved ? null : resolveTrade2StatId(oppositeWording(l), effectiveCtx);
      if (opposite) opposites.set(l, opposite.id);
      if (resolved === null && opposite === null) {
        omitted.push({ label: l, included: false, omittedReason: "unresolved_stat_id", ...(isFractured ? { fractured: true } : {}), ...(isDesecrated ? { desecrated: true } : {}) });
        return false;
      }
      return true;
    })
    .sort((a, b) => modScore(b) - modScore(a))
    .map((l): CompStat => {
      const key = normalizeModKey(l);
      const isFractured = Boolean(domainHints?.fracturedKeys?.has(key));
      const isDesecrated = Boolean(domainHints?.desecratedKeys?.has(key));
      const otherSource = Boolean(domainHints?.otherSourceKeys?.has(key));
      const nums = [...l.replace(/\(\d+(?:\.\d+)?-\d+(?:\.\d+)?\)/g, "").matchAll(/\d+(?:\.\d+)?/g)];
      // Trade2 filters "A to B ... Damage" by the average (A + B) / 2.
      if (nums.length === 2 && /\d\s+to\s+\d+(?:\.\d+)?\b.*\bDamage\b/i.test(l)) {
        const avg = (Number(nums[0]![0]) + Number(nums[1]![0])) / 2;
        return {
          text: l,
          label: l,
          base: avg,
          isRange: true,
          ...(otherSource ? { otherSource } : {}),
          ...(isFractured ? { fractured: true } : {}),
          ...(isDesecrated ? { desecrated: true } : {}),
        };
      }
      return {
        text: l,
        label: l,
        ...(opposites.has(l) ? { id: opposites.get(l)! } : {}),
        ...(nums.length === 1 && !opposites.has(l) && !isLowerBetter(l) ? { base: num(nums[0]![0]) * (/^-/.test(l) ? -1 : 1) } : {}),
        ...(otherSource ? { otherSource } : {}),
        ...(isFractured ? { fractured: true } : {}),
        ...(isDesecrated ? { desecrated: true } : {}),
      };
    });
  return { pseudo, mods, omitted };
}

function stripLocalModNoise(line: string): string {
  return line
    .replace(/\(\d+(?:\.\d+)?-\d+(?:\.\d+)?\)/g, "")
    .replace(/\s*\((?:local|fractured|desecrated|implicit|crafted|enchant|rune|unscalable|augmented)\)/gi, "")
    .trim();
}

/**
 * When Trade2 `equipment_filters.{pdps,edps,dps}.min` is already active from the weapon's
 * header damage & APS, also filtering by raw local phys/ele/AS explicit mods double-constrains
 * the search and eliminates valid equivalent-DPS comps. Preserve fractured rolls as base anchors.
 */
function isWeaponModCoveredByDpsFilter(
  mod: CompStat,
  filters: { minDps?: number; minPdps?: number; minEdps?: number },
): boolean {
  if (mod.fractured) return false;
  const clean = stripLocalModNoise(mod.label);
  if (filters.minPdps != null) {
    if (/^\d+(?:\.\d+)?%\s+increased\s+Physical\s+Damage(?:\s*,\s*\+\d+\s+to\s+Accuracy\s+Rating)?$/i.test(clean)) return true;
    if (/^Adds\s+\d+(?:\.\d+)?\s+to\s+\d+(?:\.\d+)?\s+Physical\s+Damage$/i.test(clean)) return true;
  }
  if (filters.minEdps != null) {
    if (/^Adds\s+\d+(?:\.\d+)?\s+to\s+\d+(?:\.\d+)?\s+(?:Fire|Cold|Lightning)\s+Damage$/i.test(clean)) return true;
  }
  if (filters.minDps != null || filters.minPdps != null || filters.minEdps != null) {
    if (/^\d+(?:\.\d+)?%\s+increased\s+Attack\s+Speed$/i.test(clean)) return true;
  }
  return false;
}

function levelParams(
  stats: { pseudo: CompStat[]; mods: CompStat[] },
  lvl: (typeof LEVELS)[number],
  item: {
    itemClass: string | null;
    baseType: string;
    ilvl?: number;
    corrupted?: boolean;
    fractured?: boolean;
    sockets?: number;
    quality?: number;
    defences?: { armour?: number; evasion?: number; energyShield?: number };
  },
  headerMetrics: ParsedItemHeaderMetrics,
  league?: string,
  levelIndex = 0,
): CompLevelCandidate {
  const minCharmSlots = headerMetrics.charmSlots != null && headerMetrics.charmSlots >= 2 ? headerMetrics.charmSlots : undefined;
  // Bare base defences add no value: past level 0 they only filter when a modifier raises them.
  const rollsDefence = [...stats.pseudo, ...stats.mods].some((s) => DEFENCE_ROLL_RE.test(s.label));
  const defenceGear = isDefenceGearClass(item.itemClass) && (levelIndex === 0 || rollsDefence);
  const def = item.defences;
  const minEs = defenceGear && def?.energyShield ? Math.floor(def.energyShield * lvl.defFactor) : undefined;
  const minEv = defenceGear && def?.evasion ? Math.floor(def.evasion * lvl.defFactor) : undefined;
  const minAr = defenceGear && def?.armour ? Math.floor(def.armour * lvl.defFactor) : undefined;

  const minDps =
    headerMetrics.dps != null && headerMetrics.dps >= 40
      ? Math.floor(headerMetrics.dps * lvl.defFactor)
      : undefined;
  const minPdps =
    headerMetrics.pdps != null &&
    headerMetrics.pdps >= 40 &&
    headerMetrics.pdps >= (headerMetrics.dps ?? 0) * 0.35
      ? Math.floor(headerMetrics.pdps * lvl.defFactor)
      : undefined;
  const minEdps =
    headerMetrics.edps != null &&
    headerMetrics.edps >= 40 &&
    headerMetrics.edps >= (headerMetrics.dps ?? 0) * 0.35
      ? Math.floor(headerMetrics.edps * lvl.defFactor)
      : undefined;

  const filteredMods = stats.mods.filter((m) => {
    if (minCharmSlots != null && /\bCharm\s+Slots?\b/i.test(m.label)) return false;
    if (isWeaponModCoveredByDpsFilter(m, { minDps, minPdps, minEdps })) return false;
    return true;
  });
  const chosen = [...stats.pseudo.slice(0, 4), ...filteredMods.slice(0, lvl.mods)];

  const sockets = item.sockets ?? 0;
  const exceptionalSockets = isExceptionalSocketsForClass(item.itemClass ?? "", sockets);
  const minSockets =
    sockets > 0 && (exceptionalSockets || (sockets >= 2 && levelIndex <= 1)) ? sockets : undefined;
  const isSkillGem = Boolean(item.itemClass && /\bgems?\b/i.test(item.itemClass));
  const minQuality = (item.quality ?? 0) > 20 ? (lvl.base ? item.quality : 21) : undefined;
  const minSpirit =
    headerMetrics.spirit != null && headerMetrics.spirit > 0
      ? Math.floor(headerMetrics.spirit * lvl.defFactor)
      : undefined;

  const minIlvl =
    levelIndex === 0
      ? item.ilvl && item.ilvl >= 82
        ? 82
        : item.ilvl && item.ilvl >= 81
          ? 81
          : item.ilvl && item.ilvl > 3
            ? Math.max(1, item.ilvl - 3)
            : undefined
      : item.ilvl && item.ilvl > 3
        ? Math.max(1, item.ilvl - 3)
        : undefined;

  return {
    tag: "standard",
    ...(levelIndex >= 3 ? { loose: true } : {}),
    labels: chosen.map((c) => c.label),
    params: {
      league,
      rarity: "nonunique",
      ...(lvl.base && item.baseType ? { base_type: item.baseType } : {}),
      ...(item.itemClass ? { category: item.itemClass } : {}),
      ...(minIlvl != null ? { min_ilvl: minIlvl } : {}),
      ...(minEs != null ? { min_es: minEs } : {}),
      ...(minEv != null ? { min_evasion: minEv } : {}),
      ...(minAr != null ? { min_armour: minAr } : {}),
      ...(minDps != null ? { min_dps: minDps } : {}),
      ...(minPdps != null ? { min_pdps: minPdps } : {}),
      ...(minEdps != null ? { min_edps: minEdps } : {}),
      ...(minSockets != null ? (isSkillGem ? { min_sockets: minSockets } : { min_rune_sockets: minSockets }) : {}),
      ...(minQuality != null ? { min_quality: minQuality } : {}),
      ...(minSpirit != null ? { min_spirit: minSpirit } : {}),
      ...(minCharmSlots != null ? { min_charm_slots: minCharmSlots } : {}),
      corrupted: Boolean(item.corrupted),
      fractured: Boolean(item.fractured),
      stats: [...chosen].sort((a, b) => Number(b.otherSource ?? false) - Number(a.otherSource ?? false)).map((c) => ({
        ...(c.id ? { id: c.id } : { text: c.text }),
        ...(c.base ? { min: minRoll(c, c.isRange ? lvl.rangeFactor : lvl.factor) } : {}),
        ...(c.fractured && !c.id ? { fractured: true } : {}),
        ...(c.desecrated && !c.id ? { desecrated: true } : {}),
      })),
      sort: "price_asc",
      limit: CHEAPEST_N,
    },
  };
}

/** Item levels at which a base can roll better modifiers; buyers search by these steps. */
const BASE_ILVL_STEPS = [82, 81, 79, 75, 70, 65];

/** Searches for what is sold by its base rather than its modifiers: plain bases, unidentified items, gems, small jewels, charms and trial keys. */
function buildBaseLevelCandidates(stats: { pseudo: CompStat[]; mods: CompStat[] }, item: ParsedPoe2Item, headerMetrics: ParsedItemHeaderMetrics, league?: string): CompLevelCandidate[] {
  if (!item.baseType) return [];
  const gem = /\bgems?\b/i.test(item.itemClass ?? "");
  const gear = isGearClass(item.itemClass);
  const unidentified = /^Unidentified$/m.test(item.raw);
  const gemLevel = gem ? Number(item.raw.match(/^Level: (\d+)/m)?.[1]) || undefined : undefined;
  const areaLevel = gear ? undefined : Number(item.raw.match(/^Area Level: (\d+)/m)?.[1]) || undefined;
  const minIlvl = gear && !/jewel/i.test(item.itemClass ?? "") ? BASE_ILVL_STEPS.find((step) => item.ilvl >= step) : undefined;
  const common: Trade2LiveSearchParams = {
    league,
    base_type: item.baseType,
    // Only equipment, charms and relics have a rarity on the trade site that says something.
    ...(gem || (item.rarity === "normal" && !gear) ? {} : { rarity: item.rarity }),
    ...(unidentified ? { identified: false } : {}),
    corrupted: Boolean(item.corrupted),
    sort: "price_asc",
    limit: CHEAPEST_N,
  };
  const step = gemLevel ? [`Level ${gemLevel}+`] : areaLevel ? [`Area level ${areaLevel}+`] : minIlvl ? [`Item level ${minIlvl}+`] : [];
  const stepped: Trade2LiveSearchParams = {
    ...common,
    ...(gemLevel ? { min_gem_level: gemLevel } : {}),
    ...(areaLevel ? { min_area_level: areaLevel } : {}),
    ...(minIlvl ? { min_ilvl: minIlvl } : {}),
  };
  const sockets = gem ? item.sockets : isExceptionalSocketsForClass(item.itemClass ?? "", item.sockets) ? item.sockets : 0;
  const extras: Trade2LiveSearchParams = {
    ...(item.quality >= (gem ? 1 : 21) ? { min_quality: item.quality } : {}),
    ...(sockets > 0 ? (gem ? { min_gem_sockets: sockets } : { min_rune_sockets: sockets }) : {}),
  };
  const kind = unidentified ? `Unidentified ${item.baseType}` : item.baseType;
  const plain: CompLevelCandidate = { tag: "base", labels: [kind, ...step], params: stepped };
  const out: CompLevelCandidate[] = [];
  if (stats.pseudo.length + stats.mods.length > 0) {
    const exact = levelParams(stats, LEVELS[0], item, headerMetrics, league);
    out.push({ tag: "base", labels: [...exact.labels, kind], params: { ...common, stats: exact.params.stats } });
    if (item.itemClass) out.push({ tag: "base", labels: exact.labels, params: { ...exact.params, base_type: undefined, min_ilvl: undefined, rarity: "magic" } });
  } else if (Object.keys(extras).length > 0) {
    out.push({ ...plain, labels: [...plain.labels, ...(extras.min_quality ? [`Quality ${extras.min_quality}+`] : []), ...(sockets > 0 ? [`${sockets} sockets`] : [])], params: { ...stepped, ...extras } });
  }
  out.push(plain);
  if (step.length > 0 && !gem) out.push({ tag: "base", labels: [kind], params: common });
  return out;
}

function buildCleanCraftingBaseCandidates(
  stats: { pseudo: CompStat[]; mods: CompStat[] },
  item: {
    rarity: "normal" | "magic" | "rare" | "unique";
    itemClass: string | null;
    baseType: string;
    ilvl?: number;
    corrupted?: boolean;
    fractured?: boolean;
    sockets?: number;
    quality?: number;
    defences?: { armour?: number; evasion?: number; energyShield?: number };
  },
  headerMetrics: ParsedItemHeaderMetrics,
  cleanBase: CleanCraftingBaseAssessment,
  league?: string,
  opts?: { isTwoModFracturedBase?: boolean },
): { candidates: CompLevelCandidate[]; fracturedFloorCandidate: CompLevelCandidate | null } {
  const minCharmSlots = headerMetrics.charmSlots != null && headerMetrics.charmSlots >= 2 ? headerMetrics.charmSlots : undefined;
  const filteredMods =
    minCharmSlots != null ? stats.mods.filter((m) => !/\bCharm\s+Slots?\b/i.test(m.label)) : stats.mods;
  const allChosen = [...stats.pseudo.slice(0, 2), ...filteredMods.slice(0, 2)].slice(0, 2);
  const topOne = allChosen.slice(0, 1);

  const defenceGear = isDefenceGearClass(item.itemClass);
  const def = item.defences;
  const minEs = defenceGear && def?.energyShield ? Math.floor(def.energyShield * 0.9) : undefined;
  const minEv = defenceGear && def?.evasion ? Math.floor(def.evasion * 0.9) : undefined;
  const minAr = defenceGear && def?.armour ? Math.floor(def.armour * 0.9) : undefined;
  const minDps = headerMetrics.dps != null && headerMetrics.dps >= 40 ? Math.floor(headerMetrics.dps * 0.9) : undefined;
  const minPdps =
    headerMetrics.pdps != null &&
    headerMetrics.pdps >= 40 &&
    headerMetrics.pdps >= (headerMetrics.dps ?? 0) * 0.35
      ? Math.floor(headerMetrics.pdps * 0.9)
      : undefined;
  const minEdps =
    headerMetrics.edps != null &&
    headerMetrics.edps >= 40 &&
    headerMetrics.edps >= (headerMetrics.dps ?? 0) * 0.35
      ? Math.floor(headerMetrics.edps * 0.9)
      : undefined;
  const sockets = item.sockets ?? 0;
  const exceptionalSockets = isExceptionalSocketsForClass(item.itemClass ?? "", sockets);
  const minSocketsStrict = sockets > 0 && (exceptionalSockets || sockets >= 2) ? sockets : undefined;
  const minSocketsExceptional = exceptionalSockets ? sockets : undefined;
  const minQuality = (item.quality ?? 0) > 20 ? item.quality : undefined;
  const minSpirit = headerMetrics.spirit != null && headerMetrics.spirit > 0 ? Math.floor(headerMetrics.spirit * 0.9) : undefined;

  const makeStats = (slice: CompStat[], factor: number, rangeFactor: number, statOpts?: { markFractured?: boolean }) =>
    slice.map((c) => ({
      ...(c.id ? { id: c.id } : { text: c.text }),
      ...(c.base ? { min: minRoll(c, c.isRange ? rangeFactor : factor) } : {}),
      ...(statOpts?.markFractured && c.fractured && !c.id ? { fractured: true } : {}),
    }));

  const commonBase = {
    league,
    ...(item.baseType ? { base_type: item.baseType } : {}),
    ...(item.itemClass ? { category: item.itemClass } : {}),
    ...(cleanBase.minCompIlvl != null ? { min_ilvl: cleanBase.minCompIlvl } : {}),
    ...(minQuality != null ? { min_quality: minQuality } : {}),
    ...(minCharmSlots != null ? { min_charm_slots: minCharmSlots } : {}),
    corrupted: false,
    fractured: Boolean(item.fractured),
    sort: "price_asc" as const,
    limit: CHEAPEST_N,
  };

  const isSkillGem = Boolean(item.itemClass && /\bgems?\b/i.test(item.itemClass));
  const rareEquipFilters = {
    ...(minEs != null ? { min_es: minEs } : {}),
    ...(minEv != null ? { min_evasion: minEv } : {}),
    ...(minAr != null ? { min_armour: minAr } : {}),
    ...(minDps != null ? { min_dps: minDps } : {}),
    ...(minPdps != null ? { min_pdps: minPdps } : {}),
    ...(minEdps != null ? { min_edps: minEdps } : {}),
    ...(minSocketsStrict != null ? (isSkillGem ? { min_sockets: minSocketsStrict } : { min_rune_sockets: minSocketsStrict }) : {}),
    ...(minSpirit != null ? { min_spirit: minSpirit } : {}),
  };

  const magicEquipFilters = {
    ...(minSocketsExceptional != null ? (isSkillGem ? { min_sockets: minSocketsExceptional } : { min_rune_sockets: minSocketsExceptional }) : {}),
  };

  const candidates: CompLevelCandidate[] = [];

  if (item.fractured) {
    const fracturedStat = filteredMods.find((m) => m.fractured) ?? topOne[0];
    // Fractured 1-2 mod crafting base: never mix with unfractured bricked Rares.
    candidates.push({
      tag: "clean_fractured_base",
      labels: allChosen.map((c) => c.label),
      params: {
        ...commonBase,
        ...rareEquipFilters,
        rarity: "rare",
        open_affixes: Math.min(4, cleanBase.openAffixes),
        stats: makeStats(allChosen, 0.97, 0.92, { markFractured: Boolean(opts?.isTwoModFracturedBase) }),
      },
    });
    candidates.push({
      tag: "clean_fractured_base",
      labels: allChosen.map((c) => c.label),
      params: {
        ...commonBase,
        ...magicEquipFilters,
        rarity: "rare",
        open_affixes: 2,
        stats: makeStats(allChosen, 0.95, 0.88, { markFractured: Boolean(opts?.isTwoModFracturedBase) }),
      },
    });
    if (opts?.isTwoModFracturedBase && fracturedStat) {
      // Dedicated bare single-fractured base floor query: run only when 2-mod combo comps return < minComps.
      const fracturedFloorCandidate: CompLevelCandidate = {
        tag: "clean_fractured_floor",
        labels: [fracturedStat.label],
        params: {
          ...commonBase,
          ...magicEquipFilters,
          rarity: "rare",
          stats: makeStats([fracturedStat], 0.94, 0.86, { markFractured: true }),
        },
      };
      return { candidates, fracturedFloorCandidate };
    }
    if (fracturedStat) {
      candidates.push({
        tag: "clean_fractured_base",
        labels: [fracturedStat.label],
        params: {
          ...commonBase,
          ...magicEquipFilters,
          rarity: "rare",
          stats: makeStats([fracturedStat], 0.94, 0.86),
        },
      });
    }
    return { candidates, fracturedFloorCandidate: null };
  }

  if (item.rarity === "magic") {
    candidates.push({
      tag: "clean_magic_base",
      labels: allChosen.map((c) => c.label),
      params: {
        ...commonBase,
        ...magicEquipFilters,
        rarity: "magic",
        stats: makeStats(allChosen, 0.97, 0.92),
      },
    });
    candidates.push({
      tag: "clean_magic_base",
      labels: topOne.map((c) => c.label),
      params: {
        ...commonBase,
        ...magicEquipFilters,
        rarity: "magic",
        stats: makeStats(topOne, 0.92, 0.85),
      },
    });
    candidates.push({
      tag: "clean_rare_base",
      labels: allChosen.map((c) => c.label),
      params: {
        ...commonBase,
        ...magicEquipFilters,
        rarity: "rare",
        open_affixes: 4,
        stats: makeStats(allChosen, 0.95, 0.88),
      },
    });
    return { candidates, fracturedFloorCandidate: null };
  }

  // Clean 1-2 mod unfractured Rare crafting base (4-5 open affixes):
  // 1) Try clean open-affix Rare comps first.
  // 2) Cross-reference clean Magic crafting-base comps on the same base + ilvl (Trade2 often has 0 1-mod Rares and 20+ Magic bases).
  // 3) Relax Magic roll slightly / top mod.
  // 4) Try 3+ open-affix clean Rare comps.
  // NEVER fall back to unfiltered 6-mod bricked Rares.
  candidates.push({
    tag: "clean_rare_base",
    labels: allChosen.map((c) => c.label),
    params: {
      ...commonBase,
      ...rareEquipFilters,
      rarity: "rare",
      open_affixes: Math.min(4, cleanBase.openAffixes),
      stats: makeStats(allChosen, 0.97, 0.92),
    },
  });
  candidates.push({
    tag: "clean_magic_base_proxy",
    labels: allChosen.map((c) => c.label),
    params: {
      ...commonBase,
      ...magicEquipFilters,
      rarity: "magic",
      stats: makeStats(allChosen, 0.97, 0.92),
    },
  });
  candidates.push({
    tag: "clean_magic_base_proxy",
    labels: topOne.map((c) => c.label),
    params: {
      ...commonBase,
      ...magicEquipFilters,
      rarity: "magic",
      stats: makeStats(topOne, 0.92, 0.85),
    },
  });
  candidates.push({
    tag: "clean_rare_base",
    labels: allChosen.map((c) => c.label),
    params: {
      ...commonBase,
      ...magicEquipFilters,
      rarity: "rare",
      open_affixes: 3,
      stats: makeStats(allChosen, 0.92, 0.85),
    },
  });

  return { candidates, fracturedFloorCandidate: null };
}

/** A unique roll counts as a premium only when it beats this share of the cheapest copies. */
const PREMIUM_ROLL_SHARE = 0.8;
const MIN_REFERENCE_COPIES = 4;

interface UniqueKeyStats {
  /** Corruption enchants. Few copies share one, so only the strictest searches ask for it. */
  enchants: CompStat[];
  variants: CompStat[];
  premium: CompStat[];
  rolls: CompStat[];
}

/**
 * Finds what makes this copy of a unique worth more than the cheapest ones on sale.
 * `variants` are mods most cheap copies do not have (Morior Invictus rolls 3 from a pool);
 * `premium` are mods every copy has, where this roll beats nearly all of them (best first);
 * `rolls` are all the mods every copy has, because one weaker number can be worth most of the price.
 * Returns null when too few reference copies carry mod text.
 */
export function pickUniqueKeyStats(
  mods: CompStat[],
  referenceCopies: readonly (readonly string[])[],
): UniqueKeyStats | null {
  const copies = referenceCopies.filter((c) => c.length > 0);
  if (copies.length < MIN_REFERENCE_COPIES) return null;
  const parsed = copies.map((c) => new Map(c.map(parseRoll).map((p) => [p.template, p.value])));
  const enchants: CompStat[] = [];
  const variants: CompStat[] = [];
  const premium: Array<{ stat: CompStat; gain: number }> = [];
  const rolls: CompStat[] = [];
  for (const stat of mods) {
    if (/\(implicit\)/i.test(stat.label)) continue;
    if (/\(enchant\)/i.test(stat.label)) {
      enchants.push(stat);
      continue;
    }
    const mine = parseRoll(stat.label);
    const values = parsed.map((c) => c.get(mine.template)).filter((v): v is number => v !== undefined);
    if (values.length < copies.length * PREMIUM_ROLL_SHARE) {
      variants.push(stat);
      continue;
    }
    if (stat.base == null || isLowerBetter(stat.label)) continue;
    rolls.push(stat);
    const beaten = values.filter((v) => v < mine.value).length / values.length;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = quantile(sorted, 0.5);
    if (beaten >= PREMIUM_ROLL_SHARE && mid > 0) premium.push({ stat, gain: mine.value / mid });
  }
  return { enchants, variants, premium: premium.sort((a, b) => b.gain - a.gain).map((p) => p.stat), rolls };
}

const NEAR_LEVEL_FACTOR = 0.7;
/** With this many loose matches the cheapest ones are the weakest ones, so the rolls have to come closer. */
const CROWDED = 50;
const CROWDED_LEVEL_FACTOR = 0.9;
const MIN_NEAR_STATS = 4;

/** The item's modifiers that most of the priced listings lack or have at a clearly lower roll. */
function missingFromMost(comparison: ListingComparison | null, divs: readonly number[]): string[] {
  const priced = comparison?.listings.filter((l) => divs.includes(l.div)) ?? [];
  return (priced[0]?.rolls ?? []).flatMap((r, i) => (priced.filter((l) => !isMatched(l.rolls[i]!)).length * 2 >= priced.length ? [r.mod] : []));
}
/** A signed-out search refuses more than this many alternatives. */
const MAX_NEAR_STATS = 6;

/** With all six modifiers in place the item level no longer matters. */
const FULL_ITEM_MODS = 6;
const FULL_JEWEL_MODS = 4;
/** Resistance and life totals count like one good modifier of their own. */
const TOTAL_WEIGHT = 2.4;
/** Weapon damage is what the weapon is bought for. */
const MAIN_DAMAGE_WEIGHT = 4;

/**
 * Rares are almost never listed twice, so this searches the way a player unticks modifiers: first the ones worth least
 * (mana leech), then any one of the core, then any two. The best modifier always stays,
 * and so does the damage or defence that the item is about.
 */
function nearLevels(
  stats: { pseudo: CompStat[]; mods: CompStat[] },
  weightOf: (label: string) => number,
  item: ParsedPoe2Item,
  metrics: ParsedItemHeaderMetrics,
  league?: string,
  factor = NEAR_LEVEL_FACTOR,
): CompLevelCandidate[] {
  const { min_pdps: minPdps, min_edps: minEdps, ...defences } = mainNumberFilters(item, metrics, factor);
  const numbers = {
    ...(minPdps != null ? { min_pdps: minPdps } : {}),
    ...(minEdps != null ? { min_edps: minEdps } : {}),
    // The defence of a bare base adds no value.
    ...([...stats.pseudo, ...stats.mods].some((s) => DEFENCE_ROLL_RE.test(s.label)) ? defences : {}),
  };
  const own = [...stats.mods.filter((m) => !/\((?:implicit|enchant)\)/i.test(m.label) && !isWeaponModCoveredByDpsFilter(m, { minPdps, minEdps })), ...stats.pseudo]
    .map((c) => ({ c, weight: weightOf(c.label) }))
    .sort((a, b) => b.weight - a.weight);
  if (own.length < MIN_NEAR_STATS) return [];
  const ranked = own.slice(0, MAX_NEAR_STATS + 1).map((o) => o.c);
  const core = ranked.filter((_, i) => i < 3 || own[i]!.weight >= own[0]!.weight * CORE_SHARE);
  const best = ranked[0]!;
  const toFilter = (c: CompStat) => ({ ...(c.id ? { id: c.id } : { text: c.text }), ...(c.base != null ? { min: minRoll(c, factor) } : {}) });
  const ask = (labels: CompStat[], params: Partial<Trade2LiveSearchParams>): CompLevelCandidate => ({
    tag: "near",
    labels: labels.map((c) => c.label),
    params: {
      league,
      rarity: "nonunique",
      ...(item.itemClass ? { category: item.itemClass } : {}),
      corrupted: Boolean(item.corrupted),
      ...numbers,
      ...params,
      sort: "price_asc",
      limit: CHEAPEST_N,
    },
  });
  const isJewel = /^Jewels?$/i.test(item.itemClass ?? "");
  const unfinished = !isJewel && own.length < FULL_ITEM_MODS && item.ilvl && item.ilvl > 3 ? { min_ilvl: item.ilvl - 3 } : {};
  // "Any one missing" also finds the ones that miss nothing, so those need no search of their own.
  const missing = (n: number, from: CompStat[]) => ask([best], { stats: [toFilter(best)], any_stats: from.slice(1).map(toFilter), min_any_match: from.length - 1 - n, ...unfinished });
  // Last resort: give up the cheap modifiers altogether and miss one of those that carry the price.
  return [missing(1, ranked), ...(ranked.length > MIN_NEAR_STATS || isJewel || openAffixes(item, isJewel) ? [missing(2, ranked)] : []), ...(core.length < ranked.length && core.length > 3 ? [missing(1, core)] : [])];
}

/** Asks for the damage and defences that make up at least half of the item's total, at this share of its numbers. */
function mainNumberFilters(
  item: { defences?: { armour?: number; evasion?: number; energyShield?: number } },
  metrics: ParsedItemHeaderMetrics,
  factor: number,
): Partial<Trade2LiveSearchParams> {
  const { armour = 0, evasion = 0, energyShield = 0 } = item.defences ?? {};
  const main = (value: number | null | undefined, total: number | null | undefined) =>
    value && total && value >= total * 0.5 ? Math.floor(value * factor) : undefined;
  const defence = armour + evasion + energyShield;
  const filters = {
    min_pdps: main(metrics.pdps, metrics.dps),
    min_edps: main(metrics.edps, metrics.dps),
    min_armour: main(armour, defence),
    min_evasion: main(evasion, defence),
    min_es: main(energyShield, defence),
  };
  return Object.fromEntries(Object.entries(filters).filter(([, v]) => v != null));
}

function buildUniqueLevelCandidates(
  stats: { pseudo: CompStat[]; mods: CompStat[] },
  item: {
    name: string;
    itemClass: string | null;
    baseType: string;
    corrupted?: boolean;
    sockets?: number;
    quality?: number;
    defences?: { armour?: number; evasion?: number; energyShield?: number };
  },
  headerMetrics: ParsedItemHeaderMetrics,
  league?: string,
  picked?: UniqueKeyStats | null,
): Array<{ params: Trade2LiveSearchParams; labels: string[] }> {
  const minSockets = (item.sockets ?? 0) > 0 ? item.sockets : undefined;
  const minQuality = (item.quality ?? 0) > 20 ? item.quality : undefined;
  const minSpirit = headerMetrics.spirit != null && headerMetrics.spirit > 0 ? Math.floor(headerMetrics.spirit * 0.9) : undefined;
  const minCharmSlots = headerMetrics.charmSlots != null && headerMetrics.charmSlots >= 2 ? headerMetrics.charmSlots : undefined;

  const keyStats = [...stats.pseudo.slice(0, 2), ...stats.mods.slice(0, 3)].slice(0, 3);
  const makeStats = (factor: number, count: number) => {
    const slice = keyStats.slice(0, count);
    return {
      labels: slice.map((c) => c.label),
      stats: slice.map((c) => ({
        ...(c.id ? { id: c.id } : { text: c.text }),
        ...(c.base ? { min: minRoll(c, factor) } : {}),
        ...(c.desecrated && !c.id ? { desecrated: true } : {}),
      })),
    };
  };

  const candidates: Array<{ params: Trade2LiveSearchParams; labels: string[] }> = [];
  const baseCommon: Trade2LiveSearchParams = {
    league,
    unique_name: item.name,
    // The base is the variant: "Runemastered Vampiric Longsword" Agnar and the plain one are priced apart.
    ...(lookupBase(item.baseType) ? { base_type: item.baseType } : {}),
    corrupted: Boolean(item.corrupted),
    sort: "price_asc",
    limit: CHEAPEST_N,
  };

  if (picked) {
    const socketFilter = minSockets != null ? { min_rune_sockets: minSockets } : {};
    const push = (chosen: Array<{ c: CompStat; factor: number | null }>, extra: Partial<Trade2LiveSearchParams> = {}) => {
      if (chosen.length === 0) return;
      candidates.push({
        labels: [item.name, ...chosen.map(({ c }) => c.label)],
        params: {
          ...baseCommon,
          ...socketFilter,
          ...extra,
          stats: chosen.map(({ c, factor }) => ({
            ...(c.id ? { id: c.id } : { text: c.text }),
            ...(c.base && factor != null ? { min: minRoll(c, factor, factor === 1 ? 100 : 10) } : {}),
            ...(c.desecrated && !c.id ? { desecrated: true } : {}),
          })),
        },
      });
    };
    const variants = (factor: number | null) => picked.variants.map((c) => ({ c, factor }));
    const headerFilters = {
      ...(minSpirit != null ? { min_spirit: minSpirit } : {}),
      ...(minCharmSlots != null ? { min_charm_slots: minCharmSlots } : {}),
    };
    // Copies at least as good in every number come first; looser levels only give a floor.
    const enchants = picked.enchants.map((c) => ({ c, factor: 0.8 }));
    push([...enchants, ...variants(1), ...picked.rolls.map((c) => ({ c, factor: 1 }))], { ...headerFilters, ...mainNumberFilters(item, headerMetrics, 1) });
    push([...enchants, ...variants(0.9), ...picked.premium.slice(0, 3).map((c) => ({ c, factor: 0.95 }))], { ...headerFilters, ...mainNumberFilters(item, headerMetrics, 0.85) });
    push([...variants(0.8), ...picked.premium.slice(0, 2).map((c) => ({ c, factor: 0.9 }))], mainNumberFilters(item, headerMetrics, 0.75));
    push(variants(null));
  } else if (keyStats.length > 0) {
    const s0 = makeStats(0.9, 3);
    candidates.push({
      labels: [item.name, ...s0.labels],
      params: {
        ...baseCommon,
        ...(minSockets != null ? { min_rune_sockets: minSockets } : {}),
        ...(minQuality != null ? { min_quality: minQuality } : {}),
        ...(minSpirit != null ? { min_spirit: minSpirit } : {}),
        ...(minCharmSlots != null ? { min_charm_slots: minCharmSlots } : {}),
        stats: s0.stats,
      },
    });

    const s1 = makeStats(0.75, 2);
    candidates.push({
      labels: [item.name, ...s1.labels],
      params: {
        ...baseCommon,
        ...(minSockets != null ? { min_rune_sockets: minSockets } : {}),
        stats: s1.stats,
      },
    });
  }

  candidates.push({
    labels: [item.name, ...(minSockets != null ? [`${minSockets}+ sockets`] : [])],
    params: {
      ...baseCommon,
      ...(minSockets != null ? { min_rune_sockets: minSockets } : {}),
      ...(minQuality != null ? { min_quality: minQuality } : {}),
      ...(minCharmSlots != null ? { min_charm_slots: minCharmSlots } : {}),
    },
  });

  if (minSockets != null || minQuality != null || minCharmSlots != null) {
    candidates.push({
      labels: [item.name],
      params: baseCommon,
    });
  }

  return candidates;
}

function toChaos(
  p: Trade2ItemPrice | null,
  r: { chaosPerDivine: number; chaosPerExalted: number; chaosPerCurrency?: Record<string, number> },
): number | null {
  if (!p || !(p.amount > 0)) return null;
  const c = p.currency.toLowerCase();
  if (c === "chaos" || c === "chaos-orb") return p.amount;
  if (c === "divine" || c === "divine-orb") return p.amount * r.chaosPerDivine;
  if (c === "exalted" || c === "exalted-orb") return p.amount * r.chaosPerExalted;
  const other = r.chaosPerCurrency?.[c];
  if (other) return p.amount * other;
  return null;
}

/** Quartiles of the cheapest comps after Tukey-fence outlier removal (needs >= 4 points to fence). */
export function summarizeCompPrices(prices: number[]): { q1: number; median: number; q3: number; min: number; max: number; kept: number; removed: number } {
  const sorted = [...prices].sort((a, b) => a - b);
  let kept = sorted;
  if (sorted.length >= 4) {
    const iqr = quantile(sorted, 0.75) - quantile(sorted, 0.25);
    const lo = quantile(sorted, 0.25) - 1.5 * iqr;
    const hi = quantile(sorted, 0.75) + 1.5 * iqr;
    kept = sorted.filter((p) => p >= lo && p <= hi);
  }
  const r2 = (x: number) => Math.round(x * 100) / 100;
  return {
    q1: r2(quantile(kept, 0.25)),
    median: r2(quantile(kept, 0.5)),
    q3: r2(quantile(kept, 0.75)),
    min: kept[0]!,
    max: kept[kept.length - 1]!,
    kept: kept.length,
    removed: sorted.length - kept.length,
  };
}

async function fetchDirectExPerDivine(league: string, opts: Trade2SearchOptions = {}): Promise<number | null> {
  try {
    const url = `${TRADE2_API_BASE}/exchange/poe2/${encodeURIComponent(league)}`;
    const res = await fetchTrade2WithRateLimit(
      url,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "user-agent": resolveUserAgent(opts.userAgent),
        },
        body: JSON.stringify({ query: { status: { option: "online" }, have: ["exalted"], want: ["divine"] }, sort: { have: "asc" }, engine: "new" }),
      },
      "trade-exchange",
      `https://www.pathofexile.com/trade2/exchange/poe2/${encodeURIComponent(league)}`,
      {
        fetchImpl: opts.fetchImpl ?? fetch,
        sleepImpl: opts.sleepImpl ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
        nowImpl: opts.nowImpl ?? Date.now,
        maxRetries: opts.maxRetries ?? 1,
        maxWaitMs: opts.maxWaitMs ?? 10_000,
      },
    );
    return res.ok
      ? exchangeRateFromResponse(await readResponseJsonWithCap(res, undefined, "Trade2 direct exchange"), "exalted", "divine")
      : null;
  } catch {
    return null;
  }
}

async function resolveCompExchangeRates(league: string, opts: Trade2SearchOptions = {}): Promise<ExchangeRates> {
  const rates = await fetchExchangeRates(league, opts);
  const suspiciousExRate =
    rates.chaosPerExalted != null &&
    rates.chaosPerExalted >= 0.99 &&
    (rates.chaosPerDivine == null || rates.chaosPerDivine > 5);

  if (rates.chaosPerDivine && rates.chaosPerExalted && !suspiciousExRate) {
    return rates;
  }

  if (rates.chaosPerDivine) {
    const directExPerDiv = await fetchDirectExPerDivine(league, opts);
    if (directExPerDiv && directExPerDiv > rates.chaosPerDivine) {
      return {
        chaosPerDivine: rates.chaosPerDivine,
        chaosPerExalted: rates.chaosPerDivine / directExPerDiv,
        exaltedPerDivine: directExPerDiv,
        source: "trade2_exchange",
        fetchedAt: rates.fetchedAt,
      };
    }
  }

  try {
    const scout = await fetchPoe2ScoutPrices({ league, category: "currency", fetchImpl: opts.fetchImpl });
    const divEx = scout.items.find((i) => /^divine orb$/i.test(i.name))?.priceEx ?? null;
    const chaosEx = scout.items.find((i) => /^chaos orb$/i.test(i.name))?.priceEx ?? null;
    if (divEx && divEx > 0 && chaosEx && chaosEx > 0) {
      const chaosPerDivine = rates.chaosPerDivine ?? divEx / chaosEx;
      const exaltedPerDivine = divEx;
      return {
        chaosPerDivine,
        chaosPerExalted: chaosPerDivine / exaltedPerDivine,
        exaltedPerDivine,
        source: "trade2_exchange",
        fetchedAt: new Date().toISOString(),
      };
    }
  } catch {
    // poe2scout unavailable: fall back to whatever Trade2 exchange returned
  }

  return rates;
}

/** True when the player can act on the result: a range, a bracket or an estimate. */
const hasPrice = (r: CompPriceResult) => r.estimatedMinDiv != null || r.nearest != null || r.unlisted != null;

/**
 * Prices any item. What trades by name (currency, runes, gems) is looked up; everything else is compared with listings,
 * and a unique that cannot be compared falls back to what a typical copy costs.
 */
export async function priceItemWithComps(input: CompPriceInput): Promise<CompPriceResult> {
  const live = input.liveComps ?? process.env.EXILE_MCP_LIVE_COMPS !== "0";
  const item = parsePoe2Item(input.item_text);
  const league = resolveTradeLeague(input.league ?? input.trade?.defaultLeague);
  const lookUp = () => findKnownPrice(item, league, input.trade?.fetchImpl);
  const byName = live && tradesByName(item) ? await lookUp() : null;
  const result = await priceFromListings(byName ? { ...input, liveComps: false } : input);
  if (byName) {
    const { eachEx, eachDiv, eachChaos, quantity } = byName;
    return {
      ...result,
      known: byName,
      priceStatus: "live_verified",
      priceSource: "price_book",
      confidence: quantity >= 10 ? "high" : "low",
      emptyReason: undefined,
      caveat: `Market price of one, from poe2scout (${quantity} on the market).`,
      estimatedMinEx: eachEx,
      estimatedMaxEx: eachEx,
      estimatedMinDiv: eachDiv,
      estimatedMaxDiv: eachDiv,
      estimatedMinChaos: eachChaos,
      estimatedMaxChaos: eachChaos,
    };
  }
  if (!live || hasPrice(result) || item.rarity !== "unique") return result;
  const known = await lookUp();
  return known ? { ...result, known } : result;
}

/**
 * Prices an item from live Trade2 comps first (pseudo totals + top mods, relaxed progressively), falling back to the
 * zero-comp heuristic (labelled `heuristic_fallback`, low confidence) only when comps are insufficient or unavailable.
 */
async function priceFromListings(input: CompPriceInput): Promise<CompPriceResult> {
  if (typeof input.item_text !== "string" || Buffer.byteLength(input.item_text, "utf8") > MAX_ITEM_TEXT_BYTES) {
    throw new Error(`Item text exceeds ${MAX_ITEM_TEXT_BYTES} byte safety limit`);
  }
  const live = input.liveComps ?? process.env.EXILE_MCP_LIVE_COMPS !== "0";
  const allowHeuristicGuess = input.allowHeuristicGuess === true;
  const nowImpl = input.trade?.nowImpl ?? Date.now;
  const bypassResultCache = !live || input.trade?.bypassCache === true || input.trade?.noCache === true;
  const itemTextHash = createHash("sha256").update(input.item_text, "utf8").digest("hex");
  const cacheLeagueKey = (input.league ?? input.trade?.defaultLeague ?? DEFAULT_POE2_LEAGUE).trim().toLowerCase();
  const resultCacheKey = [
    JSON.stringify(input.ignore ?? null),
    input.findUnderDiv ?? "",
    itemTextHash,
    cacheLeagueKey,
    allowHeuristicGuess ? "guess" : "strict",
    input.league_stage ?? "",
    input.divine_in_exalted ?? "",
    input.chaos_per_divine ?? "",
    input.minComps ?? 5,
  ].join("|");

  if (!bypassResultCache) {
    const cached = lruGet(compResultLru, resultCacheKey);
    if (cached && cached.expiresAt > nowImpl()) {
      return { ...cached.result, comps: { ...cached.result.comps } };
    }
    if (cached) compResultLru.delete(resultCacheKey);
  }

  const levels: CompLevelReport[] = [];
  let rates: ExchangeRates | null = null;
  let lastAttemptedUrl: string | null = null;
  let keyMods: CompKeyMod[] = [];
  const suppliedRates =
    input.divine_in_exalted && input.chaos_per_divine && input.divine_in_exalted > 0 && input.chaos_per_divine > 0;

  const base = (): ReturnType<typeof pricePoe2Item> => {
    const calibration = input.calibration ?? loadLiveCalibrationProfile();
    return pricePoe2Item({
      item_text: input.item_text,
      league: input.league,
      league_stage: input.league_stage,
      divine_in_exalted: input.divine_in_exalted ?? rates?.exaltedPerDivine ?? undefined,
      chaos_per_divine: input.chaos_per_divine ?? rates?.chaosPerDivine ?? undefined,
      meta_context: input.meta_context,
      dataPath: input.dataPath,
      ...(calibration ? { calibration } : {}),
    });
  };

  const hasLiveRates = () => !suppliedRates && (rates?.source === "trade2_exchange" || rates?.source === "poe_ninja");

  const ratesView = (r: ExchangeRates) => ({
    chaosPerDivine: r.chaosPerDivine,
    chaosPerExalted: r.chaosPerExalted,
    exaltedPerDivine: r.exaltedPerDivine,
    source: r.source,
  });

  const deriveEmptyReason = (explicit?: CompEmptyReason): CompEmptyReason => {
    if (explicit) return explicit;
    for (const lvl of levels) {
      if (lvl.errorCode === "rate_limited" || (lvl.error && /rate[_ ]limit|\b429\b/i.test(lvl.error))) {
        return "rate_limited";
      }
      if (lvl.errorCode === "cloudflare_blocked" || (lvl.error && /cloudflare/i.test(lvl.error))) {
        return "cloudflare_blocked";
      }
      if (lvl.errorCode === "soft_timeout" || (lvl.error && /timeout|timed out|abort/i.test(lvl.error))) {
        return "timeout";
      }
    }
    return "zero_listings";
  };

  let nearest: NearestCopies | null = null;
  let comparison: ListingComparison | null = null;
  let unlisted: UnlistedEstimate | null = null;
  let fair: FairPrice | null = null;
  let budget: BudgetSearch | null = null;
  let loosened: ItemTrait[] = [];
  const buildNoCompsResult = (opts: {
    status: "no_live_comps" | "thin_market";
    reason: string;
    emptyReason: CompEmptyReason;
    listings?: CompListingEvidence[];
    usedLevel?: number | null;
    compCount?: number;
    outliersRemoved?: number;
    chaos?: CompPriceResult["comps"]["chaos"];
    fracturedFloor?: CompPriceResult["comps"]["fracturedFloor"];
    fracturedFloorDiv?: number;
    searchUrl?: string | null;
    extraTips?: string[];
    extraCaveat?: string;
    overrideTierBand?: ZeroCompPriceEstimate["tierBand"];
    overrideMinChaos?: number;
    overrideMaxChaos?: number;
    overrideMinEx?: number;
    overrideMaxEx?: number;
    overrideMinDiv?: number;
    overrideMaxDiv?: number;
    overrideListCurrency?: CompPriceResult["recommendedListCurrency"];
    overrideStartPrice?: string;
  }): CompPriceResult => {
    const h = base();
    const unrevealed = h.item.rarity === "unique" ? extractDesecratedUniqueInfo(h.item) : null;
    const unrevealedNote = unrevealed?.hasUnrevealedDesecrated ? formatUnrevealedDesecratedNote(unrevealed.unrevealedLines) : null;
    const resolvedUrl = opts.searchUrl ?? lastAttemptedUrl ?? h.tradeSearchUrl;
    const listings = opts.listings ?? [];
    const sellingTips = [
      ...(opts.extraTips ?? []),
      ...(unrevealedNote ? [unrevealedNote.tip] : []),
      ...h.sellingTips,
    ];
    const baseLabelNote =
      opts.status === "thin_market"
        ? `Thin market (${reasonShort(opts.reason)}).`
        : `No live comps (${opts.reason}).`;

    if (allowHeuristicGuess) {
      const caveat = `${baseLabelNote} Showing low-confidence heuristic estimate because allowHeuristicGuess=true.${opts.extraCaveat ? ` ${opts.extraCaveat}` : ""} ${h.caveat}${unrevealedNote ? ` ${unrevealedNote.caveat}` : ""}`;
      return {
        ...h,
        sellingTips,
        ...(hasLiveRates() ? { rateSource: "live_exchange" as const } : {}),
        pricingMethod: "heuristic_fallback",
        priceStatus: opts.status,
        priceSource: "heuristic",
        zeroCompFallback: true,
        confidence: "low",
        emptyReason: opts.emptyReason,
        keyMods,
        tierBand: opts.overrideTierBand ?? h.tierBand,
        estimatedMinEx: opts.overrideMinEx ?? h.estimatedMinEx,
        estimatedMaxEx: opts.overrideMaxEx ?? h.estimatedMaxEx,
        estimatedMinDiv: opts.overrideMinDiv ?? h.estimatedMinDiv,
        estimatedMaxDiv: opts.overrideMaxDiv ?? h.estimatedMaxDiv,
        estimatedMinChaos: opts.overrideMinChaos ?? h.estimatedMinChaos,
        estimatedMaxChaos: opts.overrideMaxChaos ?? h.estimatedMaxChaos,
        recommendedListCurrency: opts.overrideListCurrency ?? h.recommendedListCurrency,
        recommendedStartPrice: opts.overrideStartPrice ?? h.recommendedStartPrice,
        ...(opts.fracturedFloorDiv != null ? { fractured_floor_div: opts.fracturedFloorDiv } : {}),
        compSearchUrl: resolvedUrl,
        tradeSearchUrl: resolvedUrl,
        caveat,
        heuristicEstimate: {
          minEx: h.estimatedMinEx,
          maxEx: h.estimatedMaxEx,
          minDiv: h.estimatedMinDiv,
          maxDiv: h.estimatedMaxDiv,
          tierBand: h.tierBand,
        },
        comps: {
          levels,
          usedLevel: opts.usedLevel ?? null,
          count: opts.compCount ?? listings.length,
          outliersRemoved: opts.outliersRemoved ?? 0,
          chaos: opts.chaos ?? null,
          rates: rates && ratesView(rates),
          listings,
          fallbackReason: opts.reason,
          ...(opts.fracturedFloor ? { fracturedFloor: opts.fracturedFloor } : {}),
        },
      };
    }

    const strictCaveat =
      opts.status === "thin_market"
        ? `Thin market (${opts.reason}). Returning ${listings.length} live listing(s) without inventing a numeric price range. Open compSearchUrl to verify listings directly.${opts.extraCaveat ? ` ${opts.extraCaveat}` : ""}${unrevealedNote ? ` ${unrevealedNote.caveat}` : ""}`
        : `No live comps (${opts.reason}). Numeric estimate withheld rather than guessing — open compSearchUrl to check Trade2 manually.${opts.extraCaveat ? ` ${opts.extraCaveat}` : ""}${unrevealedNote ? ` ${unrevealedNote.caveat}` : ""}`;

    return {
      ...h,
      sellingTips,
      ...(hasLiveRates() ? { rateSource: "live_exchange" as const } : {}),
      pricingMethod: "heuristic_fallback",
      priceStatus: opts.status,
      priceSource: opts.status === "thin_market" ? "live_comps" : "none",
      zeroCompFallback: true,
      confidence: "low",
      emptyReason: opts.emptyReason,
      keyMods,
      tierBand: null,
      estimatedMinEx: null,
      estimatedMaxEx: null,
      estimatedMinDiv: null,
      estimatedMaxDiv: null,
      estimatedMinChaos: null,
      estimatedMaxChaos: null,
      recommendedStartPrice: null,
      ...(nearest ? { nearest } : {}),
      ...(comparison ? { comparison } : {}),
      ...(loosened.length > 0 ? { loosened } : {}),
      ...(unlisted ? { unlisted } : {}),
      ...(fair ? { fair } : {}),
      ...(budget ? { budget } : {}),
      ...(opts.fracturedFloorDiv != null ? { fractured_floor_div: opts.fracturedFloorDiv } : {}),
      compSearchUrl: resolvedUrl,
      tradeSearchUrl: resolvedUrl,
      caveat: strictCaveat,
      comps: {
        levels,
        usedLevel: opts.usedLevel ?? null,
        count: opts.compCount ?? listings.length,
        outliersRemoved: opts.outliersRemoved ?? 0,
        chaos: opts.chaos ?? null,
        rates: rates && ratesView(rates),
        listings,
        fallbackReason: opts.reason,
        ...(opts.fracturedFloor ? { fracturedFloor: opts.fracturedFloor } : {}),
      },
    };
  };

  function reasonShort(r: string): string {
    return r.length > 140 ? `${r.slice(0, 137)}...` : r;
  }

  if (!live) {
    return buildNoCompsResult({
      status: "no_live_comps",
      reason: "live comps disabled",
      emptyReason: "live_disabled",
    });
  }

  const heuristic = base();
  const item = heuristic.item;
  // An unidentified unique shows only its base.
  const isUnique = item.rarity === "unique" && !/^Unidentified$/m.test(item.raw);
  const isTablet = !isUnique && isTabletItem(item);
  const isWaystone = !isUnique && isWaystoneItem(item);
  const isJewel = !isTablet && !isWaystone && isJewelItem(item.itemClass, item.baseType);
  const headerMetrics = extractItemHeaderMetrics(input.item_text);
  const desecratedInfo = isUnique ? extractDesecratedUniqueInfo(item) : null;
  const fracturedModKeys = new Set((item.fracturedMods ?? []).map(normalizeModKey).filter(Boolean));

  const ignoredKeys = new Set((input.ignore?.lines ?? []).map(normalizeModKey));
  const lines = [
    ...new Set([
      ...item.explicits,
      ...item.desecrated,
      ...(item.fracturedMods ?? []),
      ...tagDomainLines(item.implicits, "implicit"),
      ...tagDomainLines(lastingEnchants(item.enchants ?? [], item.corrupted || isUnique), "enchant"),
    ]),
  ].filter((l) => !ignoredKeys.has(normalizeModKey(l)));
  const noLines = !isUnique && !isTablet && !isWaystone && (lines.length === 0 || item.rarity === "normal");
  if (noLines && !item.baseType) {
    return buildNoCompsResult({
      status: "no_live_comps",
      reason: "item has no explicit mods to search",
      emptyReason: "no_searchable_mods",
    });
  }
  if (isWaystone && item.waystoneMeta?.tier == null && lines.length === 0) {
    return buildNoCompsResult({
      status: "no_live_comps",
      reason: "waystone has no tier or explicit mods to search",
      emptyReason: "no_searchable_mods",
    });
  }
  if (isUnique && !item.name?.trim()) {
    return buildNoCompsResult({
      status: "no_live_comps",
      reason: "unique item has no name to search",
      emptyReason: "no_searchable_mods",
    });
  }

  const league = heuristic.league;
  const weights = new Map(heuristic.modBreakdown.map((m) => [m.line, m.weightScore]));
  // A plain copy shows no tiers, which must not make a damage or skill modifier look worthless.
  const values = new Map(heuristic.modBreakdown.map((m) => [normalizeModKey(m.line), m.tier == null && m.synergyBucket !== "utility" ? Math.max(m.weightScore, 1.8) : m.weightScore]));
  const weightOf = (label: string) => {
    if (/^Rune Sockets:/.test(label)) return 0;
    // Room for one more good modifier is worth about that modifier.
    if (/^Open (?:prefixes|suffixes|modifiers):/.test(label)) return TOTAL_WEIGHT;
    if (/^Extra quality:/.test(label)) return TOTAL_WEIGHT;
    if (isDamageNumber(label)) return MAIN_DAMAGE_WEIGHT;
    if (isDefenceNumber(label)) return TOTAL_WEIGHT;
    if (/^\d+(?:%? total|% chaos resistance| life| energy shield)/.test(label)) return TOTAL_WEIGHT;
    return demandWorth(item.itemClass, label, values.get(normalizeModKey(label)) ?? modifierWorth(label));
  };
  const statResolveCtx = {
    category: item.itemClass ?? undefined,
    base_type: item.baseType || undefined,
  };
  // The dictionary also says which modifiers can be desecrated or crafted, so rares always need it.
  const needDynamicStats = !hasTrade2DynamicStats() && lines.some((l) => !FLUFF_MOD_RE.test(l));

  // Fetch Currency Exchange rates and dynamic Trade2 stats dictionary in parallel.
  const ratesPromise: Promise<ExchangeRates> = suppliedRates
    ? Promise.resolve({
        chaosPerDivine: input.chaos_per_divine!,
        chaosPerExalted: input.chaos_per_divine! / input.divine_in_exalted!,
        exaltedPerDivine: input.divine_in_exalted!,
        source: "trade2_exchange",
        fetchedAt: new Date(nowImpl()).toISOString(),
      })
    : resolveCompExchangeRates(league, input.trade);

  const statsPromise: Promise<void> = needDynamicStats
    ? ensureTrade2StatsLoaded({ ...input.trade, defaultLeague: league }).then(
        () => undefined,
        () => undefined,
      )
    : Promise.resolve();

  const [resolvedRates] = await Promise.all([ratesPromise, statsPromise]);
  rates = resolvedRates;

  if (!rates.chaosPerDivine || !rates.chaosPerExalted) {
    return buildNoCompsResult({
      status: "no_live_comps",
      reason: "live Currency Exchange rates unavailable",
      emptyReason: "exchange_unavailable",
    });
  }
  const conv = {
    chaosPerDivine: rates.chaosPerDivine,
    chaosPerExalted: rates.chaosPerExalted,
    ...(rates.chaosPerCurrency ? { chaosPerCurrency: rates.chaosPerCurrency } : {}),
  };

  const stats = buildCompStats(lines, weights, statResolveCtx, {
    fracturedKeys: fracturedModKeys,
    otherSourceKeys: new Set([...item.desecrated, ...item.explicits.filter((l) => /\(crafted\)/i.test(l))].map(normalizeModKey)),
    keepFluff: isUnique,
    ...(desecratedInfo ? { desecratedKeys: desecratedInfo.desecratedKeys } : {}),
  });
  keyMods = noLines ? [] : [
    ...stats.pseudo.map((p): CompKeyMod => ({ label: p.label, included: true })),
    ...stats.mods.map((m): CompKeyMod => ({
      label: m.label,
      included: true,
      ...(m.fractured ? { fractured: true } : {}),
      ...(m.desecrated ? { desecrated: true } : {}),
    })),
    ...stats.omitted,
  ];

  const searchable = stats.pseudo.length + stats.mods.length;
  // Too little to search by: what sells is the base (or the gem, the key, the charm) itself.
  const byBase = !isUnique && !isTablet && !isWaystone && (noLines || searchable < (isJewel ? 2 : 1))
    ? buildBaseLevelCandidates(noLines ? { pseudo: [], mods: [] } : stats, item, headerMetrics, league)
    : [];
  if (!isUnique && !isTablet && !isWaystone && searchable === 0 && byBase.length === 0) {
    return buildNoCompsResult({
      status: "no_live_comps",
      reason: "no searchable mods",
      emptyReason: "no_searchable_mods",
    });
  }

  const cleanBase = assessCleanCraftingBase(item, heuristic.modBreakdown, input.dataPath);
  const fracturedModLines = item.fracturedMods ?? [];
  const nonFracturedBreakdown = heuristic.modBreakdown.filter(
    (m) => !m.fractured && !fracturedModKeys.has(normalizeModKey(m.line)),
  );
  const hasNonFracturedHighTier = nonFracturedBreakdown.some(
    (m) =>
      ((m.tier != null && m.tier <= 2) || (m.tier == null && m.weightScore >= 2.4)) &&
      m.synergyBucket !== "utility",
  );
  const hasKnownChaseSuffix = nonFracturedBreakdown.some((m) => /additional Arrows?\b/i.test(m.line));
  const isTwoModFracturedBase =
    !isUnique &&
    cleanBase.isCleanCraftingBase &&
    item.fractured &&
    !item.corrupted &&
    cleanBase.totalExplicitMods === 2 &&
    fracturedModLines.length === 1 &&
    (hasNonFracturedHighTier || hasKnownChaseSuffix);

  const cleanBasePlan =
    !isUnique && byBase.length === 0 && cleanBase.isCleanCraftingBase
      ? buildCleanCraftingBaseCandidates(stats, item, headerMetrics, cleanBase, league, { isTwoModFracturedBase })
      : null;

  // Uniques: read the cheapest copies first, so the ladder searches the mods that separate this copy from them.
  const searched = new Map<string, Promise<CompLevelCacheEntry>>();
  let locks: ItemLock[] = [];
  const searchLevel = (wanted: Trade2LiveSearchParams): Promise<CompLevelCacheEntry> => {
    const params = withoutIgnored(withLocks(wanted, locks), input.ignore, item.fracturedMods ?? []);
    const key = JSON.stringify(params);
    const pending = searched.get(key) ?? searchCompLevel(params, league, input.trade);
    searched.set(key, pending);
    return pending;
  };
  const uniqueCandidates = (picked: ReturnType<typeof pickUniqueKeyStats>) =>
    buildUniqueLevelCandidates(
      stats,
      {
        name: item.name!,
        itemClass: item.itemClass,
        baseType: item.baseType,
        corrupted: item.corrupted,
        sockets: item.sockets,
        quality: item.quality,
        defences: item.defences,
      },
      headerMetrics,
      league,
      picked,
    ).map((c) => ({ ...c, tag: "unique" as const }));
  let uniquePick: ReturnType<typeof pickUniqueKeyStats> = null;
  if (isUnique && stats.mods.length > 0) {
    const reference = await searchLevel(uniqueCandidates({ enchants: [], variants: [], premium: [], rolls: [] })[0]!.params).catch(() => null);
    uniquePick = reference ? pickUniqueKeyStats(stats.mods, reference.items.map((it) => it.explicits ?? [])) : null;
  }

  const near = isUnique || isWaystone || isTablet || cleanBasePlan || byBase.length > 0 ? [] : nearLevels(stats, weightOf, item, headerMetrics, league);
  const levelCandidates: CompLevelCandidate[] = isUnique
    ? uniqueCandidates(uniquePick)
    : byBase.length > 0
    ? byBase
    : isWaystone
      ? buildWaystoneLevelCandidates(item, league)
      : isTablet
        ? buildTabletLevelCandidates(stats, item, league)
        : cleanBasePlan
          ? cleanBasePlan.candidates
          : LEVELS.map((lvl, idx) => ({ lvl, idx }))
              .filter(({ lvl }) => !isJewel || lvl.mods >= 2)
              .map(({ lvl, idx }) => levelParams(stats, lvl, item, headerMetrics, league, idx))
              .filter(({ labels }) => !isJewel || labels.length >= 2)
              .flatMap((c, idx) => {
                // Near searches take the place of the looser ones, which ignore most of the item.
                if (near.length > 0 && idx >= 1) return idx === 1 ? near : [];
                if (!item.fractured || idx !== 2) return [c];
                // Few identical fractures are ever listed: the same mods without the fracture still set a floor.
                const plain = { pseudo: stats.pseudo, mods: stats.mods.map(({ fractured: _f, ...m }) => m) };
                const floors = ([1, 2] as const).map((l) => levelParams(plain, LEVELS[l], item, headerMetrics, league, l));
                return [c, ...floors.map((f) => ({ ...f, tag: "unfractured_floor" as const, params: { ...f.params, fractured: false } }))];
              });

  const toEx = (c: number) => Math.round(c / conv.chaosPerExalted);
  const toDiv = (c: number) => {
    const raw = c / conv.chaosPerDivine;
    if (raw > 0 && raw < 0.05) return Math.round(raw * 10000) / 10000;
    return Math.round(raw * 100) / 100;
  };

  const minComps = input.minComps ?? 5;
  type PricedEntry = { item: CompLevelCacheItem; chaos: number };
  type BestComp = {
    level: number;
    chaos: number[];
    keptEntries: PricedEntry[];
    outliersRemoved: number;
    median: number;
    url: string;
    report: CompLevelReport;
    tag?: CompCandidateTag;
    loose?: boolean;
    labels: string[];
    params: Trade2LiveSearchParams;
  };
  let best: BestComp | null = null;
  const currentBest = (): BestComp | null => best;
  /** Copies matched by levels too thin to price from, kept as the ceiling next to a floor price. */
  const closeCopies: Array<{ level: number; url: string; divs: number[] }> = [];
  let dilutedFallbackRejected = false;

  const lockable = isTablet || isWaystone || byBase.length > 0 ? [] : itemLocks(item);
  // The player decides. If not, an item with room left is only comparable to others with that room, on its own base if enough are listed.
  const openLocks = lockable.filter(isOpenLock);
  const stages: ItemLock[][] = input.ignore
    ? [lockable.filter((l) => !input.ignore!.traits?.includes(l.id))]
    // The ladder for crafting bases looks for bare ones by itself.
    : openLocks.length > 0 && !cleanBasePlan ? [lockable, openLocks, []] : [[]];
  // What the item is worth in parts, for when the whole is not on sale. Near searches already leave parts out, and a player's own locks stay.
  const parts = input.ignore || isUnique || isWaystone || isTablet || near.length > 0
    ? []
    : partSearches(levelCandidates[0]!, byBase.length > 0 ? levelCandidates.at(-1)! : levelCandidates[Math.min(cleanBasePlan ? 1 : 2, levelCandidates.length - 1)]!, item, league, !item.fractured && (byBase.length > 0 || cleanBasePlan != null || item.rarity === "magic"));
  let strict = false;
  const crowds = new Set<CompLevelCacheEntry | null>();

  // Dedupe identical level queries (e.g. unique/crafting-base ladders can repeat params).
  // Reports are recorded in candidate order so `levels` stays deterministic under parallel waves.
  const queue: Array<{ i: number; candidate: CompLevelCandidate }> = [];
  const seen = new Set<string>();
  // Nobody lists the same full rare twice, and the first near search finds an equal one too: save the exact search.
  const skipExact = near.length > 0 && searchable >= (isJewel ? FULL_JEWEL_MODS : FULL_ITEM_MODS);
  for (const [i, candidate] of levelCandidates.entries()) {
    if (i === 0 && skipExact) continue;
    const key = JSON.stringify(candidate.params);
    if (seen.has(key)) continue;
    seen.add(key);
    queue.push({ i, candidate });
  }

  const dedupeAndSummarize = (
    entry: CompLevelCacheEntry,
  ): {
    pricedCount: number;
    chaos: number[];
    keptEntries: PricedEntry[];
    summary: ReturnType<typeof summarizeCompPrices> | null;
  } => {
    const sourceItems: CompLevelCacheItem[] =
      Array.isArray(entry.items) && entry.items.length > 0
        ? entry.items
        : entry.prices.map((p) => ({
            price: p,
            name: "",
            baseType: "",
            ilvl: null,
            quality: 0,
            sockets: 0,
            corrupted: false,
            fractured: false,
            keyRolls: [],
            indexed: null,
            account: null,
            directUrl: null,
          }));

    const pricedEntries: PricedEntry[] = [];
    for (const it of sourceItems) {
      if (!it.price) continue;
      const c = toChaos(it.price, conv);
      if (c === null) continue;
      pricedEntries.push({ item: it, chaos: c });
    }

    // Seller account deduplication: keep the cheapest listing per non-empty account name
    // so a single seller posting multiple bait listings cannot skew quartiles.
    const cheapestByAccount = new Map<string, PricedEntry>();
    const unattributed: PricedEntry[] = [];
    for (const pe of pricedEntries) {
      const acct = pe.item.account?.trim().toLowerCase();
      if (!acct) {
        unattributed.push(pe);
        continue;
      }
      const prev = cheapestByAccount.get(acct);
      if (!prev || pe.chaos < prev.chaos) {
        cheapestByAccount.set(acct, pe);
      }
    }
    const deduped = [...cheapestByAccount.values(), ...unattributed].sort((a, b) => a.chaos - b.chaos);
    if (deduped.length === 0) {
      return { pricedCount: pricedEntries.length, chaos: [], keptEntries: [], summary: null };
    }

    const chaosAll = deduped.map((d) => d.chaos);
    const summary = summarizeCompPrices(chaosAll);
    let keptEntries = deduped;
    if (deduped.length >= 4) {
      const sorted = [...chaosAll].sort((a, b) => a - b);
      const q1 = quantile(sorted, 0.25);
      const q3 = quantile(sorted, 0.75);
      const iqr = q3 - q1;
      const lo = q1 - 1.5 * iqr;
      const hi = q3 + 1.5 * iqr;
      keptEntries = deduped.filter((d) => d.chaos >= lo && d.chaos <= hi);
    }

    return {
      pricedCount: pricedEntries.length,
      chaos: chaosAll,
      keptEntries,
      summary,
    };
  };

  const toEvidenceList = (entries: PricedEntry[]): CompListingEvidence[] => {
    const nowMs = nowImpl();
    return entries.slice(0, CHEAPEST_N).map((pe) => ({
      price: pe.item.price!,
      chaosEquivalent: Math.round(pe.chaos * 100) / 100,
      divEquivalent: toDiv(pe.chaos),
      exEquivalent: toEx(pe.chaos),
      name: pe.item.name,
      baseType: pe.item.baseType,
      ilvl: pe.item.ilvl,
      quality: pe.item.quality,
      sockets: pe.item.sockets,
      corrupted: pe.item.corrupted,
      fractured: pe.item.fractured,
      keyRolls: pe.item.keyRolls,
      indexed: pe.item.indexed,
      ageLabel: formatAgeLabel(pe.item.indexed, nowMs),
      directUrl: pe.item.directUrl,
    }));
  };

  const hydrateReport = (report: CompLevelReport, entry: CompLevelCacheEntry) => {
    report.total = entry.total;
    const { pricedCount, chaos, keptEntries, summary } = dedupeAndSummarize(entry);
    report.priced = pricedCount;
    report.usable = summary?.kept ?? 0;
    return { chaos, keptEntries, summary };
  };

  const runLevel = async (
    i: number,
    candidate: CompLevelCandidate,
    report: CompLevelReport,
  ): Promise<{ i: number; candidate: CompLevelCandidate; report: CompLevelReport; entry?: CompLevelCacheEntry }> => {
    // Pushed synchronously before the first await, so wave entries land in candidate order.
    levels.push(report);
    try {
      const entry = await searchLevel(candidate.params);
      return { i, candidate, report, entry };
    } catch (err) {
      recordCompLevelError(report, err);
      return { i, candidate, report };
    }
  };

  const applyResult = (
    res: { i: number; candidate: CompLevelCandidate; report: CompLevelReport; entry?: CompLevelCacheEntry },
    recordOnly = false,
  ): { stop: boolean } => {
    const { i, candidate, report, entry } = res;
    if (!entry) {
      if (!recordOnly && (report.errorCode === "rate_limited" || (report.error && /rate limit/i.test(report.error)))) {
        return { stop: true };
      }
      return { stop: false };
    }
    if (entry.tradeUrl && !lastAttemptedUrl) lastAttemptedUrl = entry.tradeUrl;
    const { chaos, keptEntries, summary } = hydrateReport(report, entry);
    if (recordOnly) return { stop: false };
    // A few that nearly match say more than the cheapest of a crowd that hardly does.
    if (strict && (currentBest()?.report.usable ?? 0) >= MIN_USABLE && report.total > LISTED_AT_MOST) {
      crowds.add(entry);
      return { stop: true };
    }
    if (chaos.length > 0 && chaos.length < MIN_USABLE) closeCopies.push({ level: i, url: entry.tradeUrl, divs: chaos.map(toDiv) });
    const cur = currentBest();
    // Never let looser levels overwrite a tighter level that already meets MIN_USABLE.
    if (cur !== null && !strict && cur.report.usable >= MIN_USABLE && i > cur.level) {
      return { stop: true };
    }
    const isDilutedFallback =
      cur !== null &&
      cur.level <= 1 &&
      cur.report.usable >= 2 &&
      i > cur.level &&
      report.total > (cur.level === 0 && i === 1 ? 25 : 50) &&
      summary !== null &&
      summary.median < cur.median * 0.4;
    if (isDilutedFallback) {
      dilutedFallbackRejected = true;
      return { stop: true };
    }
    if (!cur || report.usable > cur.report.usable) {
      best = {
        level: i,
        chaos,
        keptEntries,
        outliersRemoved: summary?.removed ?? 0,
        median: summary?.median ?? 0,
        url: entry.tradeUrl,
        report,
        tag: candidate.tag,
        loose: candidate.loose,
        labels: candidate.labels,
        params: candidate.params,
      };
    }
    // Stop as soon as level 0 meets MIN_USABLE (preserving tighter level-0 comps), or when >= minComps.
    if (i === 0 && !strict && report.usable >= MIN_USABLE) return { stop: true };
    // Every search counts against a tight limit, and a few near copies are enough to learn from.
    // A looser search than one with a crowd only finds a bigger crowd.
    return { stop: report.usable >= (strict ? (report.total > LISTED_AT_MOST ? MIN_USABLE : ENOUGH_LOCKED) : candidate.tag === "near" ? MIN_USABLE : minComps) };
  };

  // Level 0 runs alone (highest hit probability), then remaining levels run in small
  // parallel waves so one slow /search no longer sits serially in front of the next.
  let lockedBest: { best: BestComp; locks: ItemLock[] } | null = null;
  for (const [s, stage] of stages.entries()) {
    locks = stage;
    strict = s < stages.length - 1;
    best = null;
    // Five searches in ten seconds is all the site allows. The exact search is the one that adds least after the locked ones.
    const first = near.length > 0 ? near.slice(0, 2) : levelCandidates.slice(1, 2);
    const wanted = strict ? (s === 0 ? first : first.slice(-1)) : near.length > 0 && stages.length > 1 ? first : stages.length > 1 && queue.length > 1 ? levelCandidates.slice(1) : levelCandidates;
    const todo = queue.filter((q) => wanted.includes(q.candidate) || queue.length === 1).slice(0, strict || parts.length === 0 ? undefined : Math.max(1, MAX_SEARCHES - searched.size - parts.length)).map((q) => ({ ...q, report: { level: q.i, stats: [...stage.map((l) => l.label), ...q.candidate.labels], total: 0, priced: 0, usable: 0 } as CompLevelReport }));
    let stopped = false;
    let pointer = 0;
    while (pointer < todo.length && !stopped) {
      if (pointer === 0 || strict) {
        const next = todo[pointer]!;
        stopped = applyResult(await runLevel(next.i, next.candidate, next.report)).stop;
        pointer += 1;
        continue;
      }
      const wave = todo.slice(pointer, pointer + getCompLevelConcurrency());
      pointer += wave.length;
      const results = await Promise.all(wave.map((w) => runLevel(w.i, w.candidate, w.report)));
      for (const r of results) {
        if (stopped) {
          applyResult(r, true);
          continue;
        }
        stopped = applyResult(r).stop;
      }
    }
    const found = currentBest();
    if (found && found.report.usable >= MIN_USABLE) lockedBest ??= { best: found, locks: stage };
    if (stopped) break;
  }
  // The ladder for crafting bases asks for the base and the room by itself.
  const asked: Partial<Trade2LiveSearchParams> = currentBest()?.params ?? {};
  let partDropped: ItemTrait[] | null = null;
  if (parts.length > 0 && ((lockedBest?.best ?? currentBest())?.report.usable ?? 0) < MIN_USABLE) {
    for (const { candidate, dropped } of parts) {
      locks = [];
      const level = levels.length;
      const { report, entry } = await runLevel(level, candidate, { level, stats: candidate.labels.length > 0 ? candidate.labels : [item.baseType], total: 0, priced: 0, usable: 0 });
      if (!entry) continue;
      const { chaos, keptEntries, summary } = hydrateReport(report, entry);
      if (!summary || summary.kept < MIN_USABLE || (partDropped && summary.median <= best!.median)) continue;
      best = { ...candidate, level, chaos, keptEntries, outliersRemoved: summary.removed, median: summary.median, url: entry.tradeUrl, report };
      partDropped = dropped;
    }
  }
  loosened = lockable.filter((l) => !locks.includes(l) && (l.id === "base" ? !asked.base_type : asked.open_affixes == null)).map((l) => l.id);
  const settled = lockedBest ? lockedBest.best : currentBest();
  // Say so when the price comes from listings without the rare part of this item.
  if (settled && (settled.tag === "part" || settled.tag === "base")) loosened.push(...(partDropped ?? RARE_TRAITS.filter((t) => t !== "ilvl" && TRAIT_PARAMS[t].some((p) => levelCandidates[0]!.params[p] != null && settled.params[p] == null))));
  // A few listings that meet the locks say more than many that do not.
  if (lockedBest) ({ best, locks } = lockedBest);
  // Re-widen `best` after the closure assignments above (TypeScript flow analysis does not track them).
  best = currentBest();

  let onlyWeakest = false;
  let weakest: Promise<CompLevelCacheEntry> | undefined;
  if (best?.tag === "near" && best.report.total > CROWDED) {
    const candidate = nearLevels(stats, weightOf, item, headerMetrics, league, CROWDED_LEVEL_FACTOR)[near.findIndex((c) => c.params === best!.params)]!;
    const level = levelCandidates.length;
    const { report, entry } = await runLevel(level, candidate, { level, stats: candidate.labels, total: 0, priced: 0, usable: 0 });
    const { chaos, keptEntries, summary } = entry ? hydrateReport(report, entry) : { chaos: [], keptEntries: [], summary: null };
    if (entry && summary && summary.kept >= MIN_USABLE) {
      weakest = searchLevel(best.params);
      best = { ...candidate, level, chaos, keptEntries, outliersRemoved: summary.removed, median: summary.median, url: entry.tradeUrl, report };
    } else if (!entry) {
      // The weakest of a crowd are no price at all: better to say none came back.
      onlyWeakest = true;
      best = null;
    }
  }

  // An exact-or-better match says what to stay below; slightly worse copies say what to stay above.
  if (isUnique && currentBest()?.level === 0 && uniquePick && levelCandidates[1]) {
    await searchLevel(levelCandidates[1].params).catch(() => null);
  }
  const comparedOpen = openLocks.filter((l) => !input.ignore?.traits?.includes(l.id));
  const openLines = (open: { prefix: number; suffix: number } | undefined) =>
    open ? comparedOpen.map((l) => openLine(l, l.id === "open_prefixes" ? open.prefix : l.id === "open_suffixes" ? open.suffix : open.prefix + open.suffix)) : [];
  const comparesSockets = item.sockets > 0 && !input.ignore?.traits?.includes("sockets");
  // On finished armour and weapons the quality is already in the numbers.
  const comparesQuality = !isUnique && item.quality > 20 && (item.rarity === "magic" || cleanBasePlan != null) && !input.ignore?.traits?.includes("quality");
  const seenCopies = new Map<string, { mods: readonly string[]; div: number; indexed: string | null; url: string | null }>();
  const addCopies = (entry: CompLevelCacheEntry | null) => {
    for (const it of [...(entry?.items ?? []), ...(entry?.dearer ?? [])]) {
      const chaos = toChaos(it.price, conv);
      if (chaos == null || !it.explicits) continue;
      seenCopies.set(`${it.account}|${chaos}|${it.explicits.join("|")}`, { mods: [...(it.lines ?? []), ...openLines(it.openAffixes), ...(comparesSockets ? [`Rune Sockets: ${it.sockets}`] : []), ...(comparesQuality ? [extraQuality(it.quality)] : [])], div: toDiv(chaos), indexed: it.indexed, url: it.directUrl });
    }
  };
  (await Promise.all([...searched.values()].filter((p) => p !== weakest).map((p) => p.catch(() => null)))).filter((e) => !crowds.has(e)).forEach(addCopies);
  // What sells by its base has nothing to compare modifier by modifier.
  const plainBase = byBase.length > 0 && (noLines || searchable === 0);
  if (!isWaystone && !isTablet && !plainBase && !onlyWeakest) {
    const ownLines = [...matchableLines(item).filter((l) => !ignoredKeys.has(normalizeModKey(l))), ...comparedOpen.map((l) => openLine(l, parseInt(l.label, 10))), ...(comparesSockets ? [`Rune Sockets: ${item.sockets}`] : []), ...(comparesQuality ? [extraQuality(item.quality)] : [])];
    const copies = [...seenCopies.values()];
    nearest = bracketByNearestCopies(ownLines, copies, !isUnique);
    comparison = compareListings(ownLines, copies, !isUnique);
    // Nothing on sale has everything this item has: learn from lesser ones what the missing part is worth.
    if (!isUnique) unlisted = estimateUnlisted(ownLines, copies, true, weightOf);
    fair = learnFairPrice(ownLines, copies, !isUnique, isUnique ? uniqueWeight : weightOf);
    const equals = comparison?.listings.filter((l) => l.kind === "as_good").map((l) => l.div) ?? [];
    if (fair && equals.length < MIN_USABLE) {
      const round = (n: number) => Number(Math.min(n, ...equals).toPrecision(2));
      unlisted = { lowDiv: round(fair.quickDiv), highDiv: round(fair.div), solid: true, stepUp: Math.round(fair.worth[0]!.factor * 10) / 10, learnedFrom: fair.learnedFrom };
    }
    // Without a single one that has it, what the extra quality adds is a guess.
    if (comparesQuality && !copies.some((c) => c.mods.some((l) => parseInt(l.split("Extra quality: ")[1] ?? "0", 10) > 0))) {
      unlisted = null;
      fair = null;
    }
    // A part of the item is no bargain next to it, however little it asks.
    if (partDropped) fair = null;
    if (unlisted && unlisted.highDiv > unlisted.lowDiv * MAX_RANGE) unlisted = null;
    if (input.findUnderDiv) {
      // Dearest first: within a budget the best items sit just below it, not among the cheapest.
      const loosest = isUnique ? levelCandidates[0]! : (near[1] ?? near[0] ?? levelCandidates.at(-1)!);
      const report: CompLevelReport = { level: levelCandidates.length + 1, stats: loosest.labels, total: 0, priced: 0, usable: 0 };
      const { entry = null } = await runLevel(report.level, { ...loosest, params: { ...loosest.params, max_price: `${input.findUnderDiv} div`, sort: "price_desc" } }, report);
      addCopies(entry);
      budget = { underDiv: input.findUnderDiv, total: entry?.total ?? null, url: entry?.tradeUrl ?? null, ...(report.retryAfterSec ? { retryAfterSec: report.retryAfterSec } : {}) };
      comparison = compareListings(ownLines, [...seenCopies.values()], !isUnique);
      fair = learnFairPrice(ownLines, [...seenCopies.values()], !isUnique, isUnique ? uniqueWeight : weightOf);
    }
  }

  const updateKeyModsForLevel = (chosenLabels: readonly string[], dpsFilters?: { minDps?: number; minPdps?: number; minEdps?: number }) => {
    const chosenSet = new Set(chosenLabels.map((l) => l.toLowerCase()));
    const hasDpsFilter = dpsFilters != null && (dpsFilters.minDps != null || dpsFilters.minPdps != null || dpsFilters.minEdps != null);
    keyMods = keyMods.map((km) => {
      if (km.omittedReason && km.omittedReason !== "level_limit") return km;
      if (chosenSet.has(km.label.toLowerCase())) {
        return { label: km.label, included: true, ...(km.fractured ? { fractured: true } : {}), ...(km.desecrated ? { desecrated: true } : {}) };
      }
      const coveredByDps =
        hasDpsFilter &&
        isWeaponModCoveredByDpsFilter({ label: km.label, fractured: km.fractured }, dpsFilters!);
      return {
        label: km.label,
        included: false,
        omittedReason: coveredByDps ? "covered_by_pseudo" : "level_limit",
        ...(km.fractured ? { fractured: true } : {}),
        ...(km.desecrated ? { desecrated: true } : {}),
      };
    });
  };

  if (best) {
    updateKeyModsForLevel(best.labels, {
      minDps: best.params.min_dps,
      minPdps: best.params.min_pdps,
      minEdps: best.params.min_edps,
    });
  }

  const rate = `1 div = ${Math.round(conv.chaosPerDivine * 10) / 10} chaos = ${Math.round(conv.chaosPerDivine / conv.chaosPerExalted)} ex`;
  const formatStartPrice = (c: number, currency: CompPriceResult["recommendedListCurrency"]) =>
    currency === "divine"
      ? `${toDiv(c)} div (~${Math.round(c)} chaos, ~${toEx(c)} ex at ${rate})`
      : `~${Math.max(1, Math.round(c))} chaos (~${toEx(c)} ex, ~${toDiv(c)} div at ${rate})`;

  const baseLabel = item.baseType || item.itemClass || "base";
  const ilvlNote = cleanBase.minCompIlvl ? `ilvl ${cleanBase.minCompIlvl}+, ` : "";

  // Multi-anchor for clean 2-mod fractured crafting bases: if exact 2-mod combo comps return < minComps (or 0),
  // also query the bare single-fractured base floor so we establish a concrete `fractured_floor_div` anchor.
  let fracturedFloor: NonNullable<CompPriceResult["comps"]["fracturedFloor"]> | null = null;
  let fracturedFloorChaos: number[] | null = null;
  let fracturedFloorEntries: PricedEntry[] = [];
  let fracturedFloorOutliers = 0;
  let fracturedFloorLevel: number | null = null;
  let fracturedFloorReport: CompLevelReport | null = null;
  if (cleanBasePlan?.fracturedFloorCandidate && (!best || best.report.usable < minComps)) {
    const fc = cleanBasePlan.fracturedFloorCandidate;
    const fcLevel = levelCandidates.length;
    const report: CompLevelReport = { level: fcLevel, stats: fc.labels, total: 0, priced: 0, usable: 0 };
    levels.push(report);
    try {
      const entry = await searchCompLevel(withoutIgnored(fc.params, input.ignore, item.fracturedMods ?? []), league, input.trade);
      if (entry.tradeUrl && !lastAttemptedUrl) lastAttemptedUrl = entry.tradeUrl;
      const { chaos, keptEntries, summary } = hydrateReport(report, entry);
      if (summary && summary.kept >= 1) {
        fracturedFloorChaos = chaos;
        fracturedFloorEntries = keptEntries;
        fracturedFloorOutliers = summary.removed;
        fracturedFloorLevel = fcLevel;
        fracturedFloorReport = report;
        fracturedFloor = {
          div: toDiv(summary.q1),
          chaos: { q1: summary.q1, median: summary.median, q3: summary.q3, min: summary.min, max: summary.max },
          count: summary.kept,
          mod: fc.labels[0] ?? fracturedModLines[0] ?? "fractured mod",
          url: entry.tradeUrl,
        };
      }
    } catch (err) {
      recordCompLevelError(report, err);
    }
  }

  const minRequired = best && best.level <= 1 && dilutedFallbackRejected ? 2 : MIN_USABLE;
  const hasComboComps = Boolean(best && best.report.usable >= minRequired);
  const sparseComboCount = !hasComboComps && best ? best.report.usable : 0;
  const sparseComboSummary = sparseComboCount > 0 && best ? summarizeCompPrices(best.chaos) : null;

  if (!hasComboComps && fracturedFloor && fracturedFloorChaos && fracturedFloorLevel != null && fracturedFloorReport) {
    if (fracturedFloor.count >= MIN_USABLE) {
      best = {
        level: fracturedFloorLevel,
        chaos: fracturedFloorChaos,
        keptEntries: fracturedFloorEntries,
        outliersRemoved: fracturedFloorOutliers,
        median: fracturedFloor.chaos.median,
        url: fracturedFloor.url,
        report: fracturedFloorReport,
        tag: "clean_fractured_floor",
        labels: fracturedFloorReport.stats,
        params: cleanBasePlan!.fracturedFloorCandidate!.params,
      };
    } else {
      const floorNote = `Bare single-fractured ${baseLabel} floor (${fracturedFloor.mod}, ${ilvlNote}fractured: true): ${fracturedFloor.div} div from ${fracturedFloor.count} comp(s). Never vendor or list below the bare fractured base.`;
      const floorQ1 = fracturedFloor.chaos.q1;
      const floorQ3 = fracturedFloor.chaos.q3;
      const minChaos = Math.max(heuristic.estimatedMinChaos ?? 0, floorQ1);
      const maxChaos = Math.max(heuristic.estimatedMaxChaos ?? 0, floorQ3, minChaos);
      const listCurrency: CompPriceResult["recommendedListCurrency"] = minChaos >= conv.chaosPerDivine ? "divine" : "chaos";
      const out = buildNoCompsResult({
        status: "thin_market",
        reason: `only ${sparseComboCount} exact 2-mod combo comps (bare fractured base floor anchored at ${fracturedFloor.div} div from ${fracturedFloor.count} comp(s))`,
        emptyReason: "thin_comps",
        listings: toEvidenceList(fracturedFloorEntries),
        usedLevel: fracturedFloorLevel,
        compCount: fracturedFloor.count,
        outliersRemoved: fracturedFloorOutliers,
        chaos: fracturedFloor.chaos,
        fracturedFloor,
        fracturedFloorDiv: fracturedFloor.div,
        searchUrl: fracturedFloor.url,
        extraTips: [floorNote],
        extraCaveat: floorNote,
        ...(allowHeuristicGuess
          ? {
              overrideTierBand: safeTierBandForFloor(heuristic.tierBand, fracturedFloor.div),
              overrideMinChaos: minChaos,
              overrideMaxChaos: maxChaos,
              overrideMinEx: toEx(minChaos),
              overrideMaxEx: toEx(maxChaos),
              overrideMinDiv: Math.max(heuristic.estimatedMinDiv, toDiv(minChaos)),
              overrideMaxDiv: Math.max(heuristic.estimatedMaxDiv, toDiv(maxChaos)),
              overrideListCurrency: listCurrency,
              overrideStartPrice: `${formatStartPrice(minChaos, listCurrency)}; bare fractured base floor ${fracturedFloor.div} div`,
            }
          : {}),
      });
      return out;
    }
  }

  if (!best || (!hasComboComps && best.tag !== "clean_fractured_floor")) {
    const usable = best?.report.usable ?? 0;
    if (usable >= 1 && best) {
      const thinSum = summarizeCompPrices(best.chaos);
      return buildNoCompsResult({
        status: "thin_market",
        reason: `only ${usable} usable comp(s) (need ${minRequired}+)`,
        emptyReason: "thin_comps",
        listings: toEvidenceList(best.keptEntries),
        usedLevel: best.level,
        compCount: usable,
        outliersRemoved: thinSum.removed,
        chaos: { q1: thinSum.q1, median: thinSum.median, q3: thinSum.q3, min: thinSum.min, max: thinSum.max },
        searchUrl: best.url,
      });
    }
    return buildNoCompsResult({
      status: "no_live_comps",
      reason: `only 0 usable comps (need ${minRequired}+)`,
      emptyReason: deriveEmptyReason(),
      listings: [],
      searchUrl: best?.url ?? lastAttemptedUrl ?? heuristic.tradeSearchUrl,
    });
  }

  const itemSockets = item.sockets ?? 0;
  const isSkillGemItem = Boolean(item.itemClass && /\bgems?\b/i.test(item.itemClass));
  const socketFilterDroppedNote = (target: BestComp): { tip: string; caveat: string } | null => {
    if (isSkillGemItem || isTablet || isWaystone || !(itemSockets > 0)) return null;
    const matters = isUnique || itemSockets >= 2 || isExceptionalSocketsForClass(item.itemClass ?? "", itemSockets);
    if (!matters || target.params.min_rune_sockets != null) return null;
    return {
      tip: `Socket filter dropped (${itemSockets} rune socket(s) not matched at relaxation level ${target.level}): verify ${itemSockets}-socket listings manually before pricing.`,
      caveat: `Note: ${itemSockets}-socket rune filter was dropped at relaxation level ${target.level} due to sparse listings — prices may reflect lower-socket copies.`,
    };
  };

  // Never mark < MIN_USABLE (1-2 comps) or level-3 (1-mod 55% standard fallback) as live_verified.
  const isLooseOneModFallback = best.tag === "standard" && best.loose === true;
  const uniqueKeyLabels = new Set([...(uniquePick?.variants ?? []), ...(uniquePick?.rolls ?? [])].map((s) => s.label));
  const unmatchedMods = [
    ...(best.tag === "unfractured_floor" ? ["fractured modifier"] : []),
    ...loosened.flatMap((t) => (t === "quality" ? [`${item.quality}% quality`] : t === "sockets" ? [`${item.sockets} sockets`] : t === "ilvl" ? [`item level ${item.ilvl}`] : [])),
    ...(best.tag === "near"
      ? (comparison?.listings.find((l) => l.kind === "as_good") ? [] : missingFromMost(comparison, best.chaos.map(toDiv)))
      : keyMods.filter((m) => m.omittedReason === "level_limit" && (!isUnique || uniqueKeyLabels.has(m.label))).map((m) => m.label)),
  ];
  const priceIsFloor = (best.tag === "standard" || best.tag === "unique" || best.tag === "near" || best.tag === "base" || best.tag === "part" || best.tag === "unfractured_floor") && unmatchedMods.length > 0;
  const rawSum = summarizeCompPrices(best.chaos);
  if (rawSum.kept < MIN_USABLE || isLooseOneModFallback) {
    const droppedSockets = socketFilterDroppedNote(best);
    return buildNoCompsResult({
      status: "thin_market",
      reason: isLooseOneModFallback
        ? `only loose 1-mod fallback level ${best.level} matched (${rawSum.kept} listings)`
        : `only ${rawSum.kept} usable comp(s) (need ${MIN_USABLE}+)`,
      emptyReason: "thin_comps",
      listings: toEvidenceList(best.keptEntries),
      usedLevel: best.level,
      compCount: rawSum.kept,
      outliersRemoved: rawSum.removed,
      chaos: { q1: rawSum.q1, median: rawSum.median, q3: rawSum.q3, min: rawSum.min, max: rawSum.max },
      searchUrl: best.url,
      ...(droppedSockets ? { extraTips: [droppedSockets.tip], extraCaveat: droppedSockets.caveat } : {}),
    });
  }
  const floorChaosMin = fracturedFloor?.chaos.q1 ?? null;
  const clampedMinChaos = floorChaosMin != null ? Math.max(rawSum.q1, floorChaosMin) : rawSum.q1;
  const clampedMedianChaos = floorChaosMin != null ? Math.max(rawSum.median, floorChaosMin) : rawSum.median;
  const clampedMaxChaos = Math.max(rawSum.q3, clampedMinChaos);
  const sum = {
    ...rawSum,
    q1: clampedMinChaos,
    median: clampedMedianChaos,
    q3: clampedMaxChaos,
  };
  const floorRaisedPrice = floorChaosMin != null && rawSum.q1 < floorChaosMin;
  const listCurrency: CompPriceResult["recommendedListCurrency"] = sum.median >= conv.chaosPerDivine ? "divine" : "chaos";
  const confidence: CompPriceResult["confidence"] =
    best.tag === "clean_fractured_floor"
      ? sum.kept >= minComps
        ? "medium"
        : "low"
      : best.level === 0 && sum.kept >= 8
        ? "high"
        : sum.kept >= minComps
          ? "medium"
          : "low";
  const start = formatStartPrice(sum.median, listCurrency);

  let caveat = `Priced from ${sum.kept} live Trade2 comps (cheapest cluster up to ${CHEAPEST_N}, seller-deduplicated, outliers removed${sum.removed ? `: ${sum.removed}` : ""}; relaxation level ${best.level}). Quartiles of asking prices, not sale prices. The zero-comp heuristic estimate is in heuristicEstimate.`;
  const sellingTips = [...heuristic.sellingTips];
  if (best.tag === "clean_magic_base_proxy") {
    caveat = `Clean crafting base (${cleanBase.totalExplicitMods}-mod Rare, ${cleanBase.openAffixes} open affixes): priced from ${sum.kept} clean Magic crafting-base comps on ${baseLabel} (${ilvlNote}uncorrupted, unfractured; outliers removed${sum.removed ? `: ${sum.removed}` : ""}) because too few clean open-affix Rare comps were listed. Magic bases can command a slight premium over a 1–2 mod Rare when Magic-to-Rare Essences apply; do not price against bricked 6-mod Rares. Quartiles of asking prices, not sale prices.`;
    sellingTips.unshift(
      `Clean ${cleanBase.totalExplicitMods}-mod Rare crafting base priced against clean Magic crafting-base comps on ${baseLabel}: Magic bases can command a slight premium when Magic-to-Rare Essences apply, so consider listing slightly below Magic floor or walking down from comp median.`,
    );
  } else if (best.tag === "clean_fractured_floor" && fracturedFloor) {
    const comboNote = sparseComboSummary
      ? `Only ${sparseComboCount} exact 2-mod combo listing(s) observed (${toDiv(sparseComboSummary.min)}–${toDiv(sparseComboSummary.max)} div). `
      : "0 exact 2-mod combo comps returned. ";
    caveat = `Clean 2-mod fractured crafting base (${cleanBase.openAffixes} open affixes): ${comboNote}Anchored to the bare single-fractured ${baseLabel} floor (${fracturedFloor.mod}, ${ilvlNote}uncorrupted, fractured: true): ${fracturedFloor.div} div from ${fracturedFloor.count} live comps (outliers removed${sum.removed ? `: ${sum.removed}` : ""}). Price at or above the bare fractured base floor; combo pairing carries crafting upside. Quartiles of asking prices, not sale prices.`;
    sellingTips.unshift(
      `Clean 2-mod fractured base anchored to bare single-fractured ${baseLabel} floor (${fracturedFloor.div} div from ${fracturedFloor.count} comps on ${fracturedFloor.mod}): never vendor or list below the bare fractured base; price above ${fracturedFloor.div} div for the paired T1/T2 mod.`,
    );
  } else if (best.tag === "clean_rare_base" || best.tag === "clean_magic_base" || best.tag === "clean_fractured_base") {
    const kind =
      best.tag === "clean_fractured_base"
        ? "fractured crafting-base"
        : best.tag === "clean_magic_base"
          ? "Magic crafting-base"
          : "clean open-affix Rare crafting-base";
    caveat = `Clean crafting base (${cleanBase.totalExplicitMods}-mod ${item.rarity}, ${cleanBase.openAffixes} open affixes): priced from ${sum.kept} live ${kind} comps on ${baseLabel} (${ilvlNote}uncorrupted, ${item.fractured ? "fractured" : "unfractured"}; outliers removed${sum.removed ? `: ${sum.removed}` : ""}; relaxation level ${best.level}). Quartiles of asking prices, not sale prices.`;
    if (fracturedFloor) {
      const clampNote = floorRaisedPrice
        ? ` Combo floor clamped up to the bare single-fractured base floor (${fracturedFloor.div} div).`
        : "";
      caveat += ` Bare single-fractured ${baseLabel} floor (${fracturedFloor.mod}, ${ilvlNote}fractured: true): ${fracturedFloor.div} div (${fracturedFloor.count} comps).${clampNote}`;
      sellingTips.unshift(
        `Bare single-fractured ${baseLabel} floor is ${fracturedFloor.div} div (${fracturedFloor.count} comps on ${fracturedFloor.mod}) — do not list below the bare fractured base floor.${floorRaisedPrice ? " Estimate floor was raised to match it." : ""}`,
      );
    }
  }

  const closest = priceIsFloor ? closeCopies.find((c) => c.level < best!.level) : undefined;
  if (closest) {
    sellingTips.unshift(`Closest copies on sale (${closest.divs.length}) ask ${closest.divs.join(" and ")} div: ${closest.url}`);
  }
  if (priceIsFloor) {
    caveat += ` This is a floor: the comps were not required to have ${unmatchedMods.join("; ")}.`;
    sellingTips.unshift(`Worth at least this much. Comps are missing: ${unmatchedMods.join("; ")}. Start above the range and walk down.`);
  }

  const droppedSockets = socketFilterDroppedNote(best);
  if (droppedSockets) {
    sellingTips.unshift(droppedSockets.tip);
    caveat += ` ${droppedSockets.caveat}`;
  }

  if (desecratedInfo?.hasUnrevealedDesecrated) {
    const unrevealedNote = formatUnrevealedDesecratedNote(desecratedInfo.unrevealedLines);
    sellingTips.unshift(unrevealedNote.tip);
    caveat += ` ${unrevealedNote.caveat}`;
  }

  const tierBand = fracturedFloor ? safeTierBandForFloor(heuristic.tierBand, fracturedFloor.div) : heuristic.tierBand;

  // Calibration feedback: ONLY record for live_verified level 0-1 comps with >= 5 unique sellers.
  const uniqueSellers = new Set(
    best.keptEntries
      .map((pe) => pe.item.account?.trim().toLowerCase())
      .filter((a): a is string => Boolean(a)),
  );
  const liveQ1Div = toDiv(sum.q1);
  const liveQ3Div = toDiv(sum.q3);
  const liveMidDiv = (liveQ1Div + liveQ3Div) / 2;
  const heuristicMidDiv = (heuristic.estimatedMinDiv + heuristic.estimatedMaxDiv) / 2;
  if (best.level <= 1 && uniqueSellers.size >= 5 && liveMidDiv > 0 && heuristicMidDiv > 0) {
    recordLiveCalibrationObservation({
      itemClass: item.itemClass,
      baseType: item.baseType,
      ilvl: item.ilvl,
      calibrationRatio: liveMidDiv / heuristicMidDiv,
    });
  }

  const finalResult: CompPriceResult = {
    ...heuristic,
    tierBand,
    sellingTips,
    pricingMethod: "live_comps",
    priceStatus: "live_verified",
    priceSource: "live_comps",
    zeroCompFallback: false,
    confidence,
    keyMods,
    ...(priceIsFloor ? { priceIsFloor, unmatchedMods } : {}),
    ...(nearest ? { nearest } : {}),
    ...(unlisted ? { unlisted } : {}),
    ...(comparison ? { comparison } : {}),
    ...(fair ? { fair } : {}),
    ...(budget ? { budget } : {}),
    ...(loosened.length > 0 ? { loosened } : {}),
    ...(partDropped ? { fromParts: true } : {}),
    ...(closest ? { closestCopies: { askingDiv: closest.divs, url: closest.url } } : {}),
    estimatedMinEx: toEx(sum.q1),
    estimatedMaxEx: toEx(sum.q3),
    estimatedMinDiv: toDiv(sum.q1),
    estimatedMaxDiv: toDiv(sum.q3),
    estimatedMinChaos: sum.q1,
    estimatedMaxChaos: sum.q3,
    divineInExalted: Math.round(conv.chaosPerDivine / conv.chaosPerExalted),
    chaosPerDivine: conv.chaosPerDivine,
    rateSource: suppliedRates ? "input" : "live_exchange",
    recommendedListCurrency: listCurrency,
    recommendedStartPrice: `${start}; comp range ${sum.q1}-${sum.q3} chaos`,
    tradeSearchUrl: best.url,
    compSearchUrl: best.url,
    ...(fracturedFloor ? { fractured_floor_div: fracturedFloor.div } : {}),
    caveat,
    comps: {
      levels,
      usedLevel: best.level,
      count: sum.kept,
      outliersRemoved: sum.removed,
      chaos: { q1: sum.q1, median: sum.median, q3: sum.q3, min: sum.min, max: sum.max },
      rates: ratesView(rates),
      listings: toEvidenceList(best.keptEntries),
      ...(fracturedFloor ? { fracturedFloor } : {}),
    },
    heuristicEstimate: { minEx: heuristic.estimatedMinEx, maxEx: heuristic.estimatedMaxEx, minDiv: heuristic.estimatedMinDiv, maxDiv: heuristic.estimatedMaxDiv, tierBand: heuristic.tierBand },
  };

  if (!bypassResultCache) {
    lruSet(compResultLru, resultCacheKey, { expiresAt: nowImpl() + COMP_RESULT_LRU_TTL_MS, result: finalResult }, COMP_RESULT_LRU_MAX_ENTRIES);
  }

  return finalResult;
}
