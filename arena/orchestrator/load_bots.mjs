// Load-test bots: N players in one Node process, each heading out in its own direction like agents
// exploring apart, which is what strains Paper's main thread. No goals and no language model.
//
//   node load_bots.mjs HOST PORT COUNT PREFIX MODULES_FROM [STAGGER_MS]
//
// MODULES_FROM is a package.json whose node_modules has mineflayer (reference-agent/package.json).
// Prints one JSON line of counters every 10 seconds.
import { createRequire } from 'node:module'

const [host, port, count, prefix, modulesFrom, staggerMs = '1500'] = process.argv.slice(2)
const mineflayer = createRequire(modulesFrom)('mineflayer')
const n = Number(count)
const stats = { joined: 0, online: 0, reconnects: 0, kicked: 0, errors: 0, deaths: 0 }
let stopping = false

function start (i, rejoin = false) {
  const username = `${prefix}${i + 1}`
  const bot = mineflayer.createBot({ host, port: Number(port), username, auth: 'offline', version: '1.21.11', hideErrors: true })
  const heading = (i / n) * 2 * Math.PI
  let last = null
  let stuck = 0
  let timer = null
  let spawned = false

  bot.once('spawn', () => {
    spawned = true
    stats.online++
    if (rejoin) stats.reconnects++
    else stats.joined++
    timer = setInterval(() => {
      if (!bot.entity) return
      const pos = bot.entity.position
      stuck = last && pos.distanceTo(last) < 0.5 ? stuck + 1 : 0
      last = pos.clone()
      // Blocked for a few seconds: try a different way round for a moment.
      const yaw = heading + (stuck > 3 ? (Math.random() - 0.5) * Math.PI : 0)
      bot.look(yaw, 0, true).catch(() => {})
      bot.setControlState('forward', true)
      bot.setControlState('sprint', true)
      bot.setControlState('jump', true)
    }, 1000)
  })
  bot.on('death', () => { stats.deaths++ })
  bot.on('kicked', reason => {
    stats.kicked++
    console.log(JSON.stringify({ kicked: username, reason: typeof reason === 'string' ? reason : JSON.stringify(reason) }))
  })
  bot.on('error', () => { stats.errors++ })
  bot.on('end', () => {
    if (timer) clearInterval(timer)
    if (spawned) stats.online--
    // Agents come back after a disconnect; the referee allows it after 10 seconds.
    if (!stopping) setTimeout(() => start(i, true), 12000)
  })
}

for (let i = 0; i < n; i++) setTimeout(() => start(i), i * Number(staggerMs))
setInterval(() => console.log(JSON.stringify({ t: new Date().toISOString(), ...stats })), 10000)
process.on('SIGTERM', () => { stopping = true; process.exit(0) })
process.on('SIGINT', () => { stopping = true; process.exit(0) })
