// Crafting and smelting. craft() makes whatever intermediate items it needs, gathering wood if necessary.
import { SkillError, sleep, type Agent, type Vec3 } from '../agent.ts'
import { GOOD_FOOD, LOGS, PLANKS, RAW_MEAT, SCAFFOLD } from '../knowledge.ts'
import { gatherWood } from './gather.ts'

/** What each craftable item takes. 'planks' and 'stone' stand for any kind. `table`: needs a crafting table. */
export const RECIPES: Record<string, { needs: Record<string, number>, makes?: number, table?: boolean }> = {
  stick: { needs: { planks: 2 }, makes: 4 },
  crafting_table: { needs: { planks: 4 } },
  wooden_pickaxe: { needs: { planks: 3, stick: 2 }, table: true },
  wooden_sword: { needs: { planks: 2, stick: 1 }, table: true },
  stone_pickaxe: { needs: { stone: 3, stick: 2 }, table: true },
  stone_sword: { needs: { stone: 2, stick: 1 }, table: true },
  stone_axe: { needs: { stone: 3, stick: 2 }, table: true },
  stone_shovel: { needs: { stone: 1, stick: 2 }, table: true },
  furnace: { needs: { stone: 8 }, table: true },
  iron_pickaxe: { needs: { iron_ingot: 3, stick: 2 }, table: true },
  iron_sword: { needs: { iron_ingot: 2, stick: 1 }, table: true },
  iron_helmet: { needs: { iron_ingot: 5 }, table: true },
  iron_chestplate: { needs: { iron_ingot: 8 }, table: true },
  iron_leggings: { needs: { iron_ingot: 7 }, table: true },
  iron_boots: { needs: { iron_ingot: 4 }, table: true },
  golden_boots: { needs: { gold_ingot: 4 }, table: true },
  diamond_pickaxe: { needs: { diamond: 3, stick: 2 }, table: true },
  diamond_sword: { needs: { diamond: 2, stick: 1 }, table: true },
  shield: { needs: { iron_ingot: 1, planks: 6 }, table: true },
  bucket: { needs: { iron_ingot: 3 }, table: true },
  flint_and_steel: { needs: { iron_ingot: 1, flint: 1 } },
  blaze_powder: { needs: { blaze_rod: 1 }, makes: 2 },
  ender_eye: { needs: { ender_pearl: 1, blaze_powder: 1 } }
}
const STONES = ['cobblestone', 'cobbled_deepslate', 'blackstone']

const stock = (a: Agent, what: string): number =>
  what === 'planks' ? Math.max(...PLANKS.map(p => a.count(p))) : what === 'stone' ? Math.max(...STONES.map(s => a.count(s))) : a.count(what)

/** A crafting table within reach: one already there, the one carried, or a new one. */
async function table (a: Agent): Promise<Vec3> {
  const near = a.find(['crafting_table'], 24, 1)[0]
  if (near) {
    try {
      await a.approach(near, 15000)
      return near
    } catch (e) {
      if (!(e instanceof SkillError)) throw e
      a.check()
      a.giveUpOn(near)
    }
  }
  if (!a.has('crafting_table')) await craft(a, 'crafting_table', 1)
  return a.putNearby('crafting_table')
}

/** Takes a placed table or furnace back, so the agent always has one. */
async function pickUp (a: Agent, p: Vec3): Promise<void> {
  try {
    await a.breakBlock(p, 10000)
    await a.collect(4, 4000)
  } catch (e) {
    if (!(e instanceof SkillError)) throw e
    a.check()
  }
}

async function craftOnce (a: Agent, item: string, times: number, at: Vec3 | null): Promise<void> {
  const id = a.bot.registry.itemsByName[item]?.id
  if (id === undefined) throw new SkillError(`unknown item ${item}`)
  const recipe = a.bot.recipesFor(id, null, 1, at ? a.block(at) : null)[0]
  if (!recipe) throw new SkillError(`no usable recipe for ${item}`)
  for (let i = 0; i < times; i++) {
    const before = a.count(item)
    try {
      await Promise.race([a.bot.craft(recipe, 1, at ? a.block(at)! : undefined), sleep(8000).then(() => { throw new Error('craft timed out') })])
    } catch (e) {
      if (a.bot.currentWindow) a.bot.closeWindow(a.bot.currentWindow)
      a.check()
      await sleep(400)
      if (a.count(item) <= before) throw new SkillError(`crafting ${item} failed: ${(e as Error).message}`)
    }
    await sleep(50)
  }
}

async function ensurePlanks (a: Agent, n: number): Promise<void> {
  // All of one kind: the recipe data knows nothing of mixed planks.
  while (stock(a, 'planks') < n) {
    a.check()
    const log = a.items().filter(i => LOGS.includes(i.name))
      .sort((x, y) => a.count(y.name) * 4 + a.count(y.name.replace('_log', '_planks')) - a.count(x.name) * 4 - a.count(x.name.replace('_log', '_planks')))[0]
    if (!log) {
      await gatherWood(a, Math.ceil((n - stock(a, 'planks')) / 4))
      continue
    }
    await craftOnce(a, log.name.replace('_log', '_planks'), 1, null)
  }
}

/** Makes sure the agent has at least n of an item, crafting what is missing. */
export async function craft (a: Agent, item: string, n = 1): Promise<void> {
  const r = RECIPES[item]
  if (!r) throw new SkillError(`cannot craft ${item}`)
  let pickup: Vec3 | null = null
  try {
    for (let guard = 0; a.count(item) < n && guard < 40; guard++) {
      a.check()
      // Make the parts first. Sticks take planks too, so they come before planks are counted.
      for (const [part, count] of Object.entries(r.needs)) {
        if (RECIPES[part] && a.count(part) < count) await craft(a, part, count)
      }
      if (r.needs.planks) await ensurePlanks(a, r.needs.planks)
      for (const [part, count] of Object.entries(r.needs)) {
        if (stock(a, part) < count) throw new SkillError(`need ${count} ${part} for ${item}, have ${stock(a, part)}`)
      }
      let at: Vec3 | null = null
      if (r.table) {
        at = await table(a)
        pickup = at
        if (r.needs.planks) await ensurePlanks(a, r.needs.planks)
      }
      await craftOnce(a, item, 1, at)
    }
  } finally {
    // Leave no table behind: the next one costs four planks and there may be no tree nearby.
    if (pickup && a.bot.health > 0 && !a.has('crafting_table')) await pickUp(a, pickup).catch(() => {})
  }
  if (a.count(item) < n) throw new SkillError(`could not craft ${n} ${item}`)
  await a.wearBest()
}

const SMELTS: Record<string, string> = { raw_iron: 'iron_ingot', raw_gold: 'gold_ingot' }
const FUEL = ['coal', 'charcoal', ...PLANKS, ...LOGS, 'stick']
const BURNS: Record<string, number> = { coal: 8, charcoal: 8, stick: 0.5 }

/** Smelts all raw iron, raw gold and raw meat the agent carries. */
export async function smelt (a: Agent): Promise<void> {
  const inputs = [...Object.keys(SMELTS), ...RAW_MEAT].filter(i => a.has(i))
  if (!inputs.length) throw new SkillError('nothing to smelt')
  const fuel = (): number => FUEL.reduce((n, f) => n + a.count(f) * (BURNS[f] ?? 1.5), 0)
  const missing = a.count(...inputs) - fuel()
  // Underground there may be no tree for miles: make do with what there is, as long as it is something.
  if (missing > 0 && a.dim === 'overworld' && (a.pos.y > 55 || fuel() < 1)) await gatherWood(a, Math.min(12, Math.ceil(missing / 1.5)))
  let at: Vec3 | null = a.find(['furnace'], 12, 1)[0] ?? null
  if (at) {
    try {
      await a.approach(at, 12000)
    } catch (e) {
      if (!(e instanceof SkillError)) throw e
      a.check()
      a.giveUpOn(at)
      at = null
    }
  }
  if (!at) {
    if (!a.has('furnace')) await craft(a, 'furnace', 1)
    at = await a.putNearby('furnace')
  }
  const base = a.pos.floored()
  const adjacent = Math.abs(at.x - base.x) + Math.abs(at.z - base.z) === 1 && Math.abs(at.y - base.y) <= 1
  if (a.count(...inputs) >= 4 && a.count(...SCAFFOLD) >= 12 && adjacent) await a.enclose()
  try {
    for (const input of inputs) {
      for (let tries = 0; a.has(input); tries++) {
        if (tries > 30) throw new SkillError(`smelting ${input} takes too long`)
        await a.approach(at, 15000)
        if (fuel() < 1 && !a.find(['furnace'], 4, 1).some(p => String(a.block(p)?.getProperties().lit) === 'true')) break
        if (!await smeltBatch(a, at, input)) throw new SkillError(`smelting ${input} failed`)
      }
    }
  } finally {
    if (a.bot.health > 0) await pickUp(a, at).catch(() => {})
  }
  if (inputs.every(i => a.has(i))) throw new SkillError('smelting made no progress')
}

async function smeltBatch (a: Agent, at: Vec3, input: string): Promise<boolean> {
  const bot = a.bot
  const n = Math.min(a.count(input), 32)
  const furnace = await Promise.race([bot.openFurnace(a.block(at)!), sleep(5000).then(() => { throw new SkillError('furnace did not open') })])
  let made = 0
  let disturbed = false
  try {
    if (furnace.outputItem()) await furnace.takeOutput()
    if (furnace.inputItem() && furnace.inputItem().name !== input) await furnace.takeInput()
    let need = n - (furnace.fuelItem() ? (BURNS[furnace.fuelItem().name] ?? 1.5) * furnace.fuelItem().count : 0)
    if (need > 0 && furnace.fuelItem()) need = 0 // top up with the same fuel only, on the next batch
    if (need > 0) {
      const fuel = FUEL.find(f => a.count(f) * (BURNS[f] ?? 1.5) >= Math.min(need, 1))
      if (!fuel) throw new SkillError('no fuel')
      const count = Math.min(a.count(fuel), Math.ceil(need / (BURNS[fuel] ?? 1.5)), 64)
      await furnace.putFuel(bot.registry.itemsByName[fuel]!.id, null, count)
    }
    await furnace.putInput(bot.registry.itemsByName[input]!.id, null, n)
    const end = Date.now() + n * 11000 + 8000
    let idle = 0
    while (Date.now() < end) {
      a.check()
      await sleep(500)
      const out = furnace.outputItem()
      if (out && (out.count >= 8 || !furnace.inputItem())) {
        const c = out.count
        await furnace.takeOutput()
        made += c
      }
      if (!furnace.inputItem() && !furnace.outputItem()) break
      // Out of fuel: what is left is dealt with in the next batch.
      idle = (furnace.fuel ?? 0) <= 0 && !furnace.fuelItem() ? idle + 1 : 0
      if (idle > 24) break
      if (a.danger || (a.hurtRecently && a.bot.health < 14)) { disturbed = true; break }
    }
    if (furnace.outputItem()) { made += furnace.outputItem().count; await furnace.takeOutput() }
    if (furnace.inputItem()) await furnace.takeInput()
  } finally {
    furnace.close()
    await sleep(200)
  }
  if (disturbed) await a.tend()
  return made > 0 || disturbed
}

/** How much proper food the agent has. */
export const foodCount = (a: Agent): number => a.count(...GOOD_FOOD.slice(0, 9))
