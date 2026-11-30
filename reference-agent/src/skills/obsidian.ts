// Obsidian, cast one block at a time: lava is carried in a bucket to a hole well away from the pool,
// hardened with water there, and mined with solid ground all around. Mining at the pool itself is
// quicker, but the water pushes whoever stands in it towards the lava.
import { SkillError, Vec3, goals, sleep, type Agent } from '../agent.ts'
import { craft } from './craft.ts'
import { ensureScaffold, ironIngots, waterBucket } from './gather.ts'

const SIDES = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)]

/** A lava source and a place to scoop it from: on solid ground, one block back from the edge. */
interface Shore { lava: Vec3, stand: Vec3 }

function shore (a: Agent): Shore | null {
  for (const lava of a.find(['lava'], 56, 80, b => b.metadata === 0 && a.isAir(b.position.offset(0, 1, 0)))) {
    for (const f of SIDES) {
      const edge = lava.plus(f)
      const back = edge.plus(f)
      if (!a.solid(edge) || !a.isAir(edge.offset(0, 1, 0)) || !a.solid(back)) continue
      const stand = back.offset(0, 1, 0)
      if (!a.isAir(stand) || !a.isAir(stand.offset(0, 1, 0)) || a.touchesLava(stand) || a.touchesLava(back)) continue
      return { lava, stand }
    }
  }
  return null
}

/** The casting hole, where to stand, and the block the water is poured on. */
interface Mould { hole: Vec3, stand: Vec3, tap: Vec3 }

function noLava (a: Agent, p: Vec3, r: number): boolean {
  for (let x = -r; x <= r; x++) for (let y = -2; y <= 2; y++) for (let z = -r; z <= r; z++) if (a.name(p.offset(x, y, z)) === 'lava') return false
  return true
}

function mouldSite (a: Agent): Mould | null {
  const c = a.pos.floored()
  let best: Mould | null = null
  let bestD = Infinity
  for (let dx = -14; dx <= 14; dx++) for (let dz = -14; dz <= 14; dz++) for (let dy = -3; dy <= 3; dy++) {
    const hole = c.offset(dx, dy, dz)
    const d = hole.distanceTo(c)
    if (d >= bestD || !a.solid(hole) || !a.solid(hole.offset(0, -1, 0)) || /gravel|sand|obsidian/.test(a.name(hole))) continue
    if (!SIDES.every(s => a.solid(hole.plus(s)))) continue
    const clear = (p: Vec3): boolean => a.isAir(p.offset(0, 1, 0)) && a.isAir(p.offset(0, 2, 0))
    if (!clear(hole)) continue
    for (const f of SIDES) {
      const tap = hole.plus(f)
      const near = hole.minus(f)
      const stand = near.minus(f)
      if (!clear(tap) || !clear(near) || !clear(stand) || !a.solid(stand) || !noLava(a, hole, 4)) continue
      best = { hole, stand: stand.offset(0, 1, 0), tap }
      bestD = d
      break
    }
  }
  return best
}

/** Digs out a small room in solid rock when there is no open floor to work on. */
async function digRoom (a: Agent): Promise<void> {
  const away = a.pos.floored()
  const rock = a.find(['stone', 'deepslate', 'tuff', 'granite', 'diorite', 'andesite', 'dirt'], 24, 200)
    .filter(p => p.distanceTo(away) > 6 && Math.abs(p.y - away.y) < 6)
  for (const p of rock) {
    let ok = true
    for (let x = -3; x <= 3 && ok; x++) for (let z = -3; z <= 3 && ok; z++) for (let y = -2; y <= 3 && ok; y++) {
      if (!a.solid(p.offset(x, y, z)) || /gravel|sand/.test(a.name(p.offset(x, y, z)))) ok = false
    }
    if (!ok) continue
    a.log(`digging a workplace at ${p}`)
    for (let x = -2; x <= 2; x++) for (let z = -1; z <= 1; z++) for (const y of [1, 0]) await a.breakBlock(p.offset(x, y, z), 30000)
    return
  }
  throw new SkillError('no safe place to work near the lava')
}

async function scoop (a: Agent, p: Vec3, gives: string): Promise<boolean> {
  const before = a.count(gives)
  for (const aim of [new Vec3(0.5, 0.8, 0.5), new Vec3(0.5, 0.5, 0.5), new Vec3(0.3, 0.8, 0.5), new Vec3(0.7, 0.8, 0.5)]) {
    await a.hold('bucket')
    await a.bot.lookAt(p.plus(aim), true)
    await sleep(120)
    a.bot.activateItem()
    await sleep(350)
    a.check()
    if (a.count(gives) > before) return true
  }
  return false
}

async function cast (a: Agent, m: Mould): Promise<void> {
  const stand = async (): Promise<void> => {
    await a.goto(new goals.GoalBlock(m.stand.x, m.stand.y, m.stand.z), 60000)
    await a.settle()
  }
  await stand()
  if (a.name(m.hole) !== 'lava' && a.name(m.hole) !== 'obsidian') {
    if (a.solid(m.hole) && !await a.dig(m.hole)) throw new SkillError('could not dig the mould')
    await stand()
    await a.hold('lava_bucket')
    // The far wall: the line to the bottom would hit the near edge and spill the lava right here.
    await a.bot.lookAt(m.hole.offset(0.5, 0.7, 0.5).plus(m.tap.minus(m.hole).scaled(0.49)), true)
    await sleep(120)
    a.bot.activateItem()
    await a.until('lava in the mould', () => a.name(m.hole) === 'lava', 2500)
  }
  if (a.name(m.hole) === 'lava') {
    await a.hold('water_bucket')
    await a.bot.lookAt(m.tap.offset(0.5, 1, 0.5), true)
    await sleep(120)
    a.bot.activateItem()
    await a.until('the lava to harden', () => a.name(m.hole) === 'obsidian', 5000)
    await sleep(300)
    await stand()
    if (!await scoop(a, m.tap.offset(0, 1, 0), 'water_bucket')) throw new SkillError('could not take the water back')
    await sleep(1800) // let the rest of the water drain
  }
  const before = a.count('obsidian')
  for (let i = 0; i < 8 && a.count('obsidian') === before; i++) {
    await a.settle()
    if (a.name(m.hole) === 'obsidian') {
      if (!a.reachable(m.hole, 4)) await stand()
      await a.dig(m.hole)
    }
    await sleep(300)
    await a.collect(5, 5000)
  }
  if (a.count('obsidian') === before) throw new SkillError('the obsidian was lost')
}

export async function obsidian (a: Agent, n: number): Promise<void> {
  if (!a.has('diamond_pickaxe')) throw new SkillError('needs a diamond pickaxe')
  // One bucket stays with the water, the other carries lava.
  if (!a.has('water_bucket')) {
    if (!a.has('bucket')) await craft(a, 'bucket', 1)
    await waterBucket(a)
  }
  if (!a.has('bucket') && !a.has('lava_bucket')) {
    await ironIngots(a, 3)
    await craft(a, 'bucket', 1)
  }
  let mould: Mould | null = null
  let fails = 0
  let moves = 0
  while (a.count('obsidian') < n) {
    a.check()
    await a.tend()
    a.assertFit()
    await a.tidy()
    if (!a.has('water_bucket')) await waterBucket(a)
    if (!a.has('lava_bucket')) {
      const s = shore(a)
      if (!s) {
        if (++moves > 14) throw new SkillError('no lava pool found')
        mould = null
        a.log('no lava pool in sight')
        if (a.pos.y > -35) {
          await ensureScaffold(a, 32)
          await a.goto(new goals.GoalY(-50), 240000).catch(e => { if (!(e instanceof SkillError)) throw e; a.check() })
        } else await a.explore(48)
        continue
      }
      try {
        await a.goto(new goals.GoalBlock(s.stand.x, s.stand.y, s.stand.z), 90000)
        if (!await scoop(a, s.lava, 'lava_bucket')) a.giveUpOn(s.lava)
      } catch (e) {
        if (!(e instanceof SkillError)) throw e
        a.check()
        a.giveUpOn(s.lava)
      }
      continue
    }
    try {
      if (!mould || a.pos.distanceTo(mould.hole) > 40) {
        mould = mouldSite(a)
        if (!mould) {
          await digRoom(a)
          mould = mouldSite(a)
        }
        if (!mould) throw new SkillError('no safe place to work near the lava')
        a.log(`casting obsidian at ${mould.hole}`)
      }
      await cast(a, mould)
      fails = 0
      a.log(`obsidian: ${a.count('obsidian')} of ${n}`)
    } catch (e) {
      if (!(e instanceof SkillError)) throw e
      a.check()
      a.log(`casting failed: ${e.message}`)
      mould = null
      if (++fails > 5) throw e
    }
  }
}
