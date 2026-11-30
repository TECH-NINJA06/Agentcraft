// Goal selection: which milestone to go for, and the scripted steps that lead there. The steps always
// follow from what the agent has right now, so they also get it back on its feet after a death.
import type { Agent } from './agent.ts'
import type { Step } from './catalog.ts'
import { LOGS, RAW_MEAT, isNight, pickaxesFrom, type Milestone } from './knowledge.ts'
import { foodCount } from './skills/craft.ts'

/** Twelve to fill every frame, plus spares: each throw has a one in five chance of breaking the eye. */
export const EYES = 14

/** Steps that keep failing are left out for a while, so that one impossible step cannot end the run. */
const skipped = new Map<string, number>()
export const skip = (step: Step): void => { skipped.set(`${step.skill} ${step.item ?? ''}`, Date.now() + 900000) }
const skipping = (skill: string, item = ''): boolean => (skipped.get(`${skill} ${item}`) ?? 0) > Date.now()

const pearls = (a: Agent): number => a.count('ender_pearl') + a.count('ender_eye')
const powder = (a: Agent): number => a.count('blaze_rod') * 2 + a.count('blaze_powder') + a.count('ender_eye')

export function nextMilestone (a: Agent): Milestone {
  if (a.dim === 'the_end') return 'entered_end'
  if (a.memory.place('end_portal')) return 'entered_end'
  if (a.memory.place('portal_room') && a.has('ender_eye', 6)) return 'activated_portal'
  if (a.has('ender_eye', 12) || (a.memory.place('stronghold') && a.has('ender_eye', 11))) return 'found_stronghold'
  if (powder(a) >= EYES) return 'twelve_eyes'
  if (a.dim === 'the_nether') return 'blaze_rods'
  if (!a.item(...pickaxesFrom('iron_pickaxe'))) return 'iron_tools'
  return 'entered_nether'
}

/** Milestones reached, judged from the agent's own state. The server's log is what counts. */
export function reached (a: Agent): Milestone[] {
  const m: Milestone[] = []
  const started = Date.parse(a.memory.data.startedAt)
  if (Date.now() - started > 1200000 || (a.bot.time.age > 23000 && !isNight(a.bot.time.timeOfDay) && a.bot.time.day >= 1)) m.push('survived_first_night')
  if (a.item(...pickaxesFrom('iron_pickaxe'))) m.push('iron_tools')
  if (a.dim === 'the_nether') m.push('entered_nether')
  if (a.has('blaze_rod')) m.push('blaze_rods')
  if (a.has('ender_eye', 12)) m.push('twelve_eyes')
  if (a.memory.place('portal_room')) m.push('found_stronghold')
  if (a.memory.place('end_portal')) m.push('activated_portal')
  if (a.dim === 'the_end') m.push('entered_end')
  return m
}

const worn = (a: Agent, part: string): boolean =>
  ['netherite', 'diamond', 'iron'].some(t => a.has(`${t}_${part}`)) || (part === 'boots' && a.has('golden_boots'))

/** Basic tools. Everything else assumes these. */
function tools (a: Agent): Step | null {
  if (!a.item(...pickaxesFrom('wooden_pickaxe'))) {
    if (a.count(...LOGS) < 3 && !a.has('wooden_pickaxe')) return { skill: 'gather_wood', n: 8 }
    return { skill: 'craft', item: 'wooden_pickaxe', n: 1 }
  }
  if (!a.item(...pickaxesFrom('stone_pickaxe'))) {
    return a.count('cobblestone', 'cobbled_deepslate') < 16 ? { skill: 'gather_stone', n: 24 } : { skill: 'craft', item: 'stone_pickaxe', n: 1 }
  }
  if (!a.item('diamond_sword', 'iron_sword', 'stone_sword')) {
    return a.count('cobblestone', 'cobbled_deepslate') < 2 ? { skill: 'gather_stone', n: 16 } : { skill: 'craft', item: 'stone_sword', n: 1 }
  }
  return null
}

function food (a: Agent, n: number): Step | null {
  if (a.count(...RAW_MEAT) >= 4) return { skill: 'cook' }
  return (foodCount(a) < n || (a.bot.health < 11 && foodCount(a) === 0)) && !(skipping('hunt_food') && foodCount(a) >= 2) ? { skill: 'hunt_food', n: Math.min(24, n + 4) } : null
}

/** Smelts ore for ingots if there is enough of it, otherwise mines more. Spare coal comes first. */
function ingots (a: Agent, metal: 'iron' | 'gold', n: number): Step | null {
  if (a.count(`${metal}_ingot`) >= n) return null
  if (a.count('coal', 'charcoal') < 3) return { skill: 'mine', item: 'coal', n: 8 }
  if (a.count(`${metal}_ingot`) + a.count(`raw_${metal}`) >= n) return { skill: 'smelt' }
  return { skill: 'mine', item: metal, n: n - a.count(`${metal}_ingot`) }
}

/** Iron gear, most useful piece first. */
function gear (a: Agent, full: boolean): Step | null {
  const list: Array<[string, number, boolean]> = [
    ['iron_pickaxe', 3, !!a.item(...pickaxesFrom('iron_pickaxe'))],
    ['shield', 1, a.has('shield')],
    ['iron_sword', 2, !!a.item('diamond_sword', 'iron_sword')],
    ['bucket', 3, a.has('bucket') || a.has('water_bucket') || !!a.memory.place('portal_overworld')],
    ['iron_chestplate', 8, worn(a, 'chestplate')],
    ['iron_leggings', 7, worn(a, 'leggings')]
  ]
  if (full) list.push(['iron_helmet', 5, worn(a, 'helmet')], ['iron_boots', 4, worn(a, 'boots')])
  const wanted = list.filter(x => !x[2] && (x[0] === 'iron_pickaxe' || !skipping('craft', x[0])))
  if (!wanted.length) return null
  // Mine for everything at once: each trip underground costs more than the ore does.
  const first = wanted[0]!
  if (a.count('iron_ingot') >= first[1]) return { skill: 'craft', item: first[0], n: 1 }
  const total = first[0] === 'iron_pickaxe' ? 6 : Math.min(30, wanted.reduce((n, x) => n + x[1], 0))
  return ingots(a, 'iron', Math.max(first[1], total)) ?? { skill: 'craft', item: first[0], n: 1 }
}

/** The scripted way towards a milestone: the one next step. */
export function scripted (a: Agent, goal: Milestone): Step {
  const back = a.memory.data.deaths.at(-1)
  if (back && Date.now() - back.at < 240000 && back.dim === a.dim && a.distanceTo(back) < 300 && back.cause !== 'lava') return { skill: 'recover_items' }
  if (a.dim === 'the_nether') {
    // Without food or a weapon there is nothing to be done here.
    const fit = foodCount(a) >= 2 && !!a.item('diamond_sword', 'iron_sword', 'stone_sword')
    if (goal === 'blaze_rods' && fit) {
      return a.memory.place('spawner') ? { skill: 'kill_blazes', n: 8 } : { skill: 'find_fortress' }
    }
    if (goal === 'twelve_eyes' && fit && pearls(a) < EYES && a.find(['warped_nylium'], 120, 1).length) return { skill: 'hunt_endermen', n: EYES }
    return { skill: 'leave_nether' }
  }
  const basics = tools(a)
  if (basics) return basics
  switch (goal) {
    case 'survived_first_night':
    case 'iron_tools':
      return food(a, 4) ?? gear(a, false) ?? { skill: 'craft', item: 'iron_pickaxe', n: 1 }
    case 'entered_nether':
    case 'blaze_rods': {
      const portal = a.memory.place('portal_overworld')
      // Everything down to the obsidian is one long trip underground: take enough to eat.
      // Once down there, climb out only when it is nearly gone.
      const kit = food(a, a.pos.y < 50 ? 2 : portal || a.has('obsidian', 10) ? 6 : 8) ?? gear(a, true)
      if (kit) return kit
      if (!portal && !a.has('obsidian', 10)) {
        if (!a.has('diamond_pickaxe')) return a.has('diamond', 3) ? { skill: 'craft', item: 'diamond_pickaxe', n: 1 } : { skill: 'mine', item: 'diamond', n: 3 }
        return { skill: 'get_obsidian', n: 10 }
      }
      if (!a.has('golden_boots') && !skipping('craft', 'golden_boots') && !skipping('mine', 'gold')) return ingots(a, 'gold', 4) ?? { skill: 'craft', item: 'golden_boots', n: 1 }
      if (!portal && !a.has('flint_and_steel')) {
        return (a.has('flint') ? null : { skill: 'get_flint' }) ?? ingots(a, 'iron', 1) ?? { skill: 'craft', item: 'flint_and_steel', n: 1 }
      }
      // The Nether has no cows: stock up before going in.
      return food(a, 14) ?? { skill: 'enter_nether' }
    }
    case 'twelve_eyes':
      if (pearls(a) < EYES) return food(a, 4) ?? { skill: 'hunt_endermen', n: EYES }
      return { skill: 'craft', item: 'ender_eye', n: EYES }
    case 'found_stronghold':
      return food(a, 5) ?? { skill: 'find_stronghold' }
    case 'activated_portal':
      return { skill: 'activate_portal' }
    case 'entered_end':
      return { skill: 'enter_end' }
  }
}

/** What still separates the agent from a milestone, in words, for the planner. */
export function missing (a: Agent, goal: Milestone): string[] {
  const out: string[] = []
  const want = (n: number, name: string, have: number): void => { if (have < n) out.push(`${name}: have ${have}, want ${n}`) }
  if (goal === 'iron_tools' || goal === 'entered_nether') {
    if (!a.item(...pickaxesFrom('stone_pickaxe'))) out.push('a stone pickaxe (wood, then cobblestone)')
    if (!a.item('diamond_sword', 'iron_sword', 'stone_sword')) out.push('a sword')
    want(6, 'cooked food', foodCount(a))
    if (!a.item(...pickaxesFrom('iron_pickaxe'))) out.push('an iron pickaxe (3 iron_ingot: mine iron, smelt, craft)')
  }
  if (goal === 'entered_nether') {
    for (const p of ['helmet', 'chestplate', 'leggings', 'boots']) if (!worn(a, p)) out.push(`iron_${p}`)
    if (!a.has('shield')) out.push('a shield')
    if (!a.memory.place('portal_overworld')) {
      if (!a.has('bucket') && !a.has('water_bucket')) out.push('a bucket')
      if (!a.has('diamond_pickaxe')) want(3, 'diamond, for a diamond_pickaxe', a.count('diamond'))
      want(10, 'obsidian', a.count('obsidian'))
      if (!a.has('flint_and_steel')) out.push('flint_and_steel (flint and 1 iron_ingot)')
    }
    if (!a.has('golden_boots')) want(4, 'gold_ingot, for golden_boots (piglins attack without them)', a.count('gold_ingot'))
    want(14, 'cooked food for the trip', foodCount(a))
  }
  if (goal === 'blaze_rods') want(8, 'blaze_rod', a.count('blaze_rod'))
  if (goal === 'twelve_eyes') want(EYES, 'ender_pearl', pearls(a))
  if (!out.length) out.push('everything is ready: take the final step')
  return out
}
