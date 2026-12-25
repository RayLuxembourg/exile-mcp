import { lruGet, lruSet, readResponseJsonWithCap } from "../net/httpLimits.js";
import { resolveUserAgent } from "../net/userAgent.js";
import { DEFAULT_EX_PER_DIV, type ResolvedExPerDiv } from "../economy/divineRate.js";
import { readTrade2DiskCache, TRADE2_EXCHANGE_DISK_TTL_MS, writeTrade2DiskCache } from "./diskCache.js";
import { fetchTrade2WithRateLimit, TRADE2_API_BASE, type Trade2SearchOptions } from "./search.js";

/** Live Currency Exchange rates for one league, all expressed as "units per 1 divine" or "chaos per 1 exalted". */
export interface ExchangeRates {
  chaosPerDivine: number | null;
  chaosPerExalted: number | null;
  exaltedPerDivine: number | null;
  source: "poe_ninja" | "trade2_exchange" | "partial" | "unavailable";
  fetchedAt: string;
  /** Chaos value of every other listed currency, keyed by Trade2 currency id (`mirror`, `annul`, ...). */
  chaosPerCurrency?: Record<string, number>;
}

const RATE_TTL_MS = 5 * 60_000;
const MAX_RATE_CACHE_ENTRIES = 50;
const rateCache = new Map<string, { expiresAt: number; rates: ExchangeRates }>();
const inFlightPairs = new Map<string, Promise<number | null>>();
const inFlightExchangeRates = new Map<string, Promise<ExchangeRates>>();

export function clearExchangeRateCache(): void {
  rateCache.clear();
  inFlightPairs.clear();
  inFlightExchangeRates.clear();
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Median `have` per 1 `want` across the first offers of a Trade2 exchange response. */
export function exchangeRateFromResponse(json: unknown, have: string, want: string): number | null {
  const result = (json as { result?: Record<string, unknown> } | null)?.result;
  if (!result || typeof result !== "object") return null;
  const ratios: number[] = [];
  for (const entry of Object.values(result).slice(0, 10)) {
    const offers = (
      entry as {
        listing?: {
          offers?: Array<{
            exchange?: { currency?: string; amount?: number };
            item?: { currency?: string; amount?: number };
          }>;
        };
      }
    )?.listing?.offers;
    for (const o of offers ?? []) {
      if (o.exchange?.currency === have && o.item?.currency === want && o.exchange.amount! > 0 && o.item.amount! > 0) {
        ratios.push(o.exchange.amount! / o.item.amount!);
      }
    }
  }
  return median(ratios);
}

async function fetchPair(
  league: string,
  have: string,
  want: string,
  opts: Trade2SearchOptions,
): Promise<number | null> {
  const coalesceKey = `${league.trim().toLowerCase()}:${have}:${want}`;
  const skipCoalesce = Boolean(opts.bypassCache || opts.noCache || opts.signal);
  if (!skipCoalesce) {
    const existing = inFlightPairs.get(coalesceKey);
    if (existing) return existing;
  }

  const run = async (): Promise<number | null> => {
    const fetchImpl = opts.fetchImpl ?? fetch;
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
        body: JSON.stringify({
          query: { status: { option: "online" }, have: [have], want: [want] },
          sort: { have: "asc" },
          engine: "new",
        }),
      },
      "trade-exchange",
      `https://www.pathofexile.com/trade2/exchange/poe2/${encodeURIComponent(league)}`,
      {
        fetchImpl,
        sleepImpl: opts.sleepImpl ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
        nowImpl: opts.nowImpl ?? Date.now,
        maxRetries: opts.maxRetries ?? 1,
        maxWaitMs: opts.maxWaitMs ?? 10_000,
        cacheDir: opts.cacheDir,
        rateLimitStateFile: opts.rateLimitStateFile,
        jitterMs: opts.jitterMs,
        priority: opts.priority,
        signal: opts.signal,
        ipcSocketPath: opts.ipcSocketPath,
      },
    );
    if (!res.ok) return null;
    const json = await readResponseJsonWithCap<unknown>(res, undefined, "Trade2 /exchange");
    return exchangeRateFromResponse(json, have, want);
  };

  if (skipCoalesce) return run();

  const promise = run().finally(() => {
    if (inFlightPairs.get(coalesceKey) === promise) {
      inFlightPairs.delete(coalesceKey);
    }
  });
  inFlightPairs.set(coalesceKey, promise);
  return promise;
}

/**
 * Fetches direct `exalted` per `divine` ratio from the Trade2 Currency Exchange.
 * Returns `null` on upstream error or rate-limit failure; never throws.
 */
export async function fetchDirectExPerDivine(
  league: string,
  opts: Trade2SearchOptions = {},
): Promise<number | null> {
  try {
    return await fetchPair(league, "exalted", "divine", opts);
  } catch {
    return null;
  }
}

async function fetchNinjaOverview(league: string, type: string, opts: Trade2SearchOptions): Promise<unknown> {
  const url = `https://poe.ninja/poe2/api/economy/exchange/current/overview?league=${encodeURIComponent(league)}&type=${type}`;
  const res = await (opts.fetchImpl ?? fetch)(url, {
    headers: { accept: "application/json", "user-agent": resolveUserAgent(opts.userAgent) },
    signal: AbortSignal.timeout(6_000),
  });
  return res.ok ? readResponseJsonWithCap<unknown>(res, undefined, "poe.ninja exchange") : null;
}

/** Forgemark and Bloodvial prices in divines, keyed by lower-case item name. */
export async function fetchMarkPrices(league: string, opts: Trade2SearchOptions = {}): Promise<Record<string, number>> {
  const key = `marks:${league.trim().toLowerCase()}`;
  const cached = readTrade2DiskCache<Record<string, number>>("exchange", key, { cacheDir: opts.cacheDir, nowImpl: opts.nowImpl, noCache: opts.noCache });
  if (cached) return cached;
  const body = (await fetchNinjaOverview(league, "Forgemarks", opts)) as {
    core?: { primary?: string };
    lines?: Array<{ id?: string; primaryValue?: number }>;
    items?: Array<{ id?: string; name?: string }>;
  } | null;
  if (body?.core?.primary !== "divine" || !Array.isArray(body.lines)) return {};
  const names = new Map((body.items ?? []).map((i) => [i.id, i.name]));
  const prices: Record<string, number> = {};
  for (const l of body.lines) {
    const name = names.get(l.id);
    if (name && typeof l.primaryValue === "number" && l.primaryValue > 0) prices[name.toLowerCase()] = l.primaryValue;
  }
  writeTrade2DiskCache("exchange", key, prices, TRADE2_EXCHANGE_DISK_TTL_MS, { cacheDir: opts.cacheDir, nowImpl: opts.nowImpl, noCache: opts.noCache });
  return prices;
}

/** Item icons from the trade site's own currency list, keyed by lower-case name. They change once a league. */
export async function fetchCurrencyIcons(opts: Trade2SearchOptions = {}): Promise<Record<string, string>> {
  const cached = readTrade2DiskCache<Record<string, string>>("exchange", "icons", { cacheDir: opts.cacheDir, nowImpl: opts.nowImpl, noCache: opts.noCache });
  if (cached) return cached;
  const res = await (opts.fetchImpl ?? fetch)(`${TRADE2_API_BASE}/data/static`, {
    headers: { accept: "application/json", "user-agent": resolveUserAgent(opts.userAgent) },
    signal: AbortSignal.timeout(6_000),
  });
  if (!res.ok) return {};
  const body = await readResponseJsonWithCap<{ result?: Array<{ entries?: Array<{ text?: string; image?: string }> }> }>(res, undefined, "Trade2 static data");
  const icons: Record<string, string> = {};
  for (const e of (body?.result ?? []).flatMap((g) => g.entries ?? [])) {
    if (e.text && e.image?.startsWith("/gen/image/")) icons[e.text.toLowerCase()] = `https://web.poecdn.com${e.image}`;
  }
  writeTrade2DiskCache("exchange", "icons", icons, 24 * 3_600_000, { cacheDir: opts.cacheDir, nowImpl: opts.nowImpl, noCache: opts.noCache });
  return icons;
}

/**
 * Volume-weighted in-game Currency Exchange rates from poe.ninja. Trade2's own exchange endpoint sorts the best
 * offers first, so bait listings skew it badly (44 ex per div against a traded 311 on 2026-12-25).
 */
async function fetchNinjaExchangeRates(league: string, opts: Trade2SearchOptions): Promise<ExchangeRates | null> {
  try {
    const json = await fetchNinjaOverview(league, "Currency", opts);
    return ninjaExchangeRatesFromResponse(json, new Date((opts.nowImpl ?? Date.now)()).toISOString());
  } catch {
    return null;
  }
}

/** Parses a poe.ninja exchange overview whose `primaryValue` is in divines; null when chaos or exalted is missing. */
export function ninjaExchangeRatesFromResponse(json: unknown, fetchedAt: string): ExchangeRates | null {
  const body = json as { core?: { primary?: string }; lines?: Array<{ id?: string; primaryValue?: number }> } | null;
  if (body?.core?.primary !== "divine" || !Array.isArray(body.lines)) return null;
  const divValue = new Map<string, number>();
  for (const l of body.lines) {
    if (typeof l?.id === "string" && typeof l.primaryValue === "number" && l.primaryValue > 0) divValue.set(l.id, l.primaryValue);
  }
  const chaos = divValue.get("chaos");
  const exalted = divValue.get("exalted");
  if (!chaos || !exalted) return null;
  return {
    chaosPerDivine: 1 / chaos,
    chaosPerExalted: exalted / chaos,
    exaltedPerDivine: 1 / exalted,
    source: "poe_ninja",
    fetchedAt,
    chaosPerCurrency: Object.fromEntries([...divValue].map(([id, v]) => [id, v / chaos])),
  };
}

/**
 * Fetches chaos/exalted/divine rates: poe.ninja first, then the Trade2 Currency Exchange.
 * Never throws (returns "unavailable"). A caller-supplied `fetchImpl` only sees the Trade2 requests.
 */
export async function fetchExchangeRates(league: string, opts: Trade2SearchOptions = {}): Promise<ExchangeRates> {
  const nowImpl = opts.nowImpl ?? Date.now;
  const now = nowImpl();
  // "v2": older versions share this cache folder and stored rates skewed by bait offers.
  const diskKey = `v2:${league.trim().toLowerCase()}`;
  const skipCacheRead = Boolean(opts.bypassCache || opts.noCache);
  const skipCacheWrite = Boolean(opts.noCache);

  if (!skipCacheRead) {
    const hit = lruGet(rateCache, league);
    if (hit && hit.expiresAt > now) return hit.rates;
    if (hit) rateCache.delete(league);

    const diskHit = readTrade2DiskCache<ExchangeRates>("exchange", diskKey, {
      cacheDir: opts.cacheDir,
      nowImpl,
      noCache: opts.noCache,
    });
    if (diskHit) {
      lruSet(rateCache, league, { expiresAt: now + RATE_TTL_MS, rates: diskHit }, MAX_RATE_CACHE_ENTRIES);
      return diskHit;
    }

    if (!opts.signal) {
      const existing = inFlightExchangeRates.get(diskKey);
      if (existing) return existing;
    }
  }

  const run = async (): Promise<ExchangeRates> => {
    const ninja = opts.fetchImpl ? null : await fetchNinjaExchangeRates(league, opts);
    let chaosPerDivine: number | null = null;
    let chaosPerExalted: number | null = null;
    if (!ninja) try {
      chaosPerDivine = await fetchPair(league, "chaos", "divine", opts);
      chaosPerExalted = await fetchPair(league, "chaos", "exalted", opts);
    } catch {
      // rate limit / network: fall through with whatever we have
    }
    const rates: ExchangeRates = ninja ?? {
      chaosPerDivine,
      chaosPerExalted,
      exaltedPerDivine: chaosPerDivine && chaosPerExalted ? chaosPerDivine / chaosPerExalted : null,
      source:
        chaosPerDivine && chaosPerExalted
          ? "trade2_exchange"
          : chaosPerDivine || chaosPerExalted
            ? "partial"
            : "unavailable",
      fetchedAt: new Date(now).toISOString(),
    };
    if (!skipCacheWrite && rates.source !== "unavailable") {
      lruSet(rateCache, league, { expiresAt: now + RATE_TTL_MS, rates }, MAX_RATE_CACHE_ENTRIES);
      const diskTtlMs = opts.cacheTtlMs ?? TRADE2_EXCHANGE_DISK_TTL_MS;
      if (diskTtlMs > 0) {
        writeTrade2DiskCache("exchange", diskKey, rates, diskTtlMs, {
          cacheDir: opts.cacheDir,
          nowImpl,
          noCache: opts.noCache,
        });
      }
    }
    return rates;
  };

  if (skipCacheRead || opts.signal) return run();

  const promise = run().finally(() => {
    if (inFlightExchangeRates.get(diskKey) === promise) {
      inFlightExchangeRates.delete(diskKey);
    }
  });
  inFlightExchangeRates.set(diskKey, promise);
  return promise;
}

export const fetchTrade2ExchangeRates = fetchExchangeRates;

export interface LiveExPerDivResolution extends ResolvedExPerDiv {
  rates: ExchangeRates | null;
}

/**
 * Prefer the live Trade2 Currency Exchange Ex:Div rate; fall back to the shared
 * 266 constant when the exchange is unreachable or returns no usable rate.
 */
export async function resolveLiveExPerDiv(
  league: string,
  opts: Trade2SearchOptions = {},
): Promise<LiveExPerDivResolution> {
  let rates: ExchangeRates | null = null;
  try {
    rates = await fetchExchangeRates(league, opts);
  } catch {
    rates = null;
  }
  const live = rates?.exaltedPerDivine;
  if (typeof live === "number" && Number.isFinite(live) && live > 0) {
    return { exPerDiv: Math.round(live * 100) / 100, exPerDivSource: "live_exchange", rates };
  }
  return { exPerDiv: DEFAULT_EX_PER_DIV, exPerDivSource: "fallback", rates };
}
