#!/usr/bin/env node
// End-to-end verification of silent WeCom group & direct archiving, member profiling,
// silent proactive-push suppression, and cross-member delivery to a colleague's Alcove Index.
// Writes report/wecom-profiles.md.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import pg from 'pg'
import { reportDir, resetClock, sleep, startCloud, step, writeReport } from './cloud-env.ts'
import { Engine, until } from './engine.ts'

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')

const members = [
  { userid: 'zhangsan', name: '张三', department: [2] },
  { userid: 'lisi', name: '李四', department: [3] },
  { userid: 'wangwu', name: '王五', department: [3] }
]

const env = await startCloud('wecom-profiles', {
  bothost: true,
  project: true,
  sandbox: false,
  fakeOrch: true,
  wecomTransport: 'aibot',
  members,
  bothostEnv: {
    WECOM_SILENT_PROACTIVE: 'true'
  }
})

const db = new pg.Client({ connectionString: env.databaseUrl })
await db.connect()
const board = env.project!
const sentTo = (u: string) => env.wecom.sent.filter(s => s.touser === u)
const waitSent = (u: string, pred: (s: (typeof env.wecom.sent)[number]) => boolean, ms = 15000) => until(() => sentTo(u).find(pred), ms)

try {
  resetClock()
  await env.enroll('zhangsan', '张三 MacBook')
  await env.enroll('lisi', '李四 MacBook')

  const token = 'wbs_' + randomBytes(24).toString('hex')
  await db.query(
    `INSERT INTO web_sessions(session_hash, org_user_id, expires_at, member_approval_id, web_auth_method)
     VALUES ($1, 'zhangsan', now() + interval '1 hour', NULL, 'wecom')`,
    [sha256(token)]
  )
  const zhangCookie = `cloister_board=${token}`

  const engZhang = new Engine(env.dailyHost, env.serviceToken)
  await engZhang.hello('zhangsan', 'dr_z')
  const engLi = new Engine(env.dailyHost, env.serviceToken)
  await engLi.hello('lisi', 'dr_l')

  // 1. Silent proactive push suppression: client-channel attention notice must NOT push to WeCom
  await engZhang.send({ id: 'out_silent_1', channel: { source: 'client', thread: 'main', address: {} }, kind: 'notice', text: '不应该主动发企微的提醒' })
  await sleep(600)
  step('WECOM_SILENT_PROACTIVE=true 时不主动发企微推送消息',
    !sentTo('zhangsan').some(s => s.text?.includes('不应该主动发企微')),
    sentTo('zhangsan'))

  // 2. Group chat silent archiving & profiling (even for unbound corp member wangwu, zero replies sent)
  await env.wecom.say('wangwu', '大家注意下周三发布前要核对数据库备份', { chatId: 'grp_ops_1', msgId: 'grp_m1' })
  await env.wecom.say('zhangsan', '收到，我来跟进备份脚本', { chatId: 'grp_ops_1', msgId: 'grp_m2' })
  await sleep(500)
  const archRows = (await db.query('SELECT scope, chat_id, wecom_userid, text FROM bot_wecom_archive ORDER BY created_at')).rows
  step('群聊消息静默归档并建立成员档案（含未绑定成员），且不在群里发任何消息',
    archRows.length >= 2 &&
    archRows.some(r => r.scope === 'group' && r.wecom_userid === 'wangwu' && r.chat_id === 'grp_ops_1') &&
    sentTo('wangwu').length === 0,
    { archRows, wangwuSent: sentTo('wangwu') })

  // 3. Direct chat silent archiving + cross-member delivery to colleague's Alcove Index / daily bot
  await env.wecom.say('zhangsan', '转告 @李四：请帮忙 review 一下 PR #90', { msgId: 'dir_m1' })
  const confirmReply = await waitSent('zhangsan', s => !!s.text?.includes('已转达给 李四'))
  const liTrg = await engLi.waitTrigger(t => t.source === 'org' && t.meta?.cloisterSource === 'delivery' && t.text.includes('PR #90'))
  await sleep(400)
  step('企微私聊「转告 @同事：内容」跨成员投递到对方 Alcove Index / 助手队列，且不主动给对方发企微打扰',
    Boolean(confirmReply) &&
    liTrg?.actor?.id === 'zhangsan' &&
    liTrg?.text === '请帮忙 review 一下 PR #90' &&
    sentTo('lisi').length === 0,
    { confirmReply, liTrg, lisiWecomSent: sentTo('lisi') })

  // 4. Profiles API returns accumulated group + direct stats
  const profRes = await fetch(`${board}/v1/project/web/profiles`, { headers: { cookie: zhangCookie } }).then(r => r.json() as any)
  const zProf = profRes.profiles?.find((p: any) => p.wecom_userid === 'zhangsan')
  const wProf = profRes.profiles?.find((p: any) => p.wecom_userid === 'wangwu')
  step('/v1/project/web/profiles 返回静默沉淀的成员档案（群聊计数、私聊计数、活跃群与摘要）',
    zProf?.group_count === 1 &&
    zProf?.direct_count === 1 &&
    zProf?.groups?.includes('grp_ops_1') &&
    wProf?.group_count === 1 &&
    wProf?.recent_summary?.includes('数据库备份'),
    profRes.profiles)

  mkdirSync(reportDir, { recursive: true })
  writeReport('wecom-profiles', 'WeCom Silent Profiling & Cross-Member Delivery E2E Report')
} finally {
  await db.end().catch(() => {})
  await env.stop()
}
