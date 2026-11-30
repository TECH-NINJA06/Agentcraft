// Game facts the skills share.

export const LOGS = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry', 'pale_oak']
  .map(w => `${w}_log`)
export const PLANKS = LOGS.map(l => l.replace('_log', '_planks'))

/** Blocks worth carrying for bridges, towers and walls. Never anything that falls. */
export const SCAFFOLD = ['cobblestone', 'cobbled_deepslate', 'netherrack', 'dirt', 'stone', 'deepslate', 'andesite',
  'diorite', 'granite', 'tuff', 'blackstone', 'basalt', 'end_stone']

export const FOOD = ['cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken', 'cooked_rabbit', 'cooked_salmon',
  'cooked_cod', 'bread', 'baked_potato', 'golden_carrot', 'apple', 'carrot', 'beef', 'porkchop', 'mutton', 'rabbit',
  'sweet_berries', 'melon_slice', 'cod', 'salmon', 'rotten_flesh']
/** Food that is safe to rely on. The rest is only eaten when starving. */
export const GOOD_FOOD = FOOD.slice(0, 11)
export const RAW_MEAT = ['beef', 'porkchop', 'mutton', 'chicken', 'rabbit', 'cod', 'salmon']

export const PREY = ['cow', 'pig', 'sheep', 'chicken', 'mooshroom', 'rabbit']

/** Mobs that attack on sight, and how close they get before the agent stops what it is doing. */
export const HOSTILE: Record<string, number> = {
  zombie: 6, husk: 6, drowned: 5, zombie_villager: 6, spider: 5, cave_spider: 5, creeper: 7, skeleton: 9, stray: 9,
  bogged: 9, parched: 9, silverfish: 4, endermite: 4, witch: 8, slime: 4, magma_cube: 5, hoglin: 6, zoglin: 6,
  piglin_brute: 8, wither_skeleton: 7, blaze: 5, pillager: 9, vindicator: 8, phantom: 4, breeze: 6, zombified_piglin: 0,
  enderman: 0, piglin: 0
}

export const WEAPONS = ['netherite_sword', 'diamond_sword', 'iron_sword', 'diamond_axe', 'iron_axe', 'stone_sword', 'stone_axe',
  'golden_sword', 'wooden_sword', 'wooden_axe']

export const ARMOR: Record<'head' | 'torso' | 'legs' | 'feet', string[]> = {
  head: ['netherite_helmet', 'diamond_helmet', 'iron_helmet', 'golden_helmet', 'leather_helmet'],
  torso: ['netherite_chestplate', 'diamond_chestplate', 'iron_chestplate', 'golden_chestplate', 'leather_chestplate'],
  legs: ['netherite_leggings', 'diamond_leggings', 'iron_leggings', 'golden_leggings', 'leather_leggings'],
  feet: ['netherite_boots', 'diamond_boots', 'iron_boots', 'golden_boots', 'leather_boots']
}

/** ore name -> blocks, the drop to count, and the weakest pickaxe that works. */
export const ORES: Record<string, { blocks: string[], drop: string, pick: string, y: number }> = {
  coal: { blocks: ['coal_ore', 'deepslate_coal_ore'], drop: 'coal', pick: 'wooden_pickaxe', y: 60 },
  iron: { blocks: ['iron_ore', 'deepslate_iron_ore'], drop: 'raw_iron', pick: 'stone_pickaxe', y: 16 },
  gold: { blocks: ['gold_ore', 'deepslate_gold_ore'], drop: 'raw_gold', pick: 'iron_pickaxe', y: -16 },
  diamond: { blocks: ['diamond_ore', 'deepslate_diamond_ore'], drop: 'diamond', pick: 'iron_pickaxe', y: -50 }
}
const TIERS = ['wooden', 'golden', 'stone', 'iron', 'diamond', 'netherite']
/** Pickaxes at least as good as the one named, weakest first. */
export function pickaxesFrom (name: string): string[] {
  const min = TIERS.indexOf(name.split('_')[0]!)
  return TIERS.slice(min).filter(t => min <= 1 || t !== 'golden').map(t => `${t}_pickaxe`)
}

/** Things never worth an inventory slot. Scaffolding blocks are limited separately. */
export const JUNK = new Set(['gravel', 'sand', 'red_sand', 'sandstone', 'clay_ball', 'wheat_seeds', 'rotten_flesh', 'bone',
  'spider_eye', 'gunpowder', 'feather', 'egg', 'brown_egg', 'blue_egg', 'leather', 'rabbit_hide', 'rabbit_foot', 'ink_sac',
  'glow_ink_sac', 'kelp', 'seagrass', 'poppy', 'dandelion', 'moss_block', 'moss_carpet', 'pointed_dripstone', 'dripstone_block', 'calcite',
  'raw_copper', 'redstone', 'lapis_lazuli', 'quartz', 'gold_nugget', 'soul_sand', 'soul_soil', 'magma_cream', 'glowstone_dust',
  'spruce_sapling', 'oak_sapling', 'birch_sapling', 'jungle_sapling', 'acacia_sapling', 'dark_oak_sapling', 'cherry_sapling',
  'mangrove_propagule', 'pale_oak_sapling', 'arrow', 'bow', 'crossbow', 'snowball', 'slime_ball', 'nether_brick', 'nether_bricks', 'wither_skeleton_skull',
  'phantom_membrane', 'cobweb', 'iron_nugget', 'amethyst_shard', 'smooth_basalt', 'ghast_tear', 'poisonous_potato', 'stick_bundle'])

export const isNight = (timeOfDay: number): boolean => timeOfDay > 12800 && timeOfDay < 23000

/** Progress ladder from the spec, easiest first. */
export const LADDER = ['survived_first_night', 'iron_tools', 'entered_nether', 'blaze_rods', 'twelve_eyes',
  'found_stronghold', 'activated_portal', 'entered_end'] as const
export type Milestone = typeof LADDER[number]
