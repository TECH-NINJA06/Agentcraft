// A local server with a console over HTTP, for staging skill tests.
//   node dev/server.mjs --accept-eula [--dir .run/dev] [--port 25570] [--seed x] [--difficulty easy] [--match m_dev]
//   curl -s 127.0.0.1:25571 -d "time set day"      (console port = game port + 1)
import { createServer } from 'node:http'
import { createWriteStream } from 'node:fs'
import { join, resolve } from 'node:path'
import { launch, prepare } from '../../arena/minecraft/server/server.mjs'

const arg = (name, fallback) => {
  const i = process.argv.indexOf('--' + name)
  return i < 0 ? fallback : process.argv[i + 1]
}
const dir = resolve(arg('dir', '.run/dev'))
const port = Number(arg('port', 25570))
await prepare({
  dir,
  port,
  acceptEula: process.argv.includes('--accept-eula'),
  matchId: arg('match', ''),
  agents: [{ agent_id: 'a_reference', mc_username: 'RefAgent' }, { agent_id: 'a_test', mc_username: 'TestBot' }],
  properties: { 'level-seed': arg('seed', 'agentcraft-dev-1'), difficulty: arg('difficulty', 'easy'), 'view-distance': 10 }
})
const proc = launch(dir)
const file = createWriteStream(join(dir, 'console.log'), { flags: 'a' })
const lines = []
let rest = ''
proc.stdout.on('data', chunk => {
  file.write(chunk)
  const parts = (rest + chunk).split(/\r?\n/)
  rest = parts.pop()
  lines.push(...parts)
})
proc.stderr.pipe(file)
const server = createServer(async (req, res) => {
  let body = ''
  for await (const c of req) body += c
  const from = lines.length
  for (const line of body.split('\n').filter(Boolean)) proc.stdin.write(line + '\n')
  await new Promise(resolve => setTimeout(resolve, 250))
  res.end(lines.slice(from).join('\n') + '\n')
}).listen(port + 1, '127.0.0.1')
proc.on('exit', code => { server.close(); process.exit(code ?? 1) })
const timer = setInterval(() => {
  if (lines.some(l => l.includes('Done ('))) { console.log('READY'); clearInterval(timer) }
}, 200)
