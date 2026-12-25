import { fetchPoe2ScoutPrices } from "../meta/fetchers.js";
import { isGearClass } from "../trade/url.js";
import type { ParsedPoe2Item } from "../types.js";

/** A price known by name alone, without searching for similar items. */
export interface KnownPrice {
  /** "market": every copy is the same (currency, runes, uncut gems). "typical": a unique, whose copies differ. "one_of": an unidentified unique. */
  kind: "market" | "typical" | "one_of";
  name: string;
  /** Price of one. For "one_of", the most expensive one it can be. */
  eachEx: number;
  eachDiv: number;
  eachChaos: number;
  /** How many are on the market at that price; a handful means the price is unsure. */
  quantity: number;
  /** How many the player holds. */
  stack: number;
  /** For "one_of": everything it can be, dearest first. */
  options?: Array<{ name: string; eachDiv: number }>;
}

interface Entry {
  name: string;
  priceEx: number;
  quantity: number;
}

const BULK = ["currency", "fragments", "runes", "essences", "ritual", "uncutgems", "lineagesupportgems", "delirium", "breach", "expedition", "abyss", "ultimatum", "vaultkeys", "incursion", "idol", "verisium"];
const UNIQUE_CATEGORY: Array<[RegExp, string]> = [
  [/ring|amulet|belt/i, "accessory"],
  [/jewel/i, "jewel"],
  [/flask|charm/i, "flask"],
  [/relic/i, "sanctum"],
  [/armour|glove|boot|helmet|shield|buckler|foc(?:us|i)|quiver/i, "armour"],
];
const TTL_MS = 30 * 60_000;

const book = new Map<string, { at: number; items: Promise<Entry[]> }>();

function readCategory(category: string, league: string, fetchImpl?: typeof fetch): Promise<Entry[]> {
  const load = async () =>
    (await fetchPoe2ScoutPrices({ league, category, ...(fetchImpl ? { fetchImpl } : {}) })).items.flatMap((i) => (i.priceEx ? [{ name: i.name, priceEx: i.priceEx, quantity: i.quantity ?? 0 }] : []));
  if (fetchImpl) return load().catch(() => []);
  const key = `${league}|${category}`;
  const hit = book.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.items;
  const items = load().catch(() => {
    // Keep what was there, or try again next time.
    if (hit) book.set(key, { ...hit, at: Date.now() });
    else book.delete(key);
    return hit?.items ?? [];
  });
  // An old price now beats a new one in ten seconds: the refresh serves the next item.
  book.set(key, { at: Date.now(), items: hit?.items ?? items });
  if (hit) void items.then(() => book.set(key, { at: Date.now(), items }));
  return hit?.items ?? items;
}

const plain = (name: string) => name.toLowerCase().replace(/’/g, "'").replace(/\s+/g, " ").trim();

/** True for things that trade by name: currency, runes, gems, fragments. Equipment and maps are priced by what they have. */
export function tradesByName(item: ParsedPoe2Item): boolean {
  return item.rarity === "normal" && !isGearClass(item.itemClass) && !/waystone|tablet/i.test(item.itemClass ?? "");
}

export async function findKnownPrice(item: ParsedPoe2Item, league: string, fetchImpl?: typeof fetch): Promise<KnownPrice | null> {
  const currency = await readCategory("currency", league, fetchImpl);
  const orb = (name: string) => currency.find((e) => e.name === name)?.priceEx;
  const [divine, chaos] = [orb("Divine Orb"), orb("Chaos Orb")];
  if (!divine || !chaos) return null;
  const price = (ex: number) => ({ eachEx: ex, eachDiv: ex / divine, eachChaos: ex / chaos });
  if (item.rarity === "unique") {
    const category = UNIQUE_CATEGORY.find(([type]) => type.test(item.itemClass ?? ""))?.[1] ?? "weapon";
    const entries = await readCategory(category, league, fetchImpl);
    if (/^Unidentified$/m.test(item.raw)) {
      const base = ` ${plain(item.baseType || item.name || "")}`;
      const options = entries.filter((e) => plain(e.name).endsWith(base)).sort((a, b) => b.priceEx - a.priceEx);
      if (options.length === 0) return null;
      return { kind: "one_of", name: item.baseType, ...price(options[0]!.priceEx), quantity: options[0]!.quantity, stack: 1, options: options.map((o) => ({ name: o.name.slice(0, -base.length), eachDiv: o.priceEx / divine })) };
    }
    const found = entries.find((e) => plain(e.name) === plain(`${item.name} ${item.baseType}`));
    return found ? { kind: "typical", name: item.name!, ...price(found.priceEx), quantity: found.quantity, stack: 1 } : null;
  }
  if (!tradesByName(item)) return null;
  const level = item.raw.match(/^(?:Item )?Level: (\d+)/m)?.[1];
  const name = item.name || item.baseType;
  // Uncut gems are sold per level, and the market writes it into the name.
  const names = [plain(name), ...(level ? [plain(`${name} (Level ${level})`)] : [])];
  const lists = await Promise.all(BULK.map((category) => readCategory(category, league, fetchImpl)));
  const found = lists.flat().find((e) => names.includes(plain(e.name)));
  const stack = Number(item.raw.match(/^Stack Size: ([\d,.\s]+)\//m)?.[1]?.replace(/\D/g, "")) || 1;
  return found ? { kind: "market", name: found.name, ...price(found.priceEx), quantity: found.quantity, stack } : null;
}

/** Reads the whole book ahead of time, so the first item does not wait for it. */
export async function warmPriceBook(league: string): Promise<void> {
  await Promise.all([...BULK, ...new Set([...UNIQUE_CATEGORY.map(([, c]) => c), "weapon"])].map((c) => readCategory(c, league)));
}
