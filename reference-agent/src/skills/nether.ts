// Portals, the fortress, blazes and endermen.
import { SkillError, Vec3, goals, sleep, type Agent } from '../agent.ts'
import { SCAFFOLD } from '../knowledge.ts'
import { craft } from './craft.ts'
import { ensureScaffold, flint, ironIngots, surface } from './gather.ts'

/** Frame of a 4x5 portal in the x/y plane, without corners. Inside: x 1..2, y 1..3. */
const FRAME = [[1, 0], [2, 0], [0, 1], [0, 2], [0, 3], [3, 1], [3, 2], [3, 3], [1, 4], [2, 4]] as const

/** Finds or makes a flat 4x3 spot with headroom near the agent. Returns the frame's lower left corner. */
async function portalSite (a: Agent): Promise<Vec3> {
  const base = a.pos.floored()
  const score = (o: Vec3): number => {
    let work = 0
    for (let x = 0; x < 4; x++) for (let z = -2; z <= 2; z++) {
      const floor = o.offset(x, -1, z)
      if (a.isLiquid(floor) || a.isLiquid(floor.offset(0, 1, 0))) return Infinity
      if (!a.solid(floor)) work += 2
      for (let y = 0; y < 5; y++) if (!a.isAir(o.offset(x, y, z))) work++
    }
    return work
  }
  let best: Vec3 | null = null
  let bestScore = Infinity
  for (let dx = -10; dx <= 10; dx += 2) for (let dz = -10; dz <= 10; dz += 2) for (let dy = -3; dy <= 3; dy++) {
    const o = base.offset(dx, dy, dz)
    const s = score(o)
    if (s < bestScore) { best = o; bestScore = s }
  }
  if (!best) throw new SkillError('no place for a portal')
  for (let x = 0; x < 4; x++) for (let z = -2; z <= 2; z++) {
    for (let y = 4; y >= 0; y--) {
      const p = best.offset(x, y, z)
      if (a.solid(p) || /leaves|log/.test(a.name(p))) await a.breakBlock(p, 20000).catch(e => { if (!(e instanceof SkillError)) throw e; a.check() })
    }
    const floor = best.offset(x, -1, z)
    if (!a.solid(floor)) {
      if (!a.reachable(floor, 4)) await a.goto(new goals.GoalNear(floor.x, floor.y + 1, floor.z, 3), 15000).catch(e => { if (!(e instanceof SkillError)) throw e; a.check() })
      await a.put(floor, SCAFFOLD, true)
    }
  }
  return best
}

/** Builds and lights a nether portal where the agent is, using 10 obsidian and a flint and steel. */
export async function buildPortal (a: Agent): Promise<void> {
  if (!a.has('obsidian', 10)) throw new SkillError('needs 10 obsidian')
  await igniter(a)
  if (a.dim === 'overworld') await surface(a)
  await ensureScaffold(a, 24)
  const o = await portalSite(a)
  a.log(`building a portal at ${o}`)
  const stand = o.offset(1, 0, 2)
  const at = (x: number, y: number): Vec3 => o.offset(x, y, 0)
  const go = async (): Promise<void> => {
    if (a.pos.distanceTo(stand.offset(0.5, 0, 0.5)) > 1.2) await a.goto(new goals.GoalNear(stand.x, stand.y, stand.z, 0), 20000)
  }
  // Corners carry cheap blocks, just to have something to build against.
  await go()
  for (const x of [0, 3]) await a.put(at(x, 0), SCAFFOLD)
  for (const [x, y] of FRAME) {
    if (y === 4 && x === 1) for (const cx of [0, 3]) { await go(); await a.put(at(cx, 4), SCAFFOLD) }
    for (let i = 0; a.name(at(x, y)) !== 'obsidian'; i++) {
      if (i > 3) throw new SkillError(`portal block ${x},${y} could not be placed`)
      if (a.solid(at(x, y))) await a.dig(at(x, y))
      await go()
      await a.put(at(x, y), ['obsidian'], i < 3)
    }
  }
  await light(a, o)
  a.memory.remember(a.dim === 'overworld' ? 'portal_overworld' : 'portal_nether', a.dim, at(1, 1))
}

async function igniter (a: Agent): Promise<void> {
  if (a.has('flint_and_steel')) return
  await ironIngots(a, 1)
  if (!a.has('flint')) await flint(a)
  await craft(a, 'flint_and_steel', 1)
}

async function light (a: Agent, o: Vec3): Promise<void> {
  for (let i = 0; i < 4; i++) {
    const inside = o.offset(1 + (i % 2), 1, 0)
    if (a.name(inside) === 'nether_portal') return
    for (let x = 1; x <= 2; x++) for (let y = 1; y <= 3; y++) if (a.solid(o.offset(x, y, 0))) await a.dig(o.offset(x, y, 0))
    await a.goto(new goals.GoalNear(o.x + 1, o.y, o.z + 2, 1), 15000)
    await a.hold('flint_and_steel')
    await a.use(o.offset(1 + (i % 2), 0, 0))
    await sleep(700)
  }
  if (a.name(o.offset(1, 1, 0)) !== 'nether_portal') throw new SkillError('the portal did not light')
}

/** A portal does nothing for someone who arrived through it until they have been outside it. */
async function stepOut (a: Agent): Promise<void> {
  const inPortal = (): boolean => a.name(a.pos.floored()) === 'nether_portal'
  for (let i = 0; i < 6 && inPortal(); i++) {
    await a.bot.look(i * Math.PI / 2, 0, true)
    a.bot.setControlState('forward', true)
    await sleep(700)
    a.bot.clearControlStates()
  }
  if (!inPortal()) await sleep(1500)
}

/** Walks into the nearest portal and waits to come out on the other side. */
async function passThrough (a: Agent): Promise<void> {
  const from = a.dim
  const p = a.find(['nether_portal'], 48, 12).sort((x, y) => x.y - y.y)[0]
  if (!p) throw new SkillError('no portal here')
  a.memory.remember(from === 'overworld' ? 'portal_overworld' : 'portal_nether', from, p)
  await stepOut(a)
  await a.goto(new goals.GoalNear(p.x, p.y, p.z, 2), 60000)
  const bot = a.bot
  const end = Date.now() + 25000
  while (a.dim === from && Date.now() < end) {
    a.check()
    const inside = a.name(a.pos.floored()) === 'nether_portal'
    if (!inside) {
      await bot.lookAt(p.offset(0.5, 1, 0.5), true)
      bot.setControlState('forward', true)
      bot.setControlState('jump', p.y > a.pos.y + 0.4)
    } else {
      bot.clearControlStates()
    }
    await sleep(100)
  }
  bot.clearControlStates()
  if (a.dim === from) throw new SkillError('the portal did not take us through')
  await sleep(1500)
  await a.arrived()
  const other = a.find(['nether_portal'], 16, 4)[0]
  if (other) a.memory.remember(a.dim === 'overworld' ? 'portal_overworld' : 'portal_nether', a.dim, other)
  await stepOut(a)
  a.log(`came through to ${a.dim}`)
}

/** Gets back to a known portal of this dimension. */
async function toPortal (a: Agent): Promise<boolean> {
  if (a.find(['nether_portal'], 32, 1).length) return true
  const known = a.memory.place(a.dim === 'overworld' ? 'portal_overworld' : 'portal_nether')
  if (!known || known.dim !== a.dim) return false
  await a.travel(known.x, known.z, { near: 12, y: known.y })
  try {
    await a.goto(new goals.GoalNear(known.x, known.y, known.z, 6), 120000)
  } catch (e) {
    if (!(e instanceof SkillError)) throw e
    a.check()
  }
  if (a.find(['nether_portal'], 32, 1).length > 0) return true
  // A ghast may have blown out the portal fire; relight the obsidian frame if we have flint and steel.
  if (a.has('flint_and_steel')) {
    const base = a.find(['obsidian'], 16, 16, b => a.isAir(b.position.offset(0, 1, 0)))[0]
    if (base) {
      await a.approach(base, 20000).catch(() => {})
      await a.hold('flint_and_steel')
      await a.use(base).catch(() => {})
      await sleep(700)
    }
  }
  return a.find(['nether_portal'], 32, 1).length > 0
}

export async function findFortress (a: Agent): Promise<void> {
  if (a.dim !== 'the_nether') throw new SkillError('not in the nether')
  const visited = new Set<string>()
  const cell = (p: Vec3): string => `${Math.floor(p.x / 24)},${Math.floor(p.z / 24)}`
  const blazeSpawner = (): Vec3 | undefined =>
    a.find(['spawner'], 176, 6, b => near(a, b.position, 'nether_bricks', 3))[0]

  for (let i = 0; i < 40; i++) {
    a.check()
    const spawner = blazeSpawner()
    if (spawner) {
      a.memory.remember('spawner', a.dim, spawner)
      a.log(`blaze spawner at ${spawner}`)
      return
    }
    visited.add(cell(a.pos))
    const bricks = a.find(['nether_bricks'], 176, 200).find(p => !visited.has(cell(p)))
    if (bricks) {
      visited.add(cell(bricks))
      a.memory.remember('fortress', a.dim, bricks)
      a.log(`sweeping fortress at ${bricks}`)
      await a.travel(bricks.x, bricks.z, { near: 12, ms: 180000, y: bricks.y, stopIf: () => !!blazeSpawner() }).catch(e => {
        if (!(e instanceof SkillError)) throw e
        a.check()
      })
      continue
    }
    await a.explore(96)
  }
  throw new SkillError('no fortress found')
}

export async function enterNether (a: Agent): Promise<void> {
  if (a.dim === 'the_nether') return
  if (!await toPortal(a)) await buildPortal(a)
  await passThrough(a)
}

export async function leaveNether (a: Agent): Promise<void> {
  if (a.dim === 'overworld') return
  if (!await toPortal(a)) {
    if (!a.has('obsidian', 10)) throw new SkillError('the way back is lost')
    await buildPortal(a)
  }
  await passThrough(a)
}

function near (a: Agent, p: Vec3, name: string, r: number): boolean {
  for (let x = -r; x <= r; x++) for (let y = -r; y <= r; y++) for (let z = -r; z <= r; z++) if (a.name(p.offset(x, y, z)) === name) return true
  return false
}

/** Walls itself in and recovers. */
export async function rest (a: Agent): Promise<void> {
  if (a.count(...SCAFFOLD) < 10) await ensureScaffold(a, 16).catch(e => { if (!(e instanceof SkillError)) throw e; a.check() })
  if (!await a.bunker()) {
    await a.eat()
    await a.wait(3000)
  }
  if (a.bot.health < 12 && !a.item('cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken', 'bread')) throw new SkillError('hurt and out of food')
}

/** Kills endermen until there are n pearls. Works in any dimension; at night in the overworld. */
export async function huntEndermen (a: Agent, n: number): Promise<void> {
  if (a.dim === 'overworld') await surface(a)
  let dry = 0
  while (a.count('ender_pearl') + a.count('ender_eye') < n) {
    a.check()
    await a.tend()
    if (a.bot.health < 10) { await rest(a); continue }
    if (a.dim === 'overworld' && !a.night) {
      // Only night brings endermen out. Daylight is for resting and eating.
      if (a.bot.food < 18) await a.eat()
      await a.wait(5000)
      continue
    }
    if (a.dim === 'the_nether' && dry % 4 === 0) {
      const warped = a.find(['warped_nylium'], 160, 1)[0]
      if (warped && warped.distanceTo(a.pos) > 40) await a.travel(warped.x, warped.z, { near: 16, ms: 240000 }).catch(e => { if (!(e instanceof SkillError)) throw e; a.check() })
    }
    const target = a.entities(['enderman'], 64).find(e => Math.abs(e.position.y - a.pos.y) < 16)
    if (!target) {
      if (++dry > 60) throw new SkillError('no endermen found')
      await a.explore(56)
      continue
    }
    dry = 0
    try {
      await a.goto(new goals.GoalFollow(target, 3), 25000)
    } catch (e) {
      if (!(e instanceof SkillError)) throw e
      a.check()
    }
    if (target.isValid && target.position.distanceTo(a.pos) < 24) {
      a.log(`fighting an enderman, ${a.count('ender_pearl')} pearls so far`)
      // It teleports around, but once hit it keeps coming back.
      for (let i = 0; i < 4 && target.isValid; i++) {
        if (await a.fight(target, 12000, 24)) { await a.collect(12, 6000); break }
        if (a.bot.health < 8) break
        await a.wait(800)
      }
    }
  }
}
