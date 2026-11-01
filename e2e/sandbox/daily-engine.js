// Stand-in for the daily-tools engine (`dsh --profile daily`) in the e2e daily-tier sandbox. Speaks the client side
// of Dovetail's daily-tools host interface v1 over DAILY_TOOLS_HOST, keeps its state in the bot workspace (cwd), and
// behaves like the real engine where the host can tell:
//   - after host.hello: schedule.sync, then resend every outbox message still pending (restart recovery)
//   - source.deliver: refuses sources other than chat/wecom/org/schedule (as the real engine does); idempotent by
//     trigger id, stored before answering; then a reply through channel.send on the trigger's channel
//     "提醒我N秒后X" creates a notify schedule (schedule.set) N seconds out
//     "崩溃"        stores a reply as pending and exits 1 before sending it (the next runner resends it)
//   - schedule.fired: removes the one-shot schedule, records the occurrence
//   - engine.idle: answers quiescent and exits 0
// It also checks its sandbox: no network besides the two sockets, no token in the environment.
'use strict'
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')

const STATE = path.join(process.cwd(), 'engine-state.json')
const load = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')) } catch { return { seen: [], outbox: [], schedules: [], fired: [], runs: 0, env: {} } } }
const state = load()
const save = () => { fs.writeFileSync(STATE + '.tmp', JSON.stringify(state, null, 2)); fs.renameSync(STATE + '.tmp', STATE) }
state.runs++
state.env = { cwd: process.cwd(), hasTokenEnv: Object.keys(process.env).some(k => /TOKEN/.test(k) && k !== 'DAILY_TOOLS_HOST_TOKEN'), host: process.env.DAILY_TOOLS_HOST }
save()

const sock = net.connect(process.env.DAILY_TOOLS_HOST)
let nextId = 1
const waiting = new Map()
const send = f => sock.write(JSON.stringify(f) + '\n')
const request = (method, params) => new Promise((resolve, reject) => { const id = nextId++; waiting.set(id, { resolve, reject }); send({ jsonrpc: '2.0', id, method, params }) })
const notify = (method, params) => send({ jsonrpc: '2.0', method, params })
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })

async function sendOutbox(m) {
  const r = await request('channel.send', { message: m })
  const o = state.outbox.find(x => x.id === m.id)
  if (o) { o.status = r.status; save() }
}

async function handle(f) {
  const p = f.params || {}
  switch (f.method) {
    case 'source.deliver': {
      const t = p.trigger
      // Like the real engine: only these source kinds exist.
      if (!['chat', 'wecom', 'org', 'schedule'].includes(t.source)) { state.refused = [...(state.refused || []), t.id]; save(); return reply(f.id, { accepted: false, reason: `unknown source ${t.source}` }) }
      if (state.seen.includes(t.id)) return reply(f.id, { accepted: true, duplicate: true })
      state.seen.push(t.id)
      const m = { id: `out_${t.id}`, channel: t.channel || { source: 'client', thread: 'main', address: {} }, kind: 'reply', at: new Date().toISOString(), text: `收到：${t.text}`, status: 'pending' }
      const remind = /^提醒我(\d+)秒后(.+)$/.exec(t.text)
      if (remind) m.text = `好的，${remind[1]} 秒后提醒你${remind[2]}`
      if (t.text === '崩溃') m.text = '崩溃前的回复'
      state.outbox.push(m)
      save()
      reply(f.id, { accepted: true, duplicate: false })
      if (t.text === '崩溃') { sock.end(); return setTimeout(() => process.exit(1), 50) }
      if (remind) {
        const s = { id: `sch_${t.id}`, at: new Date(Date.now() + Number(remind[1]) * 1000).toISOString(), timezone: 'Asia/Shanghai',
          action: { kind: 'notify', text: `提醒：${remind[2]}`, channel: m.channel }, createdBy: t.actor }
        state.schedules.push(s); save()
        await request('schedule.set', { schedule: s })
      }
      const { status, ...msg } = m
      return sendOutbox(msg)
    }
    case 'schedule.fired':
      state.fired.push(`${p.id}@${p.at}`)
      state.schedules = state.schedules.filter(s => s.id !== p.id)
      save()
      return reply(f.id, { ok: true })
    case 'engine.idle':
      reply(f.id, { quiescent: true, pendingOutbox: state.outbox.filter(o => o.status === 'pending').length })
      sock.end()
      return setTimeout(() => process.exit(0), 50)
    default:
      if (f.id !== undefined) send({ jsonrpc: '2.0', id: f.id, error: { code: -32601, message: 'method not found' } })
  }
}

let buf = ''
let ready = false
const early = []
sock.on('data', d => {
  buf += d
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1)
    if (!line.trim()) continue
    const f = JSON.parse(line)
    if (f.method) { if (ready) handle(f).catch(e => console.error(e)); else early.push(f) }
    else { const w = waiting.get(f.id); waiting.delete(f.id); if (w) f.error ? w.reject(new Error(f.error.message)) : w.resolve(f.result) }
  }
})
sock.on('close', () => process.exit(1))
sock.on('error', e => { console.error('host connection:', e.message); process.exit(1) })

;(async () => {
  const hello = await request('host.hello', { protocol: 'daily-tools-host/1', token: process.env.DAILY_TOOLS_HOST_TOKEN, engine: { version: '0.0.0-e2e', schemaVersion: 1 } })
  state.hello = hello; save()
  ready = true
  notify('schedule.sync', { schedules: state.schedules })
  for (const o of state.outbox.filter(x => x.status === 'pending')) { const { status, ...msg } = o; await sendOutbox(msg) }
  for (const f of early.splice(0)) handle(f).catch(e => console.error(e))
})().catch(e => { console.error(e.message); process.exit(1) })
