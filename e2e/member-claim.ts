#!/usr/bin/env node
// Member claims (API 1.12.0, Charter ADR 0012 design 8, B7): the member's Alcove proves to its other devices which
// organisation and member it belongs to with a claim Cloister signs, instead of saying so itself. Alcove checks it
// against the keys the policy snapshot carries; this scenario checks the Cloister side.
//
// Ways this could look right while being wrong, and the step that rules each out:
//   - a claim nobody can check → the policy snapshot carries the key, and the claim verifies with it alone;
//   - a device that cached the policy before the key came with it never seeing the key → the ETag names the key, so
//     the old ETag gets the whole policy;
//   - a claim that says more or less than the device it went to → its payload names the org, the member, the
//     Cloister device and the mesh identity asked for, and expires after CLOISTER_MEMBER_CLAIM_TTL_S;
//   - one device claiming for any Alcove it likes → the first claim binds the mesh identity, another is 409, and a
//     mesh device bound to one device cannot be claimed by a second, not even by the same member;
//   - a device that left still getting claims → a revoked device is 401 revoked;
//   - an org_token passing for a claim, or a claim for an org_token → neither verifies as the other, though one key
//     signs both;
//   - a binding that outlives the device → once it is revoked, a new device of that Alcove can bind it again.
//
// Needs DATABASE_URL only. Report: e2e/report/member-claim.md; e2e/report/member-claim-vector.json is a claim with
// its key, for checking Alcove's verifier against what Cloister signs.
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'
import { call, conforms, reportDir, resetClock, startCloud, step, steps, writeReport } from './cloud-env.ts'

const TTL = 3600
process.env.CLOISTER_MEMBER_CLAIM_TTL_S = String(TTL)
const env = await startCloud('member-claim', { sandbox: false, wecomSignIn: false })
const db = new pg.Client({ connectionString: env.databaseUrl })
await db.connect()
const admin = (method: string, path: string, body?: unknown) => call(method, env.access + path, { token: env.adminToken, body })
const meshKey = () => Buffer.from(generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('base64')

/** A member's approved device: its org_token. */
async function device(org_user_id: string, name: string) {
  const inv = await admin('POST', '/v1/admin/invites', { org_user_id, display_name: org_user_id })
  const j = await call('POST', `${env.access}/v1/access/join`, { body: { invite_code: inv.json.code, device: { name, platform: 'macos' } } })
  await admin('POST', `/v1/admin/devices/${j.json.device_id}/approve`)
  const g = await call('POST', `${env.access}/v1/access/refresh`, { body: { refresh_token: j.json.refresh_token } })
  if (!g.json?.org_token) throw new Error(`no org_token for ${name}: ${JSON.stringify(g.json)}`)
  return { id: j.json.device_id as string, token: g.json.org_token as string }
}
const claim = (token: string, mesh_device_id: string, mesh_public_key: string) =>
  call('POST', `${env.access}/v1/access/member-claim`, { token, body: { mesh_device_id, mesh_public_key } })

/** The claim's payload when it verifies with one of keys (raw Ed25519, base64), else null. */
function check(keys: string[], c: string) {
  const [tag, body, sig] = c.split('.')
  if (tag !== 'mc1' || !body || !sig) return null
  const ok = keys.some(k => verify(null, Buffer.from(`precinct-member-claim/1.${body}`),
    createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(k, 'base64').toString('base64url') }, format: 'jwk' }), Buffer.from(sig, 'base64url')))
  return ok ? JSON.parse(Buffer.from(body, 'base64url').toString()) : null
}

try {
  resetClock()
  const laptop = await device('zhangsan', '张三的笔记本')
  const desktop = await device('zhangsan', '张三的台式机')
  const pol = await call('GET', `${env.access}/v1/access/policy`, { token: laptop.token })
  const keys: string[] = pol.json?.member_claim_keys ?? []
  step('策略快照带上签成员声明用的公钥 member_claim_keys（32 字节 Ed25519，base64），符合契约',
    pol.status === 200 && conforms('policy', pol.json) && keys.length === 1 && Buffer.from(keys[0], 'base64').length === 32, pol.json?.member_claim_keys)
  // A device that cached the policy before 1.12.0 polls with the bare version as its ETag; it must not get a 304
  // that leaves it without member_claim_keys. The ETag this answer gave is what a current device sends back.
  const etag = pol.headers.get('etag') ?? ''
  const before = await call('GET', `${env.access}/v1/access/policy`, { token: laptop.token, headers: { 'if-none-match': `"${pol.json?.policy_version}"` } })
  const same = await call('GET', `${env.access}/v1/access/policy`, { token: laptop.token, headers: { 'if-none-match': etag } })
  step('策略的 ETag 随签声明的公钥变：只带版本号的旧 ETag 拿到完整策略和公钥，回传这次的 ETag 才是 304',
    etag !== `"${pol.json?.policy_version}"` && before.status === 200 && before.json?.member_claim_keys?.[0] === keys[0] && same.status === 304, [etag, before.status, same.status])

  const m1 = 'mesh-laptop-0001', k1 = meshKey()
  const t0 = Math.floor(Date.now() / 1000)
  const c1 = await claim(laptop.token, m1, k1)
  const p1 = c1.status === 200 ? check(keys, c1.json.claim) : null
  step('张三的笔记本要成员声明：200，格式 mc1.<payload>.<sig>，只用快照里的公钥就能验过，符合契约',
    c1.status === 200 && conforms('api#/$defs/member_claim_grant', c1.json) && !!p1 && conforms('api#/$defs/member_claim_payload', p1), [c1.status, c1.json, p1])
  step(`声明写明组织、成员、Cloister 设备、mesh 设备 id 和公钥；有效期是 CLOISTER_MEMBER_CLAIM_TTL_S（${TTL} 秒），expires_at 与 exp 一致`,
    p1?.org_id === 'org_e2e' && p1?.org_user_id === 'zhangsan' && p1?.device_id === laptop.id && p1?.mesh_device_id === m1 && p1?.mesh_public_key === k1 &&
    p1.exp - p1.iat === TTL && Math.abs(p1.iat - t0) <= 5 && new Date(c1.json.expires_at).getTime() === p1.exp * 1000, p1)

  const bound = (await db.query('SELECT mesh_device_id, mesh_public_key FROM devices WHERE device_id = $1', [laptop.id])).rows[0]
  const bindAudit = (await db.query("SELECT record FROM audit WHERE action = 'device.mesh_bind'")).rows.map(r => r.record)
  const again = await claim(laptop.token, m1, k1)
  step('第一次要声明时把这台设备和这个 mesh 身份绑定并记审计；同一身份再要一次照常给新的',
    bound?.mesh_device_id === m1 && bound?.mesh_public_key === k1 && bindAudit.length === 1 && bindAudit[0].resource === `device:${laptop.id}` &&
    again.status === 200 && !!check(keys, again.json.claim), { bound, bindAudit, again: again.status })

  const other = await claim(laptop.token, 'mesh-somewhere-else', meshKey())
  const otherKey = await claim(laptop.token, m1, meshKey())
  const denied = (await db.query("SELECT record FROM audit WHERE action = 'member.claim' AND record->>'result' = 'denied'")).rowCount
  step('同一台设备报别的 mesh 设备 id，或同一个 id 换了公钥：409 mesh_binding_conflict，记审计',
    other.status === 409 && other.json?.error === 'mesh_binding_conflict' && otherKey.status === 409 && denied === 2, [other.status, other.json, otherKey.status, denied])

  const lisi = await device('lisi', '李四的电脑')
  const steal = await claim(desktop.token, m1, k1)
  const stealOther = await claim(lisi.token, m1, k1)
  const m2 = 'mesh-desktop-0002', k2 = meshKey()
  const own = await claim(desktop.token, m2, k2)
  step('笔记本已绑的 mesh 设备，张三的台式机和李四都要不到它的声明（409）；台式机报自己的 mesh 身份照常拿到',
    steal.status === 409 && stealOther.status === 409 && own.status === 200 && check(keys, own.json.claim)?.mesh_device_id === m2,
    [steal.status, stealOther.status, own.status])

  const asToken = await call('GET', `${env.access}/v1/access/policy`, { token: c1.json.claim })
  const tokenAsClaim = check(keys, laptop.token)
  const [, body, sig] = c1.json.claim.split('.')
  const forgedBody = Buffer.from(JSON.stringify({ ...p1, org_user_id: 'lisi' })).toString('base64url')
  const forged = check(keys, `mc1.${forgedBody}.${sig}`)
  const stranger = generateKeyPairSync('ed25519')
  const strangerKey = Buffer.from(stranger.publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('base64')
  step('一把组织密钥签两样东西但互不冒充：声明当 org_token 用 401，org_token 当声明验不过；改了 payload 的声明、别的密钥都验不过',
    asToken.status === 401 && tokenAsClaim === null && forged === null && check([strangerKey], c1.json.claim) === null && !!check(keys, `mc1.${body}.${sig}`),
    [asToken.status, tokenAsClaim, forged])

  const bad = await claim(laptop.token, m1, 'not-a-key')
  const noAuth = await call('POST', `${env.access}/v1/access/member-claim`, { body: { mesh_device_id: m1, mesh_public_key: k1 } })
  step('公钥不是 32 字节的 base64 是 400；不带 org_token 是 401', bad.status === 400 && noAuth.status === 401, [bad.status, noAuth.status])

  await admin('POST', `/v1/admin/devices/${laptop.id}/revoke`)
  const revoked = await claim(laptop.token, m1, k1)
  step('笔记本被撤销后再要声明：401 revoked 带 wipe', revoked.status === 401 && revoked.json?.error === 'revoked' && revoked.json?.wipe === true, [revoked.status, revoked.json])

  const rejoined = await device('zhangsan', '张三的笔记本（重新加入）')
  const re = await claim(rejoined.token, m1, k1)
  step('同一台 Alcove 重新加入成了新设备：旧设备撤销了，mesh 身份放出来，新设备能绑上并拿到声明',
    re.status === 200 && check(keys, re.json.claim)?.device_id === rejoined.id, [re.status, re.json])

  writeFileSync(join(reportDir, 'member-claim-vector.json'), JSON.stringify({
    note: 'A member claim Cloister signed in e2e/member-claim.ts, with the key the policy snapshot carried: Alcove verifies it at iat.',
    member_claim_keys: keys, claim: re.json.claim, payload: check(keys, re.json.claim)
  }, null, 2) + '\n')
} catch (err) {
  step('scenario ran to completion', false, String((err as Error).stack ?? err))
} finally {
  await db.end().catch(() => {})
  await env.stop()
}

const failed = writeReport('member-claim.md', '成员声明（Charter ADR 0012 B7）',
  '访问服务签发成员声明，场景只用策略快照里的公钥验签，并核对数据库里的绑定和审计。e2e/report/member-claim-vector.json 是一份真声明和它的公钥，供 Alcove 的验签对照。')
if (failed) for (const r of env.procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
console.log(`\n${failed ? 'MEMBER-CLAIM FAILED' : 'MEMBER-CLAIM passed'} — report: e2e/report/member-claim.md (${steps.length} steps)`)
process.exit(failed ? 1 : 0)
