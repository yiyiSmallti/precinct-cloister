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
  { userid: 'wangwu', name: '王五', department: [3] },
  { userid: 'zhaoliu', name: '赵六', department: [] },
  { userid: 'qianqi', name: '钱七', department: [] }
]

process.env.CLOISTER_E2E_WECOM = 'aibot'
const env = await startCloud('wecom-profiles', {
  bothost: true,
  project: true,
  sandbox: false,
  fakeOrch: true,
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
  await env.enroll('zhaoliu', '赵六 MacBook')
  await env.enroll('qianqi', '钱七 MacBook')

  const makeSessionCookie = async (userId: string) => {
    const token = 'wbs_' + randomBytes(24).toString('hex')
    await db.query(
      `INSERT INTO web_sessions(session_hash, org_user_id, expires_at, member_approval_id, web_auth_method)
       VALUES ($1, $2, now() + interval '1 hour', NULL, 'wecom')`,
      [sha256(token), userId]
    )
    return `cloister_board=${token}`
  }
  const zhangCookie = await makeSessionCookie('zhangsan')
  const liCookie = await makeSessionCookie('lisi')
  const zhaoCookie = await makeSessionCookie('zhaoliu')
  const qianCookie = await makeSessionCookie('qianqi')
  const adminHeaders = { authorization: `Bearer ${env.adminToken}`, 'content-type': 'application/json' }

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

  // 4. Profiles API enforces hierarchy: L1 member sees only self (not unbound wangwu or unassigned peers)
  await env.wecom.say('zhaoliu', '未分部门成员赵六的群消息', { chatId: 'grp_ops_1', msgId: 'grp_m3' })
  await sleep(300)
  const zhangMe = await fetch(`${board}/v1/project/web/me`, { headers: { cookie: zhangCookie } }).then(r => r.json() as any)
  const l1ProfRes = await fetch(`${board}/v1/project/web/profiles`, { headers: { cookie: zhangCookie } }).then(r => r.json() as any)
  const zProfL1 = l1ProfRes.profiles?.find((p: any) => p.wecom_userid === 'zhangsan')
  const qianEmptyDeptProf = await fetch(`${board}/v1/project/web/profiles`, { headers: { cookie: qianCookie } }).then(r => r.json() as any)
  step('L1 普通成员仅见本人建档，看不到未绑定成员王五与未分部门成员；同为空部门的钱七也看不到赵六',
    zhangMe?.org_role === 'member' &&
    l1ProfRes.profiles?.length === 1 &&
    zProfL1?.group_count === 1 &&
    zProfL1?.direct_count === 1 &&
    zProfL1?.groups?.includes('grp_ops_1') &&
    !l1ProfRes.profiles?.some((p: any) => p.wecom_userid === 'wangwu' || p.wecom_userid === 'zhaoliu') &&
    !qianEmptyDeptProf.profiles?.some((p: any) => p.wecom_userid === 'zhaoliu'),
    { zhangMe, l1Profiles: l1ProfRes.profiles, qianProfiles: qianEmptyDeptProf.profiles })

  // 5. Forwarded customer chatrecord + mixed/quote customer note archiving & Alcove sync
  await env.wecom.say('zhangsan', '', {
    msgId: 'fwd_c1',
    type: 'chatrecord',
    extra: {
      chatrecord: {
        title: '与宏远科技客户群的聊天记录',
        item: [
          { from_name: '客户王总', msgtype: 'text', text: { content: '希望月底前交付私有化部署方案' } },
          { from_name: '张三', msgtype: 'text', text: { content: '好的，周五发正式报价单' } }
        ]
      }
    }
  })
  const fwdReply = await waitSent('zhangsan', s => !!s.text?.includes('已归档客户「宏远科技客户群」'))
  const zhangFwdTrg = await engZhang.waitTrigger(t => t.source === 'wecom' && t.text.includes('希望月底前交付私有化部署方案'))

  await env.wecom.say('zhangsan', '', {
    msgId: 'mix_c2',
    type: 'mixed',
    extra: {
      quote: { msgtype: 'text', text: { content: '预算30万以内' } },
      mixed: {
        msg_item: [
          { msgtype: 'text', text: { content: '客户：星河科技 需要下周三给POC演示' } },
          { msgtype: 'image', image: { url: 'https://example.invalid/poc.png' } }
        ]
      }
    }
  })
  const mixReply = await waitSent('zhangsan', s => !!s.text?.includes('已归档客户「星河科技」'))
  const custRes = await fetch(`${board}/v1/project/web/customers`, { headers: { cookie: zhangCookie } }).then(r => r.json() as any)
  const hongyuan = custRes.records?.find((r: any) => r.customer_name === '宏远科技客户群')
  const xinghe = custRes.records?.find((r: any) => r.customer_name === '星河科技')
  step('合并转发客户聊天记录与图文/引用客户笔记自动归档入库、同步至发送人 Alcove Index 并支持 /v1/project/web/customers 查询',
    Boolean(fwdReply) &&
    Boolean(zhangFwdTrg) &&
    Boolean(mixReply) &&
    hongyuan?.source === 'forwarded' &&
    hongyuan?.raw_text?.includes('客户王总: 希望月底前交付私有化部署方案') &&
    xinghe?.source === 'note' &&
    xinghe?.raw_text?.includes('[引用] 预算30万以内') &&
    xinghe?.raw_text?.includes('[图片]'),
    { fwdReply, mixReply, records: custRes.records })

  // 6. Permission hierarchy across L1 / L2 (dept_lead with tree) / capability / L3 (org_admin) + unbound records
  await db.query(
    `INSERT INTO bot_customer_records(id, customer_name, source, reporter_wecom_userid, reporter_org_user_id, title, raw_text, summary)
     VALUES ('cr_unbound_1', '未绑定客户A', 'note', 'wangwu', NULL, '未绑定线索', '来自未绑定企微账号的线索', '来自未绑定企微账号的线索')`
  )
  const liCustAsL1 = await fetch(`${board}/v1/project/web/customers`, { headers: { cookie: liCookie } }).then(r => r.json() as any)
  const zhaoCustAsL1 = await fetch(`${board}/v1/project/web/customers`, { headers: { cookie: zhaoCookie } }).then(r => r.json() as any)

  // Configure department tree: dept_root -> 2 (zhangsan's dept); promote lisi to dept_lead managing dept_root
  const deptPut = await fetch(`${env.access}/v1/admin/departments`, {
    method: 'PUT',
    headers: adminHeaders,
    body: JSON.stringify({
      departments: [
        { dept_id: 'dept_root', parent_id: '', name: '研发中心' },
        { dept_id: '2', parent_id: 'dept_root', name: '平台组' },
        { dept_id: '3', parent_id: '', name: '产品部' }
      ]
    })
  })
  assert.equal(deptPut.status, 200)
  const liRolePut = await fetch(`${env.access}/v1/admin/users/lisi/role`, {
    method: 'PUT',
    headers: adminHeaders,
    body: JSON.stringify({ org_role: 'dept_lead', managed_departments: ['dept_root'] })
  })
  assert.equal(liRolePut.status, 200)

  const liProfAsL2 = await fetch(`${board}/v1/project/web/profiles`, { headers: { cookie: liCookie } }).then(r => r.json() as any)
  const liCustAsL2 = await fetch(`${board}/v1/project/web/customers`, { headers: { cookie: liCookie } }).then(r => r.json() as any)
  step('L2 部门负责人沿部门树继承可见子部门成员建档与客户记录，但不可见未绑定记录与空部门成员',
    liCustAsL1.records?.length === 0 &&
    zhaoCustAsL1.records?.length === 0 &&
    liProfAsL2.profiles?.some((p: any) => p.wecom_userid === 'zhangsan') &&
    !liProfAsL2.profiles?.some((p: any) => p.wecom_userid === 'wangwu' || p.wecom_userid === 'zhaoliu') &&
    liCustAsL2.records?.some((r: any) => r.customer_name === '宏远科技客户群') &&
    !liCustAsL2.records?.some((r: any) => r.customer_name === '未绑定客户A'),
    { liProfAsL2: liProfAsL2.profiles, liCustAsL2: liCustAsL2.records })

  // Grant qianqi specialist capability customer.read_all (remains L1 member)
  const qianPermPut = await fetch(`${env.access}/v1/admin/users/qianqi/permissions`, {
    method: 'PUT',
    headers: adminHeaders,
    body: JSON.stringify({ permissions: ['customer.read_all'] })
  })
  assert.equal(qianPermPut.status, 200)
  const qianCustSpec = await fetch(`${board}/v1/project/web/customers`, { headers: { cookie: qianCookie } }).then(r => r.json() as any)
  const qianProfSpec = await fetch(`${board}/v1/project/web/profiles`, { headers: { cookie: qianCookie } }).then(r => r.json() as any)

  // Promote zhangsan to L3 org_admin: sees all profiles & customers including unbound wangwu, and writes audit
  const zhangAdminPut = await fetch(`${env.access}/v1/admin/users/zhangsan/role`, {
    method: 'PUT',
    headers: adminHeaders,
    body: JSON.stringify({ org_role: 'org_admin' })
  })
  assert.equal(zhangAdminPut.status, 200)
  const adminProfRes = await fetch(`${board}/v1/project/web/profiles`, { headers: { cookie: zhangCookie } }).then(r => r.json() as any)
  const adminCustRes = await fetch(`${board}/v1/project/web/customers`, { headers: { cookie: zhangCookie } }).then(r => r.json() as any)
  const wProf = adminProfRes.profiles?.find((p: any) => p.wecom_userid === 'wangwu')
  const auditRows = (await db.query("SELECT actor, action, record->>'reason' AS reason FROM audit WHERE action IN ('profiles.read', 'customers.read') ORDER BY ts DESC LIMIT 10")).rows
  step('专项能力 customer.read_all 跨部门只读客户但不越权看建档；L3 org_admin 兜底可见全组织与未绑定记录并写审计',
    qianCustSpec.records?.some((r: any) => r.customer_name === '未绑定客户A') &&
    qianCustSpec.records?.some((r: any) => r.customer_name === '宏远科技客户群') &&
    !qianProfSpec.profiles?.some((p: any) => p.wecom_userid === 'zhangsan' || p.wecom_userid === 'wangwu') &&
    wProf?.group_count === 1 &&
    wProf?.recent_summary?.includes('数据库备份') &&
    adminProfRes.profiles?.some((p: any) => p.wecom_userid === 'zhaoliu') &&
    adminCustRes.records?.some((r: any) => r.customer_name === '未绑定客户A') &&
    auditRows.some((a: any) => a.actor === 'zhangsan' && a.action === 'profiles.read'),
    { qianCustCount: qianCustSpec.records?.length, qianProfCount: qianProfSpec.profiles?.length, wProf, auditRows })

  mkdirSync(reportDir, { recursive: true })
  writeReport('wecom-profiles', 'WeCom Silent Profiling & Cross-Member Delivery E2E Report')
} finally {
  await db.end().catch(() => {})
  await env.stop()
}
