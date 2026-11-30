// Phase 2 gate: "Agent reaches the End solo on Easy".
//   node test/gate.mjs --accept-eula [--seed x] [--hours 12] [--planner llm|scripted] [--resume]
// Starts a fresh pinned server with the referee and no test plugin, lets the agent play, and judges the
// result from the referee's event log alone. No console command is sent until the run is over.
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { launch, prepare } from '../../arena/minecraft/server/server.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const arg = (name, fallback) => {
  const i = process.argv.indexOf('--' + name)
  return i < 0 ? fallback : process.argv[i + 1]
}
const resume = process.argv.includes('--resume')
const seed = arg('seed', String(Math.floor(Math.random() * 2 ** 48)))
const planner = arg('planner', 'llm')
const hours = Number(arg('hours', 12))
const port = 25580
const dir = resolve(here, '../.run/gate')
const data = join(dir, 'agent')
const log = join(dir, 'server/arena-logs/m_phase2.jsonl')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

if (!resume) rmSync(dir, { recursive: true, force: true })
mkdirSync(join(dir, 'server'), { recursive: true })
mkdirSync(data, { recursive: true })
/** The agent's code and dependencies. A run only counts if one version of the agent played all of it. */
function sourceHash () {
  const root = resolve(here, '..')
  const files = ['package-lock.json', ...readdirSync(join(root, 'src'), { recursive: true }).filter(f => f.endsWith('.ts')).map(f => join('src', f))].sort()
  const hash = createHash('sha256')
  for (const f of files) hash.update(f).update(readFileSync(join(root, f)))
  return hash.digest('hex')
}
if (!resume) writeFileSync(join(dir, 'run.json'), JSON.stringify({ seed, planner, source: sourceHash(), started: new Date().toISOString() }))
const run = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'))

/** Reads the whole log in order. It can be large, so it is streamed. */
async function facts () {
  const f = { joins: 0, agents: new Set(), worlds: {}, deaths: 0, violations: 0, resumed: 0, end: null, first: null, firstItems: null, last: null, kills: {} }
  if (!existsSync(log)) return f
  for await (const line of createInterface({ input: createReadStream(log) })) {
    let e
    try { e = JSON.parse(line) } catch { break } // the line being written right now
    f.first ??= e
    f.last = e
    if (e.type === 'log.resumed') f.resumed++
    if (e.type === 'rule.violation') f.violations++
    if (!e.agent_id) continue
    f.agents.add(e.agent_id)
    if (e.type === 'agent.join') f.joins++
    if (e.type === 'agent.death') f.deaths++
    if (e.type === 'agent.inventory') f.firstItems ??= e
    if (e.type === 'entity.kill') f.kills[e.data.victim] = (f.kills[e.data.victim] ?? 0) + 1
    if (e.type === 'agent.telemetry') {
      f.worlds[e.data.pos.world] ??= e
      if (e.data.pos.world === 'minecraft:the_end' && !e.data.dead) f.end ??= e
    }
  }
  return f
}

await prepare({
  dir: join(dir, 'server'),
  port,
  acceptEula: process.argv.includes('--accept-eula'),
  matchId: 'm_phase2',
  agents: [{ agent_id: 'a_reference', mc_username: 'RefAgent' }],
  properties: { difficulty: 'easy', 'level-seed': seed, 'view-distance': 10, 'simulation-distance': 8 }
})
const server = launch(join(dir, 'server'))
const serverOut = createWriteStream(join(dir, 'server.log'), { flags: 'a' })
let ready = false
server.stdout.on('data', d => { serverOut.write(d); if (String(d).includes('Done (')) ready = true })
server.stderr.pipe(serverOut)
while (!ready) {
  if (server.exitCode !== null) throw new Error('the server did not start, see server.log')
  await sleep(200)
}

let agent
let restarts = -1
function startAgent () {
  restarts++
  const out = createWriteStream(join(dir, 'agent.log'), { flags: 'a' })
  agent = spawn(process.execPath, ['--no-warnings', resolve(here, '../src/main.ts')], {
    env: { ...process.env, MC_PORT: String(port), MC_USERNAME: 'RefAgent', AGENT_DATA: data, AGENT_PLANNER: run.planner },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  agent.stdout.pipe(out)
  agent.stderr.pipe(out)
}
startAgent()

const deadline = Date.now() + hours * 3600000
let f = await facts()
while (!f.end && Date.now() < deadline && server.exitCode === null) {
  await sleep(15000)
  if (agent.exitCode !== null && restarts < 50) startAgent()
  f = await facts()
}
await sleep(3000)
agent.kill()
await sleep(2000)
if (server.exitCode === null) {
  server.stdin.write('stop\n')
  await Promise.race([new Promise(resolve => server.on('exit', resolve)), sleep(90000)])
}

f = await facts()
const verify = spawnSync('python', [resolve(here, '../../arena/scoring/verify_log.py'), log, log.replace('.jsonl', '.final.json')], { encoding: 'utf8' })
const checks = [
  ['the agent reached the End alive', !!f.end],
  ['it went through the Nether first', !!f.worlds['minecraft:the_nether'] && !!f.end && f.worlds['minecraft:the_nether'].seq < f.end.seq],
  ['it was alone', f.agents.size === 1],
  ['it started in the overworld', f.worlds['minecraft:overworld']?.seq < (f.worlds['minecraft:the_nether']?.seq ?? Infinity)],
  ['it started with nothing', f.firstItems?.data.items.length === 0],
  ['one version of the agent played the whole run', sourceHash() === run.source],
  ['no rule violations', f.violations === 0],
  ['the log verifies against its final hash', verify.status === 0]
]
const took = f.end ? (Date.parse(f.end.ts) - Date.parse(f.worlds['minecraft:overworld'].ts)) / 60000 : null
for (const [what, ok] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`)
console.log(`      ${verify.stdout.trim() || verify.stderr.trim()}`)
console.log(`      seed ${run.seed}, planner ${run.planner}, deaths ${f.deaths}, connections ${f.joins}, server resumes ${f.resumed}, agent restarts ${restarts}`)
if (took !== null) console.log(`      ${took.toFixed(1)} minutes from first telemetry to the End`)
process.exit(checks.every(c => c[1]) ? 0 : 1)
