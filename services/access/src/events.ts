// Device event stream: rows in device_events, fan-out across replicas via LISTEN/NOTIFY, delivered as SSE.
//
// Ordering: publishes for one device are serialized by a per-device advisory lock, so that device's event ids
// commit in increasing order. A notification is only a hint: on each one the hub reads everything after the
// stream's cursor, so an event is never skipped because its notification arrived late, twice or not at all.
import type { ServerResponse } from 'node:http'
import pg from 'pg'
import type { Db } from './db.ts'

const PUBLISH_LOCK = 727003
const RECONNECT_MS = 1000
/** SSE keep-alive and presence refresh. A device is online while its presence is younger than 2 × this. */
export const PING_MS = Number(process.env.CLOISTER_STREAM_PING_MS ?? 25_000)

interface Row { id: string; event: any; at: Date }
interface Stream { deviceId: string; res: ServerResponse; last: number; loading: boolean; dirty: boolean }

export class EventHub {
  private db: Db
  private url: string
  private listener?: pg.Client
  private stopped = false
  private streams = new Map<string, Set<Stream>>()
  /** Notifications are handled one at a time, in arrival order. */
  private queue: Promise<void> = Promise.resolve()
  constructor(db: Db, url: string) { this.db = db; this.url = url }

  async start() {
    this.stopped = false
    await this.listen()
  }
  private async listen() {
    const client = new pg.Client({ connectionString: this.url })
    // Without a listener, a dropped connection would be an uncaught 'error' and end the process.
    client.on('error', err => { console.error('event listener connection error:', err.message); void this.relisten(client) })
    client.on('end', () => { void this.relisten(client) })
    client.on('notification', msg => this.enqueue(() => this.notified(msg.payload ?? '')))
    await client.connect()
    await client.query('LISTEN cloister_events')
    this.listener = client
  }
  /** Reconnects LISTEN after the connection is lost, then catches every stream up on what it missed meanwhile. */
  private async relisten(dead: pg.Client) {
    if (this.stopped || this.listener !== dead) return
    this.listener = undefined
    dead.removeAllListeners('end'); dead.end().catch(() => {})
    while (!this.stopped) {
      try { await this.listen(); break } catch (e) {
        console.error('event listener reconnect failed:', (e as Error).message)
        await new Promise(r => setTimeout(r, RECONNECT_MS))
      }
    }
    if (!this.stopped) this.enqueue(async () => { for (const set of this.streams.values()) for (const s of set) await this.catchUp(s) })
  }
  async stop() {
    this.stopped = true
    for (const set of this.streams.values()) for (const s of set) s.res.end()
    const l = this.listener; this.listener = undefined
    if (l) { l.removeAllListeners('end'); await l.end().catch(() => {}) }
  }
  private enqueue(fn: () => Promise<void>) {
    this.queue = this.queue.then(fn).catch(e => console.error('event delivery failed:', (e as Error).message))
  }

  /**
   * Persists an event for one device and notifies every replica. type/fields follow api#/$defs/server_event.
   * Pass a transaction's client to make the event part of that transaction (it is then sent on its commit).
   */
  async publish(deviceId: string, ev: Record<string, unknown>, inTx?: pg.PoolClient) {
    if (inTx) return this.insert(inTx, deviceId, ev)
    const c = await this.db.connect()
    try {
      await c.query('BEGIN')
      await this.insert(c, deviceId, ev)
      await c.query('COMMIT')
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {})
      throw e
    } finally { c.release() }
  }
  private async insert(c: pg.PoolClient, deviceId: string, ev: Record<string, unknown>) {
    // One publisher per device at a time: ids for a device are allocated and committed in the same order.
    await c.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [PUBLISH_LOCK, deviceId])
    // Sent on commit; the payload names the device so replicas know which streams to catch up.
    await c.query(`WITH e AS (INSERT INTO device_events(device_id, event) VALUES ($1, $2) RETURNING device_id)
      SELECT pg_notify('cloister_events', device_id) FROM e`, [deviceId, ev])
  }
  /**
   * publish() for several events at once, in one transaction (the caller's, or its own): the devices' publish locks in
   * the order they first appear (callers list devices in device order, as every publisher locks them), then one insert
   * of all the events in list order, and their notifications. `locked`: the caller already holds those locks.
   */
  async publishMany(items: { deviceId: string; ev: Record<string, unknown> }[], inTx?: pg.PoolClient, opts: { locked?: boolean } = {}) {
    if (!items.length) return
    const run = async (c: pg.PoolClient) => {
      if (!opts.locked) await c.query('SELECT pg_advisory_xact_lock($1, hashtext(d)) FROM unnest($2::text[]) WITH ORDINALITY AS t(d, i) ORDER BY i',
        [PUBLISH_LOCK, [...new Set(items.map(x => x.deviceId))]])
      await c.query(`WITH e AS (INSERT INTO device_events(device_id, event)
          SELECT d, ev::jsonb FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS t(d, ev, i) ORDER BY i RETURNING device_id)
        SELECT pg_notify('cloister_events', device_id) FROM e`, [items.map(x => x.deviceId), items.map(x => JSON.stringify(x.ev))])
    }
    if (inTx) return run(inTx)
    const c = await this.db.connect()
    try {
      await c.query('BEGIN')
      await run(c)
      await c.query('COMMIT')
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {})
      throw e
    } finally { c.release() }
  }
  async publishUser(orgUserId: string, ev: Record<string, unknown>) {
    const devs = await this.db.query("SELECT device_id FROM devices WHERE org_user_id = $1 AND state = 'approved'", [orgUserId])
    for (const d of devs.rows) await this.publish(d.device_id, ev)
  }
  async publishAll(ev: Record<string, unknown>, inTx?: pg.PoolClient) {
    const devs = await (inTx ?? this.db).query("SELECT device_id FROM devices WHERE state = 'approved' ORDER BY device_id")
    if (inTx) return this.publishMany(devs.rows.map(d => ({ deviceId: d.device_id as string, ev })), inTx)
    for (const d of devs.rows) await this.publish(d.device_id, ev)
  }

  private frame(row: Row) {
    const ev = { id: String(row.id), at: new Date(row.at).toISOString(), ...row.event }
    return `id: ${ev.id}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`
  }
  /** Writes one event and advances the cursor. Ids at or below the cursor were already sent. */
  private send(s: Stream, row: Row) {
    if (s.res.writableEnded || Number(row.id) <= s.last) return
    s.res.write(this.frame(row)); s.last = Number(row.id)
    // A revoked device cannot reconnect, so wipe is the last frame it gets.
    if (row.event?.type === 'wipe') s.res.end()
  }
  /** Sends everything after the stream's cursor, in id order. */
  private async catchUp(s: Stream) {
    if (s.res.writableEnded) return
    const r = await this.db.query('SELECT id, event, at FROM device_events WHERE device_id = $1 AND id > $2 ORDER BY id', [s.deviceId, s.last])
    for (const row of r.rows) this.send(s, row)
  }
  private async notified(deviceId: string) {
    for (const s of this.streams.get(deviceId) ?? []) {
      // attach() is still reading the backlog; it reads again before going live.
      if (s.loading) s.dirty = true
      else await this.catchUp(s).catch(e => this.drop(s, e))
    }
  }

  /** Attaches an SSE response; replays events after lastEventId, then stays live, always in id order. */
  async attach(deviceId: string, res: ServerResponse, lastEventId: number) {
    if (this.stopped) {
      // Shutting down: stop() already ended the open streams, and app.close() waits for this connection too. A
      // stream that was still being authenticated then would otherwise stay open and the process never exit, and
      // so would its connection kept alive after a refusal (app.close() closes only the connections idle when it
      // starts).
      res.writeHead(503, { 'content-type': 'text/plain', 'retry-after': '1', connection: 'close' })
      res.end('shutting down\n')
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' })
    res.write(': connected\n\n')
    const s: Stream = { deviceId, res, last: lastEventId, loading: true, dirty: false }
    const set = this.streams.get(deviceId) ?? new Set(); set.add(s); this.streams.set(deviceId, set)
    // Cleanup is registered before any await, so a client that leaves during replay is not retained.
    let ping: NodeJS.Timeout | undefined
    // On close the presence is left to expire: another replica may still hold a stream for this device.
    res.on('close', () => { clearInterval(ping); set.delete(s) })
    // Read until no notification arrived during the read, so nothing published meanwhile is missed.
    try {
      do { s.dirty = false; await this.catchUp(s) } while (s.dirty && !res.writableEnded)
    } catch (e) { return this.drop(s, e) }
    s.loading = false
    if (res.destroyed || res.writableEnded) return
    void this.presence(deviceId)
    ping = setInterval(() => { res.write(': ping\n\n'); void this.presence(deviceId) }, PING_MS)
  }
  private async presence(deviceId: string) {
    await this.db.query(`INSERT INTO device_presence(device_id, seen_at) VALUES ($1, now())
      ON CONFLICT (device_id) DO UPDATE SET seen_at = EXCLUDED.seen_at`, [deviceId]).catch(e => console.error('presence update failed:', (e as Error).message))
  }
  /** Ends a stream whose read failed; the client reconnects with Last-Event-ID and resumes from its cursor. */
  private drop(s: Stream, e: unknown) {
    console.error('event stream read failed, closing it:', (e as Error).message)
    this.streams.get(s.deviceId)?.delete(s)
    s.res.end()
  }
  /** Closes a device's open streams (after revoke). */
  close(deviceId: string) { for (const s of this.streams.get(deviceId) ?? []) s.res.end() }
}
