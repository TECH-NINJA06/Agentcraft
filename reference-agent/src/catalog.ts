// The skills as the planner sees them: name, arguments, when they can run and when they are pointless.
import { SkillError, Vec3, goals, type Agent } from './agent.ts'
import { GOOD_FOOD, LOGS, ORES, RAW_MEAT, pickaxesFrom } from './knowledge.ts'
import { RECIPES, craft, foodCount, smelt } from './skills/craft.ts'
import { killBlazes } from './skills/blaze.ts'
import * as end from './skills/end.ts'
import * as gather from './skills/gather.ts'
import * as nether from './skills/nether.ts'
import { obsidian } from './skills/obsidian.ts'

export interface Step { skill: string, item?: string, n?: number }

interface Skill {
  about: string
  /** Allowed values of `item`, if the skill takes one. */
  items?: string[]
  /** Largest sensible `n`, if the skill takes one. */
  max?: number
  minutes: number
  /** Why it cannot run now, or null. */
  blocked?: (a: Agent, s: Step) => string | null
  /** True if running it would achieve nothing. */
  done?: (a: Agent, s: Step) => boolean
  run: (a: Agent, s: Step) => Promise<void>
}

const overworld = (a: Agent): string | null => a.dim === 'overworld' ? null : 'only in the overworld'
/** The surface after dark is no place for someone without a sword and armor. */
const daylight = (a: Agent): string | null => overworld(a) ?? (a.night && !a.equipped ? 'too dangerous at night without a sword and iron armor' : null)
const inNether = (a: Agent): string | null => a.dim === 'the_nether' ? null : 'only in the nether'

/** Goes back to where the agent last died, while the dropped items are still there. */
async function recoverItems (a: Agent): Promise<void> {
  const d = a.memory.data.deaths.at(-1)
  if (!d || d.dim !== a.dim) throw new SkillError('nothing to recover here')
  d.at = 0 // one attempt per death
  a.memory.save()
  if (a.distanceTo(d) > 24) await a.travel(d.x, d.z, { near: 12, ms: 200000 })
  await a.goto(new goals.GoalNear(d.x, d.y, d.z, 2), 90000)
  await a.collect(12, 20000)
  await a.wearBest()
}

function missingCraftInput (a: Agent, item: string, need: number): string | null {
  const r = RECIPES[item]
  if (!r) return `cannot craft ${item}`
  const batches = Math.ceil(need / (r.makes ?? 1))
  for (const [part, count] of Object.entries(r.needs)) {
    const req = count * batches
    if (part === 'planks') {
      if (a.dim !== 'overworld') {
        const planks = Math.max(...LOGS.map(l => a.count(l) * 4 + a.count(l.replace('_log', '_planks'))))
        if (planks < req) return `needs ${req} planks in ${a.dim}`
      }
      continue
    }
    if (part === 'stone') {
      const have = a.count('cobblestone', 'cobbled_deepslate', 'blackstone')
      if (have < req) return `needs ${req} cobblestone, has ${have}`
      continue
    }
    if (RECIPES[part]) {
      const short = req - a.count(part)
      if (short > 0) {
        const sub = missingCraftInput(a, part, short)
        if (sub) return sub
      }
      continue
    }
    if (a.count(part) < req) return `needs ${req} ${part}, has ${a.count(part)}`
  }
  return null
}

export const SKILLS: Record<string, Skill> = {
  gather_wood: {
    about: 'cut n logs', max: 16, minutes: 18, blocked: daylight,
    done: (a, s) => a.count(...LOGS) >= (s.n ?? 4),
    run: (a, s) => gather.gatherWood(a, Math.max(1, (s.n ?? 4) - a.count(...LOGS)))
  },
  gather_stone: {
    about: 'mine cobblestone until there are n', max: 64, minutes: 16, blocked: overworld,
    done: (a, s) => a.count('cobblestone', 'cobbled_deepslate') >= (s.n ?? 16),
    run: (a, s) => gather.gatherStone(a, s.n ?? 16)
  },
  craft: {
    about: 'craft an item, making its parts first', items: Object.keys(RECIPES), max: 14, minutes: 18,
    blocked: (a, s) => missingCraftInput(a, s.item!, Math.max(1, (s.n ?? 1) - a.count(s.item!))),
    done: (a, s) => a.count(s.item!) >= (s.n ?? 1),
    run: (a, s) => craft(a, s.item!, s.n ?? 1)
  },
  smelt: {
    about: 'smelt all raw ore and cook all raw meat', minutes: 18,
    blocked: a => a.count('raw_iron', 'raw_gold', ...RAW_MEAT) ? null : 'nothing to smelt',
    run: a => smelt(a)
  },
  mine: {
    about: 'mine an ore until there are n of what it drops', items: Object.keys(ORES), max: 40, minutes: 20,
    blocked: (a, s) => overworld(a) ?? (/gold|diamond/.test(s.item!) && !a.item(...pickaxesFrom('iron_pickaxe')) ? 'needs an iron pickaxe' : null),
    done: (a, s) => a.count(ORES[s.item!]!.drop) >= (s.n ?? 1),
    run: (a, s) => gather.mine(a, s.item!, s.n ?? 1)
  },
  hunt_food: {
    about: 'kill animals and cook the meat until there are n portions', max: 24, minutes: 25, blocked: daylight,
    done: (a, s) => foodCount(a) >= (s.n ?? 8), run: (a, s) => gather.hunt(a, s.n ?? 8)
  },
  cook: {
    about: 'cook the raw meat carried', minutes: 18,
    blocked: a => a.count(...RAW_MEAT) ? null : 'no raw meat', run: a => gather.cook(a)
  },
  get_flint: { about: 'dig gravel until a flint drops', minutes: 10, blocked: overworld, done: a => a.has('flint') || a.has('flint_and_steel'), run: a => gather.flint(a) },
  fill_water_bucket: {
    about: 'fill the bucket with water', minutes: 6, done: a => a.has('water_bucket'),
    blocked: a => overworld(a) ?? (a.has('bucket') ? null : 'needs a bucket'), run: a => gather.waterBucket(a)
  },
  get_obsidian: {
    about: 'make and mine n obsidian at a lava pool', max: 14, minutes: 35,
    done: (a, s) => a.has('obsidian', s.n ?? 10),
    blocked: a => overworld(a) ?? (!a.has('diamond_pickaxe') ? 'needs a diamond pickaxe' : !a.has('bucket') && !a.has('water_bucket') ? 'needs a bucket' : null),
    run: (a, s) => obsidian(a, s.n ?? 10)
  },
  wear_armor: { about: 'put on the best armor carried', minutes: 1, run: a => a.wearBest() },
  eat: { about: 'eat until full', minutes: 1, blocked: a => a.item(...GOOD_FOOD) ? null : 'no food', done: a => a.bot.food >= 20, run: async a => { await a.eat() } },
  rest: {
    about: 'wall in and heal', minutes: 2, done: a => a.bot.health >= 18,
    run: async a => { if (!await a.bunker()) await a.wait(10000) }
  },
  recover_items: {
    about: 'fetch what was dropped at the last death, within five minutes', minutes: 6,
    blocked: a => {
      const d = a.memory.data.deaths.at(-1)
      return !d || Date.now() - d.at > 270000 ? 'nothing to recover' : d.dim !== a.dim ? 'died in another dimension' : a.distanceTo(d) > 350 ? 'too far away' : null
    },
    run: recoverItems
  },
  enter_nether: {
    about: 'build a nether portal if none is known, and go through', minutes: 25, done: a => a.dim === 'the_nether',
    blocked: a => overworld(a) ?? (a.memory.place('portal_overworld') || a.has('obsidian', 10) ? null : 'needs 10 obsidian or a known portal'),
    run: a => nether.enterNether(a)
  },
  leave_nether: { about: 'go back to the overworld', minutes: 25, blocked: inNether, run: a => nether.leaveNether(a) },
  find_fortress: { about: 'look for a fortress and its blaze spawner', minutes: 45, blocked: inNether, done: a => !!a.memory.place('spawner'), run: a => nether.findFortress(a) },
  kill_blazes: {
    about: 'kill blazes until there are n blaze rods', max: 10, minutes: 40, blocked: inNether,
    done: (a, s) => a.count('blaze_rod') >= (s.n ?? 8), run: (a, s) => killBlazes(a, s.n ?? 8)
  },
  hunt_endermen: {
    about: 'kill endermen until pearls and eyes together are n', max: 18, minutes: 60,
    blocked: a => !a.item('diamond_sword', 'iron_sword', 'stone_sword')
      ? 'needs a sword'
      : a.dim === 'the_nether' && !a.find(['warped_nylium'], 120, 1).length
        ? 'no warped forest nearby in the nether'
        : null,
    done: (a, s) => a.count('ender_pearl') + a.count('ender_eye') >= (s.n ?? 14),
    run: (a, s) => nether.huntEndermen(a, s.n ?? 14)
  },
  find_stronghold: {
    about: 'throw eyes of ender and follow them to the stronghold', minutes: 75,
    blocked: a => overworld(a) ?? (a.has('ender_eye', 2) ? null : 'needs eyes of ender'), done: a => !!a.memory.place('portal_room'),
    run: a => end.findStronghold(a)
  },
  activate_portal: {
    about: 'fill the End portal frames with eyes', minutes: 25,
    blocked: a => overworld(a) ?? (a.memory.place('portal_room') ? null : 'the portal room is not known'),
    run: async a => { await end.activatePortal(a); a.memory.remember('end_portal', a.dim, a.pos) }
  },
  enter_end: {
    about: 'jump into the open End portal', minutes: 10, done: a => a.dim === 'the_end',
    blocked: a => overworld(a) ?? (a.memory.place('end_portal') ? null : 'the End portal is not open'), run: a => end.enterEnd(a)
  }
}

/** Why a step is not acceptable, or null. Planner output is checked with this before it can do anything. */
export function reject (a: Agent, s: Step): string | null {
  const skill = Object.hasOwn(SKILLS, s.skill) ? SKILLS[s.skill] : undefined
  if (!skill) return `no skill called ${s.skill}`
  if (skill.items && !skill.items.includes(s.item ?? '')) return `${s.skill} needs an item, one of: ${skill.items.join(', ')}`
  if (skill.max !== undefined && s.n !== undefined && (!Number.isInteger(s.n) || s.n < 1 || s.n > skill.max)) return `n must be 1 to ${skill.max}`
  if (skill.done?.(a, s)) return `${describe(s)} is already done`
  return skill.blocked?.(a, s) ?? null
}

export const describe = (s: Step): string => [s.skill, s.item, s.n].filter(x => x !== undefined).join(' ')

export { Vec3 }
