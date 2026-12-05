'use strict'
// node test_translate.js : the server's chunks, translated, read back as the viewer's version.
const assert = require('assert')
const { Vec3 } = require('vec3')
const { buildStateMap, translateColumn, VIEWER_VERSION } = require('./translate')

const SERVER = process.env.ARENA_MC_VERSION || '1.21.11'
const ServerChunk = require('prismarine-chunk')(SERVER)
const ServerBlock = require('prismarine-block')(SERVER)
const ViewerChunk = require('prismarine-chunk')(VIEWER_VERSION)
const ViewerBlock = require('prismarine-block')(VIEWER_VERSION)

let failures = 0
function test (name, fn) {
  try {
    fn()
    console.log('PASS ' + name)
  } catch (e) {
    failures++
    console.log('FAIL ' + name + ': ' + e.message)
  }
}

const t0 = Date.now()
const { map, kept, substituted } = buildStateMap(SERVER)
console.log(`state map ${SERVER} -> ${VIEWER_VERSION}: ${map.length} states, ${kept} kept, ${substituted} substituted, ${Date.now() - t0} ms`)

function viewerBlock (name, props) {
  return ViewerBlock.fromStateId(map[ServerBlock.fromProperties(name, props).stateId], 0)
}

test('same block, same properties', () => {
  for (const [name, props] of [
    ['stone', {}],
    ['oak_stairs', { facing: 'east', half: 'top', shape: 'outer_left', waterlogged: false }],
    ['redstone_wire', { east: 'up', north: 'side', south: 'none', west: 'none', power: 7 }],
    ['wheat', { age: 5 }],
    ['chest', { facing: 'west', type: 'left', waterlogged: true }],
    ['water', { level: 0 }],
    ['grass_block', { snowy: false }]
  ]) {
    const b = viewerBlock(name, props)
    assert.strictEqual(b.name, name)
    const got = b.getProperties()
    for (const [k, v] of Object.entries(props)) assert.strictEqual(String(got[k]), String(v), `${name}.${k}`)
  }
})

test('newer blocks are drawn as a look-alike', () => {
  const chest = viewerBlock('weathered_copper_chest', { facing: 'south', type: 'single', waterlogged: false })
  assert.strictEqual(chest.name, 'chest')
  assert.strictEqual(chest.getProperties().facing, 'south')
  assert.strictEqual(viewerBlock('oak_shelf', {}).name, 'oak_planks')
  assert.strictEqual(viewerBlock('copper_wall_torch', { facing: 'east' }).getProperties().facing, 'east')
  assert.strictEqual(viewerBlock('iron_chain', { axis: 'x', waterlogged: false }).name, 'chain')
  assert.strictEqual(viewerBlock('leaf_litter', {}).name, 'air')
  const heart = viewerBlock('creaking_heart', { axis: 'y', creaking_heart_state: 'awake', natural: true })
  assert.strictEqual(heart.name, 'creaking_heart')
  assert.strictEqual(String(heart.getProperties().active), 'true')
})

test('every server state maps to a real viewer state', () => {
  const max = Math.max(...require('minecraft-data')(VIEWER_VERSION).blocksArray.map(b => b.maxStateId))
  for (let i = 0; i < map.length; i++) assert.ok(map[i] <= max, `state ${i} -> ${map[i]}`)
})

test('a chunk column survives translation, single, palette and direct sections', () => {
  const col = new ServerChunk({ minY: -64, worldHeight: 384 })
  const placed = []
  const put = (pos, name, props = {}) => {
    const stateId = ServerBlock.fromProperties(name, props).stateId
    col.setBlockStateId(pos, stateId)
    placed.push([pos, name, props])
  }
  // section y 0..15: a handful of blocks (palette)
  put(new Vec3(1, 2, 3), 'oak_stairs', { facing: 'north', half: 'bottom', shape: 'straight', waterlogged: false })
  put(new Vec3(4, 5, 6), 'copper_chest', { facing: 'east', type: 'single', waterlogged: false })
  put(new Vec3(7, 8, 9), 'diamond_ore')
  // section y 64..79: hundreds of different states (direct)
  const many = require('minecraft-data')(SERVER).blocksArray.filter(b => b.name.endsWith('_stairs')).slice(0, 20)
  let i = 0
  for (const b of many) {
    for (let s = b.minStateId; s <= b.maxStateId && i < 16 * 16 * 16; s++, i++) {
      const pos = new Vec3(i % 16, 64 + Math.floor(i / 256), Math.floor(i / 16) % 16)
      col.setBlockStateId(pos, s)
      if (i % 97 === 0) placed.push([pos, b.name, null, s])
    }
  }
  const json = col.toJson()
  const directSections = JSON.parse(json).sections.filter(s => s && JSON.parse(JSON.parse(s).data).type === 'direct').length
  assert.ok(directSections >= 1, 'the test needs a direct section')

  const out = ViewerChunk.fromJson(translateColumn(json, map))
  for (const [pos, name, props, serverState] of placed) {
    const b = out.getBlock(pos)
    const expected = name === 'copper_chest' ? 'chest' : name
    assert.strictEqual(b.name, expected, `${name} at ${pos}`)
    if (props) {
      for (const [k, v] of Object.entries(props)) assert.strictEqual(String(b.getProperties()[k]), String(v), `${name}.${k}`)
    }
    if (serverState !== undefined) {
      const sp = ServerBlock.fromStateId(serverState, 0).getProperties()
      assert.deepStrictEqual(b.getProperties(), sp, `${name} properties`)
    }
  }
  assert.strictEqual(out.getBlock(new Vec3(0, 30, 0)).name, 'air')
})

test('translation is quick enough for a stream of chunks', () => {
  const col = new ServerChunk({ minY: -64, worldHeight: 384 })
  for (let y = -64; y < 64; y++) for (let x = 0; x < 16; x += 3) col.setBlockStateId(new Vec3(x, y, x), 1 + ((x + y) & 15))
  const json = col.toJson()
  const t = Date.now()
  for (let k = 0; k < 50; k++) translateColumn(json, map)
  const per = (Date.now() - t) / 50
  console.log(`  ${per.toFixed(2)} ms per column`)
  assert.ok(per < 20)
})

console.log(failures ? `${failures} FAILED` : 'ALL PASS')
process.exit(failures ? 1 : 0)
