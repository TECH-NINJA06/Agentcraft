// The body: everything a skill needs to act in the world. Each action can be interrupted: danger is
// handled first and the action then continues; death and deadlines throw.
import mineflayer, { type Bot } from 'mineflayer'
import pf from 'mineflayer-pathfinder'
import { Vec3 } from 'vec3'
import type { Block } from 'prismarine-block'
import type { Entity } from 'prismarine-entity'
import type { Item } from 'prismarine-item'
import { ARMOR, FOOD, GOOD_FOOD, HOSTILE, JUNK, SCAFFOLD, WEAPONS, isNight } from './knowledge.ts'
import { Memory, type Place } from './memory.ts'
import { search } from './search.ts'

const { Movements, goals, pathfinder } = pf
export { goals, Vec3 }
export type { Block, Entity, Item }

/** A skill could not do what was asked. The planner may try something else. */
export class SkillError extends Error {}
/** The agent died. Whatever was going on is over. */
export class Died extends Error {}
/** The connection is gone. */
export class Disconnected extends Error {}

export interface Config { host: string, port: number, version: string, username: string, dataDir: string }

export const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
const UP = new Vec3(0, 1, 0)
const SIDES = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)]
const FACES = [new Vec3(0, -1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1), UP]

export class Agent {
  readonly bot: Bot
  readonly memory: Memory
  private readonly deaths = { count: 0, seen: 0 }
  private ended: string | null = null
  private lastHurt = 0
  private lastHealth = 20
  private fighting = false
  private coverFailed = 0
  private lastLook = 0
  /** Set by skills that deal with attackers themselves. */
  guarded = false
  private tending = false
  private deadline = Infinity
  /** Blocks that could not be reached, so that they are not chosen again. Key -> expiry. */
  private readonly avoid = new Map<string, number>()
  /** The last few seconds, for working out what went wrong after a death. */
  private readonly recorder: string[] = []

  constructor (config: Config, memory: Memory) {
    this.memory = memory
    this.bot = mineflayer.createBot({
      host: config.host, port: config.port, username: config.username, version: config.version, auth: 'offline', logErrors: false
    })
    this.bot.loadPlugin(pathfinder)
    this.bot.on('death', () => {
      this.deaths.count++
      const p = this.bot.entity.position
      memory.data.deaths.push({ dim: this.dim, x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z), at: Date.now(), cause: this.nearestMobName() })
      memory.save()
      this.log(`died at ${p.floored()} in ${this.dim}\n  ` + this.recorder.slice(-45).join('\n  '))
    })
    this.bot.on('health', () => {
      if (this.bot.health < this.lastHealth) this.lastHurt = Date.now()
      if (this.bot.health > 0 && this.bot.health <= this.lastHealth - 4) this.log(`hurt ${(this.lastHealth - this.bot.health).toFixed(1)}; before: ${this.recorder.slice(-16).join(' | ')}`)
      this.lastHealth = this.bot.health
    })
    let ticks = 0
    let recorded = 20
    this.bot.on('physicsTick', () => {
      if (++ticks % 5 && this.bot.health === recorded) return
      const p = this.bot.entity.position
      const f = p.floored()
      const mobs = Object.values(this.bot.entities).filter(e => e !== this.bot.entity && e.name! in HOSTILE && e.position.distanceTo(p) < 8).map(e => e.name)
      this.recorder.push(`hp${this.bot.health.toFixed(1)} at ${p.x.toFixed(1)},${p.y.toFixed(1)},${p.z.toFixed(1)} feet ${this.name(f)} head ${this.name(f.offset(0, 1, 0))} below ${this.name(f.offset(0, -1, 0))} holding ${this.bot.heldItem?.name ?? 'nothing'}${this.bot.targetDigBlock ? ' digging ' + this.bot.targetDigBlock.name : ''}${mobs.length ? ' near ' + mobs.join(',') : ''}`)
      recorded = this.bot.health
      if (this.recorder.length > 160) this.recorder.splice(0, 80)
    })
    this.bot.on('blockUpdate' as any, (before: Block | null, after: Block | null) => {
      const at = after?.position ?? before?.position
      if (at && this.bot.entity && at.distanceTo(this.pos) < 3.5 && before?.name !== after?.name) this.recorder.push(`block ${at} ${before?.name} -> ${after?.name}`)
    })
    this.bot.on('path_reset' as any, (why: string) => { this.recorder.push(`path reset: ${why}`) })
    this.bot.on('path_update' as any, (r: any) => {
      const next = r.path.slice(0, 3).map((m: any) => `${m.x},${m.y},${m.z}${m.toPlace.length ? ' place ' + m.toPlace.map((t: any) => `${t.x},${t.y},${t.z}+${t.dx},${t.dy},${t.dz}`).join(' ') : ''}${m.toBreak.length ? ' break' : ''}`)
      this.recorder.push(`path ${r.status} ${r.path.length}: ${next.join('; ')}`)
    })
    this.bot.on('end', reason => { this.ended = reason })
    this.bot.on('kicked', reason => { this.log('kicked: ' + JSON.stringify(reason)) })
    this.bot.on('error', e => { this.log('connection error: ' + e.message) })
  }

  log (text: string): void {
    const p = this.bot?.entity?.position
    console.log(`${new Date().toISOString().slice(11, 19)} [${this.dim.slice(0, 6)} ${p ? p.floored() : ''} hp${Math.ceil(this.bot?.health ?? 0)} f${this.bot?.food ?? 0}] ${text}`)
  }

  async ready (): Promise<void> {
    const end = Date.now() + 60000
    while (!this.bot.entity || !this.bot.game?.dimension || !(this.bot.health > 0)) {
      if (this.ended !== null) throw new Disconnected(this.ended)
      if (Date.now() > end) throw new Disconnected('did not spawn')
      await sleep(100)
    }
    // The server's half width is the 32-bit float 0.3, which is a little over 0.3. With exactly 0.3 the
    // agent overlaps a wall it jumps against by 12 nanometres, and the server rejects every move.
    ;(this.bot as any).physics.playerHalfWidth = 0.3000001
    // minecraft-data files every ore above coal, and obsidian, under a material with no pickaxe speeds, so
    // they would be mined as if by hand: 75 seconds instead of 9 for obsidian.
    const materials = (this.bot.registry as any).materials
    materials.incorrect_for_wooden_tool = materials['mineable/pickaxe']
    await this.chunks()
    this.setMovements()
  }

  /** Waits for nearby chunks. Planning a path into chunks that have not arrived yet always fails. */
  async chunks (): Promise<void> {
    await Promise.race([this.bot.waitForChunksToLoad(), sleep(20000)])
    const end = Date.now() + 10000
    while (Date.now() < end && !this.bot.blockAt(this.pos.offset(0, -1, 0))) await sleep(100)
    await sleep(500)
  }

  /** @param desperate with no other way out, water may be let in and the agent's own furniture broken */
  private setMovements (desperate = false): void {
    const bot = this.bot
    const m = new Movements(bot)
    const nether = this.dim !== 'overworld'
    m.allowParkour = !nether
    m.allowSprinting = true
    m.maxDropDown = 3
    m.allow1by1towers = true
    m.digCost = 1
    m.placeCost = 2
    ;(m as any).liquidCost = 3
    m.infiniteLiquidDropdownDistance = false
    m.dontCreateFlow = true
    if (desperate) {
      const lava = bot.registry.blocksByName.lava!.id
      ;(m as any).safeToBreak = function (block: any) {
        if (!block.type || this.blocksCantBreak.has(block.type)) return false
        return ![UP, ...SIDES].some(f => bot.blockAt(block.position.plus(f), false)?.type === lava)
      }
    }
    m.scafoldingBlocks = SCAFFOLD.map(n => bot.registry.itemsByName[n]?.id).filter((id): id is number => id !== undefined)
    for (const n of ['spawner', 'end_portal_frame', 'obsidian', 'nether_portal', 'chest', 'trapped_chest', ...(desperate ? [] : ['furnace', 'crafting_table']),
      'trial_spawner', 'vault', 'suspicious_sand', 'infested_stone', 'infested_stone_bricks', 'infested_cobblestone',
      'infested_mossy_stone_bricks', 'infested_cracked_stone_bricks', 'infested_chiseled_stone_bricks', 'infested_deepslate']) {
      const b = bot.registry.blocksByName[n]
      if (b) m.blocksCantBreak.add(b.id)
    }
    for (const n of ['magma_block', 'sweet_berry_bush', 'powder_snow', 'cactus', 'wither_rose', 'soul_fire', 'campfire', 'soul_campfire',
      'end_portal', 'nether_portal', 'pointed_dripstone', 'cobweb']) {
      const b = bot.registry.blocksByName[n]
      if (b) m.blocksToAvoid.add(b.id)
    }
    if (nether) {
      // The shore of the lava sea is where agents die. Any detour that stays above it or off the edge is worth it.
      const lava = bot.registry.blocksByName.lava!.id
      m.exclusionAreasStep.push((b: any) => {
        const p = b?.position as Vec3 | undefined
        if (!p) return 0
        if (p.y <= 34) return 30
        if (p.y <= 46) return 2
        for (const f of SIDES) {
          if (bot.blockAt(p.plus(f), false)?.type === lava || bot.blockAt(p.plus(f).offset(0, -1, 0), false)?.type === lava) return 12
        }
        return 0
      })
      m.exclusionAreasPlace.push((b: any) => (b?.position?.y ?? 64) <= 34 ? 30 : 0)
    }
    bot.pathfinder.setMovements(m)
    bot.pathfinder.thinkTimeout = 8000
    bot.pathfinder.tickTimeout = 30
  }

  // ---- state ------------------------------------------------------------------------------------

  get pos (): Vec3 { return this.bot.entity.position }
  get dim (): 'overworld' | 'the_nether' | 'the_end' {
    return String(this.bot?.game?.dimension ?? 'overworld').replace('minecraft:', '') as any
  }

  get night (): boolean { return this.dim === 'overworld' && isNight(this.bot.time.timeOfDay) }

  items (): Item[] { return this.bot.inventory.items() }

  count (...names: string[]): number {
    return this.items().filter(i => names.includes(i.name)).reduce((n, i) => n + i.count, 0) +
      [5, 6, 7, 8, 45].map(s => this.bot.inventory.slots[s]).filter(i => i && names.includes(i.name)).reduce((n, i) => n + i!.count, 0)
  }

  has (name: string, n = 1): boolean { return this.count(name) >= n }
  item (...names: string[]): Item | undefined {
    for (const n of names) {
      const found = this.items().find(i => i.name === n)
      if (found) return found
    }
  }

  /** Everything checks here: the only way out of a running skill other than returning or failing. */
  check (): void {
    if (this.ended !== null) throw new Disconnected(this.ended)
    if (this.deaths.count !== this.deaths.seen) throw new Died('died')
    if (Date.now() > this.deadline) throw new SkillError('ran out of time')
  }

  /** After a death, once respawned. */
  async recoverFromDeath (): Promise<void> {
    this.stop()
    const end = Date.now() + 20000
    while (!(this.bot.health > 0) && Date.now() < end) {
      if (this.ended !== null) throw new Disconnected(this.ended)
      await sleep(100)
    }
    await sleep(500)
    this.deaths.seen = this.deaths.count
    this.fighting = this.tending = this.guarded = false
    await this.chunks()
    this.setMovements()
  }

  /** Runs fn with a time limit, enforced at every check(). */
  async within<T> (ms: number, fn: () => Promise<T>): Promise<T> {
    const outer = this.deadline
    this.deadline = Math.min(outer, Date.now() + ms)
    try {
      return await fn()
    } finally {
      this.deadline = outer
      this.stop()
    }
  }

  stop (): void {
    if (this.ended !== null) return
    this.bot.pathfinder.setGoal(null)
    this.bot.clearControlStates()
    if (this.bot.targetDigBlock) this.bot.stopDigging()
  }

  async wait (ms: number): Promise<void> {
    const end = Date.now() + ms
    while (Date.now() < end) {
      this.check()
      if (this.danger) await this.tend()
      await sleep(Math.min(100, Math.max(1, end - Date.now())))
    }
  }

  async until (what: string, fn: () => unknown, ms = 5000): Promise<void> {
    const end = Date.now() + ms
    while (!fn()) {
      this.check()
      if (Date.now() > end) throw new SkillError(`timed out: ${what}`)
      await sleep(50)
    }
  }

  // ---- looking around -----------------------------------------------------------------------------

  block (p: Vec3): Block | null { return this.bot.blockAt(p) }
  name (p: Vec3): string { return this.bot.blockAt(p)?.name ?? 'unknown' }
  solid (p: Vec3): boolean { return this.bot.blockAt(p)?.boundingBox === 'block' }
  isAir (p: Vec3): boolean { return /^(air|cave_air|void_air)$/.test(this.name(p)) }
  open (p: Vec3): boolean { return this.bot.blockAt(p)?.boundingBox === 'empty' && !this.isLiquid(p) }
  isLiquid (p: Vec3): boolean { return /^(water|lava|bubble_column)$/.test(this.name(p)) }

  private key (p: Vec3): string { return `${this.dim} ${p.x} ${p.y} ${p.z}` }
  giveUpOn (p: Vec3, ms = 600000): void { this.avoid.set(this.key(p), Date.now() + ms) }

  /** Positions of the named blocks, nearest first. This uses every chunk the server has sent. */
  find (names: string[], distance = 64, count = 64, test?: (b: Block) => boolean): Vec3[] {
    const ids = names.map(n => this.bot.registry.blocksByName[n]?.id).filter((id): id is number => id !== undefined)
    const now = Date.now()
    return search(this.bot, ids, this.pos, distance, count, p =>
      (this.avoid.get(this.key(p)) ?? 0) < now && (!test || test(this.bot.blockAt(p)!)))
  }

  touchesLava (p: Vec3): boolean { return FACES.some(f => this.name(p.plus(f)) === 'lava') }

  touchesLiquid (p: Vec3): boolean { return FACES.some(f => this.isLiquid(p.plus(f))) }

  entities (names: string[], distance: number): Entity[] {
    return Object.values(this.bot.entities)
      .filter(e => e !== this.bot.entity && e.isValid && names.includes(e.name ?? '') && e.position.distanceTo(this.pos) <= distance)
      .sort((a, b) => a.position.distanceTo(this.pos) - b.position.distanceTo(this.pos))
  }

  private nearestMobName (): string {
    return this.entities(Object.keys(HOSTILE), 16)[0]?.name ?? 'environment'
  }

  canSee (e: Entity): boolean {
    const from = this.pos.offset(0, 1.6, 0)
    const to = e.position.offset(0, (e.height ?? 1.8) * 0.7, 0)
    const d = to.minus(from)
    const hit = this.bot.world.raycast(from, d.normalize(), Math.max(0.1, from.distanceTo(to) - 0.5))
    return !hit
  }

  // ---- danger ----------------------------------------------------------------------------------------

  get hurtRecently (): boolean { return Date.now() - this.lastHurt < 3000 }

  /** The mob that has to be dealt with now, if any. */
  threat (): Entity | null {
    if (this.fighting || this.tending || this.guarded) return null
    for (const e of this.entities(Object.keys(HOSTILE), 12)) {
      const d = e.position.distanceTo(this.pos)
      const range = this.hurtRecently ? Math.max(5, HOSTILE[e.name!]!) : HOSTILE[e.name!]!
      if (d <= range && Math.abs(e.position.y - this.pos.y) < 5 && this.canSee(e)) return e
    }
    return null
  }

  get inLava (): boolean { return this.name(this.pos.floored()) === 'lava' || this.name(this.pos.offset(0, 1, 0).floored()) === 'lava' }

  /** Anything that cannot wait until the current action is finished. */
  get danger (): boolean { return this.inLava || this.drowning || this.threat() !== null }

  get headUnderWater (): boolean { return /water|bubble|kelp|seagrass/.test(this.name(this.pos.offset(0, 1.62, 0).floored())) }
  get drowning (): boolean { return this.headUnderWater && (this.bot.oxygenLevel ?? 20) <= 8 }

  /** Comes up for air, digging through whatever is in the way. */
  private async breathe (): Promise<void> {
    const bot = this.bot
    bot.pathfinder.setGoal(null)
    if (bot.targetDigBlock) bot.stopDigging()
    const end = Date.now() + 15000
    while (this.headUnderWater && Date.now() < end) {
      if (this.deaths.count !== this.deaths.seen || this.ended !== null) this.check()
      bot.setControlState('jump', true)
      const above = this.pos.offset(0, 2.1, 0).floored()
      if (this.solid(above) && this.pos.y % 1 > 0.1) {
        const block = this.block(above)!
        const tool = (bot.pathfinder as any).bestHarvestTool(block) as Item | null
        if (tool) await bot.equip(tool, 'hand').catch(() => {})
        await Promise.race([bot.dig(block, true).catch(() => {}), sleep(5000)])
      }
      await sleep(50)
    }
    // Take a few breaths before whatever led under water goes on.
    const breath = Date.now() + 3000
    while (Date.now() < breath && !this.headUnderWater && (bot.oxygenLevel ?? 20) < 18) await sleep(50)
    bot.setControlState('jump', false)
  }


  /** Fit to meet what comes out at night. */
  get equipped (): boolean {
    return !!this.item('diamond_sword', 'iron_sword', 'stone_sword') && this.count('iron_chestplate', 'diamond_chestplate') > 0
  }

  /** Waits for daylight behind walls, unless the agent can look after itself. Deep underground it makes no difference. */
  async waitOutNight (): Promise<void> {
    if (!this.night || this.equipped || this.pos.y < 50 || this.count(...SCAFFOLD) < 12) return
    this.log('waiting for daylight')
    const gaps = await this.enclose()
    while (this.night) {
      this.check()
      for (const p of gaps()) await this.put(p, SCAFFOLD, true)
      if (this.bot.food < 18 && this.bot.health < 16) await this.eat()
      const e = this.entities(Object.keys(HOSTILE), 3).find(e => this.canSee(e))
      if (e) this.hit(e)
      await sleep(1000)
    }
  }

  /** Long jobs stop here when the agent is hurt and has nothing to eat: it will not get better by itself. */
  assertFit (): void {
    if (this.bot.health < 11 && this.bot.food < 18 && !this.item(...GOOD_FOOD)) throw new SkillError('hurt and out of food')
  }

  /** Deals with danger and hunger. Safe to call between any two actions. */
  async tend (): Promise<void> {
    if (this.fighting || this.tending) return
    this.tending = true
    try {
      this.check()
      if (this.inLava) await this.escapeLava()
      if (this.drowning) await this.breathe()
      for (let i = 0; i < 12; i++) {
        this.tending = false
        const t = this.threat()
        this.tending = true
        if (!t) break
        // Walls help against a crowd or someone shooting. A lone zombie in arm's reach is better just hit.
        const shooters = this.entities(['blaze', 'skeleton', 'stray', 'bogged', 'parched', 'pillager', 'witch', 'piglin'], 16).length
        const crowd = this.entities(Object.keys(HOSTILE), 8).length
        const low = this.entities(['blaze'], 18).length ? 10 : shooters || crowd > 2 ? 6 : 0
        if (this.bot.health <= low && !this.entities(['creeper'], 5).length) {
          if (await this.bunker()) break
        }
        await this.fight(t, 15000)
      }
      const hungry = this.bot.food <= 14 || (this.bot.health < 12 && this.bot.food < 20)
      if (hungry) await this.eat()
      if (this.bot.health <= 7 && this.bot.food > 17) await this.bunker()
    } finally {
      this.tending = false
    }
  }

  async eat (): Promise<boolean> {
    const starving = this.bot.food <= 6
    while (this.bot.food < 20) {
      const food = this.item(...(starving ? FOOD : GOOD_FOOD))
      if (!food) return false
      const before = this.bot.food
      this.bot.pathfinder.setGoal(null)
      this.bot.clearControlStates()
      try {
        await this.bot.equip(food, 'hand')
        await Promise.race([this.bot.consume(), sleep(3500).then(() => { throw new Error('slow') })])
      } catch {
        this.bot.deactivateItem()
      }
      this.check()
      if (this.bot.food <= before) return false
      if (this.bot.food >= 18 && this.bot.health >= 16) break
    }
    return true
  }

  async arm (): Promise<void> {
    const w = this.item(...WEAPONS)
    if (w && this.bot.heldItem?.name !== w.name) await this.bot.equip(w, 'hand').catch(() => {})
  }

  inReach (e: Entity): boolean {
    return e.position.offset(0, Math.min(1, (e.height ?? 1) / 2), 0).distanceTo(this.pos.offset(0, 1.6, 0)) <= 3.4
  }

  get shielded (): boolean { return this.bot.inventory.slots[45]?.name === 'shield' }

  hit (e: Entity): void {
    // Aim at the feet of an enderman: meeting its eyes provokes it.
    void this.bot.lookAt(e.position.offset(0, e.name === 'enderman' ? 0.4 : (e.height ?? 1.8) * 0.6, 0), true)
    this.bot.attack(e)
  }

  /** Fights one mob until it is dead, gone or the time is up. Returns true if it is dead. */
  async fight (e: Entity, ms = 20000, chase = 16, rush = false): Promise<boolean> {
    if (this.fighting) return false
    this.fighting = true
    const bot = this.bot
    let dead = false
    const onDead = (x: Entity): void => { if (x.id === e.id) dead = true }
    bot.on('entityDead', onDead)
    const end = Date.now() + ms
    let nextSwing = 0
    let pathing = false
    let blocking = false
    let blockEnd = 0
    let rushUntil = 0
    try {
      bot.pathfinder.setGoal(null)
      if (bot.targetDigBlock) bot.stopDigging()
      await this.arm()
      while (!dead && e.isValid && Date.now() < end) {
        this.check()
        const d = e.position.distanceTo(this.pos)
        if (d > chase) break
        // A losing fight is broken off while there is something to hide behind.
        const cover = this.count(...SCAFFOLD) >= 12 && Date.now() - this.coverFailed > 15000
        if (bot.health <= 6 && d > 3 && (cover || !this.fleeing(e))) break
        if (e.name === 'blaze') {
          if (rush && bot.health <= 11) break
          if (bot.health <= 9 && Date.now() - this.coverFailed > 15000 && this.count(...SCAFFOLD) >= 12) break
          const shooter = this.shielded && !rush && Date.now() > rushUntil ? this.aboutToShoot() : undefined
          if (shooter && d > 2.6) {
            // Stand still behind the shield until the volley is over. Moving with it up would be cheating.
            if (pathing) { bot.pathfinder.setGoal(null); pathing = false }
            bot.clearControlStates()
            await bot.lookAt(shooter.position.offset(0, 0.9, 0), true)
            if (!blocking) { bot.activateItem(true); blocking = true; blockEnd = Date.now() + 3000 }
            // Among several blazes one is always about to shoot: waiting for a pause would be waiting forever.
            if (Date.now() > blockEnd) rushUntil = Date.now() + 4000
            await sleep(50)
            continue
          }
          if (blocking) { bot.deactivateItem(); blocking = false }
        }
        if (e.name === 'creeper' && d < 3.5 && Date.now() < nextSwing) {
          // Give the creeper room between swings so that it stops hissing.
          if (pathing) { bot.pathfinder.setGoal(null); pathing = false }
          await bot.lookAt(e.position.offset(0, 1, 0), true)
          bot.setControlState('back', true)
          await sleep(50)
          continue
        }
        bot.setControlState('back', false)
        if (this.inReach(e) && this.canSee(e)) {
          if (pathing) { bot.pathfinder.setGoal(null); pathing = false }
          if (Date.now() >= nextSwing) {
            this.hit(e)
            nextSwing = Date.now() + (/_axe$/.test(bot.heldItem?.name ?? '') ? 1050 : 640)
          }
        } else if (!pathing) {
          bot.pathfinder.setGoal(new goals.GoalFollow(e, 2), true)
          pathing = true
        }
        await sleep(50)
      }
      return dead
    } finally {
      bot.off('entityDead', onDead)
      if (blocking) bot.deactivateItem()
      bot.setControlState('back', false)
      bot.pathfinder.setGoal(null)
      this.fighting = false
    }
  }

  private fleeing (e: Entity): boolean { return e.name === 'skeleton' || e.name === 'blaze' }

  /** Stands in the middle of the block, so that all four sides are free to build on. */
  async centre (): Promise<void> {
    const c = this.pos.floored().offset(0.5, 0, 0.5)
    const end = Date.now() + 1200
    while (this.pos.xzDistanceTo(c) > 0.18 && Date.now() < end) {
      await this.bot.lookAt(c.offset(0, 1.6, 0), true)
      this.bot.setControlState('sneak', true)
      this.bot.setControlState('forward', true)
      await sleep(50)
    }
    this.bot.clearControlStates()
  }

  /** A blaze catches fire when it is about to shoot. */
  aboutToShoot (): Entity | undefined {
    return this.entities(['blaze'], 18).find(b => (Number((b.metadata as any)?.[16] ?? 0) & 1) === 1 && this.canSee(b))
  }

  /** The blocks next to the agent, for the log. */
  private around (): string {
    const f = this.pos.floored()
    return [2, 1, 0, -1].map(y => `y${y >= 0 ? '+' : ''}${y} ` + [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [2, 0], [-2, 0], [0, 2], [0, -2]]
      .map(([x, z]) => this.name(f.offset(x!, y, z!))).join(',')).join(' | ') + ` at ${this.pos} holding ${this.bot.heldItem?.name}, tools ${this.items().filter(i => /pickaxe|shovel|_axe/.test(i.name)).map(i => i.name)}`
  }

  /** Builds walls and a roof around the agent. Returns a function that lists what is still open. */
  async enclose (): Promise<() => Vec3[]> {
    this.stop()
    await this.centre()
    const base = this.pos.floored()
    const ring = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)]
    const walls = [...[0, 1].flatMap(y => ring.map(r => base.plus(r).offset(0, y, 0))), base.offset(0, 2, 0)]
    // The wall facing the nearest attacker first.
    const foe = this.entities(Object.keys(HOSTILE), 16)[0]?.position
    if (foe) walls.sort((p, q) => p.distanceTo(foe) - q.distanceTo(foe))
    const gaps = (): Vec3[] => walls.filter(p => !this.solid(p))
    const supported = (p: Vec3): boolean => FACES.some(f => this.solid(p.plus(f)))
    // On a pillar or a ledge the walls need something to stand on.
    for (const r of ring) if (!supported(base.plus(r))) await this.put(base.plus(r).offset(0, -1, 0), SCAFFOLD, true)
    // Twice: the roof can only be attached once a wall stands, and something may have been in the way.
    for (let i = 0; i < 3 && gaps().length; i++) {
      for (const p of gaps()) {
        // The roof hangs on a block on top of one of the walls.
        if (p.y === base.y + 2 && !supported(p)) for (const r of ring) if (!supported(p)) await this.put(p.plus(r), SCAFFOLD, true)
        await this.put(p, SCAFFOLD, true)
      }
    }
    return gaps
  }

  /** Walls the agent in, then eats and rests until healthy. False if it has nothing to build with. */
  async bunker (): Promise<boolean> {
    if (this.count(...SCAFFOLD) < 12 || Date.now() - this.coverFailed < 15000) return false
    this.log('taking cover')
    const gaps = await this.enclose()
    if (gaps().length) {
      this.log(`cover has ${gaps().length} gaps`)
      if (gaps().length > 2) {
        this.coverFailed = Date.now()
        return false
      }
    }
    const end = Date.now() + 45000
    while (this.bot.health < 17 && Date.now() < end) {
      this.check()
      if (this.bot.food < 18 && !await this.eat()) break
      const inside = this.entities(Object.keys(HOSTILE), 2.2)[0]
      if (inside && this.canSee(inside)) this.hit(inside)
      for (const p of gaps()) await this.put(p, SCAFFOLD, true)
      await sleep(600)
    }
    return true
  }

  // ---- moving ---------------------------------------------------------------------------------------

  /** Walks to a goal, dealing with danger on the way. */
  async goto (goal: any, ms = 60000): Promise<void> {
    const bot = this.bot
    const end = Date.now() + ms
    let noPath = 0
    let stuck = 0
    let reached = false
    const dim = this.dim
    let desperate = false
    let freeSince = Date.now()
    let nextMeal = 0
    let last = this.pos.clone()
    let lastMove = Date.now()
    const onReached = (): void => { reached = true }
    const onUpdate = (r: any): void => { if (r.status === 'noPath') noPath++ }
    bot.on('goal_reached', onReached)
    bot.on('path_update', onUpdate)
    try {
      await this.tend()
      bot.pathfinder.setGoal(goal)
      while (!reached && !goal.isEnd(this.pos.floored())) {
        this.check()
        if (this.dim !== dim) {
          await sleep(1000)
          await this.arrived()
          throw new SkillError('ended up in another dimension')
        }
        if (Date.now() > end) throw new SkillError(`could not get there in time (${goal.constructor.name} ${goal.x ?? ''},${goal.y ?? ''},${goal.z ?? ''})`)
        if (noPath > 2 && !desperate) {
          desperate = true
          noPath = 0
          this.setMovements(true)
          bot.pathfinder.setGoal(goal)
        }
        if (noPath > 2) {
          if (Date.now() - this.lastLook > 120000) {
            this.lastLook = Date.now()
            this.log('no way out? around: ' + this.around())
          }
          throw new SkillError('no path')
        }
        const weak = this.bot.food <= 8 || (this.bot.health < 12 && this.bot.food < 20) || this.bot.health <= 6
        if (this.threat() || (weak && this.item(...GOOD_FOOD) && Date.now() > nextMeal)) {
          nextMeal = Date.now() + 4000
          bot.pathfinder.setGoal(null)
          await this.tend()
          lastMove = Date.now()
          bot.pathfinder.setGoal(goal)
        }
        if (this.drowning) { await this.breathe(); lastMove = Date.now(); bot.pathfinder.setGoal(goal) }
        if (this.inLava) { await this.escapeLava(); lastMove = Date.now(); bot.pathfinder.setGoal(goal) }
        if (!this.entombed()) freeSince = Date.now()
        else if (Date.now() - freeSince > 1500) {
          await this.digFree()
          freeSince = Date.now()
          bot.pathfinder.setGoal(goal)
        }
        if (this.pos.distanceTo(last) > 0.6 || bot.targetDigBlock) {
          last = this.pos.clone()
          lastMove = Date.now()
        } else if (Date.now() - lastMove > (bot.pathfinder.isMining() ? 20000 : 9000)) {
          if (++stuck > 3) throw new SkillError(`stuck on the way to ${goal.constructor.name} ${goal.x ?? ''},${goal.y ?? ''},${goal.z ?? ''}: ${this.around()}`)
          await this.wiggle()
          lastMove = Date.now()
          bot.pathfinder.setGoal(goal)
        }
        await sleep(50)
      }
    } finally {
      bot.off('goal_reached', onReached)
      bot.off('path_update', onUpdate)
      if (this.ended === null) {
        bot.pathfinder.setGoal(null)
        bot.clearControlStates()
        if (desperate) this.setMovements()
      }
    }
  }

  /** A block that fell on the agent, or was placed where it stands, can leave it stuck inside. */
  private entombed (): Vec3 | null {
    const full = (p: Vec3): boolean => {
      const b = this.block(p)
      return !!b && b.boundingBox === 'block' && b.shapes.length === 1 && (b.shapes[0] as number[])[4]! >= 1 && b.diggable
    }
    const feet = this.pos.offset(0, 0.01, 0).floored()
    return full(feet) ? feet : full(feet.offset(0, 1, 0)) ? feet.offset(0, 1, 0) : null
  }

  private async digFree (): Promise<void> {
    this.bot.pathfinder.setGoal(null)
    for (let i = 0; i < 4; i++) {
      const p = this.entombed()
      if (!p) return
      const block = this.block(p)!
      const tool = (this.bot.pathfinder as any).bestHarvestTool(block) as Item | null
      if (tool) await this.bot.equip(tool, 'hand').catch(() => {})
      await Promise.race([this.bot.dig(block, true).catch(() => {}), sleep(15000)])
      await sleep(300)
      this.check()
    }
  }

  private async wiggle (): Promise<void> {
    const bot = this.bot
    bot.pathfinder.setGoal(null)
    if (this.entombed()) return this.digFree()
    await bot.look(Math.random() * Math.PI * 2, 0, true)
    bot.setControlState('jump', true)
    bot.setControlState('forward', true)
    await sleep(600)
    bot.clearControlStates()
  }

  private async escapeLava (): Promise<void> {
    const bot = this.bot
    bot.pathfinder.setGoal(null)
    if (bot.targetDigBlock) bot.stopDigging()
    const here = this.pos.floored()
    const exits: Vec3[] = []
    for (let dx = -4; dx <= 4; dx++) for (let dz = -4; dz <= 4; dz++) for (let dy = -1; dy <= 3; dy++) {
      const p = here.offset(dx, dy, dz)
      if (this.solid(p.offset(0, -1, 0)) && this.open(p) && this.open(p.offset(0, 1, 0))) exits.push(p)
    }
    exits.sort((a, b) => a.distanceTo(here) - b.distanceTo(here))
    const exit = exits[0]
    const end = Date.now() + 5000
    while (Date.now() < end && this.name(this.pos.floored()) === 'lava') {
      this.check()
      if (exit) await bot.lookAt(exit.offset(0.5, 1, 0.5), true)
      bot.setControlState('forward', true)
      bot.setControlState('jump', true)
      await sleep(50)
    }
    bot.clearControlStates()
  }

  /** Gets next to a block, close enough to use it. */
  async approach (p: Vec3, ms = 60000): Promise<void> {
    if (this.reachable(p)) return
    await this.goto(new goals.GoalGetToBlock(p.x, p.y, p.z), ms)
  }

  reachable (p: Vec3, range = 4): boolean {
    return this.pos.offset(0, 1.6, 0).distanceTo(p.offset(0.5, 0.5, 0.5)) <= range
  }

  inWater (): boolean {
    return /water|bubble|kelp|seagrass/.test(this.name(this.pos.floored())) || /water|kelp|seagrass/.test(this.name(this.pos.offset(0, -0.4, 0).floored()))
  }

  /** Covers a long horizontal distance in short legs, swimming straight ahead where there is water. */
  async travel (x: number, z: number, { near = 8, ms = 600000, y, stopIf }: { near?: number, ms?: number, y?: number, stopIf?: () => boolean } = {}): Promise<void> {
    const end = Date.now() + ms
    const left = (): number => Math.hypot(x - this.pos.x, z - this.pos.z)
    let best = left()
    let fails = 0
    while (left() > near) {
      this.check()
      if (stopIf?.()) return
      if (Date.now() > end) throw new SkillError(`travel timed out with ${Math.round(left())} blocks to go`)
      await this.tend()
      const heading = Math.atan2(z - this.pos.z, x - this.pos.x)
      if (this.dim === 'overworld' && this.inWater()) {
        await this.swim(heading, Math.min(left(), 48))
      } else {
        const step = Math.min(left(), fails ? 16 + Math.random() * 16 : 40)
        const turn = heading + (fails ? (Math.random() - 0.5) * 2.4 * Math.min(fails, 3) / 2 : 0)
        const tx = this.pos.x + Math.cos(turn) * step
        const tz = this.pos.z + Math.sin(turn) * step
        try {
          await this.goto(this.dim === 'the_nether' ? new NetherXZ(tx, tz, 4, y ?? 70) : new goals.GoalNearXZ(tx, tz, 4), 40000)
          await this.chunks()
        } catch (e) {
          if (!(e instanceof SkillError)) throw e
          this.check()
        }
      }
      const now = left()
      if (now < best - 4) { best = now; fails = 0 } else if (++fails > 14) throw new SkillError(`cannot get closer than ${Math.round(best)} blocks`)
    }
  }

  private async swim (heading: number, distance: number): Promise<void> {
    const bot = this.bot
    const from = this.pos.clone()
    const end = Date.now() + 25000
    let lastPos = from
    let lastCheck = Date.now()
    bot.pathfinder.setGoal(null)
    try {
      while (this.inWater() && this.pos.distanceTo(from) < distance && Date.now() < end) {
        this.check()
        if (this.threat()) { bot.clearControlStates(); await this.tend() }
        await bot.look(-heading - Math.PI / 2, 0, true)
        bot.setControlState('forward', true)
        bot.setControlState('sprint', true)
        bot.setControlState('jump', true)
        if (Date.now() - lastCheck > 3000) {
          if (this.pos.distanceTo(lastPos) < 1.5) break // against a shore: let the pathfinder climb out
          lastPos = this.pos.clone()
          lastCheck = Date.now()
        }
        await sleep(100)
      }
    } finally {
      bot.clearControlStates()
    }
    if (this.inWater() && this.pos.distanceTo(from) < 3) {
      const shore = this.find(['grass_block', 'sand', 'dirt', 'gravel', 'stone', 'podzol', 'sandstone', 'mud', 'coarse_dirt'], 24, 40,
        b => this.open(b.position.offset(0, 1, 0)) && this.open(b.position.offset(0, 2, 0)))[0]
      if (shore) await this.goto(new goals.GoalBlock(shore.x, shore.y + 1, shore.z), 25000)
    }
  }

  /** Wanders off to see new terrain. Headings advance so that repeated calls do not retrace steps. */
  async explore (distance = 80): Promise<void> {
    const h = this.memory.data.headings[this.dim] ??= Math.random() * Math.PI * 2
    const x = this.pos.x + Math.cos(h) * distance
    const z = this.pos.z + Math.sin(h) * distance
    const from = this.pos.clone()
    try {
      await this.travel(x, z, { near: 12, ms: 150000 })
    } catch (e) {
      if (!(e instanceof SkillError)) throw e
      this.check()
    }
    if (this.pos.distanceTo(from) < distance * 0.4) this.memory.data.headings[this.dim] = h + Math.PI * (0.5 + Math.random() * 0.4)
  }

  // ---- using things --------------------------------------------------------------------------------

  async hold (...names: string[]): Promise<Item> {
    const item = this.item(...names)
    if (!item) throw new SkillError(`no ${names.slice(0, 3).join('/')}`)
    if (this.bot.heldItem?.name !== item.name) await this.bot.equip(item, 'hand')
    return item
  }

  async wearBest (): Promise<void> {
    for (const [slot, list] of Object.entries(ARMOR)) {
      const worn = this.bot.inventory.slots[this.bot.getEquipmentDestSlot(slot as any)]
      // Piglins leave anyone wearing gold alone, so one golden piece outranks better armour in the Nether.
      const order = slot === 'feet' ? ['golden_boots', ...list] : list
      const best = this.item(...order)
      if (best && (!worn || order.indexOf(best.name) < order.indexOf(worn.name))) {
        await this.bot.equip(best, slot as any).catch(() => {})
      }
    }
    const shield = this.item('shield')
    if (shield && !this.bot.inventory.slots[45]) await this.bot.equip(shield, 'off-hand').catch(() => {})
  }

  /** Digging takes five times as long for anyone off the ground when they start. */
  async settle (): Promise<void> {
    this.bot.clearControlStates()
    const end = Date.now() + 1500
    while (!this.bot.entity.onGround && Date.now() < end) await sleep(50)
  }

  /** Breaks a block with the best tool. Returns false if it could not. */
  async dig (p: Vec3): Promise<boolean> {
    const block = this.block(p)
    if (!block || block.boundingBox === 'empty' && this.isAir(p)) return true
    if (!block.diggable) return false
    const tool = (this.bot.pathfinder as any).bestHarvestTool(block) as Item | null
    if (tool) { if (this.bot.heldItem?.slot !== tool.slot) await this.bot.equip(tool, 'hand') }
    await this.settle()
    const limit = block.digTime(tool?.type ?? null, false, false, false, [], []) * 2 + 3000
    const digging = this.bot.dig(block, true).then(() => true, () => false)
    const end = Date.now() + Math.max(limit, 4000)
    let result: boolean | null = null
    void digging.then(r => { result = r })
    while (result === null) {
      if (this.deaths.count !== this.deaths.seen || this.ended !== null) this.check()
      if (Date.now() > end || this.danger) {
        this.bot.stopDigging()
        await digging
        await this.tend()
        return false
      }
      await sleep(25)
    }
    return result
  }

  /** Breaks a block, walking up to it first and trying a few times. */
  async breakBlock (p: Vec3, ms = 60000): Promise<void> {
    const name = this.name(p)
    const end = Date.now() + ms
    for (let i = 0; i < 4; i++) {
      this.check()
      if (this.name(p) !== name) return
      await this.approach(p, Math.max(5000, end - Date.now()))
      if (await this.dig(p) && this.name(p) !== name) return
      await sleep(150)
    }
    throw new SkillError(`could not break ${name}`)
  }

  /** Walks over dropped items so that they are picked up. */
  async collect (radius = 8, ms = 12000): Promise<void> {
    const end = Date.now() + ms
    const skip = new Set<number>()
    const grace = Date.now() + 700
    while (Date.now() < end) {
      this.check()
      const drop = Object.values(this.bot.entities)
        .filter(e => e.name === 'item' && e.isValid && !skip.has(e.id) && e.position.distanceTo(this.pos) <= radius && !this.isJunk(e))
        .filter(e => {
          const at = e.position.floored()
          return this.name(at) !== 'lava' && !this.touchesLava(at)
        })
        .sort((a, b) => a.position.distanceTo(this.pos) - b.position.distanceTo(this.pos))[0]
      if (!drop) {
        // The server sends a drop a moment after the block breaks.
        if (Date.now() > grace) return
        await sleep(100)
        continue
      }
      const t = Date.now()
      try {
        await this.goto(new goals.GoalNear(drop.position.x, drop.position.y, drop.position.z, 1), 5000)
      } catch (e) {
        if (!(e instanceof SkillError)) throw e
        this.check()
        skip.add(drop.id)
        continue
      }
      while (drop.isValid && Date.now() - t < 6000 && this.pos.distanceTo(drop.position) < 2.5) {
        this.check()
        await this.bot.lookAt(drop.position, true)
        this.bot.setControlState('forward', this.pos.distanceTo(drop.position) > 0.4 && this.solid(drop.position.floored().offset(0, -1, 0)))
        await sleep(100)
        if (Date.now() - t > 2000) break
      }
      this.bot.setControlState('forward', false)
      skip.add(drop.id)
    }
  }

  private isJunk (e: Entity): boolean {
    const item = (e as any).getDroppedItem?.() as Item | null
    return !!item && JUNK.has(item.name)
  }

  /** Throws away what is not needed, so there is always room for what is. */
  async tidy (): Promise<void> {
    if (this.bot.inventory.emptySlotCount() > 5) return
    let scaffold = 0
    for (const item of this.items()) {
      let drop = JUNK.has(item.name)
      if (SCAFFOLD.includes(item.name)) drop = ++scaffold > 5
      if (drop) await this.bot.tossStack(item).catch(() => {})
      this.check()
    }
    // Worn-out duplicates: keep the best two of each tool.
    for (const kind of ['_pickaxe', '_sword', '_axe', '_shovel']) {
      const tools = this.items().filter(i => i.name.endsWith(kind) && !(kind === '_axe' && i.name.endsWith('_pickaxe')))
      for (const t of tools.filter(t => /^(wooden|golden)/.test(t.name)).slice(0, Math.max(0, tools.length - 1))) {
        await this.bot.tossStack(t).catch(() => {})
      }
    }
  }

  /** Places one of the named items at p. Quiet mode returns false instead of failing. */
  async put (p: Vec3, names: string[], quiet = false): Promise<boolean> {
    const bot = this.bot
    if (this.solid(p)) return true
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.deaths.count !== this.deaths.seen) this.check()
      const item = this.item(...names)
      if (!item) break
      const face = FACES.find(f => this.solid(p.plus(f)) && !/furnace|crafting_table|chest/.test(this.name(p.plus(f)))) ?? FACES.find(f => this.solid(p.plus(f)))
      if (!face) break
      try {
        if (bot.heldItem?.name !== item.name) await bot.equip(item, 'hand')
        await bot.lookAt(p.offset(0.5, 0.5, 0.5).plus(face.scaled(0.5)), true)
        await Promise.race([bot.placeBlock(this.block(p.plus(face))!, face.scaled(-1)), sleep(1500).then(() => { throw new Error('slow') })])
      } catch {}
      await sleep(50)
      if (this.solid(p) || names.includes(this.name(p))) return true
      await sleep(100)
    }
    if (quiet) return false
    throw new SkillError(`could not place ${names[0]}`)
  }

  /** Right-clicks a block. */
  async use (p: Vec3, face: Vec3 = UP): Promise<void> {
    await this.bot.lookAt(p.offset(0.5, 0.5, 0.5).plus(face.scaled(0.5)), true)
    await this.bot.activateBlock(this.block(p)!, face, new Vec3(0.5, 0.5, 0.5).plus(face.scaled(0.5)))
  }

  /** Places the item somewhere sensible next to the agent and returns where. */
  async putNearby (name: string): Promise<Vec3> {
    const base = this.pos.floored()
    const spots: Vec3[] = []
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (const dy of [0, 1, -1]) {
      const p = base.offset(dx, dy, dz)
      if (dx === 0 && dz === 0) continue
      if (this.isAir(p) && this.isAir(p.offset(0, 1, 0)) && this.solid(p.offset(0, -1, 0))) spots.push(p)
    }
    spots.sort((a, b) => a.distanceTo(base) - b.distanceTo(base))
    for (const p of spots.slice(0, 4)) if (await this.put(p, [name], true) && this.name(p) === name) return p
    // Nowhere free (a narrow tunnel): any gap beside the agent will do, otherwise hollow one out of the wall.
    const beside = [0, 1].flatMap(y => SIDES.map(s => base.plus(s).offset(0, y, 0)))
    for (const p of beside) if (this.isAir(p) && await this.put(p, [name], true) && this.name(p) === name) return p
    for (const p of beside) {
      if (this.touchesLava(p) || !this.solid(p)) continue
      if (await this.dig(p) && await this.put(p, [name], true) && this.name(p) === name) return p
    }
    throw new SkillError(`nowhere to put ${name}`)
  }

  distanceTo (place: Place): number {
    return place.dim === this.dim ? Math.hypot(place.x - this.pos.x, place.z - this.pos.z) : Infinity
  }

  /** Called when the dimension changes. */
  async arrived (): Promise<void> {
    await this.chunks()
    this.setMovements()
  }
}

/** Like GoalNearXZ, but keeps out of the lava sea and away from the bedrock roof. */
class NetherXZ extends goals.GoalNearXZ {
  private readonly y: number
  constructor (x: number, z: number, range: number, y: number) {
    super(x, z, range)
    this.y = y
  }

  /** Height counts a little, so that legs gain it gradually instead of at the end, all at once. */
  override heuristic (node: any): number {
    return super.heuristic(node) + Math.max(0, Math.abs(node.y - this.y) - 10) * 0.5
  }

  override isEnd (node: any): boolean {
    return super.isEnd(node) && node.y > 36 && node.y < 118
  }
}
