// Getting things out of the world.
import { SkillError, Vec3, goals, sleep, type Agent } from '../agent.ts'
import { LOGS, ORES, PREY, RAW_MEAT, SCAFFOLD, pickaxesFrom } from '../knowledge.ts'
import { craft, foodCount, smelt } from './craft.ts'

/** Breaks blocks of the given kinds until the agent has n more of an item. */
async function harvest (a: Agent, blocks: string[], counted: string[], target: number, opts: { distance?: number, explore?: number, test?: (p: Vec3) => boolean } = {}): Promise<void> {
  let explored = 0
  while (a.count(...counted) < target) {
    a.check()
    if (a.dim === 'overworld') await a.waitOutNight()
    await a.tidy()
    const p = a.find(blocks, opts.distance ?? 64, 24, b => !opts.test || opts.test(b.position))[0]
    if (!p) {
      if (explored++ >= (opts.explore ?? 6)) throw new SkillError(`no ${blocks[0]} around here`)
      await a.explore(72)
      continue
    }
    try {
      await a.breakBlock(p, 70000)
      await a.collect(5, 5000)
    } catch (e) {
      if (!(e instanceof SkillError)) throw e
      a.check()
      a.giveUpOn(p)
    }
  }
}

export async function gatherWood (a: Agent, n: number): Promise<void> {
  await surface(a)
  await harvest(a, LOGS, LOGS, a.count(...LOGS) + n, {
    explore: 12,
    // Only logs within reach of the ground: pillaring up tall trees is slow and ends in falls.
    test: p => {
      for (let d = 1; d <= 4; d++) {
        const below = a.name(p.offset(0, -d, 0))
        if (LOGS.includes(below)) continue
        return /dirt|grass_block|podzol|mud|moss|stone|sand|roots|snow/.test(below) || d > 1
      }
      return false
    }
  })
}

/** Gets back to open sky. Needed before anything that happens on the surface. */
export async function surface (a: Agent): Promise<void> {
  if (a.dim !== 'overworld') throw new SkillError('not in the overworld')
  // Better to wait down here than up there.
  await a.waitOutNight()
  for (let i = 0; i < 4; i++) {
    const top = roof(a)
    if (top === null) return
    a.log(`going up to the surface (y=${top})`)
    await ensureScaffold(a, 24)
    try {
      await a.goto(new goals.GoalY(top), 150000)
    } catch (e) {
      if (!(e instanceof SkillError)) throw e
      a.check()
      // Somewhere awkward (water above, gravel): move a little and try again.
      await a.goto(new goals.GoalNearXZ(a.pos.x + (Math.random() - 0.5) * 24, a.pos.z + (Math.random() - 0.5) * 24, 2), 30000).catch(x => { if (!(x instanceof SkillError)) throw x })
    }
  }
}

/** Height of the open air above the agent, or null if it is already outside. */
function roof (a: Agent): number | null {
  const x = Math.floor(a.pos.x)
  const z = Math.floor(a.pos.z)
  let y = 200
  while (y > a.pos.y && (!a.solid(new Vec3(x, y, z)) || /leaves|log|mushroom|bamboo/.test(a.name(new Vec3(x, y, z))))) y--
  return y <= a.pos.y + 1 ? null : y + 1
}

export async function ensureScaffold (a: Agent, n: number): Promise<void> {
  if (a.count(...SCAFFOLD) >= n) return
  const pick = a.item(...pickaxesFrom('wooden_pickaxe'))
  // Stone that is safe to take: not holding back water or lava.
  const blocks = a.dim === 'the_nether' ? ['netherrack', 'blackstone', 'basalt'] : pick ? ['stone', 'deepslate', 'andesite', 'diorite', 'granite', 'tuff', 'dirt'] : ['dirt', 'grass_block']
  await harvest(a, blocks, SCAFFOLD, n, { distance: 24, explore: 2, test: p => !a.touchesLiquid(p) })
}

/** Cobblestone (or its deepslate equivalent), for tools and building. */
export async function gatherStone (a: Agent, n: number): Promise<void> {
  if (!a.item(...pickaxesFrom('wooden_pickaxe'))) await craft(a, 'wooden_pickaxe', 1)
  await harvest(a, ['stone', 'cobblestone', 'deepslate'], ['cobblestone', 'cobbled_deepslate'], n, { distance: 40, test: p => !a.touchesLiquid(p) })
}

/** Mines an ore until the agent has n of what it drops. */
export async function mine (a: Agent, ore: string, n: number): Promise<void> {
  const o = ORES[ore]
  if (!o) throw new SkillError(`unknown ore ${ore}`)
  if (a.dim !== 'overworld') throw new SkillError('ores are in the overworld')
  let misses = 0
  while (a.count(o.drop) < n) {
    a.check()
    await ensurePick(a, o.pick)
    a.assertFit()
    await a.tidy()
    const p = a.find(o.blocks, 72, 12, b => !a.touchesLava(b.position) && !a.isLiquid(b.position.offset(0, 1, 0)))
      .sort((x, y) => cost(a, x) - cost(a, y))[0]
    if (!p) {
      if (++misses > 8) throw new SkillError(`no ${ore} ore found`)
      // Go to the depth where it is common, then along that level.
      if (Math.abs(a.pos.y - o.y) > 14) {
        a.log(`no ${ore} in sight, heading for y=${o.y}`)
        await ensureScaffold(a, 16)
        await a.goto(new goals.GoalY(o.y), 180000).catch(e => { if (!(e instanceof SkillError)) throw e; a.check() })
      } else {
        await a.explore(48)
      }
      continue
    }
    try {
      await a.breakBlock(p, 100000)
      await a.collect(5, 6000)
    } catch (e) {
      if (!(e instanceof SkillError)) throw e
      a.check()
      a.log(`gave up on ${ore} at ${p}: ${e.message}`)
      a.giveUpOn(p)
    }
  }
}

/** Climbing costs blocks and time, so ore above the agent counts as further away. */
const cost = (a: Agent, p: Vec3): number => p.distanceTo(a.pos) + Math.max(0, p.y - a.pos.y)

/** Makes sure there is a working pickaxe of at least this kind. */
export async function ensurePick (a: Agent, kind: string): Promise<void> {
  if (a.item(...pickaxesFrom(kind))) return
  const tier = kind.split('_')[0]
  if (tier === 'wooden') return craft(a, 'wooden_pickaxe', 1)
  if (tier === 'stone') {
    await gatherStone(a, 3)
    return craft(a, 'stone_pickaxe', 1)
  }
  if (tier === 'iron') {
    await ironIngots(a, 3)
    return craft(a, 'iron_pickaxe', 1)
  }
  throw new SkillError(`needs a ${kind}`)
}

export async function ironIngots (a: Agent, n: number): Promise<void> {
  const missing = n - a.count('iron_ingot')
  if (missing <= 0) return
  await mine(a, 'iron', missing)
  await smelt(a)
}

/** Kills animals and cooks the meat until there are n portions. */
export async function hunt (a: Agent, n: number): Promise<void> {
  await surface(a)
  let misses = 0
  while (foodCount(a) + a.count(...RAW_MEAT) < n) {
    a.check()
    await a.waitOutNight()
    await a.tidy()
    const prey = a.entities(PREY, 48).find(e => Math.abs(e.position.y - a.pos.y) < 20)
    if (!prey) {
      if (++misses > 12) throw new SkillError('no animals found')
      await a.explore(64)
      continue
    }
    const before = a.count(...RAW_MEAT)
    a.log(`hunting a ${prey.name} at ${prey.position.floored()}`)
    try {
      await a.goto(new goals.GoalFollow(prey, 2), 25000)
    } catch (e) {
      if (!(e instanceof SkillError)) throw e
      a.check()
    }
    const where = prey.position.clone()
    if (await a.fight(prey, 12000, 24)) {
      await a.collect(8, 6000)
    } else if (prey.isValid && a.count(...RAW_MEAT) === before) {
      prey.name = 'unreachable' // not worth chasing again
    }
    if (where.distanceTo(a.pos) > 40) await sleep(50)
  }
  if (a.count(...RAW_MEAT) > 0) await cook(a)
}

/** Cooks what raw meat there is. */
export async function cook (a: Agent): Promise<void> {
  if (!a.count(...RAW_MEAT)) return
  if (!a.item(...pickaxesFrom('wooden_pickaxe'))) await craft(a, 'wooden_pickaxe', 1)
  if (!a.has('furnace') && !a.find(['furnace'], 16, 1).length) await gatherStone(a, 8)
  if (!a.has('coal') && !a.has('charcoal') && a.count(...LOGS) < 4) await gatherWood(a, 4)
  await smelt(a)
}

/** Digs gravel, putting it back and digging it again, until a flint drops. */
export async function flint (a: Agent): Promise<void> {
  for (let i = 0; i < 60 && !a.has('flint'); i++) {
    a.check()
    if (a.has('gravel')) {
      const floor = a.pos.floored()
      const spot = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)].map(d => floor.plus(d))
        .find(p => a.isAir(p) && a.solid(p.offset(0, -1, 0)))
      if (spot && await a.put(spot, ['gravel'], true)) {
        await a.dig(spot)
        await a.collect(4, 3000)
        await pickUpGravel(a)
        continue
      }
    }
    const before = a.count('gravel', 'flint')
    const p = a.find(['gravel'], 64, 12, b => !a.isLiquid(b.position.offset(0, 1, 0)))[0]
    if (!p) { await a.explore(64); continue }
    try {
      await a.breakBlock(p, 60000)
      await pickUpGravel(a)
    } catch (e) {
      if (!(e instanceof SkillError)) throw e
      a.check()
      a.giveUpOn(p)
    }
    if (a.count('gravel', 'flint') === before) a.giveUpOn(p)
  }
  if (!a.has('flint')) throw new SkillError('no flint')
}

async function pickUpGravel (a: Agent): Promise<void> {
  await sleep(400)
  const drop = a.entities(['item'], 5)[0]
  if (drop) await a.goto(new goals.GoalNear(drop.position.x, drop.position.y, drop.position.z, 0), 4000).catch(e => { if (!(e instanceof SkillError)) throw e; a.check() })
  await sleep(400)
}

/** Fills the bucket from a water source. */
export async function waterBucket (a: Agent): Promise<void> {
  for (let i = 0; i < 8 && !a.has('water_bucket'); i++) {
    const p = a.find(['water'], 64, 20, b => b.metadata === 0 && a.isAir(b.position.offset(0, 1, 0)))[0]
    if (!p) { await a.explore(64); continue }
    if (!await scoop(a, p, 'water_bucket')) a.giveUpOn(p)
  }
  if (!a.has('water_bucket')) throw new SkillError('no water found')
}

async function scoop (a: Agent, p: Vec3, gives: string): Promise<boolean> {
  try {
    await a.goto(new goals.GoalNear(p.x, p.y + 1, p.z, 3), 45000)
    const before = a.count(gives)
    for (const aim of [new Vec3(0.5, 0.9, 0.5), new Vec3(0.5, 0.5, 0.5), new Vec3(0.3, 0.8, 0.3), new Vec3(0.7, 0.8, 0.7)]) {
      await a.hold('bucket')
      await a.bot.lookAt(p.plus(aim), true)
      await sleep(100)
      a.bot.activateItem()
      await sleep(350)
      if (a.count(gives) > before) return true
    }
  } catch (e) {
    if (!(e instanceof SkillError)) throw e
    a.check()
  }
  return false
}
