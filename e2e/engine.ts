// A stand-in daily engine for scenarios that run without the cloud runner: it connects straight to the bot host's
// daily-host port (daily-tools host interface v1), answers the host's requests and records them.
import { createHmac } from 'node:crypto'
import net from 'node:net'
import { sleep } from './cloud-env.ts'

/** DAILY_TOOLS_HOST_TOKEN as the orchestrator signs it for a runner of this user. */
export const hostToken = (serviceToken: string, user: string, runner: string, org = 'org_e2e') => {
  const p = Buffer.from(JSON.stringify({ u: user, r: runner, o: org })).toString('base64url')
  return `${p}.${createHmac('sha256', serviceToken).update(`daily-host/1|${p}`).digest('base64url')}`
}

export class Engine {
  handler?: (method: string, params: any) => Promise<unknown> | undefined
  sock: net.Socket
  /** Requests the host made, in order. */
  got: any[] = []
  private buf = ''
  private next = 1
  private waiting = new Map<number, (f: any) => void>()
  private serviceToken: string
  /** Requests of these methods are recorded and left unanswered, as by an engine that goes away before it answers. */
  mute = new Set<string>()
  constructor(dailyHost: string, serviceToken: string) {
    const [h, p] = dailyHost.split(':')
    this.serviceToken = serviceToken
    this.sock = net.connect(Number(p), h)
    this.sock.on('data', d => {
      this.buf += d
      let i
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const f = JSON.parse(this.buf.slice(0, i)); this.buf = this.buf.slice(i + 1)
        if (f.method) {
          this.got.push(f)
          if (this.mute.has(f.method)) continue
          const job = this.handler?.(f.method, f.params)
          if (job) {
            job.then(result => this.sock.write(JSON.stringify({ jsonrpc: '2.0', id: f.id, result }) + '\n'),
              err => this.sock.write(JSON.stringify({ jsonrpc: '2.0', id: f.id, error: { code: -32020, message: err.message } }) + '\n'))
            continue
          }
          const result = f.method === 'source.deliver' ? { accepted: true, duplicate: false }
            : f.method === 'action.settled' ? { applied: f.params?.kind === 'confirm' }
            : f.method === 'plan.update' ? { applied: true } : { ok: true }
          this.sock.write(JSON.stringify({ jsonrpc: '2.0', id: f.id, result }) + '\n')
        } else this.waiting.get(f.id)?.(f)
      }
    })
    this.sock.on('error', () => {})
  }
  request(method: string, params: unknown, ms = 30000): Promise<any> {
    const id = this.next++
    return new Promise(resolve => {
      const t = setTimeout(() => { this.waiting.delete(id); resolve({ timeout: true }) }, ms)
      this.waiting.set(id, f => { clearTimeout(t); this.waiting.delete(id); resolve(f) })
      this.sock.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }
  hello(user: string, runner: string) {
    return this.request('host.hello', { protocol: 'daily-tools-host/1', token: hostToken(this.serviceToken, user, runner), engine: { version: 't', schemaVersion: 1 } })
  }
  /** Triggers the host delivered (source.deliver), in order. */
  get triggers() { return this.got.filter(f => f.method === 'source.deliver').map(f => f.params.trigger) }
  async waitTrigger(pred: (t: any) => boolean, ms = 15000) {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const t = this.triggers.find(pred); if (t) return t }
    return undefined
  }
  /** The clicks the host reported (action.settled), in order. */
  get settled() { return this.got.filter(f => f.method === 'action.settled').map(f => f.params) }
  /** The task.update notifications the host sent for this task, in order. */
  updates(taskId: string) { return this.got.filter(f => f.method === 'task.update' && f.params.taskId === taskId).map(f => f.params) }
  send(message: Record<string, unknown>) { return this.request('channel.send', { message: { at: new Date().toISOString(), ...message } }, 10000) }
  close() { this.sock.destroy() }
}

export async function until<T>(fn: () => Promise<T> | T, ms = 15000): Promise<T | undefined> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const v = await fn(); if (v) return v }
  return undefined
}
