// A member binds a Gitea account they already have (API 1.16.0), so their devices push as that account and Cloister
// never makes a second one or touches its password. One of their approved devices starts it (POST
// /v1/access/forge-binding) and opens the address it gets in the browser: Gitea's OAuth page for the organisation's app
// (the board's sign-in app; its registered callback, the board's, sends states of this flow on to
// /v1/access/forge/callback). Gitea says which account signed in; Cloister refuses site administrators and accounts
// another member has bound, then asks the person in the browser to confirm, naming the member the account will serve.
// Gitea skips its own consent page for an app the account authorized before, so without that question a link someone
// else started could bind your account to them. Confirmed, the member's devices hear forge.updated and ask again.
import { createHash, randomBytes } from 'node:crypto'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { audit } from './audit.ts'
import { secret, seal, sha256, unseal } from './crypto.ts'
import { tx } from './db.ts'
import { type Forge, notifyForge } from './forge.ts'
import { deleteGiteaToken, GiteaWriteDenied } from './gitea-admin.ts'
import { exchangeGiteaCode, FORGE_OAUTH_SCOPE, giteaSelf, GiteaGrantError, type GiteaSelf, type GiteaTokens } from './gitea-oauth.ts'
import { HttpError } from './http-error.ts'

/** How long the browser round trip, and then the confirmation, may take. */
const BIND_TTL_S = 10 * 60
/** The prefix the board's Gitea callback knows this flow's states by (services/project/src/web.ts). */
export const BIND_STATE_PREFIX = 'gfb'

const esc = (s: string) => s.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!))

/** A page for the browser; never framed (the confirm button must not be clickable from another site), never cached. */
function page(reply: FastifyReply, status: number, title: string, body: string) {
  return reply.code(status).type('text/html; charset=utf-8')
    .header('cache-control', 'no-store').header('referrer-policy', 'no-referrer')
    .header('x-frame-options', 'DENY').header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'")
    .send(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>body{font:16px/1.6 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#222}
button{font:inherit;padding:.5rem 1.2rem;margin-right:.6rem;border-radius:6px;border:1px solid #888;background:#fff;cursor:pointer}
button.primary{background:#1f6feb;border-color:#1f6feb;color:#fff}</style><h1>${esc(title)}</h1>${body}</html>`)
}
const AGAIN = '<p>回到 Alcove 的「组织」设置页，重新点「用我的 Gitea 账号授权」。</p>'

export function registerForgeBinding(app: FastifyInstance, f: Forge, approvedDevice: (req: any) => Promise<{ user: string; device: string }>) {
  const { db, cfg, kek } = f

  app.post('/v1/access/forge-binding', async (req, reply) => {
    const a = await approvedDevice(req)
    if (!cfg.oauth) throw new HttpError(404, 'not_found', 'binding a Gitea account you already have is not set up here (no Gitea OAuth app)')
    const state = secret(BIND_STATE_PREFIX)
    const verifier = randomBytes(32).toString('base64url')
    const expires = new Date(Date.now() + BIND_TTL_S * 1000)
    await db.query('DELETE FROM forge_bind_states WHERE expires_at < now()')
    await db.query('INSERT INTO forge_bind_states(state_hash, org_user_id, device_id, verifier_enc, expires_at) VALUES ($1, $2, $3, $4, $5)',
      [sha256(state), a.user, a.device, seal(kek, Buffer.from(verifier)), expires])
    await audit(db, { origin: 'access', actor: a.user, action: 'forge.bind_start', resource: `device:${a.device}` })
    const to = new URL(cfg.publicUrl + '/login/oauth/authorize')
    to.search = new URLSearchParams({
      client_id: cfg.oauth.clientId, redirect_uri: cfg.oauth.redirectUri, response_type: 'code', scope: FORGE_OAUTH_SCOPE, state,
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url')
    }).toString()
    return reply.code(201).send({ url: to.toString(), expires_at: expires.toISOString() })
  })

  // Gitea sends the browser back here (through the board's callback) with the code.
  app.get('/v1/access/forge/callback', async (req, reply) => {
    const q = req.query as Record<string, string>
    if (!cfg.oauth) return page(reply, 404, '没有开启 Gitea 账号绑定', '<p>这个组织没有配置 Gitea 授权应用。</p>')
    // Taken once: a second visit (a reload, a copied link) finds it used.
    const row = (await db.query(`UPDATE forge_bind_states SET gitea_uid = '' WHERE state_hash = $1 AND expires_at > now() AND gitea_uid IS NULL
      RETURNING org_user_id, device_id, verifier_enc`, [sha256(q.state ?? '')])).rows[0]
    if (!row) return page(reply, 400, '绑定链接已失效', '<p>这个授权链接已经用过或过期了。</p>' + AGAIN)
    const drop = () => db.query('DELETE FROM forge_bind_states WHERE state_hash = $1', [sha256(q.state)])
    if (q.error || !q.code) { await drop(); return page(reply, 400, '没有授权', '<p>你在 Gitea 上没有同意授权，什么都没有绑定。</p>' + AGAIN) }
    let tokens: GiteaTokens, me: GiteaSelf
    try {
      tokens = await exchangeGiteaCode(cfg, cfg.oauth, q.code, unseal(kek, row.verifier_enc).toString())
      me = await giteaSelf(cfg.apiUrl, tokens.access)
    } catch (e) {
      await drop()
      if (e instanceof GiteaGrantError) return page(reply, 400, '授权没有通过', '<p>Gitea 没有认这次授权。</p>' + AGAIN)
      req.log.warn(e, 'Gitea binding: exchanging the code failed')
      return page(reply, 502, 'Gitea 暂时连不上', '<p>连廊这会儿连不上 Gitea，请稍后再试。</p>' + AGAIN)
    }
    const refuse = async (why: string, text: string) => {
      await drop()
      await audit(db, { origin: 'access', actor: row.org_user_id, action: 'forge.bind', resource: `user:${row.org_user_id}`, result: 'denied', reason: `gitea:${me.id}/${me.login}: ${why}` })
      return page(reply, 403, '不能绑定这个账号', `<p>${text}</p>`)
    }
    // A site administrator's token can do anything in Gitea: not something to hand a device for pushing code.
    if (me.is_admin) return refuse('site administrator', `Gitea 账号 <b>${esc(me.login)}</b> 是站点管理员，不能绑定给设备推送代码用。请用你的普通账号授权。`)
    if (me.active === false || me.prohibit_login) return refuse('inactive or prohibited', `Gitea 账号 <b>${esc(me.login)}</b> 没有激活或已被禁止登录。`)
    const other = (await db.query('SELECT org_user_id FROM forge_member_mappings WHERE forge_uid = $1 AND lower(org_user_id) <> lower($2)', [String(me.id), row.org_user_id])).rows[0]
    if (other) return refuse(`bound to ${other.org_user_id}`, `Gitea 账号 <b>${esc(me.login)}</b> 已经绑定给连廊里的另一位成员。`)
    const confirm = secret('gfc')
    await db.query(`UPDATE forge_bind_states SET confirm_hash = $2, gitea_uid = $3, gitea_login = $4, refresh_enc = $5, expires_at = now() + make_interval(secs => $6)
      WHERE state_hash = $1`, [sha256(q.state), sha256(confirm), String(me.id), me.login, seal(kek, Buffer.from(tokens.refresh)), BIND_TTL_S])
    const member = (await db.query('SELECT display_name FROM users WHERE org_user_id = $1', [row.org_user_id])).rows[0]
    const now = (await db.query('SELECT forge_uid, gitea_login FROM forge_member_mappings WHERE lower(org_user_id) = lower($1)', [row.org_user_id])).rows[0]
    const who = `${esc(member?.display_name ?? row.org_user_id)}（${esc(row.org_user_id)}）`
    const replacing = now && now.forge_uid !== String(me.id) ? `<p>这位成员现在绑定的是 Gitea 账号 <b>${esc(now.gitea_login)}</b>，确认后改用 <b>${esc(me.login)}</b>。</p>` : ''
    return page(reply, 200, '绑定 Gitea 账号', `<p>把 Gitea 账号 <b>${esc(me.login)}</b> 绑定到连廊成员 <b>${who}</b>？</p>
<p>绑定后，这位成员的 Alcove 以这个账号推送代码。连廊不会保存也不会修改这个账号的密码。<b>只有这位连廊成员是你本人时才确认。</b></p>${replacing}
<form method="post" action="confirm"><input type="hidden" name="confirm" value="${esc(confirm)}">
<button class="primary" name="answer" value="yes">确认绑定</button><button name="answer" value="no">取消</button></form>`)
  })

  // The answer of the page above: a form post, so this route alone reads form bodies.
  app.register(async scope => {
    scope.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 4096 },
      (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))))
    scope.post('/v1/access/forge/confirm', async (req, reply) => {
      const b = (req.body ?? {}) as Record<string, string>
      const hash = sha256(String(b.confirm ?? ''))
      if (b.answer !== 'yes') {
        await db.query('DELETE FROM forge_bind_states WHERE confirm_hash = $1', [hash])
        return page(reply, 200, '没有绑定', '<p>已取消，什么都没有绑定。</p>')
      }
      let out: { status: number; title: string; body: string }
      try { out = await bind(hash) } catch (e) {
        req.log.warn(e, 'Gitea binding: retiring the earlier account failed')
        return page(reply, 502, 'Gitea 暂时连不上', '<p>连廊这会儿没能清理之前那个账号的令牌，什么都没有改。请稍后再试。</p>' + AGAIN)
      }
      return page(reply, out.status, out.title, out.body)
    })
  })

  async function bind(confirmHash: string) {
    return tx(db, async c => {
      const row = (await c.query('DELETE FROM forge_bind_states WHERE confirm_hash = $1 AND expires_at > now() RETURNING *', [confirmHash])).rows[0]
      if (!row) return { status: 400, title: '绑定链接已失效', body: '<p>这个确认页已经用过或过期了。</p>' + AGAIN }
      // The lock departures and device decisions take: the member and the device that started this still hold.
      await c.query('SELECT 1 FROM users WHERE org_user_id = $1 FOR UPDATE', [row.org_user_id])
      const ok = (await c.query(`SELECT 1 FROM devices d JOIN users u USING (org_user_id)
        WHERE d.device_id = $1 AND d.org_user_id = $2 AND d.state = 'approved' AND u.left_at IS NULL`, [row.device_id, row.org_user_id])).rowCount
      if (!ok) return { status: 403, title: '不能绑定', body: '<p>发起绑定的设备已不在组织里，什么都没有绑定。</p>' }
      const other = (await c.query('SELECT 1 FROM forge_member_mappings WHERE forge_uid = $1 AND lower(org_user_id) <> lower($2)', [row.gitea_uid, row.org_user_id])).rowCount
      if (other) return { status: 403, title: '不能绑定这个账号', body: `<p>Gitea 账号 <b>${esc(row.gitea_login)}</b> 已经绑定给连廊里的另一位成员。</p>` }
      const old = (await c.query('SELECT forge_uid, gitea_login, password_enc FROM forge_member_mappings WHERE lower(org_user_id) = lower($1) FOR UPDATE', [row.org_user_id])).rows[0]
      let reason = `gitea:${row.gitea_uid}/${row.gitea_login}`
      if (old && old.forge_uid === row.gitea_uid) {
        // The same account (one Cloister made, whose password the member set since): device tokens made before stay
        // with its password, which revoking them needs.
        await c.query("UPDATE forge_member_mappings SET kind = 'oauth', refresh_enc = $2, gitea_login = $3 WHERE forge_uid = $1",
          [row.gitea_uid, row.refresh_enc, row.gitea_login])
      } else {
        if (old) {
          // Another account before: the device tokens Cloister made on it go now, while its password is still known.
          const toks = (await c.query('SELECT token_name FROM forge_device_tokens WHERE lower(org_user_id) = lower($1)', [row.org_user_id])).rows
          if (old.password_enc) for (const t of toks) {
            // Gitea's site policy may forbid that account to write at all: the token stays for a site administrator.
            try { await deleteGiteaToken(cfg.apiUrl, old.gitea_login, unseal(kek, old.password_enc).toString(), t.token_name) } catch (e) {
              if (!(e instanceof GiteaWriteDenied)) throw e
              reason += `; token ${t.token_name} of ${old.gitea_login} left in Gitea (${e.message})`
            }
          }
          await c.query('DELETE FROM forge_device_tokens WHERE lower(org_user_id) = lower($1)', [row.org_user_id])
          await c.query('DELETE FROM forge_member_mappings WHERE forge_uid = $1', [old.forge_uid])
          reason += `; instead of gitea:${old.forge_uid}/${old.gitea_login}`
        }
        await c.query(`INSERT INTO forge_member_mappings(forge_uid, org_user_id, gitea_login, kind, refresh_enc) VALUES ($1, $2, $3, 'oauth', $4)`,
          [row.gitea_uid, row.org_user_id, row.gitea_login, row.refresh_enc])
      }
      await c.query('DELETE FROM forge_provision_jobs WHERE org_user_id = $1', [row.org_user_id])
      await audit(c, { origin: 'access', actor: row.org_user_id, action: 'forge.bind', resource: `user:${row.org_user_id}`, reason })
      await notifyForge(f, c, row.org_user_id)
      return { status: 200, title: '已绑定', body: `<p>Gitea 账号 <b>${esc(row.gitea_login)}</b> 已绑定。回到 Alcove，稍等几秒就能用它推送代码了。</p>` }
    })
  }
}
