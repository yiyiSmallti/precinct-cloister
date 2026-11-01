// Device event stream: rows in device_events, fan-out across replicas via LISTEN/NOTIFY, delivered as SSE.
import type { ServerResponse } from 'node:http'
import pg from 'pg'
import type { Db } from './db.ts'

export class EventHub {
  private db: Db
  private url: string
  private listener?: pg.Client
  private streams = new Map<string, Set<Stream>>()
  /** Notifications are delivered one at a time, in arrival order. */
  private queue: Promise<void> = Promise.resolve()
  constructor(db: Db, url: string) { this.db = db; this.url = url }

  async start() {
    this.listener = new pg.Client({ connectionString: this.url })
    await this.listener.connect()
    this.listener.on('notification', msg => { this.queue = this.queue.then(() => this.deliver(Number(msg.payload))).catch(() => {}) })
    await this.listener.query('LISTEN cloister_events')
  }
  async stop() {
    for (const set of this.streams.values()) for (const s of set) s.res.end()
    await this.listener?.end()
  }

  /** Persists an event for one device and notifies every replica. type/fields follow api#/$defs/server_event. */
  async publish(deviceId: string, ev: Record<string, unknown>) {
    const r = await this.db.query('INSERT INTO device_events(device_id, event) VALUES ($1, $2) RETURNING id, at', [deviceId, ev])
    await this.db.query("SELECT pg_notify('cloister_events', $1)", [String(r.rows[0].id)])
  }
  async publishUser(orgUserId: string, ev: Record<string, unknown>) {
    const devs = await this.db.query("SELECT device_id FROM devices WHERE org_user_id = $1 AND state = 'approved'", [orgUserId])
    for (const d of devs.rows) await this.publish(d.device_id, ev)
  }
  async publishAll(ev: Record<string, unknown>) {
    const devs = await this.db.query("SELECT device_id FROM devices WHERE state = 'approved'")
    for (const d of devs.rows) await this.publish(d.device_id, ev)
  }

  private frame(row: { id: string; event: any; at: Date }) {
    const ev = { id: String(row.id), at: new Date(row.at).toISOString(), ...row.event }
    return `id: ${ev.id}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`
  }
  /** Writes one event unless the stream already has it, so replayed and live copies never repeat or go backwards. */
  private send(s: Stream, row: { id: string; event: any; at: Date }) {
    if (s.res.writableEnded || Number(row.id) <= s.last) return
    s.res.write(this.frame(row)); s.last = Number(row.id)
    // A revoked device cannot reconnect, so wipe is the last frame it gets.
    if (row.event?.type === 'wipe') s.res.end()
  }
  private async deliver(id: number) {
    const r = await this.db.query('SELECT id, device_id, event, at FROM device_events WHERE id = $1', [id])
    const row = r.rows[0]; if (!row) return
    for (const s of this.streams.get(row.device_id) ?? []) {
      // Live events that arrive while the backlog is still loading wait until it has been written.
      if (s.pending) s.pending.push(row)
      else this.send(s, row)
    }
  }

  /** Attaches an SSE response; replays events after lastEventId first, then live ones, in id order. */
  async attach(deviceId: string, res: ServerResponse, lastEventId: number) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' })
    res.write(': connected\n\n')
    const s: Stream = { res, last: lastEventId, pending: [] }
    const set = this.streams.get(deviceId) ?? new Set(); set.add(s); this.streams.set(deviceId, set)
    // Cleanup is registered before any await, so a client that leaves during replay is not retained.
    let ping: NodeJS.Timeout | undefined
    res.on('close', () => { clearInterval(ping); set.delete(s) })
    const back = await this.db.query('SELECT id, event, at FROM device_events WHERE device_id = $1 AND id > $2 ORDER BY id', [deviceId, lastEventId])
    if (res.destroyed || res.writableEnded) return
    const held = s.pending!; s.pending = undefined
    for (const row of [...back.rows, ...held.sort((x, y) => Number(x.id) - Number(y.id))]) this.send(s, row)
    if (!res.writableEnded) ping = setInterval(() => res.write(': ping\n\n'), 25_000)
  }
  /** Closes a device's open streams (after revoke). */
  close(deviceId: string) { for (const s of this.streams.get(deviceId) ?? []) s.res.end() }
}

interface Stream { res: ServerResponse; last: number; pending?: { id: string; event: any; at: Date }[] }
