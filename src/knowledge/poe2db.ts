/**
 * Read-only poe2db.tw lookups (zero deps): the full modifier pool of an item type, and any page as compact text.
 * At most one request per second; pages are cached on disk for a day.
 */

import { readResponseTextWithCap } from "../net/httpLimits.js";
import { resolveUserAgent } from "../net/userAgent.js";
import { readTrade2DiskCache, writeTrade2DiskCache } from "../trade/diskCache.js";

const SITE = "https://poe2db.tw/us/";
const CDN = "https://cdn.poe2db.tw/";
const CACHE_NAMESPACE = "poe2db";
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PAGE_BYTES = 8 * 1024 * 1024;
const MIN_REQUEST_GAP_MS = 1000;
const REQUEST_TIMEOUT_MS = 20_000;

export interface Poe2dbOptions {
  fetchImpl?: typeof fetch;
  cacheDir?: string;
  noCache?: boolean;
  sleepImpl?: (ms: number) => Promise<void>;
}

export class Poe2dbError extends Error {
  readonly code = "poe2db_error";
}

export interface Poe2dbModifier {
  text: string;
  /** Affix name, or the essence that adds it. */
  name: string;
  /** Where it comes from: normal, corrupted, corruption_upgrade, desecrated, bloodmark, essence, ... */
  source: string;
  side: "prefix" | "suffix" | null;
  item_level: number;
  /** Relative chance; 0 or 1 where the site gives none. */
  weight: number;
  family: string;
  tags: string[];
}

export interface Poe2dbModifierResult {
  item_type: string;
  total: number;
  sources: Record<string, number>;
  modifiers: Poe2dbModifier[];
  truncated: boolean;
  url: string;
}

export interface Poe2dbPageResult {
  title: string;
  category: string | null;
  card: string[];
  sections: Array<{ title: string; rows: string[] }>;
  section_titles: string[];
  truncated: boolean;
  url: string;
}

let nextRequestAt = 0;

async function getText(url: string, opts: Poe2dbOptions): Promise<string | null> {
  const cacheOpts = { cacheDir: opts.cacheDir, noCache: opts.noCache };
  const cached = readTrade2DiskCache<string>(CACHE_NAMESPACE, url, cacheOpts);
  if (typeof cached === "string") return cached;
  const wait = Math.max(0, nextRequestAt - Date.now());
  nextRequestAt = Date.now() + wait + MIN_REQUEST_GAP_MS;
  if (wait > 0) await (opts.sleepImpl ?? ((ms: number) => new Promise((r) => setTimeout(r, ms))))(wait);
  const res = await (opts.fetchImpl ?? fetch)(url, {
    headers: { "user-agent": resolveUserAgent() },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).catch((err: unknown) => {
    throw new Poe2dbError(`poe2db.tw could not be reached (${err instanceof Error ? err.message : "network error"}).`);
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Poe2dbError(`poe2db.tw answered HTTP ${res.status}.`);
  const text = await readResponseTextWithCap(res, MAX_PAGE_BYTES, "poe2db page");
  writeTrade2DiskCache(CACHE_NAMESPACE, url, text, CACHE_TTL_MS, cacheOpts);
  return text;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', nbsp: " ", ndash: "-", mdash: "-" };

function toLines(html: string): string[] {
  return html
    .replace(/<(script|style)\b.*?<\/\1>/gs, "")
    .replace(/<br\s*\/?>|<\/(?:div|p|li|tr|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&([a-z]+);/gi, (m, n: string) => ENTITIES[n.toLowerCase()] ?? m)
    .replace(/[\u2013\u2014]/g, "-")
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/** Reads the JSON object that starts at `start`, ignoring what follows it. */
function readJsonObject(text: string, start: number): Record<string, unknown> | null {
  let depth = 0;
  let quoted = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === "\\") i++;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) {
      try {
        return JSON.parse(text.slice(start, i + 1)) as Record<string, unknown>;
      } catch {
        return null;
      }
    }
  }
  return null;
}

const words = (s: string) => s.toLowerCase().replace(/['\u2019]/g, "").split(/[^a-z0-9]+/).filter(Boolean);

interface IndexEntry {
  label: string;
  value: string;
  desc: string;
}

/** Best match for a name in the site's own search index. */
async function findEntry(name: string, opts: Poe2dbOptions): Promise<IndexEntry | null> {
  // The index file's name changes with every site update: a page names the script, the script names the index.
  const script = (await getText(`${SITE}Modifiers`, opts))?.match(/poedb_header\.[a-z0-9]+\.js/)?.[0];
  const file = script && (await getText(`${CDN}js/${script}`, opts))?.match(/autocompletecb_us\.[a-z0-9]+\.json/)?.[0];
  const text = file ? await getText(`${CDN}json/${file}`, opts) : null;
  let index: IndexEntry[];
  try {
    index = JSON.parse(text ?? "[]") as IndexEntry[];
  } catch {
    return null;
  }
  const wanted = words(name);
  if (wanted.length === 0) return null;
  const key = wanted.join(" ");
  const matches = index.filter((e) => {
    const have = words(e.label);
    return wanted.every((w) => have.some((h) => h.startsWith(w)));
  });
  return matches.find((e) => words(e.label).join(" ") === key) ?? matches.sort((a, b) => a.label.length - b.label.length)[0] ?? null;
}

const slug = (name: string) => encodeURIComponent(name.trim().replace(/['\u2019]/g, "").replace(/\s+/g, "_"));

/** Page names for the ways players and item copies write an item type. */
const TYPE_PAGES: Record<string, string> = {
  focus: "Foci", staff: "Staves", quarterstaff: "Quarterstaves", warstaff: "Quarterstaves", jewel: "Ruby", shield: "Tower_Shields", tablet: "Breach_Tablet",
};
const ARMOUR_TYPES = ["Gloves", "Boots", "Body_Armours", "Helmets"];

/** "Ring" -> "Rings", "Gloves (int)" -> "Gloves_int". Armour without attributes means the page with every attribute it can have. */
function modifierPage(itemType: string): string {
  const parts = itemType.toLowerCase().match(/[a-z]+(?:-[a-z]+)?/g) ?? [];
  const attrs = ["str", "dex", "int"].filter((a) => parts.some((p) => p === a || p.startsWith(a === "str" ? "strength" : a === "dex" ? "dexterity" : "intelligence")));
  const base = parts.filter((p) => !/^(?:str|dex|int|strength|dexterity|intelligence)$/.test(p));
  const title = (p: string) => p.replace(/(^|-)([a-z])/g, (_, a: string, b: string) => a + b.toUpperCase());
  const name = TYPE_PAGES[base.join(" ")] ?? base.map(title).join("_").replace(/^(Body_Armour|Helmet|Amulet|Ring|Belt|Bow|Crossbow|Wand|Sceptre|Spear|Talisman|Quiver|Buckler|Flail|Dagger|Claw|Trap|Charm|Waystone|.*_(?:Sword|Axe|Mace|Shield|Flask))$/, "$1s");
  return ARMOUR_TYPES.includes(name) ? `${name}_${attrs.length > 0 ? attrs.join("_") : name === "Body_Armours" ? "str_dex_int" : "str_dex"}` : name;
}

/** Every modifier an item type can have, from every source, filtered by the words, side and item level asked for. */
export async function fetchPoe2dbModifiers(
  query: { item_type: string; search?: string; source?: string; side?: string; item_level?: number; limit?: number },
  opts: Poe2dbOptions = {},
): Promise<Poe2dbModifierResult> {
  const page = modifierPage(query.item_type);
  const html = await getText(`${SITE}${page}`, opts);
  const start = html?.indexOf("new ModsView(") ?? -1;
  const data = html && start >= 0 ? readJsonObject(html, html.indexOf("{", start)) : null;
  if (!data) throw new Poe2dbError(`poe2db.tw has no modifier table for "${query.item_type}". Use an item type such as "Rings", "Gloves int" or "Two Hand Swords".`);

  const all: Poe2dbModifier[] = [];
  for (const [source, list] of Object.entries(data)) {
    if (!Array.isArray(list)) continue;
    for (const m of list as Array<Record<string, unknown>>) {
      if (typeof m?.str !== "string") continue;
      const side = String(m.ModGenerationTypeID ?? "");
      all.push({
        text: toLines(m.str).join(" / "),
        name: toLines(String(m.Name ?? "")).join(" "),
        source,
        side: side === "1" ? "prefix" : side === "2" ? "suffix" : null,
        item_level: Number(m.Level) || 0,
        weight: Number(m.DropChance) || 0,
        family: Array.isArray(m.ModFamilyList) ? m.ModFamilyList.join(", ") : "",
        tags: Array.isArray(m.mod_no) ? m.mod_no.flatMap((t) => toLines(String(t))) : [],
      });
    }
  }
  const search = words(query.search ?? "");
  const found = all.filter((m) => {
    const have = words(`${m.text} ${m.name} ${m.tags.join(" ")} ${m.family}`);
    return (
      search.every((w) => have.some((h) => h.startsWith(w))) &&
      (!query.source || m.source === query.source) &&
      (!query.side || m.side === query.side) &&
      (query.item_level == null || m.item_level <= query.item_level)
    );
  });
  const sources: Record<string, number> = {};
  for (const m of found) sources[m.source] = (sources[m.source] ?? 0) + 1;
  const limit = Math.min(Math.max(1, query.limit ?? 40), 100);
  // Highest tiers first within a family, families in the site's order.
  const order = new Map([...new Set(found.map((m) => `${m.source}|${m.family}`))].map((k, i) => [k, i]));
  const sorted = [...found].sort((a, b) => order.get(`${a.source}|${a.family}`)! - order.get(`${b.source}|${b.family}`)! || b.item_level - a.item_level);
  return { item_type: page.replace(/_/g, " "), total: found.length, sources, modifiers: sorted.slice(0, limit), truncated: found.length > limit, url: `${SITE}${page}#ModifiersCalc` };
}

const MAX_CARD_LINES = 60;

/** Any page (unique, base, gem, currency, monster, keyword) as its item card and tables. */
export async function fetchPoe2dbPage(query: { name: string; section?: string; limit?: number }, opts: Poe2dbOptions = {}): Promise<Poe2dbPageResult> {
  const entry = await findEntry(query.name, opts);
  const path = entry ? encodeURI(entry.value) : slug(query.name);
  const html = await getText(`${SITE}${path}`, opts);
  if (!html) throw new Poe2dbError(`poe2db.tw has no page for "${query.name}".`);
  const body = html.slice(Math.max(0, html.indexOf("<body")));
  const cardStart = body.search(/<div class="[^"]*newItemPopup/);
  const headers = [...body.matchAll(/<h5[^>]*class="card-header"[^>]*>(.*?)<\/h5>/gs)];
  const cardEnd = body.indexOf("itemboximage", cardStart);
  const card = cardStart < 0 ? [] : toLines(body.slice(cardStart, cardEnd > cardStart ? body.lastIndexOf("<", cardEnd) : (headers[0]?.index ?? cardStart + 20_000)));

  const limit = Math.min(Math.max(1, query.limit ?? 15), 100);
  let truncated = false;
  const sections = headers.map((h, i) => {
    const html = body.slice(h.index + h[0].length, headers[i + 1]?.index ?? body.indexOf("<footer", h.index));
    const rows = html.includes("<tr")
      ? [...html.matchAll(/<tr[^>]*>(.*?)<\/tr>/gs)].map((r) => [...r[1]!.matchAll(/<t[dh][^>]*>(.*?)<\/t[dh]>/gs)].map((c) => toLines(c[1]!).join(" / ")).join(" | "))
      : toLines(html);
    return { title: toLines(h[1]!).join(" "), rows: rows.filter((r) => r.replace(/[\s|]/g, "")) };
  }).filter((s, i, list) => s.rows.length > 0 && list.findIndex((o) => o.title === s.title && o.rows.join() === s.rows.join()) === i);
  const wanted = words(query.section ?? "");
  const chosen = wanted.length > 0 ? sections.filter((s) => wanted.every((w) => words(s.title).some((h) => h.startsWith(w)))) : sections.slice(0, 6);
  return {
    title: entry?.label ?? query.name,
    category: entry?.desc ?? null,
    card: card.slice(0, MAX_CARD_LINES),
    sections: chosen.map((s) => {
      if (s.rows.length > limit) truncated = true;
      return { title: s.title, rows: s.rows.slice(0, limit) };
    }),
    section_titles: sections.map((s) => s.title),
    truncated: truncated || (wanted.length === 0 && sections.length > 6),
    url: `${SITE}${path}`,
  };
}
