import assert from 'node:assert/strict'
import { type Agent, goals, sleep } from '../src/agent.ts'
import { LOGS, RAW_MEAT } from '../src/knowledge.ts'
import { craft, foodCount, smelt } from '../src/skills/craft.ts'
import { killBlazes } from '../src/skills/blaze.ts'
import * as end from '../src/skills/end.ts'
import * as g from '../src/skills/gather.ts'
import * as n from '../src/skills/nether.ts'
import { obsidian } from '../src/skills/obsidian.ts'

type Sh = (commands: string) => Promise<string>
interface Case { ms?: number, run: (a: Agent, sh: Sh) => Promise<void> }

export async function tp (a: Agent, sh: Sh, x: number, y: number | 'top', z: number, dim = 'overworld'): Promise<void> {
  const [bx, bz] = [Math.floor(x), Math.floor(z)]
  await sh(`execute in minecraft:${dim} run forceload add ${bx - 16} ${bz - 16} ${bx + 16} ${bz + 16}`)
  await sleep(2500)
  await sh(y === 'top'
    ? `execute in minecraft:${dim} run spreadplayers ${bx} ${bz} 0 4 false TestBot`
    : `execute in minecraft:${dim} run tp TestBot ${x} ${y} ${z}`)
  await sleep(3000)
  await a.arrived()
}

/** Coordinates of the nearest structure, as the server sees it. Staging only: agents cannot do this. */
async function locate (sh: Sh, dim: string, what: string, x = 0, z = 0): Promise<[number, number]> {
  const out = await sh(`execute in minecraft:${dim} positioned ${x} 64 ${z} run locate structure minecraft:${what}`)
  let m = /\[(-?\d+), ~, (-?\d+)\]/.exec(out)
  for (let i = 0; i < 40 && !m; i++) {
    await sleep(250)
    m = /\[(-?\d+), ~, (-?\d+)\]/.exec(await sh(''))
  }
  if (!m) throw new Error('not located: ' + out)
  return [Number(m[1]), Number(m[2])]
}

const KIT = ['iron_sword', 'iron_pickaxe', 'shield', 'cooked_beef 32', 'cobblestone 128', 'iron_helmet', 'iron_chestplate', 'iron_leggings', 'golden_boots']
async function kit (a: Agent, sh: Sh, ...extra: string[]): Promise<void> {
  await sh([...KIT, ...extra].map(i => `give TestBot ${i}`).join('\n'))
  await sleep(800)
  await a.wearBest()
}

const arena = 'fill -20 180 -20 20 183 20 stone\nfill -20 184 -20 20 190 20 air'

export const tests: Record<string, Case> = {
  wood: { run: async a => { await g.gatherWood(a, 4); assert.ok(a.count(...LOGS) >= 4) } },
  craft_table_tools: {
    run: async (a, sh) => {
      await sh('give TestBot spruce_log 6\ngive TestBot cobblestone 20'); await sleep(500)
      await craft(a, 'wooden_pickaxe'); await craft(a, 'stone_pickaxe'); await craft(a, 'stone_sword'); await craft(a, 'furnace')
      assert.ok(a.has('stone_pickaxe') && a.has('stone_sword') && a.has('furnace') && a.has('crafting_table'))
    }
  },
  smelt: {
    run: async (a, sh) => {
      await sh('give TestBot furnace\ngive TestBot coal 4\ngive TestBot raw_iron 6\ngive TestBot beef 3\ngive TestBot iron_pickaxe'); await sleep(500)
      await smelt(a)
      assert.equal(a.count('iron_ingot'), 6); assert.equal(a.count('cooked_beef'), 3); assert.ok(a.has('furnace'))
    }
  },
  armor: {
    run: async (a, sh) => {
      await sh('give TestBot iron_ingot 30\ngive TestBot crafting_table\ngive TestBot spruce_planks 12\ngive TestBot stick 4\ngive TestBot flint\ngive TestBot iron_axe'); await sleep(500)
      for (const i of ['iron_helmet', 'iron_chestplate', 'iron_leggings', 'iron_boots', 'shield', 'bucket', 'flint_and_steel']) await craft(a, i)
      await a.wearBest(); await sleep(300)
      assert.deepEqual([5, 6, 7, 8, 45].map(s => a.bot.inventory.slots[s]?.name), ['iron_helmet', 'iron_chestplate', 'iron_leggings', 'iron_boots', 'shield'])
    }
  },
  hunt: {
    run: async (a, sh) => {
      const p = a.pos.floored()
      await sh(`give TestBot stone_sword\ngive TestBot stone_pickaxe\ngive TestBot cobblestone 12\ngive TestBot coal 2\ngive TestBot spruce_planks 8\nsummon cow ${p.x + 5} ${p.y + 1} ${p.z}\nsummon pig ${p.x} ${p.y + 1} ${p.z + 5}`); await sleep(1500)
      await g.hunt(a, 2); assert.ok(foodCount(a) >= 2); assert.equal(a.count(...RAW_MEAT), 0)
    }
  },
  iron: {
    ms: 420000,
    run: async (a, sh) => {
      await sh('give TestBot stone_pickaxe 2\ngive TestBot cobblestone 64'); await sleep(500)
      await g.mine(a, 'iron', 5); await g.surface(a); assert.ok(a.has('raw_iron', 5))
    }
  },
  diamond: {
    ms: 900000,
    run: async (a, sh) => {
      await kit(a, sh, 'iron_pickaxe')
      await g.mine(a, 'diamond', 3); await g.surface(a); assert.ok(a.has('diamond', 3))
    }
  },
  flint: { run: async (a, sh) => { await sh('give TestBot iron_shovel\ngive TestBot gravel 10'); await sleep(500); await g.flint(a) } },
  obsidian: {
    ms: 600000,
    run: async (a, sh) => {
      await tp(a, sh, -8, 190, 0)
      await sh(`${arena}\nfill 2 182 -3 8 183 3 lava\ntp TestBot -8 184 0`); await sleep(2000)
      await kit(a, sh, 'diamond_pickaxe', 'water_bucket', 'bucket')
      await obsidian(a, 3)
      assert.ok(a.has('obsidian', 3)); assert.ok(a.has('water_bucket'))
    }
  },
  zombies: {
    run: async (a, sh) => {
      await tp(a, sh, 0, 190, 0)
      await sh(`${arena}\ntp TestBot 0 184 0\ntime set midnight\ngamerule minecraft:spawn_mobs false\nkill @e[type=!player]\ngive TestBot iron_sword\ngive TestBot cooked_beef 8\nsummon zombie 6 184 0\nsummon zombie -6 184 3\nsummon skeleton 0 184 8\nsummon creeper 8 184 8`); await sleep(500)
      await a.wait(40000); assert.equal(a.entities(['zombie', 'creeper'], 16).length, 0)
    }
  },
  portal: {
    run: async (a, sh) => {
      await kit(a, sh, 'obsidian 10', 'flint_and_steel')
      await n.enterNether(a); assert.equal(a.dim, 'the_nether')
      await n.leaveNether(a); assert.equal(a.dim, 'overworld')
    }
  },
  fortress: {
    ms: 1500000,
    run: async (a, sh) => {
      await kit(a, sh)
      const [x, z] = await locate(sh, 'the_nether', 'fortress')
      a.log(`(staging) fortress at ${x}, ${z}`)
      await tp(a, sh, x - 220, 100, z, 'the_nether')
      const p = a.pos.floored()
      await sh(`execute in minecraft:the_nether run fill ${p.x - 2} 70 ${p.z - 2} ${p.x + 2} 74 ${p.z + 2} air\nexecute in minecraft:the_nether run fill ${p.x - 2} 69 ${p.z - 2} ${p.x + 2} 69 ${p.z + 2} netherrack\nexecute in minecraft:the_nether run tp TestBot ${p.x} 70 ${p.z}`)
      await sleep(2000)
      a.memory.data.headings.the_nether = 0 // towards +x
      await n.findFortress(a); assert.ok(a.memory.place('spawner'))
      await killBlazes(a, 3); assert.ok(a.has('blaze_rod', 3))
    }
  },
  blazes: {
    ms: 600000,
    run: async (a, sh) => {
      await kit(a, sh)
      await tp(a, sh, 1000, 100, 1000, 'the_nether')
      await sh('kill @e[type=blaze]')
      await sh('execute in minecraft:the_nether run fill 990 95 990 1010 104 1010 air\nexecute in minecraft:the_nether run fill 990 94 990 1010 94 1010 nether_bricks\nexecute in minecraft:the_nether run setblock 1004 96 1000 spawner{SpawnData:{entity:{id:"minecraft:blaze"}},Delay:20s}\nexecute in minecraft:the_nether run tp TestBot 1000 95 1000')
      await sleep(1500)
      a.memory.remember('spawner', 'the_nether', { x: 1004, y: 96, z: 1000 })
      await killBlazes(a, 4); assert.ok(a.has('blaze_rod', 4))
    }
  },
  endermen: {
    ms: 420000,
    run: async (a, sh) => {
      await tp(a, sh, 0, 190, 0)
      await sh(`${arena}\ntp TestBot 0 184 0\ntime set midnight\nkill @e[type=!player]`); await kit(a, sh)
      for (let i = 0; i < 8; i++) await sh(`summon enderman ${-12 + i * 3} 184 ${i % 2 ? 10 : -10}`)
      await n.huntEndermen(a, 2); assert.ok(a.has('ender_pearl', 2))
    }
  },
  stronghold: {
    ms: 2400000,
    run: async (a, sh) => {
      const [x, z] = await locate(sh, 'overworld', 'stronghold')
      a.log(`(staging) stronghold at ${x}, ${z}`)
      await tp(a, sh, x + 420, 'top', z + 260)
      await kit(a, sh, 'ender_eye 16')
      await end.findStronghold(a); assert.ok(a.memory.place('portal_room'))
      await end.activatePortal(a); await end.enterEnd(a)
      assert.equal(a.dim, 'the_end')
    }
  },
  portal_room: {
    ms: 900000,
    run: async (a, sh) => {
      const [x, z] = await locate(sh, 'overworld', 'stronghold')
      await tp(a, sh, x, 'top', z)
      await kit(a, sh, 'ender_eye 16')
      for (let i = 0; i < 4 && !a.find(['end_portal_frame'], 176, 1).length; i++) await a.goto(new goals.GoalY(30), 120000)
      await end.findStronghold(a); await end.activatePortal(a); await end.enterEnd(a)
      assert.equal(a.dim, 'the_end')
    }
  }
}
