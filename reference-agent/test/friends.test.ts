// No server needed:  node --test test/friends.test.ts
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { authenticate } from '../src/auth.ts'
import { plannerConfig } from '../src/provider.ts'

test('without LLM_PROVIDER the planner is configured exactly as before', () => {
  assert.deepEqual(plannerConfig({}), { url: 'http://127.0.0.1:11434/v1', model: 'qwen3.5:4b', timeoutMs: 60000 })
  assert.deepEqual(plannerConfig({ INFERENCE_PROXY_URL: 'http://proxy/v1', AGENT_MODEL: 'm', INFERENCE_KEY: 'k' }),
    { url: 'http://proxy/v1', model: 'm', key: 'k', timeoutMs: 60000 })
  // Ollama's variables mean nothing unless Ollama is asked for.
  assert.deepEqual(plannerConfig({ OLLAMA_URL: 'http://elsewhere', OLLAMA_MODEL: 'other' }), plannerConfig({}))
})

test('LLM_PROVIDER=ollama', () => {
  assert.deepEqual(plannerConfig({ LLM_PROVIDER: 'ollama' }), { url: 'http://127.0.0.1:11434/v1', model: 'qwen3.5:4b', timeoutMs: 120000 })
  for (const u of ['http://gpu:11434', 'http://gpu:11434/', 'http://gpu:11434/v1', 'http://gpu:11434/v1/']) {
    assert.equal(plannerConfig({ LLM_PROVIDER: 'ollama', OLLAMA_URL: u, OLLAMA_MODEL: 'llama3.2' }).url, 'http://gpu:11434/v1')
  }
  assert.equal(plannerConfig({ LLM_PROVIDER: 'ollama', OLLAMA_MODEL: 'llama3.2' }).model, 'llama3.2')
  // A key meant for a paid API is never sent to it.
  assert.equal(plannerConfig({ LLM_PROVIDER: 'ollama', INFERENCE_KEY: 'secret' }).key, undefined)
})

test('a provider nobody knows is an error, not a silent default', () => {
  assert.throws(() => plannerConfig({ LLM_PROVIDER: 'olama' }), /not known/)
  assert.throws(() => plannerConfig({ LLM_PROVIDER: 'ollama', OLLAMA_URL: 'localhost:11434' }), /must start with/)
})

class FakeBot extends EventEmitter {
  said: string[] = []
  chat (text: string): void { this.said.push(text) }
}

test('the token is said on spawn, once, and play starts when the match does', async () => {
  const bot = new FakeBot()
  let playing = false
  const ready = authenticate(bot as any, 'abc').then(() => { playing = true })
  assert.deepEqual(bot.said, [])
  bot.emit('spawn')
  bot.emit('spawn') // respawning is not joining
  assert.deepEqual(bot.said, ['!auth abc'])
  bot.emit('messagestr', '[arena] authenticated, waiting for the match to start')
  bot.emit('messagestr', '<Eve> [arena] match is live') // another player saying so means nothing
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(playing, false)
  bot.emit('messagestr', '[arena] match is live')
  await ready
  assert.equal(bot.listenerCount('messagestr'), 0)
})

test('being thrown out is an error', async () => {
  const bot = new FakeBot()
  const ready = authenticate(bot as any, 'wrong')
  bot.emit('spawn')
  bot.emit('end', 'Authentication failed')
  await assert.rejects(ready, /Authentication failed/)
})

test('without a token nothing is said and nothing is waited for', async () => {
  const bot = new FakeBot()
  await authenticate(bot as any, undefined)
  await authenticate(bot as any, '')
  bot.emit('spawn')
  assert.deepEqual([bot.said, bot.eventNames()], [[], []])
})
