// Which language model the planner talks to. With LLM_PROVIDER unset nothing changes: the arena's
// inference proxy if there is one, otherwise Ollama on this machine.
import type { PlannerConfig } from './planner.ts'

type Env = Record<string, string | undefined>

export function plannerConfig (env: Env): PlannerConfig {
  switch (env.LLM_PROVIDER ?? '') {
    case '':
      return {
        url: env.INFERENCE_PROXY_URL ?? 'http://127.0.0.1:11434/v1',
        model: env.AGENT_MODEL ?? 'qwen3.5:4b',
        ...(env.INFERENCE_KEY ? { key: env.INFERENCE_KEY } : {}),
        timeoutMs: 60000
      }
    case 'ollama': {
      const url = env.OLLAMA_URL || 'http://127.0.0.1:11434'
      if (!/^https?:\/\//.test(url)) throw new Error(`OLLAMA_URL must start with http:// or https://, not "${url}"`)
      return {
        // Ollama speaks the OpenAI protocol under /v1.
        url: url.replace(/\/+$/, '').replace(/\/v1$/, '') + '/v1',
        model: env.OLLAMA_MODEL || 'qwen3.5:4b',
        // A model that is not loaded yet can take a minute to answer the first time.
        timeoutMs: 120000
      }
    }
    default:
      throw new Error(`LLM_PROVIDER "${env.LLM_PROVIDER}" is not known. Use ollama, or leave it unset.`)
  }
}
