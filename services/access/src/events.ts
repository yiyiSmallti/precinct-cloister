// Device event stream: rows in device_events, fan-out across replicas via LISTEN/NOTIFY, delivered as SSE.
import type { ServerResponse } from 'node:http'
import pg from 'pg'
import type { Db } from './db.ts'

export class EventHub {
  private db: Db
  private url: string
  private listener?: pg.Client
  private streams = new Map<string, Set<ServerResponse>>()
  constructor(db: Db, url: string) { this.db = db; this.url = url }

  async start() {
    this.listener = new pg.Client({ connectionString: this.url })
    await this.listener.connect()
    this.listener.on('notification', msg => { void this.deliver(Number(msg.payload)) })
    await this.listener.query('LISTEN cloister_events')
  }
  async stop() {
    for (const set of this.streams.values()) for (const r of set) r.end()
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
  private async deliver(id: number) {
    const r = await this.db.query('SELECT id, device_id, event, at FROM device_events WHERE id = $1', [id])
    const row = r.rows[0]; if (!row) return
    for (const res of this.streams.get(row.device_id) ?? []) {
      res.write(this.frame(row))
      // A revoked device cannot reconnect, so wipe is the last frame it gets.
      if (row.event?.type === 'wipe') res.end()
    }
  }

  /** Attaches an SSE response; replays events after lastEventId first. */
  async attach(deviceId: string, res: ServerResponse, lastEventId: number) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' })
    res.write(': connected\n\n')
    const set = this.streams.get(deviceId) ?? new Set(); set.add(res); this.streams.set(deviceId, set)
    // Cleanup is registered before any await, so a client that leaves during replay is not retained.
    let ping: NodeJS.Timeout | undefined
    res.on('close', () => { clearInterval(ping); set.delete(res) })
    const back = await this.db.query('SELECT id, event, at FROM device_events WHERE device_id = $1 AND id > $2 ORDER BY id', [deviceId, lastEventId])
    if (res.destroyed || res.writableEnded) return
    for (const row of back.rows) res.write(this.frame(row))
    ping = setInterval(() => res.write(': ping\n\n'), 25_000)
  }
  /** Closes a device's open streams (after revoke). */
  close(deviceId: string) { for (const r of this.streams.get(deviceId) ?? []) r.end() }
}
