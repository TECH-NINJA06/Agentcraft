// Puts the pinned Paper jar where server.mjs looks for it, so that the image needs no download at run time.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const server = resolve(dirname(fileURLToPath(import.meta.url)), '../../arena/minecraft/server')
const pin = JSON.parse(readFileSync(join(server, 'pin.json'), 'utf8'))
const res = await fetch(pin.paper.url, { headers: { 'user-agent': 'generic-client/1.0' } })
if (!res.ok) throw new Error(`Paper download failed: HTTP ${res.status}`)
const jar = Buffer.from(await res.arrayBuffer())
if (createHash('sha256').update(jar).digest('hex') !== pin.paper.sha256) throw new Error('Paper does not match the pinned SHA-256')
mkdirSync(join(server, '.cache'), { recursive: true })
writeFileSync(join(server, '.cache', `paper-${pin.minecraft}-${pin.paper.build}.jar`), jar)
