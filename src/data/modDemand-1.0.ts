/**
 * Which modifiers buyers pay for, per item class, read from the market of 2026-12-25 (Conquerors of Wraeclast): 30
 * rares of each class asking 200 div or more, one per seller at most, against how often each modifier rolls.
 * "wanted" turns up at least twice as often as its odds say and mostly in its two best tiers, "filler" less than half as often.
 * Everything in between is too close to call from 30 items and is left out.
 */
const MOD_DEMAND: Record<string, { wanted: readonly string[]; filler: readonly string[] }> = {
  "Gloves": {
    wanted: [
      "#% increased effect of socketed augment items",
      "# to level of all melee skills",
      "#% increased attack speed",
      "#% increased armour",
    ],
    filler: [
      "# to maximum mana",
      "gain # life per enemy killed",
      "gain # mana per enemy killed",
      "# to accuracy rating",
    ],
  },
  "Boots": {
    wanted: [
      "immune to chill",
      "#% increased effect of socketed augment items",
      "#% increased movement speed",
      "gain deflection rating equal to #% of evasion rating",
    ],
    filler: [
      "# to maximum mana",
      "# to stun threshold",
      "# life regeneration per second",
    ],
  },
  "Rings": {
    wanted: [
      "#% increased mana cost efficiency of spells",
      "#% increased maximum mana",
      "#% to all elemental resistances",
      "#% increased rarity of items found",
    ],
    filler: [
      "# to strength",
      "# to dexterity",
      "# to maximum life",
      "# to evasion rating",
      "# life regeneration per second",
    ],
  },
  "Amulets": {
    wanted: [
      "#% to maximum quality",
      "#% increased global armour, evasion and energy shield",
      "# to level of all melee skills",
      "# to level of all projectile skills",
      "# to spirit",
    ],
    filler: [
      "# to dexterity",
      "#% to fire resistance",
      "# to maximum mana",
      "# life regeneration per second",
      "#% increased spell damage",
    ],
  },
  "Body Armours": {
    wanted: [
      "#% of armour also applies to elemental damage",
      "# to spirit",
      "#% to chaos resistance",
      "#% increased armour",
    ],
    filler: [
      "# to stun threshold",
      "# to # physical thorns damage",
      "# life regeneration per second",
    ],
  },
  "Helmets": {
    wanted: [
      "# to level of all minion skills",
      "#% increased energy shield",
      "#% increased rarity of items found",
      "#% to chaos resistance",
    ],
    filler: [
      "# life regeneration per second",
      "# to accuracy rating",
    ],
  },
};

/** At least a good modifier's worth, and at most what a leech or stun modifier is worth. */
const WANTED_WORTH = 2.4;
const FILLER_WORTH = 0.48;

/** Corrects a modifier's worth by rule where the market clearly disagrees. */
export function demandWorth(itemClass: string | null, line: string, byRule: number): number {
  const demand = MOD_DEMAND[itemClass ?? ""];
  const template = line.replace(/\s*\([^)]*\)/g, "").replace(/[+-]?\d+(?:\.\d+)?/g, "#").toLowerCase().trim();
  if (demand?.wanted.includes(template)) return Math.max(byRule, WANTED_WORTH);
  if (demand?.filler.includes(template)) return Math.min(byRule, FILLER_WORTH);
  return byRule;
}
