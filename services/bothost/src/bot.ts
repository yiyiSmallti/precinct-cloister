// Daily bot part of the bot host (contracts/v1/api.md: 日常 bot; SPEC 3.3; architecture 4.6).
//
// Sources here: client (POST /v1/bot/messages), delivery (POST /v1/deliveries) and the follow-up Trigger of a settled
// action. Every Trigger is stored once and delivered in turns, one open turn per user at a time (per-user serial,
// shared by all replicas through a per-user advisory lock). Where a turn goes depends on the active BotInstance:
//   device active → a bot.turn event on that device's stream; the device answers with POST /v1/bot/outbox, which
//                   closes the turn. Offline devices get the turn when they reconnect (the stream catches up), and
//                   the user is told once that the bot's primary environment is offline, with a switch-back link.
//   cloud active  → the cloud daily runner (daily.ts): a notification on cloister_bot_wake makes the replica that
//                   holds the user's engine connection deliver the pending triggers, or starts a runner.
// Switching the active instance moves the bot-workspace lease (bot:<user>) and puts an unfinished turn's triggers
// back in the queue for the new instance.
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type pg from 'pg'
import { audit } from '@precinct/cloister-access/audit'
import { id, sha256 } from '@precinct/cloister-access/crypto'
import { tx, type Db, type Queryable } from '@precinct/cloister-access/db'
import type { EventHub } from '@precinct/cloister-access/events'
import { ends, lockPush, relayCloud } from './cloudtask.ts'
import { snapshot } from '@precinct/cloister-access/policy'
import { resolveWecomMember } from '@precinct/cloister-access/wecom-binding'
import type { Config } from './config.ts'
import type { ProjectControl } from './project.ts'
import { SWITCH_ACTION, type WecomChannel } from './wecom.ts'

/**
 * The org bot's place in the per-user tables: the Router instance on organization-level Sources (WeCom groups). The
 * colon keeps it apart from members, whose ids are WeCom userids and cannot contain one. It has the cloud instance
 * only, no devices, and only observes: nothing it sends goes out.
 */
export const ORG_BOT = 'org:bot'

/**
 * The switch-back link of the offline notice. Alcove hands alcove://plugin/<plugin>/... links to that plugin; the
 * cloister plugin switches the bot (force) through POST /v1/bot/instances/{id}/activate.
 */
export const SWITCH_LINK = 'alcove://plugin/@precinct/cloister/bot/activate'

const BOT_LOCK = 727006
/** access's per-device publish lock (events.ts); taken here for all of a user's devices in sorted order. */
const PUBLISH_LOCK = 727003

type Holder = { kind: 'device' | 'task' | 'cloud_bot'; id: string }
interface Caller { user: string; device?: string; bearer?: string }
interface InstanceRow { instance_id: string; org_user_id: string; kind: 'cloud' | 'device'; device_id: string | null; display_name: string | null; state: string; last_seen: Date; lease_generation: number | null; offline_noticed_at: Date | null }

export interface BotDeps {
  cfg: Config
  db: Db
  events: EventHub
  HttpError: new (status: number, code: string, message: string, extra?: Record<string, unknown>) => Error
  body: <T = any>(req: FastifyRequest, ref: string) => T
  deviceAuth: (req: FastifyRequest) => Promise<Caller>
  bizAuth: (req: FastifyRequest, scopePrefix: string) => Promise<Caller & { scope: string }>
  syncAs: (user: string, method: string, path: string, b?: unknown) => Promise<any>
  syncAsDevice: (a: Caller, method: string, path: string, b?: unknown) => Promise<any>
  /** Called after a switch away from the cloud instance commits (stops the cloud daily runner). */
  onCloudLeft?: (user: string) => void
  /**
   * Called before a switch away from the cloud instance takes the bot-workspace lease from it: the cloud engine pushes what
   * it changed while it still holds the lease, so the device starts from all of it.
   */
  beforeCloudLeaves?: (user: string) => Promise<void>
}

export type BotApi = ReturnType<typeof registerBot>

const iso = (d: Date | string) => new Date(d).toISOString()
const view = (r: InstanceRow) => ({
  instance_id: r.instance_id, org_user_id: r.org_user_id, kind: r.kind, ...(r.device_id ? { device_id: r.device_id } : {}),
  ...(r.display_name ? { display_name: r.display_name } : {}), state: r.state, last_seen: iso(r.last_seen),
  ...(r.lease_generation != null ? { lease_generation: r.lease_generation } : {})
})

export function registerBot(app: FastifyInstance, d: BotDeps) {
  const { db, events, HttpError } = d
  /** The WeCom channel, once main has started it (it needs this module's routes to deliver what it receives). */
  let wecom: WecomChannel | undefined
  const cloudId = (user: string) => `bi_cloud_${user}`
  const botLease = (user: string) => `/v1/leases/${encodeURIComponent(`bot:${user}`)}`

  /** All bot state changes of one user run under this lock, so turns stay serial across replicas. */
  const lockUser = (c: pg.PoolClient, user: string) => c.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [BOT_LOCK, user])
  /** The same lock, for a caller that would rather move on than wait (the schedule tick). */
  const tryLockUser = async (c: pg.PoolClient, user: string) => !!(await c.query('SELECT pg_try_advisory_xact_lock($1, hashtext($2)) AS ok', [BOT_LOCK, user])).rows[0].ok
  async function online(q: Queryable, deviceId: string) {
    const r = await q.query('SELECT seen_at > now() - make_interval(secs => $2) AS on FROM device_presence WHERE device_id = $1', [deviceId, d.cfg.presenceWindowS])
    return !!r.rows[0]?.on
  }
  async function ensureCloud(c: pg.PoolClient, user: string) {
    await c.query(`INSERT INTO bot_instances(instance_id, org_user_id, kind, state)
      SELECT $1, $2, 'cloud', CASE WHEN EXISTS (SELECT 1 FROM bot_instances WHERE org_user_id = $2 AND state = 'active') THEN 'standby' ELSE 'active' END
      ON CONFLICT (instance_id) DO NOTHING`, [cloudId(user), user])
  }
  const instances = async (q: Queryable, user: string) => (await q.query('SELECT * FROM bot_instances WHERE org_user_id = $1 ORDER BY kind, instance_id', [user])).rows as InstanceRow[]
  /**
   * Takes the publish locks of all the user's devices, in device order, before this transaction publishes anything.
   * Publishing to one device and then to others in a different order could deadlock with other publishers (task
   * events, lease changes), which take them in device order too. Re-entrant within the transaction. Not held across
   * calls to sync, whose lease.changed takes the same locks.
   */
  async function lockDevices(c: pg.PoolClient, user: string): Promise<string[]> {
    // One statement: the output expressions of a sorted query are evaluated after the sort, so the locks are taken in
    // device order. Returns the devices locked.
    return (await c.query(`SELECT device_id, pg_advisory_xact_lock($1, hashtext(device_id)) FROM devices
      WHERE org_user_id = $2 AND state = 'approved' ORDER BY device_id`, [PUBLISH_LOCK, user])).rows.map(r => r.device_id as string)
  }
  async function toUser(c: pg.PoolClient, user: string, ev: Record<string, unknown>) {
    const devs = await lockDevices(c, user)
    await events.publishMany(devs.map(deviceId => ({ deviceId, ev })), c, { locked: true })
  }
  /** Stores and fans out outbox messages (client channel: every approved device of the user). Returns how many were new. */
  async function fanOut(c: pg.PoolClient, user: string, messages: any[], turnId?: string) {
    let n = 0
    for (const m of messages) {
      const r = await c.query('INSERT INTO bot_outbox(org_user_id, message_id, message, turn_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [user, m.id, m, turnId ?? null])
      if (!r.rowCount) continue
      await toUser(c, user, { type: 'outbox.message', message: m }); n++
      if (user === ORG_BOT) continue
      // WeCom: replies on a wecom channel, and pushes of what needs the user's attention (wecom.ts).
      await wecom?.enqueue(c, user, m, async () => (await onlineDevices(c, user)).length > 0)
    }
    return n
  }

  /** Stores a Trigger once and delivers what is pending. Returns false when the id was already known. */
  async function route(c: pg.PoolClient, user: string, trigger: any) {
    await lockUser(c, user)
    // Nothing is taken in for someone who left: their bot is being (or has been) destroyed.
    if ((await c.query('SELECT 1 FROM users WHERE org_user_id = $1 AND left_at IS NOT NULL', [user])).rowCount) return false
    await ensureCloud(c, user)
    const r = await c.query('INSERT INTO bot_triggers(org_user_id, trigger_id, trigger) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [user, trigger.id, trigger])
    if (r.rowCount) await dispatch(c, user)
    return !!r.rowCount
  }
  async function projectControl(c: pg.PoolClient, user: string, command: ProjectControl) {
    await c.query(`INSERT INTO bot_triggers(org_user_id, trigger_id, trigger, project_control) VALUES ($1,$2,'{}',$3)`,
      [user, 'ctl_project_' + sha256(command.event_id).slice(0, 32), command])
    await dispatch(c, user)
  }
  /** A device can receive a stop while its ordinary turn is open. New ordinary turns wait for the stop ACK. */
  async function dispatch(c: pg.PoolClient, user: string) {
    const active = (await c.query("SELECT * FROM bot_instances WHERE org_user_id = $1 AND state = 'active'", [user])).rows[0] as InstanceRow | undefined
    if (active?.kind === 'cloud') {
      // Delivered on commit; the cloud runner side takes it from there. So is a click the engine asked to hear of and
      // could not be told while the bot was on a device.
      await c.query(`SELECT pg_notify('cloister_bot_wake', $1) WHERE EXISTS (SELECT 1 FROM bot_triggers WHERE org_user_id = $1 AND NOT done)
        OR EXISTS (SELECT 1 FROM bot_actions WHERE org_user_id = $1 AND report AND NOT acked)`, [user])
      return
    }
    if (!active || active.kind !== 'device') return
    // In one query: the open turns, the first waiting stop (it counts only while no open turn is a stop) and what waits.
    // The Triggers themselves are read only for the turn that is made (with a turn already open there is none).
    const q = (await c.query(`SELECT
        (SELECT COALESCE(json_agg(project_stop), '[]') FROM bot_turns WHERE org_user_id = $1 AND state = 'open') AS open,
        (SELECT row_to_json(s) FROM (SELECT trigger_id, project_control FROM bot_triggers
          WHERE org_user_id = $1 AND NOT done AND turn_id IS NULL AND project_control->>'method' = 'thread.stop' ORDER BY seq LIMIT 1) s) AS stop,
        (SELECT COALESCE(json_agg(json_build_object('trigger_id', p.trigger_id, 'project_control', p.project_control) ORDER BY p.seq), '[]') FROM (
          SELECT seq, trigger_id, project_control FROM bot_triggers WHERE org_user_id = $1 AND NOT done AND turn_id IS NULL ORDER BY seq LIMIT 50) p) AS pending`,
    [user])).rows[0]
    const open = (q.open as boolean[]).map(project_stop => ({ project_stop }))
    const stop = open.some(t => t.project_stop) ? undefined : (q.stop ?? undefined) as { trigger_id: string; project_control: any } | undefined
    const pending = q.pending as { trigger_id: string; project_control: any }[]
    if (!pending.length) return
    await lockDevices(c, user)
    if (stop || !open.length) {
      const turnId = id('turn')
      await c.query("INSERT INTO bot_turns(turn_id, org_user_id, instance_id, state, project_stop) VALUES ($1, $2, $3, 'open', $4)",
        [turnId, user, active.instance_id, !!stop])
      const control = stop?.project_control ?? pending[0].project_control
      const nextControl = pending.findIndex(p => p.project_control)
      const group = stop ? [stop] : control ? pending.slice(0, 1) : nextControl < 0 ? pending : pending.slice(0, nextControl)
      const taken = new Map((await c.query('UPDATE bot_triggers SET turn_id = $3 WHERE org_user_id = $1 AND trigger_id = ANY($2) RETURNING trigger_id, trigger',
        [user, group.map(p => p.trigger_id), turnId])).rows.map(r => [r.trigger_id as string, r.trigger]))
      const event = control ? { type: 'bot.project.command', project_command: { turn_id: turnId, ...control } }
        : { type: 'bot.turn', turn: { turn_id: turnId, triggers: group.map(p => taken.get(p.trigger_id)) } }
      await events.publish(active.device_id!, event, c)
    }
    // Messages are waiting on an offline device, whether or not a turn is already out to it.
    if (!(await online(c, active.device_id!)) && !active.offline_noticed_at) {
      // Once per offline spell: the turn waits on the device's stream; tell the user and offer the switch back.
      const name = active.display_name ?? (await c.query('SELECT name FROM devices WHERE device_id = $1', [active.device_id])).rows[0]?.name ?? active.device_id
      await fanOut(c, user, [{
        id: id('out_offline'), channel: { source: 'client', thread: 'main', address: {} }, kind: 'notice', at: new Date().toISOString(),
        text: `你的 bot 主力环境在「${name}」上，目前离线。需要模型的消息已排队，设备回线后处理；也可以一键切回云端。`,
        actions: [{ id: 'switch_to_cloud', kind: 'deeplink', label: '切回云端', url: `${SWITCH_LINK}?instance=${cloudId(user)}&force=1` }]
      }])
      await c.query('UPDATE bot_instances SET offline_noticed_at = now() WHERE instance_id = $1', [active.instance_id])
    }
  }

  // ---------- instances ----------
  app.get('/v1/bot/instances', async req => {
    const a = await d.deviceAuth(req)
    return tx(db, async c => { await lockUser(c, a.user); await ensureCloud(c, a.user); return (await instances(c, a.user)).map(view) })
  })
  app.post('/v1/bot/instances', async (req, reply) => {
    const a = await d.deviceAuth(req)
    const b = d.body(req, 'api#/$defs/bot_instance_register')
    const dev = (await db.query('SELECT org_user_id, state, name FROM devices WHERE device_id = $1', [b.device_id])).rows[0]
    if (!dev || dev.org_user_id !== a.user || dev.state !== 'approved') throw new HttpError(403, 'forbidden', 'device must be an approved device of the caller')
    const result = await tx(db, async c => {
      await lockUser(c, a.user); await ensureCloud(c, a.user)
      const instanceId = id('bi')
      const inserted = await c.query(`INSERT INTO bot_instances(instance_id, org_user_id, kind, device_id, display_name, state) VALUES ($1, $2, 'device', $3, $4, 'standby')
        ON CONFLICT (org_user_id, device_id) DO UPDATE SET display_name = COALESCE(EXCLUDED.display_name, bot_instances.display_name), last_seen = now()
        RETURNING (xmax = 0) AS fresh`,
      [instanceId, a.user, b.device_id, b.display_name ?? dev.name])
      const row = (await c.query('SELECT * FROM bot_instances WHERE org_user_id = $1 AND device_id = $2', [a.user, b.device_id])).rows[0]
      // A member whose cloud bot is active and has already run (a runner was claimed or a turn taken) keeps it.
      const cloudInUse = (await c.query(`SELECT 1 FROM bot_instances WHERE instance_id = $1 AND state = 'active'
        AND (EXISTS (SELECT 1 FROM bot_daily_runners WHERE org_user_id = $2) OR EXISTS (SELECT 1 FROM bot_turns WHERE instance_id = $1))`,
      [cloudId(a.user), a.user])).rowCount! > 0
      return { row, fresh: inserted.rows[0]?.fresh === true, cloudInUse }
    })
    // ADR 0008 决定 7: policy daily_bot.default_primary defaults to device — a member's first approved
    // device registers as primary when they have never run one before (fresh insert of the first device
    // instance). Explicit later switches are honoured because re-registration updates in place instead.
    if (result.fresh && !result.cloudInUse) {
      try {
        const rules = (await snapshot(db, d.cfg.orgId, { org_user_id: a.user })).rules?.daily_bot ?? {}
        if (rules.default_primary !== 'cloud') {
          const siblings = await db.query("SELECT 1 FROM bot_instances WHERE org_user_id=$1 AND kind='device' AND instance_id<>$2", [a.user, result.row.instance_id])
          if (!siblings.rowCount) await activate(a, result.row.instance_id, {}, 'first-device')
        }
      } catch (e) {
        app.log.warn(`first-device primary activation of ${result.row.instance_id}: ${(e as Error).message}`)
      }
    }
    return reply.code(201).send(view(result.row))
  })
  app.post('/v1/bot/instances/:id/activate', async req => {
    const a = await d.deviceAuth(req)
    const b = d.body(req, 'api#/$defs/bot_activate')
    return activate(a, (req.params as Record<string, string>).id, b)
  })
  /**
   * Makes an instance the active one (architecture 4.6). The caller is a device of the user, or the user acting from
   * WeCom (no device): that way only the cloud instance can be chosen, and the lease is taken on the user's behalf.
   */
  async function activate(a: Caller, instanceId: string, b: { force?: boolean }, via = 'client', once?: (c: pg.PoolClient) => Promise<boolean>) {
    let leftCloud = false
    // Leaving the cloud: its engine hands over what it changed first, while the lease is still the cloud's (best effort;
    // a switch that is then refused only cost the engine a restart).
    const before = (await db.query("SELECT * FROM bot_instances WHERE org_user_id = $1 AND state = 'active'", [a.user])).rows[0] as InstanceRow | undefined
    if (before?.kind === 'cloud' && instanceId !== cloudId(a.user)) await d.beforeCloudLeaves?.(a.user).catch(() => {})
    // Leaving a device, from somewhere else: that device hands over too, if it is there to. (Switched from the device
    // itself, it did so before asking.) Like the cloud's, best effort: a switch then refused (or an old WeCom card that
    // `once` turns down) only cost that device's engine a restart.
    if (before?.kind === 'device' && instanceId !== before.instance_id && before.device_id !== a.device)
      await deviceHandsOver(a.user, before).catch(e => app.log.warn(`hand-over of ${before.instance_id}: ${(e as Error).message}`))
    const result = await tx(db, async c => {
      await lockUser(c, a.user); await ensureCloud(c, a.user)
      // `once` runs under the user's lock and commits with the switch; false means this request was already carried out.
      if (once && !(await once(c))) return undefined
      const all = await instances(c, a.user)
      const target = all.find(i => i.instance_id === instanceId)
      if (!target) throw new HttpError(404, 'not_found', 'instance not found')
      const current = all.find(i => i.state === 'active')
      if (current?.instance_id === target.instance_id) return view(target)
      if (!a.device && target.kind !== 'cloud') throw new HttpError(403, 'forbidden', 'only the cloud instance can be chosen without a device')
      if (target.kind === 'device') {
        const dev = (await c.query('SELECT state FROM devices WHERE device_id = $1', [target.device_id])).rows[0]
        if (dev?.state !== 'approved') throw new HttpError(403, 'forbidden', 'the device is no longer approved')
        if (target.device_id !== a.device && !(await online(c, target.device_id!))) throw new HttpError(403, 'forbidden', 'the target device must be online to take over the bot')
      }
      if (current?.kind === 'device' && current.device_id !== a.device && !b.force && !(await online(c, current.device_id!)))
        throw new HttpError(409, 'lease_conflict', 'the active device instance is unreachable; retry with force to reclaim', { current: view(current) })
      // Move the bot-workspace lease: hand it over with the cloud's token when the cloud holds it, otherwise the user
      // takes it from the device side (a reclaim made from the caller's device, audited).
      const to: Holder = target.kind === 'cloud' ? { kind: 'cloud_bot', id: target.instance_id } : { kind: 'device', id: target.device_id! }
      const held = (await c.query('SELECT lease_token FROM bot_cloud_leases WHERE org_user_id = $1', [a.user])).rows[0]
      let lease: any
      if (held && current?.kind === 'cloud') lease = await d.syncAs(a.user, 'POST', `${botLease(a.user)}/transfer`, { lease_token: held.lease_token, to }).catch(() => undefined)
      const reason = `${b.force ? 'forced primary switch' : `primary switch to ${target.instance_id}`}${via === 'client' ? '' : ` (from ${via})`}`
      if (!lease) lease = a.device ? await d.syncAsDevice(a, 'POST', `${botLease(a.user)}/reclaim`, { to, reason }) : await d.syncAs(a.user, 'POST', `${botLease(a.user)}/reclaim`, { to, reason })
      if (target.kind === 'cloud') {
        await c.query(`INSERT INTO bot_cloud_leases(org_user_id, lease_token, generation) VALUES ($1, $2, $3)
          ON CONFLICT (org_user_id) DO UPDATE SET lease_token = EXCLUDED.lease_token, generation = EXCLUDED.generation`, [a.user, lease.lease_token, lease.generation])
        // Back in the cloud: its engine starts and replays what happened on the device before anything else (daily.ts),
        // and the cloud fires no schedule until then (its copy is from before the device).
        await c.query(`INSERT INTO bot_daily_runners(org_user_id, catch_up) VALUES ($1, true)
          ON CONFLICT (org_user_id) DO UPDATE SET catch_up = true`, [a.user])
      } else await c.query('DELETE FROM bot_cloud_leases WHERE org_user_id = $1', [a.user])
      // An unfinished turn goes back in the queue for the new instance.
      const open = (await c.query("UPDATE bot_turns SET state = 'cancelled', closed_at = now() WHERE org_user_id = $1 AND state = 'open' RETURNING turn_id", [a.user])).rows
      if (open.length) await c.query('UPDATE bot_triggers SET turn_id = NULL WHERE org_user_id = $1 AND turn_id = ANY($2) AND NOT done', [a.user, open.map(r => r.turn_id)])
      await c.query("UPDATE bot_instances SET state = 'standby', lease_generation = NULL WHERE org_user_id = $1 AND state = 'active'", [a.user])
      const row = (await c.query("UPDATE bot_instances SET state = 'active', lease_generation = $2, last_seen = now(), offline_noticed_at = NULL WHERE instance_id = $1 RETURNING *", [target.instance_id, lease.generation])).rows[0]
      if (b.force) await audit(c, { origin: 'bothost', actor: a.user, action: 'bot.force_switch', resource: `bot:${a.user}`, reason: `to ${target.instance_id}${current ? ` from ${current.instance_id}` : ''}${via === 'client' ? '' : ` via ${via}`}` })
      await toUser(c, a.user, { type: 'bot.instance', instance: view(row) })
      await dispatch(c, a.user)
      leftCloud = current?.kind === 'cloud'
      return view(row)
    })
    if (leftCloud) d.onCloudLeft?.(a.user)
    return result
  }
  /**
   * Asks the device that runs the bot to hand over (bot.handover): its engine pushes what it changed, including reminders
   * its host fired that the engine had not heard of, and exits. Waits until the device says so, up to handOverS. An
   * offline device is not waited for: what it did meanwhile loses to the cloud when it is back (the forced switch).
   */
  async function deviceHandsOver(user: string, from: InstanceRow) {
    if (!(await online(db, from.device_id!))) return
    const handover = id('ho')
    await tx(db, async c => {
      await c.query("DELETE FROM bot_handovers WHERE org_user_id = $1 AND created_at < now() - interval '1 day'", [user])
      await c.query('INSERT INTO bot_handovers(handover_id, org_user_id, instance_id) VALUES ($1, $2, $3)', [handover, user, from.instance_id])
      await toDevice(c, user, from.device_id!, { type: 'bot.handover', handover: { handover_id: handover, instance_id: from.instance_id } })
    })
    const until = Date.now() + d.cfg.handOverS * 1000
    while (Date.now() < until) {
      if ((await db.query('SELECT 1 FROM bot_handovers WHERE handover_id = $1 AND done_at IS NOT NULL', [handover])).rowCount) return
      await new Promise(r => setTimeout(r, 250))
    }
    app.log.warn(`${from.instance_id} did not hand over within ${d.cfg.handOverS} s; switching anyway`)
  }
  app.post('/v1/bot/instances/:id/handed_over', async (req, reply) => {
    const a = await d.deviceAuth(req)
    const b = d.body(req, 'api#/$defs/bot_handed_over')
    const r = await db.query(`UPDATE bot_handovers h SET done_at = now() FROM bot_instances i
      WHERE h.handover_id = $1 AND h.instance_id = $2 AND i.instance_id = h.instance_id AND i.org_user_id = $3 AND i.device_id = $4`,
    [b.handover_id, (req.params as Record<string, string>).id, a.user, a.device])
    if (!r.rowCount) throw new HttpError(404, 'not_found', 'no such hand-over for this device')
    return reply.code(204).send()
  })

  // ---------- sources ----------
  app.post('/v1/bot/messages', async (req, reply) => {
    const a = await d.deviceAuth(req)
    const b = d.body(req, 'api#/$defs/client_message')
    const thread = b.thread_id ?? 'main'
    const trigger = {
      id: `trg_client_${sha256(`${a.user}|${b.client_msg_id}`).slice(0, 32)}`, source: 'client', threads: [{ source: 'client', id: thread }],
      actor: { source: 'client', id: a.user }, human: true, addressed: 'direct', at: new Date().toISOString(), text: b.text,
      channel: { source: 'client', thread, address: { device: a.device } }, meta: { client_msg_id: b.client_msg_id }
    }
    const stored = await tx(db, async c => {
      if (await route(c, a.user, trigger)) return trigger
      return (await c.query('SELECT trigger FROM bot_triggers WHERE org_user_id = $1 AND trigger_id = $2', [a.user, trigger.id])).rows[0].trigger
    })
    return reply.code(202).send(stored)
  })
  app.post('/v1/deliveries', async (req, reply) => {
    const a = await d.bizAuth(req, 'inbox.post:')
    if (a.user === ORG_BOT) throw new HttpError(403, 'forbidden', 'the org bot only observes')
    const b = d.body(req, 'api#/$defs/delivery_request')
    if (a.scope !== `inbox.post:${b.to_org_user_id}`) throw new HttpError(403, 'forbidden', `scope ${a.scope} does not cover ${b.to_org_user_id}`)
    if (!(await db.query('SELECT 1 FROM users WHERE org_user_id = $1 AND left_at IS NULL', [b.to_org_user_id])).rowCount) throw new HttpError(404, 'not_found', 'no such member')
    const trigger = {
      id: id('trg_delivery'), source: 'delivery', threads: [{ source: 'delivery', id: a.user }], actor: { source: 'delivery', id: a.user },
      human: false, at: new Date().toISOString(), text: b.text, meta: { kind: b.kind ?? 'info', ...(b.ticket_id ? { ticket_id: b.ticket_id } : {}) }
    }
    await tx(db, async c => {
      await route(c, b.to_org_user_id, trigger)
      await audit(c, { origin: 'delivery', actor: a.user, action: 'delivery.post', resource: `user:${b.to_org_user_id}` })
    })
    return reply.code(202).send(trigger)
  })

  app.post('/v1/bot/project/commands/:id/ack', async (req, reply) => {
    const a = await d.deviceAuth(req)
    const b = d.body(req, 'api#/$defs/project_control_ack')
    await tx(db, async c => {
      await lockUser(c, a.user)
      const eventId = (req.params as Record<string, string>).id
      const info = (await c.query(`SELECT t.state, i.device_id, i.state AS instance_state FROM bot_turns t
        JOIN bot_instances i USING (instance_id) JOIN bot_triggers bt ON bt.turn_id = t.turn_id
        WHERE t.turn_id = $1 AND t.org_user_id = $2 AND bt.project_control->>'event_id' = $3`,
      [b.turn_id, a.user, eventId])).rows[0]
      if (info?.device_id !== a.device || info?.state === 'cancelled')
        throw new HttpError(409, 'conflict', 'project control is not this device turn')
      if (info.state === 'done') return
      if (info.instance_state !== 'active') throw new HttpError(409, 'conflict', 'project control moved to the active instance')
      await c.query("UPDATE bot_turns SET state = 'done', closed_at = now() WHERE turn_id = $1", [b.turn_id])
      await c.query('UPDATE bot_triggers SET done = true WHERE turn_id = $1', [b.turn_id])
      await dispatch(c, a.user)
    })
    return reply.code(204).send()
  })

  // ---------- outbox and quick actions ----------
  app.post('/v1/bot/outbox', async req => {
    const a = await d.deviceAuth(req)
    const b = d.body(req, 'api#/$defs/outbox_post')
    return tx(db, async c => {
      await lockUser(c, a.user)
      const active = (await c.query("SELECT * FROM bot_instances WHERE org_user_id = $1 AND state = 'active'", [a.user])).rows[0] as InstanceRow | undefined
      if (active?.kind !== 'device' || active.device_id !== a.device) throw new HttpError(403, 'forbidden', 'only the active device instance may post outbox messages')
      if (b.turn_id) {
        // The answer to a turn this instance was given and that is still open (or a retry of one it closed); a turn
        // cancelled by a switch was requeued and its answer must not go out.
        const turn = (await c.query('SELECT instance_id, state FROM bot_turns WHERE turn_id = $1 AND org_user_id = $2', [b.turn_id, a.user])).rows[0]
        if (!turn || turn.instance_id !== active.instance_id || turn.state === 'cancelled')
          throw new HttpError(409, 'conflict', `turn ${b.turn_id} is not an open turn of this instance`)
        if ((await c.query('SELECT 1 FROM bot_triggers WHERE turn_id = $1 AND project_control IS NOT NULL', [b.turn_id])).rowCount)
          throw new HttpError(409, 'conflict', 'a project control requires an engine acknowledgement')
      }
      const n = await fanOut(c, a.user, b.messages, b.turn_id)
      if (b.turn_id) {
        const closed = await c.query("UPDATE bot_turns SET state = 'done', closed_at = now() WHERE turn_id = $1 AND org_user_id = $2 AND state = 'open'", [b.turn_id, a.user])
        if (closed.rowCount) await c.query('UPDATE bot_triggers SET done = true WHERE org_user_id = $1 AND turn_id = $2', [a.user, b.turn_id])
      }
      await c.query('UPDATE bot_instances SET last_seen = now(), offline_noticed_at = NULL WHERE instance_id = $1', [active.instance_id])
      await dispatch(c, a.user)
      return { accepted: n }
    })
  })
  app.post('/v1/bot/actions/:id', async (req, reply) => {
    const a = await d.deviceAuth(req)
    const b = d.body(req, 'api#/$defs/action_response')
    await tx(db, c => settle(c, a.user, b.message_id, (req.params as Record<string, string>).id, b.kind))
    return reply.code(204).send()
  })
  /**
   * Settles a confirm / reject / later action of one of the user's messages: once, and without waking the engine
   * unless the message asked to hear of it (settlement "report"; see DailyHost: action.settled). The same action again
   * is fine; another action of an already settled message is a conflict. Returns the action.
   */
  async function settle(c: pg.PoolClient, user: string, messageId: string, actionId: string, kind: string, via = 'client') {
    const msg = (await c.query('SELECT message FROM bot_outbox WHERE org_user_id = $1 AND message_id = $2', [user, messageId])).rows[0]?.message
    if (!msg) throw new HttpError(404, 'not_found', 'message not found')
    const action = (msg.actions ?? []).find((x: any) => x.id === actionId && x.kind === kind)
    if (!action) throw new HttpError(400, 'invalid_request', `message has no ${kind} action ${actionId}`)
    // A message that asked to hear of it (settlement "report") is how the engine learns the person's choice: the row
    // waits, unacknowledged, until the engine has answered action.settled.
    const report = msg.settlement === 'report'
    const ins = await c.query('INSERT INTO bot_actions(org_user_id, message_id, action_id, kind, report) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING', [user, messageId, actionId, kind, report])
    if (!ins.rowCount) {
      const prev = (await c.query('SELECT action_id FROM bot_actions WHERE org_user_id = $1 AND message_id = $2', [user, messageId])).rows[0]
      if (prev.action_id !== actionId) throw new HttpError(409, 'conflict', `message ${messageId} was already settled with ${prev.action_id}`)
      return action
    }
    await audit(c, { origin: 'bothost', actor: user, action: `bot.action_${kind}`, resource: `message:${messageId}/${actionId}`, ...(via === 'client' ? {} : { reason: `via ${via}` }) })
    // The user's other surfaces (devices) learn that the message is settled.
    await toUser(c, user, { type: 'outbox.settled', settled: { message_id: messageId, action_id: actionId, kind } })
    // The engine is told (or its runner asked for) once this is committed.
    if (report) await c.query("SELECT pg_notify('cloister_bot_wake', $1)", [user])
    // A ticket-bound message gets a follow-up Trigger on the same source and thread (daily-tools host interface).
    // daily.ts consumes reportable plan buttons via plan.update. Replaying the
    // label as human input could reopen a returned Issue or dispatch twice.
    if (msg.ticketId && !(report && msg.meta?.plan === msg.ticketId)) {
      await route(c, user, {
        id: `trg_action_${sha256(`${messageId}|${actionId}`).slice(0, 32)}`, source: msg.channel.source,
        threads: [{ source: msg.channel.source, id: msg.channel.thread }], actor: { source: msg.channel.source, id: user }, human: true,
        at: new Date().toISOString(), text: action.label, channel: msg.channel, meta: { action: { messageId, actionId, kind } }
      })
    }
    return action
  }

  // ---------- WeCom (wecom.ts calls these) ----------
  /** A member's direct message on WeCom: a Trigger in the same Thread as their client messages, answered on WeCom. */
  async function wecomText(user: string, name: string, m: { msgId: string; text: string; agentId: string; wecomUserId?: string }) {
    const touser = m.wecomUserId ?? user
    const trigger = {
      id: `trg_wecom_${sha256(`${user}|${m.msgId}`).slice(0, 32)}`, source: 'wecom', threads: [{ source: 'client', id: 'main' }, { source: 'wecom', id: touser }],
      actor: { source: 'wecom', id: user, name }, human: true, addressed: 'direct', at: new Date().toISOString(), text: m.text,
      channel: { source: 'wecom', thread: touser, address: { touser } }, meta: { msg_id: m.msgId, agent_id: m.agentId }
    }
    await tx(db, c => route(c, user, trigger))
  }
  /**
   * A message in a WeCom group chat: a Trigger for the org bot (source wecom-group, no channel: nobody answers in the
   * group). Group content is untrusted: only messages of members who joined count, and a chat that floods is cut off.
   */
  async function wecomGroupText(m: { chatId: string; from: string; msgId: string; text: string }, limits: { perMin: number; botName?: string }) {
    const u = await resolveWecomMember(db, m.from)
    if (!u || u.left_at) return false
    const recent = Number((await db.query(`SELECT count(*) AS n FROM bot_triggers WHERE org_user_id = $1 AND trigger->'meta'->>'chat_id' = $2
      AND created_at > now() - interval '60 seconds'`, [ORG_BOT, m.chatId])).rows[0].n)
    if (recent >= limits.perMin) return false
    const trigger = {
      id: `trg_wgroup_${sha256(`${m.chatId}|${m.msgId}`).slice(0, 32)}`, source: 'wecom-group', threads: [{ source: 'wecom-group', id: m.chatId }],
      actor: { source: 'wecom', id: u.org_user_id, name: u.display_name ?? u.org_user_id }, human: true, ...(limits.botName && m.text.includes(`@${limits.botName}`) ? { addressed: 'mention' } : {}),
      at: new Date().toISOString(), text: m.text, meta: { chat_id: m.chatId, msg_id: m.msgId }
    }
    return tx(db, c => route(c, ORG_BOT, trigger))
  }
  /** Cross-member delivery to a colleague's Alcove Index / daily bot by org_user_id, wecom_userid, or display_name. */
  async function wecomDeliver(fromUser: string, fromName: string, targetQuery: string, text: string): Promise<{ ok: boolean; targetName?: string; reason?: string }> {
    const q = targetQuery.trim()
    if (!q || !text.trim()) return { ok: false, reason: '请提供接收人和消息内容。' }
    const rows = (await db.query<{ org_user_id: string; display_name: string }>(
      `SELECT org_user_id, display_name FROM users
       WHERE left_at IS NULL AND (lower(org_user_id) = lower($1) OR lower(wecom_userid) = lower($1) OR lower(display_name) = lower($1))
       ORDER BY (lower(org_user_id) = lower($1)) DESC, (lower(wecom_userid) = lower($1)) DESC
       LIMIT 2`,
      [q]
    )).rows
    if (!rows.length) return { ok: false, reason: `未找到组织成员「${q}」。` }
    if (rows.length > 1 && rows[0]!.org_user_id.toLowerCase() !== q.toLowerCase()) {
      return { ok: false, reason: `有多个成员匹配「${q}」，请改用成员 ID 指定。` }
    }
    const target = rows[0]!
    const trigger = {
      id: `trg_deliv_${id('d')}`,
      source: 'delivery',
      threads: [{ source: 'client', id: 'main' }],
      actor: { source: 'delivery', id: fromUser, name: fromName },
      human: true,
      addressed: 'direct',
      at: new Date().toISOString(),
      text: text.trim().slice(0, 4000),
      channel: { source: 'client', thread: 'main', address: {} },
      meta: { from_user: fromUser, from_name: fromName }
    }
    await tx(db, async c => {
      await route(c, target.org_user_id, trigger)
      await audit(c, { origin: 'bothost', actor: fromUser, action: 'bot.deliver', resource: `user:${target.org_user_id}`, reason: 'cross-member delivery' })
    })
    return { ok: true, targetName: target.display_name || target.org_user_id }
  }
  /** A button or numbered answer on WeCom. Never throws: the label says what happened. */
  async function wecomAction(user: string, messageId: string, actionId: string, kind: string): Promise<{ ok: boolean; label: string }> {
    try {
      if (actionId === SWITCH_ACTION) {
        // Settled once per notice, in the transaction that makes the switch: a callback WeCom repeats, or a click on
        // an old card, must not take the bot away from a device the member chose afterwards.
        await activate({ user }, cloudId(user), { force: true }, 'wecom', async c =>
          !!(await c.query('INSERT INTO bot_actions(org_user_id, message_id, action_id, kind) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [user, messageId, actionId, kind])).rowCount)
        return { ok: true, label: '已切回云端' }
      }
      const action = await tx(db, c => settle(c, user, messageId, actionId, kind, 'wecom'))
      return { ok: true, label: action.label }
    } catch (e) {
      const code = (e as any).code
      if (code === 'conflict') return { ok: false, label: '这条已经处理过了' }
      app.log.warn(`wecom action ${actionId} on ${messageId}: ${(e as Error).message}`)
      return { ok: false, label: '没有处理成功，请到 Alcove 里操作' }
    }
  }

  // ---------- local tasks (1.3.0; the engine side is in daily.ts) ----------
  /** Publishes to one device of the user, under the same lock order as toUser. */
  async function toDevice(c: pg.PoolClient, user: string, device: string, ev: Record<string, unknown>) {
    await lockDevices(c, user)
    await events.publish(device, ev, c)
  }
  /** The user's approved devices whose event stream is live. */
  async function onlineDevices(q: Queryable, user: string) {
    return (await q.query(`SELECT d.device_id FROM devices d JOIN device_presence p USING (device_id)
      WHERE d.org_user_id = $1 AND d.state = 'approved' AND p.seen_at > now() - make_interval(secs => $2) ORDER BY d.device_id`,
    [user, d.cfg.presenceWindowS])).rows.map(r => r.device_id as string)
  }
  const localTask = async (c: pg.PoolClient, user: string, taskId: string) =>
    (await c.query('SELECT * FROM bot_local_tasks WHERE org_user_id = $1 AND task_id = $2 FOR UPDATE', [user, taskId])).rows[0]
  app.post('/v1/bot/local-tasks/:id/answer', async req => {
    const a = await d.deviceAuth(req)
    const b = d.body(req, 'api#/$defs/local_task_answer')
    const taskId = (req.params as Record<string, string>).id
    if (!a.device) throw new HttpError(403, 'forbidden', 'only a device answers a local task')
    if (b.accepted && !b.workspace_id) throw new HttpError(400, 'invalid_request', 'workspace_id is required to accept')
    if (b.cloud_task_id && !b.accepted) throw new HttpError(400, 'invalid_request', 'cloud_task_id comes with an accepted answer')
    await tx(db, async c => {
      await lockUser(c, a.user)
      // Before the local task row: the task event pusher takes this lock first too (cloudtask.ts).
      if (b.cloud_task_id) await lockPush(c, b.cloud_task_id)
      const row = await localTask(c, a.user, taskId)
      if (!row) throw new HttpError(404, 'not_found', 'no such local task')
      const want = b.accepted ? 'accepted' : 'declined'
      if (row.state !== 'requested') {
        // A retry of this device's own answer is fine; anything else was settled already.
        if (row.device_id === a.device && row.state === want && (row.cloud_task_id ?? undefined) === b.cloud_task_id) return
        throw new HttpError(409, 'conflict', `local task ${taskId} is already ${row.state}`)
      }
      if (new Date(row.expires_at).getTime() < Date.now()) throw new HttpError(409, 'conflict', `local task ${taskId} expired`)
      if (b.cloud_task_id) {
        // The member's own task, on the workspace the answer names, dispatched for this Ticket and still alive.
        const t = (await c.query("SELECT org_user_id, workspace_id, state, spec->>'ticket_id' AS ticket_id FROM tasks WHERE task_id = $1", [b.cloud_task_id])).rows[0]
        if (!t || t.org_user_id !== a.user) throw new HttpError(404, 'not_found', `no such cloud task ${b.cloud_task_id}`)
        if (t.workspace_id !== b.workspace_id || t.ticket_id !== row.ticket_id) throw new HttpError(400, 'invalid_request', `cloud task ${b.cloud_task_id} was not dispatched for this ticket on ${b.workspace_id}`)
        if ((await c.query('SELECT 1 FROM bot_local_tasks WHERE cloud_task_id = $1', [b.cloud_task_id])).rowCount) throw new HttpError(409, 'conflict', `cloud task ${b.cloud_task_id} already stands for a local task`)
      }
      await c.query(`UPDATE bot_local_tasks SET state = $3, device_id = $4, workspace_id = $5, reason = $6, cloud_task_id = $7, answered_at = now()
        WHERE org_user_id = $1 AND task_id = $2`, [a.user, taskId, want, a.device, b.accepted ? b.workspace_id : null, b.reason ?? null, b.cloud_task_id ?? null])
      await toUser(c, a.user, { type: 'local_task', local_task: { task_id: taskId, op: 'settled', state: want, device_id: a.device } })
      await audit(c, { origin: 'bothost', actor: a.user, action: `bot.local_task_${b.accepted ? 'accept' : 'decline'}`, resource: `local_task:${taskId}`, workspace_id: b.workspace_id,
        reason: b.reason ?? (b.cloud_task_id ? `device ${a.device}, in the cloud as ${b.cloud_task_id}` : `device ${a.device}`) })
      // What the cloud task reported before this answer linked it.
      if (b.cloud_task_id) {
        const evs = (await c.query('SELECT event FROM task_events WHERE task_id = $1 ORDER BY seq', [b.cloud_task_id])).rows.map(r => r.event)
        await relayCloud(c, a.user, taskId, evs)
      }
    })
    return { accepted: 1 }
  })
  app.post('/v1/bot/local-tasks/:id/updates', async req => {
    const a = await d.deviceAuth(req)
    const b = d.body(req, 'api#/$defs/local_task_update')
    const taskId = (req.params as Record<string, string>).id
    const n = await tx(db, async c => {
      const row = await localTask(c, a.user, taskId)
      if (!row) throw new HttpError(404, 'not_found', 'no such local task')
      if (row.device_id !== a.device || (row.state !== 'accepted' && row.state !== 'ended')) throw new HttpError(403, 'forbidden', 'only the device that accepted the task reports on it')
      const ins = await c.query('INSERT INTO bot_local_task_updates(org_user_id, task_id, event_id, event) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
        [a.user, taskId, b.event.id, b.event])
      if (row.cloud_task_id) throw new HttpError(403, 'forbidden', 'a task running in the cloud reports through its own events')
      if (ends(b.event))
        await c.query("UPDATE bot_local_tasks SET state = 'ended' WHERE org_user_id = $1 AND task_id = $2", [a.user, taskId])
      // The replica holding the engine relays it (or one starts a runner).
      if (ins.rowCount) await c.query("SELECT pg_notify('cloister_bot_wake', $1)", [a.user])
      return ins.rowCount ?? 0
    })
    return { accepted: n }
  })

  /**
   * The cloud's token for the bot-workspace lease, for pushing the cloud engine's changes. While the cloud instance is the
   * active one and holds no live lease (it is active by default without ever taking one, or its lease ran out between
   * runners), it takes the lease for itself, under the user's lock so a switch to a device cannot interleave. Undefined
   * when a device runs the bot: what the cloud engine still pushes then is merged as a non-holder's.
   */
  async function cloudLease(user: string, renew = false): Promise<string | undefined> {
    return tx(db, async c => {
      await lockUser(c, user)
      const held = (await c.query('SELECT lease_token FROM bot_cloud_leases WHERE org_user_id = $1', [user])).rows[0]?.lease_token as string | undefined
      if (held && !renew) return held
      const active = (await c.query("SELECT kind FROM bot_instances WHERE org_user_id = $1 AND state = 'active'", [user])).rows[0]
      if (active && active.kind !== 'cloud') return undefined
      const lease = await d.syncAs(user, 'POST', `${botLease(user)}/reclaim`, { to: { kind: 'cloud_bot', id: cloudId(user) }, reason: 'the cloud instance runs the bot and takes its workspace lease' })
      await c.query(`INSERT INTO bot_cloud_leases(org_user_id, lease_token, generation) VALUES ($1, $2, $3)
        ON CONFLICT (org_user_id) DO UPDATE SET lease_token = EXCLUDED.lease_token, generation = EXCLUDED.generation`, [user, lease.lease_token, lease.generation])
      return lease.lease_token as string
    })
  }

  return { projectControl, route, fanOut, lockUser, cloudLease, tryLockUser, toUser, toDevice, onlineDevices, wecomText, wecomGroupText, wecomDeliver, wecomAction, attachWecom: (ch: WecomChannel) => { wecom = ch } }
}
