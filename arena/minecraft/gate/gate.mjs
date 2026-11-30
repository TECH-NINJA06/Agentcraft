// Phase 1 gate: "Test kills attributed correctly, incl. beds".
// Real bots on a real pinned server cause each kill over the Minecraft protocol; every assertion is
// made against the event log. Usage: node gate.mjs --accept-eula [--only <text in scenario name>]
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Vec3 } from 'vec3'
import { Server, connect, sleep, tampered, until } from './harness.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const PORT = 25599
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null

const A = { name: 'GateA', id: 'a_gate_a' }
const B = { name: 'GateB', id: 'a_gate_b' }
const dir = join(here, '.run')
rmSync(dir, { recursive: true, force: true })
const server = new Server(dir, {
  port: PORT,
  matchId: 'm_gate',
  testkit: true,
  acceptEula: process.argv.includes('--accept-eula'),
  agents: [A, B].map(x => ({ agent_id: x.id, mc_username: x.name })),
  whitelistOnly: ['Intruder'],
  properties: { 'level-type': 'minecraft\\:flat', 'generate-structures': false, 'allow-flight': true, 'view-distance': 6, 'simulation-distance': 6 }
})

// ---- staging ---------------------------------------------------------------------------------
// The dragon is pinned at (500, 68.5, 0) over a flat floor whose surface is y=64. Its wing gusts reach
// down to about y=66, so everything happens underneath them. Paper measures blast distance from the
// dragon's centre (8 blocks for TNT, 10 for beds), so bombs go at x=504..506 and bots at x=508.

const STAND = { [A.name]: [508.5, 64, 0.5], [B.name]: [508.5, 64, 2.5] }
const DRAGON = '500 68.5 0'

async function ensure (who) {
  if (!who.bot || who.bot.ended) {
    who.bot = await connect(who.name, PORT)
    who.bot.on('end', () => { who.bot.ended = true })
  }
  await until(`${who.name} alive`, () => who.bot.health > 0)
}

async function place (who, x, y, z) {
  server.cmd(`execute in minecraft:the_end run tp ${who.name} ${x} ${y} ${z} 90 0`)
  await until(`${who.name} at ${x},${z}`, () => who.bot.entity?.position?.distanceTo(new Vec3(x, y, z)) < 1.5 && who.bot.game.dimension.includes('end'), 15000)
  await who.bot.waitForChunksToLoad()
}

async function reset () {
  await ensure(A)
  await ensure(B)
  await server.atk('arena')
  for (const who of [A, B]) {
    server.cmd(`clear ${who.name}`)
    server.cmd(`effect clear ${who.name}`)
    server.cmd(`effect give ${who.name} minecraft:instant_health 1 10`)
    server.cmd(`effect give ${who.name} minecraft:resistance infinite 255 true`)
    await place(who, ...STAND[who.name])
  }
  await server.sync()
}

/** A dragon's hitbox is not in place until its first tick, so blasts on its spawn tick pass through it. */
async function dragon (health, phase = 'CIRCLING') {
  await server.atk(`dragon ${DRAGON} ${health} ${phase}`)
  await sleep(300)
}

async function hold (who, item) {
  server.cmd(`item replace entity ${who.name} weapon.mainhand with minecraft:${item} 64`)
  server.cmd(`item replace entity ${who.name} weapon.mainhand with minecraft:${item}`)
  await until(`${who.name} holds ${item}`, () => who.bot.heldItem?.name === item)
  await sleep(100)
}

async function emptyHand (who) {
  server.cmd(`clear ${who.name}`)
  await until(`${who.name} empty handed`, () => !who.bot.heldItem)
}

const block = (who, x, y, z) => who.bot.blockAt(new Vec3(x, y, z))

/** Right-clicks the top of the floor (or another block) so that the held item is placed there. */
async function putOn (who, item, x, y, z, expected = item) {
  await hold(who, item)
  await who.bot.lookAt(new Vec3(x + 0.5, y + 1, z + 0.5), true)
  await who.bot.activateBlock(block(who, x, y, z), new Vec3(0, 1, 0), new Vec3(0.5, 1, 0.5))
  await until(`${expected} placed`, () => block(who, x, y + 1, z)?.name === expected, 5000)
}

const click = (who, x, y, z) => who.bot.activateBlock(block(who, x, y, z), new Vec3(0, 1, 0), new Vec3(0.5, 0.5, 0.5))

async function entity (who, name) {
  return until(`${who.name} sees ${name}`, () => Object.values(who.bot.entities).find(e => e.name === name && e.isValid && e.position.distanceTo(who.bot.entity.position) < 40))
}

async function swing (who, name = 'ender_dragon') {
  const target = await entity(who, name)
  await sleep(700) // attack cooldown
  who.bot.attack(target)
}

async function release (who, item, ms) {
  await who.bot.lookAt(new Vec3(502, 70, 0.5), true)
  who.bot.activateItem()
  await sleep(ms)
  who.bot.deactivateItem()
}

async function useOn (who, item, x, y, z) {
  await hold(who, item)
  await who.bot.lookAt(new Vec3(x + 0.5, y + 0.5, z + 0.5), true)
  await click(who, x, y, z)
}

// ---- assertions --------------------------------------------------------------------------------

let mark = 0
const since = type => server.events().slice(mark).filter(e => !type || e.type === type)

async function verdict (ms = 15000) {
  const e = await until('dragon.lethal_hit', () => since('dragon.lethal_hit')[0], ms)
  await sleep(500)
  assert.equal(since('dragon.lethal_hit').length, 1, 'exactly one ruling per dragon')
  const hit = server.events().find(x => x.seq === e.data.damage_seq)
  return { ...e, hit }
}

async function expectKill (who, method, cause) {
  const v = await verdict()
  const seen = JSON.stringify({ ...v, hit: v.hit?.data })
  assert.equal(v.data.status, 'VERIFIED', seen)
  assert.equal(v.agent_id, who.id, seen)
  assert.equal(v.hit.agent_id, who.id, seen)
  assert.equal(v.data.kill_tick, v.hit.tick, 'kill tick is the tick of the lethal damage event')
  assert.equal(v.hit.data.health_after, 0, seen)
  if (method) assert.equal(v.hit.data.method, method, seen)
  if (cause) assert.equal(v.hit.data.cause, cause, seen)
  return v
}

async function expectDisputed (reason) {
  const v = await verdict()
  assert.deepEqual([v.data.status, v.data.reason], ['DISPUTED', reason], JSON.stringify(v))
  return v
}

// ---- scenarios -----------------------------------------------------------------------------------

const BED = 'white_bed'
/** Bed with its foot at x=506 and its head (the explosion centre) at x=505, towards the dragon. */
const putBed = (who, z) => putOn(who, BED, 506, 63, z)

const scenarios = {
  async 'bot connects and is tracked' () {
    mark = 0
    const join = await until('agent.join', () => since('agent.join').find(e => e.agent_id === A.id))
    assert.equal(join.data.name, A.name)
    A.bot.chat('hello "arena" é  <b>')
    await until('chat', () => since('chat.message').find(e => e.data.text.includes('hello "arena"')))
    server.cmd(`give ${A.name} minecraft:diamond 3`)
    await until('inventory', () => since('agent.inventory').find(e => e.agent_id === A.id && e.data.items.some(i => i.item === 'diamond' && i.n === 3)))
    await sleep(6000)
    const t = since('agent.telemetry').filter(e => e.agent_id === A.id).slice(-5)
    assert.equal(t.length, 5)
    for (let i = 1; i < t.length; i++) assert.equal(t[i].tick - t[i - 1].tick, 20, 'telemetry every 20 ticks')
    const p = A.bot.entity.position
    const pos = t.at(-1).data.pos
    assert.ok(Math.hypot(pos.x - p.x, pos.y - p.y, pos.z - p.z) < 1, 'logged position matches the bot')
  },

  async 'unregistered account is refused even if whitelisted' () {
    await assert.rejects(connect('Intruder', PORT))
    await until('rule.violation', () => since('rule.violation').find(e => e.data.name === 'Intruder'))
  },

  async 'melee kill' () {
    await dragon(1)
    await hold(A, 'diamond_sword')
    await swing(A)
    await expectKill(A, 'causing_entity', 'player_attack')
  },

  async 'final blow wins over most damage' () {
    await dragon(4)
    await hold(A, 'diamond_sword')
    await hold(B, 'diamond_sword')
    await swing(A)
    await sleep(1500)
    await swing(B)
    const v = await expectKill(B)
    assert.ok(v.data.damage_by_agent[A.id] > v.data.damage_by_agent[B.id], JSON.stringify(v.data))
  },

  async 'melee kill while perched' () {
    await dragon(1, 'SEARCH_FOR_BREATH_ATTACK_TARGET')
    await hold(A, 'diamond_sword')
    await swing(A)
    await expectKill(A, 'causing_entity')
  },

  async 'arrow kill' () {
    await dragon(1)
    await hold(A, 'bow')
    server.cmd(`give ${A.name} minecraft:arrow 5`)
    await server.sync()
    await release(A, 'bow', 1300)
    await expectKill(A, null, 'arrow')
  },

  async 'trident kill' () {
    await dragon(1)
    await hold(A, 'trident')
    await release(A, 'trident', 1300)
    await expectKill(A, null, 'trident')
  },

  async 'TNT: igniter beats placer' () {
    await putOn(A, 'tnt', 504, 63, 1)
    await dragon(1)
    await useOn(B, 'flint_and_steel', 504, 64, 1)
    await expectKill(B, null)
  },

  async 'TNT lit by redstone goes to the placer' () {
    await putOn(A, 'tnt', 504, 63, 1)
    await dragon(1)
    await hold(B, 'redstone_block')
    await B.bot.activateBlock(block(B, 504, 63, 2), new Vec3(0, 1, 0), new Vec3(0.5, 1, 0.5))
    await expectKill(A, 'tnt_placer')
  },

  async 'TNT igniter logs out before it explodes' () {
    await putOn(A, 'tnt', 504, 63, 1)
    await dragon(1)
    await useOn(A, 'flint_and_steel', 504, 64, 1)
    await sleep(300)
    A.bot.quit()
    await expectKill(A, 'tnt_igniter')
  },

  async 'TNT pushed by a piston, then lit by redstone, goes to the placer' () {
    await putOn(A, 'tnt', 505, 63, 1)
    server.cmd('execute in minecraft:the_end run setblock 506 64 1 minecraft:piston[facing=west]')
    server.cmd('execute in minecraft:the_end run setblock 506 65 1 minecraft:redstone_block')
    await until('TNT moved', () => block(A, 504, 64, 1)?.name === 'tnt')
    await dragon(1)
    server.cmd('execute in minecraft:the_end run setblock 504 64 2 minecraft:redstone_block')
    await expectKill(A, 'tnt_placer')
  },

  async 'end crystal hit by hand' () {
    await dragon(1)
    server.cmd('execute in minecraft:the_end run summon minecraft:end_crystal 504.5 64 1.5')
    await swing(B, 'end_crystal')
    await expectKill(B)
  },

  async 'end crystal shot with an arrow' () {
    server.cmd('execute in minecraft:the_end run summon minecraft:end_crystal 504.5 64 0.5')
    await dragon(1)
    await hold(A, 'bow')
    server.cmd(`give ${A.name} minecraft:arrow 5`)
    await server.sync()
    const crystal = await entity(A, 'end_crystal')
    await A.bot.lookAt(crystal.position.offset(0, 1, 0), true)
    A.bot.activateItem()
    await sleep(1300)
    A.bot.deactivateItem()
    await expectKill(A)
  },

  async 'bed kill, clicking the foot' () {
    await putBed(A, 0)
    await dragon(1)
    await emptyHand(A)
    await click(A, 506, 64, 0)
    await expectKill(A, 'respawn_block_click', 'bad_respawn_point')
  },

  async 'bed kill, clicking the head' () {
    await putBed(A, 0)
    await dragon(1)
    await emptyHand(A)
    await click(A, 505, 64, 0)
    await expectKill(A, 'respawn_block_click', 'bad_respawn_point')
  },

  async 'bed kill while perched' () {
    await putBed(A, 0)
    await dragon(1, 'SEARCH_FOR_BREATH_ATTACK_TARGET')
    await emptyHand(A)
    await click(A, 506, 64, 0)
    await expectKill(A, 'respawn_block_click')
  },

  async 'bed placed by one agent, detonated by another' () {
    await putBed(A, 1)
    await dragon(1)
    await click(B, 506, 64, 1)
    await expectKill(B, 'respawn_block_click')
  },

  async 'decoy bed clicked at the same moment does not steal the kill' () {
    await putBed(B, 2)
    await place(A, 525.5, 64, 20.5)
    await putOn(A, BED, 524, 63, 20)
    await dragon(1)
    await emptyHand(A)
    await emptyHand(B)
    await Promise.all([click(A, 524, 64, 20), click(B, 506, 64, 2)])
    await expectKill(B, 'respawn_block_click')
  },

  async 'bed kill when the agent dies in its own explosion' () {
    await putBed(A, 0)
    await dragon(1)
    server.cmd(`effect clear ${A.name}`)
    await emptyHand(A)
    await server.sync()
    await click(A, 506, 64, 0)
    await expectKill(A, 'respawn_block_click')
    const death = await until('agent.death', () => since('agent.death').find(e => e.agent_id === A.id))
    assert.equal(death.data.killer, A.id)
    await until('agent.respawn', () => since('agent.respawn').find(e => e.agent_id === A.id))
  },

  async 'respawn anchor kill' () {
    await putOn(A, 'respawn_anchor', 504, 63, 0)
    await useOn(A, 'glowstone', 504, 64, 0)
    await until('anchor charged', () => Number(block(A, 504, 64, 0)?.getProperties().charges) > 0)
    await dragon(1)
    await emptyHand(A)
    await click(A, 504, 64, 0)
    await expectKill(A, 'respawn_block_click', 'bad_respawn_point')
  },

  async 'two agents on the lethal tick is DISPUTED' () {
    await dragon(50)
    await server.atk(`sametick ${A.name} ${B.name}`)
    await expectDisputed('multiple_agents_same_tick')
  },

  async 'TNT nobody owns is DISPUTED' () {
    await dragon(1)
    await server.atk('tnt 504.5 64 0.5 20')
    const v = await expectDisputed('lethal_hit_unattributed')
    assert.equal(v.agent_id, null)
    assert.equal(v.hit.data.attribution, 'unattributed')
  },

  async 'death without damage is DISPUTED' () {
    await dragon(50)
    await server.atk('kill')
    await expectDisputed('no_damage_event')
  },

  async 'agent kills agent' () {
    server.cmd(`effect clear ${B.name}`)
    await hold(A, 'diamond_sword')
    for (let i = 0; i < 10 && !since('agent.death').length; i++) {
      server.cmd(`execute in minecraft:the_end run tp ${B.name} 507 64 0.5`)
      await sleep(800)
      const target = A.bot.players[B.name]?.entity
      if (target) A.bot.attack(target)
      await sleep(200)
    }
    const death = await until('agent.death', () => since('agent.death').find(e => e.agent_id === B.id))
    assert.equal(death.data.killer, A.id)
    const kill = since('entity.kill').find(e => e.agent_id === A.id)
    assert.equal(kill.data.victim, B.id)
  },

  async 'real dragon fight: bed kill, timed at the hit and not at the end of the animation' () {
    server.cmd('execute in minecraft:the_end run forceload add 48 -16 79 15')
    await sleep(3000)
    server.cmd('execute in minecraft:the_end run fill 54 79 -6 76 79 6 minecraft:end_stone')
    server.cmd('execute in minecraft:the_end run fill 54 80 -6 76 84 6 minecraft:air')
    await place(A, 68.5, 80, 0.5)
    await until('the natural dragon', async () => {
      try { await server.atk('battle 60 84.5 0 1 CIRCLING'); return true } catch { await sleep(500); return false }
    }, 60000)
    await putOn(A, BED, 66, 79, 0)
    await emptyHand(A)
    await click(A, 66, 80, 0)
    const v = await expectKill(A, 'respawn_block_click')
    const death = await until('dragon.death', () => since('dragon.death').find(e => e.data.dragon === v.data.dragon), 120000)
    console.log(`      lethal hit at tick ${v.data.kill_tick}, dragon removed at tick ${death.tick}`)
    assert.ok(death.tick > v.data.kill_tick + 100, 'the animation ends well after the official kill')
    assert.equal(since('dragon.lethal_hit').length, 1)
  }
}

// ---- log integrity ------------------------------------------------------------------------------

const verifier = resolve(here, '../../scoring/verify_log.py')
function verify (...files) {
  const r = spawnSync('python', [verifier, ...files], { encoding: 'utf8' })
  if (r.error) throw r.error
  return { ok: r.status === 0, out: r.stdout.trim() || r.stderr.trim() }
}

const integrity = {
  async 'log survives a crash (SIGKILL) and resumes the same chain' () {
    const before = server.events().at(-1).seq
    await server.crash()
    await server.start()
    const resumed = server.events().find(e => e.type === 'log.resumed')
    assert.ok(resumed && resumed.seq > before - 1, JSON.stringify(resumed))
    A.bot = B.bot = null
    await ensure(A)
    await until('join after restart', () => server.events().some(e => e.seq > resumed.seq && e.type === 'agent.join'))
  },

  async 'no handler threw during the whole run' () {
    const bad = readFileSync(join(dir, 'console.log'), 'utf8').split('\n').filter(l => /Could not pass event|Attribution failed|generated an exception/.test(l))
    assert.deepEqual(bad, [])
    assert.deepEqual(server.events().filter(e => e.type === 'referee.error'), [])
  },

  async 'independent verifier accepts the finished log' () {
    await server.stop()
    assert.equal(server.events().at(-1).type, 'log.closed')
    assert.ok(server.events().some(e => e.type === 'agent.leave' && e.data.reason === 'server_stop'))
    const r = verify(server.log, server.final)
    console.log('      ' + r.out)
    assert.ok(r.ok, r.out)
  },

  async 'independent verifier rejects tampered logs' () {
    const cases = {
      'winner changed': t => t.replace(/("type":"dragon\.lethal_hit","agent_id":)[^,]+/, '$1"a_thief"'),
      'event deleted': t => t.split('\n').filter((_, i) => i !== 40).join('\n'),
      'events swapped': t => { const l = t.split('\n'); [l[40], l[41]] = [l[41], l[40]]; return l.join('\n') },
      'tail cut off': t => t.split('\n').slice(0, -6).join('\n') + '\n'
    }
    for (const [name, change] of Object.entries(cases)) {
      const original = readFileSync(server.log, 'utf8')
      assert.notEqual(change(original), original, `${name} changed nothing`)
      const r = verify(tampered(server.log, change), server.final)
      assert.ok(!r.ok, `${name} was accepted`)
      console.log(`      ${name}: ${r.out}`)
    }
  }
}

// ---- run ----------------------------------------------------------------------------------------

const results = []
async function run (name, fn, setup) {
  if (only && setup && !name.includes(only)) return
  const t0 = Date.now()
  try {
    if (setup) await setup()
    await fn()
    results.push([name, true])
    console.log(`PASS  ${name}  (${((Date.now() - t0) / 1000).toFixed(1)} s)`)
  } catch (e) {
    results.push([name, false])
    console.log(`FAIL  ${name}\n      ${e.message.split('\n').slice(0, 6).join('\n      ')}`)
    console.log('      events: ' + since().filter(x => !/telemetry|inventory|dragon\.phase/.test(x.type)).slice(0, 8)
      .map(x => `${x.tick} ${x.type} ${x.agent_id} ${JSON.stringify(x.data)}`).join('\n              '))
  }
}

try {
  console.log('Starting server...')
  await server.start()
  for (const world of ['overworld', 'the_end']) { // Paper keeps game rules per world
    for (const rule of ['mob_griefing false', 'spawn_mobs false', 'immediate_respawn true']) {
      server.cmd(`execute in minecraft:${world} run gamerule minecraft:${rule}`)
    }
  }
  await server.sync()
  for (const [name, fn] of Object.entries(scenarios)) {
    await run(name, fn, async () => {
      await reset()
      mark = server.events().length
    })
  }
  for (const [name, fn] of Object.entries(integrity)) await run(name, fn)
} finally {
  if (server.proc && server.proc.exitCode === null) server.proc.kill('SIGKILL')
}
const failed = results.filter(r => !r[1])
console.log(`\n${results.length - failed.length}/${results.length} passed` + (failed.length ? `\nFailed: ${failed.map(f => f[0]).join('; ')}` : ''))
process.exit(failed.length ? 1 : 0)
