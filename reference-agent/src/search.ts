// Block search. Mineflayer's own looks at every block in range, one by one: seven seconds for 176 blocks,
// during which the agent neither moves nor defends itself. This one skips every 16x16x16 section whose
// palette lacks the block, which for anything rare is nearly all of them.
import type { Bot } from 'mineflayer'
import { Vec3 } from 'vec3'

interface Section { min: number, x: number, y: number, z: number, data: any }

const axis = (p: number, from: number): number => Math.max(0, from - p, p - (from + 15))

/** Nearest first. `accept` is only asked about blocks that could still make the list. */
export function search (bot: Bot, ids: number[], from: Vec3, radius: number, count: number, accept: (p: Vec3) => boolean): Vec3[] {
  const states = new Set<number>()
  for (const id of ids) {
    const b = bot.registry.blocks[id]!
    for (let s = b.minStateId!; s <= b.maxStateId!; s++) states.add(s)
  }
  const sections: Section[] = []
  for (const { chunkX, chunkZ, column } of (bot.world as any).getColumns()) {
    const x = Number(chunkX) * 16
    const z = Number(chunkZ) * 16
    const flat = Math.hypot(axis(from.x, x), axis(from.z, z))
    if (flat > radius) continue
    column.sections.forEach((s: any, i: number) => {
      const data = s?.data
      if (!data) return
      if (data.palette ? !data.palette.some((v: number) => states.has(v)) : data.value !== undefined && !states.has(data.value)) return
      const y = column.minY + i * 16
      const min = Math.hypot(flat, axis(from.y, y))
      if (min <= radius) sections.push({ min, x, y, z, data })
    })
  }
  sections.sort((a, b) => a.min - b.min)

  const found: Array<{ d: number, p: Vec3 }> = []
  const worst = (): number => found.length < count ? radius : found[found.length - 1]!.d
  for (const s of sections) {
    if (s.min > worst()) break
    const here: Array<{ d: number, p: Vec3 }> = []
    for (let i = 0; i < 4096; i++) {
      const state = s.data.value ?? s.data.get(i)
      if (!states.has(state)) continue
      const p = new Vec3(s.x + (i & 15), s.y + (i >> 8), s.z + ((i >> 4) & 15))
      const d = p.distanceTo(from)
      if (d <= worst()) here.push({ d, p })
    }
    here.sort((a, b) => a.d - b.d)
    for (const h of here) {
      if (h.d > worst()) break
      if (!accept(h.p)) continue
      let i = found.length
      while (i > 0 && found[i - 1]!.d > h.d) i--
      found.splice(i, 0, h)
      if (found.length > count) found.pop()
    }
  }
  return found.map(f => f.p)
}
