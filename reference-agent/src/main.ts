// Runs the agent until it reaches the End. Configured by the environment variables of the arena's
// container contract, plus AGENT_MODEL, AGENT_DATA and AGENT_PLANNER (llm or scripted).
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { authenticate } from './auth.ts'
import { Agent, Died, Disconnected, SkillError, sleep, type Config } from './agent.ts'
import { SKILLS, describe, reject, type Step } from './catalog.ts'
import { nextMilestone, reached, scripted, skip } from './goals.ts'
import { Memory } from './memory.ts'
import { Planner } from './planner.ts'
import { plannerConfig } from './provider.ts'

const env = process.env
const config: Config = {
  host: env.MC_HOST ?? '127.0.0.1',
  port: Number(env.MC_PORT ?? 25570),
  version: env.MC_VERSION ?? '1.21.11',
  username: env.MC_USERNAME ?? 'RefAgent',
  dataDir: env.AGENT_DATA ?? '.run/agent'
}
mkdirSync(config.dataDir, { recursive: true })
const memory = new Memory(join(config.dataDir, 'memory.json'))
const planner = env.AGENT_PLANNER === 'scripted'
  ? null
  : new Planner(plannerConfig(env))

/** One line per decision and outcome, so a run can be studied afterwards. */
function journal (entry: Record<string, unknown>): void {
  appendFileSync(join(config.dataDir, 'journal.jsonl'), JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n')
}

const recent: string[] = []
/** Consecutive failures of the model's plans. At two, the scripted path takes over for a while. */
let strikes = 0
let scriptedTurns = 0

function noteMilestones (a: Agent): void {
  for (const m of reached(a)) {
    if (memory.data.milestones[m]) continue
    memory.data.milestones[m] = new Date().toISOString()
    memory.save()
    a.log(`*** milestone: ${m}`)
    journal({ milestone: m })
  }
}

async function runStep (a: Agent, step: Step, source: string): Promise<boolean> {
  const skill = SKILLS[step.skill]!
  const t = Date.now()
  a.log(`${source}: ${describe(step)}`)
  let error: string | undefined
  try {
    await a.within(skill.minutes * 60000, () => skill.run(a, step))
  } catch (e) {
    if (e instanceof Disconnected) throw e
    error = e instanceof Died ? 'died' : (e as Error).message
    // Anything that is not one of ours is a bug: say where it came from, then carry on.
    if (!(e instanceof SkillError) && !(e instanceof Died)) console.log((e as Error).stack)
    if (e instanceof Died) await a.recoverFromDeath()
  }
  memory.record(step.skill, error)
  recent.push(`${describe(step)}: ${error ?? 'ok'}`)
  journal({ source, step: describe(step), seconds: Math.round((Date.now() - t) / 1000), ok: error === undefined, error, deaths: memory.data.deaths.length, usage: planner?.usage })
  if (error) a.log(`failed: ${error}`)
  noteMilestones(a)
  return error === undefined
}

async function live (a: Agent): Promise<void> {
  let failures = 0
  let repeats = 0
  let lastFailed = ''
  while (a.dim !== 'the_end') {
    try {
      a.check()
      await a.tend()
      await a.wearBest()
      await a.tidy()
    } catch (e) {
      if (e instanceof Disconnected) throw e
      if (e instanceof Died) await a.recoverFromDeath()
      continue
    }
    noteMilestones(a)
    const goal = nextMilestone(a)
    if (planner && scriptedTurns <= 0) {
      const plan = await planner.plan(a, goal, recent).catch(e => e instanceof Died || e instanceof Disconnected ? (e as Error).message : String(e))
      if (typeof plan === 'string') {
        a.log(`no plan: ${plan}`)
        journal({ source: 'llm', rejected: plan, goal })
        recent.push(`plan not accepted: ${plan}`)
        strikes++
      } else {
        let ok = true
        for (const step of plan) {
          if (reject(a, step) !== null) continue
          ok = await runStep(a, step, 'llm')
          if (!ok) break
        }
        strikes = ok ? 0 : strikes + 1
        failures = ok ? 0 : failures + 1
      }
      if (strikes >= 2) { strikes = 0; scriptedTurns = 3 }
    } else {
      scriptedTurns--
      const step = scripted(a, goal)
      const ok = await runStep(a, step, 'scripted')
      repeats = ok || describe(step) !== lastFailed ? 0 : repeats + 1
      lastFailed = ok ? '' : describe(step)
      if (repeats >= 2) { a.log(`leaving out ${lastFailed} for now`); skip(step); repeats = 0 }
      failures = ok ? 0 : failures + 1
    }
    // Going nowhere here: try somewhere else.
    if (failures >= 4) {
      failures = 0
      a.log('several failures in a row, moving on')
      await a.within(180000, () => a.explore(120)).catch(async e => {
        if (e instanceof Disconnected) throw e
        if (e instanceof Died) await a.recoverFromDeath()
      })
    }
    await sleep(50)
  }
}

for (let attempt = 0; ; attempt++) {
  const a = new Agent(config, memory)
  try {
    const admitted = authenticate(a.bot, env.ARENA_TOKEN)
    admitted.catch(() => {}) // reported below, once the agent itself is ready
    await a.ready()
    await admitted
    journal({ connected: true, planner: planner ? plannerConfig(env).model : 'scripted' })
    await live(a)
    a.log('reached the End')
    journal({ finished: true, milestones: memory.data.milestones, deaths: memory.data.deaths.length, usage: planner?.usage })
    await sleep(5000)
    a.bot.quit()
    process.exit(0)
  } catch (e) {
    console.log(`connection lost: ${(e as Error).message}`)
    journal({ disconnected: (e as Error).message })
    try { a.bot.end() } catch {}
    if (attempt > 200) process.exit(1)
    await sleep(Math.min(30000, 5000 + attempt * 1000))
  }
}
