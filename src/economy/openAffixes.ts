import type { ParsedPoe2Item } from "../types.js";

/** Room for more modifiers. `any` stands in when a plain copy does not say which side its modifiers are on. */
export interface OpenAffixes {
  prefix?: number;
  suffix?: number;
  any?: number;
}

/** Most prefixes and most suffixes a rare can have; some bases move that by one ("-1 Prefix Modifier allowed"). */
function rareCaps(isJewel: boolean, implicits: readonly string[]): { prefix: number; suffix: number } {
  const most = isJewel ? 2 : 3;
  const shift = (side: string) => implicits.reduce((sum, l) => sum + Number(l.match(new RegExp(`([+-]\\d+) ${side} Modifiers? allowed`, "i"))?.[1] ?? 0), 0);
  return { prefix: Math.max(0, most + shift("Prefix")), suffix: Math.max(0, most + shift("Suffix")) };
}

/** Open slots of a rare that can still be crafted; null when there are none. */
export function openAffixes(item: ParsedPoe2Item, isJewel: boolean): OpenAffixes | null {
  if (item.rarity !== "rare" || item.corrupted || item.mirrored || item.sanctified || /^Unidentified$/m.test(item.raw)) return null;
  const caps = rareCaps(isJewel, item.implicits);
  // Both lines of a two-line modifier carry the same hint.
  const sides = [...new Set(Object.values(item.affixHints ?? {}))].map((h) => h.side);
  const lines = new Set([...item.explicits, ...item.desecrated, ...(item.fracturedMods ?? [])]).size;
  const free = (side: "prefix" | "suffix") => Math.max(0, caps[side] - sides.filter((s) => s === side).length);
  const open: OpenAffixes = sides.length > 0 ? { prefix: free("prefix"), suffix: free("suffix") } : { any: Math.max(0, caps.prefix + caps.suffix - lines) };
  return Object.values(open).some((n) => n > 0) ? open : null;
}

/** The same for a listing, read from the tier of each modifier ("P3", "S1"); undefined when it shows no tiers. */
export function listingOpenAffixes(item: Record<string, unknown>, isJewel: boolean, implicits: readonly string[]): { prefix: number; suffix: number } | undefined {
  if (item.corrupted || item.mirrored || item.duplicated || item.sanctified) return { prefix: 0, suffix: 0 };
  const used = new Set<string>();
  for (const list of [item.explicitMods, item.fracturedMods, item.desecratedMods, item.craftedMods]) {
    for (const line of Array.isArray(list) ? list : []) {
      const parts = (line as { mods?: unknown } | null)?.mods;
      for (const m of Array.isArray(parts) ? (parts as Array<{ name?: unknown; tier?: unknown }>) : []) {
        if (typeof m?.tier === "string" && /^[PS]\d/.test(m.tier)) used.add(`${m.tier}|${String(m.name)}`);
      }
    }
  }
  if (used.size === 0) return undefined;
  const caps = rareCaps(isJewel, implicits);
  const free = (side: "prefix" | "suffix", letter: string) => Math.max(0, caps[side] - [...used].filter((u) => u.startsWith(letter)).length);
  return { prefix: free("prefix", "P"), suffix: free("suffix", "S") };
}
