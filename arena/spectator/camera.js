'use strict'
// Agent camera: watch one agent of a running match from its own eyes (first person) or from behind
// (third person), in the browser.
//
//   node camera.js        (ARENA_CAM_PORT, default 8004)
//   http://127.0.0.1:8004/cam/<match_id>/<agent_id>/first/
//   http://127.0.0.1:8004/cam/<match_id>/<agent_id>/third/
//
// For each agent being watched the service logs in one observer account, which the referee keeps
// invisible, in spectator mode and next to that agent (CameraObservers.java). Everything the browser
// sees is what the server sends that observer. The orchestrator creates the accounts for Open matches
// only and writes them to .run/matches/<match>/camera.json; a live Sealed match has no camera.

const fs = require('fs')
const http = require('http')
const path = require('path')
const compression = require('compression')
const engineio = require('engine.io')
const express = require('express')
const mineflayer = require('mineflayer')
const { Server } = require('socket.io')
const { Vec3 } = require('vec3')
const { WorldView } = require('prismarine-viewer/viewer/lib/worldView')
const { VIEWER_VERSION, buildStateMap, translateColumn } = require('./translate')

const HOST = process.env.ARENA_CAM_HOST || '127.0.0.1'
const PORT = Number(process.env.ARENA_CAM_PORT || 8004)
const RUNS_DIR = process.env.ARENA_RUNS_DIR || path.resolve(__dirname, '..', '..', '.run', 'matches')
// Asked before a camera starts; it must say the camera is available. Empty: camera.json alone decides
// (local tests without the platform).
const PUBLIC_API = process.env.ARENA_PUBLIC_API ?? 'http://127.0.0.1:8000'
const MAX_TOTAL = Number(process.env.ARENA_CAM_MAX_TOTAL || 8)
const VIEW_DISTANCE = Number(process.env.ARENA_CAM_VIEW_DISTANCE || 5) // chunks drawn around the agent
const IDLE_MS = Number(process.env.ARENA_CAM_IDLE_SECONDS || 60) * 1000
const FRAME_MS = 50
const ID = /^[A-Za-z0-9_-]{1,80}$/
const MODES = new Set(['first', 'third'])
const VIEWER_PUBLIC = path.join(path.dirname(require.resolve('prismarine-viewer/package.json')), 'public')
const PAGE = fs.readFileSync(path.join(__dirname, 'watch.html'), 'utf8')

const log = (...a) => console.log(new Date().toISOString(), '[cam]', ...a)

// ---- who may watch what -----------------------------------------------------------------------------

// Friends matches keep camera.json next to their match.json; list those files here (path.delimiter apart).
const EXTRA_FILES = (process.env.ARENA_CAM_FILES || '').split(path.delimiter).filter(Boolean)

function readJson (file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function readCameraFile (matchId) {
  for (const file of EXTRA_FILES) {
    const info = readJson(file)
    if (info?.match_id === matchId) return info
  }
  return readJson(path.join(RUNS_DIR, matchId, 'camera.json'))
}

const apiCache = new Map() // match -> {at, ok, reason}
async function apiAllows (matchId) {
  if (!PUBLIC_API) return { ok: true }
  const hit = apiCache.get(matchId)
  if (hit && Date.now() - hit.at < 10_000) return hit
  let result
  try {
    const r = await fetch(`${PUBLIC_API}/v1/matches/${encodeURIComponent(matchId)}/camera`, { signal: AbortSignal.timeout(5000) })
    const body = r.ok ? await r.json() : null
    result = body?.available ? { ok: true } : { ok: false, reason: body?.reason || `api ${r.status}` }
  } catch (e) {
    result = { ok: false, reason: 'the platform API is not reachable' }
  }
  apiCache.set(matchId, { ...result, at: Date.now() })
  return result
}

/** Why this agent cannot be watched, or null if it can. */
async function refusal (matchId, agentId) {
  if (!ID.test(matchId) || !ID.test(agentId)) return 'unknown match or agent'
  const info = readCameraFile(matchId)
  if (!info) return 'the camera is off for this match (not running, over, or Sealed)'
  if (!info.agents.some(a => a.agent_id === agentId)) return 'no such agent in this match'
  const api = await apiAllows(matchId)
  if (!api.ok) return api.reason === 'sealed' ? 'the camera is off for live Sealed matches' : `the camera is off (${api.reason})`
  return null
}

// ---- cameras ----------------------------------------------------------------------------------------

const stateMaps = new Map() // server version -> state id table
function stateMapFor (version) {
  if (version === VIEWER_VERSION) return null
  if (!stateMaps.has(version)) stateMaps.set(version, buildStateMap(version).map)
  return stateMaps.get(version)
}

const cameras = new Map() // "match/agent" -> Camera

class Camera {
  constructor (matchId, agentId, info, account) {
    this.key = `${matchId}/${agentId}`
    this.matchId = matchId
    this.agentId = agentId
    this.account = account
    this.targetName = info.agents.find(a => a.agent_id === agentId).mc_username
    this.map = stateMapFor(info.version)
    this.viewers = new Set()
    this.state = 'connecting'
    this.detail = ''
    this.closed = false
    this.idleSince = Date.now()
    this.bot = mineflayer.createBot({
      host: info.host,
      port: info.port,
      username: account,
      version: info.version,
      auth: 'offline',
      physicsEnabled: false, // the referee moves it; it never moves itself
      viewDistance: VIEW_DISTANCE + 1,
      hideErrors: true
    })
    // What the HUD shows: inventory, health, food and level from the referee's log; the held item and
    // armour live from what the observer sees of the agent.
    this.logPath = info.log || path.join(RUNS_DIR, matchId, 'server', 'arena-logs', `${matchId}.jsonl`)
    this.logOffset = null
    this.logRest = ''
    this.vitals = { health: null, food: null, xp_level: null, dead: false }
    this.inventory = new Array(41).fill(null) // Bukkit slots: 0-8 hotbar, 9-35 main, 36-39 armour, 40 off hand
    this.logTimer = setInterval(() => this.readLog(), 500)
    this.bot.once('spawn', () => this.bot.chat(`!cam ${info.token} ${agentId}`))
    this.bot.on('kicked', reason => { this.detail = typeof reason === 'string' ? reason : JSON.stringify(reason) })
    this.bot.on('error', e => { this.detail = e.message })
    this.bot.on('end', () => this.close(this.detail || 'disconnected'))
    // A new dimension: mineflayer starts a new world, so every viewer starts over.
    this.bot._client.on('respawn', () => setImmediate(() => this.viewers.forEach(v => v.reset())))
    this.timer = setInterval(() => this.frame(), FRAME_MS)
    log(`${this.key}: camera ${account} -> ${this.targetName}`)
  }

  target () {
    const p = this.bot.players?.[this.targetName]
    return p?.entity && p.entity.position ? p.entity : null
  }

  frame () {
    if (this.closed) return
    if (!this.bot.entity) {
      this.state = 'connecting'
      return
    }
    const t = this.target()
    this.state = t ? 'watching' : 'waiting'
    if (t) this.viewers.forEach(v => v.frame(t))
    if (this.viewers.size === 0 && Date.now() - this.idleSince > IDLE_MS) this.close('nobody watching')
  }

  /** New lines of the match log: the agent's latest inventory and vitals. */
  readLog () {
    let fd
    try {
      const size = fs.statSync(this.logPath).size
      if (this.logOffset === null) {
        // Start near the end: the newest inventory and telemetry are what matter.
        this.logOffset = Math.max(0, size - 8 * 1024 * 1024)
        this.logRest = this.logOffset > 0 ? null : '' // null: skip the first, partial line
      }
      if (size < this.logOffset) this.logOffset = 0 // a new log
      if (size === this.logOffset) return
      const len = Math.min(size - this.logOffset, 4 * 1024 * 1024)
      const buf = Buffer.alloc(len)
      fd = fs.openSync(this.logPath, 'r')
      fs.readSync(fd, buf, 0, len, this.logOffset)
      this.logOffset += len
      let text = buf.toString('utf8')
      if (this.logRest === null) {
        const nl = text.indexOf('\n')
        text = nl >= 0 ? text.slice(nl + 1) : ''
        this.logRest = ''
      }
      const lines = (this.logRest + text).split('\n')
      this.logRest = lines.pop()
      for (const line of lines) {
        if (!line.includes(this.agentId)) continue
        let e
        try { e = JSON.parse(line) } catch { continue }
        if (e.agent_id !== this.agentId) continue
        if (e.type === 'agent.inventory') {
          const inv = new Array(41).fill(null)
          for (const it of e.data.items || []) if (it.slot >= 0 && it.slot < 41) inv[it.slot] = { name: it.item, count: it.n }
          this.inventory = inv
        } else if (e.type === 'agent.telemetry') {
          this.vitals = { health: e.data.health, food: e.data.food, xp_level: e.data.xp_level, dead: !!e.data.dead }
        }
      }
    } catch {
      // no log yet, or it moved: try again next time
    } finally {
      if (fd !== undefined) fs.closeSync(fd)
    }
  }

  hud () {
    const t = this.target()
    const eq = t?.equipment || []
    const item = it => (it && it.name && it.name !== 'air' ? { name: it.name, count: it.count ?? 1 } : null)
    const inv = this.inventory
    const held = item(eq[0])
    // the hotbar slot in hand is not sent to other players: the first one holding the held item
    let selected = held ? inv.slice(0, 9).findIndex(s => s && s.name === held.name) : inv.slice(0, 9).findIndex(s => !s)
    if (selected < 0) selected = 0
    return {
      player: this.targetName,
      ...this.vitals,
      held,
      selected,
      offhand: item(eq[1]) || inv[40],
      armor: {
        helmet: item(eq[5]) || inv[39],
        chestplate: item(eq[4]) || inv[38],
        leggings: item(eq[3]) || inv[37],
        boots: item(eq[2]) || inv[36],
      },
      inventory: inv,
    }
  }

  translate (columnJson) {
    return this.map ? translateColumn(columnJson, this.map) : columnJson
  }

  mapState (stateId) {
    return this.map ? (this.map[stateId] ?? 0) : stateId
  }

  add (viewer) {
    this.viewers.add(viewer)
  }

  remove (viewer) {
    this.viewers.delete(viewer)
    if (this.viewers.size === 0) this.idleSince = Date.now()
  }

  close (why) {
    if (this.closed) return
    this.closed = true
    this.state = 'ended'
    this.detail = why
    clearInterval(this.timer)
    clearInterval(this.logTimer)
    for (const v of this.viewers) v.socket.disconnect(true)
    this.viewers.clear()
    try { this.bot.quit() } catch {}
    if (cameras.get(this.key) === this) cameras.delete(this.key)
    log(`${this.key}: closed (${why})`)
  }
}

function freeAccount (matchId, info) {
  const busy = new Set([...cameras.values()].filter(c => c.matchId === matchId).map(c => c.account))
  return info.names.find(n => !busy.has(n)) || null
}

async function cameraFor (matchId, agentId) {
  const existing = cameras.get(`${matchId}/${agentId}`)
  if (existing && !existing.closed) return { camera: existing }
  const why = await refusal(matchId, agentId)
  if (why) return { error: why }
  const info = readCameraFile(matchId)
  const again = cameras.get(`${matchId}/${agentId}`) // another viewer may have started it meanwhile
  if (again && !again.closed) return { camera: again }
  const account = freeAccount(matchId, info)
  if (!account || cameras.size >= MAX_TOTAL) return { error: 'every camera is in use, try again in a minute' }
  const camera = new Camera(matchId, agentId, info, account)
  cameras.set(camera.key, camera)
  return { camera }
}

// ---- one browser ------------------------------------------------------------------------------------

// The viewer has models for the entities of 1.16. Newer ones are drawn as a look-alike, or as a plain box
// (an end crystal, say, still matters); dropped items and invisible helpers are left out.
const VIEWER_ENTITIES = new Set(Object.keys(require('prismarine-viewer/viewer/lib/entity/entities.json')))
const ENTITY_LOOK_ALIKES = {
  glow_squid: 'squid', bogged: 'skeleton', parched: 'skeleton', camel: 'horse', camel_husk: 'horse', goat: 'sheep',
  happy_ghast: 'ghast', zombie_nautilus: 'drowned', breeze: 'blaze', armadillo: 'rabbit', frog: 'slime',
  // the viewer has these, but their models fail to build
  piglin: 'zombie', piglin_brute: 'zombie', zombified_piglin: 'zombie', pillager: 'vindicator', witch: 'villager', vex: 'bat'
}
const ENTITIES_LEFT_OUT = new Set([
  'item', 'marker', 'interaction', 'text_display', 'block_display', 'item_display', 'area_effect_cloud',
  'lightning_bolt', 'item_frame', 'glow_item_frame', 'painting', 'experience_orb', 'leash_knot'
])
function viewerEntityName (name) {
  if (!name) return name
  if (ENTITIES_LEFT_OUT.has(name)) return null
  if (name in ENTITY_LOOK_ALIKES) return ENTITY_LOOK_ALIKES[name]
  return VIEWER_ENTITIES.has(name) ? name : undefined // undefined: drawn as a box
}

const PLAYER_EYES = 1.62
const VIEWER_EYES = 1.6 // the viewer adds this to the position it is given
const BEHIND = 4.5
const ABOVE = 1.4

class Viewer {
  constructor (camera, socket, mode) {
    this.camera = camera
    this.socket = socket
    this.mode = mode
    this.view = null
    this.sentEntities = new Set()
    this.leftOut = new Set()
    this.last = ''
    const self = this
    // What the viewer library sends goes through here: chunks and block changes in the browser's block
    // ids, and in first person the agent's own body left out.
    this.emitter = {
      on: (event, fn) => socket.on(event, fn),
      emit: (event, data) => {
        if (event === 'loadChunk') {
          socket.emit('loadChunk', { x: data.x, z: data.z, chunk: camera.translate(data.chunk) })
        } else if (event === 'blockUpdate') {
          socket.emit('blockUpdate', { pos: data.pos, stateId: camera.mapState(data.stateId) })
        } else if (event === 'entity') {
          if (self.mode === 'first' && self.targetId === data.id && !data.delete) return
          if (data.delete) {
            self.leftOut.delete(data.id)
            self.sentEntities.delete(data.id)
            return socket.emit('entity', data)
          }
          if ('name' in data) {
            const name = viewerEntityName(data.name)
            if (name === null) return self.leftOut.add(data.id)
            data = { ...data, name }
          } else if (self.leftOut.has(data.id)) {
            return // a move of something not drawn: the viewer would make a box for it
          }
          self.sentEntities.add(data.id)
          socket.emit('entity', data)
        } else {
          socket.emit(event, data)
        }
      }
    }
    socket.emit('version', VIEWER_VERSION)
  }

  frame (t) {
    const bot = this.camera.bot
    if (!this.view) {
      this.targetId = t.id
      this.view = new WorldView(bot.world, VIEW_DISTANCE, t.position, this.emitter)
      this.view.init(t.position).catch(() => {})
      this.view.listenToBot(bot)
    } else {
      this.view.updatePosition(t.position).catch(() => {})
    }
    if (this.targetId !== t.id) {
      // The agent died and came back as a new entity.
      if (this.mode === 'first') this.socket.emit('entity', { id: t.id, delete: true })
      this.targetId = t.id
    }
    const yaw = t.headYaw ?? t.yaw
    let pos, pitch
    if (this.mode === 'first') {
      pos = new Vec3(t.position.x, t.position.y + PLAYER_EYES - VIEWER_EYES, t.position.z)
      pitch = t.pitch
    } else {
      // Behind and a little above, looking at the agent's head; closer if a wall is in the way.
      const head = t.position.offset(0, PLAYER_EYES, 0)
      const back = new Vec3(Math.sin(yaw), ABOVE / BEHIND, Math.cos(yaw)).normalize()
      let dist = Math.hypot(BEHIND, ABOVE)
      try {
        const hit = bot.world.raycast(head, back, dist)
        if (hit?.intersect) dist = Math.max(0.8, head.distanceTo(hit.intersect) - 0.3)
      } catch {}
      const eye = head.plus(back.scaled(dist))
      pos = new Vec3(eye.x, eye.y - VIEWER_EYES, eye.z)
      pitch = -Math.asin(back.y)
    }
    const key = `${pos.x.toFixed(2)},${pos.y.toFixed(2)},${pos.z.toFixed(2)},${yaw.toFixed(3)},${pitch.toFixed(3)}`
    if (key === this.last) return
    this.last = key
    this.socket.emit('position', { pos: { x: pos.x, y: pos.y, z: pos.z }, yaw, pitch, addMesh: false })
  }

  /** The agent changed dimension: what the browser has is from the old one. */
  reset () {
    if (!this.view) return
    this.view.removeListenersFromBot(this.camera.bot)
    for (const key of Object.keys(this.view.loadedChunks)) {
      const [x, z] = key.split(',').map(Number)
      this.socket.emit('unloadChunk', { x, z })
    }
    for (const id of this.sentEntities) this.socket.emit('entity', { id, delete: true })
    this.sentEntities.clear()
    this.leftOut.clear()
    this.view = null
    this.last = ''
  }

  close () {
    if (this.view) this.view.removeListenersFromBot(this.camera.bot)
    this.view = null
    this.camera.remove(this)
  }
}

// ---- http -------------------------------------------------------------------------------------------

const app = express()
app.disable('x-powered-by')
app.set('strict routing', true) // /cam/.../first and /cam/.../first/ are different routes
app.use(compression())
app.get('/healthz', (req, res) => res.json({ ok: true, cameras: cameras.size }))
// The viewer's page script draws chunk sections from y 0 to 255 only, the world height before 1.18;
// worlds now go from -64 to 319, and agents spend a lot of time down there mining. It is served with the
// two section loops widened. (The chunk worker already reads 1.18+ columns whole.)
const VIEWER_SCRIPT = (() => {
  const src = fs.readFileSync(path.join(VIEWER_PUBLIC, 'index.js'), 'utf8')
  let patched = 0
  const out = src.replace(/for\(let (\w)=0;\1<256;\1\+=16\)/g, (m, v) => { patched++; return `for(let ${v}=-64;${v}<320;${v}+=16)` })
  if (patched !== 2) log(`viewer script: expected 2 section loops, found ${patched}; deep and high blocks may not show`)
  return out
})()
app.get('/viewer/index.js', (req, res) => {
  res.set('Cache-Control', 'public, max-age=86400').type('application/javascript').send(VIEWER_SCRIPT)
})
// The chunk worker finds a section as sections[y / 16], so section 0 is y 0; since 1.18 it is y -64, and
// everything below y 0 was thrown away. It is served with the lookups counted from the column's minY.
const VIEWER_WORKER = (() => {
  const src = fs.readFileSync(path.join(VIEWER_PUBLIC, 'worker.js'), 'utf8')
  let patched = 0
  let out = src.replace(/(\w)\.sections\[Math\.floor\((\w)\/16\)\]/g, (m, c, y) => {
    patched++
    return `${c}.sections[Math.floor((${y}-(${c}.minY||0))/16)]`
  })
  // It also leaves out every face next to a block below y 0 (meant as the bottom of the world).
  out = out.replace(/(\w)\.position\.y<0\)continue/g, (m, n) => { patched++; return `${n}.position.y<-64)continue` })
  if (patched !== 4) log(`viewer worker: expected 4 height checks, found ${patched}; blocks below y 0 may not show`)
  return out
})()
app.get('/viewer/worker.js', (req, res) => {
  res.set('Cache-Control', 'public, max-age=86400').type('application/javascript').send(VIEWER_WORKER)
})
// The rest of the viewer (three.js, textures, the chunk worker) is the same for every camera, so the
// browser caches it once.
app.use('/viewer', express.static(VIEWER_PUBLIC, { maxAge: '7d', index: false }))

function camParams (req, res) {
  const { matchId, agentId, mode } = req.params
  if (!ID.test(matchId) || !ID.test(agentId) || !MODES.has(mode)) {
    res.status(404).json({ error: 'not found' })
    return null
  }
  return { matchId, agentId, mode }
}

app.get('/cam/:matchId/:agentId/:mode', (req, res) => {
  if (camParams(req, res)) res.redirect(301, req.path + '/')
})
app.get('/cam/:matchId/:agentId/:mode/', (req, res) => {
  if (!camParams(req, res)) return
  res.set('Cache-Control', 'no-cache').type('html').send(PAGE)
})
app.get('/cam/:matchId/:agentId/:mode/status', async (req, res) => {
  const p = camParams(req, res)
  if (!p) return
  res.set('Cache-Control', 'no-store')
  const camera = cameras.get(`${p.matchId}/${p.agentId}`)
  if (camera && !camera.closed) {
    return res.json({
      state: camera.state,
      agent: p.agentId,
      player: camera.targetName,
      dimension: camera.bot.game?.dimension ?? null,
      viewers: camera.viewers.size
    })
  }
  const why = await refusal(p.matchId, p.agentId)
  res.json(why ? { state: 'unavailable', agent: p.agentId, detail: why } : { state: 'idle', agent: p.agentId })
})

app.get('/cam/:matchId/:agentId/:mode/hud', (req, res) => {
  const p = camParams(req, res)
  if (!p) return
  res.set('Cache-Control', 'no-store')
  const camera = cameras.get(`${p.matchId}/${p.agentId}`)
  if (!camera || camera.closed) return res.status(404).json({ error: 'no camera' })
  res.json(camera.hud())
})

// Item icons for the HUD: the item sprite, or a face of the block for block items.
const TEXTURES = path.join(VIEWER_PUBLIC, 'textures', '1.21.4')
const iconCache = new Map()
function iconFile (name) {
  if (!/^[a-z0-9_]{1,64}$/.test(name)) return null
  if (iconCache.has(name)) return iconCache.get(name)
  const tries = [`items/${name}.png`, `blocks/${name}.png`, `blocks/${name}_front.png`, `blocks/${name}_side.png`,
    `blocks/${name}_top.png`, `blocks/${name.replace(/_(slab|stairs|wall|fence|fence_gate|pressure_plate|button)$/, '')}.png`,
    `blocks/${name.replace(/_(slab|stairs|wall|fence|fence_gate|pressure_plate|button)$/, '')}_planks.png`]
  const hit = tries.map(t => path.join(TEXTURES, t)).find(f => fs.existsSync(f)) || null
  iconCache.set(name, hit)
  return hit
}
app.get('/icon/:name.png', (req, res) => {
  const f = iconFile(req.params.name)
  if (!f) return res.status(404).end()
  res.set('Cache-Control', 'public, max-age=86400').sendFile(f)
})
app.use('/hud', express.static(path.join(TEXTURES, 'gui', 'sprites', 'hud'), { maxAge: '7d' }))
app.get('/hud-inventory.png', (req, res) =>
  res.set('Cache-Control', 'public, max-age=86400').sendFile(path.join(TEXTURES, 'gui', 'container', 'inventory.png')))

// socket.io lives under each camera's own path (/cam/<match>/<agent>/<mode>/socket.io/), which is where
// the viewer's page looks for it; the path is turned into query parameters for one engine.
const CAM_SOCKET = /^\/cam\/([^/?]+)\/([^/?]+)\/([^/?]+)\/socket\.io\/?(\?.*)?$/
function routeSocket (req) {
  const m = req.url.match(CAM_SOCKET)
  if (!m) return false
  try {
    const q = new URLSearchParams((m[4] || '?').slice(1))
    q.set('cam_match', decodeURIComponent(m[1]))
    q.set('cam_agent', decodeURIComponent(m[2]))
    q.set('cam_mode', decodeURIComponent(m[3]))
    req.url = '/socket.io/?' + q.toString()
    return true
  } catch {
    return false // a malformed escape: not a camera
  }
}

const engine = new engineio.Server({ path: '/socket.io', maxHttpBufferSize: 1e5, pingInterval: 20000 })
const io = new Server({ serveClient: false })
io.bind(engine)

io.on('connection', async socket => {
  const q = socket.handshake.query
  const matchId = String(q.cam_match || '')
  const agentId = String(q.cam_agent || '')
  const mode = String(q.cam_mode || '')
  if (!MODES.has(mode)) return socket.disconnect(true)
  const { camera, error } = await cameraFor(matchId, agentId)
  if (error || !socket.connected) {
    socket.disconnect(true)
    return
  }
  const viewer = new Viewer(camera, socket, mode)
  camera.add(viewer)
  socket.on('disconnect', () => viewer.close())
})

const server = http.createServer((req, res) => {
  if (routeSocket(req)) engine.handleRequest(req, res)
  else app(req, res)
})
server.on('upgrade', (req, socket, head) => {
  if (routeSocket(req)) engine.handleUpgrade(req, socket, head)
  else socket.destroy()
})

// A match that ended or lost its camera file closes its cameras.
setInterval(() => {
  for (const c of cameras.values()) {
    if (!readCameraFile(c.matchId)) c.close('the match is over')
  }
}, 15_000).unref()

server.listen(PORT, HOST, () => log(`agent camera on http://${HOST}:${PORT}/cam/<match>/<agent>/<first|third>/ (runs: ${RUNS_DIR})`))

function shutdown () {
  for (const c of [...cameras.values()]) c.close('camera service stopping')
  server.close()
  setTimeout(() => process.exit(0), 500).unref()
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
