// Friends mode on a real server with real bots.  node friends.mjs --accept-eula [--only joining|ladder|wholeMatch|commandLine|pregeneration|documentation|referenceAgent]
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Vec3 } from 'vec3'
import { control, createMatch, loadMatch, newToken, paths, play, pregenerate, saveMatch, writeServer } from '../../cli/friends.mjs'
import { launch } from '../server/server.mjs'
import { connect, sleep, until } from './harness.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const base = join(here, '.run-friends')
const resolve_ = p => resolve(here, p)
const acceptEula = process.argv.includes('--accept-eula')
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null
const FLAT = { 'level-type': 'minecraft\\:flat', 'generate-structures': false, 'view-distance': 5, 'simulation-distance': 5 }
let nextPort = 25580

/** A friends server whose console the test can use. The bots never can. */
class Match {
  constructor (name, agents, options = {}, properties = FLAT) {
    this.dir = join(base, name)
    rmSync(this.dir, { recursive: true, force: true })
    this.match = createMatch(agents, { port: nextPort++, difficulty: 'easy', pregen: { overworld: 0, nether: 0 }, ...options })
    saveMatch(this.dir, this.match)
    this.properties = properties
    this.out = []
  }

  attach (proc) {
    this.proc = proc
    this.exited = new Promise(resolve => proc.on('exit', resolve))
    let rest = ''
    proc.stdout.on('data', chunk => {
      appendFileSync(join(this.dir, 'console.log'), chunk)
      const lines = (rest + chunk).split(/\r?\n/)
      rest = lines.pop()
      this.out.push(...lines)
    })
  }

  async up () {
    await until('server start', () => {
      if (this.proc && this.proc.exitCode !== null) throw new Error('server exited early:\n' + this.out.slice(-20).join('\n'))
      return this.out.some(l => l.includes('Done ('))
    }, 240000)
    this.cmd('gamerule minecraft:spawn_mobs false')
    this.cmd('gamerule minecraft:immediate_respawn true')
  }

  async start () {
    await writeServer(this.dir, this.match, { acceptEula, properties: this.properties })
    this.out = []
    this.attach(launch(paths(this.dir).server))
    await this.up()
  }

  async stop () {
    if (this.proc.exitCode !== null) return
    this.cmd('stop')
    await Promise.race([this.exited, sleep(60000)])
  }

  cmd (line) { this.proc.stdin.write(line + '\n') }

  /** Runs a console command and returns what the server printed until it was done. */
  async ask (line) {
    const from = this.out.length
    const token = 'sync-' + Math.random().toString(36).slice(2)
    this.cmd(line)
    this.cmd(token)
    await until('console', () => this.out.some(l => l.includes(token)))
    return this.out.slice(from).join('\n')
  }

  token (name) { return this.match.agents.find(a => a.mc_username === name).token }

  events (type) {
    const file = paths(this.dir).log(this.match)
    if (!existsSync(file)) return []
    const text = readFileSync(file, 'utf8')
    return text.slice(0, text.lastIndexOf('\n')).split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => !type || e.type === type)
  }

  async event (type, test = () => true, ms = 8000) {
    return until(`${type} event`, () => this.events(type).find(test), ms)
  }

  /** A connected bot that records everything it is told. */
  async join (name) {
    const bot = await connect(name, this.match.port)
    bot.heard = []
    bot.gone = null
    bot.on('messagestr', m => bot.heard.push(m))
    bot.on('kicked', r => { bot.gone = JSON.stringify(r) })
    bot.on('end', r => { bot.gone ??= String(r) })
    bot.on('error', () => {})
    return bot
  }

  async enter (name) {
    const bot = await this.join(name)
    bot.chat('!auth ' + this.token(name))
    await this.event('agent.auth_ok', e => e.agent_id === this.id(name) && e.seq > (bot.after ?? 0))
    await until(`${name} told`, () => bot.heard.some(m => m.startsWith('[arena] authenticated,') || m === '[arena] match is live'))
    return bot
  }

  id (name) { return this.match.agents.find(a => a.mc_username === name).agent_id }

  async position (name) {
    const m = /\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/.exec((await this.ask(`data get entity ${name} Pos`)).replace(/\x1b?\[[\d;]*m/g, ''))
    return m && new Vec3(Number(m[1]), Number(m[2]), Number(m[3]))
  }
}

const walk = async (bot, ms = 1500) => {
  bot.setControlState('forward', true)
  bot.setControlState('jump', true)
  await sleep(ms)
  bot.clearControlStates()
  await sleep(300)
}
const reached = (m, name, milestone) => m.events('milestone.reached').filter(e => e.agent_id === m.id(name) && e.data.milestone === milestone)

const results = []
async function check (name, fn) {
  const t = Date.now()
  try {
    await fn()
    results.push([name, true])
    console.log(`PASS  ${name}  (${((Date.now() - t) / 1000).toFixed(1)} s)`)
  } catch (e) {
    results.push([name, false])
    console.log(`FAIL  ${name}\n      ${String(e.stack).split('\n').slice(0, 7).join('\n      ')}`)
  }
}

// ---- joining --------------------------------------------------------------------------------------

async function joining () {
  const m = new Match('joining', ['Alice', 'Bob', 'Cara'])
  await m.start()
  let alice, bob, cara
  const everyone = []
  const refused = async (why, act) => {
    const before = m.events('agent.join').length
    const bot = await m.join('Alice')
    everyone.push(bot)
    const t = Date.now()
    await act(bot)
    await until('being kicked', () => bot.gone, 20000)
    const e = m.events('agent.auth_fail').at(-1)
    assert.equal(e.data.reason, why)
    assert.equal(e.data.claimed_agent, m.id('Alice'))
    assert.equal(e.agent_id, null, 'an unproven identity must not own the event')
    assert.equal(m.events('agent.join').length, before, 'an impostor never counts as having joined')
    await sleep(300)
    return (Date.now() - t) / 1000
  }

  await check('a wrong token is kicked', () => refused('wrong_token', b => b.chat('!auth ' + newToken())))
  await check("another agent's token is kicked", () => refused('wrong_token', b => b.chat('!auth ' + m.token('Bob'))))
  await check('a missing token is kicked', () => refused('missing_token', b => b.chat('!auth')))
  await check('saying nothing is kicked after 15 seconds', async () => {
    const seconds = await refused('timeout', () => {})
    assert.ok(seconds > 13.5 && seconds < 18, `kicked after ${seconds} s`)
  })
  await check('other chat does not stop the clock', async () => {
    const seconds = await refused('timeout', async b => { for (let i = 0; i < 10; i++) { b.chat('hello?'); await sleep(1000) } })
    assert.ok(seconds < 18, `kicked after ${seconds} s`)
  })
  await check('the right token lets an agent in', async () => {
    alice = await m.enter('Alice')
    everyone.push(alice)
    assert.ok(alice.heard.includes('[arena] authenticated, waiting for the match to start'))
    const ok = m.events('agent.auth_ok').at(-1)
    const join = m.events('agent.join').at(-1)
    assert.deepEqual([ok.agent_id, join.agent_id, join.data.name], [m.id('Alice'), m.id('Alice'), 'Alice'])
  })
  await check('nobody can take the place of an agent that is connected', async () => {
    await assert.rejects(connect('Alice', m.match.port))
    assert.equal(m.events('agent.auth_fail').at(-1).data.reason, 'already_connected')
    await sleep(500)
    assert.equal(alice.gone, null, 'the real agent stays')
  })
  await check('an unregistered name is refused', async () => {
    await assert.rejects(connect('Mallory', m.match.port))
  })
  await check('before authenticating an agent is invisible, deaf and mute', async () => {
    bob = await m.join('Bob')
    everyone.push(bob)
    m.cmd('tp Bob Alice')
    await sleep(1000)
    const sees = (who, other) => !!who.players[other] || Object.values(who.entities).some(e => e.username === other)
    assert.equal(sees(alice, 'Bob'), false, 'Alice cannot see Bob')
    assert.equal(sees(bob, 'Alice'), false, 'Bob cannot see Alice')
    bob.chat('can anyone hear me')
    bob.chat('/me waves')
    bob.chat('/tell Alice psst')
    alice.chat('secret plan')
    await sleep(1200)
    assert.ok(!alice.heard.some(t => /hear me|waves|psst/.test(t)), alice.heard.join('|'))
    assert.ok(!bob.heard.some(t => t.includes('secret plan')), bob.heard.join('|'))
    assert.ok(!alice.heard.some(t => t.includes('Bob')), 'no join message yet: ' + alice.heard.join('|'))
  })
  await check('before authenticating an agent can neither act nor be hurt', async () => {
    // It has about ten of its fifteen seconds left.
    const from = await m.position('Bob')
    m.cmd('give Bob minecraft:dirt 5')
    await sleep(400)
    m.cmd('damage Bob 8')
    bob.tossStack(bob.inventory.items()[0]).catch(() => {})
    await walk(bob, 1500)
    const floor = bob.blockAt(bob.entity.position.offset(0, -1, 0))
    if (floor) await Promise.race([bob.dig(floor).catch(() => {}), sleep(1500)])
    const to = await m.position('Bob')
    assert.ok(from.distanceTo(to) < 0.6, `moved from ${from} to ${to}`)
    assert.ok(/20(\.0)?f/.test((await m.ask('data get entity Bob Health')).replace(/\x1b?\[[\d;]*m/g, '')), 'unhurt')
    assert.match((await m.ask('clear Bob minecraft:dirt 0')).replace(/\x1b?\[[\d;]*m/g, ''), /Found 5/)
    assert.equal(m.events().filter(e => e.agent_id === m.id('Bob')).length, 0, 'not a single event in its name')
  })
  await check('once authenticated it is seen and heard', async () => {
    bob.chat('!auth ' + m.token('Bob'))
    await m.event('agent.auth_ok', e => e.agent_id === m.id('Bob'))
    await until('Alice sees Bob', () => alice.players.Bob && Object.values(alice.entities).some(e => e.username === 'Bob'))
    bob.chat('now you can hear me')
    await until('chat', () => alice.heard.some(t => t.includes('now you can hear me')))
  })
  await check('repeating the token is never broadcast and harms nobody', async () => {
    bob.chat('!auth ' + m.token('Bob'))
    bob.chat('  !AUTH ' + m.token('Bob'))
    await sleep(1000)
    assert.equal(bob.gone, null)
    assert.ok(!alice.heard.some(t => /!auth/i.test(t) || t.includes(m.token('Bob'))))
  })
  await check('the lobby holds everyone until all are there', async () => {
    const from = await m.position('Alice')
    await walk(alice)
    assert.ok(from.distanceTo(await m.position('Alice')) < 0.6, 'still frozen')
    assert.equal(m.events('match.phase').at(-1).data.phase, 'LOBBY')
  })
  await check('the match starts for everyone when the last agent has authenticated', async () => {
    m.cmd('time set 15000')
    cara = await m.enter('Cara')
    everyone.push(cara)
    const live = await m.event('match.phase', e => e.data.phase === 'LIVE')
    assert.equal(live.data.reason, 'all_authenticated')
    for (const b of [alice, bob, cara]) await until('being told', () => b.heard.includes('[arena] match is live'))
    assert.equal(m.events('match.phase').filter(e => e.data.phase === 'LIVE').length, 1)
    const from = await m.position('Alice')
    await walk(alice)
    assert.ok(from.distanceTo(await m.position('Alice')) > 1, 'free to move')
    const time = Number(/(\d+)\s*$/.exec((await m.ask('time query daytime')).split('\n')[0].replace(/\x1b?\[[\d;]*m/g, ''))?.[1])
    assert.ok(time < 1200, `the day starts with the match, not ${time} ticks into it`)
  })
  await check('an agent that reconnects has to authenticate again', async () => {
    const before = m.events('agent.auth_ok').length
    bob.quit()
    await sleep(1500)
    bob = await m.join('Bob')
    everyone.push(bob)
    await sleep(500)
    const from = await m.position('Bob')
    await walk(bob)
    assert.ok(from.distanceTo(await m.position('Bob')) < 0.6, 'frozen until then')
    bob.chat('!auth ' + m.token('Bob'))
    await until('second auth_ok', () => m.events('agent.auth_ok').length > before)
    await until('told that the match is on', () => bob.heard.includes('[arena] match is live'))
    await walk(bob)
    assert.ok(from.distanceTo(await m.position('Bob')) > 1)
  })
  await check('an impostor cannot hurt anyone during the match', async () => {
    cara.quit()
    await sleep(1500)
    const fake = await m.join('Cara')
    everyone.push(fake)
    m.cmd('tp Cara Alice')
    await sleep(800)
    const before = m.events('entity.damage').length
    for (let i = 0; i < 4; i++) { fake._client.write('use_entity', { target: alice.entity.id, mouse: 1, sneaking: false }); await sleep(300) }
    await sleep(500)
    assert.equal(m.events('entity.damage').length, before)
    fake.quit()
  })
  await check('no token ever reaches another player, the event log or the console', async () => {
    await sleep(500)
    const places = {
      'the event log': readFileSync(paths(m.dir).log(m.match), 'utf8'),
      'the console': readFileSync(join(m.dir, 'console.log'), 'utf8'),
      'the server log': readFileSync(join(paths(m.dir).server, 'logs/latest.log'), 'utf8'),
      'the plugin config': readFileSync(join(paths(m.dir).server, 'plugins/ArenaReferee/config.yml'), 'utf8')
    }
    for (const b of everyone) places[`what ${b.username} heard`] = b.heard.join('\n')
    for (const [where, text] of Object.entries(places)) {
      for (const a of m.match.agents) assert.ok(!text.includes(a.token), `${a.mc_username}'s token is in ${where}`)
      if (!where.startsWith('what')) assert.ok(!/!auth [0-9a-f]/i.test(text), `an attempt is in ${where}`)
    }
  })
  await m.stop()
}

// ---- the ladder ------------------------------------------------------------------------------------

async function ladder () {
  const m = new Match('ladder', ['Alice', 'Bob'], { seed: 'agentcraft-dev-1' }, { 'view-distance': 5, 'simulation-distance': 5 })
  await m.start()
  const alice = await m.enter('Alice')
  const bob = await m.enter('Bob')
  await m.event('match.phase', e => e.data.phase === 'LIVE')
  for (const n of ['Alice', 'Bob']) m.cmd(`effect give ${n} minecraft:resistance infinite 255 true`)
  const gets = async (name, milestone) => {
    await until(`${name}: ${milestone}`, () => reached(m, name, milestone).length, 10000)
    await sleep(300)
    assert.equal(reached(m, name, milestone).length, 1, 'logged once')
  }

  await check('iron tools: an iron pickaxe, not a stone one', async () => {
    m.cmd('give Alice minecraft:stone_pickaxe')
    m.cmd('give Alice minecraft:iron_ingot 5')
    await sleep(1000)
    assert.equal(reached(m, 'Alice', 'iron_tools').length, 0)
    m.cmd('give Alice minecraft:iron_pickaxe')
    await gets('Alice', 'iron_tools')
    m.cmd('give Alice minecraft:diamond_pickaxe')
    await sleep(800)
    assert.equal(reached(m, 'Alice', 'iron_tools').length, 1, 'only the first time')
    assert.equal(reached(m, 'Bob', 'iron_tools').length, 0)
  })
  await check('blaze rods', async () => {
    m.cmd('give Alice minecraft:blaze_rod')
    await gets('Alice', 'blaze_rods')
  })
  await check('twelve eyes: eleven are not enough', async () => {
    m.cmd('give Alice minecraft:ender_eye 11')
    await sleep(1000)
    assert.equal(reached(m, 'Alice', 'twelve_eyes').length, 0)
    m.cmd('give Alice minecraft:ender_eye 1')
    await gets('Alice', 'twelve_eyes')
  })
  await check('first night: from dusk to dawn, alive', async () => {
    m.cmd('time set 12990')
    await sleep(2500)
    m.cmd('effect clear Bob')
    m.cmd('kill Bob') // dies during the night
    await until('Bob dead', () => m.events('agent.death').some(e => e.agent_id === m.id('Bob')))
    m.cmd('time set 22990')
    await gets('Alice', 'survived_first_night')
    assert.equal(reached(m, 'Bob', 'survived_first_night').length, 0)
    m.cmd('effect give Bob minecraft:resistance infinite 255 true')
  })
  await check('the Nether', async () => {
    m.cmd('execute in minecraft:the_nether run tp Bob 0 100 0')
    await gets('Bob', 'entered_nether')
    assert.equal(reached(m, 'Alice', 'entered_nether').length, 0)
    m.cmd('execute in minecraft:overworld run tp Bob Alice')
  })
  await check('stronghold found: by being inside one', async () => {
    const found = /\[(-?\d+), ~, (-?\d+)\]/.exec((await m.ask('execute in minecraft:overworld run locate structure minecraft:stronghold')).replace(/\x1b?\[[\d;]*m/g, ''))
    const [x, z] = found.slice(1).map(Number)
    m.cmd('gamemode spectator Bob')
    m.cmd(`execute in minecraft:overworld run forceload add ${x - 32} ${z - 32} ${x + 32} ${z + 32}`)
    await sleep(4000)
    for (let y = 40; y >= -56 && !reached(m, 'Bob', 'found_stronghold').length; y -= 4) {
      m.cmd(`execute in minecraft:overworld run tp Bob ${x + 4} ${y} ${z + 4}`)
      await sleep(1300)
    }
    await gets('Bob', 'found_stronghold')
    m.cmd('gamemode survival Bob')
    m.cmd('tp Bob Alice')
  })
  await check('portal activated: by whoever placed the last eye', async () => {
    m.cmd('execute in minecraft:overworld run forceload add 480 480 520 520')
    await sleep(2500)
    for (const c of ['fill 490 199 490 510 199 510 minecraft:stone', 'fill 490 200 490 510 206 510 minecraft:air',
      'fill 499 200 498 501 200 498 minecraft:end_portal_frame[facing=south,eye=true]', 'fill 499 200 502 501 200 502 minecraft:end_portal_frame[facing=north,eye=true]',
      'fill 498 200 499 498 200 501 minecraft:end_portal_frame[facing=east,eye=true]', 'fill 502 200 499 502 200 501 minecraft:end_portal_frame[facing=west,eye=true]',
      'setblock 498 200 500 minecraft:end_portal_frame[facing=east,eye=false]', 'setblock 498 200 501 minecraft:end_portal_frame[facing=east,eye=false]']) await m.ask(`execute in minecraft:overworld run ${c}`)
    for (const n of ['Alice', 'Bob']) m.cmd(`execute in minecraft:overworld run tp ${n} ${n === 'Alice' ? '496.5 200 501.5' : '496.5 200 500.5'}`)
    m.cmd('clear Bob')
    m.cmd('give Bob minecraft:ender_eye 1')
    m.cmd('clear Alice minecraft:stone_pickaxe')
    await sleep(2500)
    const put = async (bot, p) => {
      await bot.equip(bot.inventory.items().find(i => i.name === 'ender_eye'), 'hand')
      await bot.lookAt(p.offset(0.5, 0.9, 0.5), true)
      await bot.activateBlock(bot.blockAt(p), new Vec3(0, 1, 0), new Vec3(0.5, 0.8, 0.5))
      await sleep(1200)
    }
    await put(alice, new Vec3(498, 200, 501)) // the eleventh eye opens nothing
    assert.equal(m.events('milestone.reached').filter(e => e.data.milestone === 'activated_portal').length, 0)
    await put(bob, new Vec3(498, 200, 500))
    await gets('Bob', 'activated_portal')
    assert.equal(reached(m, 'Alice', 'activated_portal').length, 0)
  })
  await check('the End', async () => {
    m.cmd('execute in minecraft:the_end run tp Bob 100 60 0')
    await gets('Bob', 'entered_end')
  })
  await check('a dragon kill is ruled on as before, and ranks first', async () => {
    m.cmd('execute in minecraft:the_end run forceload add -32 -32 32 32')
    m.cmd('execute in minecraft:the_end run tp Alice 0 100 0')
    await until('the dragon', () => m.events('dragon.spawn').length, 60000)
    await sleep(1500)
    m.cmd('damage @e[type=minecraft:ender_dragon,limit=1] 100000 minecraft:player_attack by Alice')
    const kill = await m.event('dragon.lethal_hit', () => true, 15000)
    assert.deepEqual([kill.data.status, kill.agent_id], ['VERIFIED', m.id('Alice')])
    control(m.dir, 'stop')
    await Promise.race([m.exited, sleep(60000)])
    const r = spawnSync('python', [resolve(here, '../../scoring/score.py'), paths(m.dir).log(m.match), '--out', paths(m.dir).results], { encoding: 'utf8' })
    console.log(r.stdout.trim().split('\n').map(l => '      ' + l).join('\n'))
    const out = JSON.parse(readFileSync(paths(m.dir).results, 'utf8'))
    assert.equal(out.status, 'final')
    assert.deepEqual(out.results.map(x => [x.rank, x.name, x.basis, x.milestone]), [[1, 'Alice', 'kill', 'entered_end'], [2, 'Bob', 'ladder', 'entered_end']])
  })
  await m.stop()
}

// ---- a whole match ---------------------------------------------------------------------------------

async function wholeMatch () {
  await check('two bots, one reaches the Nether, the server crashes, time runs out, the Nether ranks first', async () => {
    const m = new Match('whole', ['Alice', 'Bob'], { duration_minutes: 1.7 })
    const run = () => {
      m.out = []
      return play(m.dir, m.match, { acceptEula, properties: FLAT, log: l => console.log('      ' + String(l).split('\n').join('\n      ')), onServer: s => m.attach(s) })
    }
    let done = run()
    await until('server process', () => m.proc, 120000)
    await m.up()
    const alice = await m.enter('Alice')
    await m.enter('Bob')
    const live = await m.event('match.phase', e => e.data.phase === 'LIVE')
    m.cmd('give Alice minecraft:iron_pickaxe')
    await m.event('milestone.reached', e => e.data.milestone === 'iron_tools')
    await sleep(2000)
    m.cmd('execute in minecraft:the_nether run tp Bob 0 100 0')
    await m.event('milestone.reached', e => e.data.milestone === 'entered_nether')
    await m.event('match.clock', () => true, 70000)
    m.proc.kill('SIGKILL')
    const partial = await done
    assert.equal(partial.status, 'incomplete')
    assert.equal(alice.gone !== null, true)

    m.proc = null
    const resumed = Date.now()
    done = run()
    await until('server process', () => m.proc, 120000)
    await m.up()
    assert.equal(m.events('match.phase').filter(e => e.data.phase === 'LOBBY').length, 1, 'no second lobby')
    const back = await m.enter('Alice')
    assert.ok(back.heard.includes('[arena] match is live'), 'straight back into the match')
    const out = await done
    const end = m.events('match.phase').at(-1)
    assert.deepEqual([end.data.phase, end.data.reason], ['ENDED', 'time_cap'])
    const elapsed = m.events('match.clock').at(-1).data.elapsed_ms
    assert.ok(elapsed >= 102000 && elapsed < 103500, `playing time ${elapsed} ms`)
    assert.ok(Date.now() - resumed < 100000, 'the time before the crash counted')
    assert.match(back.gone, /match over/)
    assert.deepEqual(out.results.map(r => [r.rank, r.name, r.milestone]), [[1, 'Bob', 'entered_nether'], [2, 'Alice', 'iron_tools']])
    assert.deepEqual([out.status, out.ended_by, out.log.verified], ['final', 'time_cap', true])
    assert.equal(out.seed, m.match.seed)
    assert.equal(out.start_tick, live.tick)
    const saved = JSON.parse(readFileSync(paths(m.dir).results, 'utf8'))
    assert.deepEqual(saved.results, out.results)
    await assert.rejects(writeServer(m.dir, { ...m.match, agents: [] }, { acceptEula: false }))
  })

  await check('the same match cannot be started again', () => {
    const r = spawnSync(process.execPath, [resolve(here, '../../cli/arena.mjs'), 'friends', 'start', '--accept-eula', '--dir', join(base, 'whole')], { encoding: 'utf8' })
    assert.equal(r.status, 1)
    assert.match(r.stderr, /this match is over/)
  })
}

// ---- the command line --------------------------------------------------------------------------------

async function commandLine () {
  const dir = join(base, 'cli')
  const arena = (...args) => spawnSync(process.execPath, [resolve(here, '../../cli/arena.mjs'), 'friends', ...args, '--dir', dir], { encoding: 'utf8' })
  await check('init, start, --now, stop and results from the command line', async () => {
    rmSync(dir, { recursive: true, force: true })
    let r = arena('init', '--agents', 'Alice,Bob,Cara', '--port', String(nextPort), '--radius', '48', '--difficulty', 'easy')
    assert.equal(r.status, 0, r.stderr)
    const match = loadMatch(dir)
    for (const a of match.agents) for (const s of [a.mc_username, a.token, String(match.port), match.version]) assert.ok(r.stdout.includes(s))
    assert.ok(!r.stdout.includes(match.seed), 'the seed stays secret')
    assert.deepEqual([match.mode, match.online_mode, match.anti_cheat, match.max_agents, match.duration_minutes], ['friends', false, false, 8, 240])
    assert.match(arena('stop').stderr, /no match is running/)
    assert.match(arena('results').stderr, /not been played/)
    assert.match(arena('start').stderr, /MinecraftEULA/)

    const proc = spawn(process.execPath, [resolve(here, '../../cli/arena.mjs'), 'friends', 'start', '--accept-eula', '--dir', dir])
    let out = ''
    proc.stdout.on('data', d => { out += d })
    proc.stderr.on('data', d => { out += d })
    const exited = new Promise(resolve => proc.on('exit', resolve))
    await until('server up', () => { if (proc.exitCode !== null) throw new Error(out); return out.includes('Server is up') }, 300000)
    assert.match(out, /Generating the world[^]*done/, 'the world is generated first')
    const bot = await connect('Alice', match.port)
    bot.on('error', () => {})
    const heard = []
    bot.on('messagestr', t => heard.push(t))
    bot.chat('!auth ' + match.agents[0].token)
    await until('lobby', () => heard.some(t => t.includes('waiting for the match')))
    r = arena('start', '--now')
    assert.equal(r.status, 0, r.stderr)
    await until('live', () => heard.includes('[arena] match is live'))
    assert.match(arena('start', '--accept-eula').stderr, /already running/)
    r = arena('stop')
    assert.equal(r.status, 0, r.stderr)
    assert.equal(await exited, 0)
    assert.match(r.stdout, /ended by host/)
    r = arena('results')
    assert.equal(r.status, 0)
    // The foreground process, "stop" and an impatient host can all ask at the same moment.
    const many = await Promise.all(Array.from({ length: 12 }, () => new Promise(resolve => {
      const p = spawn(process.execPath, [resolve_('../../cli/arena.mjs'), 'friends', 'results', '--dir', dir])
      let err = ''
      p.stderr.on('data', d => { err += d })
      p.on('exit', code => resolve(code + err))
    })))
    assert.deepEqual([...new Set(many)], ['0'])
    assert.equal(JSON.parse(readFileSync(paths(dir).results, 'utf8')).seed, match.seed)
    assert.deepEqual(readdirSync(dir).filter(f => f.endsWith('.tmp')), [], 'nothing left lying about')
    assert.match(r.stdout, /Alice +no milestone/)
    assert.match(r.stdout, /Bob|a_bob/)
    assert.ok(r.stdout.includes(match.seed), 'the seed is revealed at the end')
  })
  await check('a match with too many agents, bad names or a public address is refused', () => {
    for (const bad of [
      () => createMatch(Array.from({ length: 9 }, (_, i) => 'Agent' + i)),
      () => createMatch([]), () => createMatch(['ab']), () => createMatch(['has space']), () => createMatch(['Alice', 'alice']),
      () => createMatch(['Alice'], { bind: '0.0.0.0' }), () => createMatch(['Alice'], { bind: '8.8.8.8' }), () => createMatch(['Alice'], { bind: '::' }),
      () => createMatch(['Alice'], { bind: 'example.com' }), () => createMatch(['Alice'], { bind: '100.128.0.1' }), () => createMatch(['Alice'], { bind: '10.0.0.256' }),
      () => createMatch(['Alice'], { port: 80 }), () => createMatch(['Alice'], { duration_minutes: 0 }), () => createMatch(['Alice'], { difficulty: 'peaceful' }),
      () => createMatch(['Alice'], { online_mode: true }), () => createMatch(['Alice'], { max_agents: 9 })
    ]) assert.throws(bad, undefined, String(bad))
    for (const ok of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.5', '100.64.0.1', '100.127.255.255']) createMatch(['Alice'], { bind: ok })
  })
  await check('the plugin refuses a friends config it cannot trust', async () => {
    const bad = {
      'a mode it does not know': c => { c.mode = 'enemies' },
      'an agent without a token': c => { delete c.agents[0].token_sha256 },
      'a token instead of a hash': c => { c.agents[0].token_sha256 = newToken() },
      'nine agents': c => { c.friends.max_agents = 99; c.agents = Array.from({ length: 9 }, (_, i) => ({ agent_id: 'a' + i, mc_username: 'Agent' + i, token_sha256: 'a'.repeat(64) })) }
    }
    const m = new Match('refuse', ['Alice'])
    for (const [what, spoil] of Object.entries(bad)) {
      await writeServer(m.dir, m.match, { acceptEula, properties: FLAT })
      const file = join(paths(m.dir).server, 'plugins/ArenaReferee/config.yml')
      const c = JSON.parse(readFileSync(file, 'utf8'))
      spoil(c)
      writeFileSync(file, JSON.stringify(c))
      m.out = []
      m.attach(launch(paths(m.dir).server))
      await Promise.race([m.exited, sleep(120000)])
      assert.ok(m.out.some(l => l.includes('Referee cannot start')), what)
      assert.notEqual(m.proc.exitCode, null, what)
      rmSync(paths(m.dir).log(m.match), { force: true })
    }
  })
}

// ---- before the match -------------------------------------------------------------------------------

async function pregeneration () {
  await check('nobody gets in while the world is being generated', async () => {
    // The referee is not there yet, so a name on the whitelist would be all it takes.
    const m = new Match('pregen', ['Alice'], { pregen: { overworld: 400, nether: 0 } })
    await writeServer(m.dir, m.match, { acceptEula, properties: { 'view-distance': 4 } })
    let done = false
    const generating = pregenerate(m.dir, m.match, { log: () => {} }).finally(() => { done = true })
    const answers = new Set()
    while (!done) {
      try {
        const bot = await connect('Alice', m.match.port)
        answers.add('LET IN')
        bot.quit()
      } catch (e) {
        answers.add(/ECONNREFUSED/.test(e.message + e.code) ? 'not up' : e.message.slice(0, 120))
      }
      await sleep(500)
    }
    await generating
    assert.ok(!answers.has('LET IN'), [...answers].join(' | '))
    assert.ok([...answers].some(a => a.includes('being generated')), 'the server was up and refused: ' + [...answers].join(' | '))
    const players = join(paths(m.dir).server, 'world', 'playerdata')
    assert.deepEqual(existsSync(players) ? readdirSync(players) : [], [])
  })
}

// ---- what docs/friends-mode.md says ------------------------------------------------------------------

async function documentation () {
  const doc = readFileSync(resolve(here, '../../../docs/friends-mode.md'), 'utf8')
  const m = new Match('docs', ['Alice', 'Bob'])
  await m.start()
  await check('the join snippet works exactly as printed', async () => {
    const snippet = /```js\r?\n([^]*?)```/.exec(doc)[1]
    const file = join(m.dir, 'snippet.mjs')
    writeFileSync(file, snippet.replace("'my-pc'", "'127.0.0.1'").replace('25565', String(m.match.port)).replace('YOUR_TOKEN', m.token('Alice')))
    const proc = spawn(process.execPath, [file], { cwd: here })
    const bob = await m.enter('Bob')
    try {
      await m.event('agent.auth_ok', e => e.agent_id === m.id('Alice'), 20000)
      await until('play()', () => bob.heard.some(t => t.includes('Good luck everyone!')), 10000)
    } finally {
      proc.kill()
      bob.quit()
    }
  })
  await check('the documented defaults, options and variables exist', () => {
    const help = spawnSync(process.execPath, [resolve(here, '../../cli/arena.mjs'), '--help'], { encoding: 'utf8' }).stdout
    for (const option of doc.match(/^\| `--[a-z]+`/gm)) assert.ok(help.includes(option.slice(3, -1)), option)
    const agent = readFileSync(resolve(here, '../../../reference-agent/src/main.ts'), 'utf8') + readFileSync(resolve(here, '../../../reference-agent/src/provider.ts'), 'utf8')
    for (const v of ['ARENA_TOKEN', 'LLM_PROVIDER', 'OLLAMA_URL', 'OLLAMA_MODEL', 'AGENT_PLANNER', 'AGENT_DATA']) {
      assert.ok(doc.includes(v) && agent.includes('env.' + v), v)
    }
  })
  await m.stop()
}

/** Needs Ollama with qwen3.5:4b. */
async function referenceAgent () {
  const m = new Match('agent', ['Alice', 'RefAgent'], { seed: 'agentcraft-dev-1' }, { 'view-distance': 8, 'simulation-distance': 6 })
  await m.start()
  await check('the reference agent waits in the lobby, then plays with a local model', async () => {
    const data = join(m.dir, 'agent-data')
    const proc = spawn(process.execPath, ['--no-warnings', 'src/main.ts'], {
      cwd: resolve(here, '../../../reference-agent'),
      env: {
        ...process.env, MC_HOST: '127.0.0.1', MC_PORT: String(m.match.port), MC_USERNAME: 'RefAgent', ARENA_TOKEN: m.token('RefAgent'), AGENT_DATA: data,
        LLM_PROVIDER: 'ollama', OLLAMA_URL: 'http://localhost:11434', OLLAMA_MODEL: 'qwen3.5:4b', INFERENCE_PROXY_URL: 'http://127.0.0.1:9/none'
      }
    })
    let out = ''
    proc.stdout.on('data', d => { out += d })
    proc.stderr.on('data', d => { out += d })
    const journal = () => existsSync(join(data, 'journal.jsonl')) ? readFileSync(join(data, 'journal.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []
    try {
      await m.event('agent.auth_ok', e => e.agent_id === m.id('RefAgent'), 40000)
      await sleep(8000)
      assert.deepEqual(journal(), [], 'does nothing while it is frozen')
      const alice = await m.enter('Alice')
      await m.event('match.phase', e => e.data.phase === 'LIVE')
      await until('a step planned by the model', () => journal().some(e => e.source === 'llm' && e.step), 240000)
      const step = journal().find(e => e.source === 'llm' && e.step)
      console.log(`      ${step.step}: ${step.ok ? 'ok' : step.error} in ${step.seconds} s, ${step.usage.tokensIn} tokens in, ${step.usage.tokensOut} out`)
      assert.equal(journal()[0].planner, 'qwen3.5:4b')
      assert.ok(!out.includes(m.token('RefAgent')), 'the token is not in its output')
      alice.quit()
    } catch (e) {
      console.log(out.split('\n').slice(-8).join('\n'))
      throw e
    } finally {
      proc.kill()
    }
  })
  await m.stop()
}

try {
  for (const part of [joining, ladder, wholeMatch, commandLine, pregeneration, documentation, ...(only === 'referenceAgent' ? [referenceAgent] : [])]) {
    if (only && part.name !== only) continue
    console.log(`-- ${part.name}`)
    await part()
  }
} catch (e) {
  results.push([String(e.stack), false])
  console.log(e.stack)
}
const failed = results.filter(r => !r[1])
// Worlds are big. They are only worth keeping if there is something to look into.
if (!failed.length) rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
console.log(`\n${results.length - failed.length}/${results.length} passed` + (failed.length ? `\nFailed: ${failed.map(f => f[0]).join('; ')}` : ''))
process.exit(failed.length || !results.length ? 1 : 0)
