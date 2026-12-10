// WeCom smart bot (企业微信智能机器人) over its long connection: the second transport of the WeCom channel (wecom.ts),
// beside the self-built app's HTTP callback. The bot host dials out to wss://openws.work.weixin.qq.com, subscribes with
// the bot's BotID and Secret, and from then on receives members' messages and card clicks on that connection and sends
// on it. Nothing has to reach the bot host from outside: no callback URL, no ICP-filed domain, no public IP.
//
// Frames (WeCom developer docs, 智能机器人 长连接, path 101463): every frame is JSON with `cmd`, `headers.req_id` and
// `body`; an answer to a request carries the request's req_id with `errcode` / `errmsg`.
//   aibot_subscribe {bot_id, secret}          → once per connection, before anything else
//   ping                                      → heartbeat, every 30 s
//   aibot_msg_callback                        ← a message (single chat, or a group chat when the bot is @-mentioned)
//   aibot_event_callback                      ← template_card_event (a card button), disconnected_event, enter_chat…
//   aibot_send_msg {chatid, chat_type, …}     → a message the bot starts (markdown or template_card)
//   aibot_respond_update_msg                  → replaces a clicked card; its req_id is the click event's, within 5 s
//
// How this can go wrong, and what is done about it:
//   - Each bot keeps one connection; a new subscription closes the old one (disconnected_event). Two replicas of the
//     bot host would take it from each other forever, so only the replica holding a Postgres advisory lock connects,
//     and it drops the connection the moment the session holding the lock goes away.
//   - A connection can die without a close (NAT, a sleeping laptop): nothing heard for a few heartbeats closes it, and
//     it is opened again with backoff.
//   - A wrong BotID or Secret is refused at subscribe. The server rate-limits subscribing, so a refusal waits a minute.
//   - Another deployment of the same bot (a developer's machine) takes the connection: logged, and this one waits
//     before taking it back rather than fighting over it.
//   - A send whose answer never comes (the connection died after the frame went out) fails as a transport error and the
//     channel retries it, as it does for an HTTP send without an answer: it may arrive twice, it is not lost.
//   - A card click must be answered within 5 s; the update of the card is sent right after the host settles the
//     choice. A late update only leaves the old buttons on screen: the choice itself is recorded either way.
//   - Messages sent while the connection is down are not delivered again by WeCom (not documented either way). They
//     are lost; the member sees no reply. Callbacks may repeat, which the channel already handles by message id.
import pg from 'pg'
import WebSocket from 'ws'
import { randomUUID } from 'node:crypto'
import { WecomApiError } from './wecom.ts'

export interface AibotInbound {
  /** A member's message. `chatId` is set for a group chat; `type` is WeCom's msgtype ("voice" carries its transcript). */
  message(m: { from: string; msgId: string; type: string; text: string; chatId?: string; forwarded?: boolean; title?: string }): Promise<void>
  /** A button on a card the bot sent. `reqId` answers the click (aibot_respond_update_msg). */
  cardClick(m: { from: string; taskId: string; key: string; reqId: string }): Promise<void>
}

function extractItemText(item: any): string {
  if (!item || typeof item !== 'object') return ''
  const t = String(item.msgtype ?? item.type ?? '')
  if (t === 'text') return String(item.text?.content ?? item.content ?? '').trim()
  if (t === 'voice') return String(item.voice?.content ?? item.content ?? '').trim()
  if (t === 'image') return '[图片]'
  if (t === 'file') {
    const name = String(item.file?.filename ?? item.file?.name ?? item.filename ?? '').trim()
    return name ? `[文件: ${name}]` : '[文件]'
  }
  const raw = item.content ?? item.text?.content
  return typeof raw === 'string' ? raw.trim() : ''
}

function extractMixed(mixed: any): string {
  const items = Array.isArray(mixed?.msg_item) ? mixed.msg_item : Array.isArray(mixed?.item) ? mixed.item : []
  return items.map(extractItemText).filter(Boolean).join('\n').trim()
}

function extractQuote(quote: any): string {
  if (!quote || typeof quote !== 'object') return ''
  const qt = String(quote.msgtype ?? '')
  if (qt === 'mixed') return extractMixed(quote.mixed)
  return extractItemText(quote)
}

function extractForwarded(b: any): { text: string; title: string } | null {
  const rec = b.chatrecord ?? b.merged_msg ?? b.forward
  if (!rec || typeof rec !== 'object') return null
  const title = String(rec.title ?? '').trim()
  const items = Array.isArray(rec.item) ? rec.item : Array.isArray(rec.items) ? rec.items : []
  const lines: string[] = []
  for (const it of items) {
    const sender = String(it?.from_name ?? it?.sender_name ?? it?.from?.name ?? it?.from ?? '').trim()
    const body = extractItemText(it)
    if (!body) continue
    lines.push(sender ? `${sender}: ${body}` : body)
  }
  if (!lines.length && !title) return null
  const header = title ? `[转发聊天记录: ${title}]` : '[转发聊天记录]'
  return { title, text: lines.length ? `${header}\n${lines.join('\n')}` : header }
}

export interface AibotOptions {
  url: string; botId: string; secret: string; databaseUrl: string
  inbound: AibotInbound
  log: (msg: string) => void
  /** Called whenever the connection becomes usable, so queued sends can go. */
  onReady?: () => void
  heartbeatS?: number; ackTimeoutS?: number
  /** How long to leave the bot alone after another connection took it. */
  takeoverWaitS?: number
}

/** Advisory lock key: one replica of the bot host per database holds the bot's connection. */
const LOCK_KEY = 727_102
/** How long a close may wait for the peer's answer. A peer that has gone silent (a network blackhole, no TCP
 *  close) never answers: without a deadline the socket would sit in CLOSING with the lock held, so no replica, this
 *  one included, would connect again. Past it the socket is destroyed (ws's terminate(); Node's built-in WebSocket
 *  has no way to, and would leave one open socket behind per retry). */
const CLOSE_WAIT_MS = 5000

export class AibotConnection {
  private o: Required<Omit<AibotOptions, 'onReady'>> & Pick<AibotOptions, 'onReady'>
  private ws?: WebSocket
  private subscribed = false
  private stopped = false
  private wake?: () => void
  private pending = new Map<string, { resolve: (f: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>()
  /** Inbound frames of one member are handled in order; members do not wait for each other. */
  private chains = new Map<string, Promise<void>>()
  private running?: Promise<void>
  /** Closes the current connection; see CLOSE_WAIT_MS. */
  private drop?: () => void

  constructor(o: AibotOptions) {
    this.o = { heartbeatS: 30, ackTimeoutS: 10, takeoverWaitS: 60, ...o }
  }

  get ready() { return this.subscribed && this.ws?.readyState === WebSocket.OPEN }

  start() { this.running = this.run() }
  async stop() {
    this.stopped = true
    this.wake?.()
    this.drop?.()
    await this.running?.catch(() => {})
  }

  /** Sends a request frame and waits for its answer; errcode ≠ 0 is a WecomApiError, no answer is errcode -1. */
  request(cmd: string, body: unknown, reqId: string = randomUUID()): Promise<any> {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN || (cmd !== 'aibot_subscribe' && !this.subscribed)) {
      return Promise.reject(new WecomApiError(-1, `WeCom ${cmd}: the long connection is not up`))
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId)
        reject(new WecomApiError(-1, `WeCom ${cmd}: no answer in ${this.o.ackTimeoutS}s`))
      }, this.o.ackTimeoutS * 1000)
      this.pending.set(reqId, {
        timer,
        resolve: f => f.errcode ? reject(new WecomApiError(f.errcode, `WeCom ${cmd}: ${f.errcode} ${f.errmsg ?? ''}`)) : resolve(f),
        reject
      })
      ws.send(JSON.stringify({ cmd, headers: { req_id: reqId }, body }))
    })
  }

  /** A message the bot starts, to one member's single chat. */
  sendTo(userid: string, body: { msgtype: 'markdown'; markdown: { content: string } } | { msgtype: 'template_card'; template_card: unknown }) {
    return this.request('aibot_send_msg', { chatid: userid, chat_type: 1, ...body })
  }
  /** Replaces the card a member just clicked (answer to that click). */
  updateCard(reqId: string, card: unknown) {
    return this.request('aibot_respond_update_msg', { response_type: 'update_template_card', template_card: card }, reqId)
  }

  // ---------- connection ----------
  private async run() {
    let backoff = 1000
    while (!this.stopped) {
      let wait = backoff
      const lock = new pg.Client({ connectionString: this.o.databaseUrl })
      try {
        lock.on('error', () => this.drop?.())
        await lock.connect()
        // Only the holder of the lock connects; the others look again now and then.
        while (!this.stopped && !(await lock.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_KEY])).rows[0].ok) await this.pause(5000)
        if (this.stopped) break
        // The lock lives in this session: when it ends, another replica may take the bot, so this one lets go first.
        lock.on('end', () => this.drop?.())
        const outcome = await this.connect()
        if (outcome === 'subscribed') backoff = 1000
        wait = outcome === 'refused' ? 60_000 : outcome === 'taken' ? this.o.takeoverWaitS * 1000 : backoff
        backoff = Math.min(backoff * 2, 30_000)
      } catch (e) {
        this.o.log(`wecom bot: ${(e as Error).message}`)
      } finally {
        lock.removeAllListeners('end')
        await lock.end().catch(() => {})
      }
      if (!this.stopped) await this.pause(wait)
    }
  }
  private pause(ms: number) {
    return new Promise<void>(r => { const t = setTimeout(r, ms); this.wake = () => { clearTimeout(t); r() } })
  }

  /** One connection, from dialing to close. Resolves with how it ended. */
  private connect(): Promise<'subscribed' | 'refused' | 'taken' | 'failed'> {
    return new Promise(resolve => {
      let outcome: 'subscribed' | 'refused' | 'taken' | 'failed' = 'failed'
      let heard = Date.now()
      const ws = this.ws = new WebSocket(this.o.url)
      let beat: NodeJS.Timeout | undefined
      let done = false
      // Ends this connection whether or not the peer ever answers the close.
      const finish = () => {
        if (done) return
        done = true
        if (beat) clearInterval(beat)
        ws.onopen = ws.onmessage = ws.onclose = null
        ws.terminate() // the socket goes too, not only this end's interest in it
        this.subscribed = false
        if (this.ws === ws) { this.ws = undefined; this.drop = undefined }
        for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new WecomApiError(-1, 'WeCom: the long connection closed')); this.pending.delete(id) }
        resolve(outcome)
      }
      const drop = this.drop = () => {
        if (done) return
        if (beat) { clearInterval(beat); beat = undefined }
        ws.close() // before it is open, ws gives up the handshake (and reports the close)
        setTimeout(finish, CLOSE_WAIT_MS).unref()
      }
      ws.onopen = async () => {
        try {
          await this.request('aibot_subscribe', { bot_id: this.o.botId, secret: this.o.secret })
          this.subscribed = true
          outcome = 'subscribed'
          this.o.log(`wecom bot: subscribed as ${this.o.botId}`)
          this.o.onReady?.()
        } catch (e) {
          if (e instanceof WecomApiError && e.errcode !== -1) { outcome = 'refused'; this.o.log(`wecom bot: subscribe refused (${e.message}); check WECOM_BOT_ID and WECOM_BOT_SECRET`) }
          drop()
          return
        }
        beat = setInterval(() => {
          if (Date.now() - heard > this.o.heartbeatS * 2500) { this.o.log('wecom bot: nothing heard for too long; reconnecting'); drop(); return }
          ws.send(JSON.stringify({ cmd: 'ping', headers: { req_id: randomUUID() } }))
        }, this.o.heartbeatS * 1000)
      }
      ws.onmessage = ev => {
        heard = Date.now()
        let f: any
        try { f = JSON.parse(String(ev.data)) } catch { this.o.log('wecom bot: a frame that is not JSON'); return }
        if (f.cmd === 'aibot_msg_callback') this.onMessage(f)
        else if (f.cmd === 'aibot_event_callback') {
          if (f.body?.event?.eventtype === 'disconnected_event') { outcome = 'taken'; this.o.log('wecom bot: another connection subscribed as this bot and took it over'); return }
          this.onEvent(f)
        } else {
          const p = this.pending.get(f.headers?.req_id)
          if (p) { this.pending.delete(f.headers.req_id); clearTimeout(p.timer); p.resolve(f) }
        }
      }
      // The close that follows does the work. A listener stays after finish(): ws throws on an unheard error.
      ws.on('error', () => {})
      ws.onclose = finish
    })
  }

  // ---------- inbound ----------
  private serial(user: string, fn: () => Promise<void>) {
    const next = (this.chains.get(user) ?? Promise.resolve()).then(fn).catch(e => this.o.log(`wecom bot: handling a frame of ${user}: ${(e as Error).message}`))
    this.chains.set(user, next)
    void next.finally(() => { if (this.chains.get(user) === next) this.chains.delete(user) })
  }
  private onMessage(f: any) {
    const b = f.body ?? {}
    const from = b.from?.userid
    if (!from || !b.msgid) return
    const type = String(b.msgtype ?? '')
    let text = ''
    let forwarded = false
    let title = ''
    if (type === 'text') text = String(b.text?.content ?? '')
    else if (type === 'voice') text = String(b.voice?.content ?? '')
    else if (type === 'mixed') text = extractMixed(b.mixed)
    else if (type === 'chatrecord' || type === 'merged_msg' || type === 'forward') {
      const fwd = extractForwarded(b)
      if (fwd) { text = fwd.text; title = fwd.title; forwarded = true }
    }
    const quoted = extractQuote(b.quote)
    if (quoted) text = text.trim() ? `[引用] ${quoted}\n${text}` : `[引用] ${quoted}`
    const chatId = b.chattype === 'group' ? b.chatid : undefined
    const effectiveType = text.trim() && (type === 'voice' || type === 'mixed' || forwarded || quoted) ? 'text' : type
    this.serial(from, () => this.o.inbound.message({
      from, msgId: String(b.msgid), type: effectiveType, text,
      ...(chatId ? { chatId } : {}),
      ...(forwarded ? { forwarded: true } : {}),
      ...(title ? { title } : {})
    }))
  }
  private onEvent(f: any) {
    const b = f.body ?? {}
    const from = b.from?.userid
    const e = b.event ?? {}
    if (!from || e.eventtype !== 'template_card_event') return // enter_chat, feedback: nothing to do
    const c = e.template_card_event ?? {}
    // A click is answered within 5 s, so it does not queue behind the member's slower messages.
    void this.o.inbound.cardClick({ from, taskId: String(c.task_id ?? ''), key: String(c.event_key ?? ''), reqId: String(f.headers?.req_id ?? '') })
      .catch(err => this.o.log(`wecom bot: card click of ${from}: ${(err as Error).message}`))
  }
}
