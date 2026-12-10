#!/usr/bin/env node
// Fake WeCom (企业微信) for e2e: the subset of the self-built app API that Cloister uses.
//   GET /connect/oauth2/authorize, /wwlogin/sso/login  → 302 to redirect_uri?code=&state= (no login page)
//   GET /cgi-bin/gettoken                               → access_token (7200 s)
//   GET /cgi-bin/auth/getuserinfo                       → userid; codes are single use and expire after 5 min
//   GET /cgi-bin/user/get                               → member name and departments
//   POST /cgi-bin/message/send                          → records the message (text or template_card); see `sent`
//   POST /cgi-bin/message/update_template_card          → records the update; see `cardUpdates`
// It also plays WeCom's side of the app callback: say() posts a member's message (direct, or in a group chat with
// chatId), click() a card button, signed and AES-encrypted like the real callback (setCallback gives the URL and keys).
// Who "scans the QR code" is set with POST /_fake/login {"userid": "..."} (default: first member).
// A driver in another process plays the member in WeCom over HTTP: POST /_fake/say {"userid", "text", "chat_id"?}
// does what say() does and answers with the app's reply status; POST /_fake/click {"userid", "task_id", "key",
// "response_code"?} clicks a card button (from a sent card: card.task_id, button_list[].key, response_code);
// GET /_fake/sent[?touser=] lists what the app sent.
// A userid not in the directory logs in as a non-member (openid only), like an outsider scanning.
//
// With transport 'aibot' it plays a smart bot (智能机器人) on its long connection instead of the app callback: the same
// server takes a WebSocket (wss://openws.work.weixin.qq.com in production), checks aibot_subscribe against botId and
// botSecret, answers ping, records aibot_send_msg (markdown is recorded as msgtype text, its content as text) and
// aibot_respond_update_msg (only as the answer to a click, within 5 s). say() and click() then arrive as
// aibot_msg_callback and aibot_event_callback frames. failSends(n) drops the connection on the next n sends without
// answering them, the way a connection dies under a send.
import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { Duplex } from 'node:stream'
import { pathToFileURL } from 'node:url'

export interface FakeMember { userid: string; name: string; department: number[]; status?: number; biz_mail?: string }
export interface FakeWecomOptions { port?: number; host?: string; corpId?: string; secret?: string; members?: FakeMember[]; transport?: 'app' | 'aibot' }

/** The server side of RFC 6455, as much as the fake needs: text frames (client frames are masked), ping, close. */
function acceptWebSocket(key: string, socket: Duplex, onText: (text: string) => void, onClose: () => void) {
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
  const frame = (op: number, p: Buffer) => {
    const h = p.length < 126 ? Buffer.from([0x80 | op, p.length]) : Buffer.alloc(4)
    if (p.length >= 126) { h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(p.length, 2) }
    if (p.length >= 65536) throw new Error('frame too large for the fake')
    if (!socket.destroyed) socket.write(Buffer.concat([h, p]))
  }
  let buf = Buffer.alloc(0)
  let parts: Buffer[] = []
  socket.on('data', (d: Buffer) => {
    buf = Buffer.concat([buf, d])
    for (;;) {
      if (buf.length < 2) return
      let len = buf[1] & 127, off = 2
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4 }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10 }
      const masked = (buf[1] & 128) !== 0
      if (buf.length < off + (masked ? 4 : 0) + len) return
      const mask = masked ? buf.subarray(off, off + 4) : undefined
      off += masked ? 4 : 0
      const payload = Buffer.from(buf.subarray(off, off + len))
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]
      const fin = (buf[0] & 128) !== 0, op = buf[0] & 15
      buf = buf.subarray(off + len)
      if (op === 8) { frame(8, Buffer.alloc(0)); socket.end(); return }
      if (op === 9) { frame(10, payload); continue }
      if (op === 1 || op === 0) { parts.push(payload); if (fin) { const t = Buffer.concat(parts).toString(); parts = []; onText(t) } }
    }
  })
  socket.on('close', onClose)
  socket.on('error', () => {})
  return {
    send: (text: string) => frame(1, Buffer.from(text)),
    /** Drops the connection without a close frame. */
    kill: () => socket.destroy()
  }
}

export async function startFakeWecom(opts: FakeWecomOptions = {}) {
  const corpId = opts.corpId ?? 'wwfakecorp'
  const secret = opts.secret ?? 'fake-secret'
  const members = new Map((opts.members ?? [
    { userid: 'zhangsan', name: '张三', department: [2] },
    { userid: 'lisi', name: '李四', department: [3] }
  ]).map(m => [m.userid, m]))
  let nextLogin = [...members.keys()][0]
  const codes = new Map<string, { userid: string; exp: number }>()
  const tokens = new Set<string>()
  const calls: string[] = []
  const sent: { touser: string; msgtype: string; text?: string; card?: any; response_code?: string; at: number }[] = []
  const cardUpdates: { userids: string[]; response_code: string; label: string }[] = []
  let failSends = 0
  let loseAnswers = 0
  /** task_ids of the cards sent so far: WeCom takes each once (42014 after that). */
  const taskIds = new Set<string>()
  /** What WeCom says to a card it has seen; otherwise records the card (and its task_id). */
  const takeCard = (card: any) => {
    if (card?.task_id && taskIds.has(card.task_id)) return { errcode: 42014, errmsg: 'taskid has existed or empty or exceed max len' }
    if (card?.task_id) taskIds.add(card.task_id)
    return undefined
  }
  let sendDelayMs = 0
  let cards = true
  let cb: { url: string; token: string; aesKey: string; agentId: string } | undefined
  let msgSeq = 7300000000000000000n
  const transport = opts.transport ?? 'app'
  const botId = 'aibfakebot0001', botSecret = 'fake-bot-secret'
  let bot: { send: (t: string) => void; kill: () => void } | undefined
  const subscriptions: { ok: boolean; at: number }[] = []
  /** Clicks waiting for their card update: the event's req_id → who clicked, the card's response_code, when. */
  const clicks = new Map<string, { userid: string; response_code?: string; at: number }>()

  /** One frame of the smart bot's long connection. */
  const botFrame = async (conn: { send: (t: string) => void; kill: () => void }, raw: string) => {
    let f: any
    try { f = JSON.parse(raw) } catch { return }
    const answer = (errcode = 0, errmsg = 'ok') => conn.send(JSON.stringify({ headers: { req_id: f.headers?.req_id }, errcode, errmsg }))
    if (f.cmd === 'aibot_subscribe') {
      const ok = f.body?.bot_id === botId && f.body?.secret === botSecret
      subscriptions.push({ ok, at: Date.now() })
      if (!ok) return answer(40001, 'invalid bot_id or secret')
      // One connection per bot: the one before is told and closed.
      if (bot && bot !== conn) {
        bot.send(JSON.stringify({ cmd: 'aibot_event_callback', headers: { req_id: randomUUID() }, body: { msgid: randomUUID(), aibotid: botId, msgtype: 'event', event: { eventtype: 'disconnected_event' } } }))
        bot.kill()
      }
      bot = conn
      return answer()
    }
    if (bot !== conn) return answer(40001, 'not subscribed')
    if (f.cmd === 'ping') return answer()
    calls.push(f.cmd)
    if (f.cmd === 'aibot_send_msg') {
      const b = f.body ?? {}
      if (failSends > 0) { failSends--; conn.kill(); return }
      if (!members.has(b.chatid)) return answer(81013, 'user invalid')
      if (b.msgtype === 'template_card' && !cards) return answer(40008, 'invalid message type')
      const card = b.msgtype === 'template_card'
      const seen = card ? takeCard(b.template_card) : undefined
      if (seen) return answer(seen.errcode, seen.errmsg)
      sent.push({ touser: b.chatid, msgtype: card ? 'template_card' : 'text', text: b.markdown?.content, card: b.template_card,
        response_code: card ? randomBytes(8).toString('hex') : undefined, at: Date.now() })
      if (loseAnswers > 0) { loseAnswers--; conn.kill(); return }
      if (sendDelayMs) await new Promise(r => setTimeout(r, sendDelayMs))
      return answer()
    }
    if (f.cmd === 'aibot_respond_update_msg') {
      const c = clicks.get(f.headers?.req_id)
      if (!c || Date.now() - c.at > 5000) return answer(40001, 'no card click to answer (or more than 5 s ago)')
      clicks.delete(f.headers.req_id)
      cardUpdates.push({ userids: [c.userid], response_code: c.response_code ?? '', label: (f.body?.template_card?.button_list ?? []).map((x: any) => x.text).join('/') })
      return answer()
    }
    answer(40001, `unknown cmd ${f.cmd}`)
  }
  const botPush = (body: unknown, cmd: string) => {
    if (!bot) return { status: 503, text: 'the bot host has no long connection' }
    const reqId = randomUUID()
    bot.send(JSON.stringify({ cmd, headers: { req_id: reqId }, body }))
    return { status: 200, text: 'delivered', reqId }
  }

  /** The callback envelope WeCom sends: AES-256-CBC of random(16) + length + message + corp id, and its SHA-1 signature. */
  const envelope = (plain: string) => {
    const key = Buffer.from(cb!.aesKey + '=', 'base64')
    const msg = Buffer.from(plain)
    const len = Buffer.alloc(4); len.writeUInt32BE(msg.length)
    const body = Buffer.concat([randomBytes(16), len, msg, Buffer.from(corpId)])
    const pad = 32 - (body.length % 32)
    const c = createCipheriv('aes-256-cbc', key, key.subarray(0, 16)); c.setAutoPadding(false)
    const encrypted = Buffer.concat([c.update(Buffer.concat([body, Buffer.alloc(pad, pad)])), c.final()]).toString('base64')
    const timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomBytes(6).toString('hex')
    const signature = createHash('sha1').update([cb!.token, timestamp, nonce, encrypted].sort().join('')).digest('hex')
    return { encrypted, timestamp, nonce, signature }
  }
  const post = async (inner: string, tamper?: 'signature') => {
    if (!cb) throw new Error('setCallback first')
    const e = envelope(inner)
    const q = new URLSearchParams({ msg_signature: tamper ? 'f'.repeat(40) : e.signature, timestamp: e.timestamp, nonce: e.nonce })
    const r = await fetch(`${cb.url}?${q}`, { method: 'POST', headers: { 'content-type': 'text/xml' },
      body: `<xml><ToUserName><![CDATA[${corpId}]]></ToUserName><AgentID><![CDATA[${cb.agentId}]]></AgentID><Encrypt><![CDATA[${e.encrypted}]]></Encrypt></xml>` })
    return { status: r.status, text: await r.text() }
  }

  /** A member sends a text message to the app (direct), or in a group chat when chatId is given. */
  const say = async (userid: string, text: string, o: { chatId?: string; msgId?: string; type?: string; tamper?: 'signature'; extra?: Record<string, unknown> } = {}) => {
    const msgId = o.msgId ?? String(++msgSeq)
    if (transport === 'aibot') {
      const type = o.type ?? 'text'
      return botPush({ msgid: msgId, aibotid: botId, chattype: o.chatId ? 'group' : 'single', ...(o.chatId ? { chatid: o.chatId } : {}),
        from: { userid }, msgtype: type, ...(type === 'text' ? { text: { content: text } } : {}), ...(o.extra ?? {}) }, 'aibot_msg_callback')
    }
    return post(`<xml><ToUserName><![CDATA[${corpId}]]></ToUserName><FromUserName><![CDATA[${userid}]]></FromUserName><CreateTime>${Math.floor(Date.now() / 1000)}</CreateTime>` +
      `<MsgType><![CDATA[${o.type ?? 'text'}]]></MsgType><Content><![CDATA[${text}]]></Content><MsgId>${msgId}</MsgId><AgentID>${cb?.agentId}</AgentID>` +
      `${o.chatId ? `<ChatId><![CDATA[${o.chatId}]]></ChatId>` : ''}</xml>`, o.tamper)
  }

  /** A member clicks a button of a card the app sent. */
  const click = async (userid: string, taskId: string, key: string, responseCode?: string) => {
    if (transport === 'aibot') {
      const r = botPush({ msgid: randomUUID(), aibotid: botId, chattype: 'single', from: { userid }, msgtype: 'event',
        event: { eventtype: 'template_card_event', template_card_event: { card_type: 'button_interaction', event_key: key, task_id: taskId } } }, 'aibot_event_callback')
      if ('reqId' in r) clicks.set(r.reqId!, { userid, response_code: responseCode ?? sent.find(s => s.card?.task_id === taskId)?.response_code, at: Date.now() })
      return { status: r.status, text: r.text }
    }
    return post(`<xml><ToUserName><![CDATA[${corpId}]]></ToUserName><FromUserName><![CDATA[${userid}]]></FromUserName><CreateTime>${Math.floor(Date.now() / 1000)}</CreateTime>` +
      `<MsgType><![CDATA[event]]></MsgType><Event><![CDATA[template_card_event]]></Event><EventKey><![CDATA[${key}]]></EventKey><TaskId><![CDATA[${taskId}]]></TaskId>` +
      `<CardType><![CDATA[button_interaction]]></CardType>${responseCode ? `<ResponseCode><![CDATA[${responseCode}]]></ResponseCode>` : ''}<AgentID>${cb?.agentId}</AgentID></xml>`)
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake')
    const q = url.searchParams
    const json = (body: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    calls.push(`${req.method} ${url.pathname}`)
    if (url.pathname === '/connect/oauth2/authorize' || url.pathname === '/wwlogin/sso/login') {
      if (q.get('appid') !== corpId) return json({ errcode: 40013, errmsg: 'invalid corpid' }, 400)
      const code = randomBytes(12).toString('hex')
      codes.set(code, { userid: nextLogin, exp: Date.now() + 300_000 })
      const to = new URL(q.get('redirect_uri')!)
      to.searchParams.set('code', code); to.searchParams.set('state', q.get('state') ?? '')
      res.writeHead(302, { location: to.toString() }); return res.end()
    }
    if (url.pathname === '/cgi-bin/gettoken') {
      if (q.get('corpid') !== corpId || q.get('corpsecret') !== secret) return json({ errcode: 40001, errmsg: 'invalid credential' })
      const t = randomBytes(16).toString('hex'); tokens.add(t)
      return json({ errcode: 0, errmsg: 'ok', access_token: t, expires_in: 7200 })
    }
    if (url.pathname.startsWith('/cgi-bin/') && !tokens.has(q.get('access_token') ?? '')) return json({ errcode: 40014, errmsg: 'invalid access_token' })
    if (url.pathname === '/cgi-bin/auth/getuserinfo') {
      const c = codes.get(q.get('code') ?? '')
      codes.delete(q.get('code') ?? '')
      if (!c || c.exp < Date.now()) return json({ errcode: 40029, errmsg: 'invalid code' })
      return members.has(c.userid) ? json({ errcode: 0, errmsg: 'ok', userid: c.userid }) : json({ errcode: 0, errmsg: 'ok', openid: `o_${c.userid}` })
    }
    if (url.pathname === '/cgi-bin/user/get') {
      const m = members.get(q.get('userid') ?? '')
      if (!m) return json({ errcode: 60111, errmsg: 'userid not found' })
      return json({
        errcode: 0, errmsg: 'ok', userid: m.userid, name: m.name, department: m.department, main_department: m.department[0],
        ...(m.status !== undefined ? { status: m.status } : {}),
        ...(m.biz_mail ? { biz_mail: m.biz_mail } : {})
      })
    }
    if (url.pathname === '/cgi-bin/message/send' && req.method === 'POST') {
      let raw = ''; for await (const ch of req) raw += ch
      const b = JSON.parse(raw)
      if (failSends > 0) { failSends--; res.writeHead(502); return res.end('bad gateway') }
      if (!members.has(b.touser)) return json({ errcode: 81013, errmsg: 'user & party & tag all invalid' })
      if (b.msgtype === 'template_card' && !cards) return json({ errcode: 40008, errmsg: 'invalid message type' })
      const seen = b.msgtype === 'template_card' ? takeCard(b.template_card) : undefined
      if (seen) return json(seen)
      const response_code = b.msgtype === 'template_card' ? randomBytes(8).toString('hex') : undefined
      // The member sees the message now; the app gets its answer after the delay, if one is set.
      sent.push({ touser: b.touser, msgtype: b.msgtype, text: b.text?.content, card: b.template_card, response_code, at: Date.now() })
      if (loseAnswers > 0) { loseAnswers--; res.writeHead(504); return res.end('gateway timeout') }
      if (sendDelayMs) await new Promise(r => setTimeout(r, sendDelayMs))
      return json({ errcode: 0, errmsg: 'ok', msgid: randomBytes(8).toString('hex'), ...(response_code ? { response_code } : {}) })
    }
    if (url.pathname === '/cgi-bin/message/update_template_card' && req.method === 'POST') {
      let raw = ''; for await (const ch of req) raw += ch
      const b = JSON.parse(raw)
      cardUpdates.push({ userids: b.userids, response_code: b.response_code, label: b.button?.replace_name })
      return json({ errcode: 0, errmsg: 'ok' })
    }
    if (url.pathname === '/_fake/login' && req.method === 'POST') {
      let raw = ''; for await (const ch of req) raw += ch
      nextLogin = JSON.parse(raw).userid
      return json({ ok: true, next_login: nextLogin })
    }
    if (url.pathname === '/_fake/say' && req.method === 'POST') {
      let raw = ''; for await (const ch of req) raw += ch
      let b: { userid?: unknown; text?: unknown; chat_id?: unknown }
      try { b = JSON.parse(raw) } catch { return json({ error: 'bad json' }, 400) }
      if (typeof b.userid !== 'string' || typeof b.text !== 'string') return json({ error: 'needs userid and text' }, 400)
      // The app's answer to WeCom's callback, passed on: what a failed delivery looks like is the driver's to judge.
      const r = await say(b.userid, b.text, typeof b.chat_id === 'string' ? { chatId: b.chat_id } : {}).catch((e: Error) => ({ status: 0, text: e.message }))
      return json({ status: r.status, text: r.text })
    }
    if (url.pathname === '/_fake/click' && req.method === 'POST') {
      let raw = ''; for await (const ch of req) raw += ch
      let b: { userid?: unknown; task_id?: unknown; key?: unknown; response_code?: unknown }
      try { b = JSON.parse(raw) } catch { return json({ error: 'bad json' }, 400) }
      if (typeof b.userid !== 'string' || typeof b.task_id !== 'string' || typeof b.key !== 'string') return json({ error: 'needs userid, task_id and key' }, 400)
      const r = await click(b.userid, b.task_id, b.key, typeof b.response_code === 'string' ? b.response_code : undefined).catch((e: Error) => ({ status: 0, text: e.message }))
      return json({ status: r.status, text: r.text })
    }
    if (url.pathname === '/_fake/sent' && req.method === 'GET') {
      const to = q.get('touser')
      return json(sent.filter(m => !to || m.touser === to))
    }
    json({ errcode: 404, errmsg: 'not found' }, 404)
  })
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key']
    if (transport !== 'aibot' || typeof key !== 'string') { socket.destroy(); return }
    const conn = acceptWebSocket(key, socket, t => { void botFrame(conn, t) }, () => { if (bot === conn) bot = undefined })
  })
  await new Promise<void>(r => server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', r))
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  return {
    url, corpId, secret, calls, sent, cardUpdates, transport,
    /** The smart bot: its BotID and Secret, the WebSocket URL, and every subscribe attempt. */
    aibot: { botId, secret: botSecret, wsUrl: url.replace('http', 'ws'), subscriptions, connected: () => !!bot },
    setLogin(userid: string) { nextLogin = userid },
    /** Where the app's callback lives and its Token / EncodingAESKey. */
    setCallback(c: { url: string; token: string; aesKey: string; agentId: string }) { cb = c },
    /** Message sends are delivered at once but answered to the app this much later. */
    delaySends(ms: number) { sendDelayMs = ms },
    /** The next n message sends fail with HTTP 502. */
    failSends(n: number) { failSends = n },
    /** The next n message sends reach the member but their answer is lost (HTTP 504; the long connection drops). */
    loseAnswers(n: number) { loseAnswers = n },
    /** false makes template_card sends fail with errcode 40008, as for an app or client without card support. */
    setCards(on: boolean) { cards = on },
    say,
    click,
    /** WeCom's URL verification when the callback is saved in the admin console: returns what the app echoed. */
    async verifyUrl() {
      if (!cb) throw new Error('setCallback first')
      const echo = randomBytes(8).toString('hex')
      const e = envelope(echo)
      const q = new URLSearchParams({ msg_signature: e.signature, timestamp: e.timestamp, nonce: e.nonce, echostr: e.encrypted })
      const r = await fetch(`${cb.url}?${q}`)
      return { status: r.status, ok: (await r.text()) === echo }
    },
    close: () => new Promise<void>(r => { bot?.kill(); server.closeAllConnections(); server.close(() => r()) })
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const f = await startFakeWecom({ port: Number(process.env.PORT ?? 8790), host: process.env.HOST ?? '127.0.0.1' })
  console.log(`fake WeCom on ${f.url} (corpid ${f.corpId}, secret ${f.secret})`)
}
