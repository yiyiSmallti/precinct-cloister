// WeCom (企业微信) channel of the bot host (SPEC 3.3 wecom Source; architecture 5.6; PRD F8).
//
// Two transports, one channel: a self-built app (messages arrive at its callback URL, sends go to its HTTP API), or a
// smart bot on its long connection (aibot.ts: the bot host dials out, both directions on one WebSocket). Everything
// below the transport — the queue, ordering, retries, the breaker, cards and numbered answers, who may talk — is shared.
//
// Inbound: the self-built app's callback (GET to verify the URL, POST for messages and events), signed and
// AES-encrypted the way WeCom does it; or the smart bot's message and card-click frames. A member's direct text message becomes a `wecom` Trigger in the same Thread
// as their client messages; a click on a card button, or a number answering a numbered text, settles the action here
// without waking the engine. A message that carries a ChatId is a group message and goes to the org bot (orgbot.ts).
//
// Outbound: an OutboxMessage whose channel is wecom, and proactive pushes of client-channel messages (attention
// always, result when none of the user's devices is online), are queued in bot_wecom_out in the transaction that
// stores them, and sent in order per user by a sender loop with retries, a circuit breaker and the policy's push hours.
// confirm / reject / later actions go out as a button card; when cards are not available they degrade to numbered text.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import pg from 'pg'
import { audit } from '@precinct/cloister-access/audit'
import { sha256 } from '@precinct/cloister-access/crypto'
import { tx, type Db, type Queryable } from '@precinct/cloister-access/db'
import { snapshot } from '@precinct/cloister-access/policy'
import { resolveWecomMember, resolveWecomTouser } from '@precinct/cloister-access/wecom-binding'
import type { Config } from './config.ts'
import { AibotConnection } from './aibot.ts'

export type WecomConfig = NonNullable<Config['wecom']>
type AppConfig = Extract<WecomConfig, { mode: 'app' }>

// ---------- callback crypto (WeCom "加解密方案") ----------
export class WecomCrypto {
  private key: Buffer
  private token: string
  private receiveId: string
  constructor(token: string, encodingAesKey: string, receiveId: string) {
    this.key = Buffer.from(encodingAesKey + '=', 'base64')
    if (this.key.length !== 32) throw new Error('WECOM_CALLBACK_AES_KEY must be the 43-character EncodingAESKey')
    this.token = token; this.receiveId = receiveId
  }
  signature(timestamp: string, nonce: string, encrypted: string) {
    return createHash('sha1').update([this.token, timestamp, nonce, encrypted].sort().join('')).digest('hex')
  }
  /** Returns the plain message, or null when the signature, padding or receive id does not check out. */
  open(signature: string, timestamp: string, nonce: string, encrypted: string): string | null {
    const want = this.signature(timestamp, nonce, encrypted)
    if (!signature || signature.length !== want.length || signature !== want) return null
    try {
      const d = createDecipheriv('aes-256-cbc', this.key, this.key.subarray(0, 16)); d.setAutoPadding(false)
      const raw = Buffer.concat([d.update(Buffer.from(encrypted, 'base64')), d.final()])
      const pad = raw[raw.length - 1]
      if (pad < 1 || pad > 32 || pad > raw.length) return null
      const body = raw.subarray(0, raw.length - pad)
      const len = body.readUInt32BE(16)
      if (20 + len > body.length) return null
      if (body.subarray(20 + len).toString() !== this.receiveId) return null
      return body.subarray(20, 20 + len).toString()
    } catch { return null }
  }
  /** Encrypts a plain message the way WeCom does (used by the fake WeCom in e2e and for passive replies). */
  seal(plain: string): string {
    const msg = Buffer.from(plain)
    const len = Buffer.alloc(4); len.writeUInt32BE(msg.length)
    const body = Buffer.concat([randomBytes(16), len, msg, Buffer.from(this.receiveId)])
    const pad = 32 - (body.length % 32)
    const c = createCipheriv('aes-256-cbc', this.key, this.key.subarray(0, 16)); c.setAutoPadding(false)
    return Buffer.concat([c.update(Buffer.concat([body, Buffer.alloc(pad, pad)])), c.final()]).toString('base64')
  }
}

/** One element of WeCom's flat callback XML (CDATA or plain text). */
export function xmlField(xml: string, tag: string): string | undefined {
  const m = new RegExp(`<${tag}>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([^<]*))</${tag}>`).exec(xml)
  return m ? (m[1] ?? m[2]) : undefined
}

// ---------- API client ----------
export class WecomApiError extends Error {
  errcode: number
  constructor(errcode: number, message: string) { super(message); this.errcode = errcode }
}
/** errcodes that will not go away by retrying: the recipient is unknown or outside the app's visible range. */
const PERMANENT = new Set([40003, 40031, 60011, 60111, 81013, 82001])
/** A card whose task_id WeCom has seen: it went out before, when a send's answer was lost (a timeout, a dropped long
 *  connection) and the send was tried again. task_id is per member and message, so it is this very card. Seen on the
 *  real smart bot (2026-11-18); the app API shares the errcode table. */
const CARD_ALREADY_SENT = 42014

export class WecomApi {
  private cfg: AppConfig
  private token?: { value: string; exp: number }
  constructor(cfg: AppConfig) { this.cfg = cfg }
  private async call(method: 'GET' | 'POST', path: string, params: Record<string, string>, body?: unknown): Promise<any> {
    const u = new URL(path, this.cfg.apiBase)
    u.search = new URLSearchParams(params).toString()
    let r: Response
    try {
      r = await fetch(u, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000) })
    } catch (e) { throw new WecomApiError(-1, `WeCom ${path}: ${(e as Error).message}`) }
    if (!r.ok) throw new WecomApiError(-1, `WeCom ${path} HTTP ${r.status}`)
    const j = await r.json().catch(() => ({ errcode: -1, errmsg: 'not JSON' })) as any
    if (j.errcode) throw new WecomApiError(j.errcode, `WeCom ${path}: ${j.errcode} ${j.errmsg ?? ''}`)
    return j
  }
  private async accessToken() {
    if (this.token && this.token.exp > Date.now()) return this.token.value
    const j = await this.call('GET', '/cgi-bin/gettoken', { corpid: this.cfg.corpId, corpsecret: this.cfg.secret })
    this.token = { value: j.access_token, exp: Date.now() + Math.max(60, (j.expires_in ?? 7200) - 300) * 1000 }
    return this.token.value
  }
  private async withToken<T>(fn: (t: string) => Promise<T>): Promise<T> {
    try { return await fn(await this.accessToken()) } catch (e) {
      if (e instanceof WecomApiError && (e.errcode === 40014 || e.errcode === 42001)) { this.token = undefined; return fn(await this.accessToken()) }
      throw e
    }
  }
  send(payload: Record<string, unknown>) {
    return this.withToken(t => this.call('POST', '/cgi-bin/message/send', { access_token: t }, { agentid: Number(this.cfg.agentId), ...payload }))
  }
  /** Replaces a clicked card's buttons with one greyed-out label. */
  updateCard(userid: string, responseCode: string, label: string) {
    return this.withToken(t => this.call('POST', '/cgi-bin/message/update_template_card', { access_token: t },
      { userids: [userid], agentid: Number(this.cfg.agentId), response_code: responseCode, button: { replace_name: label } }))
  }
}

// ---------- transports ----------
/** How the channel reaches WeCom. A send either resolves or throws a WecomApiError (errcode -1: transport). */
interface WecomTransport {
  /** Whether a send can go out from this replica now. */
  readonly ready: boolean
  sendText(touser: string, content: string): Promise<{ response_code?: string }>
  sendCard(touser: string, card: unknown): Promise<{ response_code?: string }>
  /** Shows the choice on a clicked card: `code` is the app's response_code, or the smart bot's click req_id. */
  settleCard(user: string, code: string, card: ReturnType<typeof renderCard>, label: string): Promise<void>
}

class AppTransport implements WecomTransport {
  readonly ready = true
  private api: WecomApi
  constructor(api: WecomApi) { this.api = api }
  sendText(touser: string, content: string) { return this.api.send({ touser, msgtype: 'text', text: { content } }) }
  sendCard(touser: string, card: unknown) { return this.api.send({ touser, msgtype: 'template_card', template_card: card }) }
  async settleCard(user: string, code: string, _card: unknown, label: string) { await this.api.updateCard(user, code, label) }
}

class AibotTransport implements WecomTransport {
  private conn: AibotConnection
  constructor(conn: AibotConnection) { this.conn = conn }
  get ready() { return this.conn.ready }
  // The smart bot has no plain-text send of its own; markdown shows ordinary text as it is.
  async sendText(touser: string, content: string) { await this.conn.sendTo(touser, { msgtype: 'markdown', markdown: { content } }); return {} }
  async sendCard(touser: string, card: unknown) { await this.conn.sendTo(touser, { msgtype: 'template_card', template_card: card }); return {} }
  // The update replaces the whole card: same title and text, the buttons give way to one showing the choice.
  async settleCard(_user: string, code: string, card: ReturnType<typeof renderCard>, label: string) {
    await this.conn.updateCard(code, { ...card, button_list: [{ text: label.slice(0, 10), style: 2, key: 'settled' }] })
  }
}

// ---------- outbound ----------
type Purpose = 'acknowledgement' | 'answer' | 'result' | 'attention'
export const purposeOf = (m: any): Purpose => m.purpose ?? ({ acknowledgement: 'acknowledgement', reply: 'answer', notice: 'attention' } as Record<string, Purpose>)[m.kind] ?? 'answer'
/** Id of the host's own action that switches the bot back to the cloud; on WeCom it is a button the host settles. */
export const SWITCH_ACTION = 'switch_to_cloud'
const QUICK = new Set(['confirm', 'reject', 'later'])
/** One take of an outbound row by a sender: the row, its attempts when taken, and when it was taken. */
interface Claim { seq: string; attempts: number; claimedAt: string }
/** The row is still in the take `$1..$3` (seq, attempts, claimed_at) describe. */
const CURRENT_CLAIM = "seq = $1 AND state = 'sending' AND attempts = $2 AND claimed_at = $3::timestamptz"
/**
 * A send that went out may still record itself after it outlived sendTimeoutS and was put back in the queue, as
 * long as no later take has claimed the row (claimed_at unchanged): otherwise the message would go out again.
 */
const SENT_CLAIM = "seq = $1 AND claimed_at = $3::timestamptz AND ((state = 'sending' AND attempts = $2) OR (state = 'pending' AND attempts = $2 + 1))"
const taskIdOf = (user: string, messageId: string) => `m_${sha256(`${user}|${messageId}`).slice(0, 40)}`

interface Option { n: number; action_id: string; kind: string; label: string }
/** The actions of a message a WeCom user can settle from the chat, numbered from 1. */
export function optionsOf(m: any): Option[] {
  const acts = (m.actions ?? []).filter((a: any) => QUICK.has(a.kind) || a.id === SWITCH_ACTION)
  return acts.map((a: any, i: number) => ({ n: i + 1, action_id: a.id, kind: a.kind, label: a.label }))
}
/** Text for WeCom: the message, links for deeplinks, and (text mode) the numbered choices. */
export function renderText(m: any, opts: Option[], numbered: boolean): string {
  const lines = [m.text]
  for (const a of m.actions ?? []) if (a.kind === 'deeplink' && a.id !== SWITCH_ACTION) lines.push(`${a.label}：${a.url}`)
  if (numbered && opts.length) lines.push('', '回复数字选择：', ...opts.map(o => `${o.n}. ${o.label}`))
  return lines.join('\n')
}
export function renderCard(user: string, m: any, opts: Option[]) {
  const [title, ...rest] = String(m.text).split('\n')
  // The card's buttons are the actions the host settles; links (to look at something in Alcove before deciding) go
  // into the text, as in the plain rendering.
  const links = (m.actions ?? []).filter((a: any) => a.kind === 'deeplink' && a.id !== SWITCH_ACTION).map((a: any) => `${a.label}：${a.url}`)
  return {
    card_type: 'button_interaction', task_id: taskIdOf(user, m.id),
    main_title: { title: title.slice(0, 36) || '待确认' }, sub_title_text: [(rest.join('\n') || m.text).slice(0, 600), ...links].join('\n'),
    button_list: opts.map(o => ({ text: o.label.slice(0, 10), style: o.kind === 'reject' ? 3 : o.kind === 'later' ? 2 : 1, key: `a:${o.action_id}` }))
  }
}

/** One formatter per time zone: making an Intl.DateTimeFormat costs far more than using one. */
const hourFormats = new Map<string, Intl.DateTimeFormat>()
/**
 * Whether the local time in `tz` is inside a "HH:MM-HH:MM" window (which may wrap past midnight). A window that
 * starts where it ends goes round the whole day, 24:00 is midnight, and a window that names no time of day (an hour
 * past 24, a minute past 59) sets no limit, as one that does not parse: the policy schema lets such windows through,
 * and none of them may hold proactive pushes back for ever.
 */
export function inHours(window: string | undefined, tz: string, now = Date.now()): boolean {
  const m = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(window ?? '')
  if (!m) return true
  const [h1, m1, h2, m2] = [m[1], m[2], m[3], m[4]].map(Number)
  const clock = (h: number, min: number) => min < 60 && (h < 24 || (h === 24 && min === 0))
  if (!clock(h1, m1) || !clock(h2, m2)) return true
  let f = hourFormats.get(tz)
  if (!f) hourFormats.set(tz, f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }))
  const p = f.formatToParts(now)
  const cur = Number(p.find(x => x.type === 'hour')!.value) * 60 + Number(p.find(x => x.type === 'minute')!.value)
  const from = (h1 * 60 + m1) % 1440, to = h2 * 60 + m2
  if (from === to % 1440) return true
  return from <= to ? cur >= from && cur < to : cur >= from || cur < to
}

export interface WecomDeps {
  cfg: Config
  db: Db
  log?: (msg: string) => void
  /** A member's direct text message, already admitted. */
  onText: (user: string, name: string, m: { msgId: string; text: string; agentId: string; wecomUserId?: string }) => Promise<void>
  /** A message in a group chat (the org bot's Source). */
  onGroupText?: (m: { chatId: string; from: string; msgId: string; text: string }) => Promise<void>
  /** Cross-member delivery to a colleague's Alcove Index / daily bot. */
  onDeliver?: (fromUser: string, fromName: string, target: string, text: string) => Promise<{ ok: boolean; targetName?: string; reason?: string }>
  /** Settles one of a message's actions for the user. Returns the label to show, or a refusal. */
  onAction: (user: string, messageId: string, actionId: string, kind: string) => Promise<{ ok: boolean; label: string }>
}

export class WecomChannel {
  /** The app's callback crypto; undefined for the smart bot, which has no callback. */
  readonly crypto?: WecomCrypto
  private transport: WecomTransport
  private conn?: AibotConnection
  private w: WecomConfig
  private d: WecomDeps
  private log: (msg: string) => void
  private listener?: pg.Client
  private timer?: NodeJS.Timeout
  private pumping?: Promise<void>
  private again = false
  private stopped = false
  // Circuit breaker of this replica's adapter: consecutive failed sends open it for a while.
  private failures = 0
  private openUntil = 0
  private policyCache = new Map<string, { at: number; rules: any }>()

  constructor(d: WecomDeps) {
    this.d = d; this.w = d.cfg.wecom!
    this.log = d.log ?? (m => console.log(m))
    const w = this.w
    if (w.mode === 'app') {
      this.crypto = new WecomCrypto(w.callbackToken, w.callbackAesKey, w.corpId)
      this.transport = new AppTransport(new WecomApi(w))
    } else {
      this.conn = new AibotConnection({
        url: w.wsUrl, botId: w.botId, secret: w.botSecret, databaseUrl: d.cfg.databaseUrl, log: this.log, onReady: () => this.pump(),
        inbound: {
          message: async m => {
            if (m.chatId) {
              if (m.type === 'text') {
                await this.recordActivity('group', m.chatId, m.from, m.msgId, m.text).catch(() => {})
                await this.d.onGroupText?.({ chatId: m.chatId, from: m.from, msgId: m.msgId, text: m.text })
              }
              return
            }
            await this.direct(m.from, m.type, m.msgId, m.text, w.botId, { forwarded: m.forwarded, title: m.title })
          },
          cardClick: m => this.cardEvent(m.from, m.taskId, m.key, m.reqId)
        }
      })
      this.transport = new AibotTransport(this.conn)
    }
  }

  get mode() { return this.w.mode }

  async start() {
    await this.listen()
    this.conn?.start()
    this.timer = setInterval(() => this.pump(), 1000); this.timer.unref()
    this.pump()
  }
  async stop() {
    this.stopped = true
    await this.conn?.stop()
    if (this.timer) clearInterval(this.timer)
    const l = this.listener; this.listener = undefined
    if (l) { l.removeAllListeners('end'); await l.end().catch(() => {}) }
    await this.pumping?.catch(() => {})
  }
  private async listen() {
    const client = new pg.Client({ connectionString: this.d.cfg.databaseUrl })
    const relisten = () => {
      if (this.stopped || this.listener !== client) return
      this.listener = undefined
      client.removeAllListeners('end'); client.end().catch(() => {})
      const retry = () => { if (!this.stopped) this.listen().catch(() => setTimeout(retry, 1000)) }
      retry()
    }
    client.on('error', relisten); client.on('end', relisten)
    client.on('notification', () => this.pump())
    await client.connect()
    await client.query('LISTEN cloister_wecom_out')
    this.listener = client
  }

  // ---------- policy ----------
  async rules(q: Queryable, user: string): Promise<any> {
    const hit = this.policyCache.get(user)
    if (hit && Date.now() - hit.at < 3000) return hit.rules
    const dept = (await q.query('SELECT department FROM users WHERE org_user_id = $1', [user])).rows[0]?.department ?? ''
    const rules = (await snapshot(q, this.d.cfg.orgId, { org_user_id: user, department: dept })).rules ?? {}
    this.policyCache.set(user, { at: Date.now(), rules })
    return rules
  }
  /** The channel is on for the user unless policy lists channels without wecom or turns the conversation off. */
  private enabled(rules: any) {
    const list = rules.channels?.enabled
    return !(Array.isArray(list) && !list.includes('wecom'))
  }

  // ---------- outbound ----------
  /**
   * Queues a stored outbox message for WeCom when it belongs there. Called in the transaction that stored the message
   * (fanOut), so a message is queued exactly when it was new.
   */
  async enqueue(c: pg.PoolClient, user: string, m: any, devicesOnline: () => Promise<boolean>) {
    const rules = await this.rules(c, user)
    if (!this.enabled(rules)) return false
    let proactive = false
    if (m.channel?.source !== 'wecom') {
      const p = purposeOf(m)
      if (this.w.silentProactive || rules.channels?.proactive_push === false) return false
      if (p === 'attention') proactive = true
      else if (p === 'result' && !(await devicesOnline())) proactive = true
      else return false
    }
    // A member's bot speaks on WeCom to that member's bound WeCom userid only. The address in the message comes from
    // the engine, on a device or in the cloud; one that names somebody else is not sent, or any member could have the
    // organization's app write to a colleague. Reaching a colleague is what deliveries are for.
    const touser = await resolveWecomTouser(c, user)
    if (!touser) { this.log(`wecom: ${m.id} of ${user} skipped (no bound WeCom account)`); return false }
    const named = m.channel?.source === 'wecom' ? m.channel.address?.touser : undefined
    if (named !== undefined && named !== touser && named !== user) { this.log(`wecom: ${m.id} of ${user} names another recipient; not sent`); return false }
    return this.queue(c, user, touser, m, proactive)
  }
  /** Queues a message straight to a WeCom user (host notices to people who are not members yet). */
  async queue(c: Queryable, user: string, touser: string, m: any, proactive = false) {
    const r = await c.query(`INSERT INTO bot_wecom_out(org_user_id, touser, message_id, message, proactive) VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (org_user_id, message_id) DO NOTHING`, [user, touser, m.id, m, proactive])
    if (r.rowCount) await c.query("SELECT pg_notify('cloister_wecom_out', $1)", [user])
    return !!r.rowCount
  }

  /** Sends what is due. One pump per replica at a time; replicas share the queue through row locks. */
  pump() {
    if (this.stopped) return
    if (this.pumping) { this.again = true; return }
    this.pumping = (async () => {
      do {
        this.again = false
        // eslint-disable-next-line no-await-in-loop
        while (!this.stopped && Date.now() >= this.openUntil && this.transport.ready && await this.sendOne().catch(e => { this.log(`wecom: ${(e as Error).message}`); return false })) { /* next */ }
      } while (this.again && !this.stopped)
    })().finally(() => { this.pumping = undefined })
  }
  /**
   * Takes the oldest due message whose user has nothing older in flight, writes what its buttons or numbers will
   * mean, and marks it on its way — all committed before the send call, so a member who answers while WeCom has not
   * answered us yet is still understood. Nothing is held while the message is sent: the lock on the outbound row is
   * released here, and a cleanup that deletes a member's rows meanwhile is not left waiting on this replica's send.
   * Returns the claimed message, `done` when it only settled queue bookkeeping, or undefined when nothing was due.
   */
  private async claim(): Promise<{ row: any; opts: Option[]; mode: 'card' | 'text'; claim: Claim } | 'done' | undefined> {
    return tx(this.d.db, async c => {
      // A send a stopped sender never finished goes back in the queue. WeCom's send has no idempotency key, so such
      // a message may go out twice; that is better than losing it without a trace.
      await c.query(`UPDATE bot_wecom_out SET state = 'pending', attempts = attempts + 1, not_before = clock_timestamp(),
        last_error = 'the sender stopped while sending' WHERE state = 'sending' AND claimed_at < now() - make_interval(secs => $1)`, [this.w.sendTimeoutS])
      // Oldest first per user: a row is taken only when no older row of the same user is still waiting or in flight.
      const rows = (await c.query(`SELECT o.* FROM bot_wecom_out o WHERE o.state = 'pending' AND o.not_before <= now()
        AND NOT EXISTS (SELECT 1 FROM bot_wecom_out p WHERE p.org_user_id = o.org_user_id AND p.state IN ('pending', 'sending') AND p.seq < o.seq AND NOT (p.proactive AND p.held))
        ORDER BY o.seq LIMIT 20 FOR UPDATE OF o SKIP LOCKED`)).rows
      for (const row of rows) {
        if (row.proactive) {
          // Push hours and the proactive switch are read when sending, so a policy change applies to queued pushes too.
          const rules = await this.rules(c, row.org_user_id)
          if (this.w.silentProactive || !this.enabled(rules) || rules.channels?.proactive_push === false) { await this.finish(c, row, 'dropped', 'proactive push turned off by policy'); return 'done' }
          const open = inHours(rules.daily_bot?.proactive_push_hours, this.d.cfg.timezone)
          // Held pushes step aside (they do not block the user's later messages) and are looked at again later.
          if (!open) { await c.query('UPDATE bot_wecom_out SET held = true, not_before = clock_timestamp() + make_interval(secs => $2) WHERE seq = $1', [row.seq, this.w.heldRecheckS]); continue }
          if (row.held) await c.query('UPDATE bot_wecom_out SET held = false WHERE seq = $1', [row.seq])
        }
        // The outbound row is locked before the prompt, the order a departure's cleanup uses (leave.ts).
        // What identifies this take of the row: a send that outlives sendTimeoutS is put back and taken again (attempts
        // goes up, claimed_at changes), and only the take that is still current may record how its send went.
        const claimedAt = (await c.query("UPDATE bot_wecom_out SET state = 'sending', claimed_at = clock_timestamp() WHERE seq = $1 RETURNING claimed_at::text AS at", [row.seq])).rows[0].at
        const claim: Claim = { seq: row.seq, attempts: row.attempts, claimedAt }
        const opts = optionsOf(row.message)
        const mode: 'card' | 'text' = opts.length && this.w.buttons ? 'card' : 'text'
        if (opts.length) {
          await c.query(`INSERT INTO bot_wecom_prompts(org_user_id, task_id, message_id, mode, options) VALUES ($1, $2, $3, $4, $5)
            ON CONFLICT (org_user_id, message_id) DO UPDATE SET mode = EXCLUDED.mode`,
          [row.org_user_id, taskIdOf(row.org_user_id, row.message.id), row.message.id, mode, JSON.stringify(opts)])
        }
        return { row, opts, mode, claim }
      }
      return undefined
    })
  }
  /** Sends one claimed message. Returns false when nothing was due. */
  private async sendOne(): Promise<boolean> {
    const claimed = await this.claim()
    if (!claimed) return false
    if (claimed === 'done') return true
    const { row, opts, claim } = claimed
    const m = row.message
    let mode = claimed.mode
    try {
      let res: any
      if (mode === 'card') {
        try { res = await this.transport.sendCard(row.touser, renderCard(row.org_user_id, m, opts)) }
        catch (e) {
          // Already in the chat: sending the numbered text as well would show the member the question twice. The
          // response_code of that first send is lost; a click carries its own.
          if (e instanceof WecomApiError && e.errcode === CARD_ALREADY_SENT) { res = {} }
          // Cards are not available to every app and client; anything but a transport or rate problem degrades to text.
          else if (!(e instanceof WecomApiError) || e.errcode === -1 || e.errcode === 45009 || PERMANENT.has(e.errcode)) throw e
          else {
            mode = 'text'
            // Before the numbered text goes out, its prompt must already say `text`: a number answered while that send
            // is still in flight is only understood when the prompt is the open numbered one. A card already in the
            // chat never passes through here, so it is never offered as a numbered question.
            if (opts.length) {
              await this.d.db.query(`UPDATE bot_wecom_prompts SET mode = 'text' WHERE org_user_id = $1 AND message_id = $2
                AND EXISTS (SELECT 1 FROM bot_wecom_out WHERE seq = $3 AND state = 'sending' AND attempts = $4 AND claimed_at = $5::timestamptz)`,
              [row.org_user_id, m.id, claim.seq, claim.attempts, claim.claimedAt])
            }
          }
        }
      }
      if (mode === 'text') res = await this.transport.sendText(row.touser, renderText(m, opts, opts.length > 0))
      await tx(this.d.db, async c => {
        // A send that ran past sendTimeoutS was put back in the queue and may have been taken again since: what became
        // of the row is then the later take's to record, and its prompt is that take's too.
        if (!(await this.finish(c, row, 'sent', undefined, claim))) return
        // The card's response_code (needed to replace its buttons later), and the mode when the card degraded to text.
        if (opts.length) await c.query('UPDATE bot_wecom_prompts SET mode = $3, response_code = COALESCE($4, response_code) WHERE org_user_id = $1 AND message_id = $2',
          [row.org_user_id, m.id, mode, res?.response_code ?? null])
      })
      this.failures = 0
    } catch (e) {
      const err = e as WecomApiError
      await tx(this.d.db, async c => {
        // A late failure of a take that was put back and taken again (perhaps already sent by another replica) changes
        // nothing: neither the row nor the prompt of the later take.
        let current: boolean
        if (err instanceof WecomApiError && PERMANENT.has(err.errcode)) current = await this.finish(c, row, 'dropped', err.message, claim)
        else {
          // Transient: back off this message and count towards the breaker. The delay is counted from now, not from
          // the start of this transaction (a send that ran into its timeout left that far behind).
          const attempts = row.attempts + 1
          if (attempts >= this.w.maxAttempts) current = await this.finish(c, row, 'dropped', `gave up after ${attempts} attempts: ${err.message}`, claim)
          else {
            current = !!(await c.query(`UPDATE bot_wecom_out SET state = 'pending', attempts = $4, last_error = $5, not_before = clock_timestamp() + make_interval(secs => $6) WHERE ${CURRENT_CLAIM}`,
              [claim.seq, claim.attempts, claim.claimedAt, attempts, err.message, Math.min(this.w.retryMaxS, this.w.retryBaseS * 2 ** (attempts - 1))])).rowCount
          }
        }
        if (!current) return
        // The message did not go out: its prompt must not stand for a question the member never saw.
        if (opts.length) await c.query('DELETE FROM bot_wecom_prompts WHERE org_user_id = $1 AND message_id = $2 AND settled_at IS NULL', [row.org_user_id, m.id])
      })
      if (!(err instanceof WecomApiError && PERMANENT.has(err.errcode)) && ++this.failures >= this.w.breakerThreshold) {
        this.openUntil = Date.now() + this.w.breakerOpenS * 1000
        this.failures = 0
        this.log(`wecom: ${this.w.breakerThreshold} sends failed in a row, pausing the adapter for ${this.w.breakerOpenS}s (${err.message})`)
      }
    }
    return true
  }
  /** Records the end of a message. With `claim`, only while that take of the row is still current; returns whether it was recorded. */
  private async finish(c: pg.PoolClient, row: any, state: 'sent' | 'dropped', error?: string, claim?: Claim) {
    const r = claim
      ? await c.query(`UPDATE bot_wecom_out SET state = $4, last_error = $5, sent_at = now() WHERE ${state === 'sent' ? SENT_CLAIM : CURRENT_CLAIM}`, [claim.seq, claim.attempts, claim.claimedAt, state, error ?? null])
      : await c.query('UPDATE bot_wecom_out SET state = $2, last_error = $3, sent_at = now() WHERE seq = $1', [row.seq, state, error ?? null])
    if (!r.rowCount) return false
    if (state === 'dropped') this.log(`wecom: dropped ${row.message_id} for ${row.touser}: ${error}`)
    return true
  }

  get breakerOpen() { return Date.now() < this.openUntil }

  // ---------- inbound ----------
  /** GET callback: WeCom verifies the URL; answer with the decrypted echostr. */
  verifyUrl(q: Record<string, string | undefined>): string | null {
    if (!this.crypto) return null
    return this.crypto.open(q.msg_signature ?? '', q.timestamp ?? '', q.nonce ?? '', q.echostr ?? '')
  }
  /** POST callback: returns false when the envelope does not verify. Handling errors are logged; WeCom retries by MsgId. */
  async receive(q: Record<string, string | undefined>, body: string): Promise<boolean> {
    const enc = xmlField(body, 'Encrypt')
    const plain = enc && this.crypto ? this.crypto.open(q.msg_signature ?? '', q.timestamp ?? '', q.nonce ?? '', enc) : null
    if (plain === null) return false
    const f = (tag: string) => xmlField(plain, tag)
    const from = f('FromUserName') ?? ''
    const type = f('MsgType')
    const agentId = f('AgentID') ?? this.w.agentId
    if (!from) return true
    if (type === 'event') {
      if (f('Event') === 'template_card_event') await this.cardEvent(from, f('TaskId') ?? '', f('EventKey') ?? '', f('ResponseCode'))
      return true
    }
    const chatId = f('ChatId')
    const msgId = f('MsgId') ?? sha256(plain).slice(0, 24)
    if (chatId) {
      if (type === 'text') {
        const text = f('Content') ?? ''
        await this.recordActivity('group', chatId, from, msgId, text).catch(() => {})
        await this.d.onGroupText?.({ chatId, from, msgId, text })
      }
      return true
    }
    await this.direct(from, type ?? '', msgId, f('Content') ?? '', agentId)
    return true
  }

  /**
   * A fixed text from the host itself. `key` makes it idempotent (one per key); with everyS, a notice of this kind
   * is sent at most once in that many seconds.
   */
  private async notice(user: string, touser: string, kind: string, key: string, text: string, everyS = 0) {
    const prefix = `out_wecom_${kind}_`
    if (everyS && (await this.d.db.query(`SELECT 1 FROM bot_wecom_out WHERE org_user_id = $1 AND left(message_id, $2) = $3 AND created_at > now() - make_interval(secs => $4) LIMIT 1`,
      [user, prefix.length, prefix, everyS])).rowCount) return false
    return this.queue(this.d.db, user, touser, { id: `${prefix}${sha256(`${user}|${key}`).slice(0, 32)}`, channel: { source: 'wecom', thread: touser, address: { touser } }, kind: 'notice', text, at: new Date().toISOString() })
  }
  /**
   * Intercepts a 6-digit WeCom smart-bot bind/login code before member lookup,
   * so unbound or brand-new corp members can bind or sign in without a public callback domain.
   */
  private async handleBotCode(from: string, msgId: string, text: string): Promise<boolean> {
    const m = /^\s*(?:(?:绑定|登录|验证|bind|login)\s*)?(\d{6})\s*$/i.exec(text)
    if (!m) return false
    const code = m[1]!
    const outcome = await tx(this.d.db, async c => {
      const row = (await c.query<{ code: string; kind: 'bind' | 'login'; org_user_id: string | null }>(
        `SELECT code, kind, org_user_id FROM web_bot_codes
         WHERE code = $1 AND status = 'pending' AND expires_at > clock_timestamp() FOR UPDATE`,
        [code]
      )).rows[0]
      if (!row) return null

      if (row.kind === 'bind' && row.org_user_id) {
        const u = (await c.query<{ display_name: string; left_at: Date | null }>(
          'SELECT display_name, left_at FROM users WHERE org_user_id = $1 FOR UPDATE',
          [row.org_user_id]
        )).rows[0]
        if (!u || u.left_at) {
          await c.query("UPDATE web_bot_codes SET status = 'consumed' WHERE code = $1", [code])
          return { reply: '该连廊账号不可用，请刷新页面后重试。', user: from }
        }
        const taken = (await c.query(
          `SELECT 1 FROM users u
           WHERE u.org_user_id <> $1 AND u.left_at IS NULL
             AND (lower(u.wecom_userid) = lower($2)
               OR (u.wecom_userid IS NULL AND lower(u.org_user_id) = lower($2)
                   AND (NOT EXISTS (SELECT 1 FROM member_admission_baseline WHERE singleton)
                        OR EXISTS (SELECT 1 FROM devices d WHERE d.org_user_id = u.org_user_id AND d.state = 'approved'))))
           LIMIT 1`,
          [row.org_user_id, from]
        )).rowCount
        if (taken) {
          await c.query("UPDATE web_bot_codes SET status = 'conflict', wecom_userid = $2, verified_at = now() WHERE code = $1", [code, from])
          await audit(c, { origin: 'bothost', actor: row.org_user_id, action: 'wecom.bind', resource: `user:${row.org_user_id}`, result: 'denied', reason: 'wecom userid already bound' })
          return { reply: '该企业微信账号已绑定到其他连廊成员，无法重复绑定。', user: from }
        }
        try {
          await c.query(
            `UPDATE users SET wecom_userid = $2, wecom_name = COALESCE(NULLIF(wecom_name, ''), $2), wecom_bound_at = now(), updated_at = now()
             WHERE org_user_id = $1`,
            [row.org_user_id, from]
          )
        } catch (err: any) {
          if (err?.code === '23505') {
            await c.query("UPDATE web_bot_codes SET status = 'conflict', wecom_userid = $2, verified_at = now() WHERE code = $1", [code, from])
            return { reply: '该企业微信账号已绑定到其他连廊成员，无法重复绑定。', user: from }
          }
          throw err
        }
        await c.query("UPDATE web_bot_codes SET status = 'verified', wecom_userid = $2, verified_at = now() WHERE code = $1", [code, from])
        await audit(c, { origin: 'bothost', actor: row.org_user_id, action: 'wecom.bind', resource: `user:${row.org_user_id}`, reason: `wecom:${from} (bot-code)` })
        return { reply: `绑定成功！你的企业微信已关联连廊账号（${u.display_name || row.org_user_id}），请回到浏览器查看。`, user: row.org_user_id }
      }

      if (row.kind === 'login') {
        await c.query("UPDATE web_bot_codes SET status = 'verified', wecom_userid = $2, verified_at = now() WHERE code = $1", [code, from])
        return { reply: '验证通过！请回到浏览器，连廊看板将自动完成登录。', user: from }
      }
      return null
    })
    if (!outcome) return false
    await this.notice(outcome.user, from, 'botcode', msgId, outcome.reply)
    return true
  }
  /**
   * Silently archives inbound WeCom direct/group text and updates the member's profile
   * without sending any proactive messages.
   */
  private async recordActivity(scope: 'direct' | 'group', chatId: string, wecomUserId: string, msgId: string, text: string) {
    const clean = text.trim()
    if (!clean) return
    const u = await resolveWecomMember(this.d.db, wecomUserId)
    const archiveId = `wca_${sha256(`${scope}|${chatId}|${wecomUserId}|${msgId}`).slice(0, 32)}`
    const ins = await this.d.db.query(
      `INSERT INTO bot_wecom_archive(id, scope, chat_id, wecom_userid, org_user_id, text)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING`,
      [archiveId, scope, chatId, wecomUserId, u?.org_user_id ?? null, clean.slice(0, 4000)]
    )
    if (!ins.rowCount) return
    const summary = clean.slice(0, 200)
    const orgUserId = u?.org_user_id ?? null
    const displayName = u?.display_name ?? ''
    if (scope === 'group') {
      await this.d.db.query(
        `INSERT INTO bot_wecom_profiles(wecom_userid, org_user_id, display_name, group_count, last_group_at, groups_json, recent_summary, updated_at)
         VALUES ($1, $2, $3, 1, now(), jsonb_build_array($4::text), $5, now())
         ON CONFLICT (wecom_userid) DO UPDATE SET
           org_user_id = COALESCE(EXCLUDED.org_user_id, bot_wecom_profiles.org_user_id),
           display_name = COALESCE(NULLIF(EXCLUDED.display_name, ''), bot_wecom_profiles.display_name),
           group_count = bot_wecom_profiles.group_count + 1,
           last_group_at = now(),
           groups_json = CASE
             WHEN COALESCE(bot_wecom_profiles.groups_json, '[]'::jsonb) ? $4 THEN COALESCE(bot_wecom_profiles.groups_json, '[]'::jsonb)
             ELSE COALESCE(bot_wecom_profiles.groups_json, '[]'::jsonb) || jsonb_build_array($4::text)
           END,
           recent_summary = EXCLUDED.recent_summary,
           updated_at = now()`,
        [wecomUserId, orgUserId, displayName, chatId, summary]
      )
    } else {
      await this.d.db.query(
        `INSERT INTO bot_wecom_profiles(wecom_userid, org_user_id, display_name, direct_count, last_direct_at, groups_json, recent_summary, updated_at)
         VALUES ($1, $2, $3, 1, now(), '[]'::jsonb, $4, now())
         ON CONFLICT (wecom_userid) DO UPDATE SET
           org_user_id = COALESCE(EXCLUDED.org_user_id, bot_wecom_profiles.org_user_id),
           display_name = COALESCE(NULLIF(EXCLUDED.display_name, ''), bot_wecom_profiles.display_name),
           direct_count = bot_wecom_profiles.direct_count + 1,
           last_direct_at = now(),
           recent_summary = EXCLUDED.recent_summary,
           updated_at = now()`,
        [wecomUserId, orgUserId, displayName, summary]
      )
    }
  }
  /**
   * Detects forwarded chat records or explicit customer notes ("客户：XX公司 ...")
   * and archives them into bot_customer_records idempotently.
   */
  private async maybeArchiveCustomerRecord(
    from: string,
    orgUserId: string | null,
    msgId: string,
    text: string,
    meta?: { forwarded?: boolean; title?: string }
  ): Promise<{ customerName: string; title: string } | null> {
    const clean = text.trim()
    if (!clean) return null
    let customerName = ''
    let title = (meta?.title ?? '').trim()
    let source = meta?.forwarded ? 'forwarded' : ''
    const bodyWithoutQuote = clean.replace(/^\[引用\]\s*[^\n]*\n+/, '')
    const noteMatch = /^\s*(?:客户|记录客户|客户记录|【客户】)\s*[:：\s]\s*([^\n:：\s]+)(?:[:：\s\n]+([\s\S]*))?$/.exec(bodyWithoutQuote)
    if (noteMatch) {
      customerName = noteMatch[1]!.trim().slice(0, 120)
      source = source || 'note'
      if (!title) title = `客户记录：${customerName}`
    } else if (meta?.forwarded) {
      const m = /(?:与|群聊[：:]?)\s*([^的\s]+?)\s*的聊天记录/.exec(title)
      customerName = (m?.[1] || title || '未命名客户').slice(0, 120)
    } else {
      return null
    }
    const id = `bcr_${sha256(`${from}|${msgId}`).slice(0, 32)}`
    const summary = clean.replace(/\s+/g, ' ').slice(0, 240)
    await this.d.db.query(
      `INSERT INTO bot_customer_records(id, customer_name, source, reporter_wecom_userid, reporter_org_user_id, title, raw_text, summary)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO NOTHING`,
      [id, customerName, source, from, orgUserId, title.slice(0, 200), clean.slice(0, 16000), summary]
    )
    return { customerName, title }
  }
  private async direct(from: string, type: string, msgId: string, text: string, agentId: string, meta?: { forwarded?: boolean; title?: string }) {
    const { db } = this.d
    if (type === 'text' && await this.handleBotCode(from, msgId, text)) return
    if (type === 'text') await this.recordActivity('direct', '', from, msgId, text).catch(() => {})
    const u = await resolveWecomMember(db, from)
    if (!u || u.left_at) { await this.notice(from, from, 'nojoin', msgId, '你还没有加入组织或绑定企业微信。请先在连廊看板绑定企业微信，或在 Alcove 里用企业微信扫码加入。', 3600); return }
    const user = u.org_user_id
    const rules = await this.rules(db, user)
    if (!this.enabled(rules) || rules.daily_bot?.wecom_conversation === false) { await this.notice(user, from, 'off', msgId, '组织没有开启在企业微信里和日常助手对话，请在 Alcove 里使用。', 3600); return }
    if (type !== 'text') { await this.notice(user, from, 'type', msgId, '目前只能处理文字、语音、图文混排与转发聊天记录。'); return }
    const archivedCustomer = await this.maybeArchiveCustomerRecord(from, user, msgId, text, meta).catch(e => {
      this.log(`wecom customer archive error: ${(e as Error).message}`)
      return null
    })
    if (archivedCustomer) {
      await this.d.onText(user, u.display_name ?? user, { msgId, text, agentId, wecomUserId: from })
      await this.notice(user, from, 'customer', msgId, `已归档客户「${archivedCustomer.customerName}」沟通记录，并同步至连廊档案与你的 Alcove Index。`)
      return
    }
    // Cross-member delivery shortcut: "转告 @同事：内容" or "发给 同事 内容" -> delivers directly to colleague's Alcove Index.
    const deliverMatch = /^\s*(?:转告|发给)\s*@?([^\s:：]+)\s*[:：\s]\s*(.+)$/s.exec(text)
    if (deliverMatch && this.d.onDeliver) {
      const target = deliverMatch[1]!.trim()
      const content = deliverMatch[2]!.trim()
      if (target && content) {
        const res = await this.d.onDeliver(user, u.display_name ?? user, target, content)
        await this.notice(user, from, 'deliver', msgId, res.ok ? `已转达给 ${res.targetName ?? target} 的连廊助手 / Alcove Index。` : (res.reason ?? '未能找到该成员，请核对姓名或账号。'))
        return
      }
    }
    // A number answering the latest numbered text settles it here. What this message answered is fixed by its MsgId
    // the first time it is seen, so a repeated callback settles the same prompt again (a no-op) and nothing else.
    const n = /^\s*(\d{1,3})\s*$/.exec(text)?.[1]
    if (n) {
      const bound = async () => {
        const a = (await db.query('SELECT message_id, action_id FROM bot_wecom_answers WHERE org_user_id = $1 AND msg_id = $2', [user, msgId])).rows[0]
        if (!a) return undefined
        const p = (await db.query('SELECT * FROM bot_wecom_prompts WHERE org_user_id = $1 AND message_id = $2', [user, a.message_id])).rows[0]
        return { p, opt: p?.options.find((o: Option) => o.action_id === a.action_id) as Option | undefined }
      }
      let ans = await bound()
      if (!ans) {
        // The latest numbered question still open: not answered here, and not settled on another surface (Alcove) either.
        const p = (await db.query(`SELECT p.* FROM bot_wecom_prompts p WHERE p.org_user_id = $1 AND p.mode = 'text' AND p.settled_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM bot_actions a WHERE a.org_user_id = p.org_user_id AND a.message_id = p.message_id)
          AND p.created_at > now() - interval '24 hours' ORDER BY p.created_at DESC, p.message_id DESC LIMIT 1`, [user])).rows[0]
        const opt = Number(n) >= 1 ? p?.options.find((o: Option) => o.n === Number(n)) : undefined
        if (opt) {
          await db.query("DELETE FROM bot_wecom_answers WHERE created_at < now() - interval '7 days'")
          await db.query('INSERT INTO bot_wecom_answers(org_user_id, msg_id, message_id, action_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [user, msgId, p.message_id, opt.action_id])
          // Two deliveries of the same message at once: both follow the one that was recorded.
          ans = await bound()
        }
      }
      if (ans) { if (ans.p && ans.opt) await this.settle(user, from, ans.p, ans.opt); return }
    }
    // Flood guard (also the loop guard for a bot talking to the bot): above the limit, messages are dropped with one notice a minute.
    const recent = Number((await db.query(`SELECT count(*) AS n FROM bot_triggers WHERE org_user_id = $1 AND trigger->>'source' = 'wecom'
      AND created_at > now() - interval '60 seconds'`, [user])).rows[0].n)
    if (recent >= this.w.inboundPerMin) { await this.notice(user, from, 'flood', msgId, '消息太频繁了，请稍等一分钟再发。', 60); return }
    await this.d.onText(user, u.display_name ?? user, { msgId, text, agentId, wecomUserId: from })
  }
  private async cardEvent(from: string, taskId: string, key: string, responseCode?: string) {
    const u = await resolveWecomMember(this.d.db, from)
    if (!u || u.left_at) return
    const user = u.org_user_id
    const p = (await this.d.db.query('SELECT * FROM bot_wecom_prompts WHERE org_user_id = $1 AND task_id = $2', [user, taskId])).rows[0]
    const opt = p?.options.find((o: Option) => `a:${o.action_id}` === key)
    if (!opt) return
    await this.settle(user, from, { ...p, response_code: responseCode ?? p.response_code }, opt)
  }
  private async settle(user: string, touser: string, prompt: any, opt: Option) {
    const r = await this.d.onAction(user, prompt.message_id, opt.action_id, opt.kind)
    await this.d.db.query('UPDATE bot_wecom_prompts SET settled_at = COALESCE(settled_at, now()) WHERE org_user_id = $1 AND message_id = $2', [user, prompt.message_id])
    if (prompt.mode === 'card' && prompt.response_code) {
      const sent = (await this.d.db.query('SELECT message FROM bot_wecom_out WHERE org_user_id = $1 AND message_id = $2', [user, prompt.message_id])).rows[0]?.message
      const card = renderCard(user, sent ?? { id: prompt.message_id, text: r.label }, [])
      await this.transport.settleCard(touser, prompt.response_code, card, r.label).catch(e => this.log(`wecom: update card ${prompt.task_id}: ${(e as Error).message}`))
    } else {
      await this.notice(user, touser, 'settled', `${prompt.message_id}|${opt.action_id}`, r.ok ? `已选择：${r.label}` : r.label)
    }
  }
}
