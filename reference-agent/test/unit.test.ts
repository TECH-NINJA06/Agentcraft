// No server needed:  node --test test/unit.test.ts
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import type { Agent } from '../src/agent.ts'
import { SKILLS, reject } from '../src/catalog.ts'
import { EYES, missing, nextMilestone, scripted, skip } from '../src/goals.ts'
import { LADDER } from '../src/knowledge.ts'
import { Planner } from '../src/planner.ts'
import { RECIPES } from '../src/skills/craft.ts'
import { crossing } from '../src/skills/end.ts'

/** An agent with the given inventory and places, good enough for planning. */
function fake (inventory: Record<string, number>, { dim = 'overworld', places = {} as Record<string, any> } = {}): Agent {
  const items = Object.entries(inventory).map(([name, count]) => ({ name, count }))
  const count = (...names: string[]): number => items.filter(i => names.includes(i.name)).reduce((n, i) => n + i.count, 0)
  return {
    dim,
    night: false,
    pos: { x: 0, y: 64, z: 0 },
    bot: { health: 20, food: 20, time: { age: 0, day: 0, timeOfDay: 1000 }, inventory: { slots: [] } },
    memory: { data: { deaths: [], places, startedAt: new Date().toISOString() }, place: (n: string) => places[n] },
    items: () => items,
    count,
    has: (n: string, k = 1) => count(n) >= k,
    item: (...names: string[]) => items.find(i => names.includes(i.name)),
    entities: () => [],
    find: () => [],
    check: () => {},
    distanceTo: () => 10
  } as unknown as Agent
}

const FULL = { cooked_beef: 20, shield: 1, iron_sword: 1, iron_pickaxe: 1, iron_helmet: 1, iron_chestplate: 1, iron_leggings: 1, iron_boots: 1, bucket: 1, coal: 8 }

test('the scripted path starts with wood and never offers a step it would reject', () => {
  const stages: Array<[Record<string, number>, any?]> = [
    [{}], [{ oak_log: 8 }], [{ wooden_pickaxe: 1, oak_log: 4 }], [{ wooden_pickaxe: 1, cobblestone: 24, oak_log: 4 }],
    [{ stone_pickaxe: 1, cobblestone: 20 }], [{ stone_pickaxe: 1, stone_sword: 1 }], [{ stone_pickaxe: 1, stone_sword: 1, cooked_beef: 10 }],
    [{ stone_pickaxe: 1, stone_sword: 1, cooked_beef: 10, coal: 8, raw_iron: 6 }], [{ stone_pickaxe: 1, stone_sword: 1, cooked_beef: 10, iron_ingot: 6 }],
    [FULL], [{ ...FULL, diamond: 3 }], [{ ...FULL, diamond_pickaxe: 1 }], [{ ...FULL, diamond_pickaxe: 1, obsidian: 10 }],
    [{ ...FULL, obsidian: 10, raw_gold: 4 }], [{ ...FULL, obsidian: 10, golden_boots: 1 }], [{ ...FULL, obsidian: 10, golden_boots: 1, flint: 1, iron_ingot: 1 }],
    [{ ...FULL, obsidian: 10, golden_boots: 1, flint_and_steel: 1 }], [FULL, { dim: 'the_nether' }], [FULL, { dim: 'the_nether', places: { spawner: {} } }],
    [{ ...FULL, blaze_rod: 8 }, { dim: 'the_nether' }], [{ ...FULL, blaze_rod: 8 }], [{ ...FULL, blaze_rod: 8, ender_pearl: EYES }],
    [{ ...FULL, ender_eye: EYES }], [{ ...FULL, ender_eye: EYES }, { places: { portal_room: {} } }], [FULL, { places: { portal_room: {}, end_portal: {} } }],
    [{}, { dim: 'the_nether' }]
  ]
  for (const [inventory, options] of stages) {
    const a = fake(inventory, options)
    const step = scripted(a, nextMilestone(a))
    assert.equal(reject(a, step), null, `${JSON.stringify(inventory)} -> ${JSON.stringify(step)}: ${reject(a, step)}`)
  }
  assert.deepEqual(scripted(fake({}), 'iron_tools'), { skill: 'gather_wood', n: 8 })
})

test('losing everything leads back to wood, whatever the goal was', () => {
  for (const goal of LADDER) {
    const step = scripted(fake({}), goal)
    if (goal === 'survived_first_night') continue
    assert.equal(step.skill, 'gather_wood', goal)
  }
})

test('an optional step that keeps failing is left out', () => {
  const a = fake({ iron_pickaxe: 1, iron_sword: 1, iron_ingot: 30, cooked_beef: 20 })
  const first = scripted(a, 'entered_nether')
  assert.equal(first.item, 'shield')
  skip(first)
  assert.notEqual(scripted(a, 'entered_nether').item, 'shield')
})

test('every goal says what is missing, and every recipe part is known', () => {
  for (const goal of LADDER) assert.ok(missing(fake({}), goal).length)
  const raw = ['planks', 'stone', 'iron_ingot', 'gold_ingot', 'diamond', 'flint', 'blaze_rod', 'ender_pearl']
  for (const [item, r] of Object.entries(RECIPES)) for (const part of Object.keys(r.needs)) assert.ok(RECIPES[part] ?? raw.includes(part), `${item}: ${part}`)
})

test('sight lines cross where the stronghold is', () => {
  const p = crossing({ x: 0, z: 0, dx: Math.SQRT1_2, dz: Math.SQRT1_2 }, { x: 200, z: 0, dx: 0, dz: 1 })
  assert.ok(p && Math.abs(p.x - 200) < 1e-6 && Math.abs(p.z - 200) < 1e-6)
  assert.equal(crossing({ x: 0, z: 0, dx: 1, dz: 0 }, { x: 0, z: 50, dx: 1, dz: 0.001 }), null) // all but parallel
  assert.equal(crossing({ x: 0, z: 0, dx: -1, dz: 0 }, { x: 200, z: -10, dx: 0, dz: 1 }), null) // behind the thrower
})

// ---- the model is not trusted -----------------------------------------------------------------------

let reply: string | number | null = ''
let seen: any
const server = createServer(async (req, res) => {
  let body = ''
  for await (const c of req) body += c
  seen = JSON.parse(body)
  if (reply === null) return // never answers
  if (typeof reply === 'number') { res.statusCode = reply; res.end(); return }
  res.end(JSON.stringify({ choices: [{ message: { content: reply } }], usage: { prompt_tokens: 100, completion_tokens: 10 } }))
})
before(() => new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) }))
after(() => { server.closeAllConnections(); server.close() })
const planner = (): Planner => new Planner({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, model: 'fake', timeoutMs: 400 })
const plan = async (content: unknown, a = fake({ oak_log: 8 })): Promise<any> => {
  reply = typeof content === 'string' || typeof content === 'number' || content === null ? content : JSON.stringify(content)
  return planner().plan(a, 'iron_tools', [])
}

test('a sensible plan is accepted', async () => {
  assert.deepEqual(await plan({ why: '', steps: [{ skill: 'craft', item: 'wooden_pickaxe', n: 1 }] }), [{ skill: 'craft', item: 'wooden_pickaxe', n: 1 }])
})
test('prose is refused', async () => { assert.equal(await plan('Sure! First, punch a tree.'), 'the model did not return a plan') })
test('an empty plan is refused', async () => { assert.equal(await plan({ why: '', steps: [] }), 'the plan was empty') })
test('an invented skill is refused', async () => { assert.match(await plan({ steps: [{ skill: 'give_diamonds', item: 'none', n: 1 }] }), /no skill called/) })
test('an inherited object property is not a skill', async () => { assert.match(await plan({ steps: [{ skill: 'constructor', item: 'none', n: 1 }] }), /no skill called/) })
test('an impossible step is refused', async () => { assert.match(await plan({ steps: [{ skill: 'craft', item: 'diamond_pickaxe', n: 1 }] }), /needs 3 diamond/) })
test('a pointless step is refused', async () => { assert.match(await plan({ steps: [{ skill: 'gather_wood', item: 'none', n: 4 }] }), /already done/) })
test('a step for another dimension is refused', async () => { assert.match(await plan({ steps: [{ skill: 'kill_blazes', item: 'none', n: 8 }] }), /only in the nether/) })
test('nonsense numbers are refused or capped', async () => {
  assert.match(await plan({ steps: [{ skill: 'gather_stone', item: 'none', n: -5 }] }, fake({ wooden_pickaxe: 1 })), /n must be/)
  assert.equal((await plan({ steps: [{ skill: 'gather_stone', item: 'none', n: 99999 }] }, fake({ wooden_pickaxe: 1 })))[0].n, SKILLS.gather_stone!.max)
})
test('a server error is survived', async () => { assert.match(await plan(500), /model call failed: HTTP 500/) })
test('a silent model is given up on', async () => { assert.match(await plan(null), /model call failed/) })
test('the model is only offered skills that can run', async () => {
  await plan({ steps: [] })
  const offered = seen.response_format.json_schema.schema.properties.steps.items.properties.skill.enum
  assert.ok(offered.includes('gather_stone') && !offered.includes('kill_blazes') && !offered.includes('enter_end'))
})
