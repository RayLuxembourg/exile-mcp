/** What the 49 highest-damage characters of six classes wore on 2026-12-25 (Conquerors of Wraeclast, poe.ninja). No player or item names of rares are kept. */
export interface TopBuildItem {
  /** Unique name; absent for rares. */
  name?: string;
  itemClass: string;
  /** How many of the characters wear one. */
  worn: number;
  /** Modifiers most of these rares share, with the share that has them. */
  common?: ReadonlyArray<{ mod: string; share: number }>;
  /** The most typical one, as the game copies it. */
  text: string;
}

export const TOP_BUILD_COUNT = 49;

export const TOP_BUILD_GEAR: readonly TopBuildItem[] = [
  {
    "name": "Greentusk",
    "itemClass": "One Hand Swords",
    "worn": 43,
    "text": "Item Class: One Hand Swords\nRarity: Unique\nGreentusk\nSanctuary Sword\n--------\nPhysical Damage: 18-33 (augmented)\nCritical Hit Chance: 5.00%\nAttacks per Second: 1.61 (augmented)\n--------\nRequires: Level 10, Str 11, Dex 15\n--------\nItem Level: 81\n--------\nParried lasts for an additional +2 seconds (implicit)\n--------\nAdds 8 to 16 Physical Damage\n11% increased Attack Speed\n+16 to Dexterity\nEngage applies Parried on Hit while in Off-hand\n Hits do not remove the Parried Debuff while in your Main Hand\n All Hits count as Consuming the Parried Debuff while in your Main Hand"
  },
  {
    "name": "Heart of the Well",
    "itemClass": "Jewels",
    "worn": 43,
    "text": "Item Class: Jewels\nRarity: Unique\nHeart of the Well\nDiamond\n--------\nQuality (Chaos Modifiers): +19% (augmented)\nLimited to: 1\n--------\nItem Level: 82\n--------\nGain 15% of Damage as Extra Fire Damage (desecrated)\nGain 15% of Damage as Extra Chaos Damage (desecrated)\n7% increased Critical Damage Bonus (desecrated)\n3% increased Attack Speed (desecrated)"
  },
  {
    "name": "Pale Sovereign's Demand",
    "itemClass": "Jewels",
    "worn": 38,
    "text": "Item Class: Jewels\nRarity: Unique\nPale Sovereign's Demand\nDiamond\n--------\nLimited to: 1\n--------\nItem Level: 82\n--------\nGrants Lesser Assault Affinity\nGrants Moderate Enhancement Affinity\nGrants Greater Assault Affinity"
  },
  {
    "name": "Mageblood",
    "itemClass": "Belts",
    "worn": 37,
    "text": "Item Class: Belts\nRarity: Unique\nMageblood\nUtility Belt\n--------\nRequires: Level 55\n--------\nItem Level: 83\n--------\nHas 2 Charm Slots (implicit)\n20% of Flask Recovery applied Instantly (implicit)\n--------\nLegacy of Diamond\nLegacy of Diamond\nLegacy of Silver\nLegacy of Quicksilver\nAll Mage's Legacies have 39% increased effect per duplicate Mage's Legacy you have"
  },
  {
    "name": "Prism of Belief",
    "itemClass": "Jewels",
    "worn": 37,
    "text": "Item Class: Jewels\nRarity: Unique\nPrism of Belief\nDiamond\n--------\nLimited to: 1\n--------\nItem Level: 84\n--------\n+3 to Level of all Eviscerate Skills\n--------\nCorrupted"
  },
  {
    "name": "Nascent Hope",
    "itemClass": "Charms",
    "worn": 34,
    "text": "Item Class: Charms\nRarity: Unique\nNascent Hope\nThawing Charm\n--------\nLasts 3 Seconds\nConsumes 40 of 40 Charges on use\nCurrently has 40 Charges\n--------\nRequires: Level 12\n--------\nItem Level: 80\n--------\nUsed when you become Frozen (implicit)\n--------\n20% Chance to gain a charge when you kill an enemy\nEnergy Shield Recharge starts on use"
  },
  {
    "name": "Morior Invictus",
    "itemClass": "Body Armours",
    "worn": 28,
    "text": "Item Class: Body Armours\nRarity: Unique\nMorior Invictus\nGrand Regalia\n--------\nQuality: +21% (augmented)\nArmour: 1288 (augmented)\nEvasion Rating: 1168 (augmented)\nEnergy Shield: 354 (augmented)\n--------\nRequires: Level 65, Str 41, Dex 41, Int 41\n--------\nSockets: S S S S S\n--------\nItem Level: 84\n--------\n100% increased Armour, Evasion and Energy Shield (rune)\n--------\n385% increased Armour, Evasion and Energy Shield\n+13 to Spirit per Socket filled\n+7 to all Attributes per Socket filled\n+10% to all Elemental Resistances per Socket filled\n--------\nCorrupted"
  },
  {
    "name": "Rite of Passage",
    "itemClass": "Charms",
    "worn": 21,
    "text": "Item Class: Charms\nRarity: Unique\nRite of Passage\nGolden Charm\n--------\nLasts 1 Second\nConsumes 80 of 80 Charges on use\nCurrently has 54 Charges\n--------\nRequires: Level 50\n--------\nItem Level: 80\n--------\nUsed when you kill a Rare or Unique enemy (implicit)\n--------\nPossessed by Spirit Of The Boar for 20 seconds on use"
  },
  {
    "name": "Kalandra's Touch",
    "itemClass": "Rings",
    "worn": 19,
    "text": "Item Class: Rings\nRarity: Unique\nKalandra's Touch\nRing\n--------\nItem Level: 80\n--------\nReflects opposite Ring"
  },
  {
    "name": "From Nothing",
    "itemClass": "Jewels",
    "worn": 19,
    "text": "Item Class: Jewels\nRarity: Unique\nFrom Nothing\nDiamond\n--------\nLimited to: 1\nRadius: Small\n--------\nItem Level: 81\n--------\n+5 to Dexterity (enchant)\n--------\nPassives in Radius of Withering Disintegration can be Allocated\nwithout being connected to your tree\n--------\nTwice Corrupted"
  },
  {
    "name": "Original Sin",
    "itemClass": "Rings",
    "worn": 19,
    "text": "Item Class: Rings\nRarity: Unique\nOriginal Sin\nAmethyst Ring\n--------\nQuality (Chaos Modifiers): +20% (augmented)\n--------\nRequires: Level 20\n--------\nItem Level: 80\n--------\n+15% to Chaos Resistance (implicit)\n--------\n138% of Elemental Damage Converted to Chaos Damage\n+28% to Chaos Resistance\nChaos Resistance of Enemies in your Presence is 0\n--------\nCorrupted"
  },
  {
    "name": "Constricting Command",
    "itemClass": "Helmets",
    "worn": 18,
    "text": "Item Class: Helmets\nRarity: Unique\nConstricting Command\nViper Cap\n--------\nQuality: +20% (augmented)\nEvasion Rating: 215 (augmented)\n--------\nRequires: Level 65, Dex 54\n--------\nSockets: S\n--------\nItem Level: 80\n--------\n+50 to all Attributes (rune)\n--------\n+113 to maximum Life\n+12 to all Attributes\n10.6 Life Regeneration per second\nRequire 4 fewer enemies to be Surrounded"
  },
  {
    "name": "Megalomaniac",
    "itemClass": "Jewels",
    "worn": 17,
    "text": "Item Class: Jewels\nRarity: Unique\nMegalomaniac\nDiamond\n--------\nLimited to: 1\n--------\nItem Level: 80\n--------\nAllocates Dangerous Blossom (enchant)\nAllocates Forcewave (enchant)\n--------\nCorrupted"
  },
  {
    "name": "Beira's Anguish",
    "itemClass": "Charms",
    "worn": 17,
    "text": "Item Class: Charms\nRarity: Unique\nBeira's Anguish\nDousing Charm\n--------\nLasts 3 Seconds\nConsumes 30 of 40 Charges on use\nCurrently has 40 Charges\n--------\nRequires: Level 32\n--------\nItem Level: 79\n--------\nUsed when you become Ignited (implicit)\n--------\n25% Chance to gain a charge when you kill an enemy\nCreates Ignited Ground for 4 seconds when used, Igniting enemies as though dealing Fire damage equal to 500% of your maximum Life"
  },
  {
    "name": "The Fall of the Axe",
    "itemClass": "Charms",
    "worn": 16,
    "text": "Item Class: Charms\nRarity: Unique\nThe Fall of the Axe\nSilver Charm\n--------\nQuality: +21% (augmented)\nLasts 3.60 Seconds\nConsumes 20 of 40 Charges on use\nCurrently has 40 Charges\n--------\nRequires: Level 10\n--------\nItem Level: 80\n--------\nUsed when you are affected by a Slow (implicit)\n--------\nGrants Onslaught during effect\n--------\nCorrupted"
  },
  {
    "name": "For Utopia",
    "itemClass": "Charms",
    "worn": 15,
    "text": "Item Class: Charms\nRarity: Unique\nFor Utopia\nStone Charm\n--------\nLasts 3 Seconds\nConsumes 20 of 40 Charges on use\nCurrently has 40 Charges\n--------\nRequires: Level 8\n--------\nItem Level: 80\n--------\nUsed when you become Stunned (implicit)\n--------\nDefend with 200% of Armour during effect"
  },
  {
    "name": "Lavianga's Spirits",
    "itemClass": "Mana Flasks",
    "worn": 15,
    "text": "Item Class: Mana Flasks\nRarity: Unique\nLavianga's Spirits\nGargantuan Mana Flask\n--------\nQuality: +20% (augmented)\nRecovers 67 Mana every 2 Seconds\nConsumes 10 of 75 Charges on use\nCurrently has 75 Charges\n--------\nRequires: Level 49\n--------\nItem Level: 79\n--------\nThis Flask cannot be Used but applies its Effect constantly\n70% reduced Amount Recovered"
  },
  {
    "name": "Agnar",
    "itemClass": "Two Hand Swords",
    "worn": 12,
    "text": "Item Class: Two Hand Swords\nRarity: Unique\nAgnar\nRunemastered Vampiric Longsword\n--------\nQuality: +20% (augmented)\nCold Damage: 91-152 (cold)\nCritical Hit Chance: 15.31% (augmented)\nAttacks per Second: 1.25\n--------\nRequires: Level 65, Str 94, Dex 52\n--------\nSockets: S S S\n--------\nItem Level: 81\n--------\nGain 13% of Damage as Extra Chaos Damage (rune)\n50% increased Attack Damage against Rare or Unique Enemies (rune)\n+1 to Level of all Strike Skill Gems (rune)\n--------\nLeeches 10.85% of Physical Damage as Life (implicit)\n--------\nGrants Skill: Level 18 Fangs of Agnar\n--------\nHits with this Weapon have 4 to 7 Added Cold Damage per Player Level\n+7.81% to Critical Hit Chance\n+18% to Critical Damage Bonus\nHits with this Weapon Penetrate 50% Cold Resistance against Frozen Enemies\n100% increased Immobilisation Buildup\nLife Leech recovers based on your Cold damage as well as Physical damage\n--------\nCorrupted"
  },
  {
    "name": "Arakaali's Gift",
    "itemClass": "Charms",
    "worn": 9,
    "text": "Item Class: Charms\nRarity: Unique\nArakaali's Gift\nAntidote Charm\n--------\nLasts 3 Seconds\nConsumes 20 of 40 Charges on use\nCurrently has 40 Charges\n--------\nRequires: Level 24\n--------\nItem Level: 81\n--------\nUsed when you become Poisoned (implicit)\n--------\nRecover Life equal to 56% of Mana Flask's Recovery Amount when used\nRecover Mana equal to 16% of Life Flask's Recovery Amount when used"
  },
  {
    "name": "Sanguis Heroum",
    "itemClass": "Charms",
    "worn": 9,
    "text": "Item Class: Charms\nRarity: Unique\nSanguis Heroum\nStaunching Charm\n--------\nLasts 3 Seconds\nConsumes 30 of 40 Charges on use\nCurrently has 40 Charges\n--------\nRequires: Level 18\n--------\nItem Level: 80\n--------\nUsed when you start Bleeding (implicit)\n--------\nGains 0.20 Charges per Second\nCreates Consecrated Ground on use"
  },
  {
    "name": "Cradle of Blood",
    "itemClass": "Life Flasks",
    "worn": 7,
    "text": "Item Class: Life Flasks\nRarity: Unique\nCradle of Blood\nAnemic Flask\n--------\nConsumes 0 of 250 Charges on use\nCurrently has 250 Charges\n--------\nRequires: Level 60\n--------\nItem Level: 82\n--------\nNo Mana Recovery\nGains 5 Charges when you use a skill per 1% of maximum Life in that Skill's Upfront Cost\n400% increased maximum Charges\nRequires no charge to use\nCannot be used more than once per second\nConsumes all charges when used to grant Bloodwell for 11 seconds"
  },
  {
    "name": "Amor Mandragora",
    "itemClass": "Talismans",
    "worn": 6,
    "text": "Item Class: Talismans\nRarity: Unique\nAmor Mandragora\nChangeling Talisman\n--------\nPhysical Damage: 28-40 (augmented)\nCritical Hit Chance: 8.00%\nAttacks per Second: 1.25\n--------\nItem Level: 81\n--------\nAdds 20 to 27 Physical Damage\n+12 to Intelligence\n12% increased Skill Effect Duration\nEnemies in your Presence are Hindered\nGain 1 Druidic Prowess for every 20 total Rage spent"
  },
  {
    "name": "Oro's Sacrifice",
    "itemClass": "Two Hand Swords",
    "worn": 6,
    "text": "Item Class: Two Hand Swords\nRarity: Unique\nOro's Sacrifice\nTwilight Longsword\n--------\nFire Damage: 254-367 (fire)\nCritical Hit Chance: 5.00%\nAttacks per Second: 1.53 (augmented)\n--------\nRequires: Level 54, Str 62, Dex 44\n--------\nSockets: S\n--------\nItem Level: 79\n--------\nBejewelled (implicit)\n--------\nGrants Skill: Level 20 Infernal Step\n--------\nNo Physical Damage\nAdds 254 to 367 Fire Damage\n22% increased Attack Speed\nHits with this Weapon always Ignite targets that are on Full Life\nGain 12% of Damage as Extra Fire Damage per Sacrificial Flame\nGain 1 Frenzy Charge every 1 second while at maximum Sacrificial Flame"
  },
  {
    "name": "Flesh Crucible",
    "itemClass": "Jewels",
    "worn": 6,
    "text": "Item Class: Jewels\nRarity: Unique\nFlesh Crucible\nDiamond\n--------\nLimited to: 1\n--------\nItem Level: 82\n--------\n15% less Movement Speed\nGiant's Blood\n--------\nCorrupted"
  },
  {
    "name": "Benevolence",
    "itemClass": "One Hand Swords",
    "worn": 6,
    "text": "Item Class: One Hand Swords\nRarity: Unique\nBenevolence\nCommander Sword\n--------\nQuality: +20% (augmented)\nPhysical Damage: 48-65 (augmented)\nChaos Damage: 135-277\nCritical Hit Chance: 17.89% (augmented)\nAttacks per Second: 1.45\n--------\nRequires: Level 54, Str 44, Dex 62\n--------\nSockets: S\n--------\nItem Level: 81\n--------\n50% chance when you gain a Power Charge to gain an additional Power Charge (rune)\n--------\nRallies for 10% of Weapon Damage (implicit)\n--------\nGrants Skill: Level 18 Tear Through Reality\n--------\n+12.89% to Critical Hit Chance\nAdds 135 to 277 Chaos damage\n205% increased Magnitude of Ignite inflicted with this weapon\nChaos Incarnate"
  },
  {
    "name": "Plaguefinger",
    "itemClass": "Gloves",
    "worn": 6,
    "text": "Item Class: Gloves\nRarity: Unique\nPlaguefinger\nGauze Wraps\n--------\nQuality: +20% (augmented)\nEvasion Rating: 15 (augmented)\nEnergy Shield: 10 (augmented)\n--------\nRequires: Level 50\n--------\nSockets: S S\n--------\nItem Level: 82\n--------\n+1 to Maximum Frenzy Charges (enchant)\n--------\n8% increased Attack Speed (rune)\n20% increased Magnitude of Damaging Ailments you inflict (rune)\n--------\n35% increased Evasion and Energy Shield\n5% increased Attack Speed\nCannot inflict Elemental Ailments\nAll Damage from Hits Contributes to Poison Magnitude\n28% chance to Poison on Hit\n--------\nTwice Corrupted"
  },
  {
    "name": "Opportunity",
    "itemClass": "Life Flasks",
    "worn": 6,
    "text": "Item Class: Life Flasks\nRarity: Unique\nOpportunity\nUltimate Life Flask\n--------\nQuality: +20% (augmented)\nRecovers 2683 Life over 5 Seconds\nConsumes 2 of 75 Charges on use\nCurrently has 75 Charges\n--------\nRequires: Level 60\n--------\nItem Level: 81\n--------\nEffect is not removed when Unreserved Life is Filled\nCannot be Used manually\nUsed when you release a skill with Perfect Timing\nSkills have 110% longer Perfect Timing window during effect\n143% increased Amount Recovered\n40% reduced Recovery rate\n75% reduced Charges per use"
  },
  {
    "name": "Voices",
    "itemClass": "Jewels",
    "worn": 5,
    "text": "Item Class: Jewels\nRarity: Unique\nVoices\nSapphire\n--------\nLimited to: 1\n--------\nItem Level: 80\n--------\nAllocates 3 Sinister Jewel sockets\n--------\nCorrupted"
  },
  {
    "name": "Doomfletch",
    "itemClass": "Bows",
    "worn": 5,
    "text": "Item Class: Bows\nRarity: Unique\nDoomfletch\nRuneforged Composite Bow\n--------\nQuality: +20% (augmented)\nPhysical Damage: 70-120 (augmented)\nCritical Hit Chance: 5.00%\nAttacks per Second: 1.20\n--------\nRequires: Level 55, Dex 97\n--------\nSockets: S S S\n--------\nItem Level: 80\n--------\nPoisons you inflict deal Damage 10% slower (rune)\n50% increased Attack Damage against Rare or Unique Enemies (rune)\nTargets can be affected by +1 of your Poisons at the same time (rune)\n25% increased Magnitude of Poison you inflict (rune)\n--------\nAdds 5 to 12 Physical Damage\n+10 to Dexterity\n47% increased Mana Regeneration Rate\nAttacks with this Weapon Gain 100% of Physical damage as extra damage of each Element\n--------\nCorrupted"
  },
  {
    "name": "The Lethal Draw",
    "itemClass": "Quivers",
    "worn": 5,
    "text": "Item Class: Quivers\nRarity: Unique\nThe Lethal Draw\nSacral Quiver\n--------\nRequires: Level 16\n--------\nItem Level: 80\n--------\nGain 3 Life per Enemy Hit with Attacks (implicit)\n--------\n8% increased Attack Speed\nGain 6 Life per Enemy Hit with Attacks\n+19% Surpassing chance to Pierce a target\nBow Attacks consume 11% of your maximum Life Flask Charges if possible to deal added Physical damage equal to 11% of Flask's Life Recovery amount\n--------\nCorrupted"
  },
  {
    "name": "The Vertex",
    "itemClass": "Helmets",
    "worn": 5,
    "text": "Item Class: Helmets\nRarity: Unique\nThe Vertex\nTribal Mask\n--------\nEvasion Rating: 206 (augmented)\nEnergy Shield: 71 (augmented)\n--------\nRequires: Level 50\n--------\nSockets: S\n--------\nItem Level: 81\n--------\n15% increased Cost Efficiency (rune)\n--------\nHas no Attribute Requirements\n137% increased Evasion and Energy Shield\n28% increased Critical Hit Chance\n+15% to Chaos Resistance\n--------\nCorrupted"
  },
  {
    "name": "Grip of Kulemak",
    "itemClass": "Rings",
    "worn": 4,
    "text": "Item Class: Rings\nRarity: Unique\nGrip of Kulemak\nAbyssal Signet\n--------\nQuality (Defence Modifiers): +20% (augmented)\n--------\nItem Level: 79\n--------\nInflict Abyssal Wasting on Hit (implicit)\n--------\n37% increased maximum Energy Shield\n23% increased Critical Damage Bonus\n26% faster start of Energy Shield Recharge\n24% reduced Presence Area of Effect\n24% reduced Light Radius\n+1 to Maximum Frenzy Charges\nAbyssal Wasting you inflict also prevents targets from dealing Critical Hits"
  },
  {
    "name": "Headhunter",
    "itemClass": "Belts",
    "worn": 4,
    "text": "Item Class: Belts\nRarity: Unique\nHeadhunter\nHeavy Belt\n--------\nRequires: Level 50\n--------\nItem Level: 82\n--------\nHas 2 Charm Slots (implicit)\n25% increased Stun Threshold (implicit)\n--------\n+45 to maximum Life\n+18 to Strength\n+15 to Dexterity\nWhen you kill a Rare monster, you gain its Modifiers for 60 seconds\n--------\nCorrupted"
  },
  {
    "name": "Treefingers",
    "itemClass": "Gloves",
    "worn": 4,
    "text": "Item Class: Gloves\nRarity: Unique\nTreefingers\nRiveted Mitts\n--------\nArmour: 60 (augmented)\n--------\nRequires: Level 50, Str 16\n--------\nSockets: S\n--------\nItem Level: 80\n--------\n+1 to Level of all Melee Skills (enchant)\n--------\n8% increased Attack Speed (rune)\n--------\n59% increased Armour\nAdds 10 to 14 Physical Damage to Attacks\n5% reduced Attack Speed\n+19 to Strength\n30% increased Stun Buildup\nIgnore Strength Requirements of main hand Weapon\nGiant's Blood\n--------\nCorrupted"
  },
  {
    "itemClass": "Amulets",
    "worn": 45,
    "common": [
      {
        "mod": "+# to spirit",
        "share": 0.94
      },
      {
        "mod": "+#% to maximum quality",
        "share": 0.82
      },
      {
        "mod": "+# to level of all melee skills",
        "share": 0.76
      },
      {
        "mod": "#% increased rarity of items found",
        "share": 0.41
      }
    ],
    "text": "Item Class: Amulets\nRarity: Rare\nTop build item\nGold Amulet\n--------\nQuality (Attack Modifiers): +34% (augmented)\n--------\nRequires: Level 60\n--------\nItem Level: 77\n--------\nAllocates Bestial Rage (enchant)\n--------\n17% increased Rarity of Items found (implicit)\n--------\n+50 to Spirit (fractured)\n+20% to Maximum Quality (fractured)\n+159 to maximum Life\n17% increased Rarity of Items found\n+4 to Level of all Melee Skills\n+15% to all Elemental Resistances (desecrated)\n--------\nFractured Item"
  },
  {
    "itemClass": "Rings",
    "worn": 44,
    "common": [
      {
        "mod": "adds # to # lightning damage to attacks",
        "share": 0.62
      },
      {
        "mod": "adds # to # physical damage to attacks",
        "share": 0.53
      },
      {
        "mod": "+#% to all elemental resistances",
        "share": 0.53
      },
      {
        "mod": "#% increased attack speed",
        "share": 0.51
      }
    ],
    "text": "Item Class: Rings\nRarity: Rare\nTop build item\nRefined Breach Ring\n--------\nQuality (Attack Modifiers): +51% (augmented)\n--------\nRequires: Level 65\n--------\nItem Level: 82\n--------\n+25% to Maximum Quality (implicit)\n--------\nAdds 4 to 105 Lightning damage to Attacks (fractured)\nAdds 36 to 52 Cold damage to Attacks\n+15% to all Elemental Resistances\n+45% to Lightning Resistance\nAdds 22 to 48 Physical Damage to Attacks (desecrated)\n13% increased Attack Speed (crafted)\n--------\nCorrupted\n--------\nFractured Item"
  },
  {
    "itemClass": "Boots",
    "worn": 41,
    "common": [
      {
        "mod": "#% increased movement speed",
        "share": 1
      },
      {
        "mod": "+#% to fire resistance",
        "share": 0.68
      },
      {
        "mod": "+#% to cold resistance",
        "share": 0.57
      },
      {
        "mod": "+#% to lightning resistance",
        "share": 0.48
      }
    ],
    "text": "Item Class: Boots\nRarity: Rare\nTop build item\nSekhema Sandals\n--------\nQuality: +24% (augmented)\nEnergy Shield: 386 (augmented)\n--------\nRequires: Level 80, Int 108\n--------\nSockets: S S\n--------\nItem Level: 80\n--------\n40% increased Armour, Evasion and Energy Shield (rune)\n--------\n+33% to Cold Resistance (fractured)\n79% increased Energy Shield\n+33% to Fire Resistance\n+32% to Lightning Resistance\n+59 to maximum Energy Shield (desecrated)\n30% increased Movement Speed (crafted)\n--------\nCorrupted\n--------\nFractured Item"
  },
  {
    "itemClass": "Jewels",
    "worn": 39,
    "common": [
      {
        "mod": "#% increased critical damage bonus",
        "share": 0.51
      }
    ],
    "text": "Item Class: Jewels\nRarity: Rare\nTop build item\nRuby\n--------\nItem Level: 79\n--------\n12% increased Critical Damage Bonus\n12% increased Attack Damage\n15% increased Damage with Swords\n56% increased Effect of Prefixes (crafted)"
  },
  {
    "itemClass": "Gloves",
    "worn": 35,
    "common": [
      {
        "mod": "+# to level of all melee skills",
        "share": 0.87
      },
      {
        "mod": "adds # to # physical damage to attacks",
        "share": 0.49
      },
      {
        "mod": "adds # to # fire damage to attacks",
        "share": 0.44
      },
      {
        "mod": "+# to maximum life",
        "share": 0.41
      }
    ],
    "text": "Item Class: Gloves\nRarity: Rare\nTop build item\nGleaming Cuffs\n--------\nQuality: +20% (augmented)\nArmour: 113 (augmented)\nEnergy Shield: 31 (augmented)\n--------\nRequires: Level 75, Str 52, Int 52\n--------\nSockets: S S\n--------\nItem Level: 80\n--------\nDestroys all Augment Sockets on the item to create a Jewel Socket (rune)\n--------\n33% increased Critical Hit Chance (fractured)\n15% increased Attack Speed (fractured)\nAdds 17 to 29 Physical Damage to Attacks\nAdds 27 to 44 Fire damage to Attacks\nAdds 2 to 59 Lightning damage to Attacks\n+2 to Level of all Melee Skills (desecrated)\n--------\nFractured Item"
  },
  {
    "itemClass": "Two Hand Swords",
    "worn": 23,
    "common": [
      {
        "mod": "+# to level of all melee skills",
        "share": 1
      },
      {
        "mod": "#% increased attack speed",
        "share": 1
      },
      {
        "mod": "adds # to # physical damage",
        "share": 0.87
      },
      {
        "mod": "#% increased physical damage",
        "share": 0.85
      }
    ],
    "text": "Item Class: Two Hand Swords\nRarity: Rare\nTop build item\nHoly Longsword\n--------\nQuality: +30% (augmented)\nPhysical Damage: 673-1123 (augmented)\nCritical Hit Chance: 5.00%\nAttacks per Second: 1.60 (augmented)\n--------\nRequires: Level 75, Str 95, Dex 67\n--------\nSockets: S S S\n--------\nItem Level: 82\n--------\n40% increased Physical Damage (rune)\n+1 to Level of all Strike Skill Gems (rune)\n--------\nPurifies on Killing Blow (implicit)\n--------\nAdds 51 to 86 Physical Damage (fractured)\n258% increased Physical Damage\n+178 to Accuracy Rating\n28% increased Attack Speed\n+5 to Level of all Melee Skills\n+18 to Maximum Rage (desecrated)\n--------\nFractured Item"
  },
  {
    "itemClass": "Helmets",
    "worn": 20,
    "common": [
      {
        "mod": "#% increased energy shield",
        "share": 1
      },
      {
        "mod": "+# to maximum energy shield",
        "share": 1
      },
      {
        "mod": "+# to maximum life",
        "share": 0.62
      },
      {
        "mod": "+#% to lightning resistance",
        "share": 0.62
      }
    ],
    "text": "Item Class: Helmets\nRarity: Rare\nTop build item\nAncestral Tiara\n--------\nQuality: +24% (augmented)\nEnergy Shield: 448 (augmented)\n--------\nRequires: Level 80, Int 115\n--------\nSockets: S S\n--------\nItem Level: 80\n--------\nAllocates Barbaric Strength (enchant)\n--------\nRemnants you create have 15% increased effect (rune)\nRaven-Touched (rune)\n--------\n+59 to maximum Energy Shield\n40% increased Energy Shield\n+46 to maximum Life\n29% increased Critical Hit Chance\n+32% to Cold Resistance\n+39% to Lightning Resistance\n75% increased Energy Shield (desecrated)"
  },
  {
    "itemClass": "Body Armours",
    "worn": 18,
    "common": [
      {
        "mod": "+#% to lightning resistance",
        "share": 0.67
      },
      {
        "mod": "+#% to cold resistance",
        "share": 0.56
      },
      {
        "mod": "+# to armour",
        "share": 0.56
      },
      {
        "mod": "#% increased armour",
        "share": 0.5
      }
    ],
    "text": "Item Class: Body Armours\nRarity: Rare\nTop build item\nWarlord Cuirass\n--------\nQuality: +23% (augmented)\nArmour: 3171 (augmented)\n--------\nRequires: Level 80, Str 121\n--------\nSockets: S S S\n--------\nItem Level: 82\n--------\n40% increased Armour, Evasion and Energy Shield (rune)\n5% increased maximum Life (rune)\n--------\n+25% of Armour also applies to Elemental Damage (implicit)\n--------\n+50% of Armour also applies to Elemental Damage (fractured)\n+89 to Armour\n149% increased Armour\n+44% to Cold Resistance\n+25% to Chaos Resistance\n+307 to Armour (desecrated)\n--------\nCorrupted\n--------\nFractured Item"
  },
  {
    "itemClass": "Belts",
    "worn": 4,
    "common": [
      {
        "mod": "has # charm slots",
        "share": 0.75
      },
      {
        "mod": "+#% to cold resistance",
        "share": 0.75
      },
      {
        "mod": "#% increased flask life recovery rate",
        "share": 0.75
      },
      {
        "mod": "+#% to fire resistance",
        "share": 0.75
      }
    ],
    "text": "Item Class: Belts\nRarity: Rare\nTop build item\nLong Belt\n--------\nRequires: Level 56\n--------\nItem Level: 79\n--------\n16% increased Charm Effect Duration (implicit)\nHas 2 Charm Slots (implicit)\n--------\n27% increased Flask Life Recovery rate\n19% increased Charm Effect Duration\n+26% to Fire Resistance\n+37% to Cold Resistance\n+26% to Lightning Resistance\n54 to 74 Physical Thorns damage"
  }
];
