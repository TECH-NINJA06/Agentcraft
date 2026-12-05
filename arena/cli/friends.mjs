// Friends matches: creating one, running it, and its results. No dependencies.
import { createHash, randomBytes } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findJava, launch, pin, prepare } from '../minecraft/server/server.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const plugins = resolve(here, '../minecraft/plugins')
const scorer = resolve(here, '../scoring/score.py')

export const MAX_AGENTS = 8
/** What friends mode means. `arena friends init` starts from these. */
export const DEFAULTS = {
  mode: 'friends',
  online_mode: false,
  anti_cheat: false,
  max_agents: MAX_AGENTS,
  duration_minutes: 240,
  auth_timeout_seconds: 15,
  difficulty: 'hard',
  port: 25565,
  bind: '127.0.0.1',
  pregen: { overworld: 1500, nether: 300 },
  cameras: 2 // agents that can be watched at once with arena/spectator; 0 turns the camera off
}
export const MAX_CAMERAS = 4

/** A mistake by whoever typed the command. Shown without a stack trace. */
export class UserError extends Error {}

const sha256 = text => createHash('sha256').update(text).digest('hex')
export const newToken = () => randomBytes(20).toString('hex')

// ---- match config ----------------------------------------------------------------------------------

/**
 * Addresses that cannot be reached from the internet: this machine, private networks, and the range
 * Tailscale uses. Anything else, including "all interfaces", would expose an offline-mode server.
 */
export function isPrivateAddress (ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!m) return false
  const [a, b, c, d] = m.slice(1).map(Number)
  if ([a, b, c, d].some(n => n > 255)) return false
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
}

export function checkMatch (match) {
  const fail = why => { throw new UserError(why) }
  if (match.mode !== 'friends') fail('this match is not in friends mode')
  if (match.online_mode !== false) fail('friends mode needs online_mode false')
  if (!isPrivateAddress(match.bind)) fail(`will not listen on ${match.bind}: use 127.0.0.1 or your Tailscale, ZeroTier or LAN address. This server trusts usernames and must never be public.`)
  if (!Number.isInteger(match.port) || match.port < 1024 || match.port > 65535) fail('port must be 1024 to 65535')
  if (!(match.duration_minutes > 0 && match.duration_minutes <= 24 * 60)) fail('duration must be between 0 and 24 hours')
  if (!['easy', 'normal', 'hard'].includes(match.difficulty)) fail('difficulty must be easy, normal or hard')
  if (!(match.max_agents >= 1 && match.max_agents <= MAX_AGENTS)) fail(`max_agents must be 1 to ${MAX_AGENTS}`)
  for (const r of [match.pregen?.overworld, match.pregen?.nether]) {
    if (!Number.isInteger(r) || r < 0 || r > 10000) fail('pre-generation radius must be 0 to 10000 blocks')
  }
  const cameras = match.cameras ?? 0
  if (!Number.isInteger(cameras) || cameras < 0 || cameras > MAX_CAMERAS) fail(`cameras must be 0 to ${MAX_CAMERAS}`)
  if (cameras > 0 && !/^[0-9a-f]{40}$/.test(match.camera_token ?? '')) fail('the camera token is not valid')
  const agents = match.agents ?? []
  if (agents.length < 1 || agents.length > match.max_agents) fail(`a friends match has 1 to ${match.max_agents} agents, not ${agents.length}`)
  const names = new Set()
  const tokens = new Set()
  for (const a of agents) {
    if (!/^[A-Za-z0-9_]{3,16}$/.test(a.mc_username)) fail(`"${a.mc_username}" is not a Minecraft name: 3 to 16 letters, digits or underscores`)
    if (names.has(a.mc_username.toLowerCase())) fail(`two agents are called ${a.mc_username}`)
    if (cameraNames(match).some(n => n.toLowerCase() === a.mc_username.toLowerCase())) fail(`${a.mc_username} is a camera's name`)
    names.add(a.mc_username.toLowerCase())
    if (!/^[0-9a-f]{40}$/.test(a.token) || tokens.has(a.token)) fail(`the token of ${a.mc_username} is not valid`)
    tokens.add(a.token)
  }
  return match
}

/** The accounts arena/spectator watches agents with: in spectator mode, invisible, never in the log. */
export function cameraNames (match) {
  const n = match.camera_token ? (match.cameras ?? 0) : 0
  return Array.from({ length: n }, (_, i) => `cam${match.camera_token.slice(0, 8)}${i}`)
}

export function createMatch (names, options = {}) {
  const seed = options.seed ?? String(randomBytes(8).readBigInt64BE())
  const match = { ...DEFAULTS, ...options, seed: undefined }
  return checkMatch({
    ...match,
    camera_token: match.cameras > 0 ? newToken() : undefined,
    match_id: 'm_friends_' + randomBytes(5).toString('hex'),
    version: pin.minecraft,
    created: new Date().toISOString(),
    seed,
    seed_hash: sha256(seed), // can be shown to the players beforehand, the seed itself only afterwards
    agents: names.map(name => ({ agent_id: 'a_' + name.toLowerCase(), mc_username: name, token: newToken() }))
  })
}

export function joinCard (match, agent) {
  const lines = [
    `Agent     ${agent.mc_username}`,
    `Host      ${match.host ?? match.bind}`,
    `Port      ${match.port}`,
    `Version   ${match.version}`,
    `Token     ${agent.token}`,
    '',
    'Join with auth: offline, then say in chat within',
    `${match.auth_timeout_seconds} seconds:  !auth <token>`,
    'Keep the token to yourself.'
  ]
  const w = Math.max(...lines.map(l => l.length))
  return ['+' + '-'.repeat(w + 2) + '+', ...lines.map(l => `| ${l.padEnd(w)} |`), '+' + '-'.repeat(w + 2) + '+'].join('\n')
}

export const paths = dir => ({
  config: join(dir, 'match.json'),
  camera: join(dir, 'camera.json'),
  server: join(dir, 'server'),
  control: join(dir, 'server', 'control'),
  pregenDone: join(dir, 'server', 'pregen.done'),
  running: join(dir, 'server.pid'),
  results: join(dir, 'results.json'),
  log: (match) => join(dir, 'server', 'arena-logs', match.match_id + '.jsonl')
})

export function loadMatch (dir) {
  const file = paths(dir).config
  if (!existsSync(file)) throw new UserError(`no match in ${dir}. Create one with: arena friends init --agents <names>`)
  return checkMatch(JSON.parse(readFileSync(file, 'utf8')))
}

/** Renames over an existing file. Windows refuses for a moment while someone else has that file open. */
function replace (from, to) {
  for (let i = 0; ; i++) {
    try {
      return renameSync(from, to)
    } catch (e) {
      if (i >= 50 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
  }
}

/** Writes a file that holds tokens or is read by someone else: complete or not at all. */
function writeWhole (file, text) {
  mkdirSync(dirname(file), { recursive: true })
  const mine = `${file}.${process.pid}.tmp`
  writeFileSync(mine, text, { mode: 0o600 })
  replace(mine, file)
}

export function saveMatch (dir, match) {
  writeWhole(paths(dir).config, JSON.stringify(match, null, 2) + '\n')
}

// ---- server ------------------------------------------------------------------------------------------

/** The plugin's own config. It gets hashes of the tokens, never the tokens. */
export function pluginConfig (match) {
  return {
    match_id: match.match_id,
    log_dir: 'arena-logs',
    mode: 'friends',
    friends: {
      max_agents: match.max_agents,
      duration_minutes: match.duration_minutes,
      auth_timeout_seconds: match.auth_timeout_seconds,
      anti_cheat: match.anti_cheat
    },
    agents: match.agents.map(a => ({ agent_id: a.agent_id, mc_username: a.mc_username, token_sha256: sha256(a.token) })),
    ...(cameraNames(match).length ? { observers: { names: cameraNames(match), token_sha256: sha256(match.camera_token) } } : {})
  }
}

/** @param inContainer the container listens everywhere inside; Compose decides where that is published. */
export async function writeServer (dir, match, { acceptEula, inContainer = false, properties = {} }) {
  const p = paths(dir)
  await prepare({
    dir: p.server,
    port: match.port,
    acceptEula,
    matchId: match.match_id,
    agents: match.agents.map(a => ({ agent_id: a.agent_id, mc_username: a.mc_username })),
    whitelistOnly: cameraNames(match),
    properties: {
      'server-ip': inContainer ? '' : match.bind,
      'online-mode': match.online_mode,
      'level-seed': match.seed,
      difficulty: match.difficulty,
      'max-players': match.max_agents + cameraNames(match).length,
      'enforce-secure-profile': false,
      'allow-flight': !match.anti_cheat, // vanilla's only movement check; a frozen player can be in mid-air
      'hide-online-players': true,
      'enable-status': true,
      motd: 'Minecraft AI Arena - friends match',
      ...properties
    }
  })
  writeWhole(join(p.server, 'plugins/ArenaReferee/config.yml'), JSON.stringify(pluginConfig(match), null, 2))
  // For the camera (arena/spectator, with ARENA_CAM_FILES pointing here). It holds the camera token.
  if (cameraNames(match).length) {
    writeWhole(p.camera, JSON.stringify({
      match_id: match.match_id,
      host: match.bind,
      port: match.port,
      version: match.version,
      names: cameraNames(match),
      token: match.camera_token,
      agents: match.agents.map(a => ({ agent_id: a.agent_id, mc_username: a.mc_username })),
      log: resolve(p.log(match)) // the camera's HUD reads inventory and health from it
    }, null, 2) + '\n')
  } else {
    rmSync(p.camera, { force: true })
  }
}

/** Generates the world in a server of its own, with only the pre-generation plugin. */
export async function pregenerate (dir, match, { log = console.log } = {}) {
  const p = paths(dir)
  if (existsSync(p.pregenDone)) return false
  if (!match.pregen.overworld && !match.pregen.nether) return false
  const jar = join(plugins, 'arena-pregen/build/libs/arena-pregen.jar')
  if (!existsSync(jar)) throw new UserError(`${jar} is missing. Run "gradlew build" in ${plugins} first.`)
  const only = join(p.server, 'pregen-plugins')
  mkdirSync(only, { recursive: true })
  copyFileSync(jar, join(only, 'arena-pregen.jar'))
  log(`Generating the world: ${match.pregen.overworld} blocks around spawn, ${match.pregen.nether} in the Nether. This happens once.`)
  const proc = spawn(findJava(), ['-Xms1G', '-Xmx3G',
    `-Darena.pregen.overworld=${match.pregen.overworld}`, `-Darena.pregen.nether=${match.pregen.nether}`, '-Darena.pregen.marker=pregen.done',
    // On this machine only, and the plugin refuses everyone: without the referee a name would be enough to get in.
    '-jar', 'paper.jar', '--nogui', '--host', '127.0.0.1', '--plugins', 'pregen-plugins'], { cwd: p.server, stdio: ['ignore', 'pipe', 'inherit'] })
  let rest = ''
  proc.stdout.on('data', chunk => {
    const lines = (rest + chunk).split(/\r?\n/)
    rest = lines.pop()
    for (const l of lines) if (l.includes('PREGEN')) log('  ' + l.slice(l.indexOf('PREGEN') + 7))
  })
  await new Promise(resolve => proc.on('exit', resolve))
  rmSync(only, { recursive: true, force: true })
  if (!existsSync(p.pregenDone)) throw new UserError('the world could not be generated, see server/logs/latest.log')
  return true
}

export function alive (pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}

export function runningPid (dir) {
  const file = paths(dir).running
  const pid = existsSync(file) ? Number(readFileSync(file, 'utf8')) || 0 : 0
  return pid && alive(pid) ? pid : 0
}

/** Asks the plugin, through the file system, to start or stop the match. */
export function control (dir, what) {
  const c = paths(dir).control
  mkdirSync(c, { recursive: true })
  writeFileSync(join(c, what), '')
}

export function python () {
  for (const p of [process.env.ARENA_PYTHON, 'python3', 'python'].filter(Boolean)) {
    const r = spawnSync(p, ['--version'], { encoding: 'utf8' })
    if (!r.error && r.status === 0 && /Python 3/.test(r.stdout + r.stderr)) return p
  }
  throw new UserError('Python 3 is needed for the results. Set ARENA_PYTHON to its executable.')
}

/** Ranks the match from its log, prints the table and writes results.json. */
export function results (dir, match, { log = console.log } = {}) {
  const p = paths(dir)
  const file = p.log(match)
  if (!existsSync(file)) throw new UserError('this match has not been played yet')
  // "arena friends stop" and the match itself may both be doing this, so each writes a file of its own.
  const mine = `${p.results}.${process.pid}.tmp`
  const r = spawnSync(python(), [scorer, file, '--out', mine], { encoding: 'utf8' })
  if (r.error) throw r.error
  if (!existsSync(mine)) throw new Error(r.stderr)
  const out = JSON.parse(readFileSync(mine, 'utf8'))
  // The seed was secret until now. With the hash from before the match, anyone can check it.
  if (out.ended_by) Object.assign(out, { seed: match.seed, seed_hash: match.seed_hash })
  writeFileSync(mine, JSON.stringify(out, null, 2) + '\n')
  replace(mine, p.results)
  log(r.stdout.trim().split(/\r?\n/).filter(l => !l.startsWith('Written to ')).join('\n'))
  if (out.ended_by) log(`Seed ${match.seed}`)
  log(`Written to ${p.results}`)
  return out
}

/** Runs the match in the foreground until it ends. Resolves with the results. */
export async function play (dir, match, { acceptEula, inContainer = false, properties, log = console.log, onServer } = {}) {
  const p = paths(dir)
  if (runningPid(dir)) throw new UserError('this match is already running')
  await writeServer(dir, match, { acceptEula, inContainer, properties })
  await pregenerate(dir, match, { log })
  const server = launch(p.server, ['pipe', 'pipe', 'inherit'])
  // Process ids inside a container mean nothing outside it.
  writeFileSync(p.running, inContainer ? 'container' : String(server.pid))
  onServer?.(server)
  let resumed = false
  let rest = ''
  server.stdout.on('data', chunk => {
    const lines = (rest + chunk).split(/\r?\n/)
    rest = lines.pop()
    for (const l of lines) {
      const i = l.indexOf('[ArenaReferee] ')
      if (i >= 0) log('  ' + l.slice(i + 15))
      if (l.includes('phase LIVE')) resumed = true
      if (l.includes('Done (')) {
        log(`Server is up on ${match.host ?? match.bind}:${match.port}. ` +
          (resumed ? 'The match carries on.' : `The match starts when all ${match.agents.length} agents have joined.`))
      }
      if (/ERROR\]: .*(Referee cannot start|EVENT LOG FAILED)/.test(l)) log(l)
    }
  })
  const code = await new Promise(resolve => server.on('exit', resolve))
  rmSync(p.running, { force: true })
  if (finished(dir, match)) rmSync(p.camera, { force: true }) // nothing left to watch
  if (code !== 0 && code !== null) log(`The server exited with code ${code}. Run the same command again to carry on.`)
  return existsSync(p.log(match)) ? results(dir, match, { log }) : null
}

/** True if the match was played to its end. */
export function finished (dir, match) {
  const file = paths(dir).log(match)
  return existsSync(file) && readFileSync(file, 'utf8').includes('"type":"match.phase","agent_id":null,"data":{"phase":"ENDED"')
}

export { root }
