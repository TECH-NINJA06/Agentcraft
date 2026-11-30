// What the agent knows beyond its inventory: places, deaths and how well each skill has worked.
// Kept on disk, so a restarted agent carries on where it was.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export type Pos = { x: number, y: number, z: number }
export type Place = Pos & { dim: string }

export interface SkillRecord { ok: number, failed: number, lastError?: string }

export interface MemoryData {
  startedAt: string
  /** Named places: portal_overworld, portal_nether, spawner, fortress, stronghold, portal_room. */
  places: Record<string, Place>
  deaths: Array<Place & { at: number, cause: string }>
  skills: Record<string, SkillRecord>
  milestones: Record<string, string>
  /** Headings already explored, per dimension, so the agent does not walk in circles. */
  headings: Record<string, number>
  /** Eye of ender sightings: where it was thrown from and which way it flew. */
  eyes: Array<{ x: number, z: number, dx: number, dz: number }>
}

export class Memory {
  readonly data: MemoryData
  private readonly file: string

  constructor (file: string) {
    this.file = file
    const empty: MemoryData = {
      startedAt: new Date().toISOString(), places: {}, deaths: [], skills: {}, milestones: {}, headings: {}, eyes: []
    }
    let stored: Partial<MemoryData> = {}
    try {
      stored = JSON.parse(readFileSync(file, 'utf8'))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
    this.data = { ...empty, ...stored }
  }

  save (): void {
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileSync(this.file + '.tmp', JSON.stringify(this.data, null, 1))
    renameSync(this.file + '.tmp', this.file)
  }

  place (name: string): Place | undefined {
    return this.data.places[name]
  }

  remember (name: string, dim: string, p: Pos): void {
    this.data.places[name] = { dim, x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }
    this.save()
  }

  forget (name: string): void {
    delete this.data.places[name]
    this.save()
  }

  record (skill: string, error?: string): void {
    const r = this.data.skills[skill] ??= { ok: 0, failed: 0 }
    if (error === undefined) {
      r.ok++
      delete r.lastError
    } else {
      r.failed++
      r.lastError = error
    }
    this.save()
  }
}
