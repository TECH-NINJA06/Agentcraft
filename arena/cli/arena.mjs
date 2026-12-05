#!/usr/bin/env node
// The arena command line.  arena friends init|start|stop|results
import { spawn } from 'node:child_process'
import { existsSync, renameSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  DEFAULTS, UserError, control, createMatch, finished, joinCard, loadMatch, paths, play, pregenerate, results, root, runningPid, saveMatch, writeServer
} from './friends.mjs'

const HELP = `arena friends init --agents <name,name,...> [options]   create a match and print the join cards
    --host <name>         what friends connect to, e.g. your Tailscale name (default: the bind address)
    --bind <address>      address to listen on (default ${DEFAULTS.bind}, use your Tailscale or ZeroTier address)
    --port <n>            default ${DEFAULTS.port}
    --hours <n>           time limit (default ${DEFAULTS.duration_minutes / 60})
    --difficulty <d>      easy, normal or hard (default ${DEFAULTS.difficulty})
    --seed <text>         default random
    --radius <blocks>     pre-generated area (default ${DEFAULTS.pregen.overworld}, 0 for none)
    --cameras <n>         agents that can be watched at once with arena/spectator (default ${DEFAULTS.cameras}, 0 for none)
    --force               set an existing match aside and make a new one
arena friends start --accept-eula [--docker]   run the match; carries on if it was interrupted
arena friends start --now                      start a waiting match without the missing agents
arena friends stop                             end the running match and rank it
arena friends results                          print the results again
arena friends cards                            print the join cards again

All commands take --dir <folder> (default friends-match).
--accept-eula means that you have read and agree to https://aka.ms/MinecraftEULA`

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    agents: { type: 'string' },
    host: { type: 'string' },
    bind: { type: 'string' },
    port: { type: 'string' },
    hours: { type: 'string' },
    difficulty: { type: 'string' },
    seed: { type: 'string' },
    radius: { type: 'string' },
    cameras: { type: 'string' },
    dir: { type: 'string' },
    force: { type: 'boolean' },
    now: { type: 'boolean' },
    docker: { type: 'boolean' },
    'accept-eula': { type: 'boolean' },
    'pregen-only': { type: 'boolean' },
    help: { type: 'boolean', short: 'h' }
  }
})
const dir = resolve(o.dir ?? process.env.ARENA_MATCH_DIR ?? join(root, 'friends-match'))
const inContainer = process.env.ARENA_CONTAINER === '1'
const acceptEula = o['accept-eula'] || (inContainer && process.env.ACCEPT_EULA === 'true')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const number = (name, text) => {
  const n = Number(text)
  if (text.trim() === '' || !Number.isFinite(n)) throw new UserError(`--${name} must be a number, not "${text}"`)
  return n
}

/** Runs docker compose and resolves with its exit code. */
function compose (...args) {
  const match = loadMatch(dir)
  return new Promise((resolve, reject) => {
    const p = spawn('docker', ['compose', '--profile', 'friends', ...args], {
      cwd: root,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: { ...process.env, ARENA_BIND: match.bind, ARENA_PORT: String(match.port), ARENA_MATCH_HOST_DIR: dir, ACCEPT_EULA: String(!!o['accept-eula']) }
    })
    p.on('error', () => reject(new UserError('docker was not found. Install Docker, or leave out --docker.')))
    p.on('exit', code => resolve(code ?? 1))
  })
}

async function playInDocker () {
  if (!o['accept-eula']) throw new UserError('Read https://aka.ms/MinecraftEULA, then pass --accept-eula if you agree to it.')
  // Ctrl-C reaches docker as well, which stops the container and lets the server save. Wait for that.
  process.on('SIGINT', () => {})
  // Two steps rather than one "up": compose cannot tell the end of the generation from the end of the match.
  for (const step of [
    ['build'],
    ['run', '--rm', '-T', 'friends-pregen'],
    ['up', '--no-deps', '--no-log-prefix', '--abort-on-container-exit', '--exit-code-from', 'friends-server', 'friends-server']
  ]) {
    const code = await compose(...step)
    if (code !== 0) return code
  }
  return 0
}

const commands = {
  init () {
    const names = (o.agents ?? '').split(',').map(s => s.trim()).filter(Boolean)
    if (!names.length) throw new UserError('which agents? e.g. --agents Alice,Bob')
    const old = paths(dir).config
    if (existsSync(old)) {
      if (!o.force) throw new UserError(`there already is a match in ${dir}. --force sets it aside and makes a new one.`)
      if (runningPid(dir)) throw new UserError('that match is running, stop it first')
      const aside = `${dir}-${new Date().toISOString().replace(/[:.]/g, '-')}`
      renameSync(dir, aside)
      console.log(`The previous match is now in ${aside}`)
    }
    const radius = o.radius === undefined ? DEFAULTS.pregen.overworld : number('radius', o.radius)
    const match = createMatch(names, {
      ...(o.bind ? { bind: o.bind } : {}),
      ...(o.host ? { host: o.host } : {}),
      ...(o.port ? { port: number('port', o.port) } : {}),
      ...(o.hours ? { duration_minutes: number('hours', o.hours) * 60 } : {}),
      ...(o.difficulty ? { difficulty: o.difficulty } : {}),
      ...(o.seed ? { seed: o.seed } : {}),
      ...(o.cameras !== undefined ? { cameras: number('cameras', o.cameras) } : {}),
      pregen: { overworld: radius, nether: Math.min(radius, Math.round(radius / 5)) }
    })
    saveMatch(dir, match)
    console.log(`Match ${match.match_id}, ${match.agents.length} agents, ${match.duration_minutes / 60} hours, ${match.difficulty}.`)
    console.log(`Seed hash ${match.seed_hash} (the seed itself is shown with the results)\n`)
    commands.cards()
    if (match.bind === '127.0.0.1') console.log('\nOnly this computer can join. For friends elsewhere, use --bind with your Tailscale or ZeroTier address.')
    if (match.cameras > 0) {
      console.log(`\nTo watch an agent: in arena/spectator set ARENA_CAM_FILES=${resolve(paths(dir).camera)} and an empty ARENA_PUBLIC_API,`)
      console.log(`run npm start, then open http://127.0.0.1:8004/cam/${match.match_id}/<agent id>/third/ (or /first/).`)
    }
    console.log('\nNext: arena friends start --accept-eula')
    return 0
  },

  cards () {
    const match = loadMatch(dir)
    for (const a of match.agents) console.log(joinCard(match, a) + '\n')
    return 0
  },

  async start () {
    const match = loadMatch(dir)
    if (o.now) {
      if (!runningPid(dir) && !o.docker) throw new UserError('no match is running')
      control(dir, 'start')
      console.log('Starting with whoever is there.')
      return 0
    }
    if (finished(dir, match)) throw new UserError('this match is over. See "arena friends results", or make a new one with "arena friends init --force".')
    if (o.docker) return playInDocker()
    if (o['pregen-only']) {
      await writeServer(dir, match, { acceptEula, inContainer })
      await pregenerate(dir, match)
      return 0
    }
    // Ctrl-C reaches the server too. It saves the world and exits; the match can be resumed.
    process.on('SIGINT', () => console.log('\nStopping the server. The match can be resumed with the same command.'))
    let server
    process.on('SIGTERM', () => server?.kill('SIGTERM')) // how a container is stopped: save, and resume another day
    await play(dir, match, { acceptEula, inContainer, onServer: s => { server = s } })
    return 0
  },

  async stop () {
    const match = loadMatch(dir)
    if (o.docker) {
      control(dir, 'stop')
      console.log('Asked the match to end.')
      return 0
    }
    if (!runningPid(dir)) throw new UserError('no match is running')
    control(dir, 'stop')
    for (let i = 0; i < 120 && runningPid(dir); i++) await sleep(500)
    if (runningPid(dir)) throw new UserError('the server did not stop within a minute')
    results(dir, match)
    return 0
  },

  results () {
    results(dir, loadMatch(dir))
    return 0
  }
}

try {
  const [area, command] = positionals
  if (o.help || !area) {
    console.log(HELP)
    process.exit(o.help ? 0 : 2)
  }
  if (area !== 'friends' || !Object.hasOwn(commands, command ?? '')) throw new UserError(`unknown command: ${positionals.join(' ')}\n\n${HELP}`)
  process.exitCode = await commands[command]()
} catch (e) {
  console.error(e instanceof UserError || /MinecraftEULA|is missing\. Run/.test(e.message) ? e.message : e)
  process.exitCode = 1
}
