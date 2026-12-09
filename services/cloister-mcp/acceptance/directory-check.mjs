import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtemp, readdir, copyFile, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = resolve(process.argv[2] ?? '.')
const local = process.env.PGHOST
assert(local, 'run directory-check.sh to use an isolated database')
const databaseUrl = 'postgres://localhost/directory_check?host=' + encodeURIComponent(local) + '&port=54861'
const mod = name => import(pathToFileURL(resolve(root, name)).href)
const { default: Fastify } = await mod('node_modules/fastify/fastify.js')
const sdk = 'services/cloister-mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/'
const { McpServer } = await mod(sdk + 'server/mcp.js')
const { Client } = await mod(sdk + 'client/index.js')
const { InMemoryTransport } = await mod(sdk + 'inMemory.js')
const { buildApp } = await mod('services/access/src/app.ts')
const { connect, migrate } = await mod('services/access/src/db.ts')
const { EventHub } = await mod('services/access/src/events.ts')
const { ensureEdition } = await mod('services/access/src/policy.ts')
const { secret, sha256 } = await mod('services/access/src/crypto.ts')
const { registerWeb } = await mod('services/project/src/web.ts')
const { registerDirectoryTools } = await mod('services/cloister-mcp/directory.mjs')
const { ProjectError } = await mod('services/cloister-mcp/project.mjs')
const { loadConfig } = await mod('services/access/src/config.ts')
const db = connect(databaseUrl)
const api = 'http://127.0.0.1:18086'
const board = 'https://directory-check.example'
const adminToken = secret('test-admin')
const cfg = {
  orgId: 'directory-acceptance', port: 18086, host: '127.0.0.1', databaseUrl, publicUrl: board, webBoardUrl: board,
  signingKeyPem: generateKeyPairSync('ed25519').privateKey.export({ format:'pem', type:'pkcs8' }),
  adminToken, kek: randomBytes(32), directoryAdmins: ['directory-owner', 'directory-peer', 'pending-admin'],
  clientRedirectAllow: /^http:\/\/127\.0\.0\.1/
}
Object.assign(process.env, { DATABASE_URL: databaseUrl, CLOISTER_KEK: cfg.kek.toString('base64'),
  CLOISTER_SIGNING_KEY: cfg.signingKeyPem, CLOISTER_ADMIN_TOKEN: adminToken })
assert.deepEqual(loadConfig({ ...process.env, CLOISTER_MCP_DIRECTORY_ADMINS: ' directory-owner, ,directory-peer ' }).directoryAdmins,
  ['directory-owner', 'directory-peer'])
const events = new EventHub(db, databaseUrl)
const app = buildApp({ cfg, db, events })
const project = Fastify()
registerWeb(project, db, { webBoardUrl: board, accessPublicUrl: board })
const checks = []
const pass = name => { checks.push(name); console.log('PASS', name) }
const internal = '/v1/internal/directory'
const pickup = '/v1/access/directory/pickup'
let previousCode
const clients = []

async function request(method, path, { body, ...headers } = {}) {
  const res = await fetch(api + path, { method, redirect: 'error', headers: {
    ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers
  }, body: typeof body === 'string' ? body : body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, headers: res.headers, text: await res.text() }
}
const as = (actor, session) => ({ authorization: 'Bearer ' + session, 'x-cloister-member': encodeURIComponent(actor) })
const cookie = token => ({ cookie: 'cloister_board=' + token })
const form = (token, invite, csrf, origin = board) => ({
  ...cookie(token), origin, 'content-type':'application/x-www-form-urlencoded', body: new URLSearchParams({ invite, csrf }).toString()
})
const nativeAdmin = { authorization: 'Bearer ' + adminToken }
const newInvite = org_user_id => ({ org_user_id, display_name: '<目录受邀人>' })
const invitePost = (auth, person) => request('POST', internal + '/invites', { ...auth, body: newInvite(person) })
const json = r => JSON.parse(r.text)
const displayCode = text => /<code>([A-Z0-9]{4}(?:-[A-Z0-9]{4}){4})<\/code>/.exec(text)?.[1]
const csrfOf = text => /name="csrf" value="([^"]+)"/.exec(text)?.[1]
async function expect(code, promise) { const r = await promise; assert.equal(r.status, code); return r }
async function login(user) {
  const nonce = secret('wbn'), ticket = secret('wbt')
  await db.query("INSERT INTO web_tickets VALUES ($1,$2,'/board/',$3,now()+interval '1 minute')",
    [sha256(ticket),user,sha256(nonce)])
  const r = await project.inject({ method:'GET', url:'/v1/project/web/session?ticket=' + ticket, headers:{cookie:'cloister_login='+nonce} })
  assert.equal(r.statusCode, 302)
  const session = r.cookies.find(c => c.name === 'cloister_board')
  assert.ok(session?.httpOnly && session.secure)
  return session.value
}
async function tools(member, session) {
  const [a,b] = InMemoryTransport.createLinkedPair()
  const server = new McpServer({name:'directory-check',version:'1'})
  const client = new Client({name:'directory-check-client',version:'1'})
  clients.push(client,server)
  registerDirectoryTools(server, {member,session,tool(name,description,inputSchema,handler) {
    server.registerTool(name,{description,inputSchema},async args => {
      try { return {content:[{type:'text',text:JSON.stringify(await handler(args))}]} }
      catch (err) { return {isError:true,content:[{type:'text',text:err instanceof ProjectError ? err.message : 'unexpected'}]} }
    })
  }}, api)
  await server.connect(a); await client.connect(b)
  return (name, arguments_ = {}) => client.callTool({ name:'cloister_directory_'+name, arguments:arguments_ })
}
function result(answer) { assert.ok(!answer.isError); return JSON.parse(answer.content[0].text) }

try {
  const beforeMigration = await mkdtemp(resolve(import.meta.dirname, 'old-migrations.'))
  const allMigrations = resolve(root, 'services/access/migrations')
  try {
    for (const name of await readdir(allMigrations))
      if (/^00[1-7]_.*\.sql$/.test(name)) await copyFile(resolve(allMigrations,name),resolve(beforeMigration,name))
    await migrate(db,beforeMigration)
  } finally { await rm(beforeMigration,{recursive:true}) }
  await db.query("INSERT INTO org_invites(invite_id,code_hash,org_user_id,display_name,created_by,expires_at) VALUES ($1,$2,$3,$4,$5,now()+interval '1 hour')",
    ['old-invite',sha256('0123456789ABCDEFGHJK'),'prior-member','Prior','admin'])
  await migrate(db)
  await migrate(db)
  await ensureEdition(db)
  await db.query("INSERT INTO users(org_user_id,display_name) VALUES ('directory-owner','Owner'),('directory-peer','Peer'),('ordinary-owner','Ordinary'),('pending-admin','Pending'),('known-member','Known')")
  await db.query("INSERT INTO devices(device_id,org_user_id,name,platform,state) SELECT 'initial-'||org_user_id,org_user_id,'initial','macos',CASE WHEN org_user_id='pending-admin' THEN 'pending' ELSE 'approved' END FROM users")
  await events.start()
  await app.listen({port:cfg.port,host:cfg.host})
  const owner = await login('directory-owner'), peer = await login('directory-peer'), ordinary = await login('ordinary-owner')
  const ownerAuth = as('directory-owner',owner), peerAuth = as('directory-peer',peer), ordinaryAuth = as('ordinary-owner',ordinary)
  const ownerMcp = await tools('directory-owner',owner), memberMcp = await tools('ordinary-owner',ordinary)
  const unauthorized = await memberMcp('members')
  assert.equal(unauthorized.isError,true)
  assert.equal(unauthorized.content[0].text,'当前成员没有目录操作权限')
  pass('真实 Board 会话通过 MCP SDK 注册并调用；普通成员收到预定义拒绝')

  await expect(401, invitePost({},'someone'))
  await expect(401, invitePost(nativeAdmin,'someone'))
  await expect(403, invitePost(as('directory-peer',owner),'someone'))
  await expect(403, invitePost(ordinaryAuth,'someone'))
  await expect(401, request('GET','/v1/admin/devices',ownerAuth))
  await expect(403, invitePost(ownerAuth,'Directory-Owner'))
  await expect(403, invitePost(ownerAuth,'DIRECTORY-PEER'))
  await expect(409, invitePost(ownerAuth,'Known-Member'))
  const temporary = secret('wbs')
  await db.query("INSERT INTO web_sessions(session_hash,org_user_id,expires_at) VALUES ($1,'pending-admin',now()+interval '1 hour')",[sha256(temporary)])
  await expect(401, invitePost(as('pending-admin',temporary),'someone'))
  pass('普通成员、会话身份不一致、全站 bearer、待审批设备、自我及其他目录管理员目标、既有账号均被拒绝')

  const created = result(await ownerMcp('invite',newInvite('incoming-member')))
  assert.equal(created.pickup_state,'pending')
  assert.equal(created.state,'open')
  assert.equal(new URL(created.pickup_url).origin,board)
  assert.equal(new URL(created.pickup_url).pathname,pickup)
  for (const forbidden of ['code','code_hash','session','token','used_by_device']) assert.equal(Object.hasOwn(created,forbidden),false)
  const id = created.invite_id
  const url = pickup+'?invite='+id
  await expect(409, invitePost(peerAuth,'INCOMING-MEMBER'))
  await expect(401, request('GET',url))
  await expect(403, request('GET',url,cookie(ordinary)))
  await expect(404, request('GET',url,cookie(peer)))
  await expect(404, request('GET',internal+'/invites/'+id,peerAuth))
  await expect(404, request('DELETE',internal+'/invites/'+id,peerAuth))
  await expect(404, request('POST',internal+'/invites/'+id+'/approve',peerAuth))
  await expect(409, request('POST',internal+'/invites/'+id+'/approve',ownerAuth))
  const publicView = await expect(200, request('GET',url,cookie(owner)))
  assert.ok(publicView.text.includes('&lt;目录受邀人&gt;'))
  assert.ok(publicView.headers.get('cache-control')?.includes('no-store'))
  assert.ok(publicView.headers.get('content-security-policy')?.includes("frame-ancestors 'none'"))
  assert.equal(displayCode(publicView.text),undefined)
  const csrf = csrfOf(publicView.text)
  assert.ok(csrf)
  await expect(403, request('POST',pickup,form(owner,id,csrf,'https://foreign.example')))
  await expect(403, request('POST',pickup,form(owner,id,'bad')))
  const otherSession = await login('directory-owner')
  await expect(403, request('POST',pickup,form(otherSession,id,csrf)))
  const pick = await Promise.all(Array.from({length:2}, () => request('POST',pickup,form(owner,id,csrf))))
  assert.equal(pick.map(x => x.status).sort().join(','),'200,409')
  previousCode = displayCode(pick.find(x => x.status===200).text)
  assert.ok(previousCode)
  await expect(409, request('GET',url,cookie(owner)))
  const afterPickup = result(await ownerMcp('invite_status',{invite_id:id}))
  assert.equal(afterPickup.pickup_state,'claimed')
  assert.equal(Object.hasOwn(afterPickup,'pickup_url'),false)
  assert.equal(JSON.stringify(afterPickup).includes(previousCode),false)
  pass('链接仅发起人可见；GET 不发码；跨源、错误 CSRF、其他会话失败；并发领取只发一次')

  const join = () => request('POST','/v1/access/join',{body:{invite_code:previousCode,device:{name:'incoming laptop',platform:'macos'}}})
  const joins = await Promise.all([join(),join()])
  assert.equal(joins.map(x => x.status).sort().join(','),'200,401')
  const joined = json(joins.find(x => x.status===200))
  assert.equal(joined.device_state,'pending')
  assert.equal(Object.hasOwn(joined,'org_token'),false)
  assert.equal(result(await ownerMcp('members')).members.some(x => x.org_user_id==='incoming-member'),false)
  await expect(403, request('POST','/v1/access/refresh',{body:{refresh_token:joined.refresh_token}}))
  const approval = result(await ownerMcp('device_approve',{invite_id:id}))
  assert.equal(approval.device_state,'approved')
  await expect(409, request('POST',internal+'/invites/'+id+'/approve',ownerAuth))
  const grant = json(await expect(200, request('POST','/v1/access/refresh',{body:{refresh_token:joined.refresh_token}})))
  assert.ok(grant.org_token)
  assert.ok(result(await ownerMcp('members')).members.some(x => x.org_user_id==='incoming-member'))
  const deviceEvents = (await db.query("SELECT event FROM device_events WHERE device_id=$1",[joined.device_id])).rows
  assert.ok(deviceEvents.some(x => x.event.type === 'device.state' && x.event.device_state==='approved'))
  const audit = (await db.query("SELECT actor,action,record FROM audit WHERE record->>'resource' IN ($1,$2)",['invite:'+id,'device:'+joined.device_id])).rows
  assert.ok(['invite.create','invite.pickup','device.approve'].every(action => audit.some(x => x.action===action && x.actor==='directory-owner')))
  assert.ok(audit.some(x => x.action==='device.register' && x.actor==='incoming-member'))
  const row = (await db.query('SELECT * FROM org_invites WHERE invite_id=$1',[id])).rows[0]
  for (const payload of [row,audit,afterPickup,approval]) {
    const data = JSON.stringify(payload)
    assert.equal([previousCode, previousCode.replace(/-/g,''),owner,joined.refresh_token,grant.org_token,adminToken,cfg.kek.toString('base64')].some(v => data.includes(v)),false)
  }
  pass('原生邀请加入仅一次，审批前无组织令牌，审批后可刷新，事件和审计真实落库且无凭据')

  const revoke = result(await ownerMcp('invite',newInvite('revoked-target')))
  const expired = result(await ownerMcp('invite',newInvite('expired-target')))
  const taken = result(await ownerMcp('invite',newInvite('taken-target')))
  await db.query("UPDATE org_invites SET expires_at=now()-interval '1 second' WHERE invite_id=$1",[expired.invite_id])
  await expect(409,request('GET',pickup+'?invite='+expired.invite_id,cookie(owner)))
  const takenForm = await expect(200,request('GET',pickup+'?invite='+taken.invite_id,cookie(owner)))
  const takenCsrf = csrfOf(takenForm.text)
  await db.query("INSERT INTO users(org_user_id,display_name) VALUES ('TAKEN-TARGET','No takeover')")
  await expect(409,request('POST',pickup,form(owner,taken.invite_id,takenCsrf)))
  const revokeForm = await expect(200,request('GET',pickup+'?invite='+revoke.invite_id,cookie(owner)))
  const extraCode = displayCode((await expect(200,request('POST',pickup,form(owner,revoke.invite_id,csrfOf(revokeForm.text))))).text)
  assert.ok(extraCode)
  assert.equal(result(await ownerMcp('invite_revoke',{invite_id:revoke.invite_id})).state,'revoked')
  await expect(401,request('POST','/v1/access/join',{body:{invite_code:extraCode,device:{name:'blocked',platform:'macos'}}}))
  const listing = result(await ownerMcp('invites',{limit:1}))
  assert.equal(listing.invites.length,1)
  assert.ok(listing.next_before)
  const next = result(await ownerMcp('invites',{limit:1,before:listing.next_before}))
  assert.notEqual(next.invites[0].invite_id,listing.invites[0].invite_id)
  assert.equal(json(await expect(200,request('GET',internal+'/invites',peerAuth))).invites.length,0)
  pass('撤销、过期、既有身份竞争、分页和跨管理员隔离')

  await db.query('UPDATE web_sessions SET revoked_at=now() WHERE session_hash=$1',[sha256(owner)])
  await expect(401,request('GET',internal+'/members',ownerAuth))
  const expiredSession = await login('directory-owner')
  await db.query("UPDATE web_sessions SET expires_at=now()-interval '1 second' WHERE session_hash=$1",[sha256(expiredSession)])
  await expect(401,request('GET',internal+'/members',as('directory-owner',expiredSession)))
  await db.query("UPDATE users SET left_at=now() WHERE org_user_id='directory-peer'")
  await expect(401,request('GET',internal+'/members',peerAuth))
  await db.query("UPDATE devices SET state='revoked' WHERE org_user_id='directory-owner'")
  await expect(401,request('GET',internal+'/members',as('directory-owner',otherSession)))
  pass('退出、过期、成员离开、最后批准设备撤销即时阻断')

  await expect(200,request('POST','/v1/access/join',{body:{invite_code:'0123-4567-89AB-CDEF-GHJK',device:{name:'previous migration',platform:'macos'}}}))
  const consoleInvite = json(await expect(201,request('POST','/v1/admin/invites',{...nativeAdmin,body:newInvite('legacy-target')})))
  assert.match(consoleInvite.code,/^[A-Z0-9]{4}(?:-[A-Z0-9]{4}){4}$/)
  const oldJoin = json(await expect(200,request('POST','/v1/access/join',{body:{invite_code:consoleInvite.code,device:{name:'console',platform:'macos'}}})))
  await expect(200,request('POST','/v1/admin/devices/'+oldJoin.device_id+'/approve',nativeAdmin))
  const off = buildApp({cfg:{...cfg,directoryAdmins:[]},db,events})
  try { assert.equal((await off.inject({method:'GET',url:internal+'/members'})).statusCode,404) }
  finally { await off.close() }
  pass('迁移前的邀请仍可使用，旧全站邀请与批准兼容，空显式授权关闭新路由')
  console.log('PASS',checks.length,'end-to-end groups')
} finally {
  for (const client of clients) await client.close()
  await app.close()
  await project.close()
  await events.stop()
  await db.end()
}
