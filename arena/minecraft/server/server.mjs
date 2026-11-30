// Builds a server folder from pin.json and runs it. Private dev server: localhost only, offline mode.
//   node server.mjs --accept-eula        start the dev server (agents come from dev-agents.json)
import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const pin = JSON.parse(readFileSync(join(here, 'pin.json'), 'utf8'))
const plugins = resolve(here, '../plugins')

const sha256 = data => createHash('sha256').update(data).digest('hex')

async function paperJar () {
  const jar = join(here, '.cache', `paper-${pin.minecraft}-${pin.paper.build}.jar`)
  if (!existsSync(jar)) {
    mkdirSync(dirname(jar), { recursive: true })
    const res = await fetch(pin.paper.url, { headers: { 'user-agent': 'generic-client/1.0' } })
    if (!res.ok) throw new Error(`Paper download failed: HTTP ${res.status}`)
    writeFileSync(jar + '.part', Buffer.from(await res.arrayBuffer()))
    renameSync(jar + '.part', jar)
  }
  if (sha256(readFileSync(jar)) !== pin.paper.sha256) throw new Error(`${jar} does not match the pinned SHA-256`)
  return jar
}

export function findJava () {
  const candidates = [
    process.env.ARENA_JAVA,
    process.env.JAVA_HOME && join(process.env.JAVA_HOME, 'bin', 'java'),
    'C:/Program Files/Java/jdk-21/bin/java.exe',
    'java'
  ].filter(Boolean)
  for (const java of candidates) {
    try {
      const out = execFileSync(java, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      if (Number(/\b(\d+)(\.|\s)/.exec(out)?.[1]) === pin.java) return java
    } catch {}
  }
  throw new Error(`Java ${pin.java} not found. Set ARENA_JAVA to its java executable.`)
}

export function offlineUuid (name) {
  const h = createHash('md5').update('OfflinePlayer:' + name).digest()
  h[6] = (h[6] & 0x0f) | 0x30
  h[8] = (h[8] & 0x3f) | 0x80
  return h.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
}

/** agents: [{agent_id, mc_username}]. whitelistOnly: names let past the whitelist without being agents. */
export async function prepare ({ dir, port, agents, acceptEula, matchId = '', properties = {}, whitelistOnly = [], testkit = false }) {
  if (!acceptEula) throw new Error('Read https://aka.ms/MinecraftEULA, then pass --accept-eula if you agree to it.')
  mkdirSync(join(dir, 'plugins', 'ArenaReferee'), { recursive: true })
  const write = (name, text) => writeFileSync(join(dir, name), text)

  copyFileSync(await paperJar(), join(dir, 'paper.jar'))
  for (const p of testkit ? ['arena-referee', 'arena-testkit'] : ['arena-referee']) {
    const jar = join(plugins, p, 'build/libs', p + '.jar')
    if (!existsSync(jar)) throw new Error(`${jar} is missing. Run "gradlew build" in ${plugins} first.`)
    copyFileSync(jar, join(dir, 'plugins', p + '.jar'))
  }
  write('eula.txt', 'eula=true\n')
  write('ops.json', '[]\n')
  write('whitelist.json', JSON.stringify([...agents.map(a => a.mc_username), ...whitelistOnly]
    .map(name => ({ uuid: offlineUuid(name), name })), null, 2))
  write('bukkit.yml', 'settings:\n  connection-throttle: -1\n')
  write('server.properties', Object.entries({
    'server-ip': '127.0.0.1',
    'server-port': port,
    'online-mode': false, // allowed on a private dev server only (D2)
    gamemode: 'survival',
    'force-gamemode': true,
    difficulty: 'hard',
    pvp: true,
    'white-list': true,
    'enforce-whitelist': true,
    'enable-rcon': false,
    'enable-query': false,
    'enable-command-block': false,
    'op-permission-level': 1,
    'spawn-protection': 0,
    'max-players': 64,
    ...properties
  }).map(([k, v]) => `${k}=${v}`).join('\n') + '\n')
  // JSON is valid YAML
  write('plugins/ArenaReferee/config.yml', JSON.stringify({ match_id: matchId, log_dir: 'arena-logs', agents }, null, 2))
}

export function launch (dir, stdio = 'pipe') {
  return spawn(findJava(), ['-Xms1G', '-Xmx3G', '-jar', 'paper.jar', '--nogui'], { cwd: dir, stdio })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const dir = join(here, '.run')
    await prepare({
      dir,
      port: 25565,
      agents: JSON.parse(readFileSync(join(here, 'dev-agents.json'), 'utf8')),
      acceptEula: process.argv.includes('--accept-eula')
    })
    launch(dir, 'inherit').on('exit', code => process.exit(code ?? 1))
  } catch (e) {
    console.error(e.message)
    process.exit(1)
  }
}
