import { createWriteStream, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import mineflayer from 'mineflayer'
import { launch, pin, prepare } from '../server/server.mjs'

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export async function until (what, fn, ms = 10000) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`)
    await sleep(50)
  }
}

export class Server {
  constructor (dir, options) {
    this.dir = dir
    this.options = options
    this.out = []
    this.log = join(dir, 'arena-logs', options.matchId + '.jsonl')
    this.final = join(dir, 'arena-logs', options.matchId + '.final.json')
  }

  async start () {
    await prepare({ dir: this.dir, ...this.options })
    this.out = []
    const file = createWriteStream(join(this.dir, 'console.log'), { flags: 'a' })
    this.proc = launch(this.dir)
    this.exited = new Promise(resolve => this.proc.on('exit', resolve))
    let rest = ''
    this.proc.stdout.on('data', chunk => {
      file.write(chunk)
      const lines = (rest + chunk).split(/\r?\n/)
      rest = lines.pop()
      this.out.push(...lines)
    })
    this.proc.stderr.on('data', chunk => file.write(chunk))
    await until('server start', () => {
      if (this.proc.exitCode !== null) throw new Error('server exited early:\n' + this.out.slice(-30).join('\n'))
      return this.out.some(l => l.includes('Done ('))
    }, 240000)
  }

  cmd (line) { this.proc.stdin.write(line + '\n') }

  /** Runs a testkit command and waits until the server has executed it. */
  async atk (line) {
    const from = this.out.length
    this.cmd('atk ' + line)
    const reply = await until(`atk ${line}`, () => this.out.slice(from).find(l => /ATK (ok|fail)/.test(l) && l.includes(line)), 20000)
    if (reply.includes('ATK fail')) throw new Error(reply)
  }

  /** Waits until every console command sent so far has run. */
  async sync () {
    const token = 'sync-' + Math.random().toString(36).slice(2)
    this.cmd(token)
    await until('console sync', () => this.out.some(l => l.includes(token)))
  }

  async stop () {
    this.cmd('stop')
    await Promise.race([this.exited, sleep(90000).then(() => { throw new Error('server did not stop') })])
  }

  async crash () {
    this.proc.kill('SIGKILL')
    await this.exited
  }

  /** Complete events written so far. */
  events () {
    if (!existsSync(this.log)) return []
    const text = readFileSync(this.log, 'utf8')
    return text.slice(0, text.lastIndexOf('\n')).split('\n').filter(Boolean).map(l => JSON.parse(l))
  }
}

export function connect (name, port) {
  return new Promise((resolve, reject) => {
    const bot = mineflayer.createBot({ host: '127.0.0.1', port, username: name, version: pin.minecraft, auth: 'offline', logErrors: false })
    const timer = setTimeout(() => reject(new Error(`${name} did not spawn`)), 30000)
    bot.once('spawn', () => { clearTimeout(timer); resolve(bot) })
    bot.once('kicked', reason => { clearTimeout(timer); reject(new Error(`${name} kicked: ${JSON.stringify(reason)}`)) })
    bot.on('error', e => { clearTimeout(timer); reject(e) })
  })
}

/** Copies a log, changes the copy and returns its path. */
export function tampered (log, change) {
  const out = log + '.tampered'
  rmSync(out, { force: true })
  writeFileSync(out, change(readFileSync(log, 'utf8')))
  return out
}
