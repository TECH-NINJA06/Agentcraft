// Turns a goal into skill calls with a language model. The model is not trusted: whatever it says is
// checked against the catalog, and a bad or unreachable model just means the scripted path is used.
import type { Agent } from './agent.ts'
import { SKILLS, describe, reject, type Step } from './catalog.ts'
import { missing } from './goals.ts'
import { GOOD_FOOD, type Milestone } from './knowledge.ts'

export interface PlannerConfig { url: string, model: string, key?: string, timeoutMs: number }

export interface Usage { calls: number, tokensIn: number, tokensOut: number, failed: number }

/** Perception: the world boiled down to what a plan depends on. */
export function observe (a: Agent): Record<string, unknown> {
  const inventory: Record<string, number> = {}
  for (const i of [...a.items(), ...[5, 6, 7, 8, 45].map(s => a.bot.inventory.slots[s]).filter(i => !!i)]) {
    inventory[i!.name] = (inventory[i!.name] ?? 0) + i!.count
  }
  return {
    dimension: a.dim,
    y: Math.floor(a.pos.y),
    health: Math.ceil(a.bot.health),
    hunger: a.bot.food,
    night: a.night,
    food: a.count(...GOOD_FOOD),
    inventory,
    known_places: Object.keys(a.memory.data.places),
    hostiles_near: a.entities(['zombie', 'skeleton', 'creeper', 'spider', 'blaze', 'enderman'], 16).map(e => e.name)
  }
}

export class Planner {
  readonly usage: Usage = { calls: 0, tokensIn: 0, tokensOut: 0, failed: 0 }
  private readonly config: PlannerConfig

  constructor (config: PlannerConfig) { this.config = config }

  /** Up to three steps, or an explanation of why there is no usable plan. */
  async plan (a: Agent, goal: Milestone, recent: string[]): Promise<Step[] | string> {
    const usable = Object.entries(SKILLS).filter(([name, s]) => s.items !== undefined || reject(a, { skill: name, ...(s.max ? { n: s.max } : {}) }) === null)
    const skills = usable.map(([name, s]) =>
      `- ${name}${s.items ? ` item=(${s.items.filter(i => reject(a, { skill: name, item: i, ...(s.max ? { n: 1 } : {}) }) === null).join('|') || 'none possible now'})` : ''}${s.max ? ` n=1..${s.max}` : ''}: ${s.about}`)
    const schema = {
      type: 'object',
      properties: {
        why: { type: 'string', maxLength: 160 },
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 3,
          items: {
            type: 'object',
            properties: {
              skill: { enum: usable.map(u => u[0]) },
              item: { enum: [...new Set(usable.flatMap(u => u[1].items ?? [])), 'none'] },
              n: { type: 'integer', minimum: 1, maximum: 64 }
            },
            required: ['skill', 'item', 'n'],
            additionalProperties: false
          }
        }
      },
      required: ['why', 'steps'],
      additionalProperties: false
    }
    const system = 'You plan for a Minecraft survival agent. Reply with the next one to three skill calls towards the goal, ' +
      'the most urgent first. Only use skills from the list. Every step must obtain something that is missing. Use item "none" for skills without an item.'
    const user = [
      `Goal: ${goal}`,
      `Still missing:\n${missing(a, goal).map(m => '- ' + m).join('\n')}`,
      `State: ${JSON.stringify(observe(a))}`,
      `Skills:\n${skills.join('\n')}`,
      recent.length ? `Recent results:\n${recent.slice(-6).map(r => '- ' + r).join('\n')}` : ''
    ].join('\n\n')

    let content: string
    try {
      content = await this.complete(a, system, user, schema)
    } catch (e) {
      this.usage.failed++
      return `model call failed: ${(e as Error).message}`
    }
    let steps: Step[]
    try {
      steps = (JSON.parse(content).steps as any[]).slice(0, 3).map(s => {
        const skill = Object.hasOwn(SKILLS, s.skill) ? SKILLS[s.skill] : undefined
        return { skill: String(s.skill), ...(skill?.items ? { item: String(s.item) } : {}), ...(skill?.max !== undefined ? { n: Math.min(Number(s.n), skill.max) } : {}) }
      })
    } catch {
      return 'the model did not return a plan'
    }
    const first = steps[0]
    if (!first) return 'the plan was empty'
    const problem = reject(a, first)
    return problem ? `${describe(first)} rejected: ${problem}` : steps
  }

  /** OpenAI-compatible chat completion, which Ollama, the arena's proxy and most APIs speak. */
  private async complete (a: Agent, system: string, user: string, schema: object): Promise<string> {
    this.usage.calls++
    const res = await fetch(`${this.config.url.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(this.config.key ? { authorization: `Bearer ${this.config.key}` } : {}) },
      body: JSON.stringify({
        model: this.config.model,
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        response_format: { type: 'json_schema', json_schema: { name: 'plan', strict: true, schema } },
        reasoning_effort: 'none',
        temperature: 0.3,
        max_tokens: 400
      }),
      signal: AbortSignal.timeout(this.config.timeoutMs)
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const body = await res.json() as any
    this.usage.tokensIn += body.usage?.prompt_tokens ?? 0
    this.usage.tokensOut += body.usage?.completion_tokens ?? 0
    a.check()
    return body.choices?.[0]?.message?.content ?? ''
  }
}
