import { TOP_BUILD_COUNT, TOP_BUILD_GEAR } from "../data/topBuildGear-1.0.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { basename, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NoEngineError, runWhatIf } from "../character/whatif.js";
import { adviseMidCraft, type ClassifiedModEntry, type MidCraftResultWithClassifiedMods } from "../crafting/midcraft.js";
import { buildItemRecipe, recipeBase, type ItemRecipe, type RecipeBase } from "../crafting/itemRecipe.js";
import { MAX_ITEM_TEXT_BYTES, parsePoe2Item, type ParsedPoe2ItemWithCatalyst } from "../crafting/parser.js";
import { resolveBundledModPool } from "../data/pools.js";
import { loadLiveCalibrationProfile, recordLiveCalibrationObservation } from "../economy/calibration.js";
import { ITEM_TRAITS, itemLocks, matchableLines, priceItemWithComps, type CompIgnore, type CompPriceResult, type ItemTrait } from "../economy/compPricing.js";
import { isTabletItem, isWaystoneItem } from "../economy/endgamePricing.js";
import { pricePoe2Item, type LeaguePricingStage, type PricingCalibrationProfile, type ZeroCompPriceEstimate } from "../economy/pricing.js";
import { EXILE_MCP_VERSION, fetchLiveCraftPrices } from "../mcp/server.js";
import { engineStatus } from "../pob/engine.js";
import { listLocalPobBuilds, readLocalPobBuild, type LocalPobBuildEntry } from "../pob/localDiscovery.js";
import { simulateMapClear, type MapClearResult } from "../pob/mapClear.js";
import { parsePobBuild, type ParsedPobBuild } from "../pob/parser.js";
import { fetchCurrencyIcons, fetchExchangeRates, fetchMarkPrices, type ExchangeRates } from "../trade/exchange.js";
import { searchTrade2, type Trade2ItemPrice } from "../trade/search.js";
import { DEFAULT_POE2_LEAGUE } from "../trade/url.js";
import type { ModPoolSpec } from "../types.js";
import { AiAdvisor, type AiAdvisorConfig, type AiVerdict, type McpSamplingBridgeFn } from "./aiAdvisor.js";
import {
  applyClientLogEvent,
  createClientLogTailer,
  createInitialClientLogState,
  findExistingClientLogPath,
  getDefaultClientLogPaths,
  type ClientLogEvent,
  type ClientLogState,
  type ClientLogTailer,
} from "./clientLog.js";
import { StashWatcher, type StashSnapshotStatus } from "./stashWatcher.js";

export const DEFAULT_OVERLAY_HOST = "127.0.0.1";
export const DEFAULT_OVERLAY_PORT = 4320;
export const MAX_OVERLAY_BODY_BYTES = 64 * 1024; // 64 KiB cap

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const EXCHANGE_RATE_CACHE_TTL_MS = 5 * 60_000;
const MAX_SESSION_REPORTS = 200;

export type OverlayInspectSource = "clipboard" | "manual" | "ocr";

export interface SessionReportEntry {
  id: string;
  type: "sale" | "craft";
  timestamp: string;
  outcome?: "hit" | "missed";
  soldForText?: string;
  soldDiv?: number | null;
  soldEx?: number | null;
  soldChaos?: number | null;
  itemName?: string | null;
  baseType?: string | null;
  itemClass?: string | null;
  ilvl?: number | null;
  note?: string | null;
  calibrated?: boolean;
}

export interface OverlayServerOptions {
  port?: number;
  host?: string;
  clientLogPath?: string | null;
  buildPath?: string;
  htmlPath?: string;
  league?: string;
  leagueStage?: LeaguePricingStage;
  pollIntervalMs?: number;
  watchClientLog?: boolean;
  /** Test seams for `/api/craft`. */
  fetchCraftPricesFn?: (league: string) => Promise<{ prices?: Record<string, number> }>;
  searchBaseFn?: (base: RecipeBase, league: string) => Promise<{ prices: Array<Trade2ItemPrice | null>; tradeUrl: string | null }>;
  /** `local` (default): loopback only. `gfn`: GeForce NOW Steam-Overlay browser via tunnel; token auth required. */
  mode?: "local" | "gfn";
  /** Shared secret. In `gfn` mode a 32-byte hex token is generated when omitted. */
  authToken?: string;
  /** Optional MCP Sampling callback bridge for the AI advisor sidecar. */
  samplingBridge?: McpSamplingBridgeFn;
  /** Optional pre-configured AI advisor instance (useful for testing). */
  aiAdvisor?: AiAdvisor;
  /** Optional pre-configured stash watcher instance (useful for testing). */
  stashWatcher?: StashWatcher;
  /** Optional custom exchange-rate loader (defaults to live Trade2 Currency Exchange outside Vitest). */
  fetchExchangeRatesFn?: (league: string) => Promise<ExchangeRates>;
}

export interface OverlaySlotsSummary {
  openPrefixes: number;
  openSuffixes: number;
  rareOpenPrefixes: number;
  rareOpenSuffixes: number;
  usedPrefixes: number;
  usedSuffixes: number;
  maxPrefixes: number;
  maxSuffixes: number;
  classifiedMods: Array<ClassifiedModEntry | {
    line: string;
    side: "prefix" | "suffix" | null;
    tier: number | null;
    ilvl: number | null;
    is_keeper: boolean;
    fractured: boolean;
    desecrated: boolean;
  }>;
  whittlingTarget: { line: string; ilvl: number; side: "prefix" | "suffix"; is_keeper: boolean } | null;
}

export interface OverlayRingComparisonSlot {
  slot: "Ring 1" | "Ring 2";
  equippedItem: { name: string; base: string; rarity: string } | null;
  dpsPct: number | null;
  ehpPct: number | null;
  available: boolean;
  note?: string;
}

export interface OverlayPobCompareResult {
  available: boolean;
  mode: string;
  slot: string | null;
  buildName: string;
  equippedItem: { name: string; base: string; rarity: string } | null;
  dps?: {
    mainSkill: string | null;
    before: number | null;
    after: number | null;
    delta: number | null;
    pct: number | null;
  };
  ehp?: {
    before: number | null;
    after: number | null;
    delta: number | null;
    pct: number | null;
  };
  life?: {
    before: number | null;
    after: number | null;
    delta: number | null;
    pct: number | null;
  };
  energyShield?: {
    before: number | null;
    after: number | null;
    delta: number | null;
    pct: number | null;
  };
  ringComparison?: {
    ring1: OverlayRingComparisonSlot;
    ring2: OverlayRingComparisonSlot;
    recommendedSlot: "Ring 1" | "Ring 2";
  };
  warnings?: string[];
  note?: string;
}

export interface OverlayInspectRequest {
  rawText: string;
  targets?: string[];
  slot?: string;
  liveComps?: boolean;
  /** What similar listings need not match. */
  ignore?: CompIgnore;
  /** Also looks for the best similar items within this budget. */
  findUnderDiv?: number;
  league?: string;
  leagueStage?: LeaguePricingStage;
  buildPath?: string;
  broadcast?: boolean;
  source?: OverlayInspectSource;
}

export interface OverlayInspectResponse {
  ok: true;
  inspectedAt: string;
  source: OverlayInspectSource;
  item: ParsedPoe2ItemWithCatalyst;
  isTablet: boolean;
  isWaystone: boolean;
  resolvedPool: string | null;
  slots: OverlaySlotsSummary;
  price: ZeroCompPriceEstimate;
  liveComps?: CompPriceResult | null;
  /** What the price search matches, and which of it the player ignored. */
  match: { traits: Array<{ id: ItemTrait; label: string }>; lines: string[]; ignored: CompIgnore; loosened?: ItemTrait[] };
  midcraft: MidCraftResultWithClassifiedMods | null;
  pobCompare: OverlayPobCompareResult | null;
  mapClear: MapClearResult | null;
  /** How many of the top builds wear this unique. */
  topBuilds?: { worn: number; of: number };
  exchangeRates?: Pick<ExchangeRates, "chaosPerDivine" | "chaosPerExalted" | "exaltedPerDivine" | "source"> | null;
  aiAdvice?: AiVerdict | null;
  warnings: string[];
}

export interface LoadedOverlayBuild {
  name: string;
  path: string;
  xml: string;
  parsed: ParsedPobBuild;
  autoMatched?: boolean;
}

export interface RunningOverlayServer {
  server: http.Server;
  host: string;
  port: number;
  url: string;
  mode: "local" | "gfn";
  /** Only set when a token is configured. Print locally only; never send to telemetry. */
  authToken?: string;
  /** Tokenized URL to pin in the Steam Overlay browser (gfn mode). */
  accessUrl?: string;
  close(): Promise<void>;
}

class BodyTooLargeError extends Error {
  constructor() {
    super(`Request body exceeds ${MAX_OVERLAY_BODY_BYTES} byte limit (64 KB)`);
    this.name = "BodyTooLargeError";
  }
}

class BadRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BadRequestError";
  }
}

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

function assertLoopbackHost(host: string): string {
  const normalized = host.trim();
  if (!isLoopbackHost(normalized)) {
    throw new Error(
      `Refusing to bind overlay server on non-loopback host "${normalized}". Only loopback hosts (127.0.0.1, localhost, ::1) are allowed.`,
    );
  }
  return normalized;
}

function assertAllowedHost(host: string, mode: "local" | "gfn", authToken: string | undefined): string {
  const normalized = host.trim();
  if (mode === "gfn" && authToken && authToken.length > 0) return normalized;
  return assertLoopbackHost(normalized);
}

function tokenMatches(expected: string, provided: string | null | undefined): boolean {
  if (!provided) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function extractToken(req: IncomingMessage, urlObj: URL): string | null {
  const header = req.headers.authorization;
  if (typeof header === "string") {
    const m = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (m) return m[1]!.trim();
  }
  return urlObj.searchParams.get("token");
}

function resolveHtmlPath(explicitPath?: string): string {
  if (explicitPath?.trim()) return explicitPath.trim();
  const candidates = [
    fileURLToPath(new URL("../../apps/overlay/index.html", import.meta.url)),
    resolve(process.cwd(), "apps/overlay/index.html"),
  ];

  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return candidates[0]!;
}

function setSecurityHeaders(req: IncomingMessage, res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
  const origin = req.headers.origin;
  if (typeof origin === "string" && /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  }
}

class UnsupportedMediaTypeError extends Error {
  constructor(message = "Content-Type must be application/json") {
    super(message);
  }
}

function isLoopbackOriginHeader(origin: string): boolean {
  try {
    const u = new URL(origin);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    return LOOPBACK_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function assertJsonContentType(req: IncomingMessage): void {
  const ct = req.headers["content-type"];
  if (typeof ct !== "string" || !/^application\/json(?:\s*;|$)/i.test(ct.trim())) {
    throw new UnsupportedMediaTypeError("Content-Type must be application/json");
  }
}

function sendJson(req: IncomingMessage, res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent || res.writableEnded) return;
  setSecurityHeaders(req, res);
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body, "utf8"),
  });
  res.end(body);
}

function readJsonBodyWithCap(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolvePromise, rejectPromise) => {
    const contentLengthHeader = req.headers["content-length"];
    if (typeof contentLengthHeader === "string") {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > MAX_OVERLAY_BODY_BYTES) {
        req.resume();
        rejectPromise(new BodyTooLargeError());
        return;
      }
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      rejectPromise(err);
    };

    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.length;
      if (totalBytes > MAX_OVERLAY_BODY_BYTES) {
        req.pause();
        fail(new BodyTooLargeError());
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks, totalBytes).toString("utf8").trim();
      if (!raw) {
        rejectPromise(new BadRequestError("Request body must not be empty"));
        return;
      }
      try {
        resolvePromise(JSON.parse(raw));
      } catch {
        rejectPromise(new BadRequestError("Invalid JSON request body"));
      }
    });

    req.on("error", (err) => {
      fail(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

function loadBuildFromPath(buildPath: string, autoMatched = false): LoadedOverlayBuild {
  const loaded = readLocalPobBuild(buildPath);
  const parsed = parsePobBuild(loaded.xml);
  return {
    name: loaded.name || basename(loaded.path),
    path: loaded.path,
    xml: loaded.xml,
    parsed,
    ...(autoMatched ? { autoMatched: true } : {}),
  };
}

/**
 * Attempts to auto-match a local PoB2 build `.xml` from `Client.txt` character name, ascendancy, and level.
 * Purely read-only lookup; returns `null` when no strong match exists.
 */
export function matchLocalBuildForCharacter(
  character: string | null,
  ascendancy: string | null,
  level: number | null,
  builds?: LocalPobBuildEntry[],
): LoadedOverlayBuild | null {
  if (!character || !character.trim()) return null;
  let candidates: LocalPobBuildEntry[];
  try {
    candidates = builds ?? listLocalPobBuilds().slice(0, 30);
  } catch {
    return null;
  }
  if (candidates.length === 0) return null;

  const charLower = character.trim().toLowerCase();
  const ascLower = ascendancy?.trim().toLowerCase() || "";
  let bestScore = 0;
  let bestEntry: LocalPobBuildEntry | null = null;

  for (const entry of candidates) {
    const nameLower = entry.name.toLowerCase();
    let score = 0;
    if (nameLower === charLower) score += 100;
    else if (nameLower.includes(charLower)) score += 60;
    if (ascLower && nameLower.includes(ascLower)) score += 20;
    if (typeof level === "number" && nameLower.includes(String(level))) score += 10;
    if (score > bestScore) {
      bestScore = score;
      bestEntry = entry;
    }
  }

  if (!bestEntry || bestScore < 60) return null;
  try {
    return loadBuildFromPath(bestEntry.path, true);
  } catch {
    return null;
  }
}

/** The class label is unambiguous, unlike base names ("Ring Mail", "Harvester"), so it is checked first. */
const SLOT_BY_ITEM_CLASS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^boots?$/, "Boots"],
  [/^helmets?$/, "Helmet"],
  [/^gloves?$/, "Gloves"],
  [/^body armours?$/, "Body Armour"],
  [/^belts?$/, "Belt"],
  [/^amulets?$/, "Amulet"],
  [/^rings?$/, "Ring 1"],
  [/^(?:shields?|bucklers?|foci|focus|quivers?)$/, "Weapon 2"],
];

export function inferPobSlotFromItem(item: ParsedPoe2ItemWithCatalyst): string | null {
  const cls = (item.itemClass ?? "").toLowerCase();
  const base = (item.baseType ?? "").toLowerCase();
  const text = `${cls} ${base}`;

  const byClass = SLOT_BY_ITEM_CLASS.find(([re]) => re.test(cls));
  if (byClass) return byClass[1];
  if (/\btablet\b|\bwaystone\b/.test(text)) return null;
  if (/\bboot|greave|sandal|slipper|sabaton\b/.test(text)) return "Boots";
  if (/\bhelmet|helm|tiara|circlet|crown|hood|mask|cap\b/.test(text)) return "Helmet";
  if (/\bglove|gauntlet|mitt|bracer|wrap\b/.test(text)) return "Gloves";
  if (/\bbody\s*armour|vest|coat|robe|regalia|raiment|jacket|cuirass|garb|armour\b/.test(text)) {
    return "Body Armour";
  }
  if (/\b(?:belt|sash)s?\b/.test(text)) return "Belt";
  if (/\bamulet\b/.test(text)) return "Amulet";
  if (/\bring\b/.test(text)) return "Ring 1";
  if (/\b(?:shield|targe|buckler|focus|foci|quiver)s?\b/.test(text)) return "Weapon 2";
  if (/\b(?:bow|crossbow|wand|sceptre|staff|quarterstaff|spear|sword|axe|mace|claw|dagger|flail|trap|talisman)s?\b|\b(?:quarter)?staves\b/.test(text)) {
    return "Weapon 1";
  }
  return null;
}

function isRingItem(item: ParsedPoe2ItemWithCatalyst): boolean {
  return /\bring\b/i.test(`${item.itemClass ?? ""} ${item.baseType ?? ""}`);
}

export function computeFallbackSlots(item: ParsedPoe2ItemWithCatalyst): OverlaySlotsSummary {
  const tablet = isTabletItem(item);
  const isGear = tablet || item.rarity === "normal" || item.rarity === "magic" || item.rarity === "rare";
  // Precursor Tablets in PoE2 1.0 are capped at 2P/2S (not 3P/3S).
  const rareMax = tablet ? 2 : isGear ? 3 : 0;
  const maxPrefixes = tablet ? 2 : item.rarity === "magic" ? 1 : isGear ? 3 : 0;
  const maxSuffixes = tablet ? 2 : item.rarity === "magic" ? 1 : isGear ? 3 : 0;
  const allLines = [...item.explicits, ...item.desecrated];
  const fracturedSet = new Set((item.fracturedMods ?? []).map((m) => m.toLowerCase()));
  const desecratedSet = new Set(item.desecrated.map((m) => m.toLowerCase()));

  let usedPrefixes = 0;
  let usedSuffixes = 0;
  const classifiedMods = allLines.map((line) => {
    const hint = item.affixHints?.[line];
    const side = hint?.side ?? null;
    if (side === "prefix") usedPrefixes++;
    else if (side === "suffix") usedSuffixes++;
    return {
      line,
      side,
      tier: hint?.tier ?? null,
      ilvl: null,
      is_keeper: fracturedSet.has(line.toLowerCase()),
      fractured: fracturedSet.has(line.toLowerCase()),
      desecrated: desecratedSet.has(line.toLowerCase()),
    };
  });

  const openPrefixes = Math.max(0, maxPrefixes - usedPrefixes);
  const openSuffixes = Math.max(0, maxSuffixes - usedSuffixes);

  return {
    openPrefixes,
    openSuffixes,
    rareOpenPrefixes: Math.max(0, rareMax - usedPrefixes),
    rareOpenSuffixes: Math.max(0, rareMax - usedSuffixes),
    usedPrefixes,
    usedSuffixes,
    maxPrefixes,
    maxSuffixes,
    classifiedMods,
    whittlingTarget: null,
  };
}

function slotsFromMidCraft(
  item: ParsedPoe2ItemWithCatalyst,
  pool: ModPoolSpec,
  mid: MidCraftResultWithClassifiedMods,
): OverlaySlotsSummary {
  const tablet = isTabletItem(item);
  const poolMaxP = tablet ? 2 : (pool.maxPrefixes ?? 3);
  const poolMaxS = tablet ? 2 : (pool.maxSuffixes ?? 3);
  const maxPrefixes = tablet ? 2 : item.rarity === "magic" ? 1 : poolMaxP;
  const maxSuffixes = tablet ? 2 : item.rarity === "magic" ? 1 : poolMaxS;
  const usedPrefixes = Math.max(0, maxPrefixes - mid.open_prefixes);
  const usedSuffixes = Math.max(0, maxSuffixes - mid.open_suffixes);

  return {
    openPrefixes: Math.max(0, maxPrefixes - usedPrefixes),
    openSuffixes: Math.max(0, maxSuffixes - usedSuffixes),
    rareOpenPrefixes: Math.max(0, poolMaxP - usedPrefixes),
    rareOpenSuffixes: Math.max(0, poolMaxS - usedSuffixes),
    usedPrefixes,
    usedSuffixes,
    maxPrefixes,
    maxSuffixes,
    classifiedMods: mid.classified_mods,
    whittlingTarget: mid.whittling_target ?? null,
  };
}

async function computeSingleSlotComparison(
  rawText: string,
  build: LoadedOverlayBuild,
  targetSlot: string,
  engineMode: string,
): Promise<OverlayPobCompareResult> {
  const equipped = build.parsed.items.find((it) => it.slot.toLowerCase() === targetSlot.toLowerCase()) ?? null;
  const equippedSummary = equipped
    ? { name: equipped.name, base: equipped.base, rarity: equipped.rarity }
    : null;

  if (engineMode === "none") {
    return {
      available: false,
      mode: "none",
      slot: targetSlot,
      buildName: build.name,
      equippedItem: equippedSummary,
      note: "PoB2 calculation engine not configured; showing equipped slot metadata only.",
    };
  }

  try {
    const report = await runWhatIf(build.xml, [{ type: "equip_item", slot: targetSlot, item_text: rawText }]);
    return {
      available: true,
      mode: report.engine,
      slot: targetSlot,
      buildName: build.name,
      equippedItem: equippedSummary,
      dps: {
        mainSkill: report.dps.main_skill.skill ?? null,
        before: report.dps.main_skill.before,
        after: report.dps.main_skill.after,
        delta: report.dps.main_skill.delta,
        pct: report.dps.main_skill.pct,
      },
      ehp: report.defence.TotalEHP,
      life: report.defence.Life,
      energyShield: report.defence.EnergyShield,
      warnings: report.warnings,
    };
  } catch (err) {
    if (err instanceof NoEngineError) {
      return {
        available: false,
        mode: "none",
        slot: targetSlot,
        buildName: build.name,
        equippedItem: equippedSummary,
        note: err.message,
      };
    }
    return {
      available: false,
      mode: engineMode,
      slot: targetSlot,
      buildName: build.name,
      equippedItem: equippedSummary,
      note: err instanceof Error ? err.message : String(err),
    };
  }
}

async function computePobComparison(
  item: ParsedPoe2ItemWithCatalyst,
  rawText: string,
  build: LoadedOverlayBuild,
  explicitSlot?: string,
): Promise<OverlayPobCompareResult> {
  const targetSlot = explicitSlot?.trim() || inferPobSlotFromItem(item);
  if (!targetSlot) {
    return {
      available: false,
      mode: "none",
      slot: null,
      buildName: build.name,
      equippedItem: null,
      note: "Could not infer PoB2 equipment slot from this item.",
    };
  }

  const status = await engineStatus();

  // Compare BOTH Ring 1 and Ring 2 when no explicit ring slot is specified.
  if (!explicitSlot?.trim() && isRingItem(item)) {
    const [r1, r2] = await Promise.all([
      computeSingleSlotComparison(rawText, build, "Ring 1", status.mode),
      computeSingleSlotComparison(rawText, build, "Ring 2", status.mode),
    ]);
    const dps1 = r1.dps?.pct ?? Number.NEGATIVE_INFINITY;
    const dps2 = r2.dps?.pct ?? Number.NEGATIVE_INFINITY;
    const ehp1 = r1.ehp?.pct ?? 0;
    const ehp2 = r2.ehp?.pct ?? 0;
    const pickRing2 = dps2 > dps1 || (dps2 === dps1 && ehp2 > ehp1);
    const recommendedSlot: "Ring 1" | "Ring 2" = pickRing2 ? "Ring 2" : "Ring 1";
    const chosen = pickRing2 ? r2 : r1;
    return {
      ...chosen,
      ringComparison: {
        ring1: {
          slot: "Ring 1",
          equippedItem: r1.equippedItem,
          dpsPct: r1.dps?.pct ?? null,
          ehpPct: r1.ehp?.pct ?? null,
          available: r1.available,
          ...(r1.note ? { note: r1.note } : {}),
        },
        ring2: {
          slot: "Ring 2",
          equippedItem: r2.equippedItem,
          dpsPct: r2.dps?.pct ?? null,
          ehpPct: r2.ehp?.pct ?? null,
          available: r2.available,
          ...(r2.note ? { note: r2.note } : {}),
        },
        recommendedSlot,
      },
    };
  }

  return computeSingleSlotComparison(rawText, build, targetSlot, status.mode);
}

/** The parts of an item, apart from its modifiers, that a search filters by. */
function matchTraits(item: ParsedPoe2ItemWithCatalyst): Array<{ id: ItemTrait; label: string }> {
  return [
    ...itemLocks(item),
    ...(item.sockets > 0 ? [{ id: "sockets" as const, label: `${item.sockets} socket${item.sockets === 1 ? "" : "s"}` }] : []),
    { id: "corruption", label: item.corrupted ? "Corrupted" : "Not corrupted" },
    ...(item.quality > 20 ? [{ id: "quality" as const, label: `${item.quality}% quality` }] : []),
    ...(item.rarity !== "unique" && item.ilvl > 3 ? [{ id: "ilvl" as const, label: "Item level" }] : []),
  ];
}

function readIgnore(value: unknown): CompIgnore | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { traits, lines } = value as Record<string, unknown>;
  return {
    traits: ITEM_TRAITS.filter((t) => Array.isArray(traits) && traits.includes(t)),
    lines: Array.isArray(lines) ? lines.filter((l): l is string => typeof l === "string").slice(0, 40) : [],
  };
}

export async function inspectOverlayItem(
  reqBody: OverlayInspectRequest,
  context: {
    defaultLeague?: string;
    defaultLeagueStage?: LeaguePricingStage;
    loadedBuild?: LoadedOverlayBuild | null;
    exchangeRates?: ExchangeRates | null;
    calibration?: PricingCalibrationProfile;
  } = {},
): Promise<OverlayInspectResponse> {
  const rawText = reqBody.rawText;
  const source: OverlayInspectSource =
    reqBody.source === "ocr" || reqBody.source === "manual" ? reqBody.source : "clipboard";
  const targets = Array.isArray(reqBody.targets)
    ? reqBody.targets.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim())
    : [];
  const warnings: string[] = [];

  const item = parsePoe2Item(rawText);
  const tablet = isTabletItem(item);
  const waystone = isWaystoneItem(item);
  const pool =
    (item.baseType ? resolveBundledModPool(item.baseType) : null) ??
    (item.itemClass ? resolveBundledModPool(item.itemClass) : null);

  const league = reqBody.league?.trim() || context.defaultLeague;
  const leagueStage = reqBody.leagueStage ?? context.defaultLeagueStage;
  const rates = context.exchangeRates ?? null;
  const calibration = context.calibration ?? loadLiveCalibrationProfile();

  const price = pricePoe2Item({
    item_text: rawText,
    pool,
    league,
    league_stage: leagueStage,
    divine_in_exalted: rates?.exaltedPerDivine ?? undefined,
    chaos_per_divine: rates?.chaosPerDivine ?? undefined,
    calibration,
  });

  let liveComps: CompPriceResult | null = null;
  if (reqBody.liveComps) {
    try {
      liveComps = await priceItemWithComps({
        item_text: rawText,
        league,
        league_stage: leagueStage,
        divine_in_exalted: rates?.exaltedPerDivine ?? undefined,
        chaos_per_divine: rates?.chaosPerDivine ?? undefined,
        liveComps: true,
        ...(reqBody.ignore ? { ignore: reqBody.ignore } : {}),
        ...(reqBody.findUnderDiv ? { findUnderDiv: reqBody.findUnderDiv } : {}),
      });
    } catch (err) {
      warnings.push(`Live comps unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  let slots: OverlaySlotsSummary;
  let midcraft: MidCraftResultWithClassifiedMods | null = null;
  const isCraftableRarity = item.rarity === "normal" || item.rarity === "magic" || item.rarity === "rare";

  if (pool && isCraftableRarity && !tablet && !waystone) {
    try {
      const advised = adviseMidCraft({
        item_text: rawText,
        pool,
        targets,
      });
      slots = slotsFromMidCraft(item, pool, advised);
      if (targets.length > 0) {
        midcraft = advised;
      }
    } catch (err) {
      warnings.push(`Mid-craft analysis skipped: ${err instanceof Error ? err.message : String(err)}`);
      slots = computeFallbackSlots(item);
    }
  } else {
    slots = computeFallbackSlots(item);
    if (!pool && isCraftableRarity && !tablet && !waystone) {
      warnings.push(`No mod pool matched base "${item.baseType || item.itemClass || "unknown"}".`);
    }
  }

  let activeBuild = context.loadedBuild ?? null;
  if (reqBody.buildPath?.trim()) {
    try {
      activeBuild = loadBuildFromPath(reqBody.buildPath.trim());
    } catch (err) {
      warnings.push(`Failed to load build "${reqBody.buildPath}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const pobCompare = activeBuild && !tablet && !waystone
    ? await computePobComparison(item, rawText, activeBuild, reqBody.slot)
    : null;

  let mapClear: MapClearResult | null = null;
  if (waystone && activeBuild) {
    try {
      mapClear = simulateMapClear(activeBuild.parsed, { waystoneText: rawText });
    } catch (err) {
      warnings.push(`Map-clear check skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const worn = TOP_BUILD_GEAR.find((g) => g.name != null && g.name === item.name)?.worn;

  return {
    ok: true,
    inspectedAt: new Date().toISOString(),
    source,
    item,
    isTablet: tablet,
    isWaystone: waystone,
    resolvedPool: pool?.itemClass ?? null,
    slots,
    price,
    ...(reqBody.liveComps ? { liveComps } : {}),
    match: tablet || waystone ? { traits: [], lines: [], ignored: {} } : { traits: matchTraits(item), lines: matchableLines(item), ignored: reqBody.ignore ?? { traits: liveComps?.loosened ?? [] }, ...(!reqBody.ignore && liveComps?.loosened ? { loosened: liveComps.loosened } : {}) },
    midcraft,
    pobCompare,
    mapClear,
    ...(worn ? { topBuilds: { worn, of: TOP_BUILD_COUNT } } : {}),
    ...(rates
      ? {
          exchangeRates: {
            chaosPerDivine: rates.chaosPerDivine,
            chaosPerExalted: rates.chaosPerExalted,
            exaltedPerDivine: rates.exaltedPerDivine,
            source: rates.source,
          },
        }
      : {}),
    warnings,
  };
}

export interface OverlayCraftResponse extends ItemRecipe {
  ok: true;
  league: string;
  baseOffer: { div: number | null; count: number; tradeUrl: string | null; error?: string };
  /** False when the currency prices are defaults, not today's. */
  livePrices: boolean;
  /** Picture of each currency in the steps, by name. */
  icons: Record<string, string>;
}

type BaseOffer = { prices: Array<Trade2ItemPrice | null>; tradeUrl: string | null };

/** One search for the cheapest bases that already meet the recipe's needs. */
async function searchRecipeBase(base: RecipeBase, league: string): Promise<BaseOffer> {
  const res = await searchTrade2(
    {
      league,
      base_type: base.name,
      min_ilvl: base.ilvl,
      corrupted: false,
      sort: "price_asc",
      limit: 5,
      ...(base.fractured ? { rarity: "rare", fractured: true, stats: [{ text: `${base.fractured.line} (fractured)`, ...(base.fractured.min != null ? { min: base.fractured.min } : {}) }] } : { rarity: "normal" }),
    },
    { defaultLeague: league },
  );
  return { prices: res.items.map((i) => i.price), tradeUrl: res.trade_url };
}

function priceInDiv(price: Trade2ItemPrice | null, exPerDiv: number, chaosPerDiv: number | null | undefined): number | null {
  if (!price || !(price.amount > 0)) return null;
  if (/^divine/.test(price.currency)) return price.amount;
  if (/^exalted/.test(price.currency)) return price.amount / exPerDiv;
  return /^chaos/.test(price.currency) && chaosPerDiv ? price.amount / chaosPerDiv : null;
}

/** Says how to craft the given rare: the base to buy, then each step with its cost. */
async function craftRecipeForItem(
  rawText: string,
  league: string,
  rates: ExchangeRates | null,
  deps: { craftPrices?: OverlayServerOptions["fetchCraftPricesFn"]; searchBase?: OverlayServerOptions["searchBaseFn"] },
): Promise<OverlayCraftResponse> {
  const item = parsePoe2Item(rawText);
  const pool = (item.baseType ? resolveBundledModPool(item.baseType) : null) ?? (item.itemClass ? resolveBundledModPool(item.itemClass) : null);
  if (item.rarity !== "rare" || !pool || isTabletItem(item) || isWaystoneItem(item)) {
    throw new BadRequestError("Only rare gear can be planned. Copy a rare weapon, armour piece, jewel or accessory.");
  }
  const base = recipeBase(item, pool);
  const online = !deps.craftPrices;
  const [live, marks, allIcons, offer] = await Promise.all([
    (deps.craftPrices ?? fetchLiveCraftPrices)(league).catch(() => null),
    online ? fetchMarkPrices(league).catch(() => ({})) : {},
    online ? fetchCurrencyIcons().catch(() => ({})) : {},
    (deps.searchBase ?? searchRecipeBase)(base, league).catch((err: unknown) => ({
      prices: [],
      tradeUrl: null,
      error: err instanceof Error ? err.message : String(err),
    })),
  ]);
  const { essencePrices, ...prices } = (live?.prices ?? {}) as Record<string, number> & { essencePrices?: Record<string, number> };
  const exPerDiv = prices.divineEx || rates?.exaltedPerDivine;
  if (!exPerDiv) throw new Error("The price of a Divine Orb is unavailable right now, so costs can't be worked out. Try again in a minute.");
  const asks = offer.prices.flatMap((p) => priceInDiv(p, exPerDiv, rates?.chaosPerDivine) ?? []).sort((a, b) => a - b);
  // The very first ask is often bait; the middle of the cheapest three is what you can really buy.
  const baseDiv = asks.length > 0 ? Math.round(asks[Math.min(1, asks.length - 1)]! * 100) / 100 : null;
  const recipe = buildItemRecipe({ item, pool, prices, essencePrices, exPerDiv, baseDiv, markPrices: marks });
  const used = [...recipe.options.flatMap((o) => o.steps.flatMap((s) => [...s.use.flat(), ...s.misses.flatMap((m) => m.use)])), ...(recipe.lock?.tools ?? [])];
  const icons = Object.fromEntries(used.flatMap(({ name }) => ((allIcons as Record<string, string>)[name.toLowerCase()] ? [[name, (allIcons as Record<string, string>)[name.toLowerCase()]!]] : [])));
  return {
    ok: true,
    league,
    ...recipe,
    icons,
    baseOffer: { div: baseDiv, count: asks.length, tradeUrl: offer.tradeUrl, ..."error" in offer ? { error: String(offer.error) } : {} },
    livePrices: live != null,
  };
}

/**
 * Creates the local-only `127.0.0.1` HTTP + SSE companion server for the PoE 2 overlay.
 * Strictly binds loopback only (refuses `0.0.0.0` or any non-loopback host).
 */
export function createOverlayServer(opts: OverlayServerOptions = {}): http.Server {
  const mode: "local" | "gfn" = opts.mode === "gfn" ? "gfn" : "local";
  const authToken = opts.authToken?.trim() || (mode === "gfn" ? randomBytes(32).toString("hex") : undefined);
  const defaultHost = assertAllowedHost(opts.host ?? DEFAULT_OVERLAY_HOST, mode, authToken);
  const htmlPath = resolveHtmlPath(opts.htmlPath);

  const aiAdvisor = opts.aiAdvisor ?? new AiAdvisor({ samplingBridge: opts.samplingBridge });
  const stashWatcher = opts.stashWatcher ?? new StashWatcher({ league: opts.league });
  const sessionReports: SessionReportEntry[] = [];

  let trackerState: ClientLogState = createInitialClientLogState();
  let lastInspection: OverlayInspectResponse | null = null;
  let lastAiAdvice: AiVerdict | null = null;
  let loadedBuild: LoadedOverlayBuild | null = null;
  let buildLockedByUser = Boolean(opts.buildPath?.trim());
  let buildError: string | null = null;

  let cachedRates: { league: string; fetchedAtMs: number; rates: ExchangeRates } | null = null;
  const resolveRates = async (league?: string): Promise<ExchangeRates | null> => {
    const targetLeague = league?.trim() || opts.league?.trim() || DEFAULT_POE2_LEAGUE;
    const now = Date.now();
    if (cachedRates && cachedRates.league === targetLeague && now - cachedRates.fetchedAtMs < EXCHANGE_RATE_CACHE_TTL_MS) {
      return cachedRates.rates;
    }
    if (!opts.fetchExchangeRatesFn && process.env.VITEST) {
      return null;
    }
    try {
      const rates = opts.fetchExchangeRatesFn
        ? await opts.fetchExchangeRatesFn(targetLeague)
        : await fetchExchangeRates(targetLeague);
      if (rates && (rates.exaltedPerDivine || rates.chaosPerDivine)) {
        cachedRates = { league: targetLeague, fetchedAtMs: now, rates };
        stashWatcher.setExchangeRates({
          exaltedPerDivine: rates.exaltedPerDivine,
          chaosPerDivine: rates.chaosPerDivine,
        });
        return rates;
      }
      return rates;
    } catch {
      return null;
    }
  };

  if (opts.buildPath?.trim()) {
    try {
      loadedBuild = loadBuildFromPath(opts.buildPath.trim());
    } catch (err) {
      buildError = err instanceof Error ? err.message : String(err);
    }
  }

  const explicitLogPath = opts.clientLogPath?.trim() ? resolve(opts.clientLogPath.trim()) : null;
  // GFN runs the game in a cloud VM: no local Client.txt, so don't go looking for one.
  const skipClientLog = opts.clientLogPath === null || (mode === "gfn" && !explicitLogPath);
  const shouldWatchLog = opts.watchClientLog !== false && !skipClientLog;
  const resolvedClientLogPath = skipClientLog ? null : (explicitLogPath ?? findExistingClientLogPath());

  const sseClients = new Set<ServerResponse>();
  let tailer: ClientLogTailer | null = null;
  let cleanedUp = false;

  const broadcastSse = (eventName: string, data: unknown) => {
    if (sseClients.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        if (!client.writableEnded) {
          client.write(frame);
        }
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const getBuildSummary = () =>
    loadedBuild
      ? {
          loaded: true,
          name: loadedBuild.name,
          path: loadedBuild.path,
          className: loadedBuild.parsed.className,
          ascendancy: loadedBuild.parsed.ascendancy,
          level: loadedBuild.parsed.level,
          mainSkill: loadedBuild.parsed.mainSkill,
          autoMatched: Boolean(loadedBuild.autoMatched),
        }
      : { loaded: false };

  const buildSessionContext = () => {
    const stashStatus: StashSnapshotStatus = stashWatcher.getStatus();
    return {
      currentZone: trackerState.currentZone,
      areaLevel: trackerState.areaLevel,
      mapTimerSec: trackerState.mapTimerSec,
      deathsPerMap: trackerState.deathsPerMap,
      divPerHour: stashStatus.divPerHour,
      liquidDiv: stashStatus.liquidWealth.totalLiquidDiv,
    };
  };

  const triggerAutoAiIfEligible = (inspection: OverlayInspectResponse) => {
    if (inspection.source === "ocr") return;
    if (!aiAdvisor.shouldAutoAdvise(inspection)) return;
    void aiAdvisor
      .advise(inspection, buildSessionContext())
      .then((res) => {
        if (res.ok && !cleanedUp) {
          lastAiAdvice = res.verdict;
          broadcastSse("ai_advice", res.verdict);
        }
      })
      .catch(() => {
        // Non-fatal background advisory
      });
  };

  if (shouldWatchLog && resolvedClientLogPath) {
    tailer = createClientLogTailer(
      resolvedClientLogPath,
      (evt: ClientLogEvent) => {
        const prevHideoutReturns = trackerState.hideoutReturns;
        const prevChar = trackerState.character;
        trackerState = applyClientLogEvent(trackerState, evt);
        broadcastSse("log", { event: evt, tracker: trackerState });

        if (evt.kind === "whisper_in" || evt.kind === "whisper_out" || evt.kind === "trade_complete") {
          broadcastSse("trade_queue", {
            tradeQueue: trackerState.tradeQueue,
            tradesCompleted: trackerState.tradesCompleted,
            lastOutgoingWhisper: trackerState.lastOutgoingWhisper,
          });
        }

        // Auto-match PoB2 build when Client.txt reports a character and user hasn't locked a build.
        if (!buildLockedByUser && trackerState.character && trackerState.character !== prevChar) {
          const matched = matchLocalBuildForCharacter(
            trackerState.character,
            trackerState.ascendancy,
            trackerState.level,
          );
          if (matched) {
            loadedBuild = matched;
            buildError = null;
            broadcastSse("build", getBuildSummary());
          }
        }

        // Trigger read-only OAuth stash diff on hideout return when configured.
        if (trackerState.hideoutReturns > prevHideoutReturns && stashWatcher.isConfigured()) {
          void stashWatcher
            .sync({ liveComps: false })
            .then((syncRes) => {
              if (!cleanedUp) broadcastSse("stash", syncRes.status);
            })
            .catch(() => {
              // Non-fatal background sync
            });
        }
      },
      {
        pollIntervalMs: opts.pollIntervalMs ?? 400,
      },
    );
  }

  const heartbeatTimer = setInterval(() => {
    for (const client of sseClients) {
      try {
        if (!client.writableEnded) {
          client.write(": heartbeat\n\n");
        }
      } catch {
        sseClients.delete(client);
      }
    }
  }, 15_000);
  heartbeatTimer.unref();

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    clearInterval(heartbeatTimer);
    if (tailer) {
      tailer.stop();
      tailer = null;
    }
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // Ignore end errors
      }
    }
    sseClients.clear();
  };

  const getBoundAddressInfo = (serverRef: http.Server): { host: string; port: number } => {
    const addr = serverRef.address();
    if (addr && typeof addr === "object") {
      return {
        host: addr.address === "::1" ? "::1" : addr.address || defaultHost,
        port: addr.port,
      };
    }
    return {
      host: defaultHost,
      port: opts.port ?? DEFAULT_OVERLAY_PORT,
    };
  };

  const buildStatusPayload = async (serverRef: http.Server) => {
    const bound = getBoundAddressInfo(serverRef);
    let availableLocalBuilds: LocalPobBuildEntry[] = [];
    try {
      availableLocalBuilds = listLocalPobBuilds().slice(0, 20);
    } catch {
      availableLocalBuilds = [];
    }
    let pobEngineMode = "none";
    try {
      pobEngineMode = (await engineStatus()).mode;
    } catch {
      pobEngineMode = "none";
    }

    const urlHost = bound.host === "::1" ? "[::1]" : bound.host;
    return {
      ok: true,
      service: "exile-mcp-overlay",
      version: EXILE_MCP_VERSION,
      host: bound.host,
      port: bound.port,
      url: `http://${urlHost}:${bound.port}`,
      mode,
      authRequired: Boolean(authToken),
      clientLogAvailable: Boolean(resolvedClientLogPath),
      clientLog: {
        path: resolvedClientLogPath,
        watching: Boolean(tailer),
        candidates: getDefaultClientLogPaths(),
      },
      tracker: trackerState,
      build: {
        ...getBuildSummary(),
        pobEngineMode,
        pobEngineAvailable: pobEngineMode !== "none",
        error: buildError,
        availableLocalBuilds,
      },
      ai: aiAdvisor.getPublicConfig(),
      lastAiAdvice,
      stash: stashWatcher.getStatus(),
      recentReports: sessionReports.slice(0, 20),
      lastInspection,
    };
  };

  const server = http.createServer(async (req, res) => {
    try {
      setSecurityHeaders(req, res);

      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      const urlObj = new URL(req.url ?? "/", `http://${defaultHost}`);
      const pathname = urlObj.pathname;

      if (authToken && !tokenMatches(authToken, extractToken(req, urlObj))) {
        sendJson(req, res, 401, { error: "unauthorized" });
        return;
      }

      if (req.method === "POST") {
        const origin = req.headers.origin;
        if (typeof origin === "string" && origin.trim() && !isLoopbackOriginHeader(origin.trim())) {
          sendJson(req, res, 403, { ok: false, error: "Forbidden cross-origin POST request" });
          return;
        }
      }

      if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        if (!existsSync(htmlPath)) {
          sendJson(req, res, 404, { ok: false, error: "Overlay UI not found" });
          return;
        }
        const html = readFileSync(htmlPath, "utf8");
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": Buffer.byteLength(html, "utf8"),
        });
        res.end(html);
        return;
      }

      if (req.method === "GET" && pathname === "/api/status") {
        const status = await buildStatusPayload(server);
        sendJson(req, res, 200, status);
        return;
      }

      if (req.method === "GET" && pathname === "/api/ai/config") {
        sendJson(req, res, 200, { ok: true, config: aiAdvisor.getPublicConfig() });
        return;
      }

      if (req.method === "POST" && pathname === "/api/ai/config") {
        assertJsonContentType(req);
        const parsedBody = await readJsonBodyWithCap(req);
        if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
          throw new BadRequestError("Request body must be a JSON object");
        }
        const config = aiAdvisor.updateConfig(parsedBody as Partial<AiAdvisorConfig>);
        sendJson(req, res, 200, { ok: true, config });
        return;
      }

      if (req.method === "POST" && pathname === "/api/ai/advise") {
        assertJsonContentType(req);
        const parsedBody = await readJsonBodyWithCap(req);
        if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
          throw new BadRequestError("Request body must be a JSON object");
        }
        const record = parsedBody as Record<string, unknown>;
        let targetInspection: OverlayInspectResponse | null = lastInspection;

        if (typeof record.rawText === "string" && record.rawText.trim()) {
          if (Buffer.byteLength(record.rawText, "utf8") > MAX_ITEM_TEXT_BYTES) {
            throw new BodyTooLargeError();
          }
          const rates = await resolveRates(typeof record.league === "string" ? record.league : undefined);
          targetInspection = await inspectOverlayItem(
            {
              rawText: record.rawText,
              targets: Array.isArray(record.targets)
                ? record.targets.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
                : undefined,
              liveComps: record.liveComps === true,
              league: typeof record.league === "string" ? record.league : undefined,
              source: record.source === "ocr" ? "ocr" : "manual",
            },
            {
              defaultLeague: opts.league,
              defaultLeagueStage: opts.leagueStage,
              loadedBuild,
              exchangeRates: rates,
            },
          );
          lastInspection = targetInspection;
        }

        if (!targetInspection) {
          throw new BadRequestError("No inspected item available; copy an item or supply rawText");
        }

        const result = await aiAdvisor.advise(targetInspection, buildSessionContext(), {
          forceRefresh: record.forceRefresh === true,
        });
        if (!result.ok) {
          sendJson(req, res, 502, { ok: false, error: result.error, attempts: result.attempts, packet: result.packet });
          return;
        }
        lastAiAdvice = result.verdict;
        broadcastSse("ai_advice", result.verdict);
        sendJson(req, res, 200, { ok: true, verdict: result.verdict, packet: result.packet });
        return;
      }

      if (req.method === "GET" && pathname === "/api/stash/status") {
        sendJson(req, res, 200, { ok: true, stash: stashWatcher.getStatus() });
        return;
      }

      if (req.method === "POST" && pathname === "/api/stash/sync") {
        assertJsonContentType(req);
        const parsedBody = await readJsonBodyWithCap(req);
        if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
          throw new BadRequestError("Request body must be a JSON object");
        }
        const record = parsedBody as Record<string, unknown>;
        if (
          typeof record.league === "string" ||
          typeof record.tabId === "string" ||
          typeof record.accessToken === "string"
        ) {
          stashWatcher.configure({
            league: typeof record.league === "string" ? record.league : undefined,
            tabId: typeof record.tabId === "string" ? record.tabId : undefined,
            accessToken: typeof record.accessToken === "string" ? record.accessToken : undefined,
          });
        }
        const rates = await resolveRates(stashWatcher.getStatus().league ?? opts.league);
        if (rates) {
          stashWatcher.setExchangeRates({
            exaltedPerDivine: rates.exaltedPerDivine,
            chaosPerDivine: rates.chaosPerDivine,
          });
        }
        const syncRes = await stashWatcher.sync({ liveComps: record.liveComps === true });
        broadcastSse("stash", syncRes.status);
        sendJson(req, res, syncRes.ok ? 200 : syncRes.skippedReason === "rate_limited" ? 429 : 400, {
          ok: syncRes.ok,
          skippedReason: syncRes.skippedReason ?? null,
          stash: syncRes.status,
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/session/report") {
        assertJsonContentType(req);
        const parsedBody = await readJsonBodyWithCap(req);
        if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
          throw new BadRequestError("Request body must be a JSON object");
        }
        const record = parsedBody as Record<string, unknown>;
        const reportType = record.type === "craft" ? "craft" : record.type === "sale" ? "sale" : null;
        if (!reportType) {
          throw new BadRequestError('type must be "sale" or "craft"');
        }

        const nowIso = new Date().toISOString();
        const entry: SessionReportEntry = {
          id: `${reportType}-${Date.now()}-${sessionReports.length}`,
          type: reportType,
          timestamp: nowIso,
          itemName: typeof record.itemName === "string" ? record.itemName.slice(0, 80) : (lastInspection?.item.name ?? null),
          baseType: typeof record.baseType === "string" ? record.baseType.slice(0, 80) : (lastInspection?.item.baseType ?? null),
          itemClass: typeof record.itemClass === "string" ? record.itemClass.slice(0, 48) : (lastInspection?.item.itemClass ?? null),
          ilvl: typeof record.ilvl === "number" && Number.isFinite(record.ilvl) ? record.ilvl : (lastInspection?.item.ilvl ?? null),
          note: typeof record.note === "string" ? record.note.slice(0, 160) : null,
        };

        if (reportType === "craft") {
          entry.outcome = record.outcome === "hit" ? "hit" : "missed";
        } else {
          entry.soldForText = typeof record.soldForText === "string" ? record.soldForText.slice(0, 64) : undefined;
          entry.soldDiv = typeof record.soldDiv === "number" && Number.isFinite(record.soldDiv) ? record.soldDiv : null;
          entry.soldEx = typeof record.soldEx === "number" && Number.isFinite(record.soldEx) ? record.soldEx : null;
          entry.soldChaos = typeof record.soldChaos === "number" && Number.isFinite(record.soldChaos) ? record.soldChaos : null;

          // Record live calibration observation when both sale price and predicted mid are available.
          const activePred =
            lastInspection?.liveComps?.priceStatus === "live_verified"
              ? lastInspection.liveComps
              : lastInspection?.price;
          const predMidDiv =
            activePred &&
            activePred.estimatedMinDiv !== null &&
            activePred.estimatedMaxDiv !== null &&
            activePred.estimatedMaxDiv > 0
              ? (activePred.estimatedMinDiv + activePred.estimatedMaxDiv) / 2
              : null;
          const divRate =
            lastInspection?.exchangeRates?.exaltedPerDivine ??
            (lastInspection?.price.rateSource !== "stage_default" ? lastInspection?.price.divineInExalted : null) ??
            null;
          const chaosPerDiv =
            lastInspection?.exchangeRates?.chaosPerDivine ??
            lastInspection?.price.chaosPerDivine ??
            null;
          const actualDiv =
            entry.soldDiv && entry.soldDiv > 0
              ? entry.soldDiv
              : entry.soldEx && entry.soldEx > 0 && divRate && divRate > 0
                ? entry.soldEx / divRate
                : entry.soldChaos && entry.soldChaos > 0 && chaosPerDiv && chaosPerDiv > 0
                  ? entry.soldChaos / chaosPerDiv
                  : null;
          if (actualDiv && predMidDiv && predMidDiv > 0) {
            const ratio = actualDiv / predMidDiv;
            if (Number.isFinite(ratio) && ratio > 0.05 && ratio < 20) {
              try {
                entry.calibrated = Boolean(
                  recordLiveCalibrationObservation({
                    itemClass: entry.itemClass,
                    baseType: entry.baseType,
                    ilvl: entry.ilvl,
                    calibrationRatio: ratio,
                  }),
                );
              } catch {
                entry.calibrated = false;
              }
            }
          }
        }

        sessionReports.unshift(entry);
        if (sessionReports.length > MAX_SESSION_REPORTS) {
          sessionReports.length = MAX_SESSION_REPORTS;
        }
        sendJson(req, res, 200, { ok: true, report: entry, totalReports: sessionReports.length });
        return;
      }

      if (req.method === "GET" && pathname === "/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
        sseClients.add(res);
        req.on("close", () => {
          sseClients.delete(res);
        });
        res.write(
          `event: state\ndata: ${JSON.stringify({
            tracker: trackerState,
            clientLogPath: resolvedClientLogPath,
            watching: Boolean(tailer),
            build: getBuildSummary(),
            ai: aiAdvisor.getPublicConfig(),
            lastAiAdvice,
            stash: stashWatcher.getStatus(),
            lastInspection,
          })}\n\n`,
        );
        return;
      }

      if (req.method === "POST" && (pathname === "/api/inspect" || pathname === "/api/compare")) {
        assertJsonContentType(req);
        const parsedBody = await readJsonBodyWithCap(req);
        if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
          throw new BadRequestError("Request body must be a JSON object");
        }
        const record = parsedBody as Record<string, unknown>;
        const rawTextCandidate =
          typeof record.rawText === "string"
            ? record.rawText
            : typeof record.itemText === "string"
              ? record.itemText
              : typeof record.item_text === "string"
                ? record.item_text
                : null;

        if (!rawTextCandidate || rawTextCandidate.trim().length === 0) {
          throw new BadRequestError("rawText must be a non-empty string");
        }
        if (Buffer.byteLength(rawTextCandidate, "utf8") > MAX_ITEM_TEXT_BYTES) {
          throw new BodyTooLargeError();
        }

        const targets = Array.isArray(record.targets)
          ? record.targets.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
          : undefined;

        const league = typeof record.league === "string" ? record.league : undefined;
        if (record.broadcast !== false) broadcastSse("inspect_start", {});
        const rates = await resolveRates(league);
        const result = await inspectOverlayItem(
          {
            rawText: rawTextCandidate,
            targets,
            slot: typeof record.slot === "string" ? record.slot : undefined,
            liveComps: record.liveComps === true,
            ignore: readIgnore(record.ignore),
            findUnderDiv: typeof record.findUnderDiv === "number" && record.findUnderDiv > 0 ? record.findUnderDiv : undefined,
            league,
            leagueStage:
              record.leagueStage === "day1_3" ||
              record.leagueStage === "week1_2" ||
              record.leagueStage === "mid_late"
                ? record.leagueStage
                : undefined,
            buildPath: typeof record.buildPath === "string" ? record.buildPath : undefined,
            broadcast: record.broadcast !== false,
            source: record.source === "ocr" || record.source === "manual" ? record.source : "clipboard",
          },
          {
            defaultLeague: opts.league,
            defaultLeagueStage: opts.leagueStage,
            loadedBuild,
            exchangeRates: rates,
          },
        );

        lastInspection = result;
        if (record.broadcast !== false) {
          broadcastSse("inspect", result);
        }
        triggerAutoAiIfEligible(result);

        sendJson(req, res, 200, result);
        return;
      }

      if (req.method === "GET" && pathname === "/api/top-gear") {
        sendJson(req, res, 200, { ok: true, of: TOP_BUILD_COUNT, gear: TOP_BUILD_GEAR });
        return;
      }

      if (req.method === "POST" && pathname === "/api/craft") {
        assertJsonContentType(req);
        const body = (await readJsonBodyWithCap(req)) as Record<string, unknown> | null;
        if (typeof body?.rawText !== "string" || !body.rawText.trim()) throw new BadRequestError("rawText must be a non-empty string");
        if (Buffer.byteLength(body.rawText, "utf8") > MAX_ITEM_TEXT_BYTES) throw new BodyTooLargeError();
        const league = (typeof body.league === "string" && body.league.trim()) || opts.league?.trim() || DEFAULT_POE2_LEAGUE;
        const rates = await resolveRates(league);
        sendJson(req, res, 200, await craftRecipeForItem(body.rawText, league, rates, { craftPrices: opts.fetchCraftPricesFn, searchBase: opts.searchBaseFn }));
        return;
      }

      if (req.method === "POST" && pathname === "/api/build") {
        assertJsonContentType(req);
        const parsedBody = await readJsonBodyWithCap(req);
        if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
          throw new BadRequestError("Request body must be a JSON object");
        }
        const buildPath = (parsedBody as Record<string, unknown>).buildPath;
        if (typeof buildPath !== "string" || !buildPath.trim()) {
          loadedBuild = null;
          buildLockedByUser = true;
          buildError = null;
          broadcastSse("build", { loaded: false });
          sendJson(req, res, 200, { ok: true, build: { loaded: false } });
          return;
        }
        const trimmedBuildPath = buildPath.trim();
        if (extname(trimmedBuildPath).toLowerCase() !== ".xml") {
          throw new BadRequestError("buildPath must point to a .xml Path of Building file");
        }
        try {
          loadedBuild = loadBuildFromPath(trimmedBuildPath, false);
        } catch (err) {
          throw new BadRequestError(err instanceof Error ? err.message : "Failed to load .xml build file");
        }
        buildLockedByUser = true;
        buildError = null;
        const summary = getBuildSummary();
        broadcastSse("build", summary);
        sendJson(req, res, 200, { ok: true, build: summary });
        return;
      }

      sendJson(req, res, 404, { ok: false, error: `Route not found: ${req.method} ${pathname}` });
    } catch (err) {
      if (res.headersSent) {
        try {
          res.end();
        } catch {
          // Ignore
        }
        return;
      }
      if (err instanceof BodyTooLargeError) {
        sendJson(req, res, 413, { ok: false, error: err.message });
        return;
      }
      if (err instanceof UnsupportedMediaTypeError) {
        sendJson(req, res, 415, { ok: false, error: err.message });
        return;
      }
      if (err instanceof BadRequestError) {
        sendJson(req, res, 400, { ok: false, error: err.message });
        return;
      }
      sendJson(req, res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : "Internal server error",
      });
    }
  });

  // Enforce loopback binding even if a caller invokes server.listen(port) without a host.
  const rawListen = server.listen.bind(server);
  server.listen = ((...args: unknown[]) => {
    if (args.length === 0) {
      return rawListen(opts.port ?? DEFAULT_OVERLAY_PORT, defaultHost);
    }
    const first = args[0];
    if (first && typeof first === "object" && !Array.isArray(first)) {
      const listenOpts = { ...(first as Record<string, unknown>) };
      const chosenHost = typeof listenOpts.host === "string" ? listenOpts.host : defaultHost;
      listenOpts.host = assertAllowedHost(chosenHost, mode, authToken);
      args[0] = listenOpts;
      return (rawListen as (...a: unknown[]) => http.Server)(...args);
    }
    if (typeof first === "number") {
      if (typeof args[1] === "string") {
        args[1] = assertAllowedHost(args[1], mode, authToken);
        return (rawListen as (...a: unknown[]) => http.Server)(...args);
      }
      const cb = typeof args[1] === "function" ? args[1] : undefined;
      return cb ? rawListen(first, defaultHost, cb as () => void) : rawListen(first, defaultHost);
    }
    return (rawListen as (...a: unknown[]) => http.Server)(...args);
  }) as typeof server.listen;

  server.on("close", cleanup);

  return server;
}

/**
 * Starts the local overlay companion server on `127.0.0.1` (default port `4320`,
 * or `0` for an ephemeral test port) and returns a handle with `close()`.
 */
export async function startOverlayServer(opts: OverlayServerOptions = {}): Promise<RunningOverlayServer> {
  const mode: "local" | "gfn" = opts.mode === "gfn" ? "gfn" : "local";
  const authToken = opts.authToken?.trim() || (mode === "gfn" ? randomBytes(32).toString("hex") : undefined);
  const host = assertAllowedHost(opts.host ?? DEFAULT_OVERLAY_HOST, mode, authToken);
  const requestedPort = opts.port ?? DEFAULT_OVERLAY_PORT;
  const server = createOverlayServer({ ...opts, mode, authToken, host, port: requestedPort });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      rejectPromise(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolvePromise();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, host);
  });

  const addr = server.address();
  const actualPort = addr && typeof addr === "object" ? addr.port : requestedPort;
  const actualHost = addr && typeof addr === "object" && addr.address === "::1" ? "[::1]" : host;

  return {
    server,
    host,
    port: actualPort,
    url: `http://${actualHost}:${actualPort}`,
    mode,
    ...(authToken
      ? { authToken, accessUrl: `http://${actualHost}:${actualPort}/?token=${authToken}` }
      : {}),
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      }),
  };
}
