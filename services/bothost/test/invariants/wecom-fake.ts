// 不变量测试用的假企微接口（应用模式 apiBase）。记录每次真正“到达成员”的消息；可按调用注入失败、延迟与 42014。
import { createServer, type Server } from 'node:http'
import { randomBytes } from 'node:crypto'

export interface Delivered { touser: string; msgtype: string; key: string; at: number }
export type Behaviour = (req: { touser: string; msgtype: string; key: string; n: number; already: boolean }) =>
  Promise<'ok' | 'lost' | 'fail' | 'dup'> | 'ok' | 'lost' | 'fail' | 'dup'

/** key = 卡片的 task_id，文本取首行。'lost'：已送达但应答丢了（HTTP 500）；'fail'：没送达；'dup'：42014。 */
export async function fakeWecom(behaviour: Behaviour) {
  const delivered: Delivered[] = []
  const cards = new Set<string>()
  const calls = new Map<string, number>()
  const srv: Server = createServer((req, res) => {
    let b = ''
    req.on('data', c => { b += c })
    req.on('end', async () => {
      res.setHeader('content-type', 'application/json')
      const u = new URL(req.url!, 'http://x')
      if (u.pathname === '/cgi-bin/gettoken') return res.end(JSON.stringify({ errcode: 0, access_token: 'tk', expires_in: 7200 }))
      if (u.pathname === '/cgi-bin/message/update_template_card') return res.end(JSON.stringify({ errcode: 0 }))
      if (u.pathname !== '/cgi-bin/message/send') { res.statusCode = 404; return res.end('{}') }
      const j = JSON.parse(b)
      const key = j.msgtype === 'template_card' ? j.template_card.task_id : String(j.text?.content ?? '').split('\n')[0]
      const n = (calls.get(key) ?? 0) + 1; calls.set(key, n)
      const already = j.msgtype === 'template_card' && cards.has(key)
      const what = await behaviour({ touser: j.touser, msgtype: j.msgtype, key, n, already })
      if (what === 'dup' || already) return res.end(JSON.stringify({ errcode: 42014, errmsg: 'task_id already exist' }))
      if (what === 'fail') { res.statusCode = 500; return res.end('{}') }
      delivered.push({ touser: j.touser, msgtype: j.msgtype, key, at: Date.now() })
      if (j.msgtype === 'template_card') cards.add(key)
      if (what === 'lost') { res.statusCode = 500; return res.end('{}') }
      res.end(JSON.stringify({ errcode: 0, msgid: 'm' + n, response_code: 'rc_' + key.slice(-6) }))
    })
  })
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
  return { delivered, calls, base: `http://127.0.0.1:${(srv.address() as any).port}`, close: () => new Promise<void>(r => srv.close(() => r())) }
}

export function wecomConfig(databaseUrl: string, apiBase: string, over: Record<string, unknown> = {}): any {
  return {
    databaseUrl, orgId: 'org_inv', timezone: 'Asia/Shanghai',
    wecom: {
      mode: 'app', corpId: 'corp', agentId: '1', secret: 's', apiBase, callbackToken: 't',
      callbackAesKey: randomBytes(32).toString('base64').slice(0, 43), buttons: true,
      maxAttempts: 1000, retryBaseS: 0, retryMaxS: 0, breakerThreshold: 1e9, breakerOpenS: 1, heldRecheckS: 60, sendTimeoutS: 600,
      ...over
    }
  }
}

/** 让一个副本把当前到期的都发完（不启 LISTEN/定时器，直接驱动 pump）。 */
export async function drain(ch: any) {
  ch.pump()
  while (ch.pumping) await ch.pumping
}
