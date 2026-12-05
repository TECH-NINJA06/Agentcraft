'use strict'
// The browser viewer (prismarine-viewer 1.33) knows blocks up to Minecraft 1.21.4, the arena runs a newer
// version. Block state ids differ between the two, so chunks and block updates are translated here, on the
// way to the browser: same block and properties where 1.21.4 has them, a look-alike where it does not.

const mcData = require('minecraft-data')

const VIEWER_VERSION = '1.21.4'

/** Blocks added after 1.21.4, drawn as something the viewer has. Properties that exist on both are kept. */
const LOOK_ALIKES = [
  [/^(.*)_shelf$/, m => `${m[1]}_planks`],
  [/^copper_torch$/, () => 'torch'],
  [/^copper_wall_torch$/, () => 'wall_torch'],
  [/copper_bars$/, () => 'iron_bars'],
  [/(^iron|copper)_chain$/, () => 'chain'],
  [/copper_lantern$/, () => 'lantern'],
  [/copper_chest$/, () => 'chest'],
  [/lightning_rod$/, () => 'lightning_rod'],
  [/^(bush|firefly_bush)$/, () => 'fern'],
  [/^(short|tall)_dry_grass$/, () => 'dead_bush'],
  [/^wildflowers$/, () => 'pink_petals'],
  [/^cactus_flower$/, () => 'pink_tulip']
]

function stateValues (s) {
  if (s.values) return s.values.map(String)
  if (s.type === 'bool') return ['true', 'false']
  return Array.from({ length: s.num_values }, (_, i) => String(i))
}

/** {property: value} of a state id. The last property varies fastest, as in Minecraft. */
function decode (block, stateId) {
  let off = stateId - block.minStateId
  const props = {}
  const states = block.states || []
  for (let i = states.length - 1; i >= 0; i--) {
    const values = stateValues(states[i])
    props[states[i].name] = values[off % values.length]
    off = Math.floor(off / values.length)
  }
  return props
}

/** The state id of block with these properties; any it lacks take the block's default value. */
function encode (block, props) {
  const defaults = decode(block, block.defaultState ?? block.minStateId)
  let off = 0
  for (const s of block.states || []) {
    const values = stateValues(s)
    let i = values.indexOf(props[s.name])
    if (i < 0) i = values.indexOf(defaults[s.name])
    off = off * values.length + Math.max(0, i)
  }
  return block.minStateId + off
}

function lookAlike (name, props) {
  if (name === 'creaking_heart') {
    // 1.21.5 replaced "active" with a three-way state.
    return ['creaking_heart', { ...props, active: props.creaking_heart_state === 'awake' ? 'true' : 'false' }]
  }
  for (const [re, to] of LOOK_ALIKES) {
    const m = name.match(re)
    if (m) return [to(m), props]
  }
  return ['air', {}]
}

/** A table from the server's state ids to the viewer's. */
function buildStateMap (serverVersion, viewerVersion = VIEWER_VERSION) {
  const from = mcData(serverVersion)
  const to = mcData(viewerVersion)
  if (!from || !to) throw new Error(`minecraft-data has no ${!from ? serverVersion : viewerVersion}`)
  const size = Math.max(...from.blocksArray.map(b => b.maxStateId)) + 1
  const map = new Uint32Array(size)
  const air = to.blocksByName.air.defaultState
  map.fill(air)
  let kept = 0
  let substituted = 0
  for (const block of from.blocksArray) {
    for (let id = block.minStateId; id <= block.maxStateId; id++) {
      const props = decode(block, id)
      let target = to.blocksByName[block.name]
      let targetProps = props
      if (target && block.name !== 'creaking_heart') {
        kept++
      } else {
        const [name, p] = lookAlike(block.name, props)
        target = to.blocksByName[name]
        targetProps = p
        substituted++
      }
      map[id] = target ? encode(target, targetProps) : air
    }
  }
  return { map, kept, substituted, identity: serverVersion === viewerVersion }
}

function mapContainer (json, map, BitArray) {
  const c = JSON.parse(json)
  if (c.type === 'single') {
    c.value = map[c.value] ?? 0
  } else if (c.type === 'indirect') {
    c.palette = c.palette.map(id => map[id] ?? 0)
  } else if (c.type === 'direct') {
    // Rare: a section with too many different blocks for a palette; every entry is a global id.
    // prismarine-chunk cannot read a direct container back from JSON (its constructor drops the data,
    // so the section comes out as air), so it goes to the browser as a palette container instead.
    const src = BitArray.fromJson(c.data)
    const palette = []
    const slot = new Map()
    const values = new Array(src.capacity)
    for (let i = 0; i < src.capacity; i++) {
      const v = map[src.get(i)] ?? 0
      let k = slot.get(v)
      if (k === undefined) {
        k = palette.length
        palette.push(v)
        slot.set(v, k)
      }
      values[i] = k
    }
    const out = new BitArray({ bitsPerValue: Math.max(4, Math.ceil(Math.log2(palette.length))), capacity: src.capacity })
    for (let i = 0; i < src.capacity; i++) out.set(i, values[i])
    return JSON.stringify({ type: 'indirect', palette, maxBits: 8, maxBitsPerBlock: 15, data: out.toJson() })
  }
  return JSON.stringify(c)
}

let BitArrayClass = null
function bitArray () {
  if (!BitArrayClass) BitArrayClass = require('prismarine-chunk/src/pc/common/BitArrayNoSpan')
  return BitArrayClass
}

/** A chunk column as prismarine-chunk's toJson() gives it (1.18+ format), with the viewer's state ids. */
function translateColumn (columnJson, map) {
  const col = JSON.parse(columnJson)
  col.sections = col.sections.map(sectionJson => {
    if (sectionJson === null) return null
    const section = JSON.parse(sectionJson)
    section.data = mapContainer(section.data, map, bitArray())
    return JSON.stringify(section)
  })
  return JSON.stringify(col)
}

module.exports = { VIEWER_VERSION, buildStateMap, translateColumn, decode, encode }
