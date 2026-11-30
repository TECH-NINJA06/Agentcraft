// Skill tests against the local dev server (dev/server.mjs). Usage: node test/stage.ts <name>...
import { rmSync } from 'node:fs'
import { Agent, Vec3, sleep } from '../src/agent.ts'
import { Memory } from '../src/memory.ts'
import { tests } from './cases.ts'

export async function sh (commands: string): Promise<string> {
  return (await fetch('http://127.0.0.1:25571', { method: 'POST', body: commands })).text()
}
const names = process.argv.slice(2)
let failed = 0
for (const [name, test] of Object.entries(tests).filter(([n]) => !names.length || names.includes(n))) {
  rmSync('.run/test-memory.json', { force: true })
  const a = new Agent({ host: '127.0.0.1', port: 25570, version: '1.21.11', username: 'TestBot', dataDir: '.run' }, new Memory('.run/test-memory.json'))
  const t = Date.now()
  try {
    await a.ready()
    await sh('clear TestBot\neffect clear TestBot\neffect give TestBot instant_health 1 10\neffect give TestBot saturation 3 10\ntime set 1000\ngamerule minecraft:spawn_mobs true')
    await sh('execute in minecraft:overworld run tp TestBot -101.5 71 -25.5')
    await sleep(2500)
    await a.arrived()
    await a.within(test.ms ?? 300000, () => test.run(a, sh))
    console.log(`PASS  ${name}  (${Math.round((Date.now() - t) / 1000)} s)`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}: ${(e as Error).stack?.split('\n').slice(0, 5).join('\n      ')}`)
    console.log('      inventory:', a.items().map(i => `${i.name}x${i.count}`).join(' '))
  }
  a.bot.quit()
  await sleep(1000)
}
process.exit(failed ? 1 : 0)
